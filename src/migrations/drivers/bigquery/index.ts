import { quoteBigQuery } from "../../../adapters/databases/bigquery/identifiers";
import { MigrationError, VibORMErrorCode } from "../../../errors";
import type { Scalar } from "../../../schema/scalars/base";
import type { ScalarState } from "../../../schema/scalars/common";
import { nativeTypeFor } from "../../../schema/scalars/native-types-core";
import type { ColumnDef, SchemaSnapshot, TableDef } from "../../types";
import { ReadOnlyMigrationDriver } from "../read-only-base";
import { defineCapabilities } from "../types";

type ExecuteRaw = <T>(
  sql: string,
  params?: unknown[]
) => Promise<{ rows: T[] }>;
interface ColumnRow {
  table_name: string;
  column_name: string;
  data_type: string;
  is_nullable: string;
  column_default: string | null;
}
interface KeyRow {
  table_name: string;
  constraint_name: string;
  constraint_type: string;
  column_name: string;
  referenced_table: string | null;
  referenced_column: string | null;
}

const READABLE =
  "table_type IN ('BASE TABLE', 'VIEW', 'MATERIALIZED VIEW', 'EXTERNAL', 'CLONE', 'SNAPSHOT')";

type CatalogBinding = Pick<
  ReadOnlyMigrationDriver,
  "executionDriver" | "namespace"
>;

export function bigQueryViews(driver: CatalogBinding) {
  return `SELECT table_name AS name FROM ${bigQueryCatalog(driver)}.VIEWS ORDER BY table_name`;
}

function bigQueryCatalog(driver: CatalogBinding) {
  const adapter = driver.executionDriver?.adapter;
  if (
    !(adapter && "projectId" in adapter) ||
    typeof adapter.projectId !== "string" ||
    !driver.namespace
  )
    throw new MigrationError(
      "Bind the BigQuery driver to a project and dataset before introspection.",
      VibORMErrorCode.MIGRATION_INVALID_STATE
    );
  return `${quoteBigQuery(adapter.projectId)}.${quoteBigQuery(driver.namespace)}.INFORMATION_SCHEMA`;
}

export class BigQueryMigrationDriver extends ReadOnlyMigrationDriver {
  readonly dialect = "bigquery";
  readonly driverName = "bigquery";
  readonly capabilities = defineCapabilities({
    introspectionReadsConstraintNames: false,
  });

  protected refusal(what: string) {
    return new MigrationError(
      `BigQuery cannot ${what} here. VibORM only reads BigQuery.`,
      VibORMErrorCode.FEATURE_NOT_SUPPORTED,
      { meta: { dialect: this.dialect, operation: what } }
    );
  }

  generateInventoryTables() {
    return {
      sql: `SELECT table_name AS name FROM ${bigQueryCatalog(this)}.TABLES WHERE ${READABLE} ORDER BY table_name`,
      params: [],
    };
  }
  generateInventoryEnums() {
    return null;
  }
  escapeIdentifier(name: string) {
    return quoteBigQuery(name);
  }
  getEnumColumnType() {
    return "STRING";
  }
  getDefaultExpression() {
    return undefined;
  }

  mapScalarType(scalar: Scalar, state: ScalarState): string {
    const type =
      nativeTypeFor(scalar["~"].nativeType, "bigquery")?.type ??
      scalarType(state);
    return state.array ? `ARRAY<${type}>` : type;
  }

  async introspect(executeRaw: ExecuteRaw): Promise<SchemaSnapshot> {
    const catalog = bigQueryCatalog(this);
    const tables = await executeRaw<{ name: string }>(
      this.generateInventoryTables().sql
    );
    const byName = new Map<string, TableDef>();
    for (const { name } of tables.rows)
      byName.set(name, {
        name,
        columns: [],
        indexes: [],
        foreignKeys: [],
        uniqueConstraints: [],
      });
    const columns =
      await executeRaw<ColumnRow>(`SELECT table_name, column_name, data_type, is_nullable, column_default
      FROM ${catalog}.COLUMNS WHERE is_system_defined = 'NO' ORDER BY table_name, ordinal_position`);
    for (const row of columns.rows) {
      const column: ColumnDef = {
        name: row.column_name,
        type: row.data_type,
        nullable: row.is_nullable === "YES",
      };
      if (row.column_default !== null) column.default = row.column_default;
      byName.get(row.table_name)?.columns.push(column);
    }

    // CONSTRAINT_COLUMN_USAGE names the target but has no ordinal. Join its
    // columns to the referenced PK, then pair by position_in_unique_constraint.
    const keys = await executeRaw<KeyRow>(`WITH declared AS (
      SELECT t.table_name, t.constraint_name, t.constraint_type, k.column_name,
        k.ordinal_position, k.position_in_unique_constraint
      FROM ${catalog}.TABLE_CONSTRAINTS t
      JOIN ${catalog}.KEY_COLUMN_USAGE k USING (constraint_catalog, constraint_schema, constraint_name, table_name)
    ), targets AS (
      SELECT u.constraint_name, u.table_name, u.column_name, p.ordinal_position
      FROM ${catalog}.CONSTRAINT_COLUMN_USAGE u
      JOIN declared p USING (table_name, column_name)
      WHERE p.constraint_type = 'PRIMARY KEY' AND u.table_catalog = u.constraint_catalog AND u.table_schema = u.constraint_schema
    )
    SELECT d.table_name, d.constraint_name, d.constraint_type, d.column_name,
           r.table_name AS referenced_table, r.column_name AS referenced_column
    FROM declared d LEFT JOIN targets r ON d.constraint_name = r.constraint_name
      AND d.position_in_unique_constraint = r.ordinal_position
    ORDER BY d.table_name, d.constraint_name, d.ordinal_position`);
    const groups = new Map<string, KeyRow[]>();
    for (const row of keys.rows) {
      const id = `${row.table_name}\0${row.constraint_name}`;
      const group = groups.get(id);
      if (group) group.push(row);
      else groups.set(id, [row]);
    }
    for (const group of groups.values()) {
      const first = group[0]!;
      const table = byName.get(first.table_name);
      if (!table) continue;
      const key = {
        name: first.constraint_name,
        columns: group.map((row) => row.column_name),
      };
      if (first.constraint_type === "PRIMARY KEY") table.primaryKey = key;
      else if (
        first.constraint_type === "FOREIGN KEY" &&
        first.referenced_table &&
        group.every(
          (row) =>
            row.referenced_column &&
            row.referenced_table === first.referenced_table
        )
      )
        table.foreignKeys.push({
          ...key,
          referencedTable: first.referenced_table,
          referencedColumns: group.map((row) => row.referenced_column!),
        });
    }
    return { tables: [...byName.values()] };
  }
}

function scalarType(state: ScalarState) {
  switch (state.type) {
    case "int":
    case "bigint":
      return "INT64";
    case "number":
      return "FLOAT64";
    case "boolean":
      return "BOOL";
    case "decimal": {
      if (!state.decimal) return "NUMERIC";
      const { precision, scale } = state.decimal;
      const name =
        scale > 9 || precision - scale > 29 ? "BIGNUMERIC" : "NUMERIC";
      return precision > 76 ? name : `${name}(${precision}, ${scale})`;
    }
    case "datetime":
      return "TIMESTAMP";
    case "time":
      return "TIME";
    case "date":
      return "DATE";
    case "blob":
      return "BYTES";
    case "point":
      return "GEOGRAPHY";
    case "json":
      return "JSON";
    default:
      return "STRING";
  }
}
export const bigqueryMigrationDriver = new BigQueryMigrationDriver();
