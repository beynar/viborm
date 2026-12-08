/**
 * LibSQL Driver (Turso)
 *
 * Driver implementation for @libsql/client - Turso's libSQL client.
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
import { ConnectionError, QueryError, VibORMErrorCode } from "@errors";
import type { Client, Config, InValue, Transaction } from "@libsql/client";
import { physicalConnectionQueue } from "../connection-scope";
import {
  Driver,
  type DriverResultParser,
  type QueryExecutionContext,
} from "../driver";
import { getExecutionTransactionPhases } from "../execution-context";
import { normalizeProviderRowCount } from "../normalized-result";
import {
  acquireWithMaxWait,
  convertValueForSQLite,
  type DriverTransactionOptions,
  isSQLiteBinaryValue,
  nestedTransactionDispatchError,
  runTransactionLifecycle,
  sqliteBinaryToUint8Array,
  sqliteResultParser,
  type TransactionOptionSupport,
} from "../shared";
import { refuseUnknownDriverConfigKeys } from "../shared/driver-options";
import { normalizeSQLiteRawRows } from "../shared/sqlite-utils";
import type { QueryResult } from "../types";

// ============================================================
// EXPORTED OPTIONS
// ============================================================

// A native BUSY can leave libSQL's private pooled connection unusable.
// The Client API cannot recover that exact handle without affecting borrowers.
const unsafeLocalClients = new WeakSet<Client>();

export type LibSQLOptions = Omit<Config, "url">;

export interface LibSQLDriverOptions {
  client?: Client;
  databaseUrl?: string;
  dataDir?: string;
  authToken?: string;
  options?: LibSQLOptions;
}

export type LibSQLClientConfig<C extends DriverConfig> = LibSQLDriverOptions &
  C;

const LIBSQL_CONFIG_KEYS: Record<keyof LibSQLDriverOptions, true> = {
  client: true,
  databaseUrl: true,
  dataDir: true,
  authToken: true,
  options: true,
};

function convertValuesForLibSQL(values: unknown[]): InValue[] {
  return values.map((parameter) => {
    const value = convertValueForSQLite(parameter);
    if (typeof value === "string" && value.includes("\0")) {
      throw new QueryError(
        "libSQL cannot preserve strings containing NUL bytes",
        { code: VibORMErrorCode.INVALID_INPUT, meta: { driver: "libsql" } }
      );
    }
    if (isSQLiteBinaryValue(value)) {
      return value instanceof ArrayBuffer
        ? value
        : sqliteBinaryToUint8Array(value);
    }
    if (
      value === null ||
      typeof value === "string" ||
      typeof value === "number" ||
      typeof value === "bigint" ||
      typeof value === "boolean" ||
      value instanceof Date
    ) {
      return value;
    }
    throw new TypeError(
      'Driver "libsql" received an unsupported SQLite parameter value.'
    );
  });
}

// libsql reports rowsAffected: 0 for mutations with a RETURNING clause even
// when rows come back, so returned rows are the more reliable count.
const libsqlRowCount = (
  result: {
    rows: unknown[];
    rowsAffected: number;
  },
  operation: string
): number => {
  const affected = normalizeProviderRowCount(result.rowsAffected, {
    provider: "libsql",
    operation,
  });
  return result.rows.length > 0 ? result.rows.length : affected;
};

// ============================================================
// DRIVER IMPLEMENTATION
// ============================================================

function libsqlDatabaseUrl(options: LibSQLDriverOptions): string {
  if (options.databaseUrl) return options.databaseUrl;
  if (options.dataDir) return `file:${options.dataDir}`;
  return "file::memory:";
}

async function quarantineLibSQLOnBusy<R>(
  driver: LibSQLDriver,
  client: Client | Transaction,
  work: () => Promise<R>
): Promise<R> {
  try {
    return await work();
  } catch (error) {
    if (
      driver["serializeTransactions"] &&
      !("commit" in client) &&
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      typeof error.code === "string" &&
      (error.code === "SQLITE_BUSY" || error.code.startsWith("SQLITE_BUSY_"))
    ) {
      unsafeLocalClients.add(client);
      driver["closeRetryClient"] = client;
      driver["client"] = null;
      driver["initPromise"] = null;
    }
    throw error;
  }
}

export class LibSQLDriver extends Driver<Client, Client | Transaction> {
  readonly adapter: DatabaseAdapter = new SQLiteAdapter();
  readonly maxBindParametersPerStatement: number | undefined = 32_766;
  readonly result: DriverResultParser = sqliteResultParser;
  protected override readonly serializeTransactions: boolean;

  private readonly _p: {
    readonly o: LibSQLDriverOptions;
    readonly c: Client | undefined;
  };

  constructor(options: LibSQLDriverOptions = {}) {
    super("sqlite", "libsql");
    const suppliedClient = options.client;
    this._p = { o: options, c: suppliedClient };
    if (suppliedClient) {
      this.serializeTransactions = suppliedClient.protocol === "file";
      this.client = suppliedClient;
      if (this.serializeTransactions)
        Object.defineProperty(this, "connectionQueue", {
          value: physicalConnectionQueue(suppliedClient),
        });
    } else {
      const url = libsqlDatabaseUrl(options);
      this.serializeTransactions =
        url === ":memory:" || url.startsWith("file:");
    }
  }

  protected async initClient(): Promise<Client> {
    if (this._p.c) return this._p.c;
    const { createClient } = await import("@libsql/client");
    const { authToken, options = {} } = this._p.o;
    return createClient({
      url: libsqlDatabaseUrl(this._p.o),
      authToken,
      timeout: 5000,
      ...options,
      intMode: "bigint",
    });
  }

  protected async closeClient(client: Client | Transaction): Promise<void> {
    if (client !== this._p.c && "close" in client) {
      client.close();
      if (!("commit" in client)) unsafeLocalClients.delete(client);
    }
  }

  protected async execute<T>(
    client: Client | Transaction,
    sql: string,
    params: unknown[],
    context?: QueryExecutionContext
  ): Promise<QueryResult<T>> {
    const operation = context?.operation ?? "execute";
    const result = await quarantineLibSQLOnBusy(this, client, () =>
      client.execute({ sql, args: convertValuesForLibSQL(params) })
    );
    const rows = (
      context?.model === "$raw"
        ? normalizeSQLiteRawRows(result.rows)
        : result.rows
    ) as T[];
    return {
      rows,
      rowCount: libsqlRowCount(result, operation),
    };
  }

  protected async executeRaw<T>(
    client: Client | Transaction,
    sql: string,
    params: unknown[] | undefined,
    context?: QueryExecutionContext
  ): Promise<QueryResult<T>> {
    const operation = context?.operation ?? "executeRaw";
    const result = await quarantineLibSQLOnBusy(this, client, () =>
      client.execute({
        sql,
        args: params ? convertValuesForLibSQL(params) : [],
      })
    );
    return {
      rows: normalizeSQLiteRawRows(result.rows) as T[],
      rowCount: libsqlRowCount(result, operation),
    };
  }

  protected override transactionOptionSupport(): TransactionOptionSupport {
    return {
      isolationLevel: "serializable-only",
      isolationLevelReason:
        "libSQL serializes writers like SQLite; only Serializable is supported",
      timeout: true,
      maxWait: this.serializeTransactions ? "queue" : "acquisition",
    };
  }

  protected async transaction<T>(
    client: Client | Transaction,
    fn: (tx: Client | Transaction) => Promise<T>,
    context?: QueryExecutionContext,
    options?: DriverTransactionOptions
  ): Promise<T> {
    if ("commit" in client) {
      throw nestedTransactionDispatchError(this.driverName);
    }

    const tx = await acquireWithMaxWait(
      () =>
        quarantineLibSQLOnBusy(this, client, () => client.transaction("write")),
      (acquired) => acquired.close(),
      options?.maxWaitMs,
      { driverName: this.driverName, form: "callback" }
    );
    return runTransactionLifecycle({
      begin: () => undefined,
      callback: () => fn(tx),
      commit: () => tx.commit(),
      rollback: () => tx.rollback(),
      phases: getExecutionTransactionPhases(context),
      close: () => tx.close(),
    });
  }

  protected override transactionCleanupFailed(_error: Error): void {
    // Transactions own dedicated provider connections, including :memory:.
  }

  protected override async getClient(
    context?: QueryExecutionContext
  ): Promise<Client | Transaction> {
    const client = await super.getClient(context);
    if (!("commit" in client) && unsafeLocalClients.has(client)) {
      throw new ConnectionError(
        "Local libSQL encountered SQLITE_BUSY; disconnect or replace the client before reuse.",
        { code: VibORMErrorCode.CONNECTION_CLOSED, meta: { driver: "libsql" } }
      );
    }
    return client;
  }
}

// ============================================================
// CONVENIENCE FUNCTION
// ============================================================

export function createClient<S extends Schema, C extends DriverConfig<S>>(
  config: LibSQLClientConfig<C> &
    DriverConfig<S> &
    NoExtraDriverConfigKeys<C, LibSQLDriverOptions, S>
): VibORMClient<{
  [P in keyof LinkedClientConfig<
    C & { driver: LibSQLDriver }
  >]: LinkedClientConfig<C & { driver: LibSQLDriver }>[P];
}> {
  refuseUnknownDriverConfigKeys(config, "libsql", LIBSQL_CONFIG_KEYS);
  const { client, databaseUrl, dataDir, authToken, options } = config;

  const driver = new LibSQLDriver({
    client,
    databaseUrl,
    dataDir,
    authToken,
    options,
  });

  return createClientFromDriverConfig<S, C, LibSQLDriver>(config, driver);
}
