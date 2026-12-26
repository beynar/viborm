import { NeonHTTPDriver } from "@drivers/neon-http";
import { PgDriver } from "@drivers/pg";
import { NotFoundError } from "@errors";
import { neonHttpSend, pgSend } from "@src/program/run-entry";
import {
  programWriteClient,
  RESETS,
  seedWrites,
  settleWrites,
  spendProgram,
} from "@tests/fixtures/program-write/corpus";
import { syncLiveSchema } from "@tests/fixtures/sync-schema";
import { runProgramWrites } from "@tests/providers/local/program-write-cases";
import pg from "pg";
import { describe, expect, test, vi } from "vitest";
import { dropEveryLiveTable, TEST_CONNECTION_STRING } from "./pg-fixtures";
import { runProgramRaces } from "./program-race-cases";

/** What Neon's driver connects to. */
const connect = vi.hoisted(() => vi.fn());
vi.mock("@neondatabase/serverless", async () => ({
  neon: connect,
  types: (await import("pg")).default.types,
}));

type NeonQuery = Record<"text" | "values" | "types", any>;

/** Neon's HTTP client over `pool`: a query is sent by `transaction`, or alone. */
function neonOver(pool: pg.Pool) {
  const transaction = vi.fn(async (queries: NeonQuery[]) => {
    const connection = await pool.connect();
    try {
      await connection.query("BEGIN");
      const results: unknown[] = [];
      for (const query of queries) results.push(await connection.query(query));
      await connection.query("COMMIT");
      return results;
    } catch (error) {
      await connection.query("ROLLBACK");
      throw error;
    } finally {
      connection.release();
    }
  });
  const alone = vi.fn((asked: NeonQuery) =>
    pool.query(asked as pg.QueryConfig)
  );
  const query = (text: string, values: unknown[], options: { types: any }) => {
    const asked: NeonQuery = { text, values, types: options.types };
    return {
      ...asked,
      // Neon's query is a thenable, sent when it is awaited.
      then: (held: () => void, refused: () => void) =>
        alone(asked).then(held, refused),
    };
  };
  return { alone, query, transaction };
}

describe.skipIf(!TEST_CONNECTION_STRING)("pg", () => {
  const createDriver = () =>
    new PgDriver({ databaseUrl: TEST_CONNECTION_STRING });
  runProgramWrites("PostgreSQL", {
    dialect: "postgresql",
    child: "pg",
    location: TEST_CONNECTION_STRING!,
    createDriver,
    drop: dropEveryLiveTable,
  });

  runProgramRaces("PostgreSQL", {
    createDriver,
    open: () => {
      const pool = new pg.Pool({ connectionString: TEST_CONNECTION_STRING });
      return { send: pgSend(pool), close: () => pool.end() };
    },
    drop: dropEveryLiveTable,
  });

  test("the plan over Neon's HTTP client answers and leaves the same", async () => {
    await dropEveryLiveTable();
    const db = programWriteClient(createDriver());
    const pool = new pg.Pool({ connectionString: TEST_CONNECTION_STRING });
    try {
      await syncLiveSchema(db);
      const neon = neonOver(pool);
      const { cases, direct, plan } = await settleWrites({
        db,
        reset: RESETS.postgresql,
        send: neonHttpSend(neon, pg.types),
      });
      expect(plan).toEqual(direct);
      const several = cases.filter((each) => each.plan.statements.length > 1);
      expect(neon.transaction).toHaveBeenCalledTimes(several.length);
    } finally {
      await pool.end();
      await db.$disconnect();
      await dropEveryLiveTable();
    }
  }, 120_000);

  test("a program defined on Neon's driver is one round trip, and names its guard", async () => {
    await dropEveryLiveTable();
    const db = programWriteClient(createDriver());
    const pool = new pg.Pool({ connectionString: TEST_CONNECTION_STRING });
    const neon = neonOver(pool);
    connect.mockReturnValue(neon);
    try {
      await syncLiveSchema(db);
      await seedWrites(db);
      const spend = spendProgram(
        programWriteClient(new NeonHTTPDriver({ databaseUrl: "postgres://n" }))
      );
      const inputs = { policy: 1, from: "a", to: "b" };
      expect(await spend(inputs)).toMatchObject({ balance: 35, ownerId: "p" });
      expect(neon.transaction).toHaveBeenCalledTimes(1);

      // The first statement has debited before the later guards fail.
      const refusals = [
        [{ from: "nobody" }, "account", "update"],
        [{ policy: 9 }, "policy", "findUniqueOrThrow"],
        [{ to: "nobody" }, "account", "update"],
      ] as const;
      for (const [other, model, operation] of refusals) {
        const refused = await spend({ ...inputs, ...other }).catch(
          (error) => error
        );
        expect(refused).toBeInstanceOf(NotFoundError);
        expect(refused.meta).toMatchObject({ model, operation });
      }
      expect(neon.transaction).toHaveBeenCalledTimes(1 + refusals.length);
      expect(neon.alone).not.toHaveBeenCalled();
      const rows = await db.account.findMany({ orderBy: { id: "asc" } });
      expect(rows.map(({ balance }) => balance)).toEqual([70, 35]);
    } finally {
      await pool.end();
      await db.$disconnect();
      await dropEveryLiveTable();
    }
  });
});
