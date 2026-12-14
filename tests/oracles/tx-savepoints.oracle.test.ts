import {
  createClient,
  type VibORMClient,
  type VibORMConfig,
} from "@client/client";
import { createExecutionContext } from "@drivers/execution-context";
import { LibSQLDriver } from "@drivers/libsql";
import { PGliteDriver } from "@drivers/pglite";
import { type QueueWaitBound, SavepointQueue } from "@drivers/savepoint-queue";
import {
  ProviderTransactionContractError,
  runProviderManagedTransaction,
} from "@drivers/shared/transactions";
import { SQLite3Driver } from "@drivers/sqlite3";
import {
  ConnectionError,
  QueryError,
  TransactionError,
  UniqueConstraintError,
  UnsupportedOperationError,
  VibORMErrorCode,
} from "@errors";
import { around, call } from "@extensions/call";
import { watch } from "@extensions/call-words";
import { extension } from "@extensions/extension";
import { methods } from "@extensions/methods-part";
import { target, writes } from "@extensions/on";
import { settled } from "@extensions/settled";
import { instrumentation } from "@instrumentation/extension";
import { createClient as openLibSQL } from "@libsql/client";
import { s } from "@schema";
import {
  differs,
  oracleProperty,
  pass,
  scheduleFrom,
  violation,
  withinTurns,
} from "@tanstack/oracles";
import { appendExtension } from "@tests/fixtures/extension-chain";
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
import { afterAll, beforeAll, vi } from "vitest";

/**
 * Oracle Suite — Transactions, Nested Savepoints, SavepointQueue & Array Batches.
 *
 * Covers:
 * 1. Arbitrary nested `$transaction` trees (depth 1..4), caught/uncaught business
 *    & SQL errors, concurrent sibling savepoints, and `settled` durability
 *    across live SQLite3, LibSQL, and PGlite (1 shared PGlite instance).
 * 2. Root-level transaction concurrency, `tx.$transaction([...])` nested array
 *    batches, post-callback `tx` use refusal, and root rollback-only state
 *    across SQLite3, LibSQL, and PGlite.
 * 3. Unclocked `SavepointQueue` contract (synchronous idle `run()`, FIFO
 *    serialization, `busy`, sync-throw & async-rejection recovery, multi-wave
 *    reuse, `scheduleFrom` interleaving) + isolated clocked `QueueWaitBound`
 *    contract so non-timer properties stay unclocked for `oracle-gaps`.
 * 4. End-to-end `$transaction([...])` array batches & `array-admission.ts`
 *    contract (empty batch, plain commit/rollback, `watch`-only `stageArray`,
 *    `around` admission latch with driver-level statement spy proving 0 driver
 *    effects on async refusal / double `run()` / same-turn rejection / multi-
 *    member refusal where first error wins).
 */

const ledgerModel = s.model({
  id: s.string().id(),
  amount: s.int(),
});

const txSchema = { ledger: ledgerModel };

type TxClient = VibORMClient<VibORMConfig<typeof txSchema>>;
type Dialect = "sqlite3" | "libsql" | "pglite";

let pgliteInstance: ReturnType<typeof openTestPGlite>;
let pgDriver: PGliteDriver | undefined;
let sqliteDriver: SQLite3Driver | undefined;
let libsqlDriver: LibSQLDriver | undefined;
let baseClients: Record<Dialect, TxClient> | undefined;

const driverExecuteCounts: Record<Dialect, number> = {
  sqlite3: 0,
  libsql: 0,
  pglite: 0,
};

function installDriverSpy(
  dialect: Dialect,
  driver: PGliteDriver | SQLite3Driver | LibSQLDriver
): void {
  const rawDriver = driver as unknown as {
    _execute: (...args: unknown[]) => Promise<unknown>;
    _executeRaw: (...args: unknown[]) => Promise<unknown>;
    transaction: (...args: unknown[]) => Promise<unknown>;
    _batch?: (...args: unknown[]) => Promise<unknown>;
  };
  const origExec = rawDriver._execute.bind(rawDriver);
  const origRaw = rawDriver._executeRaw.bind(rawDriver);
  const origTx = rawDriver.transaction.bind(rawDriver);
  rawDriver._execute = (...args: unknown[]) => {
    driverExecuteCounts[dialect] += 1;
    return origExec(...args);
  };
  rawDriver._executeRaw = (...args: unknown[]) => {
    driverExecuteCounts[dialect] += 1;
    return origRaw(...args);
  };
  rawDriver.transaction = (...args: unknown[]) => {
    driverExecuteCounts[dialect] += 1;
    return origTx(...args);
  };
  if (typeof rawDriver._batch === "function") {
    const origBatch = rawDriver._batch.bind(rawDriver);
    rawDriver._batch = (...args: unknown[]) => {
      driverExecuteCounts[dialect] += 1;
      return origBatch(...args);
    };
  }
}

beforeAll(() => {
  // Keep beforeAll free of SavepointQueue/driver execution so broken queue
  // mutants are observed as law violations inside drivers instead of setup-error.
  pgliteInstance = openTestPGlite();
});

afterAll(async () => {
  await libsqlDriver?.disconnect();
  await sqliteDriver?.disconnect();
  await pgDriver?.disconnect();
});

let dbInitError: string | undefined;

async function ensureDbClients(): Promise<Record<Dialect, TxClient>> {
  if (dbInitError !== undefined) {
    throw new Error(`db-poisoned:${dbInitError}`);
  }
  if (baseClients) return baseClients;
  try {
    pgDriver = new PGliteDriver({ client: pgliteInstance });
    sqliteDriver = new SQLite3Driver();
    libsqlDriver = new LibSQLDriver({ databaseUrl: ":memory:" });

    const make = async (
      dialect: Dialect,
      driver: PGliteDriver | SQLite3Driver | LibSQLDriver
    ) => {
      const client = createClient({ schema: txSchema, driver });
      // Use direct DDL instead of push() so table setup never touches
      // SavepointQueue/pinnedSession timers (keeping DB tests unclocked for oracle-gaps).
      await client.$executeRawUnsafe(
        'CREATE TABLE IF NOT EXISTS "ledger" ("id" TEXT PRIMARY KEY, "amount" INTEGER NOT NULL)'
      );
      installDriverSpy(dialect, driver);
      return client;
    };

    baseClients = {
      sqlite3: await make("sqlite3", sqliteDriver),
      libsql: await make("libsql", libsqlDriver),
      pglite: await make("pglite", pgDriver),
    };
    return baseClients;
  } catch (error) {
    dbInitError = error instanceof Error ? error.message : String(error);
    throw error;
  }
}

// =============================================================================
// 3. Unclocked `SavepointQueue` Contract Oracle + Isolated WaitBound Oracle
// =============================================================================

type UnclockedQueueCase =
  | "idle-run-starts-synchronously-while-enqueue-defers"
  | "fifo-serialization-and-busy-lifecycle"
  | "sync-throw-in-run-releases-queue-and-runs-next"
  | "async-reject-in-run-and-enqueue-does-not-block-successor"
  | "enqueue-on-idle-queue-schedules-microtask-and-drains"
  | "multi-wave-reuse-resets-queue-and-head"
  | "concurrent-schedule-interleaving-never-overlaps";

const UNCLOCKED_QUEUE_CASES: readonly UnclockedQueueCase[] = [
  "idle-run-starts-synchronously-while-enqueue-defers",
  "fifo-serialization-and-busy-lifecycle",
  "sync-throw-in-run-releases-queue-and-runs-next",
  "async-reject-in-run-and-enqueue-does-not-block-successor",
  "enqueue-on-idle-queue-schedules-microtask-and-drains",
  "multi-wave-reuse-resets-queue-and-head",
  "concurrent-schedule-interleaving-never-overlaps",
];

function expectedUnclockedQueueCase(kind: UnclockedQueueCase): unknown {
  switch (kind) {
    case "idle-run-starts-synchronously-while-enqueue-defers":
      return {
        runStartedSync: true,
        enqueueStartedSync: false,
        runValue: "fast",
        enqueueValue: "deferred",
        idleAfter: false,
      };
    case "fifo-serialization-and-busy-lifecycle":
      return {
        idleBefore: false,
        busyDuringRun: true,
        busyDuringQueued: true,
        idleAfter: false,
        events: ["start:1", "end:1", "start:2", "end:2", "start:3", "end:3"],
        results: [10, 20, 30],
      };
    case "sync-throw-in-run-releases-queue-and-runs-next":
      return {
        firstError: "sync-boom",
        secondResult: "after-sync-throw",
        idleAfter: false,
      };
    case "async-reject-in-run-and-enqueue-does-not-block-successor":
      return {
        r1: "err:run-fail",
        r2: "err:enqueue-fail",
        r3: "ok:third",
        idleAfter: false,
      };
    case "enqueue-on-idle-queue-schedules-microtask-and-drains":
      return {
        busyImmediatelyAfterEnqueue: true,
        events: ["e1", "e2"],
        results: ["v1", "v2"],
        idleAfter: false,
      };
    case "multi-wave-reuse-resets-queue-and-head":
      return {
        wave1: [1, 2],
        idleBetween: false,
        wave2: [3, 4],
        idleAfter: false,
      };
    case "concurrent-schedule-interleaving-never-overlaps":
      return {
        maxActive: 1,
        order: ["j0", "j1", "j2", "j3"],
        idleAfter: false,
      };
    default: {
      const exhaustive: never = kind;
      return exhaustive;
    }
  }
}

oracleProperty<UnclockedQueueCase, unknown>({
  id: "viborm.tx.savepoint-queue-contract",
  law: {
    statement:
      "SavepointQueue executes idle run() synchronously, defers queued/enqueue() jobs strictly FIFO without overlap, maintains accurate busy state across waves, and recovers cleanly from synchronous and asynchronous failures.",
    authority: "src/drivers/savepoint-queue.ts — SavepointQueue contract",
    limits:
      "Equivalent/defensive mutants in SavepointQueue: L56 `if (timer) clearTimeout(timer)` -> `if (true)` (JS `clearTimeout(undefined)` is a guaranteed no-op), L95 `#head < #queue.length` -> `<=` (reads undefined slot guarded by L97), and L97 `if (op)` -> `true` (queue only ever pushes functions).",
  },
  owns: ["src/drivers/savepoint-queue.ts"],
  histories: {
    enumerated: UNCLOCKED_QUEUE_CASES,
    states: [
      "syncIdleRunAndDeferredEnqueue",
      "fifoBusyLifecycle",
      "syncThrowRecovery",
      "asyncRejectRecovery",
      "multiWaveReset",
      "interleavedNoOverlap",
    ],
  },
  reached: (kind, trace) => {
    const val = trace.find((o) => o.checkpoint === "result")?.value as
      | Record<string, unknown>
      | undefined;
    if (!val) return [];
    if (
      kind === "idle-run-starts-synchronously-while-enqueue-defers" &&
      val.runStartedSync === true &&
      val.enqueueStartedSync === false
    ) {
      return ["syncIdleRunAndDeferredEnqueue"];
    }
    if (
      kind === "fifo-serialization-and-busy-lifecycle" &&
      val.busyDuringRun === true &&
      val.busyDuringQueued === true
    ) {
      return ["fifoBusyLifecycle"];
    }
    if (
      kind === "sync-throw-in-run-releases-queue-and-runs-next" &&
      val.secondResult === "after-sync-throw"
    ) {
      return ["syncThrowRecovery"];
    }
    if (
      kind === "async-reject-in-run-and-enqueue-does-not-block-successor" &&
      val.r3 === "ok:third"
    ) {
      return ["asyncRejectRecovery"];
    }
    if (
      kind === "multi-wave-reuse-resets-queue-and-head" &&
      val.idleBetween === false
    ) {
      return ["multiWaveReset"];
    }
    if (
      kind === "concurrent-schedule-interleaving-never-overlaps" &&
      val.maxActive === 1
    ) {
      return ["interleavedNoOverlap"];
    }
    return [];
  },
  label: (c) => c,
  model: expectedUnclockedQueueCase,
  driver: async (kind, observe) => {
    try {
      const nextImmediate = () =>
        new Promise<void>((resolve) => setImmediate(resolve));

      const work = (async () => {
        const queue = new SavepointQueue();

        if (kind === "idle-run-starts-synchronously-while-enqueue-defers") {
          let runStartedSync = false;
          const pRun = queue.run(() => {
            runStartedSync = true;
            return Promise.resolve("fast");
          });
          // Snapshot BEFORE awaiting so a deferred enqueue mutation is caught!
          const runStartedSyncSnapshot = runStartedSync;
          const runValue = await pRun;
          await Promise.resolve();
          await Promise.resolve();

          let enqueueStartedSync = false;
          const pEnq = queue.enqueue(() => {
            enqueueStartedSync = true;
            return Promise.resolve("deferred");
          });
          const enqueueStartedSyncSnapshot = enqueueStartedSync;
          const enqueueValue = await pEnq;
          await Promise.resolve();
          await Promise.resolve();
          return {
            runStartedSync: runStartedSyncSnapshot,
            enqueueStartedSync: enqueueStartedSyncSnapshot,
            runValue,
            enqueueValue,
            idleAfter: queue.busy,
          };
        }

        if (kind === "fifo-serialization-and-busy-lifecycle") {
          const idleBefore = queue.busy;
          const events: string[] = [];
          let busyDuringRun = false;
          let busyDuringQueued = false;

          const p1 = queue.run(async () => {
            busyDuringRun = queue.busy;
            events.push("start:1");
            await nextImmediate();
            events.push("end:1");
            return 10;
          });
          const p2 = queue.run(async () => {
            busyDuringQueued = queue.busy;
            events.push("start:2");
            await Promise.resolve();
            events.push("end:2");
            return 20;
          });
          const p3 = queue.enqueue(async () => {
            events.push("start:3");
            events.push("end:3");
            return 30;
          });

          const results = await Promise.all([p1, p2, p3]);
          await Promise.resolve();
          await Promise.resolve();
          return {
            idleBefore,
            busyDuringRun,
            busyDuringQueued,
            idleAfter: queue.busy,
            events,
            results,
          };
        }

        if (kind === "sync-throw-in-run-releases-queue-and-runs-next") {
          let firstError = "";
          try {
            await queue.run(() => {
              throw new Error("sync-boom");
            });
          } catch (e) {
            firstError = e instanceof Error ? e.message : String(e);
          }
          const secondResult = await queue.run(async () => "after-sync-throw");
          await Promise.resolve();
          await Promise.resolve();
          return {
            firstError,
            secondResult,
            idleAfter: queue.busy,
          };
        }

        if (
          kind === "async-reject-in-run-and-enqueue-does-not-block-successor"
        ) {
          const p1 = queue
            .run(async () => {
              await nextImmediate();
              throw new Error("run-fail");
            })
            .then(
              (v) => `ok:${String(v)}`,
              (e: unknown) =>
                `err:${e instanceof Error ? e.message : String(e)}`
            );
          const p2 = queue
            .enqueue(async () => {
              throw new Error("enqueue-fail");
            })
            .then(
              (v) => `ok:${String(v)}`,
              (e: unknown) =>
                `err:${e instanceof Error ? e.message : String(e)}`
            );
          const p3 = queue
            .run(async () => "third")
            .then(
              (v) => `ok:${v}`,
              (e: unknown) =>
                `err:${e instanceof Error ? e.message : String(e)}`
            );

          const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
          await Promise.resolve();
          await Promise.resolve();
          return { r1, r2, r3, idleAfter: queue.busy };
        }

        if (kind === "enqueue-on-idle-queue-schedules-microtask-and-drains") {
          const events: string[] = [];
          const p1 = queue.enqueue(async () => {
            events.push("e1");
            return "v1";
          });
          const busyImmediatelyAfterEnqueue = queue.busy;
          const p2 = queue.enqueue(async () => {
            events.push("e2");
            return "v2";
          });
          const results = await Promise.all([p1, p2]);
          await Promise.resolve();
          await Promise.resolve();
          return {
            busyImmediatelyAfterEnqueue,
            events,
            results,
            idleAfter: queue.busy,
          };
        }

        if (kind === "multi-wave-reuse-resets-queue-and-head") {
          const wave1 = await Promise.all([
            queue.run(async () => 1),
            queue.run(async () => 2),
          ]);
          await Promise.resolve();
          await Promise.resolve();
          const idleBetween = queue.busy;
          const wave2 = await Promise.all([
            queue.run(async () => 3),
            queue.run(async () => 4),
          ]);
          await Promise.resolve();
          await Promise.resolve();
          return {
            wave1,
            idleBetween,
            wave2,
            idleAfter: queue.busy,
          };
        }

        // concurrent-schedule-interleaving-never-overlaps
        const scheduler = scheduleFrom([2, 0, 1, 0]);
        let active = 0;
        let maxActive = 0;
        const order: string[] = [];
        let allSettled = false;
        const jobs = ["j0", "j1", "j2", "j3"].map((name) =>
          queue.run(async () => {
            active += 1;
            if (active > maxActive) maxActive = active;
            order.push(name);
            await scheduler.schedule(undefined, `${name}-body`, name);
            active -= 1;
          })
        );
        const allJobs = Promise.all(jobs).finally(() => {
          allSettled = true;
        });
        allJobs.catch(() => undefined);
        for (let i = 0; !allSettled && i < 64; i += 1) {
          await scheduler.waitIdle();
          if (!allSettled) await nextImmediate();
        }
        await allJobs;
        await Promise.resolve();
        await Promise.resolve();
        return { maxActive, order, idleAfter: queue.busy };
      })();

      const settledInTime = await withinTurns(work, 200);
      if (!settledInTime) {
        work.catch(() => undefined);
        observe("error", "SavepointQueue stalled past 200 turns");
        return;
      }
      observe("result", await work);
    } catch (error) {
      observe(
        "error",
        error instanceof Error
          ? `${error.name}: ${error.message}`
          : String(error)
      );
    }
  },
  check: (_kind, observations, expected) => {
    const err = observations.find((o) => o.checkpoint === "error")?.value;
    if (err !== undefined) {
      return violation(
        "error",
        `SavepointQueue threw unexpectedly: ${String(err)}`,
        "SavepointQueue behavior matches contract"
      );
    }
    const actual = observations.find((o) => o.checkpoint === "result")?.value;
    return (
      differs(
        "result",
        "SavepointQueue behavior matches contract",
        actual,
        expected
      ) ?? pass
    );
  },
  calibrations: [
    {
      name: "rejects overlapping execution (maxActive > 1)",
      law: "SavepointQueue behavior matches contract",
      history: {
        enumerated: "concurrent-schedule-interleaving-never-overlaps",
      },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "result"
            ? {
                ...o,
                value: {
                  ...(o.value as Record<string, unknown>),
                  maxActive: 2,
                },
              }
            : o
        ),
    },
  ],
});

// =============================================================================
// 1. Nested `$transaction` Trees + Concurrent Savepoints + `settled` Oracle
// =============================================================================

interface NestedTxObserved {
  readonly rows: Record<string, number>;
  readonly reads: readonly (number | null)[];
  readonly settledKeys: readonly string[];
  readonly rootThrew: boolean;
  readonly events: readonly NestedTxState[];
}

oracleProperty<NestedTxHistory, NestedTxObserved>({
  id: "viborm.tx.nested-savepoints-tree",
  law: {
    statement:
      "Arbitrary nested $transaction trees (depth 1..4), caught/uncaught business and SQL errors, concurrent sibling savepoints, and settled durability callbacks match a pure snapshot-stack reference model identically across SQLite3, LibSQL, and PGlite.",
    authority:
      "docs/content/docs/client/transactions.mdx — nested savepoints and rollback. AGENTS.md — settled work after commit.",
    limits:
      "In-process providers only (SQLite3, LibSQL, PGlite); network/connection-drop indeterminate commits are outside credential-free scope.",
  },
  owns: [
    "src/drivers/shared/transactions.ts#runSavepoint",
    "src/drivers/savepoint-queue.ts",
    "src/drivers/driver-transaction-base.ts",
    "src/extensions/coordination.ts",
  ],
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
      settledKeys: snap.committedWrites.map((w) => w.key),
      rootThrew: snap.rootThrew,
      events: snap.events,
    };
  },
  driver: async (history, observe) => {
    try {
      const clients = await ensureDbClients();
      for (const dialect of ["sqlite3", "libsql", "pglite"] as const) {
        const base = clients[dialect];
        await base.ledger.deleteMany();
        await base.ledger.create({ data: { id: "a", amount: 1 } });

        const settledKeys: string[] = [];
        const tracker = extension(
          "tx-settled-tracker",
          call((c) => {
            const data = (c.args as { data?: { id?: string } }).data;
            const where = (c.args as { where?: { id?: string } }).where;
            const key = data?.id ?? where?.id;
            if (key) {
              settled(c, () => {
                settledKeys.push(key);
              });
            }
          }, target(writes))
        );
        const client = base.$extends(tracker) as unknown as TxClient;

        const outcome = await observeNestedTx(
          history,
          (reads, events) =>
            client.$transaction(async (tx) => {
              await execNestedTxSteps(tx, history.steps, reads, events);
            }),
          settledKeys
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
          settledKeys,
          ...outcome,
        } satisfies NestedTxObserved);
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
  check: (_history, observations, expected) => {
    // Compare completed providers first. A later provider error must not mask
    // the first observable divergence from the reference stack.
    for (const dialect of ["sqlite3", "libsql", "pglite"] as const) {
      const actual = observations.find((o) => o.checkpoint === dialect)?.value;
      if (actual === undefined) {
        const err = observations.find((o) => o.checkpoint === "error")?.value;
        return violation(
          "error",
          `missing ${dialect} transaction outcome: ${String(err)}`,
          "nested savepoints complete"
        );
      }
      const diff = differs(
        dialect,
        `${dialect} nested savepoints match reference stack`,
        actual,
        expected
      );
      if (diff) return diff;
    }
    return pass;
  },
  calibrations: [
    {
      name: "rejects leaked settled callback from rolled-back inner savepoint",
      law: "pglite nested savepoints match reference stack",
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
                  ...(o.value as NestedTxObserved),
                  settledKeys: ["b", "c"],
                },
              }
            : o
        ),
    },
  ],
});

// =============================================================================
// 2. Root Concurrency, Nested Batch, Closed `tx`, and Rollback-Only Oracle
// =============================================================================

// SQLite names this exact physical key. A generic uniqueness refusal from
// another statement must not qualify as the expected duplicate.
function requireLedgerDuplicate(error: unknown, dialect: Dialect): void {
  if (
    !(error instanceof UniqueConstraintError) ||
    error.code !== VibORMErrorCode.UNIQUE_CONSTRAINT ||
    (dialect === "sqlite3" &&
      (error.meta.table !== "ledger" ||
        error.meta.columns?.length !== 1 ||
        error.meta.columns[0] !== "id"))
  )
    throw error;
}

type TxLifecycleCase =
  | "raw-and-method-settled-after-commit-only"
  | "concurrent-root-transactions-serialize-cleanly"
  | "nested-array-batch-inside-callback-commit-and-rollback"
  | "stale-tx-handle-after-callback-completes-is-refused"
  | "caught-root-sql-error-marks-tx-aborted-and-rolls-back";

const TX_LIFECYCLE_CASES: readonly TxLifecycleCase[] = [
  "raw-and-method-settled-after-commit-only",
  "concurrent-root-transactions-serialize-cleanly",
  "nested-array-batch-inside-callback-commit-and-rollback",
  "stale-tx-handle-after-callback-completes-is-refused",
  "caught-root-sql-error-marks-tx-aborted-and-rolls-back",
];

function expectedLifecycleCase(kind: TxLifecycleCase): unknown {
  switch (kind) {
    case "raw-and-method-settled-after-commit-only":
      return {
        events: ["body-end", "raw:committed", "method:committed", "resolved"],
        duplicateRefused: true,
        rows: { a: 2 },
      };
    case "concurrent-root-transactions-serialize-cleanly":
      return {
        maxActiveRootTx: 1,
        rows: { a: 1, t1: 10, t2: 20 },
      };
    case "nested-array-batch-inside-callback-commit-and-rollback":
      return {
        commitRows: { a: 1, b: 2, c: 3 },
        innerBatchFailed: true,
        afterCaughtInnerBatch: { a: 1, b: 2, c: 3, outer: 7 },
      };
    case "stale-tx-handle-after-callback-completes-is-refused":
      return {
        staleRejected: true,
        rows: { a: 1, ok: 5 },
      };
    case "caught-root-sql-error-marks-tx-aborted-and-rolls-back":
      return {
        firstSqlFailed: true,
        followUpRejected: true,
        txRejected: true,
        rows: { a: 1 },
      };
    default: {
      const exhaustive: never = kind;
      return exhaustive;
    }
  }
}

oracleProperty<TxLifecycleCase, unknown>({
  id: "viborm.tx.lifecycle-and-concurrency",
  law: {
    statement:
      "On SQLite3, LibSQL and PGlite, two concurrent root callbacks run without overlap and nested arrays commit or roll back as a unit. Raw write and method listeners fire in order after the successful callback and stay silent on rollback. A stale handle refuses a write and catching a duplicate key at the root leaves the transaction rollback-only.",
    authority:
      "docs/content/docs/client/transactions.mdx — Nested transactions, Use only the supplied transaction client, Error handling; docs/architecture/v1-remediation/drivers.md — Last concrete transport followthrough; docs/content/docs/extensions/create.mdx — Act after the commit: settled",
    limits:
      "Root scheduling and stale-handle diagnostics are provider probes. Calls through the originating client inside a callback fall outside the portable contract. Single-connection in-process providers (SQLite3, LibSQL, PGlite); multi-connection pool contention is out of scope.",
  },
  owns: [
    "src/drivers/savepoint-queue.ts",
    "src/drivers/driver.ts",
    "src/drivers/driver-transaction-base.ts",
    "src/drivers/libsql/index.ts",
    "src/drivers/error-mapping.ts",
    "src/extensions/settled.ts",
    "src/drivers/driver-instrumentation.ts",
    "src/drivers/shared/transactions.ts",
  ],
  histories: {
    enumerated: TX_LIFECYCLE_CASES,
    states: [
      "rootTxSerialized",
      "nestedArrayBatchRolledBack",
      "staleTxRefused",
      "abortedRootTxRolledBack",
    ],
  },
  reached: (kind, trace) => {
    const pg = trace.find((o) => o.checkpoint === "pglite")?.value as
      | Record<string, unknown>
      | undefined;
    if (!pg) return [];
    if (
      kind === "concurrent-root-transactions-serialize-cleanly" &&
      pg.maxActiveRootTx === 1
    ) {
      return ["rootTxSerialized"];
    }
    if (
      kind === "nested-array-batch-inside-callback-commit-and-rollback" &&
      pg.innerBatchFailed === true
    ) {
      return ["nestedArrayBatchRolledBack"];
    }
    if (
      kind === "stale-tx-handle-after-callback-completes-is-refused" &&
      pg.staleRejected === true
    ) {
      return ["staleTxRefused"];
    }
    if (
      kind === "caught-root-sql-error-marks-tx-aborted-and-rolls-back" &&
      pg.followUpRejected === true &&
      pg.txRejected === true
    ) {
      return ["abortedRootTxRolledBack"];
    }
    return [];
  },
  label: (c) => c,
  model: expectedLifecycleCase,
  driver: async (kind, observe) => {
    try {
      const clients = await ensureDbClients();
      for (const dialect of ["sqlite3", "libsql", "pglite"] as const) {
        const base = clients[dialect];
        const snap = await (async () => {
          await base.ledger.deleteMany();
          await base.ledger.create({ data: { id: "a", amount: 1 } });

          const readMap = async () => {
            const all = await base.ledger.findMany({
              orderBy: { id: "asc" },
            });
            const out: Record<string, number> = {};
            for (const r of all) out[r.id] = r.amount;
            return out;
          };

          if (kind === "raw-and-method-settled-after-commit-only") {
            const events: string[] = [];
            const client = base.$extends(
              extension(
                "transaction-listeners",
                around((c) => {
                  if (c.kind !== "raw") return;
                  settled(c, ({ certainty }) => {
                    events.push(`raw:${certainty}`);
                  });
                }),
                methods((scope) => ({
                  $notify: () =>
                    settled(scope, ({ certainty }) => {
                      events.push(`method:${certainty}`);
                    }),
                }))
              )
            );
            const increment = 'UPDATE "ledger" SET "amount" = "amount" + 1';
            await client.$transaction(async (tx) => {
              await tx.$executeRawUnsafe(increment);
              await tx.$notify();
              events.push("body-end");
            });
            events.push("resolved");
            let duplicateRefused = false;
            try {
              await client.$transaction(async (tx) => {
                await tx.$executeRawUnsafe(increment);
                await tx.$notify();
                await tx.ledger.create({ data: { id: "a", amount: 99 } });
              });
            } catch (error) {
              requireLedgerDuplicate(error, dialect);
              duplicateRefused = true;
            }
            return { events, duplicateRefused, rows: await readMap() };
          }

          if (kind === "concurrent-root-transactions-serialize-cleanly") {
            let active = 0;
            let maxActiveRootTx = 0;
            const nextTick = () => new Promise<void>((r) => setImmediate(r));
            await Promise.all([
              base.$transaction(async (tx) => {
                active += 1;
                if (active > maxActiveRootTx) maxActiveRootTx = active;
                await tx.ledger.create({ data: { id: "t1", amount: 10 } });
                await nextTick();
                active -= 1;
              }),
              base.$transaction(async (tx) => {
                active += 1;
                if (active > maxActiveRootTx) maxActiveRootTx = active;
                await tx.ledger.create({ data: { id: "t2", amount: 20 } });
                await nextTick();
                active -= 1;
              }),
            ]);
            return { maxActiveRootTx, rows: await readMap() };
          }

          if (
            kind === "nested-array-batch-inside-callback-commit-and-rollback"
          ) {
            await base.$transaction(async (tx) => {
              await tx.$transaction([
                tx.ledger.create({ data: { id: "b", amount: 2 } }),
                tx.ledger.create({ data: { id: "c", amount: 3 } }),
              ]);
            });
            const commitRows = await readMap();

            let innerBatchFailed = false;
            await base.$transaction(async (tx) => {
              await tx.ledger.create({ data: { id: "outer", amount: 7 } });
              try {
                await tx.$transaction([
                  tx.ledger.create({ data: { id: "rolled", amount: 9 } }),
                  tx.ledger.create({ data: { id: "a", amount: 99 } }),
                ]);
              } catch (error) {
                requireLedgerDuplicate(error, dialect);
                innerBatchFailed = true;
              }
            });
            return {
              commitRows,
              innerBatchFailed,
              afterCaughtInnerBatch: await readMap(),
            };
          }

          if (kind === "stale-tx-handle-after-callback-completes-is-refused") {
            let leakedTx: unknown;
            await base.$transaction(async (tx) => {
              leakedTx = tx;
              await tx.ledger.create({ data: { id: "ok", amount: 5 } });
            });
            let staleRejected = false;
            try {
              await (leakedTx as TxClient).ledger.create({
                data: { id: "late", amount: 99 },
              });
            } catch (error) {
              if (
                !(
                  error instanceof TransactionError &&
                  error.code === VibORMErrorCode.TRANSACTION_FAILED &&
                  error.message.endsWith("transaction is closed.")
                )
              )
                throw error;
              staleRejected = true;
            }
            return { staleRejected, rows: await readMap() };
          }

          // caught-root-sql-error-marks-tx-aborted-and-rolls-back
          let firstSqlFailed = false;
          let followUpRejected = false;
          let txRejected = false;
          try {
            await base.$transaction(async (tx) => {
              await tx.ledger.create({ data: { id: "before", amount: 2 } });
              try {
                await tx.ledger.create({ data: { id: "a", amount: 99 } });
              } catch (error) {
                requireLedgerDuplicate(error, dialect);
                firstSqlFailed = true;
              }
              try {
                await tx.ledger.create({ data: { id: "after", amount: 3 } });
              } catch (error) {
                if (
                  !(
                    error instanceof TransactionError &&
                    error.code === VibORMErrorCode.TRANSACTION_FAILED &&
                    error.message.endsWith("transaction is rollback-only.")
                  )
                )
                  throw error;
                followUpRejected = true;
              }
            });
          } catch (error) {
            requireLedgerDuplicate(error, dialect);
            txRejected = true;
          }
          return {
            firstSqlFailed,
            followUpRejected,
            txRejected,
            rows: await readMap(),
          };
        })();
        observe(dialect, snap);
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
  check: (_kind, observations, expected) => {
    const err = observations.find((o) => o.checkpoint === "error")?.value;
    if (err !== undefined) {
      return violation(
        "error",
        `tx lifecycle failure: ${String(err)}`,
        "tx lifecycle matches contract"
      );
    }
    for (const dialect of ["sqlite3", "libsql", "pglite"] as const) {
      const actual = observations.find((o) => o.checkpoint === dialect)?.value;
      const diff = differs(
        dialect,
        `${dialect} tx lifecycle matches contract`,
        actual,
        expected
      );
      if (diff) return diff;
    }
    return pass;
  },
  calibrations: [
    {
      name: "rejects concurrent root transactions overlapping (maxActiveRootTx > 1)",
      law: "pglite tx lifecycle matches contract",
      history: {
        enumerated: "concurrent-root-transactions-serialize-cleanly",
      },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "pglite"
            ? {
                ...o,
                value: {
                  ...(o.value as Record<string, unknown>),
                  maxActiveRootTx: 2,
                },
              }
            : o
        ),
    },
  ],
});

class RefusingConnection extends SQLite3Driver {
  protected override async initClient(): Promise<never> {
    throw new Error("controlled initialization failure");
  }
}

oracleProperty<"private" | "disclosed", unknown>({
  id: "viborm.tx.provider-failure-boundaries",
  law: {
    statement:
      "Connection failures expose the trusted callsite and failed statements expose parameters only when selected. A local libSQL BUSY quarantines a borrowed client across disconnect. Its owner retains the open handle and later attempts are refused before dispatch with the driver named.",
    authority:
      "AGENTS.md driver ownership, tests/providers/local/libsql-busy-transaction.test.ts and src/instrumentation/AGENTS.md diagnostic disclosure",
    limits:
      "A controlled initialization failure and one injected SQLITE_BUSY on an in-memory client. No real lock contention, remote transport or timeout.",
  },
  owns: [
    "src/drivers/driver-instrumentation.ts",
    "src/drivers/libsql/index.ts",
  ],
  histories: {
    enumerated: ["private", "disclosed"],
    states: ["borrowedClientQuarantined"],
  },
  reached: (_kind, trace, expected) =>
    trace.some(
      (o) =>
        o.checkpoint === "failures" &&
        !differs("failures", "provider failure boundaries", o.value, expected)
    )
      ? ["borrowedClientQuarantined"]
      : [],
  label: (kind) => kind,
  model: (kind) => ({
    connection: kind === "disclosed" ? "fixture frame" : null,
    contention: kind === "disclosed" ? ["probe"] : null,
    closed: false,
    refusedBy: "libsql",
    sends: 1,
  }),
  driver: async (kind, observe) => {
    const disclose = kind === "disclosed";
    const chain = appendExtension(
      undefined,
      instrumentation({
        diagnostics: {
          includeCallsite: disclose,
          includeParams: disclose,
        },
      }),
      {}
    );
    const context = createExecutionContext(
      { operation: "execute" },
      () => "fixture",
      chain,
      "fixture frame"
    );
    const unavailable = new RefusingConnection();
    let connection: unknown = "unexpected success";
    try {
      await unavailable._connect(context);
    } catch (error) {
      if (
        !(
          error instanceof ConnectionError &&
          error.code === VibORMErrorCode.CONNECTION_FAILED
        )
      )
        throw error;
      connection = error.meta.callsite ?? null;
    } finally {
      await unavailable.disconnect();
    }

    const transport = openLibSQL({ url: "file::memory:" });
    const driver = new LibSQLDriver({ client: transport });
    const execute = vi
      .spyOn(transport, "execute")
      .mockRejectedValueOnce(
        Object.assign(new Error("locked"), { code: "SQLITE_BUSY" })
      );
    try {
      let contention: unknown = "unexpected success";
      try {
        await driver._executeRaw("SELECT ?", ["probe"], context);
      } catch (error) {
        if (
          !(
            error instanceof TransactionError &&
            error.code === VibORMErrorCode.TRANSACTION_CONTENTION &&
            error.meta.providerCode === "SQLITE_BUSY"
          )
        )
          throw error;
        contention = error.meta.params ?? null;
      }
      await driver.disconnect();
      let refusedBy: unknown = "unexpected success";
      if (!transport.closed) {
        try {
          await driver._executeRaw("SELECT 1");
        } catch (error) {
          if (
            !(
              error instanceof ConnectionError &&
              error.code === VibORMErrorCode.CONNECTION_CLOSED
            )
          )
            throw error;
          refusedBy = error.meta.driver ?? null;
        }
      }
      observe("failures", {
        connection,
        contention,
        closed: transport.closed,
        refusedBy,
        sends: execute.mock.calls.length,
      });
    } finally {
      execute.mockRestore();
      await driver.disconnect();
      if (!transport.closed) transport.close();
    }
  },
  check: (_kind, trace, expected) =>
    differs(
      "failures",
      "provider failure boundaries",
      trace.find((o) => o.checkpoint === "failures")?.value,
      expected
    ) ?? pass,
  calibrations: [
    {
      name: "private parameters remain hidden even after a provider failure",
      law: "provider failure boundaries",
      history: { enumerated: "private" },
      corrupt: (trace) =>
        trace.map((o) => ({
          ...o,
          value: {
            connection: null,
            contention: ["probe"],
            closed: false,
            refusedBy: "libsql",
            sends: 1,
          },
        })),
    },
  ],
});

type ProviderCase = "committed" | "rejected" | "provider returned early";

const providerEvents: Record<ProviderCase, readonly string[]> = {
  committed: ["start", "finish", "ready", "commit", "application value"],
  rejected: ["start", "finish", "callback failure"],
  "provider returned early": [
    "start",
    "close",
    "finish",
    "callback failure with both provider violations",
  ],
};

oracleProperty<ProviderCase, readonly string[]>({
  id: "viborm.tx.provider-managed-lifecycle",
  law: {
    statement:
      "A managed provider publishes the callback result only after commitment. A faithful rejection preserves identity without closing. Early resolution closes once, drains the callback and retains its failure as primary with both violations attached (premature completion and success despite rejection).",
    authority:
      "tests/contracts/drivers/provider-managed-transaction.core.test.ts and ELEGANCE.md §8",
    limits:
      "Controlled provider with one callback, successful close and no provider retry.",
  },
  owns: ["src/drivers/shared/transactions.ts"],
  histories: {
    enumerated: ["committed", "rejected", "provider returned early"],
    states: ["drainedAfterClose"],
  },
  reached: (kind, trace) =>
    kind === "provider returned early" &&
    trace.some(
      (o) =>
        o.checkpoint === "events" &&
        !differs(
          "events",
          "provider callback lifetime",
          o.value,
          providerEvents[kind]
        )
    )
      ? ["drainedAfterClose"]
      : [],
  label: (kind) => kind,
  model: (kind) => providerEvents[kind],
  driver: async (kind, observe) => {
    const events: string[] = [];
    const failure = new Error("callback failure");
    let release!: () => void;
    const closed = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      const value = await runProviderManagedTransaction<string, null>({
        run: async (invoke) => {
          const pending = invoke(null);
          if (kind !== "provider returned early") await pending;
          return "provider value";
        },
        callback: async () => {
          events.push("start");
          if (kind === "provider returned early") await closed;
          events.push("finish");
          if (kind !== "committed") throw failure;
          return "application value";
        },
        close: () => {
          events.push("close");
          release();
        },
        phases: {
          readyToCommit: () => events.push("ready"),
          committed: () => events.push("commit"),
        },
      });
      events.push(value);
    } catch (error) {
      if (error === failure) events.push("callback failure");
      else if (
        error instanceof AggregateError &&
        error.cause === failure &&
        error.errors.length > 1 &&
        error.errors[0] === failure &&
        error.errors
          .slice(1)
          .every(
            (secondary: unknown) =>
              secondary instanceof ProviderTransactionContractError &&
              secondary.code === VibORMErrorCode.TRANSACTION_FAILED
          )
      ) {
        events.push(
          error.errors.length === 3 &&
            error.errors[1].message.includes(
              "completed before callback settled"
            ) &&
            error.errors[2].message.includes("resolved after callback rejected")
            ? "callback failure with both provider violations"
            : "unexpected provider violations"
        );
      } else if (
        error instanceof ProviderTransactionContractError &&
        error.code === VibORMErrorCode.TRANSACTION_FAILED
      ) {
        events.push("provider violation alone");
      } else throw error;
    } finally {
      release();
    }
    observe("events", [...events]);
  },
  check: (_kind, trace, expected) =>
    differs(
      "events",
      "provider callback lifetime",
      trace.find((o) => o.checkpoint === "events")?.value,
      expected
    ) ?? pass,
  calibrations: [
    {
      name: "detects a lost callback failure after premature provider success",
      law: "provider callback lifetime",
      history: { enumerated: "provider returned early" },
      corrupt: (trace) =>
        trace.map((o) => ({
          ...o,
          value: ["start", "close", "finish", "provider violation alone"],
        })),
    },
  ],
});

// =============================================================================
// 3b. Isolated Clocked `QueueWaitBound` Oracle
// =============================================================================

type WaitBoundCase =
  | "driver-max-wait-and-nested-timeout"
  | "wait-bound-timeout-abandons-queued-job-without-calling-fn"
  | "wait-bound-started-in-time-clears-timer-and-succeeds";

const WAIT_BOUND_CASES: readonly WaitBoundCase[] = [
  "driver-max-wait-and-nested-timeout",
  "wait-bound-timeout-abandons-queued-job-without-calling-fn",
  "wait-bound-started-in-time-clears-timer-and-succeeds",
];

oracleProperty<WaitBoundCase, unknown>({
  id: "viborm.tx.savepoint-queue-wait-bound",
  law: {
    statement:
      "A job still queued when maxWaitMs expires rejects without running and later work proceeds. A job that starts within the bound can finish after the deadline without timing out. SQLite3 forwards maxWait to the root queue and allows a nested callback to finish within its own timeout.",
    authority:
      "docs/content/docs/client/transactions.mdx — maxWait, Nested transactions",
    limits:
      "The test observes job outcomes without inspecting timer cleanup. Public maxWait bounds acquisition before BEGIN and is refused for nested transactions. Clocked property isolated from the rest of the file so non-timer oracles retain oracle-gaps work bounds.",
  },
  owns: [
    "src/drivers/savepoint-queue.ts",
    "src/drivers/driver-transaction-base.ts",
    "src/drivers/driver.ts",
  ],
  histories: {
    enumerated: WAIT_BOUND_CASES,
    states: ["waitBoundAbandoned", "waitBoundStartedInTime"],
  },
  reached: (kind, trace) => {
    const val = trace.find((o) => o.checkpoint === "result")?.value as
      | Record<string, unknown>
      | undefined;
    if (!val) return [];
    if (
      kind === "wait-bound-timeout-abandons-queued-job-without-calling-fn" &&
      val.abandonedFnCalled === false &&
      val.successorResult === "still-ran"
    ) {
      return ["waitBoundAbandoned"];
    }
    if (
      kind === "wait-bound-started-in-time-clears-timer-and-succeeds" &&
      val.result === "finished-after-bound-once-started"
    ) {
      return ["waitBoundStartedInTime"];
    }
    return [];
  },
  label: (c) => c,
  model: (kind) =>
    kind === "driver-max-wait-and-nested-timeout"
      ? { timedOut: true, starts: 0, nested: "finished" }
      : kind === "wait-bound-timeout-abandons-queued-job-without-calling-fn"
        ? {
            timedOutError: "waited-too-long",
            abandonedFnCalled: false,
            successorResult: "still-ran",
            idleAfter: false,
          }
        : {
            result: "finished-after-bound-once-started",
            idleAfter: false,
          },
  driver: async (kind, observe) => {
    try {
      if (kind === "driver-max-wait-and-nested-timeout") {
        const driver = new SQLite3Driver();
        try {
          let starts = 0;
          let timedOut = false;
          let release!: () => void;
          const gate = new Promise<void>((resolve) => {
            release = resolve;
          });
          const holder = driver._transaction(() => gate);
          const queued = driver._transaction(
            async () => {
              starts++;
            },
            { maxWait: 5 }
          );
          // A missing wait bound must produce evidence, never hang the test.
          const fallback = setTimeout(release, 100);
          try {
            await queued;
          } catch (error) {
            if (
              !(
                error instanceof TransactionError &&
                error.code === VibORMErrorCode.TRANSACTION_TIMEOUT &&
                error.message.includes("maxWait")
              )
            )
              throw error;
            timedOut = true;
          } finally {
            clearTimeout(fallback);
            release();
            await holder;
          }
          const nested = await driver.withTransaction(async (tx) => {
            try {
              return await tx.withTransaction(async () => "finished", {
                timeout: 5000,
              });
            } catch (error) {
              if (
                !(
                  error instanceof UnsupportedOperationError &&
                  error.code === VibORMErrorCode.UNSUPPORTED_OPERATION
                )
              )
                throw error;
              return "unsupported";
            }
          });
          observe("result", { timedOut, starts, nested });
        } finally {
          await driver.disconnect();
        }
        return;
      }
      const queue = new SavepointQueue();
      if (
        kind === "wait-bound-timeout-abandons-queued-job-without-calling-fn"
      ) {
        let releaseFirst!: () => void;
        const blocker = new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
        let abandonedFnCalled = false;
        const wait: QueueWaitBound = {
          maxWaitMs: 15,
          onMaxWaitExceeded: () => new Error("waited-too-long"),
        };

        const p1 = queue.run(async () => {
          await blocker;
          return "first";
        });
        const p2 = queue.run(async () => {
          abandonedFnCalled = true;
          return "should-not-run";
        }, wait);
        const p3 = queue.run(async () => "still-ran");

        let timedOutError = "";
        let guardTimer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            p2,
            new Promise<never>((_, reject) => {
              guardTimer = setTimeout(() => {
                reject(new Error("wait-bound-never-timed-out"));
              }, 250);
            }),
          ]);
        } catch (e) {
          timedOutError = e instanceof Error ? e.message : String(e);
        } finally {
          if (guardTimer) clearTimeout(guardTimer);
          releaseFirst();
        }
        p2.catch(() => undefined);
        await p1;
        const successorResult = await p3;
        await Promise.resolve();
        await Promise.resolve();
        observe("result", {
          timedOutError,
          abandonedFnCalled,
          successorResult,
          idleAfter: queue.busy,
        });
        return;
      }

      const wait: QueueWaitBound = {
        maxWaitMs: 20,
        onMaxWaitExceeded: () => new Error("spurious-timeout"),
      };
      const p1 = queue.run(async () => {
        await new Promise((r) => setTimeout(r, 2));
      });
      const p2 = queue.run(async () => {
        await new Promise((r) => setTimeout(r, 40));
        return "finished-after-bound-once-started";
      }, wait);
      await p1;
      const res = await p2;
      await Promise.resolve();
      await Promise.resolve();
      observe("result", { result: res, idleAfter: queue.busy });
    } catch (error) {
      observe(
        "error",
        error instanceof Error
          ? `${error.name}: ${error.message}`
          : String(error)
      );
    }
  },
  check: (_kind, observations, expected) => {
    const err = observations.find((o) => o.checkpoint === "error")?.value;
    if (err !== undefined) {
      return violation(
        "error",
        `QueueWaitBound threw unexpectedly: ${String(err)}`,
        "QueueWaitBound matches contract"
      );
    }
    const actual = observations.find((o) => o.checkpoint === "result")?.value;
    return (
      differs("result", "QueueWaitBound matches contract", actual, expected) ??
      pass
    );
  },
  calibrations: [
    {
      name: "rejects invoking fn on an abandoned job",
      law: "QueueWaitBound matches contract",
      history: {
        enumerated: "wait-bound-timeout-abandons-queued-job-without-calling-fn",
      },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "result"
            ? {
                ...o,
                value: {
                  ...(o.value as Record<string, unknown>),
                  abandonedFnCalled: true,
                },
              }
            : o
        ),
    },
  ],
});

// =============================================================================
// 4. End-to-End Array Transaction Batches & `array-admission.ts` Oracle
// =============================================================================

type ArrayBatchCase =
  | "empty-batch-returns-empty-array"
  | "plain-batch-commit-and-mid-batch-rollback-atomicity"
  | "watch-only-stageArray-mixed-reads-writes-commit-and-rollback"
  | "around-admitArray-mixed-intercepted-and-unintercepted-commit"
  | "around-async-refusal-stops-batch-before-any-driver-statement"
  | "around-multi-member-refusal-reports-first-and-zero-driver-statements"
  | "around-peer-cleanup-failure-collected-in-member-order"
  | "around-double-run-refused-before-any-driver-statement"
  | "around-same-turn-reject-after-run-aborts-before-driver-statement"
  | "around-settled-observes-committed-certainty";

const ARRAY_BATCH_CASES: readonly ArrayBatchCase[] = [
  "empty-batch-returns-empty-array",
  "plain-batch-commit-and-mid-batch-rollback-atomicity",
  "watch-only-stageArray-mixed-reads-writes-commit-and-rollback",
  "around-admitArray-mixed-intercepted-and-unintercepted-commit",
  "around-async-refusal-stops-batch-before-any-driver-statement",
  "around-multi-member-refusal-reports-first-and-zero-driver-statements",
  "around-peer-cleanup-failure-collected-in-member-order",
  "around-double-run-refused-before-any-driver-statement",
  "around-same-turn-reject-after-run-aborts-before-driver-statement",
  "around-settled-observes-committed-certainty",
];

function expectedArrayBatchOutcome(kind: ArrayBatchCase): unknown {
  switch (kind) {
    case "empty-batch-returns-empty-array":
      return { res: [], rows: ["a"] };
    case "plain-batch-commit-and-mid-batch-rollback-atomicity":
      return {
        afterCommit: ["a", "b", "c"],
        rollbackFailed: true,
        afterRollback: ["a", "b", "c"],
      };
    case "watch-only-stageArray-mixed-reads-writes-commit-and-rollback":
      return {
        commitRows: ["a", "b", "c"],
        commitReadAmount: 1,
        commitCreatedIds: ["b", "c"],
        commitSettledCount: 2,
        commitSettledCertainties: ["committed", "committed"],
        rollbackFailed: true,
        rollbackRows: ["a", "b", "c"],
        rollbackSettledCount: 0,
        unhandledRejections: 0,
      };
    case "around-admitArray-mixed-intercepted-and-unintercepted-commit":
      return {
        enteredOrder: ["w1", "w2"],
        readAmount: 1,
        createdIds: ["w1", "w2"],
        rows: ["a", "w1", "w2"],
        settledCertainties: ["committed", "committed"],
      };
    case "around-async-refusal-stops-batch-before-any-driver-statement":
      return {
        refused: true,
        errorMessage: "refused-second-member",
        firstEntered: true,
        driverStatements: 0,
        rowsUnchanged: ["a"],
        settledCount: 0,
      };
    case "around-multi-member-refusal-reports-first-and-zero-driver-statements":
      return {
        distinctErrorMessages: [
          "refused-first-member",
          "refused-second-member",
        ],
        distinctDriverStatements: 0,
        sharedIsAggregate: false,
        sharedErrorMessage: "shared-refusal",
        sharedDriverStatements: 0,
        rowsUnchanged: ["a"],
      };
    case "around-peer-cleanup-failure-collected-in-member-order":
      return {
        errorMessages: ["trigger-refusal"],
        cleanupFinishedBeforeReject: true,
        driverStatements: 0,
        rowsUnchanged: ["a"],
      };
    case "around-double-run-refused-before-any-driver-statement":
      return {
        refused: true,
        driverStatements: 0,
        rowsUnchanged: ["a"],
      };
    case "around-same-turn-reject-after-run-aborts-before-driver-statement":
      return {
        refused: true,
        errorMessage: "same-turn-reject",
        driverStatements: 0,
        rowsUnchanged: ["a"],
      };
    case "around-settled-observes-committed-certainty":
      return {
        certainties: ["committed"],
        rows: ["a", "s1"],
      };
    default: {
      const exhaustive: never = kind;
      return exhaustive;
    }
  }
}

oracleProperty<ArrayBatchCase, unknown>({
  id: "viborm.tx.array-batches-admission",
  law: {
    statement:
      "$transaction([...]) batches preserve atomicity across SQLite3, LibSQL, and PGlite, stage write-only extensions without waiting (stageArray) while preserving member return values, and admit all around-intercepted members before any driver statement executes so async refusals, multi-member refusals, double run(), or same-turn rejections abort cleanly with zero driver effects.",
    authority:
      "src/extensions/array-admission.ts & AGENTS.md Rule 5/6 — array admission latch and staged write notifications",
    limits:
      "Classified survivors on src/extensions/array-admission.ts (all equivalent at the public $transaction([...]) boundary or owned by unit contract tests/contracts/public-client/extensions/array-admission.core.test.ts): L54 `stageArray` `registration === undefined` -> `false` (allocation optimization skipping executeRegisteredQuery on un-registered reads); L71 `query.catch(ignore)` -> `;` (suppresses detached rejection warning on unread trailing members); L114 `remaining === 0` (`executeArrayTransaction` short-circuits empty arrays before calling `admitArray`; unit-tested directly); L119/L159 `!failures.includes`/`!reported.includes` (equivalent through `combineArrayFailures` deduplication; unit-tested directly); L136 `readCommitCertainty` (only differs on indeterminate `may-have-committed` network failures outside in-process providers); L140-141 synchronous `start()` throw (unreachable via async `executePreparedQuery`; unit-tested directly); L150 `await Promise.resolve()` -> `await undefined` (equivalent single-microtask turn under ECMAScript Await semantics).",
  },
  owns: [
    "src/extensions/array-admission.ts",
    "src/extensions/settled.ts",
    "src/extensions/watch-part.ts",
  ],
  histories: {
    enumerated: ARRAY_BATCH_CASES,
    states: [
      "emptyBatchShortCircuit",
      "plainBatchRollbackAtomicity",
      "watchOnlyStageArray",
      "aroundAdmitArrayCommitted",
      "aroundRefusalZeroDriverEffects",
      "aroundDoubleRunOrSameTurnAbort",
    ],
  },
  reached: (kind, trace) => {
    const pg = trace.find((o) => o.checkpoint === "pglite")?.value as
      | Record<string, unknown>
      | undefined;
    if (!pg) return [];
    if (kind === "empty-batch-returns-empty-array" && Array.isArray(pg.res)) {
      return ["emptyBatchShortCircuit"];
    }
    if (
      kind === "plain-batch-commit-and-mid-batch-rollback-atomicity" &&
      pg.rollbackFailed === true
    ) {
      return ["plainBatchRollbackAtomicity"];
    }
    if (
      kind === "watch-only-stageArray-mixed-reads-writes-commit-and-rollback" &&
      pg.commitSettledCount === 2 &&
      pg.rollbackSettledCount === 0
    ) {
      return ["watchOnlyStageArray"];
    }
    if (
      kind === "around-admitArray-mixed-intercepted-and-unintercepted-commit" &&
      Array.isArray(pg.settledCertainties) &&
      pg.settledCertainties.length === 2
    ) {
      return ["aroundAdmitArrayCommitted"];
    }
    if (
      (kind ===
        "around-async-refusal-stops-batch-before-any-driver-statement" &&
        pg.driverStatements === 0) ||
      (kind ===
        "around-multi-member-refusal-reports-first-and-zero-driver-statements" &&
        pg.distinctDriverStatements === 0 &&
        pg.sharedDriverStatements === 0)
    ) {
      return ["aroundRefusalZeroDriverEffects"];
    }
    if (
      (kind === "around-double-run-refused-before-any-driver-statement" ||
        kind ===
          "around-same-turn-reject-after-run-aborts-before-driver-statement") &&
      pg.refused === true &&
      pg.driverStatements === 0
    ) {
      return ["aroundDoubleRunOrSameTurnAbort"];
    }
    return [];
  },
  label: (c) => c,
  model: expectedArrayBatchOutcome,
  driver: async (kind, observe) => {
    try {
      const clients = await ensureDbClients();
      for (const dialect of ["sqlite3", "libsql", "pglite"] as const) {
        const base = clients[dialect];
        const snap = await (async () => {
          await base.ledger.deleteMany();
          await base.ledger.create({ data: { id: "a", amount: 1 } });

          const readIds = async () =>
            (await base.ledger.findMany({ orderBy: { id: "asc" } })).map(
              (r) => r.id
            );

          if (kind === "empty-batch-returns-empty-array") {
            const res = await base.$transaction([]);
            return { res, rows: await readIds() };
          }

          if (kind === "plain-batch-commit-and-mid-batch-rollback-atomicity") {
            await base.$transaction([
              base.ledger.create({ data: { id: "b", amount: 2 } }),
              base.ledger.create({ data: { id: "c", amount: 3 } }),
            ]);
            const afterCommit = await readIds();

            let rollbackFailed = false;
            try {
              await base.$transaction([
                base.ledger.create({ data: { id: "d", amount: 4 } }),
                base.ledger.create({ data: { id: "a", amount: 99 } }),
              ]);
            } catch (error) {
              requireLedgerDuplicate(error, dialect);
              rollbackFailed = true;
            }
            const afterRollback = await readIds();
            return { afterCommit, rollbackFailed, afterRollback };
          }

          if (
            kind ===
            "watch-only-stageArray-mixed-reads-writes-commit-and-rollback"
          ) {
            const certainties: string[] = [];
            const watchOnly = extension(
              "watch-only-stage",
              call((c) => {
                watch(c, { wants: () => true, rows: () => undefined });
                settled(c, (outcome) => {
                  certainties.push(outcome.certainty);
                });
              }, target(writes))
            );
            const client = base.$extends(watchOnly) as unknown as TxClient;

            const [readRow, createdB, createdC] = await client.$transaction([
              client.ledger.findUnique({ where: { id: "a" } }),
              client.ledger.create({ data: { id: "b", amount: 2 } }),
              client.ledger.create({ data: { id: "c", amount: 3 } }),
            ]);
            const commitRows = await readIds();
            const commitSettledCount = certainties.length;
            const commitSettledCertainties = [...certainties];

            certainties.length = 0;
            let unhandledRejections = 0;
            const onUnhandled = () => {
              unhandledRejections += 1;
            };
            process.on("unhandledRejection", onUnhandled);
            let rollbackFailed = false;
            try {
              await client.$transaction([
                client.ledger.findUnique({ where: { id: "a" } }),
                client.ledger.create({ data: { id: "a", amount: 99 } }),
                client.ledger.create({ data: { id: "d", amount: 4 } }),
              ]);
            } catch (error) {
              requireLedgerDuplicate(error, dialect);
              rollbackFailed = true;
            } finally {
              await new Promise<void>((r) => setImmediate(r));
              process.off("unhandledRejection", onUnhandled);
            }
            const rollbackRows = await readIds();
            return {
              commitRows,
              commitReadAmount: readRow?.amount ?? null,
              commitCreatedIds: [createdB?.id ?? null, createdC?.id ?? null],
              commitSettledCount,
              commitSettledCertainties,
              rollbackFailed,
              rollbackRows,
              rollbackSettledCount: certainties.length,
              unhandledRejections,
            };
          }

          if (
            kind ===
            "around-admitArray-mixed-intercepted-and-unintercepted-commit"
          ) {
            const enteredOrder: string[] = [];
            const settledCertainties: string[] = [];
            const aroundExt = extension(
              "around-admit",
              around((c) => {
                const id =
                  (c.args as { data?: { id?: string } }).data?.id ?? "?";
                settled(c, (o) => {
                  settledCertainties.push(o.certainty);
                });
                return async (run) => {
                  enteredOrder.push(id);
                  return await run();
                };
              }, target(writes))
            );
            const client = base.$extends(aroundExt) as unknown as TxClient;
            const [found, createdW1, createdW2] = await client.$transaction([
              client.ledger.findUnique({ where: { id: "a" } }),
              client.ledger.create({ data: { id: "w1", amount: 10 } }),
              client.ledger.create({ data: { id: "w2", amount: 20 } }),
            ]);
            return {
              enteredOrder,
              readAmount: found?.amount ?? null,
              createdIds: [createdW1?.id ?? null, createdW2?.id ?? null],
              rows: await readIds(),
              settledCertainties,
            };
          }

          if (
            kind ===
            "around-async-refusal-stops-batch-before-any-driver-statement"
          ) {
            let firstEntered = false;
            let settledCount = 0;
            const refusingExt = extension(
              "around-refuse",
              around((c) => {
                const id = (c.args as { data?: { id?: string } }).data?.id;
                settled(c, () => {
                  settledCount += 1;
                });
                return async (run) => {
                  if (id === "w1") {
                    firstEntered = true;
                    return await run();
                  }
                  await Promise.resolve();
                  throw new Error("refused-second-member");
                };
              }, target(writes))
            );
            const client = base.$extends(refusingExt) as unknown as TxClient;
            const countBefore = driverExecuteCounts[dialect];
            let refused = false;
            let errorMessage = "";
            try {
              await client.$transaction([
                client.ledger.create({ data: { id: "w1", amount: 10 } }),
                client.ledger.create({ data: { id: "w2", amount: 20 } }),
              ]);
            } catch (e) {
              refused = true;
              errorMessage = e instanceof Error ? e.message : String(e);
            }
            const driverStatements = driverExecuteCounts[dialect] - countBefore;
            return {
              refused,
              errorMessage,
              firstEntered,
              driverStatements,
              rowsUnchanged: await readIds(),
              settledCount,
            };
          }

          if (
            kind ===
            "around-multi-member-refusal-reports-first-and-zero-driver-statements"
          ) {
            const refusingExt = extension(
              "around-multi-refuse",
              around((c) => {
                const id = (c.args as { data?: { id?: string } }).data?.id;
                return async () => {
                  if (id === "w1") {
                    throw new Error("refused-first-member");
                  }
                  throw new Error("refused-second-member");
                };
              }, target(writes))
            );
            const client1 = base.$extends(refusingExt) as unknown as TxClient;
            const countBefore1 = driverExecuteCounts[dialect];
            let distinctErrorMessages: string[] = [];
            try {
              await client1.$transaction([
                client1.ledger.create({ data: { id: "w1", amount: 10 } }),
                client1.ledger.create({ data: { id: "w2", amount: 20 } }),
              ]);
            } catch (e) {
              distinctErrorMessages =
                e instanceof AggregateError
                  ? e.errors.map((x: unknown) =>
                      x instanceof Error ? x.message : String(x)
                    )
                  : [e instanceof Error ? e.message : String(e)];
            }
            const distinctDriverStatements =
              driverExecuteCounts[dialect] - countBefore1;

            // Same error instance thrown by two members must deduplicate
            // to a single error (not an AggregateError of duplicates).
            const sharedErr = new Error("shared-refusal");
            const sharedExt = extension(
              "around-shared-refuse",
              around(
                () => async () => {
                  throw sharedErr;
                },
                target(writes)
              )
            );
            const client2 = base.$extends(sharedExt) as unknown as TxClient;
            const countBefore2 = driverExecuteCounts[dialect];
            let sharedIsAggregate = false;
            let sharedErrorMessage = "";
            try {
              await client2.$transaction([
                client2.ledger.create({ data: { id: "w1", amount: 10 } }),
                client2.ledger.create({ data: { id: "w2", amount: 20 } }),
              ]);
            } catch (e) {
              sharedIsAggregate = e instanceof AggregateError;
              sharedErrorMessage = e instanceof Error ? e.message : String(e);
            }
            const sharedDriverStatements =
              driverExecuteCounts[dialect] - countBefore2;

            return {
              distinctErrorMessages,
              distinctDriverStatements,
              sharedIsAggregate,
              sharedErrorMessage,
              sharedDriverStatements,
              rowsUnchanged: await readIds(),
            };
          }

          if (
            kind === "around-peer-cleanup-failure-collected-in-member-order"
          ) {
            let cleanupFinished = false;
            const cleanupExt = extension(
              "around-peer-cleanup",
              around((c) => {
                const id = (c.args as { data?: { id?: string } }).data?.id;
                return async (run) => {
                  if (id === "w1") {
                    try {
                      return await run();
                    } finally {
                      await Promise.resolve();
                      await Promise.resolve();
                      cleanupFinished = true;
                    }
                  }
                  await Promise.resolve();
                  throw new Error("trigger-refusal");
                };
              }, target(writes))
            );
            const client = base.$extends(cleanupExt) as unknown as TxClient;
            const countBefore = driverExecuteCounts[dialect];
            let errorMessages: string[] = [];
            let cleanupFinishedBeforeReject = false;
            try {
              await client.$transaction([
                client.ledger.create({ data: { id: "w1", amount: 10 } }),
                client.ledger.create({ data: { id: "w2", amount: 20 } }),
              ]);
            } catch (e) {
              cleanupFinishedBeforeReject = cleanupFinished;
              errorMessages =
                e instanceof AggregateError
                  ? e.errors.map((x: unknown) =>
                      x instanceof Error ? x.message : String(x)
                    )
                  : [e instanceof Error ? e.message : String(e)];
            }
            const driverStatements = driverExecuteCounts[dialect] - countBefore;
            return {
              errorMessages,
              cleanupFinishedBeforeReject,
              driverStatements,
              rowsUnchanged: await readIds(),
            };
          }

          if (
            kind === "around-double-run-refused-before-any-driver-statement"
          ) {
            const doubleRunExt = extension(
              "around-double-run",
              around(
                () => async (run) => {
                  const p1 = run();
                  p1.catch(() => undefined);
                  await run();
                  return await p1;
                },
                target(writes)
              )
            );
            const client = base.$extends(doubleRunExt) as unknown as TxClient;
            const countBefore = driverExecuteCounts[dialect];
            let refused = false;
            try {
              await client.$transaction([
                client.ledger.create({ data: { id: "w1", amount: 10 } }),
                client.ledger.create({ data: { id: "w2", amount: 20 } }),
              ]);
            } catch (error) {
              if (
                !(
                  error instanceof AggregateError &&
                  error.errors.length === 2 &&
                  error.errors.every(
                    (cause: unknown) =>
                      cause instanceof QueryError &&
                      cause.code === VibORMErrorCode.QUERY_FAILED &&
                      cause.message.includes("called run() more than once")
                  )
                )
              )
                throw error;
              refused = true;
            }
            const driverStatements = driverExecuteCounts[dialect] - countBefore;
            return {
              refused,
              driverStatements,
              rowsUnchanged: await readIds(),
            };
          }

          if (
            kind ===
            "around-same-turn-reject-after-run-aborts-before-driver-statement"
          ) {
            const sameTurnRejectExt = extension(
              "around-same-turn-reject",
              around(
                () => (run) => {
                  const p = run();
                  p.catch(() => undefined);
                  return Promise.reject(new Error("same-turn-reject"));
                },
                target(writes)
              )
            );
            const client = base.$extends(
              sameTurnRejectExt
            ) as unknown as TxClient;
            const countBefore = driverExecuteCounts[dialect];
            let refused = false;
            let errorMessage = "";
            try {
              await client.$transaction([
                client.ledger.create({ data: { id: "w1", amount: 10 } }),
              ]);
            } catch (e) {
              refused = true;
              errorMessage = e instanceof Error ? e.message : String(e);
            }
            const driverStatements = driverExecuteCounts[dialect] - countBefore;
            return {
              refused,
              errorMessage,
              driverStatements,
              rowsUnchanged: await readIds(),
            };
          }

          // around-settled-observes-committed-certainty
          const certainties: string[] = [];
          const certExt = extension(
            "around-cert",
            around((c) => {
              settled(c, (o) => {
                certainties.push(o.certainty);
              });
              return async (run) => await run();
            }, target(writes))
          );
          const client = base.$extends(certExt) as unknown as TxClient;
          await client.$transaction([
            client.ledger.create({ data: { id: "s1", amount: 5 } }),
          ]);
          return { certainties, rows: await readIds() };
        })();
        observe(dialect, snap);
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
  check: (_kind, observations, expected) => {
    const err = observations.find((o) => o.checkpoint === "error")?.value;
    if (err !== undefined) {
      return violation(
        "error",
        `array batch threw unexpectedly: ${String(err)}`,
        "array batch matches contract"
      );
    }
    for (const dialect of ["sqlite3", "libsql", "pglite"] as const) {
      const actual = observations.find((o) => o.checkpoint === dialect)?.value;
      const diff = differs(
        dialect,
        `${dialect} array batch matches contract`,
        actual,
        expected
      );
      if (diff) return diff;
    }
    return pass;
  },
  calibrations: [
    {
      name: "rejects partial write leakage after mid-batch rollback",
      law: "sqlite3 array batch matches contract",
      history: {
        enumerated: "plain-batch-commit-and-mid-batch-rollback-atomicity",
      },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "sqlite3"
            ? {
                ...o,
                value: {
                  ...(o.value as Record<string, unknown>),
                  afterRollback: ["a", "b", "c", "d"],
                },
              }
            : o
        ),
    },
  ],
});

// =============================================================================
// 5. Gating SavepointQueue Adversarial Scheduling Oracle (Live SQLite3 + Queue)
// =============================================================================

type GatingSavepointScenario =
  | "liveConcurrentSavepointsCommitAndRollback"
  | "nestedConcurrentSavepoints"
  | "savepointQueueAdversarialWaves";

interface GatingSavepointHistory {
  readonly scenario: GatingSavepointScenario;
  readonly baseAmount: number;
  readonly choices: readonly number[];
}

const gatingSavepointArb: fc.Arbitrary<GatingSavepointHistory> = fc.record({
  scenario: fc.constantFrom<GatingSavepointScenario>(
    "liveConcurrentSavepointsCommitAndRollback",
    "nestedConcurrentSavepoints",
    "savepointQueueAdversarialWaves"
  ),
  baseAmount: fc.integer({ min: 1, max: 50 }),
  choices: fc.array(fc.integer({ min: 0, max: 7 }), {
    minLength: 8,
    maxLength: 24,
  }),
});

oracleProperty<GatingSavepointHistory, unknown>({
  id: "viborm.tx.gating-savepoint-queue-adversarial",
  law: {
    statement:
      "Under any deterministic interleaving of DB executions (GatingSQLiteDriver) and queued callbacks via scheduleFrom(choices), concurrent savepoints inside a live transaction never overlap, roll back failing siblings without leaking writes or poisoning committed siblings, and SavepointQueue drains multi-wave sync-throw and async-rejection sequences in strict FIFO order without leaving busy stuck.",
    authority:
      "src/drivers/savepoint-queue.ts and docs/content/docs/client/transactions.mdx — nested savepoints",
    limits:
      "Single-process SQLite3 with GatingSQLiteDriver and @tanstack/oracles scheduleFrom(choices) (plain-data replayable equivalent of fc.scheduler()).",
  },
  owns: ["src/drivers/savepoint-queue.ts", "src/drivers/sqlite3/index.ts"],
  histories: {
    arbitrary: gatingSavepointArb,
    runs: 30,
    fixedSeeds: [20_261_215],
    states: [
      "liveConcurrentSavepointsCommitAndRollback",
      "nestedConcurrentSavepoints",
      "savepointQueueAdversarialWaves",
    ],
    fixed: [
      {
        name: "live-concurrent-savepoints-interleaved",
        history: {
          scenario: "liveConcurrentSavepointsCommitAndRollback",
          baseAmount: 10,
          choices: [2, 0, 1, 3, 1, 0, 2, 0, 1, 0],
        },
      },
    ],
    constructed: [
      {
        name: "live-concurrent-commit-and-rollback",
        enters: ["liveConcurrentSavepointsCommitAndRollback"],
        build: () => ({
          scenario: "liveConcurrentSavepointsCommitAndRollback",
          baseAmount: 10,
          choices: [1, 0, 2, 1, 0, 1, 2, 0],
        }),
      },
      {
        name: "nested-concurrent-savepoints",
        enters: ["nestedConcurrentSavepoints"],
        build: () => ({
          scenario: "nestedConcurrentSavepoints",
          baseAmount: 15,
          choices: [2, 1, 0, 3, 0, 1, 2, 0],
        }),
      },
      {
        name: "queue-adversarial-waves",
        enters: ["savepointQueueAdversarialWaves"],
        build: () => ({
          scenario: "savepointQueueAdversarialWaves",
          baseAmount: 20,
          choices: [3, 0, 2, 1, 0, 2, 1, 0],
        }),
      },
    ],
  },
  model: (history) => {
    if (history.scenario === "liveConcurrentSavepointsCommitAndRollback") {
      return {
        maxConcurrentActive: 1,
        finalAmounts: {
          a: history.baseAmount + 30,
        },
        rolledBackRowAbsent: true,
        settledCleanly: true,
      };
    }
    if (history.scenario === "nestedConcurrentSavepoints") {
      return {
        maxConcurrentActive: 1,
        finalIds: ["a", "inner-ok", "outer-ok"],
        finalSum: history.baseAmount + 25,
      };
    }
    return {
      maxConcurrentActive: 1,
      wave1Outcomes: ["ok:0", "sync-err", "async-err", "ok:3"],
      wave2Outcomes: ["ok:4", "ok:5"],
      busyAtEnd: false,
      strictFifo: true,
    };
  },
  driver: async (history, observe) => {
    const scheduler = scheduleFrom(history.choices);

    if (history.scenario === "savepointQueueAdversarialWaves") {
      const queue = new SavepointQueue();
      let active = 0;
      let maxConcurrentActive = 0;
      const enterOrder: string[] = [];
      const exitOrder: string[] = [];

      const runTask = (label: string, mode: "ok" | "sync" | "async") => {
        if (mode === "sync") {
          return queue.run<string>(() => {
            active += 1;
            maxConcurrentActive = Math.max(maxConcurrentActive, active);
            enterOrder.push(label);
            exitOrder.push(label);
            active -= 1;
            throw new Error("sync-boom");
          });
        }
        return queue.run<string>(async () => {
          active += 1;
          maxConcurrentActive = Math.max(maxConcurrentActive, active);
          enterOrder.push(label);
          await scheduler.schedule(Promise.resolve(), `q:${label}`, label);
          exitOrder.push(label);
          active -= 1;
          if (mode === "async") throw new Error("async-boom");
          return `ok:${label}`;
        });
      };

      const settleLabel = (p: Promise<string>) =>
        p.then(
          (v) => v,
          (e: unknown) =>
            e instanceof Error && e.message === "sync-boom"
              ? "sync-err"
              : "async-err"
        );

      const wave1 = await drainScheduled(
        scheduler,
        Promise.all([
          settleLabel(runTask("0", "ok")),
          settleLabel(runTask("1", "sync")),
          settleLabel(runTask("2", "async")),
          settleLabel(runTask("3", "ok")),
        ])
      );
      const wave2 = await drainScheduled(
        scheduler,
        Promise.all([
          settleLabel(runTask("4", "ok")),
          settleLabel(runTask("5", "ok")),
        ])
      );
      observe("result", {
        maxConcurrentActive,
        wave1Outcomes: wave1,
        wave2Outcomes: wave2,
        busyAtEnd: queue.busy,
        strictFifo:
          enterOrder.join(",") === "0,1,2,3,4,5" &&
          exitOrder.join(",") === "0,1,2,3,4,5",
      });
      return;
    }

    const driver = new GatingSQLiteDriver(scheduler);
    const client = createClient({ schema: txSchema, driver });
    try {
      await client.$executeRawUnsafe(
        'CREATE TABLE IF NOT EXISTS "ledger" ("id" TEXT PRIMARY KEY NOT NULL, "amount" INTEGER NOT NULL)'
      );
      await client.ledger.create({
        data: { id: "a", amount: history.baseAmount },
      });

      driver.arm();
      let active = 0;
      let maxConcurrentActive = 0;

      if (history.scenario === "liveConcurrentSavepointsCommitAndRollback") {
        const res = await runObserved(() =>
          drainScheduled(
            scheduler,
            client.$transaction(async (tx) => {
              const s1 = tx.$transaction(async (sp) => {
                active += 1;
                maxConcurrentActive = Math.max(maxConcurrentActive, active);
                try {
                  await sp.ledger.update({
                    where: { id: "a" },
                    data: { amount: { increment: 10 } },
                  });
                } finally {
                  active -= 1;
                }
              });
              const s2 = tx
                .$transaction(async (sp) => {
                  active += 1;
                  maxConcurrentActive = Math.max(maxConcurrentActive, active);
                  try {
                    await sp.ledger.create({
                      data: { id: "rolled-back", amount: 999 },
                    });
                    await sp.ledger.update({
                      where: { id: "a" },
                      data: { amount: { increment: 100 } },
                    });
                    throw new Error("intentional-savepoint-abort");
                  } finally {
                    active -= 1;
                  }
                })
                .catch(() => "aborted");
              const s3 = tx.$transaction(async (sp) => {
                active += 1;
                maxConcurrentActive = Math.max(maxConcurrentActive, active);
                try {
                  await sp.ledger.update({
                    where: { id: "a" },
                    data: { amount: { increment: 20 } },
                  });
                } finally {
                  active -= 1;
                }
              });
              await Promise.all([s1, s2, s3]);
            })
          )
        );
        driver.disarm();
        if (!res.ok) {
          observe("result", res.error);
          return;
        }
        const rows = await client.ledger.findMany({ orderBy: { id: "asc" } });
        const aRow = rows.find((r) => r.id === "a");
        observe("result", {
          maxConcurrentActive,
          finalAmounts: { a: aRow?.amount ?? null },
          rolledBackRowAbsent: !rows.some((r) => r.id === "rolled-back"),
          settledCleanly: true,
        });
        return;
      }

      // nestedConcurrentSavepoints
      const res = await runObserved(() =>
        drainScheduled(
          scheduler,
          client.$transaction(async (tx) => {
            const p1 = tx.$transaction(async (sp1) => {
              active += 1;
              maxConcurrentActive = Math.max(maxConcurrentActive, active);
              try {
                await sp1.ledger.create({
                  data: { id: "outer-ok", amount: 10 },
                });
                // Nested inner savepoint pair: one commits, one rolls back
                await Promise.all([
                  sp1.$transaction(async (inner) => {
                    await inner.ledger.create({
                      data: { id: "inner-ok", amount: 15 },
                    });
                  }),
                  sp1
                    .$transaction(async (inner) => {
                      await inner.ledger.create({
                        data: { id: "inner-fail", amount: 500 },
                      });
                      throw new Error("inner-abort");
                    })
                    .catch(() => "inner-aborted"),
                ]);
              } finally {
                active -= 1;
              }
            });
            const p2 = tx
              .$transaction(async (sp2) => {
                active += 1;
                maxConcurrentActive = Math.max(maxConcurrentActive, active);
                try {
                  await sp2.ledger.create({
                    data: { id: "outer-fail", amount: 777 },
                  });
                  throw new Error("outer-abort");
                } finally {
                  active -= 1;
                }
              })
              .catch(() => "outer-aborted");
            await Promise.all([p1, p2]);
          })
        )
      );
      driver.disarm();
      if (!res.ok) {
        observe("result", res.error);
        return;
      }
      const rows = await client.ledger.findMany({ orderBy: { id: "asc" } });
      observe("result", {
        maxConcurrentActive,
        finalIds: rows.map((r) => r.id),
        finalSum: rows.reduce((sum, r) => sum + r.amount, 0),
      });
    } finally {
      driver.disarm();
      await client.$disconnect();
    }
  },
  check: (_history, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint === "result")?.value;
    if (isObservedProductionError(actual)) {
      return violation(
        "result",
        formatObservedProductionError(actual),
        "gating savepoint-queue serialization and rollback isolation"
      );
    }
    return (
      differs(
        "result",
        "gating savepoint-queue serialization and rollback isolation",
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
        "gating savepoint-queue serialization and rollback isolation",
        actual,
        expected
      )
    )
      return [];
    return [history.scenario];
  },
  calibrations: [
    {
      name: "rejects overlapping concurrent savepoints",
      law: "gating savepoint-queue serialization and rollback isolation",
      history: { fixed: "live-concurrent-savepoints-interleaved" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "result" && o.value && typeof o.value === "object"
            ? { ...o, value: { ...o.value, maxConcurrentActive: 2 } }
            : o
        ),
    },
    {
      name: "rejects aborted savepoint write leaking into committed ledger",
      law: "gating savepoint-queue serialization and rollback isolation",
      history: { fixed: "live-concurrent-savepoints-interleaved" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "result" && o.value && typeof o.value === "object"
            ? { ...o, value: { ...o.value, rolledBackRowAbsent: false } }
            : o
        ),
    },
  ],
});
