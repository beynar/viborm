import { createClient } from "@client/client";
import { PGliteDriver } from "@drivers/pglite";
import { SQLite3Driver } from "@drivers/sqlite3";
import type { PGlite } from "@electric-sql/pglite";
import { pushV1 as push } from "@migrations/push-v1";
import { s } from "@schema";
import { differs, oracleProperty, pass, violation } from "@tanstack/oracles";
import { openTestPGlite } from "@tests/fixtures/pglite-lifecycle";
import fc from "fast-check";
import { beforeAll } from "vitest";

/**
 * Pilot Oracle 2 — Stateful Schema Evolution & Zero-Drift Convergence Oracle.
 *
 * Generates random sequences of schema evolutions (adding/dropping/renaming
 * columns, widening types, adding/dropping indexes & uniques, adding generated
 * columns, renaming tables) and executes each transition live on BOTH PGlite
 * and SQLite3.
 *
 * Laws verified at every step:
 *   1. `push` applies cleanly without SQL errors.
 *   2. Immediate post-push `push({ dryRun: true })` reports 0 operations (zero drift).
 */

type ColKind = "int" | "bigInt" | "string" | "boolean";

interface ColSpec {
  readonly name: string;
  readonly kind: ColKind;
  readonly nullable: boolean;
  readonly indexed: boolean;
  readonly unique: boolean;
  readonly generatedFrom?: string;
}

interface TableState {
  readonly tableName: string;
  readonly cols: readonly ColSpec[];
}

type SchemaAction =
  | {
      readonly kind: "addCol";
      readonly colName: string;
      readonly colType: ColKind;
      readonly nullable: boolean;
      readonly indexed: boolean;
    }
  | { readonly kind: "dropCol"; readonly index: number }
  | { readonly kind: "renameCol"; readonly index: number; readonly to: string }
  | { readonly kind: "widenInt"; readonly index: number }
  | { readonly kind: "toggleIndex"; readonly index: number }
  | { readonly kind: "toggleUnique"; readonly index: number }
  | {
      readonly kind: "addGenerated";
      readonly name: string;
      readonly sourceIndex: number;
    }
  | { readonly kind: "renameTable"; readonly to: string };

interface MigrationHistory {
  readonly dialect: "pglite" | "sqlite3";
  readonly actions: readonly SchemaAction[];
}

const INITIAL_STATE: TableState = {
  tableName: "item",
  cols: [
    { name: "a", kind: "int", nullable: false, indexed: true, unique: false },
    {
      name: "b",
      kind: "string",
      nullable: true,
      indexed: false,
      unique: false,
    },
  ],
};

function applyAction(state: TableState, action: SchemaAction): TableState {
  const names = new Set(["id", ...state.cols.map((c) => c.name)]);
  switch (action.kind) {
    case "addCol": {
      if (names.has(action.colName) || state.cols.length >= 6) return state;
      return {
        ...state,
        cols: [
          ...state.cols,
          {
            name: action.colName,
            kind: action.colType,
            nullable: action.nullable,
            indexed: action.indexed,
            unique: false,
          },
        ],
      };
    }
    case "dropCol": {
      if (state.cols.length <= 1) return state;
      const idx = action.index % state.cols.length;
      const target = state.cols[idx]!;
      // Do not drop a column referenced by an active generated column
      if (state.cols.some((c) => c.generatedFrom === target.name)) return state;
      return {
        ...state,
        cols: state.cols.filter((_, i) => i !== idx),
      };
    }
    case "renameCol": {
      if (state.cols.length === 0 || names.has(action.to)) return state;
      const idx = action.index % state.cols.length;
      const target = state.cols[idx]!;
      if (target.generatedFrom || target.kind === "boolean") return state;
      if (state.cols.some((c) => c.generatedFrom === target.name)) return state;
      return {
        ...state,
        cols: state.cols.map((c, i) =>
          i === idx ? { ...c, name: action.to } : c
        ),
      };
    }
    case "widenInt": {
      const idx = action.index % Math.max(1, state.cols.length);
      const target = state.cols[idx];
      if (!target || target.kind !== "int" || target.generatedFrom)
        return state;
      return {
        ...state,
        cols: state.cols.map((c, i) =>
          i === idx ? { ...c, kind: "bigInt" } : c
        ),
      };
    }
    case "toggleIndex": {
      if (state.cols.length === 0) return state;
      const idx = action.index % state.cols.length;
      return {
        ...state,
        cols: state.cols.map((c, i) =>
          i === idx ? { ...c, indexed: !c.indexed } : c
        ),
      };
    }
    case "toggleUnique": {
      if (state.cols.length === 0) return state;
      const idx = action.index % state.cols.length;
      const target = state.cols[idx]!;
      if (target.generatedFrom || target.kind === "boolean") return state;
      return {
        ...state,
        cols: state.cols.map((c, i) =>
          i === idx ? { ...c, unique: !c.unique } : c
        ),
      };
    }
    case "addGenerated": {
      if (names.has(action.name) || state.cols.length >= 6) return state;
      const numericCols = state.cols.filter(
        (c) => (c.kind === "int" || c.kind === "bigInt") && !c.generatedFrom
      );
      if (numericCols.length === 0) return state;
      const src = numericCols[action.sourceIndex % numericCols.length]!;
      return {
        ...state,
        cols: [
          ...state.cols,
          {
            name: action.name,
            kind: "bigInt",
            nullable: true,
            indexed: true,
            unique: false,
            generatedFrom: src.name,
          },
        ],
      };
    }
    case "renameTable": {
      if (action.to === state.tableName) return state;
      return { ...state, tableName: action.to };
    }
    default: {
      const exhaustive: never = action;
      return exhaustive;
    }
  }
}

function buildColumnField(col: ColSpec) {
  if (col.generatedFrom) {
    return s.bigInt().generated(`${col.generatedFrom} * 2`);
  }
  if (col.kind === "boolean") {
    const base = s.boolean().default(false);
    return col.nullable ? base.nullable() : base;
  }
  if (col.kind === "int") {
    const base = s.int().default(0);
    if (col.nullable && col.unique) return base.nullable().unique();
    if (col.nullable) return base.nullable();
    if (col.unique) return base.unique();
    return base;
  }
  if (col.kind === "bigInt") {
    const base = s.bigInt().default(0n);
    if (col.nullable && col.unique) return base.nullable().unique();
    if (col.nullable) return base.nullable();
    if (col.unique) return base.unique();
    return base;
  }
  const base = s.string().default("x");
  if (col.nullable && col.unique) return base.nullable().unique();
  if (col.nullable) return base.nullable();
  if (col.unique) return base.unique();
  return base;
}

const makeIdField = () => s.int().id();

function buildSchema(state: TableState) {
  const fields: Record<
    string,
    ReturnType<typeof buildColumnField> | ReturnType<typeof makeIdField>
  > = {
    id: makeIdField(),
  };
  for (const col of state.cols) {
    fields[col.name] = buildColumnField(col);
  }
  let model = s.model(fields);
  for (const col of state.cols) {
    if (col.indexed) model = model.index([col.name]);
  }
  return { [state.tableName]: model };
}

const colNameArb = fc.constantFrom("c1", "c2", "c3", "c4", "v", "w", "score");
const tableNameArb = fc.constantFrom("item", "record_a", "record_b");

const actionArb: fc.Arbitrary<SchemaAction> = fc.oneof(
  fc.record({
    kind: fc.constant("addCol" as const),
    colName: colNameArb,
    colType: fc.constantFrom<ColKind>("int", "bigInt", "string", "boolean"),
    nullable: fc.boolean(),
    indexed: fc.boolean(),
  }),
  fc.record({
    kind: fc.constant("dropCol" as const),
    index: fc.integer({ min: 0, max: 5 }),
  }),
  fc.record({
    kind: fc.constant("renameCol" as const),
    index: fc.integer({ min: 0, max: 5 }),
    to: colNameArb,
  }),
  fc.record({
    kind: fc.constant("widenInt" as const),
    index: fc.integer({ min: 0, max: 5 }),
  }),
  fc.record({
    kind: fc.constant("toggleIndex" as const),
    index: fc.integer({ min: 0, max: 5 }),
  }),
  fc.record({
    kind: fc.constant("toggleUnique" as const),
    index: fc.integer({ min: 0, max: 5 }),
  }),
  fc.record({
    kind: fc.constant("addGenerated" as const),
    name: fc.constantFrom("g1", "g2"),
    sourceIndex: fc.integer({ min: 0, max: 5 }),
  }),
  fc.record({
    kind: fc.constant("renameTable" as const),
    to: tableNameArb,
  })
);

const historyArb: fc.Arbitrary<MigrationHistory> = fc.record({
  dialect: fc.constantFrom<"pglite" | "sqlite3">("pglite", "sqlite3"),
  actions: fc.array(actionArb, { minLength: 1, maxLength: 5 }),
});

interface StepOutcome {
  readonly step: number;
  readonly ok: boolean;
  readonly error?: string;
  readonly driftOps: number;
}

let sharedPglite: PGlite;
let schemaSeq = 0;

beforeAll(() => {
  sharedPglite = openTestPGlite();
});

oracleProperty<MigrationHistory, { readonly steps: number }>({
  id: "viborm.migrations.stateful-convergence",
  law: {
    statement:
      "Every generated sequence of valid schema evolutions pushes cleanly on PGlite and SQLite3 and leaves zero post-push schema drift.",
    authority: "src/migrations/AGENTS.md — Push convergence & attestation",
    limits:
      "Covers single-table evolutions (add/drop/rename column, int->bigInt, index/unique toggles, generated columns, table renames) on empty tables in PGlite and SQLite3.",
  },
  owns: ["src/migrations/utils.ts", "src/migrations/differ.ts"],
  histories: {
    arbitrary: historyArb,
    runs: 35,
    fixedSeeds: [20_261_208],
    measured: ["pglite", "sqlite3", "generatedWiden", "tableRename"],
    fixed: [
      {
        name: "generated-column-then-widen-source-int",
        history: {
          dialect: "pglite",
          actions: [
            { kind: "addGenerated", name: "g1", sourceIndex: 0 },
            { kind: "widenInt", index: 0 },
            { kind: "toggleIndex", index: 2 },
          ],
        },
      },
    ],
  },
  model: (history) => ({ steps: history.actions.length }),
  driver: async (history, observe) => {
    observe("reach", history.dialect);
    let namespace: string | undefined;
    let driver: PGliteDriver | SQLite3Driver;
    if (history.dialect === "pglite") {
      schemaSeq += 1;
      namespace = `mig_oracle_${schemaSeq}`;
      await sharedPglite.query(`CREATE SCHEMA "${namespace}"`);
      driver = new PGliteDriver({ client: sharedPglite, namespace });
    } else {
      driver = new SQLite3Driver();
    }
    const resolveRename = (change: {
      type: string;
      rename?: () => unknown;
      proceed?: () => unknown;
    }) => (change.type === "ambiguous" ? change.rename!() : change.proceed!());

    const outcomes: StepOutcome[] = [];
    let state = INITIAL_STATE;
    try {
      await push(createClient({ schema: buildSchema(state), driver }));

      for (let i = 0; i < history.actions.length; i += 1) {
        const action = history.actions[i]!;
        if (action.kind === "renameTable") observe("reach", "tableRename");
        if (
          action.kind === "widenInt" &&
          state.cols.some((c) => c.generatedFrom !== undefined)
        ) {
          observe("reach", "generatedWiden");
        }
        state = applyAction(state, action);
        const client = createClient({ schema: buildSchema(state), driver });
        try {
          const preview = await push(client, {
            dryRun: true,
            resolve: resolveRename as never,
          });
          await push(client, {
            resolve: resolveRename as never,
            ...(preview.consent ? { consent: preview.consent } : {}),
          });
          const after = await push(client, {
            dryRun: true,
            resolve: resolveRename as never,
          });
          outcomes.push({
            step: i,
            ok: true,
            driftOps: after.operations.length,
          });
        } catch (error) {
          outcomes.push({
            step: i,
            ok: false,
            error:
              error instanceof Error
                ? `${error.name}: ${error.message}`
                : String(error),
            driftOps: -1,
          });
          break;
        }
      }
      observe("outcomes", outcomes);
    } finally {
      await driver.disconnect();
      if (namespace) {
        await sharedPglite.query(
          `DROP SCHEMA IF EXISTS "${namespace}" CASCADE`
        );
      }
    }
  },
  check: (_history, observations, expected) => {
    const outcomes = observations.find((o) => o.checkpoint === "outcomes")
      ?.value as readonly StepOutcome[] | undefined;
    if (!outcomes) {
      return violation(
        "outcomes",
        "no migration outcomes recorded",
        "push succeeds"
      );
    }
    for (const out of outcomes) {
      if (!out.ok) {
        return violation(
          "outcomes",
          `step ${out.step} failed during push: ${out.error}`,
          "push succeeds",
          { actual: out, expected: { step: out.step, ok: true, driftOps: 0 } }
        );
      }
      if (out.driftOps !== 0) {
        return violation(
          "outcomes",
          `step ${out.step} left ${out.driftOps} drift operation(s) immediately after push`,
          "zero post-push drift",
          { actual: out.driftOps, expected: 0 }
        );
      }
    }
    return (
      differs(
        "outcomes",
        "all steps executed",
        outcomes.length,
        expected.steps,
        "fewer steps completed than planned"
      ) ?? pass
    );
  },
  calibrations: [
    {
      name: "rejects nonzero post-push drift",
      law: "zero post-push drift",
      history: { fixed: "generated-column-then-widen-source-int" },
      corrupt: (trace) => {
        const entry = trace.find(
          (o) =>
            o.checkpoint === "outcomes" &&
            Array.isArray(o.value) &&
            o.value.length > 0
        );
        if (!entry) return undefined;
        const arr = [...(entry.value as StepOutcome[])];
        arr[0] = { ...arr[0]!, driftOps: 1 };
        return trace.map((o) => (o === entry ? { ...o, value: arr } : o));
      },
    },
  ],
});
