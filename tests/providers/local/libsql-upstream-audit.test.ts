import { createClient } from "@client/client";
import { LibSQLDriver } from "@drivers/libsql";
import { VibORMErrorCode } from "@errors";
import { s } from "@schema";
import { sql } from "@sql";
import { describe, expect, test } from "vitest";

describe("upstream ORM audit — LibSQL live regressions (F-27, F-32)", () => {
  test("F-27 & F-32: LibSQLDriver normalizes safe raw integers and throws QueryError(INVALID_INPUT) on NUL bytes", async () => {
    const driver = new LibSQLDriver({ databaseUrl: ":memory:" });
    try {
      const db = createClient({
        schema: { t: s.model({ id: s.int().id() }) },
        driver,
      });
      const rows = await db.$queryRaw<{ n: number; big: bigint }>(
        sql`SELECT 42 AS n, 9007199254740993 AS big`
      );
      expect(rows).toEqual([{ n: 42, big: 9007199254740993n }]);
      expect(typeof rows[0]!.n).toBe("number");

      const unsafeRows = await db.$queryRawUnsafe<{ n: number }>(
        "SELECT 7 AS n"
      );
      expect(unsafeRows).toEqual([{ n: 7 }]);

      await expect(
        db.$queryRaw(sql`SELECT ${"bad\0nul"} AS s`)
      ).rejects.toMatchObject({
        code: VibORMErrorCode.INVALID_INPUT,
      });
    } finally {
      await driver.disconnect();
    }
  });
});
