import { define, input } from "@src/program";
import { mysqlSend, run } from "@src/program/run-entry";
import {
  programWriteClient,
  seedWrites,
} from "@tests/fixtures/program-write/corpus";
import { syncLiveSchema } from "@tests/fixtures/sync-schema";
import { runProgramWrites } from "@tests/providers/local/program-write-cases";
import mysql from "mysql2/promise";
import { describe, expect, test } from "vitest";
import {
  createMySQL2Driver,
  dropEveryLiveTable,
  TEST_CONNECTION_STRING,
} from "./mysql2-fixtures";

describe.skipIf(!TEST_CONNECTION_STRING)("mysql2", () => {
  runProgramWrites("MySQL", {
    dialect: "mysql",
    child: "mysql",
    location: TEST_CONNECTION_STRING!,
    createDriver: createMySQL2Driver,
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
        { code: input.string(), word: input.string() },
        ({ code, word }, step) => {
          const { region, slug, whole, big } = step(
            db.fact.findUniqueOrThrow({ where: { code } })
          );
          return db.fact.update({
            where: { region_slug: { region, slug } },
            data: { word, whole: { increment: whole }, big },
          });
        }
      );
      const plan = JSON.parse(JSON.stringify(said.compile()));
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
});
