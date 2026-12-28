/**
 * Bun SQL Driver
 *
 * Driver implementation for Bun's built-in PostgreSQL client.
 */

import type {
  DatabaseAdapter,
  PgVectorOptions,
} from "@adapters/database-adapter";
import type { PostgresFulltextEngine } from "@adapters/databases/postgres/fulltext/types";
import {
  createClientFromDriverConfig,
  type DriverConfig,
  type LinkedClientConfig,
  type NoExtraDriverConfigKeys,
  type VibORMClient,
} from "@client/client";
import type { Schema } from "@client/types";
import {
  Driver,
  type MigrationSessionAttestation,
  type QueryExecutionContext,
} from "../driver";
import { getExecutionTransactionPhases } from "../execution-context";
import { normalizeProviderRowCount } from "../normalized-result";
import {
  defineImmutableDriverFact,
  nestedTransactionDispatchError,
  type PinnedSessionReservation,
  releaseReservedPostgresSession,
  resolveMigrationSessionAttestationOption,
  resolveNamespaceOption,
  runProviderManagedTransaction,
  type TransactionOptionSupport,
} from "../shared";
import { refuseUnknownDriverConfigKeys } from "../shared/driver-options";
import { CLEANUP_BOUND_MS } from "../shared/pinned-session";
import { installPostgresAdapter } from "../shared/postgres-adapter";
import { learnRelationLimit } from "../shared/relation-bound";
import type { QueryResult } from "../types";

// ============================================================
// TYPE DECLARATIONS FOR BUN SQL
// ============================================================

// Bun's SQL type - we define inline to avoid requiring bun types at compile time
// Every result is an array carrying its required provider row count.
type BunSQLResult<T> = T[] & { count: number };

interface BunSQL {
  (strings: TemplateStringsArray, ...values: unknown[]): Promise<unknown[]>;
  unsafe<T = unknown>(
    sql: string,
    params?: unknown[]
  ): Promise<BunSQLResult<T>>;
  array(
    values: unknown[],
    typeNameOrTypeID?: string
  ): { readonly serializedValues: string };
  begin<T>(fn: (sql: BunSQLTransaction) => Promise<T>): Promise<T>;
  /** `timeout` in seconds: past it, open connections are closed anyway. */
  close(options?: { readonly timeout?: number }): Promise<void>;
  reserve(): Promise<BunSQLReservedConnection>;
  /** Bun's resolved client options; migration admission reads its host. */
  readonly options?: { readonly hostname?: unknown; readonly url?: unknown };
}

interface BunSQLTransaction {
  (strings: TemplateStringsArray, ...values: unknown[]): Promise<unknown[]>;
  unsafe<T = unknown>(
    sql: string,
    params?: unknown[]
  ): Promise<BunSQLResult<T>>;
  array(
    values: unknown[],
    typeNameOrTypeID?: string
  ): { readonly serializedValues: string };
  savepoint<T>(fn: (sql: BunSQLTransaction) => Promise<T>): Promise<T>;
}

/**
 * Bun's `unsafe()` path does not invoke its array helper: a plain JavaScript
 * array is bound as `Array#toString()`, which is not PostgreSQL array input
 * syntax. The adapter has already validated ORM list members, so let Bun's own
 * PostgreSQL encoder escape their flat scalar text and leave the statement's
 * column context to infer the concrete array type.
 *
 * Verbatim raw execution deliberately bypasses this conversion. A verbatim
 * caller owns the provider representation and receives Bun's ordinary
 * `unsafe()` semantics; a tagged safe-raw fragment stays on typed execution.
 */
function normalizeBunSQLParams(
  client: BunSQL | BunSQLTransaction,
  params: unknown[]
): unknown[] {
  let normalized: unknown[] | undefined;
  for (let index = 0; index < params.length; index += 1) {
    const param = params[index];
    if (!Array.isArray(param)) continue;
    normalized ??= [...params];
    normalized[index] = client.array(param, "TEXT").serializedValues;
  }
  return normalized ?? params;
}

/**
 * Bun decodes PostgreSQL `integer[]` as `Int32Array`, not `Array`. Verbatim raw
 * execution keeps it. Bun owns the rows it made, so one that holds such a list
 * is copied.
 */
function normalizeBunSQLRows<T>(rows: T[]): T[] {
  let normalized: T[] | undefined;
  for (const [index, row] of rows.entries()) {
    const record = row as Record<string, unknown>;
    let copy: Record<string, unknown> | undefined;
    for (const key in record) {
      const value = record[key];
      if (!(value instanceof Int32Array)) continue;
      copy ??= { ...record };
      copy[key] = Array.from(value);
    }
    if (copy === undefined) continue;
    normalized ??= [...rows];
    normalized[index] = copy as T;
  }
  return normalized ?? rows;
}

/**
 * Bun's `ReservedSQL` is an `SQL` bound to one connection, plus `release()` —
 * not a reduced surface. Declaring it that way is both faithful and load-
 * bearing: a reserved connection is what {@link BunSQLDriver.pinnedSession}
 * hands to the pinned view as its client, and the view's transaction control
 * runs `BEGIN`/`COMMIT` on it through the same `unsafe` path every statement
 * uses.
 */
interface BunSQLReservedConnection extends BunSQL {
  release(): void;
}

// ============================================================
// EXPORTED OPTIONS
// ============================================================

export interface BunSQLOptions {
  hostname?: string;
  port?: number;
  username?: string;
  password?: string;
  database?: string;
  tls?: boolean | object;
  max?: number;
  idleTimeout?: number;
  maxLifetime?: number;
}

export interface BunSQLDriverOptions {
  client?: BunSQL;
  databaseUrl?: string;
  options?: BunSQLOptions;
  pgvector?: boolean | PgVectorOptions;
  postgis?: boolean;
  fulltext?: PostgresFulltextEngine;
  /** Each relation filter body a statement repeats is stated once (default `true`); `false` keeps every body inline. */
  sharedRelationBodies?: boolean;
  /** The most relations (`FROM` items) one statement may reference: past it, a statement repeating recursive filters states them as key sets, which some plans pay for. PlanetScale Neki refuses more than 256: Bun SQL keeps no startup message, so set 256 there; absent, Neki's first refusal teaches it 256 (that statement fails). A stated bound always wins. Only where relation bodies are shared. */
  relationsPerStatement?: number;
  /** The PostgreSQL schema this driver's persistent objects live in. Defaults to `public`. */
  namespace?: string;
  /**
   * Your claim, at your risk, that every connection this client opens is one
   * server session for its whole life. It lifts migrations' refusal of
   * Cloudflare Hyperdrive and Neon `-pooler` hosts; application queries never
   * need it.
   */
  migrationSessionAttestation?: MigrationSessionAttestation;
}

export type BunSQLClientConfig<C extends DriverConfig> = BunSQLDriverOptions &
  C;

const BUN_SQL_CONFIG_KEYS: Record<keyof BunSQLDriverOptions, true> = {
  client: true,
  databaseUrl: true,
  options: true,
  pgvector: true,
  postgis: true,
  fulltext: true,
  sharedRelationBodies: true,
  relationsPerStatement: true,
  namespace: true,
  migrationSessionAttestation: true,
};

// ============================================================
// DRIVER IMPLEMENTATION
// ============================================================

export class BunSQLDriver extends Driver<BunSQL, BunSQLTransaction> {
  declare readonly adapter: DatabaseAdapter;
  readonly maxBindParametersPerStatement: number | undefined = 65_535;

  private readonly driverOptions: BunSQLDriverOptions;
  /**
   * The EXACT transport the caller supplied, or absent when this driver makes
   * its own. Identity, settled here from ONE read, is the whole ownership
   * answer: the caller's options object is theirs to change, and a `client`
   * getter answering differently on a second read used to leave this driver
   * holding the caller's transport while believing it had made its own.
   */
  private readonly suppliedClient: BunSQL | undefined;

  constructor(options: BunSQLDriverOptions = {}) {
    super("postgresql", "bun-sql");
    const namespace = resolveNamespaceOption(options);
    this.driverOptions = options;
    this.suppliedClient = options.client;

    if (this.suppliedClient) {
      this.client = this.suppliedClient;
    }

    installPostgresAdapter(this, namespace, options);
    defineImmutableDriverFact(
      this,
      "migrationSessionAttestation",
      resolveMigrationSessionAttestationOption(options)
    );
  }

  /** Every host or URL this driver's client connects through, for migration admission. */
  protected override migrationSessionEndpoints(): readonly unknown[] {
    const { databaseUrl, options } = this.driverOptions;
    const supplied = this.suppliedClient?.options;
    return [databaseUrl, options?.hostname, supplied?.hostname, supplied?.url];
  }

  /**
   * The transport this driver connects through.
   *
   * A caller's transport is RETURNED rather than replaced: reconnecting after a
   * `$disconnect()` used to build a second one behind their back — a transport
   * they never asked for, pointed at whatever their options record said by
   * then, and then never closed, because the ownership question was still
   * answered "supplied".
   */
  protected async initClient(): Promise<BunSQL> {
    if (this.suppliedClient !== undefined) {
      return this.suppliedClient;
    }
    const { SQL } = await import("bun");

    if (this.driverOptions.databaseUrl) {
      return new SQL({
        ...this.driverOptions.options,
        url: this.driverOptions.databaseUrl,
      }) as unknown as BunSQL;
    }

    return new SQL(this.driverOptions.options ?? {}) as unknown as BunSQL;
  }

  /**
   * A supplied transport belongs to the caller, who may be sharing it with
   * other clients — two schema-scoped estates over one transport is the
   * documented shape — and §5.3's rule is that VibORM never changes a caller's
   * connection state. `$disconnect()` used to close it regardless, so
   * disconnecting one client tore down every other consumer of that transport.
   *
   * The test is on the transport's IDENTITY against what construction
   * captured, so it answers for the transport actually being closed rather than
   * for whatever the caller's record says now.
   */
  protected async closeClient(sql: BunSQL): Promise<void> {
    if (sql === this.suppliedClient) {
      return;
    }
    await sql.close();
  }

  protected async execute<T>(
    client: BunSQL | BunSQLTransaction,
    sql: string,
    params: unknown[],
    context?: QueryExecutionContext
  ): Promise<QueryResult<T>> {
    const operation = context?.operation ?? "execute";
    // Bun SQL keeps no parameter status: Neki's bound is learned from its
    // refusal, and the statements built after it fit.
    const result = await client
      .unsafe<T>(sql, normalizeBunSQLParams(client, params))
      .catch((error: unknown) => {
        learnRelationLimit(this.adapter, error);
        throw error;
      });
    return {
      rows: normalizeBunSQLRows(result),
      rowCount: normalizeProviderRowCount(result.count, {
        provider: "bun-sql",
        operation,
      }),
    };
  }

  protected async executeRaw<T>(
    client: BunSQL | BunSQLTransaction,
    sql: string,
    params: unknown[] | undefined,
    context?: QueryExecutionContext
  ): Promise<QueryResult<T>> {
    const operation = context?.operation ?? "executeRaw";
    const result = await client.unsafe<T>(sql, params);
    return {
      rows: result,
      rowCount: normalizeProviderRowCount(result.count, {
        provider: "bun-sql",
        operation,
      }),
    };
  }

  /**
   * Bun's `sql.begin()` owns BEGIN and connection acquisition, so the isolation
   * level goes in as the transaction's first statement and there is no
   * acquisition step VibORM can bound.
   */
  protected override transactionOptionSupport(): TransactionOptionSupport {
    return {
      isolationLevel: "post-begin",
      timeout: true,
      maxWait: "unsupported",
      maxWaitReason:
        "Bun SQL acquires the connection inside sql.begin(), which VibORM cannot observe or bound — the wait would be unbounded no matter what maxWait said",
    };
  }

  protected async transaction<T>(
    client: BunSQL | BunSQLTransaction,
    fn: (tx: BunSQLTransaction) => Promise<T>,
    context?: QueryExecutionContext
  ): Promise<T> {
    if ("savepoint" in client) {
      throw nestedTransactionDispatchError(this.driverName);
    }

    return runProviderManagedTransaction({
      run: (callback) => client.begin(callback),
      callback: fn,
      phases: getExecutionTransactionPhases(context),
      // The provider transaction primitive already rolls back/discards its
      // failed session. A transaction does not own this shared pool/database.
      close: async () => undefined,
    });
  }

  /**
   * One `reserve()` result — plan §3.5's pinned producer for Bun SQL, and the
   * producer its transaction control uses too, because the pinned view opens
   * `BEGIN`/`COMMIT` on this exact connection.
   *
   * Bun exposes only `release()` for a reserved connection — the same shape
   * postgres.js has — so a condemned session takes the same rule: reset with
   * `pg_advisory_unlock_all()`, and when that reset fails, abandoned rather
   * than returned to a pool with a lock state nobody can account for.
   */
  protected override async pinnedSession(): Promise<
    PinnedSessionReservation<BunSQL | BunSQLTransaction>
  > {
    const client = await this.getClient({ operation: "pinnedSession" });
    if ("savepoint" in client) {
      throw nestedTransactionDispatchError(this.driverName);
    }
    const reserved = await client.reserve();
    return {
      session: reserved,
      release: (discard, lost) =>
        releaseReservedPostgresSession({
          driverName: this.driverName,
          discard,
          lost,
          reset: () => reserved.unsafe("SELECT pg_advisory_unlock_all()"),
          release: () => reserved.release(),
          // Settled at construction, never re-read: see `suppliedClient`.
          closeOwnedTransport:
            client === this.suppliedClient
              ? undefined
              : async () => {
                  // Withdrawn BEFORE the close, never after it: see the
                  // postgres.js driver, which has the same shape and the same
                  // reason — a rejecting `close()` used to leave this condemned
                  // transport installed for the next ordinary query.
                  this.client = null;
                  this.initPromise = null;
                  await client.close({ timeout: CLEANUP_BOUND_MS / 1000 });
                },
        }),
    };
  }
}

// ============================================================
// CONVENIENCE FUNCTION
// ============================================================

export function createClient<S extends Schema, C extends DriverConfig<S>>(
  config: BunSQLClientConfig<C> &
    DriverConfig<S> &
    NoExtraDriverConfigKeys<C, BunSQLDriverOptions, S>
): VibORMClient<{
  [P in keyof LinkedClientConfig<
    C & { driver: BunSQLDriver }
  >]: LinkedClientConfig<C & { driver: BunSQLDriver }>[P];
}> {
  refuseUnknownDriverConfigKeys(config, "bun-sql", BUN_SQL_CONFIG_KEYS);
  const { client, databaseUrl, options, pgvector, postgis } = config;
  const namespace = resolveNamespaceOption(config);
  const migrationSessionAttestation =
    resolveMigrationSessionAttestationOption(config);

  const driver = new BunSQLDriver({
    client,
    databaseUrl,
    options,
    pgvector,
    postgis,
    fulltext: config.fulltext,
    sharedRelationBodies: config.sharedRelationBodies,
    relationsPerStatement: config.relationsPerStatement,
    namespace,
    migrationSessionAttestation,
  });

  return createClientFromDriverConfig<S, C, BunSQLDriver>(config, driver);
}
