/**
 * PostgreSQL Driver (postgres.js)
 *
 * Driver implementation for postgres.js - a modern, fast PostgreSQL client.
 *
 * Generated statements use unsafe(query, values, queryOptions). Preparation
 * defaults to false for pooler compatibility. `namedStatements` prepares the
 * generated statements VibORM repeats, a bounded number of them per
 * connection; options.prepare: true prepares every statement, unbounded.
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
  ClientInitializationError,
  QueryError,
  VibORMErrorCode,
} from "@errors";
import type { Sql } from "@sql";
import { isDate } from "@validation/value-guards";
import postgres, {
  type Options as PostgresOptionsType,
  type Sql as PostgresSql,
} from "postgres";
import {
  type AnyDriver,
  Driver,
  type MigrationSessionAttestation,
  type QueryExecutionContext,
} from "../driver";
import { normalizeDriverError } from "../error-mapping";
import { getExecutionTransactionPhases } from "../execution-context";
import {
  assertNormalizedQueryResult,
  createNormalizedResultMeta,
} from "../normalized-result";
import {
  assertPositionalRows,
  type ProjectionExecutionResult,
  registerPositionalResultDriver,
} from "../positional-result";
import {
  acquireWithMaxWait,
  type DriverTransactionOptions,
  defineImmutableDriverFact,
  nestedTransactionDispatchError,
  normalizePostgresRowCount,
  type PinnedSessionReservation,
  releaseReservedPostgresSession,
  resolveMigrationSessionAttestationOption,
  resolveNamespaceOption,
  runProviderManagedTransaction,
  type TransactionOptionSupport,
  withSuppressedFailure,
} from "../shared";
import {
  refuseEmptyDatabaseUrl,
  refuseUnknownDriverConfigKeys,
  systemRootAsVerifyFull,
} from "../shared/driver-options";
import {
  type NamedStatements,
  type NamedStatementsOption,
  namedStatements,
  REPLACED_TYPE,
  routineOf,
} from "../shared/named-statements";
import { CLEANUP_BOUND_MS } from "../shared/pinned-session";
import { installPostgresAdapter } from "../shared/postgres-adapter";
import { boundByServer, learnRelationLimit } from "../shared/relation-bound";
import type { QueryResult } from "../types";

export type PostgresOptions = PostgresOptionsType<
  Record<string, postgres.PostgresType>
>;

export interface PostgresDriverOptions {
  client?: PostgresSql;
  options?: PostgresOptions;
  pgvector?: boolean | PgVectorOptions;
  postgis?: boolean;
  fulltext?: PostgresFulltextEngine;
  /** Each relation filter body a statement repeats is stated once (default `true`); `false` keeps every body inline. */
  sharedRelationBodies?: boolean;
  /** The most relations (`FROM` items) one statement may reference: past it, a statement repeating recursive filters states them as key sets, which some plans pay for. PlanetScale Neki refuses more than 256: absent, the driver reads each connection's startup, 256 on Neki and before the first connection, none elsewhere. A stated bound always wins. Only where relation bodies are shared. */
  relationsPerStatement?: number;
  databaseUrl?: string;
  /** The PostgreSQL schema this driver's persistent objects live in. Defaults to `public`. */
  namespace?: string;
  /**
   * Your claim, at your risk, that every connection this client opens is one
   * server session for its whole life. It lifts migrations' refusal of
   * Cloudflare Hyperdrive and Neon `-pooler` hosts; application queries never
   * need it.
   */
  migrationSessionAttestation?: MigrationSessionAttestation;
  /**
   * Prepare statements on the server: each connection parses one once, and
   * the statements of a transaction then go out together instead of one round
   * trip each. With `true` (`{ max: 100, auto: true }`) a statement is
   * prepared the second time it is sent; with `"explicit"`
   * (`{ max: 100, auto: false }`) only the statements of a call that passes
   * `named: true` are. A call's `named: true` prepares its statements at their
   * first sending, `named: false` never, not even under
   * `options: { prepare: true }`. A connection holds at most `max` of them.
   * Off by default: behind PgBouncer in transaction mode, set
   * `max_prepared_statements` first.
   */
  namedStatements?: NamedStatementsOption;
}

const EXTENDED_YEAR_LEADING_ZEROS = /^0+(?=\d{4,}-)/;

/** Format a JS Date for PostgreSQL, handling extended years (>= 10000) and BC eras. */
function serializePostgresDate(value: Date): string {
  const iso = value.toISOString();
  if (iso.startsWith("+")) {
    // "+010000-01-01T00:00:00.000Z" -> "10000-01-01T00:00:00.000Z"
    return iso.slice(1).replace(EXTENDED_YEAR_LEADING_ZEROS, "");
  }
  if (iso.startsWith("-")) {
    // ISO year -Y is PostgreSQL year (Y + 1) BC (year 0 is 1 BC, -1 is 2 BC).
    const dash = iso.indexOf("-", 1);
    const bcYear = Number(iso.slice(1, dash)) + 1;
    return `${String(bcYear).padStart(4, "0")}${iso.slice(dash)} BC`;
  }
  if (iso.startsWith("0000-")) {
    return `0001${iso.slice(4)} BC`;
  }
  return iso;
}

export const vibormTypes: Record<string, postgres.PostgresType> = {
  // TIMESTAMP WITHOUT TIME ZONE (1114): postgres.js builds process-local
  // Dates, shifting the stored UTC wall clock by the process timezone. Keep
  // the raw string — the shared result parser builds a UTC Date from it,
  // matching every other driver. (DATE already arrives as a string.)
  timestamp: {
    to: 1114,
    from: [1082, 1114, 1184],
    serialize: (value: unknown) =>
      isDate(value) ? serializePostgresDate(value) : String(value),
    parse: (value: string) => value,
  },
  // The adapter binds a `JsonParameter` carrier (src/sql/json-parameter.ts),
  // which the object arm serializes to its canonical text via `toJSON`. The
  // string arm exists for raw SQL: a caller's own JSON text bound to a
  // json/jsonb parameter must not be JSON.stringify'd a second time once the
  // server declares the param type — that double-encodes the stored value.
  json: {
    to: 114,
    from: [114, 3802],
    serialize: (value: unknown) =>
      typeof value === "string" ? value : JSON.stringify(value),
    parse: (value: string) => JSON.parse(value),
  },
};

/**
 * Encode parameters for postgres.js:
 * - Wrap JS `Date` (and `Date[]`) with `client.typed(..., 1184/1185)` so
 *   postgres.js v4 (where `infer` defaults to `false`) preserves v3's
 *   `timestamptz` binding instead of letting PostgreSQL infer timezone-less
 *   `timestamp` and compare UTC wall time against session-local columns.
 * - For typed ORM statements (`encodeLists`), bind validated one-dimensional
 *   lists as PostgreSQL array text so SQL infers the column element type
 *   (postgres.js otherwise guesses bigint[]/boolean[] wrongly).
 */
function encodePostgresParameters(
  client: PostgresQueryable,
  params: unknown[] | undefined,
  encodeLists: boolean
): unknown[] | undefined {
  if (!params || params.length === 0) return params;
  const canType = typeof client.typed === "function";
  let encoded: unknown[] | undefined;
  for (let i = 0; i < params.length; i++) {
    const value = params[i];
    if (canType && value instanceof Date) {
      encoded ??= params.slice();
      encoded[i] = client.typed(value, 1184);
    } else if (Array.isArray(value)) {
      if (
        canType &&
        value.length > 0 &&
        value.every((entry) => entry === null || entry instanceof Date) &&
        value.some((entry) => entry instanceof Date)
      ) {
        encoded ??= params.slice();
        encoded[i] = client.typed(value, 1185);
      } else if (encodeLists) {
        encoded ??= params.slice();
        encoded[i] =
          `{${value.map((member) => (member === null ? "NULL" : `"${String(member).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`)).join(",")}}`;
      }
    }
  }
  return encoded ?? params;
}

const withVibormTypes = (options: PostgresOptions = {}): PostgresOptions => ({
  ...options,
  types: { ...vibormTypes, ...options.types },
});

export type PostgresClientConfig<C extends DriverConfig> =
  PostgresDriverOptions & C;

const POSTGRES_CONFIG_KEYS: Record<keyof PostgresDriverOptions, true> = {
  client: true,
  options: true,
  pgvector: true,
  postgis: true,
  fulltext: true,
  sharedRelationBodies: true,
  relationsPerStatement: true,
  databaseUrl: true,
  namespace: true,
  migrationSessionAttestation: true,
  namedStatements: true,
};

type PostgresClient = PostgresSql;
type PostgresTransaction = postgres.TransactionSql;
type PostgresReserved = postgres.ReservedSql;
type PostgresQueryable =
  | PostgresClient
  | PostgresTransaction
  | PostgresReserved;

const isTransaction = (
  client: PostgresQueryable
): client is PostgresTransaction => {
  return "savepoint" in client;
};

const hasConfiguredHost = (host: string | string[] | undefined): boolean =>
  Array.isArray(host) ? host.length > 0 : Boolean(host);

// Failures before a session ever opened cannot leave a retained fatal response
// on a reconnecting connection; probing a refused endpoint on postgres.js v4
// also bumps the pool's retry counter past 1 and activates fail-fast backoff.
const DIAL_REFUSAL_CODES = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ETIMEDOUT",
  "CONNECT_TIMEOUT",
]);

const isDialRefusal = (error: unknown): boolean =>
  typeof error === "object" &&
  error !== null &&
  "code" in error &&
  typeof error.code === "string" &&
  DIAL_REFUSAL_CODES.has(error.code);

/** `.values()` passes array rows to postgres.js `transform.row`, changing its contract. */
function hasRowTransform(transform: unknown): boolean {
  if (typeof transform !== "object" || transform === null) return false;
  const row = Reflect.get(transform, "row");
  return (
    typeof row === "function" ||
    (typeof row === "object" &&
      row !== null &&
      typeof Reflect.get(row, "from") === "function")
  );
}

// ============================================================
// DRIVER IMPLEMENTATION
// ============================================================

interface PostgresState {
  readonly o: PostgresDriverOptions;
  readonly s: PostgresClient | undefined;
  readonly n: NamedStatements | undefined;
}

function isPostgresConnectionFailure(
  driver: PostgresDriver,
  error: unknown
): boolean {
  const failure = normalizeDriverError(error, {
    driverName: driver.driverName,
    dialect: driver.dialect,
  });
  return (
    failure.code === VibORMErrorCode.CONNECTION_FAILED ||
    failure.code === VibORMErrorCode.CONNECTION_TIMEOUT
  );
}

async function recoverPostgresBegin(
  driver: PostgresDriver,
  client: PostgresClient,
  primary: unknown,
  maxWaitMs: number
): Promise<void> {
  const deadline = Date.now() + maxWaitMs;
  for (let attempt = 0; attempt < 2; attempt++) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    try {
      await acquireWithMaxWait(
        async () => {
          await client.unsafe("SELECT 1");
        },
        () => undefined,
        remaining,
        { driverName: driver.driverName, form: "callback" }
      );
      return;
    } catch (cleanup) {
      withSuppressedFailure(primary, cleanup);
      if (
        !isPostgresConnectionFailure(driver, cleanup) ||
        isDialRefusal(cleanup)
      )
        break;
    }
  }
}

function sendPostgres<R>(
  driver: PostgresDriver,
  client: PostgresQueryable,
  sqlStr: string,
  params: unknown[] | undefined,
  context: QueryExecutionContext | undefined,
  fallbackOperation: "execute" | "executeRaw",
  run: (prepare: boolean) => Promise<R>
): Promise<R> {
  const state = driver["_p"];
  const named =
    fallbackOperation === "execute" &&
    params?.length !== undefined &&
    params.length > 0 &&
    context?.model !== "$raw" &&
    state.n?.name(sqlStr, context?.named) !== undefined;
  const fail = (error: unknown): never => {
    learnRelationLimit(driver.adapter, error);
    throw error;
  };
  return run(
    named || (context?.named !== false && state.o.options?.prepare === true)
  ).catch((error: unknown) => {
    if (!named || routineOf(error) !== REPLACED_TYPE) return fail(error);
    state.n?.drop(sqlStr);
    if (isTransaction(client)) return fail(error);
    return run(false).catch(fail);
  });
}

async function executePostgresQuery<T>(
  driver: PostgresDriver,
  client: PostgresQueryable,
  sqlStr: string,
  params: unknown[] | undefined,
  context: QueryExecutionContext | undefined,
  fallbackOperation: "execute" | "executeRaw"
): Promise<QueryResult<T>> {
  const operation = context?.operation ?? fallbackOperation;
  const result = await sendPostgres(
    driver,
    client,
    sqlStr,
    params,
    context,
    fallbackOperation,
    (prepare) =>
      client.unsafe<T[]>(
        sqlStr,
        params as postgres.ParameterOrJSON<never>[] | undefined,
        { prepare }
      )
  );
  return {
    rows: result,
    rowCount: normalizePostgresRowCount(result.count, result.command, result, {
      provider: "postgres",
      operation,
    }),
  };
}

export class PostgresDriver extends Driver<
  PostgresClient,
  PostgresTransaction,
  PostgresReserved
> {
  static readonly #executeEntry = PostgresDriver.prototype._execute;
  static readonly #execute = PostgresDriver.prototype.execute;
  static readonly #typedStatement =
    PostgresDriver.prototype.executeTypedStatement;
  declare readonly adapter: DatabaseAdapter;
  readonly maxBindParametersPerStatement: number | undefined = 65_533;

  private readonly _p: PostgresState;
  /** The adapter and its parsers as installed, which positional rows require. */
  readonly #installed: readonly unknown[];

  constructor(options: PostgresDriverOptions = {}) {
    super("postgresql", "postgres");
    const namespace = resolveNamespaceOption(options);
    const driverOptions: PostgresDriverOptions = {
      databaseUrl: options.databaseUrl,
      options: { ...options.options },
    };
    const suppliedClient = options.client;
    this._p = {
      o: driverOptions,
      s: suppliedClient,
      n: namedStatements("postgres", options.namedStatements),
    };
    const { host, hostname } = driverOptions.options ?? {};
    refuseEmptyDatabaseUrl(
      "postgres",
      options,
      Boolean(
        suppliedClient || hasConfiguredHost(host) || hasConfiguredHost(hostname)
      )
    );

    if (suppliedClient) {
      for (const oid of [1082, 1114, 1184]) {
        if (
          suppliedClient.options?.parsers[oid] !== vibormTypes.timestamp?.parse
        ) {
          throw new ClientInitializationError(
            "A supplied postgres.js client must use VibORM temporal parsers; construct postgres(url, { types: vibormTypes }).",
            { meta: { driver: "postgres", operation: "configuration" } }
          );
        }
      }
      this.client = suppliedClient;
    }

    installPostgresAdapter(this, namespace, options);
    this.#installed = PostgresDriver.#surface(this);
    registerPositionalResultDriver(
      this,
      (query, context) => this.#executePositional(query, context),
      PostgresDriver.isPositionalCandidate
    );
    boundByServer(this.adapter, () => {
      const client = this.client;
      return client && !isTransaction(client)
        ? client.parameters?.server_version
        : undefined;
    });
    defineImmutableDriverFact(
      this,
      "migrationSessionAttestation",
      resolveMigrationSessionAttestationOption(options)
    );
  }

  protected override migrationSessionEndpoints(): readonly unknown[] {
    const { databaseUrl, options } = this._p.o;
    return [
      databaseUrl,
      ...(Array.isArray(options?.host) ? options.host : [options?.host]),
      ...(Array.isArray(options?.hostname)
        ? options.hostname
        : [options?.hostname]),
      ...(this._p.s?.options.host ?? []),
    ];
  }

  protected async initClient(): Promise<PostgresClient> {
    if (this._p.s !== undefined) {
      return this._p.s;
    }
    const { databaseUrl, options } = this._p.o;
    return databaseUrl
      ? postgres(systemRootAsVerifyFull(databaseUrl), withVibormTypes(options))
      : postgres(withVibormTypes(options));
  }

  protected async closeClient(sql: PostgresClient): Promise<void> {
    if (sql === this._p.s) {
      return;
    }
    await sql.end();
  }

  protected async execute<T>(
    client: PostgresQueryable,
    sqlStr: string,
    params: unknown[],
    context?: QueryExecutionContext
  ): Promise<QueryResult<T>> {
    return executePostgresQuery(
      this,
      client,
      sqlStr,
      encodePostgresParameters(client, params, true),
      context,
      "execute"
    );
  }

  protected async executeRaw<T>(
    client: PostgresQueryable,
    sqlStr: string,
    params: unknown[] | undefined,
    context?: QueryExecutionContext
  ): Promise<QueryResult<T>> {
    return executePostgresQuery(
      this,
      client,
      sqlStr,
      encodePostgresParameters(client, params, false),
      context,
      "executeRaw"
    );
  }

  /**
   * A collection read as positional rows: postgres.js's `.values()` hands each
   * row over as an array and the columns once, instead of building an object
   * keyed by every column name for every row.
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
        sqlStr,
        params,
        executionContext
      ): Promise<ProjectionExecutionResult> => {
        const resultContext = {
          provider: this.driverName,
          operation: executionContext.operation ?? "execute",
        };
        if (!PostgresDriver.isPositionalCandidate(this)) {
          const result = await this.execute<unknown>(
            client,
            sqlStr,
            params,
            executionContext
          );
          assertNormalizedQueryResult(result, resultContext);
          return { kind: "borrowed", result };
        }
        const encoded = encodePostgresParameters(client, params, true);
        const result = await sendPostgres<
          | postgres.ValuesRowList<Record<string, unknown>[]>
          | postgres.RowList<Record<string, unknown>[]>
        >(
          this,
          client,
          sqlStr,
          encoded,
          executionContext,
          "execute",
          (prepare) => {
            const pending = client.unsafe<Record<string, unknown>[]>(
              sqlStr,
              encoded as postgres.ParameterOrJSON<never>[] | undefined,
              { prepare }
            );
            return typeof pending.values === "function"
              ? pending.values()
              : pending;
          }
        );
        const rowCount = normalizePostgresRowCount(
          result.count,
          result.command,
          result,
          resultContext
        );
        const rows: unknown[] = result;
        if (rows.length > 0 && !Array.isArray(rows[0])) {
          const borrowed = { rows, rowCount };
          assertNormalizedQueryResult(borrowed, resultContext);
          return { kind: "borrowed", result: borrowed };
        }
        if (!Array.isArray(result.columns)) {
          if (rows.length === 0) {
            return { kind: "borrowed", result: { rows, rowCount } };
          }
          throw new QueryError(
            `Driver "${resultContext.provider}" malformed positional rows for "${resultContext.operation}".`,
            { meta: createNormalizedResultMeta(resultContext) }
          );
        }
        const columns = result.columns.map((column) => column.name);
        assertPositionalRows(rows, columns, resultContext);
        return { kind: "positional", rows, columns };
      }
    );
  }

  private static isPositionalCandidate(driver: AnyDriver): boolean {
    if (!(driver instanceof PostgresDriver)) return false;
    const state = driver._p;
    if (
      hasRowTransform(state.o.options?.transform) ||
      hasRowTransform(state.s?.options?.transform) ||
      hasRowTransform(
        driver.client && !isTransaction(driver.client)
          ? driver.client.options?.transform
          : undefined
      )
    )
      return false;
    const installed = driver.#installed;
    const { adapter } = driver;
    const { result } = adapter;
    return (
      Object.getPrototypeOf(driver) === PostgresDriver.prototype &&
      driver._execute === PostgresDriver.#executeEntry &&
      driver.execute === PostgresDriver.#execute &&
      driver.executeTypedStatement === PostgresDriver.#typedStatement &&
      driver.result === undefined &&
      installed[0] === adapter &&
      installed[1] === result &&
      installed[2] === result.parseField &&
      installed[3] === result.parseRelation &&
      installed[4] === result.parseResult
    );
  }

  /** The adapter and the parsers positional rows are decoded by. */
  static #surface(driver: PostgresDriver): readonly unknown[] {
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

  protected override transactionOptionSupport(): TransactionOptionSupport {
    return {
      isolationLevel: "post-begin",
      timeout: true,
      maxWait: "unsupported",
      maxWaitReason: "postgres.js client.begin() cannot bound maxWait",
    };
  }

  protected async transaction<T>(
    client: PostgresClient | PostgresTransaction,
    fn: (tx: PostgresTransaction) => Promise<T>,
    context?: QueryExecutionContext,
    options?: DriverTransactionOptions
  ): Promise<T> {
    if (isTransaction(client)) {
      throw nestedTransactionDispatchError(this.driverName);
    }

    return runProviderManagedTransaction({
      run: async (callback) => {
        let entered = false;
        try {
          return await client.begin((tx) => {
            entered = true;
            return callback(tx);
          });
        } catch (error) {
          if (
            !entered &&
            isPostgresConnectionFailure(this, error) &&
            !isDialRefusal(error)
          )
            await recoverPostgresBegin(
              this,
              client,
              error,
              options?.maxWaitMs ?? 5000
            );
          throw error;
        }
      },
      callback: fn,
      phases: getExecutionTransactionPhases(context),
      close: async () => undefined,
    });
  }

  protected override async pinnedSession(): Promise<
    PinnedSessionReservation<PostgresReserved>
  > {
    const client = await this.getClient({ operation: "pinnedSession" });
    if (isTransaction(client)) {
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
          closeOwnedTransport:
            client === this._p.s
              ? undefined
              : async () => {
                  this.client = null;
                  this.initPromise = null;
                  await client.end({ timeout: CLEANUP_BOUND_MS / 1000 });
                },
        }),
    };
  }
}

// ============================================================
// CONVENIENCE FUNCTION
// ============================================================

export function createClient<S extends Schema, C extends DriverConfig<S>>(
  config: PostgresClientConfig<C> &
    DriverConfig<S> &
    NoExtraDriverConfigKeys<C, PostgresDriverOptions, S>
): VibORMClient<{
  [P in keyof LinkedClientConfig<
    C & { driver: PostgresDriver }
  >]: LinkedClientConfig<C & { driver: PostgresDriver }>[P];
}> {
  refuseUnknownDriverConfigKeys(config, "postgres", POSTGRES_CONFIG_KEYS);
  const { client, options = {}, pgvector, postgis, databaseUrl } = config;
  const namespace = resolveNamespaceOption(config);
  const migrationSessionAttestation =
    resolveMigrationSessionAttestationOption(config);

  const driver = new PostgresDriver({
    client,
    options,
    // Present even when undefined: the driver refuses an empty one (parity-18).
    ...(Object.hasOwn(config, "databaseUrl") ? { databaseUrl } : {}),
    pgvector,
    postgis,
    fulltext: config.fulltext,
    sharedRelationBodies: config.sharedRelationBodies,
    relationsPerStatement: config.relationsPerStatement,
    namespace,
    migrationSessionAttestation,
    namedStatements: config.namedStatements,
  });

  return createClientFromDriverConfig<S, C, PostgresDriver>(config, driver);
}
