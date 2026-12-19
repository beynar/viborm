import { createClient } from "@drivers/bigquery";
import {
  FeatureNotSupportedError,
  UnsupportedOperationError,
  VibORMErrorCode,
} from "@errors";
import { s } from "@schema";
import { softDelete } from "@src/soft-delete";
import { expect, it } from "vitest";

const author = s.model({
  id: s.int().id(),
  name: s.string(),
  posts: s.toMany(() => post),
});
const post = s.model({
  id: s.int().id(),
  authorId: s.int(),
  author: s
    .toOne(() => author)
    .fields("authorId")
    .references("id"),
  views: s.bigInt(),
  price: s.decimal({ precision: 20, scale: 2 }),
  created: s.dateTime(),
  deletedAt: s.dateTime().nullable(),
  tags: s.string().array(),
  bytes: s.blob().nullable(),
});
const options = {
  projectId: "my-project",
  dataset: "sales",
  token: "t",
  schema: { author, post },
};
function client() {
  const statements: string[] = [];
  const answers: unknown[] = [];
  const db = createClient({
    ...options,
    fetch: async (_, init) => {
      statements.push(JSON.parse(String(init.body)).query);
      return Response.json(answers.shift() ?? { jobComplete: true });
    },
  });
  return { db, statements, answers };
}
function answer(fields: Record<string, string>, ...values: unknown[]) {
  return {
    jobComplete: true,
    schema: {
      fields: Object.entries(fields).map(([name, type]) => ({ name, type })),
    },
    rows: [{ f: values.map((v) => ({ v })) }],
  };
}

it("reads exact nested projections and applies extension domains inside the page", async () => {
  const { db, statements, answers } = client();
  const extended = db.$extends(
    softDelete({ models: { post: { deletedAt: "deletedAt" } } })
  );
  answers.push(
    answer(
      { id: "INT64", name: "STRING", posts: "JSON" },
      "1",
      "Ada",
      '[{"views":"9007199254740993","price":"1.20","created":"2024-01-02T03:04:05.123456Z"}]'
    )
  );
  const [found] = await extended.author.findMany({
    include: {
      posts: {
        select: { views: true, price: true, created: true },
        orderBy: { views: "desc" },
        take: 2,
        skip: 1,
      },
    },
  });
  expect(found?.posts[0]?.views).toBe(9007199254740993n);
  expect(String(found?.posts[0]?.price)).toBe("1.2");
  expect(found?.posts[0]?.created).toEqual(
    new Date("2024-01-02T03:04:05.123Z")
  );
  const text = statements[0]!;
  for (const sql of [
    "`my-project`.`sales`.`author`",
    "ROW_NUMBER() OVER (PARTITION BY",
    "SELECT * FROM (",
    "ARRAY_AGG(JSON_OBJECT(",
    "`deletedAt` IS NULL",
    "ORDER BY",
    "@p0",
  ])
    expect(text).toContain(sql);
  expect(text).not.toContain("QUALIFY");
  answers.push(
    answer({ id: "INTEGER", author: "JSON" }, "4", '{"name":"Ada"}')
  );
  expect(
    await db.post.findUnique({
      where: { id: 4 },
      select: { id: true, author: { select: { name: true } } },
    })
  ).toEqual({ id: 4, author: { name: "Ada" } });
  expect(statements[1]).toContain(")[0]");
});
it("reads relation predicates, cursors, counts, existence, groups and aggregates", async () => {
  const { db, statements, answers } = client();
  answers.push(
    answer({ _count: "INT64" }, "3"),
    answer({ _count: "BOOL" }, "true"),
    answer({ authorId: "INT64", _count: "INTEGER" }, "3", "2"),
    answer(
      { _avg: "JSON", _sum: "JSON" },
      '{"price":"1.25"}',
      '{"views":"9007199254740993"}'
    )
  );
  expect(
    await db.author.count({
      where: {
        posts: {
          some: { views: { gt: 0n } },
          none: { id: 0 },
          every: { id: { gt: 0 } },
        },
      },
    })
  ).toBe(3);
  expect(statements[0]).toContain("EXISTS");
  expect(
    await db.post.exist({ where: { author: { is: { name: "Ada" } } } })
  ).toBe(true);
  expect(await db.post.groupBy({ by: ["authorId"], _count: true })).toEqual([
    { authorId: 3, _count: 2 },
  ]);
  expect(statements[2]).toContain("GROUP BY");
  const totals = await db.post.aggregate({
    _avg: { price: true },
    _sum: { views: true },
  });
  expect(totals._sum.views).toBe(9007199254740993n);
  expect(String(totals._avg.price)).toBe("1.25");
  expect(
    await db.author.findFirst({ cursor: { id: 1 }, orderBy: { id: "asc" } })
  ).toBeNull();
  await db.author.findMany({ distinct: ["name"] });
  expect(statements.at(-1)).toContain("ROW_NUMBER()");
});
it("renders only actual holes and refuses ambiguous raw bindings", async () => {
  const { db, statements } = client();
  await db.$queryRaw`SELECT '?' AS a, ${"x"} AS b, ${42} AS c /* ? */`;
  expect(statements).toEqual(["SELECT '?' AS a, @p0 AS b, @p1 AS c /* ? */"]);
  for (const x of [null, []])
    await expect(db.$queryRaw`SELECT ${x}`).rejects.toMatchObject({
      code: VibORMErrorCode.INVALID_INPUT,
    });
  expect(statements).toHaveLength(1);
});
it("refuses writes, transactions, unsupported pages and schema views before HTTP", async () => {
  const { db, statements } = client();
  for (const op of [
    db.author.create({ data: { id: 1, name: "Ada" } }),
    db.author.createMany({ data: [{ id: 1, name: "Ada" }] }),
    db.author.update({ where: { id: 1 }, data: { name: "a" } }),
    db.author.update({
      where: { id: 1 },
      data: { posts: { deleteMany: { views: 0n } } },
    }),
    db.author.delete({ where: { id: 1 } }),
    db.author.updateMany({ data: { name: "a" } }),
    db.author.deleteMany({}),
    db.author.upsert({
      where: { id: 1 },
      create: { id: 1, name: "a" },
      update: { name: "b" },
    }),
    db.$executeRaw`DELETE FROM t`,
    db.$executeRawUnsafe("DELETE FROM t"),
  ])
    await expect(op).rejects.toThrow(FeatureNotSupportedError);
  await expect(
    db.$transaction(async (tx) => tx.author.count())
  ).rejects.toThrow("lacks callback transactions");
  await expect(db.$transaction([db.author.count()])).rejects.toThrow(
    "lacks transactions"
  );
  for (const op of [
    db.author.findMany({ include: { posts: { cursor: { id: 1 } } } }),
    db.author.findMany({ cursor: { id: 1 }, orderBy: { name: "desc" } }),
    db.author.findMany({ include: { posts: { distinct: ["id"] } } }),
  ])
    await expect(op).rejects.toThrow(UnsupportedOperationError);
  const recent = s.view(() => post, { select: { id: true } }).map("recent");
  expect(() =>
    createClient({ ...options, schema: { author, post, recent } })
  ).toThrow(FeatureNotSupportedError);
  expect(statements).toEqual([]);
});

it("keeps typed STRUCT values exact in model JSON and native in raw results", async () => {
  const result = {
    jobComplete: true,
    schema: {
      fields: [
        {
          name: "data",
          type: "RECORD",
          mode: "REPEATED",
          fields: [
            { name: "id", type: "INTEGER" },
            { name: "bytes", type: "BYTES" },
          ],
        },
      ],
    },
    rows: [
      {
        f: [{ v: [{ v: { f: [{ v: "9007199254740993" }, { v: "AA==" }] } }] }],
      },
    ],
  };
  const db = createClient({
    ...options,
    schema: { example: s.model({ data: s.json() }).readOnly() },
    fetch: async () => Response.json(result),
  });
  expect(await db.example.findFirst()).toEqual({
    data: [{ id: "9007199254740993", bytes: "AA==" }],
  });
  expect(await db.$queryRaw`SELECT data FROM example`).toEqual([
    { data: [{ id: 9007199254740993n, bytes: new Uint8Array([0]) }] },
  ]);
});

it("orders nullable relation terms in a window and compares array contents", async () => {
  const { db, statements } = client();
  await db.author.findMany({
    include: {
      posts: {
        where: { tags: { equals: ["one"] } },
        orderBy: { deletedAt: "desc" },
      },
    },
  });
  const sql = statements[0]!;
  expect(sql).toContain("TO_HEX(");
  expect(sql).toContain("ROW_NUMBER()");
  expect(sql).toContain("NULLS");
  expect(sql).toContain("TO_JSON_STRING(ARRAY(");
});

it("decodes raw microseconds and civil time through the model's DateTime codec", async () => {
  const record = s.model({
    id: s.int().id(),
    at: s.dateTime(),
    civil: s.dateTime(),
    day: s.date(),
    time: s.time(),
    cost: s.decimal({ precision: 77, scale: 38 }),
    pic: s.blob(),
  });
  const maximum =
    "578960446186580977117854925043439539266.34992332820282019728792003956564819967";
  const db = createClient({
    ...options,
    schema: { record },
    fetch: async () =>
      Response.json(
        answer(
          {
            id: "INT64",
            at: "TIMESTAMP",
            civil: "DATETIME",
            day: "DATE",
            time: "TIME",
            cost: "STRING",
            pic: "BYTES",
          },
          "4",
          "-1",
          "2025-11-05T12:23:04.123456",
          "2026-02-01",
          "21:04:13.480000",
          maximum,
          "AP8="
        )
      ),
  });
  const found = await db.record.findFirst();
  expect(found).toMatchObject({
    id: 4,
    at: new Date(-1),
    civil: new Date("2025-11-05T12:23:04.123Z"),
    day: new Date("2026-02-01T00:00:00Z"),
    time: "21:04:13.48",
    pic: new Uint8Array([0, 255]),
  });
  expect(String(found?.cost)).toBe(maximum);
});
