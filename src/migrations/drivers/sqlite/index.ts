import { SQLiteAdapter } from "@adapters/databases/sqlite/sqlite-adapter";
import { nativeTypeFor } from "@schema/scalars/native-types";
import { idStorageOf } from "@schema/scalars/string/id-domain";
import type { IdDomain } from "@validation/primitives/id-codec";
import { isDestructiveOperation } from "../../differ";
/**
 * SQLite Migration Driver
 *
 * Implements the MigrationDriver interface for SQLite databases.
 * Uses table recreation for operations SQLite doesn't support natively.
 */

import type { Scalar, ScalarState } from "@schema/scalars";
import { sqliteDateTimePhysicalForm } from "@schema/scalars/datetime/physical";
import { encodePhysicalDateTime } from "@validation/primitives/datetime-physical-codec";
import { sameDecimalDescriptor } from "@validation/primitives/decimal-codec";
import { validateIsoTime } from "@validation/primitives/iso";
import {
  SQLITE_ABORT,
  sqliteDateTimeCopyExpression,
  sqliteDateTimeTargetRequiresRecreation,
} from "../../../adapters/databases/sqlite/storage/datetime";
import {
  sqliteDecimalCheck,
  sqliteDecimalCopyExpression,
} from "../../../adapters/databases/sqlite/storage/decimal";
import {
  sqliteFts5TableName,
  sqliteFts5TriggerNames,
} from "../../../adapters/databases/sqlite/storage/fts5";
import {
  SQLITE_GEO_POINT_TYPE,
  sqliteGeoPointCarrier,
  sqliteGeoPointCheck,
  sqliteGeoPointEncoding,
} from "../../../adapters/databases/sqlite/storage/geo-point";
import { MigrationError, VibORMErrorCode } from "../../../errors";
import { autoViewObjectName } from "../../../schema/view/auto-names";
import {
  decimalConversionRequired,
  describeDecimalDomain,
  sqliteDecimalStorageKind,
} from "../../decimal";
import { foreignKeyPragmasCannotBeLifted } from "../../foreign-keys";
import { formatGeneratedColumnMarker } from "../../generated-column";
import { applyNativeRename } from "../../native-rename";
import {
  RAW_INDEX_MARKER_PREFIX,
  rawIndexMarker,
  refuseRawIndexStatement,
  renderRawIndex,
} from "../../raw-index";
import { canonicalizeSqliteStorage } from "../../sqlite-storage-audit";
import { readExecutableStatements } from "../../statement-safety";
import type {
  AutoViewStorage,
  ColumnDef,
  DiffOperation,
  SchemaSnapshot,
  TableDef,
  ViewDef,
} from "../../types";
import type { MigrationOperationV1 } from "../../v1-types";
import { viewMarker } from "../../view";
import type {
  AddColumnOperation,
  AddForeignKeyOperation,
  AddPrimaryKeyOperation,
  AddUniqueConstraintOperation,
  AdoptionHazard,
  AlterColumnOperation,
  AlterEnumOperation,
  CreateEnumOperation,
  CreateIndexOperation,
  CreateTableOperation,
  DDLContext,
  DropColumnOperation,
  DropEnumOperation,
  DropForeignKeyOperation,
  DropIndexOperation,
  DropPrimaryKeyOperation,
  DropTableOperation,
  DropUniqueConstraintOperation,
  RenameColumnOperation,
  RenameTableOperation,
  SqlViewWriter,
} from "../base";
import { SqlMigrationDriver } from "../sql";
import type { MigrationCapabilities } from "../types";
import { sqliteControlDialect } from "./control";
import { introspect } from "./introspect";
import { sqliteLockBridge } from "./lock-bridge";
import {
  SQLITE_CAPABILITIES,
  sqliteAdoptionHazards,
  sqlitePreflightSchemaRequirements,
  sqliteRunWithForeignKeysLifted,
} from "./runtime";
import { getSQLiteType } from "./type-mapping";

const COMPUTED_DEFAULT_PREFIX = /^(?:CURRENT_(?:TIME|DATE|TIMESTAMP)|\()/i;

const SQLITE_AUTOINDEX_PREFIX = "sqlite_autoindex_";

/** The name a recreation builds its replacement under before the swap. */
const RECREATION_PREFIX = "__new_";
const COLUMN_CHECK = /\s+CHECK\s*\(/;
const TEXT_AFFINITY = /CHAR|CLOB|TEXT/;
const REAL_AFFINITY = /REAL|FLOA|DOUB/;

/** SQLite's declared-type affinity rules; a column CHECK is not part of the type name. */
function sqliteAffinity(type: string): string {
  const name = type.toUpperCase().split(COLUMN_CHECK)[0]!.trim();
  if (name.includes("INT")) return "INTEGER";
  if (TEXT_AFFINITY.test(name)) return "TEXT";
  if (name === "" || name.includes("BLOB")) return "BLOB";
  if (REAL_AFFINITY.test(name)) return "REAL";
  return "NUMERIC";
}

/**
 * The storage class a column type change converts copied values into, or
 * `undefined` when the copy keeps them as they are.
 *
 * Only a change of affinity into INTEGER, REAL or TEXT is guarded, because
 * SQLite converts into them silently and partially: an INTEGER column keeps
 * 'twelve' as TEXT and 1.5 as REAL, and a REAL one rounds an integer past
 * 2^53. A BLOB target stores values verbatim, and NUMERIC is the JSON
 * container's, whose CAST would read every JSON object as 0.
 */
export function sqliteConvertingAffinity(
  from: ColumnDef,
  to: ColumnDef
): "INTEGER" | "REAL" | "TEXT" | undefined {
  const target = sqliteAffinity(to.type);
  if (target === sqliteAffinity(from.type)) return undefined;
  return target === "INTEGER" || target === "REAL" || target === "TEXT"
    ? target
    : undefined;
}

function sqliteEnumCheckType(
  columnName: string,
  values: readonly string[]
): string {
  const escapedValues = values
    .map((v) => `'${v.replace(/'/g, "''")}'`)
    .join(", ");
  const escapedColumn = `"${columnName.replace(/"/g, '""')}"`;
  return `TEXT CHECK(${escapedColumn} IN (${escapedValues}))`;
}

/**
 * One preceding operation of the batch, applied to the table definition a later
 * recreation will rebuild. `SQLite3MigrationDriver.getCurrentTable` explains
 * why the introspected definition alone is not enough, and what each list costs
 * when it is left behind.
 */
function applyToTable(table: TableDef, op: DiffOperation): TableDef {
  if (op.type === "alterEnum") {
    if (!(op.newValues?.length && op.dependentColumns?.length)) return table;
    const targetCols = new Set(
      op.dependentColumns
        .filter((dep) => dep.tableName === table.name)
        .map((dep) => dep.columnName)
    );
    if (targetCols.size === 0) return table;
    return {
      ...table,
      columns: table.columns.map((column) =>
        targetCols.has(column.name)
          ? { ...column, type: sqliteEnumCheckType(column.name, op.newValues!) }
          : column
      ),
    };
  }
  if (op.type === "dropEnum") {
    if (!op.dependentColumns?.length) return table;
    const targetCols = new Set(
      op.dependentColumns
        .filter((dep) => dep.tableName === table.name)
        .map((dep) => dep.columnName)
    );
    if (targetCols.size === 0) return table;
    return {
      ...table,
      columns: table.columns.map((column) =>
        targetCols.has(column.name) && column.type.includes("CHECK")
          ? { ...column, type: "TEXT" }
          : column
      ),
    };
  }
  if (!("tableName" in op) || op.tableName !== table.name) {
    return table;
  }
  switch (op.type) {
    case "addColumn":
      return { ...table, columns: [...table.columns, op.column] };
    case "dropColumn":
      return {
        ...table,
        columns: table.columns.filter(
          (column) => column.name !== op.columnName
        ),
      };
    case "alterColumn":
      return {
        ...table,
        columns: table.columns.map((column) =>
          column.name === op.columnName ? op.to : column
        ),
      };
    case "createIndex":
      return { ...table, indexes: [...table.indexes, op.index] };
    case "dropIndex":
      return {
        ...table,
        indexes: table.indexes.filter((index) => index.name !== op.indexName),
      };
    case "addForeignKey":
      return { ...table, foreignKeys: [...table.foreignKeys, op.fk] };
    case "dropForeignKey":
      return {
        ...table,
        foreignKeys: table.foreignKeys.filter((fk) => fk.name !== op.fkName),
      };
    case "addUniqueConstraint":
      return {
        ...table,
        uniqueConstraints: [...table.uniqueConstraints, op.constraint],
      };
    case "dropUniqueConstraint":
      return {
        ...table,
        uniqueConstraints: table.uniqueConstraints.filter(
          (constraint) => constraint.name !== op.constraintName
        ),
      };
    case "addPrimaryKey":
      return { ...table, primaryKey: op.primaryKey };
    case "dropPrimaryKey":
      return { ...table, primaryKey: undefined };
    default:
      // `dropTable` is the only remaining operation that names this table, and
      // nothing rebuilds a table the same batch dropped.
      return table;
  }
}

/**
 * The schema-level table set after every preceding operation in the batch.
 *
 * Per-table replay cannot see a table created earlier in the same batch, and
 * retaining a dropped table invents relations the database no longer has.
 * This owner first evolves membership, then applies each operation's local and
 * inbound effects to every table that exists at that point.
 */
function replaySchemaTables(
  tables: readonly TableDef[],
  operations: readonly DiffOperation[]
): TableDef[] {
  let replayed = [...tables];
  for (const operation of operations) {
    if (operation.type === "createTable") {
      replayed = [...replayed, operation.table];
      continue;
    }
    if (operation.type === "dropTable") {
      replayed = replayed.filter((table) => table.name !== operation.tableName);
      continue;
    }
    if (operation.type === "renameTable" || operation.type === "renameColumn") {
      replayed = applyNativeRename({ tables: replayed }, operation).tables;
      continue;
    }
    replayed = replayed.map((table) => applyToTable(table, operation));
  }
  return replayed;
}

/** Whether a table carries an outbound FK or is the target of an inbound FK. */
export function sqliteTableBearsRelations(
  tableName: string,
  tables: readonly TableDef[],
  rebuiltTable?: TableDef,
  precedingOperations: readonly DiffOperation[] = []
): boolean {
  if (rebuiltTable && rebuiltTable.foreignKeys.length > 0) return true;
  const replayed = replaySchemaTables(tables, precedingOperations);
  for (const table of replayed) {
    if (table.name === tableName && table.foreignKeys.length > 0) return true;
    if (
      table.foreignKeys.some(
        (foreignKey) => foreignKey.referencedTable === tableName
      )
    ) {
      return true;
    }
  }
  return false;
}

/**
 * SQLite3 Migration Driver
 *
 * Handles migrations for better-sqlite3 and similar synchronous SQLite drivers.
 * Uses table recreation for operations SQLite doesn't support natively:
 * - ALTER COLUMN (type, default, NOT NULL changes)
 * - ADD/DROP FOREIGN KEY
 * - ADD/DROP PRIMARY KEY
 *
 * LibSQL extends this class and overrides methods for operations it supports.
 */
export class SQLite3MigrationDriver extends SqlMigrationDriver {
  readonly dialect = "sqlite" as const;
  override readonly controlDialect = sqliteControlDialect;
  override readonly sqliteLockBridge = sqliteLockBridge;

  override viewWriter(): SqlViewWriter {
    return {
      dialect: this.dialect,
      adapter: new SQLiteAdapter(),
      columns: this,
    };
  }
  readonly driverName: string = "sqlite3";

  /**
   * Three triggers on the source, each its statements then the marker in a
   * comment before its `END` (kept by the catalog, measured on SQLite 3.51).
   * SQLite has no `IF`: the statements for `NEW` after an update carry the
   * test that the key moved. An update fires them only where a column the
   * view reads changed. A cascade fires them (measured, a self-reference
   * included), and there is one writer at a time, so nothing crosses.
   */
  protected override autoViewKeepers(
    view: ViewDef,
    storage: AutoViewStorage,
    context: DDLContext
  ): string[] {
    const quote = (name: string) => this.escapeIdentifier(name);
    const source = this.tableRef(storage.source, context.destination);
    const differ = (columns: readonly string[]) =>
      columns
        .map((column) => `OLD.${quote(column)} IS NOT NEW.${quote(column)}`)
        .join(" OR ");
    const marker = `/* ${viewMarker(view.hash)} */`;
    const trigger = (suffix: string, event: string, statements: string[]) =>
      `CREATE TRIGGER ${quote(autoViewObjectName(view.name, suffix))} AFTER ${event} ON ${source}${
        suffix === "_u" ? ` WHEN ${differ(storage.reads)}` : ""
      } BEGIN\n${statements.map((statement) => `  ${statement};\n`).join("")}  ${marker}\nEND`;
    return [
      trigger(
        "_i",
        "INSERT",
        this.autoViewRecompute(view, storage, "NEW", context)
      ),
      trigger("_u", `UPDATE OF ${storage.reads.map(quote).join(", ")}`, [
        ...this.autoViewRecompute(view, storage, "OLD", context),
        ...this.autoViewRecompute(
          view,
          storage,
          "NEW",
          context,
          ` AND (${differ(storage.sourceKey)})`
        ),
      ]),
      trigger(
        "_d",
        "DELETE",
        this.autoViewRecompute(view, storage, "OLD", context)
      ),
    ];
  }

  override finalizeTable(table: TableDef): TableDef {
    const increments = table.columns.filter((column) => column.autoIncrement);
    if (
      increments.length > 0 &&
      (increments.length !== 1 ||
        table.primaryKey?.columns.length !== 1 ||
        table.primaryKey.columns[0] !== increments[0]!.name ||
        increments[0]!.type.toUpperCase() !== "INTEGER" ||
        increments[0]!.nullable)
    ) {
      throw new MigrationError(
        `SQLite table "${table.name}" requires AUTOINCREMENT on the sole non-null INTEGER primary key.`,
        VibORMErrorCode.INVALID_INPUT,
        { meta: { table: table.name } }
      );
    }
    // SQLite FTS5 does not persist a language tag; strip language on fulltext
    // indexes so portable schemas with `{ type: "fulltext", language }` do not
    // drift on subsequent pushes.
    if (
      table.indexes.some(
        (idx) => idx.type === "fulltext" && idx.language !== undefined
      )
    ) {
      return {
        ...table,
        indexes: table.indexes.map((idx) =>
          idx.type === "fulltext" && idx.language !== undefined
            ? { ...idx, language: undefined }
            : idx
        ),
      };
    }
    return table;
  }

  override getIrreversibleRollbackReason(
    operation: DiffOperation
  ): string | undefined {
    if (
      operation.type === "alterColumn" &&
      sqliteGeoPointEncoding(operation.from) === "binary64" &&
      sqliteGeoPointEncoding(operation.to) === "legacy"
    ) {
      return `Rollback cannot downgrade GeoPoint "${operation.tableName}.${operation.columnName}" to legacy CHECK; author manual transition.`;
    }
    return super.getIrreversibleRollbackReason(operation);
  }

  readonly capabilities: MigrationCapabilities = SQLITE_CAPABILITIES;

  // ===========================================================================
  // INTROSPECTION
  // ===========================================================================

  /** A trigger on the table, and what its stored definition declares beyond the snapshot. */
  override adoptionHazards(
    tables: readonly string[],
    executeRaw: Parameters<typeof introspect>[0]
  ): Promise<readonly AdoptionHazard[]> {
    return sqliteAdoptionHazards(tables, executeRaw);
  }

  /**
   * Also refuses, by name, every trigger and view a table recreation in
   * `program` would lose.
   */
  override preflightSchemaRequirements(
    snapshots: readonly SchemaSnapshot[],
    executeRaw: Parameters<typeof introspect>[0],
    program: readonly string[]
  ): Promise<boolean> {
    return sqlitePreflightSchemaRequirements(snapshots, executeRaw, program);
  }

  introspect(
    executeRaw: Parameters<typeof introspect>[0]
  ): Promise<SchemaSnapshot> {
    return introspect(
      executeRaw,
      this.target?.tables,
      this.sqliteMigrationCapability?.reservedTablePrefixes
    );
  }

  // ===========================================================================
  // TYPE MAPPING
  // ===========================================================================

  mapScalarType(
    scalar: Scalar,
    scalarState: ScalarState,
    idDomain?: IdDomain
  ): string {
    const declaration = scalar["~"].nativeType;

    // See the PostgreSQL driver: one storage owner, override included.
    const idStorage =
      idDomain === undefined || scalarState.array === true
        ? undefined
        : idStorageOf(idDomain, declaration, "sqlite");
    if (idStorage) return idStorage.columnType;

    // SQLite has no native list type. A native declaration can describe one
    // scalar member only; every list keeps its container below.
    const nativeType = nativeTypeFor(declaration, "sqlite");
    if (nativeType && !scalarState.array) {
      return nativeType.type;
    }

    // Use centralized type mapping
    return getSQLiteType({
      type: scalarState.type,
      array: scalarState.array,
      decimal: scalarState.decimal,
    });
  }

  override getDefaultExpression(
    scalar: Scalar,
    scalarState: ScalarState
  ): string | undefined {
    if (
      scalarState.type === "datetime" &&
      scalarState.autoGenerate?.kind === "now"
    ) {
      const form = sqliteDateTimePhysicalForm(scalar["~"].nativeType);
      if (form === "julianDay") return "(julianday('now'))";
      if (form === "epochMillis")
        return "(CAST(strftime('%s','now') AS INTEGER) * 1000 + CAST(substr(strftime('%f','now'),4,3) AS INTEGER))";
      return "(strftime('%Y-%m-%dT%H:%M:%fZ','now'))";
    }
    if (scalarState.autoGenerate?.kind === "now") {
      if (scalarState.type === "date") return "(strftime('%Y-%m-%d','now'))";
      if (scalarState.type === "time") return "(strftime('%H:%M:%f','now'))";
    }
    const defaultValue =
      scalarState.hasDefault &&
      !scalarState.autoGenerate &&
      !scalarState.array &&
      (scalarState.type === "datetime" || scalarState.type === "time")
        ? this.literalDefaultValue(scalarState)
        : undefined;
    if (
      scalarState.type === "datetime" &&
      scalarState.array !== true &&
      scalarState.autoGenerate === undefined &&
      scalarState.hasDefault &&
      typeof defaultValue === "string"
    ) {
      const form = sqliteDateTimePhysicalForm(scalar["~"].nativeType);
      const physical = encodePhysicalDateTime(defaultValue, form);
      return typeof physical === "string"
        ? this.escapeValue(physical)
        : String(physical);
    }
    if (
      scalarState.type === "time" &&
      !scalarState.array &&
      !scalarState.autoGenerate &&
      scalarState.hasDefault &&
      typeof defaultValue === "string"
    ) {
      const canonical = validateIsoTime(defaultValue);
      if (!("value" in canonical))
        throw new MigrationError(
          "Invalid Time literal default",
          VibORMErrorCode.MIGRATION_INVALID_STATE
        );
      return this.escapeValue(canonical.value);
    }
    return super.getDefaultExpression(scalar, scalarState);
  }

  // Override formatBooleanDefault for SQLite's 1/0 representation

  /**
   * SQLite uses 1/0 for boolean values instead of true/false.
   */
  protected override formatBooleanDefault(value: boolean): string {
    return value ? "1" : "0";
  }

  getEnumColumnType(
    _tableName: string,
    columnName: string,
    values: string[]
  ): string {
    // SQLite uses TEXT with CHECK constraint for enum validation
    return sqliteEnumCheckType(columnName, values);
  }

  // ===========================================================================
  // HELPER: Column Definition
  // ===========================================================================

  protected generateColumnDef(column: ColumnDef, _context: DDLContext): string {
    // SQLite auto-increment only works with INTEGER PRIMARY KEY
    // Validate that autoIncrement columns use INTEGER type
    if (column.autoIncrement && column.type.toUpperCase() !== "INTEGER") {
      throw new MigrationError(
        `SQLite AUTOINCREMENT requires INTEGER; column "${column.name}" has "${column.type}".`,
        VibORMErrorCode.INVALID_INPUT,
        {
          meta: { column: column.name, type: column.type, autoIncrement: true },
        }
      );
    }

    if (column.autoIncrement) {
      return `${this.escapeIdentifier(column.name)} INTEGER PRIMARY KEY AUTOINCREMENT`;
    }

    const parts: string[] = [this.escapeIdentifier(column.name), column.type];

    if (column.generated) {
      if (!column.generated.expression) {
        throw new MigrationError(
          `Generated column "${column.name}" has no SQL expression to emit.`,
          VibORMErrorCode.MIGRATION_INVALID_STATE,
          { meta: { column: column.name } }
        );
      }
      parts.push(
        `GENERATED ALWAYS AS (${column.generated.expression}) ${column.generated.stored ? "STORED" : "VIRTUAL"}`
      );
    }

    if (!column.nullable) {
      parts.push("NOT NULL");
    }

    if (column.default !== undefined && !column.generated) {
      parts.push(`DEFAULT ${column.default}`);
    }

    if (column.generated) {
      parts.push(`/* ${formatGeneratedColumnMarker(column.generated)} */`);
    }

    if (column.type.toUpperCase() === SQLITE_GEO_POINT_TYPE) {
      parts.push(
        sqliteGeoPointCheck(
          column,
          (name) => this.escapeIdentifier(name),
          sqliteGeoPointEncoding(column)
        )
      );
    }

    // The reserved decimal CHECK is a DERIVED render of the column's own
    // descriptor, emitted as a column CONSTRAINT beside the type — never
    // folded INTO `column.type`. `getEnumColumnType` above does fold its CHECK
    // into the type, and the measured cost is a full table recreation on every
    // push forever: `PRAGMA table_info.type` reports only the `type-name`
    // production, so the desired `TEXT CHECK(...)` never equals the
    // introspected `TEXT`. A named constraint reads back out of
    // `sqlite_master.sql` instead, which is where introspection recovers the
    // descriptor from.
    const kind = sqliteDecimalStorageKind(column);
    if (column.decimal && kind) {
      parts.push(
        sqliteDecimalCheck(column, column.decimal, kind, (name) =>
          this.escapeIdentifier(name)
        )
      );
    }

    return parts.join(" ");
  }

  // ===========================================================================
  // TABLE RECREATION
  // ===========================================================================

  /**
   * Generates SQL for table recreation.
   * This is the Drizzle-style pattern for operations SQLite doesn't support.
   *
   * Steps:
   * 1. PRAGMA foreign_keys=OFF
   * 2. Create new table with desired schema
   * 3. Copy data from old table (using explicit column mapping by name)
   * 4. Drop old table
   * 5. Rename new table
   * 6. Recreate indexes
   * 7. PRAGMA foreign_keys=ON
   *
   * @param tableName - The table to recreate
   * @param newTable - The new table definition
   * @param currentTable - The current table definition (required for safe column mapping)
   * @param columnRenames - Optional map of old column name to new column name
   */
  protected compileTableRecreation(
    tableName: string,
    newTable: TableDef,
    currentTable: TableDef,
    context: DDLContext,
    columnRenames?: Map<string, string>,
    valueExpressions?: ReadonlyMap<string, string>
  ): string[] {
    const statements: string[] = [];
    const tempName = `${RECREATION_PREFIX}${tableName}`;
    const currentColumns = new Map(
      currentTable.columns.map((column) => [column.name, column])
    );
    const sourceNames = new Map<string, string>();
    for (const [oldName, newName] of columnRenames ?? []) {
      sourceNames.set(newName, oldName);
    }
    const usesCorrelatedListCopy = newTable.columns.some((column) => {
      const sourceName = sourceNames.get(column.name) ?? column.name;
      return (
        this.decimalConversionKind(currentColumns.get(sourceName), column) ===
        "list"
      );
    });
    // A list conversion opens correlated `json_each` tables whose ten virtual
    // column names are ordinary legal user column names. Every outer read is
    // qualified through this one statement-local alias so `"value"`, `"key"`,
    // and their siblings cannot be captured by the inner table. Ordinary and
    // scalar-only recreations retain their original unaliased SQL.
    const sourceAlias = "__viborm_source";

    // 1. Disable foreign keys
    statements.push("PRAGMA foreign_keys=OFF");

    // 2. Create new table
    statements.push(
      this.generateCreateTableDef({ ...newTable, name: tempName }, context)
    );

    // 3. Copy data - EXPLICIT column mapping by NAME, not position
    // Build a set of current column names for quick lookup
    // For each column in the new table, find the corresponding source column.
    // `source` is an EXPRESSION, not an identifier: a decimal column whose
    // declared domain moved is converted here, inside the database, on the way
    // across.
    const copyColumns: Array<{ source: string; target: string }> = [];

    for (const col of newTable.columns) {
      if (col.generated) continue;
      const sourceName = sourceNames.get(col.name) ?? col.name;

      // Only copy if source column exists in current table
      const currentColumn = currentColumns.get(sourceName);
      if (currentColumn !== undefined) {
        const source = usesCorrelatedListCopy
          ? `${this.escapeIdentifier(sourceAlias)}.${this.escapeIdentifier(sourceName)}`
          : this.escapeIdentifier(sourceName);
        copyColumns.push({
          source:
            valueExpressions?.get(col.name) ??
            this.copySourceExpression(
              tableName,
              sourceName,
              currentColumn,
              col,
              source
            ),
          target: col.name,
        });
      } else if (!col.nullable && col.default === undefined) {
        // New NOT NULL column without default - INSERT will fail
        throw new MigrationError(
          `Cannot add NOT NULL column "${col.name}" without default during table recreation.`,
          VibORMErrorCode.FEATURE_NOT_SUPPORTED
        );
      }
      // New columns with defaults or nullable will get their default/NULL values
    }

    if (copyColumns.length > 0) {
      const selectCols = copyColumns.map((c) => c.source).join(", ");
      const insertCols = copyColumns
        .map((c) => this.escapeIdentifier(c.target))
        .join(", ");

      statements.push(
        `INSERT INTO ${this.escapeIdentifier(tempName)} (${insertCols}) ` +
          `SELECT ${selectCols} FROM ${this.escapeIdentifier(tableName)}` +
          (usesCorrelatedListCopy
            ? ` AS ${this.escapeIdentifier(sourceAlias)}`
            : "")
      );
    }

    // 3b. Preserve historical AUTOINCREMENT high-water mark before DROP TABLE
    // removes the source table's sqlite_sequence row (so deleted highest IDs
    // are never reused after a rebuild, including on empty tables).
    if (
      currentTable.columns.some((col) => col.autoIncrement) &&
      newTable.columns.some((col) => col.autoIncrement)
    ) {
      const oldName = this.escapeValue(tableName);
      const newName = this.escapeValue(tempName);
      statements.push(
        `UPDATE "sqlite_sequence" SET "seq" = MAX("seq", COALESCE((SELECT "seq" FROM "sqlite_sequence" WHERE "name" = ${oldName}), 0)) WHERE "name" = ${newName}`,
        `INSERT INTO "sqlite_sequence" ("name", "seq") SELECT ${newName}, "seq" FROM "sqlite_sequence" WHERE "name" = ${oldName} AND NOT EXISTS (SELECT 1 FROM "sqlite_sequence" WHERE "name" = ${newName})`
      );
    }

    // 4. Drop existing FTS5 virtual tables (DROP TABLE drops triggers, not virtual tables)
    for (const idx of currentTable.indexes) {
      if (idx.type === "fulltext") {
        const dropped = this.generateDropIndex(
          { type: "dropIndex", tableName, indexName: idx.name },
          context
        );
        if (typeof dropped === "string") statements.push(dropped);
        else statements.push(...dropped);
      }
    }

    // 4b. Drop old table
    statements.push(`DROP TABLE ${this.escapeIdentifier(tableName)}`);

    // 5. Rename new table
    statements.push(
      `ALTER TABLE ${this.escapeIdentifier(tempName)} RENAME TO ${this.escapeIdentifier(tableName)}`
    );

    // 6. Recreate indexes (they were dropped with the old table)
    for (const idx of newTable.indexes) {
      const created = this.generateCreateIndex(
        { type: "createIndex", tableName, index: idx },
        context
      );
      if (typeof created === "string") statements.push(created);
      else statements.push(...created);
    }

    // 7. Re-enable foreign keys
    statements.push("PRAGMA foreign_keys=ON");

    return this.filterStatements(statements);
  }

  /**
   * What the recreation SELECTs for one column of the rebuilt table.
   *
   * Ordinarily the column itself. When the column's declared decimal domain
   * moved, it is the conversion expression instead: SQLite stores the unscaled
   * coefficient, so a scale change makes every stored integer mean a different
   * number until it is rescaled, and the whole conversion runs inside the
   * database because the rebuild is one `INSERT ... SELECT` this process never
   * reads a row of.
   *
   * A change that moves the STORAGE SHAPE — a scalar becoming a list, or the
   * other way — gets no conversion and no second guard: the value is copied as
   * it stands and the target column's own reserved CHECK refuses it, which
   * aborts the rebuild inside its transaction and leaves the old table exactly
   * as it was.
   *
   * A source column that declares NO domain is the third case, and it is a
   * conversion too. An `INTEGER` holding logical integers, adopted as
   * `decimal(p,s)`, has to become a coefficient: copied as it stands, `123`
   * would silently start reading as 1.23. Only that one adoption is converted.
   * A TEXT source or a list target has no proven logical scale, and SQLite can
   * coerce numeric text after the copy, so every other unmarked source refuses
   * here before the recreation exists.
   *
   * A decimal column leaving its domain is descaled the same way, by
   * `descaledDecimalSource`.
   *
   * A column with no decimal or DateTime target whose type changes affinity
   * (`sqliteConvertingAffinity`) is converted with a `CAST` that must compare
   * equal to the source under SQLite's own rules. A value that does not —
   * 'twelve' or 1.5 into INTEGER, a BLOB into TEXT — aborts the rebuild like
   * an inexact DateTime instead of being stored unconverted.
   */
  private copySourceExpression(
    tableName: string,
    sourceName: string,
    currentColumn: ColumnDef | undefined,
    targetColumn: ColumnDef,
    source: string
  ): string {
    if (
      targetColumn.geoPointEncoding === "binary64" &&
      currentColumn !== undefined &&
      sqliteGeoPointEncoding(currentColumn) === "legacy"
    ) {
      return `CASE WHEN ${source} IS NULL THEN NULL ELSE ${sqliteGeoPointCarrier(source)} END`;
    }
    const dateTime = targetColumn.dateTime;
    if (dateTime !== undefined) {
      const sourceForm = this.sqliteDateTimeSourceForm(currentColumn);
      if (sourceForm === undefined) {
        const sourceDomain =
          currentColumn?.decimal === undefined
            ? `${currentColumn?.type ?? "unknown"} storage`
            : `a fixed-decimal domain at ${describeDecimalDomain(currentColumn.decimal)}`;
        throw new MigrationError(
          `Cannot adopt ${sourceDomain} on "${tableName}"."${sourceName}" as SQLite DateTime; use a manual migration.`,
          VibORMErrorCode.FEATURE_NOT_SUPPORTED,
          {
            meta: {
              table: tableName,
              column: sourceName,
              feature: "SQLite DateTime storage conversion",
              dialect: "sqlite",
            },
          }
        );
      }
      return sqliteDateTimeCopyExpression(
        source,
        sourceForm,
        dateTime,
        currentColumn?.dateTime !== undefined
      );
    }

    const to = targetColumn.decimal;
    const targetKind = sqliteDecimalStorageKind(targetColumn);
    const from = currentColumn?.decimal;
    if (to === undefined && currentColumn !== undefined && from !== undefined) {
      return this.descaledDecimalSource(
        tableName,
        sourceName,
        { ...currentColumn, decimal: from },
        targetColumn.type,
        source
      );
    }
    if (to === undefined || targetKind === undefined) {
      const affinity =
        currentColumn && sqliteConvertingAffinity(currentColumn, targetColumn);
      return affinity === undefined
        ? source
        : `CASE WHEN ${source} IS NULL THEN NULL WHEN CAST(${source} AS ${affinity}) = ${source} THEN CAST(${source} AS ${affinity}) ELSE ${SQLITE_ABORT} END`;
    }

    if (from === undefined) {
      const adopting =
        targetKind === "scalar" &&
        currentColumn?.type.toUpperCase() === "INTEGER";
      if (!adopting) {
        throw new MigrationError(
          `Cannot adopt ${currentColumn?.type ?? "unknown"} on "${tableName}"."${sourceName}" as fixed-decimal ${targetKind}; only scalar INTEGER adopts automatically.`,
          VibORMErrorCode.FEATURE_NOT_SUPPORTED,
          {
            meta: {
              table: tableName,
              column: sourceName,
              feature: "decimal storage adoption",
              dialect: "sqlite",
            },
          }
        );
      }
      return sqliteDecimalCopyExpression(source, undefined, to, "scalar");
    }
    if (sameDecimalDescriptor(from, to)) return source;
    const conversionKind = this.decimalConversionKind(
      currentColumn,
      targetColumn
    );
    if (conversionKind === undefined) return source;
    return sqliteDecimalCopyExpression(source, from, to, conversionKind);
  }

  /**
   * A fixed-decimal source copied into a column that declares no domain.
   *
   * SQLite stores the scaled coefficient, so the value is descaled on the way
   * across: 1.23 at scale 2 is stored as 123 and must not read back as 123.
   * Only an INTEGER target holds the result exactly, and a value with a
   * fraction — or a stored value that is no coefficient at all — aborts the
   * rebuild through `SQLITE_ABORT`. The decimal copy helper guards the same
   * way, but its sentinel relies on a reserved CHECK this target does not
   * carry.
   * Every other target (TEXT, REAL, a list) has no one exact spelling of the
   * value and is refused here, before the recreation exists.
   */
  private descaledDecimalSource(
    tableName: string,
    sourceName: string,
    currentColumn: ColumnDef & { decimal: NonNullable<ColumnDef["decimal"]> },
    targetType: string,
    source: string
  ): string {
    const kind = sqliteDecimalStorageKind(currentColumn);
    if (kind === "scalar" && sqliteAffinity(targetType) === "INTEGER") {
      const factor = 10n ** BigInt(currentColumn.decimal.scale);
      return `CASE WHEN ${source} IS NULL THEN NULL WHEN typeof(${source}) = 'integer' AND ${source} % ${factor} = 0 THEN ${source} / ${factor} ELSE ${SQLITE_ABORT} END`;
    }
    throw new MigrationError(
      `Cannot convert fixed-decimal ${kind ?? "column"} (${describeDecimalDomain(currentColumn.decimal)}) on "${tableName}"."${sourceName}" to ${targetType}; only scalar->INTEGER descales automatically.`,
      VibORMErrorCode.FEATURE_NOT_SUPPORTED,
      {
        meta: {
          table: tableName,
          column: sourceName,
          feature: "decimal storage conversion",
          dialect: "sqlite",
        },
      }
    );
  }

  /** Physical source vocabulary for a target known to be a DateTime. */
  private sqliteDateTimeSourceForm(
    column: ColumnDef | undefined
  ): "text" | "epochMillis" | "julianDay" | undefined {
    if (column?.dateTime !== undefined) return column.dateTime;
    if (column?.decimal !== undefined) return undefined;
    switch (column?.type.toUpperCase()) {
      case "TEXT":
        return "text";
      case "INTEGER":
        return "epochMillis";
      case "REAL":
        return "julianDay";
      default:
        return undefined;
    }
  }

  /** The shared-storage decimal conversion one copied column requires. */
  private decimalConversionKind(
    currentColumn: ColumnDef | undefined,
    targetColumn: ColumnDef
  ): "scalar" | "list" | undefined {
    const from = currentColumn?.decimal;
    const to = targetColumn.decimal;
    if (
      currentColumn === undefined ||
      from === undefined ||
      to === undefined ||
      sameDecimalDescriptor(from, to)
    ) {
      return undefined;
    }
    const targetKind = sqliteDecimalStorageKind(targetColumn);
    if (
      targetKind === undefined ||
      sqliteDecimalStorageKind(currentColumn) !== targetKind
    ) {
      return undefined;
    }
    return targetKind;
  }

  /**
   * Refuses a domain conversion the substrate cannot rebuild safely, BEFORE
   * any statement runs.
   *
   * Every SQLite descriptor change is a table recreation, and a recreation
   * drops and rebuilds the table with foreign-key enforcement disabled. That
   * disable is only real when `PRAGMA foreign_keys=OFF` runs OUTSIDE the
   * transaction — SQLite documents it as a no-op inside one — and the lift is
   * proven only inside a transaction that can roll it back
   * (`foreignKeyPragmasCannotBeLifted`). A driver without one cannot prove it:
   * on D1 the pragma travels inside one native batch and does nothing, so
   * `DROP TABLE` either raises the constraint or silently fires the
   * referential action on every child row.
   *
   * D1 is the shipped case, and plan §7.4 states the prerequisite exactly: a
   * relation-bearing rebuild is admitted only after the foreign-key-safe
   * rebuild is proven across the ten relation shapes. Until then this refuses
   * with the substrate reason rather than shipping an unsafe drop/recreate or
   * a manual shadow-column instruction.
   *
   * Only relation-bearing tables are refused: a table with no reference in
   * either direction has nothing the disabled enforcement could damage, so
   * fresh decimal schemas and ordinary descriptor changes stay available.
   *
   * The question remains conversion-owned: decimal descriptor changes and
   * adoption, decimal carrier renames, and DateTime form/adoption transitions
   * ask this owner. A recreation requested by another column, constraint, key,
   * or enum does not become a domain conversion merely because the same table
   * also contains one of these scalars. General D1 reconstruction safety is an
   * existing migration concern outside this boundary.
   */
  private assertDomainReconstructionAdmitted(
    tableName: string,
    column: ColumnDef,
    table: TableDef,
    context: DDLContext,
    domain: "decimal" | "dateTime"
  ): void {
    let description: string;
    let feature: string;
    if (domain === "decimal") {
      if (column.decimal === undefined) return;
      description = `a fixed-decimal column at ${describeDecimalDomain(column.decimal)}`;
      feature = "decimal descriptor conversion";
    } else {
      if (column.dateTime === undefined) return;
      description = `a SQLite DateTime column in ${column.dateTime} storage`;
      feature = "SQLite DateTime storage conversion";
    }
    const driver = this.executionDriver;
    if (!(driver && foreignKeyPragmasCannotBeLifted(driver))) return;
    if (
      !sqliteTableBearsRelations(
        tableName,
        context.currentSchema?.tables ?? [],
        table,
        context.precedingOperations
      )
    ) {
      return;
    }
    throw new MigrationError(
      `Rebuilding "${tableName}"."${column.name}" (${description}) with relations on "${driver.driverName}" requires transactions.`,
      VibORMErrorCode.FEATURE_NOT_SUPPORTED,
      {
        meta: {
          driver: driver.driverName,
          table: tableName,
          column: column.name,
          feature,
        },
      }
    );
  }

  /**
   * Helper to generate CREATE TABLE DDL without indexes
   */
  protected generateCreateTableDef(
    table: TableDef,
    context: DDLContext
  ): string {
    const parts: string[] = [];

    // Columns
    for (const col of table.columns) {
      parts.push(this.generateColumnDef(col, context));
    }

    // Primary key (if composite or not INTEGER autoincrement)
    if (table.primaryKey) {
      const isSingleIntegerPK =
        table.primaryKey.columns.length === 1 &&
        table.columns.find(
          (c) =>
            c.name === table.primaryKey!.columns[0] &&
            c.type.toUpperCase() === "INTEGER" &&
            c.autoIncrement
        );

      if (!isSingleIntegerPK) {
        const pkCols = table.primaryKey.columns
          .map((c) => this.escapeIdentifier(c))
          .join(", ");
        parts.push(`PRIMARY KEY (${pkCols})`);
      }
    }

    // Unique constraints. One read back from the live table has SQLite's own
    // `sqlite_autoindex_<table>_<n>` for a name, which a recreation must not
    // carry into the new table: it is written unnamed, as SQLite reports it.
    for (const uq of table.uniqueConstraints) {
      const uqCols = uq.columns.map((c) => this.escapeIdentifier(c)).join(", ");
      parts.push(
        uq.name.startsWith(SQLITE_AUTOINDEX_PREFIX)
          ? `UNIQUE (${uqCols})`
          : `CONSTRAINT ${this.escapeIdentifier(uq.name)} UNIQUE (${uqCols})`
      );
    }

    // Foreign keys
    for (const fk of table.foreignKeys) {
      const fkCols = fk.columns.map((c) => this.escapeIdentifier(c)).join(", ");
      const refCols = fk.referencedColumns
        .map((c) => this.escapeIdentifier(c))
        .join(", ");

      let fkDef = `CONSTRAINT ${this.escapeIdentifier(fk.name)} `;
      fkDef += `FOREIGN KEY (${fkCols}) `;
      fkDef += `REFERENCES ${this.escapeIdentifier(fk.referencedTable)} (${refCols})`;

      if (fk.onDelete && fk.onDelete !== "noAction") {
        fkDef += ` ON DELETE ${this.formatReferentialAction(fk.onDelete)}`;
      }
      if (fk.onUpdate && fk.onUpdate !== "noAction") {
        fkDef += ` ON UPDATE ${this.formatReferentialAction(fk.onUpdate)}`;
      }

      parts.push(fkDef);
    }

    // A recreation builds from this definition too, so it keeps the option.
    const options = table.primaryKey?.withoutRowid ? " WITHOUT ROWID" : "";
    return `CREATE TABLE ${this.escapeIdentifier(table.name)} (\n  ${parts.join(",\n  ")}\n)${options}`;
  }

  /**
   * The table definition a recreation has to rebuild — the introspected one,
   * moved on by every preceding operation of the same batch.
   *
   * `currentSchema` is read once, before the first statement runs, so on its own
   * it describes the table as it was. A recreation drops the table and rebuilds
   * whatever this definition names, so read raw it destroys everything the same
   * batch created earlier and resurrects everything the same batch dropped. Each
   * list is a measured hazard, not a hypothetical:
   *
   * - INDEXES. `createIndex` runs at priority 15 and `addForeignKey` at 16, and
   *   SQLite recreates the table for every foreign-key change — so on a database
   *   that predates the FK index each foreign-key push created the index and
   *   then threw it away, forever.
   *
   * - FOREIGN KEYS. `dropForeignKey` runs at 2 and `addForeignKey` at 16, and
   *   the differ plans that pair for every changed key. With the pre-batch list
   *   the add rebuilt the table around the constraint the drop had just removed
   *   AND its replacement: measured on better-sqlite3, `zz_posts` held 1, then
   *   2, then 3 identical foreign keys after three idempotent pushes.
   *
   * - COLUMNS. `addColumn` runs at 10 and `alterColumn` at 12, and `alterColumn`
   *   is a recreation on SQLite. Measured: pushing a model that both widens one
   *   column's type and adds another emitted the `ALTER TABLE ... ADD COLUMN`,
   *   then rebuilt the table from the pre-batch column list — and the new column
   *   was gone. The push reported success, and the next one added and lost it
   *   again. Two `alterColumn`s in one batch reverted each other the same way.
   *
   * - UNIQUE CONSTRAINTS. `dropUniqueConstraint` runs at 4 and
   *   `addUniqueConstraint` at 14, and both ARE recreations here — the
   *   constraint is inline in `CREATE TABLE` (see
   *   `generateAddUniqueConstraint`). So the pair a changed constraint plans
   *   reads its own predecessor, and a later recreation at 16 has to rebuild
   *   around the constraint the add put there rather than the one the drop
   *   removed.
   *
   * - PRIMARY KEY. `dropPrimaryKey` runs at 5 and `addPrimaryKey` at 13, both
   *   ahead of `addForeignKey`, so a later recreation would rebuild around the
   *   key that was just replaced.
   *
   * - INBOUND FOREIGN KEYS. Native SQLite table and column renames rewrite
   *   references stored in OTHER tables. If one of those tables is recreated
   *   later in the batch, its pre-batch definition would restore the old table
   *   or column name unless the same replay carries the rename's remote effect.
   *
   * These are all the operations that move any of those five out of `TableDef`,
   * plus the two native renames whose effects cross table boundaries. Replaying
   * them gives what the database actually holds when the recreation runs.
   */
  protected getCurrentTable(
    tableName: string,
    context: DDLContext
  ): TableDef | undefined {
    return replaySchemaTables(
      context.currentSchema?.tables ?? [],
      context.precedingOperations ?? []
    ).find((table) => table.name === tableName);
  }

  // ===========================================================================
  // DDL GENERATION - Table Operations
  // ===========================================================================

  generateCreateTable(
    op: CreateTableOperation,
    context: DDLContext
  ): readonly string[] {
    const { table } = op;
    const statements: string[] = [this.generateCreateTableDef(table, context)];

    // Create indexes separately
    for (const idx of table.indexes) {
      if (idx.type === "fulltext" && table.primaryKey?.withoutRowid) {
        throw new MigrationError(
          `SQLite FTS5 fulltext index "${idx.name}" cannot be created on WITHOUT ROWID table "${table.name}".`,
          VibORMErrorCode.FEATURE_NOT_SUPPORTED,
          { meta: { table: table.name, index: idx.name } }
        );
      }
      const created = this.generateCreateIndex(
        {
          type: "createIndex",
          tableName: table.name,
          index: idx,
        },
        context
      );
      if (typeof created === "string") statements.push(created);
      else statements.push(...created);
    }

    return statements;
  }

  generateDropTable(
    op: DropTableOperation,
    context: DDLContext
  ): string | readonly string[] {
    const current = this.getCurrentTable(op.tableName, context);
    const ftsDrops =
      current?.indexes
        .filter((idx) => idx.type === "fulltext")
        .flatMap((idx) => this.sqliteDropFts5Statements(idx.name)) ?? [];
    if (ftsDrops.length === 0) {
      return `DROP TABLE ${this.escapeIdentifier(op.tableName)}`;
    }
    return [...ftsDrops, `DROP TABLE ${this.escapeIdentifier(op.tableName)}`];
  }

  generateRenameTable(
    op: RenameTableOperation,
    context: DDLContext
  ): string | readonly string[] {
    const current = this.getCurrentTable(op.from, context);
    const ftsIndexes =
      current?.indexes.filter((idx) => idx.type === "fulltext") ?? [];
    const renameStmt = `ALTER TABLE ${this.escapeIdentifier(op.from)} RENAME TO ${this.escapeIdentifier(op.to)}`;
    if (ftsIndexes.length === 0) return renameStmt;
    return [
      ...ftsIndexes.flatMap((idx) => this.sqliteDropFts5Statements(idx.name)),
      renameStmt,
      ...ftsIndexes.flatMap((idx) =>
        this.sqliteCreateFts5Statements(op.to, idx.name, idx.columns)
      ),
    ];
  }

  // ===========================================================================
  // DDL GENERATION - Column Operations
  // ===========================================================================

  generateAddColumn(
    op: AddColumnOperation,
    context: DDLContext
  ): string | readonly string[] {
    if (
      op.column.generated !== undefined ||
      (op.column.default !== undefined &&
        COMPUTED_DEFAULT_PREFIX.test(op.column.default))
    ) {
      const current = this.getCurrentTable(op.tableName, context);
      if (!current)
        throw new MigrationError(
          `Cannot add computed default: table "${op.tableName}" is absent`,
          VibORMErrorCode.MIGRATION_INVALID_STATE
        );
      return this.compileTableRecreation(
        op.tableName,
        { ...current, columns: [...current.columns, op.column] },
        current,
        context
      );
    }
    const colDef = this.generateColumnDef(op.column, context);
    return `ALTER TABLE ${this.escapeIdentifier(op.tableName)} ADD COLUMN ${colDef}`;
  }

  generateDropColumn(op: DropColumnOperation, _context: DDLContext): string {
    // SQLite 3.35.0+ supports DROP COLUMN
    return `ALTER TABLE ${this.escapeIdentifier(op.tableName)} DROP COLUMN ${this.escapeIdentifier(op.columnName)}`;
  }

  /**
   * Renames a column — natively first, then through a table recreation when
   * that column is a decimal.
   *
   * The descriptor rides in a CHECK constraint whose NAME contains the column
   * name, and `ALTER TABLE … RENAME COLUMN` rewrites column REFERENCES inside a
   * CHECK body but never a constraint NAME. So the native rename leaves the
   * carrier behind, pointing at a column that no longer exists: introspection
   * reads the renamed column as carrying no domain, the next push plans an
   * alteration between a domain and nothing, and the stored coefficient is
   * copied unchanged under whatever scale the schema now declares — 12345
   * meaning 123.45 silently becomes 1.2345. It is not even destructive by the
   * differ's reading, because no domain narrowed, so no prompt fires.
   *
   * The native statement has a second job a recreation cannot perform: SQLite
   * rewrites inbound foreign keys stored in OTHER tables. Only after that
   * schema-wide propagation does the ordinary recreation replace the stale
   * carrier name on the already-renamed table. The reconstruction therefore
   * copies the new column name from a current definition that already contains
   * the rename; it is not a second rename mechanism.
   */
  generateRenameColumn(
    op: RenameColumnOperation,
    context: DDLContext
  ): string | readonly string[] {
    const currentTable = this.getCurrentTable(op.tableName, context);
    const renamed = currentTable?.columns.find(
      (column) => column.name === op.from
    );
    // SQLite 3.25.0+ supports RENAME COLUMN
    const nativeRename = `ALTER TABLE ${this.escapeIdentifier(op.tableName)} RENAME COLUMN ${this.escapeIdentifier(op.from)} TO ${this.escapeIdentifier(op.to)}`;
    if (currentTable === undefined || renamed?.decimal === undefined) {
      // SQLite rewrites the index's text, but not the marker in its comment;
      // FTS5 virtual tables and triggers also reference the old column name.
      const ftsRenamed =
        currentTable?.indexes.filter(
          (idx) => idx.type === "fulltext" && idx.columns.includes(op.from)
        ) ?? [];
      return [
        ...ftsRenamed.flatMap((idx) => this.sqliteDropFts5Statements(idx.name)),
        nativeRename,
        ...ftsRenamed.flatMap((idx) =>
          this.sqliteCreateFts5Statements(
            op.tableName,
            idx.name,
            idx.columns.map((c) => (c === op.from ? op.to : c))
          )
        ),
        ...this.rawIndexesRenamedBy(op, context).flatMap((index) => {
          const dropped = this.generateDropIndex(
            {
              type: "dropIndex",
              tableName: op.tableName,
              indexName: index.name,
            },
            context
          );
          const created = this.generateCreateIndex(
            { type: "createIndex", tableName: op.tableName, index },
            context
          );
          return [
            ...(Array.isArray(dropped) ? dropped : [dropped]),
            ...(Array.isArray(created) ? created : [created]),
          ];
        }),
      ];
    }

    const renamedTable = applyNativeRename({ tables: [currentTable] }, op)
      .tables[0];
    if (renamedTable === undefined) {
      throw new MigrationError(
        `Cannot rename column: table "${op.tableName}" disappeared from the current schema.`,
        VibORMErrorCode.INTERNAL_ERROR,
        { meta: { table: op.tableName, column: op.from } }
      );
    }
    this.assertDomainReconstructionAdmitted(
      op.tableName,
      renamed,
      renamedTable,
      context,
      "decimal"
    );
    return [
      nativeRename,
      ...this.compileTableRecreation(
        op.tableName,
        renamedTable,
        renamedTable,
        context
      ),
    ];
  }

  generateAlterColumn(
    op: AlterColumnOperation,
    context: DDLContext
  ): string | readonly string[] {
    return this.compileAlterColumnByRecreation(op, context, true);
  }

  /**
   * SQLite's value-preserving ALTER COLUMN implementation. `grouped` folds a
   * run of compatible changes to one table into one recreation; a dialect
   * that recreates only some changes (LibSQL) recreates each on its own.
   */
  protected compileAlterColumnByRecreation(
    op: AlterColumnOperation,
    context: DDLContext,
    grouped: boolean
  ): readonly string[] {
    const group = [op];
    if (grouped && context.followingOperations) {
      const compatible = (
        candidate: DiffOperation | undefined
      ): candidate is AlterColumnOperation =>
        candidate?.type === "alterColumn" &&
        candidate.tableName === op.tableName &&
        isDestructiveOperation(candidate) === isDestructiveOperation(op);
      const previous: AlterColumnOperation[] = [];
      for (const candidate of [
        ...(context.precedingOperations ?? []),
      ].reverse()) {
        if (!compatible(candidate)) break;
        previous.unshift(candidate);
      }
      const following: AlterColumnOperation[] = [];
      for (const candidate of context.followingOperations) {
        if (!compatible(candidate)) break;
        following.push(candidate);
      }
      const run = [...previous, op, ...following];
      // Repeated changes to the same column are sequential semantics, not one projection.
      if (new Set(run.map((change) => change.columnName)).size === run.length) {
        if (previous.length > 0) return [];
        group.push(...following);
      }
    }
    // SQLite doesn't support ALTER COLUMN - need table recreation
    const currentTable = this.getCurrentTable(op.tableName, context);
    if (!currentTable) {
      throw new Error(
        `Cannot alter column: table "${op.tableName}" not found in current schema. ` +
          "Supply the current schema when compiling this operation."
      );
    }

    const targets = new Map(
      group.map((change) => [change.columnName, change.to])
    );
    const newColumns = currentTable.columns.map(
      (column) => targets.get(column.name) ?? column
    );

    const newTable: TableDef = {
      ...currentTable,
      columns: newColumns,
    };

    for (const change of group) {
      if (decimalConversionRequired(change.from, change.to)) {
        this.assertDomainReconstructionAdmitted(
          op.tableName,
          change.to,
          newTable,
          context,
          "decimal"
        );
      } else if (
        sqliteDateTimeTargetRequiresRecreation(
          change.from.dateTime,
          change.to.dateTime
        )
      ) {
        this.assertDomainReconstructionAdmitted(
          op.tableName,
          change.to,
          newTable,
          context,
          "dateTime"
        );
      }
    }

    return this.compileTableRecreation(
      op.tableName,
      newTable,
      currentTable,
      context
    );
  }

  // ===========================================================================
  // DDL GENERATION - Index Operations
  // ===========================================================================

  generateCreateIndex(
    op: CreateIndexOperation,
    context: DDLContext
  ): string | readonly string[] {
    const { tableName, index } = op;
    if (index.raw) {
      const rendered = renderRawIndex(index, {
        name: this.escapeIdentifier(index.name),
        table: this.escapeIdentifier(tableName),
        column: (column) => this.escapeIdentifier(column),
      });
      refuseRawIndexStatement(
        index,
        rendered,
        (text) => readExecutableStatements(text, "sqlite"),
        []
      );
      // SQLite keeps an index's text as written, a trailing comment included,
      // and rewrites only identifiers on a rename: the comment is its marker.
      // Every `/` is escaped so that no name can close the comment early.
      return `${rendered} /* ${RAW_INDEX_MARKER_PREFIX}${rawIndexMarker(index).replaceAll("/", "\\/")} */`;
    }

    if (index.type === "fulltext") {
      if (index.unique) {
        throw new MigrationError(
          `SQLite FTS5 fulltext index "${index.name}" cannot be unique.`,
          VibORMErrorCode.FEATURE_NOT_SUPPORTED,
          { meta: { table: tableName, index: index.name } }
        );
      }
      if (index.where) {
        throw new MigrationError(
          `SQLite FTS5 fulltext index "${index.name}" does not support partial WHERE predicates.`,
          VibORMErrorCode.FEATURE_NOT_SUPPORTED,
          { meta: { table: tableName, index: index.name } }
        );
      }
      const targetTable = this.getCurrentTable(tableName, context);
      if (targetTable?.primaryKey?.withoutRowid) {
        throw new MigrationError(
          `SQLite FTS5 fulltext index "${index.name}" cannot be created on WITHOUT ROWID table "${tableName}".`,
          VibORMErrorCode.FEATURE_NOT_SUPPORTED,
          { meta: { table: tableName, index: index.name } }
        );
      }
      return this.sqliteCreateFts5Statements(
        tableName,
        index.name,
        index.columns
      );
    }

    // Validate index type against capabilities
    this.validateIndexType(index.type, index.name);

    const unique = index.unique ? "UNIQUE " : "";
    const cols = index.columns.map((c) => this.escapeIdentifier(c)).join(", ");
    // SQLite has supported partial indexes since 3.8.0. Dropping the predicate
    // silently would build a different index from the declared one, and the
    // differ would re-create it on every push forever, because introspection
    // reads the predicate back.
    const where = index.where ? ` WHERE ${index.where}` : "";
    // SQLite doesn't support USING clause - it only has btree indexes
    return `CREATE ${unique}INDEX ${this.escapeIdentifier(index.name)} ON ${this.escapeIdentifier(tableName)} (${cols})${where}`;
  }

  generateDropIndex(
    op: DropIndexOperation,
    context: DDLContext
  ): string | readonly string[] {
    const current = this.getCurrentTable(op.tableName, context);
    const existing = current?.indexes.find((idx) => idx.name === op.indexName);
    if (existing?.type === "fulltext") {
      return this.sqliteDropFts5Statements(op.indexName);
    }
    return `DROP INDEX ${this.escapeIdentifier(op.indexName)}`;
  }

  private sqliteCreateFts5Statements(
    tableName: string,
    indexName: string,
    columns: readonly string[]
  ): readonly string[] {
    const ftsName = sqliteFts5TableName(indexName);
    const ftsIdent = this.escapeIdentifier(ftsName);
    const tableIdent = this.escapeIdentifier(tableName);
    const triggers = sqliteFts5TriggerNames(indexName);
    const quotedCols = columns.map((c) => this.escapeIdentifier(c));
    const colList = quotedCols.join(", ");
    const newCols = quotedCols.map((c) => `new.${c}`).join(", ");
    const oldCols = quotedCols.map((c) => `old.${c}`).join(", ");
    return [
      `CREATE VIRTUAL TABLE ${ftsIdent} USING fts5(${colList}, content=${this.escapeValue(tableName)}, content_rowid='rowid', tokenize='unicode61')`,
      `CREATE TRIGGER ${this.escapeIdentifier(triggers.ai)} AFTER INSERT ON ${tableIdent} BEGIN INSERT INTO ${ftsIdent}(rowid, ${colList}) VALUES (new.rowid, ${newCols}); END`,
      `CREATE TRIGGER ${this.escapeIdentifier(triggers.ad)} AFTER DELETE ON ${tableIdent} BEGIN INSERT INTO ${ftsIdent}(${ftsIdent}, rowid, ${colList}) VALUES ('delete', old.rowid, ${oldCols}); END`,
      `CREATE TRIGGER ${this.escapeIdentifier(triggers.au)} AFTER UPDATE ON ${tableIdent} BEGIN INSERT INTO ${ftsIdent}(${ftsIdent}, rowid, ${colList}) VALUES ('delete', old.rowid, ${oldCols}); INSERT INTO ${ftsIdent}(rowid, ${colList}) VALUES (new.rowid, ${newCols}); END`,
      `INSERT INTO ${ftsIdent}(${ftsIdent}) VALUES('rebuild')`,
    ];
  }

  private sqliteDropFts5Statements(indexName: string): readonly string[] {
    const ftsName = sqliteFts5TableName(indexName);
    const triggers = sqliteFts5TriggerNames(indexName);
    return [
      `DROP TRIGGER IF EXISTS ${this.escapeIdentifier(triggers.ai)}`,
      `DROP TRIGGER IF EXISTS ${this.escapeIdentifier(triggers.ad)}`,
      `DROP TRIGGER IF EXISTS ${this.escapeIdentifier(triggers.au)}`,
      `DROP TABLE IF EXISTS ${this.escapeIdentifier(ftsName)}`,
    ];
  }

  // ===========================================================================
  // DDL GENERATION - Foreign Key Operations (require table recreation)
  // ===========================================================================

  generateAddForeignKey(
    op: AddForeignKeyOperation,
    context: DDLContext
  ): string | readonly string[] {
    return this.recreateWith(
      op.tableName,
      context,
      "add foreign key",
      (table) => ({
        ...table,
        foreignKeys: [...table.foreignKeys, op.fk],
      })
    );
  }

  generateDropForeignKey(
    op: DropForeignKeyOperation,
    context: DDLContext
  ): string | readonly string[] {
    return this.recreateWith(
      op.tableName,
      context,
      "drop foreign key",
      (table) => ({
        ...table,
        foreignKeys: table.foreignKeys.filter((fk) => fk.name !== op.fkName),
      })
    );
  }

  /**
   * Recreates `tableName` as `change` derives it from the table the batch has
   * left, which is how SQLite changes an inline foreign key, unique or primary
   * key.
   */
  protected recreateWith(
    tableName: string,
    context: DDLContext,
    action: string,
    change: (table: TableDef) => TableDef
  ): string[] {
    const currentTable = this.getCurrentTable(tableName, context);
    if (!currentTable) {
      throw new Error(
        `Cannot ${action}: table "${tableName}" not found in current schema. ` +
          "Supply the current schema when compiling this operation."
      );
    }
    return this.compileTableRecreation(
      tableName,
      change(currentTable),
      currentTable,
      context
    );
  }

  // ===========================================================================
  // DDL GENERATION - Unique Constraint Operations
  // ===========================================================================

  /**
   * A unique constraint is INLINE in `CREATE TABLE` on SQLite, so both halves
   * of the diff go through a table recreation. There is no other spelling that
   * round-trips.
   *
   * SQLite has two ways to spell "these columns are unique" and only one of
   * them survives introspection as a constraint. An inline
   * `CONSTRAINT x UNIQUE (...)` is reported by `PRAGMA index_list` with
   * `origin = "u"`, which `introspect` files under `uniqueConstraints` —
   * matched by shape against the declared one (see
   * `introspectionReadsConstraintNames`), so an unchanged schema plans nothing.
   * A standalone `CREATE UNIQUE INDEX` is reported with `origin = "c"` and
   * filed under `indexes` instead, where no declared unique constraint will
   * ever match it.
   *
   * Measured on better-sqlite3 at `f78fa83`, with the add as a standalone
   * index: push #2 of a model that gained `.unique(["slug", "tenant"])`
   * planned `addUniqueConstraint` and created the index; push #3 read that
   * index back under the wrong bucket and planned `addUniqueConstraint` again
   * beside `dropIndex` on the same name — and since `addUniqueConstraint` (14)
   * runs ahead of a superseded index drop (15.5), the push died on
   * `index "…_slug_tenant_key" already exists`. Every later push died the same
   * way. Before the shape matching landed the FK churn rebuilt the table on
   * every push and destroyed the index before push #3 could collide with it,
   * so the same schema pushed green forever and the unique was never enforced.
   *
   * The drop had no working spelling at all: every `dropUniqueConstraint` the
   * differ plans here names a constraint read out of `PRAGMA index_list` with
   * `origin = "u"`, i.e. `sqlite_autoindex_<table>_<n>`, and SQLite refuses
   * `DROP INDEX` on an index it created itself.
   *
   * A database written by the old add still holds the standalone index. It
   * heals on the next push: the recreation rebuilds the table with the
   * constraint inline, and the stale index — dropped with the old table and
   * re-created by step 6 of the recreation, because it is still in the
   * introspected definition — is removed by the `dropIndex` the same batch
   * plans for it.
   */
  generateAddUniqueConstraint(
    op: AddUniqueConstraintOperation,
    context: DDLContext
  ): readonly string[] {
    return this.recreateWith(
      op.tableName,
      context,
      "add unique constraint",
      (table) => ({
        ...table,
        uniqueConstraints: [...table.uniqueConstraints, op.constraint],
      })
    );
  }

  generateDropUniqueConstraint(
    op: DropUniqueConstraintOperation,
    context: DDLContext
  ): readonly string[] {
    return this.recreateWith(
      op.tableName,
      context,
      "drop unique constraint",
      (table) => ({
        ...table,
        uniqueConstraints: table.uniqueConstraints.filter(
          (constraint) => constraint.name !== op.constraintName
        ),
      })
    );
  }

  // ===========================================================================
  // DDL GENERATION - Primary Key Operations (require table recreation)
  // ===========================================================================

  generateAddPrimaryKey(
    op: AddPrimaryKeyOperation,
    context: DDLContext
  ): readonly string[] {
    return this.recreateWith(
      op.tableName,
      context,
      "add primary key",
      (table) => ({
        ...table,
        primaryKey: op.primaryKey,
      })
    );
  }

  generateDropPrimaryKey(
    op: DropPrimaryKeyOperation,
    context: DDLContext
  ): readonly string[] {
    return this.recreateWith(
      op.tableName,
      context,
      "drop primary key",
      (table) => ({
        ...table,
        primaryKey: undefined,
      })
    );
  }

  // ===========================================================================
  // DDL GENERATION - Enum Operations
  // ===========================================================================

  generateCreateEnum(_op: CreateEnumOperation, _context: DDLContext): string {
    // SQLite enums use CHECK constraints embedded in column definitions
    // No separate enum type creation needed
    return "-- SQLite: enum CHECK constraint is part of column definition";
  }

  generateDropEnum(
    op: DropEnumOperation,
    context: DDLContext
  ): string | readonly string[] {
    // Dropping an enum means removing CHECK constraints from dependent columns
    // This requires table recreation for each dependent table
    const { enumName, dependentColumns } = op;

    if (!dependentColumns || dependentColumns.length === 0) {
      return `-- SQLite: no dependent columns for enum "${enumName}"`;
    }

    const byTable = new Map<string, Set<string>>();
    for (const dep of dependentColumns) {
      let cols = byTable.get(dep.tableName);
      if (!cols) {
        cols = new Set();
        byTable.set(dep.tableName, cols);
      }
      cols.add(dep.columnName);
    }

    const statements: string[] = [];

    for (const [tableName, columnNames] of byTable) {
      const currentTable = this.getCurrentTable(tableName, context);
      if (!currentTable) {
        throw new MigrationError(
          `Table "${tableName}" not found for enum "${enumName}"`,
          VibORMErrorCode.INTERNAL_ERROR
        );
      }

      // Change the column types to plain TEXT (remove CHECK constraint)
      const newColumns = currentTable.columns.map((col) => {
        if (columnNames.has(col.name) && col.type.includes("CHECK")) {
          return { ...col, type: "TEXT" };
        }
        return col;
      });

      const newTable: TableDef = { ...currentTable, columns: newColumns };
      statements.push(
        ...this.compileTableRecreation(
          tableName,
          newTable,
          currentTable,
          context
        )
      );
    }

    return statements;
  }

  generateAlterEnum(
    op: AlterEnumOperation,
    context: DDLContext
  ): string | readonly string[] {
    // Altering an enum means updating CHECK constraints on dependent columns
    // This requires table recreation for each dependent table
    const { enumName, newValues, dependentColumns } = op;
    const statements: string[] = [];

    if (!newValues || newValues.length === 0) {
      return `-- SQLite: no new values provided for enum "${enumName}"`;
    }

    if (!dependentColumns || dependentColumns.length === 0) {
      return `-- SQLite: no dependent columns found for enum "${enumName}"`;
    }

    // Apply mappings in the reconstruction SELECT. A replacement belongs to
    // the destination CHECK, including a value introduced in this change.
    const byTable = new Map<string, Set<string>>();
    for (const dep of dependentColumns) {
      let cols = byTable.get(dep.tableName);
      if (!cols) {
        cols = new Set();
        byTable.set(dep.tableName, cols);
      }
      cols.add(dep.columnName);
    }

    for (const [tableName, columnNames] of byTable) {
      const currentTable = this.getCurrentTable(tableName, context);
      if (!currentTable) {
        statements.push(`-- SQLite: table "${tableName}" not found`);
        continue;
      }

      // Update each dependent column's type with the new CHECK constraint
      const newColumns = currentTable.columns.map((col) => {
        if (columnNames.has(col.name)) {
          return {
            ...col,
            type: this.getEnumColumnType(tableName, col.name, newValues),
          };
        }
        return col;
      });

      const newTable: TableDef = { ...currentTable, columns: newColumns };
      const expressions = new Map<string, string>();
      for (const columnName of columnNames) {
        const source = this.escapeIdentifier(columnName);
        const cases = this.enumReplacementCases(op, tableName, columnName);
        if (cases.length > 0) {
          expressions.set(
            columnName,
            `CASE ${source} ${cases.join(" ")} ELSE ${source} END`
          );
        }
      }
      statements.push(
        ...this.compileTableRecreation(
          tableName,
          newTable,
          currentTable,
          context,
          undefined,
          expressions.size === 0 ? undefined : expressions
        )
      );
    }

    return statements;
  }

  // ===========================================================================
  // MIGRATION LOCKING
  // ===========================================================================

  generateAcquireLock(_lockId: number): string | null {
    // SQLite uses file-based locking via transactions
    // Return null to signal that locking is handled differently
    return null;
  }

  generateReleaseLock(_lockId: number): string | null {
    // SQLite uses file-based locking via transactions
    return null;
  }

  // ===========================================================================
  // SCHEMA INTROSPECTION HELPERS
  // ===========================================================================

  generateInventoryTables(): { sql: string; params: unknown[] } {
    return {
      sql: "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT GLOB 'sqlite_*' ORDER BY name",
      params: [],
    };
  }

  override runWithForeignKeysLifted<T>(
    pinned: import("../../../drivers/driver").AnyDriver,
    statements: readonly string[],
    transactional: boolean,
    run: (
      inside: <R>(
        transaction: import("../../../drivers/driver").AnyDriver,
        body: (
          producer: import("../../../drivers/driver").AnyDriver
        ) => Promise<R>
      ) => Promise<R>
    ) => Promise<T>
  ): Promise<T> {
    return sqliteRunWithForeignKeysLifted(
      pinned,
      statements,
      transactional,
      run
    );
  }

  override canonicalizeLiveStorage(
    producer: import("../../../drivers/driver").AnyDriver,
    operations: readonly MigrationOperationV1[],
    models: Record<string, import("@schema/model").AnyModel>,
    snapshot: SchemaSnapshot
  ): Promise<void> {
    return canonicalizeSqliteStorage(producer, operations, models, snapshot);
  }

  generateInventoryEnums(): { sql: string; params: unknown[] } | null {
    // SQLite doesn't support enums
    return null;
  }
}

// Export singleton instance
export const sqlite3MigrationDriver = new SQLite3MigrationDriver();
