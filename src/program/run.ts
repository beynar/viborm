/**
 * Runs a compiled plan: inputs judged once, statements written, rows read back.
 *
 * It carries codecs alone. The rules it applies are the library's own, taken
 * from the leaves the engine takes them from: what a value may be
 * (`@validation/primitives`), what the database is sent for it
 * (`wire-encode.ts`) and how its rows are read (`decoder.ts`).
 */
import { arrayLiteralText } from "@adapters/shared/array-literal";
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
import { normalizeBinaryValue } from "@validation/primitives/binary-shapes";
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
import { failedStatementIndex, ProgramError } from "./error";
import type {
  CompiledPlan,
  Fragment,
  GenKind,
  InputSlot,
  PlanAnswer,
  PlanBind,
  PlanChoice,
  PlanConst,
  PlanGuard,
  PlanStatement,
  Send,
  SendQuery,
  SendResult,
} from "./types";

type Plan = CompiledPlan<unknown, unknown>;
/**
 * The admitted inputs, in the order `plan.inputs` declares them; after them the
 * call's instant and what its `gen` binds made, once one is read.
 */
type Values = unknown[];

/** One entry of `plan.binds`, ready to be read for a call. */
interface Bind {
  /** The one parameter it is. */
  one(values: Values): unknown;
  /** The parameters of its list's members. */
  each(values: Values): unknown;
}

/** What a plan answers alike for every call. */
interface Prepared {
  readonly names: ReadonlySet<string>;
  readonly binds: readonly Bind[];
  /** The reader of the rows, for what this call chose. No answer of rows, none. */
  readonly reader?: (chosen: readonly string[]) => Reader;
}

const preparedPlans = new WeakMap<Plan, Prepared>();

/**
 * Runs `plan` with `inputs` over `send`, and answers what the operation it was
 * compiled from answers. An input is refused before anything is sent; an error
 * of `send` is not touched, but where a guard of the plan failed.
 */
export async function run<TInput, TResult>(
  send: Send,
  plan: CompiledPlan<TInput, TResult>,
  ...rest: Record<string, never> extends TInput
    ? [inputs?: NoInfer<TInput>]
    : [inputs: NoInfer<TInput>]
): Promise<TResult> {
  if (plan.v !== 1)
    throw new ProgramError(
      "UNSUPPORTED_VERSION",
      `This runner reads plan version 1, not ${(plan as { v: unknown }).v}.`
    );
  let prepared = preparedPlans.get(plan);
  if (!prepared) {
    prepared = prepare(plan);
    preparedPlans.set(plan, prepared);
  }
  const { names, binds, reader } = prepared;
  const values = admitInputs(
    plan,
    (rest[0] ?? {}) as Record<string, unknown>,
    names
  );
  const chosen = choose(plan.choices, values);
  const batch = plan.statements.map((statement) =>
    write(statement, plan, binds, values, chosen)
  );
  let results: readonly SendResult[];
  try {
    results = await send(batch);
  } catch (error) {
    throw attributed(error, plan.guards);
  }
  return answer(plan.answer, results, reader, chosen) as TResult;
}

function prepare(plan: Plan): Prepared {
  const { profile, answer } = plan;
  return {
    names: new Set(plan.inputs.map((slot) => slot.name)),
    binds: plan.binds.map((bind, index) => prepareBind(bind, plan, index)),
    ...("shape" in answer && {
      reader: prepareReader(answer.shape, {
        profile,
        fieldReader: transportReader(profile),
      }),
    }),
  };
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
  { inputs, dialect }: Plan,
  index: number
): Bind {
  if (bind.k === "const") {
    const constant = revive(bind.v);
    const one = () => constant;
    return { one, each: one };
  }
  if (bind.k === "gen") {
    const { g, prefix, length } = bind;
    // An identifier's own kind is no scalar's, and it is sent as its text.
    const spec = bind.spec ?? { type: g === "now" ? "datetime" : g };
    const clock = inputs.length;
    const own = clock + 1 + index;
    const one = (values: Values) => {
      const instant = (values[clock] ??= new Date().toISOString()) as string;
      return (values[own] ??= encodeWireScalar(
        applyIdPrefix(prefix, GENERATE[g](instant, length)),
        spec,
        dialect
      ));
    };
    return { one, each: one };
  }
  const { i, abs, pgArray } = bind;
  const slot = inputs[i]!;
  const spec = bind.spec ?? { ...slot, type: slot.kind };
  const each = (values: Values): unknown[] =>
    encodeWireMembers(values[i] as unknown[], spec, dialect);
  if (pgArray) return { one: (values) => arrayLiteralText(each(values)), each };
  return {
    one: (values) =>
      encodeWireScalar(
        abs ? Math.abs(values[i] as number) : values[i],
        spec,
        dialect
      ),
    each,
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
      return normalizeBinaryValue(v).bytes;
    case "date":
      return new Date(v);
    default:
      return v;
  }
}

function admitInputs(
  { inputs: slots, dialect }: Plan,
  inputs: Record<string, unknown>,
  names: ReadonlySet<string>
): Values {
  for (const name of Object.keys(inputs))
    if (!names.has(name)) refuseInput(name, "is not an input of this program");
  return slots.map((slot) => {
    const { name } = slot;
    const value = own(inputs, name);
    if (value === undefined)
      return slot.optional ? value : refuseInput(name, "is required");
    if (value === null)
      return slot.nullable ? value : refuseInput(name, "cannot be null");
    if (!slot.list) return admit(slot, value, dialect, name);
    if (!Array.isArray(value)) refuseInput(name, "expects an array");
    // `Array.from` visits a hole, as the `undefined` no kind admits.
    return Array.from(value, (member: unknown, index) => {
      const path = `${name}[${index}]`;
      if (member === null) refuseInput(path, "cannot be null");
      return admit(slot, member, dialect, path);
    });
  });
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
  const { kind } = slot;
  const refuse = (expected: string): never =>
    refuseInput(path, `expects ${expected}`);
  const settle = (result: ValidationResult<unknown>): unknown =>
    result.issues
      ? refuseInput(path, `is refused: ${result.issues[0]!.message}`)
      : result.value;
  switch (kind) {
    case "string":
      if (slot.id) {
        const { domain } = slot.id;
        return (
          canonicalizeId(value, domain) ?? refuse(describeIdDomain(domain))
        );
      }
      return typeof value === "string" ? value : refuse("a string");
    case "int":
      if (!Number.isSafeInteger(value)) refuse("a safe integer");
      return slot.nonNegative && (value as number) < 0
        ? refuse("a non-negative integer")
        : value;
    case "number":
      return Number.isFinite(value) ? value : refuse("a finite number");
    case "boolean":
      return typeof value === "boolean" ? value : refuse("a boolean");
    case "bigint":
      if (typeof value !== "bigint") return refuse("a bigint");
      return dialect === "sqlite" && !isInt64(value)
        ? refuse("a signed 64-bit integer")
        : value;
    case "decimal": {
      const { precision, scale } = slot.decimal!;
      return (
        admitWireDecimal(value, slot.decimal!) ??
        refuse(
          `a Decimal or its text, of precision ${precision} and scale ${scale}`
        )
      );
    }
    case "datetime":
      return settle(validateIsoTimestamp(value));
    case "date":
      return settle(validateIsoDate(value));
    case "time":
      return settle(validateIsoTime(value));
    case "blob":
      return isUint8Array(value) ? value : refuse("a Uint8Array");
    case "json":
      return settle(validateJsonDocument(value));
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
  if (value === undefined) return "absent";
  switch (choice.k) {
    case "presence":
      return "present";
    case "null":
      return value === null ? "null" : "value";
    case "empty":
      return (value as unknown[]).length === 0 ? "empty" : "nonEmpty";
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
    target === "d1" || numbered ? new Map<unknown, string>() : undefined;
  const place = (param: unknown): string => {
    if (!placed) {
      const position = params.push(param);
      return dialect === "postgresql" ? `$${position}` : "?";
    }
    const key = bindKey(param);
    let placeholder = placed.get(key);
    if (placeholder === undefined) {
      placeholder = `?${params.push(param)}`;
      placed.set(key, placeholder);
    }
    return placeholder;
  };
  const text = (fragments: readonly Fragment[]): string => {
    let sql = "";
    for (const part of fragments) {
      if (typeof part === "string") sql += part;
      else if ("p" in part) sql += place(binds[part.p]!.one(values));
      else if ("i" in part) sql += inlineInteger(binds[part.i]!.one(values));
      else if ("e" in part) {
        const [before, after] = part.w ?? ["", ""];
        sql += (binds[part.e]!.each(values) as unknown[])
          .map((member) => before + place(member) + after)
          .join(", ");
      } else sql += text(part.b[chosen[part.c]!]!);
    }
    return sql;
  };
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
    "A value written into the SQL must be a non-negative integer."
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
  const { message, errno, cause } = (error ?? {}) as Raised & {
    readonly cause?: Raised;
  };
  const said = `${message} ${cause?.message} ${errno ?? cause?.errno}`;
  const named = ASSERTED.exec(said);
  const failed = failedStatementIndex.get(error as object);
  const suspects = guards.filter((guard, index) =>
    named
      ? index === Number(named[1])
      : INVALID_JSON.test(said) &&
        (failed ?? guard.statement) === guard.statement
  );
  const refusals = new Set(
    suspects.map((guard) => JSON.stringify({ ...guard, statement: 0 }))
  );
  // Suspects that would not refuse alike leave the failure as it came.
  return refusals.size === 1 ? guardError(suspects[0]!, error) : error;
}

interface Raised {
  readonly message?: unknown;
  readonly errno?: unknown;
}
/** The number of the guard, in the failure PostgreSQL and SQLite word. */
const ASSERTED = /__viborm_assert__(\d+)/;
/** MySQL's own words, or its number (3141) where they are translated. */
const INVALID_JSON = /Invalid JSON text| 3141$/;

function guardError(
  { kind, message, model, operation, reason, relation: path }: PlanGuard,
  cause: unknown
): ProgramError {
  const facts = { model, operation, cause };
  if (kind === "notFound") return missing(facts);
  return kind === "forbidden"
    ? new ProgramError(
        "FORBIDDEN",
        reason ?? `${operation} on ${model} is forbidden.`,
        { ...facts, meta: { kind, reason } }
      )
    : new ProgramError("ASSERTION_FAILED", message, {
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
  chosen: readonly string[]
): unknown {
  if (plan.as === "void") return;
  const { rows, rowCount = 0 } = results[plan.step]!;
  if (plan.as === "count")
    return { count: plan.count === "rows" ? rows.length : rowCount };
  const read = reader!(chosen);
  try {
    if (plan.as === "many") {
      const { reversed } = plan;
      const records = rows.map((row) => read(row));
      return reversed === true ||
        (typeof reversed === "number" && chosen[reversed] === "neg")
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
  return typeof empty === "object" && empty !== null ? {} : empty;
}

/** The refusal a caller sees for what the decoder could not read. */
function unreadable(error: unknown, step: number): unknown {
  if (error instanceof InvalidScalarResult) {
    const { scalarType, reason } = error;
    return new ProgramError(
      "INVALID_RESULT",
      `Invalid ${scalarType} result: ${reason}.`,
      { step, meta: { scalarType, reason } }
    );
  }
  if (error instanceof RecursiveOutputOverBudget) {
    const { relation, limit } = error;
    return new ProgramError(
      "UNSUPPORTED_OPERATION",
      `The result exceeded maxOccurrences (${limit}) on '${relation}'.`,
      { step, meta: { relation, limit } }
    );
  }
  if (error instanceof InvalidRelationResult) {
    const { message, cyclic: relation } = error;
    return relation === undefined
      ? new ProgramError("INVALID_RESULT", message, { step })
      : new ProgramError("UNSUPPORTED_OPERATION", message, {
          step,
          meta: { relation },
        });
  }
  return error;
}
