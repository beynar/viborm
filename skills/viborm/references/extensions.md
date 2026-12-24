# Extensions

`client.$extends(extension)` returns a **new** client and leaves the first one
unchanged. Keep the result: calling `$extends` and dropping what it returns does
nothing.

- An extension comes from an official entry or from `extension(name, ...parts)`,
  both imported from `viborm` or `viborm/<entry>`.
- `$extends` takes no object literal, no function of the client, and one extension
  at a time. Chain calls to apply several, each once: a name is unique in a chain.
- There is no `$use`, `$on`, `result`, `query` or `defineExtension`.
- Declare the configuration **inside** the `$extends(...)` call, so that the client's
  schema types the model and field names.
- A transaction client has no `$extends`: extend first, then open the transaction.
- Raw SQL is not filtered, stamped or cached by any extension.

## Official extensions

| Extension | Entry | Adds |
| --- | --- | --- |
| `softDelete` | `viborm/soft-delete` | tombstones, `deleted`, `restore`, `purge` |
| `guards` / `slowQueries` | `viborm/guards` | refuse unbounded reads or unconditioned bulk writes; report slow statements |
| `permissions` | `viborm/permissions` | row and field policy, `$as(actor)`, `$access` |
| `cache` | `viborm/cache` | `$withCache()`, `$invalidate()` |
| `defaultOmit` | `viborm/client` | fields left out of every result |
| `on` | `viborm/on` | your function after a write commits |
| `ordering` | `viborm/ordering` | lists ordered by the user, `move` |
| `instrumentation` | `viborm/instrumentation` | logs and OpenTelemetry spans |

```ts
import { s } from "viborm";
import { cache } from "viborm/cache";
import { MemoryCache } from "viborm/cache/memory";
import { defaultOmit } from "viborm/client";
import { on } from "viborm/on";
import { permissions } from "viborm/permissions";
import { createClient } from "viborm/pg";
import { softDelete } from "viborm/soft-delete";
import { v } from "viborm/validation";

const user = s.model({
  id: s.string().id(),
  email: s.string().unique(),
  passwordHash: s.string(),
  posts: s.toMany(() => post),
});

const post = s.model({
  id: s.string().id(),
  title: s.string(),
  tenantId: s.string(),
  published: s.boolean().default(false),
  authorId: s.string(),
  author: s.toOne(() => user).fields("authorId").references("id"),
  deletedAt: s.dateTime().nullable(),
});

const base = createClient({
  schema: { user, post },
  databaseUrl: process.env.DATABASE_URL,
});
```

### Soft delete

The marker is a nullable `s.dateTime()`. Each option names models of the schema.

```ts
const soft = base.$extends(
  softDelete({ models: { post: { deletedAt: "deletedAt" } } })
);

await soft.post.delete({ where: { id: "p1" } }); // writes the tombstone
await soft.post.findMany({ deleted: "only" }); // the recycle bin
await soft.post.restore({ where: { id: "p1" } });
await soft.post.purgeMany({ where: { deletedAt: { lt: new Date(0) } } });
```

- Do not add `deletedAt: null` to your filters: every read, relation and count skips
  tombstones by default. A filter on `deletedAt` also needs `deleted: "with"`.
- To remove tombstones use `purge` or `purgeMany`. `mode: "hard"` alone deletes live
  rows.
- A tombstone keeps its unique values. For uniqueness among live rows, declare a
  partial unique index (PostgreSQL, SQLite).

### Permissions

```ts
const governed = base.$extends(
  permissions({
    actor: v.object({ userId: v.string(), admin: v.boolean() }),
    models: {
      user: { read: true },
      post: {
        read: { published: true },
        create: { authorId: { actor: "userId" } },
        update: { authorId: { actor: "userId" } },
        delete: { actor: { admin: true } },
      },
    },
  })
);

// Per request, from the server's session and never from the request's body.
const call = governed.$as({ userId: "u1", admin: false });

const row = await call.post.findUnique({
  where: { id: "p1" },
  select: { title: true, $access: ["update"] },
});
const mayEdit = row?.$access.update === true;
```

- A model the policy does not list is closed, and a call without `$as` is refused.
- A row the actor may not touch is a row it cannot find: `NotFoundError`, or an empty
  list. A refused create is a `ForbiddenError`.
- `update` and `delete` each grant `read`. `create` grants nothing.
- `base` still sees every row. Never fall back to it to get past a denial.
- There is no `can` or `assert`: read `$access` and test the boolean.

### Cache, default omit and write hooks

```ts
const app = base
  .$extends(defaultOmit({ user: { passwordHash: true } }))
  .$extends(cache({ driver: new MemoryCache() }))
  .$extends(
    on({
      post: {
        create: (rows) => {
          console.info("created", rows.length);
        },
      },
    })
  );

const cached = await app
  .$withCache({ ttl: "5 minutes" })
  .post.findMany({ where: { published: true } });
await app.$invalidate("post:*");
```

- Only `$withCache()` reads are cached. A write of the cached client clears its whole
  scope. A write through `base`, raw SQL or another program does not: call
  `$invalidate`.
- `MemoryCache` serves one process. On Workers use `CloudflareKVCache` of
  `viborm/cache/cloudflare-kv`.
- `defaultOmit` is presentation: a query can ask for the field again. It is not
  access control.
- A hook of `on` runs after the commit and cannot cancel the write. Its failure goes
  to `onError`. A hook is lost if the process dies, so work that must happen belongs
  in the transaction.

### Guards and slow queries

```ts
import { guards, slowQueries } from "viborm/guards";

const safe = base
  .$extends(
    slowQueries({
      over: 200,
      report: (event) => console.warn(event.durationMs, event.sql),
    })
  )
  .$extends(
    guards({ requireTake: true, maxTake: 500, requireWhere: true })
  );

await safe.post.findMany({ take: 20 });
```

- Apply `guards(...)` last so it inspects patches from earlier extensions. It
  refuses (never clamps) unbounded reads and unconditioned `updateMany` /
  `deleteMany`, including nested relations.
- `guards` is a safety rail, not authorization: use `viborm/permissions` for
  access control. Raw SQL is not checked by `guards` (it is observed by
  `slowQueries`).

## Your own extension

Choose the narrowest part.

| Need | Part |
| --- | --- |
| Refuse a call or change its arguments | `call` |
| Time, wrap or answer a call | `around` |
| Observe statements, transactions and connections | `unit` |
| Accept a new argument | `args` |
| Filter or judge the rows of every call, nested ones included | `rule` |
| Fill values, a default order or a default omission | `defaults` |
| Add methods to the client, to a model | `methods`, `modelMethods` |
| Add a field computed from a row | `fields` |

```ts
import {
  accepts,
  arg,
  args,
  around,
  defaults,
  extension,
  rule,
} from "viborm";

const timing = extension(
  "timing",
  around(() => async (run) => {
    const startedAt = performance.now();
    const value = await run();
    console.debug("took", performance.now() - startedAt);
    return value;
  })
);

const tenancy = extension(
  "tenancy",
  args({ tenant: accepts(v.string()).required(["post"]) }),
  rule({
    post: {
      root: { tenantId: arg("tenant") },
      related: { tenantId: arg("tenant") },
    },
  }),
  defaults({ post: { create: { tenantId: arg("tenant") } } })
);

const scoped = base.$extends(tenancy).$extends(timing);
await scoped.post.findMany({ tenant: "acme" });
```

- `.required()` is checked when the call runs: a call without `tenant` type-checks,
  then throws a `ValidationError` before anything is sent.
- Filter with `rule`, not by editing `where` in a `call`: only a rule also covers
  `include`, relation filters, nested writes and counts.
- An `around` on a write calls `run()` exactly once, and its answer cannot replace a
  failure.
- What a `unit` handler throws fails the call, so contain an observer's errors.
- A tenancy rule keeps a call inside the tenant it names. The server decides which
  tenant that is, and `permissions` decides who may name it.
