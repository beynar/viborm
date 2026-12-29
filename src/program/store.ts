/**
 * `store(client, options?)`: client-bound publisher for VibORM's database
 * program store (`_viborm_programs`), exported from `viborm/program`.
 */
import type { WireDialect } from "@adapters/shared/wire-encode";
import type { AnyDriver } from "@drivers/exports";
import {
  QueryError,
  UnsupportedOperationError,
  VibORMErrorCode,
} from "@errors";
import { type BoundDefine, define } from "./define";
import { driverSend } from "./driver-send";
import { taggedSend } from "./send";
import {
  MAX_SCOPE_BYTES,
  PROGRAM_STORE_TABLE,
  quoteIdent,
  validateIdentifier,
  validateStoreKey,
} from "./store-sql";
import { type StoredOptions, type StoreManagement, stored } from "./stored";
import type { ProgramTarget, Send, SendQuery } from "./types";

const WRITABLE_STORE_DIALECTS: ReadonlySet<string> = new Set<WireDialect>([
  "postgresql",
  "sqlite",
  "mysql",
]);

function resolveDriverStoreTarget(driver: AnyDriver): {
  readonly dialect: WireDialect;
  readonly target: ProgramTarget;
} {
  const dialect = driver.dialect;
  if (!WRITABLE_STORE_DIALECTS.has(dialect))
    throw new UnsupportedOperationError(
      `Program store is not supported on ${dialect} drivers.`
    );
  const wireDialect = dialect as WireDialect;
  const target: ProgramTarget =
    driver.driverName === "d1"
      ? "d1"
      : wireDialect === "postgresql"
        ? "pg"
        : wireDialect;
  return { dialect: wireDialect, target };
}

function tableExistsQuery(
  dialect: WireDialect,
  table: string,
  schema?: string
): SendQuery {
  if (dialect === "sqlite") {
    const master =
      schema !== undefined
        ? `${quoteIdent(dialect, schema)}.sqlite_master`
        : "sqlite_master";
    return {
      sql: `SELECT 1 AS found FROM ${master} WHERE type = 'table' AND name = ?`,
      params: [table],
    };
  }
  if (dialect === "postgresql") {
    return schema !== undefined
      ? {
          sql: "SELECT 1 AS found FROM information_schema.tables WHERE table_schema = $1 AND table_name = $2",
          params: [schema, table],
        }
      : {
          sql: "SELECT 1 AS found FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = $1",
          params: [table],
        };
  }
  return schema !== undefined
    ? {
        sql: "SELECT 1 AS found FROM information_schema.tables WHERE table_schema = ? AND table_name = ?",
        params: [schema, table],
      }
    : {
        sql: "SHOW TABLES LIKE ?",
        params: [table.replaceAll("_", "\\_")],
      };
}

export interface ProgramStoreOptions {
  /** Logical scope isolating rows and HKDF encryption key (default `""`). */
  readonly scope?: string;
  /** Explicit database identity shared with `stored()` runners using a shared `ProgramCache`. */
  readonly database?: string;
  /** Secret key enabling native Web Crypto HKDF-SHA-256 + AES-256-GCM encryption with AAD binding. */
  readonly secret?: string | Uint8Array;
  /** Optional default revision tag written by `save` / `saveMany`. */
  readonly revision?: string;
  /** Optional shared `ProgramCache` to auto-invalidate on store writes. */
  readonly cache?: StoredOptions["cache"];
  /** Custom physical table name (default `"_viborm_programs"`). */
  readonly table?: string;
  /** Optional database schema / namespace (defaults to the client's PostgreSQL namespace when configured). */
  readonly schema?: string;
}

export interface ProgramStore<
  TDb extends { readonly $driver: AnyDriver },
  TMeta = unknown,
> extends StoreManagement<TMeta> {
  /** Bound `define` shortcut tied to this client. */
  readonly define: BoundDefine<TDb>;
  /** Client this store publishes from. */
  readonly client: TDb;
  /** Underlying tagged `Send` backed by this client's driver, directly usable with `stored(s.send, ...)`. */
  readonly send: Send;
}

const driverIdentities = new WeakMap<object, object>();

function backingIdentityFor(driver: AnyDriver): object {
  const existing = driverIdentities.get(driver);
  if (existing) return existing;
  const raw: unknown = Reflect.get(driver, "client");
  const backing =
    raw !== null && (typeof raw === "object" || typeof raw === "function")
      ? raw
      : driver;
  driverIdentities.set(driver, backing);
  return backing;
}

/**
 * Creates a client-bound publisher for `_viborm_programs` that shares the
 * client's driver, dialect, and PostgreSQL namespace automatically.
 */
export function store<
  TDb extends { readonly $driver: AnyDriver },
  TMeta = unknown,
>(client: TDb, options: ProgramStoreOptions = {}): ProgramStore<TDb, TMeta> {
  const driver = client.$driver;
  const { dialect, target } = resolveDriverStoreTarget(driver);
  const table = validateIdentifier(
    options.table ?? PROGRAM_STORE_TABLE,
    "options.table"
  );
  const schema =
    options.schema !== undefined
      ? validateIdentifier(options.schema, "options.schema")
      : dialect !== "sqlite"
        ? driver.adapter.namespace
        : undefined;
  const scope = validateStoreKey(
    options.scope ?? "",
    "options.scope",
    MAX_SCOPE_BYTES,
    true
  );
  const database =
    options.database !== undefined
      ? validateStoreKey(
          options.database,
          "options.database",
          MAX_SCOPE_BYTES,
          false
        )
      : undefined;
  const baseSend = driverSend(driver, {
    model: PROGRAM_STORE_TABLE,
    verb: "executeRaw",
  });
  const probeMissingTable = async (
    error: unknown,
    probeTable: string,
    probeSchema?: string
  ): Promise<boolean> => {
    if (
      !(
        error instanceof QueryError &&
        error.code === VibORMErrorCode.QUERY_SCHEMA_MISMATCH
      )
    )
      return false;
    try {
      const [probe] = await baseSend([
        tableExistsQuery(dialect, probeTable, probeSchema),
      ]);
      return probe!.rows.length === 0;
    } catch {
      return false;
    }
  };
  const send: Send = taggedSend(
    (batch) => baseSend(batch),
    dialect,
    target,
    backingIdentityFor(driver),
    { table, schema, scope, database, probeMissingTable }
  );
  const runner = stored<Record<string, never>, TMeta>(send, {
    scope,
    database,
    secret: options.secret,
    revision: options.revision,
    cache: options.cache ?? false,
    table,
    schema,
    dialect,
  });

  const boundDefine = ((...args: [unknown] | [unknown, unknown]) =>
    (define as (...callArgs: unknown[]) => unknown)(
      client,
      ...args
    )) as BoundDefine<TDb>;

  return {
    client,
    send,
    define: boundDefine,
    ensureTable: runner.ensureTable,
    save: runner.save,
    saveMany: runner.saveMany,
    sync: runner.sync,
    pruneExcept: runner.pruneExcept,
    delete: runner.delete,
    clear: runner.clear,
    list: runner.list,
  };
}
