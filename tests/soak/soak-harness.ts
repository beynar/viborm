import {
  NotFoundError,
  QueryError,
  TransactionError,
  VibORMError,
  VibORMErrorCode,
} from "@errors";
import { s } from "@schema";
import { isKey, ordering, orderingKey } from "@src/ordering";

/**
 * Shared deterministic soak-test harness for multi-worker PostgreSQL (+ PgBouncer)
 * and MySQL 8.4 concurrency stress suites (`tests/soak/*.soak.test.ts`).
 *
 * Design principles:
 * - Deterministic seeded PRNG (`SOAK_SEED`) with exact replay command logged on start.
 * - Round-based (`SOAK_ROUNDS` rounds x `SOAK_WORKERS` workers, bounded by `<= 2 * poolMax`).
 * - Strict behavioral invariants checked AFTER EVERY ROUND (sum conservation, ordering keys,
 *   auto-maintained materialized views == live recomputed queries on `sale`).
 * - Typed concurrency error retries ONLY (`VibORMError`: deadlock, serialization, contention,
 *   lock/statement timeout); any untyped/unknown crash fails immediately.
 * - ZERO assertions on memory, latency, or throughput (RSS and p50/p95/p99
 *   operation latencies are logged for trend visibility only).
 */

export interface SoakConfig {
  readonly seed: number;
  readonly rounds: number;
  readonly workers: number;
  readonly replayCommand: string;
}

export interface SeededRng {
  /** Uniform float in [0, 1). */
  next(): number;
  /** Uniform integer in [min, max] inclusive. */
  int(min: number, max: number): number;
  /** Pick one element from a non-empty array. */
  pick<T>(items: readonly T[]): T;
  /** Fork an independent deterministic child RNG. */
  fork(salt: number): SeededRng;
}

const PRNG_MOD = 2_147_483_647;
const PRNG_MULT = 48_271;

function normalizeSeed(seed: number): number {
  const n = Math.abs(Math.trunc(seed)) % (PRNG_MOD - 1);
  return n === 0 ? 1 : n;
}

export function createSeededRng(seed: number): SeededRng {
  let state = normalizeSeed(seed);
  const next = (): number => {
    state = (state * PRNG_MULT) % PRNG_MOD;
    return (state - 1) / (PRNG_MOD - 1);
  };
  return {
    next,
    int(min: number, max: number): number {
      return min + Math.floor(next() * (max - min + 1));
    },
    pick<T>(items: readonly T[]): T {
      return items[Math.floor(next() * items.length)]!;
    },
    fork(salt: number): SeededRng {
      const mixed =
        (state + Math.abs(Math.trunc(salt)) * 7919 + Math.floor(next() * 1e6)) %
        (PRNG_MOD - 1);
      return createSeededRng(mixed + 1);
    },
  };
}

function parsePositiveIntEnv(
  name: string,
  fallback: number,
  max?: number
): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new Error(`${name} must be a positive integer, got "${raw}"`);
  }
  return max !== undefined ? Math.min(parsed, max) : parsed;
}

export function resolveSoakConfig(options: {
  readonly project: string;
  readonly defaultRounds: number;
  readonly defaultWorkers: number;
  readonly maxWorkers: number;
}): SoakConfig {
  const rawSeed = process.env.SOAK_SEED;
  const parsedSeed =
    rawSeed !== undefined && rawSeed.trim() !== ""
      ? Number.parseInt(rawSeed, 10)
      : Math.floor(Math.random() * (PRNG_MOD - 2)) + 1;
  if (!Number.isSafeInteger(parsedSeed)) {
    throw new Error(`SOAK_SEED must be an integer, got "${rawSeed}"`);
  }
  const seed = normalizeSeed(parsedSeed);
  const rounds = parsePositiveIntEnv("SOAK_ROUNDS", options.defaultRounds);
  const workers = parsePositiveIntEnv(
    "SOAK_WORKERS",
    Math.min(options.defaultWorkers, options.maxWorkers),
    options.maxWorkers
  );
  const replayCommand = `SOAK_SEED=${seed} SOAK_ROUNDS=${rounds} SOAK_WORKERS=${workers} pnpm vitest run --config vitest.workspace.ts --project=${options.project}`;
  console.log(`[soak:${options.project}] Replay: ${replayCommand}`);
  return { seed, rounds, workers, replayCommand };
}

const TRANSIENT_CONCURRENCY_CODES = new Set<VibORMErrorCode>([
  VibORMErrorCode.DEADLOCK,
  VibORMErrorCode.SERIALIZATION_FAILURE,
  VibORMErrorCode.TRANSACTION_CONTENTION,
  VibORMErrorCode.TRANSACTION_TIMEOUT,
  VibORMErrorCode.QUERY_TIMEOUT,
]);

const TRANSIENT_PROVIDER_CODES = new Set<string>([
  // PostgreSQL: deadlock_detected, serialization_failure, lock_not_available, query_canceled
  "40P01",
  "40001",
  "55P03",
  "57014",
  // MySQL: ER_LOCK_DEADLOCK, ER_LOCK_WAIT_TIMEOUT
  "1213",
  "1205",
  "ER_LOCK_DEADLOCK",
  "ER_LOCK_WAIT_TIMEOUT",
]);

/**
 * Only typed `VibORMError`s representing real database concurrency contention
 * (deadlocks, serialization failures, lock timeouts) are retryable. Any
 * untyped crash or unexpected error escapes immediately to fail the soak test.
 */
export function isTransientConcurrencyError(error: unknown): boolean {
  if (error instanceof AggregateError) {
    // On MySQL InnoDB, ER_LOCK_DEADLOCK inside a savepoint rolls back the outer
    // transaction and drops all savepoints; VibORM surfaces AggregateError with
    // the primary TransactionError(DEADLOCK) as `cause` and the typed
    // ER_SP_DOES_NOT_EXIST cleanup failure in `errors`. Every entry must still
    // be a typed VibORMError (never an untyped crash).
    return (
      error.errors.length > 0 &&
      error.errors.every((entry) => entry instanceof VibORMError) &&
      isTransientConcurrencyError(error.cause)
    );
  }
  if (!(error instanceof VibORMError)) return false;
  if (TRANSIENT_CONCURRENCY_CODES.has(error.code)) return true;
  if (
    (error instanceof TransactionError || error instanceof QueryError) &&
    typeof error.meta.providerCode === "string" &&
    TRANSIENT_PROVIDER_CODES.has(error.meta.providerCode)
  ) {
    return true;
  }
  return false;
}

export interface RetryStats {
  transientRetries: number;
  deadlocks: number;
  timeoutsOrContention: number;
}

export async function withBoundedConcurrencyRetry<T>(
  fn: () => Promise<T>,
  rng: SeededRng,
  stats: RetryStats,
  maxAttempts = 10
): Promise<T> {
  let attempt = 0;
  while (true) {
    attempt += 1;
    try {
      return await fn();
    } catch (error) {
      if (!isTransientConcurrencyError(error) || attempt >= maxAttempts) {
        throw error;
      }
      stats.transientRetries += 1;
      const primary = error instanceof AggregateError ? error.cause : error;
      if (
        primary instanceof VibORMError &&
        primary.code === VibORMErrorCode.DEADLOCK
      ) {
        stats.deadlocks += 1;
      } else {
        stats.timeoutsOrContention += 1;
      }
      const delayMs = rng.int(5, 35) * Math.min(attempt, 4);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}

export async function pollUntil(
  probe: () => Promise<{ readonly ok: boolean; readonly detail: string }>,
  options: { readonly timeoutMs?: number; readonly intervalMs?: number } = {}
): Promise<void> {
  const timeoutMs = options.timeoutMs ?? 10_000;
  const intervalMs = options.intervalMs ?? 100;
  const deadline = Date.now() + timeoutMs;
  let lastDetail = "probe never ran";
  while (true) {
    const result = await probe();
    if (result.ok) return;
    lastDetail = result.detail;
    if (Date.now() >= deadline) {
      throw new Error(
        `Post-quiescence probe timed out after ${timeoutMs}ms: ${lastDetail}`
      );
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

export function logRss(label: string): void {
  const rssMiB = (process.memoryUsage().rss / (1024 * 1024)).toFixed(1);
  console.log(`[soak:rss] ${label}: ${rssMiB} MiB`);
}

export type SoakOpKind =
  | "transfer"
  | "orderingAppend"
  | "orderingMove"
  | "saleMutation";

export const SOAK_OP_KINDS: readonly SoakOpKind[] = [
  "transfer",
  "orderingAppend",
  "orderingMove",
  "saleMutation",
];

export interface SoakLatencyTracker {
  readonly samples: Record<SoakOpKind, number[]>;
}

export interface SoakLatencySummary {
  readonly count: number;
  readonly p50Ms: number;
  readonly p95Ms: number;
  readonly p99Ms: number;
  readonly maxMs: number;
  readonly tailRatio: number;
}

export function createSoakLatencyTracker(): SoakLatencyTracker {
  return {
    samples: {
      transfer: [],
      orderingAppend: [],
      orderingMove: [],
      saleMutation: [],
    },
  };
}

export function recordSoakLatency(
  tracker: SoakLatencyTracker | undefined,
  op: SoakOpKind,
  durationMs: number
): void {
  if (!tracker) return;
  tracker.samples[op].push(
    Number.isFinite(durationMs) ? Math.max(0, durationMs) : 0
  );
}

export function computePercentile(
  sorted: readonly number[],
  percentile: number
): number {
  if (sorted.length === 0) return 0;
  const clamped = Math.min(100, Math.max(0, percentile));
  const rank = Math.ceil((clamped / 100) * sorted.length);
  const idx = Math.min(sorted.length - 1, Math.max(0, rank - 1));
  return sorted[idx]!;
}

export function summarizeSoakLatencies(
  tracker: SoakLatencyTracker
): Record<SoakOpKind, SoakLatencySummary> {
  const out = {} as Record<SoakOpKind, SoakLatencySummary>;
  for (const op of SOAK_OP_KINDS) {
    const sorted = [...tracker.samples[op]].sort((a, b) => a - b);
    const count = sorted.length;
    if (count === 0) {
      out[op] = {
        count: 0,
        p50Ms: 0,
        p95Ms: 0,
        p99Ms: 0,
        maxMs: 0,
        tailRatio: 0,
      };
      continue;
    }
    const p50Ms = computePercentile(sorted, 50);
    const p95Ms = computePercentile(sorted, 95);
    const p99Ms = computePercentile(sorted, 99);
    const maxMs = sorted[count - 1]!;
    const tailRatio = p99Ms / Math.max(p50Ms, 0.1);
    out[op] = { count, p50Ms, p95Ms, p99Ms, maxMs, tailRatio };
  }
  return out;
}

export function logSoakLatencies(
  label: string,
  tracker: SoakLatencyTracker
): Record<SoakOpKind, SoakLatencySummary> {
  const summary = summarizeSoakLatencies(tracker);
  for (const op of SOAK_OP_KINDS) {
    const s = summary[op];
    if (s.count === 0) continue;
    console.log(
      `[soak:latency] ${label} ${op}: n=${s.count} p50=${s.p50Ms.toFixed(1)}ms p95=${s.p95Ms.toFixed(1)}ms p99=${s.p99Ms.toFixed(1)}ms max=${s.maxMs.toFixed(1)}ms tail=${s.tailRatio.toFixed(1)}x`
    );
    if (s.count >= 20 && s.p99Ms > 2000 && s.tailRatio > 25) {
      console.warn(
        `[soak:latency:warning] ${label} ${op}: extreme tail spike (p99=${s.p99Ms.toFixed(1)}ms, p50=${s.p50Ms.toFixed(1)}ms, tail=${s.tailRatio.toFixed(1)}x)`
      );
    }
  }
  return summary;
}

// =============================================================================
// Shared Soak Schema (Accounts + Ordered Cards + Auto-Maintained Views)
// =============================================================================

function createSoakBaseModels() {
  const account = s
    .model({
      id: s.string().id(),
      balance: s.int(),
    })
    .map("soak_accounts");

  const card = s
    .model({
      id: s.string().id(),
      board: s.string(),
      rank: s.string().schema(orderingKey),
    })
    .map("soak_cards");

  const sale = s
    .model({
      id: s.string().id(),
      shopId: s.string().map("shop_id"),
      status: s.string(),
      amount: s.int(),
    })
    .map("soak_sales");

  const paidView = s
    .view(() => sale, {
      where: { status: "paid" },
      select: { id: true, shopId: true, amount: true },
    })
    .materialized({ refresh: "auto" })
    .map("soak_paid_view");

  return {
    account,
    card,
    sale,
    paidView,
    orderingExt: ordering({ card: { key: "rank", within: ["board"] } }),
  };
}

export function createPgSoakSchema() {
  const { account, card, sale, paidView, orderingExt } = createSoakBaseModels();
  const byShopView = s
    .view(() => sale, {
      where: { status: "paid" },
      by: ["shopId"],
      _count: true,
      _sum: { amount: true },
      _min: { amount: true },
      _max: { amount: true },
    })
    .materialized({ refresh: "auto" })
    .map("soak_by_shop_view");

  return {
    schema: { account, card, sale, paidView, byShopView },
    orderingExt,
  };
}

export function createMysqlSoakSchema() {
  const { account, card, sale, paidView, orderingExt } = createSoakBaseModels();
  return {
    schema: { account, card, sale, paidView },
    orderingExt,
  };
}

export const ACCOUNT_IDS = ["acc-0", "acc-1", "acc-2", "acc-3"] as const;
export const INITIAL_BALANCE = 1000;
export const EXPECTED_TOTAL_BALANCE = ACCOUNT_IDS.length * INITIAL_BALANCE;
export const SHOP_IDS = ["shop-a", "shop-b", "shop-c"] as const;
export const BOARD_IDS = ["board-1", "board-2"] as const;

export interface SoakClientLike {
  readonly account: {
    create(args: { data: { id: string; balance: number } }): Promise<unknown>;
    findMany(args?: {
      orderBy?: { id: "asc" };
    }): Promise<Array<{ id: string; balance: number }>>;
    update(args: {
      where: { id: string };
      data: { balance: { increment?: number; decrement?: number } };
    }): Promise<unknown>;
  };
  readonly card: {
    create(args: { data: { id: string; board: string } }): Promise<unknown>;
    findMany(args?: {
      orderBy?: { id: "asc" };
    }): Promise<Array<{ id: string; board: string; rank: string }>>;
    move(args: {
      where: { id: string };
      before?: { id: string };
      after?: { id: string };
      first?: true;
      last?: true;
      to?: { board: string };
    }): Promise<unknown>;
    rekey(args?: { within?: { board: string } }): Promise<unknown>;
  };
  readonly sale: {
    create(args: {
      data: { id: string; shopId: string; status: string; amount: number };
    }): Promise<unknown>;
    upsert(args: {
      where: { id: string };
      create: { id: string; shopId: string; status: string; amount: number };
      update: { shopId?: string; status?: string; amount?: number };
    }): Promise<unknown>;
    updateMany(args: {
      where: { id: string };
      data: { shopId?: string; status?: string; amount?: number };
    }): Promise<unknown>;
    deleteMany(args: { where: { id: string } }): Promise<unknown>;
    findMany(args?: {
      where?: { status?: string };
      orderBy?: { id: "asc" };
    }): Promise<
      Array<{ id: string; shopId: string; status: string; amount: number }>
    >;
  };
  readonly paidView: {
    findMany(args?: {
      orderBy?: { id: "asc" };
    }): Promise<Array<{ id: string; shopId: string; amount: number }>>;
  };
  readonly byShopView?: {
    findMany(args?: { orderBy?: { shopId: "asc" } }): Promise<
      Array<{
        shopId: string;
        count: number;
        sumAmount: number | null;
        minAmount: number | null;
        maxAmount: number | null;
      }>
    >;
  };
  $transaction<T>(fn: (tx: SoakClientLike) => Promise<T>): Promise<T>;
}

export async function seedSoakBaseline(client: SoakClientLike): Promise<void> {
  for (const id of ACCOUNT_IDS) {
    await client.account.create({ data: { id, balance: INITIAL_BALANCE } });
  }
  for (let i = 0; i < 4; i += 1) {
    await client.card.create({
      data: {
        id: `seed-card-${i}`,
        board: BOARD_IDS[i % BOARD_IDS.length]!,
      },
    });
  }
  for (let i = 0; i < 6; i += 1) {
    await client.sale.create({
      data: {
        id: `sale-${i}`,
        shopId: SHOP_IDS[i % SHOP_IDS.length]!,
        status: i % 2 === 0 ? "paid" : "draft",
        amount: (i + 1) * 10,
      },
    });
  }
}

/**
 * Runs one concurrent round of K workers performing mixed transactional
 * transfers (some intentionally unordered to exercise real deadlocks),
 * rolled-back savepoints, concurrent ordering appends/moves, and concurrent
 * `sale` mutations (create/upsert/updateMany/deleteMany across shop moves and
 * status transitions) feeding the auto-maintained materialized views.
 */
export async function runSoakRound(options: {
  readonly client: SoakClientLike;
  readonly round: number;
  readonly workers: number;
  readonly rng: SeededRng;
  readonly stats: RetryStats;
  readonly committedCardIds: Set<string>;
  readonly latencies?: SoakLatencyTracker;
  readonly enableSavepoints?: boolean;
}): Promise<void> {
  const { client, round, workers, rng, stats, committedCardIds, latencies } =
    options;
  const enableSavepoints = options.enableSavepoints ?? true;

  await Promise.all(
    Array.from({ length: workers }, async (_, workerIdx) => {
      const wRng = rng.fork(round * 997 + workerIdx * 31 + 7);
      const opsPerWorker = 4;

      for (let step = 0; step < opsPerWorker; step += 1) {
        const opKind = wRng.int(0, 3);

        if (opKind === 0) {
          // Bank transfer with optional nested savepoint rollback.
          // Intentionally does NOT sort account pairs so opposite pairs can
          // trigger real deadlocks and test typed DEADLOCK classification.
          const fromIdx = wRng.int(0, ACCOUNT_IDS.length - 1);
          const toIdx =
            (fromIdx + wRng.int(1, ACCOUNT_IDS.length - 1)) %
            ACCOUNT_IDS.length;
          const from = ACCOUNT_IDS[fromIdx]!;
          const to = ACCOUNT_IDS[toIdx]!;
          const delta = wRng.int(1, 25);
          const abortOuter = wRng.int(0, 4) === 0;
          const trySavepointRollback = enableSavepoints && wRng.int(0, 2) === 0;

          const startedAt = performance.now();
          await withBoundedConcurrencyRetry(
            async () => {
              try {
                await client.$transaction(async (tx) => {
                  await tx.account.update({
                    where: { id: from },
                    data: { balance: { decrement: delta } },
                  });
                  await tx.account.update({
                    where: { id: to },
                    data: { balance: { increment: delta } },
                  });
                  if (trySavepointRollback) {
                    try {
                      await tx.$transaction(async (sp) => {
                        await sp.account.update({
                          where: { id: from },
                          data: { balance: { decrement: 77 } },
                        });
                        throw new Error("soak-intentional-savepoint-rollback");
                      });
                    } catch (spErr) {
                      if (
                        !(
                          spErr instanceof Error &&
                          spErr.message ===
                            "soak-intentional-savepoint-rollback"
                        )
                      ) {
                        throw spErr;
                      }
                    }
                  }
                  if (abortOuter) {
                    throw new Error("soak-intentional-outer-rollback");
                  }
                });
              } catch (err) {
                if (
                  !(
                    err instanceof Error &&
                    err.message === "soak-intentional-outer-rollback"
                  )
                ) {
                  throw err;
                }
              }
            },
            wRng,
            stats
          );
          recordSoakLatency(
            latencies,
            "transfer",
            performance.now() - startedAt
          );
          continue;
        }

        if (opKind === 1) {
          // Concurrent viborm/ordering append or move.
          const doAppend = wRng.int(0, 1) === 0;
          if (doAppend) {
            const cardId = `r${round}-w${workerIdx}-s${step}`;
            const board = wRng.pick(BOARD_IDS);
            const startedAt = performance.now();
            await withBoundedConcurrencyRetry(
              async () => {
                // Idempotent retry: only create if not already created before a timeout.
                const existing = await client.card.findMany();
                if (existing.some((c) => c.id === cardId)) return;
                await client.card.create({ data: { id: cardId, board } });
              },
              wRng,
              stats
            );
            recordSoakLatency(
              latencies,
              "orderingAppend",
              performance.now() - startedAt
            );
            committedCardIds.add(cardId);
          } else {
            const targetId = `seed-card-${wRng.int(0, 3)}`;
            const targetBoard = wRng.pick(BOARD_IDS);
            const pos = wRng.int(0, 1) === 0 ? "first" : "last";
            const startedAt = performance.now();
            await withBoundedConcurrencyRetry(
              async () => {
                try {
                  await client.card.move({
                    where: { id: targetId },
                    ...(pos === "first" ? { first: true } : { last: true }),
                    to: { board: targetBoard },
                  });
                } catch (err) {
                  if (err instanceof NotFoundError) return;
                  throw err;
                }
              },
              wRng,
              stats
            );
            recordSoakLatency(
              latencies,
              "orderingMove",
              performance.now() - startedAt
            );
          }
          continue;
        }

        // opKind 2 or 3: Concurrent `sale` mutations hitting shared `shopId`s
        // to stress auto-maintained materialized views (`paidView` & `byShopView`)
        // under READ COMMITTED concurrency.
        const saleId = `sale-${wRng.int(0, 11)}`;
        const shopId = wRng.pick(SHOP_IDS);
        const status = wRng.int(0, 2) === 0 ? "draft" : "paid";
        const amount = wRng.int(5, 250);
        const mutationKind = wRng.int(0, 3);
        const startedAt = performance.now();

        await withBoundedConcurrencyRetry(
          async () => {
            if (mutationKind === 0) {
              await client.sale.upsert({
                where: { id: saleId },
                create: { id: saleId, shopId, status, amount },
                update: { shopId, status, amount },
              });
            } else if (mutationKind === 1) {
              await client.sale.updateMany({
                where: { id: saleId },
                data: { shopId, status, amount },
              });
            } else if (mutationKind === 2) {
              await client.sale.deleteMany({ where: { id: saleId } });
            } else {
              // Transactional multi-sale update with occasional rollback
              const rollback = wRng.int(0, 2) === 0;
              try {
                await client.$transaction(async (tx) => {
                  await tx.sale.upsert({
                    where: { id: saleId },
                    create: { id: saleId, shopId, status: "paid", amount },
                    update: { shopId, status: "paid", amount },
                  });
                  if (rollback) {
                    throw new Error("soak-intentional-sale-rollback");
                  }
                });
              } catch (err) {
                if (
                  !(
                    err instanceof Error &&
                    err.message === "soak-intentional-sale-rollback"
                  )
                ) {
                  throw err;
                }
              }
            }
          },
          wRng,
          stats
        );
        recordSoakLatency(
          latencies,
          "saleMutation",
          performance.now() - startedAt
        );
      }
    })
  );
}

/**
 * Verifies every behavioral invariant after a quiescent round barrier.
 */
export async function verifySoakRoundInvariants(options: {
  readonly client: SoakClientLike;
  readonly committedCardIds: ReadonlySet<string>;
  readonly label: string;
}): Promise<void> {
  const { client, committedCardIds, label } = options;

  // 1. Account sum conservation
  const accounts = await client.account.findMany({ orderBy: { id: "asc" } });
  if (accounts.length !== ACCOUNT_IDS.length) {
    throw new Error(
      `[${label}] Expected ${ACCOUNT_IDS.length} accounts, got ${accounts.length}`
    );
  }
  const totalBalance = accounts.reduce((sum, a) => sum + a.balance, 0);
  if (totalBalance !== EXPECTED_TOTAL_BALANCE) {
    throw new Error(
      `[${label}] Account balance sum drifted: expected ${EXPECTED_TOTAL_BALANCE}, got ${totalBalance} (${JSON.stringify(accounts)})`
    );
  }

  // 2. Ordering keys validity & zero lost committed cards
  const cards = await client.card.findMany({ orderBy: { id: "asc" } });
  const cardIdSet = new Set(cards.map((c) => c.id));
  for (const committedId of committedCardIds) {
    if (!cardIdSet.has(committedId)) {
      throw new Error(`[${label}] Committed card "${committedId}" was lost`);
    }
  }
  for (const c of cards) {
    if (!isKey(c.rank)) {
      throw new Error(
        `[${label}] Card "${c.id}" has invalid ordering key: ${JSON.stringify(c.rank)}`
      );
    }
  }

  // 3. Auto-maintained materialized views == live recomputed queries on `sale`
  const livePaidSales = await client.sale.findMany({
    where: { status: "paid" },
    orderBy: { id: "asc" },
  });
  const expectedPaid = livePaidSales.map((r) => ({
    id: r.id,
    shopId: r.shopId,
    amount: r.amount,
  }));
  const actualPaid = await client.paidView.findMany({
    orderBy: { id: "asc" },
  });
  if (JSON.stringify(actualPaid) !== JSON.stringify(expectedPaid)) {
    throw new Error(
      `[${label}] Auto-view paidView diverged from live sale table!\nActual:   ${JSON.stringify(actualPaid)}\nExpected: ${JSON.stringify(expectedPaid)}`
    );
  }

  if (!client.byShopView) return;

  // Recompute expected grouped aggregates from live `sale` rows
  const grouped = new Map<
    string,
    { count: number; sum: number; min: number; max: number }
  >();
  for (const row of livePaidSales) {
    const existing = grouped.get(row.shopId);
    if (existing) {
      existing.count += 1;
      existing.sum += row.amount;
      existing.min = Math.min(existing.min, row.amount);
      existing.max = Math.max(existing.max, row.amount);
    } else {
      grouped.set(row.shopId, {
        count: 1,
        sum: row.amount,
        min: row.amount,
        max: row.amount,
      });
    }
  }
  const expectedByShop = [...grouped.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([shopId, agg]) => ({
      shopId,
      count: agg.count,
      sumAmount: agg.sum,
      minAmount: agg.min,
      maxAmount: agg.max,
    }));

  const actualByShop = await client.byShopView.findMany({
    orderBy: { shopId: "asc" },
  });
  if (JSON.stringify(actualByShop) !== JSON.stringify(expectedByShop)) {
    throw new Error(
      `[${label}] Auto-view byShopView diverged from live sale table!\nActual:   ${JSON.stringify(actualByShop)}\nExpected: ${JSON.stringify(expectedByShop)}`
    );
  }
}
