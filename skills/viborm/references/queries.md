# Queries

Operations: `findUnique`, `findUniqueOrThrow`, `findFirst`, `findFirstOrThrow`,
`findMany`, `count`, `exist`, `aggregate`, `groupBy`. A call is lazy: it runs when
awaited or passed to `$transaction([...])`, and a call without `await` never runs.

```ts
import { s } from "viborm";
import { createClient } from "viborm/pg";

const user = s.model({
  id: s.string().id().ulid(),
  email: s.string().unique(),
  name: s.string().nullable(),
  posts: s.toMany(() => post),
});

const post = s.model({
  id: s.string().id().ulid(),
  title: s.string(),
  views: s.int().default(0),
  published: s.boolean().default(false),
  createdAt: s.dateTime().now(),
  updatedAt: s.dateTime().updatedAt(),
  authorId: s.string(),
  author: s.toOne(() => user).fields("authorId").references("id"),
  parentId: s.string().nullable(),
  parent: s.toOne(() => post).fields("parentId").references("id"),
  replies: s.toMany(() => post),
});

const db = createClient({
  schema: { user, post },
  databaseUrl: process.env.DATABASE_URL,
});
```

## Filters

```ts
const drafts = await db.post.findMany({
  where: {
    published: false,
    views: { gte: 10 },
    title: { contains: "orm", mode: "insensitive" },
    author: { is: { email: { endsWith: "@example.com" } } },
    OR: [{ parentId: null }, { replies: { some: { published: true } } }],
    // A column against another column of the same row.
    updatedAt: { gt: (ctx) => ctx.fields.createdAt },
  },
});

const taken = await db.user.exist({ where: { email: "ada@example.com" } });
```

- To-one relations filter with `is` and `isNot`, to-many with `some`, `every` and
  `none`. `every` also matches a row with no related row.
- `not: value` negates. There is no `ne`, `like`, `ilike`, `eq()` or `and()`.
- An `undefined` value drops its key. A read then returns more rows, and
  `updateMany` or `deleteMany` refuses the call when nothing is left of `where`.
  Validate required values first.
- `findUnique` needs a unique field or a whole compound key, never `null`, and may
  add other filters beside it.
- `isNot: P` keeps a related row whose compared field is `NULL`. Write
  `is: { NOT: P }` to drop it.

## Selection

`select` returns only what it names, and `include` adds relations to every scalar.
They cannot be used together at one level. `omit` takes fields away from either.

```ts
const authors = await db.user.findMany({
  select: {
    id: true,
    _count: { select: { posts: true } },
    posts: {
      where: { published: true },
      orderBy: { createdAt: "desc" },
      take: 5,
      select: { id: true, title: true },
    },
  },
});

const withoutEmail = await db.user.findMany({ omit: { email: true } });
```

Relations load in the statement of the read. Use `include` or `select`, not one
query per row.

Name result types from the models, never by hand:

```ts
import type { OperationPayload, OperationResult } from "viborm/client";

// The payload is optional, and so is its `where`: hence two NonNullable.
type FindPosts = NonNullable<OperationPayload<"findMany", typeof post>>;
type PostWhere = NonNullable<FindPosts["where"]>;
type PostTitle = OperationResult<
  "findMany",
  typeof post,
  { select: { title: true } }
>[number];

const titles = (where: PostWhere): Promise<PostTitle[]> =>
  db.post.findMany({ where, select: { title: true } });
```

There is no `Prisma` namespace and no `$inferSelect`. For a client whose extensions
change results, use `Awaited<ReturnType<typeof loadPosts>>`.

## Order and pages

```ts
const pageAfter = (lastId: string) =>
  db.post.findMany({
    orderBy: [{ createdAt: "desc" }, { title: "asc" }],
    cursor: { id: lastId },
    skip: 1, // the cursor's own row
    take: 20,
  });

const busiest = await db.user.findMany({
  orderBy: { posts: { _count: "desc" } },
  take: 10,
});
```

`limit` and `offset` do not exist on reads: use `take` and `skip`. A cursor that
matches no row gives an empty page. The primary key is added as the last order.

## Streaming on PostgreSQL

Pass an unawaited `findMany()` to `stream` or `streamBatches` from
`viborm/postgres/stream` to read through a PostgreSQL cursor instead of buffering
every row at once:

```ts
import { stream, streamBatches } from "viborm/postgres/stream";

for await (const post of stream(
  db.post.findMany({ where: { published: true }, orderBy: { id: "asc" } }),
  { batch: 500 }
)) {
  void post.title;
}

for await (const batch of streamBatches(db.post.findMany(), { batch: 500 })) {
  void batch.length;
}
```

- Works on PostgreSQL drivers with interactive transactions (`viborm/pg`,
  `viborm/postgres`, `viborm/pglite`, `viborm/bun-sql`). Refuses `viborm/neon-http`,
  negative `take`, and clients with `around` extensions (such as `cache`).
- Holds one connection and transaction until iteration finishes or breaks. Do not
  await the same operation after passing it to `stream`.

## Aggregates

```ts
const perAuthor = await db.post.groupBy({
  by: ["authorId"],
  where: { published: true },
  _count: true,
  _sum: { views: true },
  having: { views: { _sum: { gt: 100 } } },
  orderBy: { authorId: "asc" },
});

const totals = await db.post.aggregate({ _count: true, _avg: { views: true } });
```

On PostgreSQL, `by` also takes a period: `by: [{ createdAt: "month" }]`, with an
optional `timeZone`.

## Recursive relations

`recurse` on a self relation reads a tree or a chain in one statement. Do not write
a loop, nor nest `include` by hand.

```ts
const thread = (id: string) =>
  db.post.findUnique({
    where: { id },
    select: {
      title: true,
      replies: { recurse: { depth: 3 }, select: { title: true } },
    },
  });

// Rows with a published ancestor.
const underPublished = await db.post.findMany({
  where: { parent: { recurse: true, some: { published: true } } },
});
```

`recurse: true` stops at depth 100, and `{ depth: false }` follows the data to its
end. Two options state facts about the data and change only speed, never rows:
`fewRows: true` in a `select` (each walk reaches few rows) and `selective: true` in
a `where` (few rows match). State one only when it is true and measured.

## Raw SQL

```ts
import { join, sql } from "viborm";

const titles = ["First", "Second"];
const rows = await db.$queryRaw<{ title: string }>`
  SELECT title FROM "post" WHERE views >= ${10}
`;
const affected = await db.$executeRaw`
  UPDATE "post" SET views = 0 WHERE title IN (${join(titles)})
`;
const composed = await db.$queryRaw(sql`SELECT count(*) FROM "post"`);

// @ts-expect-error A string is for $queryRawUnsafe, and never holds user input.
db.$queryRaw('SELECT 1');
```

- The type argument is one row, not an array, and it is not checked.
- Raw SQL names tables and columns as the database does, gets raw driver values, and
  skips extensions: soft delete, permissions and tenancy do not apply. On a governed
  client, read `` FROM ${view.post.$rows("p")} `` to keep its rows.
- `raw(text)` inserts text without binding it. Use an allowlist.
- An id stored as bytes does not match its string here: see
  [Keys](schema.md#keys).
