import {
  attachRecordSeriesProgress,
  CheckConstraintError,
  ClientInitializationError,
  ConnectionError,
  type DiagnosticDisclosure,
  FeatureNotSupportedError,
  ForeignKeyError,
  getTrustedRecordSeriesProgress,
  isVibORMError,
  NESTED_WRITE_ASSERTION_FLOOR_MESSAGE,
  NestedWriteAssertionError,
  NotNullConstraintError,
  QueryError,
  type QueryErrorCode,
  TransactionError,
  type TransactionErrorCode,
  UniqueConstraintError,
  ValueTooLongError,
  type VibORMError,
  VibORMErrorCode,
  type VibORMErrorMeta,
} from "@errors";
import {
  attachExecutionContext,
  buildMeta,
  type DriverErrorContext,
  type DriverErrorShape,
  readProperty,
  transferSuppressedFailureEvidence,
} from "./driver-error-context";
import type { BatchQuery, Dialect } from "./types";

// Stop at ":" so D1's "users.email: SQLITE_CONSTRAINT" suffix isn't captured
const BUN_SQL_STATE_PATTERN = /^[0-9A-Z]{5}$/;
const PROVIDER_CONNECTION_CODE_PATTERN =
  /^(?:CONNECTION_(?:CLOSED|DESTROYED|ENDED)$|ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EPIPE$|ERR_POSTGRES_CONNECTION_|08[0-9A-Z]{3}$|57P0[123]$)/;
const SQLITE_CONSTRAINT_COLUMNS_PATTERN = /constraint failed: ([^:]+)/;
// node-postgres (and the pg-compatible Neon pool) give a connection that
// dropped under a statement, and every use of that client after it, no code:
// only these messages. Unrecognized, both read as a refused statement (V2001).
const POSTGRES_CONNECTION_LOST_MESSAGES = new Set([
  "Connection terminated unexpectedly",
  "Client has encountered a connection error and is not queryable",
]);
// Symbolic BUSY/LOCKED codes are the exact base name or an underscore-delimited
// extended family member. The delimiter is load-bearing: startsWith accepted
// unrelated provider codes such as SQLITE_BUSYWORK and SQLITE_LOCKEDNESS.
const SQLITE_CONTENTION_NAME_PATTERN =
  /^SQLITE_(?:BUSY|LOCKED)(?:_[A-Z0-9]+)*$/;
const ASCII_PROVIDER_SYMBOL_PATTERN = /[A-Za-z0-9_]+/g;
// An extended result code is `base | (sub << 8)`, so the whole family keeps its
// base in the low byte. That byte alone proves nothing across providers —
// MySQL errno 1029 also ends in 5 — so numeric recognition needs the dialect.
const SQLITE_BASE_CODE_MASK = 0xff;
const SQLITE_BUSY_BASE_CODE = 5;
const SQLITE_LOCKED_BASE_CODE = 6;
const MYSQL_ERRNO_IN_MESSAGE_PATTERN = /\(errno (\d+)\)/;
// Batch-plan assertions (adapter.assertions) fail on purpose with a
// dialect-specific trick: division by zero on PG (SQLSTATE 22012), invalid
// JSON on MySQL (errno 3141), and an invalid path naming the assertion on
// SQLite. A view or trigger can raise "malformed JSON" with no visible
// JSON expression in the dispatched SQL. Only the named path is evidence.
export const ASSERTION_MARKER = "__viborm_assert__";
/**
 * A write judging the row it produces (`adapter.assertions.holds`) carries
 * this alias, and fails on its own refusal: the sentinel text its guard
 * names (PostgreSQL, SQLite: in the message) or, on MySQL, the invalid path
 * its sentinel is (errno 3143). Nothing else the statement raises is a
 * refusal, so a caller's division by zero or invalid JSON in it stays the
 * provider's failure (E5.6).
 */
export const JUDGEMENT_MARKER = "__viborm_judged__";
const REFUSAL_SENTINEL = "__viborm_refused__";
const MYSQL_INVALID_JSON_PATH = 3143;
const POSTGRES_DIVISION_BY_ZERO = "22012";
const MYSQL_INVALID_JSON_TEXT = 3141;

// Keep only the rendered SQL for the lifetime of a failed
// batch. Prepared SQL may differ from what the provider actually received.
export const failedBatchSql = new WeakMap<
  readonly BatchQuery[],
  { sql: string }[]
>();

/**
 * SQLite's invalid path names its assertion, SurrealDB raises no batch assertion,
 * and Snowflake runs no batch.
 */
type NoAssertionCollision =
  | "surrealql"
  | "snowflake"
  | "bigquery"
  | "clickhouse"
  | "sqlite";

// Every other dialect states its signature: one added to `Dialect` does not
// compile until it is here or above. Checked by the type only, so the
// dialects above cost an application no byte.
const FOREIGN_ASSERTION_SIGNATURE: Readonly<Partial<Record<Dialect, RegExp>>> =
  {
    postgresql: /[/%]/,
    mysql: /json|->/i,
  } satisfies Record<Exclude<Dialect, NoAssertionCollision>, RegExp>;

/**
 * Report whether an ordinary statement can raise the same provider error as a
 * batch assertion. Assertion statements carry {@link ASSERTION_MARKER}; all
 * other statements are checked against the executing dialect's failure
 * signature. With an ownership set, assertions outside that set also collide.
 * A conservative match leaves the raw provider error unattributed.
 */
export function batchMayContainAssertionCollision(
  statements: readonly BatchQuery[],
  dialect: Dialect,
  ownedAssertions?: ReadonlySet<number>
): boolean {
  const signature = FOREIGN_ASSERTION_SIGNATURE[dialect];
  for (const [index, statement] of (
    failedBatchSql.get(statements) ?? statements
  ).entries()) {
    if (
      statement.sql.includes(ASSERTION_MARKER) ||
      statement.sql.includes(JUDGEMENT_MARKER)
    ) {
      if (ownedAssertions && !ownedAssertions.has(index)) return true;
      continue;
    }
    if (signature?.test(statement.sql)) return true;
  }
  return false;
}

const ASSERTION_MESSAGE_PATTERN = /division by zero|Invalid JSON text/;
const SQLITE_ASSERTION_PATH =
  /(?:bad JSON path:|JSON path error near) '__viborm_assert__'/;

function isSQLiteContentionResultCode(
  value: string | number | undefined
): boolean {
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    return false;
  }
  // biome-ignore lint/suspicious/noBitwiseOperators: SQLite defines an extended result code as `base | (sub << 8)`.
  const base = value & SQLITE_BASE_CODE_MASK;
  return base === SQLITE_BUSY_BASE_CODE || base === SQLITE_LOCKED_BASE_CODE;
}

/**
 * Report whether a provider error is SQLite lock contention, across the three
 * shapes drivers use: an extended symbolic code, an extended numeric result
 * code, or a message carrying the symbol (D1, libsql).
 */
function isSQLiteContention(
  code: string | number | undefined,
  errno: number | undefined,
  message: string,
  dialect: Dialect | undefined
): boolean {
  if (dialect !== "sqlite") return false;
  if (typeof code === "string" && SQLITE_CONTENTION_NAME_PATTERN.test(code))
    return true;
  if (isSQLiteContentionResultCode(code) || isSQLiteContentionResultCode(errno))
    return true;
  for (const match of message.matchAll(ASCII_PROVIDER_SYMBOL_PATTERN)) {
    if (SQLITE_CONTENTION_NAME_PATTERN.test(match[0])) return true;
  }
  return false;
}

/**
 * A recognized failure's class, called with one options shape. `QueryError`
 * is not one: it is the unrecognized fallback, and its `code` family differs.
 */
type FailureClass = new (
  message: string,
  options: {
    cause: Error;
    code: TransactionErrorCode | undefined;
    diagnostics: DiagnosticDisclosure | undefined;
    meta: VibORMErrorMeta;
  }
) => DriverFailure;

/** What one recognized provider failure becomes: class, message, and code when the class has a family. */
type FailureConstruction = readonly [
  failure: FailureClass,
  message: string,
  code?: TransactionErrorCode | undefined,
  ...rest: unknown[],
];

type ProviderFailure = readonly [
  failure: FailureClass,
  message: string,
  code: TransactionErrorCode | undefined,
  /** PostgreSQL SQLSTATEs and SQLite extended symbolic codes, matched against `code`. */
  providerCodes: readonly unknown[],
  /** MySQL errnos, matched against `errno`. */
  mysqlErrnos?: readonly unknown[],
  /** MySQL symbolic names, matched against `code`. */
  mysqlNames?: readonly unknown[],
  /** A fragment (or list of fragments) of the SQLite message that names this failure. */
  sqliteMessage?: string | readonly string[],
  /** Whether that SQLite message lists the failing columns. */
  sqliteColumns?: true,
];

const ASSERTION_FAILURE: FailureConstruction = [
  NestedWriteAssertionError,
  NESTED_WRITE_ASSERTION_FLOOR_MESSAGE,
];
// SQLite lock refusal is contention, not proof of a deadlock.
const SQLITE_CONTENTION_FAILURE: FailureConstruction = [
  TransactionError,
  "Database is locked",
  VibORMErrorCode.TRANSACTION_CONTENTION,
];

/**
 * The recognized provider failures. Precedence is the table read three times:
 * every row's provider code first, then every row's MySQL errno or name, then
 * (after SQLite lock contention) every row's SQLite message fragment. Within a
 * pass, the earlier row wins, so a MySQL errno outranks a later row's name.
 */
const PROVIDER_FAILURES: readonly ProviderFailure[] = [
  [
    UniqueConstraintError,
    "Unique constraint violation",
    undefined,
    ["23505", "SQLITE_CONSTRAINT_UNIQUE", "SQLITE_CONSTRAINT_PRIMARYKEY"],
    [1062, 1586],
    ["ER_DUP_ENTRY", "ER_DUP_ENTRY_WITH_KEY_NAME"],
    ["UNIQUE constraint failed", "PRIMARY KEY constraint failed"],
    true,
  ],
  [
    ForeignKeyError,
    "Foreign key constraint violation",
    undefined,
    ["23503", "23001", "SQLITE_CONSTRAINT_FOREIGNKEY"],
    [1452, 1451],
    ["ER_NO_REFERENCED_ROW_2", "ER_ROW_IS_REFERENCED_2"],
    "FOREIGN KEY constraint failed",
  ],
  [
    NotNullConstraintError,
    "Not-null constraint violation",
    undefined,
    ["23502", "SQLITE_CONSTRAINT_NOTNULL"],
    [1048, 1263, 1364],
    ["ER_BAD_NULL_ERROR", "ER_WARN_NULL_TO_NOTNULL", "ER_NO_DEFAULT_FOR_FIELD"],
    "NOT NULL constraint failed",
    true,
  ],
  [
    CheckConstraintError,
    "Check constraint violation",
    undefined,
    ["23514", "SQLITE_CONSTRAINT_CHECK"],
    [3819, 4025],
    ["ER_CHECK_CONSTRAINT_VIOLATED", "ER_CONSTRAINT_FAILED"],
    "CHECK constraint failed",
  ],
  [
    ValueTooLongError,
    "Value too long for column type",
    undefined,
    ["22001"],
    [1406],
    ["ER_DATA_TOO_LONG"],
  ],
  [
    TransactionError,
    "Transaction serialization failure",
    VibORMErrorCode.SERIALIZATION_FAILURE,
    ["40001"],
  ],
  [
    TransactionError,
    "Database lock is unavailable",
    VibORMErrorCode.TRANSACTION_CONTENTION,
    ["55P03"],
  ],
  [
    TransactionError,
    "Transaction deadlock detected",
    VibORMErrorCode.DEADLOCK,
    ["40P01"],
    [1213],
    ["ER_LOCK_DEADLOCK"],
  ],
];

/**
 * Every error class {@link mapProviderError} constructs — the driver layer's failure
 * vocabulary, named so it is visible at the call sites instead of erased to `Error`.
 *
 * The members are disjoint by `code` — each class carries its literal — so this union is a
 * discriminated union: `if (failure.code === VibORMErrorCode.UNIQUE_CONSTRAINT)` selects
 * `UniqueConstraintError`, and an exhaustive `switch` over the codes bottoms out at `never`.
 *
 * `mapProviderError` is annotated with it, which is the point: adding a ninth class to the
 * mapper without adding it here is a compile error, not a silently widened return.
 */
export type DriverFailure =
  | ClientInitializationError
  | CheckConstraintError
  | ConnectionError
  | ForeignKeyError
  | NestedWriteAssertionError
  | NotNullConstraintError
  | QueryError
  | TransactionError
  | UniqueConstraintError
  | ValueTooLongError;

const codeSet = (codes: string): ReadonlySet<string> =>
  new Set(codes.split(" "));

const CONFIG_CODES = codeSet(
  "28P01 28000 3D000 ER_ACCESS_DENIED_ERROR ER_BAD_DB_ERROR"
);
const CAPACITY_CODES = codeSet(
  "53300 ER_CON_COUNT_ERROR ER_TOO_MANY_USER_CONNECTIONS"
);

const QUERY_FAILURES: readonly (readonly [
  string,
  QueryErrorCode,
  ReadonlySet<string>,
  readonly number[],
  RegExp?,
])[] = [
  [
    "Table or column not found",
    VibORMErrorCode.QUERY_SCHEMA_MISMATCH,
    codeSet("42P01 42703 ER_NO_SUCH_TABLE ER_BAD_FIELD_ERROR"),
    [1146, 1054],
    /no such (?:table|column):|has no column named/,
  ],
  [
    "Numeric value out of range",
    VibORMErrorCode.QUERY_OUT_OF_RANGE,
    codeSet("22003 ER_WARN_DATA_OUT_OF_RANGE ER_DATA_OUT_OF_RANGE"),
    [1264, 1690],
    /integer overflow/,
  ],
  [
    "Query timed out",
    VibORMErrorCode.QUERY_TIMEOUT,
    codeSet("57014 ER_LOCK_WAIT_TIMEOUT QUERY_TIMEOUT"),
    [1205],
  ],
];

const UNKNOWN_PROVIDER_ERROR = "Unknown provider error";

const matchesCode = (
  code: string | number | undefined,
  errno: number | undefined,
  codes: ReadonlySet<string>,
  a: number,
  b: number
): boolean =>
  (typeof code === "string" && codes.has(code)) || errno === a || errno === b;

const isConfigurationFailure = (
  code: string | number | undefined,
  errno?: number
): boolean => matchesCode(code, errno, CONFIG_CODES, 1045, 1049);

const isConnectionCapacityFailure = (
  code: string | number | undefined,
  errno?: number
): boolean => matchesCode(code, errno, CAPACITY_CODES, 1040, 1203);

function configurationFailure(
  cause: Error,
  context: DriverErrorContext,
  meta: VibORMErrorMeta
): ClientInitializationError {
  return new ClientInitializationError("Database auth/config failed", {
    cause,
    meta,
    diagnostics: context.diagnostics,
  });
}

function extractProviderInfo(error: unknown, context: DriverErrorContext) {
  const cause = toError(error);
  const rawMessage = getErrorMessage(cause);
  const dbError = readDriverErrorShape(error);
  const meta = buildMeta(dbError, context, rawMessage);
  return { cause, rawMessage, dbError, meta };
}

function connectionError(
  code: string | number | undefined,
  cause: Error,
  context: DriverErrorContext,
  meta: VibORMErrorMeta,
  message: string,
  capacity = false
): ConnectionError {
  return new ConnectionError(
    capacity ? "Connection capacity exhausted" : message,
    {
      cause,
      diagnostics: context.diagnostics,
      meta,
      code: capacity
        ? VibORMErrorCode.CONNECTION_CAPACITY
        : code === "ETIMEDOUT"
          ? VibORMErrorCode.CONNECTION_TIMEOUT
          : VibORMErrorCode.CONNECTION_FAILED,
    }
  );
}

/**
 * What {@link normalizeDriverError} can hand back.
 *
 * Two arms, and the type is the union of both. A raw provider error is mapped to a
 * {@link DriverFailure}. An error that is ALREADY a VibORM error is passed through with
 * execution context attached — and that arm is honestly `VibORMError`, not `DriverFailure`:
 * the incoming error can be any VibORM error the layers above threw (a `ValidationError`, an
 * engine refusal), `attachExecutionContext` clones it under its own class, and a stateful
 * class it cannot rebuild degrades to the base `VibORMError` (`driver-error-context.ts`).
 * Typing the whole function `DriverFailure` would be a claim this arm cannot keep.
 */
export type NormalizedDriverError = DriverFailure | VibORMError;

export function normalizeDriverError(
  error: unknown,
  context: DriverErrorContext
): NormalizedDriverError {
  if (isKnownVibORMError(error)) {
    const normalized = attachExecutionContext(error, context);
    const progress = getTrustedRecordSeriesProgress(error);
    return progress
      ? attachRecordSeriesProgress(normalized, progress)
      : normalized;
  }
  return mapProviderError(error, context);
}

/**
 * Map a raw provider error onto the {@link DriverFailure} vocabulary. Split out of
 * {@link normalizeDriverError} so the constructed union has a return type to be checked
 * against — the passthrough arm above cannot carry that annotation, and a function has one
 * return type. {@link recognizeProviderFailure} decides which failure it is; this is the
 * one place it is constructed.
 */
function mapProviderError(
  error: unknown,
  context: DriverErrorContext
): DriverFailure {
  const { cause, rawMessage, dbError, meta } = extractProviderInfo(
    error,
    context
  );
  const stringErrno = dbError.stringErrno;
  const bunSqlState =
    context.driverName === "bun-sql" &&
    typeof dbError.code === "string" &&
    dbError.code.startsWith("ERR_POSTGRES") &&
    BUN_SQL_STATE_PATTERN.test(stringErrno ?? "")
      ? stringErrno
      : undefined;
  const code = bunSqlState ?? dbError.sqlstate ?? dbError.code;
  if (bunSqlState) meta.providerCode = bunSqlState;
  const errno = dbError.errno ?? parseMessageErrno(rawMessage);
  const base = { cause, diagnostics: context.diagnostics, meta };
  let failure: DriverFailure;
  if (isConfigurationFailure(code, dbError.errno)) {
    failure = configurationFailure(cause, context, meta);
  } else if (
    (code === undefined &&
      context.dialect === "postgresql" &&
      POSTGRES_CONNECTION_LOST_MESSAGES.has(rawMessage)) ||
    (typeof code === "string" && PROVIDER_CONNECTION_CODE_PATTERN.test(code))
  ) {
    failure = connectionError(
      code,
      cause,
      context,
      meta,
      "Database connection failed"
    );
  } else {
    if (errno !== undefined && meta.providerErrno === undefined)
      meta.providerErrno = errno;
    const isStr = typeof code === "string";
    const isSqlite = context.dialect === "sqlite";
    if (isConnectionCapacityFailure(code, errno)) {
      failure = connectionError(code, cause, context, meta, "", true);
    } else {
      const queryMatch = QUERY_FAILURES.find(
        ([, , codes, errnos, sqlitePattern]) =>
          (isStr && codes.has(code)) ||
          (errno !== undefined && errnos.includes(errno)) ||
          (isSqlite && sqlitePattern?.test(rawMessage) === true)
      );
      if (queryMatch) {
        failure = new QueryError(queryMatch[0], {
          ...base,
          code: queryMatch[1],
        });
      } else {
        const recognized = recognizeProviderFailure(
          code,
          errno,
          rawMessage,
          meta,
          context
        );
        failure = recognized
          ? new recognized[0](recognized[1], { ...base, code: recognized[2] })
          : new QueryError("Query execution failed", base);
      }
    }
  }
  transferSuppressedFailureEvidence(error, failure);
  return failure;
}

/**
 * Which failure a raw provider error is. An assertion statement's own failure
 * comes first; then {@link PROVIDER_FAILURES} in its three passes, with SQLite
 * lock contention before the SQLite message pass. Anything else is not
 * recognized.
 */
function recognizeProviderFailure(
  code: string | number | undefined,
  errno: number | undefined,
  message: string,
  meta: VibORMErrorMeta,
  context: DriverErrorContext
): FailureConstruction | undefined {
  if (
    (context.query?.includes(JUDGEMENT_MARKER) &&
      (message.includes(REFUSAL_SENTINEL) ||
        errno === MYSQL_INVALID_JSON_PATH ||
        code === "ER_INVALID_JSON_PATH")) ||
    (context.query?.includes(ASSERTION_MARKER) &&
      (context.dialect === "sqlite"
        ? SQLITE_ASSERTION_PATH.test(message)
        : code === POSTGRES_DIVISION_BY_ZERO ||
          code === "ER_INVALID_JSON_TEXT_IN_PARAM" ||
          errno === MYSQL_INVALID_JSON_TEXT ||
          ASSERTION_MESSAGE_PATTERN.test(message)))
  ) {
    return ASSERTION_FAILURE;
  }
  const recognized =
    PROVIDER_FAILURES.find((row) => row[3].includes(code)) ??
    PROVIDER_FAILURES.find(
      (row) => row[4]?.includes(errno) || row[5]?.includes(code)
    );
  if (recognized) {
    if (recognized[7] && typeof code === "string" && code.startsWith("SQLITE_"))
      attachSQLiteColumns(message, meta);
    return recognized;
  }
  if (isSQLiteContention(code, errno, message, context.dialect)) {
    return SQLITE_CONTENTION_FAILURE;
  }
  if (
    (context.dialect !== undefined && context.dialect !== "sqlite") ||
    code === "SQLITE_ERROR"
  ) {
    return undefined;
  }
  return findSQLiteMessageFailure(message, meta);
}

/**
 * What {@link normalizeDriverConnectionError} can hand back — the connection variant of
 * {@link NormalizedDriverError}. The constructed arm is exactly {@link ConnectionError}; the
 * passthrough arm is `VibORMError` for the same two reasons documented there.
 */
export type NormalizedConnectionError = ConnectionError | VibORMError;

export function normalizeDriverConnectionError(
  error: unknown,
  context: DriverErrorContext,
  message = "Database connection failed"
): NormalizedConnectionError {
  if (isKnownVibORMError(error)) {
    return attachExecutionContext(error, context);
  }

  const { cause, rawMessage, dbError, meta } = extractProviderInfo(
    error,
    context
  );
  const errno = dbError.errno ?? parseMessageErrno(rawMessage);
  if (errno !== undefined && meta.providerErrno === undefined) {
    meta.providerErrno = errno;
  }
  const code = dbError.sqlstate ?? dbError.code;
  const failure: DriverFailure = isConfigurationFailure(code, errno)
    ? configurationFailure(cause, context, meta)
    : connectionError(
        code,
        cause,
        context,
        meta,
        message,
        isConnectionCapacityFailure(code, errno)
      );
  transferSuppressedFailureEvidence(error, failure);
  return failure;
}

const safe = <T>(fn: () => T, fallback: T): T => {
  try {
    return fn();
  } catch {
    return fallback;
  }
};

function isKnownVibORMError(error: unknown): error is VibORMError {
  return safe(() => isVibORMError(error), false);
}

const toError = (error: unknown): Error =>
  safe(() => (error instanceof Error ? error : undefined), undefined) ??
  new Error(UNKNOWN_PROVIDER_ERROR);

const getErrorMessage = (error: Error): string =>
  safe(
    () =>
      typeof error.message === "string"
        ? error.message
        : UNKNOWN_PROVIDER_ERROR,
    UNKNOWN_PROVIDER_ERROR
  );

const isObjectLike = (value: unknown): value is object =>
  value !== null && (typeof value === "object" || typeof value === "function");

const SHAPE_STR_KEYS =
  "constraint table column constraint_name table_name column_name sqlState sqlstate".split(
    " "
  );
const SHAPE_SN_KEYS = ["code", "status", "statusCode"];

function readDriverErrorShape(error: unknown): DriverErrorShape {
  if (!isObjectLike(error)) return {};
  const body = readProperty(error, "body");
  const errno = readProperty(error, "errno");
  const out: DriverErrorShape = {
    bodyCode: isObjectLike(body) ? readStringOrNumber(body, "code") : undefined,
    errno: typeof errno === "number" ? errno : undefined,
    stringErrno: typeof errno === "string" ? errno : undefined,
  };
  for (const key of SHAPE_STR_KEYS) {
    const member = readProperty(error, key);
    if (typeof member === "string") Reflect.set(out, key, member);
  }
  for (const key of SHAPE_SN_KEYS) {
    const member = readStringOrNumber(error, key);
    if (member !== undefined) Reflect.set(out, key, member);
  }
  return out;
}

function readStringOrNumber(
  value: object,
  key: string
): string | number | undefined {
  const member = readProperty(value, key);
  return typeof member === "string" || typeof member === "number"
    ? member
    : undefined;
}

function parseMessageErrno(message: string): number | undefined {
  const m = MYSQL_ERRNO_IN_MESSAGE_PATTERN.exec(message)?.[1];
  return m ? +m : undefined;
}

/**
 * The first row whose SQLite message fragment the provider message carries, in
 * table order. UNIQUE and NOT NULL messages also name their columns.
 */
function findSQLiteMessageFailure(
  message: string,
  meta: VibORMErrorMeta
): ProviderFailure | undefined {
  const row = PROVIDER_FAILURES.find((candidate) => {
    const fragment = candidate[6];
    if (!fragment) return false;
    return typeof fragment === "string"
      ? message.includes(fragment)
      : fragment.some((entry) => message.includes(entry));
  });
  if (row?.[7]) attachSQLiteColumns(message, meta);
  return row;
}

const SQLITE_IDENT_SRC = String.raw`(?:"(?:[^"]|"")*"|\`(?:[^\`]|\`\`)*\`|\[[^\]]+\]|[A-Za-z_][A-Za-z0-9_$]*)`;
const SQLITE_PATH_SRC = `${SQLITE_IDENT_SRC}(?:\\s*\\.\\s*${SQLITE_IDENT_SRC})*`;
const SQLITE_LIST_RE = new RegExp(
  `^\\s*${SQLITE_PATH_SRC}(?:\\s*,\\s*${SQLITE_PATH_SRC})*\\s*$`
);
const SQLITE_PATH_RE = new RegExp(SQLITE_PATH_SRC, "g");
const SQLITE_IDENT_RE = new RegExp(SQLITE_IDENT_SRC, "g");

function attachSQLiteColumns(message: string, meta: VibORMErrorMeta): void {
  const match = SQLITE_CONSTRAINT_COLUMNS_PATTERN.exec(message);
  if (!(match?.[1] && SQLITE_LIST_RE.test(match[1]))) return;
  const paths = match[1].match(SQLITE_PATH_RE);
  if (!paths) return;
  const columns: string[] = [];
  const tables = new Set<string>();
  for (const qualified of paths) {
    const parts = qualified.match(SQLITE_IDENT_RE);
    if (!parts?.length) return;
    const names = parts.map((part) => {
      const q = part[0];
      if (q === '"' || q === "`") return part.slice(1, -1).replaceAll(q + q, q);
      return q === "[" ? part.slice(1, -1) : part;
    });
    const column = names.pop();
    if (column === undefined) return;
    columns.push(column);
    if (names.length) tables.add(names.join("."));
  }
  meta.columns = columns;
  if (tables.size === 1) meta.table = tables.values().next().value;
}

/** GoogleSQL REST reasons. Only the BigQuery entry imports this mapper. */
export function bigQueryFailure(
  status: number,
  reason: string | undefined,
  detail: string
): VibORMError {
  const options = {
    meta: { driver: "bigquery", providerCode: reason, status },
    cause: new Error(detail),
  };
  switch (reason) {
    case "notFound":
      return new QueryError("BigQuery object not found", {
        ...options,
        code: VibORMErrorCode.QUERY_SCHEMA_MISMATCH,
      });
    case "duplicate":
      return new UniqueConstraintError("Duplicate BigQuery resource", options);
    case "accessDenied":
    case "invalidCredentials":
      return new ClientInitializationError("BigQuery access denied", options);
    case "invalidQuery":
      return new QueryError("Invalid BigQuery query", {
        ...options,
        code: VibORMErrorCode.QUERY_SYNTAX,
      });
    case "billingTierLimitExceeded":
    case "bytesBilledLimitExceeded":
    case "resourcesExceeded":
      return new QueryError("BigQuery billing or resource limit exceeded", {
        ...options,
        code: VibORMErrorCode.QUERY_OUT_OF_RANGE,
      });
    case "jobTimeout":
    case "timeout":
      return new QueryError("BigQuery query timed out", {
        ...options,
        code: VibORMErrorCode.QUERY_TIMEOUT,
      });
    case "rateLimitExceeded":
    case "jobRateLimitExceeded":
    case "quotaExceeded":
      return new ConnectionError("BigQuery capacity exceeded", {
        ...options,
        code: VibORMErrorCode.CONNECTION_CAPACITY,
      });
    case "backendError":
    case "internalError":
    case "jobBackendError":
    case "jobInternalError":
      return new ConnectionError("BigQuery service unavailable", options);
    default:
      if (status >= 500 || status === 429)
        return new ConnectionError("BigQuery service unavailable", options);
      return new QueryError("BigQuery query failed", options);
  }
}

export function clickHouseFailure(
  status: number,
  providerCode: string | undefined,
  detail: string
): VibORMError {
  const options = {
    meta: { driver: "clickhouse", providerCode, status },
    cause: new Error(detail),
  };
  const query = (message: string, code: QueryErrorCode) =>
    new QueryError(`ClickHouse ${message}`, { ...options, code });
  switch (providerCode) {
    case "192":
    case "193":
    case "194":
    case "497":
    case "516":
      return new ClientInitializationError("ClickHouse access denied", options);
    case "16":
    case "47":
    case "60":
    case "81":
      return query("object not found", VibORMErrorCode.QUERY_SCHEMA_MISMATCH);
    case "62":
      return query("syntax error", VibORMErrorCode.QUERY_SYNTAX);
    case "159":
    case "209":
      return query("query timed out", VibORMErrorCode.QUERY_TIMEOUT);
    case "201":
    case "202":
    case "241":
    case "395":
    case "396":
      return query(
        "resource limit exceeded",
        VibORMErrorCode.QUERY_OUT_OF_RANGE
      );
    case "164":
      return new FeatureNotSupportedError(
        "clickhouse",
        "readonly",
        "ClickHouse refused a write or a setting change in readonly mode."
      );
    default:
      if (status === 401 || status === 403)
        return new ClientInitializationError(
          "ClickHouse access denied",
          options
        );
      if (status >= 500 || status === 429)
        return new ConnectionError("ClickHouse service unavailable", options);
      return new QueryError("ClickHouse query failed", options);
  }
}
