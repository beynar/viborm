/**
 * Cloudflare D1 Driver (Bindings)
 *
 * Driver implementation for Cloudflare D1 using Worker bindings.
 * Note: D1 does not support true transactions - batch() provides atomicity only.
 */

import type { DatabaseAdapter } from "@adapters/database-adapter";
import { SQLiteAdapter } from "@adapters/databases/sqlite/sqlite-adapter";
import {
  createClientFromDriverConfig,
  type DriverConfig,
  type LinkedClientConfig,
  type NoExtraDriverConfigKeys,
  type VibORMClient,
} from "@client/client";
import type { Schema } from "@client/types";
import type { D1Database, D1DatabaseSession } from "@cloudflare/workers-types";
import { QueryError } from "@errors";
import type { Sql } from "@sql";
import { assertStatementBindParameterCapacity } from "../bind-parameter-capacity";
import {
  type AnyDriver,
  D1_MIGRATION_CAPABILITY,
  Driver,
  type DriverResultParser,
  type QueryExecutionContext,
} from "../driver";
import { isVerbatimBatchQuery } from "../driver-batch-query-kind";
import {
  getBatchDiagnosticParameters,
  normalizeStatementFailure,
} from "../driver-instrumentation";
import {
  assertNormalizedQueryResult,
  isNormalizedResultRow,
} from "../normalized-result";
import {
  assertPositionalRows,
  type ProjectionExecutionResult,
  registerPositionalResultDriver,
} from "../positional-result";
import {
  classifySQLiteStatementResult,
  convertValuesForSQLite,
  isSQLiteInsertStatement,
  sqliteResultParser,
  type TransactionOptionSupport,
  unsupportedCallbackTransactionError,
} from "../shared";
import { refuseUnknownDriverConfigKeys } from "../shared/driver-options";
import { parseSQLiteField } from "../shared/sqlite-utils";
import type {
  BatchQuery,
  CommittedBatchNotification,
  QueryResult,
} from "../types";

// ============================================================
// EXPORTED OPTIONS
// ============================================================

export interface D1DriverOptions {
  database: D1Database | D1DatabaseSession;
}

export type D1ClientConfig<C extends DriverConfig> = D1DriverOptions & C;

const D1_CONFIG_KEYS: Record<keyof D1DriverOptions, true> = { database: true };

interface D1BindingResult<T> {
  success: true;
  results: T[] | null;
  meta: { changes: number; last_row_id: number };
}

function convertD1Parameters(values: unknown[]): unknown[] {
  return convertValuesForSQLite(values).map((value) =>
    typeof value === "bigint" ? value.toString() : value
  );
}

const ROW_PRODUCING_OPERATIONS = new Set(
  "aggregate count create createManyAndReturn delete deleteManyAndReturn exist findFirst findMany findUnique groupBy update updateManyAndReturn upsert".split(
    " "
  )
);

function malformedD1Result(
  context: QueryExecutionContext,
  reason: string
): QueryError {
  const operation = context.operation ?? "execute";
  return new QueryError(
    `Driver "d1" malformed payload for "${operation}": ${reason}.`,
    { meta: { driver: "d1", ...context, operation } }
  );
}

function assertD1BindingResult<T>(
  result: unknown,
  context: QueryExecutionContext
): asserts result is D1BindingResult<T> {
  const m = isNormalizedResultRow(result) ? result.meta : undefined;
  if (
    !isNormalizedResultRow(result) ||
    result.success !== true ||
    (result.results !== null &&
      !(
        Array.isArray(result.results) &&
        result.results.every(isNormalizedResultRow)
      )) ||
    !isNormalizedResultRow(m) ||
    !Number.isSafeInteger(m.changes) ||
    (m.changes as number) < 0 ||
    !Number.isInteger(m.last_row_id)
  )
    throw malformedD1Result(context, "invalid results/meta");
}

function normalizeD1Result<T>(
  result: unknown,
  sql: string,
  context: QueryExecutionContext,
  enforceOperationContract: boolean
): QueryResult<T> {
  const operation = context.operation ?? "execute";
  assertD1BindingResult<T>(result, context);
  let rows: T[];
  if (result.results === null) {
    if (
      (enforceOperationContract && ROW_PRODUCING_OPERATIONS.has(operation)) ||
      classifySQLiteStatementResult(sql) !== "no-rows"
    )
      throw malformedD1Result(context, "null results");
    rows = [];
  } else {
    rows = result.results;
  }
  // D1 reports the connection's most recent row id on later statements too.
  // Publish it only for the INSERT/REPLACE statement that owns that identity.
  // D1 rounds 64-bit row ids in this numeric metadata. Exact RETURNING rows
  // remain authoritative; unusable optional metadata must never become a key.
  const insertId =
    isSQLiteInsertStatement(sql) &&
    Number.isSafeInteger(result.meta.last_row_id)
      ? result.meta.last_row_id
      : undefined;
  return {
    rows,
    rowCount: result.meta.changes === 0 ? rows.length : result.meta.changes,
    ...(insertId !== undefined && insertId > 0 ? { insertId } : {}),
  };
}

// ============================================================
// DRIVER IMPLEMENTATION
// ============================================================

function d1Surface(adapter: DatabaseAdapter): readonly unknown[] {
  const { result } = adapter;
  return [
    adapter,
    result,
    result.parseField,
    result.parseRelation,
    result.parseResult,
  ];
}

const d1Surfaces = new WeakMap<D1Driver, readonly unknown[]>();

function isD1PositionalCandidate(driver: AnyDriver): boolean {
  if (!(driver instanceof D1Driver)) return false;
  const s = d1Surfaces.get(driver);
  if (!s) return false;
  const { adapter } = driver;
  const { result } = adapter;
  return (
    Object.getPrototypeOf(driver) === D1Driver.prototype &&
    driver._execute === d1ExecuteEntry &&
    driver["execute"] === d1Execute &&
    driver["executeTypedStatement"] === d1TypedStatement &&
    driver.result === sqliteResultParser &&
    driver.result.parseField === parseSQLiteField &&
    driver.result.parseRelation === undefined &&
    driver.result.parseResult === undefined &&
    s[0] === adapter &&
    s[1] === result &&
    s[2] === result.parseField &&
    s[3] === result.parseRelation &&
    s[4] === result.parseResult
  );
}

async function executeD1Statement<T>(
  client: D1Database | D1DatabaseSession,
  sql: string,
  params: unknown[],
  context: QueryExecutionContext
): Promise<QueryResult<T>> {
  const values = convertD1Parameters(params);
  const result: unknown = await client
    .prepare(sql)
    .bind(...values)
    .run<T>();
  return normalizeD1Result<T>(result, sql, context, true);
}

function executeD1Positional(
  driver: D1Driver,
  query: Sql,
  context: QueryExecutionContext
): Promise<ProjectionExecutionResult> {
  return driver["executeTypedStatement"](
    query,
    context,
    async (
      client,
      sql,
      params,
      executionContext
    ): Promise<ProjectionExecutionResult> => {
      if (!isD1PositionalCandidate(driver)) {
        const result = await driver["execute"]<unknown>(
          client,
          sql,
          params,
          executionContext
        );
        assertNormalizedQueryResult(result, {
          provider: driver.driverName,
          operation: executionContext.operation ?? "execute",
        });
        return { kind: "borrowed", result };
      }
      const values = convertD1Parameters(params);
      const raw: unknown = await client
        .prepare(sql)
        .bind(...values)
        .raw({ columnNames: true });
      const [header, ...rows] = Array.isArray(raw) ? raw : [];
      const columns = header ?? [];
      if (
        !(
          Array.isArray(raw) &&
          Array.isArray(columns) &&
          columns.every((column: unknown) => typeof column === "string")
        )
      )
        throw malformedD1Result(executionContext, "malformed positional rows");
      assertPositionalRows(rows, columns, {
        provider: driver.driverName,
        operation: executionContext.operation ?? "execute",
      });
      return { kind: "positional", rows, columns };
    }
  );
}

export class D1Driver extends Driver<
  D1Database | D1DatabaseSession,
  D1Database | D1DatabaseSession
> {
  readonly adapter: DatabaseAdapter = new SQLiteAdapter({
    temporaryObjects: false,
    deepExpressions: false,
    sharedRelationBodies: true,
    compoundSelectTerms: 5,
    relationsPerStatement: 256,
    countsCascadedChanges: true,
    castBigIntLiterals: true,
  });
  readonly maxBindParametersPerStatement: number | undefined = 100;
  readonly result: DriverResultParser = sqliteResultParser;
  readonly supportsTransactions = false;
  readonly supportsBatch = true;
  readonly supportsOrderedCommittedSegments = true;
  /** Read-only: no foreign-key switch outside a batch, no migration lock. */
  readonly sqliteMigrationCapability = D1_MIGRATION_CAPABILITY;

  private readonly _o: D1DriverOptions;

  constructor(options: D1DriverOptions) {
    super("sqlite", "d1");
    this._o = options;
    this.client = options.database;
    d1Surfaces.set(this, d1Surface(this.adapter));
    registerPositionalResultDriver(
      this,
      (query, context) => executeD1Positional(this, query, context),
      isD1PositionalCandidate
    );
  }

  protected async initClient(): Promise<D1Database | D1DatabaseSession> {
    return this._o.database;
  }

  protected async closeClient(
    _db: D1Database | D1DatabaseSession
  ): Promise<void> {
    // D1 bindings don't need to be closed
  }

  protected async execute<T>(
    client: D1Database | D1DatabaseSession,
    sql: string,
    params: unknown[],
    context?: QueryExecutionContext
  ): Promise<QueryResult<T>> {
    return executeD1Statement<T>(
      client,
      sql,
      params,
      context ?? { operation: "execute" }
    );
  }

  protected async executeRaw<T>(
    client: D1Database | D1DatabaseSession,
    sql: string,
    params: unknown[] | undefined,
    context?: QueryExecutionContext
  ): Promise<QueryResult<T>> {
    const values = params ?? [];
    assertStatementBindParameterCapacity(
      { values },
      this.driverName,
      this.maxBindParametersPerStatement,
      "raw statement"
    );
    return executeD1Statement<T>(
      client,
      sql,
      values,
      context ?? { operation: "executeRaw" }
    );
  }

  protected override transactionOptionSupport(): TransactionOptionSupport {
    return {
      isolationLevel: "unsupported",
      isolationLevelReason: "D1 batch has no configurable tx",
      timeout: false,
      timeoutReason: "D1 batch has no interactive body",
      maxWait: "unsupported",
      maxWaitReason: "D1 batch has no connection wait",
    };
  }

  protected transaction<T>(
    _client: D1Database | D1DatabaseSession,
    _fn: (tx: D1Database | D1DatabaseSession) => Promise<T>
  ): Promise<T> {
    return Promise.reject(unsupportedCallbackTransactionError(this.driverName));
  }

  /**
   * Execute multiple queries atomically using D1's native batch() API.
   * All queries succeed or all fail together.
   */
  protected async executeBatch<T>(
    client: D1Database | D1DatabaseSession,
    queries: BatchQuery[],
    context?: QueryExecutionContext,
    committed?: CommittedBatchNotification
  ): Promise<QueryResult<T>[]> {
    const batchContext = context ?? { operation: "executeBatch" };
    const statements: ReturnType<D1Database["prepare"]>[] = [];
    for (const query of queries) {
      const statementContext = query.context ?? batchContext;
      if (isVerbatimBatchQuery(query))
        assertStatementBindParameterCapacity(
          { values: query.params ?? [] },
          this.driverName,
          this.maxBindParametersPerStatement,
          "raw statement"
        );
      try {
        const values = query.params ? convertD1Parameters(query.params) : [];
        statements.push(client.prepare(query.sql).bind(...values));
      } catch (error) {
        throw normalizeStatementFailure(
          this,
          error,
          query.sql,
          getBatchDiagnosticParameters(query),
          statementContext,
          true
        );
      }
    }

    const results: unknown = await client.batch<T>(statements);
    await committed?.();

    if (!Array.isArray(results) || results.length !== queries.length) {
      const actualResultCount = Array.isArray(results) ? results.length : 0;
      throw malformedD1Result(
        batchContext,
        `expected ${queries.length} results, got ${actualResultCount}`
      );
    }

    const normalized: QueryResult<T>[] = [];
    for (let index = 0; index < results.length; index += 1) {
      const query = queries[index];
      if (!query)
        throw malformedD1Result(batchContext, `missing query ${index}`);
      normalized.push(
        normalizeD1Result<T>(
          results[index],
          query.sql,
          query.context ?? batchContext,
          false
        )
      );
    }
    return normalized;
  }
}

const d1ExecuteEntry = D1Driver.prototype._execute;
const d1Execute = D1Driver.prototype["execute"];
const d1TypedStatement = D1Driver.prototype["executeTypedStatement"];

// ============================================================
// CONVENIENCE FUNCTION
// ============================================================

export function createClient<S extends Schema, C extends DriverConfig<S>>(
  config: D1ClientConfig<C> &
    DriverConfig<S> &
    NoExtraDriverConfigKeys<C, D1DriverOptions, S>
): VibORMClient<{
  [P in keyof LinkedClientConfig<C & { driver: D1Driver }>]: LinkedClientConfig<
    C & { driver: D1Driver }
  >[P];
}> {
  refuseUnknownDriverConfigKeys(config, "d1", D1_CONFIG_KEYS);
  const { database } = config;

  const driver = new D1Driver({ database });

  return createClientFromDriverConfig<S, C, D1Driver>(config, driver);
}
