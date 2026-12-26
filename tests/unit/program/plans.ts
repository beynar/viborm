/** Hand-written plans: what a compiler would answer, stated by the test. */
import type {
  CompiledPlan,
  Leaf,
  Send,
  SendQuery,
  SendResult,
} from "@src/program/run-entry";

export const leaf = (type: string, more: Partial<Leaf> = {}): Leaf => ({
  kind: "scalar",
  type,
  nullable: false,
  ...more,
});

const base: CompiledPlan = {
  v: 1,
  id: "0".repeat(64),
  schemaHash: "1".repeat(64),
  rulesHash: "2".repeat(64),
  tables: { read: [], write: [] },
  dialect: "postgresql",
  target: "pg",
  profile: {},
  inputs: [],
  binds: [],
  choices: [],
  statements: [{ parts: ["SELECT 1"] }],
  answer: {
    step: 0,
    as: "many",
    shape: { kind: "object", fields: { n: leaf("int") } },
  },
};

/** A plan as an executor meets it: one that crossed JSON. */
export const plan = (
  more: Partial<CompiledPlan>
): CompiledPlan<Record<string, unknown>, unknown> =>
  JSON.parse(JSON.stringify({ ...base, ...more }));

/** Records each batch and answers every statement with `rows`. */
export function recorder(rows: SendResult["rows"] = []): {
  readonly send: Send;
  readonly batches: (readonly SendQuery[])[];
} {
  const batches: (readonly SendQuery[])[] = [];
  return {
    batches,
    send: async (batch) => {
      batches.push(batch);
      return batch.map(() => ({ rows }));
    },
  };
}
