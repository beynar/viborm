import { randomBytes } from "node:crypto";
import { createClient } from "@client/client";
import { PgDriver } from "@drivers/pg";
import "@migrations/dialects/postgres";
import { pushV1 as push } from "@migrations/push-v1";
import {
  PG_DOCKER_URL,
  PGBOUNCER_DOCKER_URL,
  pgAdminExec,
} from "@tests/fixtures/docker-oracles";
import pg from "pg";
import { describe, test } from "vitest";
import {
  createPgSoakSchema,
  createSeededRng,
  createSoakLatencyTracker,
  logRss,
  logSoakLatencies,
  pollUntil,
  type RetryStats,
  resolveSoakConfig,
  runSoakRound,
  type SoakClientLike,
  seedSoakBaseline,
  verifySoakRoundInvariants,
} from "./soak-harness";

const POOL_MAX = 6;
const MAX_WORKERS = POOL_MAX * 2;
const NAMED_STATEMENTS_MAX = 32;

async function queryPgAdmin<T extends pg.QueryResultRow>(
  connectionString: string,
  sql: string,
  params: unknown[] = []
): Promise<T[]> {
  const client = new pg.Client({ connectionString });
  await client.connect();
  try {
    const res = await client.query<T>(sql, params);
    return res.rows;
  } finally {
    await client.end();
  }
}

async function runPgSoak(options: {
  readonly label: string;
  readonly connectionString: string;
  readonly adminConnectionString: string;
  readonly isPgBouncer: boolean;
}) {
  const config = resolveSoakConfig({
    project: "soak-pg",
    defaultRounds: 10,
    defaultWorkers: 6,
    maxWorkers: MAX_WORKERS,
  });
  const suffix = randomBytes(4).toString("hex");
  const namespace = `viborm_soak_pg_${suffix}`;
  const appName = `viborm_soak_${options.label}_${suffix}`;

  await pgAdminExec(
    options.adminConnectionString,
    `CREATE SCHEMA "${namespace}"`
  );

  const pool = new pg.Pool({
    connectionString: options.connectionString,
    max: POOL_MAX,
    application_name: appName,
    // PgBouncer rejects arbitrary startup `options` params; direct PG sets
    // server-side lock_timeout and statement_timeout so contention bounds stay tight.
    ...(options.isPgBouncer
      ? {}
      : {
          options: "-c jit=off -c lock_timeout=5000 -c statement_timeout=15000",
        }),
  });

  const { schema, orderingExt } = createPgSoakSchema();
  const driver = new PgDriver({
    pool,
    namespace,
    ...(options.isPgBouncer
      ? {}
      : { namedStatements: { max: NAMED_STATEMENTS_MAX, auto: true } }),
  });

  const base = createClient({ schema, driver });
  const client = base.$extends(orderingExt);
  const soakClient = client as unknown as SoakClientLike;

  const rng = createSeededRng(config.seed);
  const stats: RetryStats = {
    transientRetries: 0,
    deadlocks: 0,
    timeoutsOrContention: 0,
  };
  const latencies = createSoakLatencyTracker();
  const committedCardIds = new Set<string>([
    "seed-card-0",
    "seed-card-1",
    "seed-card-2",
    "seed-card-3",
  ]);

  let disconnected = false;
  let poolEnded = false;
  try {
    // Push schema through direct admin connection if running behind PgBouncer,
    // since PgBouncer transaction-mode poolers are not pinned sessions for DDL.
    if (options.isPgBouncer) {
      const ddlDriver = new PgDriver({
        databaseUrl: options.adminConnectionString,
        namespace,
      });
      const ddlClient = createClient({ schema, driver: ddlDriver });
      try {
        await push(ddlClient);
      } finally {
        await ddlClient.$disconnect();
      }
    } else {
      await push(base);
    }

    await seedSoakBaseline(soakClient);
    logRss(`${options.label}:start`);

    for (let round = 0; round < config.rounds; round += 1) {
      await runSoakRound({
        client: soakClient,
        round,
        workers: config.workers,
        rng,
        stats,
        committedCardIds,
        latencies,
        enableSavepoints: true,
      });

      await verifySoakRoundInvariants({
        client: soakClient,
        committedCardIds,
        label: `${options.label}:round-${round}`,
      });
    }

    logRss(`${options.label}:after-rounds`);
    logSoakLatencies(options.label, latencies);
    console.log(
      `[soak:${options.label}] Completed ${config.rounds} rounds x ${config.workers} workers (retries=${stats.transientRetries}, deadlocks=${stats.deadlocks}, timeouts=${stats.timeoutsOrContention})`
    );

    // Post-quiescence pool & server-side leak probes (before pool.end())
    await pollUntil(async () => {
      const waiting = pool.waitingCount;
      const busy = pool.totalCount - pool.idleCount;
      return {
        ok: waiting === 0 && busy === 0 && pool.totalCount <= POOL_MAX,
        detail: `pool total=${pool.totalCount} idle=${pool.idleCount} waiting=${waiting}`,
      };
    });

    if (!options.isPgBouncer) {
      // Check server-side pg_stat_activity for our application_name:
      // 0 idle_in_transaction, 0 active, total <= POOL_MAX
      await pollUntil(async () => {
        const rows = await queryPgAdmin<{ state: string | null }>(
          options.adminConnectionString,
          "SELECT state FROM pg_stat_activity WHERE application_name = $1",
          [appName]
        );
        const idleInTx = rows.filter(
          (r) =>
            r.state === "idle in transaction" ||
            r.state === "idle in transaction (aborted)"
        ).length;
        const active = rows.filter((r) => r.state === "active").length;
        return {
          ok: idleInTx === 0 && active === 0 && rows.length <= POOL_MAX,
          detail: `pg_stat_activity total=${rows.length} active=${active} idleInTx=${idleInTx}`,
        };
      });

      // Check bounded named prepared statements on a live pooled connection
      const probeConn = await pool.connect();
      try {
        const prep = await probeConn.query<{ count: string }>(
          "SELECT COUNT(*)::text AS count FROM pg_prepared_statements"
        );
        const prepCount = Number(prep.rows[0]?.count ?? "0");
        if (prepCount > NAMED_STATEMENTS_MAX) {
          throw new Error(
            `[soak:${options.label}] pg_prepared_statements exceeded cap: ${prepCount} > ${NAMED_STATEMENTS_MAX}`
          );
        }
      } finally {
        probeConn.release();
      }
    }

    await base.$disconnect();
    disconnected = true;
    await pool.end();
    poolEnded = true;

    if (!options.isPgBouncer) {
      // After pool.end(), all backends for our application_name must vanish
      await pollUntil(async () => {
        const rows = await queryPgAdmin<{ state: string | null }>(
          options.adminConnectionString,
          "SELECT state FROM pg_stat_activity WHERE application_name = $1",
          [appName]
        );
        return {
          ok: rows.length === 0,
          detail: `pg_stat_activity remaining after pool.end()=${rows.length}`,
        };
      });
    }
  } finally {
    try {
      if (!disconnected) await base.$disconnect();
    } finally {
      try {
        if (!poolEnded) await pool.end();
      } finally {
        await pgAdminExec(
          options.adminConnectionString,
          `DROP SCHEMA IF EXISTS "${namespace}" CASCADE`
        );
      }
    }
  }
}

describe.skipIf(!PG_DOCKER_URL)("PostgreSQL concurrency soak", () => {
  test("direct PostgreSQL 16 multi-worker concurrency & leak probes", async () => {
    await runPgSoak({
      label: "pg16-direct",
      connectionString: PG_DOCKER_URL,
      adminConnectionString: PG_DOCKER_URL,
      isPgBouncer: false,
    });
  });

  test.skipIf(!PGBOUNCER_DOCKER_URL)(
    "PgBouncer transaction-mode multi-worker concurrency",
    async () => {
      await runPgSoak({
        label: "pgbouncer-tx",
        connectionString: PGBOUNCER_DOCKER_URL,
        adminConnectionString: PG_DOCKER_URL,
        isPgBouncer: true,
      });
    }
  );
});
