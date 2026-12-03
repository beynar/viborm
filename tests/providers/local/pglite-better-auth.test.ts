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
import { createClient } from "@drivers/pglite";
import { PGlite } from "@electric-sql/pglite";
import { createMigrationClient } from "@migrations/dialects/postgres";
import { vibormAdapter } from "@src/better-auth";
import type { BetterAuthOptions, Where } from "better-auth";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { buildAuthSchema } from "./better-auth-harness";

// Official Better Auth adapter suites on PGlite (PostgreSQL).
// One shared PGlite instance holds all suites in turn so memory stays within
// the single-instance PGlite budget.
const pglite = new PGlite();

{
  const clients = new Map<Schema, ReturnType<typeof clientOver>>();
  const clientOver = (schema: Schema) =>
    createClient({ schema, client: pglite });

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
    tests: [
      normalTestSuite(),
      transactionsTestSuite(),
      authFlowTestSuite(),
      caseInsensitiveTestSuite(),
      joinsTestSuite(),
      uuidTestSuite(),
      numberIdTestSuite(),
    ],
  });

  execute();
}

describe("PGlite (PostgreSQL) vibormAdapter targeted contracts", () => {
  const options: BetterAuthOptions = {
    user: { fields: { image: "name", name: "fullName" } },
    plugins: [
      {
        id: "pg-extras",
        schema: {
          apikey: {
            fields: {
              key: { type: "string", unique: true },
              remaining: { type: "number", required: true },
              requestCount: { type: "number", required: true, defaultValue: 0 },
              lastRequest: { type: "date", required: false },
              metadata: { type: "json", required: false },
              requiredJson: { type: "json", required: true },
            },
          },
        },
      },
    ],
  };

  const db = createClient({ schema: buildAuthSchema(options), client: pglite });
  const adapter = vibormAdapter(db, { namedStatements: true })(options);

  beforeAll(async () => {
    const migrations = createMigrationClient(db);
    const { consent } = await migrations.push({
      dryRun: true,
      forceReset: true,
    });
    await migrations.push({ consent });

    for (const [name, email, image] of [
      ["Ada", "ada@example.com", null],
      ["Bob", "bob@example.com", "b.png"],
      ["Élodie", "ÉLODIE@example.com", "e.png"],
    ] as const) {
      await adapter.create({
        model: "user",
        data: {
          name,
          email,
          image,
          emailVerified: false,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      });
    }
  });

  afterAll(async () => {
    await db.$disconnect();
    await pglite.close();
  });

  const names = async (where: Where[]) =>
    (await adapter.findMany<{ name: string }>({ model: "user", where }))
      .map((u) => u.name)
      .sort();

  test("case-insensitive matching folds Unicode/accented characters on PostgreSQL", async () => {
    expect(
      await names([
        { field: "email", value: "ADA@EXAMPLE.COM", mode: "insensitive" },
      ])
    ).toEqual(["Ada"]);
    expect(
      await names([
        { field: "email", value: "élodie@example.com", mode: "insensitive" },
      ])
    ).toEqual(["Élodie"]);
  });

  test("racing consumeOne gives the row to exactly one caller", async () => {
    const { id } = await adapter.create<
      Record<string, unknown>,
      { id: string }
    >({
      model: "verification",
      data: {
        identifier: "magic:grace",
        value: "token",
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    const where: Where[] = [{ field: "id", value: id }];

    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        adapter.consumeOne({ model: "verification", where })
      )
    );
    expect(results.filter((r) => r !== null)).toHaveLength(1);
    expect(await adapter.count({ model: "verification", where })).toBe(0);
  });

  test("racing incrementOne enforces SQL guard without crossing zero", async () => {
    const { id } = await adapter.create<
      Record<string, unknown>,
      { id: string }
    >({
      model: "apikey",
      data: {
        key: "hashed-key",
        remaining: 2,
        requestCount: 0,
        metadata: null,
        requiredJson: { set: "pg-literal" },
      },
    });
    const where: Where[] = [
      { field: "id", value: id },
      { field: "remaining", operator: "gt", value: 0 },
    ];

    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        adapter.incrementOne<{ remaining: number; requestCount: number }>({
          model: "apikey",
          where,
          increment: { remaining: -1, requestCount: 1 },
          set: { lastRequest: new Date() },
        })
      )
    );
    expect(results.filter((r) => r !== null)).toHaveLength(2);
    expect(
      await adapter.findOne({
        model: "apikey",
        where: [{ field: "id", value: id }],
      })
    ).toMatchObject({
      remaining: 0,
      requestCount: 2,
      metadata: null,
      requiredJson: { set: "pg-literal" },
    });
  });

  test("JSON null (DbNull) round-trips cleanly on PostgreSQL", async () => {
    const row = await adapter.create<Record<string, unknown>, { id: string }>({
      model: "apikey",
      data: {
        key: "json-key",
        remaining: 1,
        requestCount: 0,
        metadata: { tier: "gold" },
        requiredJson: { ok: true },
      },
    });
    expect(
      await adapter.update({
        model: "apikey",
        where: [{ field: "id", value: row.id }],
        update: { metadata: null },
      })
    ).toMatchObject({ metadata: null });
    expect(
      await adapter.count({
        model: "apikey",
        where: [
          { field: "id", value: row.id },
          { field: "metadata", value: null },
        ],
      })
    ).toBe(1);
  });
});
