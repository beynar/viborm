/**
 * Type probes for `viborm/better-auth`: verifies that every VibORM client
 * (every SQL dialect, batch-only drivers, and extended clients) is assignable
 * to `vibormAdapter`, and that config typos are rejected both alone and beside
 * a valid key.
 */

import type { D1Database } from "@cloudflare/workers-types";
import { createClient as createBunSQLClient } from "@drivers/bun-sql";
import { createClient as createD1Client } from "@drivers/d1";
import { createClient as createMySQL2Client } from "@drivers/mysql2";
import { createClient as createNeonHTTPClient } from "@drivers/neon-http";
import { createClient as createPgClient } from "@drivers/pg";
import { createClient as createPGliteClient } from "@drivers/pglite";
import { createClient as createPostgresClient } from "@drivers/postgres";
import { createClient as createSQLite3Client } from "@drivers/sqlite3";
import {
  renderVibormSchema,
  type VibormAdapterConfig,
  type VibormNamedStatementsOption,
  type VibormSchemaInverse,
  type VibormSchemaOptions,
  vibormAdapter,
} from "@src/better-auth";
import { s } from "@src/index";
import { softDelete } from "@src/soft-delete";
import { betterAuth } from "better-auth";
import type { BetterAuthDBSchema } from "better-auth/db";

const user = s.model({
  id: s.string().id(),
  email: s.string().unique(),
  name: s.string(),
  deletedAt: s.dateTime().nullable(),
  sessions: s.toMany(() => session),
});
const session = s.model({
  id: s.string().id(),
  token: s.string().unique(),
  userId: s.string(),
  user: s
    .toOne(() => user)
    .fields("userId")
    .references("id"),
});
const schema = { user, session };

declare const d1Binding: D1Database;

// Every real VibORM client (and extended client) is accepted directly.
const _clients = () => {
  const pg = createPgClient({ schema, namedStatements: "explicit" });
  const postgres = createPostgresClient({ schema, namedStatements: true });
  const pglite = createPGliteClient({ schema });
  const sqlite = createSQLite3Client({ schema });
  const mysql = createMySQL2Client({ schema });
  const d1 = createD1Client({ schema, database: d1Binding });
  const neon = createNeonHTTPClient({ schema });
  const bunSql = createBunSQLClient({ schema });
  const extended = pg.$extends(
    softDelete({ models: { user: { deletedAt: "deletedAt" } } })
  );

  for (const db of [
    pg,
    postgres,
    pglite,
    sqlite,
    mysql,
    d1,
    neon,
    bunSql,
    extended,
  ]) {
    betterAuth({
      database: vibormAdapter(db),
    });
    betterAuth({
      database: vibormAdapter(db, {
        debugLogs: false,
        usePlural: false,
        transaction: true,
        namedStatements: true,
        schema: {
          path: "./src/db/auth-schema.ts",
          exportName: "authSchema",
          inverses: [
            { model: "user", key: "posts", target: "post", from: "./post" },
          ],
        },
      }),
    });
  }

  betterAuth({
    database: vibormAdapter(pg, {
      namedStatements: {
        models: ["session", "user"],
        operations: ["findOne", "update", "delete"],
      },
    }),
  });
};

// Render helper types.
export const _render = (tables: BetterAuthDBSchema): string => {
  const opts: VibormSchemaOptions = {
    path: "./auth.ts",
    exportName: "auth",
    usePlural: true,
    numericIds: true,
    inverses: [
      {
        model: "user",
        key: "profile",
        target: "profile",
        from: "./profile",
        one: true,
        name: "userProfile",
      } satisfies VibormSchemaInverse,
    ],
  };
  return renderVibormSchema(tables, opts);
};

// Config typo probes — both alone and beside a real key.
export const _typos = (): VibormAdapterConfig => {
  const pg = createPgClient({ schema });

  vibormAdapter(pg, {
    // @ts-expect-error - unknown config key alone
    namedStatement: true,
  });

  vibormAdapter(pg, {
    usePlural: false,
    // @ts-expect-error - unknown config key beside a real key
    namedStatement: true,
  });

  vibormAdapter(pg, {
    namedStatements: {
      models: ["user"],
      // @ts-expect-error - unknown nested key beside a real key
      opertions: ["findOne"],
    },
  });

  vibormAdapter(pg, {
    namedStatements: {
      // @ts-expect-error - invalid adapter operation name
      operations: ["findOne", "findUnique"],
    },
  });

  vibormAdapter(pg, {
    schema: {
      path: "./auth.ts",
      // @ts-expect-error - unknown schema option beside a real key
      exportNam: "authSchema",
    },
  });

  const _namedOption: VibormNamedStatementsOption = {
    models: ["session"],
    operations: ["findOne", "consumeOne", "incrementOne"],
  };
  return { namedStatements: _namedOption };
};

export const _probes = [_clients, _render, _typos];
