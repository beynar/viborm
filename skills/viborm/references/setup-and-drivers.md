# Setup and drivers

## Connect

Import `createClient` from the entry of the installed database library. Each
entry takes `schema`, the client options, and its own connection options.

```ts
import { s } from "viborm";
import { createClient } from "viborm/pg";

const user = s.model({
  id: s.string().id().ulid(),
  email: s.string().unique(),
});
const schema = { user };

export const db = createClient({
  schema,
  databaseUrl: process.env.DATABASE_URL,
});
```

| Entry | Library to install | Connection option | Callback `$transaction` |
| --- | --- | --- | --- |
| `viborm/pg` | `pg` | `databaseUrl`, `pool` or `options` | yes |
| `viborm/postgres` | `postgres` | `databaseUrl`, `client` or `options` | yes |
| `viborm/pglite` | `@electric-sql/pglite` | `dataDir` or `client` | yes |
| `viborm/bun-sql` | none (Bun) | `databaseUrl`, `client` or `options` | yes |
| `viborm/neon-http` | `@neondatabase/serverless` | `databaseUrl` | **no**, array form only |
| `viborm/mysql2` | `mysql2` | `databaseUrl`, `pool` or `options` | yes |
| `viborm/planetscale` | `@planetscale/database` | `databaseUrl`, `client` or `options` | yes |
| `viborm/sqlite3` | `better-sqlite3` | `dataDir`, **not** `databaseUrl` | yes |
| `viborm/bun-sqlite` | none (Bun) | `dataDir` or `client` | yes |
| `viborm/libsql` | `@libsql/client` | `databaseUrl` and `authToken`, or `dataDir` | yes |
| `viborm/d1` | none (Workers) | `database`, the binding or a session | **no**, array form only |
| `viborm/durable-object` | none (Workers) | `storage`, the object's `ctx.storage` | yes |
| `viborm/surrealdb` | `surrealdb` | `url`, `namespace`, `database`, `authentication` | read its declarations |

Rules:

- An unknown option fails with a `ClientInitializationError` that names it. So
  does a `databaseUrl` that is `undefined` because its variable is unset.
- `schema` holds models only. Do not pass `import * as schema` from a module that
  also exports enums or helpers: list the models.
- Create one client per process and reuse it. On Workers, create it per request
  from the binding, except in a Durable Object, which keeps one for its life.
- A pool or client you pass stays yours: `$disconnect()` does not close it. Put an
  `error` listener on a supplied `pg` pool, or an idle failure ends the process.
- `namespace` selects the PostgreSQL schema or the MySQL database. Generated SQL is
  always qualified and never reads `search_path`.
- `pgvector: true` is needed for `s.vector()` on PostgreSQL, and `postgis: true`
  for `s.point()`. Neither option installs the database extension.
- VibORM ships ESM only. Use `strict`, `skipLibCheck` and a `moduleResolution` of
  `bundler` or `nodenext`.

On Cloudflare D1 the client is built from the request's binding:

```ts
import { createClient as createD1Client, type D1DriverOptions } from "viborm/d1";

interface Env {
  DB: D1DriverOptions["database"];
}

export default {
  async fetch(_request: Request, env: Env) {
    const client = createD1Client({ schema, database: env.DB });
    return Response.json(await client.user.findMany());
  },
};
```

## The CLI's configuration

`viborm.config.ts`, at the project root, exports the same client the application
uses:

```ts
import { defineConfig } from "viborm/config";

export default defineConfig({
  client: db,
  migrations: { dir: "./migrations" },
});
```

## Performance options

All are off by default. Turn one on for a measured reason.

```ts
const tuned = createClient({
  schema,
  databaseUrl: process.env.DATABASE_URL,
  // PostgreSQL drivers `viborm/pg` and `viborm/postgres`: a statement is
  // prepared from the second time it is sent.
  namedStatements: true,
  // Every driver: findUnique calls of one tick share one read (GraphQL N+1).
  findUniqueBatching: true,
});

// Per call: name a heavy read at its first sending, or keep one unnamed.
await tuned.user.findMany({ where: { email: { startsWith: "a" } }, named: false });
```

- `namedStatements` also takes `{ max: 50 }` or `"explicit"` (only calls with
  `named: true`). Behind PgBouncer in transaction mode it needs
  `max_prepared_statements` of at least `max`. Leave it off on a pooler that keeps
  no prepared statements.
- With a client per request (Workers, Hyperdrive), only `named: true` on the call
  names anything: no statement is seen twice.
- `findUniqueBatching` runs the shared read in the first caller's async context.
  Leave it off when one client serves several requests and a driver or a trace
  reads `AsyncLocalStorage`. Calls inside `$transaction` are never merged.
- `recurse: { fewRows: true }` and `recurse: { selective: true }` are opt-ins of
  recursive reads: see [queries.md](queries.md#recursive-relations).

## Read-only warehouses

`viborm/snowflake`, `viborm/bigquery` and `viborm/clickhouse` read, and nothing
else. Writes, `$transaction`, `push` and `migrate` are refused before anything is
sent. They use `fetch` and need no vendor SDK.

Declare the tables with `.readOnly()`: the write methods leave the client's type,
and the model needs no key.

```ts
import { createClient as createClickHouseClient } from "viborm/clickhouse";

const event = s
  .model({
    city: s.string(),
    amount: s.decimal({ precision: 20, scale: 2 }),
    occurredAt: s.dateTime(),
  })
  .readOnly()
  .map("events");

const warehouse = createClickHouseClient({
  schema: { event },
  url: "https://clickhouse.example.com:8443",
  database: "analytics",
  username: "reporting",
  password: process.env.CLICKHOUSE_PASSWORD,
});

const byCity = await warehouse.event.groupBy({
  by: ["city"],
  _sum: { amount: true },
});

// @ts-expect-error A read-only model has no write.
warehouse.event.create({ data: {} });
```

- **ClickHouse is flat.** Filters, order, `skip`/`take`, counts, aggregates and
  `groupBy` work. `include`, relation filters and `cursor` do not: use a database
  view or `$queryRaw` for a join.
- **Snowflake and BigQuery read relations** with `include` and nested `where`,
  `orderBy`, `take` and `skip`. Each relation is one windowed page of the whole
  related table, so filter it. Recursion, nested `cursor` or `distinct`, and
  relation aggregates are refused.
- These databases do not enforce keys. Declare `.id()` or `.unique()` only when the
  data really is unique.
- Snowflake stores unquoted names in upper case, so map them: `.map("ORDERS")`.
- `$queryRaw` sends your SQL as written, so give the account read-only grants.

Build the schema of existing tables from the catalog rather than by hand:
`introspectSchema({ driver })` of `viborm/schema/introspect`, then
`parseSchema(document)` of `viborm/schema/json`.
