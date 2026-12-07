import { physicalConnectionQueue } from "../connection-scope";
/**
 * PGlite Driver
 *
 * Driver implementation for PGlite (PostgreSQL in WebAssembly).
 * Supports optional pgvector and PostGIS extensions.
 */

import type { DatabaseAdapter } from "@adapters/database-adapter";
import {
  createClientFromDriverConfig,
  type DriverConfig,
  type LinkedClientConfig,
  type NoExtraDriverConfigKeys,
  type VibORMClient,
} from "@client/client";
import type { Schema } from "@client/types";
import {
  PGlite,
  type PGliteOptions,
  type Transaction,
} from "@electric-sql/pglite";
import { QueryError } from "@errors";
import type { Sql } from "@sql";
import { type AnyDriver, Driver, type QueryExecutionContext } from "../driver";
import { getExecutionTransactionPhases } from "../execution-context";
import {
  assertNormalizedQueryResult,
  createNormalizedResultMeta,
  normalizeProviderRowCount,
} from "../normalized-result";
import {
  assertPositionalRows,
  type ProjectionExecutionResult,
  registerPositionalResultDriver,
} from "../positional-result";
import {
  nestedTransactionDispatchError,
  resolveNamespaceOption,
  runProviderManagedTransaction,
  type TransactionOptionSupport,
} from "../shared";
import { refuseUnknownDriverConfigKeys } from "../shared/driver-options";
import {
  condemnPhysicalSession,
  type PinnedSessionReservation,
  unprovenLockStateError,
} from "../shared/pinned-session";
import type { PgVectorOptions } from "@adapters/database-adapter";
import type { PostgresFulltextEngine } from "@adapters/databases/postgres/fulltext/types";
import { installPostgresAdapter } from "../shared/postgres-adapter";
import type { QueryResult } from "../types";

const temporalParsers = Object.freeze(
  Object.fromEntries(
    [1082, 1114, 1184, 1115, 1182, 1185].map((oid) => [
      oid,
      (value: string) => value,
    ])
  )
);

// ============================================================
// EXPORTED OPTIONS
// ============================================================

export type { PGliteOptions } from "@electric-sql/pglite";

export interface PGliteDriverOptions {
  client?: PGlite;
  dataDir?: string;
  options?: PGliteOptions;
  pgvector?: boolean | PgVectorOptions;
  postgis?: boolean;
  fulltext?: PostgresFulltextEngine;
  /** Each relation filter body a statement repeats is stated once (default `true`); `false` keeps every body inline. */
  sharedRelationBodies?: boolean;
  /** The most relations (`FROM` items) one statement may reference: past it, a statement repeating recursive filters states them as key sets, which some plans pay for. Set 256 for PlanetScale Neki, which refuses more. Absent: unbounded. Only where relation bodies are shared. */
  relationsPerStatement?: number;
  /** The PostgreSQL schema this driver's persistent objects live in. Defaults to `public`. */
  namespace?: string;
}

export type PGliteConfig<C extends DriverConfig> = PGliteDriverOptions & C;

const PGLITE_CONFIG_KEYS: Record<keyof PGliteDriverOptions, true> = {
  client: true,
  dataDir: true,
  options: true,
  pgvector: true,
  postgis: true,
  fulltext: true,
  sharedRelationBodies: true,
  relationsPerStatement: true,
  namespace: true,
};

/**
 * The database, as opposed to a transaction handle, which has no `transaction`
 * method. Not `instanceof PGlite`: a PGlite built by another copy of
 * `@electric-sql/pglite` (its CommonJS build beside the ESM one, or a second
 * installed version) has another class, and every transaction and pinned
 * command on it used to fail as "nested provider state".
 */
function isPGliteDatabase(client: PGlite | Transaction): client is PGlite {
  return "transaction" in client;
}

// ===  ======================================================
// DRIVER IMPLEMENTATION
// ============================================================

export class PGliteDriver extends Driver<PGlite, Transaction> {
  static readonly #executeEntry = PGliteDriver.prototype._execute;
  static readonly #execute = PGliteDriver.prototype.execute;
  static readonly #typedStatement =
    PGliteDriver.prototype.executeTypedStatement;
  declare readonly adapter: DatabaseAdapter;
  readonly maxBindParametersPerStatement: number | undefined = 32_767;
  protected override readonly serializeTransactions = true;

  private readonly driverOptions: PGliteDriverOptions;
  /** The adapter and its parsers as installed, which positional rows require. */
  readonly #installed: readonly unknown[];
  /**
   * The EXACT database the caller supplied, or absent when this driver makes
   * its own. Identity, settled here from ONE read, is the whole ownership
   * answer: the caller's options object is theirs to change, and a `client`
   * getter answering differently on a second read used to leave this driver
   * holding the caller's database while believing it had made its own.
   */
  private readonly suppliedClient: PGlite | undefined;

  constructor(options: PGliteDriverOptions = {}) {
    super("postgresql", "pglite");
    const namespace = resolveNamespaceOption(options);
    this.driverOptions = options;
    this.suppliedClient = options.client;

    if (this.suppliedClient) {
      this.client = this.suppliedClient;
      Object.defineProperty(this, "connectionQueue", {
        value: physicalConnectionQueue(this.suppliedClient),
      });
    }

    installPostgresAdapter(this, namespace, options);
    this.#installed = PGliteDriver.#surface(this);
    registerPositionalResultDriver(
      this,
      (query, context) => this.#executePositional(query, context),
      PGliteDriver.isPositionalCandidate
    );
  }

  /**
   * The database this driver runs on.
   *
   * A caller's database is RETURNED rather than replaced: reconnecting after a
   * `$disconnect()` used to build a second, EMPTY in-memory PGlite behind their
   * back — a database they never asked for, holding none of their data, while
   * the one they handed over stayed open and unused.
   */
  protected async initClient(): Promise<PGlite> {
    if (this.suppliedClient !== undefined) {
      return this.suppliedClient;
    }
    const dataDir = this.driverOptions.dataDir;
    const userOptions = this.driverOptions.options ?? {};
    const options: PGliteOptions = {
      ...userOptions,
      parsers: {
        // TIMESTAMP WITHOUT TIME ZONE: PGlite builds process-local Dates,
        // shifting the stored UTC wall clock. Keep the raw string — the
        // shared result parser builds a UTC Date, matching other drivers.
        1114: (value: string) => value,
        ...userOptions.parsers,
      },
    };

    // PGlite.create accepts dataDir as first argument or in options
    return dataDir
      ? await PGlite.create(dataDir, options)
      : await PGlite.create(options);
  }

  /**
   * A supplied database belongs to the caller, who may be running two
   * schema-scoped estates over it — the documented shape — and closing it here
   * would take the sibling's data down with this one's `$disconnect()`, on an
   * in-memory database for good.
   *
   * The test is on the client's IDENTITY against what construction captured, so
   * it answers for the database actually being closed rather than for whatever
   * the caller's record says now.
   */
  protected async closeClient(client: PGlite): Promise<void> {
    if (client === this.suppliedClient) {
      return;
    }
    await client.close();
  }

  protected async execute<T>(
    client: PGlite | Transaction,
    sql: string,
    params: unknown[],
    context?: QueryExecutionContext
  ): Promise<QueryResult<T>> {
    return this.executeQuery(client, sql, params, context, "execute");
  }

  protected async executeRaw<T>(
    client: PGlite | Transaction,
    sql: string,
    params: unknown[] | undefined,
    context?: QueryExecutionContext
  ): Promise<QueryResult<T>> {
    return this.executeQuery(client, sql, params, context, "executeRaw");
  }

  private async executeQuery<T>(
    client: PGlite | Transaction,
    sql: string,
    params: unknown[] | undefined,
    context: QueryExecutionContext | undefined,
    fallbackOperation: "execute" | "executeRaw"
  ): Promise<QueryResult<T>> {
    const operation = context?.operation ?? fallbackOperation;
    const result = await client.query<T>(sql, params, {
      parsers: temporalParsers,
    });
    const affectedRows = normalizeProviderRowCount(result.affectedRows, {
      provider: "pglite",
      operation,
    });
    return {
      rows: result.rows,
      rowCount: result.rows.length > 0 ? result.rows.length : affectedRows,
    };
  }

  /**
   * A collection read as positional rows: PGlite's `rowMode: "array"` hands
   * each row over as an array and the column list once, instead of building an
   * object keyed by every column name for every row.
   */
  #executePositional(
    query: Sql,
    context: QueryExecutionContext
  ): Promise<ProjectionExecutionResult> {
    return this.executeTypedStatement(
      query,
      context,
      async (
        client,
        sql,
        params,
        executionContext
      ): Promise<ProjectionExecutionResult> => {
        const resultContext = {
          provider: this.driverName,
          operation: executionContext.operation ?? "execute",
        };
        if (!PGliteDriver.isPositionalCandidate(this)) {
          const result = await this.execute<unknown>(
            client,
            sql,
            params,
            executionContext
          );
          assertNormalizedQueryResult(result, resultContext);
          return { kind: "borrowed", result };
        }
        const result = await client.query<unknown[]>(sql, params, {
          parsers: temporalParsers,
          rowMode: "array",
        });
        const affectedRows = normalizeProviderRowCount(
          result.affectedRows,
          resultContext
        );
        const rows: unknown[] = result.rows;
        if (rows.length > 0 && !Array.isArray(rows[0])) {
          const borrowed = { rows, rowCount: rows.length };
          assertNormalizedQueryResult(borrowed, resultContext);
          return { kind: "borrowed", result: borrowed };
        }
        if (!Array.isArray(result.fields)) {
          if (rows.length === 0) {
            return {
              kind: "borrowed",
              result: { rows, rowCount: affectedRows },
            };
          }
          throw new QueryError(
            `Driver "${resultContext.provider}" malformed positional rows for "${resultContext.operation}".`,
            { meta: createNormalizedResultMeta(resultContext) }
          );
        }
        const columns = result.fields.map((field) => field.name);
        assertPositionalRows(rows, columns, resultContext);
        return { kind: "positional", rows, columns };
      }
    );
  }

  private static isPositionalCandidate(driver: AnyDriver): boolean {
    if (!(driver instanceof PGliteDriver)) return false;
    const installed = driver.#installed;
    const { adapter } = driver;
    const { result } = adapter;
    return (
      Object.getPrototypeOf(driver) === PGliteDriver.prototype &&
      driver._execute === PGliteDriver.#executeEntry &&
      driver.execute === PGliteDriver.#execute &&
      driver.executeTypedStatement === PGliteDriver.#typedStatement &&
      driver.result === undefined &&
      installed[0] === adapter &&
      installed[1] === result &&
      installed[2] === result.parseField &&
      installed[3] === result.parseRelation &&
      installed[4] === result.parseResult
    );
  }

  /** The adapter and the parsers positional rows are decoded by. */
  static #surface(driver: PGliteDriver): readonly unknown[] {
    const { adapter } = driver;
    const { result } = adapter;
    return [
      adapter,
      result,
      result.parseField,
      result.parseRelation,
      result.parseResult,
    ];
  }

  /**
   * PGlite is a full PostgreSQL, so the isolation level is a real post-BEGIN
   * statement. It is also single-connection, so top-level transactions queue —
   * and that queue wait is exactly what `maxWait` bounds.
   */
  protected override transactionOptionSupport(): TransactionOptionSupport {
    return {
      isolationLevel: "post-begin",
      timeout: true,
      maxWait: "queue",
    };
  }

  protected transaction<T>(
    client: PGlite | Transaction,
    fn: (tx: Transaction) => Promise<T>,
    context?: QueryExecutionContext
  ): Promise<T> {
    if (!isPGliteDatabase(client)) {
      throw nestedTransactionDispatchError(this.driverName);
    }
    return runProviderManagedTransaction({
      run: (callback) => client.transaction(callback),
      callback: fn,
      phases: getExecutionTransactionPhases(context),
      // The provider transaction primitive already rolls back/discards its
      // failed session. A transaction does not own this shared pool/database.
      close: async () => undefined,
    });
  }

  /**
   * The PGlite instance itself — the physical session a pinned command runs on.
   *
   * A caller may hand ONE PGlite to several drivers (two schema-scoped estates
   * over one database is the documented shape), and each of those drivers owns
   * its own connection queue. The client is what they all agree on, so it is
   * what serializes their pinned commands; without it the second command
   * re-acquires the reentrant session advisory lock the first is holding and
   * runs inside the first command's session.
   */
  protected override async physicalPinnedSession(): Promise<object> {
    return await this.getClient({ operation: "pinnedSession" });
  }

  /**
   * PGlite's single client, under the queue it already owns — plan §3.5's
   * pinned producer here. There is nothing to reserve and nothing to return:
   * one connection IS the session, which is exactly what a session lock needs.
   *
   * A condemned session can be neither destroyed nor abandoned: closing this
   * client closes the DATABASE, which for an in-memory one takes the caller's
   * data with it and for a supplied one is not VibORM's to do at all. So the
   * session is reset with `pg_advisory_unlock_all()`, and when that reset FAILS
   * the CLIENT is condemned instead — the subject of an unknown lock state is
   * the session, so the condemnation is recorded on it and refuses the next
   * pinned command through every driver over it. Ordinary queries keep working
   * — the data was never in doubt. Swallowing that reset failure was the
   * alternative, and it left the next migration command running inside a
   * session that may still hold the lock, on the one transport where the lock
   * is reentrant and would not stop it.
   */
  protected override async pinnedSession(): Promise<
    PinnedSessionReservation<PGlite | Transaction>
  > {
    const client = await this.getClient({ operation: "pinnedSession" });
    if (!isPGliteDatabase(client)) {
      throw nestedTransactionDispatchError(this.driverName);
    }
    return {
      session: client,
      release: async (discard) => {
        if (!discard) {
          return;
        }
        try {
          await client.query("SELECT pg_advisory_unlock_all()");
        } catch (resetFailure) {
          condemnPhysicalSession(client);
          throw unprovenLockStateError(
            this.driverName,
            "No driver will pin a further migration session on that client. The client itself was NOT closed: it is the caller's database, not a pooled connection VibORM may discard.",
            resetFailure
          );
        }
      },
    };
  }
}

// ============================================================
// CONVENIENCE FUNCTION
// ============================================================

export function createClient<S extends Schema, C extends DriverConfig<S>>(
  config: PGliteConfig<C> &
    DriverConfig<S> &
    NoExtraDriverConfigKeys<C, PGliteDriverOptions, S>
): VibORMClient<{
  [P in keyof LinkedClientConfig<
    C & { driver: PGliteDriver }
  >]: LinkedClientConfig<C & { driver: PGliteDriver }>[P];
}> {
  refuseUnknownDriverConfigKeys(config, "pglite", PGLITE_CONFIG_KEYS);
  const { client, dataDir, options, pgvector, postgis } = config;
  const namespace = resolveNamespaceOption(config);

  const driver = new PGliteDriver({
    client,
    dataDir,
    options,
    pgvector,
    postgis,
    fulltext: config.fulltext,
    sharedRelationBodies: config.sharedRelationBodies,
    relationsPerStatement: config.relationsPerStatement,
    namespace,
  });

  return createClientFromDriverConfig<S, C, PGliteDriver>(config, driver);
}
