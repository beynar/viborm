import { SQLiteAdapter } from "@adapters/databases/sqlite/sqlite-adapter";
import { createClient } from "@client/client";
import { SQLite3Driver } from "@drivers/sqlite3";
import { UniqueConstraintError } from "@errors";
import { call, extension, target } from "@extensions";
import { s } from "@schema";
import { sql } from "@sql";
import { describe, expect, test } from "vitest";

describe("upstream ORM audit — SQLite3 live regressions (F-07, F-08, F-13, F-17, F-24)", () => {
  test("F-07: distinct + include wraps deduplication before evaluating include subqueries", async () => {
    const author = s.model({
      id: s.int().id(),
      name: s.string(),
      posts: s.toMany(() => post),
    });
    const post = s.model({
      id: s.int().id(),
      category: s.string(),
      authorId: s.int(),
      author: s
        .toOne(() => author)
        .fields("authorId")
        .references("id"),
    });

    const sqlite = new SQLite3Driver({ dataDir: ":memory:" });
    try {
      await sqlite._executeRaw(
        'CREATE TABLE "author" ("id" INTEGER PRIMARY KEY, "name" TEXT NOT NULL)'
      );
      await sqlite._executeRaw(
        'CREATE TABLE "post" ("id" INTEGER PRIMARY KEY, "category" TEXT NOT NULL, "authorId" INTEGER NOT NULL)'
      );
      await sqlite._executeRaw(
        "INSERT INTO \"author\" VALUES (1, 'Alice'), (2, 'Bob')"
      );
      await sqlite._executeRaw(
        "INSERT INTO \"post\" VALUES (1, 'news', 1), (2, 'news', 2), (3, 'tech', 2)"
      );

      const seenSql: string[] = [];
      const origExecute = sqlite._execute.bind(sqlite);
      sqlite._execute = (async (query, ctx) => {
        seenSql.push(query.toStatement());
        return origExecute(query, ctx);
      }) as typeof sqlite._execute;

      const db = createClient({ schema: { author, post }, driver: sqlite });
      const rows = await db.post.findMany({
        distinct: ["category"],
        orderBy: { id: "asc" },
        include: { author: true },
      });
      expect(rows).toEqual([
        {
          id: 1,
          category: "news",
          authorId: 1,
          author: { id: 1, name: "Alice" },
        },
        {
          id: 3,
          category: "tech",
          authorId: 2,
          author: { id: 2, name: "Bob" },
        },
      ]);

      const compiledSql = seenSql[0]!;
      const distinctPos = compiledSql.indexOf("_distinct_subquery");
      const authorTablePos = compiledSql.indexOf('"author"');
      expect(distinctPos).toBeGreaterThan(-1);
      expect(authorTablePos).toBeGreaterThan(-1);
      expect(authorTablePos).toBeLessThan(distinctPos);
    } finally {
      await sqlite.disconnect();
    }
  });

  test("F-08: nested write invalidating parent where filter succeeds on holds:false batch drivers", async () => {
    const sqlite = new SQLite3Driver({ dataDir: ":memory:" });
    Object.defineProperty(sqlite, "supportsTransactions", { value: false });
    Object.defineProperty(sqlite, "supportsBatch", { value: true });
    sqlite._executeBatch = (async (queries) => {
      const results: Awaited<ReturnType<typeof sqlite._executeRaw>>[] = [];
      for (const q of queries) {
        results.push(await sqlite._executeRaw(q.sql, q.params));
      }
      return results;
    }) as typeof sqlite._executeBatch;

    try {
      await sqlite._executeRaw(
        'CREATE TABLE "emp" ("id" INTEGER PRIMARY KEY, "name" TEXT NOT NULL, "managerId" INTEGER)'
      );
      await sqlite._executeRaw(
        "INSERT INTO \"emp\" VALUES (41, 'Alice', NULL)"
      );
      const emp = s.model({
        id: s.int().id(),
        name: s.string(),
        managerId: s.int().nullable(),
        manager: s
          .toOne(() => emp)
          .fields("managerId")
          .references("id"),
        reports: s.toMany(() => emp),
      });
      const db = createClient({ schema: { emp }, driver: sqlite });
      const updated = await db.emp.update({
        where: { id: 41, reports: { every: { id: { lt: 100 } } } },
        data: {
          name: "Alice Updated",
          reports: { create: { id: 200, name: "New Report" } },
        },
      });
      expect(updated.name).toBe("Alice Updated");
    } finally {
      await sqlite.disconnect();
    }
  });

  test("F-13 live SQLite: executes chunked json_object (65 keys) and json_array (125 items)", async () => {
    const adapter = new SQLiteAdapter();
    const driver = new SQLite3Driver({ dataDir: ":memory:" });
    try {
      const pairs: [string, ReturnType<typeof sql>][] = Array.from(
        { length: 65 },
        (_, i) => [`k${i}`, sql`${i}`]
      );
      const items = Array.from({ length: 125 }, (_, i) => sql`${i}`);
      const objRes = await driver._execute<{ v: string }>(
        sql`SELECT ${adapter.json.object(pairs)} AS v`
      );
      const parsedObj = JSON.parse(objRes.rows[0]!.v);
      expect(Object.keys(parsedObj)).toHaveLength(65);
      expect(parsedObj.k64).toBe(64);

      const arrRes = await driver._execute<{ v: string }>(
        sql`SELECT ${adapter.json.array(items)} AS v`
      );
      const parsedArr = JSON.parse(arrRes.rows[0]!.v);
      expect(parsedArr).toHaveLength(125);
      expect(parsedArr[124]).toBe(124);
    } finally {
      await driver.disconnect();
    }
  });

  test("F-17: $transaction([...]) attaches meta.statementIndex on both plain and extension-slotted paths", async () => {
    const driver = new SQLite3Driver({ dataDir: ":memory:" });
    try {
      await driver._executeRaw(
        'CREATE TABLE "item" ("id" INTEGER PRIMARY KEY, "code" TEXT UNIQUE NOT NULL)'
      );
      const item = s.model({
        id: s.int().id(),
        code: s.string().unique(),
      });
      const plainDb = createClient({ schema: { item }, driver });
      const extendedDb = plainDb.$extends(
        extension(
          "noop-observer",
          call(() => undefined, target("item", "create"))
        )
      );
      for (const db of [plainDb, extendedDb]) {
        try {
          await db.$transaction([
            db.item.create({ data: { id: 1, code: "dup" } }),
            db.item.create({ data: { id: 2, code: "dup" } }),
            db.item.create({ data: { id: 3, code: "ok" } }),
          ]);
          expect.unreachable("should have failed on duplicate code");
        } catch (error) {
          expect(error).toBeInstanceOf(UniqueConstraintError);
          expect((error as UniqueConstraintError).meta.statementIndex).toBe(1);
        }
      }
    } finally {
      await driver.disconnect();
    }
  });

  test("F-24: createMany chunks point columns under strict maxBindParametersPerStatement (verifying statement count & per-statement binds)", async () => {
    const driver = new SQLite3Driver({ dataDir: ":memory:" });
    Object.defineProperty(driver, "maxBindParametersPerStatement", {
      value: 20,
      configurable: true,
    });
    try {
      await driver._executeRaw(
        'CREATE TABLE "place" ("id" INTEGER PRIMARY KEY, "loc" TEXT NOT NULL)'
      );
      const place = s.model({
        id: s.int().id(),
        loc: s.point(),
      });
      const insertParamCounts: number[] = [];
      const driverWithExec = driver as unknown as {
        execute: (
          client: unknown,
          stmt: string,
          params: unknown[],
          ctx: unknown
        ) => Promise<unknown>;
      };
      const origExecute = driverWithExec.execute.bind(driver);
      driverWithExec.execute = async (client, stmt, params, ctx) => {
        if (stmt.includes('INSERT INTO "place"')) {
          insertParamCounts.push(params.length);
        }
        return origExecute(client, stmt, params, ctx);
      };

      const db = createClient({ schema: { place }, driver });
      const rows = Array.from({ length: 10 }, (_, i) => ({
        id: i + 1,
        loc: { latitude: 48.85 + i * 0.01, longitude: 2.35 },
      }));
      const res = await db.place.createMany({ data: rows });
      expect(res.count).toBe(10);
      // Each SQLite row binds 1 (id) + 4 (point) = 5 params -> at most 4 rows (20 binds) per chunk -> 3 statements!
      expect(insertParamCounts).toEqual([20, 20, 10]);
      expect(Math.max(...insertParamCounts)).toBeLessThanOrEqual(20);
    } finally {
      await driver.disconnect();
    }
  });
});
