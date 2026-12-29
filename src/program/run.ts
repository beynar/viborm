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
  ASSERTION_SENTINEL,
  guardFailureSql,
} from "@adapters/shared/assertion-sentinel";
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
  type DecodeProfile,
  type DecodeRuntime,
  InvalidRelationResult,
  InvalidScalarResult,
  own,
  RecursiveOutputOverBudget,
  type Shape,
  transportReader,
} from "@query-engine/raptor3/shared/decoder";
import { gatedDocument } from "@query-engine/raptor3/shared/gated-decoder";
import { hexToBytes } from "@validation/primitives/binary-shapes";
import { canonicalGeoPoint } from "@validation/primitives/geo-point-core";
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
import {
  isPlainPrototype,
  isRecord,
  isUint8Array,
} from "@validation/value-guards";
import {
  ProgramError,
  type ProgramErrorCode,
  type ProgramErrorMeta,
} from "./error";
import { isCommitPhaseError, sendTargetOf } from "./send";
import type {
  AnyPlanEntry,
  BatchGuard,
  BoundSlot,
  EntryResult,
  Fragment,
  GenKind,
  InputKind,
  InputSlot,
  PlanAnswer,
  PlanArguments,
  PlanBind,
  PlanBody,
  PlanChoice,
  PlanConst,
  PlanDomain,
  PlanEntries,
  PlanGuard,
  PlanGuardCond,
  PlanId,
  PlanRepeatedStatement,
  PlanResult,
  PlanResults,
  PlanScopes,
  PlanShape,
  ProgramTarget,
  RunManyOptions,
  Send,
  SendQuery,
  SendResult,
  Slot,
  ValidPlanEntry,
} from "./types";

type Plan = PlanBody<unknown, unknown, unknown>;
type Given = Readonly<Record<string, unknown>>;
/**
 * The admitted inputs, in the order `plan.inputs` declares them, then what the
 * server gives, in the order of `plan.bound`; after them the call's instant and what its `gen` binds made, once one is read.
 */
type Values = unknown[];

/**
 * One entry of `plan.binds`, ready to be read for a call: the one parameter it
 * is, or, `each`, those of its list's members.
 */
type Bind = (
  values: Values,
  each?: boolean,
  row?: readonly unknown[],
  rowGen?: unknown[]
) => unknown;

/** The answers of `plan.choices`, in their order. */
type Chosen = readonly string[];

/** Reads one row, for what this call chose. */
type RowReader = (row: unknown, chosen: Chosen) => unknown;

/** What a plan answers alike for every call. */
interface Prepared {
  readonly dialect: WireDialect;
  /** What `values` starts with: the caller's, as many as `names`, then the server's. */
  readonly slots: readonly Slot[];
  readonly names: readonly string[];
  /** What the server may give, by its own names. */
  readonly roots: readonly (string | undefined)[];
  readonly binds: readonly Bind[];
  /** Compiled row readers keyed by each row-bearing answer leaf. */
  readonly readers: ReadonlyMap<PlanAnswer, RowReader>;
}

const preparedPlans = new WeakMap<Plan, Prepared>();

/** Private provenance proving a `GUARD_FAILED` error came from declarative guard attribution of a specific dispatch. */
export interface DeclarativeGuardProof {
  readonly dispatch: object;
  readonly guard: BatchGuard;
  readonly index: number;
}

const attributedGuards = new WeakMap<ProgramError, DeclarativeGuardProof>();

export const guardProofOf = (
  error: ProgramError
): DeclarativeGuardProof | undefined => attributedGuards.get(error);

type MergedGuard =
  | {
      readonly batchGuard: true;
      readonly index: number;
      readonly guard: BatchGuard;
      readonly message: string;
      readonly tag?: string;
    }
  | {
      readonly batchGuard?: false;
      readonly guard: PlanGuard;
      readonly plan?: number;
      readonly active: boolean;
    }
  | undefined;

interface RawGuardEntry {
  readonly index: number;
  readonly guard: Extract<BatchGuard, { readonly sql: string }>;
}

const HALFVEC_MAX_FINITE = 65_504;
const LEGACY_SELECT_START = /^\s*select\b/i;
const LEGACY_VECTOR_TUNING = /set_config\('(?:hnsw|ivfflat)\./;

function assertSenderCompatible(send: Send, target: ProgramTarget): void {
  const sender = sendTargetOf(send);
  if (!sender) return;
  const planDialect = TARGETS[target].dialect;
  if (sender.dialect !== planDialect)
    unsupported(
      `Plan target '${target}' (${planDialect}) is incompatible with ${sender.target} sender (${sender.dialect}).`
    );
  if (sender.target === "d1" && target !== "d1")
    unsupported("D1 sender requires a plan compiled for target 'd1'.");
}

const isLegacyReadOnlySql = (fragments: readonly Fragment[]): boolean =>
  typeof fragments[0] === "string" && LEGACY_SELECT_START.test(fragments[0]);

function isLegacyReadOnly(plan: Plan): boolean {
  return plan.statements.every((st) => {
    if (Array.isArray(st)) return isLegacyReadOnlySql(st);
    return "s" in st && isLegacyReadOnlySql(st.s);
  });
}

/** Whether `plan` performs (or, for legacy v1/v2 plans, may perform) database writes. */
export const isPlanWriteBearing = (plan: Plan): boolean =>
  plan.v >= 3 ? plan.writes === true : !isLegacyReadOnly(plan);

function shapeHasRefusedGate(shape: PlanShape): boolean {
  if (typeof shape === "string" || "type" in shape) return false;
  if ("fields" in shape) {
    if (shape.gated)
      for (const entry of Object.values(shape.gated))
        if (entry.refused !== undefined) return true;
    return Object.values(shape.fields).some(shapeHasRefusedGate);
  }
  if ("arms" in shape)
    return Object.values(shape.arms).some(shapeHasRefusedGate);
  return shapeHasRefusedGate(shape.row);
}

function hasLegacyDeferredRefusal(node: PlanAnswer): boolean {
  if (node.as === "void" || node.as === "count") return false;
  if (node.as === "record")
    return node.entries.some(([, child]) => hasLegacyDeferredRefusal(child));
  if (node.as === "tuple") return node.items.some(hasLegacyDeferredRefusal);
  if (node.as === "cases")
    return node.arms.some(([, child]) => hasLegacyDeferredRefusal(child));
  return Boolean(node.required) || shapeHasRefusedGate(node.shape);
}

export function normalizeBatchGuard(item: unknown, index: number): BatchGuard {
  if (!isRecord(item)) refuseInput(`guard[${index}]`, "expects a guard object");
  const hasCheck = own(item, "check") !== undefined;
  const hasSql = own(item, "sql") !== undefined;
  if (hasCheck === hasSql)
    refuseInput(
      `guard[${index}]`,
      "must specify exactly one of 'check' or 'sql'"
    );
  const key = hasCheck ? "check" : "sql";
  const text = own(item, key);
  if (typeof text !== "string" || text.trim().length === 0)
    refuseInput(`guard[${index}].${key}`, "expects a non-empty SQL string");
  const params = own(item, "params");
  if (params !== undefined && !Array.isArray(params))
    refuseInput(`guard[${index}].params`, "expects an array");
  const message = own(item, "message");
  if (message !== undefined && typeof message !== "string")
    refuseInput(`guard[${index}].message`, "expects a string");
  const tag = own(item, "tag");
  if (tag !== undefined && typeof tag !== "string")
    refuseInput(`guard[${index}].tag`, "expects a string");
  const isFailure = own(item, "isFailure");
  if (hasCheck && isFailure !== undefined)
    refuseInput(`guard[${index}].isFailure`, "is only valid on 'sql' guards");
  if (hasSql && isFailure !== undefined && typeof isFailure !== "function")
    refuseInput(`guard[${index}].isFailure`, "expects a function");
  return Object.assign(
    Object.create(null),
    hasSql
      ? {
          sql: text,
          ...(params !== undefined && { params }),
          ...(message !== undefined && { message }),
          ...(tag !== undefined && { tag }),
          ...(isFailure !== undefined && {
            isFailure: isFailure as (error: unknown) => boolean,
          }),
        }
      : {
          check: text,
          ...(params !== undefined && { params }),
          ...(message !== undefined && { message }),
          ...(tag !== undefined && { tag }),
        }
  ) as BatchGuard;
}

function normalizeBatchGuards(
  given: RunManyOptions["guard"]
): readonly { readonly clean: BatchGuard; readonly origin: BatchGuard }[] {
  if (given === undefined) return [];
  const list = Array.isArray(given) ? given : [given];
  return mapOwn(list, (item, index) => ({
    clean: normalizeBatchGuard(item, index),
    origin: item as BatchGuard,
  }));
}

function preambleQueryOf(
  guard: BatchGuard,
  dialect: WireDialect,
  index: number
): SendQuery {
  const params = guard.params ? mapOwn(guard.params, (value) => value) : [];
  if ("sql" in guard && guard.sql !== undefined)
    return { sql: guard.sql, params };
  const failure = guardFailureSql(dialect, `'__viborm_assert__${index}'`);
  const alias =
    dialect === "mysql" ? "`__viborm_assert__`" : '"__viborm_assert__"';
  return {
    sql: `SELECT CASE WHEN (${guard.check}) THEN 1 ELSE ${failure} END AS ${alias}`,
    params,
  };
}

/**
 * Runs `plan` with `inputs` over `send`, and answers what the operation it was
 * compiled from answers. `server` is what the plan takes from the server that
 * runs it: a name of it among `inputs`, which its caller chose, is refused. A
 * value is refused before anything is sent; an error of `send` is not touched,
 * but where a guard of the plan failed.
 */
export async function run<TPlan extends Plan>(
  send: Send,
  plan: TPlan,
  ...given: PlanArguments<TPlan>
): Promise<PlanResult<TPlan>> {
  const { batch, offsets, target, read } = encode(
    plan,
    given[0] as Given,
    given[1] as Given,
    0,
    sendTargetOf(send)?.target
  );
  assertSenderCompatible(send, target);
  const guards = plan.guards;
  return read(
    batch.length
      ? await sendBatch(
          send,
          batch,
          guards?.length
            ? (error) =>
                attributeSingle(error, guards, plan.statements.length, offsets)
            : undefined
        )
      : []
  ) as PlanResult<TPlan>;
}

/** Maps own indices `0..length - 1`: ignores custom iterators, holes, subclasses, prototypes and shrinking getters. */
export const mapOwn = <T, U = unknown>(
  list: readonly U[],
  read: (value: U, index: number) => T,
  length = list.length
): T[] =>
  Array.from({ length }, (_, index) => read(own(list, index) as U, index));

/**
 * Runs independent plans as one atomic batch of `send`, optionally preceded by
 * one or more preamble `guard` checks, and answers each in its place. Every
 * entry is judged before anything is sent, and a refusal names the plan it is of.
 */
export function runMany<const TPlans extends readonly Plan[]>(
  send: Send,
  entries: PlanEntries<TPlans>,
  options?: RunManyOptions
): Promise<PlanResults<TPlans>>;
export function runMany<TEntry extends AnyPlanEntry>(
  send: Send,
  entries: readonly (TEntry & ValidPlanEntry<TEntry>)[],
  options?: RunManyOptions
): Promise<EntryResult<TEntry>[]>;
export async function runMany(
  send: Send,
  entries: readonly AnyPlanEntry[],
  options?: RunManyOptions
): Promise<unknown[]> {
  return runManyWithProof(send, entries, options);
}

/** Internal entry shared with `viborm/program/store` to attach private per-dispatch guard provenance. */
export async function runManyWithProof(
  send: Send,
  entries: readonly AnyPlanEntry[],
  options?: RunManyOptions,
  dispatchProof?: object
): Promise<unknown[]> {
  const preambleGuards = normalizeBatchGuards(options?.guard);
  if (!entries.length) return [];
  let dialect: WireDialect | undefined;
  let guardOffset = preambleGuards.length;
  let writePlan = -1;
  let multipleWriters = false;
  let deferredPlan = -1;
  let multipleDeferred = false;
  const sendTarget = sendTargetOf(send)?.target;
  const mergedGuards: MergedGuard[] = [];
  const rawGuards: RawGuardEntry[] = [];
  for (const [index, { clean, origin }] of preambleGuards.entries()) {
    if ("check" in clean && clean.check !== undefined) {
      mergedGuards.push({
        batchGuard: true,
        index,
        guard: origin,
        message: clean.message ?? "Batch guard failed.",
        tag: clean.tag,
      });
    } else {
      mergedGuards.push(undefined);
      rawGuards.push({
        index,
        guard: clean as Extract<BatchGuard, { readonly sql: string }>,
      });
    }
  }
  const calls = Array.from({ length: entries.length }, (_, index) =>
    ofPlan(index, () => {
      const entry = own(entries, index);
      const [plan, inputs, server] = Array.isArray(entry)
        ? [own(entry, 0), own(entry, 1), own(entry, 2)]
        : [];
      const typedPlan = plan as Plan;
      const planGuards = typedPlan?.guards ?? [];
      if (
        typedPlan &&
        typedPlan.v < 3 &&
        planGuards.length > 0 &&
        guardOffset > 0
      )
        unsupported(
          "Recompile guarded plan to wire v3 for multi-guard composition."
        );
      const isLast = index === entries.length - 1;
      const call = encode(
        typedPlan,
        inputs as Given,
        server as Given,
        guardOffset,
        sendTarget
      );
      if (call.dialect !== (dialect ??= call.dialect))
        unsupported("A group expects plans of one dialect.");
      assertSenderCompatible(send, call.target);
      if (
        typedPlan.v < 3 &&
        !isLast &&
        !typedPlan.restore &&
        call.dialect === "postgresql" &&
        call.batch.some((query) => LEGACY_VECTOR_TUNING.test(query.sql))
      )
        unsupported(
          "Recompile tuned vector plan to wire v3 for multi-plan composition."
        );
      const writes = isPlanWriteBearing(typedPlan);
      const deferred =
        typedPlan.v >= 3
          ? typedPlan.deferredRefusal === true
          : hasLegacyDeferredRefusal(typedPlan.answer);
      if (writes) {
        if (writePlan === -1) writePlan = index;
        else multipleWriters = true;
      }
      if (deferred) {
        if (deferredPlan === -1) deferredPlan = index;
        else multipleDeferred = true;
      }
      const restoreBatch: SendQuery[] = [];
      if (!isLast && typedPlan.restore)
        for (const st of typedPlan.restore)
          if (matches(st.w, call.chosen)) call.push(st.s, restoreBatch);
      for (const guard of planGuards)
        mergedGuards.push({
          guard,
          plan: index,
          active:
            guard.statement >= typedPlan.statements.length ||
            call.offsets[guard.statement + 1]! > call.offsets[guard.statement]!,
        });
      guardOffset += planGuards.length;
      return { ...call, restoreBatch };
    })
  );
  if (
    writePlan !== -1 &&
    deferredPlan !== -1 &&
    (multipleWriters || multipleDeferred || writePlan !== deferredPlan)
  )
    unsupported(
      "Cannot combine write plans with decoder-only required or read-gated read plans in runMany; combine them in one multi-step define() program so failures roll back writes atomically."
    );
  const combinedBatch: SendQuery[] = preambleGuards.map(({ clean }, index) =>
    preambleQueryOf(clean, dialect!, index)
  );
  const slices: (readonly [start: number, end: number])[] = [];
  for (const [index, call] of calls.entries()) {
    const start = combinedBatch.length;
    combinedBatch.push(...call.batch);
    const end = combinedBatch.length;
    slices.push([start, end]);
    if (index < calls.length - 1 && call.restoreBatch.length > 0)
      combinedBatch.push(...call.restoreBatch);
  }
  const results =
    combinedBatch.length > 0
      ? await sendBatch(
          send,
          combinedBatch,
          mergedGuards.length || rawGuards.length
            ? (error) =>
                attributedMany(error, mergedGuards, rawGuards, dispatchProof)
            : undefined
        )
      : [];
  return calls.map(({ read }, index) => {
    const [start, end] = slices[index]!;
    return ofPlan(index, () => read(results.slice(start, end)));
  });
}

/** Sends `batch`, refusing a non-array, truncated, shifted or sparse answer. */
async function sendBatch(
  send: Send,
  batch: readonly SendQuery[],
  attribute?: (error: unknown) => unknown
): Promise<readonly SendResult[]> {
  let results: readonly SendResult[];
  try {
    results = await send(batch);
  } catch (error) {
    throw attribute ? attribute(error) : error;
  }
  if (
    !Array.isArray(results) ||
    results.length !== batch.length ||
    batch.some(
      (_, index) =>
        !Array.isArray((own(results, index) as SendResult | undefined)?.rows)
    )
  )
    throw new ProgramError(
      "INVALID_RESULT",
      `Expected ${batch.length} results.`
    );
  return results;
}

/** `work` for one plan of a group; its refusal then names the plan it is of. */
function ofPlan<R>(index: number, work: () => R): R {
  try {
    return work();
  } catch (error) {
    if (error instanceof ProgramError) {
      const { code, message, meta, step, ...rest } = error;
      throw new ProgramError(code, `Plan ${index}: ${message}`, {
        ...rest,
        step: index,
        meta: {
          ...meta,
          plan: index,
          ...(step !== undefined && { planStep: step }),
        },
        ...("cause" in error && { cause: error.cause }),
      });
    }
    throw error;
  }
}

const matches = (
  conds: readonly PlanGuardCond[] | undefined,
  chosen: Chosen
): boolean =>
  !conds || conds.every(([choice, expected]) => chosen[choice] === expected);

/** What one call of `plan` sends, and what reads the rows it is answered. */
function encode(
  plan: Plan,
  inputs: Given = {},
  server: Given = {},
  guardOffset = 0,
  sendTarget?: ProgramTarget
) {
  const version = (plan as { v?: unknown } | undefined)?.v;
  if (version !== 1 && version !== 2 && version !== 3)
    throw new ProgramError(
      "UNSUPPORTED_VERSION",
      `Plan version ${version} is not supported.`
    );
  let prepared = preparedPlans.get(plan);
  if (!prepared) preparedPlans.set(plan, (prepared = prepare(plan)));
  const { dialect, readers } = prepared;
  const values = admitted(plan.scopes, prepared, inputs, server);
  const chosen: string[] = [];
  for (const choice of plan.choices ?? [])
    chosen.push(decide(choice, values, chosen));
  const byNumber =
    sendTarget === "sqlite"
      ? false
      : plan.target === "d1" || Boolean(plan.numbered);
  const [yes, no] = literalsOf(dialect);
  const { binds } = prepared;
  const emit = (
    fragments: readonly Fragment[],
    params: unknown[],
    row?: readonly unknown[],
    rowGen?: unknown[]
  ): string => {
    const place = (param: unknown): string => {
      // PostgreSQL infers a parameter's type from each place it stands in, so
      // none stands in two. A numbered SQLite statement, which holds a hundred
      // at most, binds equal values once.
      const position =
        (byNumber && params.indexOf(param) + 1) || params.push(param);
      return dialect === "postgresql"
        ? `$${position}`
        : byNumber
          ? `?${position}`
          : "?";
    };
    const written = (part: Fragment): string => {
      if (typeof part === "string") return part;
      if ("p" in part) return place(binds[part.p]!(values, false, row, rowGen));
      if ("g" in part) return `'__viborm_assert__${guardOffset + part.g}'`;
      if ("i" in part) {
        // The one value written into SQL, so digits are all it may be.
        const value = binds[part.i]!(values, false, row, rowGen);
        if (Number.isSafeInteger(value) && (value as number) >= 0)
          return String(value);
        throw new ProgramError(
          "INVALID_INPUT",
          "Inline SQL expects a non-negative integer."
        );
      }
      if ("b" in part) return text(part.b[chosen[part.c]!]!);
      if ("t" in part) return chosen[part.t] === "t" ? yes : no;
      if ("y" in part)
        return chosen[part.o] === "present" ? text(part.y) : (part.n ?? yes);
      const [before, after] = part.w ?? ["", ""];
      return (binds[part.e]!(values, true, row, rowGen) as unknown[])
        .map((member) => before + place(member) + after)
        .join(", ");
    };
    const text = (parts: readonly Fragment[]): string =>
      parts.map(written).join("");
    return text(fragments);
  };
  const hasScratch = plan.statements.some(
    (st) => "s" in st && st.u === 1 && matches(st.w, chosen)
  );
  const batch: SendQuery[] = [];
  const offsets: number[] = [0];
  const push = (parts: readonly Fragment[], out = batch) => {
    const params: unknown[] = [];
    out.push({ sql: emit(parts, params), params });
  };
  for (const st of plan.statements) {
    if ("r" in st) {
      if (matches(st.w, chosen))
        writeRepeated(
          st,
          values[st.r] as readonly (readonly unknown[])[],
          emit,
          batch
        );
    } else if ("s" in st) {
      if (st.u === 2 ? hasScratch : matches(st.w, chosen)) push(st.s);
    } else push(st);
    offsets.push(batch.length);
  }
  return {
    dialect,
    target: plan.target,
    batch,
    offsets,
    chosen,
    push,
    read: (results: readonly SendResult[]) =>
      answer(plan.answer, results, offsets, readers, chosen),
  };
}

interface Target {
  readonly dialect: WireDialect;
  /** How the library's drivers have its rows spelled, which its adapter states too. */
  readonly profile: DecodeProfile;
}

const SQLITE: Target = {
  dialect: "sqlite",
  profile: {
    arrayDocs: true,
    dec: "coefficient",
    decList: "coefficient",
    // A document is held as text, which the library's own drivers parse.
    jsonAsText: true,
  },
};

/** What the target of a plan says of it. */
const TARGETS: Readonly<Record<ProgramTarget, Target>> = {
  pg: {
    dialect: "postgresql",
    profile: { arrayDocs: true, arrayText: true },
  },
  mysql: {
    dialect: "mysql",
    // `EXISTS` comes as a bigint, which its client leaves as text.
    profile: { arrayDocs: true, decList: "coefficient", stringBool: true },
  },
  sqlite: SQLITE,
  d1: SQLITE,
};

/** What `dialect` writes for true, and for false. */
export const literalsOf = (dialect: WireDialect): [string, string] =>
  dialect === "sqlite" ? ["1", "0"] : ["TRUE", "FALSE"];

/** A field its caller selected, of a row that may not show it. */
const REFUSE_GATED = /*#__PURE__*/ gatedDocument((path) => {
  throw new ProgramError(
    "FORBIDDEN",
    `The selected field at '${path}' is not readable on a returned row.`,
    { path, meta: { gatedField: true } }
  );
});

function prepare(plan: Plan): Prepared {
  const {
    target,
    answer: rootAnswer,
    inputs = [],
    bound = [],
    binds = [],
  } = plan;
  const { dialect, profile: usual } = TARGETS[target];
  const { profile = usual } = plan;
  const slots = [
    ...inputs.map((slot) => expandSlot(slot)),
    ...bound.map((slot) => expandSlot(slot, ".")),
  ];
  // The key of a caller's own is its name.
  const keys = slots.map(({ path }) => path![0]!);
  const readers = new Map<PlanAnswer, RowReader>();
  const runtime: DecodeRuntime = {
    profile,
    fieldReader: transportReader(profile),
    gatedDocument: REFUSE_GATED,
  };
  const collectReaders = (node: PlanAnswer): void => {
    if ("shape" in node) readers.set(node, prepareReader(node.shape, runtime));
    else if ("items" in node) node.items.forEach(collectReaders);
    else if ("entries" in node || "arms" in node)
      for (const [, child] of "entries" in node ? node.entries : node.arms)
        collectReaders(child);
  };
  collectReaders(rootAnswer);
  return {
    dialect,
    slots,
    names: keys.slice(0, inputs.length),
    roots: [plan.scopes && "scopes", ...keys.slice(inputs.length)],
    binds: binds.map((bind, index) => prepareBind(bind, slots, dialect, index)),
    readers,
  };
}

const MARKS = /\W/;

type ExpandedTag = {
  readonly type: InputKind;
  readonly list: boolean;
  readonly nullable: boolean;
  readonly optional: boolean;
};

type ExpandedDomain<T extends PlanDomain> = Omit<T, "decimal" | "id"> & {
  readonly decimal?: { readonly precision: number; readonly scale: number };
  readonly id?: {
    readonly domain: {
      readonly format: PlanId[0];
      readonly prefix: PlanId[2];
      readonly length: PlanId[3];
    };
    readonly representation: PlanId[1];
  };
};

/** A compact tag `"string[]|null?"` or wire domain object, expanded for codecs. */
function expandScalar(given: string): ExpandedTag;
function expandScalar<T extends PlanDomain>(given: T): ExpandedDomain<T>;
function expandScalar<T extends PlanDomain>(
  given: string | T
): ExpandedTag | ExpandedDomain<T>;
function expandScalar(given: string | PlanDomain) {
  if (typeof given === "string")
    return {
      type: given.split(MARKS, 1)[0] as InputKind,
      list: given.includes("[]"),
      nullable: given.includes("|"),
      optional: given.endsWith("?"),
    };
  const { decimal, id, ...facts } = given;
  return {
    ...facts,
    decimal: decimal && { precision: decimal[0], scale: decimal[1] },
    id: id && {
      domain: { format: id[0], prefix: id[2], length: id[3] },
      representation: id[1],
    },
  };
}

/** `slot`, its name parted by `dot` where it is a path of what the server gives. */
function expandSlot(slot: InputSlot | BoundSlot, dot?: string): Slot {
  const [name, given] = "name" in slot ? [slot.name, slot] : slot;
  const path = name.split(dot!);
  if (typeof given === "string") return { path, ...expandScalar(given), name };
  const { fields, ...rest } = expandScalar(given);
  return {
    path,
    ...rest,
    name,
    ...(fields && { fields: fields.map((field) => expandSlot(field)) }),
  };
}

/**
 * The reader of a plan's rows. A `take` that is an input decides at each call
 * whether the rows of a relation came backwards, so its shape asks what the
 * call being read chose. A row is read at once, so none reads another's.
 */
function prepareReader(root: PlanShape, runtime: DecodeRuntime): RowReader {
  let answers: Chosen;
  const each = (members: Readonly<Record<string, PlanShape>>) =>
    Object.fromEntries(
      Object.entries(members).map(([name, member]) => [name, expand(member)])
    );
  const expand = (shape: PlanShape): object => {
    if (typeof shape === "string" || "type" in shape)
      return { kind: "scalar", ...expandScalar(shape) };
    if ("fields" in shape)
      return { ...shape, kind: "object", fields: each(shape.fields) };
    if ("arms" in shape)
      return { ...shape, kind: "variants", arms: each(shape.arms) };
    const row = expand(shape.row);
    return "recurrence" in shape
      ? {
          ...shape,
          kind: "recursive",
          row,
          identity: shape.identity.map(expand),
        }
      : {
          kind: "collection",
          row,
          get reversed() {
            return cameBackwards(shape.reversed, answers);
          },
        };
  };
  const read = compileReader(expand(root) as Shape, runtime);
  return (row, chosen) => {
    answers = chosen;
    return read(row);
  };
}

/** Whether rows are `reversed`: always, or where that choice answered `"neg"`. */
const cameBackwards = (
  reversed: boolean | number | undefined,
  chosen: Chosen
): boolean =>
  // What is no choice names no answer.
  reversed === true || chosen[reversed as number] === "neg";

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
  given: PlanBind,
  slots: readonly Slot[],
  dialect: WireDialect,
  index: number
): Bind {
  const bind: Exclude<PlanBind, number> =
    typeof given === "number" ? { i: given } : given;
  if ("v" in bind) {
    const constant = revive(bind.v);
    return () => constant;
  }
  const said = bind.spec && expandScalar(bind.spec);
  if ("g" in bind) {
    const { g, prefix, length, row: perRow } = bind;
    // An identifier's own kind is no scalar's, and it is sent as its text.
    const spec = said ?? { type: g === "now" ? "datetime" : g };
    const clock = slots.length;
    const ownSlot = clock + 1 + index;
    return (values, _each, _row, rowGen) => {
      const cache = perRow ? rowGen! : values;
      const at = perRow ? index : ownSlot;
      return (cache[at] ??= encodeWireScalar(
        applyIdPrefix(
          prefix,
          GENERATE[g](
            (values[clock] ??= new Date().toISOString()) as string,
            length
          )
        ),
        spec,
        dialect
      ));
    };
  }
  const { pgArray } = bind;
  const spec =
    said ?? ("r" in bind ? slots[bind.r]!.fields![bind.f]! : slots[bind.i]!);
  return (values, each, row) => {
    const value = "r" in bind ? row![bind.f] : values[bind.i];
    // A list left null has no members: it is sent as any null is.
    if (value === null || !(each || pgArray))
      return encodeWireScalar(
        "abs" in bind && bind.abs ? Math.abs(value as number) : value,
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
  return $t === "bigint"
    ? BigInt(v)
    : $t === "bytes"
      ? hexToBytes(v)
      : $t === "date"
        ? new Date(v)
        : $t === "point"
          ? { longitude: v[0], latitude: v[1] }
          : v;
}

/** Everything a call is given, judged: its caller's inputs, and its server's apart. */
function admitted(
  scopes: PlanScopes | undefined,
  { slots, names, roots, dialect }: Prepared,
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
  return slots.map((slot, index) => {
    let value: unknown = index < names.length ? inputs : held;
    // An object on the way is a slot before its members, and is one by now.
    for (const key of slot.path!) value = value ? own(value, key) : undefined;
    return admitSlot(slot, value, dialect);
  });
}

/** Refuses a `value` that is no object, or has a key that is none of `keys`. */
function requireRecord(
  value: unknown,
  path: string,
  keys: readonly unknown[] | undefined,
  problem: string,
  within = "",
  plain = false
): asserts value is Given {
  if (isRecord(value)) {
    const seen = Object.keys(value);
    if (
      !plain ||
      (isPlainPrototype(value) && Reflect.ownKeys(value).length === seen.length)
    ) {
      for (const key of seen)
        if (keys && !keys.includes(key)) refuseInput(within + key, problem);
      return;
    }
  }
  refuseInput(path, "expects an object");
}

/** Maps an input array once, reading `.length` once and refusing non-arrays, non-integer lengths, or counts above `max`. */
function mapArray<T>(
  value: unknown,
  path: string,
  read: (member: unknown, index: number) => T,
  max?: number
): T[] {
  if (Array.isArray(value)) {
    const len = value.length;
    // biome-ignore lint/suspicious/noBitwiseOperators: exact JS uint32 array length check without coercion
    if (typeof len === "number" && len >>> 0 === len) {
      if (max && len > max) refuseInput(path, `exceeds ${max} rows`);
      return mapOwn(value, read, len);
    }
  }
  refuseInput(path, "expects an array");
}

/** Every scope the ones given allow, or no restriction where none are given. */
function scopesAllowed(
  [known, implies = {}]: PlanScopes,
  given: unknown
): Given {
  if (given === undefined) return { unrestricted: true, allowed: [] };
  return {
    unrestricted: false,
    allowed: [
      ...new Set(
        mapArray(given, "scopes", (scope, index) =>
          known.includes(scope as string)
            ? [
                scope as string,
                ...((own(implies, scope as string) as string[] | undefined) ??
                  []),
              ]
            : refuseInput(`scopes[${index}]`, "is not a scope of this program")
        ).flat()
      ),
    ],
  };
}

/** What `slot` holds of what a call `gives`, or of its default. */
export function admitSlot(
  slot: Slot,
  gives: unknown,
  dialect: WireDialect,
  path = slot.name
): unknown {
  const { type, optional, default: held } = slot;
  let value = gives;
  if (value === undefined) {
    if (optional) return undefined;
    if (held === undefined) refuseInput(path, "is required");
    // A document is kept as its text, a null one included, and each call reads its own.
    value = revive(held);
    if (type === "json") value = JSON.parse(value as string);
  }
  if (value === null && slot.nullable) return value;
  if (type === "rows") {
    const fields = slot.fields!;
    const allowed = fields.map((f) => f.name);
    return mapArray(
      value,
      path,
      (item, index) => {
        const rowPath = `${path}[${index}]`;
        requireRecord(
          item,
          rowPath,
          allowed,
          "is unknown",
          `${rowPath}.`,
          true
        );
        return fields.map((field) =>
          admitSlot(
            field,
            own(item, field.name),
            dialect,
            `${rowPath}.${field.name}`
          )
        );
      },
      slot.max ?? 10_000
    );
  }
  if (value !== null && slot.list)
    return mapArray(value, path, (member, index) =>
      admit(slot, member, dialect, `${path}[${index}]`)
    );
  return admit(slot, value, dialect, path);
}

function refuseInput(path: string, problem: string): never {
  throw new ProgramError("INVALID_INPUT", `Input '${path}' ${problem}.`, {
    path,
  });
}

const ZERO = /^-?0(?:\.0+)?$/;

function admit(
  slot: Slot,
  value: unknown,
  dialect: WireDialect,
  path: string
): unknown {
  if (value === null) refuseInput(path, "cannot be null");
  const admitted = admitType(slot, value, dialect, path);
  return slot.nonZero && ZERO.test(String(admitted))
    ? refuseInput(path, "cannot be zero")
    : admitted;
}

const VALIDATE: Readonly<
  Record<string, ((value: unknown) => ValidationResult<unknown>) | undefined>
> = {
  datetime: validateIsoTimestamp,
  date: validateIsoDate,
  time: validateIsoTime,
  json: validateJsonDocument,
};

/** The logical value one input names, in the spelling the encoders take. */
function admitType(
  slot: Slot,
  value: unknown,
  dialect: WireDialect,
  path: string
): unknown {
  const { type, id, decimal } = slot;
  const validate = VALIDATE[type];
  if (validate) {
    const result = validate(value);
    return result.issues
      ? refuseInput(path, `is refused: ${result.issues[0]!.message}`)
      : result.value;
  }
  const refuse = (expected: string): never =>
    refuseInput(path, `expects ${expected}`);
  switch (type) {
    case "string":
    case "boolean":
    case "bigint":
      if (id)
        return (
          canonicalizeId(value, id.domain) ??
          refuse(describeIdDomain(id.domain))
        );
      if (typeof value !== type) refuse(`a ${type}`);
      if (
        type === "bigint" &&
        dialect === "sqlite" &&
        !isInt64(value as bigint)
      )
        refuse("a signed 64-bit integer");
      return value;
    case "int":
      if (!Number.isSafeInteger(value)) refuse("a safe integer");
      if (slot.nonNegative && (value as number) < 0)
        refuse("a non-negative integer");
      return value;
    case "number":
      if (!Number.isFinite(value)) refuse("a finite number");
      if (slot.nonNegative && (value as number) < 0)
        refuse("a non-negative finite number");
      return value;
    case "point":
      return canonicalGeoPoint(value, (message, key) => {
        refuseInput(key ? `${path}.${key}` : path, `is refused: ${message}`);
        return false;
      });
    case "vector": {
      if (!Array.isArray(value)) return refuse("an array");
      const len = value.length;
      // biome-ignore lint/suspicious/noBitwiseOperators: exact JS uint32 array length check without coercion
      if (typeof len !== "number" || len >>> 0 !== len)
        return refuse("an array");
      if (slot.dimension !== undefined && len !== slot.dimension)
        return refuse(`a vector of ${slot.dimension} dimensions`);
      const storage = slot.vectorStorage;
      const vector = new Array<number>(len);
      for (let index = 0; index < len; index++) {
        const desc = Object.getOwnPropertyDescriptor(value, index);
        if (!(desc && "value" in desc))
          refuseInput(`${path}[${index}]`, "expects an own data element");
        const member = desc.value;
        if (typeof member !== "number" || !Number.isFinite(member))
          refuseInput(`${path}[${index}]`, "expects a finite number");
        if (storage === "halfvec" && Math.abs(member) > HALFVEC_MAX_FINITE)
          refuseInput(
            `${path}[${index}]`,
            `expects a finite float16 value (|v| <= ${HALFVEC_MAX_FINITE})`
          );
        if (storage === "vector" && !Number.isFinite(Math.fround(member)))
          refuseInput(`${path}[${index}]`, "expects a finite float32 value");
        vector[index] = member === 0 ? 0 : member;
      }
      return vector;
    }
    case "decimal": {
      const domain = decimal
        ? `, of precision ${decimal.precision} and scale ${decimal.scale}`
        : "";
      return (
        admitWireDecimal(value, decimal) ??
        refuse(`a Decimal or its text${domain}`)
      );
    }
    case "blob":
      if (isUint8Array(value))
        try {
          return new Uint8Array(value);
        } catch {
          // A detached backing buffer is refused below.
        }
      return refuse("a Uint8Array");
    case "object":
      requireRecord(value, path, slot.keys, "is unknown", `${path}.`);
      for (const key of slot.required ?? [])
        if (own(value, key) === undefined)
          refuseInput(`${path}.${key}`, "is required");
      return value;
    default: {
      const admitted = type === "order" ? ["asc", "desc"] : slot.enumValues!;
      return admitted.includes(value as string)
        ? value
        : refuse(`one of ${admitted.join(", ")}`);
    }
  }
}

function decide(choice: PlanChoice, values: Values, chosen: Chosen): string {
  const [kind, ...rest] = choice;
  if (kind === "t")
    return (rest as number[]).map((index) => chosen[index]).join();
  if (kind === "a")
    return (rest as number[]).some((index) => values[index] !== undefined)
      ? "some"
      : "none";
  const value = values[rest[0] as number];
  if (kind === "c")
    return holdsCondition(value ?? undefined, rest[1] as never) ? "t" : "f";
  if (value === undefined) return "absent";
  if (kind === "m")
    return value === null
      ? "null"
      : (value as { readonly longitude: number }).longitude === 180
        ? "a"
        : "n";
  if (kind === "p") return "present";
  if (kind === "n") return value === null ? "null" : "value";
  // A null only stands under a test that it is given.
  if (kind === "e")
    return (value as unknown[] | null)?.length ? "nonEmpty" : "empty";
  if (kind === "s") return (value as number) < 0 ? "neg" : "pos";
  return value as string;
}

function unsupported(message: string): never {
  throw new ProgramError("UNSUPPORTED_OPERATION", message);
}

/** Expands a repeated `each()` statement into bind- and byte-bounded chunks. */
function writeRepeated(
  { p, f, t, d, x, mp, mb, sc }: PlanRepeatedStatement,
  rows: readonly (readonly unknown[])[],
  emit: (
    parts: readonly Fragment[],
    params: unknown[],
    row?: readonly unknown[],
    rowGen?: unknown[]
  ) => string,
  batch: SendQuery[]
): void {
  if (!rows.length) return;
  const encoder = mb && new TextEncoder();
  // Indexed by source row index so chunk-boundary retries reuse exact generated IDs.
  const rowGens: unknown[][] = [];
  let rowIndex = 0;
  let chunks = 0;
  while (rowIndex < rows.length) {
    if (sc && chunks)
      unsupported(
        "Self-reading authorization rule cannot split across chunks."
      );
    const params: unknown[] = [];
    let chunkSql = emit(p, params);
    let chunkRows = 0;
    let fullSql = "";
    let tailParams: unknown[] = [];
    while (rowIndex < rows.length) {
      const savedLen = params.length;
      const candidateSql =
        chunkSql +
        (chunkRows ? d : "") +
        emit(
          !chunkRows && f ? f : t,
          params,
          rows[rowIndex],
          (rowGens[rowIndex] ??= [])
        );
      const afterRowLen = params.length;
      const nextSql = candidateSql + emit(x, params);
      if (
        (!mp || params.length <= mp) &&
        (!encoder || encoder.encode(nextSql).length <= mb!)
      ) {
        fullSql = nextSql;
        tailParams = params.splice(afterRowLen);
        chunkSql = candidateSql;
        chunkRows++;
        rowIndex++;
      } else {
        params.length = savedLen;
        if (!chunkRows)
          unsupported("Row exceeds statement bind or size limit.");
        break;
      }
    }
    params.push(...tailParams);
    batch.push({ sql: fullSql, params });
    chunks++;
  }
}

function sentinelIndexOf(error: unknown): string | undefined {
  if (isCommitPhaseError(error) || error instanceof ProgramError)
    return undefined;
  const { message, cause } = (error ?? {}) as Partial<Error> & {
    readonly cause?: Partial<Error>;
  };
  return ASSERTION_SENTINEL.exec(`${message} ${cause?.message}`)?.[1];
}

function planGuardError(guard: PlanGuard, error: unknown): ProgramError {
  const { kind, model, operation, relation: path, reason } = guard;
  const facts = {
    step: guard.statement,
    model,
    operation,
    cause: error,
  };
  return kind === "notFound"
    ? missing(facts)
    : kind === "forbidden"
      ? new ProgramError(
          "FORBIDDEN",
          reason ?? `${operation} on ${model} is forbidden.`,
          { ...facts, meta: { kind, reason } }
        )
      : new ProgramError("ASSERTION_FAILED", guard.message, {
          ...facts,
          path,
          meta: { kind },
        });
}

function attributeSingle(
  error: unknown,
  guards: readonly PlanGuard[],
  stmtCount: number,
  offsets: readonly number[]
): unknown {
  const named = sentinelIndexOf(error);
  const guard = guards[named as unknown as number];
  if (!guard) return error;
  if (
    guard.statement < stmtCount &&
    !(offsets[guard.statement + 1]! > offsets[guard.statement]!)
  )
    return error;
  return planGuardError(guard, error);
}

/**
 * The refusal of the guard whose failure `error` is, or else `error` itself. A
 * driver wraps what its client raised, so its cause is read with it.
 */
function attributedMany(
  error: unknown,
  guards: readonly MergedGuard[],
  rawGuards: readonly RawGuardEntry[],
  dispatchProof?: object
): unknown {
  if (isCommitPhaseError(error)) return error;
  const named = sentinelIndexOf(error);
  const entry = guards[named as unknown as number];
  if (entry) {
    if (entry.batchGuard) {
      const refusal = new ProgramError("GUARD_FAILED", entry.message, {
        cause: error,
        meta: {
          batchGuard: entry.index,
          ...(entry.tag !== undefined && { guardTag: entry.tag }),
        },
      });
      if (dispatchProof)
        attributedGuards.set(refusal, {
          dispatch: dispatchProof,
          guard: entry.guard,
          index: entry.index,
        });
      return refusal;
    }
    if (!entry.active) return error;
    const { guard, plan } = entry;
    const base = planGuardError(guard, error);
    return new ProgramError(base.code, `Plan ${plan!}: ${base.message}`, {
      model: base.model,
      operation: base.operation,
      path: base.path,
      step: plan,
      meta: { ...base.meta, plan, planStep: guard.statement },
      cause: error,
    });
  }
  for (const { index, guard } of rawGuards)
    if (guard.isFailure?.(error))
      return new ProgramError(
        "GUARD_FAILED",
        guard.message ?? "Batch guard failed.",
        {
          cause: error,
          meta: {
            batchGuard: index,
            rawGuard: true,
            ...(guard.tag !== undefined && { guardTag: guard.tag }),
          },
        }
      );
  return error;
}

const missing = (facts: {
  readonly step?: number;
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
  offsets: readonly number[],
  readers: Prepared["readers"],
  chosen: Chosen
): unknown {
  const read = (node: PlanAnswer): unknown =>
    answer(node, results, offsets, readers, chosen);
  if (plan.as === "void") return;
  if (plan.as === "record")
    return Object.fromEntries(
      plan.entries.map(([key, child]) => [key, read(child)])
    );
  if (plan.as === "tuple") return plan.items.map(read);
  if (plan.as === "cases") {
    for (const [conds, child] of plan.arms)
      if (matches(conds, chosen)) return read(child);
    return;
  }
  const { step = 0 } = plan;
  const slice = results.slice(offsets[step]!, offsets[step + 1]!);
  if (plan.as === "count")
    return {
      count: slice.reduce(
        (total, { rows, rowCount }) =>
          total + (plan.count === "rows" ? rows.length : (rowCount ?? 0)),
        0
      ),
    };
  const reader = readers.get(plan)!;
  try {
    if (plan.as === "many") {
      const records = slice.flatMap(({ rows }) =>
        rows.map((row) => reader(row, chosen))
      );
      return cameBackwards(plan.reversed, chosen) ? records.reverse() : records;
    }
    const { rows } = slice[0]!;
    if (rows.length > 0) {
      const record = reader(rows[0], chosen) as Record<string, unknown>;
      return plan.as === "field" ? record[plan.field!] : record;
    }
  } catch (error) {
    throw unreadable(error, step);
  }
  const { required, empty } = plan;
  if (required) throw missing({ ...required, step });
  // The caller owns its answer, so an empty record is a fresh one.
  return empty && {};
}

/** The refusal a caller sees for what the decoder could not read. */
function unreadable(error: unknown, step: number): unknown {
  const refusal = (
    code: ProgramErrorCode,
    message: string,
    meta?: ProgramErrorMeta
  ) => new ProgramError(code, message, { step, ...(meta && { meta }) });
  if (error instanceof ProgramError)
    return new ProgramError(error.code, error.message, { ...error, step });
  // Each spreads as its facts: what an `Error` has of its own is not enumerable.
  if (error instanceof InvalidScalarResult)
    return refusal(
      "INVALID_RESULT",
      `Invalid ${error.scalarType} result: ${error.reason}.`,
      { ...error }
    );
  if (error instanceof RecursiveOutputOverBudget)
    return refusal(
      "UNSUPPORTED_OPERATION",
      `The result exceeded maxOccurrences (${error.limit}) on '${error.relation}'.`,
      { ...error }
    );
  if (error instanceof InvalidRelationResult) {
    const { message, cyclic: relation } = error;
    return refusal(
      relation ? "UNSUPPORTED_OPERATION" : "INVALID_RESULT",
      message,
      relation ? { relation } : undefined
    );
  }
  return error;
}
