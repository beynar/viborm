import { PgDriver } from "@drivers/pg";
import { neonHttpSend, pgSend, run } from "@src/program/run-entry";
import { EXTENSIONS } from "@tests/fixtures/program-extensions/corpus";
import {
  runPolicyVersion,
  versionedTransfers,
} from "@tests/fixtures/program-extensions/policy-version";
import { runManyParity } from "@tests/fixtures/program-extensions/run-many";
import { syncLiveSchema } from "@tests/fixtures/sync-schema";
import {
  runCorpus,
  runElsewhere,
} from "@tests/providers/local/program-write-cases";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { neonOver } from "./neon-over-pg";
import { dropEveryLiveTable, TEST_CONNECTION_STRING } from "./pg-fixtures";

describe.skipIf(!TEST_CONNECTION_STRING)("pg", () => {
  runCorpus("program extensions on PostgreSQL", EXTENSIONS, {
    dialect: "postgresql",
    child: "pg",
    location: TEST_CONNECTION_STRING!,
    createDriver: () => new PgDriver({ databaseUrl: TEST_CONNECTION_STRING }),
    drop: dropEveryLiveTable,
  });
  // A skipped suite is still described, and this one makes its driver there.
  if (!TEST_CONNECTION_STRING) return;
  const databaseUrl = TEST_CONNECTION_STRING;
  runPolicyVersion("PostgreSQL", {
    createDriver: () => new PgDriver({ databaseUrl }),
    sync: async (db) => {
      await dropEveryLiveTable();
      await syncLiveSchema(db);
    },
    away: async ({ seed, tables, ...asked }) =>
      runElsewhere("pg", databaseUrl, {
        reset: [],
        seed,
        tables,
        cases: [asked],
      })[0]!,
  });

  const governedReads = {
    createDriver: () => new PgDriver({ databaseUrl }),
    sync: async (db: Parameters<typeof syncLiveSchema>[0]) => {
      await dropEveryLiveTable();
      await syncLiveSchema(db);
    },
  };
  runManyParity("PostgreSQL", {
    ...governedReads,
    open: () => {
      const pool = new pg.Pool({ connectionString: databaseUrl });
      return { send: pgSend(pool), close: () => pool.end() };
    },
  });
  runManyParity("Neon's HTTP client", {
    ...governedReads,
    open: () => {
      const pool = new pg.Pool({ connectionString: databaseUrl });
      const neon = neonOver(pool);
      return {
        send: neonHttpSend(neon, pg.types),
        batch: neon.transaction,
        close: () => pool.end(),
      };
    },
  });

  describe("two transfers under one version of the policy", () => {
    const driver = new PgDriver({ databaseUrl });
    const { db, transfer, seed } = versionedTransfers(driver);
    const pool = new pg.Pool({
      connectionString: databaseUrl,
      // One that waited for the other would be refused.
      lock_timeout: 2000,
    });
    beforeAll(async () => {
      await dropEveryLiveTable();
      await syncLiveSchema(db);
      await seed();
    }, 60_000);
    afterAll(async () => {
      await pool.end();
      await db.$disconnect();
    });

    test("one ends while the other still has all it wrote to commit", async () => {
      const plan = transfer.plan;
      const server = { actor: { orgId: "o1" } };
      const connection = await pool.connect();
      const written = Promise.withResolvers<void>();
      const commit = Promise.withResolvers<void>();
      // A connection that stops where its transaction would end.
      const held = pgSend({
        getTypeParser: connection.getTypeParser.bind(connection),
        query: async (asked: any) => {
          if (asked === "COMMIT") {
            written.resolve();
            await commit.promise;
          }
          return connection.query(asked);
        },
      } as Parameters<typeof pgSend>[0]);
      try {
        const first = run(
          held,
          plan,
          { id: "l1", from: "a", to: "b", amount: 10 },
          server
        );
        await Promise.race([written.promise, first]);
        const second = await run(
          pgSend(pool),
          plan,
          { id: "l2", from: "c", to: "d", amount: 20 },
          server
        );
        expect(second).toMatchObject({ id: "l2" });
        // Nothing of the first is there yet.
        expect(await db.ledger.count()).toBe(1);
        commit.resolve();
        expect(await first).toMatchObject({ id: "l1" });
      } finally {
        commit.resolve();
        connection.release();
      }
      const rows = await db.account.findMany({ orderBy: { id: "asc" } });
      expect(rows.map(({ balance }) => balance)).toEqual([90, 110, 80, 120]);
    });
  });
});
