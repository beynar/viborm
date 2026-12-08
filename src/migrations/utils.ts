/**
 * Shared migration helpers that do not own a V1 command.
 */

import { MigrationError, VibORMErrorCode } from "../errors";
import { derivedIdentifierName } from "../sql/derived-identifier";
import type { MigrationDriver } from "./drivers";
import { orderTableDrops } from "./drop-order";
import type { DiffOperation, SchemaSnapshot } from "./types";
import { withViewReplacements } from "./view";

export {
  createQueryExecutor,
  normalizeDialect,
  type QueryExecutor,
} from "./runtime-utils";

/** PostgreSQL/MySQL derived identifiers keep their uniqueness under byte caps. */
export function derivedMigrationName(name: string): string {
  return derivedIdentifierName(name);
}

/** Default generated-key spelling; dialects may supply their physical rule. */
export function defaultGeneratedPrimaryKeyName(
  tableName: string,
  name?: string
): string {
  return name || `${tableName}_pkey`;
}

// =============================================================================
// OPERATION UTILITIES
// =============================================================================

/**
 * Operation execution order priorities.
 * Lower numbers execute first.
 */
const OPERATION_PRIORITY: Record<DiffOperation["type"], number> = {
  // Before every table and enum operation: nothing runs under a view.
  dropView: 0,
  createEnum: 1,
  dropForeignKey: 2,
  dropIndex: 3,
  dropUniqueConstraint: 4,
  dropPrimaryKey: 5,
  dropColumn: 6,
  dropTable: 7,
  createTable: 8,
  renameTable: 9,
  addColumn: 10,
  renameColumn: 11,
  alterColumn: 12,
  addPrimaryKey: 13,
  addUniqueConstraint: 14,
  createIndex: 15,
  addForeignKey: 16,
  alterEnum: 1.5,
  dropEnum: 18,
  // After every table and enum operation: a view reads what they leave.
  createView: 19,
};

/**
 * Slot for the index drops that have to run *after* the batch's index creates.
 * Between `createIndex` and `addForeignKey`, so a superseded index is gone
 * before a new constraint is bound to whatever is left.
 */
const SUPERSEDED_INDEX_DROP_PRIORITY =
  (OPERATION_PRIORITY.createIndex + OPERATION_PRIORITY.addForeignKey) / 2;

function indexNameClaimedByRename(
  indexName: string,
  rename:
    | {
        readonly type: "renameTable";
        readonly from: string;
        readonly to: string;
      }
    | {
        readonly type: "renameColumn";
        readonly tableName: string;
        readonly from: string;
        readonly to: string;
      }
): boolean {
  if (rename.type === "renameTable") {
    return indexName.startsWith(`${rename.to}_`);
  }
  const prefix = `${rename.tableName}_`;
  if (!indexName.startsWith(prefix)) return false;
  const tail = indexName.slice(prefix.length);
  return (
    tail === rename.to ||
    tail.startsWith(`${rename.to}_`) ||
    tail.endsWith(`_${rename.to}`) ||
    tail.includes(`_${rename.to}_`)
  );
}

/**
 * Picks out the `dropIndex` operations whose replacement has to exist first.
 *
 * MySQL binds a foreign key to whichever index covers its columns and refuses
 * to drop that index while it is the last one covering them (errno 1553). A
 * schema edit that supersedes such an index — widening it, or covering the same
 * columns with a unique constraint — plans the drop and its replacement in the
 * same batch, so the replacement has to be in place before the drop runs.
 *
 * Two arrangements keep a drop in its early slot instead:
 * - The batch creates an index of the *same name*, which the drop has to free
 *   first. The name is matched on its own, not per table: PostgreSQL and SQLite
 *   scope an index name to the schema/database, so a batch that frees a name on
 *   one table and takes it on another collides too (Postgres 42P07). Matching
 *   on the name alone can only keep a drop early, never defer one, so it cannot
 *   reopen the 1553 case — there the created index has a different name.
 * - A table that also drops a column loses that column's indexes along with it,
 *   so a drop deferred past the column drop would address an index already
 *   gone. (A dropped *table* cannot collide: index diffs are only produced for
 *   tables present in both snapshots.)
 */
function supersededIndexDrops(operations: DiffOperation[]): Set<DiffOperation> {
  const createdIndexNames = new Set<string>();
  const tablesCreatingIndex = new Set<string>();
  const tablesLosingColumns = new Set<string>();
  const tablesAlteringEnum = new Set<string>();
  const renames: (
    | {
        readonly type: "renameTable";
        readonly from: string;
        readonly to: string;
      }
    | {
        readonly type: "renameColumn";
        readonly tableName: string;
        readonly from: string;
        readonly to: string;
      }
  )[] = [];
  for (const op of operations) {
    if (op.type === "createIndex") {
      createdIndexNames.add(op.index.name);
      tablesCreatingIndex.add(op.tableName);
    } else if (op.type === "addUniqueConstraint") {
      createdIndexNames.add(op.constraint.name);
      tablesCreatingIndex.add(op.tableName);
    } else if (op.type === "addPrimaryKey") {
      if (op.primaryKey.name) createdIndexNames.add(op.primaryKey.name);
      tablesCreatingIndex.add(op.tableName);
    } else if (op.type === "dropColumn") {
      tablesLosingColumns.add(op.tableName);
    } else if (op.type === "alterEnum" && op.dependentColumns) {
      for (const dep of op.dependentColumns) {
        tablesAlteringEnum.add(dep.tableName);
      }
    } else if (op.type === "renameTable" || op.type === "renameColumn") {
      renames.push(op);
    }
  }

  const superseded = new Set<DiffOperation>();
  for (const op of operations) {
    if (
      op.type === "dropIndex" &&
      // Only defer when a replacement index/constraint is being created on the
      // same table (MySQL 1553), and never when the table drops a column,
      // alters an enum, or when a derived rename claims this exact index name.
      !op.raw &&
      tablesCreatingIndex.has(op.tableName) &&
      !createdIndexNames.has(op.indexName) &&
      !tablesLosingColumns.has(op.tableName) &&
      !tablesAlteringEnum.has(op.tableName) &&
      !renames.some((rename) => indexNameClaimedByRename(op.indexName, rename))
    ) {
      superseded.add(op);
    }
  }
  return superseded;
}

/**
 * Sorts operations for proper execution order:
 * 1. Create enums (before tables that use them)
 * 2. Drop foreign keys (before dropping tables/columns)
 * 3. Drop indexes, constraints, columns
 * 4. Drop tables
 * 5. Create tables
 * 6. Establish table and column renames before operations using the new names
 * 7. Add or alter columns and constraints
 * 8. Create indexes
 * 9. Drop the indexes those creates supersede (see `supersededIndexDrops`)
 * 10. Add foreign keys (after tables/columns exist)
 *
 * Views are dropped before all of it and created after all of it; their
 * order among themselves is `withViewReplacements`'.
 */
/**
 * Slot for `alterEnum` operations that rewrite/recreate the enum type
 * (removing or reordering values): after drop operations (2-7) so dropped
 * partial indexes, columns, and tables do not block type recreation, and
 * before creates/renames/alters (8-12). Additive-only `alterEnum` stays at 1.5.
 */
const RECREATING_ALTER_ENUM_PRIORITY = 7.5;

export interface SortOperationsOptions {
  /** Pre-migration schema snapshot, used to distinguish pre-existing indexes
   *  that already occupy a rename destination from post-rename derived indexes. */
  readonly currentSchema?: SchemaSnapshot;
}

export function sortOperations(
  operations: DiffOperation[],
  options?: SortOperationsOptions
): DiffOperation[] {
  const superseded = supersededIndexDrops(operations);
  const priorityOf = (op: DiffOperation) => {
    if (superseded.has(op)) return SUPERSEDED_INDEX_DROP_PRIORITY;
    if (
      op.type === "alterEnum" &&
      (Boolean(op.removeValues?.length) ||
        (op.newValues !== undefined && !op.addValues?.length))
    ) {
      return RECREATING_ALTER_ENUM_PRIORITY;
    }
    return OPERATION_PRIORITY[op.type];
  };
  const baseline = operations
    .map((operation, index) => ({ operation, index }))
    .sort((a, b) => priorityOf(a.operation) - priorityOf(b.operation));
  const renames = baseline.filter(
    ({ operation }) =>
      operation.type === "renameTable" || operation.type === "renameColumn"
  );
  if (renames.length === 0) return baseline.map(({ operation }) => operation);
  const droppedTableNames = new Set<string>();
  const droppedColumnKeys = new Set<string>();
  for (const { operation } of baseline) {
    if (operation.type === "dropTable") {
      droppedTableNames.add(operation.tableName);
    } else if (operation.type === "dropColumn") {
      droppedColumnKeys.add(`${operation.tableName}\0${operation.columnName}`);
    }
  }
  let existingTableIndexes: Map<string, Set<string>> | undefined;
  if (options?.currentSchema) {
    existingTableIndexes = new Map();
    for (const table of options.currentSchema.tables) {
      existingTableIndexes.set(
        table.name,
        new Set(table.indexes.map((idx) => idx.name))
      );
    }
    for (const view of options.currentSchema.views ?? []) {
      if (view.indexes?.length) {
        existingTableIndexes.set(
          view.name,
          new Set(view.indexes.map((idx) => idx.name))
        );
      }
    }
  }
  const preexistingRenameDropTable = (
    cand: Extract<DiffOperation, { type: "dropIndex" }>,
    rename: Extract<DiffOperation, { type: "renameTable" | "renameColumn" }>
  ): string | undefined => {
    if (!indexNameClaimedByRename(cand.indexName, rename)) return undefined;
    if (rename.type === "renameTable") {
      if (existingTableIndexes !== undefined) {
        if (existingTableIndexes.get(rename.to)?.has(cand.indexName)) {
          return rename.to;
        }
        if (existingTableIndexes.get(rename.from)?.has(cand.indexName)) {
          return rename.from;
        }
        return undefined;
      }
      return droppedTableNames.has(rename.to) ? cand.tableName : undefined;
    }
    if (cand.tableName !== rename.tableName) return undefined;
    if (existingTableIndexes !== undefined) {
      return existingTableIndexes.get(rename.tableName)?.has(cand.indexName)
        ? rename.tableName
        : undefined;
    }
    return droppedColumnKeys.has(`${rename.tableName}\0${rename.to}`)
      ? cand.tableName
      : undefined;
  };
  const preRenameDropOverrides = new Map<number, DiffOperation>();
  for (const { operation: rename } of renames) {
    if (rename.type !== "renameTable") continue;
    for (const candidate of baseline) {
      const cand = candidate.operation;
      if (cand.type !== "dropIndex") continue;
      const preTable = preexistingRenameDropTable(cand, rename);
      if (preTable !== undefined && preTable !== cand.tableName) {
        preRenameDropOverrides.set(candidate.index, {
          ...cand,
          tableName: preTable,
        });
      }
    }
  }
  const ordered: DiffOperation[] = [];
  const visited = new Set<number>();
  const active = new Set<number>();
  const visit = (entry: (typeof baseline)[number]): void => {
    if (visited.has(entry.index)) return;
    if (active.has(entry.index)) {
      throw new MigrationError(
        "Migration operations contain a cyclic native rename dependency",
        VibORMErrorCode.MIGRATION_INVALID_STATE
      );
    }
    active.add(entry.index);
    const operation = entry.operation;
    // Name-freeing drops must run before a rename claims their name.
    if (operation.type === "renameTable") {
      for (const candidate of baseline) {
        if (candidate.index === entry.index) continue;
        const cand = candidate.operation;
        if (cand.type === "dropTable" && cand.tableName === operation.to) {
          visit(candidate);
        } else if (
          cand.type === "dropIndex" &&
          preexistingRenameDropTable(cand, operation) !== undefined
        ) {
          visit(candidate);
        }
      }
    } else if (operation.type === "renameColumn") {
      const targetDropped = droppedColumnKeys.has(
        `${operation.tableName}\0${operation.to}`
      );
      for (const candidate of baseline) {
        if (candidate.index === entry.index) continue;
        const cand = candidate.operation;
        if (
          cand.type === "dropColumn" &&
          cand.tableName === operation.tableName &&
          cand.columnName === operation.to
        ) {
          visit(candidate);
        } else if (
          cand.type === "dropIndex" &&
          preexistingRenameDropTable(cand, operation) !== undefined
        ) {
          visit(candidate);
        } else if (
          targetDropped &&
          (cand.type === "dropIndex" ||
            cand.type === "dropUniqueConstraint" ||
            cand.type === "dropForeignKey") &&
          cand.tableName === operation.tableName
        ) {
          visit(candidate);
        }
      }
    }
    for (const prerequisite of renames) {
      if (prerequisite.index === entry.index) continue;
      const rename = prerequisite.operation;
      if (rename.type === "renameTable") {
        // A later producer can reuse an earlier table name. A column rename
        // before that name was consumed addresses the earlier identity.
        if (
          operation.type === "renameColumn" &&
          prerequisite.index > entry.index &&
          renames.some(
            (earlier) =>
              earlier.index > entry.index &&
              earlier.index < prerequisite.index &&
              earlier.operation.type === "renameTable" &&
              earlier.operation.from === operation.tableName
          )
        )
          continue;
        if (
          operation.type === "dropIndex" &&
          preexistingRenameDropTable(operation, rename) !== undefined
        ) {
          continue;
        }
        const needed =
          operation.type === "renameTable"
            ? prerequisite.index < entry.index && rename.to === operation.from
            : operation.type === "createTable"
              ? rename.from === operation.table.name ||
                rename.to === operation.table.name
              : operationTargetsTable(operation, rename.to, droppedTableNames);
        if (needed) visit(prerequisite);
      } else if (rename.type === "renameColumn") {
        if (
          operation.type === "dropIndex" &&
          preexistingRenameDropTable(operation, rename) !== undefined
        ) {
          continue;
        }
        const needed =
          operation.type === "renameTable"
            ? prerequisite.index < entry.index &&
              rename.tableName === operation.from
            : operation.type === "renameColumn"
              ? prerequisite.index < entry.index &&
                rename.tableName === operation.tableName &&
                rename.to === operation.from
              : operation.type === "addColumn"
                ? rename.tableName === operation.tableName &&
                  (rename.from === operation.column.name ||
                    rename.to === operation.column.name)
                : operationTargetsColumn(
                    operation,
                    rename.tableName,
                    rename.to,
                    droppedColumnKeys
                  );
        if (needed) visit(prerequisite);
      }
    }
    active.delete(entry.index);
    visited.add(entry.index);
    ordered.push(preRenameDropOverrides.get(entry.index) ?? entry.operation);
  };
  for (const entry of baseline) visit(entry);
  return ordered;
}

/** A table operation that must address the post-rename identity. */
function operationTargetsTable(
  operation: DiffOperation,
  tableName: string,
  droppedTableNames: ReadonlySet<string>
): boolean {
  if (operation.type === "dropTable") return false;
  if (
    operation.type === "dropIndex" &&
    droppedTableNames.has(tableName) &&
    indexNameClaimedByRename(operation.indexName, {
      type: "renameTable",
      from: "",
      to: tableName,
    })
  ) {
    return false;
  }
  if (operation.type === "createTable") {
    return operation.table.name === tableName;
  }
  if (operation.type === "alterEnum" || operation.type === "dropEnum") {
    return (
      operation.dependentColumns?.some(
        (column) => column.tableName === tableName
      ) ?? false
    );
  }
  return "tableName" in operation && operation.tableName === tableName;
}

function operationTargetsColumn(
  operation: DiffOperation,
  tableName: string,
  columnName: string,
  droppedColumnKeys: ReadonlySet<string>
): boolean {
  if (operation.type === "dropColumn") return false;
  // A drop names a key as the rename left it: on PostgreSQL a derived key
  // name follows its column. A raw index's name never does, and when the
  // target column name is being dropped in the same batch, key drops on that
  // table must release the old name before the rename claims it.
  if (operation.type === "dropIndex" && operation.raw) return false;
  if (
    operation.type === "dropIndex" ||
    operation.type === "dropUniqueConstraint" ||
    operation.type === "dropForeignKey"
  ) {
    if (droppedColumnKeys.has(`${tableName}\0${columnName}`)) return false;
    return operation.tableName === tableName;
  }
  if (operation.type === "alterEnum" || operation.type === "dropEnum") {
    return (
      operation.dependentColumns?.some(
        (column) =>
          column.tableName === tableName && column.columnName === columnName
      ) ?? false
    );
  }
  return (
    "tableName" in operation &&
    operation.tableName === tableName &&
    "columnName" in operation &&
    operation.columnName === columnName
  );
}

/**
 * Lifts *forward-reference* foreign keys out of `createTable` operations into
 * separate `addForeignKey` operations, so a table whose FK points at a table
 * created later in the same batch does not emit the constraint before its
 * referenced table exists.
 *
 * This is the DDL-ordering fix for `push()` / generated migrations: a schema
 * that declares a child model (the endpoint holding the FK) *before* its parent
 * would otherwise emit `ALTER TABLE child ADD ... FOREIGN KEY REFERENCES parent`
 * (Postgres) or an inline FK (MySQL) immediately after `CREATE TABLE child`,
 * before `CREATE TABLE parent` runs — Postgres `42P01`, MySQL analogous — and
 * the whole transactional push aborts with zero tables created.
 *
 * The transform is capability-gated and deliberately *surgical*:
 * - Drivers that cannot `ALTER TABLE ADD FOREIGN KEY` (SQLite/LibSQL) keep FKs
 *   inline and are returned untouched — they resolve forward references lazily
 *   and rewriting an FK into an `addForeignKey` op would trigger a table
 *   recreation against an introspected-empty current schema.
 * - Only FKs that reference a table created *later* in this batch are lifted.
 *   Backward references (referenced-first schemas, self-references, FKs to
 *   pre-existing tables) already work and are left byte-identical, preserving
 *   the DDL of schemas that were never broken.
 *
 * Lifted `addForeignKey` operations are appended after every other operation so
 * they run once all `CREATE TABLE`s have executed. Non-lifted operations retain
 * their exact input order.
 */
export function extractForwardReferenceForeignKeys(
  operations: DiffOperation[],
  migrationDriver: MigrationDriver
): DiffOperation[] {
  if (!migrationDriver.capabilities.supportsAddForeignKeyViaAlter) {
    return operations;
  }

  // Position of each table within the sequence of createTable operations, plus
  // existing tables whose columns/keys/indexes are created or altered after
  // createTable runs (priorities 9-15).
  const createdTablePosition = new Map<string, number>();
  const tablesModifiedAfterCreate = new Set<string>();
  let position = 0;
  for (const op of operations) {
    if (op.type === "createTable") {
      createdTablePosition.set(op.table.name, position);
      position += 1;
    } else if (
      op.type === "addColumn" ||
      (op.type === "alterColumn" && op.from.type !== op.to.type) ||
      op.type === "renameColumn" ||
      op.type === "addPrimaryKey" ||
      op.type === "addUniqueConstraint" ||
      op.type === "createIndex"
    ) {
      tablesModifiedAfterCreate.add(op.tableName);
    } else if (op.type === "renameTable") {
      tablesModifiedAfterCreate.add(op.to);
    }
  }

  const result: DiffOperation[] = [];
  const liftedForeignKeys: DiffOperation[] = [];

  for (const op of operations) {
    if (op.type !== "createTable") {
      result.push(op);
      continue;
    }

    const selfPosition = createdTablePosition.get(op.table.name);
    // Partition this table's FKs into those that must stay inline and those
    // that point forward to a table created later or modified later in the batch.
    const retained = op.table.foreignKeys.filter((fk) => {
      const targetPosition = createdTablePosition.get(fk.referencedTable);
      const isForwardReference =
        (targetPosition !== undefined &&
          selfPosition !== undefined &&
          targetPosition > selfPosition) ||
        tablesModifiedAfterCreate.has(fk.referencedTable);
      return !isForwardReference;
    });

    if (retained.length === op.table.foreignKeys.length) {
      // No forward references — leave the operation byte-identical.
      result.push(op);
      continue;
    }

    const forwardForeignKeys = op.table.foreignKeys.filter(
      (fk) => !retained.includes(fk)
    );

    result.push({
      ...op,
      table: { ...op.table, foreignKeys: retained },
    });
    for (const fk of forwardForeignKeys) {
      liftedForeignKeys.push({
        type: "addForeignKey",
        tableName: op.table.name,
        fk,
      });
    }
  }

  return [...result, ...liftedForeignKeys];
}

/**
 * Materializes the foreign-key drops a dropped-table graph needs, ONCE, for
 * every consumer: push, generated up SQL, and inverted generated down SQL.
 *
 * The differ omits a foreign-key drop when both endpoint tables disappear —
 * there is no surviving table to alter, so nothing produces the operation — and
 * §6.1 removes the `CASCADE` that used to paper over it. Without this stage a
 * `RESTRICT` drop of two mutually-referencing tables fails no matter which
 * order they are emitted in, and a cycle fails in every order.
 *
 * Every implicated key is included regardless of the table order the batch
 * happens to have, including keys whose owning AND referenced tables are both
 * being dropped, and including cycles. `sortOperations` then puts every
 * `dropForeignKey` (priority 2) ahead of every `dropTable` (priority 7).
 *
 * Drivers that cannot `ALTER TABLE ... DROP CONSTRAINT` keep their operations
 * byte-identical: SQLite and LibSQL hold foreign keys inline and rebuild tables
 * instead, so an explicit drop is not a statement they can emit.
 */
export function materializeDroppedTableForeignKeys(
  operations: DiffOperation[],
  current: SchemaSnapshot,
  migrationDriver: MigrationDriver
): DiffOperation[] {
  if (!migrationDriver.capabilities.supportsAddForeignKeyViaAlter) {
    return operations;
  }

  const droppedTables = new Set<string>();
  const plannedDrops = new Set<string>();
  for (const op of operations) {
    if (op.type === "dropTable") {
      droppedTables.add(op.tableName);
    } else if (op.type === "dropForeignKey") {
      plannedDrops.add(`${op.tableName} ${op.fkName}`);
    }
  }
  if (droppedTables.size === 0) {
    return operations;
  }

  const materialized: DiffOperation[] = [];
  for (const table of current.tables) {
    for (const fk of table.foreignKeys) {
      const implicated =
        droppedTables.has(table.name) || droppedTables.has(fk.referencedTable);
      if (implicated && !plannedDrops.has(`${table.name} ${fk.name}`)) {
        materialized.push({
          type: "dropForeignKey",
          tableName: table.name,
          fkName: fk.name,
        });
      }
    }
  }

  return materialized.length === 0
    ? operations
    : [...materialized, ...operations];
}

/**
 * One compile-order owner for generated schema programs. Generate and push
 * both hand this result to the compiler, and nothing sorts it afterwards. Do
 * not lift, materialize or order drops at a second call site. Drops are
 * ordered last, once every foreign-key removal the program makes is known;
 * then the views around the whole of it, once every table change is known.
 */
export function prepareSchemaProgram(
  operations: DiffOperation[],
  current: SchemaSnapshot,
  desired: SchemaSnapshot,
  migrationDriver: MigrationDriver
): DiffOperation[] {
  return withViewReplacements(
    orderTableDrops(
      materializeDroppedTableForeignKeys(
        extractForwardReferenceForeignKeys(operations, migrationDriver),
        current,
        migrationDriver
      ),
      current
    ),
    current,
    desired,
    // SQLite changes a column, a key or a constraint by rebuilding the table.
    migrationDriver.dialect === "sqlite",
    // SurrealDB stores a foreign key's column as a record link, so adding or
    // dropping one changes what a view's filter on it compares (measured).
    migrationDriver.dialect === "surrealql"
  );
}

// =============================================================================
// MIGRATION FILE UTILITIES
// =============================================================================

/**
 * Generate a migration name based on the operations.
 */
export function generateMigrationName(operations: DiffOperation[]): string {
  if (operations.length === 0) {
    return "empty";
  }

  const primaryOp = operations[0];
  if (!primaryOp) {
    return "migration";
  }

  switch (primaryOp.type) {
    case "createTable":
      return operations.length === 1
        ? `create-${primaryOp.table.name}`
        : "initial";
    case "dropTable":
      return `drop-${primaryOp.tableName}`;
    case "addColumn":
      return `add-${primaryOp.column.name}-to-${primaryOp.tableName}`;
    case "dropColumn":
      return `drop-${primaryOp.columnName}-from-${primaryOp.tableName}`;
    case "renameTable":
      return `rename-${primaryOp.from}-to-${primaryOp.to}`;
    case "renameColumn":
      return `rename-${primaryOp.from}-to-${primaryOp.to}`;
    case "createIndex":
      return `add-index-${primaryOp.index.name}`;
    case "dropIndex":
      return `drop-index-${primaryOp.indexName}`;
    case "addForeignKey":
      return `add-fk-${primaryOp.fk.name}`;
    case "dropForeignKey":
      return `drop-fk-${primaryOp.fkName}`;
    case "createEnum":
      return `create-enum-${primaryOp.enumDef.name}`;
    case "dropEnum":
      return `drop-enum-${primaryOp.enumName}`;
    case "alterEnum":
      return `alter-enum-${primaryOp.enumName}`;
    case "createView":
      return operations.every((operation) => operation.type === "createView")
        ? `create-view-${primaryOp.view.name}`
        : "migration";
    case "dropView":
      return `drop-view-${primaryOp.viewName}`;
    default:
      return "migration";
  }
}
