/**
 * postgres.js Driver Tests
 *
 * Tests the postgres.js driver implementation.
 * NOTE: These tests require a running PostgreSQL database.
 * Skip in CI unless PostgreSQL is available.
 *
 * This file owns the driver surface itself — construction, raw SQL,
 * transactions, client integration — plus the two PostgreSQL extension
 * contracts (PostGIS and pgvector). The behavior contracts that depend on the
 * real driver live beside it in `postgres-serialization.test.ts` and
 * `postgres-relations.test.ts`: one program carrying every behavior schema
 * cannot be typechecked inside the fixed 1280 MB shard heap, so the suite is
 * split by SCHEMA. Every piece keeps the same `describeIf("postgres.js
 * Driver")` wrapper and the same per-test drop-everything cleanup, so test
 * names and database lifecycle are unchanged by the split.
 */

import { createClient } from "@client/client";
import {
  createClient as PostgresCreateClient,
  PostgresDriver,
  vibormTypes,
} from "@drivers/postgres";
import { isRetryableError, QueryError, VibORMErrorCode } from "@errors";
import { s } from "@schema";
import { sql } from "@sql";
import { geoPointContract } from "@tests/contracts/drivers/behaviors/geopoint-behavior";
import { geoPointPostgresIndexContract } from "@tests/contracts/drivers/behaviors/geopoint-postgres-index-behavior";
import { vectorContract } from "@tests/contracts/drivers/behaviors/vector-behavior";
import { syncLiveSchema } from "@tests/fixtures/sync-schema";
import {
  describeIf,
  dropEveryTable,
  TEST_CONNECTION_STRING,
} from "@tests/providers/docker/postgres-fixtures";
import postgres from "postgres";

// =============================================================================
// SCHEMA DEFINITION
// =============================================================================

const user = s
  .model({
    id: s.string().id(),
    name: s.string().nullable(),
    email: s.string(),
    age: s.int().nullable(),
    posts: s.toMany(() => post),
  })
  .map("postgresjs_test_users");

const post = s
  .model({
    id: s.string().id(),
    title: s.string(),
    content: s.string().nullable(),
    published: s.boolean().default(false),
    authorId: s.string(),
    author: s
      .toOne(() => user)
      .fields("authorId")
      .references("id"),
  })
  .map("postgresjs_test_posts");

const schema = { user, post };

// =============================================================================
// HELPER: Setup database using syncLiveSchema() migration
// =============================================================================

async function setupDatabase(driver: PostgresDriver) {
  // Create a temporary client to use syncLiveSchema() for migrations
  const tempClient = createClient({
    schema,
    driver,
  });
  await syncLiveSchema(tempClient);

  // Clean up any existing data
  await driver._executeRaw(`DELETE FROM "postgresjs_test_posts"`);
  await driver._executeRaw(`DELETE FROM "postgresjs_test_users"`);
}

// =============================================================================
// TESTS
// =============================================================================

const PGVECTOR_TEST_CONNECTION_STRING =
  process.env.PGVECTOR_TEST_CONNECTION_STRING;

function requirePgvectorConnectionString(): string {
  if (!PGVECTOR_TEST_CONNECTION_STRING) {
    throw new Error("PGVECTOR_TEST_CONNECTION_STRING is required.");
  }
  return PGVECTOR_TEST_CONNECTION_STRING;
}

describeIf("postgres.js Driver", () => {
  // The tests below assume a fresh database. PostgreSQL persists between
  // tests, so drop everything first: pushing an empty schema diffs to
  // dropTable for every existing table. (Same pattern as mysql2.test.ts.)
  beforeEach(dropEveryTable);

  geoPointContract.register({
    driverName: "postgres.js",
    createDriver: () =>
      new PostgresDriver({
        databaseUrl: TEST_CONNECTION_STRING,
        postgis: true,
      }),
    tier: "full",
    rawSelectSql:
      'SELECT "location" FROM "geopoint_behavior_places" WHERE "id" = \'raw\'',
  });
  geoPointPostgresIndexContract.register({
    driverName: "postgres.js",
    createDriver: () =>
      new PostgresDriver({
        databaseUrl: TEST_CONNECTION_STRING,
        postgis: true,
      }),
  });

  describe("Driver Creation", () => {
    test("creates driver with connection string", async () => {
      const driver = new PostgresDriver({
        databaseUrl: TEST_CONNECTION_STRING,
      });
      expect(driver.dialect).toBe("postgresql");
      expect(driver.adapter).toBeDefined();
      await driver.disconnect();
    });

    test("creates driver with options", async () => {
      // Parse connection string to get options
      const url = new URL(TEST_CONNECTION_STRING!);
      const driver = new PostgresDriver({
        options: {
          host: url.hostname,
          port: Number.parseInt(url.port, 10) || 5432,
          database: url.pathname.slice(1),
          username: url.username,
          password: url.password,
        },
      });
      expect(driver.dialect).toBe("postgresql");
      await driver.disconnect();
    });
  });

  describe("Raw SQL Execution", () => {
    let driver: PostgresDriver;

    beforeEach(async () => {
      driver = new PostgresDriver({
        databaseUrl: TEST_CONNECTION_STRING,
      });
      await setupDatabase(driver);
    });

    afterEach(async () => {
      await driver.disconnect();
    });

    test("executes INSERT and returns row count", async () => {
      const result = await driver._executeRaw(
        `INSERT INTO "postgresjs_test_users" ("id", "email", "name") VALUES ($1, $2, $3)`,
        ["user-1", "test@example.com", "Test User"]
      );
      expect(result.rowCount).toBe(1);
    });

    test("executes SELECT and returns rows", async () => {
      await driver._executeRaw(
        `INSERT INTO "postgresjs_test_users" ("id", "email", "name") VALUES ($1, $2, $3)`,
        ["user-1", "test@example.com", "Test User"]
      );

      const result = await driver._executeRaw<{ id: string; email: string }>(
        `SELECT * FROM "postgresjs_test_users" WHERE "id" = $1`,
        ["user-1"]
      );

      expect(result.rows).toHaveLength(1);
      expect(result.rows[0]?.email).toBe("test@example.com");
    });

    test("executes UPDATE and returns affected count", async () => {
      await driver._executeRaw(
        `INSERT INTO "postgresjs_test_users" ("id", "email", "name") VALUES ($1, $2, $3)`,
        ["user-1", "test@example.com", "Test User"]
      );

      const result = await driver._executeRaw(
        `UPDATE "postgresjs_test_users" SET "name" = $1 WHERE "id" = $2`,
        ["Updated Name", "user-1"]
      );

      expect(result.rowCount).toBe(1);
    });

    test("executes DELETE and returns affected count", async () => {
      await driver._executeRaw(
        `INSERT INTO "postgresjs_test_users" ("id", "email", "name") VALUES ($1, $2, $3)`,
        ["user-1", "test@example.com", "Test User"]
      );

      const result = await driver._executeRaw(
        `DELETE FROM "postgresjs_test_users" WHERE "id" = $1`,
        ["user-1"]
      );

      expect(result.rowCount).toBe(1);
    });
  });

  describe("Transactions", () => {
    let driver: PostgresDriver;

    beforeEach(async () => {
      driver = new PostgresDriver({
        databaseUrl: TEST_CONNECTION_STRING,
      });
      await setupDatabase(driver);
    });

    afterEach(async () => {
      await driver.disconnect();
    });

    test("commits transaction on success", async () => {
      await driver.withTransaction(async (txDriver) => {
        await txDriver._executeRaw(
          `INSERT INTO "postgresjs_test_users" ("id", "email", "name") VALUES ($1, $2, $3)`,
          ["user-1", "test@example.com", "Test User"]
        );
        await txDriver._executeRaw(
          `INSERT INTO "postgresjs_test_users" ("id", "email", "name") VALUES ($1, $2, $3)`,
          ["user-2", "test2@example.com", "Test User 2"]
        );
      });

      const result = await driver._executeRaw<{ count: string }>(
        `SELECT COUNT(*) as count FROM "postgresjs_test_users"`
      );
      expect(Number.parseInt(result.rows[0]?.count ?? "0", 10)).toBe(2);
    });

    test("rolls back transaction on error", async () => {
      await expect(
        driver.withTransaction(async (txDriver) => {
          await txDriver._executeRaw(
            `INSERT INTO "postgresjs_test_users" ("id", "email", "name") VALUES ($1, $2, $3)`,
            ["user-1", "test@example.com", "Test User"]
          );
          throw new Error("Intentional error");
        })
      ).rejects.toThrow("Intentional error");

      const result = await driver._executeRaw<{ count: string }>(
        `SELECT COUNT(*) as count FROM "postgresjs_test_users"`
      );
      expect(Number.parseInt(result.rows[0]?.count ?? "0", 10)).toBe(0);
    });

    test("supports nested transactions with savepoints", async () => {
      await driver.withTransaction(async (txDriver) => {
        await txDriver._executeRaw(
          `INSERT INTO "postgresjs_test_users" ("id", "email", "name") VALUES ($1, $2, $3)`,
          ["user-1", "test@example.com", "Test User"]
        );

        // Nested transaction that fails
        await expect(
          txDriver.withTransaction(async (nestedTxDriver) => {
            await nestedTxDriver._executeRaw(
              `INSERT INTO "postgresjs_test_users" ("id", "email", "name") VALUES ($1, $2, $3)`,
              ["user-2", "test2@example.com", "Test User 2"]
            );
            throw new Error("Nested error");
          })
        ).rejects.toThrow("Nested error");

        // First insert should still be there
      });

      const result = await driver._executeRaw<{ count: string }>(
        `SELECT COUNT(*) as count FROM "postgresjs_test_users"`
      );
      // Only user-1 should exist (user-2 was rolled back by nested transaction)
      expect(Number.parseInt(result.rows[0]?.count ?? "0", 10)).toBe(1);
    });

    test("rejects removed isolation before opening a transaction", async () => {
      let callbackCalled = false;
      await expect(
        Reflect.apply(driver.withTransaction, driver, [
          async () => {
            callbackCalled = true;
          },
          { isolationLevel: "serializable" },
        ])
      ).rejects.toMatchObject({ name: "TransactionError", code: "V5005" });
      expect(callbackCalled).toBe(false);
    });
  });

  describe("VibORM Client Integration", () => {
    test("creates client with schema", async () => {
      const client = await PostgresCreateClient({
        schema,
        databaseUrl: TEST_CONNECTION_STRING,
      });

      expect(client.user).toBeDefined();
      expect(client.post).toBeDefined();
      expect(client.$driver).toBeDefined();
      expect(client.$driver.dialect).toBe("postgresql");

      await client.$disconnect();
    });

    test("performs CRUD operations via client", async () => {
      const client = await PostgresCreateClient({
        schema,
        databaseUrl: TEST_CONNECTION_STRING,
      });

      // Push schema to create tables
      await syncLiveSchema(client);

      // Create user
      const newUser = await client.user.create({
        data: {
          id: "user-123",
          email: "alice@example.com",
          name: "Alice",
          age: 30,
        },
      });

      expect(newUser.id).toBe("user-123");
      expect(newUser.email).toBe("alice@example.com");
      expect(newUser.name).toBe("Alice");

      // Create post for user
      const newPost = await client.post.create({
        data: {
          id: "post-456",
          title: "Hello World",
          content: "My first post!",
          published: true,
          authorId: newUser.id,
        },
      });

      expect(newPost.id).toBe("post-456");
      expect(newPost.authorId).toBe("user-123");

      // Find user with posts
      const userWithPosts = await client.user.findFirst({
        where: { id: "user-123" },
        include: { posts: true },
      });

      expect(userWithPosts?.posts).toHaveLength(1);
      expect(userWithPosts?.posts[0]?.title).toBe("Hello World");

      // Update user
      const updatedUser = await client.user.update({
        where: { id: "user-123" },
        data: { name: "Alice Updated" },
      });

      expect(updatedUser.name).toBe("Alice Updated");

      // Count users
      const count = await client.user.count({});
      expect(count).toBe(1);

      // Delete post then user
      await client.post.delete({ where: { id: "post-456" } });
      await client.user.delete({ where: { id: "user-123" } });

      const finalCount = await client.user.count({});
      expect(finalCount).toBe(0);

      await client.$disconnect();
    });

    test("performs transactions via client", async () => {
      const client = await PostgresCreateClient({
        schema,
        databaseUrl: TEST_CONNECTION_STRING,
      });

      // Push schema to create tables
      await syncLiveSchema(client);

      // Successful transaction
      await client.$transaction(async (tx) => {
        const user = await tx.user.create({
          data: {
            id: "tx-user-1",
            email: "tx@example.com",
            name: "Transaction User",
          },
        });

        await tx.post.create({
          data: {
            id: "tx-post-1",
            title: "Transaction Post",
            content: "Created in transaction",
            authorId: user.id,
          },
        });
      });

      const users = await client.user.findMany({});
      expect(users).toHaveLength(1);

      const posts = await client.post.findMany({});
      expect(posts).toHaveLength(1);

      await client.$disconnect();
    });

    test("raw Date cutoff in a non-UTC session compares in session time on owned and supplied clients", async () => {
      const table = "postgresjs_raw_date_cutoff";
      const cutoff = new Date("2026-12-04T02:00:00Z"); // 2026-12-03 21:00 America/New_York
      const verify = async (
        client: ReturnType<typeof PostgresCreateClient<typeof schema>>
      ) => {
        await client.$executeRawUnsafe(`DROP TABLE IF EXISTS "${table}"`);
        await client.$executeRawUnsafe(`
          CREATE TABLE "${table}" (
            id TEXT PRIMARY KEY,
            last_seen TIMESTAMP WITHOUT TIME ZONE NOT NULL,
            active BOOLEAN NOT NULL DEFAULT TRUE
          )
        `);
        await client.$executeRawUnsafe(`
          INSERT INTO "${table}" (id, last_seen, active) VALUES
            ('before', '2026-12-03 20:00:00', TRUE),
            ('after',  '2026-12-03 23:00:00', TRUE)
        `);
        await client.$transaction(async (tx) => {
          await tx.$executeRawUnsafe("SET LOCAL TIME ZONE 'America/New_York'");
          await tx.$executeRaw(
            sql`UPDATE "postgresjs_raw_date_cutoff" SET active = FALSE WHERE last_seen < ${cutoff}`
          );
        });
        const rows = await client.$queryRawUnsafe<
          { id: string; active: boolean }[]
        >(`SELECT id, active FROM "${table}" ORDER BY id`);
        expect(rows).toEqual([
          { id: "after", active: true },
          { id: "before", active: false },
        ]);

        const matched = await client.$transaction(async (tx) => {
          await tx.$executeRawUnsafe("SET LOCAL TIME ZONE 'America/New_York'");
          return tx.$queryRaw<{ id: string }[]>(
            sql`SELECT id FROM "postgresjs_raw_date_cutoff" WHERE last_seen < ALL(${[cutoff]})`
          );
        });
        expect(matched).toEqual([{ id: "before" }]);

        const unsafeMatched = await client.$transaction(async (tx) => {
          await tx.$executeRawUnsafe("SET LOCAL TIME ZONE 'America/New_York'");
          return tx.$queryRawUnsafe<{ id: string }[]>(
            `SELECT id FROM "${table}" WHERE last_seen < $1 ORDER BY id`,
            cutoff
          );
        });
        expect(unsafeMatched).toEqual([{ id: "before" }]);
        await client.$executeRawUnsafe(`DROP TABLE IF EXISTS "${table}"`);
      };

      const owned = PostgresCreateClient({
        schema,
        databaseUrl: TEST_CONNECTION_STRING,
      });
      try {
        await verify(owned);
      } finally {
        await owned.$disconnect();
      }

      const rawSql = postgres(String(TEST_CONNECTION_STRING), {
        types: vibormTypes,
      });
      const supplied = PostgresCreateClient({ schema, client: rawSql });
      try {
        await verify(supplied);
      } finally {
        await supplied.$disconnect();
        await rawSql.end();
      }
    });

    test("maps postgres.js query_timeout to retryable QUERY_TIMEOUT (V2002)", async () => {
      const client = PostgresCreateClient({
        schema,
        databaseUrl: TEST_CONNECTION_STRING,
        options: { query_timeout: 0.1 },
      });
      try {
        let caught: unknown;
        try {
          await client.$queryRawUnsafe("SELECT pg_sleep(2)");
        } catch (error) {
          caught = error;
        }
        expect(caught).toBeInstanceOf(QueryError);
        if (!(caught instanceof QueryError)) {
          throw new Error("expected QueryError");
        }
        expect(caught.code).toBe(VibORMErrorCode.QUERY_TIMEOUT);
        expect(isRetryableError(caught)).toBe(true);
        expect(caught.meta?.providerCode).toBe("QUERY_TIMEOUT");
        expect(caught.cause).toBeInstanceOf(Error);
      } finally {
        await client.$disconnect();
      }
    });
  });
});

vectorContract.register({
  driverName: "postgres.js",
  enabled: Boolean(PGVECTOR_TEST_CONNECTION_STRING),
  createDriver: () =>
    new PostgresDriver({
      databaseUrl: requirePgvectorConnectionString(),
      pgvector: true,
    }),
});
