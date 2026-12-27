/**
 * Runs a compiled plan: inputs judged once, statements written, rows read back.
 *
 * It carries codecs alone. The rules it applies are the library's own, taken
 * from the leaves the engine takes them from: what a value may be
 * (`@validation/primitives`), what the database is sent for it
 * (`wire-encode.ts`) and how its rows are read (`decoder.ts`).
 */
import { arrayLiteralText } from "@adapters/shared/array-literal";
import { ASSERTION_SENTINEL } from "@adapters/shared/assertion-sentinel";
import { holdsCondition } from "@adapters/shared/condition-holds";
import {
  admitWireDecimal,
  encodeWireMembers,
  encodeWireScalar,
  isInt64,
  type WireDialect,
} from "@adapters/shared/wire-encode";
import {
  compileReader,
  type DecodeRuntime,
  InvalidRelationResult,
  InvalidScalarResult,
  own,
  type Reader,
  RecursiveOutputOverBudget,
  type Shape,
  transportReader,
} from "@query-engine/raptor3/shared/decoder";
import { gatedDocument } from "@query-engine/raptor3/shared/gated-decoder";
import { hexToBytes } from "@validation/primitives/binary-shapes";
import {
  canonicalizeId,
  describeIdDomain,
} from "@validation/primitives/id-codec";
import {
  applyIdPrefix,
  bytesToKsuid,
  bytesToNanoid,
  bytesToUuid,
  createUlidGenerator,
  KSUID_PAYLOAD_LENGTH,
  ksuidBytes,
  NANOID_DEFAULT_LENGTH,
  randomBytes,
  UUIDV7_RANDOM_LENGTH,
  ulidBytes,
  uuidV7Bytes,
} from "@validation/primitives/id-formats-core";
import {
  validateIsoDate,
  validateIsoTime,
  validateIsoTimestamp,
} from "@validation/primitives/iso-core";
import { validateJsonDocument } from "@validation/primitives/json-core";
import type { ValidationResult } from "@validation/types";
import { isRecord, isUint8Array } from "@validation/value-guards";
import {
  ProgramError,
  type ProgramErrorCode,
  type ProgramErrorMeta,
} from "./error";
import type {
  BoundSlot,
  Fragment,
  GenKind,
  InputSlot,
  PlanAnswer,
  PlanBind,
  PlanBody,
  PlanChoice,
  PlanConst,
  PlanEntries,
  PlanGuard,
  PlanResults,
  PlanStatement,
  ProgramArguments,
  Send,
  SendQuery,
  SendResult,
} from "./types";

type Plan = PlanBody<unknown, unknown, unknown>;
type Given = Readonly<Record<string, unknown>>;
type Arguments = readonly [inputs?: Given, server?: Given];
/**
 * The admitted inputs, in the order `plan.inputs` declares them, then what the
 * server gives, in the order of `plan.bound`; after them the call's instant and what its `gen` binds made, once one is read.
 */
type Values = unknown[];

/**
 * One entry of `plan.binds`, ready to be read for a call: the one parameter it
 * is, or, `each`, those of its list's members.
 */
type Bind = (values: Values, each?: boolean) => unknown;

/** What a plan answers alike for every call. */
interface Prepared {
  readonly names: readonly string[];
  /** What the server may give, by its own names. */
  readonly roots: readonly (string | undefined)[];
  readonly binds: readonly Bind[];
  /** The reader of the rows, for what this call chose. No answer of rows, none. */
  readonly reader?: (chosen: readonly string[]) => Reader;
}

const preparedPlans = new WeakMap<Plan, Prepared>();

/**
 * Runs `plan` with `inputs` over `send`, and answers what the operation it was
 * compiled from answers. `server` is what the plan takes from the server that
 * runs it: a name of it among `inputs`, which its caller chose, is refused. A
 * value is refused before anything is sent; an error of `send` is not touched,
 * but where a guard of the plan failed.
 */
export async function run<
  TInput = Record<string, unknown>,
  TResult = unknown,
  TBound = Record<string, unknown>,
>(
  send: Send,
  plan: PlanBody<TInput, TResult, TBound>,
  ...given: ProgramArguments<NoInfer<TInput>, NoInfer<TBound>>
): Promise<TResult> {
  const { batch, read } = encode(plan, given as Arguments);
  let results: readonly SendResult[];
  try {
    results = await send(batch);
  } catch (error) {
    throw attributed(error, plan.guards);
  }
  return read(results, 0) as TResult;
}

/**
 * Runs independent plans of one statement each as one batch of `send`, and
 * answers each in its place. Every entry is judged before anything is sent, and
 * a refusal names the one it is of; an error of `send` is the whole batch's.
 */
export async function runMany<const TPlans extends readonly Plan[]>(
  send: Send,
  entries: PlanEntries<TPlans>
): Promise<PlanResults<TPlans>> {
  if (entries.length === 0) return [] as PlanResults<TPlans>;
  const { dialect } = entries[0]![0];
  const calls = (entries as readonly (readonly [Plan, ...Arguments])[]).map(
    ofPlan(([plan, ...given]) => {
      const call = encode(plan, given);
      if (
        plan.guards?.length ||
        call.batch.length !== 1 ||
        plan.dialect !== dialect
      )
        throw new ProgramError(
          "UNSUPPORTED_OPERATION",
          "A group expects one statement of one dialect and no guard."
        );
      return call;
    })
  );
  const results = await send(calls.flatMap(({ batch }) => batch));
  return calls.map(
    ofPlan(({ read }, index) => read(results, index))
  ) as PlanResults<TPlans>;
}

/** `work` for each plan of a group; its refusal then names the plan it is of. */
const ofPlan =
  <T, R>(work: (item: T, index: number) => R) =>
  (item: T, index: number): R => {
    try {
      return work(item, index);
    } catch (error) {
      if (error instanceof ProgramError)
        Object.assign(error, {
          message: `Plan ${index}: ${error.message}`,
          step: index,
          meta: { ...error.meta, plan: index },
        });
      throw error;
    }
  };

/** What one call of `plan` sends, and what reads the rows it is answered. */
function encode(plan: Plan, [inputs = {}, server = {}]: Arguments) {
  if (plan.v !== 1)
    throw new ProgramError(
      "UNSUPPORTED_VERSION",
      `Plan version ${(plan as { v: unknown }).v} is not 1.`
    );
  let prepared = preparedPlans.get(plan);
  if (!prepared) {
    prepared = prepare(plan);
    preparedPlans.set(plan, prepared);
  }
  const { binds, reader } = prepared;
  const values = admitted(plan, prepared, inputs, server);
  const chosen = choose(plan.choices, values);
  return {
    batch: plan.statements.map((statement) =>
      write(statement, plan, binds, values, chosen)
    ),
    /** The plan's own statements begin at `offset` among `results`. */
    read: (results: readonly SendResult[], offset: number) =>
      answer(plan.answer, results, reader, chosen, offset),
  };
}

function prepare(plan: Plan): Prepared {
  const { profile, answer, bound = [], scopes } = plan;
  return {
    names: plan.inputs.map((slot) => slot.name),
    roots: [
      scopes && "scopes",
      ...bound.map(({ name, path = [name] }) => path[0]),
    ],
    binds: plan.binds.map((bind, index) => prepareBind(bind, plan, index)),
    ...("shape" in answer && {
      reader: prepareReader(answer.shape, {
        profile,
        fieldReader: transportReader(profile),
        gatedDocument: (...document) => gatedDocument(refuseGated, ...document),
      }),
    }),
  };
}

/** A field its caller selected, of a row that may not show it. */
function refuseGated(path: string): never {
  throw new ProgramError(
    "FORBIDDEN",
    `The selected field at '${path}' is not readable on a returned row.`,
    { path, meta: { gatedField: true } }
  );
}

/**
 * A reader per way the relations' windows may run: a `take` that is an input
 * decides at each call whether its rows came backwards.
 */
function prepareReader(
  shape: Shape,
  runtime: DecodeRuntime
): NonNullable<Prepared["reader"]> {
  const deciding: number[] = [];
  const walk = (backwards: (choice: number) => boolean): string =>
    JSON.stringify(shape, function (key, value: unknown) {
      return key === "reversed" &&
        typeof value === "number" &&
        isRecord(this) &&
        this.kind === "collection"
        ? backwards(value)
        : value;
    });
  walk((choice) => deciding.push(choice) > 0);
  if (deciding.length === 0) {
    const fixed = compileReader(shape, runtime);
    return () => fixed;
  }
  const readers = new Map<string, Reader>();
  return (chosen) => {
    const key = deciding.map((choice) => chosen[choice]).join();
    let reader = readers.get(key);
    if (!reader) {
      reader = compileReader(
        JSON.parse(walk((choice) => chosen[choice] === "neg")),
        runtime
      );
      readers.set(key, reader);
    }
    return reader;
  };
}

/** What each kind makes, of the call's instant or of its own. */
const GENERATE: Readonly<
  Record<GenKind, (instant: string, length?: number) => string>
> = {
  now: (instant) => instant,
  date: (instant) => instant.slice(0, 10),
  time: (instant) => instant.slice(11, 19),
  uuid: () => crypto.randomUUID(),
  uuidv7: () =>
    bytesToUuid(uuidV7Bytes(Date.now(), randomBytes(UUIDV7_RANDOM_LENGTH))),
  ulid: /*#__PURE__*/ createUlidGenerator(ulidBytes, randomBytes, () => {
    throw new Error("ULID exhausted");
  }),
  ksuid: () =>
    bytesToKsuid(
      ksuidBytes(
        Math.floor(Date.now() / 1000),
        randomBytes(KSUID_PAYLOAD_LENGTH)
      )
    ),
  nanoid: (_instant, length = NANOID_DEFAULT_LENGTH) =>
    bytesToNanoid(randomBytes(length)),
};

function prepareBind(
  bind: PlanBind,
  { inputs, bound = [], dialect }: Plan,
  index: number
): Bind {
  if (bind.k === "const") {
    const constant = revive(bind.v);
    return () => constant;
  }
  if (bind.k === "gen") {
    const { g, prefix, length } = bind;
    // An identifier's own kind is no scalar's, and it is sent as its text.
    const spec = bind.spec ?? { type: g === "now" ? "datetime" : g };
    const clock = inputs.length + bound.length;
    const own = clock + 1 + index;
    return (values) => {
      const instant = (values[clock] ??= new Date().toISOString()) as string;
      return (values[own] ??= encodeWireScalar(
        applyIdPrefix(prefix, GENERATE[g](instant, length)),
        spec,
        dialect
      ));
    };
  }
  const { i, abs, pgArray } = bind;
  const slot = inputs[i] ?? bound[i - inputs.length]!;
  const spec = bind.spec ?? { ...slot, type: slot.kind };
  return (values, each) => {
    const value = values[i];
    if (!(each || pgArray))
      return encodeWireScalar(
        abs ? Math.abs(value as number) : value,
        spec,
        dialect
      );
    const members = encodeWireMembers(value as unknown[], spec, dialect);
    return each ? members : arrayLiteralText(members);
  };
}

function revive(constant: PlanConst): unknown {
  if (constant === null || typeof constant !== "object") return constant;
  if (!("$t" in constant)) return constant.map(revive);
  const { $t, v } = constant;
  switch ($t) {
    case "bigint":
      return BigInt(v);
    case "bytes":
      return hexToBytes(v);
    case "date":
      return new Date(v);
    default:
      return v;
  }
}

/** Everything a call is given, judged: its caller's inputs, and its server's apart. */
function admitted(
  { inputs: slots, bound = [], scopes, dialect }: Plan,
  { names, roots }: Prepared,
  inputs: Given,
  server: Given
): Values {
  requireRecord(inputs, "inputs", names, "is not an input of this program");
  requireRecord(
    server,
    "server",
    roots,
    "is not a server input of this program"
  );
  const held = scopes
    ? { ...server, scopes: scopesAllowed(scopes, own(server, "scopes")) }
    : server;
  return [
    ...slots.map((slot) => admitSlot(slot, own(inputs, slot.name), dialect)),
    ...bound.map((slot) => admitSlot(slot, valueAt(slot, held), dialect)),
  ];
}

/** Refuses a `value` that is no object, or has a key that is none of `keys`. */
function requireRecord(
  value: unknown,
  path: string,
  keys: readonly unknown[] | undefined,
  problem: string,
  within = ""
): asserts value is Given {
  if (!isRecord(value)) refuseInput(path, "expects an object");
  for (const key of Object.keys(value))
    if (keys && !keys.includes(key)) refuseInput(within + key, problem);
}

/** What `held` has at the slot's path, nothing where the way to it stops. */
function valueAt({ name, path = [name] }: BoundSlot, held: Given): unknown {
  let value: unknown = held;
  // An object on the way is a slot before its members, and is one by now.
  for (const key of path) value = value ? own(value, key) : undefined;
  return value;
}

/** Every scope the ones given allow, or no restriction where none are given. */
function scopesAllowed(
  scopes: NonNullable<Plan["scopes"]>,
  given: unknown
): Given {
  if (given === undefined) return { unrestricted: true, allowed: [] };
  if (!Array.isArray(given)) return refuseInput("scopes", "expects an array");
  const allowed = given.flatMap(
    (scope: unknown, index) =>
      (typeof scope === "string" ? own(scopes, scope) : undefined) ??
      refuseInput(`scopes[${index}]`, "is not a scope of this program")
  );
  return { unrestricted: false, allowed: [...new Set(allowed)] };
}

/** What stands for `slot` where a call leaves it out. */
function omitted({ name, kind, optional, default: held }: InputSlot): unknown {
  if (optional) return undefined;
  if (held === undefined) refuseInput(name, "is required");
  const value = revive(held);
  // A document is kept as its text, a null one included, and each call reads its own.
  return kind === "json" ? JSON.parse(value as string) : value;
}

/** What `slot` holds of what a call `gives`, or of its default. */
export function admitSlot(
  slot: InputSlot,
  gives: unknown,
  dialect: WireDialect
): unknown {
  const { name } = slot;
  const value = gives === undefined ? omitted(slot) : gives;
  if (value === undefined || (value === null && slot.nullable)) return value;
  if (value === null || !slot.list) return admit(slot, value, dialect, name);
  if (!Array.isArray(value)) refuseInput(name, "expects an array");
  // `Array.from` visits a hole, as the `undefined` no kind admits.
  return Array.from(value, (member: unknown, index) =>
    admit(slot, member, dialect, `${name}[${index}]`)
  );
}

function refuseInput(path: string, problem: string): never {
  throw new ProgramError("INVALID_INPUT", `Input '${path}' ${problem}.`, {
    path,
  });
}

const ZERO = /^-?0(?:\.0+)?$/;

function admit(
  slot: InputSlot,
  value: unknown,
  dialect: WireDialect,
  path: string
): unknown {
  if (value === null) refuseInput(path, "cannot be null");
  const admitted = admitKind(slot, value, dialect, path);
  return slot.nonZero && ZERO.test(String(admitted))
    ? refuseInput(path, "cannot be zero")
    : admitted;
}

/** The logical value one input names, in the spelling the encoders take. */
function admitKind(
  slot: InputSlot,
  value: unknown,
  dialect: WireDialect,
  path: string
): unknown {
  const { kind, id, decimal } = slot;
  const refuse = (expected: string): never =>
    refuseInput(path, `expects ${expected}`);
  const settle = (result: ValidationResult<unknown>): unknown =>
    result.issues
      ? refuseInput(path, `is refused: ${result.issues[0]!.message}`)
      : result.value;
  switch (kind) {
    case "string":
    case "boolean":
    case "bigint":
      if (id)
        return (
          canonicalizeId(value, id.domain) ??
          refuse(describeIdDomain(id.domain))
        );
      if (typeof value !== kind) refuse(`a ${kind}`);
      if (typeof value === "bigint" && dialect === "sqlite" && !isInt64(value))
        refuse("a signed 64-bit integer");
      return value;
    case "int":
      if (!Number.isSafeInteger(value)) refuse("a safe integer");
      if (slot.nonNegative && (value as number) < 0)
        refuse("a non-negative integer");
      return value;
    case "number":
      return Number.isFinite(value) ? value : refuse("a finite number");
    case "decimal": {
      const domain = decimal
        ? `, of precision ${decimal.precision} and scale ${decimal.scale}`
        : "";
      return (
        admitWireDecimal(value, decimal) ??
        refuse(`a Decimal or its text${domain}`)
      );
    }
    case "datetime":
      return settle(validateIsoTimestamp(value));
    case "date":
      return settle(validateIsoDate(value));
    case "time":
      return settle(validateIsoTime(value));
    case "json":
      return settle(validateJsonDocument(value));
    case "blob":
      return isUint8Array(value) ? value : refuse("a Uint8Array");
    case "object":
      requireRecord(value, path, slot.keys, "is unknown", `${path}.`);
      for (const key of slot.required ?? [])
        if (own(value, key) === undefined)
          refuseInput(`${path}.${key}`, "is required");
      return value;
    default: {
      const admitted = kind === "order" ? ["asc", "desc"] : slot.enumValues!;
      return admitted.includes(value as string)
        ? value
        : refuse(`one of ${admitted.join(", ")}`);
    }
  }
}

function choose(choices: readonly PlanChoice[], values: Values): string[] {
  const chosen: string[] = [];
  for (const choice of choices) chosen.push(decide(choice, values, chosen));
  return chosen;
}

function decide(
  choice: PlanChoice,
  values: Values,
  chosen: readonly string[]
): string {
  if (choice.k === "tuple")
    return choice.of.map((index) => chosen[index]).join(",");
  if (choice.k === "any")
    return choice.of.some((index) => values[index] !== undefined)
      ? "some"
      : "none";
  const value = values[choice.i];
  if (choice.k === "cond")
    return holdsCondition(value ?? undefined, choice.test) ? "t" : "f";
  if (value === undefined) return "absent";
  switch (choice.k) {
    case "presence":
      return "present";
    case "null":
      return value === null ? "null" : "value";
    case "empty":
      // A null only stands under a test that it is given.
      return (value as unknown[] | null)?.length ? "nonEmpty" : "empty";
    case "sign":
      return (value as number) < 0 ? "neg" : "pos";
    default:
      return value as string;
  }
}

/** Writes one statement, its parameters numbered in the order they are met. */
function write(
  { parts }: PlanStatement,
  { dialect, target, numbered }: Plan,
  binds: readonly Bind[],
  values: Values,
  chosen: readonly string[]
): SendQuery {
  const params: unknown[] = [];
  // PostgreSQL infers a parameter's type from each place it stands in, so none
  // stands in two. A numbered SQLite statement binds equal values once.
  const placed =
    target === "d1" || numbered ? new Map<unknown, number>() : undefined;
  const place = (param: unknown): string => {
    if (!placed) {
      params.push(param);
      return dialect === "postgresql" ? `$${params.length}` : "?";
    }
    const key = bindKey(param);
    let position = placed.get(key);
    if (!position) {
      position = params.push(param);
      placed.set(key, position);
    }
    return `?${position}`;
  };
  const written = (part: Fragment): string => {
    if (typeof part === "string") return part;
    if ("p" in part) return place(binds[part.p]!(values));
    if ("i" in part) return inlineInteger(binds[part.i]!(values));
    if ("b" in part) return text(part.b[chosen[part.c]!]!);
    const [before, after] = part.w ?? ["", ""];
    return (binds[part.e]!(values, true) as unknown[])
      .map((member) => before + place(member) + after)
      .join(", ");
  };
  const text = (fragments: readonly Fragment[]): string =>
    fragments.map(written).join("");
  return { sql: text(parts), params };
}

/**
 * What two equal parameters share, as the library's own numbered statements
 * (`sql/numbered.ts`) tell: a primitive's value, a `Date`'s instant, or else
 * the very object.
 */
function bindKey(param: unknown): unknown {
  if (param instanceof Date) return `date:${param.getTime()}`;
  return param === null || typeof param !== "object"
    ? `${typeof param}:${String(param)}`
    : param;
}

/** The one value written into SQL, so digits are all it may be. */
function inlineInteger(value: unknown): string {
  if (Number.isSafeInteger(value) && (value as number) >= 0)
    return String(value);
  throw new ProgramError(
    "INVALID_INPUT",
    "Inline SQL expects a non-negative integer."
  );
}

/**
 * The refusal of the guard whose failure `error` is, or else `error` itself. A
 * driver wraps what its client raised, so its cause is read with it.
 */
function attributed(
  error: unknown,
  guards: readonly PlanGuard[] = []
): unknown {
  const { message, cause } = (error ?? {}) as Partial<Error> & {
    readonly cause?: Partial<Error>;
  };
  const named = ASSERTION_SENTINEL.exec(`${message} ${cause?.message}`);
  // By its text: an assertion of no number names no guard, where `Number("")` is 0.
  const guard = guards[named?.[1] as unknown as number];
  if (!guard) return error;
  const { kind, model, operation, relation: path, reason } = guard;
  const facts = { model, operation, cause: error };
  if (kind === "notFound") return missing(facts);
  if (kind === "forbidden")
    return new ProgramError(
      "FORBIDDEN",
      reason ?? `${operation} on ${model} is forbidden.`,
      { ...facts, meta: { kind, reason } }
    );
  return new ProgramError("ASSERTION_FAILED", guard.message, {
    ...facts,
    path,
    meta: { kind },
  });
}

const missing = (facts: {
  readonly model: string;
  readonly operation: string;
  readonly cause?: unknown;
}): ProgramError =>
  new ProgramError(
    "NOT_FOUND",
    `${facts.operation} found no ${facts.model}.`,
    facts
  );

function answer(
  plan: PlanAnswer,
  results: readonly SendResult[],
  reader: Prepared["reader"],
  chosen: readonly string[],
  offset: number
): unknown {
  if (plan.as === "void") return;
  const { rows, rowCount } = results[offset + plan.step]!;
  if (plan.as === "count")
    return { count: plan.count === "rows" ? rows.length : (rowCount ?? 0) };
  const read = reader!(chosen);
  try {
    if (plan.as === "many") {
      const { reversed } = plan;
      const records = rows.map((row) => read(row));
      // What is no choice names no answer.
      return reversed === true || chosen[reversed as number] === "neg"
        ? records.reverse()
        : records;
    }
    if (rows.length > 0) {
      const record = read(rows[0]) as Record<string, unknown>;
      return plan.as === "field" ? record[plan.field!] : record;
    }
  } catch (error) {
    throw unreadable(error, plan.step);
  }
  const { required, empty } = plan;
  if (required) throw missing(required);
  // The caller owns its answer, so an empty record is a fresh one.
  return empty && {};
}

/** The refusal a caller sees for what the decoder could not read. */
function unreadable(error: unknown, step: number): unknown {
  const refusal = (
    code: ProgramErrorCode,
    message: string,
    meta?: ProgramErrorMeta
  ) => new ProgramError(code, message, { step, meta });
  if (error instanceof InvalidScalarResult) {
    const { scalarType, reason } = error;
    return refusal(
      "INVALID_RESULT",
      `Invalid ${scalarType} result: ${reason}.`,
      { scalarType, reason }
    );
  }
  if (error instanceof RecursiveOutputOverBudget) {
    const { relation, limit } = error;
    return refusal(
      "UNSUPPORTED_OPERATION",
      `The result exceeded maxOccurrences (${limit}) on '${relation}'.`,
      { relation, limit }
    );
  }
  if (error instanceof InvalidRelationResult) {
    const { message, cyclic: relation } = error;
    return relation === undefined
      ? refusal("INVALID_RESULT", message)
      : refusal("UNSUPPORTED_OPERATION", message, { relation });
  }
  return error;
}
