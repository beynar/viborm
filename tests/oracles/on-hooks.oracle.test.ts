import {
  createClient,
  type VibORMClient,
  type VibORMConfig,
} from "@client/client";
import { PGliteDriver } from "@drivers/pglite";
import { SQLite3Driver } from "@drivers/sqlite3";
import { ClientInitializationError, QueryError } from "@errors";
import { extension } from "@extensions/extension";
import { unit } from "@extensions/unit";
import { text } from "@extensions/unit-words";
import { pushV1 as push } from "@migrations/push-v1";
import { s } from "@schema";
import { MemoryCache } from "@src/cache/drivers/memory";
import { cache } from "@src/cache/exports";
import { Decimal } from "@src/index";
import { type OnEvent, on } from "@src/on";
import { isKey, ordering, orderingKey } from "@src/ordering";
import { softDelete } from "@src/soft-delete";
import {
  differs,
  oracleProperty,
  pass,
  scheduleFrom,
  violation,
} from "@tanstack/oracles";
import { BatchOnlyPGliteDriver } from "@tests/fixtures/drivers/pglite";
import {
  drainScheduled,
  GatingSQLiteDriver,
} from "@tests/fixtures/gating-sqlite-driver";
import {
  CONSTRUCTED_NESTED_TX_TREES,
  execNestedTxSteps,
  FIXED_NESTED_TX_TREES,
  modelNestedTxTree,
  type NestedTxHistory,
  type NestedTxState,
  nestedTxHistoryArb,
  observeNestedTx,
} from "@tests/fixtures/nested-tx-tree";
import {
  formatObservedProductionError,
  isObservedProductionError,
  runObserved,
} from "@tests/fixtures/oracle-error-observation";
import { openTestPGlite } from "@tests/fixtures/pglite-lifecycle";
import fc from "fast-check";
import { afterAll, beforeAll } from "vitest";

/**
 * Oracle Suite — Official `viborm/on` After-Commit Write Hooks.
 *
 * Covers:
 * 1. Arbitrary nested `$transaction` trees (reusing `tests/fixtures/nested-tx-tree.ts`)
 *    verifying `on()` fires strictly after durable root commit with exact rows
 *    and fires zero times on root rollback or inner savepoint rollback across
 *    live SQLite3 and PGlite (1 shared PGlite instance).
 * 2. All write operations (`create`, `createMany`, `update`, `updateMany`,
 *    `upsert` create/update arms, `delete`, `deleteMany`, soft-delete `delete`
 *    -> `update`), unhooked write skipping, transitive & polymorphic/junction
 *    nested writes + `written` group merging, `detached()` copy isolation across
 *    `Date`/`Uint8Array`/`Buffer`/arrays/JSON/`Decimal` and multiple `on()`
 *    extensions, error containment (`onError`, non-`Error` throw, fallback
 *    `console.error`, throwing `onError`), `cache` composition (fresh read in
 *    hook), and config refusals.
 */

const ledgerModel = s.model({
  id: s.string().id(),
  amount: s.int(),
});

const authorModel = s.model({
  id: s.string().id(),
  name: s.string(),
  at: s.dateTime().nullable(),
  raw: s.blob().nullable(),
  meta: s.json().nullable(),
  price: s.decimal({ precision: 10, scale: 2 }).nullable(),
  posts: s.toMany(() => postModel),
});

const postModel = s.model({
  id: s.string().id(),
  title: s.string(),
  authorId: s.string(),
  deletedAt: s.dateTime().nullable(),
  author: s
    .toOne(() => authorModel)
    .fields("authorId")
    .references("id"),
  tags: s.toMany(() => tagModel).through(() => postTagModel),
});

const tagModel = s.model({
  id: s.string().id(),
  label: s.string(),
  posts: s.toMany(() => postModel),
});

const postTagModel = s
  .model({
    postId: s.string(),
    tagId: s.string(),
    post: s
      .toOne(() => postModel)
      .fields("postId")
      .references("id"),
    tag: s
      .toOne(() => tagModel)
      .fields("tagId")
      .references("id"),
  })
  .id(["postId", "tagId"]);

const noteModel = s.model({
  id: s.string().id(),
  body: s.string(),
  subject: s.toOne({ author: () => authorModel, post: () => postModel }),
});

const unhookedModel = s.model({
  id: s.string().id(),
  val: s.string(),
});

const onSchema = {
  ledger: ledgerModel,
  author: authorModel,
  post: postModel,
  tag: tagModel,
  postTag: postTagModel,
  note: noteModel,
  unhooked: unhookedModel,
};

type OnClient = VibORMClient<VibORMConfig<typeof onSchema>>;
type Dialect = "sqlite3" | "pglite";

let pgliteInstance: ReturnType<typeof openTestPGlite>;
let pgDriver: PGliteDriver | undefined;
let sqliteDriver: SQLite3Driver | undefined;
let baseClients: Record<Dialect, OnClient> | undefined;

beforeAll(() => {
  pgliteInstance = openTestPGlite();
});

afterAll(async () => {
  await sqliteDriver?.disconnect();
  await pgDriver?.disconnect();
});

async function ensureClients(): Promise<Record<Dialect, OnClient>> {
  if (baseClients) return baseClients;
  pgDriver = new PGliteDriver({ client: pgliteInstance });
  sqliteDriver = new SQLite3Driver();
  const sq = createClient({ schema: onSchema, driver: sqliteDriver });
  const pg = createClient({ schema: onSchema, driver: pgDriver });
  await push(sq);
  await push(pg);
  baseClients = { sqlite3: sq, pglite: pg };
  return baseClients;
}

// =============================================================================
// 1. Nested `$transaction` Durability Oracle for `viborm/on`
// =============================================================================

interface OnTxObserved {
  readonly rows: Record<string, number>;
  readonly reads: readonly (number | null)[];
  readonly hooks: readonly {
    readonly kind: "create" | "update";
    readonly key: string;
    readonly amount: number;
    readonly certainty: string;
    readonly model: string;
  }[];
  readonly rootThrew: boolean;
  readonly events: readonly NestedTxState[];
}

oracleProperty<NestedTxHistory, OnTxObserved>({
  id: "viborm.on.nested-tx-durability",
  law: {
    statement:
      "viborm/on hooks fire strictly after durable root commit with exact committed rows, firing zero times for rolled-back root transactions or rolled-back inner savepoints across SQLite3 and PGlite.",
    authority: "docs/content/docs/extensions/on.mdx — When a hook runs",
    limits:
      "In-process providers only (SQLite3, PGlite); network `may-have-committed` outcomes are outside credential-free scope.",
  },
  owns: ["src/on/index.ts", "src/extensions/written.ts"],
  histories: {
    fixed: FIXED_NESTED_TX_TREES,
    arbitrary: nestedTxHistoryArb,
    fixedSeeds: [20_261_208],
    runs: 12,
    bases: 2,
    states: [
      "rootCommittedWithWrites",
      "rootRolledBack",
      "caughtNestedSavepointRollback",
      "concurrentSiblingsSerialized",
      "sqlDuplicateRollback",
    ],
    constructed: [
      {
        name: "caught-inner-sql-duplicate-preserves-outer",
        enters: [
          "rootCommittedWithWrites",
          "caughtNestedSavepointRollback",
          "sqlDuplicateRollback",
        ],
        build: CONSTRUCTED_NESTED_TX_TREES[0]!.build,
      },
      {
        name: "uncaught-root-rollback-drops-writes",
        enters: ["rootRolledBack"],
        build: CONSTRUCTED_NESTED_TX_TREES[1]!.build,
      },
      {
        name: "concurrent-siblings-serialized-with-caught-abort",
        enters: ["rootCommittedWithWrites", "concurrentSiblingsSerialized"],
        build: CONSTRUCTED_NESTED_TX_TREES[2]!.build,
      },
    ],
  },
  model: (history) => {
    const snap = modelNestedTxTree(history);
    return {
      rows: snap.rows,
      reads: snap.reads,
      hooks: snap.committedWrites.map((w) => ({
        kind: w.kind,
        key: w.key,
        amount: w.amount,
        certainty: "committed",
        model: "ledger",
      })),
      rootThrew: snap.rootThrew,
      events: snap.events,
    };
  },
  driver: async (history, observe) => {
    try {
      const clients = await ensureClients();
      for (const dialect of ["sqlite3", "pglite"] as const) {
        const base = clients[dialect];
        await base.ledger.deleteMany();
        await base.ledger.create({ data: { id: "a", amount: 1 } });

        const hooks: OnTxObserved["hooks"][number][] = [];
        // Build extension inside driver for 0 setup-error in oracle-gaps.
        const db = base.$extends(
          on({
            ledger: {
              create: (rows, event) => {
                for (const r of rows) {
                  hooks.push({
                    kind: "create",
                    key: r.id,
                    amount: r.amount,
                    certainty: event.certainty,
                    model: event.model,
                  });
                }
              },
              update: (rows, event) => {
                for (const r of rows) {
                  hooks.push({
                    kind: "update",
                    key: r.id,
                    amount: r.amount,
                    certainty: event.certainty,
                    model: event.model,
                  });
                }
              },
            },
          })
        );

        const outcome = await observeNestedTx(
          history,
          (reads, events) =>
            db.$transaction(async (tx) => {
              await execNestedTxSteps(tx, history.steps, reads, events);
            }),
          hooks
        );

        const finalRows = await base.ledger.findMany({
          orderBy: { id: "asc" },
        });
        const rows: Record<string, number> = {};
        for (const r of finalRows) rows[r.id] = r.amount;

        if (dialect === "pglite") {
          for (const event of outcome.events) observe("reach", event);
        }
        observe(dialect, {
          rows,
          hooks,
          ...outcome,
        } satisfies OnTxObserved);
      }
    } catch (error) {
      observe(
        "error",
        error instanceof Error
          ? `${error.name}: ${error.message}`
          : String(error)
      );
    }
  },
  check: (_h, observations, expected) => {
    const err = observations.find((o) => o.checkpoint === "error")?.value;
    if (err !== undefined) {
      return violation(
        "error",
        `viborm/on tx durability threw unexpectedly: ${String(err)}`,
        "viborm/on hooks match committed transaction stack"
      );
    }
    for (const dialect of ["sqlite3", "pglite"] as const) {
      const actual = observations.find((o) => o.checkpoint === dialect)?.value;
      const diff = differs(
        dialect,
        `${dialect} viborm/on hooks match committed transaction stack`,
        actual,
        expected
      );
      if (diff) return diff;
    }
    return pass;
  },
  calibrations: [
    {
      name: "rejects firing a hook for a rolled-back savepoint write",
      law: "pglite viborm/on hooks match committed transaction stack",
      history: {
        fixed:
          "depth-4-caught-inner-rollback-preserves-outer-and-drops-inner-settled",
      },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "pglite"
            ? {
                ...o,
                value: {
                  ...(o.value as OnTxObserved),
                  hooks: [
                    ...(o.value as OnTxObserved).hooks,
                    {
                      kind: "create",
                      key: "c",
                      amount: 20,
                      certainty: "committed",
                      model: "ledger",
                    },
                  ],
                },
              }
            : o
        ),
    },
  ],
});

// =============================================================================
// 2. Direct/Nested Writes, Isolation, Error Containment, Cache & Config Oracle
// =============================================================================

type OnFeatureCase =
  | "array-hooks-retain-both-row-images"
  | "all-write-operations-softdelete-and-unhooked-skip"
  | "nested-writes-transitive-junction-polymorphic-and-grouping"
  | "detached-copy-isolation-and-multiple-on-extensions"
  | "error-containment-onError-fallback-and-non-error-throw"
  | "cache-composition-fresh-read-inside-hook"
  | "config-refusals-and-empty-on";

const ON_FEATURE_CASES: readonly OnFeatureCase[] = [
  "array-hooks-retain-both-row-images",
  "all-write-operations-softdelete-and-unhooked-skip",
  "nested-writes-transitive-junction-polymorphic-and-grouping",
  "detached-copy-isolation-and-multiple-on-extensions",
  "error-containment-onError-fallback-and-non-error-throw",
  "cache-composition-fresh-read-inside-hook",
  "config-refusals-and-empty-on",
];

function expectedOnFeature(kind: OnFeatureCase): unknown {
  switch (kind) {
    case "array-hooks-retain-both-row-images":
      return {
        events: [
          {
            kind: "create",
            certainty: "committed",
            rows: [{ id: "entry", amount: 1 }],
          },
          {
            kind: "update",
            certainty: "committed",
            rows: [{ id: "entry", amount: 2 }],
          },
        ],
        results: [{ id: "entry" }, { id: "entry" }],
        stored: [{ id: "entry", amount: 2 }],
      };
    case "all-write-operations-softdelete-and-unhooked-skip":
      return {
        events: [
          "ledger.create:create:l1",
          "ledger.create:createMany:l2,l3",
          "ledger.update:update:l1",
          "ledger.update:updateMany:l2,l3",
          "ledger.create:upsert:l4",
          "ledger.update:upsert:l4",
          "ledger.delete:delete:l4",
          "ledger.delete:deleteMany:l2,l3",
        ],
        softDeleteTriggeredUpdateHook: true,
        unhookedEventsCount: 0,
        unhookedDeleteManyZeroCostNoReturning: true,
      };
    case "nested-writes-transitive-junction-polymorphic-and-grouping":
      return {
        nestedCalls: [
          "author.create:create:a1",
          "post.create:create:p1,p2",
          "post.update:update:p1",
          "post.create:update:p3,p4",
        ],
        junctionReachedTag: true,
        polymorphicReachedAuthor: true,
        unreachableNestedSkippedNoReturning: true,
      };
    case "detached-copy-isolation-and-multiple-on-extensions":
      return {
        rowsFrozen: true,
        eventFrozen: true,
        hook2SawCleanName: "Ada",
        hook2SawCleanDateIso: "2026-06-15T12:00:00.000Z",
        hook2SawCleanBytes: [1, 2, 3],
        hook2SawBytesNotBuffer: true,
        hook2SawCleanBuffer: [4, 5],
        hook2SawBufferIsBuffer: true,
        hook2SawCleanMeta: { arr: [1, 2], nested: { ok: true } },
        hook2SawCleanPrice: "12.5",
        callerSawCleanArgsMeta: { arr: [1, 2], nested: { ok: true } },
        callerSawCleanReturnedDateIso: "2026-06-15T12:00:00.000Z",
      };
    case "error-containment-onError-fallback-and-non-error-throw":
      return {
        writeSucceededDespiteError: true,
        errorIsQueryError: true,
        errorCauseMessage: "hook-boom",
        errorCauseDescriptorConfigurableWritable: [true, true],
        errorMeta: {
          method: "on",
          model: "ledger",
          operation: "create",
          commitCertainty: "committed",
        },
        errorMentionsCommittedAndLabel: true,
        secondHookStillRan: true,
        nonErrorCauseMessage: "raw-string-boom",
        consoleFallbackWithoutOnErrorArgCount: 1,
        consoleFallbackCalledWithoutOnError: true,
        consoleFallbackCalledWhenOnErrorThrows: true,
        allRowsPersisted: ["e1", "e2", "e3", "e4"],
      };
    case "cache-composition-fresh-read-inside-hook":
      return {
        cacheBeforeOnSawFresh: 99,
        onBeforeCacheSawFresh: 100,
      };
    case "config-refusals-and-empty-on":
      return {
        badOnErrorRefused: "ClientInitializationError",
        badKindRefused: "ClientInitializationError",
        badHookFnRefused: "ClientInitializationError",
        unknownModelRefused: true,
        emptyOnAcceptedAndWorks: true,
      };
    default: {
      const exhaustive: never = kind;
      return exhaustive;
    }
  }
}

oracleProperty<OnFeatureCase, unknown>({
  id: "viborm.on.features-and-contracts",
  law: {
    statement:
      "viborm/on captures exact rows across array, direct, nested and soft-delete writes while skipping unhooked models, detaches mutable payloads between caller and multiple on() extensions, contains all hook/onError failures without undoing committed writes, composes with cache without stale reads inside hooks, and refuses invalid configurations at initialization.",
    authority:
      "docs/content/docs/extensions/on.mdx — What a hook receives and Which hook a write calls",
    limits:
      "Classified equivalent/optimization/out-of-scope mutants in src/on/index.ts (141/157 killed, 0 crashed, 0 setup-error, 0 nondeterministic): L208-212 early-return skip (`M38/M43/M47`: allocation optimization avoiding `detached(c.args)`/`watch`/`settled` when `watch.wants` already returns false); L233 `each.nested && ...` -> `||` (`M57`: only differs on self-referential nested write of the exact same model and kind as the root call); L290-291/L311 `reached` WeakMap memoization (`M91/M93/M95/M107`: pure performance cache); L306-308 `junction?.model` walk (`M102/M104`: M:N junctions do not emit delegate watch events directly and `$through` is refused when observed); L338 `refuse()` `meta: { extension: NAME }` (`M140/M141`: redacted by default sanitizeErrorMetadata); L344 `AFTER['may-have-committed']` (`M143`: network uncertainty outside in-process providers); L353 `cause` in `new QueryError(...)` (`M145`: immediately overwritten by L364 `Object.defineProperty`); L366-367 omitting `configurable`/`writable` (`M153/M155`: equivalent because Error.cause already has `{ configurable: true, writable: true }`).",
  },
  owns: ["src/on/index.ts", "src/extensions/written.ts"],
  histories: {
    enumerated: ON_FEATURE_CASES,
    states: [
      "allWriteOpsAndSoftDelete",
      "nestedAndPolymorphicGrouped",
      "detachedPayloadIsolated",
      "hookErrorContained",
      "cacheFreshReadInHook",
      "invalidConfigRefused",
    ],
  },
  reached: (kind, trace) => {
    const pg = trace.find((o) => o.checkpoint === "pglite")?.value as
      | Record<string, unknown>
      | undefined;
    if (!pg) return [];
    if (
      kind === "all-write-operations-softdelete-and-unhooked-skip" &&
      pg.softDeleteTriggeredUpdateHook === true &&
      pg.unhookedEventsCount === 0
    ) {
      return ["allWriteOpsAndSoftDelete"];
    }
    if (
      kind === "nested-writes-transitive-junction-polymorphic-and-grouping" &&
      pg.junctionReachedTag === true &&
      pg.polymorphicReachedAuthor === true
    ) {
      return ["nestedAndPolymorphicGrouped"];
    }
    if (
      kind === "detached-copy-isolation-and-multiple-on-extensions" &&
      pg.rowsFrozen === true &&
      pg.hook2SawCleanDateIso === "2026-06-15T12:00:00.000Z"
    ) {
      return ["detachedPayloadIsolated"];
    }
    if (
      kind === "error-containment-onError-fallback-and-non-error-throw" &&
      pg.writeSucceededDespiteError === true &&
      pg.secondHookStillRan === true
    ) {
      return ["hookErrorContained"];
    }
    if (
      kind === "cache-composition-fresh-read-inside-hook" &&
      pg.cacheBeforeOnSawFresh === 99 &&
      pg.onBeforeCacheSawFresh === 100
    ) {
      return ["cacheFreshReadInHook"];
    }
    if (
      kind === "config-refusals-and-empty-on" &&
      pg.emptyOnAcceptedAndWorks === true
    ) {
      return ["invalidConfigRefused"];
    }
    return [];
  },
  label: (c) => c,
  model: expectedOnFeature,
  driver: async (kind, observe) => {
    try {
      const clients = await ensureClients();
      for (const dialect of ["sqlite3", "pglite"] as const) {
        const base = clients[dialect];
        await base.note.deleteMany();
        await base.postTag.deleteMany();
        await base.post.deleteMany();
        await base.tag.deleteMany();
        await base.author.deleteMany();
        await base.ledger.deleteMany();
        await base.unhooked.deleteMany();

        if (kind === "array-hooks-retain-both-row-images") {
          // A native batch can confirm the commit before it returns parsed
          // rows. The hook still needs each write's own full row in order.
          // SQLite exercises the sibling sequential transaction path.
          const batch =
            dialect === "pglite"
              ? new BatchOnlyPGliteDriver({ client: pgliteInstance })
              : undefined;
          try {
            const writer: OnClient = batch
              ? createClient({ schema: onSchema, driver: batch })
              : base;
            const events: unknown[] = [];
            const db = writer.$extends(
              on({
                ledger: {
                  create: (rows, event) => {
                    events.push({
                      kind: "create",
                      certainty: event.certainty,
                      rows,
                    });
                  },
                  update: (rows, event) => {
                    events.push({
                      kind: "update",
                      certainty: event.certainty,
                      rows,
                    });
                  },
                },
              })
            );
            const results = await db.$transaction([
              db.ledger.create({
                data: { id: "entry", amount: 1 },
                select: { id: true },
              }),
              db.ledger.update({
                where: { id: "entry" },
                data: { amount: 2 },
                select: { id: true },
              }),
            ]);
            observe(dialect, {
              events,
              results,
              stored: await base.ledger.findMany(),
            });
          } finally {
            await batch?.disconnect();
          }
          continue;
        }

        if (kind === "all-write-operations-softdelete-and-unhooked-skip") {
          const events: string[] = [];
          let unhookedEventsCount = 0;
          const db = base.$extends(
            on({
              ledger: {
                create: (rows, ev) => {
                  events.push(
                    `ledger.create:${ev.operation}:${rows
                      .map((r) => r.id)
                      .sort()
                      .join(",")}`
                  );
                },
                update: (rows, ev) => {
                  events.push(
                    `ledger.update:${ev.operation}:${rows
                      .map((r) => r.id)
                      .sort()
                      .join(",")}`
                  );
                },
                delete: (rows, ev) => {
                  events.push(
                    `ledger.delete:${ev.operation}:${rows
                      .map((r) => r.id)
                      .sort()
                      .join(",")}`
                  );
                },
              },
            })
          );

          await db.ledger.create({ data: { id: "l1", amount: 1 } });
          await db.ledger.createMany({
            data: [
              { id: "l2", amount: 2 },
              { id: "l3", amount: 3 },
            ],
          });
          await db.ledger.update({ where: { id: "l1" }, data: { amount: 10 } });
          await db.ledger.updateMany({
            where: { id: { in: ["l2", "l3"] } },
            data: { amount: 20 },
          });
          await db.ledger.upsert({
            where: { id: "l4" },
            create: { id: "l4", amount: 4 },
            update: { amount: 40 },
          });
          await db.ledger.upsert({
            where: { id: "l4" },
            create: { id: "l4", amount: 4 },
            update: { amount: 44 },
          });
          await db.ledger.delete({ where: { id: "l4" } });
          await db.ledger.deleteMany({ where: { id: { in: ["l2", "l3"] } } });

          // Unhooked model write should trigger zero hooks AND zero-cost skip
          // (no RETURNING clause added on deleteMany when no hook watches unhooked).
          const unhookedSqls: string[] = [];
          const trackedDb = db.$extends(
            extension(
              "stmt-spy",
              unit(
                (u, next) => {
                  unhookedSqls.push(text(u) ?? "");
                  return next();
                },
                ["statement"]
              )
            )
          );
          await trackedDb.unhooked.create({ data: { id: "u1", val: "x" } });
          await trackedDb.unhooked.update({
            where: { id: "u1" },
            data: { val: "y" },
          });
          unhookedSqls.length = 0;
          await trackedDb.unhooked.deleteMany({ where: { id: "u1" } });
          const unhookedDeleteManyZeroCostNoReturning = unhookedSqls.every(
            (sText) => !sText.toUpperCase().includes("RETURNING")
          );

          // Soft-delete `delete` updates deletedAt -> triggers `update` hook
          let softDeleteTriggeredUpdateHook = false;
          const sdDb = base
            .$extends(
              softDelete({ models: { post: { deletedAt: "deletedAt" } } })
            )
            .$extends(
              on({
                post: {
                  update: (rows, ev) => {
                    if (ev.operation === "delete" && rows[0]?.id === "sdp1") {
                      softDeleteTriggeredUpdateHook = true;
                    }
                  },
                  delete: () => {
                    unhookedEventsCount += 1;
                  },
                },
              })
            );
          await base.author.create({ data: { id: "sda", name: "SD" } });
          await base.post.create({
            data: { id: "sdp1", title: "live", authorId: "sda" },
          });
          await sdDb.post.delete({ where: { id: "sdp1" } });

          observe(dialect, {
            events,
            softDeleteTriggeredUpdateHook,
            unhookedEventsCount,
            unhookedDeleteManyZeroCostNoReturning,
          });
          continue;
        }

        if (
          kind === "nested-writes-transitive-junction-polymorphic-and-grouping"
        ) {
          const nestedCalls: string[] = [];
          const db = base.$extends(
            on({
              author: {
                create: (rows, ev) => {
                  nestedCalls.push(
                    `author.create:${ev.operation}:${rows
                      .map((r) => r.id)
                      .sort()
                      .join(",")}`
                  );
                },
              },
              post: {
                create: (rows, ev) => {
                  nestedCalls.push(
                    `post.create:${ev.operation}:${rows
                      .map((r) => r.id)
                      .sort()
                      .join(",")}`
                  );
                },
                update: (rows, ev) => {
                  nestedCalls.push(
                    `post.update:${ev.operation}:${rows
                      .map((r) => r.id)
                      .sort()
                      .join(",")}`
                  );
                },
              },
            })
          );

          // Nested create of 2 posts under author -> grouped into one post.create call
          await db.author.create({
            data: {
              id: "a1",
              name: "Ada",
              posts: {
                create: [
                  { id: "p1", title: "t1" },
                  { id: "p2", title: "t2" },
                ],
              },
            },
          });
          // Second nested write on same model mixes nested post.create AND post.update
          // (distinguishes `each.model === name && each.kind === kind` in grouping).
          await db.author.update({
            where: { id: "a1" },
            data: {
              posts: {
                create: [
                  { id: "p3", title: "t3" },
                  { id: "p4", title: "t4" },
                ],
                update: [{ where: { id: "p1" }, data: { title: "t1-upd" } }],
              },
            },
          });

          // Junction reachability: post -> tags (through postTag) -> tag
          let junctionReachedTag = false;
          const jDb = base.$extends(
            on({
              tag: {
                create: (rows) => {
                  if (rows[0]?.id === "tg1") junctionReachedTag = true;
                },
              },
            })
          );
          await jDb.post.update({
            where: { id: "p1" },
            data: {
              tags: { create: { id: "tg1", label: "news" } },
            },
          });

          // Polymorphic relation reachability: note.subject -> author | post
          let polymorphicReachedAuthor = false;
          const pDb = base.$extends(
            on({
              author: {
                create: (rows) => {
                  if (rows[0]?.id === "a_poly") polymorphicReachedAuthor = true;
                },
              },
            })
          );
          await pDb.note.create({
            data: {
              id: "n1",
              body: "hi",
              subject: {
                create: {
                  type: "author",
                  data: { id: "a_poly", name: "Poly" },
                },
              },
            },
          });

          // Nested write whose reachable graph has NO hooked model skips watch cleanly
          // (zero-cost: no RETURNING added to post insert when only unhooked is hooked).
          let unreachableHit = false;
          const skipSqls: string[] = [];
          const uDb = base
            .$extends(
              on({
                unhooked: {
                  create: () => {
                    unreachableHit = true;
                  },
                },
              })
            )
            .$extends(
              extension(
                "skip-spy",
                unit(
                  (u, next) => {
                    skipSqls.push(text(u) ?? "");
                    return next();
                  },
                  ["statement"]
                )
              )
            );
          await uDb.author.create({
            data: {
              id: "a_skip",
              name: "Skip",
              posts: { create: { id: "p_skip", title: "skip" } },
            },
          });
          await uDb.author.updateMany({
            where: { id: "a_skip" },
            data: { name: "Skip2" },
          });
          const updateManySql = skipSqls.at(-1) ?? "";

          observe(dialect, {
            nestedCalls,
            junctionReachedTag,
            polymorphicReachedAuthor,
            unreachableNestedSkippedNoReturning: !(
              unreachableHit ||
              updateManySql.toUpperCase().includes("RETURNING")
            ),
          });
          continue;
        }

        if (kind === "detached-copy-isolation-and-multiple-on-extensions") {
          let rowsFrozen = false;
          let eventFrozen = false;
          let hook2SawCleanName = "";
          let hook2SawCleanDateIso = "";
          let hook2SawCleanBytes: number[] = [];
          let hook2SawBytesNotBuffer = false;
          let hook2SawCleanBuffer: number[] = [];
          let hook2SawBufferIsBuffer = false;
          let hook2SawCleanMeta: unknown = null;
          let hook2SawCleanPrice = "";

          const db = base
            .$extends(
              on({
                author: {
                  create: (rows, event) => {
                    rowsFrozen = Object.isFrozen(rows);
                    eventFrozen = Object.isFrozen(event);
                    // Mutate everything in hook 1's copy
                    const r = rows[0] as Record<string, unknown>;
                    r.name = "MUTATED";
                    (r.at as Date).setUTCFullYear(2000);
                    (r.raw as Uint8Array)[0] = 99;
                    const meta = r.meta as {
                      arr: number[];
                      nested: { ok: boolean };
                    };
                    meta.arr.push(999);
                    meta.nested.ok = false;
                    const evData = event.args.data as Record<string, unknown>;
                    (evData.meta as { arr: number[] }).arr.push(888);
                    (evData.buf as Buffer | undefined)?.fill(0);
                  },
                },
              })
            )
            .$extends(
              on({
                author: {
                  create: (rows, event) => {
                    const r = rows[0]!;
                    hook2SawCleanName = r.name;
                    hook2SawCleanDateIso = r.at?.toISOString() ?? "";
                    hook2SawCleanBytes = r.raw ? [...r.raw] : [];
                    const evData = event.args.data as { raw?: Uint8Array };
                    hook2SawBytesNotBuffer =
                      evData.raw instanceof Uint8Array &&
                      !Buffer.isBuffer(evData.raw);
                    hook2SawCleanMeta = r.meta;
                    hook2SawCleanPrice = r.price ? String(r.price) : "";
                  },
                },
              })
            );

          const callerMeta = { arr: [1, 2], nested: { ok: true } };
          const callerDate = new Date("2026-06-15T12:00:00.000Z");
          const callerBytes = new Uint8Array([1, 2, 3]);
          const created = await db.author.create({
            data: {
              id: "iso1",
              name: "Ada",
              at: callerDate,
              raw: callerBytes,
              meta: callerMeta,
              price: new Decimal("12.50"),
            },
          });
          // Also verify Buffer cloning through args (Buffer is a Uint8Array subclass)
          let bufCloned: number[] = [];
          const bufDb = base
            .$extends(
              on({
                author: {
                  create: (_rows, ev) => {
                    const d = ev.args.data as { raw?: Uint8Array };
                    if (d.raw) d.raw[0] = 77;
                  },
                },
              })
            )
            .$extends(
              on({
                author: {
                  create: (_rows, ev) => {
                    const d = ev.args.data as { raw?: Uint8Array };
                    bufCloned = d.raw ? [...d.raw] : [];
                    hook2SawBufferIsBuffer = Buffer.isBuffer(d.raw);
                  },
                },
              })
            );
          await bufDb.author.create({
            data: {
              id: "iso2",
              name: "Buf",
              raw: Buffer.from([4, 5]),
            },
          });
          hook2SawCleanBuffer = bufCloned;

          observe(dialect, {
            rowsFrozen,
            eventFrozen,
            hook2SawCleanName,
            hook2SawCleanDateIso,
            hook2SawCleanBytes,
            hook2SawBytesNotBuffer,
            hook2SawCleanBuffer,
            hook2SawBufferIsBuffer,
            hook2SawCleanMeta,
            hook2SawCleanPrice,
            callerSawCleanArgsMeta: callerMeta,
            callerSawCleanReturnedDateIso: created.at?.toISOString() ?? "",
          });
          continue;
        }

        if (kind === "error-containment-onError-fallback-and-non-error-throw") {
          const reported: { err: QueryError; ev: OnEvent }[] = [];
          let secondHookStillRan = false;
          const db1 = base
            .$extends(
              on(
                {
                  ledger: {
                    create: () => {
                      throw new Error("hook-boom");
                    },
                  },
                },
                {
                  onError: (err, ev) => {
                    reported.push({ err, ev });
                  },
                }
              )
            )
            .$extends(
              on({
                ledger: {
                  create: () => {
                    secondHookStillRan = true;
                  },
                },
              })
            );
          const created1 = await db1.ledger.create({
            data: { id: "e1", amount: 1 },
          });

          // Non-Error thrown value wrapped as Error(String(thrown))
          let nonErrorCauseMessage = "";
          const db2 = base.$extends(
            on(
              {
                ledger: {
                  create: () => Promise.reject("raw-string-boom"),
                },
              },
              {
                onError: (err) => {
                  nonErrorCauseMessage =
                    err.cause instanceof Error ? err.cause.message : "";
                },
              }
            )
          );
          await db2.ledger.create({ data: { id: "e2", amount: 2 } });

          // Fallback to console.error when onError is absent OR throws
          const consoleCalls: unknown[][] = [];
          const origConsoleError = console.error;
          console.error = (...args: unknown[]) => {
            consoleCalls.push(args);
          };
          try {
            const db3 = base.$extends(
              on({
                ledger: {
                  create: () => {
                    throw new Error("no-onerror-boom");
                  },
                },
              })
            );
            await db3.ledger.create({ data: { id: "e3", amount: 3 } });

            const db4 = base.$extends(
              on(
                {
                  ledger: {
                    create: () => {
                      throw new Error("hook-for-throwing-onerror");
                    },
                  },
                },
                {
                  onError: () => {
                    throw new Error("onerror-itself-failed");
                  },
                }
              )
            );
            await db4.ledger.create({ data: { id: "e4", amount: 4 } });
          } finally {
            console.error = origConsoleError;
          }

          const allRows = await base.ledger.findMany({
            orderBy: { id: "asc" },
          });
          const firstErr = reported[0]?.err;
          const causeDesc = firstErr
            ? Object.getOwnPropertyDescriptor(firstErr, "cause")
            : undefined;
          observe(dialect, {
            writeSucceededDespiteError: created1.id === "e1",
            errorIsQueryError: firstErr instanceof QueryError,
            errorCauseMessage:
              firstErr?.cause instanceof Error ? firstErr.cause.message : "",
            errorCauseDescriptorConfigurableWritable: [
              Boolean(causeDesc?.configurable),
              Boolean(causeDesc?.writable),
            ],
            errorMeta: firstErr?.meta ?? null,
            errorMentionsCommittedAndLabel:
              Boolean(firstErr?.message.includes("committed")) &&
              Boolean(firstErr?.message.includes("ledger.create")),
            secondHookStillRan,
            nonErrorCauseMessage,
            consoleFallbackWithoutOnErrorArgCount:
              consoleCalls[0]?.length ?? -1,
            consoleFallbackCalledWithoutOnError:
              consoleCalls[0]?.[0] instanceof QueryError,
            consoleFallbackCalledWhenOnErrorThrows:
              consoleCalls[1]?.[0] instanceof QueryError &&
              consoleCalls[1]?.[1] instanceof Error,
            allRowsPersisted: allRows.map((r) => r.id),
          });
          continue;
        }

        if (kind === "cache-composition-fresh-read-inside-hook") {
          await base.ledger.create({ data: { id: "c1", amount: 1 } });

          // Order 1: cache then on
          let cacheBeforeOnSawFresh = -1;
          const mem1 = new MemoryCache();
          const c1Client = base.$extends(cache({ driver: mem1 }));
          const db1 = c1Client.$extends(
            on({
              ledger: {
                update: async () => {
                  const fresh = await c1Client.ledger.findUnique({
                    where: { id: "c1" },
                  });
                  cacheBeforeOnSawFresh = fresh?.amount ?? -1;
                },
              },
            })
          );
          await db1.ledger.findUnique({ where: { id: "c1" } }); // warm cache
          await db1.ledger.update({
            where: { id: "c1" },
            data: { amount: 99 },
          });

          // Order 2: on then cache
          let onBeforeCacheSawFresh = -1;
          const mem2 = new MemoryCache();
          let db2Ref!: OnClient;
          const db2 = base
            .$extends(
              on({
                ledger: {
                  update: async () => {
                    const fresh = await db2Ref.ledger.findUnique({
                      where: { id: "c1" },
                    });
                    onBeforeCacheSawFresh = fresh?.amount ?? -1;
                  },
                },
              })
            )
            .$extends(cache({ driver: mem2 }));
          db2Ref = db2 as unknown as OnClient;
          await db2.ledger.findUnique({ where: { id: "c1" } }); // warm cache
          await db2.ledger.update({
            where: { id: "c1" },
            data: { amount: 100 },
          });

          observe(dialect, { cacheBeforeOnSawFresh, onBeforeCacheSawFresh });
          continue;
        }

        // config-refusals-and-empty-on
        const errName = (fn: () => unknown) => {
          try {
            fn();
            return "no-error";
          } catch (e) {
            return e instanceof ClientInitializationError
              ? "ClientInitializationError"
              : e instanceof Error
                ? e.name
                : String(e);
          }
        };
        let unknownModelRefused = false;
        try {
          base.$extends(
            on({
              doesNotExist: { create: () => undefined },
            } as never)
          );
        } catch (error) {
          if (
            !(
              error instanceof ClientInitializationError &&
              error.message.includes("doesNotExist")
            )
          )
            throw error;
          unknownModelRefused = true;
        }
        const emptyDb = base.$extends(on({}));
        const createdEmpty = await emptyDb.ledger.create({
          data: { id: "emp1", amount: 7 },
        });
        observe(dialect, {
          badOnErrorRefused: errName(() =>
            on({}, { onError: "not-a-fn" as never })
          ),
          badKindRefused: errName(() =>
            on({ ledger: { bogus: () => undefined } } as never)
          ),
          badHookFnRefused: errName(() =>
            on({ ledger: { create: 123 } } as never)
          ),
          unknownModelRefused,
          emptyOnAcceptedAndWorks: createdEmpty.id === "emp1",
        });
      }
    } catch (error) {
      observe(
        "error",
        error instanceof Error
          ? `${error.name}: ${error.message}`
          : String(error)
      );
    }
  },
  check: (_k, observations, expected) => {
    const err = observations.find((o) => o.checkpoint === "error")?.value;
    if (err !== undefined) {
      return violation(
        "error",
        `viborm/on feature threw unexpectedly: ${String(err)}`,
        "viborm/on features match contract"
      );
    }
    for (const dialect of ["sqlite3", "pglite"] as const) {
      const actual = observations.find((o) => o.checkpoint === dialect)?.value;
      const diff = differs(
        dialect,
        `${dialect} viborm/on features match contract`,
        actual,
        expected
      );
      if (diff) return diff;
    }
    return pass;
  },
  calibrations: [
    {
      name: "rejects missing native batch hooks despite committed data",
      law: "pglite viborm/on features match contract",
      history: { enumerated: "array-hooks-retain-both-row-images" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "pglite" && o.value && typeof o.value === "object"
            ? { ...o, value: { ...o.value, events: [] } }
            : o
        ),
    },
    {
      name: "rejects failing the committed write when a hook throws",
      law: "sqlite3 viborm/on features match contract",
      history: {
        enumerated: "error-containment-onError-fallback-and-non-error-throw",
      },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "sqlite3"
            ? {
                ...o,
                value: {
                  ...(o.value as Record<string, unknown>),
                  writeSucceededDespiteError: false,
                },
              }
            : o
        ),
    },
  ],
});

// =============================================================================
// 3. Deterministic Gating Interleaving Oracle (viborm/on + viborm/ordering)
// =============================================================================

type GatingHookScenario =
  | "concurrentAppendAndRollbackHooks"
  | "interleavedMultiTxAfterCommit";

interface GatingHookHistory {
  readonly scenario: GatingHookScenario;
  readonly choices: readonly number[];
}

const gatingHookArb: fc.Arbitrary<GatingHookHistory> = fc.record({
  scenario: fc.constantFrom<GatingHookScenario>(
    "concurrentAppendAndRollbackHooks",
    "interleavedMultiTxAfterCommit"
  ),
  choices: fc.array(fc.integer({ min: 0, max: 7 }), {
    minLength: 8,
    maxLength: 20,
  }),
});

oracleProperty<GatingHookHistory, unknown>({
  id: "viborm.on.gating-after-commit-and-ordering-interleaving",
  law: {
    statement:
      "Under any deterministic interleaving of DB executions (GatingSQLiteDriver + scheduleFrom), concurrent ordering appends and interleaved committing/rolling-back transactions fire viborm/on after-commit hooks strictly once per committed row, never for rolled-back rows, and leave every committed row present with a valid ordering key.",
    authority:
      "docs/content/docs/extensions/on.mdx — When a hook runs; docs/content/docs/extensions/ordering.mdx",
    limits:
      "Single-process SQLite3 with GatingSQLiteDriver and @tanstack/oracles scheduleFrom(choices).",
  },
  owns: ["src/on/index.ts", "src/ordering/append.ts"],
  histories: {
    arbitrary: gatingHookArb,
    runs: 25,
    fixedSeeds: [20_261_216],
    states: [
      "concurrentAppendAndRollbackHooks",
      "interleavedMultiTxAfterCommit",
    ],
    fixed: [
      {
        name: "concurrent-append-and-rollback-hooks",
        history: {
          scenario: "concurrentAppendAndRollbackHooks",
          choices: [1, 0, 2, 0, 3, 1, 2, 0, 1, 0],
        },
      },
    ],
    constructed: [
      {
        name: "append-and-rollback-interleaving",
        enters: ["concurrentAppendAndRollbackHooks"],
        build: () => ({
          scenario: "concurrentAppendAndRollbackHooks",
          choices: [0, 2, 1, 0, 3, 1, 0, 2],
        }),
      },
      {
        name: "interleaved-multi-tx-after-commit",
        enters: ["interleavedMultiTxAfterCommit"],
        build: () => ({
          scenario: "interleavedMultiTxAfterCommit",
          choices: [2, 0, 1, 2, 0, 1, 0, 1],
        }),
      },
    ],
  },
  model: (history) =>
    history.scenario === "concurrentAppendAndRollbackHooks"
      ? {
          dbIds: ["c1", "c2", "c3"],
          allKeysValid: true,
          hookedIds: ["c1", "c2", "c3"],
          hookSawCommittedRow: true,
          rolledBackAbsent: true,
        }
      : {
          dbIds: ["m1", "m2"],
          hookedIds: ["m1", "m2"],
          hookSawCommittedRow: true,
          rolledBackAbsent: true,
        },
  driver: async (history, observe) => {
    const scheduler = scheduleFrom(history.choices);
    const driver = new GatingSQLiteDriver(scheduler);
    const card = s.model({
      id: s.string().id(),
      board: s.string(),
      rank: s.string().schema(orderingKey),
    });
    const base = createClient({ schema: { card }, driver });
    try {
      await push(base);
      const hookedIds: string[] = [];
      let hookSawCommittedRow = true;
      const client = base
        .$extends(
          ordering({
            card: { key: "rank", within: ["board"] },
          })
        )
        .$extends(
          on({
            card: {
              create: async (rows) => {
                for (const row of rows) {
                  hookedIds.push(row.id);
                  const live = await base.card.findUnique({
                    where: { id: row.id },
                  });
                  if (!live) hookSawCommittedRow = false;
                }
              },
            },
          })
        );

      driver.arm();

      if (history.scenario === "concurrentAppendAndRollbackHooks") {
        const res = await runObserved(() =>
          drainScheduled(
            scheduler,
            Promise.all([
              client.card.create({ data: { id: "c1", board: "b1" } }),
              client.card.create({ data: { id: "c2", board: "b1" } }),
              client
                .$transaction(async (tx) => {
                  await tx.card.create({
                    data: { id: "c-rollback", board: "b1" },
                  });
                  throw new Error("abort-card-tx");
                })
                .catch(() => "aborted"),
              client.card.create({ data: { id: "c3", board: "b1" } }),
            ])
          )
        );
        driver.disarm();
        if (!res.ok) {
          observe("result", res.error);
          return;
        }
        const rows = await base.card.findMany({ orderBy: { id: "asc" } });
        observe("result", {
          dbIds: rows.map((r) => r.id),
          allKeysValid: rows.every((r) => isKey(r.rank)),
          hookedIds: [...hookedIds].sort(),
          hookSawCommittedRow,
          rolledBackAbsent: !(
            rows.some((r) => r.id === "c-rollback") ||
            hookedIds.includes("c-rollback")
          ),
        });
        return;
      }

      // interleavedMultiTxAfterCommit
      const res = await runObserved(() =>
        drainScheduled(
          scheduler,
          Promise.all([
            client.$transaction(async (tx) => {
              await tx.card.create({ data: { id: "m1", board: "b1" } });
            }),
            client
              .$transaction(async (tx) => {
                await tx.card.create({ data: { id: "m-abort", board: "b1" } });
                throw new Error("abort-m");
              })
              .catch(() => "aborted"),
            client.$transaction(async (tx) => {
              await tx.card.create({ data: { id: "m2", board: "b1" } });
            }),
          ])
        )
      );
      driver.disarm();
      if (!res.ok) {
        observe("result", res.error);
        return;
      }
      const rows = await base.card.findMany({ orderBy: { id: "asc" } });
      observe("result", {
        dbIds: rows.map((r) => r.id),
        hookedIds: [...hookedIds].sort(),
        hookSawCommittedRow,
        rolledBackAbsent: !(
          rows.some((r) => r.id === "m-abort") || hookedIds.includes("m-abort")
        ),
      });
    } finally {
      driver.disarm();
      await base.$disconnect();
    }
  },
  check: (_history, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint === "result")?.value;
    if (isObservedProductionError(actual)) {
      return violation(
        "result",
        formatObservedProductionError(actual),
        "gating after-commit hooks and ordering append consistency"
      );
    }
    return (
      differs(
        "result",
        "gating after-commit hooks and ordering append consistency",
        actual,
        expected
      ) ?? pass
    );
  },
  reached: (history, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint === "result")?.value;
    if (
      isObservedProductionError(actual) ||
      differs(
        "result",
        "gating after-commit hooks and ordering append consistency",
        actual,
        expected
      )
    )
      return [];
    return [history.scenario];
  },
  calibrations: [
    {
      name: "rejects hook firing for rolled-back concurrent transaction",
      law: "gating after-commit hooks and ordering append consistency",
      history: { fixed: "concurrent-append-and-rollback-hooks" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "result" && o.value && typeof o.value === "object"
            ? {
                ...o,
                value: {
                  ...o.value,
                  hookedIds: ["c-rollback", "c1", "c2", "c3"],
                  rolledBackAbsent: false,
                },
              }
            : o
        ),
    },
  ],
});
