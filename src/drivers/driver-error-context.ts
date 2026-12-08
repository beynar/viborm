import {
  CacheConfigurationError,
  CacheInvalidKeyError,
  CacheInvalidTTLError,
  CacheOperationNotCacheableError,
  CheckConstraintError,
  ClientInitializationError,
  ConnectionError,
  type DiagnosticDisclosure,
  FeatureNotSupportedError,
  ForbiddenError,
  ForeignKeyError,
  getTrustedErrorCause,
  getTrustedErrorDisclosure,
  InvalidTransactionInputError,
  MigrationError,
  NestedWriteAssertionError,
  NestedWriteError,
  NotFoundError,
  NotNullConstraintError,
  PendingOperationError,
  QueryEngineError,
  QueryError,
  resolveDiagnosticDisclosure,
  sanitizeErrorMetadata,
  TransactionError,
  UniqueConstraintError,
  UnsupportedOperationError,
  ValidationError,
  type ValidationErrorSource,
  ValueTooLongError,
  VibORMError,
  VibORMErrorCode,
  type VibORMErrorMeta,
} from "@errors";
import { OPERATIONS, type Operation } from "@query-engine/types";
import {
  defineSafe,
  isArrayValue,
  isError,
  isRecord,
  isTrustedCode,
  safeArrayLength,
  safeOwnPropertyDescriptor,
  sanitizeSqlState,
} from "../errors/diagnostic-safety";
import { recordErrorSuccessor } from "../errors/logged-errors";
import {
  readSuppressedFailures,
  withSuppressedFailure,
} from "./shared/suppressed-failure";
import { ProviderTransactionContractError } from "./shared/transactions";
import type { Dialect } from "./types";

export interface DriverErrorShape {
  code?: string | number;
  bodyCode?: string | number;
  errno?: number;
  stringErrno?: string;
  constraint?: string;
  table?: string;
  column?: string;
  constraint_name?: string;
  table_name?: string;
  column_name?: string;
  sqlState?: string;
  sqlstate?: string;
  status?: string | number;
  statusCode?: string | number;
}

export interface DriverErrorContext {
  driverName: string;
  /**
   * The SQL family that raised the error, when the normalizing call site knows
   * it. Only numeric provider codes need it: a symbolic name or a message
   * symbol identifies its own provider, but a bare integer does not.
   */
  dialect?: Dialect;
  model?: string;
  operation?: Operation | string;
  correlationId?: string;
  statementIndex?: number;
  query?: string;
  params?: unknown[];
  diagnostics?: DiagnosticDisclosure;
  callsite?: string;
  forceContext?: boolean;
}

const EXECUTION_META_KEYS =
  "driver model operation correlationId callsite query params".split(" ");
const MYSQL_SQLSTATE_IN_MESSAGE_PATTERN = /\(sqlstate ([^)]+)\)/i;
const VITESS_QUERY_TAIL_PATTERN =
  /\s+(?:during query:|(?:\(CallerID:[^)]*\):\s*)?Sql:)[\s\S]*$/i;
const MYSQL_KEY_IN_MESSAGE_PATTERN =
  /.*for key '([^']+)'(?:\s*\(errno \d+\)(?:\s*\(sqlstate [0-9A-Z]{5}\))?)?$/i;
const MYSQL_NOT_NULL_COLUMN_PATTERN =
  /^(?:Column|Field) '([^']+)' (?:cannot be null|doesn't have a default value)$|(?:^|; )NULL supplied to NOT NULL column '([^']+)' at row \d+/;
const CHECK_CONSTRAINT_PATTERN =
  /Check constraint '([^']+)' is violated\.?$|CONSTRAINT `([^`]+)` failed|CHECK constraint failed:\s*(.+)$/;

export function readProperty(value: object, key: string): unknown {
  try {
    return Reflect.get(value, key);
  } catch {
    return undefined;
  }
}

function readErrorSnapshot(
  error: VibORMError,
  diagnostics: DiagnosticDisclosure | undefined
): { snapshot: Record<string, unknown>; meta: VibORMErrorMeta } {
  const snapshot = VibORMError.prototype.toJSON.call(error);
  const snapshotMeta = readProperty(snapshot, "meta");
  return {
    snapshot,
    meta: sanitizeErrorMetadata(
      isRecord(snapshotMeta) ? snapshotMeta : {},
      diagnostics
    ),
  };
}

export function attachExecutionContext(
  error: VibORMError,
  context: DriverErrorContext
): VibORMError {
  const { snapshot, meta: mergedMeta } = readErrorSnapshot(
    error,
    context.diagnostics
  );
  const forceContext = context.forceContext !== false;
  if (!forceContext) {
    if (
      resolveDiagnosticDisclosure(context.diagnostics).includeCallsite &&
      context.callsite
    )
      mergedMeta.callsite = context.callsite;
    return cloneVibORMError(error, mergedMeta, snapshot, context.diagnostics);
  }
  const additions = sanitizeErrorMetadata(
    buildMeta({}, context, ""),
    context.diagnostics
  );
  for (const key of EXECUTION_META_KEYS) {
    Reflect.deleteProperty(mergedMeta, key);
  }
  for (const key of Object.keys(additions)) {
    defineSafe(mergedMeta, key, additions[key]);
  }
  return cloneVibORMError(error, mergedMeta, snapshot, context.diagnostics);
}

function withErrorMeta(
  error: VibORMError,
  update: (meta: VibORMErrorMeta) => boolean
): VibORMError {
  const diagnostics = getTrustedErrorDisclosure(error);
  const { snapshot, meta } = readErrorSnapshot(error, diagnostics);
  return update(meta)
    ? cloneVibORMError(error, meta, snapshot, diagnostics)
    : error;
}

/**
 * Clone one trusted failure with `additions` on the meta keys it lacks, its
 * class, code, cause and disclosure kept: the inner owner of a fact wins.
 */
export function attachMissingMeta(
  error: VibORMError,
  additions: VibORMErrorMeta
): VibORMError {
  return withErrorMeta(error, (meta) => {
    let added = false;
    for (const [key, value] of Object.entries(additions)) {
      if (value === undefined || meta[key] !== undefined) continue;
      meta[key] = value;
      added = true;
    }
    return added;
  });
}

/** Clone one trusted failure with the exact durable write state now known. */
export function attachCommitCertainty(
  error: VibORMError,
  commitCertainty: NonNullable<VibORMErrorMeta["commitCertainty"]>
): VibORMError {
  return withErrorMeta(error, (meta) => {
    meta.commitCertainty = commitCertainty;
    return true;
  });
}

function cloneVibORMError(
  error: VibORMError,
  meta: VibORMErrorMeta,
  snapshot: Record<string, unknown>,
  diagnostics: DiagnosticDisclosure | undefined
): VibORMError {
  // The clone runs only the base constructor under the chosen class.
  // ValidationError owns state that constructor cannot rebuild, so it is
  // rebuilt from its snapshot here; every other class keeps its identity only
  // when it is one VibORM defines without such state.
  let cloneConstructor: unknown = VibORMError;
  if (error instanceof ValidationError) {
    const validationClone = cloneValidationError(
      error,
      snapshot,
      meta,
      diagnostics
    );
    if (validationClone) {
      recordErrorSuccessor(error, validationClone);
      return transferSuppressedFailureEvidence(error, validationClone);
    }
  } else {
    cloneConstructor = getCloneConstructor(error);
  }
  const message =
    typeof snapshot.message === "string"
      ? snapshot.message
      : "VibORM operation failed";
  const code = isVibORMErrorCode(snapshot.code)
    ? snapshot.code
    : VibORMErrorCode.INTERNAL_ERROR;
  const cause = getTrustedErrorCause(error);
  const options = {
    ...(isError(cause) ? { cause } : {}),
    diagnostics,
    meta,
  };
  const newTarget =
    typeof cloneConstructor === "function" ? cloneConstructor : VibORMError;
  let candidate: unknown;
  try {
    candidate = Reflect.construct(
      VibORMError,
      [message, code, options],
      newTarget
    );
  } catch {
    candidate = new VibORMError(message, code, options);
  }
  const clonedError =
    candidate instanceof VibORMError
      ? candidate
      : new VibORMError(message, code, options);
  recordErrorSuccessor(error, clonedError);
  return transferSuppressedFailureEvidence(error, clonedError);
}

/**
 * Carry the evidence a failure retained onto the failure that replaces it, so
 * rebuilding a primary (a clone, a mapped provider error) never drops it.
 */
export function transferSuppressedFailureEvidence(
  source: unknown,
  target: VibORMError
): VibORMError {
  for (const failure of readSuppressedFailures(source)) {
    withSuppressedFailure(target, failure);
  }
  return target;
}

function cloneValidationError(
  error: ValidationError,
  serialized: Record<string, unknown>,
  meta: VibORMErrorMeta,
  diagnostics: DiagnosticDisclosure | undefined
): ValidationError | undefined {
  const source = snapshotValidationSource(readProperty(serialized, "source"));
  const issues = readProperty(serialized, "issues");
  if (!(source && isArrayValue(issues))) return undefined;
  const issueSnapshot = snapshotValidationIssues(issues);
  const cause = getTrustedErrorCause(error);
  return new ValidationError(source, issueSnapshot, {
    ...(isError(cause) ? { cause } : {}),
    diagnostics,
    meta,
  });
}

function snapshotValidationSource(
  value: unknown
): ValidationErrorSource | undefined {
  if (!isRecord(value)) return undefined;
  const str = (key: string) => {
    const member = readProperty(value, key);
    return typeof member === "string" ? member : undefined;
  };
  const opt = (key: string) => {
    const s = str(key);
    return s !== undefined ? { [key]: s } : undefined;
  };
  const kind = readProperty(value, "kind");
  if (kind === "operation") {
    const operation = readProperty(value, "operation");
    return isOperation(operation)
      ? { kind, operation, ...opt("model") }
      : undefined;
  }
  if (kind === "registry") return { kind, ...opt("model"), ...opt("property") };
  if (kind === "schema-builder") {
    const builder = str("builder");
    const path = str("path");
    return builder !== undefined && path !== undefined
      ? { kind, builder, path }
      : undefined;
  }
  if (kind === "json-schema")
    return { kind, ...opt("target"), ...opt("schemaType") };
  return undefined;
}

function snapshotValidationIssues(value: unknown[]): Array<{
  path: string;
  message: string;
}> {
  const issues: Array<{ path: string; message: string }> = [];
  const length = Math.min(safeArrayLength(value), 128);
  for (let index = 0; index < length; index += 1) {
    const descriptor = safeOwnPropertyDescriptor(value, String(index));
    if (!(descriptor && "value" in descriptor && isRecord(descriptor.value))) {
      continue;
    }
    const path = readProperty(descriptor.value, "path");
    const message = readProperty(descriptor.value, "message");
    if (typeof path !== "string" || typeof message !== "string") continue;
    issues.push({ path, message });
  }
  return issues;
}

function isOperation(value: unknown): value is Operation {
  return (
    typeof value === "string" &&
    (OPERATIONS as readonly string[]).includes(value)
  );
}

// Every VibORM error class whose state the base constructor rebuilds, so its
// identity survives cloning. A class outside it — a caller's subclass, which
// may own state no clone can reconstruct, or SchemaValidationError with its
// issues — degrades to the base class rather than a hollow instance that
// passes \`instanceof\` but breaks on its own members. ValidationError is
// absent on purpose: it is rebuilt from its snapshot.
const CLONE_CONSTRUCTORS = [
  CacheConfigurationError,
  CacheInvalidKeyError,
  CacheInvalidTTLError,
  CacheOperationNotCacheableError,
  CheckConstraintError,
  ClientInitializationError,
  ConnectionError,
  FeatureNotSupportedError,
  ForbiddenError,
  ForeignKeyError,
  InvalidTransactionInputError,
  MigrationError,
  NestedWriteAssertionError,
  NestedWriteError,
  NotFoundError,
  NotNullConstraintError,
  PendingOperationError,
  QueryEngineError,
  QueryError,
  TransactionError,
  UniqueConstraintError,
  UnsupportedOperationError,
  ValueTooLongError,
] as const;

function getCloneConstructor(error: VibORMError): unknown {
  try {
    const prototype = Object.getPrototypeOf(error);
    if (prototype === ProviderTransactionContractError.prototype)
      return TransactionError;
    return (
      CLONE_CONSTRUCTORS.find((ctor) => ctor.prototype === prototype) ??
      VibORMError
    );
  } catch {
    return VibORMError;
  }
}

// The code shape rule, not membership in the enum object: reading the enum's
// values would keep the whole object in every bundle, while member accesses
// are inlined. The snapshot already passed the same rule when it was taken.
function isVibORMErrorCode(value: unknown): value is VibORMErrorCode {
  return isTrustedCode(value);
}

export function buildMeta(
  error: DriverErrorShape,
  context: DriverErrorContext,
  message: string
): VibORMErrorMeta {
  const meta: VibORMErrorMeta = { driver: context.driverName };
  const disclosure = resolveDiagnosticDisclosure(context.diagnostics);
  const setIf = (key: string, value: unknown) => {
    if (value) meta[key] = value;
  };

  if (disclosure.includeCallsite) setIf("callsite", context.callsite);
  setIf("model", context.model);
  setIf("operation", context.operation);
  setIf("correlationId", context.correlationId);
  if (context.statementIndex !== undefined)
    meta.statementIndex = context.statementIndex;
  if (disclosure.includeSql && context.query !== undefined)
    meta.query = context.query;
  if (disclosure.includeParams && context.params !== undefined)
    meta.params = context.params;

  const setSN = (key: string, value: unknown) => {
    if (typeof value === "string" || typeof value === "number")
      meta[key] = value;
  };
  const providerCode = error.code ?? error.bodyCode;
  setSN("providerCode", providerCode);
  if (typeof error.errno === "number") meta.providerErrno = error.errno;
  const sqlState =
    error.sqlState ??
    error.sqlstate ??
    sanitizeSqlState(providerCode) ??
    MYSQL_SQLSTATE_IN_MESSAGE_PATTERN.exec(message)?.[1];
  if (typeof sqlState === "string") meta.providerSqlState = sqlState;
  setSN("providerStatus", error.status ?? error.statusCode);

  setIf("constraint", error.constraint ?? error.constraint_name);
  setIf("table", error.table ?? error.table_name);
  const column = error.column ?? error.column_name;
  if (column) meta.columns = [column];

  if (!meta.columns) {
    const nn = MYSQL_NOT_NULL_COLUMN_PATTERN.exec(message);
    const col = nn?.[1] ?? nn?.[2];
    if (col) meta.columns = [col];
  }

  if (!meta.constraint) {
    const keyMessage = message.replace(VITESS_QUERY_TAIL_PATTERN, "");
    const key = MYSQL_KEY_IN_MESSAGE_PATTERN.exec(keyMessage)?.[1];
    if (key) {
      const dot = key.lastIndexOf(".");
      meta.constraint = dot === -1 ? key : key.slice(dot + 1);
      if (dot !== -1 && !meta.table) meta.table = key.slice(0, dot);
    } else {
      const chk = CHECK_CONSTRAINT_PATTERN.exec(message);
      const name = (chk?.[1] ?? chk?.[2] ?? chk?.[3])?.trim();
      if (name) meta.constraint = name;
    }
  }
  return meta;
}
