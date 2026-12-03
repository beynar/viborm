/**
 * pg Driver Tests - `vibormAdapter` with `namedStatements` on a live PostgreSQL
 * server, verifying `pg_prepared_statements` receives only bounded hot paths.
 *
 * NOTE: Requires `PG_TEST_CONNECTION_STRING`.
 */

import { createClient } from "@drivers/pg";
import { createMigrationClient } from "@migrations/dialects/postgres";
import { vibormAdapter } from "@src/better-auth";
import { buildAuthSchema } from "@tests/providers/local/better-auth-harness";
import type { BetterAuthOptions } from "better-auth";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { TEST_CONNECTION_STRING } from "./pg-fixtures";

const describeIf = TEST_CONNECTION_STRING ? describe : describe.skip;

describeIf("pg Driver — vibormAdapter namedStatements", () => {
  const options: BetterAuthOptions = {
    advanced: { database: { joins: true } },
  };
  const schema = buildAuthSchema(options);
  let pool: pg.Pool;

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: TEST_CONNECTION_STRING, max: 1 });
    const setupClient = createClient({ schema, pool });
    const migrations = createMigrationClient(setupClient);
    const { consent } = await migrations.push({
      dryRun: true,
      forceReset: true,
    });
    await migrations.push({ consent });
    await pool.query("DEALLOCATE ALL");
  });

  afterAll(async () => {
    await pool?.end();
  });

  test("prepares hot session lookups on first send under namedStatements: 'explicit' and skips dynamic IN lists", async () => {
    const client = createClient({
      schema,
      pool,
      namedStatements: "explicit",
    });
    const adapter = vibormAdapter(client, { namedStatements: true })(options);

    const user = await adapter.create<Record<string, unknown>, { id: string }>({
      model: "user",
      data: {
        name: "Ada",
        email: "ada-named@example.com",
        emailVerified: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    });
    await adapter.create({
      model: "session",
      data: {
        token: "hot-session-token",
        userId: user.id,
        expiresAt: new Date(Date.now() + 60_000),
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    });

    await pool.query("DEALLOCATE ALL");

    // Hot path: session lookup with user join -> prepared immediately on 1st send
    const found = await adapter.findOne<{
      token: string;
      user: { email: string };
    }>({
      model: "session",
      where: [{ field: "token", value: "hot-session-token" }],
      join: { user: true },
    });
    expect(found?.user.email).toBe("ada-named@example.com");

    // Unbounded IN queries of varying lengths -> never prepared
    for (let arity = 1; arity <= 10; arity++) {
      const tokens = Array.from({ length: arity }, (_, i) => `tok-${i}`);
      await adapter.findMany({
        model: "session",
        where: [{ field: "token", operator: "in", value: tokens }],
      });
    }

    const { rows } = await pool.query<{ name: string }>(
      "SELECT name FROM pg_prepared_statements WHERE name LIKE 'v%'"
    );
    expect(rows).toHaveLength(1);
  });
});
