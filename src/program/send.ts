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
import {
  mysqlTextCast,
  type PgTypes,
  pgliteTextTemporals,
  pgTextTemporals,
} from "@adapters/shared/wire-text";
import type { Send, SendQuery, SendResult } from "./types";

type Rows = readonly Record<string, unknown>[];

/** One connection for the length of one program. */
interface Session {
  query(query: SendQuery): Promise<SendResult>;
  /** `BEGIN`, `COMMIT` or `ROLLBACK`. */
  control(verb: string): Promise<unknown>;
}

/** Sends a batch of one by `one`: it needs no transaction around it. */
const oneOrAll = async <T, R>(
  batch: readonly T[],
  one: (only: T) => R | Promise<R>,
  all: () => readonly R[] | Promise<readonly R[]>
): Promise<readonly R[]> =>
  batch.length === 1 ? [await one(batch[0]!)] : all();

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
 * `close` gives the connection back; `unusable` says a transaction may still be
 * open on it.
 */
async function sendOver(
  { query, control }: Session,
  batch: readonly SendQuery[],
  close?: (unusable: boolean) => void
): Promise<readonly SendResult[]> {
  let unusable = false;
  try {
    return await oneOrAll(batch, query, async () => {
      try {
        await control("BEGIN");
        const results = await inOrder(batch, query);
        await control("COMMIT");
        return results;
      } catch (error) {
        // The first failure is the caller's; one of the rollback's only
        // condemns the connection.
        await control("ROLLBACK").catch(() => {
          unusable = true;
        });
        throw error;
      }
    });
  } finally {
    close?.(unusable);
  }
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
  return async (batch) => {
    const statements = batch.map(({ sql, params }) =>
      db.prepare(sql).bind(...params)
    );
    const results = await oneOrAll(
      statements,
      (statement) => statement.all(),
      () => db.batch(statements)
    );
    return results.map(({ results: rows, meta }) => ({
      rows: (rows ?? []) as Rows,
      rowCount: meta?.changes,
    }));
  };
}

interface PgResult {
  readonly rows: Rows;
  readonly rowCount: number | null;
}
const pgResult = ({ rows, rowCount }: PgResult): SendResult => ({
  rows,
  rowCount: rowCount ?? undefined,
});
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

/** Over a `pg` pool or connected client, or a PGlite database. */
export function pgSend(client: PgPool | PgConnection | PGliteClient): Send {
  if ("transaction" in client) return pgliteSend(client);
  if ("getTypeParser" in client)
    return (batch) => sendOver(pgSession(client), batch);
  return async (batch) => {
    const connection = await client.connect();
    // A lent connection that drops also emits; unheard, that ends the process.
    // The query it was running rejects by itself.
    const heard = () => undefined;
    connection.on("error", heard);
    return sendOver(pgSession(connection), batch, (unusable) => {
      connection.off("error", heard);
      connection.release(unusable);
    });
  };
}

function pgSession(connection: PgConnection): Session {
  const types = pgTextTemporals(connection);
  return {
    query: async ({ sql, params }) =>
      pgResult(
        await connection.query({ text: sql, values: [...params], types })
      ),
    control: (verb) => connection.query(verb),
  };
}

function pgliteSend(client: PGliteClient): Send {
  const query = async (
    connection: PGliteConnection,
    { sql, params }: SendQuery
  ): Promise<SendResult> => {
    const { rows, affectedRows } = await connection.query(sql, [...params], {
      parsers: pgliteTextTemporals,
    });
    return { rows: rows as Rows, rowCount: affectedRows };
  };
  return (batch) =>
    oneOrAll(
      batch,
      (only) => query(client, only),
      () =>
        client.transaction((tx) => inOrder(batch, (each) => query(tx, each)))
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
  return async (batch) => {
    const queries = batch.map((query) =>
      sql.query(query.sql, [...query.params], options)
    );
    const results = await oneOrAll<unknown, PgResult>(
      queries,
      (only) => only as Promise<PgResult>,
      () => sql.transaction(queries)
    );
    return results.map(pgResult);
  };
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
    if (!statement.reader)
      return { rows: [], rowCount: statement.run(...params).changes };
    // An INTEGER past 2^53 arrives as a bigint instead of a rounded number.
    return { rows: statement.safeIntegers(true).all(...params) as Rows };
  };
  // It takes the write lock at once: a transaction that read first is refused
  // it, without waiting, where another connection has written since.
  return (batch) =>
    oneOrAll(batch, query, () =>
      db.transaction(() => batch.map(query)).immediate()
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
  if (!("getConnection" in client))
    return (batch) => sendOver(mysqlSession(client), batch);
  return async (batch) => {
    const connection = await client.getConnection();
    return sendOver(mysqlSession(connection), batch, (unusable) =>
      unusable ? connection.destroy() : connection.release()
    );
  };
}

function mysqlSession(connection: MySQLConnection): Session {
  return {
    query: async ({ sql, params }) => {
      const [answered] = await connection.query({
        sql,
        // mysql2 writes a plain `Uint8Array` as an object, and needs `Buffer`
        // itself wherever it runs.
        values: params.map((param) =>
          param instanceof Uint8Array ? Buffer.from(param) : param
        ),
        typeCast: mysqlTextCast,
      });
      return Array.isArray(answered)
        ? { rows: answered }
        : {
            rows: [],
            rowCount: (answered as { affectedRows: number }).affectedRows,
          };
    },
    control: (verb) => connection.query(verb),
  };
}
