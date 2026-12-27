import { UniqueConstraintError } from "@errors";
import { define } from "@src/program";
import {
  mysqlSend,
  run,
  type Send,
  type SendResult,
} from "@src/program/run-entry";
import {
  programWriteClient,
  seedWrites,
  spendProgram,
} from "@tests/fixtures/program-write/corpus";
import { syncLiveSchema } from "@tests/fixtures/sync-schema";
import { runProgramWrites } from "@tests/providers/local/program-write-cases";
import mysql, { type RowDataPacket } from "mysql2/promise";
import { describe, expect, test } from "vitest";
import {
  createMySQL2Driver,
  dropEveryLiveTable,
  TEST_CONNECTION_STRING,
} from "./mysql2-fixtures";
import { runProgramRaces } from "./program-race-cases";

describe.skipIf(!TEST_CONNECTION_STRING)("mysql2", () => {
  runProgramWrites("MySQL", {
    dialect: "mysql",
    child: "mysql",
    location: TEST_CONNECTION_STRING!,
    createDriver: createMySQL2Driver,
    drop: dropEveryLiveTable,
  });

  runProgramRaces("MySQL", {
    createDriver: createMySQL2Driver,
    open: () => {
      const pool = mysql.createPool({ uri: TEST_CONNECTION_STRING! });
      return { send: mysqlSend(pool), close: () => pool.end() };
    },
    drop: dropEveryLiveTable,
  });

  test("a compound key passed on in one statement keeps its own collation", async () => {
    await dropEveryLiveTable();
    const db = programWriteClient(createMySQL2Driver());
    const pool = mysql.createPool({ uri: TEST_CONNECTION_STRING! });
    try {
      await syncLiveSchema(db);
      // Two keys that differ in case alone are then two rows.
      await db.$executeRawUnsafe(
        "ALTER TABLE write_facts MODIFY region VARCHAR(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL, MODIFY slug VARCHAR(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL"
      );
      await seedWrites(db);
      const seeded = await db.fact.findFirstOrThrow();
      await db.fact.create({
        data: { ...seeded, region: "EU", slug: "ONE", code: "c-2" },
      });
      const said = define(
        db,
        { input: { code: "string", word: "string" } },
        ({ db, input, step }) => {
          const { region, slug, whole, big } = step(
            db.fact.findUniqueOrThrow({ where: { code: input.code } })
          );
          return db.fact.update({
            where: { region_slug: { region, slug } },
            data: { word: input.word, whole: { increment: whole }, big },
          });
        }
      );
      const plan = JSON.parse(JSON.stringify(said.plan));
      const inputs = { code: "c-2", word: "said" };
      expect(await said(inputs)).toMatchObject({ region: "EU", whole: -14 });
      expect(await run(mysqlSend(pool), plan, inputs)).toMatchObject({
        region: "EU",
        slug: "ONE",
        word: "said",
        whole: -28,
        big: seeded.big,
      });
      const other = { code: "c-1" };
      expect(await db.fact.findUnique({ where: other })).toEqual(seeded);
    } finally {
      await pool.end();
      await db.$disconnect();
      await dropEveryLiveTable();
    }
  });

  test("a hand-written send names the guard that failed, and no other failure", async () => {
    await dropEveryLiveTable();
    const db = programWriteClient(createMySQL2Driver());
    const connection = await mysql.createConnection(TEST_CONNECTION_STRING!);
    // What an application would write: it says nothing of which one failed.
    const send: Send = async (batch) => {
      await connection.beginTransaction();
      try {
        const results: SendResult[] = [];
        for (const { sql, params } of batch) {
          const [answered] = await connection.query<RowDataPacket[]>(sql, [
            ...params,
          ]);
          results.push({ rows: Array.isArray(answered) ? answered : [] });
        }
        await connection.commit();
        return results;
      } catch (error) {
        await connection.rollback();
        throw error;
      }
    };
    try {
      await syncLiveSchema(db);
      await seedWrites(db);
      const before = await db.account.findMany({ orderBy: { id: "asc" } });

      const spend = spendProgram(db).plan;
      const inputs = { policy: 1, from: "a", to: "b" };
      // The first statement has debited before the later guards fail.
      const refusals = [
        [{ from: "nobody" }, "account", "update"],
        [{ policy: 9 }, "policy", "findUniqueOrThrow"],
        [{ to: "nobody" }, "account", "update"],
      ] as const;
      for (const [other, model, operation] of refusals)
        await expect(
          run(send, spend, { ...inputs, ...other })
        ).rejects.toMatchObject({ code: "NOT_FOUND", model, operation });

      // A key that reads as the text of a failing guard, already taken.
      const taken = "__viborm_assert__0";
      const open = define(
        db,
        { input: { email: "string" } },
        ({ db, input, step }) => {
          step(db.account.update({ where: { id: "a" }, data: { balance: 1 } }));
          return db.account.create({
            data: { id: "c", ownerId: "cy", email: input.email, balance: 0 },
          });
        }
      );
      await db.account.update({ where: { id: "b" }, data: { email: taken } });
      await expect(open({ email: taken })).rejects.toBeInstanceOf(
        UniqueConstraintError
      );
      await expect(
        run(send, open.plan, { email: taken })
      ).rejects.toMatchObject({ code: "ER_DUP_ENTRY" });

      const after = await db.account.findMany({ orderBy: { id: "asc" } });
      expect(after.map(({ balance }) => balance)).toEqual(
        before.map(({ balance }) => balance)
      );
    } finally {
      await connection.end();
      await db.$disconnect();
      await dropEveryLiveTable();
    }
  });
});
