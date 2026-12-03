/**
 * MySQL2 Driver Tests - Official Better Auth adapter suites on MySQL.
 *
 * NOTE: These tests require a running MySQL database (`MYSQL_TEST_CONNECTION_STRING`).
 */

import {
  authFlowTestSuite,
  caseInsensitiveTestSuite,
  joinsTestSuite,
  normalTestSuite,
  numberIdTestSuite,
  testAdapter,
  transactionsTestSuite,
  uuidTestSuite,
} from "@better-auth/test-utils/adapter";
import type { Schema } from "@client/types";
import { createClient } from "@drivers/mysql2";
import { createMigrationClient } from "@migrations/dialects/mysql";
import { vibormAdapter } from "@src/better-auth";
import { buildAuthSchema } from "@tests/providers/local/better-auth-harness";
import type { BetterAuthOptions } from "better-auth";
import { describe } from "vitest";
import { dropEveryLiveTable, TEST_CONNECTION_STRING } from "./mysql2-fixtures";

const describeIf = TEST_CONNECTION_STRING ? describe : describe.skip;

describeIf("MySQL2 Driver — vibormAdapter", async () => {
  if (!TEST_CONNECTION_STRING) return;

  const clients = new Map<Schema, ReturnType<typeof clientOver>>();
  const clientOver = (schema: Schema) =>
    createClient({
      schema,
      databaseUrl: TEST_CONNECTION_STRING,
      migrationNamespaceAttestation: "non-redirecting",
    });

  function databaseFor(options: BetterAuthOptions) {
    const schema = buildAuthSchema(options);
    let db = clients.get(schema);
    if (!db) {
      db = clientOver(schema);
      clients.set(schema, db);
    }
    return db;
  }

  const { execute } = await testAdapter({
    adapter: async (options) =>
      vibormAdapter(databaseFor(options), {
        debugLogs: { isRunningAdapterTests: true },
      }),
    runMigrations: async (options) => {
      await dropEveryLiveTable();
      const migrations = createMigrationClient(databaseFor(options));
      const { consent } = await migrations.push({
        dryRun: true,
        forceReset: true,
      });
      await migrations.push({ consent });
    },
    tests: [
      normalTestSuite(),
      transactionsTestSuite(),
      authFlowTestSuite(),
      caseInsensitiveTestSuite(),
      joinsTestSuite(),
      uuidTestSuite(),
      numberIdTestSuite(),
    ],
    onFinish: async () => {
      for (const db of clients.values()) {
        await db.$disconnect();
      }
      await dropEveryLiveTable();
    },
  });

  execute();
});
