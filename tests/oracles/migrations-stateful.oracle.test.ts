import { createClient } from "@client/client";
import { PGliteDriver } from "@drivers/pglite";
import { SQLite3Driver } from "@drivers/sqlite3";
import type { PGlite } from "@electric-sql/pglite";
import {
  MigrationError,
  UniqueConstraintError,
  VibORMErrorCode,
} from "@errors";
import { applyV1 } from "@migrations/apply-v1";
import { generateV1 } from "@migrations/generate-v1";
import { withoutControlTables } from "@migrations/introspect-managed";
import { downV1 } from "@migrations/operators";
import { introspect } from "@migrations/push/planner";
import { pushV1 as push } from "@migrations/push-v1";
import { MemoryEstateStorage } from "@migrations/storage/memory";
import type { SchemaSnapshot } from "@migrations/types";
import { s } from "@schema";
import { differs, oracleProperty, pass, violation } from "@tanstack/oracles";
import { openTestPGlite } from "@tests/fixtures/pglite-lifecycle";
import fc from "fast-check";
import { beforeAll } from "vitest";

/**
 * Oracle Suite — Stateful Schema Evolution, Data Preservation & Lifecycle.
 *
 * 1. `viborm.migrations.stateful-convergence`:
 *    Runs 5-10 step schema evolution chains on live PGlite (single shared
 *    instance per file, isolated per-history schema) and SQLite3 over SEEDED
 *    rows. Verifies at every step:
 *      (a) Valid transitions push cleanly; invalid data transitions
 *          (nullable->required with NULLs, unique on duplicates) refuse and
 *          leave DB state untouched.
 *      (b) Surviving row values match an independent JS table model (directly
 *          distinguishing column rename from drop+add and verifying SQLite
 *          table rebuild row copying).
 *      (c) Immediate post-push `push({ dryRun: true })` reports 0 drift ops.
 *      (d) Independent ORC-011 convergence check: normalized raw introspection
 *          of the evolved DB matches a fresh-DB `push` of the final schema.
 *
 * 2. `viborm.migrations.fk-consent-and-lifecycle`:
 *    Verifies destructive consent refusal, resolver rename vs drop-and-add
 *    semantics, multi-table FK + composite unique evolution with CASCADE, and
 *    `generateV1` -> `applyV1` convergence against `pushV1` on PGlite & SQLite3.
 */

let sharedPglite: PGlite;
let schemaSeq = 0;

beforeAll(() => {
  sharedPglite = openTestPGlite();
});

async function withDialectDb<T>(
  dialect: "pglite" | "sqlite3",
  fn: (driver: PGliteDriver | SQLite3Driver) => Promise<T>
): Promise<T> {
  if (dialect === "pglite") {
    schemaSeq += 1;
    const namespace = `mig_oracle_${schemaSeq}`;
    await sharedPglite.query(`CREATE SCHEMA "${namespace}"`);
    const driver = new PGliteDriver({ client: sharedPglite, namespace });
    try {
      return await fn(driver);
    } finally {
      await driver.disconnect();
      await sharedPglite.query(`DROP SCHEMA IF EXISTS "${namespace}" CASCADE`);
    }
  }
  const driver = new SQLite3Driver();
  try {
    return await fn(driver);
  } finally {
    await driver.disconnect();
  }
}

/**
 * Independent structural fingerprint derived directly from raw introspection
 * (no `differ.ts` involvement). Sorts tables, columns, indexes, unique
 * constraints, and foreign keys canonically so column physical ordering after
 * rebuilds/drops does not mask semantic equivalence.
 */
function normalizeIntrospectedSnapshot(raw: SchemaSnapshot) {
  const cleaned = withoutControlTables(raw);
  return {
    tables: [...cleaned.tables]
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((table) => ({
        name: table.name,
        primaryKey: table.primaryKey ? [...table.primaryKey.columns] : null,
        columns: [...table.columns]
          .sort((a, b) => a.name.localeCompare(b.name))
          .map((c) => ({
            name: c.name,
            type: c.type.toLowerCase(),
            nullable: c.nullable,
            hasDefault: c.default !== undefined && c.default !== null,
            hasGenerated: c.generated !== undefined,
          })),
        uniqueConstraints: [...table.uniqueConstraints]
          .map((u) => [...u.columns].join(","))
          .sort(),
        indexes: [...table.indexes]
          .map(
            (idx) => `${idx.unique ? "U:" : "I:"}${[...idx.columns].join(",")}`
          )
          .sort(),
        foreignKeys: [...table.foreignKeys]
          .map(
            (fk) =>
              `${fk.columns.join(",")}->${fk.referencedTable}(${fk.referencedColumns.join(",")})[${fk.onDelete ?? ""}]`
          )
          .sort(),
      })),
  };
}

// =============================================================================
// 1. Stateful Single-Table Seeded Evolution Oracle
// =============================================================================

type ColKind = "int" | "bigInt" | "string" | "boolean";

interface ColSpec {
  readonly name: string;
  readonly kind: ColKind;
  readonly nullable: boolean;
  readonly indexed: boolean;
  readonly unique: boolean;
  readonly altDefault: boolean;
  readonly generatedFrom?: string;
}

interface TableState {
  readonly tableName: string;
  readonly cols: readonly ColSpec[];
}

type CellValue = number | bigint | string | boolean | null;
type RowMap = Readonly<Record<string, CellValue>>;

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
  | { readonly kind: "narrowBigInt"; readonly index: number }
  | { readonly kind: "toggleNullable"; readonly index: number }
  | { readonly kind: "changeDefault"; readonly index: number }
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
    {
      name: "a",
      kind: "int",
      nullable: false,
      indexed: true,
      unique: false,
      altDefault: false,
    },
    {
      name: "b",
      kind: "string",
      nullable: true,
      indexed: false,
      unique: false,
      altDefault: false,
    },
    {
      name: "dup",
      kind: "int",
      nullable: false,
      indexed: false,
      unique: false,
      altDefault: false,
    },
  ],
};

const INITIAL_ROWS: readonly RowMap[] = [
  { id: 1, a: 10, b: "alpha", dup: 7 },
  { id: 2, a: 20, b: null, dup: 7 },
  { id: 3, a: 30, b: "gamma", dup: 9 },
];

function defaultValueFor(col: ColSpec): CellValue {
  if (col.kind === "int") return col.altDefault ? 5 : 0;
  if (col.kind === "bigInt") return col.altDefault ? 5n : 0n;
  if (col.kind === "boolean") return col.altDefault;
  return col.altDefault ? "y" : "x";
}

function serializeCell(val: CellValue): string | number | boolean | null {
  if (typeof val === "bigint") return `${val.toString()}n`;
  return val;
}

function serializeRows(
  rows: readonly RowMap[],
  state: TableState
): readonly Record<string, string | number | boolean | null>[] {
  const colNames = ["id", ...state.cols.map((c) => c.name)].sort();
  return [...rows]
    .sort((x, y) => Number(x.id) - Number(y.id))
    .map((row) => {
      const out: Record<string, string | number | boolean | null> = {};
      for (const name of colNames) {
        out[name] = serializeCell(row[name] ?? null);
      }
      return out;
    });
}

function hasDuplicateNonNull(
  rows: readonly RowMap[],
  colName: string
): boolean {
  const seen = new Set<string>();
  for (const row of rows) {
    const val = row[colName];
    if (val === null || val === undefined) continue;
    const key = typeof val === "bigint" ? `b:${val}` : `${typeof val}:${val}`;
    if (seen.has(key)) return true;
    seen.add(key);
  }
  return false;
}

interface TransitionResult {
  readonly nextState: TableState;
  readonly nextRows: readonly RowMap[];
  readonly changed: boolean;
  readonly expectRefusal: boolean;
  readonly refusalReason?: "null-in-not-null" | "duplicate-in-unique";
  readonly tag?: string;
}

function applyActionModel(
  state: TableState,
  rows: readonly RowMap[],
  action: SchemaAction
): TransitionResult {
  const names = new Set(["id", ...state.cols.map((c) => c.name)]);
  const noop: TransitionResult = {
    nextState: state,
    nextRows: rows,
    changed: false,
    expectRefusal: false,
  };

  switch (action.kind) {
    case "addCol": {
      if (names.has(action.colName) || state.cols.length >= 6) return noop;
      const newCol: ColSpec = {
        name: action.colName,
        kind: action.colType,
        nullable: action.nullable,
        indexed: action.indexed,
        unique: false,
        altDefault: false,
      };
      const defVal = defaultValueFor(newCol);
      return {
        nextState: { ...state, cols: [...state.cols, newCol] },
        nextRows: rows.map((r) => ({ ...r, [newCol.name]: defVal })),
        changed: true,
        expectRefusal: false,
      };
    }
    case "dropCol": {
      if (state.cols.length <= 1) return noop;
      const idx = action.index % state.cols.length;
      const target = state.cols[idx]!;
      if (state.cols.some((c) => c.generatedFrom === target.name)) return noop;
      return {
        nextState: {
          ...state,
          cols: state.cols.filter((_, i) => i !== idx),
        },
        nextRows: rows.map((r) => {
          const copy = { ...r };
          delete copy[target.name];
          return copy;
        }),
        changed: true,
        expectRefusal: false,
      };
    }
    case "renameCol": {
      if (state.cols.length === 0 || names.has(action.to)) return noop;
      const idx = action.index % state.cols.length;
      const target = state.cols[idx]!;
      if (target.generatedFrom || target.kind === "boolean") return noop;
      if (state.cols.some((c) => c.generatedFrom === target.name)) return noop;
      return {
        nextState: {
          ...state,
          cols: state.cols.map((c, i) =>
            i === idx ? { ...c, name: action.to } : c
          ),
        },
        nextRows: rows.map((r) => {
          const copy = { ...r };
          copy[action.to] = copy[target.name] ?? null;
          delete copy[target.name];
          return copy;
        }),
        changed: true,
        expectRefusal: false,
        tag: "renamePreservesData",
      };
    }
    case "widenInt": {
      const idx = action.index % Math.max(1, state.cols.length);
      const target = state.cols[idx];
      if (!target || target.kind !== "int" || target.generatedFrom) return noop;
      return {
        nextState: {
          ...state,
          cols: state.cols.map((c, i) =>
            i === idx ? { ...c, kind: "bigInt" } : c
          ),
        },
        nextRows: rows.map((r) => {
          const v = r[target.name];
          return {
            ...r,
            [target.name]: typeof v === "number" ? BigInt(v) : (v ?? null),
          };
        }),
        changed: true,
        expectRefusal: false,
        tag: state.cols.some((c) => c.generatedFrom === target.name)
          ? "generatedWiden"
          : "widenAndNarrow",
      };
    }
    case "narrowBigInt": {
      const idx = action.index % Math.max(1, state.cols.length);
      const target = state.cols[idx];
      if (!target || target.kind !== "bigInt" || target.generatedFrom) {
        return noop;
      }
      if (state.cols.some((c) => c.generatedFrom === target.name)) return noop;
      return {
        nextState: {
          ...state,
          cols: state.cols.map((c, i) =>
            i === idx ? { ...c, kind: "int" } : c
          ),
        },
        nextRows: rows.map((r) => {
          const v = r[target.name];
          return {
            ...r,
            [target.name]: typeof v === "bigint" ? Number(v) : (v ?? null),
          };
        }),
        changed: true,
        expectRefusal: false,
        tag: "widenAndNarrow",
      };
    }
    case "toggleNullable": {
      if (state.cols.length === 0) return noop;
      const idx = action.index % state.cols.length;
      const target = state.cols[idx]!;
      if (target.generatedFrom) return noop;
      const nextNullable = !target.nullable;
      const nextState: TableState = {
        ...state,
        cols: state.cols.map((c, i) =>
          i === idx ? { ...c, nullable: nextNullable } : c
        ),
      };
      if (!nextNullable && rows.some((r) => r[target.name] === null)) {
        return {
          nextState,
          nextRows: rows,
          changed: true,
          expectRefusal: true,
          refusalReason: "null-in-not-null",
          tag: "nullableToRequiredRefusedOnNull",
        };
      }
      return {
        nextState,
        nextRows: rows,
        changed: true,
        expectRefusal: false,
        tag: nextNullable ? undefined : "nullableToRequiredAllowed",
      };
    }
    case "changeDefault": {
      if (state.cols.length === 0) return noop;
      const idx = action.index % state.cols.length;
      const target = state.cols[idx]!;
      if (target.generatedFrom) return noop;
      return {
        nextState: {
          ...state,
          cols: state.cols.map((c, i) =>
            i === idx ? { ...c, altDefault: !c.altDefault } : c
          ),
        },
        nextRows: rows,
        changed: true,
        expectRefusal: false,
        tag: "defaultChanged",
      };
    }
    case "toggleIndex": {
      if (state.cols.length === 0) return noop;
      const idx = action.index % state.cols.length;
      return {
        nextState: {
          ...state,
          cols: state.cols.map((c, i) =>
            i === idx ? { ...c, indexed: !c.indexed } : c
          ),
        },
        nextRows: rows,
        changed: true,
        expectRefusal: false,
      };
    }
    case "toggleUnique": {
      if (state.cols.length === 0) return noop;
      const idx = action.index % state.cols.length;
      const target = state.cols[idx]!;
      if (target.generatedFrom || target.kind === "boolean") return noop;
      const nextUnique = !target.unique;
      const nextState: TableState = {
        ...state,
        cols: state.cols.map((c, i) =>
          i === idx ? { ...c, unique: nextUnique } : c
        ),
      };
      if (nextUnique && hasDuplicateNonNull(rows, target.name)) {
        return {
          nextState,
          nextRows: rows,
          changed: true,
          expectRefusal: true,
          refusalReason: "duplicate-in-unique",
          tag: "uniqueRefusedOnDuplicate",
        };
      }
      return {
        nextState,
        nextRows: rows,
        changed: true,
        expectRefusal: false,
      };
    }
    case "addGenerated": {
      if (names.has(action.name) || state.cols.length >= 6) return noop;
      const numericCols = state.cols.filter(
        (c) => (c.kind === "int" || c.kind === "bigInt") && !c.generatedFrom
      );
      if (numericCols.length === 0) return noop;
      const src = numericCols[action.sourceIndex % numericCols.length]!;
      const genCol: ColSpec = {
        name: action.name,
        kind: "bigInt",
        nullable: true,
        indexed: true,
        unique: false,
        altDefault: false,
        generatedFrom: src.name,
      };
      return {
        nextState: { ...state, cols: [...state.cols, genCol] },
        nextRows: rows.map((r) => {
          const srcVal = r[src.name];
          const computed =
            srcVal === null || srcVal === undefined
              ? null
              : BigInt(srcVal as number | bigint) * 2n;
          return { ...r, [genCol.name]: computed };
        }),
        changed: true,
        expectRefusal: false,
      };
    }
    case "renameTable": {
      if (action.to === state.tableName) return noop;
      return {
        nextState: { ...state, tableName: action.to },
        nextRows: rows,
        changed: true,
        expectRefusal: false,
        tag: "tableRename",
      };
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
    const base = s.boolean().default(col.altDefault);
    return col.nullable ? base.nullable() : base;
  }
  if (col.kind === "int") {
    const base = s.int().default(col.altDefault ? 5 : 0);
    if (col.nullable && col.unique) return base.nullable().unique();
    if (col.nullable) return base.nullable();
    if (col.unique) return base.unique();
    return base;
  }
  if (col.kind === "bigInt") {
    const base = s.bigInt().default(col.altDefault ? 5n : 0n);
    if (col.nullable && col.unique) return base.nullable().unique();
    if (col.nullable) return base.nullable();
    if (col.unique) return base.unique();
    return base;
  }
  const base = s.string().default(col.altDefault ? "y" : "x");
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

interface ExpectedStep {
  readonly step: number;
  readonly expectRefusal: boolean;
  readonly expectedRows: readonly Record<
    string,
    string | number | boolean | null
  >[];
}

interface ModelPlan {
  readonly steps: readonly ExpectedStep[];
  readonly effectiveTransitions: number;
}

function runEvolutionModel(history: MigrationHistory): ModelPlan {
  let state = INITIAL_STATE;
  let rows = INITIAL_ROWS;
  let effectiveTransitions = 0;
  const steps: ExpectedStep[] = [];

  for (let i = 0; i < history.actions.length; i += 1) {
    const res = applyActionModel(state, rows, history.actions[i]!);
    if (res.changed) effectiveTransitions += 1;
    if (res.expectRefusal) {
      // Refused migration leaves live DB state and rows unchanged.
      steps.push({
        step: i,
        expectRefusal: true,
        expectedRows: serializeRows(rows, state),
      });
    } else {
      state = res.nextState;
      rows = res.nextRows;
      steps.push({
        step: i,
        expectRefusal: false,
        expectedRows: serializeRows(rows, state),
      });
    }
  }
  return { steps, effectiveTransitions };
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
    kind: fc.constant("narrowBigInt" as const),
    index: fc.integer({ min: 0, max: 5 }),
  }),
  fc.record({
    kind: fc.constant("toggleNullable" as const),
    index: fc.integer({ min: 0, max: 5 }),
  }),
  fc.record({
    kind: fc.constant("changeDefault" as const),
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
  actions: fc.array(actionArb, { minLength: 2, maxLength: 8 }),
});

interface ObservedStepOutcome {
  readonly step: number;
  readonly ok: boolean;
  readonly refused: boolean;
  readonly error?: string;
  readonly driftOps: number;
  readonly rows: readonly Record<string, string | number | boolean | null>[];
}

interface EvolutionObservation {
  readonly outcomes: readonly ObservedStepOutcome[];
  readonly effectiveTransitions: number;
  readonly evolvedIntrospection: unknown;
  readonly freshIntrospection: unknown;
}

const resolveRename = (change: {
  type: string;
  rename?: () => unknown;
  proceed?: () => unknown;
}) => (change.type === "ambiguous" ? change.rename!() : change.proceed!());

oracleProperty<MigrationHistory, ModelPlan>({
  id: "viborm.migrations.stateful-convergence",
  law: {
    statement:
      "Every generated sequence of schema evolutions over seeded rows pushes cleanly on PGlite and SQLite3 (or refuses cleanly when violating NOT NULL / UNIQUE over existing data), preserves every surviving row value in exact agreement with an independent JS table model, leaves 0 post-push drift ops, and converges to the exact normalized raw introspection of a fresh-DB push.",
    authority:
      "src/migrations/AGENTS.md — 30-second summary (push plans, executes, proves destination) & push-fingerprint.ts",
    limits:
      "Single-table evolutions over 3 seeded rows on PGlite and SQLite3. Out-of-scope differ/utils/resolver branches covered by dedicated unit/provider lanes: views (sameAutoViewObjects/keptViews), enum value removals (parseValueMapping/removeValues), partial-index WHERE normalization, explicit constraint-name mismatch refusal, lenientResolver/CLI formatting, and MySQL/SurrealDB/Snowflake/Neki checkpoints.",
  },
  timeout: 300_000,
  owns: [
    "src/migrations/utils.ts",
    "src/migrations/differ.ts",
    "src/migrations/resolver.ts",
  ],
  histories: {
    arbitrary: historyArb,
    runs: 30,
    fixedSeeds: [20_261_208],
    states: [
      "pglite",
      "sqlite3",
      "renamePreservesData",
      "widenAndNarrow",
      "generatedWiden",
      "tableRename",
      "defaultChanged",
      "nullableToRequiredAllowed",
      "nullableToRequiredRefusedOnNull",
      "uniqueRefusedOnDuplicate",
      "multiStepEffective",
    ],
    constructed: [
      {
        name: "pglite-rename-widen-narrow-default-generated-table-rename",
        enters: [
          "pglite",
          "renamePreservesData",
          "widenAndNarrow",
          "generatedWiden",
          "defaultChanged",
          "tableRename",
          "multiStepEffective",
        ],
        build: () => ({
          dialect: "pglite",
          actions: [
            { kind: "addGenerated", name: "g1", sourceIndex: 0 },
            { kind: "widenInt", index: 0 },
            { kind: "changeDefault", index: 0 },
            { kind: "dropCol", index: 3 },
            { kind: "narrowBigInt", index: 0 },
            { kind: "renameCol", index: 0, to: "score" },
            { kind: "renameTable", to: "record_a" },
          ],
        }),
      },
      {
        name: "sqlite-refusals-and-nullable-roundtrip",
        enters: [
          "sqlite3",
          "nullableToRequiredRefusedOnNull",
          "uniqueRefusedOnDuplicate",
          "nullableToRequiredAllowed",
          "renamePreservesData",
        ],
        build: () => ({
          dialect: "sqlite3",
          actions: [
            // `b` (index 1) has NULL on row 2 -> MUST refuse!
            { kind: "toggleNullable", index: 1 },
            // `dup` (index 2) has duplicate 7 on rows 1 & 2 -> MUST refuse!
            { kind: "toggleUnique", index: 2 },
            // `a` (index 0) has no NULLs: required -> nullable -> required succeeds!
            { kind: "toggleNullable", index: 0 },
            { kind: "toggleNullable", index: 0 },
            // Rename `a` -> `v` must preserve 10, 20, 30 across SQLite rebuild!
            { kind: "renameCol", index: 0, to: "v" },
          ],
        }),
      },
      {
        name: "pglite-refusals-on-null-and-duplicate",
        enters: [
          "pglite",
          "nullableToRequiredRefusedOnNull",
          "uniqueRefusedOnDuplicate",
        ],
        build: () => ({
          dialect: "pglite",
          actions: [
            { kind: "toggleNullable", index: 1 },
            { kind: "toggleUnique", index: 2 },
            { kind: "toggleUnique", index: 0 },
          ],
        }),
      },
    ],
    fixed: [
      {
        name: "generated-column-then-widen-source-int",
        history: {
          dialect: "pglite",
          actions: [
            { kind: "addGenerated", name: "g1", sourceIndex: 0 },
            { kind: "widenInt", index: 0 },
            { kind: "toggleIndex", index: 3 },
          ],
        },
      },
      {
        name: "sqlite-rename-preserves-seeded-rows",
        history: {
          dialect: "sqlite3",
          actions: [
            { kind: "renameCol", index: 0, to: "c1" },
            { kind: "renameTable", to: "record_b" },
          ],
        },
      },
    ],
  },
  model: (history) => runEvolutionModel(history),
  driver: async (history, observe) => {
    observe("reach", history.dialect);
    try {
      const obs = await withDialectDb(history.dialect, async (driver) => {
        let state = INITIAL_STATE;
        let modelRows = INITIAL_ROWS;
        let effectiveTransitions = 0;

        const initClient = createClient({ schema: buildSchema(state), driver });
        await push(initClient);

        // Seed 3 representative rows (including a NULL in `b` and duplicate in `dup`).
        for (const row of INITIAL_ROWS) {
          await (
            initClient as unknown as Record<
              string,
              { create: (arg: { data: RowMap }) => Promise<unknown> }
            >
          )[state.tableName]!.create({ data: row });
        }

        const readLiveRows = async (currentState: TableState) => {
          const reader = createClient({
            schema: buildSchema(currentState),
            driver,
          });
          const rawRows = (await (
            reader as unknown as Record<
              string,
              {
                findMany: (arg: {
                  orderBy: { id: "asc" };
                }) => Promise<RowMap[]>;
              }
            >
          )[currentState.tableName]!.findMany({
            orderBy: { id: "asc" },
          })) as RowMap[];
          return serializeRows(rawRows, currentState);
        };

        const outcomes: ObservedStepOutcome[] = [];

        for (let i = 0; i < history.actions.length; i += 1) {
          const action = history.actions[i]!;
          const transition = applyActionModel(state, modelRows, action);
          if (transition.changed) effectiveTransitions += 1;
          if (transition.tag) observe("reach", transition.tag);

          const candidateState = transition.nextState;
          const client = createClient({
            schema: buildSchema(candidateState),
            driver,
          });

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
            state = candidateState;
            modelRows = transition.nextRows;
            const liveRows = await readLiveRows(state);
            outcomes.push({
              step: i,
              ok: true,
              refused: false,
              driftOps: after.operations.length,
              rows: liveRows,
            });
          } catch (error) {
            // If push refused, DB must still match previous `state` & rows.
            const liveRows = await readLiveRows(state);
            outcomes.push({
              step: i,
              ok: false,
              refused: true,
              error:
                error instanceof Error
                  ? `${error.name}: ${error.message}`
                  : String(error),
              driftOps: 0,
              rows: liveRows,
            });
            if (!transition.expectRefusal) {
              break;
            }
          }
        }

        if (effectiveTransitions >= 5) observe("reach", "multiStepEffective");

        // Independent ORC-011 convergence check: raw introspection of evolved
        // DB vs fresh-DB push of the exact same final schema.
        const finalEvolvedClient = createClient({
          schema: buildSchema(state),
          driver,
        });
        const evolvedIntrospection = normalizeIntrospectedSnapshot(
          await introspect(finalEvolvedClient)
        );
        const freshIntrospection = await withDialectDb(
          history.dialect,
          async (freshDriver) => {
            const freshClient = createClient({
              schema: buildSchema(state),
              driver: freshDriver,
            });
            await push(freshClient);
            return normalizeIntrospectedSnapshot(await introspect(freshClient));
          }
        );

        return {
          outcomes,
          effectiveTransitions,
          evolvedIntrospection,
          freshIntrospection,
        } satisfies EvolutionObservation;
      });
      observe("evolution", obs);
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
    const err = observations.find((o) => o.checkpoint === "error")?.value;
    if (err !== undefined) {
      return violation(
        "error",
        `unexpected migration harness error: ${String(err)}`,
        "push succeeds"
      );
    }
    const obs = observations.find((o) => o.checkpoint === "evolution")?.value as
      | EvolutionObservation
      | undefined;
    if (!obs) {
      return violation(
        "evolution",
        "no migration observation recorded",
        "push succeeds"
      );
    }
    const lenDiff = differs(
      "evolution",
      "all steps executed",
      obs.outcomes.length,
      expected.steps.length,
      "fewer steps completed than planned"
    );
    if (lenDiff) return lenDiff;

    for (let i = 0; i < expected.steps.length; i += 1) {
      const got = obs.outcomes[i]!;
      const exp = expected.steps[i]!;
      if (exp.expectRefusal) {
        if (!got.refused) {
          return violation(
            "evolution",
            `step ${i} succeeded when data constraint violation should have refused`,
            "invalid data migration refuses"
          );
        }
      } else {
        if (!got.ok) {
          return violation(
            "evolution",
            `step ${i} failed during push: ${got.error}`,
            "push succeeds",
            { actual: got, expected: { step: i, ok: true, driftOps: 0 } }
          );
        }
        if (got.driftOps !== 0) {
          return violation(
            "evolution",
            `step ${i} left ${got.driftOps} drift operation(s) immediately after push`,
            "zero post-push drift",
            { actual: got.driftOps, expected: 0 }
          );
        }
      }
      const rowDiff = differs(
        "evolution",
        "surviving rows match reference model",
        got.rows,
        exp.expectedRows,
        `step ${i} surviving rows diverged from independent reference model`
      );
      if (rowDiff) return rowDiff;
    }

    const introDiff = differs(
      "evolution",
      "evolved DB matches fresh-DB push introspection",
      obs.evolvedIntrospection,
      obs.freshIntrospection,
      "evolved DB raw introspection diverged from fresh-DB push of the same final schema"
    );
    if (introDiff) return introDiff;

    return (
      differs(
        "evolution",
        "effective transition count matches model",
        obs.effectiveTransitions,
        expected.effectiveTransitions
      ) ?? pass
    );
  },
  calibrations: [
    {
      name: "rejects nonzero post-push drift",
      law: "zero post-push drift",
      history: { fixed: "generated-column-then-widen-source-int" },
      corrupt: (trace) => {
        const entry = trace.find((o) => o.checkpoint === "evolution");
        if (!entry) return undefined;
        const val = entry.value as EvolutionObservation;
        const outcomes = [...val.outcomes];
        outcomes[0] = { ...outcomes[0]!, driftOps: 1 };
        return trace.map((o) =>
          o === entry ? { ...o, value: { ...val, outcomes } } : o
        );
      },
    },
    {
      name: "rejects data loss when column rename resets values to default",
      law: "surviving rows match reference model",
      history: { fixed: "sqlite-rename-preserves-seeded-rows" },
      corrupt: (trace) => {
        const entry = trace.find((o) => o.checkpoint === "evolution");
        if (!entry) return undefined;
        const val = entry.value as EvolutionObservation;
        const outcomes = [...val.outcomes];
        const first = outcomes[0]!;
        outcomes[0] = {
          ...first,
          rows: first.rows.map((r) => ({ ...r, c1: 0 })),
        };
        return trace.map((o) =>
          o === entry ? { ...o, value: { ...val, outcomes } } : o
        );
      },
    },
    {
      name: "rejects evolved vs fresh-DB introspection mismatch (ORC-011)",
      law: "evolved DB matches fresh-DB push introspection",
      history: { fixed: "sqlite-rename-preserves-seeded-rows" },
      corrupt: (trace) => {
        const entry = trace.find((o) => o.checkpoint === "evolution");
        if (!entry) return undefined;
        const val = entry.value as EvolutionObservation;
        return trace.map((o) =>
          o === entry
            ? {
                ...o,
                value: {
                  ...val,
                  evolvedIntrospection: { tables: [] },
                },
              }
            : o
        );
      },
    },
    {
      name: "rejects silent acceptance of unique constraint over duplicate rows",
      law: "invalid data migration refuses",
      history: { constructed: "sqlite-refusals-and-nullable-roundtrip" },
      corrupt: (trace) => {
        const entry = trace.find((o) => o.checkpoint === "evolution");
        if (!entry) return undefined;
        const val = entry.value as EvolutionObservation;
        const outcomes = [...val.outcomes];
        // Step 1 in sqlite-refusals-and-nullable-roundtrip is toggleUnique on `dup`.
        outcomes[1] = { ...outcomes[1]!, ok: true, refused: false };
        return trace.map((o) =>
          o === entry ? { ...o, value: { ...val, outcomes } } : o
        );
      },
    },
  ],
});

// =============================================================================
// 2. Multi-Table FK, Destructive Consent, Resolver & Artifact Lifecycle Oracle
// =============================================================================

type LifecycleCase =
  | "sqlite-decimal-destructive-reasons"
  | "sqlite-orphaned-auto-view"
  | "pglite-consent-refuses-unapproved-drop"
  | "sqlite-consent-refuses-unapproved-drop"
  | "pglite-resolver-drop-vs-rename"
  | "sqlite-resolver-drop-vs-rename"
  | "pglite-multi-table-fk-composite-and-cascade"
  | "sqlite-multi-table-fk-composite-and-cascade"
  | "pglite-generate-apply-matches-push"
  | "sqlite-generate-apply-matches-push"
  | "pglite-resolver-reject-refuses-ambiguous-and-destructive"
  | "sqlite-resolver-reject-refuses-ambiguous-and-destructive"
  | "pglite-drop-table-and-rename-reclaim-name"
  | "sqlite-drop-table-and-rename-reclaim-name"
  | "pglite-primary-key-column-change"
  | "sqlite-primary-key-column-change";

const LIFECYCLE_CASES: readonly LifecycleCase[] = [
  "sqlite-decimal-destructive-reasons",
  "sqlite-orphaned-auto-view",
  "pglite-consent-refuses-unapproved-drop",
  "sqlite-consent-refuses-unapproved-drop",
  "pglite-resolver-drop-vs-rename",
  "sqlite-resolver-drop-vs-rename",
  "pglite-multi-table-fk-composite-and-cascade",
  "sqlite-multi-table-fk-composite-and-cascade",
  "pglite-generate-apply-matches-push",
  "sqlite-generate-apply-matches-push",
  "pglite-resolver-reject-refuses-ambiguous-and-destructive",
  "sqlite-resolver-reject-refuses-ambiguous-and-destructive",
  "pglite-drop-table-and-rename-reclaim-name",
  "sqlite-drop-table-and-rename-reclaim-name",
  "pglite-primary-key-column-change",
  "sqlite-primary-key-column-change",
];

interface LifecycleExpected {
  readonly ok: boolean;
  readonly detail: unknown;
}

function expectedLifecycle(c: LifecycleCase): LifecycleExpected {
  if (c === "sqlite-decimal-destructive-reasons") {
    return {
      ok: true,
      detail: [
        { column: "price", required: true, narrowing: false },
        { column: "price", required: false, narrowing: true },
      ],
    };
  }
  if (c === "sqlite-orphaned-auto-view") {
    return {
      ok: true,
      detail: {
        leftovers: ["report"],
        repaired: "applied",
        ids: [1, 2],
        driftOps: 0,
      },
    };
  }
  if (c.endsWith("consent-refuses-unapproved-drop")) {
    return { ok: true, detail: { refused: true, survivingValues: [10, 20] } };
  }
  if (c.endsWith("resolver-drop-vs-rename")) {
    return {
      ok: true,
      detail: { renamedValues: [10, 20], droppedAndAddedValues: [0, 0] },
    };
  }
  if (c.endsWith("multi-table-fk-composite-and-cascade")) {
    return {
      ok: true,
      detail: {
        duplicateCompositeRefused: true,
        remainingChildrenAfterParentDelete: 0,
        matchesFreshIntrospection: true,
      },
    };
  }
  if (c.endsWith("resolver-reject-refuses-ambiguous-and-destructive")) {
    return {
      ok: true,
      detail: {
        ambiguousRejected: true,
        destructiveRejected: true,
        sawDroppedColumnName: "secret",
      },
    };
  }
  if (c.endsWith("drop-table-and-rename-reclaim-name")) {
    return {
      ok: true,
      detail: {
        survivingValues: [42],
        driftOps: 0,
        matchesFreshIntrospection: true,
      },
    };
  }
  if (c.endsWith("primary-key-column-change")) {
    return {
      ok: true,
      detail: {
        driftOps: 0,
        matchesFreshIntrospection: true,
      },
    };
  }
  return {
    ok: true,
    detail: {
      applyOutcome: "applied",
      matchesFreshPushIntrospection: true,
    },
  };
}

oracleProperty<LifecycleCase, LifecycleExpected>({
  id: "viborm.migrations.fk-consent-and-lifecycle",
  law: {
    statement:
      "Unapproved destructive push refuses without mutating data, resolver rename vs drop produces distinct data outcomes, multi-table FK + composite-unique schemas enforce cascade and match fresh-DB introspection, and generateV1 -> applyV1 converges to the exact pushV1 introspection on PGlite and SQLite3. The next SQLite push repairs a single orphaned auto view, restoring old rows and maintaining new ones.",
    authority:
      "src/migrations/AGENTS.md — Domain model, push consent, generateV1/applyV1 estate execution. docs/content/docs/schema/views.mdx — Kept current by triggers.",
    limits:
      "PGlite and SQLite3 with MemoryEstateStorage. Orphan recovery exercises SQLite3 after both the table and body view are dropped, leaving the source triggers in place.",
  },
  timeout: 300_000,
  owns: [
    "src/migrations/view.ts",
    "src/migrations/resolver.ts",
    "src/migrations/differ.ts",
    "src/migrations/utils.ts",
  ],
  histories: {
    enumerated: LIFECYCLE_CASES,
    states: [
      "decimalDestructiveReasons",
      "orphanedAutoViewRepaired",
      "consentRefusal",
      "resolverRenameVsDrop",
      "resolverRejectGuard",
      "multiTableFkCascade",
      "tableReclaimAndPkChange",
      "generateApplyMatchesPush",
    ],
  },
  label: (c) => c,
  model: (c) => expectedLifecycle(c),
  driver: async (kind, observe) => {
    const dialect = kind.startsWith("pglite-") ? "pglite" : "sqlite3";
    try {
      if (kind === "sqlite-decimal-destructive-reasons") {
        const detail = await withDialectDb(dialect, async (driver) => {
          const price = s.decimal({ precision: 8, scale: 2 });
          const narrower = s.decimal({ precision: 6, scale: 2 });
          const open = (
            field:
              | typeof price
              | ReturnType<typeof price.nullable>
              | ReturnType<typeof narrower.nullable>
          ) =>
            createClient({
              schema: { item: s.model({ id: s.int().id(), price: field }) },
              driver,
            });
          await push(open(price.nullable()));
          const reasons: {
            column: string | undefined;
            required: boolean;
            narrowing: boolean;
          }[] = [];
          // Both previews start from the same nullable DECIMAL(8,2).
          for (const field of [price, narrower.nullable()]) {
            await push(open(field), {
              dryRun: true,
              resolve: (change) => {
                if (change.type !== "destructive") return change.reject();
                reasons.push({
                  column: change.column,
                  required: change.description
                    .toUpperCase()
                    .includes("NOT NULL"),
                  narrowing: change.description
                    .toLowerCase()
                    .includes("narrow"),
                });
                return change.proceed();
              },
            });
          }
          return reasons;
        });
        observe("result", { ok: true, detail });
        return;
      }
      if (kind === "sqlite-orphaned-auto-view") {
        const detail = await withDialectDb(dialect, async (driver) => {
          const item = s.model({ id: s.int().id() });
          const report = s
            .view(() => item, { select: { id: true } })
            .materialized({ refresh: "auto" });
          const client = createClient({ schema: { item, report }, driver });
          await push(client);
          await client.item.create({ data: { id: 1 } });
          await client.$executeRawUnsafe('DROP TABLE "report"');
          await client.$executeRawUnsafe('DROP VIEW "report_viborm_body"');
          // Several orphan triggers still denote just one view.
          const snapshot = await introspect(client);
          const leftovers = snapshot.views?.map((view) => view.name);
          const preview = await push(client, { dryRun: true });
          const repaired = await push(client, { consent: preview.consent });
          await client.item.create({ data: { id: 2 } });
          const rows = await client.report.findMany({ orderBy: { id: "asc" } });
          const after = await push(client, { dryRun: true });
          return {
            leftovers,
            repaired: repaired.outcome,
            ids: rows.map((row) => row.id),
            driftOps: after.operations.length,
          };
        });
        observe("result", { ok: true, detail });
        return;
      }
      if (kind.endsWith("consent-refuses-unapproved-drop")) {
        const detail = await withDialectDb(dialect, async (driver) => {
          const v1 = {
            box: s.model({ id: s.int().id(), keep: s.int(), secret: s.int() }),
          };
          const v2 = {
            box: s.model({ id: s.int().id(), keep: s.int() }),
          };
          const c1 = createClient({ schema: v1, driver });
          await push(c1);
          await c1.box.create({ data: { id: 1, keep: 10, secret: 100 } });
          await c1.box.create({ data: { id: 2, keep: 20, secret: 200 } });

          const c2 = createClient({ schema: v2, driver });
          let refused = false;
          try {
            // Deliberately omit consent on destructive column drop.
            await push(c2);
          } catch (error) {
            if (
              !(
                error instanceof MigrationError &&
                error.code === VibORMErrorCode.MIGRATION_CONSENT_REQUIRED
              )
            )
              throw error;
            refused = true;
          }
          const rows = await c1.box.findMany({ orderBy: { id: "asc" } });
          return {
            refused,
            survivingValues: rows.map((r) => r.keep),
          };
        });
        observe("result", { ok: true, detail });
        return;
      }

      if (kind.endsWith("resolver-drop-vs-rename")) {
        const v1 = {
          box: s.model({ id: s.int().id(), oldVal: s.int().default(0) }),
        };
        const v2 = {
          box: s.model({ id: s.int().id(), newVal: s.int().default(0) }),
        };
        const renamedValues = await withDialectDb(dialect, async (driver) => {
          const c1 = createClient({ schema: v1, driver });
          await push(c1);
          await c1.box.create({ data: { id: 1, oldVal: 10 } });
          await c1.box.create({ data: { id: 2, oldVal: 20 } });
          const c2 = createClient({ schema: v2, driver });
          const preview = await push(c2, {
            dryRun: true,
            resolve: resolveRename as never,
          });
          await push(c2, {
            resolve: resolveRename as never,
            ...(preview.consent ? { consent: preview.consent } : {}),
          });
          const rows = await c2.box.findMany({ orderBy: { id: "asc" } });
          return rows.map((r) => r.newVal);
        });

        const droppedAndAddedValues = await withDialectDb(
          dialect,
          async (driver) => {
            const c1 = createClient({ schema: v1, driver });
            await push(c1);
            await c1.box.create({ data: { id: 1, oldVal: 10 } });
            await c1.box.create({ data: { id: 2, oldVal: 20 } });
            const c2 = createClient({ schema: v2, driver });
            const resolveDropAdd = (change: {
              type: string;
              addAndDrop?: () => unknown;
              proceed?: () => unknown;
            }) =>
              change.type === "ambiguous"
                ? change.addAndDrop!()
                : change.proceed!();
            const preview = await push(c2, {
              dryRun: true,
              resolve: resolveDropAdd as never,
            });
            await push(c2, {
              resolve: resolveDropAdd as never,
              ...(preview.consent ? { consent: preview.consent } : {}),
            });
            const rows = await c2.box.findMany({ orderBy: { id: "asc" } });
            return rows.map((r) => r.newVal);
          }
        );

        observe("result", {
          ok: true,
          detail: { renamedValues, droppedAndAddedValues },
        });
        return;
      }

      if (kind.endsWith("multi-table-fk-composite-and-cascade")) {
        const makeSchemas = () => {
          const orgV1 = s.model({
            id: s.string().id(),
            slug: s.string().unique(),
            members: s.toMany(() => memberV1),
          });
          const memberV1 = s
            .model({
              id: s.string().id(),
              orgId: s.string(),
              email: s.string(),
              org: s
                .toOne(() => orgV1)
                .fields("orgId")
                .references("id")
                .onDelete("cascade"),
            })
            .unique(["orgId", "email"]);

          const orgV2 = s.model({
            id: s.string().id(),
            slug: s.string().unique(),
            tier: s.int().default(1),
            members: s.toMany(() => memberV2),
          });
          const memberV2 = s
            .model({
              id: s.string().id(),
              orgId: s.string(),
              email: s.string(),
              role: s.string().default("member"),
              org: s
                .toOne(() => orgV2)
                .fields("orgId")
                .references("id")
                .onDelete("cascade"),
            })
            .unique(["orgId", "email"])
            .index(["orgId", "role"]);

          return {
            v1: { org: orgV1, member: memberV1 },
            v2: { org: orgV2, member: memberV2 },
          };
        };

        const detail = await withDialectDb(dialect, async (driver) => {
          const { v1, v2 } = makeSchemas();
          const c1 = createClient({ schema: v1, driver });
          await push(c1);
          await c1.org.create({ data: { id: "o1", slug: "acme" } });
          await c1.member.create({
            data: { id: "m1", orgId: "o1", email: "a@acme.test" },
          });

          const c2 = createClient({ schema: v2, driver });
          await push(c2);

          let duplicateCompositeRefused = false;
          try {
            await c2.member.create({
              data: {
                id: "m2",
                orgId: "o1",
                email: "a@acme.test",
                role: "admin",
              },
            });
          } catch (error) {
            if (!(error instanceof UniqueConstraintError)) throw error;
            duplicateCompositeRefused = true;
          }

          await c2.org.delete({ where: { id: "o1" } });
          const remaining = await c2.member.findMany();

          const evolved = normalizeIntrospectedSnapshot(await introspect(c2));
          const fresh = await withDialectDb(dialect, async (freshDriver) => {
            const fc2 = createClient({ schema: v2, driver: freshDriver });
            await push(fc2);
            return normalizeIntrospectedSnapshot(await introspect(fc2));
          });

          return {
            duplicateCompositeRefused,
            remainingChildrenAfterParentDelete: remaining.length,
            matchesFreshIntrospection:
              JSON.stringify(evolved) === JSON.stringify(fresh),
          };
        });
        observe("result", { ok: true, detail });
        return;
      }

      if (kind.endsWith("resolver-reject-refuses-ambiguous-and-destructive")) {
        const detail = await withDialectDb(dialect, async (driver) => {
          const v1 = {
            box: s.model({ id: s.int().id(), keep: s.int(), secret: s.int() }),
          };
          const vRename = {
            box: s.model({ id: s.int().id(), kept: s.int(), secret: s.int() }),
          };
          const vDrop = {
            box: s.model({ id: s.int().id(), keep: s.int() }),
          };
          const c1 = createClient({ schema: v1, driver });
          await push(c1);
          await c1.box.create({ data: { id: 1, keep: 10, secret: 99 } });

          let ambiguousRejected = false;
          try {
            await push(createClient({ schema: vRename, driver }), {
              resolve: ((change: { reject: () => unknown }) =>
                change.reject()) as never,
            });
          } catch (error) {
            if (
              !(
                error instanceof MigrationError &&
                error.code === VibORMErrorCode.MIGRATION_DESTRUCTIVE_REJECTED
              )
            )
              throw error;
            ambiguousRejected = true;
          }

          let destructiveRejected = false;
          let sawDroppedColumnName: string | undefined;
          try {
            await push(createClient({ schema: vDrop, driver }), {
              resolve: ((change: {
                type: string;
                column?: string;
                reject: () => unknown;
              }) => {
                if (change.type === "destructive") {
                  sawDroppedColumnName = change.column;
                }
                return change.reject();
              }) as never,
            });
          } catch (error) {
            if (
              !(
                error instanceof MigrationError &&
                error.code === VibORMErrorCode.MIGRATION_DESTRUCTIVE_REJECTED
              )
            )
              throw error;
            destructiveRejected = true;
          }

          return {
            ambiguousRejected,
            destructiveRejected,
            sawDroppedColumnName,
          };
        });
        observe("result", { ok: true, detail });
        return;
      }

      if (kind.endsWith("drop-table-and-rename-reclaim-name")) {
        const detail = await withDialectDb(dialect, async (driver) => {
          const v1 = {
            legacy: s
              .model({ id: s.int().id(), oldCol: s.int() })
              .index(["oldCol"]),
            active: s.model({ id: s.int().id(), val: s.int() }).index(["val"]),
          };
          const v2 = {
            archived: s
              .model({ id: s.int().id(), val: s.int() })
              .index(["val"]),
          };
          const c1 = createClient({ schema: v1, driver });
          await push(c1);
          await c1.legacy.create({ data: { id: 1, oldCol: 1 } });
          await c1.active.create({ data: { id: 1, val: 42 } });

          const c2 = createClient({ schema: v2, driver });
          const preview = await push(c2, {
            dryRun: true,
            resolve: resolveRename as never,
          });
          await push(c2, {
            resolve: resolveRename as never,
            ...(preview.consent ? { consent: preview.consent } : {}),
          });
          const after = await push(c2, {
            dryRun: true,
            resolve: resolveRename as never,
          });
          const rows = await c2.archived.findMany({ orderBy: { id: "asc" } });
          const evolved = normalizeIntrospectedSnapshot(await introspect(c2));
          const fresh = await withDialectDb(dialect, async (freshDriver) => {
            const fc2 = createClient({ schema: v2, driver: freshDriver });
            await push(fc2);
            return normalizeIntrospectedSnapshot(await introspect(fc2));
          });
          return {
            survivingValues: rows.map((r) => r.val),
            driftOps: after.operations.length,
            matchesFreshIntrospection:
              JSON.stringify(evolved) === JSON.stringify(fresh),
          };
        });
        observe("result", { ok: true, detail });
        return;
      }

      if (kind.endsWith("primary-key-column-change")) {
        const detail = await withDialectDb(dialect, async (driver) => {
          const v1 = {
            kv: s.model({
              id: s.string().id(),
              ns: s.string(),
              k: s.string(),
            }),
          };
          const v2 = {
            kv: s
              .model({
                ns: s.string(),
                k: s.string(),
              })
              .id(["ns", "k"]),
          };
          const c1 = createClient({ schema: v1, driver });
          await push(c1);
          await c1.kv.create({ data: { id: "1", ns: "a", k: "x" } });
          const c2 = createClient({ schema: v2, driver });
          const preview = await push(c2, {
            dryRun: true,
            resolve: resolveRename as never,
          });
          await push(c2, {
            resolve: resolveRename as never,
            ...(preview.consent ? { consent: preview.consent } : {}),
          });
          const after = await push(c2, {
            dryRun: true,
            resolve: resolveRename as never,
          });
          const evolved = normalizeIntrospectedSnapshot(await introspect(c2));
          const fresh = await withDialectDb(dialect, async (freshDriver) => {
            const fc2 = createClient({ schema: v2, driver: freshDriver });
            await push(fc2);
            return normalizeIntrospectedSnapshot(await introspect(fc2));
          });
          return {
            driftOps: after.operations.length,
            matchesFreshIntrospection:
              JSON.stringify(evolved) === JSON.stringify(fresh),
          };
        });
        observe("result", { ok: true, detail });
        return;
      }

      // generate-apply-matches-push
      const detail = await withDialectDb(dialect, async (driver) => {
        const storage = new MemoryEstateStorage();
        const orgV1 = s.model({
          id: s.string().id(),
          name: s.string(),
          tasks: s.toMany(() => taskV1),
        });
        const taskV1 = s.model({
          id: s.string().id(),
          orgId: s.string(),
          title: s.string(),
          org: s
            .toOne(() => orgV1)
            .fields("orgId")
            .references("id"),
        });

        const orgV2 = s.model({
          id: s.string().id(),
          name: s.string(),
          active: s.boolean().default(true),
          tasks: s.toMany(() => taskV2),
        });
        const taskV2 = s
          .model({
            id: s.string().id(),
            orgId: s.string(),
            headline: s.string(),
            priority: s.int().default(0),
            org: s
              .toOne(() => orgV2)
              .fields("orgId")
              .references("id"),
          })
          .index(["orgId", "priority"]);

        const c1 = createClient({
          schema: { org: orgV1, task: taskV1 },
          driver,
        });
        const c2 = createClient({
          schema: { org: orgV2, task: taskV2 },
          driver,
        });

        await generateV1(c1, storage, { name: "init" });
        await generateV1(c2, storage, {
          name: "evolve",
          resolve: resolveRename as never,
        });

        const applied = await applyV1(c2, storage);
        const appliedIntro = normalizeIntrospectedSnapshot(
          await introspect(c2)
        );
        const pushIntro = await withDialectDb(dialect, async (freshDriver) => {
          const freshClient = createClient({
            schema: { org: orgV2, task: taskV2 },
            driver: freshDriver,
          });
          await push(freshClient);
          return normalizeIntrospectedSnapshot(await introspect(freshClient));
        });

        return {
          applyOutcome: applied.outcome,
          matchesFreshPushIntrospection:
            JSON.stringify(appliedIntro) === JSON.stringify(pushIntro),
        };
      });
      observe("result", { ok: true, detail });
    } catch (error) {
      observe("result", {
        ok: false,
        detail:
          error instanceof Error
            ? `${error.name}: ${error.message}`
            : String(error),
      });
    }
  },
  check: (_kind, observations, expected) => {
    const actual = observations.find((o) => o.checkpoint === "result")?.value;
    return (
      differs(
        "result",
        "migration lifecycle contract holds",
        actual,
        expected,
        "migration lifecycle contract diverged"
      ) ?? pass
    );
  },
  reached: (kind, obs) => {
    const actual = obs.find((o) => o.checkpoint === "result")?.value as
      | LifecycleExpected
      | undefined;
    if (!actual?.ok) return [];
    const hit: string[] = [];
    if (
      kind === "sqlite-decimal-destructive-reasons" &&
      !differs(
        "result",
        "migration lifecycle contract holds",
        actual,
        expectedLifecycle(kind)
      )
    )
      hit.push("decimalDestructiveReasons");
    if (
      kind === "sqlite-orphaned-auto-view" &&
      !differs(
        "result",
        "migration lifecycle contract holds",
        actual,
        expectedLifecycle(kind)
      )
    ) {
      hit.push("orphanedAutoViewRepaired");
    }
    if (kind.endsWith("consent-refuses-unapproved-drop")) {
      hit.push("consentRefusal");
    }
    if (kind.endsWith("resolver-drop-vs-rename")) {
      hit.push("resolverRenameVsDrop");
    }
    if (kind.endsWith("resolver-reject-refuses-ambiguous-and-destructive")) {
      hit.push("resolverRejectGuard");
    }
    if (kind.endsWith("multi-table-fk-composite-and-cascade")) {
      hit.push("multiTableFkCascade");
    }
    if (
      kind.endsWith("drop-table-and-rename-reclaim-name") ||
      kind.endsWith("primary-key-column-change")
    ) {
      hit.push("tableReclaimAndPkChange");
    }
    if (kind.endsWith("generate-apply-matches-push")) {
      hit.push("generateApplyMatchesPush");
    }
    return hit;
  },
  calibrations: [
    {
      name: "rejects missing backfill after orphan repair",
      law: "migration lifecycle contract holds",
      history: { enumerated: "sqlite-orphaned-auto-view" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "result"
            ? {
                ...o,
                value: {
                  ok: true,
                  detail: {
                    leftovers: ["report"],
                    repaired: "applied",
                    ids: [2],
                    driftOps: 0,
                  },
                },
              }
            : o
        ),
    },
    {
      name: "rejects unapproved destructive drop that silently succeeded",
      law: "migration lifecycle contract holds",
      history: { enumerated: "sqlite-consent-refuses-unapproved-drop" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "result"
            ? {
                ...o,
                value: {
                  ok: true,
                  detail: { refused: false, survivingValues: [10, 20] },
                },
              }
            : o
        ),
    },
  ],
});

// =============================================================================
// 3. Reversible Migrations (`applyV1` -> `downV1`) & Crash/Resume Equivalence
// =============================================================================

type ReversibleStepKind =
  | "addNullableNote"
  | "addPriorityDefault"
  | "addIndexScore"
  | "renameTitle";

interface DownAndCrashSpec {
  readonly dialect: "pglite" | "sqlite3";
  readonly steps: readonly ReversibleStepKind[];
  readonly rollbackSteps: 1 | 2;
  readonly crashAtStmt: number;
}

const reversibleStepArb = fc.constantFrom<ReversibleStepKind>(
  "addNullableNote",
  "addPriorityDefault",
  "addIndexScore",
  "renameTitle"
);

const downAndCrashSpecArb: fc.Arbitrary<DownAndCrashSpec> = fc.record({
  dialect: fc.constantFrom<"pglite" | "sqlite3">("pglite", "sqlite3"),
  steps: fc.array(reversibleStepArb, { minLength: 2, maxLength: 4 }),
  rollbackSteps: fc.constantFrom<1 | 2>(1, 2),
  crashAtStmt: fc.integer({ min: 1, max: 6 }),
});

interface EvolutionShape {
  readonly hasNote: boolean;
  readonly hasPriority: boolean;
  readonly hasScoreIndex: boolean;
  readonly titleCol: "title" | "headline";
}

function evolveShape(
  shape: EvolutionShape,
  step: ReversibleStepKind
): EvolutionShape | null {
  switch (step) {
    case "addNullableNote":
      return shape.hasNote ? null : { ...shape, hasNote: true };
    case "addPriorityDefault":
      return shape.hasPriority ? null : { ...shape, hasPriority: true };
    case "addIndexScore":
      return shape.hasScoreIndex ? null : { ...shape, hasScoreIndex: true };
    case "renameTitle":
      return {
        ...shape,
        titleCol: shape.titleCol === "title" ? "headline" : "title",
      };
    default: {
      const _never: never = step;
      return _never;
    }
  }
}

function buildEvolutionSchema(shape: EvolutionShape) {
  const fields: Record<string, unknown> = {
    id: s.string().id(),
    score: s.int(),
    [shape.titleCol]: s.string(),
  };
  if (shape.hasNote) fields.note = s.string().nullable();
  if (shape.hasPriority) fields.priority = s.int().default(5);
  let item = s.model(fields as never).map("mig_rev_item");
  if (shape.hasScoreIndex) {
    item = item.index(["score"] as never);
  }
  return { item };
}

function computeReversibleChain(
  steps: readonly ReversibleStepKind[]
): readonly EvolutionShape[] {
  const chain: EvolutionShape[] = [
    {
      hasNote: false,
      hasPriority: false,
      hasScoreIndex: false,
      titleCol: "title",
    },
  ];
  for (const step of steps) {
    const next = evolveShape(chain.at(-1)!, step);
    if (next !== null) chain.push(next);
  }
  return chain;
}

const MIGRATION_TARGET_DDL_RE = /\bmig_rev_item\b/i;

interface CrashState {
  remaining: number;
  crashed: boolean;
}

class CrashOnceSQLite3Driver extends SQLite3Driver {
  readonly crashState: CrashState;

  constructor(crashAt: number) {
    super();
    this.crashState = { remaining: crashAt, crashed: false };
  }

  protected override async executeRaw<T>(
    client: Parameters<SQLite3Driver["executeRaw"]>[0],
    sqlText: string,
    params?: unknown[]
  ) {
    if (
      !this.crashState.crashed &&
      this.crashState.remaining > 0 &&
      MIGRATION_TARGET_DDL_RE.test(sqlText)
    ) {
      this.crashState.remaining -= 1;
      if (this.crashState.remaining === 0) {
        this.crashState.crashed = true;
        throw new Error("simulated-migration-crash");
      }
    }
    return super.executeRaw<T>(client, sqlText, params);
  }
}

class CrashOncePGliteDriver extends PGliteDriver {
  readonly crashState: CrashState;

  constructor(
    options: ConstructorParameters<typeof PGliteDriver>[0],
    crashAt: number
  ) {
    super(options);
    this.crashState = { remaining: crashAt, crashed: false };
  }

  protected override async executeRaw<T>(
    client: Parameters<PGliteDriver["executeRaw"]>[0],
    sqlText: string,
    params?: unknown[],
    context?: Parameters<PGliteDriver["executeRaw"]>[3]
  ) {
    if (
      !this.crashState.crashed &&
      this.crashState.remaining > 0 &&
      MIGRATION_TARGET_DDL_RE.test(sqlText)
    ) {
      this.crashState.remaining -= 1;
      if (this.crashState.remaining === 0) {
        this.crashState.crashed = true;
        throw new Error("simulated-migration-crash");
      }
    }
    return super.executeRaw<T>(client, sqlText, params, context);
  }
}

interface DownAndCrashOutcome {
  readonly dryRunPreviewNonEmpty: boolean;
  readonly downMatchesTargetSchema: boolean;
  readonly survivingRowsPreserved: boolean;
  readonly reapplyMatchesEndSchema: boolean;
  readonly idempotentReapplyNoop: boolean;
  readonly crashResumeMatchesClean: boolean;
}

oracleProperty<DownAndCrashSpec, DownAndCrashOutcome>({
  id: "viborm.migrations.apply-down-and-crash-resume",
  law: {
    statement:
      "On PGlite and SQLite3, downV1 restores the normalized target schema and preserves the two seeded rows' IDs, scores and titles. Reapplying restores the end schema and the next apply is a no-op. In a separate run, retrying after an injected statement failure yields the same normalized schema as a clean apply.",
    authority:
      "docs/content/docs/migration/migrate.mdx — Apply, Roll Back, Recover an Unfinished Attempt; src/migrations/AGENTS.md — Live control and execution",
    limits:
      "The crash is an injected statement failure on a transactional path. An unfinished ledger attempt requires explicit recovery. Single-table reversible evolutions (`addNullableNote`, `addPriorityDefault`, `addIndexScore`, `renameTitle`) with `MemoryEstateStorage`.",
  },
  owns: ["src/migrations/operators.ts", "src/migrations/apply-v1.ts"],
  histories: {
    fixed: [
      {
        name: "sqlite-apply-down-and-crash-resume",
        history: {
          dialect: "sqlite3",
          steps: ["addNullableNote", "renameTitle", "addIndexScore"],
          rollbackSteps: 2,
          crashAtStmt: 2,
        },
      },
      {
        name: "pglite-apply-down-and-crash-resume",
        history: {
          dialect: "pglite",
          steps: ["addPriorityDefault", "renameTitle", "addNullableNote"],
          rollbackSteps: 2,
          crashAtStmt: 3,
        },
      },
    ],
    arbitrary: downAndCrashSpecArb,
    fixedSeeds: [20_261_210],
    runs: 10,
    bases: 2,
    states: [
      "sqliteRoundtrip",
      "pgliteRoundtrip",
      "multiStepRollback",
      "renameInChain",
      "crashMidApplyResumed",
    ],
    constructed: [
      {
        name: "sqlite-multi-rollback-rename-and-crash",
        enters: [
          "sqliteRoundtrip",
          "multiStepRollback",
          "renameInChain",
          "crashMidApplyResumed",
        ],
        build: () => ({
          dialect: "sqlite3",
          steps: ["addNullableNote", "renameTitle", "addIndexScore"],
          rollbackSteps: 2,
          crashAtStmt: 2,
        }),
      },
      {
        name: "pglite-multi-rollback-rename-and-crash",
        enters: [
          "pgliteRoundtrip",
          "multiStepRollback",
          "renameInChain",
          "crashMidApplyResumed",
        ],
        build: () => ({
          dialect: "pglite",
          steps: ["addPriorityDefault", "renameTitle", "addNullableNote"],
          rollbackSteps: 2,
          crashAtStmt: 2,
        }),
      },
    ],
  },
  model: () => ({
    dryRunPreviewNonEmpty: true,
    downMatchesTargetSchema: true,
    survivingRowsPreserved: true,
    reapplyMatchesEndSchema: true,
    idempotentReapplyNoop: true,
    crashResumeMatchesClean: true,
  }),
  driver: async (spec, observe) => {
    try {
      const chain = computeReversibleChain(spec.steps);
      const storage = new MemoryEstateStorage();
      schemaSeq += 1;
      const pgNs = `mig_rev_${schemaSeq}`;

      const withTargetDb = async <T>(
        fn: (drv: PGliteDriver | SQLite3Driver) => Promise<T>
      ): Promise<T> => {
        if (spec.dialect === "sqlite3") {
          const drv = new SQLite3Driver();
          try {
            return await fn(drv);
          } finally {
            await drv.disconnect();
          }
        }
        await sharedPglite.exec(`DROP SCHEMA IF EXISTS "${pgNs}" CASCADE;`);
        await sharedPglite.exec(`CREATE SCHEMA "${pgNs}";`);
        const drv = new PGliteDriver({ client: sharedPglite, namespace: pgNs });
        try {
          return await fn(drv);
        } finally {
          await drv.disconnect();
          await sharedPglite.exec(`DROP SCHEMA IF EXISTS "${pgNs}" CASCADE;`);
        }
      };

      // Generate migration chain bound to the target dialect & namespace
      await withTargetDb(async (genDriver) => {
        for (let i = 0; i < chain.length; i++) {
          const sc = buildEvolutionSchema(chain[i]!);
          const c = createClient({ schema: sc as never, driver: genDriver });
          await generateV1(c, storage, {
            name: `m${i}`,
            resolve: resolveRename as never,
          });
        }
      });

      const endShape = chain.at(-1)!;
      const endSchema = buildEvolutionSchema(endShape);
      const actualRollback = Math.min(spec.rollbackSteps, chain.length - 1);
      const targetShape = chain.at(-(1 + actualRollback))!;
      const targetSchema = buildEvolutionSchema(targetShape);

      // 1. Fresh reference introspections for targetShape and endShape
      const targetFreshIntro = await withTargetDb(async (drv) => {
        const c = createClient({ schema: targetSchema as never, driver: drv });
        await push(c);
        return normalizeIntrospectedSnapshot(await introspect(c));
      });
      const endFreshIntro = await withTargetDb(async (drv) => {
        const c = createClient({ schema: endSchema as never, driver: drv });
        await push(c);
        return normalizeIntrospectedSnapshot(await introspect(c));
      });

      // 2. Clean run: applyV1 -> seed rows -> downV1(actualRollback) -> check schema & rows -> re-applyV1
      const clean = await withTargetDb(async (drv) => {
        const endClient = createClient({
          schema: endSchema as never,
          driver: drv,
        });
        const preview = await applyV1(endClient, storage, { dryRun: true });
        const dryRunPreviewNonEmpty =
          preview.outcome === "preview" && preview.statements.length > 0;
        await applyV1(endClient, storage);

        // Seed rows into endSchema
        const seedRows = [
          {
            id: "r1",
            score: 10,
            [endShape.titleCol]: "alpha",
            ...(endShape.hasNote ? { note: "n1" } : {}),
            ...(endShape.hasPriority ? { priority: 1 } : {}),
          },
          {
            id: "r2",
            score: 20,
            [endShape.titleCol]: "beta",
            ...(endShape.hasNote ? { note: null } : {}),
            ...(endShape.hasPriority ? { priority: 2 } : {}),
          },
        ];
        for (const row of seedRows) {
          await (
            endClient as unknown as {
              item: {
                create: (a: {
                  data: Record<string, unknown>;
                }) => Promise<unknown>;
              };
            }
          ).item.create({ data: row });
        }

        // Roll back `actualRollback` steps via downV1 (approving expected column drops)
        await downV1(endClient, storage, {
          steps: actualRollback,
          resolve: resolveRename as never,
        });

        const targetClient = createClient({
          schema: targetSchema as never,
          driver: drv,
        });
        const downIntro = normalizeIntrospectedSnapshot(
          await introspect(targetClient)
        );
        const afterDownRows = await (
          targetClient as unknown as {
            item: {
              findMany: (a: {
                orderBy: { id: "asc" };
              }) => Promise<Record<string, unknown>[]>;
            };
          }
        ).item.findMany({ orderBy: { id: "asc" } });

        const survivingRowsPreserved =
          afterDownRows.length === 2 &&
          afterDownRows[0]!.id === "r1" &&
          afterDownRows[0]!.score === 10 &&
          afterDownRows[0]![targetShape.titleCol] === "alpha" &&
          afterDownRows[1]!.id === "r2" &&
          afterDownRows[1]!.score === 20 &&
          afterDownRows[1]![targetShape.titleCol] === "beta";

        // Re-apply forward back to endShape, then assert idempotent noop
        await applyV1(endClient, storage);
        const noopRes = await applyV1(endClient, storage);
        const idempotentReapplyNoop =
          noopRes.outcome === "noop" &&
          noopRes.path.length === 0 &&
          noopRes.statements.length === 0;
        const reapplyIntro = normalizeIntrospectedSnapshot(
          await introspect(endClient)
        );

        return {
          dryRunPreviewNonEmpty,
          downMatchesTargetSchema:
            JSON.stringify(downIntro) === JSON.stringify(targetFreshIntro),
          survivingRowsPreserved,
          reapplyMatchesEndSchema:
            JSON.stringify(reapplyIntro) === JSON.stringify(endFreshIntro),
          idempotentReapplyNoop,
        };
      });

      // 3. Crash-at-step-N + Resume equivalence
      let crashResumeMatchesClean = false;
      let crashTriggered = false;
      if (spec.dialect === "sqlite3") {
        const crashDrv = new CrashOnceSQLite3Driver(spec.crashAtStmt);
        try {
          const endClient = createClient({
            schema: endSchema as never,
            driver: crashDrv,
          });
          try {
            await applyV1(endClient, storage);
          } catch (err) {
            if (!crashDrv.crashState.crashed) throw err;
          }
          crashTriggered = crashDrv.crashState.crashed;
          // Resume cleanly after the simulated crash
          await applyV1(endClient, storage);
          const resumedIntro = normalizeIntrospectedSnapshot(
            await introspect(endClient)
          );
          crashResumeMatchesClean =
            JSON.stringify(resumedIntro) === JSON.stringify(endFreshIntro);
        } finally {
          await crashDrv.disconnect();
        }
      } else {
        await sharedPglite.exec(`DROP SCHEMA IF EXISTS "${pgNs}" CASCADE;`);
        await sharedPglite.exec(`CREATE SCHEMA "${pgNs}";`);
        const crashDrv = new CrashOncePGliteDriver(
          { client: sharedPglite, namespace: pgNs },
          spec.crashAtStmt
        );
        try {
          const endClient = createClient({
            schema: endSchema as never,
            driver: crashDrv,
          });
          try {
            await applyV1(endClient, storage);
          } catch (err) {
            if (!crashDrv.crashState.crashed) throw err;
          }
          crashTriggered = crashDrv.crashState.crashed;
          await applyV1(endClient, storage);
          const resumedIntro = normalizeIntrospectedSnapshot(
            await introspect(endClient)
          );
          crashResumeMatchesClean =
            JSON.stringify(resumedIntro) === JSON.stringify(endFreshIntro);
        } finally {
          await crashDrv.disconnect();
          await sharedPglite.exec(`DROP SCHEMA IF EXISTS "${pgNs}" CASCADE;`);
        }
      }

      observe("crashTriggered", crashTriggered);
      observe("result", {
        ...clean,
        crashResumeMatchesClean,
      } satisfies DownAndCrashOutcome);
    } catch (err) {
      observe("error", err instanceof Error ? err.message : String(err));
    }
  },
  check: (_spec, observations, expected) => {
    const err = observations.find((o) => o.checkpoint === "error")?.value;
    if (err !== undefined) {
      return violation(
        "error",
        `apply-down-and-crash-resume threw: ${String(err)}`,
        "applyV1 -> downV1 and crash/resume preserve schema and rows"
      );
    }
    const actual = observations.find((o) => o.checkpoint === "result")?.value;
    return (
      differs(
        "result",
        "applyV1 -> downV1 and crash/resume preserve schema and rows",
        actual,
        expected
      ) ?? pass
    );
  },
  reached: (spec, obs) => {
    const res = obs.find((o) => o.checkpoint === "result")?.value as
      | DownAndCrashOutcome
      | undefined;
    if (
      !(
        res?.downMatchesTargetSchema &&
        res.survivingRowsPreserved &&
        res.reapplyMatchesEndSchema &&
        res.crashResumeMatchesClean
      )
    ) {
      return [];
    }
    const hit: string[] = [];
    if (spec.dialect === "sqlite3") hit.push("sqliteRoundtrip");
    if (spec.dialect === "pglite") hit.push("pgliteRoundtrip");
    const chain = computeReversibleChain(spec.steps);
    if (Math.min(spec.rollbackSteps, chain.length - 1) >= 2) {
      hit.push("multiStepRollback");
    }
    if (spec.steps.includes("renameTitle")) {
      hit.push("renameInChain");
    }
    const crashed = obs.find((o) => o.checkpoint === "crashTriggered")?.value;
    if (crashed === true) {
      hit.push("crashMidApplyResumed");
    }
    return hit;
  },
  calibrations: [
    {
      name: "rejects schema drift left behind after downV1",
      law: "applyV1 -> downV1 and crash/resume preserve schema and rows",
      history: { fixed: "sqlite-apply-down-and-crash-resume" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "result"
            ? {
                ...o,
                value: {
                  ...(o.value as DownAndCrashOutcome),
                  downMatchesTargetSchema: false,
                },
              }
            : o
        ),
    },
  ],
});
