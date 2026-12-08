import { MemoryCache } from "@cache/drivers/memory";
import { cache } from "@cache/extension";
import { createClient } from "@client/client";
import { SQLite3Driver } from "@drivers/sqlite3";
import { pushV1 as push } from "@migrations/push-v1";
import { s } from "@schema";
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import fc from "fast-check";

/**
 * Pilot Oracle 3 — Cache + Transaction + Rollback Consistency Oracle.
 *
 * Runs random interleaved sequences of cached reads (`$withCache`), writes
 * (create/update/delete), committed transactions, and rolled-back transactions
 * on a live SQLite3 client extended with `cache({ driver: MemoryCache })`,
 * asserting every read matches an independent in-memory state model (no stale
 * reads after committed writes, no dirty state after rolled-back transactions).
 */

type Key = "k1" | "k2" | "k3";

type CacheAction =
  | { readonly kind: "readAll" }
  | { readonly kind: "readOne"; readonly id: Key }
  | { readonly kind: "upsert"; readonly id: Key; readonly value: number }
  | { readonly kind: "delete"; readonly id: Key }
  | {
      readonly kind: "txCommit";
      readonly id: Key;
      readonly value: number;
    }
  | {
      readonly kind: "txRollback";
      readonly id: Key;
      readonly value: number;
    };

interface CacheHistory {
  readonly actions: readonly CacheAction[];
}

interface RowSnapshot {
  readonly id: string;
  readonly value: number;
}

function runReferenceModel(
  history: CacheHistory
): ReadonlyArray<readonly RowSnapshot[] | RowSnapshot | null> {
  const store = new Map<string, number>();
  const reads: Array<readonly RowSnapshot[] | RowSnapshot | null> = [];
  for (const action of history.actions) {
    if (action.kind === "readAll") {
      reads.push(
        [...store.entries()]
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([id, value]) => ({ id, value }))
      );
    } else if (action.kind === "readOne") {
      const v = store.get(action.id);
      reads.push(v === undefined ? null : { id: action.id, value: v });
    } else if (action.kind === "upsert" || action.kind === "txCommit") {
      store.set(action.id, action.value);
    } else if (action.kind === "delete") {
      store.delete(action.id);
    } else if (action.kind === "txRollback") {
      // Rolled-back transaction leaves committed state unchanged.
    }
  }
  return reads;
}

const entryModel = s.model({
  id: s.string().id(),
  value: s.int(),
});

const keyArb = fc.constantFrom<Key>("k1", "k2", "k3");
const valArb = fc.integer({ min: 0, max: 50 });

const actionArb: fc.Arbitrary<CacheAction> = fc.oneof(
  fc.record({ kind: fc.constant("readAll" as const) }),
  fc.record({ kind: fc.constant("readOne" as const), id: keyArb }),
  fc.record({
    kind: fc.constant("upsert" as const),
    id: keyArb,
    value: valArb,
  }),
  fc.record({ kind: fc.constant("delete" as const), id: keyArb }),
  fc.record({
    kind: fc.constant("txCommit" as const),
    id: keyArb,
    value: valArb,
  }),
  fc.record({
    kind: fc.constant("txRollback" as const),
    id: keyArb,
    value: valArb,
  })
);

const historyArb: fc.Arbitrary<CacheHistory> = fc.record({
  actions: fc.array(actionArb, { minLength: 2, maxLength: 10 }),
});

oracleProperty<
  CacheHistory,
  ReadonlyArray<readonly RowSnapshot[] | RowSnapshot | null>
>({
  id: "viborm.cache.tx-consistency",
  law: {
    statement:
      "Every cached read under cache(MemoryCache) across interleaved creates, updates, deletes, committed transactions, and rolled-back transactions returns the exact committed database state.",
    authority: "VibORM Cache Invalidation & Transaction Durability Contract",
    limits:
      "Single-client synchronous MemoryCache over SQLite3 with TTL caching and explicit transaction commit/rollback.",
  },
  owns: ["src/cache/extension.ts"],
  histories: {
    arbitrary: historyArb,
    runs: 80,
    fixedSeeds: [20_261_208],
    measured: ["readAll", "readOne", "txCommit", "txRollback"],
    fixed: [
      {
        name: "read-then-tx-commit-then-read-then-tx-rollback-then-read",
        history: {
          actions: [
            { kind: "upsert", id: "k1", value: 1 },
            { kind: "readAll" },
            { kind: "txCommit", id: "k1", value: 2 },
            { kind: "readAll" },
            { kind: "txRollback", id: "k1", value: 42 },
            { kind: "readOne", id: "k1" },
          ],
        },
      },
    ],
  },
  model: (history) => runReferenceModel(history),
  driver: async (history, observe) => {
    const driver = new SQLite3Driver();
    const pending: Promise<unknown>[] = [];
    const base = createClient({ schema: { entry: entryModel }, driver });
    const db = base.$extends(
      cache({
        driver: new MemoryCache(),
        waitUntil: (promise) => {
          pending.push(promise);
        },
      })
    );
    const flushCache = async () => {
      while (pending.length > 0) {
        const batch = pending.splice(0);
        await Promise.allSettled(batch);
      }
    };
    const reads: Array<readonly RowSnapshot[] | RowSnapshot | null> = [];
    try {
      await push(base);
      for (const action of history.actions) {
        if (action.kind === "readAll") {
          observe("reach", "readAll");
          const rows = await db
            .$withCache({ ttl: "60s" })
            .entry.findMany({ orderBy: { id: "asc" } });
          await flushCache();
          reads.push(rows);
        } else if (action.kind === "readOne") {
          observe("reach", "readOne");
          const row = await db
            .$withCache({ ttl: "60s" })
            .entry.findUnique({ where: { id: action.id } });
          await flushCache();
          reads.push(row);
        } else if (action.kind === "upsert") {
          await db.entry.upsert({
            where: { id: action.id },
            create: { id: action.id, value: action.value },
            update: { value: action.value },
          });
          await flushCache();
        } else if (action.kind === "delete") {
          await db.entry.deleteMany({ where: { id: action.id } });
          await flushCache();
        } else if (action.kind === "txCommit") {
          observe("reach", "txCommit");
          await db.$transaction(async (tx) => {
            await tx.entry.upsert({
              where: { id: action.id },
              create: { id: action.id, value: action.value },
              update: { value: action.value },
            });
          });
          await flushCache();
        } else if (action.kind === "txRollback") {
          observe("reach", "txRollback");
          await db
            .$transaction(async (tx) => {
              await tx.entry.upsert({
                where: { id: action.id },
                create: { id: action.id, value: action.value },
                update: { value: action.value },
              });
              throw new Error("intentional rollback");
            })
            .catch(() => undefined);
          await flushCache();
        }
      }
      observe("reads", reads);
    } finally {
      await db.$disconnect();
    }
  },
  check: (_history, observations, expected) => {
    const actual = observations.find((o) => o.checkpoint === "reads")?.value;
    return (
      differs(
        "reads",
        "cached reads match committed state",
        actual,
        expected,
        "Cached read returned stale or uncommitted value"
      ) ?? pass
    );
  },
  calibrations: [
    {
      name: "rejects stale cached read",
      law: "cached reads match committed state",
      history: {
        fixed: "read-then-tx-commit-then-read-then-tx-rollback-then-read",
      },
      corrupt: (trace) => {
        const entry = trace.find(
          (o) =>
            o.checkpoint === "reads" &&
            Array.isArray(o.value) &&
            o.value.length >= 2
        );
        if (!entry) return undefined;
        const arr = [...(entry.value as unknown[])];
        arr[1] = arr[0]; // simulate stale cache hit returning pre-commit read
        return trace.map((o) => (o === entry ? { ...o, value: arr } : o));
      },
    },
  ],
});
