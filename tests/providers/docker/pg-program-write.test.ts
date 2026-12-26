import { PgDriver } from "@drivers/pg";
import { NotFoundError } from "@errors";
import { neonHttpSend, pgSend, run } from "@src/program/run-entry";
import {
  programWriteClient,
  RESETS,
  settleWrites,
  transferProgram,
} from "@tests/fixtures/program-write/corpus";
import { syncLiveSchema } from "@tests/fixtures/sync-schema";
import { runProgramWrites } from "@tests/providers/local/program-write-cases";
import pg from "pg";
import { describe, expect, test, vi } from "vitest";
import { dropEveryLiveTable, TEST_CONNECTION_STRING } from "./pg-fixtures";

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
  const query = (text: string, values: unknown[], options: { types: any }) => {
    const asked: NeonQuery = { text, values, types: options.types };
    return {
      ...asked,
      // Neon's query is a thenable, sent when it is awaited.
      then: (held: () => void, refused: () => void) =>
        pool.query(asked as pg.QueryConfig).then(held, refused),
    };
  };
  return { query, transaction };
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

  test("two transfers of one balance at once: one of them is refused", async () => {
    await dropEveryLiveTable();
    const db = programWriteClient(createDriver());
    const pool = new pg.Pool({ connectionString: TEST_CONNECTION_STRING });
    try {
      await syncLiveSchema(db);
      const transfer = transferProgram(db);
      const plan = JSON.parse(JSON.stringify(transfer.compile()));
      const inputs = { from: "a", to: "b", amount: 80 };
      const ways: [() => Promise<unknown>, object][] = [
        [() => transfer(inputs), { constructor: NotFoundError }],
        [() => run(pgSend(pool), plan, inputs), { code: "NOT_FOUND" }],
      ];
      for (const [call, refusal] of ways)
        for (let round = 0; round < 5; round++) {
          await db.account.deleteMany();
          await db.account.createMany({
            data: [
              { id: "a", ownerId: "ada", email: "a", balance: 100 },
              { id: "b", ownerId: "bob", email: "b", balance: 0 },
            ],
          });
          const settled = await Promise.allSettled([call(), call()]);
          const refused = settled.filter(({ status }) => status === "rejected");
          expect(refused).toMatchObject([{ reason: refusal }]);
          const rows = await db.account.findMany({ orderBy: { id: "asc" } });
          expect(rows.map(({ balance }) => balance)).toEqual([20, 80]);
        }
      expect(await db.transfer.count()).toBe(10);
    } finally {
      await pool.end();
      await db.$disconnect();
      await dropEveryLiveTable();
    }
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
});
