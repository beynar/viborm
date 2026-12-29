/**
 * `send` over the clients an application already holds.
 *
 * Each takes the client and imports none: what it needs of one is stated as a
 * type. Each also asks its client for the text the plan's decoder expects
 * (`wire-text.ts`), so rows read here are the rows the library's drivers read.
 *
 * Several statements are one transaction. A connection handed over directly
 * must have none open and must not be shared by two programs at once; a pool
 * lends one per program.
 */
import type { WireDialect } from "@adapters/shared/wire-encode";
import {
  mysqlTextCast,
  type PgTypes,
  pgliteTextTemporals,
  pgTextTemporals,
} from "@adapters/shared/wire-text";
import { isUint8Array } from "@validation/value-guards";
import { mapOwn } from "./run";
import type { ProgramTarget, Send, SendQuery, SendResult } from "./types";

/** Store location defaults carried on `store(client).send`. */
export interface SendStoreDefaults {
  readonly table: string;
  readonly schema?: string;
  readonly scope: string;
  readonly database?: string;
  /** Probes catalog metadata when a client driver redacts missing-table errors. */
  readonly probeMissingTable?: (
    error: unknown,
    table: string,
    schema?: string
  ) => Promise<boolean>;
}

/** Target metadata attached to each built-in `*Send` helper (never exposed publicly). */
export interface SendTargetInfo {
  readonly dialect: WireDialect;
  readonly target: ProgramTarget;
  /** Underlying client/pool/database handle used for default cache isolation. */
  readonly backing?: object;
  /** Effective store table/schema/scope/database attached by `store(client)`. */
  readonly store?: SendStoreDefaults;
}

const sendTargets = new WeakMap<Send, SendTargetInfo>();
/** Errors thrown during `COMMIT` (after all statements ran): never attributed to a guard. */
const commitPhaseErrors = new WeakSet<object>();

export const sendTargetOf = (send: Send): SendTargetInfo | undefined =>
  sendTargets.get(send);

export const isCommitPhaseError = (error: unknown): boolean =>
  typeof error === "object" && error !== null && commitPhaseErrors.has(error);

const markCommitError = (error: unknown): never => {
  if (typeof error === "object" && error !== null) commitPhaseErrors.add(error);
  throw error;
};

export const taggedSend = (
  send: Send,
  dialect: WireDialect,
  target: ProgramTarget,
  backing?: object,
  store?: SendStoreDefaults
): Send => {
  sendTargets.set(send, { dialect, target, backing, store });
  return send;
};

type Rows = readonly Record<string, unknown>[];

/** A plain snapshot of `batch`, each statement's SQL, parameters and bytes. */
const snapshot = (
  batch: readonly SendQuery[],
  wrapBytes?: (buffer: ArrayBuffer) => Uint8Array
): SendQuery[] =>
  mapOwn(batch, ({ sql, params }) => ({
    sql,
    params: mapOwn(params, (param) =>
      isUint8Array(param)
        ? wrapBytes
          ? wrapBytes(new Uint8Array(param).buffer)
          : new Uint8Array(param)
        : param
    ),
  }));

/** Runs `batch` one after the other. */
export async function inOrder(
  batch: readonly SendQuery[],
  query: (query: SendQuery) => Promise<SendResult>
): Promise<SendResult[]> {
  const results: SendResult[] = [];
  for (const each of batch) results.push(await query(each));
  return results;
}

/**
 * Runs `batch` over a direct connection or a lender; `close` gives a lent
 * connection back, and `unusable` says a transaction may still be open on it.
 */
function over<C extends { query(verb: string): Promise<unknown> }>(
  source: C | (() => Promise<[C, (unusable: boolean) => void]>),
  query: (connection: C) => (query: SendQuery) => Promise<SendResult>,
  wrapBytes?: (buffer: ArrayBuffer) => Uint8Array
): Send {
  return async (batch) => {
    const queries = snapshot(batch, wrapBytes);
    const [connection, close] = "query" in source ? [source] : await source();
    let unusable = false;
    const several = queries.length > 1;
    let results: SendResult[];
    try {
      if (several) await connection.query("BEGIN");
      results = await inOrder(queries, query(connection));
    } catch (error) {
      // The first failure is the caller's; one of the rollback's only condemns
      // the connection.
      if (several)
        try {
          await connection.query("ROLLBACK");
        } catch {
          unusable = true;
        }
      close?.(unusable);
      throw error;
    }
    try {
      if (several) await connection.query("COMMIT");
      return results;
    } catch (error) {
      unusable = true;
      return markCommitError(error);
    } finally {
      close?.(unusable);
    }
  };
}

interface D1Result {
  readonly results?: unknown[] | null;
  readonly meta?: { readonly changes?: number };
}
interface D1Statement {
  bind(...params: unknown[]): D1Statement;
  all(): Promise<D1Result>;
}
export interface D1Client {
  prepare(sql: string): D1Statement;
  batch(statements: D1Statement[]): Promise<D1Result[]>;
}

/** Over a D1 binding, or a session of one; several statements are one `batch`. */
export function d1Send(db: D1Client): Send {
  return taggedSend(
    async (batch) => {
      const statements = snapshot(batch).map(({ sql, params }) =>
        db.prepare(sql).bind(...params)
      );
      return (
        statements.length === 1
          ? [await statements[0]!.all()]
          : await db.batch(statements)
      ).map(({ results: rows, meta }) => ({
        rows: (rows ?? []) as Rows,
        rowCount: meta?.changes,
      }));
    },
    "sqlite",
    "d1",
    db
  );
}

interface PgResult {
  readonly rows: Rows;
  readonly rowCount: number | null;
}
/** A connected `pg.Client`. */
export interface PgConnection extends PgTypes {
  query(
    query: string | { text: string; values: unknown[]; types: PgTypes }
  ): Promise<PgResult>;
}
interface PgPoolConnection extends PgConnection {
  release(destroy?: boolean): void;
  on(event: "error", listener: () => void): unknown;
  off(event: "error", listener: () => void): unknown;
}
/** A `pg.Pool`. */
export interface PgPool {
  connect(): Promise<PgPoolConnection>;
}
interface PGliteConnection {
  query(
    sql: string,
    params: unknown[],
    options: { parsers: typeof pgliteTextTemporals }
  ): Promise<{ readonly rows: unknown[]; readonly affectedRows?: number }>;
}
/** A `PGlite` database. */
export interface PGliteClient extends PGliteConnection {
  transaction<T>(body: (tx: PGliteConnection) => Promise<T>): Promise<T>;
}

/** Listener for a lent `pg` connection that drops; the query itself rejects. */
const heard = () => {
  /* handled by the query rejection */
};

/** Over a `pg` pool or connected client, or a PGlite database. */
export function pgSend(client: PgPool | PgConnection | PGliteClient): Send {
  if ("transaction" in client) {
    const query =
      (connection: PGliteConnection) =>
      ({ sql, params }: SendQuery): Promise<SendResult> =>
        connection
          .query(sql, params as unknown[], { parsers: pgliteTextTemporals })
          .then(({ rows, affectedRows: rowCount }) => ({
            rows: rows as Rows,
            rowCount,
          }));
    return taggedSend(
      async (batch) => {
        const queries = snapshot(batch);
        let statementsDone = false;
        const run = async (connection: PGliteConnection) => {
          const results = await inOrder(queries, query(connection));
          statementsDone = true;
          return results;
        };
        if (queries.length === 1) return run(client);
        try {
          return await client.transaction(run);
        } catch (error) {
          if (statementsDone) markCommitError(error);
          throw error;
        }
      },
      "postgresql",
      "pg",
      client
    );
  }
  return taggedSend(
    over(
      "getTypeParser" in client
        ? client
        : async () => {
            const connection = await client.connect();
            connection.on("error", heard);
            return [
              connection,
              (unusable) => {
                connection.off("error", heard);
                connection.release(unusable);
              },
            ];
          },
      (connection) => {
        const types = pgTextTemporals(connection);
        return ({ sql, params }) =>
          connection.query({ text: sql, values: params as unknown[], types });
      }
    ),
    "postgresql",
    "pg",
    client
  );
}

interface NeonOptions {
  readonly arrayMode: false;
  readonly fullResults: true;
  readonly types: PgTypes;
}
/** What `neon(url)` of `@neondatabase/serverless` answers. */
export interface NeonClient {
  /** Its own query promise, which `transaction` alone reads. */
  query(sql: string, params: any[], options: NeonOptions): any;
  transaction(queries: any[]): Promise<any[]>;
}

/**
 * Over Neon's HTTP client, one round trip a program. `types` is the export of
 * that name beside `neon`: the client offers its default parsers nowhere else.
 */
export function neonHttpSend(sql: NeonClient, types: PgTypes): Send {
  const options: NeonOptions = {
    arrayMode: false,
    fullResults: true,
    types: pgTextTemporals(types),
  };
  return taggedSend(
    async (batch) => {
      const queries = snapshot(batch).map(({ sql: text, params }) =>
        sql.query(text, params as unknown[], options)
      );
      return queries.length === 1
        ? [await (queries[0] as Promise<PgResult>)]
        : sql.transaction(queries);
    },
    "postgresql",
    "pg",
    sql
  );
}

interface SQLiteStatement {
  readonly reader: boolean;
  safeIntegers(enabled: boolean): SQLiteStatement;
  all(...params: unknown[]): unknown[];
  run(...params: unknown[]): { readonly changes: number };
}
/** A `better-sqlite3` database. */
export interface SQLiteClient {
  prepare(sql: string): SQLiteStatement;
  transaction<T>(body: () => T): (() => T) & { immediate(): T };
}

/** Over a `better-sqlite3` database. */
export function sqliteSend(db: SQLiteClient): Send {
  const query = ({ sql, params }: SendQuery): SendResult => {
    const statement = db.prepare(sql);
    return statement.reader
      ? // An INTEGER past 2^53 arrives as a bigint instead of a rounded number.
        { rows: statement.safeIntegers(true).all(...params) as Rows }
      : { rows: [], rowCount: statement.run(...params).changes };
  };
  // It takes the write lock at once: a transaction that read first is refused
  // it, without waiting, where another connection has written since.
  return taggedSend(
    async (batch) => {
      const queries = snapshot(batch);
      let statementsDone = false;
      const run = () => {
        const results = queries.map(query);
        statementsDone = true;
        return results;
      };
      if (queries.length === 1) return run();
      try {
        return db.transaction(run).immediate();
      } catch (error) {
        if (statementsDone) markCommitError(error);
        throw error;
      }
    },
    "sqlite",
    "sqlite",
    db
  );
}

/** A `mysql2/promise` connection. */
export interface MySQLConnection {
  query(options: {
    sql: string;
    values: unknown[];
    typeCast: typeof mysqlTextCast;
  }): Promise<[unknown, ...unknown[]]>;
  query(sql: string): Promise<unknown>;
}
interface MySQLPoolConnection extends MySQLConnection {
  release(): void;
  destroy(): void;
}
/** A `mysql2/promise` pool. */
export interface MySQLPool {
  getConnection(): Promise<MySQLPoolConnection>;
}

/** Over a `mysql2/promise` pool or connection. */
export function mysqlSend(client: MySQLPool | MySQLConnection): Send {
  return taggedSend(
    over(
      "getConnection" in client
        ? async () => {
            const connection = await client.getConnection();
            return [
              connection,
              (unusable) =>
                unusable ? connection.destroy() : connection.release(),
            ];
          }
        : client,
      (connection) =>
        ({ sql, params }) =>
          connection
            .query({
              sql,
              values: params as unknown[],
              typeCast: mysqlTextCast,
            })
            .then(([answered]) =>
              Array.isArray(answered)
                ? { rows: answered }
                : {
                    rows: [],
                    rowCount: (answered as { affectedRows: number })
                      .affectedRows,
                  }
            ),
      // mysql2 writes a plain `Uint8Array` as an object, and needs `Buffer`
      // itself wherever it runs.
      Buffer.from
    ),
    "mysql",
    "mysql",
    client
  );
}
