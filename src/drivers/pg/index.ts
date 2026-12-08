/**
 * PostgreSQL Driver (node-postgres)
 *
 * Driver implementation for pg (node-postgres) with connection pooling.
 *
 * No statement pipelining. node-postgres has no pipeline mode: a `Client` holds
 * one query active at a time and drains the rest from an internal queue, so the
 * statements of a transaction always cost one round trip each no matter how
 * they are issued. Nothing here can change that, and nothing here tries to —
 * see the Phase 9 disposition in `docs/architecture/query-performance-plan.md`,
 * which measured the same limit on the postgres.js driver for different
 * reasons.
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
  ConnectionError,
  TransactionError,
} from "@errors";
import type { Sql } from "@sql";
import {
  Client,
  type ClientConfig,
  Pool,
  type PoolClient,
  type PoolConfig,
  types as pgTypes,
} from "pg";
import {
  type AnyDriver,
  Driver,
  type MigrationSessionAttestation,
  type QueryExecutionContext,
} from "../driver";
import {
  driverErrorContext,
  getDiagnosticParameters,
} from "../driver-instrumentation";
import {
  normalizeDriverConnectionError,
  normalizeDriverError,
} from "../error-mapping";
import { getExecutionTransactionPhases } from "../execution-context";
import { assertNormalizedQueryResult } from "../normalized-result";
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
  resolveMigrationSessionAttestationOption,
  resolveNamespaceOption,
  runTransactionLifecycle,
  type TransactionOptionSupport,
  withSuppressedFailure,
} from "../shared";
import {
  parseDatabaseUrl,
  refuseEmptyDatabaseUrl,
  refuseUnknownDriverConfigKeys,
  systemRootAsVerifyFull,
} from "../shared/driver-options";
import {
  isStaleStatement,
  type NamedStatements,
  type NamedStatementsOption,
  namedStatements,
} from "../shared/named-statements";
import { installPostgresAdapter } from "../shared/postgres-adapter";
import { boundByServer, learnRelationLimit } from "../shared/relation-bound";
import type { QueryResult } from "../types";

// DATE (1082) and TIMESTAMP WITHOUT TIME ZONE (1114): pg's default parsers
// build process-local Dates, shifting the stored value by the process
// timezone. Return the raw strings instead — the shared result parser builds
// UTC Dates from them, matching every other driver.
const DATE_OID = 1082;
const TIMESTAMP_OID = 1114;
const identityParser = (value: string) => value;
const utcSafeTypes: PoolConfig["types"] = {
  getTypeParser: (oid: number, format?: string) => {
    if (
      format !== "binary" &&
      (oid === DATE_OID ||
        oid === TIMESTAMP_OID ||
        oid === 1184 ||
        oid === 1115 ||
        oid === 1182 ||
        oid === 1185)
    ) {
      return identityParser;
    }
    return pgTypes.getTypeParser(oid as never, format as never);
  },
};

interface BackgroundPoolFailure {
  readonly e: Error;
  readonly g: number;
  a: boolean;
}

interface OwnedPoolErrorState {
  f?: BackgroundPoolFailure;
  readonly r: (error: Error) => void;
}

function createOwnedPoolErrorState(): OwnedPoolErrorState {
  let generation = 0;
  const state: OwnedPoolErrorState = {
    r(error) {
      generation += 1;
      state.f = { e: error, g: generation, a: true };
    },
  };
  return state;
}

interface HeldClientErrors {
  readonly f: () => Error | undefined;
  readonly s: () => void;
}

function holdClientErrors(
  client: PgPoolClient,
  onFirstError?: (error: Error) => void
): HeldClientErrors {
  if (typeof client.on !== "function") {
    return {
      f: () => undefined,
      s: () => undefined,
    };
  }
  let failure: Error | undefined;
  const retain = (error: Error) => {
    if (failure === undefined) {
      failure = error;
      onFirstError?.(error);
    }
  };
  client.on("error", retain);
  return {
    f: () => failure,
    s: () => {
      client.off?.("error", retain);
    },
  };
}

/** The keys node-postgres's URL parser reads from the query before the authority. */
const URL_QUERY_KEYS = new Set(["user", "password", "host", "port"]);
/** The query parameters node-postgres derives `ssl` from. */
const URL_SSL_KEYS = ["sslmode", "sslcert", "sslkey", "sslrootcert"];

/**
 * The pool's connection record: the caller's options, with `databaseUrl` as
 * the connection string unless `options.connectionString` names one, and each
 * connection option they set written into that URL so that it wins.
 *
 * node-postgres parses the connection string over the options beside it and
 * fills the connection keys the URL lacks with empty values, so a per-tenant
 * URL without a password lost `options.password` from a secret, and the URL's
 * port replaced `options.port`. Its parser prefers `user`, `password`, `host`
 * and `port` from the query and reads the database from the path, so an
 * explicit key is written there; any other option the query also names is
 * dropped from it, and an explicit `ssl` drops the parameters that derive one.
 * A password callback cannot be written into a URL, and node-postgres would
 * replace it with the URL's password, so one beside a URL is refused.
 */
function connectionRecord(
  options: PoolConfig,
  databaseUrl: string | undefined
): PoolConfig {
  const given = options.connectionString ?? databaseUrl;
  if (!given) return options;
  if (typeof options.password === "function") {
    throw new ClientInitializationError(
      'Driver "pg": password callback conflicts with URL.',
      { meta: { driver: "pg", operation: "configuration" } }
    );
  }
  const connectionString = systemRootAsVerifyFull(given);
  const parsed = parseDatabaseUrl(connectionString);
  const url = parsed?.url;
  const entries: [string, unknown][] = Object.entries(options);
  const overrides = entries.filter(
    ([key, value]) =>
      value !== undefined &&
      (URL_QUERY_KEYS.has(key) ||
        key === "database" ||
        key === "ssl" ||
        (key !== "connectionString" && url?.searchParams.has(key)))
  );
  if (overrides.length === 0) return { ...options, connectionString };
  if (parsed === undefined || url === undefined) {
    throw new ClientInitializationError('Driver "pg": invalid URL.', {
      meta: { driver: "pg", operation: "configuration" },
    });
  }
  for (const [key, value] of overrides) {
    url.searchParams.delete(key);
    if (key === "ssl") {
      for (const sslKey of URL_SSL_KEYS) url.searchParams.delete(sslKey);
    } else if (key === "database") {
      url.pathname = `/${String(value)}`;
    } else if (
      URL_QUERY_KEYS.has(key) &&
      (typeof value === "string" || typeof value === "number")
    ) {
      url.searchParams.set(key, String(value));
    }
  }
  return { ...options, connectionString: parsed.format() };
}

// ============================================================
// EXPORTED OPTIONS
// ============================================================

export type { PoolConfig as PgOptions } from "pg";

interface PgErrorEvents {
  on(event: "error", listener: (error: Error) => void): unknown;
  off(event: "error", listener: (error: Error) => void): unknown;
}

/** The part of a node-postgres `PoolClient` this driver uses. */
interface PgPoolClient
  extends Pick<PoolClient, "query" | "release">,
    PgErrorEvents {}

/**
 * The part of a node-postgres `Pool` this driver uses, so any pool with that
 * shape is accepted. A Neon WebSocket `Pool` (`@neondatabase/serverless`) is
 * node-postgres's pool over a WebSocket and runs here unchanged, but its
 * bundled copy of the pg declarations lags `@types/pg`: in 8.23 a
 * `PoolClient` is a whole `Client`, and the full `Pool` type refused Neon's.
 */
interface PgPool extends Pick<Pool, "query" | "end">, PgErrorEvents {
  connect(): Promise<PgPoolClient>;
}

export interface PgDriverOptions {
  pool?: PgPool;
  options?: PoolConfig;
  pgvector?: boolean | PgVectorOptions;
  postgis?: boolean;
  fulltext?: PostgresFulltextEngine;
  databaseUrl?: string;
  /** The PostgreSQL schema this driver's persistent objects live in. Defaults to `public`. */
  namespace?: string;
  /**
   * Each relation filter body a statement repeats is stated once, in a
   * `WITH`, as the key set its arms test: the answers are the same, the
   * statement smaller, and a server that bounds the relations one statement
   * references (PlanetScale's Neki: 256) accepts it. Defaults to `true`;
   * `false` keeps every body inline.
   */
  sharedRelationBodies?: boolean;
  /**
   * The most relations (`FROM` items) one statement may reference. Past it, a
   * statement states the recursive filters it repeats as key sets, and then
   * joins the key sets a row tests, as far as it needs to fit: the answers are
   * the same, some plans slower. PlanetScale Neki refuses a statement over
   * 256: absent, a pool this driver makes reads each connection's startup,
   * 256 on Neki and before the first connection, none on plain PostgreSQL (a
   * supplied pool learns from Neki's first refusal). A stated bound always
   * wins. Only where relation bodies are shared.
   */
  relationsPerStatement?: number;
  /**
   * Your claim, at your risk, that every connection this pool opens is one
   * server session for its whole life. It lifts migrations' refusal of
   * Cloudflare Hyperdrive and Neon `-pooler` hosts; application queries never
   * need it.
   */
  migrationSessionAttestation?: MigrationSessionAttestation;
  /**
   * Send statements as named, server-side prepared statements: each
   * connection parses and plans one once, then only binds it. With `true`
   * (`{ max: 100, auto: true }`) a statement is named the second time it is
   * sent; with `"explicit"` (`{ max: 100, auto: false }`) only the statements
   * of a call that passes `named: true` are. A call's `named: true` names its
   * statements at their first sending, `named: false` never. A connection
   * holds at most `max` of them. Off by default: behind PgBouncer in
   * transaction mode, set `max_prepared_statements` first.
   */
  namedStatements?: NamedStatementsOption;
  /**
   * Probe pooled connections with `SELECT 1` before handing them out,
   * discarding silent NAT / scale-to-zero dead sockets. Pass `true` for the
   * default 5 000 ms probe timeout, or `{ timeoutMs }` for a custom bound.
   * Off by default to avoid an extra round trip per checkout.
   */
  validateConnection?: boolean | { readonly timeoutMs?: number };
}

export type PgClientConfig<C extends DriverConfig> = PgDriverOptions & C;

const PG_CONFIG_KEYS: Record<keyof PgDriverOptions, true> = {
  pool: true,
  options: true,
  pgvector: true,
  postgis: true,
  fulltext: true,
  databaseUrl: true,
  namespace: true,
  sharedRelationBodies: true,
  relationsPerStatement: true,
  migrationSessionAttestation: true,
  namedStatements: true,
  validateConnection: true,
};

// ============================================================
// DRIVER IMPLEMENTATION
// ============================================================

interface PgState {
  readonly p: PgPool | undefined;
  readonly c: PoolConfig;
  readonly e: WeakMap<object, OwnedPoolErrorState>;
  v: string | undefined;
  r: boolean;
  readonly n: NamedStatements | undefined;
  readonly l: number | undefined;
}

function readingPgClient(state: PgState): typeof Client {
  return class extends Client {
    constructor(config?: string | ClientConfig) {
      super(config);
      this.connection.on(
        "parameterStatus",
        (status: { parameterName: string; parameterValue: string }) => {
          if (status.parameterName === "server_version")
            state.v = status.parameterValue;
        }
      );
    }
  };
}

function readPoolFailure(
  state: PgState,
  pool: PgPool | PgPoolClient
): BackgroundPoolFailure | undefined {
  return state.e.get(pool)?.f;
}

function clearPoolFailure(
  state: PgState,
  pool: PgPool | PgPoolClient,
  observed: BackgroundPoolFailure | undefined
): boolean {
  if (!observed?.a) return false;
  observed.a = false;
  const entry = state.e.get(pool);
  if (entry?.f?.g === observed.g) entry.f = undefined;
  return true;
}

function consumePoolFailure(
  state: PgState,
  pool: PgPool | PgPoolClient,
  observed: BackgroundPoolFailure | undefined
): Error | undefined {
  return clearPoolFailure(state, pool, observed) ? observed?.e : undefined;
}

function failPgSend(
  driver: PgDriver,
  client: PgPool | PgPoolClient,
  observed: BackgroundPoolFailure | undefined,
  error: unknown,
  sql: string,
  params: unknown[] | undefined,
  context: QueryExecutionContext | undefined
): never {
  learnRelationLimit(driver.adapter, error);
  const background = consumePoolFailure(driver["_p"], client, observed);
  if (background === undefined) throw error;
  const queryFailure = normalizeDriverError(error, {
    ...driverErrorContext(driver, context, true),
    query: sql,
    params: getDiagnosticParameters(params ?? [], context),
    forceContext: true,
  });
  throw withSuppressedFailure(queryFailure, background);
}

async function sendPg(
  driver: PgDriver,
  client: PgPool | PgPoolClient,
  sql: string,
  params: unknown[] | undefined,
  context: QueryExecutionContext | undefined,
  fallbackOperation: "execute" | "executeRaw",
  array: boolean
) {
  const state = driver["_p"];
  const observed = readPoolFailure(state, client);
  if (state.l && !("release" in client)) {
    const { client: validated, errors: held } = await acquirePgClient(
      driver,
      client,
      context
    );
    let failed: Error | boolean | undefined;
    try {
      return await sendPg(
        driver,
        validated,
        sql,
        params,
        context,
        fallbackOperation,
        array
      );
    } catch (error) {
      failed = error instanceof Error ? error : true;
      throw error;
    } finally {
      const discard = failed ?? held.f();
      if (discard) validated.release(discard);
      else validated.release();
      held.s();
    }
  }
  const name =
    fallbackOperation === "execute" &&
    params?.length &&
    context?.model !== "$raw"
      ? state.n?.name(sql, context?.named)
      : undefined;
  const query = array
    ? { text: sql, values: params, types: utcSafeTypes, rowMode: "array" }
    : { text: sql, values: params, types: utcSafeTypes };
  const sent = client.query(name === undefined ? query : { ...query, name });
  const fail = (err: unknown): never =>
    failPgSend(driver, client, observed, err, sql, params, context);
  let result: Awaited<typeof sent>;
  try {
    result = await sent;
  } catch (error) {
    if (name === undefined || !isStaleStatement(error)) return fail(error);
    state.n?.retire(sql);
    if ("release" in client) return fail(error);
    try {
      result = await client.query(query);
    } catch (failure) {
      return fail(failure);
    }
  }
  clearPoolFailure(state, client, observed);
  return result;
}

async function executePgQuery<T>(
  driver: PgDriver,
  client: PgPool | PgPoolClient,
  sql: string,
  params: unknown[] | undefined,
  context: QueryExecutionContext | undefined,
  fallbackOperation: "execute" | "executeRaw"
): Promise<QueryResult<T>> {
  const operation = context?.operation ?? fallbackOperation;
  const result = await sendPg(
    driver,
    client,
    sql,
    params,
    context,
    fallbackOperation,
    false
  );
  return {
    rows: result.rows,
    rowCount: normalizePostgresRowCount(
      result.rowCount,
      result.command,
      result.rows,
      { provider: "pg", operation }
    ),
  };
}

const MAX_LIVENESS_ATTEMPTS = 4;
const DEFAULT_LIVENESS_TIMEOUT_MS = 5000;

function resolveValidateConnectionTimeout(
  option: PgDriverOptions["validateConnection"]
): number | undefined {
  if (!option) return undefined;
  const timeoutMs =
    option === true
      ? DEFAULT_LIVENESS_TIMEOUT_MS
      : (option.timeoutMs ?? DEFAULT_LIVENESS_TIMEOUT_MS);
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new ClientInitializationError(
      'Driver "pg": validateConnection.timeoutMs must be a positive finite number.',
      { meta: { driver: "pg", operation: "configuration" } }
    );
  }
  return timeoutMs;
}

function probePgClient(
  client: PgPoolClient,
  timeoutMs: number,
  setOnError: (handler: ((error: Error) => void) | undefined) => void,
  existingFailure: () => Error | undefined
): Promise<void> {
  const already = existingFailure();
  if (already !== undefined) return Promise.reject(already);
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const finish = (error?: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      setOnError(undefined);
      if (error !== undefined) reject(error);
      else resolve();
    };
    setOnError((error) => finish(error));
    const timer = setTimeout(() => {
      finish(
        new ConnectionError(
          'Driver "pg": connection liveness probe timed out.',
          {
            meta: { driver: "pg", timeout: timeoutMs },
          }
        )
      );
    }, timeoutMs);
    timer.unref?.();
    client.query("SELECT 1").then(
      () => {
        const failure = existingFailure();
        if (failure !== undefined) finish(failure);
        else finish();
      },
      (error) => finish(error)
    );
  });
}

async function acquirePgClient(
  driver: PgDriver,
  pool: PgPool,
  context: QueryExecutionContext = {},
  maxWaitMs?: number,
  onFirstError?: (error: Error) => void
): Promise<{ client: PgPoolClient; errors: HeldClientErrors }> {
  const state = driver["_p"];
  const observed = readPoolFailure(state, pool);
  let acquisitionSettled = false;
  try {
    return await acquireWithMaxWait(
      async () => {
        try {
          for (let attempt = 0; ; attempt += 1) {
            const acquired = await pool.connect();
            clearPoolFailure(state, pool, observed);
            let activeOnError: ((error: Error) => void) | undefined =
              onFirstError;
            const errors = holdClientErrors(acquired, (error) => {
              activeOnError?.(error);
            });
            if (state.l === undefined) return { client: acquired, errors };
            try {
              await probePgClient(
                acquired,
                state.l,
                (handler) => {
                  activeOnError = handler;
                },
                errors.f
              );
              const lateFailure = errors.f();
              if (lateFailure !== undefined) throw lateFailure;
              activeOnError = onFirstError;
              return { client: acquired, errors };
            } catch (probeError) {
              errors.s();
              acquired.release(probeError instanceof Error ? probeError : true);
              if (attempt + 1 >= MAX_LIVENESS_ATTEMPTS) throw probeError;
            }
          }
        } finally {
          acquisitionSettled = true;
        }
      },
      ({ client: acquired, errors }) => {
        errors.s();
        acquired.release();
      },
      maxWaitMs,
      { driverName: driver.driverName, form: "callback" }
    );
  } catch (error) {
    if (!acquisitionSettled) throw error;
    const background = consumePoolFailure(state, pool, observed);
    if (background === undefined) throw error;
    const acquisitionFailure = normalizeDriverConnectionError(
      error,
      driverErrorContext(driver, context),
      "Connection failed after pool error"
    );
    throw withSuppressedFailure(acquisitionFailure, background);
  }
}

export class PgDriver extends Driver<PgPool, PgPoolClient> {
  static readonly #executeEntry = PgDriver.prototype._execute;
  static readonly #execute = PgDriver.prototype.execute;
  static readonly #typedStatement = PgDriver.prototype.executeTypedStatement;
  declare readonly adapter: DatabaseAdapter;
  readonly maxBindParametersPerStatement: number | undefined = 65_535;

  private readonly _p: PgState;
  /** The adapter and its parsers as installed, which positional rows require. */
  readonly #installed: readonly unknown[];

  constructor(options: PgDriverOptions = {}) {
    super("postgresql", "pg");
    const namespace = resolveNamespaceOption(options);
    const suppliedPool = options.pool;
    const connection = { ...options.options };
    refuseEmptyDatabaseUrl(
      "pg",
      options,
      Boolean(suppliedPool || connection.host || connection.connectionString)
    );
    const state: PgState = {
      p: suppliedPool,
      c: connectionRecord(connection, options.databaseUrl),
      e: new WeakMap(),
      v: undefined,
      r: false,
      n: namedStatements("pg", options.namedStatements),
      l: resolveValidateConnectionTimeout(options.validateConnection),
    };
    this._p = state;

    if (suppliedPool) {
      this.client = suppliedPool;
    }

    installPostgresAdapter(this, namespace, options);
    this.#installed = PgDriver.#surface(this);
    registerPositionalResultDriver(
      this,
      (query, context) => this.#executePositional(query, context),
      PgDriver.isPositionalCandidate
    );
    state.r =
      suppliedPool === undefined &&
      connection.Client === undefined &&
      boundByServer(this.adapter, () => state.v);
    defineImmutableDriverFact(
      this,
      "migrationSessionAttestation",
      resolveMigrationSessionAttestationOption(options)
    );
  }

  /** Every host or URL this driver's pool connects through, for migration admission. */
  protected override migrationSessionEndpoints(): readonly unknown[] {
    const state = this._p;
    const supplied: unknown = state.p
      ? Reflect.get(state.p, "options")
      : undefined;
    const pool =
      typeof supplied === "object" && supplied !== null ? supplied : {};
    return [
      state.c.host,
      state.c.connectionString,
      Reflect.get(pool, "host"),
      Reflect.get(pool, "connectionString"),
    ];
  }

  protected initClient(): Promise<PgPool> {
    const state = this._p;
    if (state.p !== undefined) {
      return Promise.resolve(state.p);
    }
    const pool = new Pool({
      types: utcSafeTypes,
      ...state.c,
      ...(state.r ? { Client: readingPgClient(state) } : {}),
    });
    const errorState = createOwnedPoolErrorState();
    state.e.set(pool, errorState);
    pool.on("error", errorState.r);
    return Promise.resolve(pool);
  }

  protected async closeClient(pool: PgPool): Promise<void> {
    const state = this._p;
    if (pool === state.p) {
      return;
    }
    const errorState = state.e.get(pool);
    try {
      await pool.end();
    } catch (error) {
      const background = consumePoolFailure(state, pool, errorState?.f);
      if (background === undefined) throw error;
      const disconnectFailure = normalizeDriverConnectionError(
        error,
        { driverName: this.driverName },
        "Database disconnection failed"
      );
      throw withSuppressedFailure(disconnectFailure, background);
    }
    if (errorState !== undefined) {
      errorState.f = undefined;
      state.e.delete(pool);
    }
  }

  protected async execute<T>(
    client: PgPool | PgPoolClient,
    sql: string,
    params: unknown[],
    context?: QueryExecutionContext
  ): Promise<QueryResult<T>> {
    return executePgQuery(this, client, sql, params, context, "execute");
  }

  protected async executeRaw<T>(
    client: PgPool | PgPoolClient,
    sql: string,
    params: unknown[] | undefined,
    context?: QueryExecutionContext
  ): Promise<QueryResult<T>> {
    return executePgQuery(this, client, sql, params, context, "executeRaw");
  }

  /**
   * A collection read as positional rows: node-postgres's `rowMode: "array"`
   * hands each row over as the array it parsed, and the columns once, instead
   * of building an object keyed by every column name for every row.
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
        if (!PgDriver.isPositionalCandidate(this)) {
          const result = await this.execute<unknown>(
            client,
            sql,
            params,
            executionContext
          );
          assertNormalizedQueryResult(result, resultContext);
          return { kind: "borrowed", result };
        }
        const result = await sendPg(
          this,
          client,
          sql,
          params,
          executionContext,
          "execute",
          true
        );
        const rows: unknown[] = result.rows;
        if (rows.length > 0 && !Array.isArray(rows[0])) {
          const borrowed = { rows, rowCount: rows.length };
          assertNormalizedQueryResult(borrowed, resultContext);
          return { kind: "borrowed", result: borrowed };
        }
        const columns = result.fields.map((field) => field.name);
        assertPositionalRows(rows, columns, resultContext);
        return { kind: "positional", rows, columns };
      }
    );
  }

  private static isPositionalCandidate(driver: AnyDriver): boolean {
    if (!(driver instanceof PgDriver)) return false;
    const installed = driver.#installed;
    const { adapter } = driver;
    const { result } = adapter;
    return (
      Object.getPrototypeOf(driver) === PgDriver.prototype &&
      driver._execute === PgDriver.#executeEntry &&
      driver.execute === PgDriver.#execute &&
      driver.executeTypedStatement === PgDriver.#typedStatement &&
      driver.result === undefined &&
      installed[0] === adapter &&
      installed[1] === result &&
      installed[2] === result.parseField &&
      installed[3] === result.parseRelation &&
      installed[4] === result.parseResult
    );
  }

  /** The adapter and the parsers positional rows are decoded by. */
  static #surface(driver: PgDriver): readonly unknown[] {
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
      maxWait: "acquisition",
    };
  }

  protected async transaction<T>(
    client: PgPool | PgPoolClient,
    fn: (tx: PgPoolClient) => Promise<T>,
    context?: QueryExecutionContext,
    options?: DriverTransactionOptions
  ): Promise<T> {
    if ("release" in client) {
      throw nestedTransactionDispatchError(this.driverName);
    }

    // Start a new transaction
    let poolClient!: PgPoolClient;
    let released = false;
    let inCallback = false;
    let releaseError: Error | boolean | undefined;
    const releaseOnce = (discard?: Error | boolean) => {
      if (released) return;
      released = true;
      if (discard) poolClient.release(discard);
      else poolClient.release();
    };
    const acquired = await acquirePgClient(
      this,
      client,
      context,
      options?.maxWaitMs,
      (error) => {
        // Free the pool slot immediately when the client drops mid-callback
        // instead of holding it until an unrelated promise settles.
        if (inCallback && releaseError === undefined) {
          try {
            releaseOnce(error);
          } catch {
            // Ignored here; close() handles cleanup reporting if needed.
          }
        }
      }
    );
    poolClient = acquired.client;
    const clientErrors = acquired.errors;
    const withClientFailure = (error: unknown): unknown => {
      const failure = clientErrors.f();
      return failure === undefined || failure === error
        ? error
        : withSuppressedFailure(error, failure);
    };
    const queryOrDiscard = async (statement: string) => {
      let result: { command?: unknown } | undefined;
      try {
        result = await poolClient.query(statement);
      } catch (error) {
        releaseError ??= error instanceof Error ? error : true;
        throw withClientFailure(error);
      }
      // PostgreSQL responds with command === "ROLLBACK" when COMMIT finishes
      // an already-aborted transaction; the connection itself stays healthy.
      if (
        statement === "COMMIT" &&
        result &&
        typeof result.command === "string" &&
        result.command !== "COMMIT"
      ) {
        throw withClientFailure(
          new TransactionError(
            `Driver "pg": COMMIT ended with ${result.command}.`,
            { meta: { driver: "pg", method: "$transaction" } }
          )
        );
      }
    };
    return runTransactionLifecycle({
      begin: () => queryOrDiscard("BEGIN"),
      callback: async () => {
        inCallback = true;
        try {
          return await fn(poolClient);
        } catch (error) {
          throw withClientFailure(error);
        } finally {
          inCallback = false;
        }
      },
      commit: () => {
        const failure = clientErrors.f();
        if (failure !== undefined) throw failure;
        return queryOrDiscard("COMMIT");
      },
      rollback: () =>
        clientErrors.f() === undefined ? queryOrDiscard("ROLLBACK") : undefined,
      phases: getExecutionTransactionPhases(context),
      close: () => {
        try {
          releaseOnce(releaseError ?? clientErrors.f());
        } catch (error) {
          super.transactionCleanupFailed(
            new TransactionError('Driver "pg": tx release failed.', {
              meta: { driver: "pg", method: "$transaction" },
            })
          );
          throw error;
        } finally {
          clientErrors.s();
        }
      },
    });
  }

  protected override transactionCleanupFailed(_error: Error): void {
    // The failed PoolClient was discarded with release(error); the pool stays usable.
  }

  protected override async pinnedSession(): Promise<
    PinnedSessionReservation<PgPool | PgPoolClient>
  > {
    const client = await this.getClient({ operation: "pinnedSession" });
    if ("release" in client) {
      throw nestedTransactionDispatchError(this.driverName);
    }
    const { client: poolClient, errors: clientErrors } = await acquirePgClient(
      this,
      client,
      {
        operation: "pinnedSession",
      }
    );
    return {
      session: poolClient,
      lost: clientErrors.f,
      release: (discard) => {
        try {
          poolClient.release(clientErrors.f() ?? (discard ? true : undefined));
        } finally {
          clientErrors.s();
        }
        return Promise.resolve();
      },
    };
  }
}

// ============================================================
// CONVENIENCE FUNCTION
// ============================================================

export function createClient<S extends Schema, C extends DriverConfig<S>>(
  config: PgClientConfig<C> &
    DriverConfig<S> &
    NoExtraDriverConfigKeys<C, PgDriverOptions, S>
): VibORMClient<{
  [P in keyof LinkedClientConfig<C & { driver: PgDriver }>]: LinkedClientConfig<
    C & { driver: PgDriver }
  >[P];
}> {
  refuseUnknownDriverConfigKeys(config, "pg", PG_CONFIG_KEYS);
  const { pool, options = {}, pgvector, postgis, databaseUrl } = config;
  const driver = new PgDriver({
    // Namespace, then attestation: the order a refusal reports in.
    namespace: resolveNamespaceOption(config),
    migrationSessionAttestation:
      resolveMigrationSessionAttestationOption(config),
    // Only a supplied pool counts: a falsy one leaves the driver to build its own.
    pool: pool || undefined,
    options,
    // Present even when undefined: the driver refuses an empty one (parity-18).
    ...(Object.hasOwn(config, "databaseUrl") ? { databaseUrl } : {}),
    pgvector,
    postgis,
    fulltext: config.fulltext,
    sharedRelationBodies: config.sharedRelationBodies,
    relationsPerStatement: config.relationsPerStatement,
    namedStatements: config.namedStatements,
  });

  return createClientFromDriverConfig<S, C, PgDriver>(config, driver);
}
