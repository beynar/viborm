/** Driver connection lifecycle and transaction-bound execution surface. */

import type { EngineFacts } from "@adapters/database-adapter";
import { TransactionError } from "@errors";
import type { Sql } from "@sql";
import { ASYNC_DISPOSE, type AsyncDisposeMember } from "./async-dispose";
import { transferSuppressedFailureEvidence } from "./driver-error-context";
import {
  connectionClosedError,
  type DriverResultParser,
  driverErrorContext,
  inUnit,
  type NestedTransactionObservation,
  resolveExecutionContext,
} from "./driver-instrumentation";
import {
  assertBaseOperationAllowedDuringTransaction,
  DriverTransactionBase,
  resolveTransactionOptions,
  runProviderTransactionCore,
} from "./driver-transaction-base";
import { normalizeDriverConnectionError } from "./error-mapping";
import { observePromiseRejection } from "./rejection-observed-promise";
import { SavepointQueue } from "./savepoint-queue";
import { defineImmutableDriverFact } from "./shared/driver-options";
import type { PinnedSessionReservation } from "./shared/pinned-session";
import { withSuppressedFailure } from "./shared/suppressed-failure";
import type {
  BatchTransactionOptions,
  TransactionForm,
  TransactionOptionSupport,
  TransactionOptions,
  TransactionPlan,
} from "./shared/transaction-options";
import { runSavepoint } from "./shared/transactions";
import { toTransactionOperationError } from "./transaction-lifecycle-error";
import type {
  BatchQuery,
  CommittedBatchNotification,
  QueryExecutionContext,
  QueryResult,
} from "./types";

export type { DriverResultParser } from "./driver-instrumentation";
export type { QueryExecutionContext } from "./types";

/** A PostgreSQL driver's transport assertion for migration sessions. */
export type MigrationSessionAttestation = "dedicated-session";

/**
 * What a SQLite driver states about its platform for migration work. Each
 * member is a safety claim, and only three whole declarations exist: the
 * frozen {@link SQLITE_MIGRATION_CAPABILITY}, {@link DURABLE_OBJECT_MIGRATION_CAPABILITY}
 * and D1's read-only one. Any other combination is no declaration. Whether the
 * driver runs callback transactions stays its own `supportsTransactions`,
 * read beside this one.
 */
export interface SqliteMigrationCapability {
  /**
   * `"pragma"`: `PRAGMA foreign_keys` run between transactions on the
   * migration's connection takes effect there and reads back. `"none"`: it
   * cannot be switched off for a table recreation (D1).
   */
  readonly foreignKeys: "pragma" | "none";
  /**
   * `"none"`: every table outside `sqlite_*` is the caller's. `"_cf_"`:
   * Cloudflare owns the `_cf_*` tables (its KV API, alarms and metadata) and
   * refuses their PRAGMAs, so introspection never names them.
   */
  readonly reservedTablePrefixes: "none" | "_cf_";
  /**
   * What keeps other writers out of a migration transaction until it commits
   * or rolls back.
   *
   * - `"database-write-lock"`: every transaction this driver opens holds
   *   SQLite's database write lock from its BEGIN (`BEGIN IMMEDIATE`).
   * - `"frame"`: the driver implements `openMigrationFrame`, and each frame is
   *   ONE platform transaction that every statement sent while it is open
   *   belongs to. The platform has one connection per database and the
   *   application has one driver per database, whose queue lease the
   *   migration holds for its whole run: that lease is what keeps the
   *   application's other writes through this driver out. A statement sent
   *   around the driver joins the open frame.
   * - `"none"`: nothing does, so only read-only commands are admitted (D1).
   */
  readonly exclusion: "database-write-lock" | "frame" | "none";
}

/** Stock SQLite (sqlite3, bun-sqlite): the claim effectful migrations start from. */
export const SQLITE_MIGRATION_CAPABILITY: SqliteMigrationCapability =
  Object.freeze({
    foreignKeys: "pragma",
    reservedTablePrefixes: "none",
    exclusion: "database-write-lock",
  });

// The two below are plain literals, so a bundle that never names them drops
// them; binding reads their values and keeps the table's own frozen entry.

/** A Cloudflare Durable Object's SQLite storage (`viborm/durable-object`). */
export const DURABLE_OBJECT_MIGRATION_CAPABILITY: SqliteMigrationCapability = {
  foreignKeys: "pragma",
  reservedTablePrefixes: "_cf_",
  exclusion: "frame",
};

/** Cloudflare D1: its catalog can be read, nothing can be migrated. */
export const D1_MIGRATION_CAPABILITY: SqliteMigrationCapability = {
  foreignKeys: "none",
  reservedTablePrefixes: "_cf_",
  exclusion: "none",
};

/**
 * One platform transaction a SQLite migration runs its statements in, opened
 * by a driver whose capability says `exclusion: "frame"`. It settles exactly
 * once, by `commit()` or `rollback()`.
 */
export interface MigrationFrame {
  commit(): Promise<void>;
  rollback(): Promise<void>;
}

/**
 * What a driver whose capability says `exclusion: "frame"` implements: the
 * migration lock opens a frame where it would send `BEGIN IMMEDIATE`, and
 * settles it where it would send `COMMIT` or `ROLLBACK`; the statements it
 * sends meanwhile run through the driver as usual and belong to the frame.
 * Structural, like a dialect's `resolveCommandNamespace`: a driver declares
 * it by implementing it, so the base class, which every client type compares,
 * carries no member for it.
 */
export interface MigrationFrameDriver {
  openMigrationFrame(): Promise<MigrationFrame>;
}

/**
 * A driver whose own transaction around what the migration engine built can be
 * refused at its commit (SurrealDB): it sends that statement, or those
 * statements as one batch, which it makes one transaction of (`send`), and
 * decides whether a refusal runs it again. Only `execute-dispatch.ts` calls
 * it; a caller's raw statement never goes through it. Kept off `Driver` so the
 * client's types do not carry it.
 */
export interface CommitRerunningDriver {
  rerunRefusedCommit(
    statement: string | readonly BatchQuery[],
    send: () => Promise<unknown>
  ): Promise<unknown>;
}

// biome-ignore lint/suspicious/noUnsafeDeclarationMerging: the `Driver` interface below is a deliberate merge — it declares the `await using` member, which is installed on the prototype (guarded on the runtime key) rather than in this body.
export abstract class Driver<
  TClient,
  TTransaction,
  TPinned = TClient | TTransaction,
> extends DriverTransactionBase<TClient, TTransaction> {
  protected createTransactionBoundDriver(
    tx: TTransaction,
    context: QueryExecutionContext
  ): TransactionBoundDriver<TClient, TTransaction> {
    return new TransactionBoundDriver(this, tx, context);
  }
  _connect(context?: QueryExecutionContext): Promise<void> {
    return runConnectionLifecycle(this, "connect", context, (ctx) =>
      inUnit(this, "connection", ctx, async () => {
        await this.getClient(ctx);
      })
    );
  }

  _disconnect(context?: QueryExecutionContext): Promise<void> {
    return runConnectionLifecycle(
      this,
      "disconnect",
      context,
      async (executionContext) => {
        if (this.isDisconnecting) {
          throw connectionClosedError(
            this,
            "Database connection is closing",
            executionContext
          );
        }
        this.isDisconnecting = true;
        try {
          await inUnit(this, "connection", executionContext, async () => {
            if (this.initPromise) {
              try {
                await this.initPromise;
              } catch {
                // Ignore init errors during disconnect
              }
            }
            const closingClient = this.closeRetryClient ?? this.client;
            if (!closingClient) {
              this.transactionPoisonError = undefined;
              return;
            }
            try {
              await this.closeClient(closingClient);
            } catch (error) {
              this.closeRetryClient = closingClient;
              if (this.client === closingClient) this.client = null;
              this.initPromise = null;
              throw normalizeDriverConnectionError(
                error,
                driverErrorContext(this, executionContext),
                "Database disconnection failed"
              );
            }
          });
          this.client = null;
          this.initPromise = null;
          this.closeRetryClient = null;
          this.transactionPoisonError = undefined;
        } finally {
          this.isDisconnecting = false;
        }
      }
    );
  }

  // ===========================================================================
  // PINNED SESSION (migration locking)
  // ===========================================================================

  /**
   * Reserves ONE physical session from this transport, or is absent.
   *
   * Its PRESENCE is the capability — nothing else declares pinned-session
   * support, so a driver cannot advertise a session it has no way to reserve,
   * and a driver that does not implement it gains no new abstract obligation
   * (plan §3.5). Absent on every stateless transport (Neon HTTP, PlanetScale,
   * D1) and on the SQLite family, which keeps its existing single-connection
   * queue and transaction ownership.
   */
  protected pinnedSession?(): Promise<PinnedSessionReservation<TPinned>>;

  /**
   * The PHYSICAL session a pinned command would run on, when that session can
   * be shared with ANOTHER driver, or absent when it cannot.
   *
   * Its presence is what makes the migration lease (`withPinnedSession` in
   * `src/migrations/pinned-session.ts`) command-wide across drivers
   * rather than only across one driver's queue. Absent on every provider that
   * reserves a dedicated connection out of a pool: those sessions are already
   * physically apart, and two migration commands on a pool are arbitrated by
   * the real session lock. Present on the single-connection transport whose ONE
   * client a caller may hand to several drivers.
   */
  protected physicalPinnedSession?(): Promise<object>;

  /**
   * Every endpoint this PostgreSQL driver's configuration names for its
   * sessions — host names and connection URLs, as configured; entries that are
   * not strings name nothing — read when a migration command is admitted.
   * Absent on a driver that names none (PGlite, a custom driver). Migration
   * admission is its one consumer: it refuses effectful commands when one of
   * them is a transaction-pooling host it knows (Cloudflare Hyperdrive, a Neon
   * `-pooler` endpoint), because a session lock taken there is held by
   * whichever server session served that statement.
   */
  protected migrationSessionEndpoints?(): readonly unknown[];

  /**
   * The caller's claim, at their risk, that every connection this PostgreSQL
   * driver opens is one server session for its whole life. It lifts only the
   * pooler-host refusal; a driver with no pinned-session hook stays refused.
   * Installed like `migrationNamespaceAttestation`: only the exact literal.
   */
  declare readonly migrationSessionAttestation:
    | MigrationSessionAttestation
    | undefined;

  /**
   * This SQLite driver's migration capability, or absent. Its presence binds a
   * custom SQLite driver to VibORM's SQLite migration implementation, and
   * effectful migration work is admitted only on a driver that declares one of
   * its two effectful forms. Only the exact values of the three declarations
   * count.
   */
  declare readonly sqliteMigrationCapability:
    | SqliteMigrationCapability
    | undefined;

  /**
   * Runs on the migration's connection immediately before a SQLite table
   * recreation's `PRAGMA foreign_keys = OFF`, outside any transaction, or is
   * absent. SQLite ignores that pragma while a write is pending, so a driver
   * whose platform can hold one open settles it here: a Durable Object driver
   * calls `await ctx.storage.sync()`. The pragma is read back afterwards
   * either way, and the recreation is refused when it still reads 1.
   */
  protected beforeForeignKeysOff?(): Promise<void>;

  async disconnect(): Promise<void> {
    return this._disconnect();
  }
}

/**
 * `await using driver = new SomeDriver(...)` — leaving the block runs the same
 * close path as an explicit `disconnect()`, including when the block is left by
 * a throw.
 *
 * The empty body IS the payload: `extends AsyncDisposeMember` contributes the
 * member where the platform declares `Symbol.asyncDispose`, and contributes
 * nothing where it does not — which is why this is a merged interface and not a
 * method in the class body, where the key would have to be written literally.
 *
 * A `TransactionBoundDriver` inherits it and is disposal-inert for free: its
 * `disconnect()` override is a no-op, because `$transaction` owns that driver's
 * lifetime, not the caller.
 */
// biome-ignore lint/correctness/noUnusedVariables: a merged interface must restate the class's type parameters exactly, used or not.
export interface Driver<TClient, TTransaction, TPinned = TClient | TTransaction>
  extends AsyncDisposeMember {}

export type AnyDriver = Driver<unknown, unknown>;

function disposeDriver(this: AnyDriver): Promise<void> {
  return this.disconnect();
}

// Guarded rather than written as a computed key in the class body: where the
// runtime predates explicit resource management the well-known symbol is
// `undefined`, and `[Symbol.asyncDispose]() {}` would then install a method
// under the string key `"undefined"` instead of installing nothing.
if (ASYNC_DISPOSE !== undefined) {
  Object.defineProperty(Driver.prototype, ASYNC_DISPOSE, {
    configurable: true,
    writable: true,
    enumerable: false,
    value: disposeDriver,
  });
}

interface TxScopeState<TClient, TTransaction> {
  readonly b: Driver<TClient, TTransaction, unknown>;
  readonly p: TransactionBoundDriver<TClient, TTransaction> | undefined;
  readonly tx: TTransaction;
  readonly q: SavepointQueue;
  readonly a: Set<Promise<unknown>>;
  readonly o: Set<NestedTransactionObservation>;
  c: boolean;
  readonly sc: (error: unknown) => void;
  readonly sp: Promise<unknown>;
  sv: boolean;
  ad: boolean;
  rb: Error | undefined;
}

async function runConnectionLifecycle(
  driver: Driver<any, any>,
  boundary: "connect" | "disconnect",
  context: QueryExecutionContext | undefined,
  body: (context: QueryExecutionContext) => Promise<void>
): Promise<void> {
  const executionContext = resolveExecutionContext(driver, context, boundary);
  const run = () => body(executionContext);
  const queued = driver["serializeTransactions"] && !driver["inTransaction"];
  if (queued) {
    assertBaseOperationAllowedDuringTransaction(driver, executionContext);
  }
  return queued ? driver["connectionQueue"].enqueue(run) : run();
}

function markRootRollbackOnly(
  tx: TransactionBoundDriver<any, any>,
  error: Error
): void {
  const s = tx._t;
  if (s.p) {
    markRootRollbackOnly(s.p, error);
    return;
  }
  s.rb ??= error;
}

function txError(
  tx: TransactionBoundDriver<any, any>,
  reason: string,
  method = "$transaction",
  cause?: Error
): TransactionError {
  return new TransactionError(`Driver "${tx.driverName}" ${reason}.`, {
    ...(cause ? { cause } : {}),
    meta: { driver: tx.driverName, method },
  });
}

function assertRollbackOnlyUsable(tx: TransactionBoundDriver<any, any>): void {
  const cause = tx.getTransactionFailure();
  if (!cause) return;
  throw withSuppressedFailure(
    transferSuppressedFailureEvidence(
      cause,
      txError(tx, "transaction is rollback-only", "$transaction", cause)
    ),
    cause
  );
}

function assertTxOpen(tx: TransactionBoundDriver<any, any>): void {
  if (tx._t.p) assertTxOpen(tx._t.p);
  assertRollbackOnlyUsable(tx);
  if (tx._t.c) throw txError(tx, "transaction is closed");
}

function activeSavepointError(
  tx: TransactionBoundDriver<any, any>,
  method: string
): TransactionError | undefined {
  return tx._t.sv
    ? txError(tx, "outer tx blocked by active nested tx", method)
    : undefined;
}

function trackTxOp<T>(
  tx: TransactionBoundDriver<any, any>,
  operation: () => Promise<T>,
  poisonOnFailure: boolean
): Promise<T> {
  const s = tx._t;
  const observation: NestedTransactionObservation | undefined = poisonOnFailure
    ? undefined
    : { r: false };
  if (observation) s.o.add(observation);
  const operationPromise = Promise.resolve().then(() => {
    assertTxOpen(tx);
    return operation();
  });

  s.a.add(operationPromise);
  operationPromise
    .then(
      () => {
        s.a.delete(operationPromise);
      },
      (error: unknown) => {
        s.a.delete(operationPromise);
        const operationError = toTransactionOperationError(error);
        if (observation) {
          observation.f = operationError;
          if (s.c && !observation.r) {
            s.rb ??= operationError;
          }
          return;
        }
        s.rb ??= operationError;
      }
    )
    .catch(() => undefined);
  if (!observation) return operationPromise;
  return observePromiseRejection(operationPromise, () => {
    observation.r = true;
  });
}

function scopedTx<T>(
  tx: TransactionBoundDriver<any, any>,
  method: string,
  operation: () => Promise<T>
): Promise<T> {
  const err = activeSavepointError(tx, method);
  if (err) return Promise.reject(err);
  return trackTxOp(
    tx,
    () =>
      tx._t.q.enqueue(async () => {
        assertRollbackOnlyUsable(tx);
        try {
          return await operation();
        } catch (error) {
          tx._t.rb ??= toTransactionOperationError(error);
          throw error;
        }
      }),
    true
  );
}

function resolveNestedTxOptions(
  tx: TransactionBoundDriver<any, any>,
  options: unknown,
  form: TransactionForm
): TransactionPlan | undefined | Error {
  try {
    return resolveTransactionOptions(tx, options, form);
  } catch (error) {
    return toTransactionOperationError(error);
  }
}

export class TransactionBoundDriver<TClient, TTransaction> extends Driver<
  TClient,
  TTransaction
> {
  readonly _t: TxScopeState<TClient, TTransaction>;
  declare readonly adapter: EngineFacts;
  override readonly result?: DriverResultParser;
  protected override readonly inTransaction = true;
  override readonly supportsTransactions: boolean;
  override readonly supportsBatch: boolean;
  override readonly supportsOrderedCommittedSegments: boolean;
  override readonly maxBindParametersPerStatement: number | undefined;

  constructor(
    baseDriver: Driver<TClient, TTransaction, unknown>,
    tx: TTransaction,
    context?: QueryExecutionContext
  ) {
    super(
      baseDriver.dialect,
      baseDriver.driverName,
      context,
      baseDriver.migrationNamespaceAttestation
    );
    let resolveClosed: (error: unknown) => void = () => undefined;
    const sp = new Promise<unknown>((resolve) => {
      resolveClosed = resolve;
    });
    this._t = {
      b: baseDriver,
      p: baseDriver instanceof TransactionBoundDriver ? baseDriver : undefined,
      tx,
      q: new SavepointQueue(),
      a: new Set(),
      o: new Set(),
      c: false,
      sc: resolveClosed,
      sp,
      sv: false,
      ad: false,
      rb: undefined,
    };
    defineImmutableDriverFact(this, "adapter", baseDriver.adapter);
    this.result = baseDriver.result;
    this.supportsTransactions = baseDriver.supportsTransactions;
    this.supportsBatch = baseDriver.supportsBatch;
    this.supportsOrderedCommittedSegments =
      baseDriver.supportsOrderedCommittedSegments;
    this.maxBindParametersPerStatement =
      baseDriver.maxBindParametersPerStatement;
  }

  protected override async getClient(
    _context?: QueryExecutionContext
  ): Promise<TClient | TTransaction> {
    return this._t.tx;
  }

  closeTransactionScope(...failure: [] | [unknown]): void {
    const s = this._t;
    s.c = true;
    if (failure.length > 0) s.sc(failure[0]);
    for (const observation of s.o) {
      if (observation.f && !observation.r) {
        s.rb ??= observation.f;
      }
    }
  }

  protected override runTransactionBody<T>(body: () => Promise<T>): Promise<T> {
    return Promise.race([
      body(),
      this._t.sp.then((error) => {
        throw error;
      }),
    ]);
  }

  async waitForActiveOperations(): Promise<void> {
    while (this._t.a.size > 0) {
      await Promise.allSettled([...this._t.a]);
    }
  }

  getTransactionFailure(): Error | undefined {
    return this._t.p?.getTransactionFailure() ?? this._t.rb;
  }

  assertTransactionCommittable(): void {
    this._t.p?.assertTransactionCommittable();
    if (this._t.rb) throw this._t.rb;
  }

  override _execute<T = Record<string, unknown>>(
    query: Sql,
    context?: QueryExecutionContext
  ): Promise<QueryResult<T>> {
    return scopedTx(this, "execute", () => super._execute<T>(query, context));
  }

  override _executeRaw<T = Record<string, unknown>>(
    sql: string,
    params?: unknown[],
    context?: QueryExecutionContext
  ): Promise<QueryResult<T>> {
    return scopedTx(this, "executeRaw", () =>
      super._executeRaw<T>(sql, params, context)
    );
  }

  protected override transactionOptionSupport(): TransactionOptionSupport {
    return {
      isolationLevel: "unsupported",
      isolationLevelReason: "nested tx inherits outer isolation level",
      timeout: true,
      maxWait: "unsupported",
      maxWaitReason: "nested tx reuses outer connection",
    };
  }

  override _executeBatch<T>(
    queries: BatchQuery[],
    options?: BatchTransactionOptions,
    context?: QueryExecutionContext,
    committed?: CommittedBatchNotification
  ): Promise<QueryResult<T>[]> {
    const plan = resolveNestedTxOptions(this, options, "batch");
    if (plan instanceof Error) return Promise.reject(plan);
    if (queries.length === 0) return Promise.resolve([]);
    return scopedTx(this, "$transaction([...])", () =>
      super._executeBatch<T>(queries, options, context, committed)
    );
  }

  override _transaction<T>(
    fn: (tx: TTransaction) => Promise<T>,
    options?: TransactionOptions,
    context?: QueryExecutionContext
  ): Promise<T> {
    const plan = resolveNestedTxOptions(this, options, "callback");
    if (plan instanceof Error) return Promise.reject(plan);
    const s = this._t;
    const admitted = s.ad;
    if (!admitted) {
      const err = activeSavepointError(this, "$transaction(callback)");
      if (err) return Promise.reject(err);
      try {
        assertTxOpen(this);
      } catch (error) {
        return Promise.reject(error);
      }
    }
    const executionContext = resolveExecutionContext(
      this,
      context,
      "transaction"
    );
    const executeTransaction = () =>
      s.q.enqueue(async () => {
        assertRollbackOnlyUsable(this);
        s.sv = true;
        try {
          return await runProviderTransactionCore(
            this,
            fn,
            plan,
            executionContext,
            "savepoint"
          );
        } finally {
          s.sv = false;
        }
      });
    return admitted
      ? executeTransaction()
      : trackTxOp(this, executeTransaction, false);
  }

  override withTransaction<T>(
    fn: (txDriver: Driver<TClient, TTransaction>) => Promise<T>,
    options?: TransactionOptions,
    context?: QueryExecutionContext
  ): Promise<T> {
    const plan = resolveNestedTxOptions(this, options, "callback");
    if (plan instanceof Error) return Promise.reject(plan);
    const err = activeSavepointError(this, "$transaction(callback)");
    if (err) return Promise.reject(err);
    return trackTxOp(
      this,
      () => {
        this._t.ad = true;
        try {
          return super.withTransaction(fn, options, context);
        } finally {
          this._t.ad = false;
        }
      },
      false
    );
  }

  protected override initClient(): Promise<TClient> {
    throw new Error("Cannot initialize TransactionBoundDriver");
  }

  protected override closeClient(): Promise<void> {
    return Promise.resolve();
  }

  protected override execute<T>(
    client: TClient | TTransaction,
    sql: string,
    params: unknown[],
    context?: QueryExecutionContext
  ): Promise<QueryResult<T>> {
    return this._t.b["execute"](client, sql, params, context);
  }

  protected override executeRaw<T>(
    client: TClient | TTransaction,
    sql: string,
    params: unknown[] | undefined,
    context?: QueryExecutionContext
  ): Promise<QueryResult<T>> {
    return this._t.b["executeRaw"](client, sql, params, context);
  }

  protected override async transaction<T>(
    _client: TClient | TTransaction,
    fn: (tx: TTransaction) => Promise<T>,
    context?: QueryExecutionContext
  ): Promise<T> {
    this.assertTransactionCommittable();
    return runSavepoint(
      (statement) =>
        this._t.b["executeRaw"](
          this._t.tx,
          statement,
          undefined,
          context ?? {}
        ),
      () => fn(this._t.tx)
    );
  }

  protected override transactionCleanupFailed(error: Error): void {
    markRootRollbackOnly(this, error);
  }

  override async disconnect(): Promise<void> {
    // No-op - base driver owns the connection
  }
}
