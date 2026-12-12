import {
  createClient,
  type VibORMClient,
  type VibORMConfig,
} from "@client/client";
import type { BatchQuery, QueryResult } from "@drivers";
import { isVerbatimBatchQuery } from "@drivers/driver-batch-query-kind";
import { PGliteDriver } from "@drivers/pglite";
import { SQLite3Driver } from "@drivers/sqlite3";
import {
  hasCommittedRecordSeriesProgress,
  NestedWriteAssertionError,
  NestedWriteError,
  VibORMError,
} from "@errors";
import { call } from "@extensions/call";
import { watch } from "@extensions/call-words";
import { extension } from "@extensions/extension";
import { target, writes } from "@extensions/on";
import { settled } from "@extensions/settled";
import "@migrations/dialects/postgres";
import "@migrations/dialects/sqlite";
import { pushV1 as push } from "@migrations/push-v1";
import { compileBindBudgetChunks } from "@query-engine/bind-budget";
import { s } from "@schema";
import { type Sql, sql } from "@sql";
import { differs, oracleProperty, pass, violation } from "@tanstack/oracles";
import { BatchOnlyPGliteDriver } from "@tests/fixtures/drivers/pglite";
import {
  closeTestPGlite,
  openTestPGlite,
} from "@tests/fixtures/pglite-lifecycle";
import type Database from "better-sqlite3";
import fc from "fast-check";
import { afterAll, expect, test } from "vitest";

/**
 * Oracle Suite — Write Transport Parity (`dialogue` vs `batch-only` vs
 * `batch-only-without-statementIndex`) and Bind-Budget Chunking Invariance
 * (`limit = 7` vs `limit = 100` vs `unlimited`).
 *
 * Laws:
 * 1. Interactive (dialogue), batch-only, and batch-only-without-statementIndex
 *    transports produce identical final tables, identical returned results, and
 *    exact errors except for ambiguous unindexed failures.
 * 2. Varying `maxBindParametersPerStatement` (`7`, `100`, `undefined`) never
 *    changes returned rows, counts, or final database state, and every multi-item
 *    `compileBindBudgetChunks` chunk stays within budget and partitions `[0, N)`.
 */

// =============================================================================
// Custom Transport Drivers (D1-like SQLite3 batch-only + bind-budget + no-index)
// =============================================================================

class ConfigurablePGliteDriver extends PGliteDriver {
  declare readonly maxBindParametersPerStatement: number | undefined;

  constructor(
    options: ConstructorParameters<typeof PGliteDriver>[0] & {
      readonly maxBindParametersPerStatement?: number | undefined;
    }
  ) {
    super(options);
    if ("maxBindParametersPerStatement" in options) {
      this.maxBindParametersPerStatement =
        options.maxBindParametersPerStatement;
    }
  }
}

class ConfigurableBatchPGliteDriver extends BatchOnlyPGliteDriver {
  declare readonly maxBindParametersPerStatement: number | undefined;
  readonly #stripIndex: boolean;
  #lastFailedIndex: number | undefined;

  constructor(
    options: ConstructorParameters<typeof BatchOnlyPGliteDriver>[0] & {
      readonly maxBindParametersPerStatement?: number | undefined;
      readonly stripStatementIndex?: boolean;
    }
  ) {
    super(options);
    if ("maxBindParametersPerStatement" in options) {
      this.maxBindParametersPerStatement =
        options.maxBindParametersPerStatement;
    }
    this.#stripIndex = options.stripStatementIndex === true;
  }

  override async _executeBatch<T = Record<string, unknown>>(
    ...args: Parameters<BatchOnlyPGliteDriver["_executeBatch"]>
  ): Promise<QueryResult<T>[]> {
    this.#lastFailedIndex = undefined;
    try {
      return (await super._executeBatch(...args)) as QueryResult<T>[];
    } catch (err) {
      if (err instanceof NestedWriteAssertionError) {
        const meta = { ...err.meta };
        meta.statementIndex = this.#stripIndex
          ? undefined
          : (meta.statementIndex ?? this.#lastFailedIndex);
        throw new NestedWriteAssertionError(err.message, {
          cause: err,
          meta,
        });
      }
      throw err;
    }
  }

  protected override async executeBatch<T>(
    client: Parameters<BatchOnlyPGliteDriver["executeBatch"]>[0],
    queries: BatchQuery[]
  ): Promise<QueryResult<T>[]> {
    return this.transaction(client, async (tx) => {
      const results: QueryResult<T>[] = [];
      for (const [statementIndex, query] of queries.entries()) {
        try {
          const result = isVerbatimBatchQuery(query)
            ? await this.executeRaw<T>(
                tx,
                query.sql,
                query.params,
                query.context
              )
            : await this.execute<T>(
                tx,
                query.sql,
                query.params ?? [],
                query.context
              );
          results.push(result);
        } catch (err) {
          this.#lastFailedIndex = statementIndex;
          throw err;
        }
      }
      return results;
    });
  }
}

class ConfigurableSQLite3Driver extends SQLite3Driver {
  declare readonly maxBindParametersPerStatement: number | undefined;

  constructor(
    options: ConstructorParameters<typeof SQLite3Driver>[0] & {
      readonly maxBindParametersPerStatement?: number | undefined;
    }
  ) {
    super(options);
    if ("maxBindParametersPerStatement" in options) {
      this.maxBindParametersPerStatement =
        options.maxBindParametersPerStatement;
    }
  }
}

/**
 * D1-like batch-only SQLite3 driver (`supportsTransactions = false`,
 * `supportsBatch = true`) executing every batch atomically in one transaction.
 */
class BatchOnlySQLite3Driver extends SQLite3Driver {
  override readonly supportsTransactions = false;
  override readonly supportsBatch = true;
  declare readonly maxBindParametersPerStatement: number | undefined;
  readonly #stripIndex: boolean;
  #lastFailedIndex: number | undefined;

  constructor(
    options: ConstructorParameters<typeof SQLite3Driver>[0] & {
      readonly maxBindParametersPerStatement?: number | undefined;
      readonly stripStatementIndex?: boolean;
    }
  ) {
    super(options);
    if ("maxBindParametersPerStatement" in options) {
      this.maxBindParametersPerStatement =
        options.maxBindParametersPerStatement;
    }
    this.#stripIndex = options.stripStatementIndex === true;
  }

  protected override async executeBatch<T>(
    client: Database.Database,
    queries: BatchQuery[]
  ): Promise<QueryResult<T>[]> {
    return this.transaction(client, async (tx) => {
      const results: QueryResult<T>[] = [];
      for (const [statementIndex, query] of queries.entries()) {
        try {
          const result = isVerbatimBatchQuery(query)
            ? await this.executeRaw<T>(tx, query.sql, query.params)
            : await this.execute<T>(
                tx,
                query.sql,
                query.params ?? [],
                query.context
              );
          results.push(result);
        } catch (err) {
          this.#lastFailedIndex = statementIndex;
          throw err;
        }
      }
      return results;
    });
  }

  override async _executeBatch<T = Record<string, unknown>>(
    ...args: Parameters<SQLite3Driver["_executeBatch"]>
  ): Promise<QueryResult<T>[]> {
    this.#lastFailedIndex = undefined;
    try {
      return (await super._executeBatch(...args)) as QueryResult<T>[];
    } catch (err) {
      if (err instanceof NestedWriteAssertionError) {
        const meta = { ...err.meta };
        meta.statementIndex = this.#stripIndex
          ? undefined
          : (meta.statementIndex ?? this.#lastFailedIndex);
        throw new NestedWriteAssertionError(err.message, {
          cause: err,
          meta,
        });
      }
      throw err;
    }
  }
}

// =============================================================================
// Schema 1: Transport Parity (Dialogue vs Batch-Only)
// =============================================================================

const author = s.model({
  id: s.string().id(),
  email: s.string().unique(),
  name: s.string(),
  posts: s.toMany(() => post),
  tags: s.toMany(() => tag),
  guards: s.toMany(() => guard),
});

const post = s.model({
  id: s.string().id(),
  title: s.string(),
  authorId: s.string(),
  author: s
    .toOne(() => author)
    .fields("authorId")
    .references("id")
    .onDelete("cascade"),
});

const tag = s.model({
  id: s.string().id(),
  label: s.string().unique(),
  authors: s.toMany(() => author),
});

const guard = s.model({
  id: s.string().id(),
  authorId: s.string(),
  author: s
    .toOne(() => author)
    .fields("authorId")
    .references("id")
    .onDelete("restrict"),
});

const txSchema = { author, post, tag, guard };
type TxClient = VibORMClient<VibORMConfig<typeof txSchema>>;

// =============================================================================
// Schema 2: Bind-Budget Chunking Invariance
// =============================================================================

const chunkItem = s.model({
  id: s.string().id(),
  label: s.string(),
  score: s.int(),
});

const chunkGroup = s.model({
  id: s.string().id(),
  name: s.string(),
  entries: s.toMany(() => chunkEntry),
});

const chunkEntry = s.model({
  id: s.string().id(),
  groupId: s.string(),
  val: s.int(),
  group: s
    .toOne(() => chunkGroup)
    .fields("groupId")
    .references("id")
    .onDelete("cascade"),
});

const budgetSchema = { chunkItem, chunkGroup, chunkEntry };
type BudgetClient = VibORMClient<VibORMConfig<typeof budgetSchema>>;

// =============================================================================
// Shared PGlite + SQLite3 Environments (1 PGlite for the entire file)
// =============================================================================

let sharedPg: ReturnType<typeof openTestPGlite> | undefined;
let pgHistoryCount = 0;

function getSharedPg() {
  if (sharedPg === undefined) {
    sharedPg = openTestPGlite();
  }
  return sharedPg;
}

/**
 * `@electric-sql/pglite` WASM leaks a C stack frame on every rolled-back
 * `pg.transaction()` and hits `54001: stack depth limit exceeded` after ~2,977
 * aborted transactions on a single instance. Under 20x fuzzing we rotate the
 * single PGlite instance periodically (closing the old one first so RSS stays
 * strictly bounded to one live instance).
 */
async function rotateSharedPgIfNeeded(): Promise<void> {
  pgHistoryCount += 1;
  if (pgHistoryCount < 150) return;
  pgHistoryCount = 0;
  if (sharedTxEnvs !== undefined) {
    await (await sharedTxEnvs).cleanup();
    sharedTxEnvs = undefined;
  }
  if (sharedBudgetEnvs !== undefined) {
    await (await sharedBudgetEnvs).cleanup();
    sharedBudgetEnvs = undefined;
  }
  if (sharedPg !== undefined) {
    const old = sharedPg;
    sharedPg = undefined;
    await closeTestPGlite(old);
  }
}

interface TransportEnvs {
  readonly pgDialogue: TxClient;
  readonly pgBatch: TxClient;
  readonly pgBatchNoIdx: TxClient;
  readonly sqDialogue: TxClient;
  readonly sqBatch: TxClient;
  readonly sqBatchNoIdx: TxClient;
  readonly cleanup: () => Promise<void>;
}

let sharedTxEnvs: Promise<TransportEnvs> | undefined;

function ensureTxEnvs(): Promise<TransportEnvs> {
  if (sharedTxEnvs === undefined) {
    sharedTxEnvs = (async () => {
      const pg = getSharedPg();
      const mkPg = async (
        ns: string,
        mode: "dialogue" | "batch" | "batchNoIdx"
      ) => {
        await pg.exec(`CREATE SCHEMA IF NOT EXISTS "${ns}"`);
        const driver =
          mode === "dialogue"
            ? new PGliteDriver({ client: pg, namespace: ns })
            : new ConfigurableBatchPGliteDriver({
                client: pg,
                namespace: ns,
                stripStatementIndex: mode === "batchNoIdx",
              });
        const client = createClient({ schema: txSchema, driver });
        await push(client);
        return client;
      };
      const mkSq = async (mode: "dialogue" | "batch" | "batchNoIdx") => {
        const driver =
          mode === "dialogue"
            ? new SQLite3Driver()
            : new BatchOnlySQLite3Driver({
                stripStatementIndex: mode === "batchNoIdx",
              });
        const client = createClient({ schema: txSchema, driver });
        await push(client);
        return client;
      };

      const pgDialogue = await mkPg("wt_pg_dlg", "dialogue");
      const pgBatch = await mkPg("wt_pg_bat", "batch");
      const pgBatchNoIdx = await mkPg("wt_pg_noi", "batchNoIdx");
      const sqDialogue = await mkSq("dialogue");
      const sqBatch = await mkSq("batch");
      const sqBatchNoIdx = await mkSq("batchNoIdx");

      return {
        pgDialogue,
        pgBatch,
        pgBatchNoIdx,
        sqDialogue,
        sqBatch,
        sqBatchNoIdx,
        cleanup: async () => {
          for (const c of [
            sqDialogue,
            sqBatch,
            sqBatchNoIdx,
            pgDialogue,
            pgBatch,
            pgBatchNoIdx,
          ]) {
            await c.$disconnect();
          }
          for (const ns of ["wt_pg_dlg", "wt_pg_bat", "wt_pg_noi"]) {
            await pg.exec(`DROP SCHEMA IF EXISTS "${ns}" CASCADE`);
          }
        },
      };
    })();
  }
  return sharedTxEnvs;
}

interface BudgetEnvs {
  readonly sq7: BudgetClient;
  readonly sq100: BudgetClient;
  readonly sqUnlim: BudgetClient;
  readonly sqBatch7: BudgetClient;
  readonly pg7: BudgetClient;
  readonly pg100: BudgetClient;
  readonly pgUnlim: BudgetClient;
  readonly cleanup: () => Promise<void>;
}

let sharedBudgetEnvs: Promise<BudgetEnvs> | undefined;

function ensureBudgetEnvs(): Promise<BudgetEnvs> {
  if (sharedBudgetEnvs === undefined) {
    sharedBudgetEnvs = (async () => {
      const pg = getSharedPg();
      const mkSq = async (limit: number | undefined, batch: boolean) => {
        const driver = batch
          ? new BatchOnlySQLite3Driver({
              maxBindParametersPerStatement: limit,
            })
          : new ConfigurableSQLite3Driver({
              maxBindParametersPerStatement: limit,
            });
        const client = createClient({
          schema: budgetSchema,
          driver,
          findUniqueBatching: true,
        });
        await push(client);
        return client;
      };
      const mkPg = async (ns: string, limit: number | undefined) => {
        await pg.exec(`CREATE SCHEMA IF NOT EXISTS "${ns}"`);
        const driver = new ConfigurablePGliteDriver({
          client: pg,
          namespace: ns,
          maxBindParametersPerStatement: limit,
        });
        const client = createClient({
          schema: budgetSchema,
          driver,
          findUniqueBatching: true,
        });
        await push(client);
        return client;
      };

      const sq7 = await mkSq(7, false);
      const sq100 = await mkSq(100, false);
      const sqUnlim = await mkSq(undefined, false);
      const sqBatch7 = await mkSq(7, true);
      const pg7 = await mkPg("wb_pg_7", 7);
      const pg100 = await mkPg("wb_pg_100", 100);
      const pgUnlim = await mkPg("wb_pg_unlim", undefined);

      return {
        sq7,
        sq100,
        sqUnlim,
        sqBatch7,
        pg7,
        pg100,
        pgUnlim,
        cleanup: async () => {
          for (const c of [
            sq7,
            sq100,
            sqUnlim,
            sqBatch7,
            pg7,
            pg100,
            pgUnlim,
          ]) {
            await c.$disconnect();
          }
          for (const ns of ["wb_pg_7", "wb_pg_100", "wb_pg_unlim"]) {
            await pg.exec(`DROP SCHEMA IF EXISTS "${ns}" CASCADE`);
          }
        },
      };
    })();
  }
  return sharedBudgetEnvs;
}

afterAll(async () => {
  if (sharedTxEnvs !== undefined) {
    await (await sharedTxEnvs).cleanup();
    sharedTxEnvs = undefined;
  }
  if (sharedBudgetEnvs !== undefined) {
    await (await sharedBudgetEnvs).cleanup();
    sharedBudgetEnvs = undefined;
  }
});

// =============================================================================
// Property 1: Dialogue vs Batch-Only (with and without statementIndex)
// =============================================================================

type TransportCmd =
  | {
      readonly kind: "createAuthorNested";
      readonly id: string;
      readonly email: string;
      readonly name: string;
      readonly postIds: readonly string[];
      readonly connectTagIds: readonly string[];
    }
  | {
      readonly kind: "updateAuthorNested";
      readonly id: string;
      readonly name: string;
      readonly createPostId: string | null;
      readonly updatePostId: string | null;
      readonly deletePostId: string | null;
      readonly tagMode: "connect" | "disconnect" | "set";
      readonly tagIds: readonly string[];
    }
  | {
      readonly kind: "upsertAuthorNested";
      readonly id: string;
      readonly email: string;
      readonly name: string;
      readonly postId: string;
    }
  | {
      readonly kind: "deleteAuthor";
      readonly id: string;
    }
  | {
      readonly kind: "createGuard";
      readonly id: string;
      readonly authorId: string;
    }
  | {
      readonly kind: "deleteGuard";
      readonly id: string;
    }
  | {
      readonly kind: "arrayBatchCreateUpdatePost";
      readonly authorId: string;
      readonly email: string;
      readonly postId: string;
    };

const authorIdArb = fc.constantFrom("a1", "a2", "a3", "a4", "a5");
const emailArb = fc.constantFrom(
  "a1@ex.test",
  "a2@ex.test",
  "a3@ex.test",
  "a4@ex.test",
  "a5@ex.test"
);
const postIdArb = fc.constantFrom("p1", "p2", "p3", "p4", "p5", "p6");
const tagIdArb = fc.oneof(
  { weight: 5, arbitrary: fc.constantFrom("t1", "t2", "t3") },
  { weight: 1, arbitrary: fc.constant("t-missing") }
);
const guardIdArb = fc.constantFrom("g1", "g2");
const nameArb = fc.constantFrom("Alice", "Bob", "Carol", "Dave");

const createAuthorIdArb = fc.oneof(
  { weight: 4, arbitrary: fc.constantFrom("a3", "a4", "a5") },
  { weight: 1, arbitrary: fc.constantFrom("a1", "a2") }
);
const createEmailArb = fc.oneof(
  {
    weight: 4,
    arbitrary: fc.constantFrom("a3@ex.test", "a4@ex.test", "a5@ex.test"),
  },
  { weight: 1, arbitrary: fc.constantFrom("a1@ex.test", "a2@ex.test") }
);
const createPostIdArb = fc.oneof(
  { weight: 4, arbitrary: fc.constantFrom("p3", "p4", "p5", "p6") },
  { weight: 1, arbitrary: fc.constantFrom("p1", "p2") }
);

const transportCmdArb: fc.Arbitrary<TransportCmd> = fc.oneof(
  fc.record({
    kind: fc.constant("createAuthorNested" as const),
    id: createAuthorIdArb,
    email: createEmailArb,
    name: nameArb,
    postIds: fc.array(createPostIdArb, { minLength: 0, maxLength: 2 }),
    connectTagIds: fc.array(tagIdArb, { minLength: 0, maxLength: 1 }),
  }),
  fc.record({
    kind: fc.constant("updateAuthorNested" as const),
    id: fc.oneof(
      { weight: 4, arbitrary: fc.constantFrom("a1", "a2") },
      { weight: 1, arbitrary: fc.constantFrom("a3", "a4", "a5") }
    ),
    name: nameArb,
    createPostId: fc.oneof(
      { weight: 3, arbitrary: fc.constant(null) },
      { weight: 2, arbitrary: createPostIdArb }
    ),
    updatePostId: fc.oneof(
      { weight: 4, arbitrary: fc.constant(null) },
      { weight: 1, arbitrary: postIdArb }
    ),
    deletePostId: fc.oneof(
      { weight: 4, arbitrary: fc.constant(null) },
      { weight: 1, arbitrary: postIdArb }
    ),
    tagMode: fc.constantFrom<"connect" | "disconnect" | "set">(
      "connect",
      "disconnect",
      "set"
    ),
    tagIds: fc.oneof(
      {
        weight: 2,
        arbitrary: fc.array(tagIdArb, { minLength: 0, maxLength: 0 }),
      },
      {
        weight: 2,
        arbitrary: fc.array(tagIdArb, { minLength: 1, maxLength: 2 }),
      }
    ),
  }),
  fc.record({
    kind: fc.constant("upsertAuthorNested" as const),
    id: authorIdArb,
    email: emailArb,
    name: nameArb,
    postId: postIdArb,
  }),
  fc.record({
    kind: fc.constant("deleteAuthor" as const),
    id: authorIdArb,
  }),
  fc.record({
    kind: fc.constant("createGuard" as const),
    id: guardIdArb,
    authorId: authorIdArb,
  }),
  fc.record({
    kind: fc.constant("deleteGuard" as const),
    id: guardIdArb,
  }),
  fc.record({
    kind: fc.constant("arrayBatchCreateUpdatePost" as const),
    authorId: createAuthorIdArb,
    email: createEmailArb,
    postId: postIdArb,
  })
);

const transportHistoryArb = fc.array(transportCmdArb, {
  minLength: 1,
  maxLength: 10,
});

interface StepOutcome {
  readonly ok: boolean;
  readonly result?: unknown;
  readonly errorClass?: string;
  readonly errorCode?: string;
  readonly blamedModel?: string;
}

interface TransportSnapshot {
  readonly authors: readonly {
    id: string;
    email: string;
    name: string;
    tagIds: readonly string[];
  }[];
  readonly posts: readonly { id: string; title: string; authorId: string }[];
  readonly tags: readonly { id: string; label: string }[];
  readonly guards: readonly { id: string; authorId: string }[];
}

interface TransportTrace {
  readonly steps: readonly StepOutcome[];
  readonly finalState: TransportSnapshot;
}

const dedup = (xs: readonly string[]): string[] => [...new Set(xs)];

async function resetAndSeedTxClient(client: TxClient): Promise<void> {
  await client.guard.deleteMany({});
  await client.post.deleteMany({});
  await client.author.deleteMany({});
  await client.tag.deleteMany({});

  await client.tag.createMany({
    data: [
      { id: "t1", label: "tag-1" },
      { id: "t2", label: "tag-2" },
      { id: "t3", label: "tag-3" },
    ],
  });
  await client.author.create({
    data: {
      id: "a1",
      email: "a1@ex.test",
      name: "Alice",
      posts: { create: [{ id: "p1", title: "post-p1" }] },
      tags: { connect: [{ id: "t1" }] },
    },
  });
  await client.author.create({
    data: {
      id: "a2",
      email: "a2@ex.test",
      name: "Bob",
      posts: { create: [{ id: "p2", title: "post-p2" }] },
      tags: { connect: [{ id: "t2" }] },
    },
  });
  await client.guard.create({
    data: { id: "g1", authorId: "a2" },
  });
}

async function readTxSnapshot(client: TxClient): Promise<TransportSnapshot> {
  const [authorsRaw, posts, tags, guards] = await Promise.all([
    client.author.findMany({
      orderBy: { id: "asc" },
      select: {
        id: true,
        email: true,
        name: true,
        tags: { select: { id: true }, orderBy: { id: "asc" } },
      },
    }),
    client.post.findMany({
      orderBy: { id: "asc" },
      select: { id: true, title: true, authorId: true },
    }),
    client.tag.findMany({
      orderBy: { id: "asc" },
      select: { id: true, label: true },
    }),
    client.guard.findMany({
      orderBy: { id: "asc" },
      select: { id: true, authorId: true },
    }),
  ]);
  return {
    authors: authorsRaw.map((a) => ({
      id: a.id,
      email: a.email,
      name: a.name,
      tagIds: a.tags.map((t) => t.id),
    })),
    posts,
    tags,
    guards,
  };
}

function classifyError(err: unknown): {
  errorClass: string;
  errorCode: string;
  blamedModel?: string;
} {
  if (err instanceof VibORMError) {
    // A provider-level failure can carry the batch model as context. Only
    // NotFoundError attributes a missing row to that model.
    const model =
      err.constructor.name === "NotFoundError" &&
      typeof err.meta?.model === "string"
        ? err.meta.model
        : undefined;
    return {
      errorClass: err.constructor.name,
      errorCode: err.code,
      ...(model !== undefined ? { blamedModel: model } : {}),
    };
  }
  return {
    errorClass: err instanceof Error ? err.constructor.name : typeof err,
    errorCode: "UNKNOWN",
  };
}

async function executeTransportStep(
  client: TxClient,
  cmd: TransportCmd
): Promise<unknown> {
  switch (cmd.kind) {
    case "createAuthorNested": {
      const postIds = dedup(cmd.postIds);
      const tagIds = dedup(cmd.connectTagIds);
      return client.author.create({
        data: {
          id: cmd.id,
          email: cmd.email,
          name: cmd.name,
          ...(postIds.length > 0
            ? {
                posts: {
                  create: postIds.map((id) => ({ id, title: `post-${id}` })),
                },
              }
            : {}),
          ...(tagIds.length > 0
            ? { tags: { connect: tagIds.map((id) => ({ id })) } }
            : {}),
        },
        select: {
          id: true,
          email: true,
          name: true,
          posts: { select: { id: true, title: true }, orderBy: { id: "asc" } },
          tags: { select: { id: true }, orderBy: { id: "asc" } },
        },
      });
    }
    case "updateAuthorNested": {
      const tagIds = dedup(cmd.tagIds);
      const tagWrite =
        cmd.tagMode === "connect"
          ? tagIds.length > 0
            ? { connect: tagIds.map((id) => ({ id })) }
            : undefined
          : cmd.tagMode === "disconnect"
            ? tagIds.length > 0
              ? { disconnect: tagIds.map((id) => ({ id })) }
              : undefined
            : { set: tagIds.map((id) => ({ id })) };
      const postWrite: Record<string, unknown> = {};
      if (cmd.createPostId !== null) {
        postWrite.create = [
          { id: cmd.createPostId, title: `created-${cmd.createPostId}` },
        ];
      }
      if (cmd.updatePostId !== null) {
        postWrite.update = [
          {
            where: { id: cmd.updatePostId },
            data: { title: `updated-${cmd.name}` },
          },
        ];
      }
      if (cmd.deletePostId !== null) {
        postWrite.delete = [{ id: cmd.deletePostId }];
      }
      return client.author.update({
        where: { id: cmd.id },
        data: {
          name: cmd.name,
          ...(Object.keys(postWrite).length > 0 ? { posts: postWrite } : {}),
          ...(tagWrite !== undefined ? { tags: tagWrite } : {}),
        },
        select: {
          id: true,
          email: true,
          name: true,
          posts: { select: { id: true, title: true }, orderBy: { id: "asc" } },
          tags: { select: { id: true }, orderBy: { id: "asc" } },
        },
      });
    }
    case "upsertAuthorNested":
      return client.author.upsert({
        where: { id: cmd.id },
        create: {
          id: cmd.id,
          email: cmd.email,
          name: cmd.name,
          posts: { create: [{ id: cmd.postId, title: `up-${cmd.postId}` }] },
        },
        update: {
          name: cmd.name,
          posts: {
            upsert: [
              {
                where: { id: cmd.postId },
                create: { id: cmd.postId, title: `up-c-${cmd.postId}` },
                update: { title: `up-u-${cmd.name}` },
              },
            ],
          },
        },
        select: {
          id: true,
          email: true,
          name: true,
          posts: { select: { id: true, title: true }, orderBy: { id: "asc" } },
        },
      });
    case "deleteAuthor":
      return client.author.delete({
        where: { id: cmd.id },
        select: { id: true, email: true },
      });
    case "createGuard":
      return client.guard.create({
        data: { id: cmd.id, authorId: cmd.authorId },
        select: { id: true, authorId: true },
      });
    case "deleteGuard":
      return client.guard.delete({
        where: { id: cmd.id },
        select: { id: true, authorId: true },
      });
    case "arrayBatchCreateUpdatePost":
      return client.$transaction([
        client.author.create({
          data: { id: cmd.authorId, email: cmd.email, name: "BatchNew" },
          select: { id: true },
        }),
        client.author.update({
          where: { id: cmd.authorId },
          data: {
            name: "BatchUpdated",
            tags: { connect: [{ id: "t1" }] },
          },
          select: { id: true, name: true },
        }),
        client.post.update({
          where: { id: cmd.postId },
          data: {
            title: "BatchPostUpdated",
            author: { connect: { id: "a1" } },
          },
          select: { id: true, title: true },
        }),
      ]);
    default: {
      const _never: never = cmd;
      throw new Error(String(_never));
    }
  }
}

async function runTxTrace(
  client: TxClient,
  commands: readonly TransportCmd[]
): Promise<TransportTrace> {
  await resetAndSeedTxClient(client);
  const steps: StepOutcome[] = [];
  for (const cmd of commands) {
    try {
      const result = await executeTransportStep(client, cmd);
      steps.push({ ok: true, result });
    } catch (err) {
      const classified = classifyError(err);
      steps.push({ ok: false, ...classified });
    }
  }
  const finalState = await readTxSnapshot(client);
  return { steps, finalState };
}

const FIXED_ATTRIBUTION_HISTORY: readonly TransportCmd[] = [
  // Multi-assertion nested update where tag connect fails with NotFoundError (model=tag)
  {
    kind: "updateAuthorNested",
    id: "a1",
    name: "Bob",
    createPostId: "p3",
    updatePostId: "p1",
    deletePostId: null,
    tagMode: "connect",
    tagIds: ["t-missing"],
  },
  // Nested update where post update targets a post owned by another author (NotFoundError on post)
  {
    kind: "updateAuthorNested",
    id: "a1",
    name: "Carol",
    createPostId: null,
    updatePostId: "p2",
    deletePostId: null,
    tagMode: "connect",
    tagIds: ["t2"],
  },
  // Delete author guarded by restrict FK (ForeignKeyError)
  {
    kind: "deleteAuthor",
    id: "a2",
  },
  // Remove guard, then delete author cleanly (cascade deletes p2)
  {
    kind: "deleteGuard",
    id: "g1",
  },
  {
    kind: "deleteAuthor",
    id: "a2",
  },
  // Upsert existing + upsert missing
  {
    kind: "upsertAuthorNested",
    id: "a1",
    email: "a1@ex.test",
    name: "Dave",
    postId: "p1",
  },
  {
    kind: "upsertAuthorNested",
    id: "a3",
    email: "a3@ex.test",
    name: "Carol",
    postId: "p4",
  },
];

interface DualDialectTraces {
  readonly pgDialogue: TransportTrace;
  readonly pgBatch: TransportTrace;
  readonly pgBatchNoIdx: TransportTrace;
  readonly sqDialogue: TransportTrace;
  readonly sqBatch: TransportTrace;
  readonly sqBatchNoIdx: TransportTrace;
}

oracleProperty<readonly TransportCmd[], null>({
  id: "viborm.write.transport-dialogue-vs-batch",
  law: {
    statement:
      "Interactive (dialogue), batch-only, and batch-only-without-statementIndex transports agree on outcomes, results and final tables on PGlite and SQLite3. Indexed errors match dialogue exactly. Competing guards without an index may only report an unattributed assertion failure.",
    authority: "src/query-engine/raptor3/write/send.ts",
    limits:
      "Deterministic single-writer histories without concurrent interleaving.",
  },
  owns: [
    "src/query-engine/raptor3/write/send.ts",
    "src/query-engine/batch-error-attribution.ts",
    "src/query-engine/raptor3/shared/sql-operation-context.ts",
    "src/drivers/driver-batch-preparation.ts",
    "src/drivers/driver-batch-query-kind.ts",
    "src/drivers/prepared-statement-provenance.ts",
    "src/drivers/positional-result.ts",
    "src/drivers/sqlite3/index.ts",
    "src/drivers/pglite/index.ts",
  ],
  histories: {
    fixed: [
      {
        name: "nested-error-attribution-and-restrict-cascade",
        history: FIXED_ATTRIBUTION_HISTORY,
      },
    ],
    arbitrary: transportHistoryArb,
    fixedSeeds: [20_260_904],
    runs: 25,
    bases: 2,
    states: [
      "nestedAssertionErrorAttributed",
      "restrictFkRefused",
      "nestedMultiModelWriteSucceeded",
      "m2mJunctionWriteSucceeded",
      "arrayBatchPostRollbackAttribution",
    ],
    measured: ["rootNotFoundRefused", "duplicateKeyRefused"],
    constructed: [
      {
        name: "array-batch-create-update-missing-post-attribution",
        enters: ["arrayBatchPostRollbackAttribution"],
        build: () => [
          {
            kind: "arrayBatchCreateUpdatePost",
            authorId: "a3",
            email: "a3@ex.test",
            postId: "p6",
          },
        ],
      },
      {
        name: "nested-notfound-and-restrict-attribution-on-base",
        enters: ["nestedAssertionErrorAttributed", "restrictFkRefused"],
        build: (base) => [
          {
            kind: "updateAuthorNested",
            id: "a1",
            name: "Alice",
            createPostId: null,
            updatePostId: "p6",
            deletePostId: null,
            tagMode: "connect",
            tagIds: [],
          },
          {
            kind: "deleteAuthor",
            id: "a2",
          },
          ...base.slice(0, 8),
        ],
      },
      {
        name: "nested-multi-model-and-m2m-on-base",
        enters: ["nestedMultiModelWriteSucceeded", "m2mJunctionWriteSucceeded"],
        build: (base) => [
          {
            kind: "createAuthorNested",
            id: "a3",
            email: "a3@ex.test",
            name: "Carol",
            postIds: ["p3"],
            connectTagIds: ["t1"],
          },
          {
            kind: "updateAuthorNested",
            id: "a1",
            name: "Bob",
            createPostId: null,
            updatePostId: null,
            deletePostId: null,
            tagMode: "set",
            tagIds: ["t2"],
          },
          ...base.slice(0, 8),
        ],
      },
    ],
  },
  model: () => null,
  driver: async (commands, observe) => {
    try {
      await rotateSharedPgIfNeeded();
      const envs = await ensureTxEnvs();
      const out: DualDialectTraces = {
        pgDialogue: await runTxTrace(envs.pgDialogue, commands),
        pgBatch: await runTxTrace(envs.pgBatch, commands),
        pgBatchNoIdx: await runTxTrace(envs.pgBatchNoIdx, commands),
        sqDialogue: await runTxTrace(envs.sqDialogue, commands),
        sqBatch: await runTxTrace(envs.sqBatch, commands),
        sqBatchNoIdx: await runTxTrace(envs.sqBatchNoIdx, commands),
      };
      for (let i = 0; i < commands.length; i++) {
        const cmd = commands[i]!;
        const step = out.pgBatchNoIdx.steps[i]!;
        if (step.ok) {
          if (cmd.kind === "createAuthorNested" && cmd.postIds.length > 0) {
            observe("reach", "nestedMultiModelWriteSucceeded");
          }
          if (cmd.kind === "updateAuthorNested" && cmd.tagIds.length > 0) {
            observe("reach", "m2mJunctionWriteSucceeded");
          }
        } else if (out.pgBatch.steps[i]?.errorClass === "NestedWriteError") {
          observe("reach", "nestedAssertionErrorAttributed");
        } else if (step.errorClass === "NotFoundError") {
          observe("reach", "rootNotFoundRefused");
        } else if (step.errorClass === "ForeignKeyError") {
          observe("reach", "restrictFkRefused");
        } else if (step.errorClass === "UniqueConstraintError") {
          observe("reach", "duplicateKeyRefused");
        }
        if (
          cmd.kind === "arrayBatchCreateUpdatePost" &&
          !step.ok &&
          step.errorClass === "NestedWriteAssertionError" &&
          out.pgBatch.steps[i]?.blamedModel === "post"
        ) {
          observe("reach", "arrayBatchPostRollbackAttribution");
        }
      }
      observe("traces", out);
    } catch (err) {
      observe("error", err instanceof Error ? err.message : String(err));
    }
  },
  check: (commands, observations) => {
    const errObs = observations.find((o) => o.checkpoint === "error");
    if (errObs !== undefined) {
      return violation(
        "traces.runtime",
        `unexpected transport error: ${String(errObs.value)}`,
        "dialogue === batch-only === batch-only-no-index"
      );
    }
    const out = observations.find((o) => o.checkpoint === "traces")?.value as
      | DualDialectTraces
      | undefined;
    if (!out) {
      return violation(
        "traces",
        "missing transport trace observation",
        "dialogue === batch-only === batch-only-no-index"
      );
    }
    // Indexed batches must match interactive dialogue step-for-step, including
    // exact blamed models on array-batch assertion failures.
    for (const [label, actual, reference] of [
      ["pgBatch vs pgDialogue", out.pgBatch, out.pgDialogue],
      ["sqBatch vs sqDialogue", out.sqBatch, out.sqDialogue],
    ] as const) {
      const diff = differs(
        label,
        "dialogue === batch-only === batch-only-no-index",
        actual,
        reference
      );
      if (diff) return diff;
    }
    // A nested mutation can compete with its root guard just as two array
    // members can. SQLite's nested return projection also uses JSON functions
    // that can raise the assertion signature. Indexed failures stay exact.
    for (const [label, actual, reference] of [
      ["pgBatchNoIdx vs pgDialogue", out.pgBatchNoIdx, out.pgDialogue],
      ["sqBatchNoIdx vs sqDialogue", out.sqBatchNoIdx, out.sqDialogue],
    ] as const) {
      const stateDiff = differs(
        `${label}.finalState`,
        "dialogue === batch-only === batch-only-no-index",
        actual.finalState,
        reference.finalState
      );
      if (stateDiff) return stateDiff;
      for (let i = 0; i < commands.length; i++) {
        const cmd = commands[i]!;
        const act = actual.steps[i]!;
        const ref = reference.steps[i]!;
        if (
          (cmd.kind === "arrayBatchCreateUpdatePost" ||
            (actual === out.sqBatchNoIdx &&
              cmd.kind === "createAuthorNested" &&
              cmd.connectTagIds.length > 0) ||
            (cmd.kind === "updateAuthorNested" &&
              (actual === out.sqBatchNoIdx ||
                cmd.updatePostId !== null ||
                cmd.deletePostId !== null ||
                cmd.tagIds.length > 0))) &&
          !ref.ok &&
          (ref.errorClass === "NotFoundError" ||
            ref.errorClass === "NestedWriteError") &&
          !act.ok &&
          act.errorClass === "NestedWriteAssertionError" &&
          act.errorCode === "V7006" &&
          act.blamedModel === undefined
        ) {
          continue;
        }
        const stepDiff = differs(
          `${label}.steps[${i}]`,
          "dialogue === batch-only === batch-only-no-index",
          act,
          ref
        );
        if (stepDiff) return stepDiff;
      }
    }
    // Cross-dialect final state & success/failure parity
    const crossState = differs(
      "sqDialogue.finalState vs pgDialogue.finalState",
      "dialogue === batch-only === batch-only-no-index",
      out.sqDialogue.finalState,
      out.pgDialogue.finalState
    );
    if (crossState) return crossState;
    return pass;
  },
  calibrations: [
    {
      name: "rejects wrong statement blamed in batch error attribution",
      law: "dialogue === batch-only === batch-only-no-index",
      history: { fixed: "nested-error-attribution-and-restrict-cascade" },
      corrupt: (trace) =>
        trace.map((o) => {
          if (o.checkpoint !== "traces") return o;
          const t = o.value as DualDialectTraces;
          return {
            ...o,
            value: {
              ...t,
              sqBatchNoIdx: {
                ...t.sqBatchNoIdx,
                steps: t.sqBatchNoIdx.steps.map((s, idx) =>
                  idx === 0 ? { ...s, blamedModel: "author" } : s
                ),
              },
            },
          };
        }),
    },
  ],
});

// =============================================================================
// Property 2: Bind-Budget Chunking Invariance (`7` vs `100` vs `unlimited`)
// =============================================================================

interface BudgetScenario {
  readonly items: readonly { id: string; label: string; score: number }[];
  readonly updateMinScore: number;
  readonly deleteMaxScore: number;
  readonly lookupIds: readonly string[];
  readonly nestedEntryCount: number;
  readonly pureChunkItemCount: number;
  readonly pureBindsPerItem: number;
}

const budgetItemIdArb = fc.constantFrom(
  "i01",
  "i02",
  "i03",
  "i04",
  "i05",
  "i06",
  "i07",
  "i08",
  "i09",
  "i10",
  "i11",
  "i12"
);

const budgetScenarioArb: fc.Arbitrary<BudgetScenario> = fc.record({
  items: fc.array(
    fc.record({
      id: budgetItemIdArb,
      label: fc.constantFrom("alpha", "beta", "gamma", "delta"),
      score: fc.integer({ min: 0, max: 100 }),
    }),
    { minLength: 1, maxLength: 12 }
  ),
  updateMinScore: fc.integer({ min: 0, max: 60 }),
  deleteMaxScore: fc.integer({ min: 0, max: 40 }),
  lookupIds: fc.array(budgetItemIdArb, { minLength: 1, maxLength: 12 }),
  nestedEntryCount: fc.integer({ min: 0, max: 10 }),
  pureChunkItemCount: fc.integer({ min: 0, max: 45 }),
  pureBindsPerItem: fc.integer({ min: 1, max: 5 }),
});

interface BudgetOutcome {
  readonly createdReturned: readonly {
    id: string;
    label: string;
    score: number;
  }[];
  readonly updatedReturned: readonly {
    id: string;
    label: string;
    score: number;
  }[];
  readonly deletedCount: number;
  readonly batchedFound: readonly (string | null)[];
  readonly nestedGroupEntries: readonly { id: string; val: number }[];
  readonly finalItems: readonly { id: string; label: string; score: number }[];
}

function dedupItems(
  items: readonly { id: string; label: string; score: number }[]
): { id: string; label: string; score: number }[] {
  const seen = new Set<string>();
  const out: { id: string; label: string; score: number }[] = [];
  for (const it of items) {
    if (!seen.has(it.id)) {
      seen.add(it.id);
      out.push(it);
    }
  }
  return out;
}

async function runBudgetScenario(
  client: BudgetClient,
  sc: BudgetScenario
): Promise<BudgetOutcome> {
  await client.chunkEntry.deleteMany({});
  await client.chunkGroup.deleteMany({});
  await client.chunkItem.deleteMany({});

  const uniqueItems = dedupItems(sc.items);

  // 1. createMany with select (exercises store.ts INSERT chunking + seriesQueries compileBindBudgetChunks!)
  const createdReturned = (
    await client.chunkItem.createMany({
      data: uniqueItems,
      select: { id: true, label: true, score: true },
    })
  ).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  // 2. updateMany with select (exercises seriesQueries compileBindBudgetChunks on updateMany!)
  const updatedReturned = (
    await client.chunkItem.updateMany({
      where: { score: { gte: sc.updateMinScore } },
      data: { label: "bumped" },
      select: { id: true, label: true, score: true },
    })
  ).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  // 3. Batched findUnique via Promise.all (exercises find-unique-batch.ts compileBindBudgetChunks!)
  const foundRaw = await Promise.all(
    sc.lookupIds.map((id) =>
      client.chunkItem.findUnique({ where: { id }, select: { id: true } })
    )
  );
  const batchedFound = foundRaw.map((r) => (r ? r.id : null));

  // 4. deleteMany with scalar filter
  const deletedCount = (
    await client.chunkItem.deleteMany({
      where: { score: { lte: sc.deleteMaxScore } },
    })
  ).count;

  // 5. Nested create with many child rows (exercises write/store.ts INSERT chunking!)
  const entries = Array.from({ length: sc.nestedEntryCount }, (_, i) => ({
    id: `e${String(i).padStart(2, "0")}`,
    val: i * 10,
  }));
  const group = await client.chunkGroup.create({
    data: {
      id: "grp1",
      name: "group-one",
      ...(entries.length > 0 ? { entries: { create: entries } } : {}),
    },
    select: {
      entries: { select: { id: true, val: true }, orderBy: { id: "asc" } },
    },
  });

  const finalItems = await client.chunkItem.findMany({
    orderBy: { id: "asc" },
    select: { id: true, label: true, score: true },
  });

  return {
    createdReturned,
    updatedReturned,
    deletedCount,
    batchedFound,
    nestedGroupEntries: group.entries,
    finalItems,
  };
}

function checkPureBindBudgetInvariants(
  itemCount: number,
  bindsPerItem: number
): string | null {
  for (const limit of [7, 100, undefined] as const) {
    let chunks: ReturnType<typeof compileBindBudgetChunks>;
    try {
      chunks = compileBindBudgetChunks(itemCount, limit, (start, end) => {
        const parts: Sql[] = [];
        for (let i = start; i < end; i++) {
          for (let b = 0; b < bindsPerItem; b++) {
            parts.push(sql`${i * 10 + b}`);
          }
        }
        return sql`SELECT ${sql.join(parts, ", ")}`;
      });
    } catch (err) {
      return `limit=${String(limit)}: compileBindBudgetChunks threw ${err instanceof Error ? err.message : String(err)}`;
    }
    if (itemCount === 0) {
      if (chunks.length !== 0) {
        return `limit=${String(limit)}: expected 0 chunks for 0 items, got ${chunks.length}`;
      }
      continue;
    }
    if (
      (limit === undefined || itemCount * bindsPerItem <= limit) &&
      chunks.length !== 1
    ) {
      return `limit=${String(limit)}: expected 1 whole chunk for ${itemCount}×${bindsPerItem} binds, got ${chunks.length}`;
    }
    let cursor = 0;
    for (const ch of chunks) {
      if (ch.start !== cursor || ch.end <= ch.start) {
        return `limit=${String(limit)}: non-contiguous chunk [${ch.start},${ch.end}) at cursor ${cursor}`;
      }
      const len = ch.end - ch.start;
      const binds = ch.statement.values.length;
      if (binds !== len * bindsPerItem) {
        return `limit=${String(limit)}: wrong bind count ${binds} for ${len} items`;
      }
      if (limit !== undefined && len > 1 && binds > limit) {
        return `limit=${limit}: multi-item chunk [${ch.start},${ch.end}) exceeded budget (${binds} > ${limit})`;
      }
      if (
        limit !== undefined &&
        ch.end < itemCount &&
        (len + 1) * bindsPerItem <= limit
      ) {
        return `limit=${limit}: non-maximal chunk [${ch.start},${ch.end}) (${len + 1} items = ${(len + 1) * bindsPerItem} binds <= ${limit})`;
      }
      cursor = ch.end;
    }
    if (cursor !== itemCount) {
      return `limit=${String(limit)}: dropped suffix items (covered ${cursor}/${itemCount})`;
    }
  }
  return null;
}

interface BudgetMatrix {
  readonly pureError: string | null;
  readonly sq7: BudgetOutcome;
  readonly sq100: BudgetOutcome;
  readonly sqUnlim: BudgetOutcome;
  readonly sqBatch7: BudgetOutcome;
  readonly pg7: BudgetOutcome;
  readonly pg100: BudgetOutcome;
  readonly pgUnlim: BudgetOutcome;
}

const FIXED_BUDGET_SCENARIO: BudgetScenario = {
  items: [
    { id: "i01", label: "alpha", score: 1 },
    { id: "i02", label: "beta", score: 2 },
    { id: "i03", label: "gamma", score: 3 },
    { id: "i04", label: "delta", score: 4 },
    { id: "i05", label: "alpha", score: 5 },
    { id: "i06", label: "beta", score: 6 },
    { id: "i07", label: "gamma", score: 7 },
    { id: "i08", label: "delta", score: 8 },
    { id: "i09", label: "alpha", score: 9 },
    { id: "i10", label: "beta", score: 10 },
  ],
  updateMinScore: 3,
  deleteMaxScore: 2,
  lookupIds: ["i01", "i02", "i03", "i04", "i05", "i06", "i07", "i08", "i11"],
  nestedEntryCount: 9,
  pureChunkItemCount: 40,
  pureBindsPerItem: 3,
};

oracleProperty<BudgetScenario, null>({
  id: "viborm.write.bind-budget-chunking-invariance",
  law: {
    statement:
      "Bind-budget chunking (`limit = 7`, `limit = 100`, `unlimited`) produces identical returned rows, mutation counts, batched lookups, and final tables on SQLite3 (interactive and batch-only) and PGlite, and `compileBindBudgetChunks` partitions `[0, N)` without exceeding the budget.",
    authority:
      "src/query-engine/bind-budget.ts & src/query-engine/raptor3/write/send.ts",
    limits: "Single-item bind counts stay <= 7.",
  },
  owns: [
    "src/query-engine/bind-budget.ts",
    "src/query-engine/raptor3/write/send.ts",
    "src/drivers/bind-parameter-capacity.ts",
  ],
  histories: {
    fixed: [
      {
        name: "tight-budget-7-vs-100-vs-unlimited",
        history: FIXED_BUDGET_SCENARIO,
      },
    ],
    arbitrary: budgetScenarioArb,
    fixedSeeds: [20_260_905],
    runs: 25,
    bases: 2,
    states: [
      "multiChunkTightBudget7",
      "nestedChildInsertChunked",
      "pureBinarySearchWindowSplit",
      "zeroPureChunkItems",
    ],
    constructed: [
      {
        name: "tight-chunking-and-binary-search-on-base",
        enters: [
          "multiChunkTightBudget7",
          "nestedChildInsertChunked",
          "pureBinarySearchWindowSplit",
        ],
        build: (base) => ({
          ...base,
          items: [
            { id: "i01", label: "alpha", score: 10 },
            { id: "i02", label: "beta", score: 20 },
            { id: "i03", label: "gamma", score: 30 },
            { id: "i04", label: "delta", score: 40 },
            { id: "i05", label: "alpha", score: 50 },
          ],
          nestedEntryCount: 6,
          pureChunkItemCount: 35,
          pureBindsPerItem: 3,
        }),
      },
      {
        name: "zero-pure-chunk-items-on-base",
        enters: ["zeroPureChunkItems"],
        build: (base) => ({
          ...base,
          pureChunkItemCount: 0,
        }),
      },
    ],
  },
  model: () => null,
  driver: async (sc, observe) => {
    try {
      await rotateSharedPgIfNeeded();
      const envs = await ensureBudgetEnvs();
      const uniqueCount = dedupItems(sc.items).length;
      if (uniqueCount * 3 > 7) observe("reach", "multiChunkTightBudget7");
      if (sc.nestedEntryCount * 3 > 7) {
        observe("reach", "nestedChildInsertChunked");
      }
      if (sc.pureChunkItemCount === 0) {
        observe("reach", "zeroPureChunkItems");
      } else if (sc.pureChunkItemCount * sc.pureBindsPerItem > 100) {
        observe("reach", "pureBinarySearchWindowSplit");
      }
      const out: BudgetMatrix = {
        pureError: checkPureBindBudgetInvariants(
          sc.pureChunkItemCount,
          sc.pureBindsPerItem
        ),
        sq7: await runBudgetScenario(envs.sq7, sc),
        sq100: await runBudgetScenario(envs.sq100, sc),
        sqUnlim: await runBudgetScenario(envs.sqUnlim, sc),
        sqBatch7: await runBudgetScenario(envs.sqBatch7, sc),
        pg7: await runBudgetScenario(envs.pg7, sc),
        pg100: await runBudgetScenario(envs.pg100, sc),
        pgUnlim: await runBudgetScenario(envs.pgUnlim, sc),
      };
      observe("budget", out);
    } catch (err) {
      observe("error", err instanceof Error ? err.message : String(err));
    }
  },
  check: (_sc, observations) => {
    const errObs = observations.find((o) => o.checkpoint === "error");
    if (errObs !== undefined) {
      return violation(
        "budget.runtime",
        `unexpected bind-budget error: ${String(errObs.value)}`,
        "bind-budget chunk size never changes tables or results"
      );
    }
    const out = observations.find((o) => o.checkpoint === "budget")?.value as
      | BudgetMatrix
      | undefined;
    if (!out) {
      return violation(
        "budget",
        "missing bind-budget observation",
        "bind-budget chunk size never changes tables or results"
      );
    }
    if (out.pureError !== null) {
      return violation(
        "compileBindBudgetChunks",
        out.pureError,
        "bind-budget chunk size never changes tables or results"
      );
    }
    const ref = out.pgUnlim;
    for (const [label, actual] of [
      ["pg100", out.pg100],
      ["pg7", out.pg7],
      ["sqUnlim", out.sqUnlim],
      ["sq100", out.sq100],
      ["sq7", out.sq7],
      ["sqBatch7", out.sqBatch7],
    ] as const) {
      const diff = differs(
        label,
        "bind-budget chunk size never changes tables or results",
        actual,
        ref
      );
      if (diff) return diff;
    }
    return pass;
  },
  calibrations: [
    {
      name: "rejects dropped chunk under tight bind-budget",
      law: "bind-budget chunk size never changes tables or results",
      history: { fixed: "tight-budget-7-vs-100-vs-unlimited" },
      corrupt: (trace) =>
        trace.map((o) => {
          if (o.checkpoint !== "budget") return o;
          const m = o.value as BudgetMatrix;
          return {
            ...o,
            value: {
              ...m,
              sq7: {
                ...m.sq7,
                finalItems: m.sq7.finalItems.slice(0, -1),
              },
            },
          };
        }),
    },
  ],
});

// =============================================================================
// Coverage Health Check: >= 20% success rate for every transport command kind
// =============================================================================

test("viborm.write.transport-dialogue-vs-batch: every command kind succeeds in >= 20% of generated attempts", async () => {
  const envs = await ensureTxEnvs();
  const samples = fc.sample(transportHistoryArb, {
    seed: 20_260_904,
    numRuns: 40,
  });
  const attempted = new Map<string, number>();
  const succeeded = new Map<string, number>();

  for (const history of samples) {
    const trace = await runTxTrace(envs.sqDialogue, history);
    for (let i = 0; i < history.length; i++) {
      const kind = history[i]!.kind;
      attempted.set(kind, (attempted.get(kind) ?? 0) + 1);
      if (trace.steps[i]!.ok) {
        succeeded.set(kind, (succeeded.get(kind) ?? 0) + 1);
      }
    }
  }

  for (const kind of [
    "createAuthorNested",
    "updateAuthorNested",
    "upsertAuthorNested",
    "deleteAuthor",
    "createGuard",
    "deleteGuard",
  ]) {
    const total = attempted.get(kind) ?? 0;
    const ok = succeeded.get(kind) ?? 0;
    expect(total, `kind=${kind} never generated`).toBeGreaterThan(0);
    expect(
      ok / total,
      `kind=${kind} success rate ${ok}/${total} < 20%`
    ).toBeGreaterThanOrEqual(0.2);
  }
});

test.each([
  "update",
  "updateMany",
] as const)("batch-only SQLite3 with unindexed %s arithmetic and missing connect attributes only a sole guard", async (operation) => {
  const owner = s
    .model({
      id: s.string().id(),
      count: s.int(),
      links: s.toMany(() => link),
    })
    .map("wt_batch_owner");
  const link = s
    .model({
      id: s.string().id(),
      ownerId: s.string(),
      owner: s
        .toOne(() => owner)
        .fields("ownerId")
        .references("id"),
    })
    .map("wt_batch_link");
  const batchMixSchema = { owner, link };

  const driver = new BatchOnlySQLite3Driver({ stripStatementIndex: true });
  const client = createClient({ schema: batchMixSchema, driver });
  try {
    await push(client);
    await client.owner.create({ data: { id: "o1", count: 1 } });

    let caught: unknown;
    try {
      const change = { where: { id: "o1" }, data: { count: { increment: 1 } } };
      await client.$transaction([
        operation === "update"
          ? client.owner.update(change)
          : client.owner.updateMany(change),
        client.link.create({
          data: {
            id: "l1",
            owner: { connect: { id: "missing-owner" } },
          },
        }),
      ]);
    } catch (err) {
      caught = err;
    }

    // Only update has a competing root presence guard. The arithmetic
    // itself cannot raise the JSON assertion signature in either case.
    expect(caught).toBeInstanceOf(
      operation === "update" ? NestedWriteAssertionError : NestedWriteError
    );

    const after = await client.owner.findUnique({ where: { id: "o1" } });
    expect(after?.count).toBe(1);
  } finally {
    await client.$disconnect();
  }
});

// =============================================================================
// 3. Loose Transport `unproven` & `unsaid` Certainty / Progress Oracle
// =============================================================================

class FaultableLooseBatchSQLite3Driver extends BatchOnlySQLite3Driver {
  #failNextExec = false;
  #failNextBatch = false;

  armExecFault() {
    this.#failNextExec = true;
  }

  armBatchFault() {
    this.#failNextBatch = true;
  }

  disarm() {
    this.#failNextExec = false;
    this.#failNextBatch = false;
  }

  protected override async execute<T>(
    client: Database.Database,
    sqlText: string,
    params: unknown[],
    context?: Parameters<SQLite3Driver["execute"]>[3]
  ): Promise<QueryResult<T>> {
    if (this.#failNextExec) {
      this.#failNextExec = false;
      throw new Error("simulated loose transport disconnect");
    }
    return super.execute<T>(client, sqlText, params, context);
  }

  protected override async executeBatch<T>(
    client: Database.Database,
    queries: BatchQuery[]
  ): Promise<QueryResult<T>[]> {
    if (this.#failNextBatch) {
      this.#failNextBatch = false;
      throw new Error("simulated loose batch disconnect");
    }
    return super.executeBatch<T>(client, queries);
  }
}

class FaultableTxSQLite3Driver extends SQLite3Driver {
  #failOnExec: number | null = null;
  #execCount = 0;

  armFaultAtExec(atExec: number) {
    this.#execCount = 0;
    this.#failOnExec = atExec;
  }

  disarm() {
    this.#failOnExec = null;
  }

  protected override async execute<T>(
    client: Database.Database,
    sqlText: string,
    params: unknown[],
    context?: Parameters<SQLite3Driver["execute"]>[3]
  ): Promise<QueryResult<T>> {
    if (this.#failOnExec !== null) {
      this.#execCount += 1;
      if (this.#execCount === this.#failOnExec) {
        this.#failOnExec = null;
        throw new Error("simulated transactional disconnect");
      }
    }
    return super.execute<T>(client, sqlText, params, context);
  }
}

type LooseCertaintyCase =
  | "loose-single-statement-error-signals-may-have-committed"
  | "loose-unique-conflict-omits-may-have-committed"
  | "loose-unsaid-batch-failure-attaches-progress";

const LOOSE_CERTAINTY_CASES: readonly LooseCertaintyCase[] = [
  "loose-single-statement-error-signals-may-have-committed",
  "loose-unique-conflict-omits-may-have-committed",
  "loose-unsaid-batch-failure-attaches-progress",
];

interface LooseCertaintyOutcome {
  readonly rejected: boolean;
  readonly looseSettledCertainties: readonly string[];
  readonly txSettledCertainties?: readonly string[];
  readonly hasCommittedProgress?: boolean;
  readonly mayHaveCommittedSegment?: boolean;
}

function expectedLooseCertainty(
  kind: LooseCertaintyCase
): LooseCertaintyOutcome {
  switch (kind) {
    case "loose-single-statement-error-signals-may-have-committed":
      return {
        rejected: true,
        looseSettledCertainties: ["may-have-committed"],
        txSettledCertainties: [],
      };
    case "loose-unique-conflict-omits-may-have-committed":
      return {
        rejected: true,
        looseSettledCertainties: [],
      };
    case "loose-unsaid-batch-failure-attaches-progress":
      return {
        rejected: true,
        looseSettledCertainties: ["may-have-committed"],
        hasCommittedProgress: true,
        mayHaveCommittedSegment: true,
      };
    default: {
      const exhaustive: never = kind;
      return exhaustive;
    }
  }
}

oracleProperty<LooseCertaintyCase, LooseCertaintyOutcome>({
  id: "viborm.write.transport-loose-certainty-and-progress",
  law: {
    statement:
      "On a loose batch-only transport, a non-conflict transport error marks the failure unproven and reports certainty 'may-have-committed' to settled callbacks (while transactional nested rollbacks and first-statement UniqueConstraintError do not), and an unattributed multi-statement batch failure marks the error unsaid and attaches mayHaveCommittedSegment: true.",
    authority:
      "src/query-engine/raptor3/write/send.ts & src/query-engine/raptor3/write/index.ts",
    limits:
      "Uses FaultableLooseBatchSQLite3Driver vs FaultableTxSQLite3Driver on local SQLite3.",
  },
  owns: [
    "src/query-engine/raptor3/write/send.ts",
    "src/query-engine/raptor3/write/index.ts",
  ],
  histories: {
    enumerated: LOOSE_CERTAINTY_CASES,
    states: [
      "looseTransportMayHaveCommitted",
      "looseUniqueConflictNoCertainty",
      "looseUnsaidBatchProgressAttached",
    ],
  },
  label: (c) => c,
  model: expectedLooseCertainty,
  driver: async (kind, observe) => {
    const looseDriver = new FaultableLooseBatchSQLite3Driver({});
    const txDriver = new FaultableTxSQLite3Driver();
    const looseBase = createClient({ schema: txSchema, driver: looseDriver });
    const txBase = createClient({ schema: txSchema, driver: txDriver });
    const looseCertainties: string[] = [];
    const txCertainties: string[] = [];
    const watchExt = (bucket: string[]) =>
      extension(
        "loose-certainty-watch",
        call((c) => {
          watch(c, { wants: () => true, rows: () => undefined });
          settled(c, ({ certainty }) => {
            bucket.push(certainty);
          });
        }, target(writes))
      );

    try {
      await push(looseBase);
      await push(txBase);
      const looseClient = looseBase.$extends(watchExt(looseCertainties));
      const txClient = txBase.$extends(watchExt(txCertainties));

      if (kind === "loose-single-statement-error-signals-may-have-committed") {
        // Trigger send.ts single-statement loose path via create
        looseDriver.armExecFault();
        let rejected = false;
        try {
          await looseClient.author.create({
            data: { id: "a1", email: "a1@test.dev", name: "Alice" },
          });
        } catch {
          rejected = true;
        } finally {
          looseDriver.disarm();
        }

        // Transactional multi-statement nested write rolling back at statement 2 must NOT fire settled
        txDriver.armFaultAtExec(2);
        try {
          await txClient.author.create({
            data: {
              id: "a1",
              email: "a1@test.dev",
              name: "Alice",
              posts: { create: [{ id: "p1", title: "First" }] },
            },
          });
        } catch {
          // expected rollback
        } finally {
          txDriver.disarm();
        }

        observe("result", {
          rejected,
          looseSettledCertainties: looseCertainties,
          txSettledCertainties: txCertainties,
        } satisfies LooseCertaintyOutcome);
        return;
      }

      if (kind === "loose-unique-conflict-omits-may-have-committed") {
        await looseBase.author.create({
          data: { id: "a1", email: "a1@test.dev", name: "Alice" },
        });
        let rejected = false;
        try {
          await looseClient.author.create({
            data: { id: "a1", email: "a1@test.dev", name: "Dup" },
          });
        } catch {
          rejected = true;
        }
        observe("result", {
          rejected,
          looseSettledCertainties: looseCertainties,
        } satisfies LooseCertaintyOutcome);
        return;
      }

      // loose-unsaid-batch-failure-attaches-progress:
      // multi-statement batch fails without statementIndex -> unsaid + unproven
      looseDriver.armBatchFault();
      let caught: unknown;
      try {
        await looseClient.author.create({
          data: {
            id: "a1",
            email: "a1@test.dev",
            name: "Alice",
            posts: {
              create: [{ id: "p1", title: "First" }],
            },
          },
        });
      } catch (err) {
        caught = err;
      } finally {
        looseDriver.disarm();
      }

      const progress =
        caught instanceof VibORMError
          ? (caught.meta?.recordSeriesProgress as
              | {
                  mayHaveCommittedSegment?: boolean;
                }
              | undefined)
          : undefined;

      observe("result", {
        rejected: caught !== undefined,
        looseSettledCertainties: looseCertainties,
        hasCommittedProgress: hasCommittedRecordSeriesProgress(caught),
        mayHaveCommittedSegment: progress?.mayHaveCommittedSegment === true,
      } satisfies LooseCertaintyOutcome);
    } catch (err) {
      observe("error", err instanceof Error ? err.message : String(err));
    } finally {
      await looseBase.$disconnect();
      await txBase.$disconnect();
    }
  },
  check: (_kind, observations, expected) => {
    const err = observations.find((o) => o.checkpoint === "error")?.value;
    if (err !== undefined) {
      return violation(
        "error",
        `loose certainty oracle threw: ${String(err)}`,
        "loose transport certainty and progress contract"
      );
    }
    const actual = observations.find((o) => o.checkpoint === "result")?.value;
    return (
      differs(
        "result",
        "loose transport certainty and progress contract",
        actual,
        expected
      ) ?? pass
    );
  },
  reached: (kind, obs) => {
    const res = obs.find((o) => o.checkpoint === "result")?.value as
      | LooseCertaintyOutcome
      | undefined;
    if (!res?.rejected || obs.some((o) => o.checkpoint === "error")) return [];
    if (
      kind === "loose-single-statement-error-signals-may-have-committed" &&
      res.looseSettledCertainties.includes("may-have-committed") &&
      (res.txSettledCertainties?.length ?? -1) === 0
    ) {
      return ["looseTransportMayHaveCommitted"];
    }
    if (
      kind === "loose-unique-conflict-omits-may-have-committed" &&
      res.looseSettledCertainties.length === 0
    ) {
      return ["looseUniqueConflictNoCertainty"];
    }
    if (
      kind === "loose-unsaid-batch-failure-attaches-progress" &&
      res.hasCommittedProgress === true &&
      res.mayHaveCommittedSegment === true
    ) {
      return ["looseUnsaidBatchProgressAttached"];
    }
    return [];
  },
  calibrations: [
    {
      name: "rejects missing may-have-committed certainty on loose transport failure",
      law: "loose transport certainty and progress contract",
      history: {
        enumerated: "loose-single-statement-error-signals-may-have-committed",
      },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "result"
            ? {
                ...o,
                value: {
                  ...(o.value as LooseCertaintyOutcome),
                  looseSettledCertainties: [],
                },
              }
            : o
        ),
    },
  ],
});
