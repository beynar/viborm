/**
 * LibSQL Migration Driver
 *
 * Extends SQLite3 driver with native ALTER COLUMN support.
 * LibSQL supports ALTER TABLE ALTER COLUMN syntax that SQLite doesn't,
 * avoiding expensive table recreation for column modifications.
 *
 * CAVEAT: LibSQL's ALTER COLUMN only validates newly inserted/updated rows,
 * NOT existing data. This differs from PostgreSQL's behavior where constraints
 * are validated against all existing rows.
 */

import { sqliteDateTimeTargetRequiresRecreation } from "../../../adapters/databases/sqlite/storage/datetime";
import { sqliteGeoPointEncoding } from "../../../adapters/databases/sqlite/storage/geo-point";
import { decimalConversionRequired } from "../../decimal";
import type { ColumnDef, ReferentialAction } from "../../types";
import type {
  AddForeignKeyOperation,
  AlterColumnOperation,
  DDLContext,
  DropForeignKeyOperation,
} from "../base";
import { SQLite3MigrationDriver, sqliteConvertingAffinity } from "../sqlite";
import { SQLITE_CAPABILITIES } from "../sqlite/runtime";
import type { MigrationCapabilities } from "../types";

const isSinglePk = (
  table: { readonly primaryKey?: { readonly columns: readonly string[] } },
  columnName: string
): boolean =>
  table.primaryKey?.columns.length === 1 &&
  table.primaryKey.columns[0] === columnName;

const hasSingleFk = (
  table: {
    readonly foreignKeys: readonly {
      readonly name: string;
      readonly columns: readonly string[];
    }[];
  },
  columnName: string,
  ignoreName?: string
): boolean =>
  table.foreignKeys.some(
    (fk) =>
      fk.name !== ignoreName &&
      fk.columns.length === 1 &&
      fk.columns[0] === columnName
  );

const alterColTo = (
  driver: LibSQLMigrationDriver,
  tableName: string,
  columnName: string,
  colDef: string
): string =>
  `ALTER TABLE ${driver.escapeIdentifier(tableName)} ALTER COLUMN ${driver.escapeIdentifier(columnName)} TO ${colDef}`;

export class LibSQLMigrationDriver extends SQLite3MigrationDriver {
  override readonly driverName: string = "libsql";

  override readonly capabilities: MigrationCapabilities = {
    ...SQLITE_CAPABILITIES,
    supportsIndexTypes: ["btree"],
  };

  // ===========================================================================
  // LIBSQL-SPECIFIC: ALTER COLUMN (native support)
  // ===========================================================================

  /**
   * LibSQL supports ALTER TABLE ... ALTER COLUMN ... TO syntax.
   * This avoids table recreation for column type/default/nullable changes.
   *
   * Syntax: ALTER TABLE t ALTER COLUMN c TO c <new_column_def>
   *
   * CAVEAT: LibSQL's ALTER COLUMN only validates newly inserted/updated rows,
   * NOT existing data. This is different from PostgreSQL's behavior.
   */
  override generateAlterColumn(
    op: AlterColumnOperation,
    context: DDLContext
  ): string | readonly string[] {
    // A decimal descriptor change CONVERTS stored values — SQLite holds the
    // unscaled coefficient, so the same integer means a different number at a
    // different scale. The native ALTER rewrites the column DECLARATION and
    // copies nothing, and by LibSQL's own contract (above) it validates only
    // rows written afterwards, so every existing row would keep its old
    // coefficient under the new domain and read back wrong. Table recreation
    // is the only route that carries the values across; §9.6 states it as a
    // falsifier ("LibSQL cannot take a native ALTER route that skips
    // conversion").
    const currentTable = this.getCurrentTable(op.tableName, context);
    const geoPointUpgrades =
      op.to.geoPointEncoding === "binary64" &&
      sqliteGeoPointEncoding(op.from) === "legacy";
    const exitsDecimal =
      op.from.decimal !== undefined && op.to.decimal === undefined;

    if (
      decimalConversionRequired(op.from, op.to) ||
      exitsDecimal ||
      sqliteDateTimeTargetRequiresRecreation(
        op.from.dateTime,
        op.to.dateTime
      ) ||
      geoPointUpgrades ||
      sqliteConvertingAffinity(op.from, op.to) !== undefined ||
      op.from.autoIncrement ||
      op.to.autoIncrement ||
      (currentTable &&
        (hasSingleFk(currentTable, op.columnName) ||
          isSinglePk(currentTable, op.columnName)))
    ) {
      return this.compileAlterColumnByRecreation(op, context, false);
    }

    const { tableName, columnName, to } = op;
    // LibSQL syntax: ALTER TABLE t ALTER COLUMN old_name TO new_def
    return alterColTo(
      this,
      tableName,
      columnName,
      this.generateColumnDef(to, context)
    );
  }

  // ===========================================================================
  // LIBSQL-SPECIFIC: FOREIGN KEYS (native support via ALTER COLUMN)
  // ===========================================================================

  // ===========================================================================
  // HELPER: Build column definition with optional REFERENCES
  // ===========================================================================

  /**
   * Builds a column definition string with optional foreign key REFERENCES clause.
   * Used for LibSQL's ALTER COLUMN TO syntax.
   */
  private buildColumnDefWithReferences(
    column: ColumnDef,
    context: DDLContext,
    fkRef?: {
      refTable: string;
      refCol: string;
      onDelete?: ReferentialAction;
      onUpdate?: ReferentialAction;
    }
  ): string {
    const parts: string[] = [this.generateColumnDef(column, context)];

    if (fkRef) {
      parts.push(
        `REFERENCES ${this.escapeIdentifier(fkRef.refTable)}(${this.escapeIdentifier(fkRef.refCol)})`
      );
      if (fkRef.onDelete && fkRef.onDelete !== "noAction") {
        parts.push(`ON DELETE ${this.formatReferentialAction(fkRef.onDelete)}`);
      }
      if (fkRef.onUpdate && fkRef.onUpdate !== "noAction") {
        parts.push(`ON UPDATE ${this.formatReferentialAction(fkRef.onUpdate)}`);
      }
    }

    return parts.join(" ");
  }

  // ===========================================================================
  // LIBSQL-SPECIFIC: FOREIGN KEYS (native support via ALTER COLUMN)
  // ===========================================================================

  /**
   * LibSQL can add foreign keys by redefining the column with REFERENCES.
   * This avoids table recreation for single-column foreign keys.
   *
   * Note: Multi-column FKs still require table recreation.
   */
  override generateAddForeignKey(
    op: AddForeignKeyOperation,
    context: DDLContext
  ): string | readonly string[] {
    const { tableName, fk } = op;

    // For multi-column FKs, fall back to table recreation
    if (fk.columns.length > 1) {
      return super.generateAddForeignKey(op, context);
    }

    // Validate columns exist FIRST (before any array access)
    const fkColumn = fk.columns[0];
    const refColumn = fk.referencedColumns[0];
    if (!(fkColumn && refColumn)) {
      throw new Error(
        `Invalid foreign key: columns array is empty for table "${tableName}".`
      );
    }

    const currentTable = this.getCurrentTable(tableName, context);
    if (!currentTable) {
      throw new Error(
        `Cannot add foreign key: table "${tableName}" not found in current schema. ` +
          "Pass currentSchema in DDLContext."
      );
    }

    // Find the column to alter
    const column = currentTable.columns.find((c) => c.name === fkColumn);
    if (!column) {
      throw new Error(
        `Cannot add foreign key: column "${fkColumn}" not found in table "${tableName}".`
      );
    }

    // `ALTER COLUMN ... TO` replaces the whole column definition and emits at
    // most one REFERENCES clause without PRIMARY KEY / AUTOINCREMENT, so fall
    // back to table recreation when the column already carries any of those.
    if (
      column.autoIncrement ||
      isSinglePk(currentTable, fkColumn) ||
      hasSingleFk(currentTable, fkColumn)
    ) {
      return super.generateAddForeignKey(op, context);
    }

    // Build column definition with REFERENCES using helper
    return alterColTo(
      this,
      tableName,
      fkColumn,
      this.buildColumnDefWithReferences(column, context, {
        refTable: fk.referencedTable,
        refCol: refColumn,
        onDelete: fk.onDelete,
        onUpdate: fk.onUpdate,
      })
    );
  }

  /**
   * LibSQL can drop foreign keys by redefining the column without REFERENCES.
   * This avoids table recreation for single-column foreign keys.
   */
  override generateDropForeignKey(
    op: DropForeignKeyOperation,
    context: DDLContext
  ): string | readonly string[] {
    const currentTable = this.getCurrentTable(op.tableName, context);
    if (!currentTable) {
      throw new Error(
        `Cannot drop foreign key: table "${op.tableName}" not found in current schema. ` +
          "Supply the current schema when compiling this operation."
      );
    }

    // Find the FK to drop
    const fk = currentTable.foreignKeys.find((f) => f.name === op.fkName);
    if (!fk) {
      throw new Error(
        `Cannot drop foreign key: constraint "${op.fkName}" not found in table "${op.tableName}".`
      );
    }

    // For multi-column FKs, fall back to table recreation
    if (fk.columns.length > 1) {
      return super.generateDropForeignKey(op, context);
    }

    const fkColumn = fk.columns[0];
    if (!fkColumn) {
      throw new Error(
        `Invalid foreign key: columns array is empty for constraint "${op.fkName}".`
      );
    }

    // Find the column
    const column = currentTable.columns.find((c) => c.name === fkColumn);
    if (!column) {
      throw new Error(
        `Cannot drop foreign key: column "${fkColumn}" not found in table "${op.tableName}".`
      );
    }

    // Fall back to table recreation when rewriting the column without
    // REFERENCES would strip AUTOINCREMENT, a single-column PK, or another
    // single-column FK on the same column.
    if (
      column.autoIncrement ||
      isSinglePk(currentTable, fkColumn) ||
      hasSingleFk(currentTable, fkColumn, fk.name)
    ) {
      return super.generateDropForeignKey(op, context);
    }

    // Rebuild column definition WITHOUT REFERENCES using helper
    return alterColTo(
      this,
      op.tableName,
      fkColumn,
      this.buildColumnDefWithReferences(column, context)
    );
  }

  // ===========================================================================
  // PRIMARY KEY OPERATIONS
  // LibSQL still requires table recreation for PK changes
  // ===========================================================================

  // generateAddPrimaryKey and generateDropPrimaryKey inherit from SQLite3
  // which uses table recreation. LibSQL does not support native PK modifications.
}

// Export singleton instance
export const libsqlMigrationDriver = new LibSQLMigrationDriver();
