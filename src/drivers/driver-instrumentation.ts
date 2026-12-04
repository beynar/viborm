/** Driver instrumentation, diagnostics, and provider result middleware. */

import type { EngineFacts } from "@adapters/database-adapter";
import {
  ConnectionError,
  type DiagnosticDisclosure,
  EMPTY_DISCLOSURE,
  TransactionError,
  VibORMErrorCode,
} from "@errors";
import type { UnitKind } from "@extensions/unit-source";
import type { QueryBackend } from "@query-engine/raptor3/shared/query-backend";
import type { Operation } from "@query-engine/types";
import type { Sql } from "@sql";
import { NumberedSql } from "../sql/numbered";
import {
  assertStatementBindParameterCapacity,
  normalizedBindParameterLimit,
} from "./bind-parameter-capacity";
import {
  BATCH_DIAGNOSTIC_PARAMS,
  EMPTY_DIAGNOSTIC_PARAMS,
  snapshotDiagnosticParameters,
} from "./driver-diagnostics";
import {
  normalizeDriverConnectionError,
  normalizeDriverError,
} from "./error-mapping";
import {
  getExecutionCallsite,
  getExecutionExtensionChain,
  snapshotExecutionContext,
} from "./execution-context";
import { readPreparedStatement } from "./prepared-statement-provenance";
import { snapshotProviderParameters } from "./provider-parameter-snapshot";
import { SavepointQueue } from "./savepoint-queue";
import {
  defineImmutableDriverFact,
  type MigrationNamespaceAttestation,
} from "./shared/driver-options";
import type {
  DriverTransactionOptions,
  TransactionOptionSupport,
} from "./shared/transaction-options";
import type {
  BatchQuery,
  Dialect,
  QueryExecutionContext,
  QueryResult,
} from "./types";

// ============================================================
// DRIVER INTERFACE
// ============================================================

/**
 * Driver-level result parsing middleware.
 */
export interface DriverResultParser {
  parseResult?: (
    raw: unknown,
    operation: Operation,
    next: (raw: unknown, operation: Operation) => unknown
  ) => unknown;

  parseRelation?: (
    value: unknown,
    next: (value: unknown) => unknown
  ) => unknown;

  parseField?: (
    value: unknown,
    scalarType: string,
    next: (value: unknown, scalarType: string) => unknown
  ) => unknown;
}

export type { QueryExecutionContext } from "./types";

export interface NestedTransactionObservation {
  f?: Error;
  r: boolean;
}

// ============================================================
// LAZY DRIVER BASE CLASS
// ============================================================

/**
 * Abstract base class for drivers with lazy client initialization.
 *
 * Subclasses must implement:
 * - `initClient()`: Creates the database client
 * - `closeClient()`: Closes the database client
 * - `execute()`: Executes a query (receives client, sql string, params)
 * - `executeRaw()`: Executes raw SQL (receives client, sql string, params)
 * - `runTransaction()`: Runs a transaction with the client
 */
export abstract class DriverInstrumentationBase<TClient, TTransaction> {
  connect?(): Promise<void>;

  /**
   * Whether this driver supports transactions (BEGIN/COMMIT/ROLLBACK).
   * Default: true for most drivers, false for batch-only clients such as D1
   * bindings and Neon HTTP.
   */
  readonly supportsTransactions: boolean = true;

  /**
   * Whether this driver supports native batch execution.
   * Batch execution allows multiple independent queries to be executed atomically.
   * Default: false. Override in drivers with a documented atomic batch API,
   * such as D1 bindings and Neon HTTP.
   */
  readonly supportsBatch: boolean = false;

  /**
   * Whether a native batch can acknowledge its commit before result decoding,
   * so the executor can attribute an exact committed prefix after a later
   * failure. Awaited calls are already sequential and a normalized successful
   * return must be visible to the next awaited call; this stronger capability
   * adds a commit-notification boundary for precise progressive failure
   * attribution before result decoding.
   */
  readonly supportsOrderedCommittedSegments: boolean = false;

  /**
   * Conservative maximum number of values this provider accepts in one bound
   * statement. Query compilation may use this to split an optimization, but it
   * must keep the existing one-row path when the capacity is unknown.
   *
   * When it is unknown, compilation skips the static capacity check and lets the
   * provider own any typed capacity failure for the submitted statement.
   */
  readonly maxBindParametersPerStatement: number | undefined = undefined;

  /**
   * The SQL family this driver speaks. It is a CACHE IDENTITY fact and not only
   * a rendering switch: the official cache derives its scope from this value
   * together with `adapter.namespace` (`database(x)`, `cache/extension.ts`), and a PostgreSQL
   * schema `alpha` and a MySQL database `alpha` spell that qualifier the same
   * way — so the dialect is the only thing separating those two scopes. The
   * adapter reference and the namespace on it are already installed
   * non-writable and non-configurable; installing this one the same way closes
   * the last member of that tuple, and with it the window between constructing
   * a driver and binding its scope in which a relabelled driver would address
   * another store's entries. Client construction's PostgreSQL-target admission
   * reads it once at `create()` too, so an immutable value is also what keeps
   * that refusal from being stepped around after it passed.
   */
  declare readonly dialect: Dialect;
  readonly driverName: string;
  abstract readonly adapter: EngineFacts;
  /**
   * What writes this driver's statements, where its database does not read SQL.
   * Absent, the engine's SQL backend does. Each class's abstract members are what
   * a language has to answer, so one left out does not compile.
   */
  declare readonly backend?: QueryBackend;
  /**
   * This driver's transport assertion, or `undefined` for every driver that
   * makes none. It is never a target and never derived: only a constructor
   * that was handed the exact literal has it, so a URL, a provider class, a
   * server version, or a resolved namespace cannot manufacture one. Migration
   * admission is its one consumer.
   */
  declare readonly migrationNamespaceAttestation:
    | MigrationNamespaceAttestation
    | undefined;
  readonly result?: DriverResultParser;
  protected client: TClient | TTransaction | null = null;
  /** Immutable per-instance marker; only TransactionBoundDriver is true. */
  protected readonly inTransaction: boolean = false;
  /**
   * Single-connection drivers (better-sqlite3, in-memory libsql, bun:sqlite)
   * cannot interleave two top-level transactions on their one connection:
   * the second BEGIN either throws or silently joins the first transaction.
   * Set true to queue top-level transactions so they run one at a time.
   */
  protected readonly serializeTransactions: boolean = false;
  protected readonly connectionQueue = new SavepointQueue();
  protected initPromise: Promise<TClient> | null = null;
  /**
   * A transport whose close rejected.
   *
   * It remains reachable only so a later public disconnect can retry cleanup.
   * A close attempt may make a provider transport unusable before it rejects
   * (MySQL2 closes pool admission first), so this handle must never return to
   * query or connection work.
   */
  protected closeRetryClient: TClient | TTransaction | null = null;
  protected isDisconnecting = false;
  protected transactionPoisonError: Error | undefined;
  readonly _bc: Readonly<QueryExecutionContext>;

  // ============================================================
  // ABSTRACT METHODS - Concrete drivers implement these
  // ============================================================

  protected abstract initClient(): Promise<TClient>;
  protected abstract closeClient(client: TClient | TTransaction): Promise<void>;
  /**
   * Execute a query. Receives client, SQL string, and params.
   */
  protected abstract execute<T>(
    client: TClient | TTransaction,
    sql: string,
    params: unknown[],
    context?: QueryExecutionContext
  ): Promise<QueryResult<T>>;

  /**
   * Execute raw SQL. Receives client, SQL string, and optional params.
   */
  protected abstract executeRaw<T>(
    client: TClient | TTransaction,
    sql: string,
    params: unknown[] | undefined,
    context?: QueryExecutionContext
  ): Promise<QueryResult<T>>;

  /**
   * Run a transaction with the client.
   *
   * `options` carries only what this driver itself must act on, and only when
   * its {@link transactionOptionSupport} declaration says it can:
   * `isolationLevel` for `"pre-begin"` drivers (MySQL family, where the level
   * must be set on the connection before BEGIN) and `maxWaitMs` for
   * `"acquisition"` drivers (pooled acquire that can be abandoned safely).
   * Post-BEGIN isolation levels, `timeout`, and queue-bounded `maxWait` are
   * applied by the base class and never reach a driver.
   */
  protected abstract transaction<T>(
    client: TClient | TTransaction,
    fn: (tx: TTransaction) => Promise<T>,
    context?: QueryExecutionContext,
    options?: DriverTransactionOptions
  ): Promise<T>;

  /**
   * This driver's honest answer for every public transaction option. The
   * default refuses all three: a driver that has not declared its contract
   * must not silently appear to honor one.
   *
   * `tests/drivers/transaction-portability.test.ts` pins every advertised
   * driver's declaration, one cell per driver per option.
   */
  protected transactionOptionSupport(): TransactionOptionSupport {
    const undeclared = (option: string) => `driver has no ${option} contract`;
    return {
      isolationLevel: "unsupported",
      isolationLevelReason: undeclared("isolation-level"),
      timeout: false,
      timeoutReason: undeclared("timeout"),
      maxWait: "unsupported",
      maxWaitReason: undeclared("maxWait"),
    };
  }

  constructor(
    dialect: Dialect,
    driverName: string,
    boundContext: QueryExecutionContext = {},
    migrationNamespaceAttestation?: MigrationNamespaceAttestation
  ) {
    defineImmutableDriverFact(this, "dialect", dialect);
    this.driverName = driverName;
    this._bc = snapshotExecutionContext(boundContext);
    defineImmutableDriverFact(
      this,
      "migrationNamespaceAttestation",
      migrationNamespaceAttestation
    );
  }

  /**
   * Whether the transport binds `?NNN` by position (PostgreSQL's `$n`
   * always is), so a statement over the bind budget may bind each equal
   * value once. A transport that reads `?NNN` as a name says no. A fact of
   * the class, so a driver instance carries no slot for it.
   */
  protected get numbersPlaceholders(): boolean {
    return true;
  }

  /**
   * Build dialect-specific SQL statement.
   * Uses Sql.toStatement() which caches results per placeholder type.
   */
  protected buildStatement(query: Sql): string {
    switch (this.dialect) {
      case "postgresql":
        return query.toStatement("$n");
      case "sqlite":
      case "mysql":
        return query.toStatement("?");
      default:
        return query.toStatement();
    }
  }

  /**
   * Get or initialize the client.
   */
  protected async getClient(
    context: QueryExecutionContext = {}
  ): Promise<TClient | TTransaction> {
    if (
      this.transactionPoisonError ||
      this.isDisconnecting ||
      this.closeRetryClient !== null
    )
      throw unavailableClientError(this, context);
    if (this.client) return this.client;
    return await initializeClient(this, context);
  }
}

type AnyBase = DriverInstrumentationBase<any, any>;

export function getErrorDisclosure(
  context?: QueryExecutionContext
): DiagnosticDisclosure {
  return getExecutionExtensionChain(context)?.disclosure ?? EMPTY_DISCLOSURE;
}

export function canDiscloseParameters(
  context?: QueryExecutionContext
): boolean {
  return getErrorDisclosure(context).includeParams === true;
}

export function resolveExecutionContext(
  driver: AnyBase,
  context: QueryExecutionContext | undefined,
  fallbackOperation: string
): QueryExecutionContext {
  return snapshotExecutionContext(context, driver._bc, fallbackOperation);
}

export function getDiagnosticParameters(
  params: readonly unknown[],
  context?: QueryExecutionContext,
  relatedContext?: QueryExecutionContext
): unknown[] {
  if (
    canDiscloseParameters(context) ||
    (relatedContext !== undefined &&
      relatedContext !== context &&
      canDiscloseParameters(relatedContext))
  ) {
    return snapshotDiagnosticParameters(params);
  }
  return EMPTY_DIAGNOSTIC_PARAMS;
}

export function getBatchDiagnosticParameters(query: BatchQuery): unknown[] {
  try {
    const snapshot = Reflect.get(query, BATCH_DIAGNOSTIC_PARAMS);
    if (Array.isArray(snapshot)) return snapshot;
  } catch {
    // fall through
  }
  return getDiagnosticParameters(query.params ?? [], query.context);
}

export function boundStatement(driver: AnyBase, statement: Sql): Sql {
  const limit = normalizedBindParameterLimit(
    driver.maxBindParametersPerStatement
  );
  const bound =
    limit !== undefined &&
    statement.values.length > limit &&
    driver.dialect !== "mysql" &&
    driver["numbersPlaceholders"]
      ? new NumberedSql(statement, driver.dialect === "postgresql" ? "$" : "?")
      : statement;
  assertStatementBindParameterCapacity(
    bound,
    driver.driverName,
    limit,
    "operation"
  );
  return bound;
}

export function materializeTrustedBatchQuery(
  driver: AnyBase,
  query: BatchQuery,
  context: QueryExecutionContext,
  statement = readPreparedStatement(query)
): BatchQuery {
  if (statement === undefined) return query;
  const bound = boundStatement(driver, statement);
  return {
    sql: driver["buildStatement"](bound),
    params: snapshotProviderParameters(bound.values, context),
    ...(query.context === undefined ? {} : { context: query.context }),
  };
}

export function rewriteBatch<Result>(
  driver: AnyBase,
  queries: readonly BatchQuery[],
  context: QueryExecutionContext,
  send: (statements: readonly (Sql | undefined)[]) => Promise<Result>,
  refuse: (index: number, failure: unknown) => unknown
): Promise<Result> {
  const statements = queries.map(readPreparedStatement);
  const rewrites = getExecutionExtensionChain(context)?.rewrites;
  if (rewrites === undefined) return send(statements);
  return rewrites.together(
    statements.map((statement, index) => {
      if (statement === undefined) return undefined;
      const member = resolveExecutionContext(
        driver,
        queries[index]?.context ?? context,
        "executeBatch"
      );
      return {
        kind: "statement",
        operation: member.operation,
        model: member.model,
        context: member,
        driver,
        statement,
      };
    }),
    send,
    refuse
  );
}

export function connectedClient<TClient, TTransaction>(
  driver: DriverInstrumentationBase<TClient, TTransaction>
): TClient | TTransaction | undefined {
  if (
    driver["getClient"] !== DriverInstrumentationBase.prototype["getClient"] ||
    driver["transactionPoisonError"] ||
    driver["isDisconnecting"] ||
    driver["closeRetryClient"] !== null
  )
    return undefined;
  return driver["client"] ?? undefined;
}

export function driverErrorMeta(
  driver: AnyBase,
  context: QueryExecutionContext | undefined
) {
  return {
    driver: driver.driverName,
    model: context?.model,
    operation: context?.operation,
    correlationId: context?.correlationId,
  };
}

export function driverErrorContext(
  driver: AnyBase,
  context: QueryExecutionContext | undefined,
  includeDialect = false
) {
  return {
    driverName: driver.driverName,
    ...(includeDialect ? { dialect: driver.dialect } : {}),
    model: context?.model,
    operation: context?.operation,
    correlationId: context?.correlationId,
    diagnostics: getErrorDisclosure(context),
  };
}

export function connectionClosedError(
  driver: AnyBase,
  message: string,
  context: QueryExecutionContext
): ConnectionError {
  return new ConnectionError(message, {
    code: VibORMErrorCode.CONNECTION_CLOSED,
    diagnostics: getErrorDisclosure(context),
    meta: driverErrorMeta(driver, context),
  });
}

function unavailableClientError(
  driver: AnyBase,
  context: QueryExecutionContext
): Error {
  if (driver["transactionPoisonError"]) {
    return new TransactionError(
      `Driver "${driver.driverName}" unavailable after cleanup failure.`,
      {
        cause: driver["transactionPoisonError"],
        meta: driverErrorMeta(driver, context),
      }
    );
  }
  return connectionClosedError(
    driver,
    driver["isDisconnecting"]
      ? "Connection closing"
      : "Database connection cleanup is incomplete",
    context
  );
}

async function initializeClient<TClient, TTransaction>(
  driver: DriverInstrumentationBase<TClient, TTransaction>,
  context: QueryExecutionContext
): Promise<TClient | TTransaction> {
  if (!driver["initPromise"]) {
    driver["initPromise"] = Promise.resolve()
      .then(() => driver["initClient"]())
      .then((client) => {
        driver["client"] = client;
        return client;
      });
  }

  try {
    return await driver["initPromise"];
  } catch (error) {
    throw normalizeDriverConnectionError(error, {
      ...driverErrorContext(driver, context),
      callsite: getExecutionCallsite(context),
    });
  }
}

export function normalizeStatementFailure(
  driver: AnyBase,
  error: unknown,
  sql: string,
  params: unknown[],
  context: QueryExecutionContext,
  forceErrorContext: boolean,
  statementIndex?: number
): Error {
  return normalizeDriverError(error, {
    ...driverErrorContext(driver, context, true),
    ...(statementIndex === undefined
      ? { callsite: getExecutionCallsite(context) }
      : { statementIndex }),
    query: sql,
    params,
    forceContext: forceErrorContext,
  });
}

export async function executeNormalizedStatement<R>(
  driver: AnyBase,
  sql: string,
  params: unknown[],
  context: QueryExecutionContext,
  executor: () => Promise<R>,
  forceErrorContext: boolean
): Promise<R> {
  try {
    return await executor();
  } catch (error) {
    throw normalizeStatementFailure(
      driver,
      error,
      sql,
      params,
      context,
      forceErrorContext
    );
  }
}

export function inUnit<Result>(
  driver: AnyBase,
  kind: UnitKind,
  context: QueryExecutionContext,
  child: () => Promise<Result>,
  sql?: string,
  params?: readonly unknown[],
  shown?: readonly unknown[],
  batch?: readonly BatchQuery[]
): Promise<Result> {
  const observation = getExecutionExtensionChain(context)?.observation;
  return observation === undefined
    ? child()
    : observation.run(
        {
          kind,
          model: context.model,
          context,
          driver,
          sql,
          params,
          batch,
          shown,
        },
        child
      );
}
