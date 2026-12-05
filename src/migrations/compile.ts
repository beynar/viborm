import { isDestructiveOperation } from "./differ";
/**
 * One compiler: DiffOperation and manual Sql become structured operations
 * that share one SQL blob. No delimiter split.
 */

import type { Sql } from "@sql";
import { MigrationError, VibORMErrorCode } from "../errors";
import { canonicalDecimalText } from "../validation/primitives/decimal-value";
import { encodeBase64 } from "./base64";
import {
  type CatalogProbe,
  probeForGeneratedStatement,
} from "./catalog-probes";
import type { DDLContext, MigrationDriver } from "./drivers";
import { invertOperations } from "./invert";
import type { SqlAssembly } from "./sql-assembly";
import { runsConcurrently } from "./statement-safety";
import type { DiffOperation, SchemaSnapshot } from "./types";
import { encodeTransitionHash } from "./v1-parse";

export {
  assertTransactionalBoundaryHonored,
  classifyStoredAtomicity,
  decodeParameter,
  groupContiguousAtomicity,
  refuseSqliteStepwise,
  stepStatements,
  tableRewrites,
} from "./runtime-dispatch";
import type {
  AtomicityClass,
  MigrationApprovalV1,
  MigrationBooleanCheckV1,
  MigrationCheckInput,
  MigrationDispatchV1,
  MigrationOperationV1,
  MigrationParameterV1,
  MigrationParentTransitionV1,
  MigrationRollbackV1,
  MigrationStepV1,
} from "./v1-types";

export interface CompiledTransition {
  readonly operations: readonly MigrationOperationV1[];
  readonly rollback: MigrationRollbackV1;
  readonly originChecks: readonly MigrationBooleanCheckV1[];
  readonly requestedForwardBoundary: "transactional" | "stepwise" | null;
  readonly atomicity: AtomicityClass;
  readonly warnings?: readonly string[];
}

/**
 * The context a generated statement compiles in. `lowLock` asks PostgreSQL
 * for the form of a step that blocks no write while it reads the table (T5b):
 * `"add"` builds an index `CONCURRENTLY` or adds a foreign key `NOT VALID`,
 * `"validate"` validates that key. Only `generate({ lowLock: true })` sets
 * it, and only on a table that existed before the migration.
 */
export type LowLockContext = DDLContext & {
  readonly lowLock?: "add" | "validate";
};

/** One state of a generated program split at its low-lock steps. */
export interface LowLockState {
  readonly operations: readonly DiffOperation[];
  /** The schema the state reaches. */
  readonly snapshot: SchemaSnapshot;
  /** Whether it validates the keys an earlier state added `NOT VALID`. */
  readonly validates: boolean;
}

/**
 * Splits a generated PostgreSQL program into the states that give each
 * low-lock step its own commit (T5b), or returns `undefined` when it has none
 * to give. A step is an index built on, or a foreign key added to, a table
 * the program does not create (a table it creates is empty). Each index build
 * is a state of its own: `CREATE INDEX CONCURRENTLY` runs outside any
 * transaction, and an interrupted build is then one unfinished single-step
 * attempt that `resolve` repairs either way. The keys are added `NOT VALID`
 * with the last state, and a final state validates them in a commit of its
 * own; a failed validation rolls back alone and `apply` resumes from the
 * marker.
 *
 * The schemas between states are the target's with the later states' effects
 * undone, so only an index build, an index drop or a key may follow the first
 * build; otherwise, or when a dropped index cannot be read back from the
 * origin, the program is not split and keeps its blocking forms.
 */
export function lowLockStates(
  operations: readonly DiffOperation[],
  current: SchemaSnapshot,
  desired: SchemaSnapshot
): { states: LowLockState[]; steps: ReadonlySet<DiffOperation> } | undefined {
  const steps = lowLockSteps(operations, desired);
  if (steps.size === 0) return;
  const first = operations.findIndex(
    (op) => op.type === "createIndex" && steps.has(op)
  );
  const tail = first < 0 ? [] : operations.slice(first);
  const renames = operations.some(
    (op) => op.type === "renameTable" || op.type === "renameColumn"
  );
  if (
    !tail.every((op) =>
      op.type === "createIndex"
        ? steps.has(op)
        : op.type === "addForeignKey" || (op.type === "dropIndex" && !renames)
    )
  ) {
    return;
  }
  const ends: number[] = [];
  for (const [index, op] of operations.entries()) {
    if (op.type === "createIndex" && steps.has(op)) {
      if (index > (ends.at(-1) ?? 0)) ends.push(index);
      ends.push(index + 1);
    }
  }
  if (ends.at(-1) !== operations.length) ends.push(operations.length);
  const states: LowLockState[] = [];
  for (const [index, end] of ends.entries()) {
    const snapshot = withoutEffects(desired, current, operations.slice(end));
    if (!snapshot) return;
    states.push({
      operations: operations.slice(ends[index - 1] ?? 0, end),
      snapshot,
      validates: false,
    });
  }
  const keys = operations.filter(
    (op) => op.type === "addForeignKey" && steps.has(op)
  );
  if (keys.length > 0) {
    states.push({ operations: keys, snapshot: desired, validates: true });
  }
  return { states, steps };
}

/**
 * The index builds and keys of `operations` on tables it does not create. A
 * raw index is not one: its text is the author's, and it is built blocking.
 * Nor is an index of a materialized view: no write waits for its build, only
 * a refresh.
 */
export function lowLockSteps(
  operations: readonly DiffOperation[],
  desired: SchemaSnapshot
): ReadonlySet<DiffOperation> {
  const inPlace = new Set([
    ...operations.flatMap((op) =>
      op.type === "createTable" ? op.table.name : []
    ),
    ...(desired.views ?? []).map((view) => view.name),
  ]);
  return new Set(
    operations.filter(
      (op) =>
        ((op.type === "createIndex" && !op.index.raw) ||
          op.type === "addForeignKey") &&
        !inPlace.has(op.tableName)
    )
  );
}

/** `desired` before `later`: an index build, an index drop or a key. */
function withoutEffects(
  desired: SchemaSnapshot,
  current: SchemaSnapshot,
  later: readonly DiffOperation[]
): SchemaSnapshot | undefined {
  let readable = later.every(
    (op) =>
      "tableName" in op &&
      desired.tables.some((table) => table.name === op.tableName)
  );
  const tables = desired.tables.map((table) => {
    const own = later.filter(
      (op) => "tableName" in op && op.tableName === table.name
    );
    if (own.length === 0) return table;
    const built = new Set(
      own.flatMap((op) => (op.type === "createIndex" ? op.index.name : []))
    );
    const keys = new Set(
      own.flatMap((op) => (op.type === "addForeignKey" ? op.fk.name : []))
    );
    const restored = own.flatMap((op) => {
      if (op.type !== "dropIndex") return [];
      const index = current.tables
        .find((origin) => origin.name === table.name)
        ?.indexes.find((item) => item.name === op.indexName);
      if (!index) readable = false;
      return index ?? [];
    });
    return {
      ...table,
      indexes: [
        ...table.indexes.filter((index) => !built.has(index.name)),
        ...restored,
      ],
      foreignKeys: table.foreignKeys.filter((key) => !keys.has(key.name)),
    };
  });
  return readable ? { ...desired, tables } : undefined;
}

export function compileGeneratedTransition(
  operations: readonly DiffOperation[],
  driver: MigrationDriver,
  destination: DDLContext["destination"],
  currentSchema: SchemaSnapshot,
  desiredSchema: SchemaSnapshot,
  assembly: SqlAssembly,
  lowLock: ReadonlySet<DiffOperation> = new Set()
): CompiledTransition {
  const compiled = operations
    .map((operation, index) =>
      compileGeneratedOperation(
        operation,
        driver,
        destination,
        currentSchema,
        operations,
        index,
        assembly,
        lowLock.has(operation) ? "add" : undefined
      )
    )
    .filter((operation) => operation.steps.length > 0);
  const inverse = invertOperations(
    [...operations],
    currentSchema,
    driver.projectNativeRename.bind(driver),
    driver.generatedPrimaryKeyName.bind(driver)
  );
  const missingBackfill = inverse.operations.find(
    (operation) =>
      operation.type === "addColumn" &&
      !operation.column.nullable &&
      operation.column.default === undefined
  );
  const irreversibleReason =
    missingBackfill && missingBackfill.type === "addColumn"
      ? `Rollback cannot restore required "${missingBackfill.tableName}.${missingBackfill.column.name}" without backfill; author manual rollback.`
      : inverse.operations
          .map((operation) => driver.getIrreversibleRollbackReason(operation))
          .find((reason) => reason !== undefined);
  const rollback: MigrationRollbackV1 =
    inverse.operations.length === 0 && operations.length === 0
      ? { kind: "schema", operations: [] }
      : irreversibleReason !== undefined
        ? { kind: "irreversible", reason: irreversibleReason }
        : inverse.operations.length === 0
          ? {
              kind: "irreversible",
              reason:
                inverse.warnings[0] ??
                "Generated operations have no automatic inverse",
            }
          : {
              kind: "schema",
              operations: inverse.operations
                .map((operation, index) =>
                  compileGeneratedOperation(
                    operation,
                    driver,
                    destination,
                    desiredSchema,
                    inverse.operations,
                    index,
                    assembly
                  )
                )
                .filter((operation) => operation.steps.length > 0),
            };
  return {
    operations: compiled,
    rollback,
    warnings: inverse.warnings,
    originChecks: [],
    requestedForwardBoundary: null,
    atomicity: classifyGeneratedAtomicity(driver, operations),
  };
}

/**
 * The state that validates the foreign keys an earlier state added `NOT VALID`
 * (T5b). Undoing it is nothing: the keys stay, as their state declares them.
 */
export function compileValidationTransition(
  keys: readonly DiffOperation[],
  driver: MigrationDriver,
  currentSchema: SchemaSnapshot,
  assembly: SqlAssembly
): CompiledTransition {
  return {
    operations: keys.map((key, index) =>
      compileGeneratedOperation(
        key,
        driver,
        "artifact",
        currentSchema,
        keys,
        index,
        assembly,
        "validate"
      )
    ),
    rollback: { kind: "schema", operations: [] },
    originChecks: [],
    requestedForwardBoundary: null,
    atomicity: "transactional",
  };
}

function compileGeneratedOperation(
  operation: DiffOperation,
  driver: MigrationDriver,
  destination: DDLContext["destination"],
  currentSchema: SchemaSnapshot,
  batch: readonly DiffOperation[],
  index: number,
  assembly: SqlAssembly,
  lowLock?: LowLockContext["lowLock"]
): MigrationOperationV1 {
  const context: LowLockContext = {
    destination,
    currentSchema,
    precedingOperations: batch.slice(0, index),
    followingOperations: batch.slice(index + 1),
    ...(lowLock === undefined ? {} : { lowLock }),
  };
  const statements = driver.compileStatements(operation, context);
  const steps: MigrationStepV1[] = statements.map((statement) => {
    const probes = probeForGeneratedStatement(driver, operation, statement);
    const execute = addDispatch(assembly, statement, []);
    if (!probes) {
      return { retry: "opaque", execute };
    }
    return {
      retry: "proven",
      precheck: checkFromProbe(assembly, probes.pre),
      execute,
      postcheck: checkFromProbe(assembly, probes.post),
    };
  });
  return {
    id: `${operation.type}:${index}`,
    label: operationLabel(operation),
    origin: "generated",
    risk: isDestructiveOperation(operation) ? "destructive" : "safe",
    steps,
  };
}

function operationLabel(operation: DiffOperation): string {
  if (operation.type === "createView")
    return `createView ${operation.view.name}`;
  if (operation.type === "dropView") return `dropView ${operation.viewName}`;
  return "tableName" in operation
    ? `${operation.type} ${operation.tableName}${"columnName" in operation ? `.${operation.columnName}` : "column" in operation ? `.${operation.column.name}` : ""}`
    : operation.type;
}

const invalidEstate = (message: string) =>
  new MigrationError(message, VibORMErrorCode.MIGRATION_INVALID_ESTATE);
const unsupportedProvider = (message: string, meta?: Record<string, unknown>) =>
  new MigrationError(
    message,
    VibORMErrorCode.MIGRATION_UNSUPPORTED_PROVIDER,
    meta ? { meta } : undefined
  );

export function compileManualTransition(
  up: readonly Sql[],
  rollback:
    | {
        readonly kind: "manual";
        readonly execution: AtomicityClass;
        readonly sql: readonly Sql[];
      }
    | { readonly kind: "irreversible"; readonly reason: string },
  dialect: "postgresql" | "mysql" | "sqlite",
  requested: AtomicityClass,
  originChecks: readonly MigrationCheckInput[] | undefined,
  assembly: SqlAssembly
): CompiledTransition {
  const operations = compileManualOperations(
    up,
    dialect,
    assembly,
    "forward",
    requested
  );
  if (rollback.kind === "irreversible" && rollback.reason.trim().length === 0)
    throw invalidEstate("Irreversible rollback needs non-empty reason");
  const compiledRollback: MigrationRollbackV1 =
    rollback.kind === "irreversible"
      ? rollback
      : {
          kind: "manual",
          requestedBoundary: rollback.execution,
          operations: compileManualOperations(
            rollback.sql,
            dialect,
            assembly,
            "rollback",
            rollback.execution
          ),
        };
  return {
    operations,
    rollback: compiledRollback,
    originChecks: (originChecks ?? []).map((check, index) =>
      compileTrustedCheck(check, dialect, assembly, `origin:${index}`)
    ),
    requestedForwardBoundary: requested,
    atomicity: requested,
  };
}

export function assertManualStepwiseProof(
  compiled: CompiledTransition,
  destinationChecks: readonly MigrationBooleanCheckV1[]
): void {
  const forwardStepwise = compiled.requestedForwardBoundary === "stepwise";
  const rollbackStepwise =
    compiled.rollback.kind === "manual" &&
    compiled.rollback.requestedBoundary === "stepwise";
  if (!(forwardStepwise || rollbackStepwise)) return;
  if (compiled.originChecks.length === 0 || destinationChecks.length === 0)
    throw invalidEstate(
      "Stepwise manual requires origin and destination checks"
    );
}

function compileManualOperations(
  fragments: readonly Sql[],
  dialect: "postgresql" | "mysql" | "sqlite",
  assembly: SqlAssembly,
  prefix: string,
  execution: AtomicityClass
): MigrationOperationV1[] {
  if (fragments.length === 0)
    throw invalidEstate(`Manual ${prefix} requires >= 1 dispatch`);
  if (execution === "stepwise" && dialect === "sqlite")
    throw unsupportedProvider(
      `SQLite does not support stepwise manual ${prefix}; use "transactional".`,
      { dialect, feature: "stepwise execution" }
    );
  return fragments.map((fragment, index) => {
    const text = fragment.toStatement(dialect === "postgresql" ? "$n" : "?");
    if (text.trim().length === 0)
      throw invalidEstate(`Manual ${prefix} dispatch ${index} is empty`);
    if (
      execution === "transactional" &&
      dialect === "postgresql" &&
      runsConcurrently(text)
    )
      throw invalidEstate(
        `Manual ${prefix} dispatch ${index} uses CONCURRENTLY; requires "stepwise".`
      );
    const parameters = fragment.values.map((value) => encodeParameter(value));
    return {
      id: `manual:${prefix}:${index}`,
      label: "manual",
      origin: "manual" as const,
      risk: "opaque" as const,
      steps: [
        {
          retry: "opaque" as const,
          execute: addDispatch(assembly, text, parameters),
        },
      ],
    };
  });
}

export function compileTrustedCheck(
  input: MigrationCheckInput,
  dialect: "postgresql" | "mysql" | "sqlite",
  assembly: SqlAssembly,
  id: string
): MigrationBooleanCheckV1 & { readonly kind: "trusted-read" } {
  const text = input.query.toStatement(dialect === "postgresql" ? "$n" : "?");
  const parameters = input.query.values.map((value) => encodeParameter(value));
  return {
    kind: "trusted-read" as const,
    id,
    query: addDispatch(assembly, text, parameters),
    equals: input.equals,
  };
}

export function sealParent(
  fromState: string | null,
  compiled: CompiledTransition,
  approvals: readonly MigrationApprovalV1[] = [],
  adopts: readonly string[] = []
): Omit<MigrationParentTransitionV1, "transitionHash"> {
  return {
    fromState,
    originChecks: compiled.originChecks,
    requestedForwardBoundary: compiled.requestedForwardBoundary,
    operations: compiled.operations,
    rollback: compiled.rollback,
    ...(approvals.length === 0 ? {} : { approvals }),
    ...(adopts.length === 0 ? {} : { adopts }),
  };
}

export function hashParent(
  parent: Omit<MigrationParentTransitionV1, "transitionHash">
): MigrationParentTransitionV1 {
  return { ...parent, transitionHash: encodeTransitionHash(parent) };
}

function addDispatch(
  assembly: SqlAssembly,
  text: string,
  parameters: readonly MigrationParameterV1[]
): MigrationDispatchV1 {
  const index = assembly.add(text, parameters);
  return {
    dispatchId: "0".repeat(64),
    sqlHash: "0".repeat(64),
    offset: index,
    length: 0,
    parameters,
  };
}

function checkFromProbe(
  assembly: SqlAssembly,
  probe: CatalogProbe
): MigrationBooleanCheckV1 {
  return {
    kind: "driver",
    id: probe.id,
    query: addDispatch(assembly, probe.sql, probe.parameters),
    equals: probe.equals,
  };
}

export function rebindDispatches(
  operations: readonly MigrationOperationV1[],
  dispatches: readonly MigrationDispatchV1[]
): MigrationOperationV1[] {
  return operations.map((operation) => ({
    ...operation,
    steps: operation.steps.map((step) => rebindStep(step, dispatches)),
  }));
}

function rebindStep(
  step: MigrationStepV1,
  dispatches: readonly MigrationDispatchV1[]
): MigrationStepV1 {
  const execute = dispatchAt(dispatches, step.execute.offset);
  if (step.retry === "opaque") {
    return { retry: "opaque", execute };
  }
  return {
    retry: "proven",
    precheck: {
      ...step.precheck,
      query: dispatchAt(dispatches, step.precheck.query.offset),
    },
    execute,
    postcheck: {
      ...step.postcheck,
      query: dispatchAt(dispatches, step.postcheck.query.offset),
    },
  };
}

/** The sealed dispatch at an index the same assembly handed out. */
export function dispatchAt(
  dispatches: readonly MigrationDispatchV1[],
  index: number
): MigrationDispatchV1 {
  const found = dispatches[index];
  if (!found) {
    throw new MigrationError(
      "Compiled dispatch is missing from the SQL assembly",
      VibORMErrorCode.INTERNAL_ERROR
    );
  }
  return found;
}

export function rebindChecks(
  checks: readonly MigrationBooleanCheckV1[],
  dispatches: readonly MigrationDispatchV1[]
): MigrationBooleanCheckV1[] {
  return checks.map((check) => ({
    ...check,
    query: dispatchAt(dispatches, check.query.offset),
  }));
}

export function rebindRollback(
  rollback: MigrationRollbackV1,
  dispatches: readonly MigrationDispatchV1[]
): MigrationRollbackV1 {
  if (rollback.kind === "irreversible") return rollback;
  return {
    ...rollback,
    operations: rebindDispatches(rollback.operations, dispatches),
  };
}

const ALTER_TYPE_ADD_VALUE = /ALTER\s+TYPE\s+\S+\s+ADD\s+VALUE/i;

export function classifyGeneratedAtomicity(
  driver: MigrationDriver,
  operations: readonly DiffOperation[],
  reset?: boolean
): AtomicityClass {
  if (driver.dialect === "mysql" || driver.buildsApart?.(operations, reset))
    return "stepwise";
  if (
    operations.some(
      (operation) =>
        operation.type === "alterEnum" &&
        (operation.addValues?.length ?? 0) > 0 &&
        !driver.capabilities.supportsAddEnumValueInTransaction
    )
  ) {
    return "stepwise";
  }
  return "transactional";
}

export function encodeParameter(value: unknown): MigrationParameterV1 {
  if (value === null || value === undefined) return { kind: "null" };
  if (typeof value === "boolean") return { kind: "boolean", value };
  if (typeof value === "string") return { kind: "string", value };
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw invalidEstate("SQL parameters refuse NaN and Infinity");
    }
    return { kind: "number", value };
  }
  if (typeof value === "bigint")
    return { kind: "bigint", value: value.toString() };
  if (value instanceof Date)
    return { kind: "date-time", value: value.toISOString() };
  if (value instanceof Uint8Array) {
    return { kind: "bytes", value: encodeBase64(value) };
  }
  const decimal = canonicalDecimalText(value);
  if (decimal !== undefined) return { kind: "decimal", value: decimal };
  if (typeof value === "function" || typeof value === "symbol") {
    throw invalidEstate("SQL parameters refuse functions and symbols");
  }
  return { kind: "json", value };
}
