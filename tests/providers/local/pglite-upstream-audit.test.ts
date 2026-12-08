import { createClient } from "@client/client";
import {
  createClient as createPGliteClient,
  PGliteDriver,
} from "@drivers/pglite";
import { vibormTypes } from "@drivers/postgres";
import { createMigrationClient } from "@migrations";
import { getMigrationDriver } from "@migrations/drivers";
import {
  ADOPTION_HAZARDS_QUERY,
  pgAdoptionHazards,
} from "@migrations/drivers/postgres/runtime";
import { pushV1 as push } from "@migrations/push-v1";
import { MemoryEstateStorage } from "@migrations/storage/memory";
import { PG, s } from "@schema";
import {
  closeTestPGlite,
  openTestPGlite,
} from "@tests/fixtures/pglite-lifecycle";
import { describe, expect, test } from "vitest";

const PG_ARRAY_DEFAULT_RE = /^ARRAY\[.*\]/i;
const COMMIT_RE = /^COMMIT\b/i;

describe("upstream ORM audit — PGlite live regressions (F-01, F-04, F-05, F-07, F-09, F-12, F-21..F-23, F-34, F-35)", () => {
  test("F-01 live PGlite: push adds UNIQUE to existing parent and creates child FK referencing it", async () => {
    const driver = new PGliteDriver({ dataDir: "memory://" });
    try {
      const parentV1 = s.model({
        id: s.int().id(),
        tenantId: s.int(),
      });
      const clientV1 = createClient({ schema: { parent: parentV1 }, driver });
      await push(clientV1);

      const parentV2 = s
        .model({
          id: s.int().id(),
          tenantId: s.int(),
          children: s.toMany(() => child),
        })
        .unique(["tenantId", "id"]);
      const child = s.model({
        id: s.int().id(),
        tenantId: s.int(),
        parentId: s.int(),
        parent: s
          .toOne(() => parentV2)
          .fields("tenantId", "parentId")
          .references("tenantId", "id"),
      });
      const clientV2 = createClient({
        schema: { child, parent: parentV2 },
        driver,
      });
      const result = await push(clientV2);
      expect(result.operations.length).toBeGreaterThan(0);
    } finally {
      await driver.disconnect();
    }
  });

  test("F-04 live PGlite: push alters column type referenced by a generated column and preserves its index", async () => {
    const driver = new PGliteDriver({ dataDir: "memory://" });
    try {
      const m1b = s
        .model({
          id: s.int().id(),
          c: s.int(),
          g: s.bigInt().generated("c * 2"),
        })
        .index(["g"]);
      const client1b = createClient({ schema: { calc: m1b }, driver });
      await push(client1b);
      await driver._executeRaw('INSERT INTO "calc" ("id", "c") VALUES (1, 21)');

      const m2 = s
        .model({
          id: s.int().id(),
          c: s.bigInt(),
          g: s.bigInt().generated("c * 2"),
        })
        .index(["g"]);
      const client2 = createClient({ schema: { calc: m2 }, driver });
      const preview = await push(client2, { dryRun: true });
      const res = await push(
        client2,
        preview.consent ? { consent: preview.consent } : undefined
      );
      expect(res.operations.length).toBeGreaterThan(0);

      const rows = await driver._executeRaw<{ g: string }>(
        'SELECT "g"::text AS g FROM "calc" WHERE "id" = 1'
      );
      expect(rows.rows).toEqual([{ g: "42" }]);
      const boundPg = getMigrationDriver(driver);
      const snap = await boundPg.introspect((q, p) => driver._executeRaw(q, p));
      const calcTable = snap.tables.find((t) => t.name === "calc");
      expect(calcTable?.indexes.some((i) => i.columns.includes("g"))).toBe(
        true
      );
    } finally {
      await driver.disconnect();
    }
  });

  test("F-05 & F-22 live PGlite: EXCLUDE constraint index is ignored by push and flagged with INCLUDE keys in adoption hazards", async () => {
    const driver = new PGliteDriver({ dataDir: "memory://" });
    try {
      await driver._executeRaw(`
        CREATE TABLE "booking" (
          "id" integer PRIMARY KEY,
          "room" integer NOT NULL,
          "code" text NOT NULL,
          "note" text NOT NULL,
          CONSTRAINT "booking_room_excl" EXCLUDE USING btree ("room" WITH =),
          CONSTRAINT "booking_code_inc" UNIQUE ("code") INCLUDE ("note")
        )
      `);

      const boundPg = getMigrationDriver(driver);
      const snap = await boundPg.introspect((q, p) => driver._executeRaw(q, p));
      const booking = snap.tables.find((t) => t.name === "booking");
      expect(booking?.indexes.map((i) => i.name)).not.toContain(
        "booking_room_excl"
      );

      expect(ADOPTION_HAZARDS_QUERY).toContain("k.contype='x'");
      const hazards = await pgAdoptionHazards(
        boundPg,
        ["booking"],
        (query, params) => driver._executeRaw(query, params)
      );
      expect(hazards.map((h) => h.feature)).toContain("EXCLUDE constraints");
      expect(hazards.map((h) => h.feature)).toContain(
        "INCLUDE columns on keys"
      );
    } finally {
      await driver.disconnect();
    }
  });

  test("F-09 live PGlite: TIMETZ converts UTC offset on read and appends +00 on write", async () => {
    const driver = new PGliteDriver({ dataDir: "memory://" });
    try {
      await driver._executeRaw(`SET TIME ZONE 'Asia/Tokyo'`);
      await driver._executeRaw(`
        CREATE TABLE "schedule" (
          "id" integer PRIMARY KEY,
          "at_tz" timetz NOT NULL,
          "at_plain" time NOT NULL
        )
      `);
      const schedule = s.model({
        id: s.int().id(),
        at_tz: s.time(PG.DATETIME.TIMETZ()),
        at_plain: s.time(),
      });
      const db = createClient({ schema: { schedule }, driver });
      await db.schedule.create({
        data: { id: 1, at_tz: "10:30:00.123", at_plain: "10:30:00" },
      });

      const raw = await driver._executeRaw<{ tz: string }>(
        'SELECT "at_tz"::text AS tz FROM "schedule" WHERE "id" = 1'
      );
      expect(raw.rows[0]?.tz).toBe("10:30:00.123+00");

      await driver._executeRaw(
        `INSERT INTO "schedule" VALUES (2, '10:30:00+05:30', '10:30:00'), (3, '01:00:00+05:30', '01:00:00')`
      );
      const read = await db.schedule.findMany({ orderBy: { id: "asc" } });
      expect(read).toEqual([
        { id: 1, at_tz: "10:30:00.123", at_plain: "10:30:00" },
        { id: 2, at_tz: "05:00:00", at_plain: "10:30:00" },
        { id: 3, at_tz: "19:30:00", at_plain: "01:00:00" },
      ]);
    } finally {
      await driver.disconnect();
    }
  });

  test("F-12 live PGlite: unowned nextval(shared_seq) is NOT misclassified as autoIncrement SERIAL", async () => {
    const driver = new PGliteDriver({ dataDir: "memory://" });
    try {
      await driver._executeRaw(`CREATE SEQUENCE "shared_seq"`);
      await driver._executeRaw(`
        CREATE TABLE "docs" (
          "id" integer GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
          "owned_serial" serial NOT NULL,
          "ticket" integer NOT NULL DEFAULT nextval('shared_seq'::regclass)
        )
      `);
      const boundPg = getMigrationDriver(driver);
      const snap = await boundPg.introspect((q, p) => driver._executeRaw(q, p));
      const docs = snap.tables.find((t) => t.name === "docs")!;
      expect(docs.columns.find((c) => c.name === "id")?.autoIncrement).toBe(
        true
      );
      expect(
        docs.columns.find((c) => c.name === "owned_serial")?.autoIncrement
      ).toBe(true);
      const ticket = docs.columns.find((c) => c.name === "ticket")!;
      expect(ticket.autoIncrement).toBe(false);
      expect(ticket.default).toContain("shared_seq");
    } finally {
      await driver.disconnect();
    }
  });

  test("F-21 live PGlite: ARRAY[]::varchar[] default canonicalizes to '{}' without drift", async () => {
    const driver = new PGliteDriver({ dataDir: "memory://" });
    try {
      await driver._executeRaw(`
        CREATE TABLE "tagged" (
          "id" integer PRIMARY KEY,
          "tags" text[] NOT NULL DEFAULT ARRAY[]::text[],
          "preset" text[] NOT NULL DEFAULT ARRAY['a']::text[]
        )
      `);
      const boundPg = getMigrationDriver(driver);
      const snap = await boundPg.introspect((q, p) => driver._executeRaw(q, p));
      const tagged = snap.tables.find((t) => t.name === "tagged")!;
      expect(tagged.columns.find((c) => c.name === "tags")?.default).toBe(
        "'{}'"
      );
      expect(tagged.columns.find((c) => c.name === "preset")?.default).toMatch(
        PG_ARRAY_DEFAULT_RE
      );
    } finally {
      await driver.disconnect();
    }
  });

  test("F-07 live PGlite: distinct + include wraps DISTINCT ON deduplication before evaluating include joins", async () => {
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
    const driver = new PGliteDriver({ dataDir: "memory://" });
    try {
      const db = createClient({ schema: { author, post }, driver });
      await push(db);
      await db.author.createMany({
        data: [
          { id: 1, name: "Alice" },
          { id: 2, name: "Bob" },
        ],
      });
      await db.post.createMany({
        data: [
          { id: 1, category: "news", authorId: 1 },
          { id: 2, category: "news", authorId: 2 },
          { id: 3, category: "tech", authorId: 2 },
        ],
      });
      const seenSql: string[] = [];
      const origExecute = driver._execute.bind(driver);
      driver._execute = (async (query, ctx) => {
        seenSql.push(query.toStatement());
        return origExecute(query, ctx);
      }) as typeof driver._execute;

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
      expect(seenSql[0]).toContain("_distinct_subquery");
      expect(seenSql[0]).toContain("FROM (SELECT");
      expect(seenSql[0]!.indexOf("_distinct_subquery")).toBeLessThan(
        seenSql[0]!.indexOf("LEFT JOIN LATERAL")
      );

      const distinctNoOrderRows = await db.post.findMany({
        distinct: ["category"],
        include: { author: true },
      });
      expect(distinctNoOrderRows).toHaveLength(2);
      expect(seenSql[1]).toContain("FROM (SELECT");
      expect(
        seenSql[1]!.includes("DISTINCT ON") ||
          seenSql[1]!.includes("_distinct_subquery")
      ).toBe(true);
      expect(seenSql[1]!.indexOf("LEFT JOIN LATERAL")).toBeGreaterThan(
        seenSql[1]!.indexOf("FROM (SELECT")
      );
    } finally {
      await driver.disconnect();
    }
  });

  test("F-23 live PGlite: initial applyV1 keeps control-table bootstrap inside the locked transaction without an intermediate COMMIT", async () => {
    const user = s.model({
      id: s.int().id(),
      email: s.string(),
    });
    const storage = new MemoryEstateStorage();
    const database = openTestPGlite();
    const sent: string[] = [];
    const proxy = new Proxy(database, {
      get(target, property) {
        const value = Reflect.get(target, property, target);
        if (typeof value !== "function") return value;
        if (property !== "query" && property !== "exec") {
          return value.bind(target);
        }
        return (text: string, ...rest: unknown[]) => {
          sent.push(text.trim());
          return value.call(target, text, ...rest);
        };
      },
    });
    try {
      const client = createPGliteClient({ client: proxy, schema: { user } });
      const migrations = createMigrationClient(client, {
        storage,
        tables: ["user"],
      });
      await migrations.generate({ name: "init" });
      sent.length = 0;

      await migrations.apply();

      // Control tables and user table commit together in ONE COMMIT (no lock-free gap).
      const commits = sent.filter((stmt) => COMMIT_RE.test(stmt));
      expect(commits).toHaveLength(1);
      const createTableIdx = sent.findIndex((stmt) =>
        stmt.includes('CREATE TABLE "public"."user"')
      );
      const commitIdx = sent.findIndex((stmt) => COMMIT_RE.test(stmt));
      expect(createTableIdx).toBeGreaterThan(-1);
      expect(commitIdx).toBeGreaterThan(createTableIdx);

      // Re-applying sees the committed marker as a clean no-op.
      const second = await migrations.apply();
      expect(second.outcome).toBe("noop");
      expect(second.path).toEqual([]);
    } finally {
      await closeTestPGlite(database);
    }
  });

  test("F-34 & F-35 live PGlite: serialized extended-year (>= 10000) and BC timestamps are accepted by PostgreSQL", async () => {
    const serialize = vibormTypes.timestamp!.serialize!;
    const driver = new PGliteDriver({ dataDir: "memory://" });
    try {
      const extText = serialize(new Date("+010000-01-01T00:00:00.000Z"));
      const bcText = serialize(new Date("0000-06-15T12:00:00.000Z"));
      const res = await driver._executeRaw<{ ext: string; bc: string }>(
        "SELECT $1::timestamptz::text AS ext, $2::timestamptz::text AS bc",
        [extText, bcText]
      );
      expect(res.rows[0]?.ext).toContain("10000-01-01");
      expect(res.rows[0]?.bc).toContain("0001-06-15");
      expect(res.rows[0]?.bc).toContain("BC");
    } finally {
      await driver.disconnect();
    }
  });
});
