// Fixture (h-runtime) — a Worker that migrates a Postgres estate using the
// tree-shakable runtime-only entry (`viborm/migrations/postgres/runtime`),
// mirroring `pg-migrations-worker.mjs` with zero DDL/authoring code.

import {
  applyMigrations,
  getMigrationStatus,
  ObjectStoreEstateStorage,
} from "../../dist/migrations/postgres/runtime.mjs";
import { createClient } from "../../dist/pg.mjs";
import { s } from "../../dist/schema.mjs";

const user = s.model({
  id: s.string().id(),
  email: s.string().unique(),
  createdAt: s.dateTime().now(),
  posts: s.toMany(() => post),
});

const post = s.model({
  id: s.string().id(),
  title: s.string(),
  authorId: s.string(),
  author: s
    .toOne(() => user)
    .fields("authorId")
    .references("id"),
});

export default {
  async fetch(_request, env) {
    const db = createClient({
      schema: { user, post },
      databaseUrl: env.DATABASE_URL,
    });
    const options = {
      storage: new ObjectStoreEstateStorage(env.MIGRATION_STORE),
    };
    const status = await getMigrationStatus(db, options);
    if (status.pending.length === 0) return Response.json(status);
    return Response.json(await applyMigrations(db, options));
  },
};
