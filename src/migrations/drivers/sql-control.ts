/**
 * Shared control-table authentication helper for SQLite and MySQL.
 * Not imported by PostgreSQL or SurrealDB runtimes.
 */

import type { AnyDriver } from "../../drivers/driver";
import { MigrationError } from "../../errors";
import {
  CONTROL_TABLES,
  type ControlTable,
  controlColumns,
  invalidControlState,
  unauthControlMessage,
  unreadableControl,
} from "../control-types";
import { withManagedTables } from "../target";
import type { SchemaSnapshot, TableDef } from "../types";
import { readFlag } from "../v1-parse-shared";
import type { BoundMigrationDriver } from ".";

/** Probe whether one control table is present via a single-column flag query. */
export async function probeControlTablePresent(
  producer: AnyDriver,
  sql: string,
  params: readonly unknown[]
): Promise<boolean> {
  const result = await producer._executeRaw(sql, [...params]);
  if (result.rows.length !== 1) {
    throw invalidControlState("Control presence probe must return 1 row");
  }
  const flag = readFlag(Object.values(result.rows[0]!)[0]);
  if (flag === undefined) {
    throw invalidControlState("Control presence probe returned invalid flag");
  }
  return flag;
}

const SINGLETON_INT_TYPE = /^(?:int|integer|int4)(?:\(\d+\))?$/i;

function hasExpectedShape(
  table: TableDef,
  driver: BoundMigrationDriver,
  kind: ControlTable
): boolean {
  const mysql = driver.target.dialect === "mysql";
  const columns = controlColumns(driver.target.dialect, kind);
  return (
    table.columns.length === columns.length &&
    table.columns.every((column, index) => {
      const [name, type] = columns[index]!;
      return (
        column.name === name &&
        (name === "singleton"
          ? SINGLETON_INT_TYPE.test(column.type.trim())
          : column.type.toLowerCase() === type.toLowerCase()) &&
        column.nullable ===
          (driver.target.dialect === "sqlite" &&
            index === 0 &&
            type !== "INTEGER") &&
        column.default === undefined &&
        column.autoIncrement !== true &&
        column.decimal === undefined
      );
    }) &&
    table.primaryKey?.name ===
      (mysql ? "PRIMARY" : `${CONTROL_TABLES[kind]}_pkey`) &&
    table.primaryKey.columns.length === 1 &&
    table.primaryKey.columns[0] === columns[0]![0] &&
    table.indexes.length === 0 &&
    table.foreignKeys.length === 0 &&
    table.uniqueConstraints.length === 0 &&
    table.relationStorage === undefined
  );
}

export async function assertSqlControlAuthentic(
  producer: AnyDriver,
  driver: BoundMigrationDriver,
  scope: "pair" | "state",
  checkSingleton: () => Promise<boolean>,
  checkAttachments: () => Promise<{ readonly rows: Record<string, unknown>[] }>
): Promise<void> {
  let snapshot: SchemaSnapshot;
  try {
    snapshot = await withManagedTables(driver, [
      CONTROL_TABLES.log,
      CONTROL_TABLES.state,
    ]).introspect((sql, params) => producer._executeRaw(sql, params));
  } catch (failure) {
    if (failure instanceof MigrationError && scope === "pair") throw failure;
    throw unreadableControl(unauthControlMessage(scope, "unreadable"), failure);
  }
  const matches = (name: string) =>
    snapshot.tables.filter((table) => table.name === name);
  const [state, ...otherStates] = matches(CONTROL_TABLES.state);
  const [log, ...otherLogs] = matches(CONTROL_TABLES.log);
  if (
    !state ||
    otherStates.length > 0 ||
    !hasExpectedShape(state, driver, "state") ||
    (scope === "pair" &&
      !(log && otherLogs.length === 0 && hasExpectedShape(log, driver, "log")))
  ) {
    throw invalidControlState(unauthControlMessage(scope, "unexpected"));
  }
  let hasSingletonCheck: boolean;
  try {
    hasSingletonCheck = await checkSingleton();
  } catch (failure) {
    throw unreadableControl(unauthControlMessage(scope, "unreadable"), failure);
  }
  if (!hasSingletonCheck)
    throw invalidControlState(unauthControlMessage(scope, "unexpected"));
  let attached: boolean;
  try {
    const result = await checkAttachments();
    if (result.rows.length !== 1) {
      throw invalidControlState("Control attachment probe must return 1 row");
    }
    const flag = readFlag(Object.values(result.rows[0]!)[0]);
    if (flag === undefined) {
      throw invalidControlState(
        "Control attachment probe returned invalid flag"
      );
    }
    attached = flag;
  } catch (failure) {
    if (failure instanceof MigrationError) throw failure;
    throw unreadableControl(unauthControlMessage(scope, "unreadable"), failure);
  }
  if (attached)
    throw invalidControlState(unauthControlMessage(scope, "attached"));
}
