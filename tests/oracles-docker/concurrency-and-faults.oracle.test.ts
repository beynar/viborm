import { createClient } from "@client/client";
import type { QueryResult } from "@drivers";
import { MySQL2Driver } from "@drivers/mysql2";
import { PgDriver } from "@drivers/pg";
import {
  ConnectionError,
  isVibORMError,
  MigrationError,
  QueryError,
  TransactionError,
  UniqueConstraintError,
  VibORMErrorCode,
} from "@errors";
import { applyV1 } from "@migrations/apply-v1";
import { generateV1 } from "@migrations/generate-v1";
import { resolveV1, statusV1, verifyV1 } from "@migrations/operators";
import { pushV1 as push } from "@migrations/push-v1";
import { MemoryEstateStorage } from "@migrations/storage/memory";
import { s } from "@schema";
import {
  call,
  extension,
  settled,
  target,
  text,
  unit,
  watch,
  writes,
} from "@src/index";
import { isKey, ordering, orderingKey } from "@src/ordering";
import { softDelete } from "@src/soft-delete";
import { differs, oracleProperty, pass, violation } from "@tanstack/oracles";
import {
  createFaultyTcpProxy,
  MYSQL_DOCKER_URL,
  mysqlAdminExec,
  PG_DOCKER_URL,
  PGBOUNCER_DOCKER_URL,
  replaceHostPort,
  withIsolatedMysqlDatabase,
  withIsolatedPgNamespace,
  withMysqlDatabase,
} from "@tests/fixtures/docker-oracles";
import fc from "fast-check";
import { describe, expect, test } from "vitest";

/**
 * Docker Oracle Suite — Real Multi-Connection Concurrency, Deadlocks & TCP Faults.
 *
 * Excluded from credential-free PR CI (`tests/oracles-docker/`); runs in the
 * dedicated `oracles-docker` Vitest project and in `nightly-docker-oracles`.
 *
 * Covers what single-connection in-memory PGlite/SQLite can never reproduce:
 * 1. `viborm.docker.concurrent-transactions-and-ordering`:
 *    Real multi-connection storms (5 concurrent workers via `Promise.allSettled`)
 *    on PostgreSQL 16 and MySQL 8.4:
 *    - Bank transfer `$transaction` storms with deliberate opposing lock orders
 *      provoking real DB deadlocks/contention -> proves strict sum conservation
 *      and exact balance convergence with zero half-applied transfers;
 *    - Concurrent `viborm/ordering` (`create`, `move`, `delete` in the same
 *      `within` list) -> proves zero corrupted keys, zero lost surviving rows,
 *      and strictly valid order keys (`isKey`) after concurrent contention;
 *    - Concurrent `applyV1()` migrations on the same database -> proves strict
 *      exactly-once application (`applied === 1`), safe convergence of rivals
 *      (`noop` or typed `MigrationError`), and uncorrupted `_viborm_migration_state`.
 * 2. `viborm.docker.tcp-fault-injection-and-recovery`:
 *    Pure-Node `createFaultyTcpProxy` wired in front of PostgreSQL 16, MySQL 8.4,
 *    and (when configured) transaction-mode PgBouncer:
 *    - Mid-transaction TCP drop (before `COMMIT`): proves DB rollback, zero
 *      `settled` callback invocations, and full pool recovery;
 *    - Post-`COMMIT` server-reply TCP drop (ambiguous commit): proves rejection
 *      (never false silent success), `settled` receives `"may-have-committed"`
 *      (never `"committed"`), and full pool recovery observing the committed row;
 *    - PgBouncer transaction-mode interrupted array batch + consecutive
 *      post-fault transactions proving zero session-state leakage.
 */

const HAS_DOCKER_DBS = Boolean(PG_DOCKER_URL && MYSQL_DOCKER_URL);
const describeDocker = HAS_DOCKER_DBS ? describe : describe.skip;

const COMMIT_PATTERN = /\bCOMMIT\b/i;
const DROP_MID_TX_PATTERN = /__drop_mid_tx__/;
const DROP_BATCH_PATTERN = /__drop_batch_mid__/;

// =============================================================================
// Schemas
// =============================================================================

const accountModel = s.model({
  id: s.string().id(),
  balance: s.int(),
});

const cardModel = s.model({
  id: s.string().id(),
  board: s.string(),
  rank: s.string().schema(orderingKey),
  title: s.string(),
});

const concurrencySchema = {
  account: accountModel,
  card: cardModel,
};

const migV1Item = s.model({
  id: s.string().id(),
  label: s.string(),
});

const migV2Item = s.model({
  id: s.string().id(),
  label: s.string(),
  weight: s.int().default(1),
});

const faultItemModel = s.model({
  id: s.string().id(),
  tag: s.string(),
});

const faultSchema = {
  faultItem: faultItemModel,
};

async function mysqlRace() {
  return withIsolatedMysqlDatabase(async ({ driver, connectionString }) => {
    const schema = {
      item: s.model({
        id: s.string().id(),
        name: s.string().unique(),
        qty: s.int(),
      }),
    };
    const db = createClient({ schema, driver });
    await push(db);
    const peerDriver = new MySQL2Driver({
      databaseUrl: connectionString,
      options: { connectionLimit: 1 },
    });
    try {
      const peer = createClient({ schema, driver: peerDriver });
      // Bound the *other* connection's wait if the probe has locked the gap.
      await peer.$executeRawUnsafe("SET SESSION innodb_lock_wait_timeout = 2");
      let winner = "not attempted";
      const contender = db.$extends(
        extension(
          "plant-winner",
          unit(
            async (u, next) => {
              if (winner === "not attempted" && text(u)?.startsWith("INSERT")) {
                try {
                  await peer.item.create({
                    data: { id: "first", name: "shared", qty: 1 },
                  });
                  winner = "committed";
                } catch (error) {
                  if (
                    !(
                      error instanceof QueryError &&
                      error.code === VibORMErrorCode.QUERY_TIMEOUT
                    )
                  )
                    throw error;
                  winner = "blocked";
                }
              }
              return next();
            },
            ["statement"]
          )
        )
      );
      let returned: string;
      try {
        const result = await contender.item.upsert({
          where: { name: "shared" },
          create: { id: "second", name: "shared", qty: 2 },
          update: { qty: { increment: 2 } },
        });
        returned = result.id;
      } catch (error) {
        if (
          !(
            error instanceof UniqueConstraintError &&
            error.code === VibORMErrorCode.UNIQUE_CONSTRAINT
          )
        )
          throw error;
        returned = "duplicate";
      }
      return {
        winner,
        returned,
        rows: await peer.item.findMany({ orderBy: { id: "asc" } }),
      };
    } finally {
      await peerDriver.disconnect();
    }
  });
}

async function mysqlRekey() {
  return withIsolatedMysqlDatabase(async ({ driver }) => {
    const card = s.model({
      id: s.string().id(),
      rank: s.string().schema(orderingKey),
      board: s.string(),
      deletedAt: s.dateTime().nullable(),
    });
    const base = createClient({ schema: { card }, driver });
    await push(base);
    await base.card.createMany({
      data: [
        { id: "a", rank: "0812345678", board: "one" },
        {
          id: "t",
          rank: "0899",
          board: "one",
          deletedAt: new Date("2026-01-01T00:00:00Z"),
        },
        { id: "c", rank: "08990000001", board: "one" },
        { id: "d", rank: "08990000002", board: "one" },
      ],
    });
    const db = base
      .$extends(ordering({ card: { key: "rank", within: ["board"] } }))
      .$extends(softDelete({ models: { card: { deletedAt: "deletedAt" } } }));
    const { count } = await db.card.rekey({ where: { board: "one" } });
    const all = await base.card.findMany({ orderBy: { rank: "asc" } });
    return {
      count,
      order: all.map((r) => r.id),
      hidden: all.find((r) => r.id === "t")?.rank,
    };
  });
}

const mysqlSchedules = {
  rekey: { count: 3, order: ["a", "t", "c", "d"], hidden: "0899" },
  upsert: {
    winner: "committed",
    returned: "first",
    rows: [{ id: "first", name: "shared", qty: 3 }],
  },
};
describeDocker("MySQL interleavings and order", () => {
  oracleProperty<keyof typeof mysqlSchedules, unknown>({
    id: "viborm.docker.mysql-write-outcomes",
    law: {
      statement:
        "A competing insert can commit after an absence probe and receives the upsert update exactly once. Rekeying preserves the order and key of a hidden member.",
      authority:
        "src/query-engine/raptor3/AGENTS.md — lost races. docs/content/docs/extensions/ordering.mdx — rekey.",
      limits:
        "One unique-name collision on separate MySQL connections and one list containing a soft-deleted member.",
    },
    owns: [
      "src/ordering/index.ts",
      "src/adapters/databases/mysql/mysql-adapter.ts",
    ],
    histories: {
      enumerated: ["rekey", "upsert"],
      states: ["hiddenRankPreserved", "winnerUpdated"],
    },
    label: (kind) => kind,
    model: (kind) => mysqlSchedules[kind],
    driver: async (kind, observe) => {
      observe(kind, kind === "rekey" ? await mysqlRekey() : await mysqlRace());
    },
    check: (kind, trace, expected) =>
      differs(kind, "MySQL write outcome", trace[0]?.value, expected) ?? pass,
    reached: (kind, trace) =>
      differs(
        kind,
        "MySQL write outcome",
        trace[0]?.value,
        mysqlSchedules[kind]
      )
        ? []
        : [kind === "rekey" ? "hiddenRankPreserved" : "winnerUpdated"],
    calibrations: [
      {
        name: "crosses the hidden row",
        law: "MySQL write outcome",
        history: { enumerated: "rekey" },
        corrupt: (trace) =>
          trace.map((o) => ({
            ...o,
            value: { ...mysqlSchedules.rekey, order: ["t", "a", "c", "d"] },
          })),
      },
      {
        name: "returns the losing insert",
        law: "MySQL write outcome",
        history: { enumerated: "upsert" },
        corrupt: (trace) =>
          trace.map((o) => ({
            ...o,
            value: { ...mysqlSchedules.upsert, returned: "second" },
          })),
      },
    ],
  });
});

describeDocker("PostgreSQL session state", () => {
  oracleProperty<
    "default" | "named",
    {
      tags: (string | null)[];
      counts: number[];
      execs: number[];
      stable: boolean;
    }
  >({
    id: "viborm.docker.pg-prepared-statements",
    law: {
      statement:
        "With namedStatements enabled the second parameterized model read prepares one statement. Reusing its name binds fresh values. The default retains no names.",
      authority:
        "docs/content/docs/drivers/postgresql/pg.mdx — Named statements",
      limits: "One PostgreSQL connection. No eviction, stale plans or poolers.",
    },
    owns: ["src/drivers/pg/index.ts"],
    histories: {
      enumerated: ["default", "named"],
      states: ["unnamedReads", "namedReadReused"],
    },
    label: (mode) => mode,
    model: (mode) => ({
      tags: ["A", "B", "A"],
      counts: mode === "named" ? [0, 1, 1] : [0, 0, 0],
      execs: mode === "named" ? [0, 1, 2] : [0, 0, 0],
      stable: true,
    }),
    driver: async (mode, observe) => {
      await withIsolatedPgNamespace(
        async ({ driver, namespace, connectionString }) => {
          const seed = createClient({ schema: faultSchema, driver });
          await push(seed);
          await seed.faultItem.createMany({
            data: [
              { id: "1", tag: "A" },
              { id: "2", tag: "B" },
            ],
          });
          // Read the server's own catalog in the very session that ran the reads.
          const session = new PgDriver({
            databaseUrl: connectionString,
            namespace,
            options: { max: 1 },
            ...(mode === "named" ? { namedStatements: true } : {}),
          });
          try {
            const db = createClient({ schema: faultSchema, driver: session });
            const tags: (string | null)[] = [];
            const counts: number[] = [];
            const execs: number[] = [];
            const names = new Set<string>();
            for (const id of ["1", "2", "1"]) {
              const row = await db.faultItem.findUnique({ where: { id } });
              tags.push(row?.tag ?? null);
              const plans = await db.$queryRawUnsafe<{
                name: string;
                execs: number;
              }>(
                "SELECT name, (generic_plans + custom_plans)::int AS execs FROM pg_prepared_statements WHERE statement LIKE 'SELECT %' AND statement NOT LIKE '%pg_prepared_statements%'"
              );
              counts.push(plans.length);
              execs.push(plans[0]?.execs ?? 0);
              for (const plan of plans) names.add(plan.name);
            }
            observe("session", {
              tags,
              counts,
              execs,
              stable: names.size <= 1,
            });
          } finally {
            await session.disconnect();
          }
        }
      );
    },
    check: (_mode, obs, expected) =>
      differs("session", "prepared statement reuse", obs[0]?.value, expected) ??
      pass,
    reached: (mode, obs) =>
      obs.length === 1
        ? [mode === "named" ? "namedReadReused" : "unnamedReads"]
        : [],
    calibrations: [
      {
        name: "missing-plan-after-second-read",
        law: "prepared statement reuse",
        history: { enumerated: "named" },
        corrupt: (obs) =>
          obs.map((o) => ({
            ...o,
            value: {
              tags: ["A", "B", "A"],
              counts: [0, 0, 0],
              execs: [0, 0, 0],
              stable: true,
            },
          })),
      },
      {
        name: "third-read-sent-unnamed-without-reusing-plan",
        law: "prepared statement reuse",
        history: { enumerated: "named" },
        corrupt: (obs) =>
          obs.map((o) => ({
            ...o,
            value: {
              tags: ["A", "B", "A"],
              counts: [0, 1, 1],
              execs: [0, 1, 1],
              stable: true,
            },
          })),
      },
    ],
  });
});

// =============================================================================
// 1. Multi-Connection Concurrency Oracle
// =============================================================================

interface RawTransferSpec {
  readonly fromIdx: number;
  readonly offset: number;
  readonly amount: number;
}

type RawOrderingOpSpec =
  | { readonly kind: "create"; readonly tag: string }
  | {
      readonly kind: "move";
      readonly id: "c1" | "c2" | "c3" | "c4";
      readonly place: "first" | "last" | "after-c1" | "before-c4";
    }
  | { readonly kind: "delete"; readonly slot: "d1" | "d2" };

interface ConcurrencyHistory {
  readonly transfers: readonly RawTransferSpec[];
  readonly orderingOps: readonly RawOrderingOpSpec[];
  readonly migrationWorkers: number;
}

const ACCOUNT_IDS = ["a1", "a2", "a3", "a4"] as const;
const BASE_CARD_IDS = ["c1", "c2", "c3", "c4"] as const;

const rawTransferSpecArb: fc.Arbitrary<RawTransferSpec> = fc.record({
  fromIdx: fc.integer({ min: 0, max: 3 }),
  offset: fc.integer({ min: 1, max: 3 }),
  amount: fc.integer({ min: 1, max: 50 }),
});

const rawOrderingOpArb: fc.Arbitrary<RawOrderingOpSpec> = fc.oneof(
  fc.record({
    kind: fc.constant<"create">("create"),
    tag: fc.constantFrom("alpha", "beta", "gamma"),
  }),
  fc.record({
    kind: fc.constant<"move">("move"),
    id: fc.constantFrom(...BASE_CARD_IDS),
    place: fc.constantFrom("first", "last", "after-c1", "before-c4"),
  }),
  fc.record({
    kind: fc.constant<"delete">("delete"),
    slot: fc.constantFrom("d1", "d2"),
  })
);

const concurrencyHistoryArb: fc.Arbitrary<ConcurrencyHistory> = fc.record({
  transfers: fc.array(rawTransferSpecArb, { minLength: 4, maxLength: 6 }),
  orderingOps: fc.array(rawOrderingOpArb, { minLength: 4, maxLength: 6 }),
  migrationWorkers: fc.constantFrom(3, 4),
});

interface ConcurrencyOutcome {
  readonly sumConserved: boolean;
  readonly balancesMatchCommitted: boolean;
  readonly allKeysValid: boolean;
  readonly exactMembership: boolean;
  readonly orderBeforeRekey: boolean;
  readonly orderStrictlyMonotonic: boolean;
  readonly appliedExactlyOnce: boolean;
  readonly rivalMigrationOutcomesSafe: boolean;
  readonly followUpApplyIsNoop: boolean;
  readonly migratedTableWritable: boolean;
}

const EXPECTED_CONCURRENCY_OUTCOME: ConcurrencyOutcome = {
  sumConserved: true,
  balancesMatchCommitted: true,
  allKeysValid: true,
  exactMembership: true,
  orderBeforeRekey: true,
  orderStrictlyMonotonic: true,
  appliedExactlyOnce: true,
  rivalMigrationOutcomesSafe: true,
  followUpApplyIsNoop: true,
  migratedTableWritable: true,
};

function isRetryableContentionError(err: unknown): boolean {
  // InnoDB rolls back the transaction on 1213. Cleanup of its former
  // savepoint can then fail with 1305. Any other cleanup error must escape.
  if (err instanceof AggregateError) {
    const [primary, ...cleanup] = err.errors;
    return (
      primary === err.cause &&
      isVibORMError(primary) &&
      primary.code === VibORMErrorCode.DEADLOCK &&
      primary.cause instanceof Error &&
      "errno" in primary.cause &&
      primary.cause.errno === 1213 &&
      cleanup.length > 0 &&
      cleanup.every(
        (failure) =>
          failure instanceof QueryError &&
          failure.code === VibORMErrorCode.QUERY_FAILED &&
          failure.cause instanceof Error &&
          "errno" in failure.cause &&
          failure.cause.errno === 1305
      )
    );
  }
  return (
    isVibORMError(err) &&
    (err.code === VibORMErrorCode.DEADLOCK ||
      err.code === VibORMErrorCode.SERIALIZATION_FAILURE ||
      err.code === VibORMErrorCode.TRANSACTION_CONTENTION)
  );
}

// Wait for every connection before tearing the schema down. A rejected
// transfer or move is never evidence that a valid workload was conserved.
async function completeWorkers<T>(jobs: Promise<T>[]): Promise<T[]> {
  const outcomes = await Promise.allSettled(jobs);
  return outcomes.map((outcome) => {
    if (outcome.status === "rejected") throw outcome.reason;
    return outcome.value;
  });
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function runWithRetry<T>(
  fn: () => Promise<T>,
  maxAttempts = 5
): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (!isRetryableContentionError(err) || attempt === maxAttempts - 1) {
        throw err;
      }
      await sleep(15 * (attempt + 1));
    }
  }
  throw lastErr;
}

async function runConcurrencyWorkload(
  driver: PgDriver | MySQL2Driver,
  makePeerDriver: () => PgDriver | MySQL2Driver,
  h: ConcurrencyHistory
): Promise<ConcurrencyOutcome> {
  // ---- A. Bank Transfers + Concurrent Ordering ----
  const baseClient = createClient({ schema: concurrencySchema, driver });
  await push(baseClient);

  const initialBalance = 1000;
  for (const id of ACCOUNT_IDS) {
    await baseClient.account.create({ data: { id, balance: initialBalance } });
  }

  const orderedClient = baseClient.$extends(
    ordering({ card: { key: "rank", within: ["board"] } })
  );
  for (const id of BASE_CARD_IDS) {
    await orderedClient.card.create({
      data: { id, board: "main", title: `base-${id}` },
    });
  }
  for (const id of ["d1", "d2"]) {
    await orderedClient.card.create({
      data: { id, board: "main", title: `disp-${id}` },
    });
  }

  // Run N concurrent bank transfers with opposing lock orderings
  const materializedTransfers = h.transfers.map((t) => ({
    from: ACCOUNT_IDS[t.fromIdx % 4]!,
    to: ACCOUNT_IDS[(t.fromIdx + t.offset) % 4]!,
    amount: t.amount,
  }));
  const committedBalances = new Map<string, number>(
    ACCOUNT_IDS.map((id) => [id, initialBalance])
  );
  const completedTransfers = await completeWorkers(
    materializedTransfers.map((op) =>
      runWithRetry(async () => {
        await baseClient.$transaction(async (tx) => {
          await tx.account.update({
            where: { id: op.from },
            data: { balance: { decrement: op.amount } },
          });
          await tx.account.update({
            where: { id: op.to },
            data: { balance: { increment: op.amount } },
          });
        });
        return op;
      })
    )
  );
  for (const op of completedTransfers) {
    committedBalances.set(
      op.from,
      (committedBalances.get(op.from) ?? 0) - op.amount
    );
    committedBalances.set(
      op.to,
      (committedBalances.get(op.to) ?? 0) + op.amount
    );
  }

  const finalAccounts = await baseClient.account.findMany({
    orderBy: { id: "asc" },
  });
  const totalSum = finalAccounts.reduce((acc, row) => acc + row.balance, 0);
  const sumConserved = totalSum === ACCOUNT_IDS.length * initialBalance;
  const balancesMatchCommitted =
    finalAccounts.length === committedBalances.size &&
    finalAccounts.every((row) => row.balance === committedBalances.get(row.id));

  // Run N concurrent viborm/ordering create / move / delete operations
  let createSeq = 0;
  const seenDeleteSlots = new Set<string>();
  const materializedOrderingOps: (
    | { readonly kind: "create"; readonly id: string; readonly title: string }
    | {
        readonly kind: "move";
        readonly id: "c1" | "c2" | "c3" | "c4";
        readonly place: "first" | "last" | "after-c1" | "before-c4";
      }
    | { readonly kind: "delete"; readonly id: string }
  )[] = [];
  for (const op of h.orderingOps) {
    if (op.kind === "create") {
      createSeq += 1;
      materializedOrderingOps.push({
        kind: "create",
        id: `new_${createSeq}`,
        title: `${op.tag}_${createSeq}`,
      });
    } else if (op.kind === "move") {
      materializedOrderingOps.push(op);
    } else if (!seenDeleteSlots.has(op.slot)) {
      seenDeleteSlots.add(op.slot);
      materializedOrderingOps.push({ kind: "delete", id: op.slot });
    }
  }

  const expectedCards = new Map<string, string>(
    BASE_CARD_IDS.map((id) => [id, `base-${id}`])
  );
  for (const id of ["d1", "d2"])
    if (!seenDeleteSlots.has(id)) expectedCards.set(id, `disp-${id}`);
  for (const op of materializedOrderingOps)
    if (op.kind === "create") expectedCards.set(op.id, op.title);
  await completeWorkers(
    materializedOrderingOps.map(async (op) => {
      if (op.kind === "create") {
        await runWithRetry(() =>
          orderedClient.card.create({
            data: { id: op.id, board: "main", title: op.title },
          })
        );
      } else if (op.kind === "move") {
        await runWithRetry(async () => {
          if (op.place === "first") {
            await orderedClient.card.move({
              where: { id: op.id },
              first: true,
            });
          } else if (op.place === "last") {
            await orderedClient.card.move({
              where: { id: op.id },
              last: true,
            });
          } else if (op.place === "after-c1") {
            if (op.id !== "c1") {
              await orderedClient.card.move({
                where: { id: op.id },
                after: { id: "c1" },
              });
            }
          } else if (op.id !== "c4") {
            await orderedClient.card.move({
              where: { id: op.id },
              before: { id: "c4" },
            });
          }
        });
      } else {
        await runWithRetry(() =>
          orderedClient.card.delete({ where: { id: op.id } })
        );
      }
    })
  );

  const finalCards = await orderedClient.card.findMany();
  const orderBeforeRekey = finalCards.every(
    (row, i) => i === 0 || finalCards[i - 1]!.rank <= row.rank
  );
  await orderedClient.card.rekey({ where: { board: "main" } });
  const rekeyedCards = await orderedClient.card.findMany();
  const orderStrictlyMonotonic = rekeyedCards.every(
    (row, i) => i === 0 || rekeyedCards[i - 1]!.rank < row.rank
  );
  const allKeysValid = [...finalCards, ...rekeyedCards].every((c) =>
    isKey(c.rank)
  );
  const exactMembership = [finalCards, rekeyedCards].every(
    (rows) =>
      rows.length === expectedCards.size &&
      new Set(rows.map((c) => c.id)).size === rows.length &&
      rows.every(
        (c) => c.board === "main" && expectedCards.get(c.id) === c.title
      )
  );

  // ---- B. Concurrent migrations.applyV1() (strictly on fresh isolated DB) ----
  const storage = new MemoryEstateStorage();
  const genDriver = makePeerDriver();
  try {
    const genClient1 = createClient({
      schema: { migItem: migV1Item },
      driver: genDriver,
    });
    const genClient2 = createClient({
      schema: { migItem: migV2Item },
      driver: genDriver,
    });
    await generateV1(genClient1, storage, { name: "init" });
    await generateV1(genClient2, storage, { name: "add_weight" });
  } finally {
    await genDriver.disconnect();
  }

  const peerDrivers = Array.from({ length: h.migrationWorkers }, () =>
    makePeerDriver()
  );
  try {
    const peerClients = peerDrivers.map((d) =>
      createClient({ schema: { migItem: migV2Item }, driver: d })
    );
    const applySettled = await Promise.allSettled(
      peerClients.map((c) => applyV1(c, storage))
    );

    let appliedCount = 0;
    let rivalMigrationOutcomesSafe = true;
    for (const r of applySettled) {
      if (r.status === "fulfilled") {
        if (r.value.outcome === "applied") {
          appliedCount += 1;
        } else if (r.value.outcome !== "noop") {
          rivalMigrationOutcomesSafe = false;
        }
      } else if (!(r.reason instanceof MigrationError)) {
        rivalMigrationOutcomesSafe = false;
      }
    }

    const followUp = await applyV1(peerClients[0]!, storage);
    await peerClients[0]!.migItem.create({
      data: { id: "m1", label: "ok", weight: 7 },
    });
    const fetched = await peerClients[0]!.migItem.findUnique({
      where: { id: "m1" },
    });

    return {
      sumConserved,
      balancesMatchCommitted,
      allKeysValid,
      exactMembership,
      orderBeforeRekey,
      orderStrictlyMonotonic,
      appliedExactlyOnce: appliedCount === 1,
      rivalMigrationOutcomesSafe,
      followUpApplyIsNoop: followUp.outcome === "noop",
      migratedTableWritable: fetched?.weight === 7,
    };
  } finally {
    for (const d of peerDrivers) {
      await d.disconnect();
    }
  }
}

// =============================================================================
// 2. TCP Fault Injection & Pool Recovery Oracle
// =============================================================================

type FaultScenario =
  | "mid-tx-drop"
  | "ambiguous-commit-drop"
  | "pgbouncer-batch-drop";

interface FaultRow {
  readonly id: string;
  readonly tag: string;
}
interface FaultLeg {
  readonly txRejected: boolean;
  readonly proxyFired: boolean;
  readonly settledCertainties: readonly string[];
  readonly persisted: readonly FaultRow[];
}
interface FaultObservation {
  readonly scenario: FaultScenario;
  readonly pg?: FaultLeg;
  readonly mysql?: FaultLeg;
  readonly pgbouncer?: {
    readonly batchRejected: boolean;
    readonly proxyFired: boolean;
    readonly afterDrop: readonly FaultRow[];
    readonly afterRecovery: readonly FaultRow[];
    readonly sessionChecks: readonly boolean[];
  };
}

function expectedFaultObservation(scenario: FaultScenario): FaultObservation {
  if (scenario !== "pgbouncer-batch-drop") {
    const committed = scenario === "ambiguous-commit-drop";
    const leg = {
      txRejected: true,
      proxyFired: true,
      settledCertainties: committed ? ["may-have-committed"] : [],
      persisted: [
        ...(committed ? [{ id: "ambig-1", tag: "committed-on-db" }] : []),
        { id: "recovery-ok", tag: "healthy-after-drop" },
      ],
    };
    return { scenario, pg: leg, mysql: leg };
  }
  return {
    scenario,
    pgbouncer: {
      batchRejected: true,
      proxyFired: true,
      afterDrop: [],
      afterRecovery: Array.from({ length: 4 }, (_, i) => ({
        id: `pb-ok-${i + 1}`,
        tag: `round-${i + 1}`,
      })),
      sessionChecks: [true, true, true, true],
    },
  };
}

// A dropped socket can fail both the operation and rollback. Every
// constituent error must match, even when the driver nests aggregates.
function isDropError(error: unknown): boolean {
  if (error instanceof AggregateError)
    return error.errors.length > 0 && error.errors.every(isDropError);
  return (
    (error instanceof ConnectionError &&
      error.code === VibORMErrorCode.CONNECTION_FAILED) ||
    (error instanceof QueryError && error.code === VibORMErrorCode.QUERY_FAILED)
  );
}

async function runTcpFaultLeg(
  driver: PgDriver | MySQL2Driver,
  proxy: Awaited<ReturnType<typeof createFaultyTcpProxy>>,
  mode: "mid-tx-drop" | "ambiguous-commit-drop"
) {
  const baseClient = createClient({ schema: faultSchema, driver });
  await push(baseClient);

  const settledCertainties: string[] = [];
  const extClient = baseClient.$extends(
    extension(
      "tcp-fault-watch",
      call((c) => {
        watch(c, { wants: () => true, rows: () => undefined });
        settled(c, ({ certainty }) => {
          settledCertainties.push(certainty);
        });
      }, target(writes))
    )
  );

  const beforeFired = proxy.firedCount();
  let txRejected = false;
  try {
    await extClient.$transaction(async (tx) => {
      if (mode === "mid-tx-drop") {
        await tx.faultItem.create({
          data: { id: "mid-1", tag: "before-drop" },
        });
        proxy.arm({
          kind: "dropBeforeUpstream",
          pattern: DROP_MID_TX_PATTERN,
        });
        await tx.faultItem.create({
          data: { id: "mid-2", tag: "__drop_mid_tx__" },
        });
      } else {
        await tx.faultItem.create({
          data: { id: "ambig-1", tag: "committed-on-db" },
        });
        proxy.arm({
          kind: "dropOnServerReply",
          pattern: COMMIT_PATTERN,
        });
      }
    });
  } catch (error) {
    if (proxy.firedCount() === beforeFired || !isDropError(error)) throw error;
    txRejected = true;
  } finally {
    proxy.disarm();
  }

  // Prove the pool recovers on the very next query (and wait briefly for DB
  // rollback/commit visibility if needed).
  await sleep(50);
  await baseClient.faultItem.create({
    data: { id: "recovery-ok", tag: "healthy-after-drop" },
  });
  return {
    txRejected,
    proxyFired: proxy.firedCount() === beforeFired + 1,
    settledCertainties,
    persisted: await baseClient.faultItem.findMany({ orderBy: { id: "asc" } }),
  };
}

// =============================================================================
// Oracle Properties
// =============================================================================

describeDocker(
  "Docker Oracles — Real Concurrency, Deadlocks & TCP Fault Injection",
  () => {
    test("only lost savepoints may accompany a retryable MySQL deadlock", () => {
      const primary = new TransactionError("deadlock", {
        code: VibORMErrorCode.DEADLOCK,
        cause: Object.assign(new Error("deadlock"), { errno: 1213 }),
      });
      const cleanup = (errno: number) =>
        new QueryError("cleanup", {
          cause: Object.assign(new Error("cleanup"), { errno }),
        });
      const failure = (...secondary: Error[]) =>
        new AggregateError([primary, ...secondary], "transaction", {
          cause: primary,
        });
      expect(
        isRetryableContentionError(failure(cleanup(1305), cleanup(1305)))
      ).toBe(true);
      expect(
        isRetryableContentionError(failure(cleanup(1305), cleanup(2013)))
      ).toBe(false);
      expect(isRetryableContentionError(new TransactionError("deadlock"))).toBe(
        false
      );
    });

    oracleProperty<ConcurrencyHistory, ConcurrencyOutcome>({
      id: "viborm.docker.concurrent-transactions-and-ordering",
      law: {
        statement:
          "Under concurrent multi-connection contention on PostgreSQL 16 and MySQL 8.4: atomic $transaction transfers strictly conserve total sum with zero partial writes under deadlocks; concurrent viborm/ordering create/move/delete preserve valid keys and surviving rows with monotonic order; and concurrent migrations.applyV1() apply strictly once while rivals converge cleanly without corrupting control tables.",
        authority:
          "docs/content/docs/client/transactions.mdx — Error handling; docs/content/docs/extensions/ordering.mdx — Creates, move, rekey; src/migrations/AGENTS.md — Live control and execution",
        limits:
          "Locks may refuse rivals. The schedule does not prescribe a winner or a total order of concurrent moves. Requires live PostgreSQL 16 and MySQL 8.4 servers via PG_TEST_CONNECTION_STRING and MYSQL_TEST_CONNECTION_STRING.",
      },
      owns: [
        "src/drivers/pg/index.ts",
        "src/drivers/mysql2/index.ts",
        "src/ordering/index.ts",
        "src/migrations/apply-v1.ts",
      ],
      histories: {
        fixed: [
          {
            name: "opposing-deadlock-pairs-and-ordering-storm",
            history: {
              transfers: [
                { fromIdx: 0, offset: 1, amount: 25 },
                { fromIdx: 1, offset: 3, amount: 15 },
                { fromIdx: 2, offset: 1, amount: 30 },
                { fromIdx: 3, offset: 3, amount: 10 },
                { fromIdx: 0, offset: 2, amount: 20 },
              ],
              orderingOps: [
                { kind: "create", tag: "alpha" },
                { kind: "move", id: "c2", place: "first" },
                { kind: "move", id: "c3", place: "after-c1" },
                { kind: "delete", slot: "d1" },
                { kind: "create", tag: "beta" },
              ],
              migrationWorkers: 4,
            },
          },
        ],
        arbitrary: concurrencyHistoryArb,
        fixedSeeds: [20_261_208],
        runs: 4,
        bases: 2,
        states: [
          "sumConservedUnderContention",
          "orderingStormPreserved",
          "multiWorkerMigrationAppliedOnce",
        ],
        constructed: [
          {
            name: "opposing-deadlocks-ordering-storm-and-4-migration-workers",
            enters: [
              "sumConservedUnderContention",
              "orderingStormPreserved",
              "multiWorkerMigrationAppliedOnce",
            ],
            build: () => ({
              transfers: [
                { fromIdx: 0, offset: 1, amount: 25 },
                { fromIdx: 1, offset: 3, amount: 15 },
                { fromIdx: 2, offset: 1, amount: 30 },
                { fromIdx: 3, offset: 3, amount: 10 },
              ],
              orderingOps: [
                { kind: "create", tag: "alpha" },
                { kind: "move", id: "c2", place: "first" },
                { kind: "move", id: "c3", place: "after-c1" },
                { kind: "delete", slot: "d1" },
              ],
              migrationWorkers: 4,
            }),
          },
        ],
      },
      model: () => EXPECTED_CONCURRENCY_OUTCOME,
      driver: async (history, observe) => {
        try {
          // 1. PostgreSQL 16
          const pgOutcome = await withIsolatedPgNamespace(
            async (pgCtx) =>
              withIsolatedPgNamespace(
                (migCtx) =>
                  runConcurrencyWorkload(
                    pgCtx.driver,
                    () =>
                      new PgDriver({
                        databaseUrl: migCtx.connectionString,
                        namespace: migCtx.namespace,
                        options: { max: 2 },
                      }),
                    history
                  ),
                { prefix: "od_cmig", maxConnections: 2 }
              ),
            { prefix: "od_conc", maxConnections: 8 }
          );
          observe("postgresql", pgOutcome);

          // 2. MySQL 8.4
          const mysqlOutcome = await withIsolatedMysqlDatabase(
            async (myCtx) =>
              withIsolatedMysqlDatabase(
                (migCtx) =>
                  runConcurrencyWorkload(
                    myCtx.driver,
                    () =>
                      new MySQL2Driver({
                        databaseUrl: migCtx.connectionString,
                        migrationNamespaceAttestation: "non-redirecting",
                        options: { connectionLimit: 2 },
                      }),
                    history
                  ),
                { prefix: "od_cmig", connectionLimit: 2 }
              ),
            { prefix: "od_conc", connectionLimit: 8 }
          );
          observe("mysql8", mysqlOutcome);
        } catch (err) {
          observe("error", {
            message: err instanceof Error ? err.message : String(err),
          });
        }
      },
      check: (_history, observations, expected) => {
        for (const obs of observations) {
          if (obs.checkpoint === "error") {
            return violation(
              "docker-concurrency-error",
              `Concurrency workload threw: ${JSON.stringify(obs.value)}`,
              "Concurrency workload must succeed without unexpected error"
            );
          }
          const diff = differs(
            obs.checkpoint,
            `${obs.checkpoint} must satisfy concurrency conservation, ordering, and migration invariants`,
            obs.value,
            expected
          );
          if (diff) return diff;
        }
        return pass;
      },
      reached: (history, obs) => {
        const pg = obs.find((o) => o.checkpoint === "postgresql")?.value as
          | ConcurrencyOutcome
          | undefined;
        const my = obs.find((o) => o.checkpoint === "mysql8")?.value as
          | ConcurrencyOutcome
          | undefined;
        if (!(pg && my) || obs.some((o) => o.checkpoint === "error")) return [];
        const hit: string[] = [];
        if (
          pg.sumConserved &&
          my.sumConserved &&
          history.transfers.length >= 2
        ) {
          hit.push("sumConservedUnderContention");
        }
        if (
          pg.exactMembership &&
          my.exactMembership &&
          pg.orderBeforeRekey &&
          my.orderBeforeRekey &&
          pg.allKeysValid &&
          my.allKeysValid &&
          pg.orderStrictlyMonotonic &&
          my.orderStrictlyMonotonic &&
          history.orderingOps.length >= 2
        ) {
          hit.push("orderingStormPreserved");
        }
        if (
          pg.appliedExactlyOnce &&
          my.appliedExactlyOnce &&
          pg.rivalMigrationOutcomesSafe &&
          my.rivalMigrationOutcomesSafe &&
          history.migrationWorkers >= 2
        ) {
          hit.push("multiWorkerMigrationAppliedOnce");
        }
        return hit;
      },
      calibrations: [
        {
          name: "rejects a missing successful concurrent create despite valid ranks",
          law: "mysql8 must satisfy concurrency conservation, ordering, and migration invariants",
          history: { fixed: "opposing-deadlock-pairs-and-ordering-storm" },
          corrupt: (obs) =>
            obs.map((o) =>
              o.checkpoint === "mysql8"
                ? {
                    ...o,
                    value: {
                      ...EXPECTED_CONCURRENCY_OUTCOME,
                      exactMembership: false,
                    },
                  }
                : o
            ),
        },
        {
          name: "catches-lost-sum",
          law: "postgresql must satisfy concurrency conservation, ordering, and migration invariants",
          history: { fixed: "opposing-deadlock-pairs-and-ordering-storm" },
          corrupt: (obs) =>
            obs.map((o) =>
              o.checkpoint === "postgresql"
                ? {
                    ...o,
                    value: {
                      ...(o.value as ConcurrencyOutcome),
                      sumConserved: false,
                    },
                  }
                : o
            ),
        },
      ],
    });

    const faultScenarios: readonly FaultScenario[] = PGBOUNCER_DOCKER_URL
      ? ["mid-tx-drop", "ambiguous-commit-drop", "pgbouncer-batch-drop"]
      : ["mid-tx-drop", "ambiguous-commit-drop"];

    oracleProperty<FaultScenario, FaultObservation>({
      id: "viborm.docker.tcp-fault-injection-and-recovery",
      law: {
        statement:
          "Through a faulty TCP proxy on real PostgreSQL 16, MySQL 8.4, and transaction-mode PgBouncer: mid-transaction TCP drops roll back DB writes, never invoke settled callbacks, and recover the pool; post-COMMIT reply drops reject (never falsely succeed), report certainty 'may-have-committed' to settled, and recover the pool; PgBouncer interrupted array batches leave no partial writes or session-state leaks.",
        authority:
          "docs/content/docs/client/transactions.mdx — Error handling; docs/content/docs/extensions/create.mdx — Act after the commit: settled",
        limits:
          "Pool recovery and session reuse are probes for the injected disconnect points. They do not establish the outcome of an arbitrary lost reply. Requires live PostgreSQL 16 and MySQL 8.4 servers; PgBouncer scenario runs whenever PGBOUNCER_TEST_CONNECTION_STRING is configured.",
      },
      owns: [
        "src/drivers/pg/index.ts",
        "src/drivers/mysql2/index.ts",
        "src/extensions/coordination.ts",
      ],
      histories: {
        enumerated: faultScenarios,
        states: [
          "midTxDropRolledBackAndRecovered",
          "ambiguousCommitReportedMayHaveCommitted",
        ],
        measured: ["pgbouncerBatchDropRecovered"],
      },
      label: (s) => s,
      model: expectedFaultObservation,
      driver: async (scenario, observe) => {
        try {
          if (scenario === "pgbouncer-batch-drop") {
            const bouncerUrl = new URL(PGBOUNCER_DOCKER_URL);
            const proxy = await createFaultyTcpProxy(
              bouncerUrl.hostname,
              Number(bouncerUrl.port || "6432")
            );
            const proxiedUrl = replaceHostPort(
              PGBOUNCER_DOCKER_URL,
              proxy.host,
              proxy.port
            );
            try {
              const res = await withIsolatedPgNamespace(
                async ({ driver }) => {
                  const client = createClient({ schema: faultSchema, driver });
                  await push(client);

                  const beforeFired = proxy.firedCount();
                  proxy.arm({
                    kind: "dropBeforeUpstream",
                    pattern: DROP_BATCH_PATTERN,
                  });
                  let batchRejected = false;
                  try {
                    await client.$transaction([
                      client.faultItem.create({
                        data: { id: "pb-1", tag: "batch-first" },
                      }),
                      client.faultItem.create({
                        data: { id: "pb-2", tag: "__drop_batch_mid__" },
                      }),
                    ]);
                  } catch (error) {
                    if (
                      proxy.firedCount() === beforeFired ||
                      !isDropError(error)
                    )
                      throw error;
                    batchRejected = true;
                  } finally {
                    proxy.disarm();
                  }

                  await sleep(50);
                  const afterDrop = await client.faultItem.findMany({
                    orderBy: { id: "asc" },
                  });
                  const sessionChecks: boolean[] = [];
                  for (let i = 1; i <= 4; i += 1) {
                    const clean = await client.$transaction(async (tx) => {
                      const [before] = await tx.$queryRawUnsafe<{
                        marker: string | null;
                      }>(
                        "SELECT NULLIF(current_setting('viborm.probe', true), '') AS marker"
                      );
                      await tx.$executeRawUnsafe(
                        "SET LOCAL viborm.probe = 'active'"
                      );
                      const [inside] = await tx.$queryRawUnsafe<{
                        marker: string;
                      }>("SELECT current_setting('viborm.probe') AS marker");
                      await tx.faultItem.create({
                        data: { id: `pb-ok-${i}`, tag: `round-${i}` },
                      });
                      return (
                        before?.marker === null && inside?.marker === "active"
                      );
                    });
                    sessionChecks.push(clean);
                  }
                  return {
                    batchRejected,
                    proxyFired: proxy.firedCount() === beforeFired + 1,
                    afterDrop,
                    afterRecovery: await client.faultItem.findMany({
                      orderBy: { id: "asc" },
                    }),
                    sessionChecks,
                  };
                },
                {
                  connectionString: proxiedUrl,
                  adminConnectionString: PG_DOCKER_URL,
                  prefix: "od_pgb",
                  maxConnections: 4,
                  jitOff: false,
                }
              );
              observe("fault-result", { scenario, pgbouncer: res });
            } finally {
              await proxy.close();
            }
            return;
          }

          // PostgreSQL 16 via FaultyTcpProxy
          const pgUrl = new URL(PG_DOCKER_URL);
          const pgProxy = await createFaultyTcpProxy(
            pgUrl.hostname,
            Number(pgUrl.port || "5432")
          );
          const pgProxiedUrl = replaceHostPort(
            PG_DOCKER_URL,
            pgProxy.host,
            pgProxy.port
          );
          let pgLeg: FaultObservation["pg"];
          try {
            pgLeg = await withIsolatedPgNamespace(
              ({ driver }) => runTcpFaultLeg(driver, pgProxy, scenario),
              {
                connectionString: pgProxiedUrl,
                adminConnectionString: PG_DOCKER_URL,
                prefix: "od_tcp",
                maxConnections: 4,
              }
            );
          } finally {
            await pgProxy.close();
          }

          // MySQL 8.4 via FaultyTcpProxy
          const myUrl = new URL(MYSQL_DOCKER_URL);
          const myProxy = await createFaultyTcpProxy(
            myUrl.hostname,
            Number(myUrl.port || "3306")
          );
          let mysqlLeg: FaultObservation["mysql"];
          try {
            const myDbName = `od_tcp_${Date.now().toString(36)}_${Math.floor(Math.random() * 10_000)}`;
            await mysqlAdminExec(
              MYSQL_DOCKER_URL,
              `CREATE DATABASE \`${myDbName}\``
            );
            try {
              const myProxiedUrl = replaceHostPort(
                withMysqlDatabase(MYSQL_DOCKER_URL, myDbName),
                myProxy.host,
                myProxy.port
              );
              const myDriver = new MySQL2Driver({
                databaseUrl: myProxiedUrl,
                migrationNamespaceAttestation: "non-redirecting",
                options: { connectionLimit: 4 },
              });
              try {
                mysqlLeg = await runTcpFaultLeg(myDriver, myProxy, scenario);
              } finally {
                await myDriver.disconnect();
              }
            } finally {
              await mysqlAdminExec(
                MYSQL_DOCKER_URL,
                `DROP DATABASE IF EXISTS \`${myDbName}\``
              );
            }
          } finally {
            await myProxy.close();
          }

          observe("fault-result", { scenario, pg: pgLeg, mysql: mysqlLeg });
        } catch (err) {
          observe("error", {
            scenario,
            message: err instanceof Error ? err.message : String(err),
          });
        }
      },
      check: (_scenario, observations, expected) => {
        for (const obs of observations) {
          if (obs.checkpoint === "error") {
            return violation(
              "docker-tcp-fault-error",
              `TCP fault oracle threw: ${JSON.stringify(obs.value)}`,
              "TCP fault oracle must succeed without unexpected error"
            );
          }
          const diff = differs(
            obs.checkpoint,
            "TCP fault injection must obey rollback, ambiguous-commit certainty, and pool recovery laws",
            obs.value,
            expected
          );
          if (diff) return diff;
        }
        return pass;
      },
      reached: (scenario, obs) => {
        if (
          obs.some((o) => o.checkpoint === "error") ||
          !obs.some((o) => o.checkpoint === "fault-result")
        ) {
          return [];
        }
        if (scenario === "mid-tx-drop") {
          return ["midTxDropRolledBackAndRecovered"];
        }
        if (scenario === "ambiguous-commit-drop") {
          return ["ambiguousCommitReportedMayHaveCommitted"];
        }
        if (scenario === "pgbouncer-batch-drop") {
          return ["pgbouncerBatchDropRecovered"];
        }
        return [];
      },
      calibrations: [
        {
          name: "rejects a second leaked row after a mid-transaction failure",
          law: "TCP fault injection must obey rollback, ambiguous-commit certainty, and pool recovery laws",
          history: { enumerated: "mid-tx-drop" },
          corrupt: (obs) =>
            obs.map((o) => {
              if (o.checkpoint !== "fault-result") return o;
              const expected = expectedFaultObservation("mid-tx-drop");
              const leg = expected.mysql!;
              return {
                ...o,
                value: {
                  ...expected,
                  mysql: {
                    ...leg,
                    persisted: [
                      { id: "mid-2", tag: "__drop_mid_tx__" },
                      ...leg.persisted,
                    ],
                  },
                },
              };
            }),
        },
        {
          name: "catches-false-committed-on-ambiguous-drop",
          law: "TCP fault injection must obey rollback, ambiguous-commit certainty, and pool recovery laws",
          history: { enumerated: "ambiguous-commit-drop" },
          corrupt: (obs) =>
            obs.map((o) => {
              if (o.checkpoint !== "fault-result") return o;
              const val = o.value as FaultObservation;
              if (val.pg) {
                return {
                  ...o,
                  value: {
                    ...val,
                    pg: {
                      ...val.pg,
                      settledCertainties: ["committed"],
                    },
                  },
                };
              }
              return o;
            }),
        },
      ],
    });
  }
);

// =============================================================================
// 3. MySQL 8.4 Post-DDL Implicit-Commit Crash & Recovery Oracle
// =============================================================================

const migCrashItemV1 = s
  .model({
    id: s.string().id(),
    label: s.string(),
  })
  .map("od_crash_item");

const migCrashItemV2 = s
  .model({
    id: s.string().id(),
    label: s.string(),
    weight: s.int().default(7),
  })
  .map("od_crash_item");

const migCrashAuditV2 = s
  .model({
    id: s.string().id(),
    note: s.string(),
  })
  .map("od_crash_audit");

const USER_DDL_RE = /^\s*(?:CREATE|ALTER|DROP)\s+(?:TABLE|INDEX)\b/i;

/**
 * Executes real MySQL DDL statements and simulates a sudden process/socket
 * death *after* the N-th user-table implicit-commit DDL succeeds on MySQL 8.4.
 * Once tripped, every subsequent call on this driver rejects so best-effort
 * failure logging cannot mask the unfinished attempt.
 *
 * State lives in a plain prototype-reachable object (not ES `#private` fields)
 * because `createPinnedSessionView` delegates `executeRaw` onto `Object.create(driver)`.
 */
class PostDdlCrashMySQLDriver extends MySQL2Driver {
  readonly crashState: {
    readonly crashAfterDdl: number;
    ddlCount: number;
    crashed: boolean;
  };

  constructor(
    options: ConstructorParameters<typeof MySQL2Driver>[0] & {
      readonly crashAfterDdl: number;
    }
  ) {
    super(options);
    this.crashState = {
      crashAfterDdl: options.crashAfterDdl,
      ddlCount: 0,
      crashed: false,
    };
  }

  protected override async executeRaw<T>(
    client: Parameters<MySQL2Driver["executeRaw"]>[0],
    sqlText: string,
    params: Parameters<MySQL2Driver["executeRaw"]>[2],
    context?: Parameters<MySQL2Driver["executeRaw"]>[3]
  ): Promise<QueryResult<T>> {
    if (this.crashState.crashed) {
      throw new Error("simulated dead MySQL session after implicit DDL commit");
    }
    const result = await super.executeRaw<T>(client, sqlText, params, context);
    if (USER_DDL_RE.test(sqlText) && !sqlText.includes("_viborm_migration_")) {
      this.crashState.ddlCount += 1;
      if (this.crashState.ddlCount === this.crashState.crashAfterDdl) {
        this.crashState.crashed = true;
        throw new Error(
          `simulated crash after MySQL implicit-commit DDL #${this.crashState.ddlCount}`
        );
      }
    }
    return result;
  }

  get ddlCount(): number {
    return this.crashState.ddlCount;
  }
}

type MysqlCrashScenario =
  | "crash-after-partial-ddl-resume-retry"
  | "crash-after-final-ddl-resolve-complete";

const MYSQL_CRASH_SCENARIOS: readonly MysqlCrashScenario[] = [
  "crash-after-partial-ddl-resume-retry",
  "crash-after-final-ddl-resolve-complete",
];

interface MysqlCrashOutcome {
  readonly scenario: MysqlCrashScenario;
  readonly applyFailedAfterDdlCommit: boolean;
  readonly statusReportsUnfinished: boolean;
  readonly blindApplyRefusedWithUnfinishedCode: boolean;
  readonly wrongResolutionRefused: boolean;
  readonly resolutionOutcome: "retry" | "complete";
  readonly verifyOk: boolean;
  readonly finalUnfinished: boolean;
  readonly finalPendingCount: number;
  readonly postResolveApplyOutcome: string;
  readonly preservedRows: readonly {
    readonly id: string;
    readonly label: string;
    readonly weight: number;
  }[];
  readonly auditRowReadBack: string | null;
}

function expectedMysqlCrashOutcome(
  scenario: MysqlCrashScenario
): MysqlCrashOutcome {
  return {
    scenario,
    applyFailedAfterDdlCommit: true,
    statusReportsUnfinished: true,
    blindApplyRefusedWithUnfinishedCode: true,
    wrongResolutionRefused: true,
    resolutionOutcome:
      scenario === "crash-after-partial-ddl-resume-retry"
        ? "retry"
        : "complete",
    verifyOk: true,
    finalUnfinished: false,
    finalPendingCount: 0,
    postResolveApplyOutcome: "noop",
    preservedRows: [
      { id: "m1", label: "keep-1", weight: 7 },
      { id: "m2", label: "keep-2", weight: 7 },
    ],
    auditRowReadBack: "post-recovery-ok",
  };
}

describeDocker(
  "Docker Oracle — MySQL 8.4 Post-DDL Implicit-Commit Crash & Resume",
  () => {
    oracleProperty<MysqlCrashScenario, MysqlCrashOutcome>({
      id: "viborm.docker.mysql-post-ddl-crash-resume",
      law: {
        statement:
          "When MySQL 8.4 crashes after executing an implicit-commit DDL statement (either mid-edge or after the final DDL before marker advancement), statusV1 exposes the unfinished attempt, blind applyV1 refuses with MIGRATION_UNFINISHED_ATTEMPT, invalid resolveV1 outcomes are refused by live schema proofs, and the valid resolveV1 ('retry' or 'complete') converges cleanly to verifyV1 ok with zero drift and all pre-existing rows intact.",
        authority:
          "docs/content/docs/migration/migrate.mdx — Status, Verify, and Log, Recover an Unfinished Attempt; src/migrations/AGENTS.md — Live control and execution",
        limits:
          "The driver injects a failure after DDL, without terminating the server. Only transitions with conclusive live proofs are covered. Runs against real Docker MySQL 8.4 using PostDdlCrashMySQLDriver over isolated databases.",
      },
      owns: [
        "src/migrations/apply-v1.ts",
        "src/migrations/operators.ts",
        "src/migrations/drivers/mysql/index.ts",
      ],
      histories: {
        enumerated: MYSQL_CRASH_SCENARIOS,
        states: [
          "mysqlPostDdlPartialCrashResumedViaRetry",
          "mysqlPostFinalDdlCrashResolvedComplete",
        ],
      },
      label: (s) => s,
      model: expectedMysqlCrashOutcome,
      driver: async (scenario, observe) => {
        try {
          const outcome = await withIsolatedMysqlDatabase(
            async ({ connectionString, database }) => {
              const storage = new MemoryEstateStorage();
              const baseDriver = new MySQL2Driver({
                databaseUrl: connectionString,
                namespace: database,
                migrationNamespaceAttestation: "non-redirecting",
              });
              try {
                const v1Schema = { migCrashItem: migCrashItemV1 };
                const v2Schema = {
                  migCrashItem: migCrashItemV2,
                  migCrashAudit: migCrashAuditV2,
                };
                const v1Client = createClient({
                  schema: v1Schema,
                  driver: baseDriver,
                });
                const v2Client = createClient({
                  schema: v2Schema,
                  driver: baseDriver,
                });

                await generateV1(v1Client, storage, { name: "v1_init" });
                const v1Apply = await applyV1(v1Client, storage);
                if (v1Apply.outcome !== "applied") {
                  throw new Error(
                    `Expected V1 applied, got ${v1Apply.outcome}`
                  );
                }
                await v1Client.migCrashItem.createMany({
                  data: [
                    { id: "m1", label: "keep-1" },
                    { id: "m2", label: "keep-2" },
                  ],
                });

                // V1 -> V2 emits 2 implicit-commit MySQL DDL statements:
                // 1) ALTER TABLE od_crash_item ADD COLUMN weight ...
                // 2) CREATE TABLE od_crash_audit ...
                await generateV1(v2Client, storage, {
                  name: "v2_add_weight_and_audit",
                });

                const crashAfterDdl =
                  scenario === "crash-after-partial-ddl-resume-retry" ? 1 : 2;
                const crashDriver = new PostDdlCrashMySQLDriver({
                  databaseUrl: connectionString,
                  namespace: database,
                  migrationNamespaceAttestation: "non-redirecting",
                  crashAfterDdl,
                });
                let applyFailedAfterDdlCommit = false;
                let crashError: unknown;
                try {
                  const crashClient = createClient({
                    schema: v2Schema,
                    driver: crashDriver,
                  });
                  await applyV1(crashClient, storage);
                } catch (err) {
                  crashError = err;
                  applyFailedAfterDdlCommit =
                    crashDriver.ddlCount === crashAfterDdl;
                } finally {
                  await crashDriver.disconnect();
                }
                if (!applyFailedAfterDdlCommit) {
                  throw new Error(
                    `Expected crash after MySQL DDL #${crashAfterDdl}, observed ddlCount=${crashDriver.ddlCount}, err=${crashError instanceof Error ? crashError.message : String(crashError)}`
                  );
                }

                // Fresh clean connection observes the post-crash live MySQL state
                const stBefore = await statusV1(v2Client, storage);
                let blindApplyRefusedWithUnfinishedCode = false;
                try {
                  await applyV1(v2Client, storage);
                } catch (err) {
                  blindApplyRefusedWithUnfinishedCode =
                    err instanceof MigrationError &&
                    err.code === VibORMErrorCode.MIGRATION_UNFINISHED_ATTEMPT;
                }

                // Invalid resolve outcomes must be refused by live snapshot proof:
                // - rolled-back is always invalid because DDL #1 already committed implicitly.
                // - complete is invalid in the partial case because DDL #2 did not run yet.
                let rolledBackRefused = false;
                try {
                  await resolveV1(v2Client, storage, {
                    outcome: "rolled-back",
                  });
                } catch (err) {
                  rolledBackRefused =
                    err instanceof MigrationError &&
                    err.code === VibORMErrorCode.MIGRATION_INVALID_STATE;
                }

                let completePrematurelyRefused = true;
                if (scenario === "crash-after-partial-ddl-resume-retry") {
                  completePrematurelyRefused = false;
                  try {
                    await resolveV1(v2Client, storage, {
                      outcome: "complete",
                    });
                  } catch (err) {
                    completePrematurelyRefused =
                      err instanceof MigrationError &&
                      err.code === VibORMErrorCode.MIGRATION_INVALID_STATE;
                  }
                }

                const resolved =
                  scenario === "crash-after-partial-ddl-resume-retry"
                    ? await resolveV1(v2Client, storage, { outcome: "retry" })
                    : await resolveV1(v2Client, storage, {
                        outcome: "complete",
                      });

                const verified = await verifyV1(v2Client, storage);
                const stAfter = await statusV1(v2Client, storage);
                const reApply = await applyV1(v2Client, storage);

                const preservedRows = await v2Client.migCrashItem.findMany({
                  orderBy: { id: "asc" },
                  select: { id: true, label: true, weight: true },
                });
                await v2Client.migCrashAudit.create({
                  data: { id: "aud-1", note: "post-recovery-ok" },
                });
                const auditRow = await v2Client.migCrashAudit.findUnique({
                  where: { id: "aud-1" },
                  select: { note: true },
                });

                return {
                  scenario,
                  applyFailedAfterDdlCommit,
                  statusReportsUnfinished:
                    stBefore.control === "present" &&
                    stBefore.unfinished === true,
                  blindApplyRefusedWithUnfinishedCode,
                  wrongResolutionRefused:
                    rolledBackRefused && completePrematurelyRefused,
                  resolutionOutcome: resolved.outcome as "retry" | "complete",
                  verifyOk: verified.ok,
                  finalUnfinished: stAfter.unfinished,
                  finalPendingCount: stAfter.pending.length,
                  postResolveApplyOutcome: reApply.outcome,
                  preservedRows,
                  auditRowReadBack: auditRow?.note ?? null,
                } satisfies MysqlCrashOutcome;
              } finally {
                await baseDriver.disconnect();
              }
            },
            { prefix: "od_mycr" }
          );
          observe("mysql-crash-result", outcome);
        } catch (err) {
          observe("error", {
            scenario,
            message: err instanceof Error ? err.message : String(err),
          });
        }
      },
      check: (_scenario, observations, expected) => {
        for (const obs of observations) {
          if (obs.checkpoint === "error") {
            return violation(
              "mysql-post-ddl-crash-error",
              `MySQL post-DDL crash oracle threw: ${JSON.stringify(obs.value)}`,
              "MySQL post-DDL crash and recovery must converge cleanly"
            );
          }
          const diff = differs(
            obs.checkpoint,
            "MySQL post-DDL implicit-commit crash recovery contract",
            obs.value,
            expected
          );
          if (diff) return diff;
        }
        return pass;
      },
      reached: (scenario, obs) => {
        if (
          obs.some((o) => o.checkpoint === "error") ||
          !obs.some((o) => o.checkpoint === "mysql-crash-result")
        ) {
          return [];
        }
        return scenario === "crash-after-partial-ddl-resume-retry"
          ? ["mysqlPostDdlPartialCrashResumedViaRetry"]
          : ["mysqlPostFinalDdlCrashResolvedComplete"];
      },
      calibrations: [
        {
          name: "catches-unblocked-blind-apply-after-mysql-post-ddl-crash",
          law: "MySQL post-DDL implicit-commit crash recovery contract",
          history: { enumerated: "crash-after-partial-ddl-resume-retry" },
          corrupt: (obs) =>
            obs.map((o) =>
              o.checkpoint === "mysql-crash-result"
                ? {
                    ...o,
                    value: {
                      ...(o.value as MysqlCrashOutcome),
                      blindApplyRefusedWithUnfinishedCode: false,
                    },
                  }
                : o
            ),
        },
      ],
    });
  }
);
