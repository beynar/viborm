import { randomBytes } from "node:crypto";
import { createClient } from "@client/client";
import { MySQL2Driver } from "@drivers/mysql2";
import "@migrations/dialects/mysql";
import { pushV1 as push } from "@migrations/push-v1";
import {
  MYSQL_DOCKER_URL,
  mysqlAdminExec,
  withMysqlDatabase,
} from "@tests/fixtures/docker-oracles";
import { createConnection, createPool } from "mysql2/promise";
import { describe, expect, test } from "vitest";
import {
  createMysqlSoakSchema,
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

async function queryMysqlAdmin<T>(
  connectionString: string,
  sql: string,
  params: unknown[] = []
): Promise<T[]> {
  const conn = await createConnection(connectionString);
  try {
    const [rows] = await conn.query(sql, params);
    return rows as T[];
  } finally {
    await conn.end();
  }
}

describe.skipIf(!MYSQL_DOCKER_URL)("MySQL 8.4 concurrency soak", () => {
  test("MySQL 8.4 multi-worker concurrency & leak probes", async () => {
    const config = resolveSoakConfig({
      project: "soak-mysql",
      defaultRounds: 10,
      defaultWorkers: 6,
      maxWorkers: MAX_WORKERS,
    });
    const suffix = randomBytes(4).toString("hex");
    const database = `viborm_soak_mysql_${suffix}`;
    await mysqlAdminExec(MYSQL_DOCKER_URL, `CREATE DATABASE \`${database}\``);

    const databaseUrl = withMysqlDatabase(MYSQL_DOCKER_URL, database);
    const pool = createPool({
      uri: databaseUrl,
      connectionLimit: POOL_MAX,
      waitForConnections: true,
    });
    // Enforce tight server-side lock timeout on every newly opened connection.
    pool.on("connection", (conn) => {
      conn.query("SET SESSION innodb_lock_wait_timeout = 5");
    });

    // MySQL supports filtered auto-maintained views (`paidView`); aggregated
    // auto views are intentionally unsupported on MySQL triggers.
    const { schema, orderingExt } = createMysqlSoakSchema();
    const driver = new MySQL2Driver({
      pool,
      namespace: database,
      migrationNamespaceAttestation: "non-redirecting",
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
      await push(base);
      await seedSoakBaseline(soakClient);
      logRss("mysql84:start");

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
          label: `mysql84:round-${round}`,
        });
      }

      logRss("mysql84:after-rounds");
      logSoakLatencies("mysql84", latencies);
      console.log(
        `[soak:mysql84] Completed ${config.rounds} rounds x ${config.workers} workers (retries=${stats.transientRetries}, deadlocks=${stats.deadlocks}, timeouts=${stats.timeoutsOrContention})`
      );

      // Post-quiescence server-side leak probes on our isolated database
      await pollUntil(async () => {
        const rows = await queryMysqlAdmin<{
          COMMAND: string;
          STATE: string | null;
        }>(
          MYSQL_DOCKER_URL,
          "SELECT COMMAND, STATE FROM information_schema.PROCESSLIST WHERE DB = ?",
          [database]
        );
        const active = rows.filter((r) => r.COMMAND !== "Sleep").length;
        return {
          ok: active === 0 && rows.length <= POOL_MAX,
          detail: `mysql processlist db=${database} total=${rows.length} active=${active}`,
        };
      });

      // Verify no open InnoDB transactions remain on our isolated database
      await pollUntil(async () => {
        const rows = await queryMysqlAdmin<{ cnt: number }>(
          MYSQL_DOCKER_URL,
          `SELECT COUNT(*) AS cnt
           FROM information_schema.INNODB_TRX t
           JOIN information_schema.PROCESSLIST p ON p.ID = t.trx_mysql_thread_id
           WHERE p.DB = ?`,
          [database]
        );
        const cnt = Number(rows[0]?.cnt ?? 0);
        return {
          ok: cnt === 0,
          detail: `mysql open INNODB_TRX on ${database}=${cnt}`,
        };
      });

      // Verify server-side prepared statements didn't leak unboundedly
      const prepRows = await queryMysqlAdmin<{
        Variable_name: string;
        Value: string;
      }>(MYSQL_DOCKER_URL, `SHOW GLOBAL STATUS LIKE 'Prepared_stmt_count'`);
      const prepCount = Number(prepRows[0]?.Value ?? "0");
      expect(prepCount).toBeLessThanOrEqual(POOL_MAX * 64);

      await base.$disconnect();
      disconnected = true;
      await pool.end();
      poolEnded = true;

      await pollUntil(async () => {
        const rows = await queryMysqlAdmin<{ ID: number }>(
          MYSQL_DOCKER_URL,
          "SELECT ID FROM information_schema.PROCESSLIST WHERE DB = ?",
          [database]
        );
        return {
          ok: rows.length === 0,
          detail: `mysql processlist remaining after pool.end()=${rows.length}`,
        };
      });
    } finally {
      try {
        if (!disconnected) await base.$disconnect();
      } finally {
        try {
          if (!poolEnded) await pool.end();
        } finally {
          await mysqlAdminExec(
            MYSQL_DOCKER_URL,
            `DROP DATABASE IF EXISTS \`${database}\``
          );
        }
      }
    }
  });
});
