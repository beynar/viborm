/**
 * MySQL control-plane presence, authentication, and SQL syntax.
 */

import type { AnyDriver } from "../../../drivers/driver";
import {
  boundCatalogNamespace,
  MYSQL_TABLE_EXISTS_SQL,
  qualifiedName,
} from "../../catalog-runtime";
import {
  CONTROL_TABLES,
  type ControlDialect,
  normalizeSingletonCheck,
  probeControlTablePresent,
  sqlControlDefinition,
} from "../../control-types";
import type { BoundMigrationDriver } from "..";
import { assertSqlControlAuthentic } from "../sql-control";

const mysqlTablePresent = (
  producer: AnyDriver,
  driver: BoundMigrationDriver,
  tableName: string
) =>
  probeControlTablePresent(producer, MYSQL_TABLE_EXISTS_SQL, [
    boundCatalogNamespace(driver),
    tableName,
  ]);

export const mysqlControlDialect: ControlDialect = {
  placeholder: () => "?",
  jsonField: (field) => `JSON_UNQUOTE(JSON_EXTRACT(payload, '$.${field}'))`,
  markerMatch: (_first, { revision, pathHash }) => ({
    sql: "CAST(JSON_UNQUOTE(JSON_EXTRACT(payload, '$.revision')) AS UNSIGNED) = ? AND JSON_UNQUOTE(JSON_EXTRACT(payload, '$.pathHash')) = ?",
    params: [revision, pathHash],
  }),
  createTableSql: (driver, table) =>
    `CREATE TABLE IF NOT EXISTS ${qualifiedName(driver, CONTROL_TABLES[table])} ${sqlControlDefinition("mysql", table)}`,
  async inspectPresence(producer, driver) {
    const statePresent = await mysqlTablePresent(
      producer,
      driver,
      CONTROL_TABLES.state
    );
    const logPresent = await mysqlTablePresent(
      producer,
      driver,
      CONTROL_TABLES.log
    );
    return { statePresent, logPresent };
  },
  assertAuthentic(producer, driver, scope) {
    return assertSqlControlAuthentic(
      producer,
      driver,
      scope,
      async () => {
        const result = await producer._executeRaw<{ definition: unknown }>(
          `SELECT cc.CHECK_CLAUSE AS definition
FROM information_schema.TABLE_CONSTRAINTS tc
JOIN information_schema.CHECK_CONSTRAINTS cc
  ON cc.CONSTRAINT_SCHEMA = tc.CONSTRAINT_SCHEMA
  AND cc.CONSTRAINT_NAME = tc.CONSTRAINT_NAME
WHERE tc.CONSTRAINT_SCHEMA = ?
  AND tc.TABLE_NAME = ?
  AND tc.CONSTRAINT_TYPE = 'CHECK'
ORDER BY tc.CONSTRAINT_NAME`,
          [driver.namespace, CONTROL_TABLES.state]
        );
        return (
          result.rows.length === 1 &&
          normalizeSingletonCheck(result.rows[0]?.definition) === "singleton=1"
        );
      },
      () =>
        producer._executeRaw<Record<string, unknown>>(
          "SELECT EXISTS (SELECT 1 FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = ? AND EVENT_OBJECT_TABLE IN (?, ?)) AS attached",
          [driver.namespace, CONTROL_TABLES.state, CONTROL_TABLES.log]
        )
    );
  },
};
