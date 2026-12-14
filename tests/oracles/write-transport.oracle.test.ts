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
  ForeignKeyError,
  hasCommittedRecordSeriesProgress,
  NestedWriteAssertionError,
  NestedWriteError,
  NotFoundError,
  QueryError,
  TransactionError,
  UniqueConstraintError,
  UnsupportedOperationError,
  VibORMError,
  VibORMErrorCode,
} from "@errors";
import { call } from "@extensions/call";
import { watch } from "@extensions/call-words";
import { extension } from "@extensions/extension";
import { target, writes } from "@extensions/on";
import { settled } from "@extensions/settled";
import { unit } from "@extensions/unit";
import "@migrations/dialects/postgres";
import "@migrations/dialects/sqlite";
import { pushV1 as push } from "@migrations/push-v1";
import { compileBindBudgetChunks } from "@query-engine/bind-budget";
import { s } from "@schema";
import { type Sql, sql } from "@sql";
import { differs, oracleProperty, pass, violation } from "@tanstack/oracles";
import { BatchOnlyPGliteDriver } from "@tests/fixtures/drivers/pglite";
import {
  formatObservedProductionError,
  hasErrorIdentity,
  isObservedProductionError,
  type ObservedProductionError,
  observeProductionError,
  runObserved,
} from "@tests/fixtures/oracle-error-observation";
import {
  missingCombinations,
  type Witness,
} from "@tests/fixtures/oracle-matrix";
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
 *    exact errors except for ambiguous unindexed array transactions.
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
            : new BatchOnlyPGliteDriver(
                { client: pg, namespace: ns },
                mode === "batch" ? "indexed" : "unindexed"
              );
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
    id: fc.oneof(
      { weight: 2, arbitrary: fc.constant("a1") },
      { weight: 3, arbitrary: authorIdArb }
    ),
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

const transportCoverageTripletArb: fc.Arbitrary<readonly TransportCmd[]> = fc
  .tuple(
    fc.constantFrom("a3", "a4", "a5"),
    fc.constantFrom("a3@ex.test", "a4@ex.test", "a5@ex.test"),
    fc.constantFrom("p5", "p6"),
    nameArb
  )
  .map(([authorId, email, postId, name]) => [
    { kind: "deleteAuthor" as const, id: "a2" },
    {
      kind: "upsertAuthorNested" as const,
      id: "a1",
      email: "a1@ex.test",
      name,
      postId: "p1",
    },
    {
      kind: "arrayBatchCreateUpdatePost" as const,
      authorId,
      email,
      postId,
    },
  ]);

const transportHistoryArb: fc.Arbitrary<readonly TransportCmd[]> = fc.oneof(
  {
    weight: 5,
    arbitrary: fc.array(transportCmdArb, {
      minLength: 1,
      maxLength: 10,
    }),
  },
  {
    weight: 1,
    arbitrary: fc
      .tuple(
        fc.array(transportCmdArb, { minLength: 0, maxLength: 3 }),
        transportCoverageTripletArb,
        fc.array(transportCmdArb, { minLength: 0, maxLength: 4 })
      )
      .map(([pre, triplet, post]) =>
        [...pre, ...triplet, ...post].slice(0, 10)
      ),
  }
);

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
  const seedA1 = await runObserved(() =>
    client.author.create({
      data: {
        id: "a1",
        email: "a1@ex.test",
        name: "Alice",
        posts: { create: [{ id: "p1", title: "post-p1" }] },
        tags: { connect: [{ id: "t1" }] },
      },
    })
  );
  if (!seedA1.ok) throw new UnexpectedStepRefusal(seedA1.error);
  const seedA2 = await runObserved(() =>
    client.author.create({
      data: {
        id: "a2",
        email: "a2@ex.test",
        name: "Bob",
        posts: { create: [{ id: "p2", title: "post-p2" }] },
        tags: { connect: [{ id: "t2" }] },
      },
    })
  );
  if (!seedA2.ok) throw new UnexpectedStepRefusal(seedA2.error);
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

class UnexpectedStepRefusal extends Error {
  readonly observed: ObservedProductionError;

  constructor(observed: ObservedProductionError, cause?: unknown) {
    super(
      formatObservedProductionError(observed),
      cause ? { cause } : undefined
    );
    this.observed = observed;
  }
}

function classifyError(
  err: unknown,
  command: TransportCmd
): {
  errorClass: string;
  errorCode: string;
  blamedModel?: string;
} {
  // Transport agreement cannot legitimize a programming error shared by all drivers.
  if (
    !(
      err instanceof NotFoundError ||
      err instanceof ForeignKeyError ||
      err instanceof UniqueConstraintError ||
      err instanceof NestedWriteAssertionError ||
      (err instanceof NestedWriteError &&
        err.code === VibORMErrorCode.NESTED_WRITE_FAILED)
    )
  ) {
    throw new UnexpectedStepRefusal(observeProductionError(err), err);
  }
  // An unattributed assertion may retain the outer execution context.
  // An array naming one of its members instead would imply a false owner.
  const context =
    command.kind === "arrayBatchCreateUpdatePost"
      ? "$transaction"
      : command.kind === "createGuard" || command.kind === "deleteGuard"
        ? "guard"
        : "author";
  const namesOwner =
    err instanceof NotFoundError ||
    (err instanceof NestedWriteAssertionError && err.meta?.model !== context);
  return {
    errorClass: err.constructor.name,
    errorCode: err.code,
    ...(namesOwner && typeof err.meta?.model === "string"
      ? { blamedModel: err.meta.model }
      : {}),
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
  commands: readonly TransportCmd[],
  observe?: (checkpoint: string, value: unknown) => void
): Promise<TransportTrace> {
  await resetAndSeedTxClient(client);
  const steps: StepOutcome[] = [];
  for (const cmd of commands) {
    const before =
      observe && cmd.kind === "arrayBatchCreateUpdatePost"
        ? await readTxSnapshot(client)
        : undefined;
    try {
      const result = await executeTransportStep(client, cmd);
      steps.push({ ok: true, result });
    } catch (err) {
      const classified = classifyError(err, cmd);
      if (before)
        observe?.("arrayRollback", [before, await readTxSnapshot(client)]);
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

const missingPostBatch: TransportCmd = {
  kind: "arrayBatchCreateUpdatePost",
  authorId: "a3",
  email: "a3@ex.test",
  postId: "p6",
};

interface DualDialectTraces {
  readonly pgDialogue: TransportTrace;
  readonly pgBatch: TransportTrace;
  readonly pgBatchNoIdx: TransportTrace;
  readonly sqDialogue: TransportTrace;
  readonly sqBatch: TransportTrace;
  readonly sqBatchNoIdx: TransportTrace;
}

test("a missing critical triple can leave every pair covered", () => {
  const cases: Witness[] = [
    ["a", "1", "x"],
    ["a", "2", "y"],
    ["b", "1", "y"],
    ["b", "2", "x"],
  ];
  const domains = [
    ["a", "b"],
    ["1", "2"],
    ["x", "y"],
  ] as const;
  expect(missingCombinations(domains, cases, [["a", "1", "y"]])).toEqual([
    "a × 1 × y",
  ]);
  expect(missingCombinations(domains, cases.slice(0, 3), [])).toEqual([
    "b × 2",
    "b × x",
    "2 × x",
  ]);
});

// A trace earns a witness from the actual outcome, never the requested command alone.
function transportCoverage(
  commands: readonly TransportCmd[],
  out: DualDialectTraces
) {
  const observed: Witness[] = [];
  for (const [dialect, dialogue, indexed, unindexed] of [
    ["pg", out.pgDialogue, out.pgBatch, out.pgBatchNoIdx],
    ["sqlite", out.sqDialogue, out.sqBatch, out.sqBatchNoIdx],
  ] as const) {
    for (const [mode, trace] of [
      ["dialogue", dialogue],
      ["indexed", indexed],
      ["unindexed", unindexed],
    ] as const) {
      for (const [index, step] of trace.steps.entries()) {
        const cmd = commands[index];
        if (cmd?.kind === "upsertAuthorNested" && step.ok)
          observed.push([dialect, mode, "upsert"]);
        if (
          cmd?.kind === "deleteAuthor" &&
          step.errorClass === "ForeignKeyError"
        )
          observed.push([dialect, mode, "restrict"]);
        if (
          cmd?.kind === "arrayBatchCreateUpdatePost" &&
          (mode === "unindexed"
            ? step.errorCode ===
                VibORMErrorCode.NESTED_WRITE_ASSERTION_FAILED &&
              step.blamedModel === undefined
            : step.blamedModel === "post")
        )
          observed.push([dialect, mode, "array"]);
      }
    }
  }
  return missingCombinations(
    [
      ["pg", "sqlite"],
      ["dialogue", "indexed", "unindexed"],
      ["upsert", "restrict", "array"],
    ],
    observed,
    [
      ["sqlite", "unindexed", "array"],
      ["pg", "unindexed", "array"],
    ]
  );
}

oracleProperty<readonly TransportCmd[], null>({
  id: "viborm.write.transport-dialogue-vs-batch",
  law: {
    statement:
      "Interactive (dialogue), batch-only, and batch-only-without-statementIndex transports agree on outcomes, results and final tables on PGlite and SQLite3. Standalone writes and indexed arrays match dialogue exactly. An unindexed array with competing guards reports an unattributed assertion failure.",
    authority:
      "src/query-engine/raptor3/AGENTS.md — failure attribution and commit certainty. docs/content/docs/client/transactions.mdx — array transactions.",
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
      { name: "rollback-after-missing-post", history: [missingPostBatch] },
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
      "transportPairsAndUnindexedArrays",
    ],
    measured: ["rootNotFoundRefused", "duplicateKeyRefused"],
    constructed: [
      {
        name: "array-batch-create-update-missing-post-attribution",
        enters: [
          "arrayBatchPostRollbackAttribution",
          "transportPairsAndUnindexedArrays",
        ],
        build: () => [
          missingPostBatch,
          { kind: "deleteAuthor", id: "a2" },
          {
            kind: "upsertAuthorNested",
            id: "a1",
            email: "a1@ex.test",
            name: "Dave",
            postId: "p1",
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
            updatePostId: "p1",
            deletePostId: null,
            tagMode: "set",
            tagIds: ["t2"],
          },
          {
            kind: "updateAuthorNested",
            id: "a1",
            name: "Alice",
            createPostId: null,
            updatePostId: null,
            deletePostId: "p1",
            tagMode: "disconnect",
            tagIds: ["t2"],
          },
          ...base.slice(0, 7),
        ],
      },
    ],
  },
  model: () => null,
  driver: async (commands, observe) => {
    try {
      await rotateSharedPgIfNeeded();
      const envs = await ensureTxEnvs();
      const run = (client: TxClient) => runTxTrace(client, commands, observe);
      const out: DualDialectTraces = {
        pgDialogue: await run(envs.pgDialogue),
        pgBatch: await run(envs.pgBatch),
        pgBatchNoIdx: await run(envs.pgBatchNoIdx),
        sqDialogue: await run(envs.sqDialogue),
        sqBatch: await run(envs.sqBatch),
        sqBatchNoIdx: await run(envs.sqBatchNoIdx),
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
        } else if (step.errorClass === "NestedWriteError") {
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
      if (!transportCoverage(commands, out).length)
        observe("reach", "transportPairsAndUnindexedArrays");
      observe("traces", out);
    } catch (err) {
      if (!(err instanceof UnexpectedStepRefusal)) throw err;
      observe("error", err.observed);
    }
  },
  check: (commands, observations) => {
    const errObs = observations.find((o) => o.checkpoint === "error");
    if (errObs !== undefined) {
      const detail = isObservedProductionError(errObs.value)
        ? formatObservedProductionError(errObs.value)
        : String(errObs.value);
      return violation(
        "traces.runtime",
        `unexpected transport error: ${detail}`,
        "transport only returns declared refusals"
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
    for (const { checkpoint, value } of observations) {
      if (checkpoint !== "arrayRollback") continue;
      if (!Array.isArray(value) || value.length !== 2)
        throw new Error("Missing rollback snapshots");
      const diff = differs(
        checkpoint,
        "rejected array leaves every table unchanged",
        value[1],
        value[0]
      );
      if (diff) return diff;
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
    // Standalone writes recheck their premises after rollback. In an array,
    // rollback can undo the earlier create that satisfied the author guard.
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
          cmd.kind === "arrayBatchCreateUpdatePost" &&
          !ref.ok &&
          (ref.errorClass === "NotFoundError" ||
            ref.errorClass === "NestedWriteError")
        ) {
          const refusal = differs(
            `${label}.steps[${i}]`,
            "ambiguous array guards cannot identify an owner",
            act,
            {
              ok: false,
              errorClass: "NestedWriteAssertionError",
              errorCode: VibORMErrorCode.NESTED_WRITE_ASSERTION_FAILED,
            }
          );
          if (refusal) return refusal;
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
    const crossOutcome = differs(
      "sqlite vs postgres step outcomes",
      "dialogue === batch-only === batch-only-no-index",
      out.sqDialogue.steps.map((step) => step.ok),
      out.pgDialogue.steps.map((step) => step.ok)
    );
    if (crossOutcome) return crossOutcome;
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
      name: "rejects unexpected transport production error",
      law: "transport only returns declared refusals",
      history: { fixed: "rollback-after-missing-post" },
      corrupt: (trace) => [
        ...trace,
        {
          checkpoint: "error",
          value: {
            kind: "unexpected-error",
            name: "NestedWriteError",
            code: VibORMErrorCode.RECORD_NOT_FOUND,
            statementIndex: null,
          },
        },
      ],
    },
    {
      name: "rejects identical partial commits across every transport",
      law: "rejected array leaves every table unchanged",
      history: { fixed: "rollback-after-missing-post" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "arrayRollback" && Array.isArray(o.value)
            ? {
                ...o,
                value: [
                  o.value[0],
                  {
                    ...o.value[1],
                    authors: [...o.value[1].authors, { id: "a3" }],
                  },
                ],
              }
            : o
        ),
    },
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
  pureChunkItemCount: fc.oneof(
    { weight: 5, arbitrary: fc.integer({ min: 1, max: 45 }) },
    { weight: 1, arbitrary: fc.constant(0) }
  ),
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
      "Returned rows, delete counts, batched lookups, nested entries and final items agree across bind limits of 7, 100 and unlimited on SQLite3 and PGlite, including batch-only SQLite3 at 7. compileBindBudgetChunks partitions [0, N) contiguously within each tested budget.",
    authority:
      "docs/content/docs/internals/performance.mdx — findUnique, createMany and createManyAndReturn; ELEGANCE.md — 7. Semantics do not follow physical packaging",
    limits:
      "Partition boundaries are internal. No single oversized item is exercised. Single-item bind counts stay <= 7.",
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
// Loose Transport `unproven` & `unsaid` Certainty / Progress Oracle
// =============================================================================

// A provider error is normalized and its message is redacted. Give each
// injected failure a distinct SQLSTATE that survives that boundary.
type FaultCode = "TX001" | "TX002" | "TX003";
class TransportFault extends Error {
  readonly code: FaultCode;
  constructor(code: FaultCode) {
    super("simulated transport disconnect");
    this.code = code;
  }
}

function isTransportFault(error: unknown, code: FaultCode) {
  return (
    error instanceof QueryError &&
    error.code === VibORMErrorCode.QUERY_FAILED &&
    error.cause instanceof Error &&
    "code" in error.cause &&
    error.cause.code === code
  );
}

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
      throw new TransportFault("TX001");
    }
    return super.execute<T>(client, sqlText, params, context);
  }

  protected override async executeBatch<T>(
    client: Database.Database,
    queries: BatchQuery[]
  ): Promise<QueryResult<T>[]> {
    if (this.#failNextBatch) {
      this.#failNextBatch = false;
      throw new TransportFault("TX003");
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
        throw new TransportFault("TX002");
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
  readonly txRejected?: boolean;
  readonly txRows?: number;
  readonly looseRows?: number;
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
        txRejected: true,
        txRows: 0,
        looseRows: 0,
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
      "Injected loose transport failures reject and notify settled with may-have-committed. The unattributed batch failure also reports record series progress with mayHaveCommittedSegment set to true. A duplicate-key refusal and a transactional rollback leave settled silent.",
    authority:
      "docs/content/docs/extensions/create.mdx — Act after the commit: settled; docs/content/docs/client/errors.mdx — Retrying",
    limits:
      "The public outcome concerns durability. Exact segment metadata is exploratory. Internal markers are inferred only through visible effects. Uses FaultableLooseBatchSQLite3Driver vs FaultableTxSQLite3Driver on local SQLite3.",
  },
  owns: [
    "src/query-engine/raptor3/write/send.ts",
    "src/query-engine/raptor3/write/index.ts",
    "src/query-engine/raptor3/shared/sql-operation-context.ts",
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
        } catch (error) {
          if (!isTransportFault(error, "TX001")) {
            observe("error", observeProductionError(error));
            return;
          }
          rejected = true;
        } finally {
          looseDriver.disarm();
        }

        // Transactional multi-statement nested write rolling back at statement 2 must NOT fire settled
        let txRejected = false;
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
        } catch (error) {
          if (!isTransportFault(error, "TX002")) {
            observe("error", observeProductionError(error));
            return;
          }
          txRejected = true;
        } finally {
          txDriver.disarm();
        }

        observe("result", {
          rejected,
          looseSettledCertainties: looseCertainties,
          txRejected,
          txRows: await txBase.author.count(),
          looseRows: await looseBase.author.count(),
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
        } catch (error) {
          if (!hasErrorIdentity(error, { name: "UniqueConstraintError" })) {
            observe("error", observeProductionError(error));
            return;
          }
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
        if (!isTransportFault(err, "TX003")) {
          observe("error", observeProductionError(err));
          return;
        }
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
    } finally {
      await looseBase.$disconnect();
      await txBase.$disconnect();
    }
  },
  check: (_kind, observations, expected) => {
    const err = observations.find((o) => o.checkpoint === "error")?.value;
    if (err !== undefined) {
      const detail = isObservedProductionError(err)
        ? formatObservedProductionError(err)
        : String(err);
      return violation(
        "error",
        `loose certainty oracle threw: ${detail}`,
        "loose transport only returns expected faults"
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
      res.txRejected &&
      res.txRows === 0 &&
      res.looseRows === 0 &&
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
      name: "rejects unexpected production error on loose transport",
      law: "loose transport only returns expected faults",
      history: {
        enumerated: "loose-single-statement-error-signals-may-have-committed",
      },
      corrupt: (trace) => [
        ...trace,
        {
          checkpoint: "error",
          value: {
            kind: "unexpected-error",
            name: "QueryError",
            code: VibORMErrorCode.QUERY_FAILED,
            statementIndex: null,
          },
        },
      ],
    },
    {
      name: "rejects replay after a one-shot failure",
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
                  ...expectedLooseCertainty(
                    "loose-single-statement-error-signals-may-have-committed"
                  ),
                  looseRows: 1,
                },
              }
            : o
        ),
    },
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

type Capacity = "exact" | "overflow" | "fractional" | "zero";

const capacities: Record<Capacity, number> = {
  exact: 2,
  overflow: 1,
  fractional: 1.5,
  zero: 0,
};

class CountedSQLite extends ConfigurableSQLite3Driver {
  sends = 0;
  inserts = 0;
  protected override execute<T>(...args: Parameters<SQLite3Driver["execute"]>) {
    this.sends++;
    if (args[1].trimStart().startsWith("INSERT")) this.inserts++;
    return super.execute<T>(...args);
  }
}

// A BEFORE trigger makes the collision deterministic on every attempt.
// The provider reports the columns actually refused, even for a trigger's
// write. Its inner insert is not another VibORM dispatch.
type Refusal = "selected" | "other-table" | "other-column";
oracleProperty<Refusal, unknown>({
  id: "viborm.write.sqlite-conflict-attribution",
  law: {
    statement:
      "A standalone upsert that observed an absent key can retry once after rollback only for a conflict on that table and that selected key. A second refusal leaves no new row.",
    authority:
      "src/query-engine/raptor3/AGENTS.md — exact failed-INSERT attribution and the one-recovery allowance",
    limits:
      "SQLite3 with real uniqueness errors from a BEFORE trigger or a second unique column. Exercises SQLite's installed constraint identities. No fallback adapter, concurrent scheduling, native upsert or borrowed transaction.",
  },
  owns: [
    "src/query-engine/raptor3/write/statements.ts",
    "src/query-engine/raptor3/write/store.ts",
    "src/query-engine/raptor3/write/index.ts",
  ],
  histories: {
    enumerated: ["other-table", "other-column", "selected"],
    states: ["other-table", "other-column", "selected"],
  },
  label: (shape) => shape,
  model: (shape) => ({
    attempts: shape === "selected" ? 2 : 1,
    table: shape === "other-table" ? "tag" : "author",
    columns: [shape === "other-column" ? "email" : "id"],
    inserted: null,
  }),
  driver: async (shape, observe) => {
    const driver = new CountedSQLite({});
    const client = createClient({ schema: txSchema, driver });
    try {
      await push(client);
      if (shape === "other-table") {
        await client.tag.create({ data: { id: "taken", label: "existing" } });
        await client.$executeRaw(sql`CREATE TRIGGER foreign_conflict BEFORE INSERT ON author
          BEGIN INSERT INTO tag(id, label) VALUES ('taken', 'other'); END`);
      } else if (shape === "selected") {
        await client.$executeRaw(sql`CREATE TRIGGER selected_conflict BEFORE INSERT ON author
          WHEN NEW.name = 'candidate'
          BEGIN INSERT INTO author(id, email, name) VALUES (NEW.id, 'winner@example.org', 'winner'); END`);
      } else {
        await client.author.create({
          data: { id: "other", email: "taken@example.org", name: "existing" },
        });
      }
      driver.inserts = 0;
      try {
        await client.author.upsert({
          where: { id: "new" },
          create: { id: "new", name: "candidate", email: "taken@example.org" },
          update: {},
        });
        observe("conflict", "unexpected success");
      } catch (error) {
        if (
          !(
            error instanceof UniqueConstraintError &&
            error.code === VibORMErrorCode.UNIQUE_CONSTRAINT
          )
        ) {
          observe("conflict", observeProductionError(error));
          return;
        }
        observe("conflict", {
          attempts: driver.inserts,
          table: error.meta.table,
          columns: error.meta.columns,
          inserted: await client.author.findUnique({ where: { id: "new" } }),
        });
      }
    } finally {
      await client.$disconnect();
    }
  },
  check: (_, trace, expected) => {
    const actual = trace[0]?.value;
    if (isObservedProductionError(actual)) {
      return violation(
        "conflict",
        formatObservedProductionError(actual),
        "only the selected key retries"
      );
    }
    return (
      differs("conflict", "only the selected key retries", actual, expected) ??
      pass
    );
  },
  reached: (shape, trace, expected) =>
    isObservedProductionError(trace[0]?.value) ||
    differs(
      "conflict",
      "only the selected key retries",
      trace[0]?.value,
      expected
    )
      ? []
      : [shape],
  calibrations: [
    {
      name: "retries a collision on another table",
      law: "only the selected key retries",
      history: { enumerated: "other-table" },
      corrupt: (trace) =>
        trace.map((o) => ({
          ...o,
          value: { attempts: 2, table: "tag", columns: ["id"], inserted: null },
        })),
    },
    {
      name: "rejects unexpected production error on conflict",
      law: "only the selected key retries",
      history: { enumerated: "selected" },
      corrupt: (trace) =>
        trace.map((o) => ({
          ...o,
          value: {
            kind: "unexpected-error",
            name: "TypeError",
            code: null,
            statementIndex: null,
          },
        })),
    },
  ],
});

const seriesNode = s.model({
  id: s.int().id().increment(),
  code: s.string().unique(),
  parentId: s.int().nullable(),
  parent: s
    .toOne(() => seriesNode)
    .name("line")
    .fields("parentId")
    .references("id"),
  children: s.toMany(() => seriesNode).name("line"),
});
type SeriesCase = "independent" | "dependent" | "split";

oracleProperty<SeriesCase, unknown>({
  id: "viborm.write.generated-series-keys",
  law: {
    statement:
      "A later createMany member can connect to an earlier member by its unique code. The returned subset preserves input order and the stored link uses that member's generated primary key even when both inserts fit in one statement.",
    authority:
      "docs/content/docs/client/(create)/create-many.mdx — relation-bearing rows and scalar select",
    limits:
      "A two-row recursive SQLite3 insertion with one generated key per row. The dependent pair runs in an atomic array batch. Interactive controls have four binds for both independent rows or three for a forced split.",
  },
  owns: [
    "src/query-engine/raptor3/write/store.ts",
    "src/query-engine/raptor3/write/verbs.ts",
  ],
  histories: {
    enumerated: ["dependent", "independent", "split"],
    states: ["dependent", "independent", "split"],
  },
  label: (shape) => shape,
  model: (shape) => ({
    returned: [{ code: "z" }, { code: "a" }],
    links: [
      { code: "z", parentId: 1 },
      { code: "a", parentId: shape === "independent" ? 1 : 2 },
    ],
  }),
  driver: async (shape, observe) => {
    const driver =
      shape === "dependent"
        ? new BatchOnlySQLite3Driver({})
        : new ConfigurableSQLite3Driver({
            maxBindParametersPerStatement: shape === "split" ? 3 : 4,
          });
    const client = createClient({ schema: { seriesNode }, driver });
    try {
      await push(client);
      await client.seriesNode.create({ data: { code: "root" } });
      const create = client.seriesNode.createMany({
        data: [
          { code: "z", parentId: 1 },
          {
            code: "a",
            parent: {
              connect: { code: shape === "independent" ? "root" : "z" },
            },
          },
        ],
        select: { code: true },
      });
      // The generated key can be carried between the two statements of
      // an atomic SQLite batch. Losing that plan is a typed array refusal.
      const executed = await runObserved(() =>
        shape === "dependent"
          ? client.$transaction([create]).then(([rows]) => rows)
          : create
      );
      let returned: unknown;
      if (executed.ok) {
        returned = executed.value;
      } else if (
        shape === "dependent" &&
        executed.raw instanceof TransactionError &&
        executed.raw.code === VibORMErrorCode.TRANSACTION_FAILED &&
        executed.raw.meta.method === "$transaction([...])" &&
        executed.raw.message.includes(
          "cannot batch atomically without transactions"
        )
      ) {
        returned = "unbatchable";
      } else {
        observe("series", executed.error);
        return;
      }
      const links = await client.seriesNode.findMany({
        where: { id: { gt: 1 } },
        orderBy: { id: "asc" },
        select: { code: true, parentId: true },
      });
      observe("series", { returned, links });
    } finally {
      await client.$disconnect();
    }
  },
  check: (_, trace, expected) => {
    const actual = trace[0]?.value;
    if (isObservedProductionError(actual)) {
      return violation(
        "series",
        formatObservedProductionError(actual),
        "generated keys feed later members"
      );
    }
    return (
      differs(
        "series",
        "generated keys feed later members",
        actual,
        expected
      ) ?? pass
    );
  },
  reached: (shape, trace, expected) =>
    isObservedProductionError(trace[0]?.value) ||
    differs(
      "series",
      "generated keys feed later members",
      trace[0]?.value,
      expected
    )
      ? []
      : [shape],
  calibrations: [
    {
      name: "reuses the root id in the second row",
      law: "generated keys feed later members",
      history: { enumerated: "dependent" },
      corrupt: (trace) =>
        trace.map((o) => ({
          ...o,
          value: {
            returned: [{ code: "z" }, { code: "a" }],
            links: [
              { code: "z", parentId: 1 },
              { code: "a", parentId: 1 },
            ],
          },
        })),
    },
    {
      name: "rejects unexpected production error during series createMany",
      law: "generated keys feed later members",
      history: { enumerated: "split" },
      corrupt: (trace) =>
        trace.map((o) => ({
          ...o,
          value: {
            kind: "unexpected-error",
            name: "QueryError",
            code: VibORMErrorCode.QUERY_FAILED,
            statementIndex: null,
          },
        })),
    },
  ],
});

oracleProperty<Capacity, unknown>({
  id: "viborm.write.statement-capacity",
  law: {
    statement:
      "Only a positive integer declares a bind limit. Two distinct values fit a two-slot statement. One slot refuses it before provider execution, with no row inserted.",
    authority:
      "docs/content/docs/internals/drivers.mdx — maxBindParametersPerStatement requires splitting or refusing an oversized statement before dispatch. Invalid limits are probed against the normalization contract in src/drivers/bind-parameter-capacity.ts.",
    limits:
      "Typed SQLite3 statement with two distinct binds. Placeholder reuse and multi-row splitting are independent.",
  },
  owns: [
    "src/drivers/bind-parameter-capacity.ts",
    "src/drivers/driver-instrumentation.ts",
  ],
  histories: {
    enumerated: ["exact", "overflow", "fractional", "zero"],
    states: ["overflowBeforeSend", "nonIntegerIgnored"],
  },
  reached: (kind, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint === "insert")?.value;
    if (differs("insert", "statement capacity", actual, expected)) return [];
    if (kind === "overflow") return ["overflowBeforeSend"];
    if (kind === "fractional") return ["nonIntegerIgnored"];
    return [];
  },
  label: (kind) => kind,
  model: (kind) =>
    kind === "overflow"
      ? { refused: true, sends: 0, rows: [] }
      : { refused: false, sends: 1, rows: [{ id: "a", label: "b" }] },
  driver: async (kind, observe) => {
    const driver = new CountedSQLite({
      maxBindParametersPerStatement: capacities[kind],
    });
    try {
      await driver._executeRaw(
        "CREATE TABLE entry (id TEXT PRIMARY KEY, label TEXT)"
      );
      let refused = false;
      try {
        await driver._execute(sql`INSERT INTO entry VALUES (${"a"}, ${"b"})`);
      } catch (error) {
        if (
          !(
            error instanceof UnsupportedOperationError &&
            error.code === VibORMErrorCode.UNSUPPORTED_OPERATION &&
            error.message.includes("statement needs 2 bind params")
          )
        ) {
          observe("insert", observeProductionError(error));
          return;
        }
        refused = true;
      }
      const { rows } = await driver._executeRaw("SELECT id, label FROM entry");
      observe("insert", { refused, sends: driver.sends, rows });
    } finally {
      await driver.disconnect();
    }
  },
  check: (_kind, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint === "insert")?.value;
    if (isObservedProductionError(actual)) {
      return violation(
        "insert",
        formatObservedProductionError(actual),
        "statement capacity"
      );
    }
    return differs("insert", "statement capacity", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "refusal after a provider send is too late",
      law: "statement capacity",
      history: { enumerated: "overflow" },
      corrupt: (trace) =>
        trace.map((o) => ({
          ...o,
          value: { refused: true, sends: 1, rows: [] },
        })),
    },
    {
      name: "rejects unexpected production error on statement capacity check",
      law: "statement capacity",
      history: { enumerated: "exact" },
      corrupt: (trace) =>
        trace.map((o) => ({
          ...o,
          value: {
            kind: "unexpected-error",
            name: "QueryError",
            code: VibORMErrorCode.QUERY_FAILED,
            statementIndex: null,
          },
        })),
    },
  ],
});

type BatchOrder = "typed first" | "verbatim first";

function expectedBatch(order: BatchOrder) {
  const typed = [{ label: "rewritten" }];
  const verbatim = [{ label: "literal" }];
  const model = [{ id: "i", label: "original", score: 7 }];
  return {
    rewrites: ["$queryRaw", "findMany"],
    rawSlots:
      order === "typed first" ? [false, true, false] : [true, false, false],
    copiedRawSlots: [false, false, false],
    results:
      order === "typed first"
        ? [typed, verbatim, model]
        : [verbatim, typed, model],
  };
}

oracleProperty<BatchOrder, unknown>({
  id: "viborm.write.batch-provenance",
  law: {
    statement:
      "A native batch rewrites safe SQL and the model read once each, leaves verbatim SQL alone and returns each result in the corresponding slot. Only the original verbatim member carries raw execution authority. Object spread cannot transfer it.",
    authority:
      "AGENTS.md rules 5 and 6, prepared statement provenance and logical statement rewrites",
    limits:
      "SQLite3 batch-only fixture, two raw reads and one model collection. No network retries.",
  },
  owns: [
    "src/drivers/prepared-statement-provenance.ts",
    "src/drivers/driver-batch-query-kind.ts",
    "src/query-engine/raptor3/shared/sql-operation-context.ts",
  ],
  histories: {
    enumerated: ["typed first", "verbatim first"],
    states: ["typedAfterVerbatim"],
  },
  reached: (kind, trace, expected) =>
    kind === "verbatim first" &&
    trace.some(
      (o) =>
        o.checkpoint === "batch" &&
        !differs("batch", "typed batch provenance", o.value, expected)
    )
      ? ["typedAfterVerbatim"]
      : [],
  label: (kind) => kind,
  model: expectedBatch,
  driver: async (order, observe) => {
    const rawSlots: boolean[] = [];
    const copiedRawSlots: boolean[] = [];
    class ObservedBatch extends BatchOnlySQLite3Driver {
      protected override executeBatch<T>(
        client: Database.Database,
        queries: BatchQuery[]
      ) {
        for (const query of queries) {
          rawSlots.push(isVerbatimBatchQuery(query));
          copiedRawSlots.push(isVerbatimBatchQuery({ ...query }));
        }
        return super.executeBatch<T>(client, queries);
      }
    }
    const driver = new ObservedBatch({});
    const rewrites: (string | undefined)[] = [];
    const client = createClient({ schema: budgetSchema, driver }).$extends(
      extension(
        "track-typed-members",
        unit(
          (u, next) => {
            rewrites.push(u.operation);
            return u.operation === "$queryRaw"
              ? next(sql`SELECT ${"rewritten"} AS label`)
              : next();
          },
          ["statement"],
          { rewrites: true }
        )
      )
    );
    try {
      await driver._executeRaw(
        'CREATE TABLE "chunkItem" (id TEXT PRIMARY KEY, label TEXT, score INTEGER)'
      );
      await driver._executeRaw(
        "INSERT INTO chunkItem VALUES ('i', 'original', 7)"
      );
      const typed = client.$queryRaw(sql`SELECT ${"original"} AS label`);
      const verbatim = client.$queryRawUnsafe("SELECT 'literal' AS label");
      const model = client.chunkItem.findMany();
      const results =
        order === "typed first"
          ? await client.$transaction([typed, verbatim, model])
          : await client.$transaction([verbatim, typed, model]);
      observe("batch", { rewrites, results, rawSlots, copiedRawSlots });
    } finally {
      await driver.disconnect();
    }
  },
  check: (_kind, trace, expected) =>
    differs(
      "batch",
      "typed batch provenance",
      trace.find((o) => o.checkpoint === "batch")?.value,
      expected
    ) ?? pass,
  calibrations: [
    {
      name: "a copied typed statement must still be rewritten",
      law: "typed batch provenance",
      history: { enumerated: "typed first" },
      corrupt: (trace) =>
        trace.map((o) => ({
          ...o,
          value: { ...expectedBatch("typed first"), rewrites: ["findMany"] },
        })),
    },
  ],
});

// =============================================================================
// Property 8: Transport Send Contracts (Attribution, Unit Failures, Atomicity,
// Batch Segment Certainty, and Savepoint Retry Attempt)
// =============================================================================

type SendContractCase =
  | "statement-attribution-dialogue-and-batch"
  | "begin-refused-and-rollback-failure"
  | "non-atomic-driver-refuses-multi-and-multi-round"
  | "batch-failure-certainty-and-ordered-segments"
  | "dialogue-attempt-retry-standalone-and-in-tx";

const SEND_CONTRACT_CASES: readonly SendContractCase[] = [
  "statement-attribution-dialogue-and-batch",
  "begin-refused-and-rollback-failure",
  "non-atomic-driver-refuses-multi-and-multi-round",
  "batch-failure-certainty-and-ordered-segments",
  "dialogue-attempt-retry-standalone-and-in-tx",
];

function expectedSendContract(kind: SendContractCase): unknown {
  switch (kind) {
    case "statement-attribution-dialogue-and-batch":
      return {
        dialogueModels: ["author", "post", "tag"],
        batchSingleModels: ["author"],
        batchNestedModels: ["author", "post", "tag"],
        batchEntriesWellFormed: true,
      };
    case "begin-refused-and-rollback-failure":
      return {
        beginOutcome: "QueryError",
        beginRows: 0,
        beginSettled: 0,
        rollbackOutcome: "TransactionError",
        rollbackRows: 0,
        rollbackSettled: 0,
      };
    case "non-atomic-driver-refuses-multi-and-multi-round":
      return {
        singleOk: true,
        singleSends: 1,
        multiError: "TransactionError",
        multiSends: 0,
        multiRoundError: "TransactionError",
        multiRoundSends: 0,
        authorCount: 1,
      };
    case "batch-failure-certainty-and-ordered-segments":
      return {
        singleProgress: false,
        singleMayHaveCommittedSegment: false,
        singleSettled: ["may-have-committed"],
        orderedProgress: false,
        orderedMayHaveCommittedSegment: false,
        indexedProgress: false,
        indexedMayHaveCommittedSegment: false,
      };
    case "dialogue-attempt-retry-standalone-and-in-tx":
      return {
        standaloneTagIds: ["t1", "t2"],
        inTxGuardPresent: true,
        inTxTagIds: ["t1", "t2", "t3"],
      };
    default: {
      const _never: never = kind;
      throw new Error(String(_never));
    }
  }
}

class AttributionDialogueSQLite extends SQLite3Driver {
  readonly models: (string | undefined)[] = [];

  protected override async execute<T = Record<string, unknown>>(
    client: Database.Database,
    sqlText: string,
    params: unknown[],
    context?: Parameters<SQLite3Driver["execute"]>[3]
  ): Promise<QueryResult<T>> {
    this.models.push(context?.model);
    return super.execute<T>(client, sqlText, params, context);
  }
}

class AttributionBatchSQLite extends BatchOnlySQLite3Driver {
  readonly singleModels: (string | undefined)[] = [];
  readonly batchModels: (string | undefined)[] = [];
  batchEntriesWellFormed = true;

  override async _execute<T = Record<string, unknown>>(
    ...args: Parameters<SQLite3Driver["_execute"]>
  ): Promise<QueryResult<T>> {
    this.singleModels.push(args[1]?.model);
    return (await super._execute(...args)) as QueryResult<T>;
  }

  override async _executeBatch<T = Record<string, unknown>>(
    ...args: Parameters<SQLite3Driver["_executeBatch"]>
  ): Promise<QueryResult<T>[]> {
    for (const q of args[0]) {
      this.batchModels.push(q.context?.model);
      if (
        typeof q.sql !== "string" ||
        q.sql.length === 0 ||
        !Array.isArray(q.params)
      ) {
        this.batchEntriesWellFormed = false;
      }
    }
    return (await super._executeBatch(...args)) as QueryResult<T>[];
  }
}

class BeginRefusingSQLite extends SQLite3Driver {
  refuseBegin = false;

  override withTransaction<T>(
    ...args: Parameters<SQLite3Driver["withTransaction"]>
  ): Promise<T> {
    if (this.refuseBegin) {
      return Promise.reject(new QueryError("begin-refused"));
    }
    return super.withTransaction(...args) as Promise<T>;
  }
}

class RollbackFailingSQLite extends SQLite3Driver {
  failRollback = false;

  override async withTransaction<T>(
    ...args: Parameters<SQLite3Driver["withTransaction"]>
  ): Promise<T> {
    if (!this.failRollback) {
      return (await super.withTransaction(...args)) as T;
    }
    try {
      return (await super.withTransaction(...args)) as T;
    } catch {
      throw new TransactionError("rollback-failed");
    }
  }
}

class NonAtomicSQLite extends SQLite3Driver {
  override readonly supportsTransactions = false;
  override readonly supportsBatch = false;
  sends = 0;

  override async _execute<T = Record<string, unknown>>(
    ...args: Parameters<SQLite3Driver["_execute"]>
  ): Promise<QueryResult<T>> {
    this.sends++;
    return (await super._execute(...args)) as QueryResult<T>;
  }
}

class FaultableSegmentBatchSQLite extends BatchOnlySQLite3Driver {
  override readonly supportsOrderedCommittedSegments: boolean;
  failNextMode: "none" | "single" | "indexed-batch" | "ordered-batch" = "none";

  constructor(supportsOrdered: boolean) {
    super({});
    this.supportsOrderedCommittedSegments = supportsOrdered;
  }

  override async _execute<T = Record<string, unknown>>(
    ...args: Parameters<SQLite3Driver["_execute"]>
  ): Promise<QueryResult<T>> {
    if (this.failNextMode === "single") {
      this.failNextMode = "none";
      throw new QueryError("single-fault");
    }
    return (await super._execute(...args)) as QueryResult<T>;
  }

  override async _executeBatch<T = Record<string, unknown>>(
    ...args: Parameters<SQLite3Driver["_executeBatch"]>
  ): Promise<QueryResult<T>[]> {
    if (this.failNextMode === "indexed-batch") {
      this.failNextMode = "none";
      throw new QueryError("indexed-batch-fault", {
        meta: { statementIndex: 1 },
      });
    }
    if (this.failNextMode === "ordered-batch") {
      this.failNextMode = "none";
      throw new QueryError("ordered-batch-fault");
    }
    return (await super._executeBatch(...args)) as QueryResult<T>[];
  }
}

oracleProperty<SendContractCase, unknown>({
  id: "viborm.write.transport-send-contracts",
  law: {
    statement:
      "Write transport attributes every dialogue and batch statement to its target model with well-formed prepared entries, surfaces BEGIN and ROLLBACK failures promptly without hanging, enforces atomicity before dispatch on non-atomic drivers, attaches ambiguous batch segment progress only to unindexed multi-statement failures without ordered segments, and skips duplicate nested junction rows via attempt both standalone and inside an outer transaction.",
    authority:
      "src/query-engine/raptor3/AGENTS.md — statement attribution, failure certainty, atomicity refusal, and savepoint retry.",
    limits:
      "SQLite3 controlled drivers without Docker. SurrealDB-only `operation.together` batch-in-dialogue grouping and internal memo/equivalent guards are outside this suite.",
  },
  owns: ["src/query-engine/raptor3/write/send.ts"],
  histories: {
    enumerated: SEND_CONTRACT_CASES,
    states: [
      "statementAttributionDialogueAndBatch",
      "beginRefusedAndRollbackFailure",
      "nonAtomicRefusesMultiAndMultiRound",
      "batchSegmentCertaintyBoundaries",
      "dialogueAttemptRetryStandaloneAndInTx",
    ],
  },
  label: (kind) => kind,
  model: expectedSendContract,
  driver: async (kind, observe) => {
    if (kind === "statement-attribution-dialogue-and-batch") {
      const dlgDriver = new AttributionDialogueSQLite({});
      const batDriver = new AttributionBatchSQLite({});
      const dlgClient = createClient({ schema: txSchema, driver: dlgDriver });
      const batClient = createClient({ schema: txSchema, driver: batDriver });
      try {
        await push(dlgClient);
        await push(batClient);
        await dlgClient.tag.create({ data: { id: "t1", label: "tag-1" } });
        await batClient.tag.create({ data: { id: "t1", label: "tag-1" } });

        dlgDriver.models.length = 0;
        const dlgWrite = await runObserved(() =>
          dlgClient.author.create({
            data: {
              id: "a1",
              email: "a1@ex.test",
              name: "Alice",
              posts: { create: [{ id: "p1", title: "Hello" }] },
              tags: { connect: [{ id: "t1" }] },
            },
          })
        );
        if (!dlgWrite.ok) {
          observe("result", dlgWrite.error);
          return;
        }

        batDriver.singleModels.length = 0;
        const batSingle = await runObserved(() =>
          batClient.author.create({
            data: { id: "a0", email: "a0@ex.test", name: "Zero" },
          })
        );
        if (!batSingle.ok) {
          observe("result", batSingle.error);
          return;
        }

        batDriver.batchModels.length = 0;
        const batNested = await runObserved(() =>
          batClient.author.create({
            data: {
              id: "a1",
              email: "a1@ex.test",
              name: "Alice",
              posts: { create: [{ id: "p1", title: "Hello" }] },
              tags: { connect: [{ id: "t1" }] },
            },
          })
        );
        if (!batNested.ok) {
          observe("result", batNested.error);
          return;
        }

        observe("result", {
          dialogueModels: [...new Set(dlgDriver.models)].sort(),
          batchSingleModels: [...new Set(batDriver.singleModels)].sort(),
          batchNestedModels: [...new Set(batDriver.batchModels)].sort(),
          batchEntriesWellFormed: batDriver.batchEntriesWellFormed,
        });
      } finally {
        await dlgClient.$disconnect();
        await batClient.$disconnect();
      }
      return;
    }

    if (kind === "begin-refused-and-rollback-failure") {
      const beginDriver = new BeginRefusingSQLite({});
      const rollbackDriver = new RollbackFailingSQLite({});
      const beginSettled: string[] = [];
      const rollbackSettled: string[] = [];
      const watchExt = (bucket: string[]) =>
        extension(
          "send-unit-watch",
          call((c) => {
            watch(c, { wants: () => true, rows: () => undefined });
            settled(c, ({ certainty }) => {
              bucket.push(certainty);
            });
          }, target(writes))
        );
      const beginBase = createClient({
        schema: txSchema,
        driver: beginDriver,
      });
      const rollbackBase = createClient({
        schema: txSchema,
        driver: rollbackDriver,
      });
      try {
        await push(beginBase);
        await push(rollbackBase);
        await rollbackBase.post.create({
          data: {
            id: "p-dup",
            title: "existing",
            author: {
              create: { id: "a0", email: "a0@ex.test", name: "Existing" },
            },
          },
        });
        const beginClient = beginBase.$extends(watchExt(beginSettled));
        const rollbackClient = rollbackBase.$extends(watchExt(rollbackSettled));

        beginDriver.refuseBegin = true;
        let beginOutcome = "accepted";
        const beginAttempt = beginClient.author
          .create({
            data: {
              id: "a1",
              email: "a1@ex.test",
              name: "Alice",
              posts: { create: [{ id: "p1", title: "First" }] },
            },
          })
          .then(
            () => "accepted",
            (err: unknown) => observeProductionError(err).name
          );
        const timer = new Promise<string>((resolve) =>
          setTimeout(() => resolve("hung"), 500)
        );
        beginOutcome = await Promise.race([beginAttempt, timer]);
        beginDriver.refuseBegin = false;

        rollbackDriver.failRollback = true;
        const rbRes = await runObserved(() =>
          rollbackClient.author.create({
            data: {
              id: "a1",
              email: "a1@ex.test",
              name: "Alice",
              posts: { create: [{ id: "p-dup", title: "Dup" }] },
            },
          })
        );
        rollbackDriver.failRollback = false;
        const rollbackOutcome = rbRes.ok ? "accepted" : rbRes.error.name;

        observe("result", {
          beginOutcome,
          beginRows: await beginBase.author.count(),
          beginSettled: beginSettled.length,
          rollbackOutcome,
          rollbackRows: await rollbackBase.author.count({
            where: { id: "a1" },
          }),
          rollbackSettled: rollbackSettled.length,
        });
      } finally {
        await beginBase.$disconnect();
        await rollbackBase.$disconnect();
      }
      return;
    }

    if (kind === "non-atomic-driver-refuses-multi-and-multi-round") {
      const driver = new NonAtomicSQLite({});
      const client = createClient({ schema: txSchema, driver });
      try {
        await push(client);
        driver.sends = 0;
        const single = await runObserved(() =>
          client.author.create({
            data: { id: "a1", email: "a1@ex.test", name: "Alice" },
          })
        );
        if (!single.ok) {
          observe("result", single.error);
          return;
        }
        const singleSends = driver.sends;

        driver.sends = 0;
        const multi = await runObserved(() =>
          client.author.create({
            data: {
              id: "a2",
              email: "a2@ex.test",
              name: "Bob",
              posts: { create: [{ id: "p2", title: "Post2" }] },
            },
          })
        );
        const multiSends = driver.sends;

        driver.sends = 0;
        const multiRound = await runObserved(() =>
          client.author.upsert({
            where: { id: "a1" },
            create: {
              id: "a1",
              email: "a1@ex.test",
              name: "Alice",
              posts: { create: [{ id: "p-mr", title: "MR" }] },
            },
            update: { name: "Alice2" },
          })
        );
        const multiRoundSends = driver.sends;

        observe("result", {
          singleOk: single.ok,
          singleSends,
          multiError: multi.ok ? "accepted" : multi.error.name,
          multiSends,
          multiRoundError: multiRound.ok ? "accepted" : multiRound.error.name,
          multiRoundSends,
          authorCount: await client.author.count(),
        });
      } finally {
        await client.$disconnect();
      }
      return;
    }

    if (kind === "batch-failure-certainty-and-ordered-segments") {
      const plainDriver = new FaultableSegmentBatchSQLite(false);
      const orderedDriver = new FaultableSegmentBatchSQLite(true);
      const singleSettled: string[] = [];
      const watchExt = extension(
        "segment-watch",
        call((c) => {
          watch(c, { wants: () => true, rows: () => undefined });
          settled(c, ({ certainty }) => {
            singleSettled.push(certainty);
          });
        }, target(writes))
      );
      const plainBase = createClient({
        schema: txSchema,
        driver: plainDriver,
      });
      const orderedBase = createClient({
        schema: txSchema,
        driver: orderedDriver,
      });
      try {
        await push(plainBase);
        await push(orderedBase);
        const plainClient = plainBase.$extends(watchExt);

        const readSegment = (err: unknown) => {
          const progress =
            err instanceof VibORMError
              ? (err.meta?.recordSeriesProgress as
                  | { mayHaveCommittedSegment?: boolean }
                  | undefined)
              : undefined;
          return {
            has: hasCommittedRecordSeriesProgress(err),
            may: progress?.mayHaveCommittedSegment === true,
          };
        };

        plainDriver.failNextMode = "single";
        const singleRes = await runObserved(() =>
          plainClient.author.create({
            data: { id: "a1", email: "a1@ex.test", name: "Alice" },
          })
        );
        if (singleRes.ok) {
          observe("result", "single unexpectedly succeeded");
          return;
        }
        const singleSeg = readSegment(singleRes.raw);

        orderedDriver.failNextMode = "ordered-batch";
        const orderedRes = await runObserved(() =>
          orderedBase.author.create({
            data: {
              id: "a1",
              email: "a1@ex.test",
              name: "Alice",
              posts: { create: [{ id: "p1", title: "P1" }] },
            },
          })
        );
        if (orderedRes.ok) {
          observe("result", "ordered unexpectedly succeeded");
          return;
        }
        const orderedSeg = readSegment(orderedRes.raw);

        plainDriver.failNextMode = "indexed-batch";
        const indexedRes = await runObserved(() =>
          plainBase.author.create({
            data: {
              id: "a2",
              email: "a2@ex.test",
              name: "Bob",
              posts: { create: [{ id: "p2", title: "P2" }] },
            },
          })
        );
        if (indexedRes.ok) {
          observe("result", "indexed unexpectedly succeeded");
          return;
        }
        const indexedSeg = readSegment(indexedRes.raw);

        observe("result", {
          singleProgress: singleSeg.has,
          singleMayHaveCommittedSegment: singleSeg.may,
          singleSettled,
          orderedProgress: orderedSeg.has,
          orderedMayHaveCommittedSegment: orderedSeg.may,
          indexedProgress: indexedSeg.has,
          indexedMayHaveCommittedSegment: indexedSeg.may,
        });
      } finally {
        await plainBase.$disconnect();
        await orderedBase.$disconnect();
      }
      return;
    }

    // dialogue-attempt-retry-standalone-and-in-tx
    const driver = new SQLite3Driver();
    const client = createClient({ schema: txSchema, driver });
    try {
      await push(client);
      await client.author.create({
        data: {
          id: "u1",
          email: "u1@ex.test",
          name: "AttemptOwner",
          tags: { create: [{ id: "t1", label: "existing" }] },
        },
      });

      // M2M nested createMany with skipDuplicates runs each row via `transport.attempt`:
      // standalone uses `open ? (await enter()).withTransaction(...)`, while inside
      // an outer `$transaction` it uses `rollback!(within, ...)`.
      const standalone = await runObserved(() =>
        client.author.update({
          where: { id: "u1" },
          data: {
            tags: {
              createMany: {
                data: [
                  { id: "t1", label: "dup-ignored" },
                  { id: "t2", label: "fresh-standalone" },
                ],
                skipDuplicates: true,
              },
            },
          },
          select: {
            tags: { select: { id: true }, orderBy: { id: "asc" } },
          },
        })
      );
      if (!standalone.ok) {
        observe("result", standalone.error);
        return;
      }

      const inTx = await runObserved(() =>
        client.$transaction(async (tx) => {
          await tx.author.create({
            data: { id: "tx-keep", email: "keep@ex.test", name: "Kept" },
          });
          return tx.author.update({
            where: { id: "u1" },
            data: {
              tags: {
                createMany: {
                  data: [
                    { id: "t2", label: "dup-in-tx" },
                    { id: "t3", label: "fresh-in-tx" },
                  ],
                  skipDuplicates: true,
                },
              },
            },
            select: {
              tags: { select: { id: true }, orderBy: { id: "asc" } },
            },
          });
        })
      );
      if (!inTx.ok) {
        observe("result", inTx.error);
        return;
      }

      const keptAuthor = await client.author.findUnique({
        where: { id: "tx-keep" },
      });
      observe("result", {
        standaloneTagIds: standalone.value.tags.map((t) => t.id),
        inTxGuardPresent: keptAuthor !== null,
        inTxTagIds: inTx.value.tags.map((t) => t.id),
      });
    } finally {
      await client.$disconnect();
    }
  },
  check: (_kind, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint === "result")?.value;
    if (isObservedProductionError(actual)) {
      return violation(
        "result",
        formatObservedProductionError(actual),
        "send transport contract"
      );
    }
    return (
      differs("result", "send transport contract", actual, expected) ?? pass
    );
  },
  reached: (kind, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint === "result")?.value;
    if (
      isObservedProductionError(actual) ||
      differs("result", "send transport contract", actual, expected)
    )
      return [];
    switch (kind) {
      case "statement-attribution-dialogue-and-batch":
        return ["statementAttributionDialogueAndBatch"];
      case "begin-refused-and-rollback-failure":
        return ["beginRefusedAndRollbackFailure"];
      case "non-atomic-driver-refuses-multi-and-multi-round":
        return ["nonAtomicRefusesMultiAndMultiRound"];
      case "batch-failure-certainty-and-ordered-segments":
        return ["batchSegmentCertaintyBoundaries"];
      case "dialogue-attempt-retry-standalone-and-in-tx":
        return ["dialogueAttemptRetryStandaloneAndInTx"];
      default:
        return [];
    }
  },
  calibrations: [
    {
      name: "rejects missing model attribution on nested statement",
      law: "send transport contract",
      history: { enumerated: "statement-attribution-dialogue-and-batch" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "result"
            ? {
                ...o,
                value: {
                  ...(expectedSendContract(
                    "statement-attribution-dialogue-and-batch"
                  ) as Record<string, unknown>),
                  batchNestedModels: ["author"],
                },
              }
            : o
        ),
    },
    {
      name: "rejects hung BEGIN refusal",
      law: "send transport contract",
      history: { enumerated: "begin-refused-and-rollback-failure" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "result"
            ? {
                ...o,
                value: {
                  ...(expectedSendContract(
                    "begin-refused-and-rollback-failure"
                  ) as Record<string, unknown>),
                  beginOutcome: "hung",
                },
              }
            : o
        ),
    },
    {
      name: "rejects unexpected production error on send contract",
      law: "send transport contract",
      history: { enumerated: "dialogue-attempt-retry-standalone-and-in-tx" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "result"
            ? {
                ...o,
                value: {
                  kind: "unexpected-error",
                  name: "QueryError",
                  code: VibORMErrorCode.QUERY_FAILED,
                  statementIndex: null,
                },
              }
            : o
        ),
    },
  ],
});
