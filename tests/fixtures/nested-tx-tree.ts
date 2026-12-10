import { scheduleFrom } from "@tanstack/oracles";
import fc from "fast-check";

/**
 * Shared nested `$transaction` tree generator, reference stack model, and
 * executor for stateful transaction & durability oracles (`tx-savepoints` and
 * `on-hooks`).
 *
 * Keeps zero wall-clock timers (`setTimeout`) so `@tanstack/oracles` never
 * marks callers `clocked` and `oracle-gaps` work bounds stay active.
 */

export type TxNode =
  | { readonly kind: "set"; readonly key: string; readonly amount: number }
  | { readonly kind: "read"; readonly key: string }
  | { readonly kind: "duplicateFail"; readonly key: string }
  | { readonly kind: "throwBusiness"; readonly tag: string }
  | {
      readonly kind: "nested";
      readonly caught: boolean;
      readonly steps: readonly TxNode[];
    }
  | {
      readonly kind: "concurrentNested";
      readonly choices: readonly number[];
      readonly branches: readonly {
        readonly caught: boolean;
        readonly steps: readonly TxNode[];
      }[];
    };

export interface NestedTxHistory {
  readonly rootCaught: boolean;
  readonly steps: readonly TxNode[];
}

export interface TxSnapshot {
  readonly rows: Record<string, number>;
  readonly reads: readonly (number | null)[];
  readonly committedWrites: readonly {
    readonly kind: "create" | "update";
    readonly key: string;
    readonly amount: number;
  }[];
  readonly rootThrew: boolean;
}

export interface LedgerTxHandle {
  readonly ledger: {
    findUnique: (args: {
      where: { id: string };
    }) => Promise<{ id: string; amount: number } | null>;
    create: (args: {
      data: { id: string; amount: number };
    }) => Promise<{ id: string; amount: number }>;
    update: (args: {
      where: { id: string };
      data: { amount: number };
    }) => Promise<{ id: string; amount: number }>;
  };
  $transaction: <T>(fn: (tx: unknown) => Promise<T>) => Promise<T>;
}

export class BusinessRollbackError extends Error {
  constructor(tag: string) {
    super(`business:${tag}`);
    this.name = "BusinessRollbackError";
  }
}

export const LEDGER_KEYS = ["a", "b", "c", "d"] as const;

type WriteRecord = {
  readonly kind: "create" | "update";
  readonly key: string;
  readonly amount: number;
};

function modelRunSteps(
  steps: readonly TxNode[],
  state: Map<string, number>,
  reads: (number | null)[],
  pendingWrites: WriteRecord[]
): void {
  for (const step of steps) {
    switch (step.kind) {
      case "set": {
        const existed = state.has(step.key);
        state.set(step.key, step.amount);
        pendingWrites.push({
          kind: existed ? "update" : "create",
          key: step.key,
          amount: step.amount,
        });
        break;
      }
      case "read": {
        reads.push(state.get(step.key) ?? null);
        break;
      }
      case "duplicateFail": {
        if (state.has(step.key)) {
          throw new Error(`duplicate:${step.key}`);
        }
        state.set(step.key, 999);
        pendingWrites.push({ kind: "create", key: step.key, amount: 999 });
        break;
      }
      case "throwBusiness": {
        throw new BusinessRollbackError(step.tag);
      }
      case "nested": {
        const saved = new Map(state);
        const childWrites: WriteRecord[] = [];
        try {
          modelRunSteps(step.steps, state, reads, childWrites);
          pendingWrites.push(...childWrites);
        } catch (error) {
          state.clear();
          for (const [k, v] of saved) state.set(k, v);
          if (!step.caught) throw error;
        }
        break;
      }
      case "concurrentNested": {
        // SavepointQueue serializes all launched sibling transactions in order;
        // Promise.allSettled waits for every sibling before rethrowing the first
        // uncaught error so no orphan savepoint outlives the parent callback.
        let firstUncaught: unknown;
        let hasUncaught = false;
        for (const branch of step.branches) {
          const saved = new Map(state);
          const childWrites: WriteRecord[] = [];
          try {
            modelRunSteps(branch.steps, state, reads, childWrites);
            pendingWrites.push(...childWrites);
          } catch (error) {
            state.clear();
            for (const [k, v] of saved) state.set(k, v);
            if (!(branch.caught || hasUncaught)) {
              firstUncaught = error;
              hasUncaught = true;
            }
          }
        }
        if (hasUncaught) throw firstUncaught;
        break;
      }
      default: {
        const exhaustive: never = step;
        throw new Error(`unexpected node: ${String(exhaustive)}`);
      }
    }
  }
}

export function modelNestedTxTree(history: NestedTxHistory): TxSnapshot {
  const initial = new Map<string, number>([["a", 1]]);
  const state = new Map(initial);
  const reads: (number | null)[] = [];
  const pendingWrites: WriteRecord[] = [];
  let rootThrew = false;
  try {
    modelRunSteps(history.steps, state, reads, pendingWrites);
  } catch {
    state.clear();
    for (const [k, v] of initial) state.set(k, v);
    pendingWrites.length = 0;
    rootThrew = !history.rootCaught;
  }
  const rows: Record<string, number> = {};
  for (const [k, v] of [...state.entries()].sort(([x], [y]) =>
    x.localeCompare(y)
  )) {
    rows[k] = v;
  }
  return {
    rows,
    reads,
    committedWrites: pendingWrites,
    rootThrew,
  };
}

export async function execNestedTxSteps(
  tx: LedgerTxHandle,
  steps: readonly TxNode[],
  reads: (number | null)[]
): Promise<void> {
  for (const step of steps) {
    switch (step.kind) {
      case "set": {
        const existing = await tx.ledger.findUnique({
          where: { id: step.key },
        });
        if (existing) {
          await tx.ledger.update({
            where: { id: step.key },
            data: { amount: step.amount },
          });
        } else {
          await tx.ledger.create({
            data: { id: step.key, amount: step.amount },
          });
        }
        break;
      }
      case "read": {
        const found = await tx.ledger.findUnique({
          where: { id: step.key },
        });
        reads.push(found ? found.amount : null);
        break;
      }
      case "duplicateFail": {
        await tx.ledger.create({
          data: { id: step.key, amount: 999 },
        });
        break;
      }
      case "throwBusiness": {
        throw new BusinessRollbackError(step.tag);
      }
      case "nested": {
        try {
          await tx.$transaction(async (child) => {
            await execNestedTxSteps(child as LedgerTxHandle, step.steps, reads);
          });
        } catch (error) {
          if (!step.caught) throw error;
        }
        break;
      }
      case "concurrentNested": {
        const scheduler = scheduleFrom(step.choices);
        let settled = false;
        const branchPromises = step.branches.map((branch, idx) =>
          tx
            .$transaction(async (child) => {
              await scheduler.schedule(undefined, `b${idx}-start`, `b${idx}`);
              await execNestedTxSteps(
                child as LedgerTxHandle,
                branch.steps,
                reads
              );
            })
            .catch((error: unknown) => {
              if (!branch.caught) throw error;
            })
        );
        const waitAll = Promise.allSettled(branchPromises).finally(() => {
          settled = true;
        });
        // Yield via setImmediate (never setTimeout) so oracle stays unclocked.
        const nextImmediate = () =>
          new Promise<void>((resolve) => setImmediate(resolve));
        for (let round = 0; !settled && round < 200; round += 1) {
          await scheduler.waitIdle();
          if (!settled) await nextImmediate();
        }
        const outcomes = await waitAll;
        const firstRejected = outcomes.find((o) => o.status === "rejected");
        if (firstRejected && firstRejected.status === "rejected") {
          throw firstRejected.reason;
        }
        break;
      }
      default: {
        const exhaustive: never = step;
        throw new Error(`unexpected node: ${String(exhaustive)}`);
      }
    }
  }
}

const leafNodeArb: fc.Arbitrary<TxNode> = fc.oneof(
  fc.record({
    kind: fc.constant("set" as const),
    key: fc.constantFrom(...LEDGER_KEYS),
    amount: fc.integer({ min: 0, max: 100 }),
  }),
  fc.record({
    kind: fc.constant("read" as const),
    key: fc.constantFrom(...LEDGER_KEYS),
  }),
  fc.record({
    kind: fc.constant("duplicateFail" as const),
    key: fc.constantFrom("a", "b"),
  }),
  fc.record({
    kind: fc.constant("throwBusiness" as const),
    tag: fc.constantFrom("e1", "e2", "deep", "mid", "abort-all", "b0-abort"),
  })
);

function txNodeArb(maxDepth: number): fc.Arbitrary<TxNode> {
  if (maxDepth <= 0) return leafNodeArb;
  return fc.oneof(
    { weight: 5, arbitrary: leafNodeArb },
    {
      weight: 3,
      arbitrary: fc.record({
        kind: fc.constant("nested" as const),
        caught: fc.boolean(),
        steps: fc.array(txNodeArb(maxDepth - 1), {
          minLength: 1,
          maxLength: 5,
        }),
      }),
    },
    {
      weight: 1,
      arbitrary: fc.record({
        kind: fc.constant("concurrentNested" as const),
        choices: fc.array(fc.integer({ min: 0, max: 3 }), {
          minLength: 1,
          maxLength: 6,
        }),
        branches: fc.array(
          fc.record({
            caught: fc.boolean(),
            steps: fc.array(leafNodeArb, { minLength: 1, maxLength: 3 }),
          }),
          { minLength: 2, maxLength: 3 }
        ),
      }),
    }
  );
}

export const nestedTxHistoryArb: fc.Arbitrary<NestedTxHistory> = fc.record({
  rootCaught: fc.boolean(),
  steps: fc.array(txNodeArb(3), { minLength: 1, maxLength: 4 }),
});

export const FIXED_NESTED_TX_TREES: readonly {
  readonly name: string;
  readonly history: NestedTxHistory;
}[] = [
  {
    name: "depth-4-caught-inner-rollback-preserves-outer-and-drops-inner-settled",
    history: {
      rootCaught: false,
      steps: [
        { kind: "set", key: "b", amount: 10 },
        {
          kind: "nested",
          caught: true,
          steps: [
            { kind: "set", key: "c", amount: 20 },
            {
              kind: "nested",
              caught: true,
              steps: [
                { kind: "set", key: "d", amount: 30 },
                {
                  kind: "nested",
                  caught: false,
                  steps: [
                    { kind: "set", key: "a", amount: 99 },
                    { kind: "throwBusiness", tag: "deep" },
                  ],
                },
              ],
            },
            { kind: "read", key: "a" },
            { kind: "read", key: "d" },
            { kind: "throwBusiness", tag: "mid" },
          ],
        },
        { kind: "read", key: "b" },
        { kind: "read", key: "c" },
      ],
    },
  },
  {
    name: "sql-unique-error-inside-caught-savepoint-restores-parent",
    history: {
      rootCaught: false,
      steps: [
        { kind: "set", key: "b", amount: 7 },
        {
          kind: "nested",
          caught: true,
          steps: [
            { kind: "set", key: "c", amount: 11 },
            { kind: "duplicateFail", key: "a" },
          ],
        },
        { kind: "read", key: "b" },
        { kind: "read", key: "c" },
      ],
    },
  },
  {
    name: "uncaught-nested-error-rolls-back-root-and-suppresses-all-settled",
    history: {
      rootCaught: false,
      steps: [
        { kind: "set", key: "b", amount: 42 },
        {
          kind: "nested",
          caught: false,
          steps: [
            { kind: "set", key: "c", amount: 13 },
            { kind: "throwBusiness", tag: "abort-all" },
          ],
        },
      ],
    },
  },
  {
    name: "concurrent-sibling-savepoints-serialized-without-stack-conflict",
    history: {
      rootCaught: false,
      steps: [
        {
          kind: "concurrentNested",
          choices: [1, 0, 1, 0],
          branches: [
            {
              caught: true,
              steps: [
                { kind: "set", key: "b", amount: 10 },
                { kind: "throwBusiness", tag: "b0-abort" },
              ],
            },
            {
              caught: false,
              steps: [
                { kind: "set", key: "c", amount: 20 },
                { kind: "read", key: "b" },
              ],
            },
            {
              caught: false,
              steps: [{ kind: "set", key: "d", amount: 30 }],
            },
          ],
        },
        { kind: "read", key: "b" },
        { kind: "read", key: "c" },
        { kind: "read", key: "d" },
      ],
    },
  },
];

export const NESTED_TX_STATES = [
  "rootCommittedWithWrites",
  "rootRolledBack",
  "caughtNestedSavepointRollback",
  "concurrentSiblingsSerialized",
  "sqlDuplicateRollback",
] as const;

export type NestedTxState = (typeof NESTED_TX_STATES)[number];

function walkTxNodes(
  steps: readonly TxNode[],
  predicate: (node: TxNode) => boolean
): boolean {
  for (const step of steps) {
    if (predicate(step)) return true;
    if (step.kind === "nested" && walkTxNodes(step.steps, predicate)) {
      return true;
    }
    if (step.kind === "concurrentNested") {
      for (const b of step.branches) {
        if (walkTxNodes(b.steps, predicate)) return true;
      }
    }
  }
  return false;
}

function firstAmountOf(history: NestedTxHistory, fallback: number): number {
  for (const step of history.steps) {
    if (step.kind === "set" && step.amount >= 0 && step.amount <= 100) {
      return step.amount;
    }
  }
  return fallback;
}

export function reachNestedTxTree(
  history: NestedTxHistory,
  observed:
    | {
        readonly rows: Record<string, number>;
        readonly settledCount: number;
        readonly rootThrew: boolean;
      }
    | undefined
): NestedTxState[] {
  if (!observed) return [];
  const reached: NestedTxState[] = [];
  const keys = Object.keys(observed.rows);
  const unchangedSeed = keys.length === 1 && observed.rows.a === 1;
  const hasFailure = walkTxNodes(
    history.steps,
    (n) => n.kind === "throwBusiness" || n.kind === "duplicateFail"
  );
  if (!observed.rootThrew && observed.settledCount > 0 && keys.length > 0) {
    reached.push("rootCommittedWithWrites");
  }
  if (
    observed.settledCount === 0 &&
    unchangedSeed &&
    (observed.rootThrew || hasFailure)
  ) {
    reached.push("rootRolledBack");
  }
  if (
    !observed.rootThrew &&
    observed.settledCount > 0 &&
    walkTxNodes(
      history.steps,
      (n) =>
        n.kind === "nested" &&
        n.caught &&
        walkTxNodes(
          n.steps,
          (inner) =>
            inner.kind === "throwBusiness" || inner.kind === "duplicateFail"
        )
    )
  ) {
    reached.push("caughtNestedSavepointRollback");
  }
  if (
    !observed.rootThrew &&
    observed.settledCount > 0 &&
    walkTxNodes(history.steps, (n) => n.kind === "concurrentNested")
  ) {
    reached.push("concurrentSiblingsSerialized");
  }
  if (
    observed.rows.a === 1 &&
    walkTxNodes(history.steps, (n) => n.kind === "duplicateFail")
  ) {
    reached.push("sqlDuplicateRollback");
  }
  return reached;
}

export const CONSTRUCTED_NESTED_TX_TREES: readonly {
  readonly name: string;
  readonly enters: readonly NestedTxState[];
  readonly bases: number;
  readonly build: (base: NestedTxHistory) => NestedTxHistory;
}[] = [
  {
    name: "caught-inner-sql-duplicate-preserves-outer",
    enters: [
      "rootCommittedWithWrites",
      "caughtNestedSavepointRollback",
      "sqlDuplicateRollback",
    ],
    bases: 2,
    build: (base) => {
      const amt = firstAmountOf(base, 10);
      return {
        rootCaught: false,
        steps: [
          { kind: "set", key: "b", amount: amt },
          {
            kind: "nested",
            caught: true,
            steps: [
              { kind: "set", key: "c", amount: 20 },
              { kind: "duplicateFail", key: "a" },
            ],
          },
          { kind: "read", key: "c" },
        ],
      };
    },
  },
  {
    name: "uncaught-root-rollback-drops-writes",
    enters: ["rootRolledBack"],
    bases: 2,
    build: (base) => {
      const amt = firstAmountOf(base, 42);
      return {
        rootCaught: false,
        steps: [
          { kind: "set", key: "b", amount: amt },
          {
            kind: "nested",
            caught: false,
            steps: [
              { kind: "set", key: "c", amount: 13 },
              { kind: "throwBusiness", tag: "abort-all" },
            ],
          },
        ],
      };
    },
  },
  {
    name: "concurrent-siblings-serialized-with-caught-abort",
    enters: ["rootCommittedWithWrites", "concurrentSiblingsSerialized"],
    bases: 2,
    build: (base) => {
      const amt = firstAmountOf(base, 15);
      return {
        rootCaught: false,
        steps: [
          {
            kind: "concurrentNested",
            choices: [1, 0, 1, 0],
            branches: [
              {
                caught: true,
                steps: [
                  { kind: "set", key: "b", amount: amt },
                  { kind: "throwBusiness", tag: "b0-abort" },
                ],
              },
              {
                caught: false,
                steps: [
                  { kind: "set", key: "c", amount: 20 },
                  { kind: "read", key: "b" },
                ],
              },
            ],
          },
          { kind: "read", key: "c" },
        ],
      };
    },
  },
];
