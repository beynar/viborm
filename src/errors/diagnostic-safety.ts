export interface DiagnosticBudget {
  entries: number;
  characters: number;
}

export const MAX_DIAGNOSTIC_ENTRIES = 256;
export const MAX_DIAGNOSTIC_ARRAY_LENGTH = 128;
export const TRUNCATED_DIAGNOSTIC_VALUE = "[Truncated]";
export const UNREADABLE_DIAGNOSTIC_VALUE = "[Unreadable]";
export const SAFE_ERROR_KEYS = [
  "code",
  "errno",
  "sqlState",
  "sqlstate",
  "status",
  "statusCode",
] as const;

const MAX_STRING_LENGTH = 4096;
const MAX_TOTAL_CHARACTERS = 32_768;
const PROVIDER_STATUS_PATTERN = /^\d{3}$/;
const SQL_STATE_PATTERN = /^[0-9A-Z]{5}$/;
const TRUSTED_CODE_PATTERN = /^V\d{4,5}$/;
const PRISMA_CODE_PATTERN = /^P\d{4}$/;
const SQL_STATE_CLASSES = new Set(
  "0001020308090A0B0F0L0P0Z2021222324252627282B2D2F3438393B3D3F404244535455575872F0HVHYIMP0S0XAXX".match(
    /../g
  )
);
const prefix = (p: string, list: string): string[] =>
  list.split(" ").map((s) => p + s);
const STABLE_PROVIDER_CODES = new Set([
  ..."CONNECTION_CLOSED QUERY_TIMEOUT ABORTED ALREADY_EXISTS CANCELLED DATA_LOSS DEADLINE_EXCEEDED FAILED_PRECONDITION INTERNAL INVALID_ARGUMENT NOT_FOUND OUT_OF_RANGE PERMISSION_DENIED RESOURCE_EXHAUSTED UNAUTHENTICATED UNAVAILABLE UNIMPLEMENTED UNKNOWN".split(
    " "
  ),
  ...prefix(
    "E",
    "ACCES ADDRINUSE ADDRNOTAVAIL AFNOSUPPORT AI_AGAIN ALREADY BADF BUSY CONNABORTED CONNREFUSED CONNRESET EXIST HOSTUNREACH INTR INVAL ISCONN MFILE NETUNREACH NFILE NOENT NOSPC NOTCONN NOTFOUND PERM PIPE ROFS TIMEDOUT"
  ),
  ...prefix(
    "ER_",
    "BAD_FIELD_ERROR BAD_NULL_ERROR CON_COUNT_ERROR DATA_OUT_OF_RANGE NO_SUCH_TABLE TOO_MANY_USER_CONNECTIONS WARN_DATA_OUT_OF_RANGE CHECK_CONSTRAINT_VIOLATED DUP_ENTRY INVALID_JSON_TEXT_IN_PARAM LOCK_DEADLOCK LOCK_WAIT_TIMEOUT NO_REFERENCED_ROW_2 ROW_IS_REFERENCED_2"
  ),
  ...prefix("SQLITE_", "BUSY ERROR LOCKED CONSTRAINT"),
  ...prefix("SQLITE_BUSY_", "RECOVERY SNAPSHOT TIMEOUT"),
  ...prefix("SQLITE_LOCKED_", "SHAREDCACHE VTAB"),
  ...prefix("SQLITE_CONSTRAINT_", "CHECK FOREIGNKEY NOTNULL UNIQUE"),
]);

export function sanitizeBytes(
  value: Uint8Array,
  budget: DiagnosticBudget
): unknown {
  const length = Math.min(
    value.byteLength,
    MAX_DIAGNOSTIC_ARRAY_LENGTH,
    Math.max(0, MAX_DIAGNOSTIC_ENTRIES - budget.entries)
  );
  const result = createSafeRecord();
  defineSafe(result, "type", "binary");
  defineSafe(result, "byteLength", value.byteLength);
  defineSafe(result, "bytes", Array.from(value.subarray(0, length)));
  if (value.byteLength > length) defineSafe(result, "truncated", true);
  budget.entries += length;
  return result;
}

export function sanitizeString(
  value: string,
  budget: DiagnosticBudget
): string {
  const available = Math.max(0, MAX_TOTAL_CHARACTERS - budget.characters);
  const length = Math.min(value.length, MAX_STRING_LENGTH, available);
  budget.characters += length;
  return length === value.length
    ? value
    : `${value.slice(0, length)}${TRUNCATED_DIAGNOSTIC_VALUE}`;
}

export function safeErrorString(
  error: Error,
  key: "name" | "message",
  budget: DiagnosticBudget
): string {
  const value = safeRead(error, key);
  return sanitizeString(typeof value === "string" ? value : "Error", budget);
}

export function getNestedCause(error: Error): Error | undefined {
  const originalCause = safeRead(error, "originalCause");
  if (isError(originalCause)) return originalCause;
  const cause = safeRead(error, "cause");
  return isError(cause) ? cause : undefined;
}

function guard<T>(fn: () => T, fallback: T): T {
  try {
    return fn();
  } catch {
    return fallback;
  }
}

export function safeRead(value: object, key: PropertyKey): unknown {
  return guard(() => Reflect.get(value, key), UNREADABLE_DIAGNOSTIC_VALUE);
}

export function safeHasOwn(value: object, key: PropertyKey): boolean {
  return guard(() => Object.hasOwn(value, key), false);
}

export function safeOwnPropertyDescriptor(
  value: object,
  key: PropertyKey
): PropertyDescriptor | undefined {
  return guard(() => Reflect.getOwnPropertyDescriptor(value, key), undefined);
}

export function isArrayValue(value: unknown): value is unknown[] {
  return guard(() => Array.isArray(value), false);
}

export const intIn = (
  value: unknown,
  min: number,
  max: number
): number | undefined =>
  typeof value === "number" &&
  Number.isSafeInteger(value) &&
  value >= min &&
  value <= max
    ? value
    : undefined;

export function safeArrayLength(value: readonly unknown[]): number {
  return intIn(safeRead(value, "length"), 0, Number.MAX_SAFE_INTEGER) ?? 0;
}

export function createSafeRecord(): Record<string, unknown> {
  return Object.create(null);
}

export function defineSafe(target: object, key: string, value: unknown): void {
  try {
    Object.defineProperty(target, key, {
      configurable: true,
      enumerable: true,
      value,
      writable: true,
    });
  } catch {
    // The sanitizer owns every target, but remain total if the runtime rejects.
  }
}

export function filterSafeErrorProperty(
  key: (typeof SAFE_ERROR_KEYS)[number],
  value: unknown
): string | number | undefined {
  return key === "errno"
    ? sanitizeProviderErrno(value)
    : key === "sqlState" || key === "sqlstate"
      ? sanitizeSqlState(value)
      : key === "status" || key === "statusCode"
        ? sanitizeProviderStatus(value)
        : sanitizeProviderCode(value);
}

export function sanitizeProviderCode(
  value: unknown
): string | number | undefined {
  if (typeof value === "number") return sanitizeProviderErrno(value);
  if (typeof value !== "string" || value.length > 64) return undefined;
  // Any SQLSTATE-shaped code, standard class or not: a provider's own class
  // (PlanetScale Neki's `NK013`, a `RAISE … USING ERRCODE`) is what names
  // its refusal, and `providerSqlState` still admits only standard classes.
  return TRUSTED_CODE_PATTERN.test(value) ||
    SQL_STATE_PATTERN.test(value) ||
    STABLE_PROVIDER_CODES.has(value)
    ? value
    : undefined;
}

export function sanitizeProviderErrno(value: unknown): number | undefined {
  return intIn(value, 0, 2_147_483_647);
}

export function sanitizeSqlState(value: unknown): string | undefined {
  return typeof value === "string" &&
    SQL_STATE_PATTERN.test(value) &&
    SQL_STATE_CLASSES.has(value.slice(0, 2))
    ? value
    : undefined;
}

export function sanitizeProviderStatus(
  value: unknown
): string | number | undefined {
  return (
    intIn(value, 100, 999) ??
    (typeof value === "string" && PROVIDER_STATUS_PATTERN.test(value)
      ? value
      : undefined)
  );
}

/** The one shape rule for a VibORM code: `V` + four or five digits. */
export function isTrustedCode(value: unknown): value is string {
  return typeof value === "string" && TRUSTED_CODE_PATTERN.test(value);
}

export function sanitizeTrustedCode(value: string): string {
  return isTrustedCode(value) ? value : "V9001";
}

/**
 * Prisma compatibility codes are `P` + four digits (P1001, P2002, …). Anything else is
 * dropped rather than echoed, so a hostile `prismaCode` cannot ride into diagnostics.
 */
export function sanitizeTrustedPrismaCode(value: unknown): string | undefined {
  return typeof value === "string" && PRISMA_CODE_PATTERN.test(value)
    ? value
    : undefined;
}

export function boundTrustedString(value: string): string {
  return value.length <= MAX_STRING_LENGTH
    ? value
    : `${value.slice(0, MAX_STRING_LENGTH)}${TRUNCATED_DIAGNOSTIC_VALUE}`;
}

export function safeDateString(value: Date): string {
  return guard(() => {
    const ms = Date.prototype.getTime.call(value);
    return Number.isFinite(ms)
      ? Date.prototype.toISOString.call(value)
      : "Invalid Date";
  }, "Invalid Date");
}

export function freezeDiagnosticValue<T>(value: T): T {
  if (typeof value !== "object" || value === null) return value;
  return guard(() => {
    for (const key of Reflect.ownKeys(value)) {
      const descriptor = safeOwnPropertyDescriptor(value, key);
      if (descriptor && "value" in descriptor)
        freezeDiagnosticValue(descriptor.value);
    }
    return Object.freeze(value);
  }, value);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return guard(
    () => typeof value === "object" && value !== null && !Array.isArray(value),
    false
  );
}

export function isError(value: unknown): value is Error {
  return guard(() => value instanceof Error, false);
}

/**
 * The ONE normalizer for a thrown value that has to become an error's cause.
 *
 * A thrown `Error` stays the cause. Anything else becomes one deterministic
 * `Error` that keeps the thrown value as its own cause and never renders it —
 * rendering runs `toString` on a value chosen by whoever wrote the accessor.
 *
 * TOTAL, which a bare `thrown instanceof Error` is not: `instanceof` walks the
 * prototype chain through `[[GetPrototypeOf]]`, so a Proxy trap that throws
 * makes the TEST fail rather than the value. Every caller runs this inside the
 * `catch` that is building a typed error, so a throw here does not lose the
 * cause — it replaces the typed boundary with the trap's own error, and a
 * caller catching that boundary catches nothing. Driver options, the pinned
 * session, migrations, extensions, the cache and validation all normalize
 * through it rather than each writing the test again.
 */
export function errorCause(thrown: unknown): Error {
  if (isError(thrown)) return thrown;
  return new Error("A non-Error value was thrown.", { cause: thrown });
}

/** Normalize one caught value into an Error without trusting its prototype. */
export function toError(thrown: unknown): Error {
  if (isError(thrown)) return thrown;
  return new Error(describeThrown(thrown), { cause: thrown });
}

function describeThrown(thrown: unknown): string {
  try {
    return String(thrown);
  } catch {
    return `a thrown ${typeof thrown} whose own string conversion threw`;
  }
}
