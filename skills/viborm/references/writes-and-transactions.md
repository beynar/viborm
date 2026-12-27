# Writes and transactions

Operations: `create`, `createMany`, `update`, `updateMany`, `upsert`, `delete`,
`deleteMany`.

```ts
import { s } from "viborm";
import { createClient } from "viborm/pg";

const user = s.model({
  id: s.string().id().ulid(),
  email: s.string().unique(),
  credits: s.int().default(0),
  posts: s.toMany(() => post),
});

const post = s.model({
  id: s.string().id().ulid(),
  title: s.string(),
  authorId: s.string(),
  author: s.toOne(() => user).fields("authorId").references("id"),
  tags: s.toMany(() => tag),
});

const tag = s.model({
  id: s.string().id().ulid(),
  name: s.string().unique(),
  posts: s.toMany(() => post),
});

const db = createClient({
  schema: { user, post, tag },
  databaseUrl: process.env.DATABASE_URL,
});
```

## One row and many

```ts
const ada = await db.user.upsert({
  where: { email: "ada@example.com" },
  create: { email: "ada@example.com" },
  update: { credits: { increment: 1 } },
});

const { count } = await db.user.createMany({
  data: [{ email: "a@example.com" }, { email: "b@example.com" }],
  skipDuplicates: true,
});

// A `select` returns the rows instead of the count.
const updated = await db.user.updateMany({
  where: { credits: { lt: 0 } },
  data: { credits: 0 },
  select: { id: true },
});
```

- `update` and `delete` need a unique `where` and throw `NotFoundError` when no row
  matches. `updateMany` and `deleteMany` count.
- Use `increment`, `decrement`, `multiply` and `divide` instead of reading a value
  and writing it back.
- Use `upsert` instead of `findUnique` then `create`. Its `where` should be the
  unique key alone: a filter that excludes the row leads to the create, which then
  hits the unique key.
- There is no `.returning()`, `.values()`, `.set()` or `onConflictDoNothing()`. A
  write returns its row, shaped by `select`, `include` or `omit`.
- The `select` of a bulk write takes scalars only. Read relations in a second query.

## Nested writes

A nested write sets the foreign keys itself. Prefer one to several calls.

```ts
const written = await db.post.create({
  data: {
    title: "Hello",
    author: { connect: { email: "ada@example.com" } },
    tags: {
      connectOrCreate: [{ where: { name: "orm" }, create: { name: "orm" } }],
    },
  },
  include: { tags: true },
});

await db.user.update({
  where: { email: "ada@example.com" },
  data: {
    posts: {
      update: { where: { id: written.id }, data: { title: "Hello again" } },
      deleteMany: { title: { startsWith: "draft" } },
    },
  },
});
```

- Give the foreign key (`authorId`) or the relation (`author: { connect }`), not
  both.
- `disconnect` exists only where the foreign key is nullable or the relation is
  many-to-many. `set` replaces the links of a to-many, and refuses to drop one whose
  foreign key is required.
- A nested `update`, `delete` or `disconnect` of a row that is not linked throws, and
  the whole write is rolled back.
- `connect`, `connectOrCreate`, `disconnect` and `set` take a unique key alone.
- To-one uses `disconnect: true` and `delete: true`. To-many uses selectors.

## Transactions

```ts
// Later calls use earlier results. Use `tx`, never `db`, inside.
await db.$transaction(
  async (tx) => {
    const author = await tx.user.create({ data: { email: "c@example.com" } });
    await tx.post.create({ data: { title: "First", authorId: author.id } });
  },
  { isolationLevel: "Serializable", timeout: 10_000 }
);

// Independent calls, one atomic unit. Do not await the members.
const [users, posts] = await db.$transaction([
  db.user.count(),
  db.post.findMany({ take: 5 }),
]);
```

- **`viborm/d1` and `viborm/neon-http` have no callback form.** Use the array form or
  one nested write.
- An option a driver cannot honour is refused, not ignored. SQLite drivers accept
  only `Serializable`, and `viborm/postgres` refuses `maxWait`.
- A nested `tx.$transaction` is a savepoint.
- A callback holds its connection: no HTTP call inside.
- Type a helper that takes either client with `TransactionClientOf`:

```ts
import type { TransactionClientOf } from "viborm";

type Db = typeof db | TransactionClientOf<typeof db>;

const rename = (client: Db, id: string, title: string) =>
  client.post.update({ where: { id }, data: { title } });
```

## Errors

Every failure is a `VibORMError` subclass with a stable `code`, exported by `viborm`.

```ts
import { isRetryableError, NotFoundError, UniqueConstraintError } from "viborm";

try {
  await db.user.create({ data: { email: "ada@example.com" } });
} catch (error) {
  if (error instanceof UniqueConstraintError) {
    // Drivers do not all report the constraint's name or columns.
    console.warn("already registered", error.meta.columns);
  } else if (error instanceof NotFoundError || isRetryableError(error)) {
    console.warn("missing, or worth another attempt");
  } else {
    throw error;
  }
}
```

| Class | `code` | Means |
| --- | --- | --- |
| `ValidationError` | `V4001` | the arguments are wrong, and nothing was sent |
| `UniqueConstraintError` | `V3001` | a unique key is taken |
| `ForeignKeyError` | `V3002` | the referenced row is missing, or still referenced |
| `NotFoundError` | `V6001` | `…OrThrow`, `update` or `delete` matched no row |
| `NestedWriteError` | `V7001` and up | a nested target is missing or belongs to another parent |
| `UnsupportedOperationError` | `V8003` | this engine or driver does not express the call |
| `ForbiddenError` | `V13001` | the permissions policy refused |

- `error.prismaCode` gives the Prisma code (`P2002`, `P2025`…) where one matches.
- Retryable does not mean uncommitted. Retry a write only when repeating it is safe.
- On D1 and Neon HTTP, a write that must read between two of its own writes takes
  several atomic batches, and a late failure reports the ones already committed.
