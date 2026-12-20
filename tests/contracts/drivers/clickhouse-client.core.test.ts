import { createClient } from "@drivers/clickhouse";
import { FeatureNotSupportedError, UnsupportedOperationError } from "@errors";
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
