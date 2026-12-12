/** Transaction and atomic batch orchestration shared by all drivers. */

import { TransactionError } from "@errors";
import type { UnitSource } from "@extensions/unit-source";
import { Sql } from "@sql";
import {
  connectionQueueWait,
  connectionScopeUntracked,
  isConnectionScope,
  withConnectionScope,
} from "./connection-scope";
import type { Driver } from "./driver";
import { prepareAtomicBatch } from "./driver-batch-preparation";
import { isVerbatimBatchQuery } from "./driver-batch-query-kind";
import { findUniqueExecutionContextIndex } from "./driver-diagnostics";
import {
  boundStatement,
  canDiscloseParameters,
  connectedClient,
  DriverInstrumentationBase,
  driverErrorContext,
  driverErrorMeta,
  executeNormalizedStatement,
  getBatchDiagnosticParameters,
  getDiagnosticParameters,
  inUnit,
  materializeTrustedBatchQuery,
  normalizeStatementFailure,
  resolveExecutionContext,
  rewriteBatch,
} from "./driver-instrumentation";
import { failedBatchSql, normalizeDriverError } from "./error-mapping";
import {
  appendExecutionTransactionPhases,
  getExecutionExtensionChain,
} from "./execution-context";
import {
  assertNormalizedBatchResults,
  assertNormalizedQueryResult,
} from "./normalized-result";
import { registerPreparedStatement } from "./prepared-statement-provenance";
import { snapshotProviderParameters } from "./provider-parameter-snapshot";
import { withSuppressedFailure } from "./shared/suppressed-failure";
import {
  type BatchTransactionOptions,
  parseTransactionOptions,
  resolveTransactionPlan,
  runWithTransactionTimeout,
  type TransactionForm,
  type TransactionOptionContext,
  type TransactionOptions,
  type TransactionPlan,
} from "./shared/transaction-options";
import {
  createTransactionCleanupError,
  ProviderTransactionContractError,
  readTransactionCleanupFailures,
  unsupportedCallbackTransactionError,
} from "./shared/transactions";
import { normalizeTransactionLifecycleError } from "./transaction-lifecycle-error";
import type {
  BatchQuery,
  CommittedBatchNotification,
  QueryExecutionContext,
  QueryResult,
} from "./types";

/** Forward every option except `timeout`, which the caller consumed itself. */
function withoutTimeout(
  options: TransactionOptions | undefined
): TransactionOptions | undefined {
  if (!options) return options;
  const { timeout: _consumed, ...rest } = options;
  return rest;
}

interface TransactionScopeDriver<TClient, TTransaction>
  extends Driver<TClient, TTransaction> {
  closeTransactionScope(error?: unknown): void;
  waitForActiveOperations(): Promise<void>;
  assertTransactionCommittable(): void;
  getTransactionFailure(): Error | undefined;
}

type AnyTxBase = DriverTransactionBase<any, any>;

export function assertBaseOperationAllowedDuringTransaction(
  driver: AnyTxBase,
  context: QueryExecutionContext
): void {
  if (isConnectionScope(driver["connectionQueue"])) {
    throw new TransactionError(
      `Driver "${driver.driverName}" is tx-bound; use tx.`,
      {
        meta: {
          ...driverErrorMeta(driver, context),
          method: "$transaction(callback)",
        },
      }
    );
  }
}

export function resolveTransactionOptions(
  driver: AnyTxBase,
  options: unknown,
  form: TransactionForm
): TransactionPlan | undefined {
  const context: TransactionOptionContext = {
    driverName: driver.driverName,
    form,
  };
  return resolveTransactionPlan(
    parseTransactionOptions(options, context),
    driver["transactionOptionSupport"](),
    context
  );
}

async function executeNormalizedProvider<T, TClient, TTransaction>(
  driver: DriverTransactionBase<TClient, TTransaction>,
  client: TClient | TTransaction,
  sql: string,
  executionParams: unknown[],
  executionContext: QueryExecutionContext,
  raw = false
): Promise<QueryResult<T>> {
  const providerResult = await driver[raw ? "executeRaw" : "execute"]<T>(
    client,
    sql,
    executionParams,
    executionContext
  );
  assertNormalizedQueryResult(providerResult, {
    provider: driver.driverName,
    operation: executionContext.operation ?? (raw ? "executeRaw" : "execute"),
  });
  return providerResult;
}

function dispatchStatement<Result>(
  driver: AnyTxBase,
  executionContext: QueryExecutionContext,
  executeQuery: () => Promise<Result>
): Promise<Result> {
  if (driver["serializeTransactions"] && !driver["inTransaction"]) {
    assertBaseOperationAllowedDuringTransaction(driver, executionContext);
    return driver["connectionQueue"].run(
      executeQuery,
      connectionQueueWait(undefined, {
        driverName: driver.driverName,
        form: "callback",
      })
    );
  }
  return executeQuery();
}

async function sendStatement<Result, TClient, TTransaction>(
  driver: DriverTransactionBase<TClient, TTransaction>,
  sql: string,
  params: readonly unknown[],
  executionContext: QueryExecutionContext,
  executeProvider: (
    client: TClient | TTransaction,
    sql: string,
    executionParams: unknown[],
    executionContext: QueryExecutionContext
  ) => Promise<Result>
): Promise<Result> {
  const executionParams = snapshotProviderParameters(params, executionContext);
  const diagnosticParams = getDiagnosticParameters(
    executionParams,
    executionContext
  );
  const client =
    connectedClient(driver) ?? (await driver["getClient"](executionContext));
  return inUnit(
    driver,
    "statement",
    executionContext,
    () =>
      executeNormalizedStatement(
        driver,
        sql,
        diagnosticParams,
        executionContext,
        () =>
          executeProvider.call(
            driver,
            client,
            sql,
            executionParams,
            executionContext
          ),
        true
      ),
    sql,
    executionParams,
    diagnosticParams
  );
}

export function runProviderTransactionCore<T, TClient, TTransaction>(
  driver: DriverTransactionBase<TClient, TTransaction>,
  fn: (tx: TTransaction) => Promise<T>,
  plan: TransactionPlan | undefined,
  context: QueryExecutionContext,
  kind: "savepoint" | "transaction"
): Promise<T> {
  const observation = getExecutionExtensionChain(context)?.observation;
  if (observation === undefined)
    return runProviderTransaction(driver, fn, plan, context);
  let phase: "pending" | "ready" | "committed" = "pending";
  const executionContext =
    kind === "transaction"
      ? appendExecutionTransactionPhases(context, {
          readyToCommit: () => {
            phase = "ready";
          },
          committed: () => {
            phase = "committed";
          },
        })
      : context;
  const source: UnitSource = {
    kind,
    operation: context.operation,
    model: context.model,
    context,
    driver,
    ...(kind === "transaction"
      ? {
          certainty: () =>
            phase === "pending"
              ? undefined
              : phase === "committed"
                ? "committed"
                : "may-have-committed",
        }
      : {}),
  };
  return observation.run(source, async () => {
    const result = await runProviderTransaction(
      driver,
      fn,
      plan,
      executionContext,
      source
    );
    phase = "committed";
    return result;
  });
}

const NO_CALLBACK_FAILURE = Symbol("no-callback-failure");

async function runProviderTransaction<T, TClient, TTransaction>(
  driver: DriverTransactionBase<TClient, TTransaction>,
  fn: (tx: TTransaction) => Promise<T>,
  plan: TransactionPlan | undefined,
  executionContext: QueryExecutionContext,
  source?: UnitSource
): Promise<T> {
  let callbackFailure: unknown = NO_CALLBACK_FAILURE;
  const bodyCallback =
    plan?.timeoutMs === undefined
      ? fn
      : (tx: TTransaction) =>
          runWithTransactionTimeout(() => fn(tx), plan.timeoutMs as number, {
            driverName: driver.driverName,
            form: "callback",
          });
  const trackedCallback = async (tx: TTransaction): Promise<T> => {
    try {
      return await bodyCallback(tx);
    } catch (error) {
      callbackFailure = error;
      throw error;
    }
  };
  const postBeginIsolation =
    plan?.isolationPlacement === "post-begin"
      ? plan.isolationStatement
      : undefined;
  const providerCallback = async (tx: TTransaction): Promise<T> => {
    if (postBeginIsolation) {
      await driver["executeRaw"](tx, postBeginIsolation, undefined, {
        ...executionContext,
        operation: "transaction",
      });
    }
    await source?.opened?.(async (statement) => {
      const result = await driver["executeRaw"]<Record<string, unknown>>(
        tx,
        driver["buildStatement"](statement),
        [...statement.values],
        executionContext
      );
      return result.rows;
    });
    return trackedCallback(tx);
  };

  const client = await driver["getClient"](executionContext);
  try {
    return await driver["transaction"](
      client,
      providerCallback,
      executionContext,
      plan?.driverOptions
    );
  } catch (error) {
    const normalizeTransactionFailure = (failure: unknown) =>
      normalizeDriverError(
        failure,
        driverErrorContext(driver, executionContext, true)
      );
    if (callbackFailure !== NO_CALLBACK_FAILURE) {
      if (error === callbackFailure) throw error;
      const cleanupFailures = readTransactionCleanupFailures(
        error,
        callbackFailure
      ).map(normalizeTransactionFailure);
      const cleanupError = createTransactionCleanupError(
        callbackFailure,
        cleanupFailures
      );
      driver["transactionCleanupFailed"](cleanupError);
      throw cleanupError;
    }
    const normalizedError = normalizeTransactionLifecycleError(
      error,
      normalizeTransactionFailure
    );
    if (
      driver["inTransaction"] ||
      error instanceof ProviderTransactionContractError ||
      (error instanceof AggregateError &&
        error.errors[0] === error.cause &&
        error.errors.length > 1)
    )
      driver["transactionCleanupFailed"](normalizedError);
    throw normalizedError;
  }
}

export abstract class DriverTransactionBase<
  TClient,
  TTransaction,
> extends DriverInstrumentationBase<TClient, TTransaction> {
  protected runTransactionBody<T>(body: () => Promise<T>): Promise<T> {
    return body();
  }

  protected abstract createTransactionBoundDriver(
    tx: TTransaction,
    context: QueryExecutionContext
  ): TransactionScopeDriver<TClient, TTransaction>;

  holdsConnectionScope(): boolean {
    if (!this.serializeTransactions || this.inTransaction) return false;
    return connectionScopeUntracked()
      ? this.connectionQueue.busy
      : isConnectionScope(this.connectionQueue);
  }

  assertTransactionOptionsSupported(
    options: unknown,
    form: TransactionForm
  ): void {
    resolveTransactionOptions(this, options, form);
  }

  // biome-ignore lint/correctness/noUnusedPrivateClassMembers: invoked via bracket access from migrations/pinned-session.ts
  private assertPinnedSessionAllowed(): void {
    assertBaseOperationAllowedDuringTransaction(
      this,
      resolveExecutionContext(this, undefined, "pinnedSession")
    );
  }

  _execute<T = Record<string, unknown>>(
    query: Sql,
    context?: QueryExecutionContext
  ): Promise<QueryResult<T>> {
    return this.executeTypedStatement(query, context, (c, s, p, ctx) =>
      executeNormalizedProvider<T, TClient, TTransaction>(this, c, s, p, ctx)
    );
  }

  protected async executeTypedStatement<Result>(
    query: Sql,
    context: QueryExecutionContext | undefined,
    executeProvider: (
      client: TClient | TTransaction,
      sql: string,
      executionParams: unknown[],
      executionContext: QueryExecutionContext
    ) => Promise<Result>
  ): Promise<Result> {
    const executionContext = resolveExecutionContext(this, context, "execute");
    const send = (statement: Sql = query): Promise<Result> =>
      dispatchStatement(this, executionContext, async () => {
        const bound = boundStatement(this, statement);
        return sendStatement(
          this,
          this.buildStatement(bound),
          bound.values,
          executionContext,
          executeProvider
        );
      });
    const rewrites = getExecutionExtensionChain(executionContext)?.rewrites;
    return rewrites === undefined
      ? send()
      : rewrites.run(
          {
            kind: "statement",
            operation: executionContext.operation,
            model: executionContext.model,
            context: executionContext,
            driver: this,
            statement: query,
          },
          send
        );
  }

  _prepare(query: Sql, _context?: QueryExecutionContext): BatchQuery {
    const statement = new Sql([...query.strings], [...query.values]);
    const prepared = {
      sql: this.buildStatement(statement),
      params: [...statement.values],
    };
    registerPreparedStatement(prepared, statement);
    return prepared;
  }

  async _executeRaw<T = Record<string, unknown>>(
    sql: string,
    params?: unknown[],
    context?: QueryExecutionContext
  ): Promise<QueryResult<T>> {
    const executionContext = resolveExecutionContext(
      this,
      context,
      "executeRaw"
    );
    return dispatchStatement(this, executionContext, () =>
      sendStatement(
        this,
        sql,
        params ?? [],
        executionContext,
        (client, statement, executionParams) =>
          executeNormalizedProvider<T, TClient, TTransaction>(
            this,
            client,
            statement,
            executionParams,
            executionContext,
            true
          )
      )
    );
  }

  async _transaction<T>(
    fn: (tx: TTransaction) => Promise<T>,
    options?: TransactionOptions,
    context?: QueryExecutionContext
  ): Promise<T> {
    const plan = resolveTransactionOptions(this, options, "callback");
    if (!this.supportsTransactions) {
      throw unsupportedCallbackTransactionError(this.driverName);
    }
    const executionContext = resolveExecutionContext(
      this,
      context,
      "transaction"
    );
    const queued = this.serializeTransactions && !this.inTransaction;
    if (queued) {
      assertBaseOperationAllowedDuringTransaction(this, executionContext);
    }
    const maxWaitMs =
      plan?.maxWaitMode === "queue" ? plan.maxWaitMs : undefined;
    const wait = connectionQueueWait(maxWaitMs, {
      driverName: this.driverName,
      form: "callback",
    });
    const run = () =>
      runProviderTransactionCore(
        this,
        fn,
        plan,
        executionContext,
        "transaction"
      );
    return queued
      ? this.connectionQueue.enqueue(
          () => withConnectionScope(this.connectionQueue, run),
          wait
        )
      : run();
  }

  async withTransaction<T>(
    fn: (txDriver: Driver<TClient, TTransaction>) => Promise<T>,
    options?: TransactionOptions,
    context?: QueryExecutionContext
  ): Promise<T> {
    const plan = resolveTransactionOptions(this, options, "callback");
    const executionContext = resolveExecutionContext(
      this,
      context,
      "transaction"
    );
    const timeoutMs = plan?.timeoutMs;
    const forwardedOptions =
      timeoutMs === undefined ? options : withoutTimeout(options);
    let txDriver: TransactionScopeDriver<TClient, TTransaction> | undefined;
    return await this._transaction(
      async (tx) => {
        txDriver = this.createTransactionBoundDriver(tx, executionContext);
        const boundDriver = txDriver;
        const scopedBody = () => this.runTransactionBody(() => fn(boundDriver));
        const runBody = () =>
          timeoutMs === undefined
            ? scopedBody()
            : runWithTransactionTimeout(scopedBody, timeoutMs, {
                driverName: this.driverName,
                form: "callback",
              });
        try {
          const result = await runBody();
          txDriver.closeTransactionScope();
          await txDriver.waitForActiveOperations();
          txDriver.assertTransactionCommittable();
          return result;
        } catch (error) {
          txDriver.closeTransactionScope(error);
          await txDriver.waitForActiveOperations();
          const scopeFailure = txDriver.getTransactionFailure();
          throw scopeFailure && scopeFailure !== error
            ? withSuppressedFailure(error, scopeFailure)
            : error;
        }
      },
      forwardedOptions,
      executionContext
    );
  }

  protected async executeBatch<T>(
    client: TClient | TTransaction,
    queries: BatchQuery[],
    context?: QueryExecutionContext,
    _committed?: CommittedBatchNotification,
    _options?: BatchTransactionOptions
  ): Promise<QueryResult<T>[]> {
    const batchContext = context ?? { operation: "executeBatch" };
    const contextOf = (query: BatchQuery) =>
      query.context
        ? resolveExecutionContext(
            this,
            query.context,
            query.context.operation ?? "executeBatch"
          )
        : batchContext;
    const normalizeAt = (
      statementIndex: number,
      error: unknown,
      query: BatchQuery,
      params: unknown[]
    ) =>
      normalizeStatementFailure(
        this,
        error,
        query.sql,
        params,
        contextOf(query),
        true,
        statementIndex
      );
    return rewriteBatch(
      this,
      queries,
      batchContext,
      async (rewritten) => {
        const statements: (readonly [
          number,
          QueryExecutionContext,
          BatchQuery,
          unknown[],
        ])[] = [];
        for (const [statementIndex, query] of queries.entries()) {
          if (!query) continue;
          const statementContext = contextOf(query);
          let executionQuery: BatchQuery;
          try {
            executionQuery = materializeTrustedBatchQuery(
              this,
              query,
              statementContext,
              rewritten[statementIndex]
            );
          } catch (error) {
            throw normalizeAt(
              statementIndex,
              error,
              query,
              getBatchDiagnosticParameters(query)
            );
          }
          statements.push([
            statementIndex,
            statementContext,
            executionQuery,
            getBatchDiagnosticParameters(executionQuery),
          ]);
        }
        const results: QueryResult<T>[] = [];
        for (const [
          statementIndex,
          statementContext,
          executionQuery,
          diagnosticParams,
        ] of statements) {
          const { sql, params } = executionQuery;
          const verbatim = isVerbatimBatchQuery(executionQuery);
          results.push(
            await inUnit(
              this,
              "statement",
              statementContext,
              () =>
                executeNormalizedStatement(
                  this,
                  sql,
                  diagnosticParams,
                  statementContext,
                  () =>
                    verbatim
                      ? this.executeRaw<T>(
                          client,
                          sql,
                          params,
                          statementContext
                        )
                      : this.execute<T>(
                          client,
                          sql,
                          params ?? [],
                          statementContext
                        ),
                  true
                ).catch((error: unknown) => {
                  throw normalizeAt(
                    statementIndex,
                    error,
                    executionQuery,
                    diagnosticParams
                  );
                }),
              sql,
              params ?? [],
              diagnosticParams
            )
          );
        }
        return results;
      },
      (index, failure) => {
        const query = queries[index];
        return query === undefined
          ? failure
          : normalizeAt(
              index,
              failure,
              query,
              getBatchDiagnosticParameters(query)
            );
      }
    );
  }

  async _executeBatch<T>(
    queries: BatchQuery[],
    options?: BatchTransactionOptions,
    context?: QueryExecutionContext,
    committed?: CommittedBatchNotification
  ): Promise<QueryResult<T>[]> {
    resolveTransactionOptions(this, options, "batch");
    if (queries.length === 0) return [];
    if (!(this.supportsBatch || this.supportsTransactions)) {
      throw new TransactionError(
        `Driver "${this.driverName}" lacks transactions and batch.`,
        { meta: { driver: this.driverName, method: "$transaction([...])" } }
      );
    }
    const executionContext = resolveExecutionContext(
      this,
      context,
      "executeBatch"
    );
    const resultContext = {
      provider: this.driverName,
      operation: executionContext.operation ?? "executeBatch",
    };
    const prepareBatch = (batch: BatchQuery[]) =>
      prepareAtomicBatch(
        batch,
        executionContext,
        (params, statementContext) =>
          getDiagnosticParameters(params, statementContext, executionContext),
        canDiscloseParameters(executionContext)
      );

    if (this.supportsBatch) {
      if (committed && !this.supportsOrderedCommittedSegments) {
        throw new TransactionError(
          `Driver '${this.driverName}' lacks ordered committed segments.`
        );
      }
      const sendNativeBatch = async (
        rewritten: readonly (Sql | undefined)[]
      ) => {
        const { queries: batchQueries, diagnosticParams } = prepareBatch(
          queries.map((query, index) =>
            materializeTrustedBatchQuery(
              this,
              query,
              query.context ?? executionContext,
              rewritten[index]
            )
          )
        );
        const sql = batchQueries.map((query) => query.sql).join("; ");
        const client = await this.getClient(executionContext);
        const executeProvider = async () => {
          try {
            const results = await this.executeBatch<T>(
              client,
              batchQueries,
              executionContext,
              committed,
              options
            );
            assertNormalizedBatchResults(
              results,
              batchQueries.length,
              resultContext
            );
            return results;
          } catch (error) {
            failedBatchSql.set(
              queries,
              batchQueries.map(({ sql, context }, i) => ({
                sql,
                generated:
                  !!context?.model &&
                  context.model !== "$raw" &&
                  !!rewritten[i] &&
                  !getExecutionExtensionChain(executionContext)?.rewrites,
              }))
            );
            const index = findUniqueExecutionContextIndex(error, batchQueries);
            const statement =
              index === undefined ? undefined : batchQueries[index];
            throw normalizeStatementFailure(
              this,
              error,
              statement ? statement.sql : sql,
              statement
                ? getBatchDiagnosticParameters(statement)
                : diagnosticParams,
              statement?.context ?? executionContext,
              true,
              statement ? index : undefined
            );
          }
        };
        return inUnit(
          this,
          "statement",
          executionContext,
          () =>
            executeNormalizedStatement(
              this,
              sql,
              diagnosticParams,
              executionContext,
              executeProvider,
              false
            ),
          sql,
          undefined,
          undefined,
          batchQueries
        );
      };
      const submitNativeBatch = () =>
        rewriteBatch(
          this,
          queries,
          executionContext,
          sendNativeBatch,
          (_index, failure) => failure
        );
      if (this.serializeTransactions && !this.inTransaction) {
        assertBaseOperationAllowedDuringTransaction(this, executionContext);
        return this.connectionQueue.enqueue(
          submitNativeBatch,
          connectionQueueWait(undefined, {
            driverName: this.driverName,
            form: "batch",
          })
        );
      }
      return submitNativeBatch();
    }

    const { queries: batchQueries } = prepareBatch(queries);
    const runSequentialBatch = async (client: TClient | TTransaction) => {
      const results = await this.executeBatch<T>(
        client,
        batchQueries,
        executionContext
      );
      assertNormalizedBatchResults(results, batchQueries.length, resultContext);
      return results;
    };
    return this.inTransaction
      ? runSequentialBatch(await this.getClient(executionContext))
      : this._transaction(runSequentialBatch, options, executionContext);
  }

  protected transactionCleanupFailed(error: Error): void {
    this.transactionPoisonError ??= error;
  }
}
