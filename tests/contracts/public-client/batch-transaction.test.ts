import {
  BatchOnlyPGliteDriver,
  usePGliteSchemaFamily,
} from "@tests/fixtures/drivers/pglite";
/**
 * Batch Transaction Tests
 *
 * Tests for the Prisma-style $transaction([...]) batch API.
 * Verifies that operations can be awaited directly or batched together.
 */

import type { DatabaseAdapter } from "@adapters/database-adapter";
import { SQLiteAdapter } from "@adapters/databases/sqlite/sqlite-adapter";
import { createClient } from "@client/client";
import { Driver } from "@drivers/driver";
import { SQLite3Driver } from "@drivers/sqlite3";
import type { BatchQuery, QueryResult } from "@drivers/types";
import type { PGlite, Transaction } from "@electric-sql/pglite";
import { TransactionError, VibORMErrorCode } from "@errors";

import {
  isPendingOperation,
  PendingOperation,
} from "@query-engine/pending-operation";
import { s } from "@schema";
import { extension, sql, statement, unit } from "@src/index";
import { batchPrimaryKeyDataflowSchema } from "@tests/fixtures/batch-primary-key-dataflow-schema";
import { syncLiveSchema } from "@tests/fixtures/sync-schema";
import {
  overrideTransactionOperation,
  readTestTransactionOperation,
} from "@tests/fixtures/transaction-operation";
import type Database from "better-sqlite3";
import { beforeEach, describe, expect, test, vi } from "vitest";

// =============================================================================
// TEST SCHEMA
// =============================================================================

const user = s.model({
  id: s.string().id(),
  name: s.string(),
  email: s.string().unique(),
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

const schema = { user, post };

function transactionOperation(operation: unknown) {
  const capability = readTestTransactionOperation(operation);
  if (!capability) throw new Error("expected a transaction operation");
  return capability;
}

class NoAtomicTransactionDriver extends Driver<unknown, unknown> {
  readonly adapter: DatabaseAdapter = new SQLiteAdapter();
  override readonly supportsTransactions = false;
  override readonly supportsBatch = false;

  constructor() {
    super("sqlite", "no-atomic-test");
  }

  protected async initClient(): Promise<unknown> {
    return {};
  }

  protected closeClient(): Promise<void> {
    return Promise.resolve();
  }

  protected async execute<T>(): Promise<QueryResult<T>> {
    throw new Error("NoAtomicTransactionDriver cannot execute queries");
  }

  protected async executeRaw<T>(): Promise<QueryResult<T>> {
    throw new Error("NoAtomicTransactionDriver cannot execute queries");
  }

  protected async transaction<T>(
    _client: unknown,
    fn: (tx: unknown) => Promise<T>
  ): Promise<T> {
    return fn({});
  }
}

/** The SQLite dialect's batch-only shape (D1's), on a local file-free driver. */
class BatchOnlySQLite3Driver extends SQLite3Driver {
  override readonly supportsTransactions = false;
  override readonly supportsBatch = true;

  protected override async executeBatch<T>(
    client: Database.Database,
    queries: BatchQuery[]
  ): Promise<QueryResult<T>[]> {
    return this.transaction(client, async (tx) => {
      const results: QueryResult<T>[] = [];
      for (const query of queries) {
        results.push(await this.executeRaw<T>(tx, query.sql, query.params));
      }
      return results;
    });
  }
}

class InsertIdBatchOnlyPGliteDriver extends BatchOnlyPGliteDriver {
  private nextInsertId = 1;

  protected override async executeBatch<T>(
    client: PGlite | Transaction,
    queries: BatchQuery[]
  ): Promise<QueryResult<T>[]> {
    const results = await super.executeBatch<T>(client, queries);
    return results.map((result) => ({
      ...result,
      insertId: this.nextInsertId++,
    }));
  }
}

type TransactionCapableClient<TClient> = TClient & {
  $transaction<TResult>(
    operation:
      | readonly unknown[]
      | ((tx: TransactionCapableClient<TClient>) => TResult | Promise<TResult>)
  ): Promise<TResult>;
};

const withTransactions = <TClient>(
  client: TClient
): TransactionCapableClient<TClient> =>
  client as TransactionCapableClient<TClient>;

// =============================================================================
// TEST SETUP
// =============================================================================

// A private schema on the worker's shared database per schema this file binds.
// The family syncs the tables and empties them between tests, which is what the
// per-case databases and the manual DELETEs did.
const getFamily = usePGliteSchemaFamily(schema);
const getDataflowFamily = usePGliteSchemaFamily(batchPrimaryKeyDataflowSchema);

let client: ReturnType<typeof getFamily>["client"];

beforeEach(() => {
  client = getFamily().client;
});

// =============================================================================
// TESTS
// =============================================================================

describe("PendingOperation", () => {
  test("model operations return PendingOperation", () => {
    const operation = client.user.findMany();
    expect(isPendingOperation(operation)).toBe(true);
    expect(operation).toBeInstanceOf(PendingOperation);
  });

  test("PendingOperation can be awaited directly", async () => {
    // Create a user first
    await client.user.create({
      data: { id: "1", name: "Alice", email: "alice@test.com" },
    });

    // findMany returns PendingOperation that can be awaited
    const users = await client.user.findMany();
    expect(users).toHaveLength(1);
    expect(users[0]!.name).toBe("Alice");
  });

  test("a pending operation exposes only its awaited application result", async () => {
    await client.user.create({
      data: { id: "1", name: "Bob", email: "bob@test.com" },
    });

    const users = await client.user.findMany();
    expect(users).toHaveLength(1);
    expect(users[0]!.name).toBe("Bob");
  });

  test("simple operations carry private array authority", () => {
    const findOp = client.user.findMany();
    expect(transactionOperation(findOp)).toBeDefined();

    const createOp = client.user.create({
      data: { id: "1", name: "Test", email: "test@test.com" },
    });
    expect(transactionOperation(createOp)).toBeDefined();
  });

  test("composed createMany writes carry private array authority", () => {
    const nestedCreateManyOp = client.user.create({
      data: {
        id: "1",
        name: "Test",
        email: "test@test.com",
        posts: {
          createMany: {
            data: [{ id: "p1", title: "Post 1" }],
          },
        },
      },
    });

    expect(transactionOperation(nestedCreateManyOp).prepare()).toBeUndefined();
  });

  test("updates with composed createMany carry private array authority", () => {
    const nestedUpdateOp = client.user.update({
      where: { id: "1" },
      data: {
        posts: {
          createMany: {
            data: [{ id: "p1", title: "Post 1" }],
          },
        },
      },
    });

    expect(transactionOperation(nestedUpdateOp).prepare()).toBeUndefined();
  });

  test("updates with composed connect carry private array authority", () => {
    const nestedUpdateOp = client.user.update({
      where: { id: "1" },
      data: {
        posts: {
          connect: { id: "p1" },
        },
      },
    });

    expect(transactionOperation(nestedUpdateOp).prepare()).toBeUndefined();
  });

  test("updates with a composed set target carry private array authority", () => {
    const nestedUpdateOp = client.user.update({
      where: { id: "1" },
      data: {
        posts: {
          set: { id: "p1" },
        },
      },
    });

    expect(transactionOperation(nestedUpdateOp).prepare()).toBeUndefined();
  });

  test("updates with connectOrCreate carry private array authority", () => {
    const nestedUpdateOp = client.user.update({
      where: { id: "1" },
      data: {
        posts: {
          connectOrCreate: {
            where: { id: "p1" },
            create: {
              id: "p1",
              title: "Post 1",
            },
          },
        },
      },
    });

    expect(transactionOperation(nestedUpdateOp).prepare()).toBeUndefined();
  });

  test("upserts with composed create carry private array authority", () => {
    const nestedUpsertOp = client.user.upsert({
      where: { id: "1" },
      create: {
        id: "1",
        name: "Test",
        email: "test@test.com",
        posts: {
          create: [{ id: "p1", title: "Post 1" }],
        },
      },
      update: { name: "Updated" },
    });

    expect(transactionOperation(nestedUpsertOp).prepare()).toBeUndefined();
  });

  test("upserts with composed createMany carry private array authority", () => {
    const nestedUpsertOp = client.user.upsert({
      where: { id: "1" },
      create: {
        id: "1",
        name: "Test",
        email: "test@test.com",
      },
      update: {
        posts: {
          createMany: {
            data: [{ id: "p1", title: "Post 1" }],
          },
        },
      },
    });

    expect(transactionOperation(nestedUpsertOp).prepare()).toBeUndefined();
  });

  test("upserts with composed connect carry private array authority", () => {
    const nestedUpsertOp = client.user.upsert({
      where: { id: "1" },
      create: {
        id: "1",
        name: "Test",
        email: "test@test.com",
      },
      update: {
        posts: {
          connect: { id: "p1" },
        },
      },
    });

    expect(transactionOperation(nestedUpsertOp).prepare()).toBeUndefined();
  });

  test("simple create carries private array authority", () => {
    const simpleCreateOp = client.user.create({
      data: { id: "1", name: "Test", email: "test@test.com" },
    });
    expect(transactionOperation(simpleCreateOp)).toBeDefined();
  });
});

describe("$transaction with callback", () => {
  test("executes operations within a transaction", async () => {
    await withTransactions(client).$transaction(async (tx) => {
      await tx.user.create({
        data: { id: "1", name: "Charlie", email: "charlie@test.com" },
      });
      await tx.post.create({
        data: { id: "1", title: "Hello World", authorId: "1" },
      });
    });

    const users = await client.user.findMany();
    const posts = await client.post.findMany();
    expect(users).toHaveLength(1);
    expect(posts).toHaveLength(1);
  });

  test("rolls back on error", async () => {
    try {
      await withTransactions(client).$transaction(async (tx) => {
        await tx.user.create({
          data: { id: "1", name: "Dave", email: "dave@test.com" },
        });
        // This should fail due to duplicate email
        await tx.user.create({
          data: { id: "2", name: "Dave2", email: "dave@test.com" },
        });
      });
    } catch {
      // Expected to fail
    }

    // Neither user should be created due to rollback
    const users = await client.user.findMany();
    expect(users).toHaveLength(0);
  });

  /**
   * REWRITTEN for decision D-2 (W5-U3). This test used to pin "every second
   * argument is rejected", including `{}`. Options are now accepted, so the
   * contract it defends changes shape: a *malformed* options object is still
   * refused before the callback runs, an empty one asks for nothing and is
   * simply allowed through, and a misspelling never passes for the real thing.
   */
  test("refuses a malformed options object before running the callback", async () => {
    let callbackCalled = false;
    const symbolOptions = { [Symbol("timeout")]: 5 };
    const transaction = withTransactions(client).$transaction;

    for (const options of [
      { isolationLevel: "serializable" }, // Prisma spells it "Serializable"
      { isolationLevels: "Serializable" }, // misspelled key
      { timeout: 0 }, // not a positive duration
      { timeout: "5s" }, // not a number
      symbolOptions, // symbol keys are still keys, not free passes
      42, // not an object at all
    ]) {
      await expect(
        Reflect.apply(transaction, client, [
          async () => {
            callbackCalled = true;
          },
          options,
        ])
      ).rejects.toMatchObject({
        name: "TransactionError",
        code: VibORMErrorCode.INVALID_TRANSACTION_INPUT,
      });
    }

    expect(callbackCalled).toBe(false);
  });

  test("an empty options object asks for nothing and runs the callback", async () => {
    let callbackCalled = false;
    const transaction = withTransactions(client).$transaction;

    await Reflect.apply(transaction, client, [
      async () => {
        callbackCalled = true;
      },
      {},
    ]);

    expect(callbackCalled).toBe(true);
  });

  test("an option this driver honors reaches the callback", async () => {
    let callbackCalled = false;
    const transaction = withTransactions(client).$transaction;

    // PGlite honors all four levels; the typed refusals a driver *cannot*
    // honor are pinned per driver in tests/drivers/transaction-portability and
    // proved in tests/drivers/transaction-options-behavior.
    await Reflect.apply(transaction, client, [
      async () => {
        callbackCalled = true;
      },
      { isolationLevel: "Serializable", timeout: 5000, maxWait: 5000 },
    ]);

    expect(callbackCalled).toBe(true);
  });

  test("rejects callback transactions for non-atomic drivers", async () => {
    const nonAtomicClient = createClient({
      schema,
      driver: new NoAtomicTransactionDriver(),
    });

    await expect(
      withTransactions(nonAtomicClient).$transaction(async () => "unused")
    ).rejects.toBeInstanceOf(TransactionError);

    await nonAtomicClient.$disconnect();
  });
});

describe("$transaction with array (batch mode)", () => {
  test("executes multiple operations atomically", async () => {
    // Create users first
    await client.user.create({
      data: { id: "1", name: "Eve", email: "eve@test.com" },
    });
    await client.user.create({
      data: { id: "2", name: "Frank", email: "frank@test.com" },
    });

    // Batch read operations
    const [users, posts] = await withTransactions(client).$transaction([
      client.user.findMany(),
      client.post.findMany(),
    ]);

    expect(users).toHaveLength(2);
    expect(posts).toHaveLength(0);
  });

  test("batches write operations", async () => {
    const [user1, user2] = await withTransactions(client).$transaction([
      client.user.create({
        data: { id: "1", name: "Grace", email: "grace@test.com" },
      }),
      client.user.create({
        data: { id: "2", name: "Henry", email: "henry@test.com" },
      }),
    ]);

    expect(user1.name).toBe("Grace");
    expect(user2.name).toBe("Henry");

    const allUsers = await client.user.findMany();
    expect(allUsers).toHaveLength(2);
  });

  // A relation-bearing `update` whose statements need no answer of the
  // database between them is one unit: it rides the array's batch.
  test("batch-only driver takes a nested write operation that fits one unit on the array route", async () => {
    const family = getFamily();
    const setupClient = family.client;
    // A SECOND driver over the family's database must name the schema the
    // family provisioned, or it addresses `public`, where this suite has no
    // tables.
    const batchOnlyClient = createClient({
      schema,
      driver: new BatchOnlyPGliteDriver({
        client: family.database,
        namespace: family.namespace,
      }),
    });

    try {
      await setupClient.user.create({
        data: { id: "1", name: "Nested", email: "nested@test.com" },
      });

      await expect(
        withTransactions(batchOnlyClient).$transaction([
          batchOnlyClient.user.update({
            where: { id: "1" },
            data: {
              name: "Nested Updated",
              posts: {
                create: { id: "p1", title: "Nested post" },
              },
            },
          }),
          batchOnlyClient.post.count(),
        ])
      ).resolves.toEqual([
        { id: "1", name: "Nested Updated", email: "nested@test.com" },
        1,
      ]);

      // The member's statements rode the array's one batch: both rows are
      // written.
      expect(await batchOnlyClient.user.findMany()).toEqual([
        { id: "1", name: "Nested Updated", email: "nested@test.com" },
      ]);
      expect(await batchOnlyClient.post.findMany()).toMatchObject([
        { id: "p1", title: "Nested post" },
      ]);
    } finally {
      await batchOnlyClient.$disconnect();
    }
  });

  // The shared result is partitioned across the members, the relation-bearing
  // one among them, with per-statement insert ids.
  test("batch-only shared parsing partitions the batch across a member's relation-bearing update", async () => {
    const family = getFamily();
    const setupClient = family.client;
    const batchOnlyClient = createClient({
      schema,
      driver: new InsertIdBatchOnlyPGliteDriver({
        client: family.database,
        namespace: family.namespace,
      }),
    });

    try {
      await setupClient.user.create({
        data: { id: "1", name: "Before", email: "partition@test.com" },
      });

      const beforeSource = batchOnlyClient.user.findUnique({
        where: { id: "1" },
        select: { name: true },
      });
      const beforeCapability = transactionOperation(beforeSource);
      const beforeParser = vi.fn((raw: QueryResult<unknown>) =>
        beforeCapability.parseResult(raw)
      );
      const beforeOperation = overrideTransactionOperation(beforeSource, {
        parseResult: beforeParser,
      });
      const updateSource = batchOnlyClient.user.update({
        where: { id: "1" },
        data: {
          name: "After",
          posts: { create: { id: "p1", title: "Partitioned" } },
        },
        select: { name: true },
      });
      const updateCapability = transactionOperation(updateSource);
      let preparedQueryCount = 0;
      let preparedInsertIds: Array<number | bigint | undefined> | undefined;
      const updateOperation = overrideTransactionOperation(updateSource, {
        prepareBatch: async () => {
          const prepared = await updateCapability.prepareBatch();
          if (!prepared) return undefined;
          preparedQueryCount = prepared.queries.length;
          return {
            ...prepared,
            parseResult: (batchResults) => {
              preparedInsertIds = batchResults.map((result) => result.insertId);
              return prepared.parseResult(batchResults);
            },
          };
        },
      });

      await expect(
        withTransactions(batchOnlyClient).$transaction([
          beforeOperation,
          updateOperation,
          batchOnlyClient.post.findMany({
            orderBy: { id: "asc" },
            select: { id: true, title: true },
          }),
        ])
      ).resolves.toEqual([
        { name: "Before" },
        { name: "After" },
        [{ id: "p1", title: "Partitioned" }],
      ]);

      // The relation-bearing member prepared its statements, the shared result
      // was partitioned across the members, and each parser ran on its part.
      expect(preparedQueryCount).toBeGreaterThan(1);
      expect(preparedInsertIds).toHaveLength(preparedQueryCount);
      expect(beforeParser).toHaveBeenCalledTimes(1);
      expect(await batchOnlyClient.user.findMany()).toEqual([
        { id: "1", name: "After", email: "partition@test.com" },
      ]);
    } finally {
      await batchOnlyClient.$disconnect();
    }
  });

  test(
    "batch-only transaction rolls back earlier generated refs when a later nested plan fails",
    { timeout: 30_000 },
    async () => {
      const family = getDataflowFamily();
      const batchOnlyClient = createClient({
        schema: batchPrimaryKeyDataflowSchema,
        driver: new BatchOnlyPGliteDriver({
          client: family.database,
          namespace: family.namespace,
        }),
      });

      try {
        await expect(
          withTransactions(batchOnlyClient).$transaction([
            batchOnlyClient.generatedUser.create({
              data: {
                name: "Earlier generated",
                featuredChildId: null,
                posts: {
                  create: {
                    title: "Earlier child",
                    slug: "earlier-generated-child",
                  },
                },
              },
            }),
            batchOnlyClient.generatedUser.create({
              data: {
                name: "Later failing generated",
                featuredChildId: null,
                posts: {
                  create: [
                    { title: "Duplicate one", slug: "duplicate-flattened" },
                    { title: "Duplicate two", slug: "duplicate-flattened" },
                  ],
                },
              },
            }),
          ])
        ).rejects.toThrow();

        const [users, posts] = await Promise.all([
          batchOnlyClient.generatedUser.findMany(),
          batchOnlyClient.generatedPost.findMany(),
        ]);
        expect(users).toHaveLength(0);
        expect(posts).toHaveLength(0);
      } finally {
        await batchOnlyClient.$disconnect();
      }
    }
  );

  test("returns results in correct order", async () => {
    await client.user.create({
      data: { id: "1", name: "Ivy", email: "ivy@test.com" },
    });

    const [count, users, firstUser] = await withTransactions(
      client
    ).$transaction([
      client.user.count(),
      client.user.findMany(),
      client.user.findFirst(),
    ]);

    expect(count).toBe(1);
    expect(users).toHaveLength(1);
    expect(firstUser?.name).toBe("Ivy");
  });

  test("rejects non-PendingOperation items", async () => {
    await expect(
      withTransactions(client).$transaction([
        Promise.resolve("not a pending operation"),
      ])
    ).rejects.toThrow("$transaction array requires pending operations");
  });

  test("rejects batch transactions when the driver has no atomic mode", async () => {
    const nonAtomicClient = createClient({
      schema,
      driver: new NoAtomicTransactionDriver(),
    });

    await expect(
      withTransactions(nonAtomicClient).$transaction([
        nonAtomicClient.user.findMany(),
      ])
    ).rejects.toBeInstanceOf(TransactionError);

    await nonAtomicClient.$disconnect();
  });

  /**
   * REWRITTEN for decision D-2 (W5-U3). The old pin asserted `{}` was rejected
   * here. What must survive is the *ordering*: the empty-array fast path
   * returns before any driver call, so an option that could not be honored has
   * to be refused before that return — otherwise it would be accepted and
   * ignored on exactly the path where nothing runs.
   */
  test("refuses an unhonorable batch option before the empty-array fast path", async () => {
    const transaction = withTransactions(client).$transaction;
    // timeout is not on offer for the array form on any driver.
    await expect(
      Reflect.apply(transaction, client, [[], { timeout: 5 }])
    ).rejects.toMatchObject({
      name: "TransactionError",
      code: VibORMErrorCode.INVALID_TRANSACTION_INPUT,
    });
    await expect(
      Reflect.apply(transaction, client, [[], { isolationLevel: "bogus" }])
    ).rejects.toMatchObject({
      code: VibORMErrorCode.INVALID_TRANSACTION_INPUT,
    });
    // An empty options object asks for nothing, so the fast path still applies.
    await expect(Reflect.apply(transaction, client, [[], {}])).resolves.toEqual(
      []
    );
  });
});

/**
 * `limit: 0` is the bulk write that affects nothing: it compiles to an EMPTY
 * fragment (BulkCountOperation / ManyAndReturnOperation), so it contributes
 * zero statements to a shared batch. The documented answer is `{ count: 0 }` /
 * `[]` with no batch caveat (delete-many.mdx, update-many.mdx).
 *
 * A batch made only of such writes therefore has NOTHING to send — which is not
 * the same thing as a payload that "cannot be batched atomically", the refusal
 * it used to draw on a batch-only driver. The refusal also contradicted itself:
 * adding any statement-emitting sibling made the same operation succeed.
 */
describe("$transaction([...]) with statement-free operations", () => {
  const bootBatchOnly = async () => {
    const family = getFamily();
    return createClient({
      schema,
      driver: new BatchOnlyPGliteDriver({
        client: family.database,
        namespace: family.namespace,
      }),
    });
  };

  test("batch-only: a sole limit-0 deleteMany is the documented no-op", async () => {
    const batchOnlyClient = await bootBatchOnly();
    try {
      await batchOnlyClient.user.create({
        data: { id: "1", name: "Keep", email: "keep@test.com" },
      });

      await expect(
        withTransactions(batchOnlyClient).$transaction([
          batchOnlyClient.user.deleteMany({ where: { id: "1" }, limit: 0 }),
        ])
      ).resolves.toEqual([{ count: 0 }]);

      expect(await batchOnlyClient.user.findMany()).toHaveLength(1);
    } finally {
      await batchOnlyClient.$disconnect();
    }
  });

  test("batch-only: a sole limit-0 updateMany is the documented no-op", async () => {
    const batchOnlyClient = await bootBatchOnly();
    try {
      await batchOnlyClient.user.create({
        data: { id: "1", name: "Keep", email: "keep@test.com" },
      });

      await expect(
        withTransactions(batchOnlyClient).$transaction([
          batchOnlyClient.user.updateMany({
            where: { id: "1" },
            data: { name: "Changed" },
            limit: 0,
          }),
        ])
      ).resolves.toEqual([{ count: 0 }]);

      expect((await batchOnlyClient.user.findMany())[0]?.name).toBe("Keep");
    } finally {
      await batchOnlyClient.$disconnect();
    }
  });

  test("batch-only: a sole limit-0 row-returning deleteMany returns no rows", async () => {
    const batchOnlyClient = await bootBatchOnly();
    try {
      await batchOnlyClient.user.create({
        data: { id: "1", name: "Keep", email: "keep@test.com" },
      });

      await expect(
        withTransactions(batchOnlyClient).$transaction([
          batchOnlyClient.user.deleteMany({
            where: { id: "1" },
            limit: 0,
            select: { id: true },
          }),
        ])
      ).resolves.toEqual([[]]);

      expect(await batchOnlyClient.user.findMany()).toHaveLength(1);
    } finally {
      await batchOnlyClient.$disconnect();
    }
  });

  test("batch-only: a batch of nothing but limit-0 writes answers once per operation", async () => {
    const batchOnlyClient = await bootBatchOnly();
    try {
      await batchOnlyClient.user.create({
        data: { id: "1", name: "Keep", email: "keep@test.com" },
      });

      await expect(
        withTransactions(batchOnlyClient).$transaction([
          batchOnlyClient.user.deleteMany({ where: { id: "1" }, limit: 0 }),
          batchOnlyClient.user.updateMany({
            data: { name: "Changed" },
            limit: 0,
          }),
        ])
      ).resolves.toEqual([{ count: 0 }, { count: 0 }]);

      expect(await batchOnlyClient.user.findMany()).toEqual([
        { id: "1", name: "Keep", email: "keep@test.com" },
      ]);
    } finally {
      await batchOnlyClient.$disconnect();
    }
  });

  test("batch-only: a limit-0 sibling still leaves the real write atomic", async () => {
    const batchOnlyClient = await bootBatchOnly();
    try {
      // The mixed batch commits: the no-op answers 0, the real write lands.
      await expect(
        withTransactions(batchOnlyClient).$transaction([
          batchOnlyClient.user.deleteMany({
            where: { id: "nobody" },
            limit: 0,
          }),
          batchOnlyClient.user.create({
            data: { id: "1", name: "Real", email: "real@test.com" },
          }),
        ])
      ).resolves.toMatchObject([{ count: 0 }, { id: "1", name: "Real" }]);
      expect(await batchOnlyClient.user.findMany()).toHaveLength(1);

      // …and when a sibling fails, the mixed batch still rolls back whole.
      await expect(
        withTransactions(batchOnlyClient).$transaction([
          batchOnlyClient.user.deleteMany({
            where: { id: "nobody" },
            limit: 0,
          }),
          batchOnlyClient.user.create({
            data: { id: "2", name: "Second", email: "second@test.com" },
          }),
          batchOnlyClient.user.create({
            data: { id: "3", name: "Clash", email: "real@test.com" },
          }),
        ])
      ).rejects.toThrow();
      expect(await batchOnlyClient.user.findMany()).toHaveLength(1);
    } finally {
      await batchOnlyClient.$disconnect();
    }
  });

  test("transaction driver: the same batches give the same answers", async () => {
    await client.user.create({
      data: { id: "1", name: "Keep", email: "keep@test.com" },
    });

    await expect(
      withTransactions(client).$transaction([
        client.user.deleteMany({ where: { id: "1" }, limit: 0 }),
        client.user.updateMany({ data: { name: "Changed" }, limit: 0 }),
      ])
    ).resolves.toEqual([{ count: 0 }, { count: 0 }]);

    await expect(
      withTransactions(client).$transaction([
        client.user.deleteMany({
          where: { id: "1" },
          limit: 0,
          select: { id: true },
        }),
      ])
    ).resolves.toEqual([[]]);

    expect(await client.user.findMany()).toEqual([
      { id: "1", name: "Keep", email: "keep@test.com" },
    ]);
  });
});

// A batch-only update or delete checks root presence inside the batch.
// After rollback a single possible failure remains attributable, while
// competing failures need a provider statement index.
describe("$transaction([...]) guard attribution after rollback", () => {
  const bootBatchOnly = async () => {
    const family = getFamily();
    await family.client.user.create({
      data: { id: "b", name: "Bea", email: "bea@test.com" },
    });
    return createClient({
      schema,
      driver: new BatchOnlyPGliteDriver({
        client: family.database,
        namespace: family.namespace,
      }),
    });
  };

  test("a volatile raw SELECT can satisfy an earlier guard until rollback", async () => {
    const db = await bootBatchOnly();
    const { database, namespace } = getFamily();
    try {
      await database.exec(`CREATE FUNCTION "${namespace}".put_author() RETURNS void LANGUAGE SQL VOLATILE AS $$
        INSERT INTO "${namespace}"."user" (id, name, email) VALUES ('a', 'A', 'a@test.com')
      $$`);
      await expect(
        withTransactions(db).$transaction([
          db.$queryRawUnsafe(`SELECT "${namespace}".put_author()`),
          db.user.update({ where: { id: "a" }, data: { name: "changed" } }),
          db.post.update({
            where: { id: "missing" },
            data: { title: "changed" },
          }),
        ])
      ).rejects.toMatchObject({ name: "NestedWriteAssertionError" });
      expect(await db.user.findUnique({ where: { id: "a" } })).toBeNull();
    } finally {
      await db.$disconnect();
    }
  });

  test("a commit after rollback cannot exonerate the first failed guard", async () => {
    const { database, namespace } = getFamily();
    class RacingDriver extends BatchOnlyPGliteDriver {
      protected override async executeBatch<T>(
        connection: PGlite | Transaction,
        queries: BatchQuery[]
      ) {
        try {
          return await super.executeBatch<T>(connection, queries);
        } catch (error) {
          await database.exec(
            `INSERT INTO "${namespace}"."user" (id, name, email) VALUES ('a', 'A', 'a@test.com')`
          );
          throw error;
        }
      }
    }
    const db = createClient({
      schema,
      driver: new RacingDriver({ client: database, namespace }),
    });
    try {
      await expect(
        withTransactions(db).$transaction([
          db.user.update({ where: { id: "a" }, data: { name: "changed" } }),
          db.post.update({
            where: { id: "missing" },
            data: { title: "changed" },
          }),
        ])
      ).rejects.toMatchObject({ name: "NestedWriteAssertionError" });
      expect(
        await client.user.findUnique({ where: { id: "a" } })
      ).toMatchObject({ name: "A" });
    } finally {
      await db.$disconnect();
    }
  });

  test("batch-only: a sibling delete makes the update's own NotFoundError", async () => {
    const batchOnlyClient = await bootBatchOnly();
    try {
      await expect(
        withTransactions(batchOnlyClient).$transaction([
          batchOnlyClient.user.deleteMany({ where: { id: "b" } }),
          batchOnlyClient.user.update({
            where: { id: "b" },
            data: { name: "GONE" },
          }),
        ])
      ).rejects.toMatchObject({
        name: "NotFoundError",
        code: VibORMErrorCode.RECORD_NOT_FOUND,
        prismaCode: "P2025",
        message: "No user record found for update",
      });

      // The batch rolled back whole, as it always did.
      expect(await batchOnlyClient.user.findMany()).toEqual([
        { id: "b", name: "Bea", email: "bea@test.com" },
      ]);
    } finally {
      await batchOnlyClient.$disconnect();
    }
  });

  test("batch-only: a sibling that invalidates an extended whereUnique names the delete", async () => {
    const batchOnlyClient = await bootBatchOnly();
    try {
      await expect(
        withTransactions(batchOnlyClient).$transaction([
          batchOnlyClient.user.updateMany({
            where: { id: "b" },
            data: { name: "renamed" },
          }),
          batchOnlyClient.user.delete({ where: { id: "b", name: "Bea" } }),
        ])
      ).rejects.toMatchObject({
        name: "NotFoundError",
        code: VibORMErrorCode.RECORD_NOT_FOUND,
        prismaCode: "P2025",
        message: "No user record found for delete",
      });

      expect(await batchOnlyClient.user.findMany()).toEqual([
        { id: "b", name: "Bea", email: "bea@test.com" },
      ]);
    } finally {
      await batchOnlyClient.$disconnect();
    }
  });

  test("transaction driver: the same batches raise the same typed errors", async () => {
    await client.user.create({
      data: { id: "b", name: "Bea", email: "bea@test.com" },
    });

    await expect(
      withTransactions(client).$transaction([
        client.user.deleteMany({ where: { id: "b" } }),
        client.user.update({ where: { id: "b" }, data: { name: "GONE" } }),
      ])
    ).rejects.toMatchObject({
      name: "NotFoundError",
      code: VibORMErrorCode.RECORD_NOT_FOUND,
      prismaCode: "P2025",
      message: "No user record found for update",
    });

    await expect(
      withTransactions(client).$transaction([
        client.user.updateMany({
          where: { id: "b" },
          data: { name: "renamed" },
        }),
        client.user.delete({ where: { id: "b", name: "Bea" } }),
      ])
    ).rejects.toMatchObject({
      name: "NotFoundError",
      code: VibORMErrorCode.RECORD_NOT_FOUND,
      prismaCode: "P2025",
      message: "No user record found for delete",
    });

    expect(await client.user.findMany()).toEqual([
      { id: "b", name: "Bea", email: "bea@test.com" },
    ]);
  });

  test("batch-only: unindexed parent and connect guards disagree, standalone connect remains typed", async () => {
    const batchOnlyClient = await bootBatchOnly();
    try {
      // The parent could have appeared after rollback. Neither guard can
      // identify itself from the current database contents.
      await expect(
        withTransactions(batchOnlyClient).$transaction([
          batchOnlyClient.user.update({
            where: { id: "b" },
            data: { posts: { connect: { id: "never-existed" } } },
          }),
        ])
      ).rejects.toMatchObject({ name: "NestedWriteAssertionError" });

      await expect(
        batchOnlyClient.user.update({
          where: { id: "b" },
          data: { posts: { connect: { id: "never-existed" } } },
        })
      ).rejects.toMatchObject({
        name: "NestedWriteError",
        message: expect.stringContaining("target not found"),
      });

      expect(await batchOnlyClient.user.findMany()).toEqual([
        { id: "b", name: "Bea", email: "bea@test.com" },
      ]);
    } finally {
      await batchOnlyClient.$disconnect();
    }
  });

  test("batch-only: guards that disagree stay un-attributable rather than guess", async () => {
    const batchOnlyClient = await bootBatchOnly();
    try {
      // The post belongs to a DIFFERENT author, so deleting "b" below breaks no
      // foreign key and the batch reaches the guards.
      await batchOnlyClient.user.create({
        data: { id: "c", name: "Cyd", email: "cyd@test.com" },
      });
      await batchOnlyClient.post.create({
        data: { id: "p", title: "Post", authorId: "c" },
      });

      // Two guards, two different (model, operation) attributions: the user
      // update's premise is the one a sibling broke, but after the rollback
      // both probe clean, so nothing here identifies WHICH fired. It fails
      // closed with the raw assertion rather than blaming one at random.
      await expect(
        withTransactions(batchOnlyClient).$transaction([
          batchOnlyClient.user.deleteMany({ where: { id: "b" } }),
          batchOnlyClient.user.update({
            where: { id: "b" },
            data: { name: "GONE" },
          }),
          batchOnlyClient.post.update({
            where: { id: "p" },
            data: { title: "Retitled" },
          }),
        ])
      ).rejects.toMatchObject({
        name: "NestedWriteAssertionError",
        code: VibORMErrorCode.NESTED_WRITE_ASSERTION_FAILED,
      });
    } finally {
      await batchOnlyClient.$disconnect();
    }
  });
});

/**
 * The other side of the attribution rule above: a batch failure NO guard caused.
 *
 * A native batch is normalized against the joined SQL, so one guard's assertion
 * statement arms the assertion detector for every statement in the batch — and a
 * literal `divide: 0` on a plain numeric column reaches the database (the
 * pre-flight refusals cover produced values and PK fields, not literals), where
 * it raises the very SQLSTATE the Postgres assertion trick uses. Reconstructing
 * the guard's failure there reports `NotFoundError` / P2025 for a row that is
 * present and untouched — a specific, actionable, WRONG claim, and further from
 * the transaction path than the raw error it replaced.
 */
describe("$transaction([...]) attribution of a failure no guard caused", () => {
  const counter = s
    .model({ id: s.string().id(), n: s.int(), label: s.string() })
    .map("batch_attribution_counter");
  const counterSchema = { counter };
  const getCounterFamily = usePGliteSchemaFamily(counterSchema);

  const bootCounters = async () => {
    const family = getCounterFamily();
    const setupClient = family.client;
    await setupClient.counter.create({ data: { id: "a", n: 10, label: "A" } });
    await setupClient.counter.create({ data: { id: "b", n: 20, label: "B" } });
    return {
      batchOnly: createClient({
        schema: counterSchema,
        driver: new BatchOnlyPGliteDriver({
          client: family.database,
          namespace: family.namespace,
        }),
      }),
      transactional: setupClient,
    };
  };

  const intact = [
    { id: "a", n: 10, label: "A" },
    { id: "b", n: 20, label: "B" },
  ];

  test("batch-only: a divide-by-zero is not reported as the sole guard's NotFoundError", async () => {
    const { batchOnly, transactional } = await bootCounters();
    try {
      const failure = await withTransactions(batchOnly)
        .$transaction([
          batchOnly.counter.update({
            where: { id: "a" },
            data: { n: { divide: 0 } },
          }),
        ])
        .then(
          () => undefined,
          (error: unknown) => error as Error & { prismaCode?: string | null }
        );

      expect(failure).toBeDefined();
      // Row "a" is right there, so P2025 would assert something false about it.
      expect(failure?.name).not.toBe("NotFoundError");
      expect(failure?.prismaCode ?? null).not.toBe("P2025");
      expect(
        await transactional.counter.findMany({ orderBy: { id: "asc" } })
      ).toEqual(intact);
    } finally {
      await batchOnly.$disconnect();
    }
  });

  test("batch-only: a healthy guarded sibling does not lend the failure its name", async () => {
    const { batchOnly, transactional } = await bootCounters();
    try {
      const failure = await withTransactions(batchOnly)
        .$transaction([
          batchOnly.counter.update({
            where: { id: "b" },
            data: { label: "changed" },
          }),
          batchOnly.counter.update({
            where: { id: "a" },
            data: { n: { divide: 0 } },
          }),
        ])
        .then(
          () => undefined,
          (error: unknown) => error as Error & { prismaCode?: string | null }
        );

      expect(failure).toBeDefined();
      expect(failure?.name).not.toBe("NotFoundError");
      expect(failure?.prismaCode ?? null).not.toBe("P2025");
      expect(
        await transactional.counter.findMany({ orderBy: { id: "asc" } })
      ).toEqual(intact);
    } finally {
      await batchOnly.$disconnect();
    }
  });

  test("transaction driver: the same payload never claimed a missing record", async () => {
    const { batchOnly, transactional } = await bootCounters();
    try {
      const failure = await withTransactions(transactional)
        .$transaction([
          transactional.counter.update({
            where: { id: "a" },
            data: { n: { divide: 0 } },
          }),
        ])
        .then(
          () => undefined,
          (error: unknown) => error as Error & { prismaCode?: string | null }
        );

      expect(failure).toBeDefined();
      expect(failure?.name).not.toBe("NotFoundError");
      expect(failure?.prismaCode ?? null).not.toBe("P2025");
    } finally {
      await batchOnly.$disconnect();
    }
  });
});

/**
 * The same rule on the SQLite dialect — the one every batch-only SQLite driver
 * runs, D1 included. Its assertion trick is `json_extract` on invalid JSON, but
 * an ORDINARY path filter is spelled with the `->` / `->>` operators, so the
 * counterfeit shape looks nothing like the trick and a signature that knew only
 * the function name read it as harmless.
 *
 * The malformed row is inserted with a raw statement: viborm's own writes are
 * always valid JSON, but the column can hold anything a legacy row, another
 * writer, or a raw statement put there — and `->` raises SQLite's "malformed
 * JSON" the moment the filter reaches it.
 */
describe("$transaction([...]) attribution on the SQLite dialect", () => {
  test("a view or trigger raising malformed JSON cannot impersonate a guard", async () => {
    const db = createClient({ schema, driver: new BatchOnlySQLite3Driver() });
    try {
      await syncLiveSchema(db);
      await db.user.create({
        data: { id: "a", name: "A", email: "a@test.com" },
      });
      const update = () =>
        db.user.update({ where: { id: "a" }, data: { name: "changed" } });
      await db.$executeRawUnsafe(
        "CREATE VIEW broken AS SELECT json_extract('bad', '$') AS x"
      );
      await expect(
        withTransactions(db).$transaction([
          db.$queryRawUnsafe("SELECT * FROM broken"),
          update(),
        ])
      ).rejects.toMatchObject({ name: "QueryError", code: "V2001" });
      await db.$executeRawUnsafe(
        "CREATE TRIGGER broken_update BEFORE UPDATE ON user BEGIN SELECT json_extract('bad', '$'); END"
      );
      await expect(update()).rejects.toMatchObject({
        name: "QueryError",
        code: "V2001",
      });
      await expect(
        withTransactions(db).$transaction([update()])
      ).rejects.toMatchObject({ name: "QueryError", code: "V2001" });
      expect(await db.user.findUnique({ where: { id: "a" } })).toMatchObject({
        name: "A",
      });
    } finally {
      await db.$disconnect();
    }
  });

  test("JSON filters ignore object order while unique selectors and nested writes honor the physical key", async () => {
    const parent = s.model({ id: s.string().id(), docs: s.toMany(() => doc) });
    const doc = s
      .model({
        key: s.json(),
        label: s.string(),
        parentId: s.string().nullable(),
        parent: s
          .toOne(() => parent)
          .fields("parentId")
          .references("id"),
      })
      .id(["key", "label"]);
    const db = createClient({
      schema: { parent, doc },
      driver: new SQLite3Driver(),
    });
    try {
      await syncLiveSchema(db);
      const first = { key: { a: 1, b: 2 }, label: "x" };
      const second = { key: { b: 2, a: 1 }, label: "x" };
      const one = { key_label: first };
      const two = { key_label: second };
      await db.doc.createMany({ data: [first, second] });
      expect(
        await db.doc.count({ where: { key: { equals: first.key } } })
      ).toBe(2);
      await db.parent.create({ data: { id: "p", docs: { connect: [one] } } });
      const owners = async () => [
        (await db.doc.findUnique({ where: one }))?.parentId,
        (await db.doc.findUnique({ where: two }))?.parentId,
      ];
      expect(await owners()).toEqual(["p", null]);
      await db.parent.update({
        where: { id: "p" },
        data: { docs: { set: [two] } },
      });
      expect(await owners()).toEqual([null, "p"]);
      await db.parent.create({
        data: { id: "q", docs: { connect: [one, two] } },
      });
      expect(await owners()).toEqual(["q", "q"]);
      await db.doc.delete({ where: one });
      expect(await owners()).toEqual([undefined, "q"]);
    } finally {
      await db.$disconnect();
    }
  });

  test("a named JSON key with an operator-shaped value updates just that document", async () => {
    const doc = s
      .model({ key: s.json(), label: s.string() })
      .id(["key"], { name: "docKey" });
    const db = createClient({ schema: { doc }, driver: new SQLite3Driver() });
    try {
      await syncLiveSchema(db);
      const document = { key: { equals: 2 } };
      const literal = { key: 2 };
      await db.doc.createMany({
        data: [
          { ...document, label: "doc" },
          { ...literal, label: "number" },
        ],
      });
      await db.doc.update({
        where: { docKey: document },
        data: { label: "changed" },
      });
      expect(
        await db.doc.findUnique({ where: { docKey: document } })
      ).toMatchObject({ label: "changed" });
      expect(
        await db.doc.findUnique({ where: { docKey: literal } })
      ).toMatchObject({ label: "number" });
    } finally {
      await db.$disconnect();
    }
  });

  test("nested updateMany clauses with distinct SQL operands each persist their writes", async () => {
    const parent = s.model({
      id: s.string().id(),
      children: s.toMany(() => child),
    });
    const child = s.model({
      id: s.string().id(),
      score: s.int(),
      parentId: s.string(),
      parent: s
        .toOne(() => parent)
        .fields("parentId")
        .references("id"),
      notes: s.toMany(() => note),
    });
    const note = s.model({
      id: s.string().id(),
      label: s.string(),
      childId: s.string(),
      child: s
        .toOne(() => child)
        .fields("childId")
        .references("id"),
    });
    const db = createClient({
      schema: { parent, child, note },
      driver: new SQLite3Driver(),
    });
    try {
      await syncLiveSchema(db);
      await db.parent.create({
        data: {
          id: "p1",
          children: {
            create: [
              { id: "c10", score: 10 },
              { id: "c20", score: 20 },
            ],
          },
        },
      });
      await db.parent.update({
        where: { id: "p1" },
        data: {
          children: {
            updateMany: [
              {
                where: { score: { equals: sql`10` } },
                data: { notes: { create: [{ id: "n10", label: "ten" }] } },
              },
              {
                where: { score: { equals: sql`20` } },
                data: { notes: { create: [{ id: "n20", label: "twenty" }] } },
              },
            ],
          },
        },
      });
      expect(await db.note.findMany({ orderBy: { id: "asc" } })).toEqual([
        { id: "n10", label: "ten", childId: "c10" },
        { id: "n20", label: "twenty", childId: "c20" },
      ]);
    } finally {
      await db.$disconnect();
    }
  });

  const cyclicParent = s.model({
    id: s.string().id(),
    children: s.toMany(() => cyclicChild),
  });
  const cyclicChild = s.model({
    id: s.string().id(),
    score: s.int(),
    parentId: s.string(),
    parent: s
      .toOne(() => cyclicParent)
      .fields("parentId")
      .references("id"),
    notes: s.toMany(() => cyclicNote),
  });
  const cyclicNote = s.model({
    id: s.string().id(),
    label: s.string(),
    childId: s.string(),
    child: s
      .toOne(() => cyclicChild)
      .fields("childId")
      .references("id"),
  });
  const getCyclicSqlFamily = usePGliteSchemaFamily({
    parent: cyclicParent,
    child: cyclicChild,
    note: cyclicNote,
  });

  test("nested updateMany handles circular SQL bind objects with toJSON", async () => {
    const { client: db } = getCyclicSqlFamily();
    await db.parent.create({
      data: {
        id: "p1",
        children: {
          create: [
            { id: "c10", score: 10 },
            { id: "c20", score: 20 },
          ],
        },
      },
    });
    const makeCriteria = (score: number) => {
      const value: { owner?: unknown; toJSON: () => { score: number } } = {
        toJSON: () => ({ score }),
      };
      value.owner = value;
      return value;
    };
    const ten = makeCriteria(10);
    const twenty = makeCriteria(20);
    await db.parent.update({
      where: { id: "p1" },
      data: {
        children: {
          updateMany: [
            {
              where: {
                score: { equals: sql`(${ten}::jsonb ->> 'score')::integer` },
              },
              data: { notes: { create: [{ id: "n10", label: "ten" }] } },
            },
            {
              where: {
                score: {
                  equals: sql`(${twenty}::jsonb ->> 'score')::integer`,
                },
              },
              data: { notes: { create: [{ id: "n20", label: "twenty" }] } },
            },
          ],
        },
      },
    });
    expect(await db.note.findMany({ orderBy: { id: "asc" } })).toEqual([
      { id: "n10", label: "ten", childId: "c10" },
      { id: "n20", label: "twenty", childId: "c20" },
    ]);
  });

  test("nested updateMany distinguishes Uint8Array filters with custom join()", async () => {
    const parent = s.model({
      id: s.string().id(),
      children: s.toMany(() => child),
    });
    const child = s.model({
      id: s.string().id(),
      tag: s.blob(),
      parentId: s.string(),
      parent: s
        .toOne(() => parent)
        .fields("parentId")
        .references("id"),
      notes: s.toMany(() => note),
    });
    const note = s.model({
      id: s.string().id(),
      label: s.string(),
      childId: s.string(),
      child: s
        .toOne(() => child)
        .fields("childId")
        .references("id"),
    });
    const db = createClient({
      schema: { parent, child, note },
      driver: new SQLite3Driver({ database: ":memory:" }),
    });
    try {
      await syncLiveSchema(db);
      await db.parent.create({
        data: {
          id: "p1",
          children: {
            create: [
              { id: "c1", tag: new Uint8Array([1]) },
              { id: "c2", tag: new Uint8Array([2]) },
            ],
          },
        },
      });
      const tag1 = new Uint8Array([1]);
      const tag2 = new Uint8Array([2]);
      tag1.join = () => "<bytes>";
      tag2.join = () => "<bytes>";
      await db.parent.update({
        where: { id: "p1" },
        data: {
          children: {
            updateMany: [
              {
                where: { tag: tag1 },
                data: { notes: { create: [{ id: "n1", label: "one" }] } },
              },
              {
                where: { tag: tag2 },
                data: { notes: { create: [{ id: "n2", label: "two" }] } },
              },
            ],
          },
        },
      });
      expect(await db.note.findMany({ orderBy: { id: "asc" } })).toEqual([
        { id: "n1", label: "one", childId: "c1" },
        { id: "n2", label: "two", childId: "c2" },
      ]);
    } finally {
      await db.$disconnect();
    }
  });

  test("raw json_each cannot blame a user update guard", async () => {
    const db = createClient({ schema, driver: new BatchOnlySQLite3Driver() });
    try {
      await syncLiveSchema(db);
      await db.user.create({
        data: { id: "a", name: "A", email: "a@test.com" },
      });
      await expect(
        withTransactions(db).$transaction([
          db.$queryRawUnsafe(
            "SELECT * FROM (SELECT * FROM json_each(?))",
            "bad"
          ),
          db.user.update({ where: { id: "a" }, data: { name: "changed" } }),
        ])
      ).rejects.toMatchObject({ name: "QueryError" });
    } finally {
      await db.$disconnect();
    }
  });

  test("an adapter-serialized json_each list still permits guard attribution", async () => {
    const db = createClient({ schema, driver: new BatchOnlySQLite3Driver() });
    try {
      await syncLiveSchema(db);
      const ids = Array.from({ length: 30 }, (_, i) => String(i));
      await expect(
        withTransactions(db).$transaction([
          db.user.findMany({ where: { id: { in: ids } } }),
          db.user.update({
            where: { id: "missing" },
            data: { name: "changed" },
          }),
        ])
      ).rejects.toMatchObject({ name: "NotFoundError" });
    } finally {
      await db.$disconnect();
    }
  });

  test("a rewrite introducing json_each cannot blame a user update guard", async () => {
    const base = createClient({ schema, driver: new BatchOnlySQLite3Driver() });
    try {
      await syncLiveSchema(base);
      await base.user.create({
        data: { id: "a", name: "A", email: "a@test.com" },
      });
      const db = base.$extends(
        extension(
          "bad-json",
          unit(
            (u, next) =>
              next(
                u.operation === "findMany"
                  ? sql`SELECT * FROM (SELECT * FROM json_each(${"bad"}))`
                  : statement(u)
              ),
            ["statement"],
            { rewrites: true }
          )
        )
      );
      await expect(
        withTransactions(db).$transaction([
          db.user.findMany(),
          db.user.update({ where: { id: "a" }, data: { name: "changed" } }),
        ])
      ).rejects.toMatchObject({ name: "QueryError" });
    } finally {
      await base.$disconnect();
    }
  });

  const doc = s
    .model({
      id: s.string().id(),
      label: s.string(),
      payload: s.json().nullable(),
    })
    .map("batch_attribution_hazard_docs");
  const docSchema = { doc };

  const bootDocs = async ({ malformed }: { malformed: boolean }) => {
    const batchOnly = createClient({
      schema: docSchema,
      driver: new BatchOnlySQLite3Driver({ dataDir: ":memory:" }),
    });
    await syncLiveSchema(batchOnly);
    await batchOnly.doc.create({
      data: { id: "b", label: "Bea", payload: { a: 1 } },
    });
    if (malformed) {
      await batchOnly.$executeRawUnsafe(
        "INSERT INTO batch_attribution_hazard_docs (id, label, payload) VALUES ('junk', 'J', 'not json')"
      );
    }
    return batchOnly;
  };

  const hazardBatch = (batchOnly: Awaited<ReturnType<typeof bootDocs>>) => [
    batchOnly.doc.update({ where: { id: "b" }, data: { label: "x" } }),
    batchOnly.doc.updateMany({
      where: { payload: { path: ["a"], equals: 1 } },
      data: { label: "y" },
    }),
  ];

  test("batch-only: a malformed-JSON path filter is not the guard's NotFoundError", async () => {
    const batchOnly = await bootDocs({ malformed: true });
    try {
      const failure = await withTransactions(batchOnly)
        .$transaction(hazardBatch(batchOnly))
        .then(
          () => undefined,
          (error: unknown) => error as Error & { prismaCode?: string | null }
        );

      expect(failure).toBeDefined();
      // Row "b" is right there — reading it is what makes P2025 a lie.
      expect(failure?.name).not.toBe("NotFoundError");
      expect(failure?.prismaCode ?? null).not.toBe("P2025");
      expect(
        await batchOnly.doc.findUnique({ where: { id: "b" } })
      ).toMatchObject({ id: "b", label: "Bea" });
    } finally {
      await batchOnly.$disconnect();
    }
  });

  test("batch-only: the identical batch without the malformed row commits", async () => {
    const batchOnly = await bootDocs({ malformed: false });
    try {
      // The control: the JSON error is the sole cause above, and the fix costs
      // this batch nothing.
      await withTransactions(batchOnly).$transaction(hazardBatch(batchOnly));
      expect(
        await batchOnly.doc.findUnique({ where: { id: "b" } })
      ).toMatchObject({ id: "b", label: "y" });
    } finally {
      await batchOnly.$disconnect();
    }
  });
});

describe("mixed operations", () => {
  test("operations work independently after batch", async () => {
    // Batch some operations
    await withTransactions(client).$transaction([
      client.user.create({
        data: { id: "1", name: "Jack", email: "jack@test.com" },
      }),
    ]);

    // Regular operation should still work
    const user = await client.user.findFirst({ where: { id: "1" } });
    expect(user?.name).toBe("Jack");

    // Another batch
    await withTransactions(client).$transaction([
      client.user.update({
        where: { id: "1" },
        data: { name: "Jack Updated" },
      }),
    ]);

    const updatedUser = await client.user.findFirst({ where: { id: "1" } });
    expect(updatedUser?.name).toBe("Jack Updated");
  });
});

// =============================================================================
// CONCURRENT TRANSACTIONS
// =============================================================================

describe("concurrent transactions", () => {
  test("multiple transactions can run in parallel without interference", async () => {
    // Run 3 transactions concurrently, each creating a different user
    const results = await Promise.all([
      withTransactions(client).$transaction(async (tx) => {
        await tx.user.create({
          data: { id: "concurrent-1", name: "User 1", email: "user1@test.com" },
        });
        return tx.user.findUnique({ where: { id: "concurrent-1" } });
      }),
      withTransactions(client).$transaction(async (tx) => {
        await tx.user.create({
          data: { id: "concurrent-2", name: "User 2", email: "user2@test.com" },
        });
        return tx.user.findUnique({ where: { id: "concurrent-2" } });
      }),
      withTransactions(client).$transaction(async (tx) => {
        await tx.user.create({
          data: { id: "concurrent-3", name: "User 3", email: "user3@test.com" },
        });
        return tx.user.findUnique({ where: { id: "concurrent-3" } });
      }),
    ]);

    // Each transaction should have returned its own user
    expect(results[0]?.name).toBe("User 1");
    expect(results[1]?.name).toBe("User 2");
    expect(results[2]?.name).toBe("User 3");

    // All users should exist in the database
    const allUsers = await client.user.findMany();
    expect(allUsers).toHaveLength(3);
  });

  test("one failing transaction does not affect others", async () => {
    // Create a user first to cause a conflict
    await client.user.create({
      data: { id: "existing", name: "Existing", email: "existing@test.com" },
    });

    const results = await Promise.allSettled([
      // This one will succeed
      withTransactions(client).$transaction(async (tx) => {
        await tx.user.create({
          data: {
            id: "success-1",
            name: "Success 1",
            email: "success1@test.com",
          },
        });
        return "success-1";
      }),
      // This one will fail due to duplicate email
      withTransactions(client).$transaction(async (tx) => {
        await tx.user.create({
          data: { id: "fail-1", name: "Fail 1", email: "existing@test.com" },
        });
        return "fail-1";
      }),
      // This one will succeed
      withTransactions(client).$transaction(async (tx) => {
        await tx.user.create({
          data: {
            id: "success-2",
            name: "Success 2",
            email: "success2@test.com",
          },
        });
        return "success-2";
      }),
    ]);

    // Check results
    expect(results[0].status).toBe("fulfilled");
    expect(results[1].status).toBe("rejected");
    expect(results[2].status).toBe("fulfilled");

    // Only successful transactions should have committed
    const allUsers = await client.user.findMany();
    const userIds = allUsers.map((u) => u.id).sort();
    expect(userIds).toEqual(["existing", "success-1", "success-2"]);
  });

  test("concurrent batch transactions work correctly", async () => {
    const results = await Promise.all([
      withTransactions(client).$transaction([
        client.user.create({
          data: { id: "batch-1", name: "Batch 1", email: "batch1@test.com" },
        }),
      ]),
      withTransactions(client).$transaction([
        client.user.create({
          data: { id: "batch-2", name: "Batch 2", email: "batch2@test.com" },
        }),
      ]),
    ]);

    expect(results[0][0].name).toBe("Batch 1");
    expect(results[1][0].name).toBe("Batch 2");

    const allUsers = await client.user.findMany();
    expect(allUsers).toHaveLength(2);
  });
});

// =============================================================================
// SEQUENTIAL OPERATIONS IN TRANSACTION
// =============================================================================

describe("sequential operations in transaction", () => {
  test("multiple sequential creates in transaction", async () => {
    await withTransactions(client).$transaction(async (tx) => {
      await tx.user.create({
        data: { id: "seq-1", name: "User 1", email: "seq1@test.com" },
      });
      await tx.user.create({
        data: { id: "seq-2", name: "User 2", email: "seq2@test.com" },
      });
      await tx.user.create({
        data: { id: "seq-3", name: "User 3", email: "seq3@test.com" },
      });
    });

    const allUsers = await client.user.findMany();
    expect(allUsers).toHaveLength(3);
    expect(allUsers.map((u) => u.id).sort()).toEqual([
      "seq-1",
      "seq-2",
      "seq-3",
    ]);
  });

  test("read-after-write within transaction sees uncommitted changes", async () => {
    await withTransactions(client).$transaction(async (tx) => {
      await tx.user.create({
        data: { id: "raw-1", name: "RAW User", email: "raw@test.com" },
      });

      // Should see the uncommitted user within the same transaction
      const user = await tx.user.findUnique({ where: { id: "raw-1" } });
      expect(user).not.toBeNull();
      expect(user?.name).toBe("RAW User");
    });
  });

  test("update after create within transaction", async () => {
    const result = await withTransactions(client).$transaction(async (tx) => {
      const created = await tx.user.create({
        data: { id: "update-1", name: "Original", email: "update@test.com" },
      });

      const updated = await tx.user.update({
        where: { id: created.id },
        data: { name: "Updated" },
      });

      return updated;
    });

    expect(result.name).toBe("Updated");

    const user = await client.user.findUnique({ where: { id: "update-1" } });
    expect(user?.name).toBe("Updated");
  });

  test("delete after create within transaction", async () => {
    await withTransactions(client).$transaction(async (tx) => {
      await tx.user.create({
        data: { id: "delete-1", name: "To Delete", email: "delete@test.com" },
      });

      await tx.user.delete({ where: { id: "delete-1" } });
    });

    const user = await client.user.findUnique({ where: { id: "delete-1" } });
    expect(user).toBeNull();
  });
});

// =============================================================================
// ERROR SCENARIOS
// =============================================================================

describe("error scenarios", () => {
  test("constraint violation triggers rollback in callback mode", async () => {
    try {
      await withTransactions(client).$transaction(async (tx) => {
        await tx.user.create({
          data: {
            id: "error-1",
            name: "Error User 1",
            email: "error@test.com",
          },
        });
        await tx.user.create({
          data: {
            id: "error-2",
            name: "Error User 2",
            email: "error2@test.com",
          },
        });
        // Violate unique constraint
        await tx.user.create({
          data: {
            id: "error-3",
            name: "Error User 3",
            email: "error@test.com",
          },
        });
      });
    } catch {
      // Expected
    }

    // All operations should be rolled back
    const allUsers = await client.user.findMany();
    expect(allUsers).toHaveLength(0);
  });

  test("constraint violation in batch mode triggers rollback", async () => {
    // Create a user to cause conflict
    await client.user.create({
      data: {
        id: "existing-batch",
        name: "Existing",
        email: "existingbatch@test.com",
      },
    });

    try {
      await withTransactions(client).$transaction([
        client.user.create({
          data: {
            id: "batch-new-1",
            name: "New 1",
            email: "batchnew1@test.com",
          },
        }),
        client.user.create({
          data: {
            id: "batch-new-2",
            name: "New 2",
            email: "existingbatch@test.com",
          }, // Conflict
        }),
      ]);
    } catch {
      // Expected
    }

    // Only the pre-existing user should remain
    const allUsers = await client.user.findMany();
    expect(allUsers).toHaveLength(1);
    expect(allUsers[0]?.id).toBe("existing-batch");
  });

  test("thrown error in transaction callback triggers rollback", async () => {
    try {
      await withTransactions(client).$transaction(async (tx) => {
        await tx.user.create({
          data: {
            id: "thrown-1",
            name: "Thrown User",
            email: "thrown@test.com",
          },
        });
        throw new Error("Intentional error after create");
      });
    } catch {
      // Expected
    }

    const allUsers = await client.user.findMany();
    expect(allUsers).toHaveLength(0);
  });

  test("async error in transaction callback triggers rollback", async () => {
    try {
      await withTransactions(client).$transaction(async (tx) => {
        await tx.user.create({
          data: {
            id: "async-err-1",
            name: "Async Error User",
            email: "asyncerr@test.com",
          },
        });
        // Simulate async error
        await new Promise((_, reject) =>
          setTimeout(() => reject(new Error("Async error")), 10)
        );
      });
    } catch {
      // Expected
    }

    const allUsers = await client.user.findMany();
    expect(allUsers).toHaveLength(0);
  });

  test("error message is preserved when transaction fails", async () => {
    const errorMessage = "Custom error message for testing";

    await expect(
      withTransactions(client).$transaction(async (tx) => {
        await tx.user.create({
          data: {
            id: "preserve-1",
            name: "Preserve",
            email: "preserve@test.com",
          },
        });
        throw new Error(errorMessage);
      })
    ).rejects.toThrow(errorMessage);
  });

  test("transaction returns value on success", async () => {
    const result = await withTransactions(client).$transaction(async (tx) => {
      const user = await tx.user.create({
        data: { id: "return-1", name: "Return User", email: "return@test.com" },
      });
      return { created: true, userId: user.id };
    });

    expect(result).toEqual({ created: true, userId: "return-1" });
  });
});

// =============================================================================
// TRANSACTION SEMANTICS
// =============================================================================

describe("transaction semantics", () => {
  test("changes are visible after commit", async () => {
    await withTransactions(client).$transaction(async (tx) => {
      await tx.user.create({
        data: {
          id: "commit-1",
          name: "Committed User",
          email: "commit@test.com",
        },
      });
    });

    // After transaction completes, changes should be visible
    const user = await client.user.findUnique({ where: { id: "commit-1" } });
    expect(user).not.toBeNull();
    expect(user?.name).toBe("Committed User");
  });

  test("changes are not visible after rollback", async () => {
    try {
      await withTransactions(client).$transaction(async (tx) => {
        await tx.user.create({
          data: {
            id: "rollback-1",
            name: "Rolled Back User",
            email: "rollback@test.com",
          },
        });
        throw new Error("Force rollback");
      });
    } catch {
      // Expected
    }

    // After rollback, changes should not be visible
    const user = await client.user.findUnique({ where: { id: "rollback-1" } });
    expect(user).toBeNull();
  });

  test("transaction sees its own uncommitted changes", async () => {
    let sawOwnChanges = false;

    await withTransactions(client).$transaction(async (tx) => {
      await tx.user.create({
        data: { id: "self-1", name: "Self User", email: "self@test.com" },
      });

      // Query within same transaction should see uncommitted data
      const user = await tx.user.findUnique({ where: { id: "self-1" } });
      sawOwnChanges = user !== null;
    });

    expect(sawOwnChanges).toBe(true);
  });

  test("transaction can read and update same record", async () => {
    // Create initial data
    await client.user.create({
      data: {
        id: "read-update-1",
        name: "Original",
        email: "readupdate@test.com",
      },
    });

    await withTransactions(client).$transaction(async (tx) => {
      const user = await tx.user.findUnique({ where: { id: "read-update-1" } });
      expect(user?.name).toBe("Original");

      await tx.user.update({
        where: { id: "read-update-1" },
        data: { name: "Modified" },
      });

      const updated = await tx.user.findUnique({
        where: { id: "read-update-1" },
      });
      expect(updated?.name).toBe("Modified");
    });

    const final = await client.user.findUnique({
      where: { id: "read-update-1" },
    });
    expect(final?.name).toBe("Modified");
  });
});

// =============================================================================
// NESTED TRANSACTIONS (SAVEPOINTS)
// =============================================================================

describe("nested transactions", () => {
  test("nested transaction commits when both succeed", async () => {
    await withTransactions(client).$transaction(async (tx) => {
      await tx.user.create({
        data: { id: "outer-1", name: "Outer User", email: "outer@test.com" },
      });

      await withTransactions(tx).$transaction(async (nestedTx) => {
        await nestedTx.user.create({
          data: {
            id: "nested-1",
            name: "Nested User",
            email: "nested@test.com",
          },
        });
      });
    });

    const allUsers = await client.user.findMany();
    expect(allUsers).toHaveLength(2);
    expect(allUsers.map((u) => u.id).sort()).toEqual(["nested-1", "outer-1"]);
  });

  test("nested transaction rollback does not affect outer transaction", async () => {
    await withTransactions(client).$transaction(async (tx) => {
      await tx.user.create({
        data: {
          id: "outer-only",
          name: "Outer Only",
          email: "outeronly@test.com",
        },
      });

      // Nested transaction that fails - should only rollback nested changes
      try {
        await withTransactions(tx).$transaction(async (nestedTx) => {
          await nestedTx.user.create({
            data: {
              id: "nested-fail",
              name: "Nested Fail",
              email: "nestedfail@test.com",
            },
          });
          throw new Error("Nested transaction error");
        });
      } catch {
        // Expected - nested transaction failed
      }

      // Outer transaction continues - create another user
      await tx.user.create({
        data: {
          id: "outer-after",
          name: "Outer After",
          email: "outerafter@test.com",
        },
      });
    });

    // Only outer users should exist, nested-fail should be rolled back
    const allUsers = await client.user.findMany();
    expect(allUsers).toHaveLength(2);
    expect(allUsers.map((u) => u.id).sort()).toEqual([
      "outer-after",
      "outer-only",
    ]);
  });

  test("outer transaction rollback also rolls back nested commits", async () => {
    try {
      await withTransactions(client).$transaction(async (tx) => {
        await tx.user.create({
          data: {
            id: "outer-rollback",
            name: "Outer Rollback",
            email: "outerrollback@test.com",
          },
        });

        // Nested transaction succeeds
        await withTransactions(tx).$transaction(async (nestedTx) => {
          await nestedTx.user.create({
            data: {
              id: "nested-rollback",
              name: "Nested Rollback",
              email: "nestedrollback@test.com",
            },
          });
        });

        // Outer transaction fails after nested succeeds
        throw new Error("Outer transaction error");
      });
    } catch {
      // Expected
    }

    // Both users should be rolled back
    const allUsers = await client.user.findMany();
    expect(allUsers).toHaveLength(0);
  });

  test("deeply nested transactions work correctly", async () => {
    await withTransactions(client).$transaction(async (tx1) => {
      await tx1.user.create({
        data: { id: "level-1", name: "Level 1", email: "level1@test.com" },
      });

      await withTransactions(tx1).$transaction(async (tx2) => {
        await tx2.user.create({
          data: { id: "level-2", name: "Level 2", email: "level2@test.com" },
        });

        await withTransactions(tx2).$transaction(async (tx3) => {
          await tx3.user.create({
            data: { id: "level-3", name: "Level 3", email: "level3@test.com" },
          });
        });
      });
    });

    const allUsers = await client.user.findMany();
    expect(allUsers).toHaveLength(3);
    expect(allUsers.map((u) => u.id).sort()).toEqual([
      "level-1",
      "level-2",
      "level-3",
    ]);
  });

  test("nested transaction can read changes from outer transaction", async () => {
    let nestedSawOuterChanges = false;

    await withTransactions(client).$transaction(async (tx) => {
      await tx.user.create({
        data: {
          id: "outer-visible",
          name: "Outer Visible",
          email: "outervisible@test.com",
        },
      });

      await withTransactions(tx).$transaction(async (nestedTx) => {
        // Should see uncommitted changes from outer transaction
        const user = await nestedTx.user.findUnique({
          where: { id: "outer-visible" },
        });
        nestedSawOuterChanges = user !== null;
      });
    });

    expect(nestedSawOuterChanges).toBe(true);
  });
});

// =============================================================================
// CONCURRENT NESTED TRANSACTIONS
// =============================================================================

describe("concurrent nested transactions", () => {
  // Concurrent nested transactions are automatically serialized by SavepointQueue
  // to prevent savepoint stack conflicts. Users can safely use Promise.all().

  test("multiple concurrent nested transactions in same outer transaction", async () => {
    await withTransactions(client).$transaction(async (tx) => {
      await tx.user.create({
        data: {
          id: "outer-concurrent",
          name: "Outer",
          email: "outerconcurrent@test.com",
        },
      });

      // Run multiple nested transactions concurrently - SavepointQueue serializes them
      await Promise.all([
        withTransactions(tx).$transaction(async (nested1) => {
          await nested1.user.create({
            data: {
              id: "concurrent-nested-1",
              name: "Concurrent Nested 1",
              email: "cn1@test.com",
            },
          });
        }),
        withTransactions(tx).$transaction(async (nested2) => {
          await nested2.user.create({
            data: {
              id: "concurrent-nested-2",
              name: "Concurrent Nested 2",
              email: "cn2@test.com",
            },
          });
        }),
        withTransactions(tx).$transaction(async (nested3) => {
          await nested3.user.create({
            data: {
              id: "concurrent-nested-3",
              name: "Concurrent Nested 3",
              email: "cn3@test.com",
            },
          });
        }),
      ]);
    });

    const allUsers = await client.user.findMany();
    expect(allUsers).toHaveLength(4);
  });

  test("one failing concurrent nested transaction does not affect others", async () => {
    await withTransactions(client).$transaction(async (tx) => {
      await tx.user.create({
        data: {
          id: "outer-mixed",
          name: "Outer Mixed",
          email: "outermixed@test.com",
        },
      });

      const results = await Promise.allSettled([
        withTransactions(tx).$transaction(async (nested1) => {
          await nested1.user.create({
            data: {
              id: "mixed-success-1",
              name: "Mixed Success 1",
              email: "ms1@test.com",
            },
          });
          return "success-1";
        }),
        withTransactions(tx).$transaction(async (nested2) => {
          await nested2.user.create({
            data: {
              id: "mixed-fail",
              name: "Mixed Fail",
              email: "mf@test.com",
            },
          });
          throw new Error("Intentional nested failure");
        }),
        withTransactions(tx).$transaction(async (nested3) => {
          await nested3.user.create({
            data: {
              id: "mixed-success-2",
              name: "Mixed Success 2",
              email: "ms2@test.com",
            },
          });
          return "success-2";
        }),
      ]);

      expect(results[0].status).toBe("fulfilled");
      expect(results[1].status).toBe("rejected");
      expect(results[2].status).toBe("fulfilled");
    });

    // Outer + 2 successful nested transactions (mixed-fail was rolled back)
    const allUsers = await client.user.findMany();
    expect(allUsers).toHaveLength(3);
    const userIds = allUsers.map((u) => u.id).sort();
    expect(userIds).toEqual([
      "mixed-success-1",
      "mixed-success-2",
      "outer-mixed",
    ]);
  });

  test("concurrent outer transactions with nested transactions", async () => {
    const results = await Promise.all([
      withTransactions(client).$transaction(async (tx1) => {
        await tx1.user.create({
          data: {
            id: "parallel-outer-1",
            name: "Parallel Outer 1",
            email: "po1@test.com",
          },
        });
        await withTransactions(tx1).$transaction(async (nested) => {
          await nested.user.create({
            data: {
              id: "parallel-nested-1",
              name: "Parallel Nested 1",
              email: "pn1@test.com",
            },
          });
        });
        return "tx1-done";
      }),
      withTransactions(client).$transaction(async (tx2) => {
        await tx2.user.create({
          data: {
            id: "parallel-outer-2",
            name: "Parallel Outer 2",
            email: "po2@test.com",
          },
        });
        await withTransactions(tx2).$transaction(async (nested) => {
          await nested.user.create({
            data: {
              id: "parallel-nested-2",
              name: "Parallel Nested 2",
              email: "pn2@test.com",
            },
          });
        });
        return "tx2-done";
      }),
    ]);

    expect(results).toEqual(["tx1-done", "tx2-done"]);

    const allUsers = await client.user.findMany();
    expect(allUsers).toHaveLength(4);
  });
});
