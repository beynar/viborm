import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClickHouseAdapter } from "@adapters/databases/clickhouse/clickhouse-adapter";
import { defaultOmit } from "@client/exports";
import { ClickHouseDriver, createClient } from "@drivers/clickhouse";
import {
  UnsupportedOperationError,
  ValidationError,
  VibORMErrorCode,
} from "@errors";
import { introspectSchema } from "@migrations/introspect";
import { s } from "@schema";
import { parseSchema } from "@schema/json";
import { sql } from "@sql";
import { permissions } from "@src/permissions";
import { softDelete } from "@src/soft-delete";
import {
  polymorphicRelationSchema,
  unnamedArmSelections,
} from "@tests/contracts/drivers/behaviors/polymorphic-relation-schema";
import { v } from "@validation";
import { Decimal } from "@validation/primitives/decimal-value";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const url = process.env.CLICKHOUSE_TEST_URL ?? "http://127.0.0.1:8123";
const database = `viborm_${crypto.randomUUID().replaceAll("-", "")}`;
const username = `${database}_reader`;
const options = { url, database, username: "default", password: "localtest" };
async function admin(sql: string) {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "X-ClickHouse-Key": options.password,
      "X-ClickHouse-User": "default",
    },
    body: sql,
  });
  const body = await response.text();
  if (!response.ok || body.includes("DB::Exception")) throw new Error(body);
  return body;
}
const author = s.model({ id: s.int().id(), posts: s.toMany(() => post) });
const post = s.model({
  id: s.int().id(),
  authorId: s.int(),
  author: s
    .toOne(() => author)
    .fields("authorId")
    .references("id"),
  title: s.string(),
  note: s.string().nullable(),
  tags: s.string().array(),
  amount: s.decimal({ precision: 20, scale: 2 }),
  views: s.bigInt(),
  active: s.boolean(),
  deletedAt: s.dateTime().nullable(),
});
const schema = { author, post };
describe.skipIf(!process.env.CLICKHOUSE_TEST_URL)(
  "ClickHouse over HTTP",
  () => {
    const requests: string[] = [];
    const send = async (input: string, init: RequestInit) => {
      if (init.body instanceof FormData)
        requests.push(String(init.body.get("query")));
      return fetch(input, init);
    };
    const db = createClient({ ...options, schema, fetch: send });
    beforeAll(async () => {
      await admin(`CREATE DATABASE ${database}`);
      await admin(`CREATE TABLE ${database}.author(id Int32) ENGINE=Memory`);
      await admin(
        `CREATE TABLE ${database}.post(id Int32,authorId Int32,title String,note Nullable(String),tags Array(String),amount Decimal(20,2),views Int64,active Bool,deletedAt Nullable(DateTime64(3,'UTC'))) ENGINE=MergeTree ORDER BY id`
      );
      await admin(
        `CREATE VIEW ${database}.titles AS SELECT id,title FROM ${database}.post`
      );
      await admin(
        `CREATE MATERIALIZED VIEW ${database}.stored ENGINE=MergeTree ORDER BY id AS SELECT id,title FROM ${database}.post`
      );
      await admin(`INSERT INTO ${database}.author VALUES (1),(2)`);
      await admin(
        `INSERT INTO ${database}.post VALUES (1,1,'Alpha',NULL,['one','two'],1.24,9223372036854775807,true,NULL),(2,1,'BETA','b',[],1.25,9223372036854775807,false,NULL),(3,2,'other','a',['two'],1.26,1,true,'2020-01-01 01:02:03.123')`
      );
      await admin(
        `CREATE USER ${username} IDENTIFIED BY 'test' SETTINGS readonly=1, session_timezone='UTC',date_time_output_format='iso',max_execution_time=30,output_format_json_quote_64bit_integers=1,output_format_json_quote_decimals=1,output_format_json_quote_denormals=1`
      );
      await admin(`GRANT SELECT ON ${database}.* TO ${username}`);
    });
    afterAll(async () => {
      try {
        await admin(`DROP USER IF EXISTS ${username}`);
      } finally {
        await admin(`DROP DATABASE IF EXISTS ${database} SYNC`);
      }
    });
    it("reads native multipart parameters on a SELECT-only readonly=1 account", async () => {
      const reader = createClient({
        ...options,
        username,
        password: "test",
        schema,
      });
      const text = "a\n\r\t'\\\0z";
      const at = new Date("2024-01-02T03:04:05.123Z");
      expect(
        await reader.$queryRaw`SELECT ${text} AS t, ${[text, "two"]} AS a, ${at} AS dt, ${-9223372036854775808n} AS i, ${18446744073709551615n} AS u, ${1.25} AS f, ${true} AS b, toDate(${"2020-01-01"}) AS d, toUUID(${"00000000-0000-0000-0000-000000000001"}) AS uid`
      ).toEqual([
        {
          t: text,
          a: [text, "two"],
          dt: at.toISOString(),
          i: -9223372036854775808n,
          u: 18446744073709551615n,
          f: 1.25,
          b: true,
          d: "2020-01-01",
          uid: "00000000-0000-0000-0000-000000000001",
        },
      ]);
      expect(await reader.post.count()).toBe(3);
      await expect(reader.$queryRaw`TRUNCATE TABLE post`).rejects.toThrow();
    });
    it("filters and pages rows", async () => {
      expect(
        await db.post.findUnique({ where: { id: 2 }, select: { title: true } })
      ).toEqual({ title: "BETA" });
      expect(
        await db.post.findFirst({
          orderBy: { id: "desc" },
          select: { id: true },
        })
      ).toEqual({ id: 3 });
      const rows = await db.post.findMany({
        where: {
          id: { gte: 1, lt: 4 },
          OR: [
            { title: { contains: "ALP", mode: "insensitive" } },
            { tags: { isEmpty: true } },
          ],
        },
        orderBy: { note: { sort: "asc", nulls: "first" } },
        take: 2,
      });
      expect(rows.map((r) => r.id)).toEqual([1, 2]);
      expect(rows[0]).toMatchObject({
        views: 9223372036854775807n,
        active: true,
        tags: ["one", "two"],
      });
      expect(
        await db.post.count({
          where: { tags: { has: "one" }, amount: { gt: "1.23" } },
        })
      ).toBe(1);
      expect(
        await db.post.count({ where: { tags: { hasEvery: ["one", "two"] } } })
      ).toBe(1);
      expect(
        await db.post.count({ where: { tags: { hasSome: ["two"] } } })
      ).toBe(2);
      expect(
        await db.post.exist({
          where: { title: { startsWith: "Al", endsWith: "ha" } },
        })
      ).toBe(true);
      expect(
        await db.post.findMany({
          distinct: ["authorId"],
          orderBy: { id: "asc" },
          select: { id: true },
          skip: 1,
          take: 1,
        })
      ).toEqual([{ id: 3 }]);
    });
    it("widens integer sums and rounds exact decimal ties to even", async () => {
      const result = await db.post.aggregate({
        where: { id: { lte: 2 } },
        _sum: { views: true, amount: true },
        _avg: { amount: true, id: true },
        _min: { id: true },
        _max: { id: true },
      });
      expect(result._sum.views).toBe(18446744073709551614n);
      expect(String(result._sum.amount)).toBe("2.49");
      expect(String(result._avg.amount)).toBe("1.24");
      expect(result._avg.id).toBe(1.5);
      expect(result._min.id).toBe(1);
      expect(result._max.id).toBe(2);
      expect(
        String(
          (
            await db.post.aggregate({
              where: { id: { gte: 2 } },
              _avg: { amount: true },
            })
          )._avg.amount
        )
      ).toBe("1.26");
      expect(
        await db.post.groupBy({
          by: ["authorId"],
          _count: true,
          having: { id: { _count: { gt: 1 } } },
        })
      ).toEqual([{ authorId: 1, _count: 2 }]);
    });
    it("retains extension domains and refuses relational shapes before HTTP", async () => {
      const scoped = db
        .$extends(softDelete({ models: { post: { deletedAt: "deletedAt" } } }))
        .$extends(
          permissions({
            actor: v.object({ id: v.number() }),
            models: {
              post: { read: { authorId: { actor: "id" } } },
              author: { read: true },
            },
          })
        )
        .$as({ id: 1 });
      expect(await scoped.post.count()).toBe(2);
      expect(
        await scoped.post.findMany({
          select: { id: true, $access: true },
          orderBy: { id: "asc" },
        })
      ).toMatchObject([
        { id: 1, $access: { read: true } },
        { id: 2, $access: { read: true } },
      ]);
      const start = requests.length;
      for (const pending of [
        scoped.author.findMany({ include: { posts: true } }),
        db.author.findMany({ select: { _count: true } }),
        db.author.findMany({
          select: { _aggregate: { posts: { _sum: { views: true } } } },
        }),
        db.author.findMany({ orderBy: { posts: { _sum: { views: "asc" } } } }),
        db.post.findMany({ cursor: { id: 1 }, orderBy: { id: "asc" } }),
        db.author.findMany({ orderBy: { posts: { _count: "desc" } } }),
        db.post.findMany({ orderBy: { author: { id: "asc" } } }),
        db.author.findMany({ where: { posts: { some: { active: true } } } }),
        db.author.findMany({ where: { posts: { none: { active: true } } } }),
        db.author.findMany({ where: { posts: { every: { active: true } } } }),
        db.post.findMany({ where: { author: { is: { id: 1 } } } }),
        db.post.findMany({ where: { author: { isNot: { id: 1 } } } }),
      ])
        await expect(pending).rejects.toBeInstanceOf(UnsupportedOperationError);
      await expect(db.post.deleteMany({})).rejects.toThrow();
      await expect(db.$executeRaw`DELETE FROM post`).rejects.toThrow();
      await expect(db.$transaction(async () => 1)).rejects.toThrow();
      expect(requests).toHaveLength(start);
    });
    it("reads ordinary tables and both kinds of views without inventing identities", async () => {
      const { document } = await introspectSchema({
        driver: new ClickHouseDriver(options),
      });
      expect(
        Object.keys(document.models).some((name) => name.startsWith(".inner"))
      ).toBe(false);
      for (const name of ["author", "post", "stored", "titles"]) {
        const model = document.models[name];
        expect(model?.readOnly).toBe(true);
        expect(model?.fields.id).toEqual({ type: "int" });
      }
      const client = createClient({
        ...options,
        schema: parseSchema(document, { validate: true }),
      });
      expect(await client.post!.count()).toBe(3);
      expect(await client.titles!.count()).toBe(3);
      expect(await client.stored!.findMany()).toHaveLength(3);
    });

    it("limits both catalog reads to the requested tables", async () => {
      const driver = new ClickHouseDriver({
        ...options,
        settings: { max_result_rows: 1 },
      });
      await expect(introspectSchema({ driver })).rejects.toThrow(
        "resource limit"
      );
      const { document } = await introspectSchema({
        driver,
        tables: ["author"],
      });
      expect(Object.keys(document.models)).toEqual(["author"]);
      expect(document.models.author?.fields).toEqual({ id: { type: "int" } });
    });

    it("matches UUID and nullable UUID text while keeping native equality and membership", async () => {
      const uid = "abcdef01-2345-6789-abcd-012345abcdef";
      await admin(
        `CREATE TABLE ${database}.ids (uid UUID, optional Nullable(UUID)) ENGINE=Memory`
      );
      await admin(
        `INSERT INTO ${database}.ids VALUES ('${uid}', '${uid}'), ('00000000-0000-0000-0000-000000000000', NULL)`
      );
      const ids = s
        .model({ uid: s.string(), optional: s.string().nullable() })
        .readOnly();
      const client = createClient({ ...options, schema: { ids } });
      const { operators } = new ClickHouseAdapter(database);
      for (const name of ["uid", "optional"]) {
        expect(
          await client.ids.count({
            where: {
              [name]: {
                startsWith: "abc",
                contains: "-abcd-",
                endsWith: "def",
              },
            },
          })
        ).toBe(1);
        expect(
          await client.ids.count({
            where: {
              [name]: {
                startsWith: "ABC",
                contains: "-ABCD-",
                endsWith: "DEF",
                mode: "insensitive",
                equals: uid.toUpperCase(),
              },
            },
          })
        ).toBe(1);
        expect(
          await client.ids.count({
            where: { [name]: { equals: uid, in: [uid] } },
          })
        ).toBe(1);
        const column = sql.raw(name);
        for (const pattern of ["^abc", "(?i)^ABC"])
          expect(
            await client.$queryRaw`SELECT uid FROM ids WHERE ${operators.regexpContains(column, sql`${pattern}`)}`
          ).toEqual([{ uid }]);
      }
    });

    it("matches Float32 and Float64 scalars without decimal ULP drift", async () => {
      await admin(
        `CREATE TABLE ${database}.floats (f Float32, g Float64) ENGINE=Memory`
      );
      await admin(`INSERT INTO ${database}.floats VALUES (0.1, 0), (1e-18, 0)`);
      const floats = s.model({ f: s.number(), g: s.number() }).readOnly();
      const client = createClient({ ...options, schema: { floats } });
      const rows = await client.floats.findMany({ orderBy: { f: "asc" } });
      expect(rows.map((r) => r.f)).toEqual([
        Math.fround(1e-18),
        Math.fround(0.1),
      ]);
      expect(await client.floats.count({ where: { f: rows[0]!.f } })).toBe(1);
      expect(await client.floats.count({ where: { f: rows[1]!.f } })).toBe(1);
      expect(
        await client.floats.count({ where: { g: Number.MIN_VALUE } })
      ).toBe(0);
      // Verbatim $queryRawUnsafe binds decimal Float64 parameters directly.
      expect(
        await client.$queryRawUnsafe<{ f: number; a: number[] }>(
          "SELECT {p0:Float64} AS f, {p1:Array(Float64)} AS a",
          1.25,
          [1, 1.5]
        )
      ).toEqual([{ f: 1.25, a: [1, 1.5] }]);
    });

    it("computes _avg on Int64 and UInt64 without 64-bit wrap or cancellation loss", async () => {
      await admin(
        `CREATE TABLE ${database}.bigavg (grp String, i64 Int64, opt Nullable(Int64), u64 UInt64, flt Float64) ENGINE=Memory`
      );
      await admin(
        `INSERT INTO ${database}.bigavg VALUES ('a', 1700000000000000000, 1700000000000000000, 18446744073709551615, 1.5), ('a', 1700000000000000000, NULL, 5, 2.5), ('a', 1700000000000000000, 1700000000000000000, 5, 1.5), ('a', 1700000000000000000, 1700000000000000000, 0, 2.5), ('a', 1700000000000000000, 1700000000000000000, 0, 1.5), ('a', 1700000000000000000, 1700000000000000000, 0, 2.5), ('cancel', 9223372036854775807, 9223372036854775807, 0, 1.0), ('cancel', -9223372036854775806, -9223372036854775806, 0, 3.0)`
      );
      const bigavg = s
        .model({
          grp: s.string(),
          i64: s.bigInt(),
          opt: s.bigInt().nullable(),
          u64: s.bigInt(),
          flt: s.number(),
        })
        .readOnly();
      const client = createClient({ ...options, schema: { bigavg } });
      const agg = await client.bigavg.aggregate({
        where: { grp: "a" },
        _avg: { i64: true, opt: true, u64: true, flt: true },
      });
      expect(agg._avg.i64).toBe(1.7e18);
      expect(agg._avg.opt).toBe(1.7e18);
      expect(agg._avg.u64).toBeCloseTo(
        Number(18_446_744_073_709_551_625n) / 6,
        -10
      );
      expect(agg._avg.flt).toBe(2);
      const cancelled = await client.bigavg.aggregate({
        where: { grp: "cancel" },
        _avg: { i64: true, opt: true, flt: true },
      });
      expect(cancelled._avg.i64).toBe(0.5);
      expect(cancelled._avg.opt).toBe(0.5);
      expect(cancelled._avg.flt).toBe(2);
      const grouped = await client.bigavg.groupBy({
        by: ["grp"],
        _avg: { i64: true },
        having: { i64: { _avg: { gt: 0 } } },
        orderBy: { grp: "asc" },
      });
      expect(grouped).toEqual([
        { grp: "a", _avg: { i64: 1.7e18 } },
        { grp: "cancel", _avg: { i64: 0.5 } },
      ]);
    });

    it("preserves Float32 precision in Array(Float32) reads and filters alongside exact integer and decimal arrays", async () => {
      await admin(
        `CREATE TABLE ${database}.numarr (f32s Array(Float32), f64s Array(Float64), u32s Array(UInt32), i64s Array(Int64), decs Array(Decimal(20,2))) ENGINE=Memory`
      );
      await admin(
        `INSERT INTO ${database}.numarr VALUES ([0.1, 0.2, 1e-18], [0], [1, 2], [9223372036854775807, -9223372036854775808], [123456789012345678.90])`
      );
      const numarr = s
        .model({
          f32s: s.number().array(),
          f64s: s.number().array(),
          u32s: s.int().array(),
          i64s: s.bigInt().array(),
          decs: s.decimal({ precision: 20, scale: 2 }).array(),
        })
        .readOnly();
      const client = createClient({ ...options, schema: { numarr } });
      const [row] = await client.numarr.findMany();
      const tiny = Math.fround(1e-18);
      expect(row?.f32s).toEqual([Math.fround(0.1), Math.fround(0.2), tiny]);
      expect(row?.f64s).toEqual([0]);
      expect(row?.u32s).toEqual([1, 2]);
      expect(row?.i64s).toEqual([9223372036854775807n, -9223372036854775808n]);
      expect(row?.decs.map(String)).toEqual(["123456789012345678.9"]);
      for (const where of [
        { f32s: { equals: row!.f32s } },
        { f32s: { hasEvery: row!.f32s } },
        { f32s: { hasEvery: [tiny] } },
        { f32s: { hasSome: [row!.f32s[0]!] } },
        { f32s: { hasSome: [tiny] } },
        { f32s: { has: row!.f32s[0]! } },
        { f32s: { has: tiny } },
      ])
        expect(await client.numarr.count({ where })).toBe(1);
      // Subnormal Number.MIN_VALUE must never underflow to 0 on ClickHouse.
      for (const where of [
        { f64s: { equals: [Number.MIN_VALUE] } },
        { f64s: { hasEvery: [Number.MIN_VALUE] } },
        { f64s: { hasSome: [Number.MIN_VALUE] } },
        { f64s: { has: Number.MIN_VALUE } },
        { u32s: { equals: [-1] } },
      ])
        expect(await client.numarr.count({ where })).toBe(0);
    });

    it("skips EPHEMERAL columns during introspection while keeping MATERIALIZED and ALIAS columns", async () => {
      await admin(
        `CREATE TABLE ${database}.ephemeral_demo (id Int32, raw_in String EPHEMERAL '', upper_val String DEFAULT upper(raw_in), mat Int64 MATERIALIZED toInt64(id) * 10, aliased String ALIAS concat('k:', upper_val)) ENGINE=MergeTree ORDER BY id`
      );
      await admin(
        `INSERT INTO ${database}.ephemeral_demo (id, raw_in) VALUES (7, 'hi')`
      );
      const { document } = await introspectSchema({
        driver: new ClickHouseDriver(options),
        tables: ["ephemeral_demo"],
      });
      const fields = document.models.ephemeral_demo?.fields;
      expect(fields).toBeDefined();
      expect(fields).not.toHaveProperty("raw_in");
      expect(Object.keys(fields!).sort()).toEqual([
        "aliased",
        "id",
        "mat",
        "upper_val",
      ]);
      const client = createClient({
        ...options,
        schema: parseSchema(document, { validate: true }),
      });
      expect(await client.ephemeral_demo!.findMany()).toEqual([
        { id: 7, upper_val: "HI", mat: 70n, aliased: "k:HI" },
      ]);
    });

    it("returns denormal floats in raw queries and rejects them cleanly in model reads including Nullable(Float64)", async () => {
      await admin(
        `CREATE TABLE ${database}.denormals (id Int32, f Float64, opt Nullable(Float64), f32 Float32, arr Array(Float64)) ENGINE=Memory`
      );
      await admin(
        `INSERT INTO ${database}.denormals VALUES (1, 1.5, NULL, 0.5, [1.5]), (2, nan, nan, nan, [nan]), (3, inf, inf, inf, [inf]), (4, -inf, -inf, -inf, [-inf])`
      );
      const denormals = s
        .model({
          id: s.int(),
          f: s.number(),
          opt: s.number().nullable(),
          f32: s.number(),
          arr: s.number().array(),
        })
        .readOnly();
      const client = createClient({ ...options, schema: { denormals } });
      const raw = await client.$queryRaw<{
        id: number;
        f: number;
        opt: number | null;
        f32: number;
        arr: number[];
      }>`SELECT id, f, opt, f32, arr FROM denormals ORDER BY id`;
      expect(raw[0]).toEqual({
        id: 1,
        f: 1.5,
        opt: null,
        f32: 0.5,
        arr: [1.5],
      });
      expect(Number.isNaN(raw[1]!.f)).toBe(true);
      expect(Number.isNaN(raw[1]!.opt)).toBe(true);
      expect(Number.isNaN(raw[1]!.f32)).toBe(true);
      expect(Number.isNaN(raw[1]!.arr[0])).toBe(true);
      expect(raw[2]).toEqual({
        id: 3,
        f: Number.POSITIVE_INFINITY,
        opt: Number.POSITIVE_INFINITY,
        f32: Number.POSITIVE_INFINITY,
        arr: [Number.POSITIVE_INFINITY],
      });
      expect(raw[3]).toEqual({
        id: 4,
        f: Number.NEGATIVE_INFINITY,
        opt: Number.NEGATIVE_INFINITY,
        f32: Number.NEGATIVE_INFINITY,
        arr: [Number.NEGATIVE_INFINITY],
      });

      // Genuine NULL in Nullable(Float64) still reads cleanly.
      expect(await client.denormals.findMany({ where: { id: 1 } })).toEqual([
        { id: 1, f: 1.5, opt: null, f32: 0.5, arr: [1.5] },
      ]);

      // Non-finite floats in Float64, Nullable(Float64), Float32, and Array(Float64)
      // must fail cleanly instead of silently becoming null.
      for (const id of [2, 3, 4]) {
        for (const select of [
          { opt: true },
          { f: true },
          { f32: true },
          { arr: true },
        ] as const) {
          await expect(
            client.denormals.findMany({ where: { id }, select })
          ).rejects.toMatchObject({
            code: VibORMErrorCode.QUERY_RESULT_INVALID,
          });
        }
      }
    });

    it("gates array fields on projection and refuses SQL-guarded array expressions before HTTP", async () => {
      const gated = db
        .$extends(
          permissions({
            actor: v.object({ id: v.number() }),
            models: {
              post: {
                read: true,
                seeTags: { authorId: { actor: "id" } },
                fields: { tags: { read: "seeTags" } },
                actions: { read: [], seeTags: [] },
              },
            },
          })
        )
        .$as({ id: 1 });
      const rows = await gated.post.findMany({ orderBy: { id: "asc" } });
      expect(rows.map((r) => ({ id: r.id, tags: r.tags }))).toEqual([
        { id: 1, tags: ["one", "two"] },
        { id: 2, tags: [] },
        { id: 3, tags: undefined },
      ]);
      await expect(
        gated.post.findMany({
          where: { id: 3 },
          select: { id: true, tags: true },
        })
      ).rejects.toThrow(ValidationError);

      const start = requests.length;
      for (const pending of [
        gated.post.findMany({ where: { tags: { has: "two" } } }),
        gated.post.findMany({ where: { tags: { isEmpty: true } } }),
        gated.post.findMany({ orderBy: { tags: "asc" } }),
        gated.post.findMany({ distinct: ["tags"] }),
        gated.post.count({ select: { tags: true } }),
        gated.post.groupBy({ by: ["authorId"], _count: true }),
      ])
        await expect(pending).rejects.toBeInstanceOf(UnsupportedOperationError);
      expect(requests).toHaveLength(start);
    });

    it("preserves trailing NUL bytes when filtering padded FixedString columns", async () => {
      await admin(
        `CREATE TABLE ${database}.padded (code FixedString(4), codes Array(FixedString(4))) ENGINE=Memory`
      );
      await admin(`INSERT INTO ${database}.padded VALUES ('x', ['x'])`);
      const padded = s
        .model({ code: s.string(), codes: s.string().array() })
        .readOnly();
      const client = createClient({ ...options, schema: { padded } });
      const [row] = await client.padded.findMany();
      expect(row).toEqual({ code: "x\0\0\0", codes: ["x\0\0\0"] });
      expect(
        await client.padded.count({
          where: { code: { startsWith: row!.code } },
        })
      ).toBe(1);
      expect(
        await client.padded.count({ where: { code: { endsWith: "x" } } })
      ).toBe(0);
      expect(
        await client.padded.count({ where: { code: { endsWith: "\0" } } })
      ).toBe(1);
      expect(
        await client.padded.count({
          where: { code: { startsWith: "X\0\0\0", mode: "insensitive" } },
        })
      ).toBe(1);
      expect(
        await client.padded.count({ where: { codes: { has: row!.code } } })
      ).toBe(1);
      expect(
        await client.padded.count({ where: { codes: { has: "x" } } })
      ).toBe(0);
      const { operators } = new ClickHouseAdapter(database);
      expect(
        await client.$queryRaw`SELECT count() AS n FROM padded WHERE ${operators.regexpContains(sql.raw("code"), sql`${"^x\\0{3}$"}`)}`
      ).toEqual([{ n: 1n }]);
      expect(
        await client.$queryRaw`SELECT count() AS n FROM padded WHERE ${operators.regexpContains(sql.raw("code"), sql`${"x$"}`)}`
      ).toEqual([{ n: 0n }]);
    });

    it("rejects out-of-range dates and instants before HTTP can clamp them", async () => {
      await admin(
        `CREATE TABLE ${database}.dates (day Date32, days Array(Date32), instant DateTime64(3,'UTC'), times Array(DateTime64(3,'UTC'))) ENGINE=Memory`
      );
      await admin(
        `INSERT INTO ${database}.dates VALUES ('1900-01-01', ['1900-01-01'], '1900-01-01 00:00:00', ['1900-01-01 00:00:00'])`
      );
      const dates = s
        .model({
          day: s.date(),
          days: s.date().array(),
          instant: s.dateTime(),
          times: s.dateTime().array(),
        })
        .readOnly();
      const client = createClient({
        ...options,
        schema: { dates },
        fetch: send,
      });
      const first = new Date("1900-01-01T00:00:00.000Z");
      expect(
        await client.dates.count({
          where: {
            day: "1900-01-01",
            days: { hasEvery: ["1900-01-01"] },
            instant: first,
            times: { equals: [first] },
          },
        })
      ).toBe(1);
      const start = requests.length;
      for (const where of [
        { day: { equals: "1800-01-01" } },
        { days: { hasEvery: ["1800-01-01"] } },
        { days: { equals: ["2300-01-01"] } },
        { instant: { equals: new Date("1800-01-01T00:00:00.000Z") } },
        { times: { hasSome: [new Date("2400-01-01T00:00:00.000Z")] } },
      ])
        await expect(client.dates.count({ where })).rejects.toMatchObject({
          code: VibORMErrorCode.QUERY_OUT_OF_RANGE,
        });
      expect(requests).toHaveLength(start);
    });

    it("reads exact physical types and computed columns through the live catalog", async () => {
      await admin(String.raw`CREATE TABLE ${database}.types (
 k UInt32 DEFAULT 4294967295, twice UInt64 MATERIALIZED toUInt64(k)*2, label String ALIAS toString(k),
 i8 Int8, i16 Int16, i32 Int32, u8 UInt8, u16 UInt16, u64 UInt64,
 f Float32, g Float64, flag Bool, fixed FixedString(4), uid UUID,
 choice Enum8('a,='=-1, 'it\'s'=2), other Enum16('c\\d'=-60,'ok'=90),
 low LowCardinality(Nullable(String)), day Date, past Date32, instant DateTime, fine DateTime64(6,'Europe/Paris'),
 a Decimal32(2), b Decimal64(2), c Decimal128(3), d Decimal256(4),
 labels Array(LowCardinality(String)), numbers Array(UInt64), amounts Array(Decimal(12,2)),
 wide Int256, pairs Map(UInt64,String), rec Tuple(String, UInt64), doc JSON, nested Array(Array(Int8)), ip IPv6
 ) ENGINE=MergeTree ORDER BY k`);
      await admin(
        `INSERT INTO ${database}.types (u64,flag,fixed,choice,other,day,past,instant,fine,d,labels,numbers,amounts) VALUES (18446744073709551615,true,'x','a,=','ok','2024-01-02','1950-02-01','2024-01-01 01:02:03','2024-01-01 01:02:03.123456','123456789012345678901234567890.0001',['α'],[18446744073709551615],[2.25])`
      );
      const { document, warnings, skipped } = await introspectSchema({
        driver: new ClickHouseDriver(options),
        tables: ["types"],
      });
      expect(
        skipped.filter((x) => x.kind === "column").map((x) => x.name)
      ).toEqual(["wide", "pairs", "rec", "doc", "nested", "ip"]);
      expect(warnings).toContainEqual(
        expect.objectContaining({ kind: "approximated", name: "fine" })
      );
      expect(document.models.types?.fields).toMatchObject({
        k: { type: "bigint" },
        choice: { enum: ["a,=", "it's"] },
        other: { enum: ["c\\d", "ok"] },
        low: { type: "string", nullable: true },
        d: { type: "decimal", precision: 76, scale: 4 },
      });
      const client = createClient({
        ...options,
        schema: parseSchema(document, { validate: true }),
      });
      const [row] = await client.types!.findMany();
      expect(row).toMatchObject({
        k: 4294967295n,
        twice: 8589934590n,
        label: "4294967295",
        fixed: "x\0\0\0",
        low: null,
        flag: true,
        choice: "a,=",
        other: "ok",
        labels: ["α"],
        numbers: [18446744073709551615n],
        u64: 18446744073709551615n,
        fine: new Date("2024-01-01T00:02:03.123Z"),
      });
      expect(String(Reflect.get(row!, "d"))).toBe(
        "123456789012345678901234567890.0001"
      );
    });
    it("checks all signs, empty inputs and averages whose intermediate sum would overflow Decimal256", async () => {
      await admin(
        `CREATE TABLE ${database}.ties (category String, amount Nullable(Decimal(76,2))) ENGINE=Memory`
      );
      const huge = "9".repeat(74);
      await admin(
        `INSERT INTO ${database}.ties VALUES ('a','-1.24'),('a','-1.25'),('b','-1.25'),('b','-1.26'),('c',null),('d','1.25'),('d','1.26'),('d','1.26')`
      );
      await admin(
        `INSERT INTO ${database}.ties SELECT 'e',toDecimal256('${huge}.98',2) FROM numbers(10)`
      );
      const ties = s
        .model({
          category: s.string(),
          amount: s.decimal({ precision: 76, scale: 2 }).nullable(),
        })
        .readOnly();
      const client = createClient({ ...options, schema: { ties } });
      const grouped = await client.ties.groupBy({
        by: ["category"],
        orderBy: { category: "asc" },
        _avg: { amount: true },
      });
      await expect(
        client.ties.aggregate({
          where: { category: "e" },
          _sum: { amount: true },
        })
      ).rejects.toThrow("resource limit");
      expect(grouped.map((row) => String(row._avg.amount))).toEqual([
        "-1.24",
        "-1.26",
        "null",
        "1.26",
        `${huge}.98`,
      ]);
      expect(
        await client.ties.aggregate({
          where: { category: "absent" },
          _avg: { amount: true },
          _sum: { amount: true },
        })
      ).toEqual({ _avg: { amount: null }, _sum: { amount: null } });
    });
    it("checks each relation predicate against ClickHouse with experimental correlation disabled", async () => {
      for (const [parent, child, key] of [
        ["author", "post", "p.id = c.authorId"],
        ["post", "author", "p.authorId = c.id"],
      ]) {
        for (const quantifier of parent === "author"
          ? ["some", "none", "every"]
          : ["is", "isNot"]) {
          const not =
            quantifier === "some" || quantifier === "is" ? "" : "NOT ";
          const filter = quantifier === "every" ? "c.id <= 1" : "c.id > 1";
          await expect(
            admin(
              `SELECT p.id FROM ${database}.${parent} p WHERE ${not}EXISTS (SELECT 1 FROM ${database}.${child} c WHERE ${key} AND ${filter}) SETTINGS allow_experimental_correlated_subqueries=0`
            )
          ).rejects.toThrow("allow_experimental_correlated_subqueries");
        }
      }
    });

    it("checks null placement, scalar predicates, list indexing and exact raw numeric values", async () => {
      expect(
        await db.post.findMany({
          select: { id: true },
          where: {
            AND: [
              { id: { in: [1, 2, 3], notIn: [2] } },
              { NOT: { title: { equals: "BETA" } } },
            ],
          },
          orderBy: { note: { sort: "asc", nulls: "last" } },
        })
      ).toEqual([{ id: 3 }, { id: 1 }]);
      expect(await db.post.count({ where: { note: null } })).toBe(1);
      expect(
        await db.post.count({
          where: {
            note: { not: null },
            title: {
              contains: "th",
              mode: "insensitive",
              startsWith: "OT",
              endsWith: "ER",
            },
          },
        })
      ).toBe(1);
      expect(
        await db.post.count({
          where: { title: { contains: "ph" }, deletedAt: null },
        })
      ).toBe(1);
      expect(
        await db.post.count({
          where: { deletedAt: { gte: new Date("2020-01-01T00:00:00Z") } },
        })
      ).toBe(1);
      const { arrays, operators } = new ClickHouseAdapter(database);
      const tags = sql.raw("tags");
      expect(
        await db.$queryRaw`SELECT ${arrays.get(tags, sql.raw("0"))} AS head, ${arrays.get(tags, sql.raw("3"))} AS missing, ${arrays.length(tags)} AS n FROM post WHERE ${operators.regexpContains(sql.raw("title"), sql`${"^Al"}`)} AND ${operators.between(sql.raw("id"), sql.raw("1"), sql.raw("2"))}`
      ).toEqual([{ head: "one", missing: null, n: 2n }]);
      expect(
        await db.$queryRaw`SELECT ${new Decimal("123456789012345678901234.56789")} AS d, ${[true, false]} AS flags, ${[1, 2.25]} AS floats, ${[new Decimal("1.2"), new Decimal("12.34")]} AS decimals, ${[-1n, 18446744073709551615n]} AS mixedBigInts, NULL AS emptyNull, [] AS emptyList, toInt256(-111) AS wide, toDateTime64('2024-01-01 00:00:00.123456789',9,'UTC') AS precise`
      ).toEqual([
        {
          d: "123456789012345678901234.56789",
          flags: [true, false],
          floats: [1, 2.25],
          decimals: ["1.2", "12.34"],
          mixedBigInts: [-1n, 18446744073709551615n],
          emptyNull: null,
          emptyList: [],
          wide: -111n,
          precise: "2024-01-01T00:00:00.123456789Z",
        },
      ]);
    });

    it("round-trips numeric and temporal list predicates and floating aggregates", async () => {
      await admin(
        `CREATE TABLE ${database}.lists (ints Array(UInt64),prices Array(Decimal(20,2)),days Array(Date32),times Array(DateTime64(3,'UTC')),rating Float64) ENGINE=Memory`
      );
      await admin(
        `INSERT INTO ${database}.lists VALUES ([9007199254740993],['1.20'],['2024-01-02'],['2024-01-02 01:02:03.123'],1.25)`
      );
      const lists = s
        .model({
          ints: s.bigInt().array(),
          prices: s.decimal({ precision: 20, scale: 2 }).array(),
          days: s.date().array(),
          times: s.dateTime().array(),
          rating: s.number(),
        })
        .readOnly();
      const client = createClient({ ...options, schema: { lists } });
      const at = new Date("2024-01-02T01:02:03.123Z");
      expect(
        await client.lists.count({
          where: {
            ints: { has: 9007199254740993n },
            prices: { hasEvery: ["1.2"] },
            days: { has: "2024-01-02" },
            times: { hasSome: [at] },
          },
        })
      ).toBe(1);
      expect(
        await client.lists.count({
          where: {
            ints: { equals: [9007199254740993n] },
            prices: { equals: ["1.20"] },
            days: { equals: ["2024-01-02"] },
            times: { equals: [at] },
          },
        })
      ).toBe(1);
      expect(
        (await client.lists.aggregate({ _sum: { rating: true } }))._sum.rating
      ).toBe(1.25);
    });

    it("refuses variant, recursive and through-model reads before transport", async () => {
      const poly = createClient({
        ...options,
        schema: polymorphicRelationSchema,
        fetch: send,
      });
      const node = s.model({
        id: s.int().id(),
        parentId: s.int().nullable(),
        parent: s
          .toOne(() => node)
          .fields("parentId")
          .references("id"),
        children: s.toMany(() => node),
        links: s
          .toMany(() => node)
          .name("network")
          .through(() => link)
          .source("from")
          .target("to"),
        incoming: s.toMany(() => node).name("network"),
      });
      const link = s
        .model({
          fromId: s.int(),
          toId: s.int(),
          note: s.string(),
          from: s
            .toOne(() => node)
            .fields("fromId")
            .references("id"),
          to: s
            .toOne(() => node)
            .fields("toId")
            .references("id"),
        })
        .id(["fromId", "toId"]);
      const graph = createClient({
        ...options,
        schema: { node, link },
        fetch: send,
      });
      const start = requests.length;
      for (const pending of [
        poly.comment.findMany({ select: unnamedArmSelections.comment }),
        graph.node.findMany({
          where: {
            parent: { recurse: { depth: false }, self: true, some: { id: 1 } },
          },
        }),
        graph.node.findMany({
          where: { links: { some: { $through: { note: "n" } } } },
        }),
        graph.node.findMany({
          select: { links: { select: { $through: true } } },
        }),
      ])
        await expect(pending).rejects.toBeInstanceOf(UnsupportedOperationError);
      expect(requests).toHaveLength(start);
    });

    it("enforces field-level read gates across findMany, distinct, groupBy, aggregate and count", async () => {
      await admin(
        `CREATE TABLE ${database}.gated (id Int32, authorId Int32, title String, note Nullable(String), secret Nullable(Int64), amount Nullable(Decimal(20, 2)), deletedAt Nullable(DateTime64(3, 'UTC'))) ENGINE=MergeTree ORDER BY id`
      );
      await admin(
        `INSERT INTO ${database}.gated VALUES (1, 1, 'Alpha', 'a-note', 100, 10.50, NULL), (2, 1, 'BETA', NULL, 200, 20.50, NULL), (3, 2, 'Gamma', 'secret-note', 900, 99.00, NULL), (4, 2, 'Deleted', 'gone', 500, 50.00, '2025-01-01 00:00:00.000')`
      );
      const gated = s
        .model({
          id: s.int().id(),
          authorId: s.int(),
          title: s.string(),
          note: s.string().nullable(),
          secret: s.bigInt().nullable(),
          amount: s.decimal({ precision: 20, scale: 2 }).nullable(),
          deletedAt: s.dateTime().nullable(),
        })
        .readOnly();
      const scoped = createClient({ ...options, schema: { gated } })
        .$extends(softDelete({ models: { gated: { deletedAt: "deletedAt" } } }))
        .$extends(
          permissions({
            actor: v.object({ id: v.number() }),
            models: {
              gated: {
                read: true,
                seePrivate: { authorId: { actor: "id" } },
                fields: {
                  note: { read: "seePrivate" },
                  secret: { read: "seePrivate" },
                  amount: { read: "seePrivate" },
                },
                actions: { read: [], seePrivate: [] },
              },
            },
          })
        )
        .$as({ id: 1 });

      const implicit = await scoped.gated.findMany({ orderBy: { id: "asc" } });
      expect(implicit).toHaveLength(3);
      expect(implicit[0]).toMatchObject({ note: "a-note", secret: 100n });
      expect(implicit[1]).toMatchObject({ note: null, secret: 200n });
      expect("note" in implicit[2]!).toBe(false);
      expect("secret" in implicit[2]!).toBe(false);
      expect("amount" in implicit[2]!).toBe(false);
      expect(implicit[2]!.title).toBe("Gamma");

      expect(
        await scoped.gated.findMany({
          where: { authorId: 1 },
          select: { id: true, note: true, $access: true },
          orderBy: { id: "asc" },
        })
      ).toEqual([
        { id: 1, note: "a-note", $access: { read: true, seePrivate: true } },
        { id: 2, note: null, $access: { read: true, seePrivate: true } },
      ]);
      await expect(
        scoped.gated.findMany({ select: { id: true, note: true } })
      ).rejects.toThrow(ValidationError);

      expect(
        await scoped.gated.findMany({
          where: { note: { not: null } },
          select: { id: true },
        })
      ).toEqual([{ id: 1 }]);
      expect(
        await scoped.gated.findMany({
          select: { id: true },
          orderBy: [{ note: { sort: "asc", nulls: "last" } }, { id: "asc" }],
        })
      ).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);

      expect(
        await scoped.gated.findMany({
          distinct: ["authorId"],
          orderBy: [{ authorId: "asc" }, { id: "asc" }],
          select: { id: true, authorId: true, $access: true },
        })
      ).toEqual([
        { id: 1, authorId: 1, $access: { read: true, seePrivate: true } },
        { id: 3, authorId: 2, $access: { read: true, seePrivate: false } },
      ]);
      const distinctImplicit = await scoped.gated.findMany({
        distinct: ["authorId"],
        orderBy: [{ authorId: "asc" }, { id: "asc" }],
      });
      expect(distinctImplicit[0]?.note).toBe("a-note");
      expect("note" in distinctImplicit[1]!).toBe(false);

      const byAuthor = await scoped.gated.groupBy({
        by: ["authorId"],
        orderBy: { authorId: "asc" },
        _count: { _all: true, note: true, secret: true },
        _sum: { secret: true, amount: true },
        _avg: { amount: true },
      });
      expect(byAuthor[0]).toMatchObject({
        authorId: 1,
        _count: { _all: 2, note: 1, secret: 2 },
        _sum: { secret: 300n },
      });
      expect(String(byAuthor[0]?._sum.amount)).toBe("31");
      expect(String(byAuthor[0]?._avg.amount)).toBe("15.5");
      expect(byAuthor[1]).toEqual({
        authorId: 2,
        _count: { _all: 1, note: 0, secret: 0 },
        _sum: { secret: null, amount: null },
        _avg: { amount: null },
      });
      expect(
        await scoped.gated.groupBy({
          by: ["note"],
          orderBy: { note: { sort: "asc", nulls: "last" } },
          _count: true,
        })
      ).toEqual([
        { note: "a-note", _count: 1 },
        { note: null, _count: 2 },
      ]);

      const agg = await scoped.gated.aggregate({
        _count: { _all: true, note: true },
        _sum: { secret: true, amount: true },
        _avg: { amount: true },
        _min: { secret: true },
        _max: { secret: true },
      });
      expect(agg._count).toEqual({ _all: 3, note: 1 });
      expect(agg._sum.secret).toBe(300n);
      expect(String(agg._sum.amount)).toBe("31");
      expect(String(agg._avg.amount)).toBe("15.5");
      expect(agg._min.secret).toBe(100n);
      expect(agg._max.secret).toBe(200n);
      expect(
        await scoped.gated.aggregate({
          take: 2,
          orderBy: { id: "asc" },
          _count: { _all: true, note: true },
          _sum: { secret: true },
        })
      ).toEqual({
        _count: { _all: 2, note: 1 },
        _sum: { secret: 300n },
      });
      expect(await scoped.gated.count()).toBe(3);
      expect(await scoped.gated.count({ take: 2 })).toBe(2);
      expect(
        await scoped.gated.count({ select: { _all: true, note: true } })
      ).toEqual({ _all: 3, note: 1 });
    });

    it("handles negative take, unbounded skip, take: 0, defaultOmit, UTF-8 escapes and all-NULL aggregates", async () => {
      await admin(
        `CREATE TABLE ${database}.edges (id Int32, grp String, nInt Nullable(Int64), nFloat Nullable(Float64), nDec Nullable(Decimal(20, 2)), nBool Nullable(Bool), nDate Nullable(Date32), nAt Nullable(DateTime64(3, 'UTC')), txt String) ENGINE=MergeTree ORDER BY id`
      );
      await admin(
        `INSERT INTO ${database}.edges VALUES (1, 'all_null', NULL, NULL, NULL, NULL, NULL, NULL, 'rocket 🚀 café %_\\\\''"'), (2, 'all_null', NULL, NULL, NULL, NULL, NULL, NULL, 'CAFÉ 🚀'), (3, 'mixed', -9007199254740993, -1.5, -10.25, false, '2024-01-01', '2024-01-01 00:00:00.000', 'x'), (4, 'mixed', 9007199254740995, 3.5, 20.75, true, '2024-06-15', '2024-06-15 12:30:00.500', 'y'), (5, 'mixed', NULL, NULL, NULL, NULL, NULL, NULL, 'z')`
      );
      const edges = s
        .model({
          id: s.int().id(),
          grp: s.string(),
          nInt: s.bigInt().nullable(),
          nFloat: s.number().nullable(),
          nDec: s.decimal({ precision: 20, scale: 2 }).nullable(),
          nBool: s.boolean().nullable(),
          nDate: s.date().nullable(),
          nAt: s.dateTime().nullable(),
          txt: s.string(),
        })
        .readOnly();
      const client = createClient({ ...options, schema: { edges } });

      expect(
        await client.edges.findMany({
          take: -2,
          orderBy: { id: "asc" },
          select: { id: true },
        })
      ).toEqual([{ id: 4 }, { id: 5 }]);
      expect(
        await client.edges.findMany({
          take: -2,
          skip: 1,
          orderBy: { id: "asc" },
          select: { id: true },
        })
      ).toEqual([{ id: 3 }, { id: 4 }]);
      expect(
        await client.edges.findFirst({
          take: -1,
          orderBy: { id: "asc" },
          select: { id: true },
        })
      ).toEqual({ id: 5 });
      expect(
        await client.edges.findMany({
          distinct: ["grp"],
          take: -1,
          orderBy: [{ grp: "asc" }, { id: "asc" }],
          select: { id: true },
        })
      ).toEqual([{ id: 3 }]);
      expect(
        await client.edges.findMany({
          skip: 3,
          orderBy: { id: "asc" },
          select: { id: true },
        })
      ).toEqual([{ id: 4 }, { id: 5 }]);
      expect(await client.edges.findMany({ take: 0 })).toEqual([]);
      expect(await client.edges.count({ take: 0 })).toBe(0);
      expect(await client.edges.count({ take: 2 })).toBe(2);
      expect(
        await client.edges.groupBy({
          by: ["grp"],
          orderBy: { grp: "asc" },
          skip: 1,
          _count: true,
        })
      ).toEqual([{ grp: "mixed", _count: 3 }]);

      expect(
        await client.edges.findMany({
          where: {
            txt: {
              contains: "café",
              mode: "insensitive",
            },
          },
          orderBy: { id: "asc" },
          select: { id: true },
        })
      ).toEqual([{ id: 1 }, { id: 2 }]);
      expect(
        await client.edges.count({
          where: {
            txt: { contains: "%_\\'", endsWith: "'\"", mode: "insensitive" },
          },
        })
      ).toBe(1);
      expect(await client.edges.count({ where: { id: { in: [] } } })).toBe(0);
      expect(await client.edges.count({ where: { id: { notIn: [] } } })).toBe(
        5
      );

      const omitted = client.$extends(
        defaultOmit({ edges: { nInt: true, nDec: true } })
      );
      const [row] = await omitted.edges.findMany({ where: { id: 3 } });
      expect("nInt" in row!).toBe(false);
      expect("nDec" in row!).toBe(false);
      expect(row?.nFloat).toBe(-1.5);

      const allNull = await client.edges.aggregate({
        where: { grp: "all_null" },
        _count: {
          _all: true,
          nInt: true,
          nFloat: true,
          nDec: true,
          nBool: true,
          nDate: true,
          nAt: true,
        },
        _sum: { nInt: true, nFloat: true, nDec: true },
        _avg: { nInt: true, nFloat: true, nDec: true },
        _min: {
          nInt: true,
          nFloat: true,
          nDec: true,
          nBool: true,
          nDate: true,
          nAt: true,
        },
        _max: {
          nInt: true,
          nFloat: true,
          nDec: true,
          nBool: true,
          nDate: true,
          nAt: true,
        },
      });
      expect(allNull).toEqual({
        _count: {
          _all: 2,
          nInt: 0,
          nFloat: 0,
          nDec: 0,
          nBool: 0,
          nDate: 0,
          nAt: 0,
        },
        _sum: { nInt: null, nFloat: null, nDec: null },
        _avg: { nInt: null, nFloat: null, nDec: null },
        _min: {
          nInt: null,
          nFloat: null,
          nDec: null,
          nBool: null,
          nDate: null,
          nAt: null,
        },
        _max: {
          nInt: null,
          nFloat: null,
          nDec: null,
          nBool: null,
          nDate: null,
          nAt: null,
        },
      });

      const grouped = await client.edges.groupBy({
        by: ["grp"],
        _avg: { nDec: true, nFloat: true },
        _sum: { nInt: true, nFloat: true, nDec: true },
        having: { nDec: { _avg: { gt: "5" } }, nFloat: { _sum: { gte: 2 } } },
      });
      expect(grouped).toHaveLength(1);
      expect(grouped[0]?.grp).toBe("mixed");
      expect(grouped[0]?._sum.nInt).toBe(2n);
      expect(grouped[0]?._sum.nFloat).toBe(2);
      expect(String(grouped[0]?._sum.nDec)).toBe("10.5");
      expect(String(grouped[0]?._avg.nDec)).toBe("5.25");
    });

    it("executes a live ClickHouse query from Miniflare workerd without compatibility flags", async () => {
      const repoRoot = join(import.meta.dirname, "../../..");
      const fromWrangler = createRequire(
        createRequire(join(repoRoot, "package.json")).resolve(
          "wrangler/package.json"
        )
      );
      const esbuild = fromWrangler("esbuild");
      const { Miniflare } = fromWrangler("miniflare");
      const root = mkdtempSync(join(tmpdir(), "viborm-ch-workerd-"));
      let miniflare: {
        dispatchFetch: (input: string) => Promise<Response>;
        dispose: () => Promise<void>;
      } | null = null;
      try {
        const entry = join(root, "worker.ts");
        writeFileSync(
          entry,
          `
import { createClient } from ${JSON.stringify(join(repoRoot, "src/drivers/clickhouse/index.ts"))};
import { permissions } from ${JSON.stringify(join(repoRoot, "src/permissions/index.ts"))};
import { s } from ${JSON.stringify(join(repoRoot, "src/schema/exports.ts"))};
import { v } from ${JSON.stringify(join(repoRoot, "src/validation/index.ts"))};

const post = s.model({
  id: s.int().id(),
  authorId: s.int(),
  title: s.string(),
  note: s.string().nullable(),
  amount: s.decimal({ precision: 20, scale: 2 }),
  views: s.bigInt(),
}).readOnly();

export default {
  async fetch() {
    const db = createClient({
      url: ${JSON.stringify(url)},
      database: ${JSON.stringify(database)},
      username: "default",
      password: "localtest",
      schema: { post },
    })
      .$extends(
        permissions({
          actor: v.object({ id: v.number() }),
          models: {
            post: {
              read: true,
              seeNote: { authorId: { actor: "id" } },
              fields: { note: { read: "seeNote" } },
              actions: { read: [], seeNote: [] },
            },
          },
        })
      )
      .$as({ id: 1 });
    const rows = await db.post.findMany({
      distinct: ["authorId"],
      orderBy: [{ authorId: "asc" }, { id: "asc" }],
      select: { id: true, views: true, amount: true, $access: true },
    });
    return Response.json(
      rows.map((r) => ({
        id: r.id,
        views: String(r.views),
        amount: String(r.amount),
        $access: r.$access,
      }))
    );
  },
};
`
        );
        const built = await esbuild.build({
          entryPoints: [entry],
          bundle: true,
          format: "esm",
          platform: "neutral",
          conditions: ["workerd", "worker", "browser"],
          tsconfig: join(repoRoot, "tsconfig.json"),
          external: ["node:*", "cloudflare:*"],
          write: false,
        });
        miniflare = new Miniflare({
          modules: [
            {
              type: "ESModule",
              path: join(root, "worker.mjs"),
              contents: built.outputFiles[0].text,
            },
          ],
          modulesRoot: root,
          compatibilityDate: "2024-01-01",
          compatibilityFlags: [],
        });
        const response = await miniflare!.dispatchFetch(
          "http://ch-live.invalid/"
        );
        const text = await response.text();
        expect(response.status, text).toBe(200);
        expect(JSON.parse(text)).toEqual([
          {
            id: 1,
            views: "9223372036854775807",
            amount: "1.24",
            $access: { read: true, seeNote: true },
          },
          {
            id: 3,
            views: "1",
            amount: "1.26",
            $access: { read: true, seeNote: false },
          },
        ]);
      } finally {
        await miniflare?.dispose();
        esbuild.stop();
        rmSync(root, { recursive: true, force: true });
      }
    });
  }
);
