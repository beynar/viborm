import { createClient } from "@drivers/clickhouse";
import {
  FeatureNotSupportedError,
  isRetryableError,
  QueryError,
  UnsupportedOperationError,
  VibORMErrorCode,
} from "@errors";
import { s } from "@schema";
import { permissions } from "@src/permissions";
import { v } from "@validation";
import { expect, it } from "vitest";

const options = { url: "https://clickhouse.invalid" };
const author = s.model({
  id: s.int().id(),
  name: s.string(),
  posts: s.toMany(() => post),
});
const post = s.model({
  id: s.int().id(),
  views: s.bigInt(),
  authorId: s.int(),
  author: s
    .toOne(() => author)
    .fields("authorId")
    .references("id"),
});
function client() {
  const statements: string[] = [];
  const db = createClient({
    ...options,
    schema: { author, post },
    fetch: async (input) => {
      statements.push(input);
      throw new Error("unexpected fetch");
    },
  });
  return { db, statements };
}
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
  ).toThrow(UnsupportedOperationError);
  const scoped = db
    .$extends(
      permissions({
        actor: v.object({ id: v.number() }),
        models: {
          post: {
            read: true,
            update: { author: { id: { actor: "id" } } },
            fields: { views: { read: "update" } },
          },
          author: { read: true },
        },
      })
    )
    .$as({ id: 1 });
  await expect(
    scoped.post.findMany({ select: { id: true, $access: true } })
  ).rejects.toThrow(UnsupportedOperationError);
  await expect(
    scoped.post.findMany({ select: { id: true, views: true } })
  ).rejects.toThrow(UnsupportedOperationError);
  expect(statements).toEqual([]);
});

it("refuses SQL-guarded array field expressions before HTTP while allowing gated array projection and exact Float32 array reads", async () => {
  const item = s
    .model({
      id: s.int(),
      ownerId: s.int(),
      tags: s.string().array(),
      f32s: s.number().array(),
      views: s.bigInt(),
      score: s.number(),
    })
    .readOnly();
  const queries: string[] = [];
  const answers: unknown[] = [
    {
      meta: [
        { name: "id", type: "Int32" },
        { name: "tags", type: "Array(String)" },
        { name: "0viborm_gate:0", type: "Bool" },
      ],
      data: [
        [1, ["a"], true],
        [2, ["secret"], false],
      ],
    },
    {
      meta: [{ name: "f32s", type: "Array(Float32)" }],
      data: [[[0.1]]],
    },
    {
      meta: [{ name: "_avg", type: "String" }],
      data: [["[0.5,1.25]"]],
    },
  ];
  const db = createClient({
    ...options,
    schema: { item },
    fetch: async (_, init) => {
      if (init.body instanceof FormData)
        queries.push(String(init.body.get("query")));
      return Response.json(answers.shift());
    },
  });
  const gated = db
    .$extends(
      permissions({
        actor: v.object({ id: v.number() }),
        models: {
          item: {
            read: true,
            seeTags: { ownerId: { actor: "id" } },
            fields: { tags: { read: "seeTags" } },
            actions: { read: [], seeTags: [] },
          },
        },
      })
    )
    .$as({ id: 1 });

  expect(
    await gated.item.findMany({
      omit: { ownerId: true, f32s: true, views: true, score: true },
    })
  ).toEqual([{ id: 1, tags: ["a"] }, { id: 2 }]);
  expect(await db.item.findMany({ select: { f32s: true } })).toEqual([
    { f32s: [Math.fround(0.1)] },
  ]);
  expect(queries[1]).not.toContain("arrayMap(x -> concat");
  expect(
    await db.item.aggregate({ _avg: { views: true, score: true } })
  ).toEqual({
    _avg: { views: 0.5, score: 1.25 },
  });
  expect(queries[2]).toContain("avgOrNull(toInt256(`q0`.`views`))");
  expect(queries[2]).toContain("avgOrNull(`q0`.`score`)");

  const beforeRefusals = queries.length;
  for (const op of [
    gated.item.findMany({ where: { tags: { has: "a" } } }),
    gated.item.findMany({ orderBy: { tags: "asc" } }),
    gated.item.findMany({ distinct: ["tags"] }),
    gated.item.count({ select: { tags: true } }),
    gated.item.groupBy({ by: ["ownerId"], _count: true }),
  ])
    await expect(op).rejects.toThrow(UnsupportedOperationError);
  expect(queries).toHaveLength(beforeRefusals);
});

it("keeps synchronous fetch exceptions non-retryable instead of wrapping them as connection failures", async () => {
  const db = createClient({
    ...options,
    schema: { author, post },
    fetch: () => {
      throw new Error("bad setup");
    },
  });
  const failure = await db.author.findMany().catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(QueryError);
  expect(failure).toMatchObject({ code: VibORMErrorCode.QUERY_FAILED });
  expect(isRetryableError(failure)).toBe(false);
});
