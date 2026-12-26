/**
 * The built compiler writes the plan the built runner reads.
 *
 * Each is its own entry whose internal property names the build shortens, and
 * the plan between them is JSON: a key one of them shortened answers otherwise
 * than the client does.
 */
import { deepStrictEqual, throws } from "node:assert/strict";
import Database from "better-sqlite3";
import { s } from "../../dist/index.mjs";
import { run, sqliteSend } from "../../dist/program/run.mjs";
import { define, input } from "../../dist/program.mjs";
import { createClient } from "../../dist/sqlite3.mjs";

const author = s
  .model({
    id: s.int().id(),
    name: s.string(),
    price: s.decimal({ precision: 10, scale: 2 }),
    big: s.bigInt(),
    at: s.dateTime(),
    meta: s.json().nullable(),
    role: s.enum(["admin", "editor"]),
    posts: s.toMany(() => post),
  })
  .map("authors");
const post = s
  .model({
    id: s.int().id(),
    title: s.string(),
    authorId: s.int(),
    author: s
      .toOne(() => author)
      .fields("authorId")
      .references("id"),
  })
  .map("posts");

const raw = new Database(":memory:");
raw.exec(`
  CREATE TABLE authors (id INTEGER PRIMARY KEY, name TEXT, price INTEGER, big INTEGER, at TEXT, meta TEXT, role TEXT);
  CREATE TABLE posts (id INTEGER PRIMARY KEY, title TEXT, authorId INTEGER);
  INSERT INTO posts VALUES (1, 'a', 1), (2, 'b', 1), (3, 'c', 2);
`);
const db = createClient({ schema: { author, post }, client: raw });
for (const [id, name] of [
  [1, "Ada"],
  [2, "Bob"],
  [3, "Cy"],
]) {
  await db.author.create({
    data: {
      id,
      name,
      price: `${id}.25`,
      big: 2n ** 60n + BigInt(id),
      at: new Date(id * 1000),
      meta: { list: [id] },
      role: id === 1 ? "admin" : "editor",
    },
  });
}

const alike = async (program, inputs, direct) => {
  const expected = await direct;
  const plan = JSON.parse(JSON.stringify(program.compile()));
  deepStrictEqual(await program(inputs), expected);
  deepStrictEqual(await run(sqliteSend(raw), plan, inputs), expected);
};

const listed = define(
  db,
  {
    names: input.string().list(),
    role: input.enum(["admin", "editor"]).optional(),
    by: input.order(),
    take: input.int().optional(),
    last: input.int(),
  },
  ({ names, role, by, take, last }) =>
    db.author.findMany({
      where: { name: { in: names }, OR: [{ role }, { price: "2.25" }] },
      orderBy: { name: by },
      take,
      include: { posts: { orderBy: { id: "asc" }, take: last } },
    })
);
await alike(
  listed,
  { names: ["Ada", "Bob", "Cy"], by: "desc", take: -2, last: -1 },
  db.author.findMany({
    where: {
      name: { in: ["Ada", "Bob", "Cy"] },
      OR: [{ role: undefined }, { price: "2.25" }],
    },
    orderBy: { name: "desc" },
    take: -2,
    include: { posts: { orderBy: { id: "asc" }, take: -1 } },
  })
);
await alike(
  listed,
  { names: ["Ada", "Bob"], role: "admin", by: "asc", last: 2 },
  db.author.findMany({
    where: {
      name: { in: ["Ada", "Bob"] },
      OR: [{ role: "admin" }, { price: "2.25" }],
    },
    orderBy: { name: "asc" },
    include: { posts: { orderBy: { id: "asc" }, take: 2 } },
  })
);

await alike(
  define(db, { since: input.dateTime() }, ({ since }) =>
    db.author.aggregate({
      where: { at: { gte: since } },
      _sum: { price: true, big: true },
      _count: true,
    })
  ),
  { since: new Date(2000) },
  db.author.aggregate({
    where: { at: { gte: new Date(2000) } },
    _sum: { price: true, big: true },
    _count: true,
  })
);

throws(
  () =>
    define(db, { x: input.string() }, ({ x }) =>
      db.author.findMany({ where: { id: x } })
    ),
  /Input 'x' at 'where\.id' is string, and its column takes int/
);
raw.close();
