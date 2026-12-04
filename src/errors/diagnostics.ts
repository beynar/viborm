import {
  boundTrustedString,
  createSafeRecord,
  defineSafe,
  filterSafeErrorProperty,
  freezeDiagnosticValue,
  getNestedCause,
  intIn,
  isArrayValue,
  isRecord,
  MAX_DIAGNOSTIC_ARRAY_LENGTH,
  MAX_DIAGNOSTIC_ENTRIES,
  SAFE_ERROR_KEYS,
  safeArrayLength,
  safeDateString,
  safeErrorString,
  safeHasOwn,
  safeOwnPropertyDescriptor,
  safeRead,
  sanitizeBytes,
  sanitizeProviderCode,
  sanitizeProviderErrno,
  sanitizeProviderStatus,
  sanitizeSqlState,
  sanitizeString,
  sanitizeTrustedCode,
  sanitizeTrustedPrismaCode,
  TRUNCATED_DIAGNOSTIC_VALUE,
  UNREADABLE_DIAGNOSTIC_VALUE,
} from "./diagnostic-safety";

export interface DiagnosticDisclosure {
  includeSql?: boolean | undefined;
  includeParams?: boolean | undefined;
  /** Bounded provider message/detail/hint, with credential redaction. */
  includeProviderDetails?: boolean | undefined;
  /** The application stack captured when a deferred operation was created. */
  includeCallsite?: boolean | undefined;
}

export const EMPTY_DISCLOSURE: DiagnosticDisclosure = Object.freeze({
  includeParams: false,
  includeSql: false,
});

export interface ResolvedDiagnosticDisclosure {
  includeSql: boolean;
  includeParams: boolean;
  includeProviderDetails: boolean;
  includeCallsite: boolean;
}

interface SanitizeState {
  readonly d: ResolvedDiagnosticDisclosure;
  readonly s: WeakSet<object>;
  entries: number;
  characters: number;
}

interface TrustedErrorSnapshot {
  readonly c?: Error | undefined;
  readonly k: string;
  readonly d: ResolvedDiagnosticDisclosure;
  readonly m: string;
  readonly t: Record<string, unknown>;
  readonly n: string;
  readonly p?: string | undefined;
  readonly ts: string;
  readonly v?: { readonly source: unknown; readonly issues: unknown };
}

export interface RecordSeriesProgress {
  readonly atomicity: "segment";
  readonly phase:
    | "capture"
    | "planning"
    | "prefix"
    | "member"
    | "suffix"
    | "result"
    | "invalidation";
  readonly committedSegments: number;
  readonly completedMembers: number;
  readonly committedWriteMembers: number;
  /** A dispatched write segment may be durable, but its provider could not acknowledge commit. */
  readonly mayHaveCommittedSegment?: true;
  readonly memberPath?: readonly number[];
  readonly totalMembers?: number;
}

const MAX_DEPTH = 8;
const SQL_KEYS = new Set("query querytext sql statement".split(" "));
const PARAMETER_KEYS = new Set(
  "arguments bindings parameters params values".split(" ")
);
const CAUSE_KEYS = new Set(["cause", "originalcause"]);
/** How one metadata key's value is admitted: the value kept, or `undefined`. */
type MetaRule = (value: unknown) => unknown;
const text: MetaRule = (value) =>
  typeof value === "string" ? value : undefined;
const flag: MetaRule = (value) =>
  typeof value === "boolean" ? value : undefined;
/** A finite, non-negative number no larger than `Number.MAX_SAFE_INTEGER`. */
const count: MetaRule = (value) =>
  typeof value === "number" &&
  Number.isFinite(value) &&
  value >= 0 &&
  value <= Number.MAX_SAFE_INTEGER
    ? value
    : undefined;
const EFFECT_STATES: ReadonlySet<string> = new Set(
  "none committed partial may-have-committed".split(" ")
);
const RECORD_SERIES_PHASES: ReadonlySet<string> = new Set(
  "capture planning prefix member suffix result invalidation".split(" ")
);
const commitCertainty: MetaRule = (value) =>
  value === "committed" || value === "may-have-committed" ? value : undefined;
const effectState: MetaRule = (value) =>
  typeof value === "string" && EFFECT_STATES.has(value) ? value : undefined;
const META_RULES: Record<string, MetaRule> = {
  c: count,
  f: flag,
  a: sanitizeStringArray,
  m: commitCertainty,
  e: effectState,
  p: (value) => (isArrayValue(value) ? value : undefined),
  C: sanitizeProviderCode,
  E: sanitizeProviderErrno,
  S: sanitizeSqlState,
  T: sanitizeProviderStatus,
  P: sanitizeRecordSeriesProgress,
};
/**
 * Every metadata key a sanitizer may keep, and how its value is admitted — in
 * key order, which is also the order sanitized metadata lists them.
 */
const META_KEY_VALUES: ReadonlyMap<string, MetaRule> = new Map(
  "actualChecksum actualResultCount:c actualRowCount:c autoIncrement:f callsite candidates:a clientTarget column columns:a command commitCertainty:m conflictsWith constraint context correlationId dialect dispatchId driver effectState:e estateHash expectedChecksum expectedResultCount:c expectedRowCount:c expectedStatementCount:c feature field fromState hint indexName indexType journalTarget lastConfirmedStep method migrationIndex:c migrationName migrationsDir model namespace operation operationId parameterIndex:c params:p partial:f planHash providerCode:C providerErrno:E providerSqlState:S providerStatus:T query recordSeriesProgress:P referencedTable relation relations:a representation resultIndex:c scalarType reason stateId statementIndex:c step strategy table target timeout:c toState type"
    .split(" ")
    .map((entry): [string, MetaRule] => {
      const [key, tag] = entry.split(":");
      return [key!, tag ? META_RULES[tag]! : text];
    })
);
const PROVIDER_DETAIL_KEYS = new Set(["message", "detail", "hint"]);
const REDACTED_CAUSE_MESSAGE = "Underlying error details redacted";
const REDACTED_ERROR_MESSAGE = "Error details redacted";
const CIRCULAR_VALUE = "[Circular]";
const TRUNCATED_VALUE = TRUNCATED_DIAGNOSTIC_VALUE;
const UNREADABLE_VALUE = UNREADABLE_DIAGNOSTIC_VALUE;
// What the package itself recorded of an error, held apart from the error: no
// object can carry, inherit or forge an entry, so a reader takes it as it is.
const TRUSTED_SNAPSHOTS = new WeakMap<object, TrustedErrorSnapshot>();
const TRUSTED_RECORD_SERIES_PROGRESS = new WeakMap<object, unknown>();
const MISSING = Symbol("missing");

export function resolveDiagnosticDisclosure(
  disclosure?: DiagnosticDisclosure
): ResolvedDiagnosticDisclosure {
  const flagOf = (key: string) => ownValue(disclosure, key) === true;
  return {
    includeSql: flagOf("includeSql"),
    includeParams: flagOf("includeParams"),
    includeProviderDetails: flagOf("includeProviderDetails"),
    includeCallsite: flagOf("includeCallsite"),
  };
}

export function sanitizeErrorMetadata(
  value: Record<string, unknown>,
  disclosure?: DiagnosticDisclosure
): Record<string, unknown> {
  const selected = createSafeRecord();
  const state = createState(disclosure);
  for (const [key, rule] of META_KEY_VALUES) {
    const rawValue = ownData(value, key);
    if (rawValue === MISSING) continue;
    const filtered = rule(
      key === "callsite" && typeof rawValue === "string"
        ? sanitizeDiagnosticText(rawValue, state)
        : rawValue
    );
    if (filtered !== undefined) defineSafe(selected, key, filtered);
  }
  return sanitizeObject(selected, state, 0, false, false);
}

export function sanitizeDiagnosticParameters(
  value: readonly unknown[],
  disclosure?: DiagnosticDisclosure
): unknown[] {
  return sanitizeArray(value, createState(disclosure), 0, false, true);
}

export function sanitizeErrorForLogging(
  error: Error,
  disclosure?: DiagnosticDisclosure
): Error {
  const trusted = getTrustedErrorDisclosure(error);
  return sanitizeError(
    error,
    createState({
      ...disclosure,
      // SQL/params stay channel-owned; these two diagnostics were selected by the operation.
      includeProviderDetails:
        trusted?.includeProviderDetails === true ||
        disclosure?.includeProviderDetails === true,
      includeCallsite:
        trusted?.includeCallsite === true ||
        disclosure?.includeCallsite === true,
    }),
    0,
    false
  );
}

export function sanitizeErrorCause(
  error: Error,
  disclosure?: DiagnosticDisclosure
): Error {
  return sanitizeError(error, createState(disclosure), 0, true);
}

export function serializeSanitizedError(
  error: Error | undefined,
  disclosure?: DiagnosticDisclosure
): Record<string, unknown> | undefined {
  return error ? serializeError(error, createState(disclosure), 0) : undefined;
}

export function registerTrustedError(
  error: Error,
  snapshot: {
    cause?: Error | undefined;
    code: string;
    disclosure?: DiagnosticDisclosure | undefined;
    message: string;
    meta: Record<string, unknown>;
    name: string;
    prismaCode?: string | undefined;
    timestamp: Date;
    validation?: { source: unknown; issues: unknown };
  }
): void {
  const disclosure = resolveDiagnosticDisclosure(snapshot.disclosure);
  const trusted: TrustedErrorSnapshot = Object.freeze({
    c: snapshot.cause
      ? freezeDiagnosticValue(
          sanitizeError(snapshot.cause, createState(disclosure), 0, true)
        )
      : undefined,
    k: sanitizeTrustedCode(snapshot.code),
    d: disclosure,
    m: boundTrustedString(snapshot.message),
    t: freezeDiagnosticValue(sanitizeErrorMetadata(snapshot.meta, disclosure)),
    n: boundTrustedString(snapshot.name),
    p: sanitizeTrustedPrismaCode(snapshot.prismaCode),
    ts: safeDateString(snapshot.timestamp),
    ...(snapshot.validation
      ? {
          v: freezeDiagnosticValue(
            sanitizeValidationDetails(snapshot.validation)
          ),
        }
      : {}),
  });
  // The first registration stands: a later one never replaces it.
  if (!TRUSTED_SNAPSHOTS.has(error)) TRUSTED_SNAPSHOTS.set(error, trusted);
}

export function serializeTrustedError(
  error: Error
): Record<string, unknown> | undefined {
  const snapshot = TRUSTED_SNAPSHOTS.get(error);
  if (!snapshot) return undefined;
  const serialized = createSafeRecord();
  const set = (key: string, value: unknown) =>
    defineSafe(serialized, key, value);
  set("name", snapshot.n);
  set("message", snapshot.m);
  set("code", snapshot.k);
  if (snapshot.p !== undefined) set("prismaCode", snapshot.p);
  set("meta", trustedMetaWithRecordSeriesProgress(error, snapshot));
  if (snapshot.v) {
    set("source", snapshot.v.source);
    set("issues", snapshot.v.issues);
  }
  set("timestamp", snapshot.ts);
  set("cause", serializeSanitizedError(snapshot.c, snapshot.d));
  return serialized;
}

/** Attach one already-sanitized committed-series diagnostic to trusted output. */
export function registerTrustedRecordSeriesProgress(
  error: Error,
  progress: RecordSeriesProgress
): void {
  if (!TRUSTED_RECORD_SERIES_PROGRESS.has(error))
    TRUSTED_RECORD_SERIES_PROGRESS.set(error, freezeDiagnosticValue(progress));
}

export function getTrustedRecordSeriesProgress(
  error: Error
): RecordSeriesProgress | undefined {
  return sanitizeRecordSeriesProgress(
    TRUSTED_RECORD_SERIES_PROGRESS.get(error)
  );
}

export function sanitizeRecordSeriesProgress(
  value: unknown
): RecordSeriesProgress | undefined {
  if (!isRecord(value)) return undefined;
  const rd = (k: string) => safeRead(value, k);
  const ri = (k: string) => safeProgressInteger(rd(k));
  const atomicity = rd("atomicity");
  const phase = rd("phase");
  const committedSegments = ri("committedSegments");
  const completedMembers = ri("completedMembers");
  const committedWriteMembers = ri("committedWriteMembers");
  const may = rd("mayHaveCommittedSegment");
  const rawTotal = rd("totalMembers");
  const totalMembers =
    rawTotal === undefined ? undefined : safeProgressInteger(rawTotal);
  const rawPath = rd("memberPath");
  const memberPath =
    rawPath === undefined
      ? undefined
      : readTypedArray(rawPath, 32, true, safeProgressInteger);
  if (
    atomicity !== "segment" ||
    typeof phase !== "string" ||
    !RECORD_SERIES_PHASES.has(phase) ||
    committedSegments === undefined ||
    completedMembers === undefined ||
    committedWriteMembers === undefined ||
    (may !== undefined && may !== true) ||
    (rawTotal !== undefined && totalMembers === undefined) ||
    (rawPath !== undefined && memberPath === undefined)
  )
    return undefined;
  return Object.freeze({
    atomicity,
    phase: phase as RecordSeriesProgress["phase"],
    committedSegments,
    completedMembers,
    committedWriteMembers,
    ...(may && { mayHaveCommittedSegment: true as const }),
    ...(memberPath && { memberPath: Object.freeze(memberPath) }),
    ...(totalMembers !== undefined && { totalMembers }),
  });
}

export function getTrustedErrorCause(error: Error): Error | undefined {
  return TRUSTED_SNAPSHOTS.get(error)?.c;
}

const URL_CREDENTIALS = /([a-z][a-z0-9+.-]*:\/\/)[^/\s]*@/gi;
const TRUNCATED_URL_CREDENTIALS = /([a-z][a-z0-9+.-]*:\/\/)[^/\s]*:[^/\s]*$/gi;
const BEARER_CREDENTIALS = /\bBearer\s+[^\s,;]+/gi;
const NAMED_CREDENTIALS =
  /((?:password|passwd|pwd|token|auth[_-]?token|api[_-]?key|secret)["']?\s*[=:]\s*)(?:"[^"\n]*"|'[^'\n]*'|[^\s&,;]+)/gi;

function ownData(value: unknown, key: string): unknown {
  if (typeof value !== "object" || value === null) return MISSING;
  const descriptor = safeOwnPropertyDescriptor(value, key);
  return descriptor && "value" in descriptor ? descriptor.value : MISSING;
}

function ownValue(value: unknown, key: string): unknown {
  const raw = ownData(value, key);
  return raw === MISSING ? undefined : raw;
}

function sanitizeDiagnosticText(value: string, state: SanitizeState): string {
  return sanitizeString(value, state)
    .replace(URL_CREDENTIALS, "$1[REDACTED]@")
    .replace(TRUNCATED_URL_CREDENTIALS, "$1[REDACTED]")
    .replace(NAMED_CREDENTIALS, "$1[REDACTED]")
    .replace(BEARER_CREDENTIALS, "Bearer [REDACTED]");
}

/** Preserve the selected disclosure through package-owned error clones. */
export function getTrustedErrorDisclosure(
  error: Error
): DiagnosticDisclosure | undefined {
  return TRUSTED_SNAPSHOTS.get(error)?.d;
}

function sanitizeValidationDetails(details: {
  source: unknown;
  issues: unknown;
}): {
  readonly source: Record<string, unknown>;
  readonly issues: Record<string, unknown>[];
} {
  const state = createState();
  const source = createSafeRecord();
  for (const key of "kind operation model property builder path target schemaType".split(
    " "
  )) {
    const value = ownValue(details.source, key);
    if (typeof value === "string")
      defineSafe(source, key, sanitizeDiagnosticText(value, state));
  }
  const issues: Record<string, unknown>[] = [];
  if (isArrayValue(details.issues)) {
    const limit = Math.min(
      safeArrayLength(details.issues),
      MAX_DIAGNOSTIC_ARRAY_LENGTH
    );
    for (let index = 0; index < limit; index += 1) {
      const issue = ownValue(details.issues, String(index));
      const path = ownValue(issue, "path");
      const message = ownValue(issue, "message");
      if (typeof path === "string" && typeof message === "string")
        issues.push({
          path: sanitizeDiagnosticText(path, state),
          message: sanitizeDiagnosticText(message, state),
        });
    }
  }
  return { source, issues };
}

function createState(disclosure?: DiagnosticDisclosure): SanitizeState {
  return {
    d: resolveDiagnosticDisclosure(disclosure),
    s: new WeakSet<object>(),
    entries: 0,
    characters: 0,
  };
}

function sanitizeUnknown(
  value: unknown,
  state: SanitizeState,
  depth: number,
  insideCause: boolean,
  insideParameters: boolean
): unknown {
  try {
    if (depth > MAX_DEPTH || state.entries >= MAX_DIAGNOSTIC_ENTRIES)
      return TRUNCATED_VALUE;
    const kind = typeof value;
    if (kind === "string")
      return insideCause
        ? REDACTED_CAUSE_MESSAGE
        : sanitizeString(value as string, state);
    if (value === null || kind === "number" || kind === "boolean") return value;
    if (kind === "bigint" || kind === "symbol")
      return sanitizeString(String(value), state);
    if (kind === "undefined") return "[Undefined]";
    if (kind === "function") return "[Function]";
    if (value instanceof Error) return sanitizeError(value, state, depth, true);
    if (value instanceof Date) {
      const timestamp = Date.prototype.getTime.call(value);
      return Number.isFinite(timestamp)
        ? sanitizeString(Date.prototype.toISOString.call(value), state)
        : "[Invalid Date]";
    }
    if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
      return sanitizeBytes(
        value instanceof ArrayBuffer
          ? new Uint8Array(value)
          : new Uint8Array(value.buffer, value.byteOffset, value.byteLength),
        state
      );
    }
    if (kind !== "object") return UNREADABLE_VALUE;
    if (state.s.has(value as object)) return CIRCULAR_VALUE;
    state.s.add(value as object);
    return isArrayValue(value)
      ? sanitizeArray(value, state, depth, insideCause, insideParameters)
      : sanitizeObject(
          value as object,
          state,
          depth,
          insideCause,
          insideParameters
        );
  } catch {
    return UNREADABLE_VALUE;
  }
}

function sanitizeArray(
  value: readonly unknown[],
  state: SanitizeState,
  depth: number,
  insideCause: boolean,
  insideParameters: boolean
): unknown[] {
  const total = safeArrayLength(value);
  const length = Math.min(total, MAX_DIAGNOSTIC_ARRAY_LENGTH);
  const result: unknown[] = [];
  for (let index = 0; index < length; index += 1) {
    if (state.entries >= MAX_DIAGNOSTIC_ENTRIES) {
      result.push(TRUNCATED_VALUE);
      break;
    }
    state.entries += 1;
    const raw = ownData(value, String(index));
    result.push(
      sanitizeUnknown(
        raw === MISSING ? UNREADABLE_VALUE : raw,
        state,
        depth + 1,
        insideCause,
        insideParameters
      )
    );
  }
  if (total > length) result.push(TRUNCATED_VALUE);
  return result;
}

function sanitizeObject(
  value: object,
  state: SanitizeState,
  depth: number,
  insideCause: boolean,
  insideParameters: boolean
): Record<string, unknown> {
  const result = createSafeRecord();
  try {
    for (const key in value) {
      if (!safeHasOwn(value, key)) continue;
      if (state.entries >= MAX_DIAGNOSTIC_ENTRIES) {
        defineSafe(result, "truncated", TRUNCATED_VALUE);
        break;
      }
      const normalizedKey = key.length <= 64 ? key.toLowerCase() : "";
      const d = state.d;
      if (
        (!insideParameters &&
          ((SQL_KEYS.has(normalizedKey) && !d.includeSql) ||
            (PARAMETER_KEYS.has(normalizedKey) && !d.includeParams))) ||
        (insideCause &&
          (normalizedKey === "stack" ||
            (!d.includeProviderDetails &&
              PROVIDER_DETAIL_KEYS.has(normalizedKey)))) ||
        (normalizedKey === "callsite" && !d.includeCallsite)
      ) {
        continue;
      }
      state.entries += 1;
      const raw = ownData(value, key);
      defineSafe(
        result,
        sanitizeString(key, state),
        sanitizeUnknown(
          raw === MISSING ? UNREADABLE_VALUE : raw,
          state,
          depth + 1,
          insideCause || (!insideParameters && CAUSE_KEYS.has(normalizedKey)),
          insideParameters || PARAMETER_KEYS.has(normalizedKey)
        )
      );
    }
  } catch {
    defineSafe(result, "unreadable", UNREADABLE_VALUE);
  }
  return result;
}

function copySafeErrorKeys(error: Error, target: object): void {
  for (const key of SAFE_ERROR_KEYS) {
    const filtered = filterSafeErrorProperty(key, ownValue(error, key));
    if (filtered !== undefined) defineSafe(target, key, filtered);
  }
}

function copyProviderDetails(
  error: Error,
  target: object,
  state: SanitizeState
): void {
  for (const key of ["detail", "hint"] as const) {
    const value = ownValue(error, key);
    if (typeof value === "string")
      defineSafe(target, key, sanitizeDiagnosticText(value, state));
  }
}

function sanitizeError(
  error: Error,
  state: SanitizeState,
  depth: number,
  redactMessage: boolean
): Error {
  if (depth > MAX_DEPTH) return new Error(TRUNCATED_VALUE);
  if (state.s.has(error)) return new Error(CIRCULAR_VALUE);
  state.s.add(error);

  const trusted = redactMessage ? undefined : TRUSTED_SNAPSHOTS.get(error);
  const providerMessage = state.d.includeProviderDetails
    ? ownValue(error, "message")
    : undefined;
  const sanitized = new Error(
    !trusted && typeof providerMessage === "string"
      ? sanitizeDiagnosticText(providerMessage, state)
      : redactMessage
        ? REDACTED_CAUSE_MESSAGE
        : trusted
          ? sanitizeString(trusted.m, state)
          : REDACTED_ERROR_MESSAGE
  );
  sanitized.name = trusted ? sanitizeString(trusted.n, state) : "Error";
  sanitized.stack = undefined;
  if (state.d.includeProviderDetails && !trusted) {
    copyProviderDetails(error, sanitized, state);
  }

  const set = (key: string, value: unknown) =>
    defineSafe(sanitized, key, value);
  if (trusted) {
    set("code", trusted.k);
    if (trusted.p !== undefined) set("prismaCode", trusted.p);
    set("meta", trustedMetaWithRecordSeriesProgress(error, trusted, state.d));
    set("timestamp", trusted.ts);
    registerTrustedError(sanitized, {
      cause: trusted.c,
      code: trusted.k,
      disclosure: state.d,
      message: trusted.m,
      meta: trusted.t,
      name: trusted.n,
      prismaCode: trusted.p,
      timestamp: new Date(trusted.ts),
      validation: trusted.v,
    });
    Object.defineProperty(sanitized, "toJSON", {
      value: () => serializeTrustedError(sanitized),
    });
    const progress = getTrustedRecordSeriesProgress(error);
    if (progress) registerTrustedRecordSeriesProgress(sanitized, progress);
  } else {
    copySafeErrorKeys(error, sanitized);
  }

  const nested = trusted?.c ?? getNestedCause(error);
  if (nested) {
    const safeCause = sanitizeError(nested, state, depth + 1, true);
    set("cause", safeCause);
    set("originalCause", safeCause);
  }
  return sanitized;
}

function safeProgressInteger(value: unknown): number | undefined {
  return intIn(value, 0, Number.MAX_SAFE_INTEGER);
}

function readTypedArray<T>(
  value: unknown,
  maxLength: number,
  bounded: boolean,
  read: (item: unknown) => T | undefined
): T[] | undefined {
  if (!isArrayValue(value)) return undefined;
  const rawLength = safeArrayLength(value);
  if (bounded && rawLength > maxLength) return undefined;
  const length = bounded ? rawLength : Math.min(rawLength, maxLength);
  const items: T[] = [];
  for (let index = 0; index < length; index += 1) {
    const item = read(ownData(value, String(index)));
    if (item === undefined) return undefined;
    items.push(item);
  }
  return items;
}

function trustedMetaWithRecordSeriesProgress(
  error: Error,
  snapshot: TrustedErrorSnapshot,
  disclosure: DiagnosticDisclosure = snapshot.d
): Record<string, unknown> {
  const meta = sanitizeErrorMetadata(snapshot.t, disclosure);
  const progress = getTrustedRecordSeriesProgress(error);
  if (progress) defineSafe(meta, "recordSeriesProgress", progress);
  return meta;
}

function sanitizeStringArray(value: unknown): string[] | undefined {
  return readTypedArray(value, MAX_DIAGNOSTIC_ARRAY_LENGTH, false, (item) =>
    typeof item === "string" ? item : undefined
  );
}

function serializeError(
  error: Error,
  state: SanitizeState,
  depth: number
): Record<string, unknown> {
  const serialized = createSafeRecord();
  const set = (key: string, value: unknown) =>
    defineSafe(serialized, key, value);
  if (state.s.has(error)) {
    set("name", "Error");
    set("message", CIRCULAR_VALUE);
    return serialized;
  }
  state.s.add(error);
  set("name", safeErrorString(error, "name", state));
  set("message", safeErrorString(error, "message", state));
  copySafeErrorKeys(error, serialized);
  if (state.d.includeProviderDetails) {
    copyProviderDetails(error, serialized, state);
  }
  const meta = safeRead(error, "meta");
  if (isRecord(meta)) {
    set("meta", sanitizeUnknown(meta, state, depth + 1, true, false));
  }
  const nested = getNestedCause(error);
  if (nested && depth < MAX_DEPTH) {
    set("cause", serializeError(nested, state, depth + 1));
  }
  return serialized;
}
