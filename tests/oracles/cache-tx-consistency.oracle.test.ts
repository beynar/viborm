import type { CacheClock, CacheEntry } from "@cache/driver";
import { MemoryCache } from "@cache/drivers/memory";
import { cache } from "@cache/extension";
import { staleWhileRevalidate } from "@cache/revalidate";
import { createClient } from "@client/client";
import { SQLite3Driver } from "@drivers/sqlite3";
import {
  CacheConfigurationError,
  CacheInvalidKeyError,
  CacheOperationNotCacheableError,
  UniqueConstraintError,
  VibORMErrorCode,
} from "@errors";
import { accepts, args } from "@extensions/args";
import { around } from "@extensions/call";
import { extension } from "@extensions/extension";
import { reads, target } from "@extensions/on";
import { unit } from "@extensions/unit";
import { failure, notes } from "@extensions/unit-words";
import type { InstrumentationNote } from "@instrumentation/types";
import { pushV1 as push } from "@migrations/push-v1";
import { s } from "@schema";
import { sql } from "@sql";
import {
  type DataScheduler,
  differs,
  oracleProperty,
  pass,
  scheduleFrom,
  violation,
} from "@tanstack/oracles";
import {
  drainScheduled,
  GatingSQLiteDriver,
} from "@tests/fixtures/gating-sqlite-driver";
import {
  formatObservedProductionError,
  isObservedProductionError,
  runObserved,
} from "@tests/fixtures/oracle-error-observation";
import { createTestClock } from "@tests/fixtures/test-clock";
import { createBatchOnlySQLite3Driver } from "@tests/providers/local/sqlite3-fixtures";
import v from "@validation/primitives/v";
import fc from "fast-check";

/**
 * Oracle Suite — Cache, Transaction, SWR & Scheduled-Race Consistency.
 *
 * Covers:
 * 1. `viborm.cache.tx-consistency`: Stateful multi-model (author/note) cache &
 *    transaction consistency with hit/miss statement counting, efficiency law
 *    (2 identical reads -> 1 DB query), `autoInvalidate: false`, selective
 *    `$invalidate` / mutation `cache.invalidate`, SWR stale hit + refresh under
 *    a virtual clock, reads inside callback & array transactions
 *    (`run.mode !== "direct"`), unkeyable `.volatile()` reads (`id === undefined`),
 *    shared-MemoryCache multi-client & version scope isolation, nested writes
 *    invalidating parent + child, `{ inner: true }` outer-around visibility, and
 *    cold-miss vs warm-hit codec decoding equivalence across BigInt, Decimal,
 *    Date, Blob (Uint8Array), JSON, and GeoPoint.
 * 2. `viborm.cache.scheduled-races`: Un-flushed backend async interleaving driven
 *    by `scheduleFrom(choices)` (late `set` racing `invalidate` / SWR refresh).
 * 3. `viborm.cache.contract-boundaries`: Configuration validation, SWR opt-in
 *    refusal, write-through-`$withCache` refusal, `$invalidate` VibORMError
 *    pass-through vs backend failure wrapping, and post-write `settled`
 *    invalidation error metadata (`model`, `operation`, `commitCertainty`).
 */

// =============================================================================
// Schema & codec helpers
// =============================================================================

const authorModel = s.model({
  id: s.string().id(),
  name: s.string(),
  notes: s.toMany(() => noteModel),
});

const noteModel = s.model({
  id: s.string().id(),
  authorId: s.string(),
  value: s.int(),
  big: s.bigInt(),
  amount: s.decimal({ precision: 12, scale: 2 }),
  at: s.dateTime(),
  raw: s.blob(),
  meta: s.json(),
  loc: s.point(),
  author: s
    .toOne(() => authorModel)
    .fields("authorId")
    .references("id"),
});

const schema = { author: authorModel, note: noteModel };

type Key = "k1" | "k2" | "k3";
type AuthorKey = "a1" | "a2";
type ClientSlot = "A" | "B";

interface NoteData {
  readonly id: Key;
  readonly authorId: AuthorKey;
  readonly value: number;
  readonly big: bigint;
  readonly amount: string;
  readonly at: Date;
  readonly raw: Uint8Array;
  readonly meta: { readonly v: number; readonly tags: readonly string[] };
  readonly loc: { readonly longitude: number; readonly latitude: number };
}

/** Deterministic rich-codec payload derived from `(id, value)`. */
function makeNoteData(id: Key, authorId: AuthorKey, value: number): NoteData {
  const tenths = value % 10;
  const whole = value - 10;
  const decimalStr =
    tenths === 0
      ? String(whole)
      : whole < 0
        ? `-${Math.abs(whole)}.${tenths}`
        : `${whole}.${tenths}`;
  return {
    id,
    authorId,
    value,
    big: 9_007_199_254_740_993n + BigInt(value),
    amount: decimalStr,
    at: new Date(Date.UTC(2026, 0, 1 + (value % 28), 12, value % 60, 0)),
    raw: new Uint8Array([value % 256, (value * 7) % 256, (value * 13) % 256]),
    meta: { v: value, tags: [`v${value}`] },
    loc: {
      longitude: ((value * 3) % 180) - 90,
      latitude: ((value * 2) % 90) - 45,
    },
  };
}

interface NormalizedNote {
  readonly id: string;
  readonly authorId: string;
  readonly value: number;
  readonly bigType: string;
  readonly big: string;
  readonly amountClass: string;
  readonly amount: string;
  readonly atIsDate: boolean;
  readonly atIso: string;
  readonly rawIsUint8: boolean;
  readonly rawBytes: readonly number[];
  readonly meta: unknown;
  readonly loc: { readonly longitude: number; readonly latitude: number };
}

function normalizeNote(row: NoteData): NormalizedNote {
  const amt: unknown = row.amount;
  const amountClass =
    typeof amt === "object" && amt !== null ? amt.constructor.name : typeof amt;
  return {
    id: row.id,
    authorId: row.authorId,
    value: row.value,
    bigType: typeof row.big,
    big: String(row.big),
    amountClass,
    amount: String(amt),
    atIsDate: row.at instanceof Date,
    atIso: row.at instanceof Date ? row.at.toISOString() : String(row.at),
    rawIsUint8: row.raw instanceof Uint8Array,
    rawBytes: row.raw instanceof Uint8Array ? [...row.raw] : [],
    meta: row.meta,
    loc: { longitude: row.loc.longitude, latitude: row.loc.latitude },
  };
}

function expectedNormalizedNote(row: NoteData): NormalizedNote {
  return {
    id: row.id,
    authorId: row.authorId,
    value: row.value,
    bigType: "bigint",
    big: String(row.big),
    amountClass: "ExactDecimal",
    amount: row.amount,
    atIsDate: true,
    atIso: row.at.toISOString(),
    rawIsUint8: true,
    rawBytes: [...row.raw],
    meta: row.meta,
    loc: { longitude: row.loc.longitude, latitude: row.loc.latitude },
  };
}

// =============================================================================
// Clocked & Fault-Injectable MemoryCache subclasses
// =============================================================================

class ClockedMemoryCache extends MemoryCache {
  protected override readonly clock: CacheClock;
  failNextClear?: unknown;
  failNextDelete?: unknown;

  constructor(clock: CacheClock, maxEntries = 1024) {
    super({ maxEntries });
    this.clock = clock;
  }

  protected override async clear(prefix: string): Promise<void> {
    if (this.failNextClear !== undefined) {
      const err = this.failNextClear;
      this.failNextClear = undefined;
      throw err;
    }
    return super.clear(prefix);
  }

  protected override async delete(keys: string[]): Promise<void> {
    if (this.failNextDelete !== undefined) {
      const err = this.failNextDelete;
      this.failNextDelete = undefined;
      throw err;
    }
    return super.delete(keys);
  }
}

class RollbackSentinelError extends Error {
  constructor() {
    super("intentional rollback sentinel");
    this.name = "RollbackSentinelError";
  }
}

// =============================================================================
// 1. Main Stateful Cache + Transaction + Codec + Efficiency Oracle
// =============================================================================

type CacheAction =
  | {
      readonly kind: "readAll";
      readonly client: ClientSlot;
      readonly suffix: "none" | "alt";
      readonly swr: boolean;
      readonly bypass: boolean;
    }
  | {
      readonly kind: "readOne";
      readonly client: ClientSlot;
      readonly id: Key;
      readonly suffix: "none" | "alt";
    }
  | { readonly kind: "readAuthor"; readonly client: ClientSlot }
  | { readonly kind: "readPlain" }
  | { readonly kind: "readVolatile" }
  | {
      readonly kind: "readInTx";
      readonly id: Key;
      readonly value: number;
      readonly commit: boolean;
    }
  | { readonly kind: "readInArrayTx" }
  | {
      readonly kind: "upsert";
      readonly id: Key;
      readonly authorId: AuthorKey;
      readonly value: number;
      readonly invalidation: "auto" | "none" | "selectiveNote";
    }
  | {
      readonly kind: "nestedAuthorWrite";
      readonly authorId: AuthorKey;
      readonly noteId: Key;
      readonly value: number;
    }
  | { readonly kind: "delete"; readonly id: Key }
  | {
      readonly kind: "txCommit";
      readonly id: Key;
      readonly authorId: AuthorKey;
      readonly value: number;
      readonly explicitInvalidate: boolean;
    }
  | {
      readonly kind: "txRollback";
      readonly id: Key;
      readonly authorId: AuthorKey;
      readonly value: number;
      readonly explicitInvalidate: boolean;
    }
  | {
      readonly kind: "arrayTx";
      readonly id: Key;
      readonly authorId: AuthorKey;
      readonly value: number;
      readonly forceFailure: boolean;
    }
  | { readonly kind: "invalidate"; readonly target: "all" | "notes" }
  | {
      readonly kind: "advanceClock";
      readonly ms: 10_000 | 15_000 | 25_000 | 30_000 | 70_000;
    }
  | { readonly kind: "otherVersionRead" }
  | {
      readonly kind: "otherVersionWrite";
      readonly id: Key;
      readonly authorId: AuthorKey;
      readonly value: number;
    };

interface CacheHistory {
  readonly actions: readonly CacheAction[];
}

interface SwrEvents {
  readonly staleHits: number;
  readonly refreshes: number;
}

interface ObservedStep {
  readonly swr?: SwrEvents;
  readonly kind: string;
  readonly rows: unknown;
  readonly dbStatements: number;
  readonly outerAroundDelta: number;
}

interface ExpectedStep {
  readonly swr?: SwrEvents;
  readonly kind: string;
  readonly rows: unknown;
  /** Exact expected DB query count for read steps (0 = cache hit, 1 = DB read). */
  readonly expectedDbStatements: number | "atLeast1";
  readonly expectedOuterAroundDelta: number;
}

interface ModelCacheEntry {
  readonly rows: unknown;
  readonly createdAt: number;
  readonly ttlMs: number;
  readonly swrWindowMs: number;
  readonly model: "note" | "author";
}

const TTL_MS = 10_000;
const SWR_MS = 20_000;

function runReferenceModel(history: CacheHistory): readonly ExpectedStep[] {
  const authors = new Map<AuthorKey, string>([
    ["a1", "Author 1"],
    ["a2", "Author 2"],
  ]);
  const notes = new Map<Key, NoteData>();
  // Cached entries per version scope: v1 (shared by A & B) and v2 (isolated).
  const cacheV1 = new Map<string, ModelCacheEntry>();
  const cacheV2 = new Map<string, ModelCacheEntry>();
  let now = 0;

  const currentAllNotes = (): readonly NormalizedNote[] =>
    [...notes.values()]
      .sort((a, b) => a.id.localeCompare(b.id))
      .map(expectedNormalizedNote);

  const currentOneNote = (id: Key): NormalizedNote | null => {
    const found = notes.get(id);
    return found ? expectedNormalizedNote(found) : null;
  };

  const currentAuthors = (): ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly noteIds: readonly string[];
  }> =>
    [...authors.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([id, name]) => ({
        id,
        name,
        noteIds: [...notes.values()]
          .filter((n) => n.authorId === id)
          .map((n) => n.id)
          .sort(),
      }));

  const invalidateNotes = (store: Map<string, ModelCacheEntry>) => {
    for (const [k, entry] of store) {
      if (entry.model === "note") store.delete(k);
    }
  };

  const steps: ExpectedStep[] = [];

  for (const action of history.actions) {
    switch (action.kind) {
      case "readAll": {
        const cacheKey = `note:findMany:${action.suffix}`;
        const existing = action.bypass ? undefined : cacheV1.get(cacheKey);
        const age = existing
          ? now - existing.createdAt
          : Number.POSITIVE_INFINITY;
        const fresh = existing !== undefined && age < existing.ttlMs;
        const staleServed =
          !fresh &&
          action.swr &&
          existing !== undefined &&
          existing.swrWindowMs > 0 &&
          age < existing.ttlMs + existing.swrWindowMs;

        if (fresh) {
          steps.push({
            kind: "readAll",
            rows: existing.rows,
            expectedDbStatements: 0,
            expectedOuterAroundDelta: 1,
          });
        } else if (staleServed) {
          // Stale hit serves stale rows synchronously and refreshes in background
          // before the step's flushCache finishes.
          const freshRows = currentAllNotes();
          cacheV1.set(cacheKey, {
            rows: freshRows,
            createdAt: now,
            ttlMs: TTL_MS,
            swrWindowMs: SWR_MS,
            model: "note",
          });
          steps.push({
            kind: "readAll",
            rows: existing.rows,
            swr: { staleHits: 1, refreshes: 1 },
            expectedDbStatements: 1,
            expectedOuterAroundDelta: 1,
          });
        } else {
          const freshRows = currentAllNotes();
          cacheV1.set(cacheKey, {
            rows: freshRows,
            createdAt: now,
            ttlMs: TTL_MS,
            swrWindowMs: action.swr ? SWR_MS : 0,
            model: "note",
          });
          steps.push({
            kind: "readAll",
            rows: freshRows,
            expectedDbStatements: 1,
            expectedOuterAroundDelta: 1,
          });
        }
        break;
      }
      case "readOne": {
        const cacheKey = `note:findUnique:${action.id}:${action.suffix}`;
        const existing = cacheV1.get(cacheKey);
        const fresh =
          existing !== undefined && now - existing.createdAt < existing.ttlMs;
        if (fresh) {
          steps.push({
            kind: "readOne",
            rows: existing.rows,
            expectedDbStatements: 0,
            expectedOuterAroundDelta: 1,
          });
        } else {
          const row = currentOneNote(action.id);
          cacheV1.set(cacheKey, {
            rows: row,
            createdAt: now,
            ttlMs: TTL_MS,
            swrWindowMs: 0,
            model: "note",
          });
          steps.push({
            kind: "readOne",
            rows: row,
            expectedDbStatements: 1,
            expectedOuterAroundDelta: 1,
          });
        }
        break;
      }
      case "readAuthor": {
        const cacheKey = "author:findMany";
        const existing = cacheV1.get(cacheKey);
        const fresh =
          existing !== undefined && now - existing.createdAt < existing.ttlMs;
        if (fresh) {
          steps.push({
            kind: "readAuthor",
            rows: existing.rows,
            expectedDbStatements: 0,
            expectedOuterAroundDelta: 1,
          });
        } else {
          const freshRows = currentAuthors();
          cacheV1.set(cacheKey, {
            rows: freshRows,
            createdAt: now,
            ttlMs: TTL_MS,
            swrWindowMs: 0,
            model: "author",
          });
          steps.push({
            kind: "readAuthor",
            rows: freshRows,
            expectedDbStatements: 1,
            expectedOuterAroundDelta: 1,
          });
        }
        break;
      }
      case "readPlain": {
        steps.push({
          kind: "readPlain",
          rows: currentAllNotes(),
          expectedDbStatements: 1,
          expectedOuterAroundDelta: 1,
        });
        break;
      }
      case "readVolatile": {
        steps.push({
          kind: "readVolatile",
          rows: currentAllNotes(),
          expectedDbStatements: 1,
          expectedOuterAroundDelta: 1,
        });
        break;
      }
      case "readInTx": {
        const prev = notes.get(action.id);
        notes.set(action.id, makeNoteData(action.id, "a1", action.value));
        const txObserved = currentOneNote(action.id);
        if (action.commit) {
          cacheV1.clear();
        } else if (prev) {
          notes.set(action.id, prev);
        } else {
          notes.delete(action.id);
        }
        steps.push({
          kind: "readInTx",
          rows: txObserved,
          expectedDbStatements: "atLeast1",
          expectedOuterAroundDelta: 1,
        });
        break;
      }
      case "readInArrayTx": {
        steps.push({
          kind: "readInArrayTx",
          rows: currentAllNotes(),
          expectedDbStatements: 1,
          expectedOuterAroundDelta: 1,
        });
        break;
      }
      case "upsert": {
        notes.set(
          action.id,
          makeNoteData(action.id, action.authorId, action.value)
        );
        if (action.invalidation === "auto") {
          cacheV1.clear();
        } else if (action.invalidation === "selectiveNote") {
          invalidateNotes(cacheV1);
        }
        break;
      }
      case "nestedAuthorWrite": {
        const newName = `Author-${action.authorId}-v${action.value}`;
        authors.set(action.authorId, newName);
        for (const [noteId, existing] of notes) {
          if (existing.authorId === action.authorId) {
            notes.set(
              noteId,
              makeNoteData(noteId, action.authorId, action.value)
            );
          }
        }
        cacheV1.clear();
        break;
      }
      case "delete": {
        notes.delete(action.id);
        cacheV1.clear();
        break;
      }
      case "txCommit": {
        notes.set(
          action.id,
          makeNoteData(action.id, action.authorId, action.value)
        );
        cacheV1.clear();
        break;
      }
      case "txRollback": {
        // Rolled-back transaction leaves both DB state and cache untouched.
        break;
      }
      case "arrayTx": {
        if (!action.forceFailure) {
          notes.set(
            action.id,
            makeNoteData(action.id, action.authorId, action.value)
          );
          cacheV1.clear();
        }
        break;
      }
      case "invalidate": {
        if (action.target === "all") {
          cacheV1.clear();
        } else {
          invalidateNotes(cacheV1);
        }
        break;
      }
      case "advanceClock": {
        now += action.ms;
        break;
      }
      case "otherVersionRead": {
        const cacheKey = "note:findMany:none";
        const existing = cacheV2.get(cacheKey);
        const fresh =
          existing !== undefined && now - existing.createdAt < existing.ttlMs;
        if (fresh) {
          steps.push({
            kind: "otherVersionRead",
            rows: existing.rows,
            expectedDbStatements: 0,
            expectedOuterAroundDelta: 0,
          });
        } else {
          const freshRows = currentAllNotes();
          cacheV2.set(cacheKey, {
            rows: freshRows,
            createdAt: now,
            ttlMs: TTL_MS,
            swrWindowMs: 0,
            model: "note",
          });
          steps.push({
            kind: "otherVersionRead",
            rows: freshRows,
            expectedDbStatements: 1,
            expectedOuterAroundDelta: 0,
          });
        }
        break;
      }
      case "otherVersionWrite": {
        notes.set(
          action.id,
          makeNoteData(action.id, action.authorId, action.value)
        );
        // Writing through v2 client invalidates ONLY v2 namespace; v1 stays cached!
        cacheV2.clear();
        break;
      }
      default: {
        const exhaustive: never = action;
        return exhaustive;
      }
    }
  }
  return steps;
}

const keyArb = fc.constantFrom<Key>("k1", "k2", "k3");
const authorKeyArb = fc.constantFrom<AuthorKey>("a1", "a2");
const clientSlotArb = fc.constantFrom<ClientSlot>("A", "B");
const suffixArb = fc.constantFrom<"none" | "alt">("none", "alt");
const valArb = fc.integer({ min: 0, max: 50 });

const actionArb: fc.Arbitrary<CacheAction> = fc.oneof(
  fc.record({
    kind: fc.constant("readAll" as const),
    client: clientSlotArb,
    suffix: suffixArb,
    swr: fc.boolean(),
    bypass: fc.boolean(),
  }),
  fc.record({
    kind: fc.constant("readOne" as const),
    client: clientSlotArb,
    id: keyArb,
    suffix: suffixArb,
  }),
  fc.record({
    kind: fc.constant("readAuthor" as const),
    client: clientSlotArb,
  }),
  fc.record({ kind: fc.constant("readPlain" as const) }),
  fc.record({ kind: fc.constant("readVolatile" as const) }),
  fc.record({
    kind: fc.constant("readInTx" as const),
    id: keyArb,
    value: valArb,
    commit: fc.boolean(),
  }),
  fc.record({ kind: fc.constant("readInArrayTx" as const) }),
  fc.record({
    kind: fc.constant("upsert" as const),
    id: keyArb,
    authorId: authorKeyArb,
    value: valArb,
    invalidation: fc.constantFrom<"auto" | "none" | "selectiveNote">(
      "auto",
      "none",
      "selectiveNote"
    ),
  }),
  fc.record({
    kind: fc.constant("nestedAuthorWrite" as const),
    authorId: authorKeyArb,
    noteId: keyArb,
    value: valArb,
  }),
  fc.record({ kind: fc.constant("delete" as const), id: keyArb }),
  fc.record({
    kind: fc.constant("txCommit" as const),
    id: keyArb,
    authorId: authorKeyArb,
    value: valArb,
    explicitInvalidate: fc.boolean(),
  }),
  fc.record({
    kind: fc.constant("txRollback" as const),
    id: keyArb,
    authorId: authorKeyArb,
    value: valArb,
    explicitInvalidate: fc.boolean(),
  }),
  fc.record({
    kind: fc.constant("arrayTx" as const),
    id: keyArb,
    authorId: authorKeyArb,
    value: valArb,
    forceFailure: fc.boolean(),
  }),
  fc.record({
    kind: fc.constant("invalidate" as const),
    target: fc.constantFrom<"all" | "notes">("all", "notes"),
  }),
  fc.record({
    kind: fc.constant("advanceClock" as const),
    ms: fc.constantFrom<10_000 | 15_000 | 25_000 | 30_000 | 70_000>(
      10_000,
      15_000,
      25_000,
      30_000,
      70_000
    ),
  }),
  fc.record({ kind: fc.constant("otherVersionRead" as const) }),
  fc.record({
    kind: fc.constant("otherVersionWrite" as const),
    id: keyArb,
    authorId: authorKeyArb,
    value: valArb,
  })
);

const replayReadSequenceArb: fc.Arbitrary<readonly CacheAction[]> = fc
  .tuple(
    keyArb,
    authorKeyArb,
    valArb,
    suffixArb,
    clientSlotArb,
    fc.constantFrom<"shared" | "autoInvalidateFalse" | "versionIsolation">(
      "shared",
      "autoInvalidateFalse",
      "versionIsolation"
    ),
    valArb
  )
  .map(([id, authorId, val1, suffix, firstClient, mode, val2]) => {
    const secondClient: ClientSlot = firstClient === "A" ? "B" : "A";
    const read1: CacheAction = {
      kind: "readAll",
      client: firstClient,
      suffix,
      swr: false,
      bypass: false,
    };
    const read2: CacheAction = {
      kind: "readAll",
      client: secondClient,
      suffix,
      swr: false,
      bypass: false,
    };
    const seed: CacheAction = {
      kind: "upsert",
      id,
      authorId,
      value: val1,
      invalidation: "auto",
    };
    if (mode === "shared") return [seed, read1, read2];
    if (mode === "autoInvalidateFalse") {
      return [
        seed,
        read1,
        {
          kind: "upsert",
          id,
          authorId,
          value: val2,
          invalidation: "none",
        },
        read2,
      ];
    }
    return [
      seed,
      read1,
      { kind: "otherVersionRead" },
      { kind: "otherVersionWrite", id, authorId, value: val2 },
      read2,
    ];
  });

const swrWindowSequenceArb: fc.Arbitrary<readonly CacheAction[]> = fc
  .tuple(
    keyArb,
    authorKeyArb,
    valArb,
    suffixArb,
    clientSlotArb,
    clientSlotArb,
    fc.constantFrom<15_000 | 25_000>(15_000, 25_000),
    fc.boolean(),
    valArb
  )
  .map(([id, authorId, val1, suffix, c1, c2, deltaMs, writeBetween, val2]) => [
    {
      kind: "upsert" as const,
      id,
      authorId,
      value: val1,
      invalidation: "auto" as const,
    },
    {
      kind: "readAll" as const,
      client: c1,
      suffix,
      swr: true,
      bypass: false,
    },
    ...(writeBetween
      ? [
          {
            kind: "upsert" as const,
            id,
            authorId,
            value: val2,
            invalidation: "none" as const,
          },
        ]
      : []),
    { kind: "advanceClock" as const, ms: deltaMs },
    {
      kind: "readAll" as const,
      client: c2,
      suffix,
      swr: true,
      bypass: false,
    },
  ]);

const historyArb: fc.Arbitrary<CacheHistory> = fc.oneof(
  {
    weight: 4,
    arbitrary: fc.record({
      actions: fc.array(actionArb, { minLength: 2, maxLength: 12 }),
    }),
  },
  {
    weight: 1,
    arbitrary: fc
      .tuple(
        fc.array(actionArb, { minLength: 0, maxLength: 4 }),
        replayReadSequenceArb,
        fc.array(actionArb, { minLength: 0, maxLength: 4 })
      )
      .map(([pre, seq, post]) => ({
        actions: [...pre, ...seq, ...post].slice(0, 12),
      })),
  },
  {
    weight: 1,
    arbitrary: fc
      .tuple(
        fc.array(actionArb, { minLength: 0, maxLength: 3 }),
        swrWindowSequenceArb,
        fc.array(actionArb, { minLength: 0, maxLength: 4 })
      )
      .map(([pre, seq, post]) => ({
        actions: [...pre, ...seq, ...post].slice(0, 12),
      })),
  }
);

oracleProperty<CacheHistory, readonly ExpectedStep[]>({
  id: "viborm.cache.tx-consistency",
  law: {
    statement:
      "Every read under cache(MemoryCache) matches the reference cache and committed database history (including codec roundtrips for BigInt, Decimal, Date, Blob, JSON, and GeoPoint), serves fresh hits with 0 DB statements, reports each stale hit and completes one refresh, bypasses cache inside transactions / arrays / volatile reads, respects version scopes and autoInvalidate: false, and exposes every hit and miss to outer around hooks.",
    authority:
      "src/cache/AGENTS.md — Key identity and scope, Stored rows, SWR, Invalidation, Deliberate read bypass",
    limits:
      "Covers SQLite3 + MemoryCache (clocked). Raw SQL ($executeRaw) bypasses model-write auto-invalidation by design (outside target(writes)). Multi-process KV eventual consistency is outside MemoryCache. Equivalent defensive checks in src/cache/extension.ts (L118-L119 Standard Schema validator metadata, L221 fast-path duplicate of CacheDriver[INVALIDATE]'s hasCacheInvalidationWork guard, L260 target(reads) already guarded by call(target(writes)) + key(run) === undefined) produce identical observable behavior.",
  },
  owns: [
    "src/cache/extension.ts",
    "src/cache/driver.ts",
    "src/cache/revalidate.ts",
  ],
  histories: {
    arbitrary: historyArb,
    runs: 80,
    fixedSeeds: [20_261_208],
    states: [
      "cacheHit",
      "cacheMiss",
      "autoInvalidateFalsePreservesHit",
      "selectiveInvalidate",
      "readInsideTx",
      "readInArrayTx",
      "unkeyableVolatileBypass",
      "sharedClientHit",
      "versionIsolation",
      "swrStaleHitAndRefresh",
      "nestedModelInvalidation",
      "txRollbackPreservesStateAndCache",
      "codecHitMissEquivalence",
    ],
    constructed: [
      {
        name: "hit-miss-shared-client-and-codecs",
        enters: [
          "cacheMiss",
          "cacheHit",
          "sharedClientHit",
          "codecHitMissEquivalence",
        ],
        build: () => ({
          actions: [
            {
              kind: "upsert",
              id: "k1",
              authorId: "a1",
              value: 17,
              invalidation: "auto",
            },
            {
              kind: "readAll",
              client: "A",
              suffix: "none",
              swr: false,
              bypass: false,
            },
            {
              kind: "readAll",
              client: "B",
              suffix: "none",
              swr: false,
              bypass: false,
            },
            { kind: "readOne", client: "A", id: "k1", suffix: "none" },
            { kind: "readOne", client: "B", id: "k1", suffix: "none" },
          ],
        }),
      },
      {
        name: "auto-invalidate-false-and-selective-invalidate",
        enters: ["autoInvalidateFalsePreservesHit", "selectiveInvalidate"],
        build: () => ({
          actions: [
            {
              kind: "upsert",
              id: "k1",
              authorId: "a1",
              value: 5,
              invalidation: "auto",
            },
            { kind: "readAuthor", client: "A" },
            {
              kind: "readAll",
              client: "A",
              suffix: "none",
              swr: false,
              bypass: false,
            },
            {
              kind: "upsert",
              id: "k1",
              authorId: "a1",
              value: 6,
              invalidation: "none",
            },
            {
              kind: "readAll",
              client: "A",
              suffix: "none",
              swr: false,
              bypass: false,
            },
            {
              kind: "upsert",
              id: "k1",
              authorId: "a1",
              value: 7,
              invalidation: "selectiveNote",
            },
            { kind: "readAuthor", client: "A" },
            {
              kind: "readAll",
              client: "A",
              suffix: "none",
              swr: false,
              bypass: false,
            },
          ],
        }),
      },
      {
        name: "tx-and-array-and-volatile-bypass",
        enters: ["readInsideTx", "readInArrayTx", "unkeyableVolatileBypass"],
        build: () => ({
          actions: [
            {
              kind: "upsert",
              id: "k1",
              authorId: "a1",
              value: 1,
              invalidation: "auto",
            },
            { kind: "readOne", client: "A", id: "k1", suffix: "none" },
            { kind: "readInTx", id: "k1", value: 9, commit: false },
            { kind: "readInArrayTx" },
            { kind: "readVolatile" },
            { kind: "readPlain" },
          ],
        }),
      },
      {
        name: "version-isolation-and-nested-and-rollback",
        enters: [
          "versionIsolation",
          "nestedModelInvalidation",
          "txRollbackPreservesStateAndCache",
        ],
        build: () => ({
          actions: [
            {
              kind: "upsert",
              id: "k1",
              authorId: "a1",
              value: 2,
              invalidation: "auto",
            },
            {
              kind: "readAll",
              client: "A",
              suffix: "none",
              swr: false,
              bypass: false,
            },
            { kind: "otherVersionRead" },
            { kind: "otherVersionWrite", id: "k1", authorId: "a1", value: 3 },
            {
              kind: "readAll",
              client: "A",
              suffix: "none",
              swr: false,
              bypass: false,
            },
            { kind: "otherVersionRead" },
            { kind: "readAuthor", client: "A" },
            {
              kind: "nestedAuthorWrite",
              authorId: "a1",
              noteId: "k2",
              value: 4,
            },
            { kind: "readAuthor", client: "A" },
            {
              kind: "txRollback",
              id: "k1",
              authorId: "a1",
              value: 42,
              explicitInvalidate: true,
            },
            { kind: "readAuthor", client: "A" },
          ],
        }),
      },
      {
        name: "swr-stale-hit-and-refresh",
        enters: ["swrStaleHitAndRefresh"],
        build: () => ({
          actions: [
            {
              kind: "upsert",
              id: "k1",
              authorId: "a1",
              value: 10,
              invalidation: "auto",
            },
            {
              kind: "readAll",
              client: "A",
              suffix: "none",
              swr: true,
              bypass: false,
            },
            {
              kind: "upsert",
              id: "k1",
              authorId: "a1",
              value: 11,
              invalidation: "none",
            },
            { kind: "advanceClock", ms: 15_000 },
            {
              kind: "readAll",
              client: "A",
              suffix: "none",
              swr: true,
              bypass: false,
            },
            {
              kind: "readAll",
              client: "A",
              suffix: "none",
              swr: true,
              bypass: false,
            },
          ],
        }),
      },
    ],
    fixed: [
      {
        name: "swr-ttl-plus-window-boundary-25s-hit-30s-miss",
        history: {
          actions: [
            {
              kind: "upsert",
              id: "k1",
              authorId: "a1",
              value: 1,
              invalidation: "auto",
            },
            {
              kind: "readAll",
              client: "A",
              suffix: "none",
              swr: true,
              bypass: false,
            },
            {
              kind: "upsert",
              id: "k1",
              authorId: "a1",
              value: 2,
              invalidation: "none",
            },
            { kind: "advanceClock", ms: 25_000 },
            {
              kind: "readAll",
              client: "A",
              suffix: "none",
              swr: true,
              bypass: false,
            },
            { kind: "advanceClock", ms: 30_000 },
            {
              kind: "readAll",
              client: "A",
              suffix: "none",
              swr: true,
              bypass: false,
            },
          ],
        },
      },
      {
        name: "read-then-tx-commit-then-read-then-tx-rollback-then-read",
        history: {
          actions: [
            {
              kind: "upsert",
              id: "k1",
              authorId: "a1",
              value: 1,
              invalidation: "auto",
            },
            {
              kind: "readAll",
              client: "A",
              suffix: "none",
              swr: false,
              bypass: false,
            },
            {
              kind: "txCommit",
              id: "k1",
              authorId: "a1",
              value: 2,
              explicitInvalidate: false,
            },
            {
              kind: "readAll",
              client: "A",
              suffix: "none",
              swr: false,
              bypass: false,
            },
            {
              kind: "txRollback",
              id: "k1",
              authorId: "a1",
              value: 42,
              explicitInvalidate: true,
            },
            { kind: "readOne", client: "A", id: "k1", suffix: "none" },
          ],
        },
      },
      {
        name: "stale-cache-bypassed-in-array-tx",
        history: {
          actions: [
            {
              kind: "upsert",
              id: "k1",
              authorId: "a1",
              value: 1,
              invalidation: "auto",
            },
            {
              kind: "readAll",
              client: "A",
              suffix: "none",
              swr: false,
              bypass: false,
            },
            {
              kind: "upsert",
              id: "k1",
              authorId: "a1",
              value: 9,
              invalidation: "none",
            },
            { kind: "readInArrayTx" },
          ],
        },
      },
    ],
  },
  model: (history) => runReferenceModel(history),
  driver: async (history, observe) => {
    const sqlDriver = new SQLite3Driver();
    const clock = createTestClock(0);
    const sharedCache = new ClockedMemoryCache(clock);
    const pending: Promise<unknown>[] = [];
    const waitUntil = (promise: Promise<unknown>) => {
      pending.push(promise);
    };
    const flushCache = async () => {
      while (pending.length > 0) {
        const batch = pending.splice(0);
        await Promise.allSettled(batch);
      }
    };

    let staleHits = 0;
    let refreshes = 0;
    let stmtCount = 0;
    let outerAroundCount = 0;
    const stmtCounterExt = extension(
      "test.stmtCounter",
      unit(
        async (u, next) => {
          if (u.kind === "statement") stmtCount += 1;
          const outcome = await next();
          if (u.kind === "operation") {
            for (const entry of notes(u)) {
              if (
                entry &&
                typeof entry === "object" &&
                "log" in entry &&
                entry.log === "cache" &&
                "meta" in entry &&
                entry.meta &&
                typeof entry.meta === "object" &&
                "event" in entry.meta &&
                entry.meta.event === "hit" &&
                "status" in entry.meta &&
                entry.meta.status === "stale"
              )
                staleHits++;
            }
          }
          if (
            u.kind === "cache" &&
            u.operation === "revalidate" &&
            outcome.status === "success"
          )
            refreshes++;
          return outcome;
        },
        ["statement", "operation", "cache"]
      )
    );
    const outerAroundExt = extension(
      "test.outerAround",
      around(
        () => (run) => {
          outerAroundCount += 1;
          return run();
        },
        target(reads)
      )
    );
    const volatileExt = extension(
      "test.volatileArg",
      args({
        tag: accepts(v.string()).on(reads).volatile(),
      })
    );

    const base = createClient({ schema, driver: sqlDriver });
    const steps: ObservedStep[] = [];
    let lastReadAllClient: ClientSlot | undefined;
    let sawAuthorCached = false;
    let sawAutoInvalidateFalseWrite = false;
    let sawV2WriteAfterV1Read = false;
    let sawV1Read = false;

    try {
      const cacheV1Ext = cache({
        driver: sharedCache,
        version: "v1",
        waitUntil,
        swr: staleWhileRevalidate,
      });
      const cacheV2Ext = cache({
        driver: sharedCache,
        version: 2,
        waitUntil,
        swr: staleWhileRevalidate,
      });

      const dbA = base
        .$extends(stmtCounterExt)
        .$extends(cacheV1Ext)
        .$extends(outerAroundExt)
        .$extends(volatileExt);
      const dbB = base
        .$extends(stmtCounterExt)
        .$extends(cacheV1Ext)
        .$extends(outerAroundExt)
        .$extends(volatileExt);
      const dbV2 = base.$extends(stmtCounterExt).$extends(cacheV2Ext);

      const pickClient = (slot: ClientSlot) => (slot === "A" ? dbA : dbB);

      await push(base);
      await base.author.create({ data: { id: "a1", name: "Author 1" } });
      await base.author.create({ data: { id: "a2", name: "Author 2" } });

      for (const action of history.actions) {
        switch (action.kind) {
          case "readAll": {
            const client = pickClient(action.client);
            staleHits = 0;
            refreshes = 0;
            const beforeStmt = stmtCount;
            const beforeAround = outerAroundCount;
            const rows = (await client
              .$withCache({
                ttl: TTL_MS,
                ...(action.swr ? { swr: SWR_MS } : {}),
                ...(action.suffix === "alt" ? { key: "alt" } : {}),
                ...(action.bypass ? { bypass: true } : {}),
              })
              .note.findMany({
                orderBy: { id: "asc" },
              })) as unknown as NoteData[];
            await flushCache();
            const deltaStmt = stmtCount - beforeStmt;
            const deltaAround = outerAroundCount - beforeAround;
            const normalized = rows.map(normalizeNote);
            sawV1Read = true;
            if (deltaStmt === 0) {
              observe("reach", "cacheHit");
              if (lastReadAllClient && lastReadAllClient !== action.client) {
                observe("reach", "sharedClientHit");
              }
              if (rows.length > 0) observe("reach", "codecHitMissEquivalence");
              if (sawAutoInvalidateFalseWrite) {
                observe("reach", "autoInvalidateFalsePreservesHit");
              }
              if (sawV2WriteAfterV1Read) {
                observe("reach", "versionIsolation");
              }
            } else if (staleHits === 1 && refreshes === 1) {
              observe("reach", "swrStaleHitAndRefresh");
            } else if (!action.bypass && staleHits === 0 && refreshes === 0) {
              observe("reach", "cacheMiss");
            }
            lastReadAllClient = action.client;
            steps.push({
              kind: "readAll",
              ...(staleHits || refreshes
                ? { swr: { staleHits, refreshes } }
                : {}),
              rows: normalized,
              dbStatements: deltaStmt,
              outerAroundDelta: deltaAround,
            });
            break;
          }
          case "readOne": {
            const client = pickClient(action.client);
            const beforeStmt = stmtCount;
            const beforeAround = outerAroundCount;
            const row = (await client
              .$withCache({
                ttl: TTL_MS,
                ...(action.suffix === "alt" ? { key: "alt" } : {}),
              })
              .note.findUnique({
                where: { id: action.id },
              })) as unknown as NoteData | null;
            await flushCache();
            const deltaStmt = stmtCount - beforeStmt;
            const deltaAround = outerAroundCount - beforeAround;
            if (deltaStmt === 0) {
              observe("reach", "cacheHit");
              if (row !== null) observe("reach", "codecHitMissEquivalence");
            } else {
              observe("reach", "cacheMiss");
            }
            steps.push({
              kind: "readOne",
              rows: row ? normalizeNote(row) : null,
              dbStatements: deltaStmt,
              outerAroundDelta: deltaAround,
            });
            break;
          }
          case "readAuthor": {
            const client = pickClient(action.client);
            const beforeStmt = stmtCount;
            const beforeAround = outerAroundCount;
            const rows = await client
              .$withCache({ ttl: TTL_MS })
              .author.findMany({
                orderBy: { id: "asc" },
                include: { notes: { select: { id: true } } },
              });
            await flushCache();
            const deltaStmt = stmtCount - beforeStmt;
            const deltaAround = outerAroundCount - beforeAround;
            const normalized = rows.map((a) => ({
              id: a.id,
              name: a.name,
              noteIds: a.notes.map((n) => n.id).sort(),
            }));
            if (deltaStmt === 0) {
              observe("reach", "cacheHit");
            } else {
              observe("reach", "cacheMiss");
            }
            sawAuthorCached = true;
            steps.push({
              kind: "readAuthor",
              rows: normalized,
              dbStatements: deltaStmt,
              outerAroundDelta: deltaAround,
            });
            break;
          }
          case "readPlain": {
            const beforeStmt = stmtCount;
            const beforeAround = outerAroundCount;
            const rows = (await dbA.note.findMany({
              orderBy: { id: "asc" },
            })) as unknown as NoteData[];
            const deltaStmt = stmtCount - beforeStmt;
            const deltaAround = outerAroundCount - beforeAround;
            steps.push({
              kind: "readPlain",
              rows: rows.map(normalizeNote),
              dbStatements: deltaStmt,
              outerAroundDelta: deltaAround,
            });
            break;
          }
          case "readVolatile": {
            observe("reach", "unkeyableVolatileBypass");
            const beforeStmt = stmtCount;
            const beforeAround = outerAroundCount;
            const rows = (await dbA.$withCache({ ttl: TTL_MS }).note.findMany({
              orderBy: { id: "asc" },
              tag: "volatile-call",
            })) as unknown as NoteData[];
            await flushCache();
            const deltaStmt = stmtCount - beforeStmt;
            const deltaAround = outerAroundCount - beforeAround;
            steps.push({
              kind: "readVolatile",
              rows: rows.map(normalizeNote),
              dbStatements: deltaStmt,
              outerAroundDelta: deltaAround,
            });
            break;
          }
          case "readInTx": {
            observe("reach", "readInsideTx");
            const payload = makeNoteData(action.id, "a1", action.value);
            let txObserved: NormalizedNote | null = null;
            const beforeStmt = stmtCount;
            const beforeAround = outerAroundCount;
            try {
              await dbA.$transaction(async (tx) => {
                await tx.note.upsert({
                  where: { id: action.id },
                  create: payload,
                  update: {
                    authorId: payload.authorId,
                    value: payload.value,
                    big: payload.big,
                    amount: payload.amount,
                    at: payload.at,
                    raw: payload.raw,
                    meta: payload.meta,
                    loc: payload.loc,
                  },
                });
                const seen = (await tx.note.findUnique({
                  where: { id: action.id },
                })) as unknown as NoteData | null;
                txObserved = seen ? normalizeNote(seen) : null;
                if (!action.commit) throw new RollbackSentinelError();
              });
            } catch (error) {
              if (action.commit || !(error instanceof RollbackSentinelError)) {
                throw error;
              }
            }
            await flushCache();
            steps.push({
              kind: "readInTx",
              rows: txObserved,
              dbStatements: stmtCount - beforeStmt,
              outerAroundDelta: outerAroundCount - beforeAround,
            });
            break;
          }
          case "readInArrayTx": {
            observe("reach", "readInArrayTx");
            const beforeStmt = stmtCount;
            const beforeAround = outerAroundCount;
            const [rows] = (await dbA.$transaction([
              dbA
                .$withCache({ ttl: TTL_MS })
                .note.findMany({ orderBy: { id: "asc" } }) as never,
            ])) as unknown as [NoteData[]];
            await flushCache();
            steps.push({
              kind: "readInArrayTx",
              rows: rows.map(normalizeNote),
              dbStatements: stmtCount - beforeStmt,
              outerAroundDelta: outerAroundCount - beforeAround,
            });
            break;
          }
          case "upsert": {
            const payload = makeNoteData(
              action.id,
              action.authorId,
              action.value
            );
            const cacheOpt =
              action.invalidation === "auto"
                ? undefined
                : action.invalidation === "none"
                  ? { autoInvalidate: false }
                  : { autoInvalidate: false, invalidate: ["note:*"] };
            await dbA.note.upsert({
              where: { id: action.id },
              create: payload,
              update: {
                authorId: payload.authorId,
                value: payload.value,
                big: payload.big,
                amount: payload.amount,
                at: payload.at,
                raw: payload.raw,
                meta: payload.meta,
                loc: payload.loc,
              },
              ...(cacheOpt ? { cache: cacheOpt } : {}),
            });
            await flushCache();
            if (action.invalidation === "none") {
              sawAutoInvalidateFalseWrite = true;
            } else if (action.invalidation === "selectiveNote") {
              observe("reach", "selectiveInvalidate");
              sawAutoInvalidateFalseWrite = false;
            } else {
              sawAutoInvalidateFalseWrite = false;
              sawV2WriteAfterV1Read = false;
            }
            break;
          }
          case "nestedAuthorWrite": {
            const sample = makeNoteData("k1", action.authorId, action.value);
            await dbA.author.update({
              where: { id: action.authorId },
              data: {
                name: `Author-${action.authorId}-v${action.value}`,
                notes: {
                  updateMany: {
                    where: {},
                    data: {
                      value: sample.value,
                      big: sample.big,
                      amount: sample.amount,
                      at: sample.at,
                      raw: sample.raw,
                      meta: sample.meta,
                      loc: sample.loc,
                    },
                  },
                },
              },
            });
            await flushCache();
            if (sawAuthorCached) observe("reach", "nestedModelInvalidation");
            sawAutoInvalidateFalseWrite = false;
            sawV2WriteAfterV1Read = false;
            break;
          }
          case "delete": {
            await dbA.note.deleteMany({ where: { id: action.id } });
            await flushCache();
            sawAutoInvalidateFalseWrite = false;
            sawV2WriteAfterV1Read = false;
            break;
          }
          case "txCommit": {
            const payload = makeNoteData(
              action.id,
              action.authorId,
              action.value
            );
            await dbA.$transaction(async (tx) => {
              await tx.note.upsert({
                where: { id: action.id },
                create: payload,
                update: {
                  authorId: payload.authorId,
                  value: payload.value,
                  big: payload.big,
                  amount: payload.amount,
                  at: payload.at,
                  raw: payload.raw,
                  meta: payload.meta,
                  loc: payload.loc,
                },
              });
              if (action.explicitInvalidate) {
                await (tx as unknown as typeof dbA).$invalidate("note:*");
              }
            });
            await flushCache();
            sawAutoInvalidateFalseWrite = false;
            sawV2WriteAfterV1Read = false;
            break;
          }
          case "txRollback": {
            const payload = makeNoteData(
              action.id,
              action.authorId,
              action.value
            );
            let caughtSentinel = false;
            try {
              await dbA.$transaction(async (tx) => {
                await tx.note.upsert({
                  where: { id: action.id },
                  create: payload,
                  update: {
                    authorId: payload.authorId,
                    value: payload.value,
                    big: payload.big,
                    amount: payload.amount,
                    at: payload.at,
                    raw: payload.raw,
                    meta: payload.meta,
                    loc: payload.loc,
                  },
                });
                if (action.explicitInvalidate) {
                  await (tx as unknown as typeof dbA).$invalidate("note:*");
                }
                throw new RollbackSentinelError();
              });
            } catch (error) {
              if (!(error instanceof RollbackSentinelError)) throw error;
              caughtSentinel = true;
            }
            if (!caughtSentinel) {
              throw new Error("txRollback did not throw RollbackSentinelError");
            }
            await flushCache();
            observe("reach", "txRollbackPreservesStateAndCache");
            break;
          }
          case "arrayTx": {
            const payload = makeNoteData(
              action.id,
              action.authorId,
              action.value
            );
            if (action.forceFailure) {
              let failed = false;
              try {
                await dbA.$transaction([
                  dbA.note.upsert({
                    where: { id: action.id },
                    create: payload,
                    update: {
                      authorId: payload.authorId,
                      value: payload.value,
                      big: payload.big,
                      amount: payload.amount,
                      at: payload.at,
                      raw: payload.raw,
                      meta: payload.meta,
                      loc: payload.loc,
                    },
                  }),
                  // Deliberate PK collision to force atomic rollback of the array batch.
                  dbA.author.create({ data: { id: "a1", name: "duplicate" } }),
                ]);
              } catch (error) {
                if (!(error instanceof UniqueConstraintError)) throw error;
                failed = true;
              }
              if (!failed) {
                throw new Error("arrayTx forceFailure did not reject");
              }
            } else {
              await dbA.$transaction([
                dbA.note.upsert({
                  where: { id: action.id },
                  create: payload,
                  update: {
                    authorId: payload.authorId,
                    value: payload.value,
                    big: payload.big,
                    amount: payload.amount,
                    at: payload.at,
                    raw: payload.raw,
                    meta: payload.meta,
                    loc: payload.loc,
                  },
                }),
              ]);
              sawAutoInvalidateFalseWrite = false;
              sawV2WriteAfterV1Read = false;
            }
            await flushCache();
            break;
          }
          case "invalidate": {
            if (action.target === "all") {
              await dbA.$invalidate("*");
            } else {
              await dbA.$invalidate("note:*");
            }
            await flushCache();
            break;
          }
          case "advanceClock": {
            clock.advance(action.ms);
            break;
          }
          case "otherVersionRead": {
            const beforeStmt = stmtCount;
            const beforeAround = outerAroundCount;
            const rows = (await dbV2.$withCache({ ttl: TTL_MS }).note.findMany({
              orderBy: { id: "asc" },
            })) as unknown as NoteData[];
            await flushCache();
            steps.push({
              kind: "otherVersionRead",
              rows: rows.map(normalizeNote),
              dbStatements: stmtCount - beforeStmt,
              outerAroundDelta: outerAroundCount - beforeAround,
            });
            break;
          }
          case "otherVersionWrite": {
            const payload = makeNoteData(
              action.id,
              action.authorId,
              action.value
            );
            await dbV2.note.upsert({
              where: { id: action.id },
              create: payload,
              update: {
                authorId: payload.authorId,
                value: payload.value,
                big: payload.big,
                amount: payload.amount,
                at: payload.at,
                raw: payload.raw,
                meta: payload.meta,
                loc: payload.loc,
              },
            });
            await flushCache();
            if (sawV1Read) sawV2WriteAfterV1Read = true;
            break;
          }
          default: {
            const exhaustive: never = action;
            return exhaustive;
          }
        }
      }
      observe("steps", steps);
    } catch (error) {
      observe(
        "error",
        error instanceof Error
          ? `${error.name}: ${error.message}`
          : String(error)
      );
    } finally {
      await sharedCache.disconnect();
      await base.$disconnect();
      await sqlDriver.disconnect();
    }
  },
  check: (_history, observations, expected) => {
    const err = observations.find((o) => o.checkpoint === "error")?.value;
    if (err !== undefined) {
      return violation(
        "error",
        `unexpected error during cache history: ${String(err)}`,
        "cached reads match committed state"
      );
    }
    const actual = observations.find((o) => o.checkpoint === "steps")?.value as
      | readonly ObservedStep[]
      | undefined;
    if (!actual) {
      return violation(
        "steps",
        "no read observations recorded",
        "cached reads match committed state"
      );
    }
    const lenDiff = differs(
      "steps",
      "cached reads match committed state",
      actual.length,
      expected.length,
      "step count mismatch"
    );
    if (lenDiff) return lenDiff;

    for (let i = 0; i < expected.length; i += 1) {
      const got = actual[i]!;
      const exp = expected[i]!;
      const rowDiff = differs(
        "steps",
        "cached reads match committed state",
        { kind: got.kind, rows: got.rows },
        { kind: exp.kind, rows: exp.rows },
        `step ${i} (${exp.kind}) returned mismatched rows or codec types`
      );
      if (rowDiff) return rowDiff;

      const swrDiff = differs(
        "steps",
        "stale hit and refresh",
        got.swr,
        exp.swr,
        `step ${i} (${exp.kind}) stale hits or completed refreshes differed`
      );
      if (swrDiff) return swrDiff;
      if (exp.expectedDbStatements === "atLeast1") {
        if (got.dbStatements < 1) {
          return violation(
            "steps",
            `step ${i} (${exp.kind}) expected at least 1 DB statement, got ${got.dbStatements}`,
            "cache efficiency and bypass"
          );
        }
      } else if (got.dbStatements !== exp.expectedDbStatements) {
        return violation(
          "steps",
          `step ${i} (${exp.kind}) issued ${got.dbStatements} DB statement(s), expected ${exp.expectedDbStatements}`,
          "cache efficiency and bypass",
          { actual: got.dbStatements, expected: exp.expectedDbStatements }
        );
      }

      if (got.outerAroundDelta !== exp.expectedOuterAroundDelta) {
        return violation(
          "steps",
          `step ${i} (${exp.kind}) outer around saw ${got.outerAroundDelta} calls, expected ${exp.expectedOuterAroundDelta}`,
          "cache inner ordering",
          {
            actual: got.outerAroundDelta,
            expected: exp.expectedOuterAroundDelta,
          }
        );
      }
    }
    return pass;
  },
  calibrations: [
    {
      name: "rejects a completed refresh with no stale hit reported",
      law: "stale hit and refresh",
      history: { constructed: "swr-stale-hit-and-refresh" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "steps" && Array.isArray(o.value)
            ? {
                ...o,
                value: o.value.map((step: ObservedStep) =>
                  step.swr
                    ? { ...step, swr: { ...step.swr, staleHits: 0 } }
                    : step
                ),
              }
            : o
        ),
    },
    {
      name: "rejects stale read after committed write",
      law: "cached reads match committed state",
      history: {
        fixed: "read-then-tx-commit-then-read-then-tx-rollback-then-read",
      },
      corrupt: (trace) => {
        const entry = trace.find(
          (o) =>
            o.checkpoint === "steps" &&
            Array.isArray(o.value) &&
            o.value.length >= 2
        );
        if (!entry) return undefined;
        const arr = [...(entry.value as ObservedStep[])];
        arr[1] = { ...arr[1]!, rows: arr[0]!.rows };
        return trace.map((o) => (o === entry ? { ...o, value: arr } : o));
      },
    },
    {
      name: "rejects redundant DB roundtrip on cache hit (efficiency law)",
      law: "cache efficiency and bypass",
      history: { constructed: "hit-miss-shared-client-and-codecs" },
      corrupt: (trace) => {
        const entry = trace.find(
          (o) =>
            o.checkpoint === "steps" &&
            Array.isArray(o.value) &&
            o.value.length >= 2
        );
        if (!entry) return undefined;
        const arr = [...(entry.value as ObservedStep[])];
        arr[1] = { ...arr[1]!, dbStatements: 1 };
        return trace.map((o) => (o === entry ? { ...o, value: arr } : o));
      },
    },
    {
      name: "rejects codec type degradation on cache hit (BigInt turned to string)",
      law: "cached reads match committed state",
      history: { constructed: "hit-miss-shared-client-and-codecs" },
      corrupt: (trace) => {
        const entry = trace.find(
          (o) =>
            o.checkpoint === "steps" &&
            Array.isArray(o.value) &&
            o.value.length >= 2
        );
        if (!entry) return undefined;
        const arr = [...(entry.value as ObservedStep[])];
        const rows = arr[1]!.rows as readonly NormalizedNote[];
        if (!Array.isArray(rows) || rows.length === 0) return undefined;
        arr[1] = {
          ...arr[1]!,
          rows: [{ ...rows[0]!, bigType: "string" }, ...rows.slice(1)],
        };
        return trace.map((o) => (o === entry ? { ...o, value: arr } : o));
      },
    },
    {
      name: "rejects cache hiding hits from outer around hooks",
      law: "cache inner ordering",
      history: { constructed: "hit-miss-shared-client-and-codecs" },
      corrupt: (trace) => {
        const entry = trace.find(
          (o) =>
            o.checkpoint === "steps" &&
            Array.isArray(o.value) &&
            o.value.length >= 2
        );
        if (!entry) return undefined;
        const arr = [...(entry.value as ObservedStep[])];
        arr[1] = { ...arr[1]!, outerAroundDelta: 0 };
        return trace.map((o) => (o === entry ? { ...o, value: arr } : o));
      },
    },
  ],
});

// =============================================================================
// 2. Un-Flushed Scheduled Concurrency / Race Oracle (`scheduleFrom`)
// =============================================================================

class ScheduledMemoryCache extends MemoryCache {
  protected override readonly clock: CacheClock;
  readonly #scheduler: DataScheduler;

  constructor(clock: CacheClock, scheduler: DataScheduler) {
    super({ maxEntries: 128 });
    this.clock = clock;
    this.#scheduler = scheduler;
  }

  protected override async get<T>(key: string): Promise<CacheEntry<T> | null> {
    return this.#scheduler.schedule(super.get<T>(key), `get ${key}`, "get");
  }

  protected override async set<T>(
    key: string,
    storageTtl: number,
    entry: CacheEntry<T>
  ): Promise<void> {
    return this.#scheduler.schedule(
      super.set(key, storageTtl, entry),
      `set ${key}`,
      "set"
    );
  }

  protected override async delete(keys: string[]): Promise<void> {
    return this.#scheduler.schedule(super.delete(keys), "delete", "invalidate");
  }

  protected override async clear(prefix: string): Promise<void> {
    return this.#scheduler.schedule(super.clear(prefix), "clear", "invalidate");
  }
}

interface RaceHistory {
  readonly scenario: "lateSetVsInvalidate" | "swrRefreshVsWrite";
  readonly initialValue: number;
  readonly updatedValue: number;
  readonly choices: readonly number[];
}

const raceHistoryArb: fc.Arbitrary<RaceHistory> = fc.record({
  scenario: fc.constantFrom<"lateSetVsInvalidate" | "swrRefreshVsWrite">(
    "lateSetVsInvalidate",
    "swrRefreshVsWrite"
  ),
  initialValue: fc.integer({ min: 1, max: 20 }),
  updatedValue: fc.integer({ min: 21, max: 50 }),
  choices: fc.array(fc.integer({ min: 0, max: 5 }), {
    minLength: 4,
    maxLength: 16,
  }),
});

oracleProperty<RaceHistory, { readonly finalValue: number }>({
  id: "viborm.cache.scheduled-races",
  law: {
    statement:
      "Under any deterministic interleaving of backend get/set/clear promises (without forced flushCache), a late cache fill or SWR background refresh started before an invalidating write never leaves stale post-commit data in MemoryCache.",
    authority:
      "src/cache/AGENTS.md — Backend rules (invalidation suppresses earlier fills)",
    limits:
      "Single-process CacheDriver with deterministic DataScheduler interleaving on SQLite3.",
  },
  owns: [
    "src/cache/extension.ts",
    "src/cache/driver.ts",
    "src/cache/revalidate.ts",
  ],
  histories: {
    arbitrary: raceHistoryArb,
    runs: 40,
    fixedSeeds: [20_261_208],
    states: ["lateSetVsInvalidate", "swrRefreshVsWrite"],
    constructed: [
      {
        name: "late-set-after-invalidation",
        enters: ["lateSetVsInvalidate"],
        build: () => ({
          scenario: "lateSetVsInvalidate",
          initialValue: 1,
          updatedValue: 25,
          choices: [0, 1, 2, 0, 1, 0],
        }),
      },
      {
        name: "swr-refresh-racing-write",
        enters: ["swrRefreshVsWrite"],
        build: () => ({
          scenario: "swrRefreshVsWrite",
          initialValue: 2,
          updatedValue: 30,
          choices: [1, 0, 2, 1, 0, 1],
        }),
      },
    ],
    fixed: [
      {
        name: "clear-before-delayed-set",
        history: {
          scenario: "lateSetVsInvalidate",
          initialValue: 3,
          updatedValue: 40,
          choices: [0, 1, 0, 1, 0, 1],
        },
      },
    ],
  },
  model: (history) => ({ finalValue: history.updatedValue }),
  driver: async (history, observe) => {
    observe("reach", history.scenario);
    const sqlDriver = new SQLite3Driver();
    const clock = createTestClock(0);
    const scheduler = scheduleFrom(history.choices);
    const cacheDriver = new ScheduledMemoryCache(clock, scheduler);
    const pending: Promise<unknown>[] = [];
    const base = createClient({ schema, driver: sqlDriver });

    const drainScheduled = async <T>(work: Promise<T>): Promise<T> => {
      let done = false;
      const tracked = work.finally(() => {
        done = true;
      });
      tracked.catch(() => undefined);
      while (!done) {
        await scheduler.waitIdle();
      }
      return work;
    };

    try {
      const db = base.$extends(
        cache({
          driver: cacheDriver,
          version: "race-v1",
          swr: staleWhileRevalidate,
          waitUntil: (promise) => {
            pending.push(promise);
          },
        })
      );
      await push(base);
      await base.author.create({ data: { id: "a1", name: "Author 1" } });
      const initial = makeNoteData("k1", "a1", history.initialValue);
      await base.note.create({ data: initial });

      const updated = makeNoteData("k1", "a1", history.updatedValue);

      if (history.scenario === "lateSetVsInvalidate") {
        // Start a cold cached read (whose `set` is scheduled asynchronously)
        // concurrently with a committing write that invalidates the scope.
        const readP = db
          .$withCache({ ttl: TTL_MS })
          .note.findUnique({ where: { id: "k1" } });
        const writeP = db.note.update({
          where: { id: "k1" },
          data: {
            value: updated.value,
            big: updated.big,
            amount: updated.amount,
            at: updated.at,
            raw: updated.raw,
            meta: updated.meta,
            loc: updated.loc,
          },
        });
        await drainScheduled(Promise.all([readP, writeP]));
        while (pending.length > 0) {
          await drainScheduled(Promise.allSettled(pending.splice(0)));
        }
      } else {
        // Warm cache, advance into SWR stale window, then race an SWR read
        // (spawning background refresh) against a committing write.
        await drainScheduled(
          db
            .$withCache({ ttl: TTL_MS, swr: SWR_MS })
            .note.findUnique({ where: { id: "k1" } })
        );
        while (pending.length > 0) {
          await drainScheduled(Promise.allSettled(pending.splice(0)));
        }

        clock.advance(15_000);
        const staleP = db
          .$withCache({ ttl: TTL_MS, swr: SWR_MS })
          .note.findUnique({ where: { id: "k1" } });
        const writeP = db.note.update({
          where: { id: "k1" },
          data: {
            value: updated.value,
            big: updated.big,
            amount: updated.amount,
            at: updated.at,
            raw: updated.raw,
            meta: updated.meta,
            loc: updated.loc,
          },
        });
        await drainScheduled(Promise.all([staleP, writeP]));
        while (pending.length > 0) {
          await drainScheduled(Promise.allSettled(pending.splice(0)));
        }
      }

      // After all scheduled work settles, a subsequent cached read MUST see updatedValue.
      const finalRow = (await drainScheduled(
        db.$withCache({ ttl: TTL_MS }).note.findUnique({ where: { id: "k1" } })
      )) as unknown as NoteData | null;
      observe("finalValue", finalRow?.value ?? null);
    } catch (error) {
      observe(
        "error",
        error instanceof Error
          ? `${error.name}: ${error.message}`
          : String(error)
      );
    } finally {
      await cacheDriver.disconnect();
      await base.$disconnect();
      await sqlDriver.disconnect();
    }
  },
  check: (_history, observations, expected) => {
    const err = observations.find((o) => o.checkpoint === "error")?.value;
    if (err !== undefined) {
      return violation(
        "error",
        `unexpected error during scheduled race: ${String(err)}`,
        "post-race cached read reflects committed write"
      );
    }
    const actual = observations.find(
      (o) => o.checkpoint === "finalValue"
    )?.value;
    return (
      differs(
        "finalValue",
        "post-race cached read reflects committed write",
        actual,
        expected.finalValue,
        "Stale value survived a scheduled cache fill/invalidation race"
      ) ?? pass
    );
  },
  calibrations: [
    {
      name: "rejects stale pre-write value after race settles",
      law: "post-race cached read reflects committed write",
      history: { fixed: "clear-before-delayed-set" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "finalValue" ? { ...o, value: 3 } : o
        ),
    },
  ],
});

// =============================================================================
// 3. Cache Extension Configuration & Error-Boundary Contract Oracle
// =============================================================================

type BoundaryCase =
  | "raw-batch-refusal-parity"
  | "raw-bypasses-model-cache"
  | "invalid-driver"
  | "invalid-version-nan"
  | "invalid-version-inf"
  | "invalid-version-object"
  | "invalid-waitUntil"
  | "valid-numeric-version"
  | "swr-without-config"
  | "write-through-withCache"
  | "invalidate-invalid-key-rethrows-viborm-error"
  | "invalidate-backend-error-wraps-config-error"
  | "invalidate-backend-non-error-omits-cause"
  | "settled-write-backend-error-carries-meta"
  | "settled-write-viborm-error-still-wraps"
  | "settled-write-non-error-omits-cause"
  | "namespace-isolates-cache-scopes"
  | "swr-dual-failure"
  | "swr-revalidation-unit-carries-operation-and-database";

const BOUNDARY_CASES: readonly BoundaryCase[] = [
  "raw-batch-refusal-parity",
  "raw-bypasses-model-cache",
  "invalid-driver",
  "invalid-version-nan",
  "invalid-version-inf",
  "invalid-version-object",
  "invalid-waitUntil",
  "valid-numeric-version",
  "swr-without-config",
  "write-through-withCache",
  "invalidate-invalid-key-rethrows-viborm-error",
  "invalidate-backend-error-wraps-config-error",
  "invalidate-backend-non-error-omits-cause",
  "settled-write-backend-error-carries-meta",
  "settled-write-viborm-error-still-wraps",
  "settled-write-non-error-omits-cause",
  "namespace-isolates-cache-scopes",
  "swr-dual-failure",
  "swr-revalidation-unit-carries-operation-and-database",
];

interface BoundaryOutcome {
  readonly rawBypass?: unknown;
  readonly swr?: {
    readonly staleRows: unknown;
    readonly scheduled: number;
    readonly status: unknown;
    readonly workerPrimary: boolean;
    readonly retainedBoth: boolean;
  };
  readonly ok: boolean;
  readonly errorClass?: string;
  readonly messageContains?: string;
  readonly hasCause?: boolean;
  readonly metaMethod?: unknown;
  readonly metaModel?: unknown;
  readonly metaOperation?: unknown;
  readonly metaCommitCertainty?: unknown;
}

function expectedBoundaryOutcome(kind: BoundaryCase): BoundaryOutcome {
  switch (kind) {
    case "raw-batch-refusal-parity":
      return {
        ok: true,
        rawBypass: {
          refusals: [
            VibORMErrorCode.UNIQUE_CONSTRAINT,
            VibORMErrorCode.UNIQUE_CONSTRAINT,
          ],
          rows: [],
        },
      };
    case "raw-bypasses-model-cache":
      return {
        ok: true,
        rawBypass: {
          cold: [{ name: "old" }],
          warm: [{ name: "old" }],
          modelSends: 1,
          before: [{ name: "old" }],
          after: [{ name: "new" }],
          affected: 1,
          rawSends: 3,
          rawCacheUnits: 0,
        },
      };
    case "invalid-driver":
      return {
        ok: false,
        errorClass: "CacheConfigurationError",
        messageContains: "CacheDriver instance",
      };
    case "invalid-version-nan":
    case "invalid-version-inf":
    case "invalid-version-object":
      return {
        ok: false,
        errorClass: "CacheConfigurationError",
        messageContains: '"version" must be a string or finite number',
      };
    case "invalid-waitUntil":
      return {
        ok: false,
        errorClass: "CacheConfigurationError",
        messageContains: '"waitUntil" must be a function',
      };
    case "valid-numeric-version":
      return { ok: true };
    case "swr-without-config":
      return {
        ok: false,
        errorClass: "CacheConfigurationError",
        messageContains: 'view\'s "swr" option needs the cache configured',
      };
    case "write-through-withCache":
      return {
        ok: false,
        errorClass: "CacheOperationNotCacheableError",
        messageContains: "create",
      };
    case "invalidate-invalid-key-rethrows-viborm-error":
      return {
        ok: false,
        errorClass: "CacheInvalidKeyError",
      };
    case "invalidate-backend-error-wraps-config-error":
      return {
        ok: false,
        errorClass: "CacheConfigurationError",
        messageContains: "Cache invalidation failed.",
        hasCause: true,
        metaMethod: "invalidate",
      };
    case "invalidate-backend-non-error-omits-cause":
      return {
        ok: false,
        errorClass: "CacheConfigurationError",
        messageContains: "Cache invalidation failed.",
        hasCause: false,
        metaMethod: "invalidate",
      };
    case "settled-write-backend-error-carries-meta":
      return {
        ok: false,
        errorClass: "CacheConfigurationError",
        messageContains: "after mutation 'create' on model 'author'",
        hasCause: true,
        metaMethod: "invalidate",
        metaModel: "author",
        metaOperation: "create",
        metaCommitCertainty: "committed",
      };
    case "settled-write-viborm-error-still-wraps":
      return {
        ok: false,
        errorClass: "CacheConfigurationError",
        messageContains: "after mutation 'create' on model 'author'",
        hasCause: true,
        metaMethod: "invalidate",
        metaModel: "author",
        metaOperation: "create",
        metaCommitCertainty: "committed",
      };
    case "settled-write-non-error-omits-cause":
      return {
        ok: false,
        errorClass: "CacheConfigurationError",
        messageContains: "after mutation 'create' on model 'author'",
        hasCause: false,
        metaMethod: "invalidate",
        metaModel: "author",
        metaOperation: "create",
        metaCommitCertainty: "committed",
      };
    case "namespace-isolates-cache-scopes":
      return {
        ok: true,
        metaMethod: "namespace-isolated",
      };
    case "swr-dual-failure":
    case "swr-revalidation-unit-carries-operation-and-database":
      return {
        swr: {
          staleRows: [{ id: "a1", name: "old" }],
          scheduled: 1,
          status: kind === "swr-dual-failure" ? "failure" : "success",
          workerPrimary: kind === "swr-dual-failure",
          retainedBoth: kind === "swr-dual-failure",
        },
        ok: true,
        metaOperation: "findMany",
        metaModel: "sqlite:sqlite3",
      };
    default: {
      const exhaustive: never = kind;
      return exhaustive;
    }
  }
}

oracleProperty<BoundaryCase, BoundaryOutcome>({
  id: "viborm.cache.contract-boundaries",
  law: {
    statement:
      "Raw SQL bypasses the model cache. Adding the cache preserves a rejected raw batch's public attribution and commit certainty. cache(config) validates driver/version/waitUntil, refuses unconfigured SWR and writes through $withCache, rethrows VibORMError from direct $invalidate, and wraps backend invalidation faults in CacheConfigurationError with accurate cause and commitCertainty metadata. SWR preserves the stale result and exposes both revalidation faults with the worker as primary cause.",
    authority: "src/cache/AGENTS.md — Owners, SWR, Invalidation",
    limits:
      "SQLite3 and clocked MemoryCache. The dual fault exercises a failing cache set unit and a failing backend cleanup, without assuming distributed marker exclusivity.",
  },
  owns: [
    "src/cache/extension.ts",
    "src/cache/driver.ts",
    "src/cache/revalidate.ts",
  ],
  histories: {
    enumerated: BOUNDARY_CASES,
    states: [
      "rawBatchRefusalUnchanged",
      "rawReadsSeeUncachedWrite",
      "configValidationRefusal",
      "writeOrSwrGuardRefusal",
      "directInvalidateContract",
      "settledInvalidationWrap",
      "namespaceAndSwrUnit",
    ],
  },
  label: (c) => c,
  model: (c) => expectedBoundaryOutcome(c),
  driver: async (kind, observe) => {
    const sqlDriver =
      kind === "raw-batch-refusal-parity"
        ? createBatchOnlySQLite3Driver()
        : new SQLite3Driver();
    const clock = createTestClock(0);
    const cacheDriver = new ClockedMemoryCache(clock);
    const base = createClient({ schema, driver: sqlDriver });

    const captureError = (error: unknown): BoundaryOutcome => {
      if (error instanceof CacheConfigurationError) {
        const meta = (error.meta ?? {}) as Record<string, unknown>;
        return {
          ok: false,
          errorClass: "CacheConfigurationError",
          messageContains: error.message,
          hasCause: error.cause !== undefined,
          metaMethod: meta.method,
          metaModel: meta.model,
          metaOperation: meta.operation,
          metaCommitCertainty: meta.commitCertainty,
        };
      }
      if (error instanceof CacheOperationNotCacheableError) {
        return {
          ok: false,
          errorClass: "CacheOperationNotCacheableError",
          messageContains: error.message,
        };
      }
      if (error instanceof CacheInvalidKeyError) {
        return {
          ok: false,
          errorClass: "CacheInvalidKeyError",
          messageContains: error.message,
        };
      }
      return {
        ok: false,
        errorClass: error instanceof Error ? error.name : typeof error,
        messageContains: error instanceof Error ? error.message : String(error),
      };
    };

    try {
      await push(base);
      switch (kind) {
        case "raw-batch-refusal-parity": {
          // A unit observer would itself intercept the batch. Compare the
          // errors at the caller, on the same connection with and without cache.
          const db = base.$extends(cache({ driver: cacheDriver }));
          const insert = sql`INSERT INTO author (id, name) VALUES ('a1', 'first')`;
          const duplicate = sql`INSERT INTO author (id, name) VALUES ('a1', 'second')`;
          const refusal = async (batch: Promise<unknown>) => {
            try {
              await batch;
              return null;
            } catch (error) {
              if (
                !(
                  error instanceof UniqueConstraintError &&
                  error.code === VibORMErrorCode.UNIQUE_CONSTRAINT
                )
              )
                throw error;
              return {
                code: error.code,
                operation: error.meta.operation,
                statementIndex: error.meta.statementIndex,
                commitCertainty: error.meta.commitCertainty,
              };
            }
          };
          const plain = await refusal(
            base.$transaction([
              base.$executeRaw(insert),
              base.$executeRaw(duplicate),
            ])
          );
          const cached = await refusal(
            db.$transaction([db.$executeRaw(insert), db.$executeRaw(duplicate)])
          );
          observe("raw-control", plain);
          observe("raw-with-cache", cached);
          observe("outcome", {
            ok: true,
            rawBypass: {
              refusals: [plain?.code, cached?.code],
              rows: await base.author.findMany(),
            },
          });
          break;
        }
        case "raw-bypasses-model-cache": {
          await base.author.create({ data: { id: "a1", name: "old" } });
          let sends = 0;
          let cacheUnits = 0;
          const db = base.$extends(cache({ driver: cacheDriver })).$extends(
            extension(
              "raw-observer",
              unit(
                (u, next) => {
                  if (u.kind === "statement") sends++;
                  if (u.kind === "cache") cacheUnits++;
                  return next();
                },
                ["statement", "cache"]
              )
            )
          );
          const view = db.$withCache({ ttl: "10s" });
          const model = () => view.author.findMany({ select: { name: true } });
          const cold = await model();
          const warm = await model();
          const modelSends = sends;
          cacheUnits = 0;
          const raw = () =>
            db.$queryRaw`SELECT name FROM author WHERE id = ${"a1"}`;
          const before = await raw();
          const affected =
            await db.$executeRaw`UPDATE author SET name = ${"new"} WHERE id = ${"a1"}`;
          const after = await raw();
          observe("outcome", {
            ok: true,
            rawBypass: {
              cold,
              warm,
              modelSends,
              before,
              after,
              affected,
              rawSends: sends - modelSends,
              rawCacheUnits: cacheUnits,
            },
          });
          break;
        }
        case "invalid-driver": {
          try {
            cache({ driver: {} as never });
            observe("outcome", { ok: true });
          } catch (error) {
            observe("outcome", captureError(error));
          }
          break;
        }
        case "invalid-version-nan": {
          try {
            cache({ driver: cacheDriver, version: Number.NaN });
            observe("outcome", { ok: true });
          } catch (error) {
            observe("outcome", captureError(error));
          }
          break;
        }
        case "invalid-version-inf": {
          try {
            cache({ driver: cacheDriver, version: Number.POSITIVE_INFINITY });
            observe("outcome", { ok: true });
          } catch (error) {
            observe("outcome", captureError(error));
          }
          break;
        }
        case "invalid-version-object": {
          try {
            cache({ driver: cacheDriver, version: {} as never });
            observe("outcome", { ok: true });
          } catch (error) {
            observe("outcome", captureError(error));
          }
          break;
        }
        case "invalid-waitUntil": {
          try {
            cache({ driver: cacheDriver, waitUntil: "nope" as never });
            observe("outcome", { ok: true });
          } catch (error) {
            observe("outcome", captureError(error));
          }
          break;
        }
        case "valid-numeric-version": {
          try {
            const db = base.$extends(
              cache({ driver: cacheDriver, version: 42 })
            );
            await db.$withCache({ ttl: "10s" }).author.findMany();
            observe("outcome", { ok: true });
          } catch (error) {
            observe("outcome", captureError(error));
          }
          break;
        }
        case "swr-without-config": {
          const db = base.$extends(cache({ driver: cacheDriver }));
          try {
            await db.$withCache({ ttl: "10s", swr: "5s" }).author.findMany();
            observe("outcome", { ok: true });
          } catch (error) {
            observe("outcome", captureError(error));
          }
          break;
        }
        case "write-through-withCache": {
          const db = base.$extends(cache({ driver: cacheDriver }));
          try {
            // Runtime contract check: calling a write on a `$withCache` view refuses.
            await (
              db.$withCache({ ttl: "10s" }) as unknown as typeof db
            ).author.create({ data: { id: "a1", name: "Alice" } });
            observe("outcome", { ok: true });
          } catch (error) {
            observe("outcome", captureError(error));
          }
          break;
        }
        case "invalidate-invalid-key-rethrows-viborm-error": {
          const db = base.$extends(cache({ driver: cacheDriver }));
          try {
            await db.$invalidate("viborm:forbidden");
            observe("outcome", { ok: true });
          } catch (error) {
            observe("outcome", captureError(error));
          }
          break;
        }
        case "invalidate-backend-error-wraps-config-error": {
          const db = base.$extends(cache({ driver: cacheDriver }));
          cacheDriver.failNextClear = new Error("redis down");
          try {
            await db.$invalidate("author:*");
            observe("outcome", { ok: true });
          } catch (error) {
            observe("outcome", captureError(error));
          }
          break;
        }
        case "invalidate-backend-non-error-omits-cause": {
          const db = base.$extends(cache({ driver: cacheDriver }));
          cacheDriver.failNextClear = "string failure";
          try {
            await db.$invalidate("author:*");
            observe("outcome", { ok: true });
          } catch (error) {
            observe("outcome", captureError(error));
          }
          break;
        }
        case "settled-write-backend-error-carries-meta": {
          const db = base.$extends(cache({ driver: cacheDriver }));
          cacheDriver.failNextClear = new Error("backend offline");
          try {
            await db.author.create({ data: { id: "a1", name: "Alice" } });
            observe("outcome", { ok: true });
          } catch (error) {
            observe("outcome", captureError(error));
          }
          break;
        }
        case "settled-write-viborm-error-still-wraps": {
          const db = base.$extends(cache({ driver: cacheDriver }));
          cacheDriver.failNextClear = new CacheInvalidKeyError("bad");
          try {
            await db.author.create({ data: { id: "a1", name: "Alice" } });
            observe("outcome", { ok: true });
          } catch (error) {
            observe("outcome", captureError(error));
          }
          break;
        }
        case "settled-write-non-error-omits-cause": {
          const db = base.$extends(cache({ driver: cacheDriver }));
          cacheDriver.failNextClear = "non-error boom";
          try {
            await db.author.create({ data: { id: "a1", name: "Alice" } });
            observe("outcome", { ok: true });
          } catch (error) {
            observe("outcome", captureError(error));
          }
          break;
        }
        case "namespace-isolates-cache-scopes": {
          const driverA = new SQLite3Driver();
          const driverB = new SQLite3Driver();
          try {
            const baseA = createClient({ schema, driver: driverA });
            const baseB = createClient({ schema, driver: driverB });
            await push(baseA);
            await push(baseB);
            await baseA.author.create({ data: { id: "a1", name: "OnlyInA" } });
            await baseB.author.create({ data: { id: "a1", name: "OnlyInB" } });
            // Simulate two database namespaces sharing one cache extension value.
            Object.defineProperty(driverA.adapter, "namespace", {
              value: "ns_a",
              configurable: true,
            });
            Object.defineProperty(driverB.adapter, "namespace", {
              value: "ns_b",
              configurable: true,
            });
            const sharedExt = cache({ driver: cacheDriver, version: "ns-v1" });
            const dbA = baseA.$extends(sharedExt);
            const dbB = baseB.$extends(sharedExt);
            const rowsA = await dbA
              .$withCache({ ttl: "60s" })
              .author.findMany();
            const rowsB = await dbB
              .$withCache({ ttl: "60s" })
              .author.findMany();
            observe("outcome", {
              ok: true,
              metaMethod:
                rowsA[0]?.name === "OnlyInA" && rowsB[0]?.name === "OnlyInB"
                  ? "namespace-isolated"
                  : `collided:${rowsA[0]?.name}:${rowsB[0]?.name}`,
            });
          } catch (error) {
            observe("outcome", captureError(error));
          } finally {
            await driverA.disconnect();
            await driverB.disconnect();
          }
          break;
        }
        case "swr-dual-failure":
        case "swr-revalidation-unit-carries-operation-and-database": {
          try {
            const pendingReval: Promise<unknown>[] = [];
            const worker = new Error("refresh storage failed");
            const cleanup = new Error("cleanup failed");
            let failStore = false;
            let status: unknown;
            let fault: unknown;
            let revalOp: unknown;
            let revalDb: unknown;
            const unitObserver = extension(
              "test.cacheUnitObserver",
              unit(
                async (u, next) => {
                  if (u.operation === "set" && failStore) throw worker;
                  const outcome = await next();
                  if (u.kind === "cache" && u.operation === "revalidate") {
                    status = outcome.status;
                    fault = failure(u);
                    for (const entry of notes(u)) {
                      const n = entry as InstrumentationNote;
                      if (n.span === "viborm.operation") {
                        revalOp = n.attributes?.["db.operation.name"];
                        revalDb = n.database
                          ? `${n.database.dialect}:${n.database.driverName}`
                          : undefined;
                      }
                    }
                  }
                  return outcome;
                },
                ["cache"]
              )
            );
            const db = base.$extends(unitObserver).$extends(
              cache({
                driver: cacheDriver,
                version: "swr-meta",
                swr: staleWhileRevalidate,
                waitUntil: (p) => {
                  pendingReval.push(p);
                },
              })
            );
            const view = db.$withCache({ ttl: TTL_MS, swr: SWR_MS });
            await base.author.create({ data: { id: "a1", name: "old" } });
            await view.author.findMany();
            await Promise.all(pendingReval.splice(0));
            await base.author.update({
              where: { id: "a1" },
              data: { name: "new" },
            });
            clock.advance(15_000);
            if (kind === "swr-dual-failure") {
              failStore = true;
              cacheDriver.failNextDelete = cleanup;
            }
            const staleRows = await view.author.findMany();
            const scheduled = pendingReval.length;
            await Promise.all(pendingReval);
            observe("outcome", {
              swr: {
                staleRows,
                scheduled,
                status,
                workerPrimary: fault instanceof Error && fault.cause === worker,
                retainedBoth:
                  fault instanceof AggregateError &&
                  fault.errors.length === 2 &&
                  fault.errors.includes(worker) &&
                  fault.errors.includes(cleanup),
              },
              ok: true,
              metaOperation: revalOp,
              metaModel: revalDb,
            });
          } catch (error) {
            observe("outcome", captureError(error));
          }
          break;
        }
        default: {
          const exhaustive: never = kind;
          return exhaustive;
        }
      }
    } finally {
      await cacheDriver.disconnect();
      await base.$disconnect();
      await sqlDriver.disconnect();
    }
  },
  check: (_kind, observations, expected) => {
    if (_kind === "raw-batch-refusal-parity") {
      const control = observations.find((o) => o.checkpoint === "raw-control");
      const cached = observations.find(
        (o) => o.checkpoint === "raw-with-cache"
      );
      if (!(control?.value && cached?.value))
        return violation(
          "raw-with-cache",
          "both raw batches must refuse",
          "cache boundary contract"
        );
      const parity = differs(
        "raw-with-cache",
        "cache boundary contract",
        cached.value,
        control.value
      );
      if (parity) return parity;
    }
    const actual = observations.find((o) => o.checkpoint === "outcome")
      ?.value as BoundaryOutcome | undefined;
    if (!actual) {
      return violation(
        "outcome",
        "no boundary outcome recorded",
        "cache boundary contract"
      );
    }
    const baseDiff = differs(
      "outcome",
      "cache boundary contract",
      {
        ok: actual.ok,
        swr: actual.swr,
        rawBypass: actual.rawBypass,
        errorClass: actual.errorClass,
        ...(expected.hasCause !== undefined
          ? { hasCause: actual.hasCause }
          : {}),
        ...(expected.metaMethod !== undefined
          ? { metaMethod: actual.metaMethod }
          : {}),
        ...(expected.metaModel !== undefined
          ? { metaModel: actual.metaModel }
          : {}),
        ...(expected.metaOperation !== undefined
          ? { metaOperation: actual.metaOperation }
          : {}),
        ...(expected.metaCommitCertainty !== undefined
          ? { metaCommitCertainty: actual.metaCommitCertainty }
          : {}),
      },
      {
        ok: expected.ok,
        swr: expected.swr,
        rawBypass: expected.rawBypass,
        errorClass: expected.errorClass,
        ...(expected.hasCause !== undefined
          ? { hasCause: expected.hasCause }
          : {}),
        ...(expected.metaMethod !== undefined
          ? { metaMethod: expected.metaMethod }
          : {}),
        ...(expected.metaModel !== undefined
          ? { metaModel: expected.metaModel }
          : {}),
        ...(expected.metaOperation !== undefined
          ? { metaOperation: expected.metaOperation }
          : {}),
        ...(expected.metaCommitCertainty !== undefined
          ? { metaCommitCertainty: expected.metaCommitCertainty }
          : {}),
      },
      "boundary error classification or metadata differed"
    );
    if (baseDiff) return baseDiff;

    if (
      expected.messageContains !== undefined &&
      !(actual.messageContains ?? "").includes(expected.messageContains)
    ) {
      return violation(
        "outcome",
        `expected message containing ${JSON.stringify(expected.messageContains)}, got ${JSON.stringify(actual.messageContains)}`,
        "cache boundary contract"
      );
    }
    return pass;
  },
  reached: (kind, obs) => {
    const actual = obs.find((o) => o.checkpoint === "outcome")?.value as
      | BoundaryOutcome
      | undefined;
    if (!actual) return [];
    const hit: string[] = [];
    if (
      kind === "raw-batch-refusal-parity" &&
      obs.some(
        (o) => o.checkpoint === "raw-control" && o.value !== undefined
      ) &&
      obs.some(
        (o) => o.checkpoint === "raw-with-cache" && o.value !== undefined
      ) &&
      !differs(
        "outcome",
        "cache boundary contract",
        actual,
        expectedBoundaryOutcome(kind)
      ) &&
      !differs(
        "raw-with-cache",
        "cache boundary contract",
        obs.find((o) => o.checkpoint === "raw-with-cache")?.value,
        obs.find((o) => o.checkpoint === "raw-control")?.value
      )
    )
      hit.push("rawBatchRefusalUnchanged");
    if (
      kind === "raw-bypasses-model-cache" &&
      !differs(
        "outcome",
        "cache boundary contract",
        actual,
        expectedBoundaryOutcome(kind)
      )
    )
      hit.push("rawReadsSeeUncachedWrite");
    if (
      (kind === "invalid-driver" ||
        kind === "invalid-version-nan" ||
        kind === "invalid-version-inf" ||
        kind === "invalid-version-object" ||
        kind === "invalid-waitUntil") &&
      !actual.ok &&
      actual.errorClass === "CacheConfigurationError"
    ) {
      hit.push("configValidationRefusal");
    }
    if (
      (kind === "swr-without-config" || kind === "write-through-withCache") &&
      !actual.ok
    ) {
      hit.push("writeOrSwrGuardRefusal");
    }
    if (
      (kind === "invalidate-invalid-key-rethrows-viborm-error" ||
        kind === "invalidate-backend-error-wraps-config-error" ||
        kind === "invalidate-backend-non-error-omits-cause") &&
      !actual.ok
    ) {
      hit.push("directInvalidateContract");
    }
    if (
      (kind === "settled-write-backend-error-carries-meta" ||
        kind === "settled-write-viborm-error-still-wraps" ||
        kind === "settled-write-non-error-omits-cause") &&
      !actual.ok &&
      actual.metaCommitCertainty === "committed"
    ) {
      hit.push("settledInvalidationWrap");
    }
    if (
      (kind === "namespace-isolates-cache-scopes" ||
        kind === "swr-revalidation-unit-carries-operation-and-database") &&
      actual.ok
    ) {
      hit.push("namespaceAndSwrUnit");
    }
    return hit;
  },
  calibrations: [
    {
      name: "adding cache cannot change a raw batch's commit certainty",
      law: "cache boundary contract",
      history: { enumerated: "raw-batch-refusal-parity" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "raw-with-cache" && typeof o.value === "object"
            ? { ...o, value: { ...o.value, commitCertainty: "committed" } }
            : o
        ),
    },
    {
      name: "a repeated raw read must see the intervening update",
      law: "cache boundary contract",
      history: { enumerated: "raw-bypasses-model-cache" },
      corrupt: (trace) =>
        trace.map((o) => {
          const value = o.value;
          if (
            !value ||
            typeof value !== "object" ||
            !("rawBypass" in value) ||
            !value.rawBypass ||
            typeof value.rawBypass !== "object"
          )
            return o;
          return {
            ...o,
            value: {
              ...value,
              rawBypass: { ...value.rawBypass, after: [{ name: "old" }] },
            },
          };
        }),
    },
    {
      name: "rejects a missing primary cause when refresh and cleanup both fail",
      law: "cache boundary contract",
      history: { enumerated: "swr-dual-failure" },
      corrupt: (trace) =>
        trace.map((o) => {
          if (o.checkpoint !== "outcome") return o;
          const actual = o.value;
          if (
            !actual ||
            typeof actual !== "object" ||
            !("swr" in actual) ||
            !actual.swr ||
            typeof actual.swr !== "object"
          )
            return o;
          return {
            ...o,
            value: { ...actual, swr: { ...actual.swr, workerPrimary: false } },
          };
        }),
    },
    {
      name: "rejects unwrapped backend error on settled invalidation",
      law: "cache boundary contract",
      history: { enumerated: "settled-write-backend-error-carries-meta" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "outcome"
            ? {
                ...o,
                value: {
                  ok: false,
                  errorClass: "Error",
                  messageContains: "backend offline",
                },
              }
            : o
        ),
    },
  ],
});

// =============================================================================
// 4. Deterministic Gating DB + Cache Interleaving Oracle (SWR x Invalidation)
// =============================================================================

/**
 * MemoryCache that suspends BEFORE and AFTER every backing Map operation on a
 * shared DataScheduler when armed, so an in-flight `set` can genuinely pause
 * before mutating storage while a concurrent `clear`/`delete` runs to
 * completion, exercising `CacheDriver`'s post-set revision suppression.
 */
class GatingMemoryCache extends MemoryCache {
  protected override readonly clock: CacheClock;
  readonly #scheduler: DataScheduler;
  #armed = false;
  #seq = 0;

  constructor(clock: CacheClock, scheduler: DataScheduler) {
    super({ maxEntries: 128 });
    this.clock = clock;
    this.#scheduler = scheduler;
  }

  arm(): void {
    this.#armed = true;
  }

  disarm(): void {
    this.#armed = false;
  }

  async #gate<T>(kind: string, fn: () => Promise<T>): Promise<T> {
    if (!this.#armed) return fn();
    const id = ++this.#seq;
    await this.#scheduler.schedule(
      Promise.resolve(),
      `cache:${id}:before:${kind}`,
      `cache:${kind}`
    );
    const result = await fn();
    await this.#scheduler.schedule(
      Promise.resolve(),
      `cache:${id}:after:${kind}`,
      `cache:${kind}`
    );
    return result;
  }

  protected override async get<T>(key: string): Promise<CacheEntry<T> | null> {
    return this.#gate("get", () => super.get<T>(key));
  }

  protected override async set<T>(
    key: string,
    storageTtl: number,
    entry: CacheEntry<T>
  ): Promise<void> {
    return this.#gate("set", () => super.set(key, storageTtl, entry));
  }

  protected override async delete(keys: string[]): Promise<void> {
    return this.#gate("delete", () => super.delete(keys));
  }

  protected override async clear(prefix: string): Promise<void> {
    return this.#gate("clear", () => super.clear(prefix));
  }
}

type GatingSwrScenario =
  | "swrDbReadBeforeWriteSetAfterInvalidate"
  | "swrConcurrentReaderDuringSetDeleteWindow"
  | "doubleSwrRevalidationRaceWithWrite";

interface GatingSwrHistory {
  readonly scenario: GatingSwrScenario;
  readonly initialValue: number;
  readonly updatedValue: number;
  readonly choices: readonly number[];
}

const gatingSwrHistoryArb: fc.Arbitrary<GatingSwrHistory> = fc.record({
  scenario: fc.constantFrom<GatingSwrScenario>(
    "swrDbReadBeforeWriteSetAfterInvalidate",
    "swrConcurrentReaderDuringSetDeleteWindow",
    "doubleSwrRevalidationRaceWithWrite"
  ),
  initialValue: fc.integer({ min: 1, max: 20 }),
  updatedValue: fc.integer({ min: 21, max: 60 }),
  choices: fc.array(fc.integer({ min: 0, max: 7 }), {
    minLength: 8,
    maxLength: 24,
  }),
});

oracleProperty<GatingSwrHistory, { readonly postQuiescenceValue: number }>({
  id: "viborm.cache.gating-swr-invalidation-interleaving",
  law: {
    statement:
      "Under any deterministic interleaving of BOTH database statement execution (GatingSQLiteDriver) and cache backend operations (get/set/delete/clear), an SWR background DB replay that started before or during a committing write never leaves stale pre-write data cached after quiescence, even under concurrent SWR revalidations or concurrent readers.",
    authority:
      "src/cache/AGENTS.md — Backend rules (invalidation suppresses earlier fills); src/cache/revalidate.ts",
    limits:
      "Uses @tanstack/oracles scheduleFrom(choices) (plain-data replayable equivalent of fc.scheduler()) driving GatingSQLiteDriver + ScheduledMemoryCache in a single process.",
  },
  owns: [
    "src/cache/driver.ts",
    "src/cache/revalidate.ts",
    "src/cache/extension.ts",
  ],
  histories: {
    arbitrary: gatingSwrHistoryArb,
    runs: 30,
    fixedSeeds: [20_261_214],
    states: [
      "swrDbReadBeforeWriteSetAfterInvalidate",
      "swrConcurrentReaderDuringSetDeleteWindow",
      "doubleSwrRevalidationRaceWithWrite",
    ],
    fixed: [
      {
        name: "swr-db-replay-suspended-across-write-and-invalidate",
        history: {
          scenario: "swrDbReadBeforeWriteSetAfterInvalidate",
          initialValue: 5,
          updatedValue: 45,
          choices: [0, 1, 2, 0, 3, 1, 0, 2, 1, 0],
        },
      },
    ],
    constructed: [
      {
        name: "swr-db-read-before-write",
        enters: ["swrDbReadBeforeWriteSetAfterInvalidate"],
        build: () => ({
          scenario: "swrDbReadBeforeWriteSetAfterInvalidate",
          initialValue: 3,
          updatedValue: 33,
          choices: [0, 1, 0, 2, 1, 0, 1, 0],
        }),
      },
      {
        name: "swr-concurrent-reader-in-window",
        enters: ["swrConcurrentReaderDuringSetDeleteWindow"],
        build: () => ({
          scenario: "swrConcurrentReaderDuringSetDeleteWindow",
          initialValue: 4,
          updatedValue: 44,
          choices: [1, 0, 2, 1, 3, 0, 2, 1],
        }),
      },
      {
        name: "double-swr-race-with-write",
        enters: ["doubleSwrRevalidationRaceWithWrite"],
        build: () => ({
          scenario: "doubleSwrRevalidationRaceWithWrite",
          initialValue: 6,
          updatedValue: 56,
          choices: [2, 0, 1, 3, 0, 2, 1, 0],
        }),
      },
    ],
  },
  model: (history) => ({ postQuiescenceValue: history.updatedValue }),
  driver: async (history, observe) => {
    const scheduler = scheduleFrom(history.choices);
    const sqlDriver = new GatingSQLiteDriver(scheduler);
    const clock = createTestClock(0);
    const cacheDriver = new GatingMemoryCache(clock, scheduler);
    const pending: Promise<unknown>[] = [];
    const base = createClient({ schema, driver: sqlDriver });
    try {
      const db = base.$extends(
        cache({
          driver: cacheDriver,
          version: "gating-swr-v1",
          swr: staleWhileRevalidate,
          waitUntil: (promise) => {
            pending.push(promise);
          },
        })
      );
      await push(base);
      await base.author.create({ data: { id: "a1", name: "Author 1" } });
      await base.note.create({
        data: makeNoteData("k1", "a1", history.initialValue),
      });

      // Warm the cache cleanly before arming DB + cache gating.
      await db
        .$withCache({ ttl: TTL_MS, swr: SWR_MS })
        .note.findUnique({ where: { id: "k1" } });
      while (pending.length > 0) {
        await Promise.allSettled(pending.splice(0));
      }

      // Advance into SWR stale window and arm both DB and cache gating.
      clock.advance(15_000);
      sqlDriver.arm();
      cacheDriver.arm();

      const updated = makeNoteData("k1", "a1", history.updatedValue);
      const writeUpdate = () =>
        db.note.update({
          where: { id: "k1" },
          data: {
            value: updated.value,
            big: updated.big,
            amount: updated.amount,
            at: updated.at,
            raw: updated.raw,
            meta: updated.meta,
            loc: updated.loc,
          },
        });

      const tasks: Promise<unknown>[] = [
        db
          .$withCache({ ttl: TTL_MS, swr: SWR_MS })
          .note.findUnique({ where: { id: "k1" } }),
        writeUpdate(),
      ];
      if (history.scenario === "swrConcurrentReaderDuringSetDeleteWindow") {
        tasks.push(
          db
            .$withCache({ ttl: TTL_MS })
            .note.findUnique({ where: { id: "k1" } })
        );
      } else if (history.scenario === "doubleSwrRevalidationRaceWithWrite") {
        tasks.push(
          db
            .$withCache({ ttl: TTL_MS, swr: SWR_MS })
            .note.findUnique({ where: { id: "k1" } })
        );
      }

      const race = await runObserved(() =>
        drainScheduled(scheduler, Promise.all(tasks))
      );
      if (!race.ok) {
        observe("result", race.error);
        return;
      }
      while (pending.length > 0) {
        await drainScheduled(scheduler, Promise.allSettled(pending.splice(0)));
      }

      sqlDriver.disarm();
      cacheDriver.disarm();

      // After all scheduled DB + cache background work settles, a cached read
      // MUST observe updatedValue (never stale initialValue).
      const finalRead = await runObserved(() =>
        db.$withCache({ ttl: TTL_MS }).note.findUnique({ where: { id: "k1" } })
      );
      if (!finalRead.ok) {
        observe("result", finalRead.error);
        return;
      }
      const row = finalRead.value as unknown as NoteData | null;
      observe("result", { postQuiescenceValue: row?.value ?? null });
    } finally {
      sqlDriver.disarm();
      cacheDriver.disarm();
      await cacheDriver.disconnect();
      await base.$disconnect();
      await sqlDriver.disconnect();
    }
  },
  check: (_history, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint === "result")?.value;
    if (isObservedProductionError(actual)) {
      return violation(
        "result",
        formatObservedProductionError(actual),
        "gating SWR x invalidation never leaves stale cache"
      );
    }
    return (
      differs(
        "result",
        "gating SWR x invalidation never leaves stale cache",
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
        "gating SWR x invalidation never leaves stale cache",
        actual,
        expected
      )
    )
      return [];
    return [history.scenario];
  },
  calibrations: [
    {
      name: "rejects stale pre-write value surviving after gated SWR race",
      law: "gating SWR x invalidation never leaves stale cache",
      history: { fixed: "swr-db-replay-suspended-across-write-and-invalidate" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "result"
            ? { ...o, value: { postQuiescenceValue: 5 } }
            : o
        ),
    },
    {
      name: "rejects unexpected production error during gated SWR race",
      law: "gating SWR x invalidation never leaves stale cache",
      history: { fixed: "swr-db-replay-suspended-across-write-and-invalidate" },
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
