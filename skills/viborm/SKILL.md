---
name: viborm
description: Write, review or debug code that uses the VibORM TypeScript ORM. Use when a project depends on `viborm`, when a file imports `viborm` or `viborm/*`, or when a task touches a `viborm.config.ts`, an `s.model(...)` schema, a VibORM client, its extensions or its migrations.
---

# VibORM

A TypeScript ORM with no code generation: models are values, and every query is
typed from them. Its client reads like Prisma's and its schema like a builder's,
so knowledge of Prisma or Drizzle gives calls that look right and are not. Use
this skill for what differs.

## Trust the installed package

The installed declarations are the authority. This skill and your memory are not.

- An import `viborm/<entry>` is declared in
  `node_modules/viborm/dist/<entry>.d.mts`, and `viborm` in
  `node_modules/viborm/dist/index.d.mts`. A declaration may re-export from a
  neighbouring file: follow it.
- `exports` in `node_modules/viborm/package.json` lists every entry. One that is
  not there does not exist.
- Write the call, then run the project's type check. Most invented options and
  misspelled keys are compile errors. Do not silence one with `any` or a cast.

## The shape of an application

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
  published: s.boolean().default(false),
  createdAt: s.dateTime().now(),
  authorId: s.string(),
  author: s.toOne(() => user).fields("authorId").references("id"),
});

const db = createClient({
  schema: { user, post },
  databaseUrl: process.env.DATABASE_URL,
});

const ada = await db.user.create({
  data: { email: "ada@example.com", posts: { create: { title: "Hello" } } },
  include: { posts: true },
});

const latest = await db.post.findMany({
  where: { authorId: ada.id, title: { contains: "hello", mode: "insensitive" } },
  orderBy: { createdAt: "desc" },
  take: 10,
});
```

The database has no tables until `viborm push` (development) or `viborm migrate`
(production) runs.

## Rules

1. **Nothing is generated.** There is no `generate` step for the client, no
   schema file in another language and no generated client folder. Editing a model
   changes the types at once.
2. **Two relation factories.** `s.toOne(() => model)` and
   `s.toMany(() => model)`. The pair decides one-to-one, one-to-many or
   many-to-many. Both sides must be declared, and one side of a foreign-key pair
   calls `.fields(...).references(...)`.
3. **A nullable foreign key is the optional relation.** Ordinary relations have
   no `.optional()` and no `.unique()`.
4. **`createClient` comes from the driver's entry** (`viborm/pg`,
   `viborm/sqlite3`, `viborm/d1`…) and refuses an option it does not read.
5. **One way to extend a client:** `client.$extends(extension)`, where the value
   comes from `extension(name, ...parts)` or an official extension. It takes no
   object literal and returns a new client.
6. **Bulk writes return `{ count }`**, or rows when the call has a `select`.
   There is no `createManyAndReturn` or `updateManyAndReturn`.
7. **`exist`, not `exists`**, answers a boolean.
8. **Decimals are exact.** Write `Decimal` or a string, never a JavaScript
   number, and compare with `.eq()`.
9. **Raw SQL binds.** `` db.$queryRaw`… ${value}` `` is safe. A plain string goes
   to `$queryRawUnsafe`, never with user input.
10. **Never pass a request body as `where` or `data`.** Operators are part of the
    value: `{ password: { not: "" } }` is a valid filter.

## Do not write these

Each line is a compile error, and the comment gives the replacement.

```ts
// @ts-expect-error Relations are s.toOne and s.toMany.
s.oneToMany(() => post);
// @ts-expect-error A nullable foreign key makes the relation optional.
s.toOne(() => user).optional();
// @ts-expect-error The pair makes a to-one unique, not a modifier.
s.toOne(() => user).unique();
// @ts-expect-error Junction columns are .source(...) and .target(...).
s.toMany(() => post).A("postId");
// @ts-expect-error A decimal states its precision and scale.
s.decimal();
// @ts-expect-error Use createMany with a `select`.
db.post.createManyAndReturn({ data: [{ title: "a", authorId: ada.id }] });
// @ts-expect-error Use exist.
db.post.exists({ where: { published: true } });
// @ts-expect-error $extends takes a value built by extension(name, ...parts).
db.$extends({ name: "timing", query: {} });
```

## Read next

Open only the file the task needs.

| Task | File |
| --- | --- |
| Install, connect, choose or tune a driver, read a warehouse | [setup-and-drivers.md](references/setup-and-drivers.md) |
| Models, scalars, native types, keys, relations, indexes, views | [schema.md](references/schema.md) |
| Reads, filters, selection, pagination, aggregates, raw SQL | [queries.md](references/queries.md) |
| Writes, nested writes, transactions, errors | [writes-and-transactions.md](references/writes-and-transactions.md) |
| Soft delete, permissions, cache, hooks, your own extension | [extensions.md](references/extensions.md) |
| Push, migration history, existing databases, the CLI | [migrations.md](references/migrations.md) |
