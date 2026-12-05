/**
 * SQLite control-plane presence, authentication, and SQL syntax.
 */

import type { AnyDriver } from "../../../drivers/driver";
import { qualifiedName } from "../../catalog-runtime";
import {
  CONTROL_TABLES,
  type ControlDialect,
  invalidControlState,
  sqlControlDefinition,
} from "../../control-types";
import { readFlag } from "../../v1-parse-shared";
import { assertSqlControlAuthentic } from "../sql-control";

function sqliteDefinitionBody(sql: string): string {
  const body = sql.slice(sql.indexOf("("));
  return body.replace(/[\s"`]/g, "").toLowerCase();
}

/** Exact writer-owned state definition; the control owner authenticates its contents separately. */
export function isSqliteStateControlDefinition(
  name: string,
  sql: string | null
): boolean {
  return (
    name === CONTROL_TABLES.state &&
    sql !== null &&
    sqliteDefinitionBody(sql) ===
      sqliteDefinitionBody(sqlControlDefinition("sqlite", "state"))
  );
}

async function sqliteTablePresent(
  producer: AnyDriver,
  tableName: string
): Promise<boolean> {
  const result = await producer._executeRaw<Record<string, unknown>>(
    "SELECT EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?)",
    [tableName]
  );
  if (result.rows.length !== 1) {
    throw invalidControlState("Control catalog probe must return 1 row");
  }
  return readFlag(Object.values(result.rows[0]!)[0]) === true;
}

export const sqliteControlDialect: ControlDialect = {
  placeholder: () => "?",
  jsonField: (field) => `json_extract(payload, '$.${field}')`,
  markerMatch: (_first, { revision, pathHash }) => ({
    sql: "CAST(json_extract(payload, '$.revision') AS INTEGER) = ? AND json_extract(payload, '$.pathHash') = ?",
    params: [revision, pathHash],
  }),
  createTableSql: (driver, table) =>
    `CREATE TABLE IF NOT EXISTS ${qualifiedName(driver, CONTROL_TABLES[table])} ${sqlControlDefinition("sqlite", table)}`,
  async inspectPresence(producer) {
    const statePresent = await sqliteTablePresent(
      producer,
      CONTROL_TABLES.state
    );
    const logPresent = await sqliteTablePresent(producer, CONTROL_TABLES.log);
    return { statePresent, logPresent };
  },
  assertAuthentic(producer, driver, scope) {
    return assertSqlControlAuthentic(
      producer,
      driver,
      scope,
      async () => {
        const result = await producer._executeRaw<{ sql: unknown }>(
          "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?",
          [CONTROL_TABLES.state]
        );
        const sql = result.rows[0]?.sql;
        return (
          result.rows.length === 1 &&
          typeof sql === "string" &&
          isSqliteStateControlDefinition(CONTROL_TABLES.state, sql)
        );
      },
      () =>
        producer._executeRaw<Record<string, unknown>>(
          "SELECT EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND tbl_name IN (?, ?)) AS attached",
          [CONTROL_TABLES.state, CONTROL_TABLES.log]
        )
    );
  },
};
