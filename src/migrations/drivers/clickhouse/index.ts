import { quoteClickHouse } from "../../../adapters/databases/clickhouse/identifiers";
import { MigrationError, VibORMErrorCode } from "../../../errors";
import type { SchemaSnapshot, TableDef } from "../../types";
import { ReadOnlyMigrationDriver } from "../read-only-base";
import { defineCapabilities } from "../types";

interface ColumnRow {
  table: string;
  name: string;
  type: string;
  default_kind: string;
  default_expression: string;
}

export class ClickHouseMigrationDriver extends ReadOnlyMigrationDriver {
  readonly dialect = "clickhouse";
  readonly driverName = "clickhouse";
  readonly capabilities = defineCapabilities({
    introspectionReadsConstraintNames: false,
  });
  protected refusal(what: string) {
    return new MigrationError(
      `ClickHouse cannot ${what} here. VibORM only reads ClickHouse.`,
      VibORMErrorCode.FEATURE_NOT_SUPPORTED,
      { meta: { dialect: this.dialect, operation: what } }
    );
  }
  generateInventoryTables() {
    if (!this.namespace)
      throw this.refusal("introspect without a bound database");
    const tables = this.target?.tables;
    const filter =
      tables === undefined
        ? ""
        : tables.length
          ? " AND has({p1:Array(String)}, name)"
          : " AND 1 = 0";
    return {
      sql: `SELECT name FROM system.tables
            WHERE database = {p0:String} AND is_temporary = 0 AND engine != 'Dictionary'
              AND NOT startsWith(name, '.inner.') AND NOT startsWith(name, '.inner_id.')${filter}
            ORDER BY name`,
      params: tables?.length ? [this.namespace, tables] : [this.namespace],
    };
  }
  generateInventoryEnums() {
    return null;
  }
  escapeIdentifier(name: string) {
    return quoteClickHouse(name);
  }
  getEnumColumnType(): never {
    throw this.refusal("generate enums");
  }
  getDefaultExpression() {
    return undefined;
  }
  mapScalarType(): never {
    throw this.refusal("generate column types");
  }
  async introspect(
    executeRaw: <T>(sql: string, params?: unknown[]) => Promise<{ rows: T[] }>
  ): Promise<SchemaSnapshot> {
    const scope = this.target?.tables;
    if (scope?.length === 0) return { tables: [] };
    const { sql, params } = this.generateInventoryTables();
    const tables = await executeRaw<{ name: string }>(sql, params);
    if (!tables.rows.length) return { tables: [] };
    const byName = new Map<string, TableDef>();
    // A sparse primary index describes ordering. It never proves uniqueness.
    for (const { name } of tables.rows)
      byName.set(name, {
        name,
        columns: [],
        indexes: [],
        foreignKeys: [],
        uniqueConstraints: [],
      });
    const columns = await executeRaw<ColumnRow>(
      `SELECT table, name, type, default_kind, default_expression
       FROM system.columns WHERE database = {p0:String} AND default_kind != 'EPHEMERAL'${scope ? " AND has({p1:Array(String)}, table)" : ""} ORDER BY table, position`,
      params
    );
    for (const row of columns.rows)
      byName.get(row.table)?.columns.push({
        name: row.name,
        type: row.type,
        nullable: false,
        default: row.default_kind ? row.default_expression : undefined,
      });
    return { tables: [...byName.values()] };
  }
}
export const clickhouseMigrationDriver = new ClickHouseMigrationDriver();
