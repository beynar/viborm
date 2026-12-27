# Migrations

Two separate workflows. Do not mix them on one database.

| | `viborm push` | `viborm migrate` |
| --- | --- | --- |
| For | development, tests, prototypes | production, teams |
| Compares | the models with the live database | the models with the parent state's snapshot |
| Leaves | no history | an immutable state to commit, a marker and a ledger |

Both read `viborm.config.ts` (see [setup](setup-and-drivers.md#the-clis-configuration))
and `.env`. The CLI runs on Node and needs no `tsx`.

## Commands

```bash
viborm check                        # validate the schema, no database needed
viborm check --db                   # also audit how SQLite stores times and decimals
viborm push --dry-run               # preview the live synchronization
viborm push --yes                   # apply it when nothing is destructive

viborm migrate generate --name add-users   # publish the next state
viborm migrate check                # validate the history, offline
viborm migrate status --json        # marker, pending path, unfinished attempt
viborm migrate apply --dry-run
viborm migrate apply                # run the pending states
viborm migrate verify               # compare the live schema with the recorded state
viborm migrate down --dry-run       # preview a rollback

viborm pull --json --out schema.json       # read an existing database
```

`viborm check --db` audits SQLite databases only. To find drift elsewhere, use
`viborm migrate verify`.

## How the history works

A migration is a **state** in a graph, named by the hash of its content: a schema
snapshot, reviewed SQL and its parent states. The database holds one marker, its
current state. There is no numbered folder, no timestamp order and no shadow
database.

- **Never edit, rename or reorder files under the migrations directory.** `apply`
  authenticates every byte. Change the models and generate a new state.
- Commit the whole directory. Two branches that each added a state make two leaves:
  run `migrate generate` again to converge them. Do not merge files by hand.
- `apply` refuses when the live schema has drifted (`V11014`). Find who changed it.
  Do not delete the marker or the control tables.
- `migrate generate` refuses an ambiguous rename instead of guessing, and a
  destructive change without an approval (`V11017`).
- A data migration is a manual transition: `migrate generate --custom ./file.ts`,
  or `manualMigration` in the API. Generated SQL cannot be edited to add one.
- An interrupted `apply` is closed with `migrate resolve` (`--complete`,
  `--rolled-back` or `--retry`), after proving the live state.

## Destructive changes

`--accept-data-loss` approves the plan as shown, and `--force-reset` rebuilds the
database from nothing. **Show the dry run to the user and get their agreement before
using either.** A failure is not a reason to reach for them.

Answer renames and approvals in the configuration, so that every run gives the same
plan:

```ts
import { s } from "viborm";
import { defineConfig } from "viborm/config";
import { createClient } from "viborm/pg";

const user = s.model({ id: s.string().id().ulid(), fullName: s.string() });
const client = createClient({
  schema: { user },
  databaseUrl: process.env.DATABASE_URL,
});

export default defineConfig({
  client,
  migrations: {
    dir: "./migrations",
    resolve: (change) => {
      if (
        change.type === "ambiguous" &&
        change.oldName === "name" &&
        change.newName === "fullName"
      )
        return change.rename();
      // A change left unanswered refuses the plan.
      return undefined;
    },
  },
});
```

A new required column on a table with rows needs a literal `.default(value)`, or
three steps: add it nullable, fill it, then require it.

## From code

```ts
import { createMigrationClient } from "viborm/migrations/postgres";
import { createFsStorageWriter } from "viborm/migrations/storage/fs";

const migrations = createMigrationClient(client, {
  storage: createFsStorageWriter("./migrations"),
});

const status = await migrations.status();
if (status.pending.length > 0) await migrations.apply();

// Tests: synchronize an empty database, with no history.
await createMigrationClient(client).push();
```

- Import the dialect's entry (`viborm/migrations/postgres`,
  `viborm/migrations/mysql`, `viborm/migrations/sqlite`): `viborm/migrations`
  carries them all.
- `viborm/migrations/postgres/runtime` and its siblings only apply and verify, for a
  server or a Worker that ships a history.
- Without `storage`, the client has `push` and `log` only.

## What each driver allows

- PostgreSQL and SQLite apply a state in a transaction. **MySQL commits each DDL
  statement**, so a failure can leave a part applied, which `status` reports.
- Neon HTTP applies transactional states but cannot `push`. D1, libSQL and
  PlanetScale refuse every change to the database: only offline commands, reads and
  previews run there.
- Migrate over a **direct** connection. Effectful commands refuse Neon's `-pooler`
  hosts and Hyperdrive.
- Warehouse databases are read-only and have no migration.

## An existing database

1. `viborm pull --json` writes a schema document and reports what it leaves out. It
   writes JSON, not TypeScript. Load it with `parseSchema` of `viborm/schema/json`,
   or use it to write the models.
2. Run `viborm push --dry-run` until it plans nothing.
3. Run `viborm migrate generate --name initial`, then
   `viborm migrate baseline --to initial`. The baseline records the state without
   running SQL, and only when the live schema equals it.
