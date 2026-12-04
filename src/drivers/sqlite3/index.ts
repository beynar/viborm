import { physicalConnectionQueue } from "../connection-scope";
/**
 * SQLite3 Driver
 *
 * Driver implementation for better-sqlite3 (synchronous SQLite).
 */

import { Buffer } from "node:buffer";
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
import { ClientInitializationError } from "@errors";
import type { Sql } from "@sql";
import Database from "better-sqlite3";
import {
  type AnyDriver,
  Driver,
  type DriverResultParser,
  type QueryExecutionContext,
  SQLITE_MIGRATION_CAPABILITY,
} from "../driver";
import { assertNormalizedQueryResult } from "../normalized-result";
import {
  assertPositionalRows,
  borrowPositionalResult,
  type ProjectionExecutionResult,
  registerPositionalResultDriver,
} from "../positional-result";
import {
  convertValueForSQLite,
  isSQLiteBinaryValue,
  sqliteBinaryToUint8Array,
  sqliteResultParser,
  type TransactionOptionSupport,
} from "../shared";
import { refuseUnknownDriverConfigKeys } from "../shared/driver-options";
import {
  LOCAL_SQLITE_TRANSACTION_SUPPORT,
  normalizeSQLiteRawRows,
  parseSQLiteField,
  runLocalSQLiteTransaction,
} from "../shared/sqlite-utils";
import type { QueryResult } from "../types";

type SQLite3Database = Database.Database;
type SQLite3Statement = Database.Statement;

/**
 * Compiling SQL costs about as much as running a small read (~4 µs), and the
 * engine emits the same text for the same query shape, so each database keeps
 * its recent statements: one map for positional reads (raw, safe integers) and
 * one for keyed reads and writes, since a statement's modes are its own state.
 * Only a stock `prepare` is bypassed; a database whose `prepare` was replaced
 * sees every call. Oldest-first eviction bounds the native memory held.
 */
const STATEMENT_CACHE_LIMIT = 100;
const statementCaches = new WeakMap<
  SQLite3Database,
  readonly [Map<string, SQLite3Statement>, Map<string, SQLite3Statement>]
>();
const stockPrepare = Database.prototype.prepare;

function cachedStatement(
  db: SQLite3Database,
  sql: string,
  positional: boolean
): SQLite3Statement {
  if (db.prepare !== stockPrepare) return db.prepare(sql);
  let caches = statementCaches.get(db);
  if (!caches) {
    caches = [new Map(), new Map()];
    statementCaches.set(db, caches);
  }
  const cache = caches[positional ? 0 : 1];
  let statement = cache.get(sql);
  if (statement === undefined) {
    statement = db.prepare(sql);
    if (cache.size === STATEMENT_CACHE_LIMIT)
      cache.delete(cache.keys().next().value as string);
  } else {
    cache.delete(sql);
  }
  cache.set(sql, statement);
  return statement;
}

function convertValuesForSQLite3(values: unknown[]): unknown[] {
  return values.map((parameter) => {
    const value = convertValueForSQLite(parameter);
    if (Buffer.isBuffer(value) || !isSQLiteBinaryValue(value)) {
      return value;
    }
    const bytes = sqliteBinaryToUint8Array(value);
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  });
}

// ============================================================
// EXPORTED OPTIONS
// ============================================================

export type SQLite3Options = Database.Options;

export interface SQLite3DriverOptions {
  client?: SQLite3Database;
  dataDir?: string;
  options?: SQLite3Options;
}

export type SQLite3ClientConfig<C extends DriverConfig> = SQLite3DriverOptions &
  C;

const SQLITE3_CONFIG_KEYS: Record<keyof SQLite3DriverOptions, true> = {
  client: true,
  dataDir: true,
  options: true,
};

// ============================================================
// DRIVER IMPLEMENTATION
// ============================================================

function sqlite3Surface(adapter: DatabaseAdapter): readonly unknown[] {
  const { result } = adapter;
  return [
    adapter,
    result,
    result.parseField,
    result.parseRelation,
    result.parseResult,
  ];
}

function isSQLite3PositionalClient(client: SQLite3Database): boolean {
  return (
    Object.getPrototypeOf(client) === Database.prototype &&
    !Object.hasOwn(client, "prepare") &&
    Object.getOwnPropertyDescriptor(Database.prototype, "prepare")?.value ===
      stockPrepare
  );
}

function isSQLite3PositionalCandidate(driver: AnyDriver): boolean {
  if (!(driver instanceof SQLite3Driver)) return false;
  const p = driver["_p"];
  const s = p.s;
  const { adapter } = driver;
  const { result } = adapter;
  const client = driver["client"];
  return (
    p.o.options?.nativeBinding === undefined &&
    Object.getPrototypeOf(driver) === SQLite3Driver.prototype &&
    driver._execute === sqlite3ExecuteEntry &&
    driver["execute"] === sqlite3Execute &&
    driver["executeTypedStatement"] === sqlite3TypedStatement &&
    driver.result === sqliteResultParser &&
    driver.result.parseField === parseSQLiteField &&
    driver.result.parseRelation === undefined &&
    driver.result.parseResult === undefined &&
    s[0] === adapter &&
    s[1] === result &&
    s[2] === result.parseField &&
    s[3] === result.parseRelation &&
    s[4] === result.parseResult &&
    (client === undefined ||
      client === null ||
      isSQLite3PositionalClient(client))
  );
}

function isSQLite3PositionalProducer(
  driver: SQLite3Driver,
  client: SQLite3Database
): boolean {
  return isSQLite3PositionalCandidate(driver) && driver["client"] === client;
}

function runSQLite3Statement<T>(
  db: SQLite3Database,
  sql: string,
  values: unknown[] | undefined,
  typed: boolean
): QueryResult<T> {
  const stmt = typed ? cachedStatement(db, sql, false) : db.prepare(sql);
  if (stmt.reader) {
    stmt.safeIntegers(true);
    const rows = (values ? stmt.all(...values) : stmt.all()) as T[];
    return {
      rows: typed ? rows : normalizeSQLiteRawRows(rows),
      rowCount: rows.length,
    };
  }
  const result = values ? stmt.run(...values) : stmt.run();
  return { rows: [] as T[], rowCount: result.changes };
}

async function executeSQLite3Positional(
  driver: SQLite3Driver,
  query: Sql,
  context: QueryExecutionContext
): Promise<ProjectionExecutionResult> {
  let producer: SQLite3Database | undefined;
  const response = await driver["executeTypedStatement"](
    query,
    context,
    async (
      client,
      statement,
      params,
      executionContext
    ): Promise<ProjectionExecutionResult> => {
      const resultContext = {
        provider: driver.driverName,
        operation: executionContext.operation ?? "execute",
      };
      if (!isSQLite3PositionalProducer(driver, client)) {
        const result = await driver["execute"]<unknown>(
          client,
          statement,
          params,
          executionContext
        );
        assertNormalizedQueryResult(result, resultContext);
        return { kind: "borrowed", result };
      }
      const values = convertValuesForSQLite3(params);
      const prepared = cachedStatement(client, statement, true);
      if (!prepared.reader) {
        const result = prepared.run(...values);
        const borrowed = { rows: [], rowCount: result.changes };
        assertNormalizedQueryResult(borrowed, resultContext);
        return { kind: "borrowed", result: borrowed };
      }
      producer = client;
      prepared.safeIntegers(true);
      const rows = prepared.raw().all(...values) as unknown[][];
      const columns = prepared.columns().map((column) => column.name);
      assertPositionalRows(rows, columns, resultContext);
      return { kind: "positional", rows, columns };
    }
  );
  if (
    response.kind === "positional" &&
    !(producer && isSQLite3PositionalProducer(driver, producer))
  ) {
    return { kind: "borrowed", result: borrowPositionalResult(response) };
  }
  return response;
}

export class SQLite3Driver extends Driver<SQLite3Database, SQLite3Database> {
  readonly adapter: DatabaseAdapter = new SQLiteAdapter();
  readonly maxBindParametersPerStatement: number | undefined = 32_766;
  readonly result: DriverResultParser = sqliteResultParser;
  readonly sqliteMigrationCapability = SQLITE_MIGRATION_CAPABILITY;
  protected override readonly serializeTransactions = true;
  /** better-sqlite3 reads `?NNN` as a name, never by position. */
  protected override get numbersPlaceholders(): boolean {
    return false;
  }

  private readonly _p: {
    readonly o: SQLite3DriverOptions;
    readonly c: SQLite3Database | undefined;
    readonly s: readonly unknown[];
  };

  constructor(options: SQLite3DriverOptions = {}) {
    super("sqlite", "sqlite3");
    const suppliedClient = options.client;
    this._p = {
      o: options,
      c: suppliedClient,
      s: sqlite3Surface(this.adapter),
    };

    if (suppliedClient) {
      if (suppliedClient.pragma("foreign_keys", { simple: true }) !== 1) {
        throw new ClientInitializationError(
          "A supplied SQLite database must enable PRAGMA foreign_keys = ON before wrapping.",
          { meta: { driver: "sqlite3" } }
        );
      }
      this.client = suppliedClient;
      Object.defineProperty(this, "connectionQueue", {
        value: physicalConnectionQueue(suppliedClient),
      });
    }
    if (isSQLite3PositionalCandidate(this)) {
      registerPositionalResultDriver(
        this,
        (query, context) => executeSQLite3Positional(this, query, context),
        isSQLite3PositionalCandidate
      );
    }
  }

  protected async initClient(): Promise<SQLite3Database> {
    if (this._p.c !== undefined) {
      return this._p.c;
    }
    const dataDir = this._p.o.dataDir ?? ":memory:";
    const options = this._p.o.options ?? {};

    const db = new Database(dataDir, options);
    db.pragma("foreign_keys = ON");
    if (options.timeout === undefined) db.pragma("busy_timeout = 5000");
    return db;
  }

  protected async closeClient(db: SQLite3Database): Promise<void> {
    if (db === this._p.c) {
      return;
    }
    db.close();
  }

  protected async execute<T>(
    client: SQLite3Database,
    sql: string,
    params: unknown[],
    _context?: QueryExecutionContext
  ): Promise<QueryResult<T>> {
    const values = convertValuesForSQLite3(params);
    return runSQLite3Statement<T>(
      client,
      sql,
      values,
      _context?.model !== "$raw"
    );
  }

  protected async executeRaw<T>(
    client: SQLite3Database,
    sql: string,
    params?: unknown[]
  ): Promise<QueryResult<T>> {
    const values = params ? convertValuesForSQLite3(params) : undefined;
    return runSQLite3Statement<T>(client, sql, values, false);
  }

  protected override transactionOptionSupport(): TransactionOptionSupport {
    return LOCAL_SQLITE_TRANSACTION_SUPPORT;
  }

  protected async transaction<T>(
    client: SQLite3Database,
    fn: (tx: SQLite3Database) => Promise<T>,
    context?: QueryExecutionContext
  ): Promise<T> {
    return runLocalSQLiteTransaction(client, fn, context);
  }
}

const sqlite3ExecuteEntry = SQLite3Driver.prototype._execute;
const sqlite3Execute = SQLite3Driver.prototype["execute"];
const sqlite3TypedStatement = SQLite3Driver.prototype["executeTypedStatement"];

// ============================================================
// CONVENIENCE FUNCTION
// ============================================================

export function createClient<S extends Schema, C extends DriverConfig<S>>(
  config: SQLite3ClientConfig<C> &
    DriverConfig<S> &
    NoExtraDriverConfigKeys<C, SQLite3DriverOptions, S>
): VibORMClient<{
  [P in keyof LinkedClientConfig<
    C & { driver: SQLite3Driver }
  >]: LinkedClientConfig<C & { driver: SQLite3Driver }>[P];
}> {
  refuseUnknownDriverConfigKeys(config, "sqlite3", SQLITE3_CONFIG_KEYS, {
    databaseUrl: "pass the database file as dataDir",
  });
  const { client, dataDir, options } = config;

  const driver = new SQLite3Driver({ client, dataDir, options });

  return createClientFromDriverConfig<S, C, SQLite3Driver>(config, driver);
}
