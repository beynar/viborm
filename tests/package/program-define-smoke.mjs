/**
 * The built compiler writes the plan the built runner reads.
 *
 * Each is its own entry whose internal property names the build shortens, and
 * the plan between them is JSON: a key one of them shortened answers otherwise
 * than the client does.
 */
import {
  deepStrictEqual,
  match,
  rejects,
  strictEqual,
  throws,
} from "node:assert/strict";
import Database from "better-sqlite3";
import { s } from "../../dist/index.mjs";
import { permissions } from "../../dist/permissions.mjs";
import { run, runMany, sqliteSend } from "../../dist/program/run.mjs";
import { checkPrograms, define } from "../../dist/program.mjs";
import { softDelete } from "../../dist/soft-delete.mjs";
import { createClient } from "../../dist/sqlite3.mjs";
import { v } from "../../dist/validation.mjs";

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

const account = s
  .model({
    id: s.string().id(),
    ownerId: s.string(),
    balance: s.int(),
    touchedAt: s.dateTime().updatedAt(),
  })
  .map("accounts");
const transfer = s
  .model({
    id: s.string().id().ulid(),
    amount: s.int(),
    actorId: s.string(),
  })
  .map("transfers");

const raw = new Database(":memory:");
raw.exec(`
  CREATE TABLE authors (id INTEGER PRIMARY KEY, name TEXT, price INTEGER, big INTEGER, at TEXT, meta TEXT, role TEXT);
  CREATE TABLE posts (id INTEGER PRIMARY KEY, title TEXT, authorId INTEGER);
  CREATE TABLE accounts (id TEXT PRIMARY KEY, ownerId TEXT, balance INTEGER, touchedAt TEXT);
  CREATE TABLE transfers (id BLOB PRIMARY KEY, amount INTEGER, actorId TEXT);
  INSERT INTO posts VALUES (1, 'a', 1), (2, 'b', 1), (3, 'c', 2);
`);
const db = createClient({
  schema: { author, post, account, transfer },
  client: raw,
});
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
  const plan = JSON.parse(JSON.stringify(program.plan));
  deepStrictEqual(await program(inputs), expected);
  deepStrictEqual(await run(sqliteSend(raw), plan, inputs), expected);
};

const listed = define(
  db,
  {
    input: {
      names: "string[]",
      role: { type: "enum", values: ["admin", "editor"], optional: true },
      by: "order",
      take: "int?",
      last: "int",
    },
  },
  ({ db, input }) =>
    db.author.findMany({
      where: {
        name: { in: input.names },
        OR: [{ role: input.role }, { price: "2.25" }],
      },
      orderBy: { name: input.by },
      take: input.take,
      include: { posts: { orderBy: { id: "asc" }, take: input.last } },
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
  define(db, { input: { since: "dateTime" } }, ({ db, input }) =>
    db.author.aggregate({
      where: { at: { gte: input.since } },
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

// What a call leaves out is the plan's to say, in a key of its own.
const standing = define(
  db,
  {
    input: {
      names: { type: "string", list: true, default: ["Ada", "Bob"] },
      by: { type: "order", default: "desc" },
      take: { type: "int", default: 2 },
    },
    server: {
      big: { type: "bigint", default: 2n ** 60n + 1n },
      meta: { type: "json", default: { list: [3] } },
    },
  },
  ({ db, input, server }) =>
    db.author.findMany({
      where: {
        name: { in: input.names },
        big: { gte: server.big },
        NOT: { meta: { equals: server.meta } },
      },
      orderBy: { name: input.by },
      take: input.take,
    })
);
const standingPlan = JSON.parse(JSON.stringify(standing.plan));
deepStrictEqual(
  // A slot that has a default is an object: a pair has no place for it.
  [...standingPlan.inputs, ...standingPlan.bound].map((slot) => slot.default),
  [
    "desc",
    ["Ada", "Bob"],
    2,
    { $t: "bigint", v: `${2n ** 60n + 1n}` },
    { $t: "json", v: '{"list":[3]}' },
  ]
);
for (const [given, server, names] of [
  [undefined, undefined, ["Bob", "Ada"]],
  [{ by: "asc", take: 1 }, {}, ["Ada"]],
  [{ names: ["Cy", "Bob"] }, { meta: "none" }, ["Cy", "Bob"]],
]) {
  const here = await standing(given, server);
  deepStrictEqual(
    here.map(({ name }) => name),
    names
  );
  deepStrictEqual(
    await run(sqliteSend(raw), standingPlan, given, server),
    here
  );
}
throws(
  () =>
    define(
      db,
      { input: { x: { type: "int", default: "nope" } } },
      ({ db, input }) => db.author.findMany({ where: { id: input.x } })
    ),
  /The default of 'x' is none a call could pass: Input 'x' expects a safe integer/
);

throws(
  () =>
    define(db, { input: { x: "string" } }, ({ db, input }) =>
      db.author.findMany({ where: { id: input.x } })
    ),
  /Input 'x' at 'where\.id' is string, and its column takes int/
);

// Three writes, the last of what the first left: all of them, or none.
await db.account.createMany({
  data: [
    { id: "a", ownerId: "ada", balance: 100 },
    { id: "b", ownerId: "bob", balance: 0 },
  ],
});
const transferred = define(
  db,
  { input: { from: "string", to: "string", amount: "int" } },
  ({ db, input, step }) => {
    const debit = step(
      db.account.update({
        where: { id: input.from, balance: { gte: input.amount } },
        data: { balance: { decrement: input.amount } },
      })
    );
    step(
      db.account.update({
        where: { id: input.to },
        data: { balance: { increment: input.amount } },
      })
    );
    return step(
      db.transfer.create({
        data: { amount: input.amount, actorId: debit.ownerId },
      })
    );
  }
);
const { plan: made } = transferred;
strictEqual(transferred.plan, made);
const wired = JSON.parse(JSON.stringify(made));
const inputs = { from: "a", to: "b", amount: 50 };
const ways = [
  () => transferred(inputs),
  () => run(sqliteSend(raw), wired, inputs),
];
for (const call of ways) {
  const { id, ...row } = await call();
  deepStrictEqual(row, { amount: 50, actorId: "ada" });
  deepStrictEqual(id.length, 26);
}
for (const [index, call] of ways.entries())
  await rejects(call, {
    name: index === 0 ? "NotFoundError" : "ProgramError",
  });
const balances = await db.account.findMany({ orderBy: { id: "asc" } });
deepStrictEqual(
  balances.map(({ balance }) => balance),
  [0, 100]
);
deepStrictEqual(await db.transfer.count(), 2);

// Rules and hidden rows are in the plan; who calls is given with each call.
const project = s
  .model({
    id: s.string().id(),
    ownerId: s.string(),
    name: s.string(),
    budget: s.int(),
    deletedAt: s.dateTime().nullable(),
  })
  .map("projects");
raw.exec(
  `CREATE TABLE projects (id TEXT PRIMARY KEY, ownerId TEXT, name TEXT, budget INTEGER, deletedAt TEXT);
   INSERT INTO projects VALUES ('p1', 'ann', 'one', 1, NULL), ('p2', 'bob', 'two', 2, NULL);`
);
const governed = createClient({ schema: { project }, client: raw })
  .$extends(softDelete({ models: { project: { deletedAt: "deletedAt" } } }))
  .$extends(
    permissions({
      actor: v.object({ userId: v.string(), role: v.enum(["admin", "user"]) }),
      models: {
        project: {
          actions: { read: [], edit: ["read"] },
          operations: { update: "edit", delete: "edit" },
          read: {},
          edit: { ownerId: { actor: "userId" } },
          fields: { budget: { read: "edit" } },
        },
      },
    })
  );
const ann = { userId: "ann", role: "user" };
const both = async (program, given, server) => {
  const plan = JSON.parse(JSON.stringify(program.plan));
  return [
    await program(given, server),
    await run(sqliteSend(raw), plan, given, server),
  ];
};
const seen = define(governed, { server: { name: "string" } }, ({ server }) =>
  governed.project.findMany({
    where: { name: { not: server.name } },
    orderBy: { id: "asc" },
    include: { $access: ["edit"] },
  })
);
deepStrictEqual("with" in listed, false);
const asAnn = seen.with({ actor: ann, name: "three" });
const visible = await governed.$as(ann).project.findMany({
  where: { name: { not: "three" } },
  orderBy: { id: "asc" },
  include: { $access: ["edit"] },
});
deepStrictEqual(
  visible.map(({ $access }) => $access.edit),
  [true, false]
);
for (const rows of await both(seen, {}, { actor: ann, name: "three" }))
  deepStrictEqual(rows, visible);
deepStrictEqual(await asAnn(), visible);
await rejects(seen.with(null)(), { name: "ValidationError" });

// Its caller and its server name their values apart.
const apart = define(
  db,
  { input: { id: "int" }, server: { id: "int" } },
  ({ db, input, server }) =>
    db.author.findMany({
      where: { id: { gte: input.id, lte: server.id } },
      select: { id: true },
      orderBy: { id: "asc" },
    })
);
for (const rows of await both(apart, { id: 2 }, { id: 3 }))
  deepStrictEqual(rows, [{ id: 2 }, { id: 3 }]);

const gated = define(governed, { input: { id: "string" } }, ({ input }) =>
  governed.project.findUnique({ where: input, select: { budget: true } })
);
deepStrictEqual(await both(gated, { id: "p1" }, { actor: ann }), [
  { budget: 1 },
  { budget: 1 },
]);
const gatedPlan = JSON.parse(JSON.stringify(gated.plan));
const unread = await governed
  .$as(ann)
  .project.findUnique({ where: { id: "p2" }, select: { budget: true } })
  .catch(({ name, message }) => ({ name, message }));
await rejects(gated({ id: "p2" }, { actor: ann }), unread);
await rejects(run(sqliteSend(raw), gatedPlan, { id: "p2" }, { actor: ann }), {
  name: "ProgramError",
  code: "FORBIDDEN",
});
await rejects(run(sqliteSend(raw), gatedPlan, { id: "p1", actor: ann }), {
  name: "ProgramError",
});

// Who calls is judged whole: the keys its schema has, and what each holds.
const refusedActors = [
  { ...ann, isSuspended: true },
  { ...ann, role: "root" },
  { userId: "ann" },
];
for (const actor of refusedActors) {
  await rejects(gated({ id: "p1" }, { actor }), { name: "ValidationError" });
  await rejects(run(sqliteSend(raw), gatedPlan, { id: "p1" }, { actor }), {
    name: "ProgramError",
    code: "INVALID_INPUT",
  });
}
throws(
  () => define(governed, () => governed.$as(ann, []).project.deleteMany()),
  /Define a program on the unbound client/
);

// Several plans in one send, each answering as it does alone, or named by its place.
const countPlan = JSON.parse(
  JSON.stringify(define(db, ({ db }) => db.author.count()).plan)
);
let sends = 0;
const counted = (batch) => {
  sends++;
  return sqliteSend(raw)(batch);
};
deepStrictEqual(
  await runMany(counted, [
    [gatedPlan, { id: "p1" }, { actor: ann }],
    [countPlan],
  ]),
  [
    await run(sqliteSend(raw), gatedPlan, { id: "p1" }, { actor: ann }),
    await run(sqliteSend(raw), countPlan),
  ]
);
strictEqual(sends, 1);
await rejects(
  runMany(counted, [[countPlan], [gatedPlan, {}, { actor: ann }]]),
  {
    name: "ProgramError",
    code: "INVALID_INPUT",
    step: 1,
    meta: { plan: 1 },
    message: /^Plan 1: /,
  }
);
strictEqual(sends, 1);

const removed = define(governed, { input: { id: "string" } }, ({ input }) =>
  governed.project.delete({ where: input, select: { id: true } })
);
const removal = JSON.parse(JSON.stringify(removed.plan));
await rejects(run(sqliteSend(raw), removal, { id: "p2" }, { actor: ann }), {
  name: "ProgramError",
  code: "NOT_FOUND",
});
deepStrictEqual(
  await run(sqliteSend(raw), removal, { id: "p1" }, { actor: ann }),
  { id: "p1" }
);
for (const rows of await both(seen, {}, { actor: ann, name: "three" }))
  deepStrictEqual(
    rows.map(({ id }) => id),
    ["p2"]
  );
deepStrictEqual(raw.prepare("SELECT count(*) AS n FROM projects").get(), {
  n: 2,
});

// v2 expressiveness across built entries: composite answers, `when`, `match`, and `type: "rows"` + `each()`.
const expressive = define(
  db,
  {
    input: {
      mode: { type: "enum", values: ["write", "read"] },
      extra: {
        type: "rows",
        optional: true,
        fields: {
          id: "int",
          title: "string",
          authorId: { type: "int", default: 1 },
        },
      },
    },
  },
  ({ db, input, step, when, match, each }) => {
    const written = match(input.mode, {
      write: () =>
        when(input.extra, (rows) =>
          db.post.createMany({
            data: each(rows, (row) => ({
              id: row.id,
              title: row.title,
              authorId: row.authorId,
            })),
          })
        ),
      read: () => step(db.post.count()),
    });
    const total = step(db.post.count());
    return { written, total };
  }
);
strictEqual(expressive.plan.v, 2);
const expressivePlan = JSON.parse(JSON.stringify(expressive.plan));
deepStrictEqual(await expressive({ mode: "read" }), { written: 3, total: 3 });
deepStrictEqual(await run(sqliteSend(raw), expressivePlan, { mode: "read" }), {
  written: 3,
  total: 3,
});
deepStrictEqual(
  await run(sqliteSend(raw), expressivePlan, {
    mode: "write",
    extra: [
      { id: 10, title: "ten" },
      { id: 11, title: "eleven", authorId: 2 },
    ],
  }),
  { written: { count: 2 }, total: 5 }
);
deepStrictEqual(await expressive({ mode: "write" }), {
  written: undefined,
  total: 5,
});
raw.close();

// What a plan is made of, as a build compares it with the one it stored.
const HASH = /^[0-9a-f]{64}$/;
for (const hash of [wired.id, wired.schemaHash, wired.rulesHash])
  match(hash, HASH);
deepStrictEqual(wired.tables, {
  read: ["accounts"],
  write: ["accounts", "transfers"],
});
const checked = checkPrograms(
  db,
  {
    transferred: () => transferred,
    counted: (on) => define(on, () => on.author.count()),
    broken: () =>
      define(db, { input: { unused: "int" } }, ({ db }) => db.post.count()),
  },
  { transferred: wired, gone: wired }
);
deepStrictEqual(
  checked.entries.map(({ name, status }) => [name, status]),
  [
    ["transferred", "unchanged"],
    ["counted", "new"],
    ["broken", "broken"],
  ]
);
deepStrictEqual(checked.compiles, false);
deepStrictEqual(
  checked.added.map(({ name }) => name),
  ["counted"]
);
deepStrictEqual(checked.removed, ["gone"]);
throws(
  () => define(db, { from: "string" }, () => db.post.count()),
  /under `input` and `server`, not 'from'/
);
