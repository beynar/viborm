/**
 * Runs Better Auth's official adapter suites (normal, uuid, joins — the exact
 * suites from issue #220 covering modified `fieldName` columns) against the
 * BUILT `dist/better-auth.mjs` entry on in-memory SQLite3 (`better-sqlite3`,
 * keeping the `package` project well under its 1536 MiB RSS ceiling).
 *
 * Uses runtime URL imports so `pnpm test:types` stays independent of `dist/`.
 */

import {
  joinsTestSuite,
  normalTestSuite,
  testAdapter,
  uuidTestSuite,
} from "@better-auth/test-utils/adapter";
import type { Schema } from "@client/types";
import type * as Sqlite3Entry from "@drivers/sqlite3";
import type * as SqliteMigrationsEntry from "@migrations/dialects/sqlite";
import type * as BetterAuthEntry from "@src/better-auth";
import type * as RootEntry from "@src/index";
import type { BetterAuthOptions } from "better-auth";
import { getAuthTables } from "better-auth/db";
import Database from "better-sqlite3";
import { afterAll, describe, expect, it } from "vitest";

const distUrl = (file: string) =>
  new URL(`../../dist/${file}`, import.meta.url).href;

if (process.env.VIBORM_PACKAGE_PART === "types") {
  describe("built dist better-auth adapter suites", () => {
    it("defers built dist Better Auth adapter suites to runtime package part", () => {
      expect(process.env.VIBORM_PACKAGE_PART).toBe("types");
    });
  });
} else {
  const { renderVibormSchema, vibormAdapter } = (await import(
    distUrl("better-auth.mjs")
  )) as typeof BetterAuthEntry;
  const { s } = (await import(distUrl("index.mjs"))) as typeof RootEntry;
  const { createClient } = (await import(
    distUrl("sqlite3.mjs")
  )) as typeof Sqlite3Entry;
  const { createMigrationClient } = (await import(
    distUrl("migrations/sqlite.mjs")
  )) as typeof SqliteMigrationsEntry;

  const COMMENT_LINES = /^\/\/[^\n]*\n+/gm;
  const VIBORM_IMPORT = /^import\s+\{[^}]+\}\s+from\s+"viborm";\s*$/m;
  const EXPORT_CONST = /^export\s+const\s+/gm;
  const schemaCache = new Map<string, Schema>();

  function buildSchemaFromDist(options: BetterAuthOptions): Schema {
    const code = renderVibormSchema(getAuthTables(options), {
      numericIds: options.advanced?.database?.generateId === "serial",
    });
    let cached = schemaCache.get(code);
    if (!cached) {
      const stripped = code
        .replace(COMMENT_LINES, "")
        .replace(VIBORM_IMPORT, "")
        .replace(EXPORT_CONST, "const ");
      cached = new Function("s", `${stripped}\nreturn authSchema;`)(
        s
      ) as Schema;
      schemaCache.set(code, cached);
    }
    return cached;
  }

  const sqlite = new Database(":memory:");
  const clients = new Map<Schema, ReturnType<typeof createClient>>();

  function databaseFor(options: BetterAuthOptions) {
    const schema = buildSchemaFromDist(options);
    let db = clients.get(schema);
    if (!db) {
      db = createClient({ schema, client: sqlite });
      clients.set(schema, db);
    }
    return db;
  }

  const { execute } = await testAdapter({
    adapter: async (options) =>
      vibormAdapter(databaseFor(options), {
        debugLogs: { isRunningAdapterTests: true },
        namedStatements: true,
      }),
    runMigrations: async (options) => {
      const migrations = createMigrationClient(databaseFor(options));
      const { consent } = await migrations.push({
        dryRun: true,
        forceReset: true,
      });
      await migrations.push({ consent });
    },
    tests: [normalTestSuite(), uuidTestSuite(), joinsTestSuite()],
  });

  execute();

  afterAll(async () => {
    for (const db of clients.values()) {
      await db.$disconnect();
    }
    sqlite.close();
  });
}
