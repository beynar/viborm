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
import { createClient } from "@drivers/sqlite3";
import { createMigrationClient } from "@migrations/dialects/sqlite";
import { s } from "@schema";
import { vibormAdapter } from "@src/better-auth";
import type { BetterAuthOptions, Where } from "better-auth";
import Database from "better-sqlite3";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { buildAuthSchema } from "./better-auth-harness";

// Official Better Auth adapter suites on in-memory SQLite3 (better-sqlite3).
{
  const sqlite = new Database(":memory:");
  const clients = new Map<Schema, ReturnType<typeof clientOver>>();
  const clientOver = (schema: Schema) =>
    createClient({ schema, client: sqlite });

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
    onFinish: () => {
      sqlite.close();
    },
  });

  execute();
}

describe("SQLite3 vibormAdapter targeted contracts", () => {
  const options: BetterAuthOptions = {
    user: { fields: { image: "name", name: "fullName" } },
    plugins: [
      {
        id: "extra-sqlite",
        schema: {
          resource: {
            fields: {
              key: { type: "string", unique: true },
              remaining: { type: "number", required: true },
              requestCount: { type: "number", required: true, defaultValue: 0 },
              metadata: { type: "json", required: false },
              requiredJson: { type: "json", required: true },
            },
          },
        },
      },
    ],
  };

  const sqlite = new Database(":memory:");
  const db = createClient({ schema: buildAuthSchema(options), client: sqlite });
  const adapter = vibormAdapter(db, { namedStatements: true })(options);

  beforeAll(async () => {
    await createMigrationClient(db).push();
    for (const [name, email, image] of [
      ["Ada", "ada@example.com", null],
      ["Bob", "bob@example.com", "b.png"],
      ["Cora", "CORA@example.com", "c.png"],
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
    sqlite.close();
  });

  const names = async (where: Where[]) =>
    (await adapter.findMany<{ name: string }>({ model: "user", where }))
      .map((u) => u.name)
      .sort();

  test("EVERY_ROW / NO_ROW SQL semantics, column aliasing, and null lists", async () => {
    const noEmailIsNull: Where = {
      field: "email",
      value: null,
      operator: "ne",
      connector: "OR",
    };
    const outsideNoList: Where = {
      field: "id",
      value: [],
      operator: "not_in",
      connector: "OR",
    };

    expect(await names([noEmailIsNull])).toEqual(["Ada", "Bob", "Cora"]);
    expect(await names([outsideNoList])).toEqual(["Ada", "Bob", "Cora"]);
    expect(
      await names([{ field: "name", value: "Ada" }, noEmailIsNull])
    ).toEqual(["Ada"]);
    expect(await names([{ field: "image", value: null }])).toEqual(["Ada"]);
    expect(
      await names([{ field: "image", value: null, operator: "ne" }])
    ).toEqual(["Bob", "Cora"]);
    expect(
      await names([
        { field: "image", value: ["b.png", null as never], operator: "in" },
      ])
    ).toEqual(["Bob"]);
    expect(
      await names([
        { field: "image", value: ["b.png", null as never], operator: "not_in" },
      ])
    ).toEqual([]);
    expect(
      await names([{ field: "email", value: undefined as never }])
    ).toEqual([]);
  });

  test("update touches at most one row even on non-unique predicates", async () => {
    await adapter.create({
      model: "verification",
      data: {
        identifier: "dup-update",
        value: "v1",
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    await adapter.create({
      model: "verification",
      data: {
        identifier: "dup-update",
        value: "v2",
        expiresAt: new Date(Date.now() + 60_000),
      },
    });

    const updated = await adapter.update<{ value: string }>({
      model: "verification",
      where: [{ field: "identifier", value: "dup-update" }],
      update: { value: "changed" },
    });
    expect(updated?.value).toBe("changed");
    expect(
      await adapter.count({
        model: "verification",
        where: [
          { field: "identifier", value: "dup-update" },
          { field: "value", value: "changed" },
        ],
      })
    ).toBe(1);
  });

  test("consumeOne and incrementOne operate atomically on SQLite", async () => {
    await adapter.create({
      model: "verification",
      data: {
        identifier: "consume-me",
        value: "first",
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    await adapter.create({
      model: "verification",
      data: {
        identifier: "consume-me",
        value: "second",
        expiresAt: new Date(Date.now() + 60_000),
      },
    });

    const consumed = await adapter.consumeOne<{ value: string }>({
      model: "verification",
      where: [{ field: "identifier", value: "consume-me" }],
    });
    expect(["first", "second"]).toContain(consumed?.value);
    expect(
      await adapter.count({
        model: "verification",
        where: [{ field: "identifier", value: "consume-me" }],
      })
    ).toBe(1);

    const res = await adapter.create<
      Record<string, unknown>,
      { id: string; remaining: number; requestCount: number }
    >({
      model: "resource",
      data: {
        key: "k1",
        remaining: 1,
        requestCount: 0,
        metadata: null,
        requiredJson: { set: "keep-literal" },
      },
    });
    expect(res).toMatchObject({
      metadata: null,
      requiredJson: { set: "keep-literal" },
    });

    const firstInc = await adapter.incrementOne<{
      remaining: number;
      requestCount: number;
    }>({
      model: "resource",
      where: [
        { field: "id", value: res.id },
        { field: "remaining", operator: "gt", value: 0 },
      ],
      increment: { remaining: -1, requestCount: 1 },
      set: { metadata: { last: "ok" } },
    });
    expect(firstInc).toMatchObject({ remaining: 0, requestCount: 1 });

    const secondInc = await adapter.incrementOne({
      model: "resource",
      where: [
        { field: "id", value: res.id },
        { field: "remaining", operator: "gt", value: 0 },
      ],
      increment: { remaining: -1, requestCount: 1 },
    });
    expect(secondInc).toBeNull();

    // Update JSON back to null (DbNull) and filter by null
    const cleared = await adapter.update({
      model: "resource",
      where: [{ field: "id", value: res.id }],
      update: { metadata: null },
    });
    expect(cleared).toMatchObject({ metadata: null });
    expect(
      await adapter.count({
        model: "resource",
        where: [{ field: "metadata", value: null }],
      })
    ).toBe(1);
  });

  test("usePlural works end-to-end with joins", async () => {
    const pluralSqlite = new Database(":memory:");
    const pluralOptions: BetterAuthOptions = {
      advanced: { database: { joins: true } },
    };
    const pluralSchema = buildAuthSchema(pluralOptions, { usePlural: true });
    const pluralDb = createClient({
      schema: pluralSchema,
      client: pluralSqlite,
    });
    try {
      await createMigrationClient(pluralDb).push();
      const pluralAdapter = vibormAdapter(pluralDb, { usePlural: true })(
        pluralOptions
      );
      const createdUser = await pluralAdapter.create<
        Record<string, unknown>,
        { id: string; email: string }
      >({
        model: "user",
        data: {
          name: "Plural",
          email: "plural@example.com",
          emailVerified: true,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      });
      await pluralAdapter.create({
        model: "session",
        data: {
          token: "plural-tok",
          userId: createdUser.id,
          expiresAt: new Date(Date.now() + 60_000),
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      });
      const joined = await pluralAdapter.findOne<{
        token: string;
        user: { email: string };
      }>({
        model: "session",
        where: [{ field: "token", value: "plural-tok" }],
        join: { user: true },
      });
      expect(joined?.user.email).toBe("plural@example.com");
    } finally {
      await pluralDb.$disconnect();
      pluralSqlite.close();
    }
  });

  test("single-row mutations respect partial unique indexes when duplicate excluded rows exist", async () => {
    const partialSqlite = new Database(":memory:");
    const token = s
      .model({
        id: s.string().id(),
        identifier: s.string(),
        revoked: s.boolean(),
        attempts: s.int(),
      })
      .index(["identifier"], { unique: true, where: "revoked = 0" });
    const partialDb = createClient({
      schema: { token },
      client: partialSqlite,
    });
    try {
      await createMigrationClient(partialDb).push();
      const partialAdapter = vibormAdapter(partialDb)({
        plugins: [
          {
            id: "partial-tokens",
            schema: {
              token: {
                fields: {
                  identifier: { type: "string" },
                  revoked: { type: "boolean" },
                  attempts: { type: "number" },
                },
              },
            },
          },
        ],
      });
      await partialDb.token.createMany({
        data: [
          { id: "r1", identifier: "reset:ada", revoked: true, attempts: 0 },
          { id: "r2", identifier: "reset:ada", revoked: true, attempts: 0 },
        ],
      });

      // update mutates at most one row
      await partialAdapter.update({
        model: "token",
        where: [{ field: "identifier", value: "reset:ada" }],
        update: { attempts: 10 },
      });
      const afterUpdate = await partialDb.token.findMany({
        orderBy: { id: "asc" },
      });
      expect(afterUpdate.map((r) => r.attempts).sort((a, b) => a - b)).toEqual([
        0, 10,
      ]);

      // incrementOne increments at most one row
      await partialAdapter.incrementOne?.({
        model: "token",
        where: [{ field: "identifier", value: "reset:ada" }],
        increment: { attempts: 1 },
      });
      const afterInc = await partialDb.token.findMany({
        orderBy: { id: "asc" },
      });
      expect(afterInc.reduce((sum, r) => sum + r.attempts, 0)).toBe(11);

      // consumeOne deletes at most one row
      const consumed = await partialAdapter.consumeOne?.({
        model: "token",
        where: [{ field: "identifier", value: "reset:ada" }],
      });
      expect(consumed).not.toBeNull();
      const remaining = await partialDb.token.findMany();
      expect(remaining).toHaveLength(1);
    } finally {
      await partialDb.$disconnect();
      partialSqlite.close();
    }
  });

  test("handles literal { set } JSON values in update WHERE and non-nullable JsonNull filters consistently", async () => {
    const jsonItem = s.model({
      id: s.string().id(),
      meta: s.json(),
      count: s.int(),
    });
    const jsonSqlite = new Database(":memory:");
    const jsonDb = createClient({
      schema: { jsonItem },
      client: jsonSqlite,
    });
    try {
      const migrations = createMigrationClient(jsonDb);
      await migrations.push();
      const jsonAdapter = vibormAdapter(jsonDb)({
        plugins: [
          {
            id: "json-edge",
            schema: {
              jsonItem: {
                fields: {
                  meta: { type: "json", required: true },
                  count: { type: "number", required: true },
                },
              },
            },
          },
        ],
      });

      // Literal `{ set: "hello" }` must round-trip and match in update's WHERE clause.
      const createdSet = await jsonAdapter.create<{ id: string }>({
        model: "jsonItem",
        data: { meta: { set: "hello" }, count: 1 },
      });
      const updatedSet = await jsonAdapter.update<{
        id: string;
        meta: unknown;
        count: number;
      }>({
        model: "jsonItem",
        where: [
          { field: "meta", value: { set: "hello" } as unknown as string },
        ],
        update: { count: 2 },
      });
      expect(updatedSet).toEqual({
        id: createdSet.id,
        meta: { set: "hello" },
        count: 2,
      });

      // Non-nullable JSON `null` (`JsonNull`) must match `eq: null` and be excluded by `ne: null`
      // across reads, updates, and deletes (including updateMany writes of null).
      const createdNull = await jsonAdapter.create<{
        id: string;
        meta: unknown;
        count: number;
      }>({
        model: "jsonItem",
        data: { meta: null, count: 10 },
      });
      expect(createdNull.meta).toBeNull();
      expect(
        await jsonAdapter.findOne<{ id: string; meta: unknown }>({
          model: "jsonItem",
          where: [{ field: "meta", value: null }],
        })
      ).toMatchObject({ id: createdNull.id, meta: null });
      expect(
        (
          await jsonAdapter.findMany<{ id: string }>({
            model: "jsonItem",
            where: [{ field: "meta", operator: "ne", value: null }],
          })
        ).map((row) => row.id)
      ).toEqual([createdSet.id]);
      expect(
        await jsonAdapter.updateMany({
          model: "jsonItem",
          where: [{ field: "meta", value: null }],
          update: { count: 12 },
        })
      ).toBe(1);
      // Bulk delete with `ne: null` must NOT remove the JsonNull record.
      expect(
        await jsonAdapter.deleteMany({
          model: "jsonItem",
          where: [{ field: "meta", operator: "ne", value: null }],
        })
      ).toBe(1);
      expect(
        await jsonAdapter.findOne<{ id: string; meta: unknown; count: number }>(
          {
            model: "jsonItem",
            where: [{ field: "id", value: createdNull.id }],
          }
        )
      ).toMatchObject({ id: createdNull.id, meta: null, count: 12 });
    } finally {
      await jsonDb.$disconnect();
      jsonSqlite.close();
    }
  });
});
