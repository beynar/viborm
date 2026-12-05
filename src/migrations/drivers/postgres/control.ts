/**
 * PostgreSQL control-plane catalog discovery, authentication, and SQL syntax.
 */

import type { AnyDriver } from "../../../drivers/driver";
import { isRecord } from "../../../validation/value-guards";
import { canonicalizeJsonText } from "../../canonical-json";
import {
  boundCatalogNamespace,
  boundNamespace,
  type InvalidIndex,
  qualifiedName,
} from "../../catalog-runtime";
import {
  CONTROL_TABLES,
  type ControlDialect,
  type ControlTable,
  controlColumns,
  invalidControlState,
  normalizeSingletonCheck,
  sqlControlDefinition,
  unauthControlMessage,
  unreadableControl,
} from "../../control-types";
import { readFlag } from "../../v1-parse-shared";
import type { BoundMigrationDriver } from "..";
import { throwIfCatalogRefusal } from "./catalog-refusal";

interface PostgresControlTable {
  readonly kind: unknown;
  readonly partition: unknown;
  readonly columns: unknown;
  readonly constraints: unknown;
  readonly indexes: unknown;
  readonly executable: unknown;
}

export interface PostgresControlCatalog {
  readonly state: PostgresControlTable | undefined;
  readonly log: PostgresControlTable | undefined;
}

const POSTGRES_CONTROL_CATALOG = `SELECT control.position,c.relkind::text AS kind,c.relispartition AS partition,(SELECT json_agg(json_build_array(a.attname::text,pg_catalog.format_type(a.atttypid,a.atttypmod),a.attnotnull,a.atthasdef,a.attidentity::text,a.attgenerated::text) ORDER BY a.attnum) FROM pg_catalog.pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped)::text AS columns,(SELECT json_agg(json_build_array(k.contype::text,k.conname::text,pg_catalog.pg_get_constraintdef(k.oid,true)) ORDER BY k.conname) FROM pg_catalog.pg_constraint k WHERE k.conrelid = c.oid AND k.contype <> 'n')::text AS constraints,(SELECT count(*) FROM pg_catalog.pg_index i WHERE i.indrelid = c.oid)::text AS indexes,(EXISTS (SELECT 1 FROM pg_catalog.pg_trigger g WHERE g.tgrelid = c.oid AND NOT g.tgisinternal) OR EXISTS (SELECT 1 FROM pg_catalog.pg_rewrite w WHERE w.ev_class = c.oid AND w.rulename <> '_RETURN') OR EXISTS (SELECT 1 FROM pg_catalog.pg_policy p WHERE p.polrelid = c.oid) OR c.relrowsecurity OR c.relforcerowsecurity) AS executable FROM (VALUES (1,$2::text),(2,$3::text)) AS control(position,name) LEFT JOIN pg_catalog.pg_class c ON c.relname = control.name AND c.relkind IN ('r','p') AND c.relnamespace = (SELECT oid FROM pg_catalog.pg_namespace WHERE nspname = $1::text) ORDER BY control.position`;

function readCatalogJson(value: unknown): unknown {
  if (typeof value !== "string") return null;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function readCatalogRows(
  value: unknown
): readonly (readonly unknown[])[] | undefined {
  if (value === null) return [];
  const rows: unknown = readCatalogJson(value);
  if (!Array.isArray(rows)) return undefined;
  const checked: (readonly unknown[])[] = [];
  for (const row of rows) {
    if (!Array.isArray(row)) return undefined;
    checked.push(row);
  }
  return checked;
}

function presentControlTable(row: unknown): PostgresControlTable | undefined {
  if (!isRecord(row) || row.kind === null || row.kind === undefined) return;
  const { kind, partition, columns, constraints, indexes, executable } = row;
  return { kind, partition, columns, constraints, indexes, executable };
}

function hasPostgresShape(
  table: PostgresControlTable,
  kind: ControlTable
): boolean {
  const columns = controlColumns("postgresql", kind);
  const constraints = readCatalogRows(table.constraints);
  if (constraints === undefined) return false;
  const checks = constraints.filter((c) => c[0] === "c");
  const keys = constraints.filter((c) => c[0] === "p");
  return (
    table.kind === "r" &&
    readFlag(table.partition) === false &&
    String(table.indexes) === "1" &&
    canonicalizeJsonText(readCatalogJson(table.columns)) ===
      canonicalizeJsonText(
        columns.map(([name, type]) => [
          name,
          type.toLowerCase(),
          true,
          false,
          "",
          "",
        ])
      ) &&
    constraints.length === keys.length + checks.length &&
    keys.length === 1 &&
    keys[0]?.[1] === `${CONTROL_TABLES[kind]}_pkey` &&
    keys[0]?.[2] === `PRIMARY KEY (${columns[0]![0]})` &&
    checks.length === (kind === "state" ? 1 : 0) &&
    checks.every((check) => normalizeSingletonCheck(check[2]) === "singleton=1")
  );
}

async function readPostgresControlCatalog(
  producer: AnyDriver,
  driver: BoundMigrationDriver
): Promise<PostgresControlCatalog> {
  let rows: readonly Record<string, unknown>[];
  try {
    ({ rows } = await producer._executeRaw<Record<string, unknown>>(
      POSTGRES_CONTROL_CATALOG,
      [boundNamespace(driver), CONTROL_TABLES.state, CONTROL_TABLES.log]
    ));
  } catch (failure) {
    throwIfCatalogRefusal("control catalog", failure);
    throw unreadableControl(
      unauthControlMessage("pair", "unreadable"),
      failure
    );
  }
  if (rows.length !== 2) {
    throw invalidControlState("Control catalog read must return 2 rows");
  }
  return {
    state: presentControlTable(rows[0]),
    log: presentControlTable(rows[1]),
  };
}

function assertPostgresControlAuthentic(
  { state, log }: PostgresControlCatalog,
  scope: "pair" | "state"
): void {
  const pair = scope === "pair";
  if (
    !(
      state &&
      hasPostgresShape(state, "state") &&
      (!pair || (log && hasPostgresShape(log, "log")))
    )
  )
    throw invalidControlState(unauthControlMessage(scope, "unexpected"));
  if (
    readFlag(state.executable) !== false ||
    (pair && readFlag(log?.executable) !== false)
  )
    throw invalidControlState(unauthControlMessage(scope, "attached"));
}

async function readPgInvalidIndexes(
  producer: AnyDriver,
  driver: BoundMigrationDriver
): Promise<readonly InvalidIndex[]> {
  const result = await producer._executeRaw<InvalidIndex>(
    `SELECT t.relname AS "table", i.relname AS "index" FROM pg_catalog.pg_index x JOIN pg_catalog.pg_class i ON i.oid = x.indexrelid JOIN pg_catalog.pg_class t ON t.oid = x.indrelid JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace WHERE n.nspname = $1 AND t.relkind = 'r' AND NOT (x.indisvalid AND x.indisready) ORDER BY t.relname, i.relname`,
    [boundCatalogNamespace(driver)]
  );
  const managed = driver.target.tables;
  return result.rows.filter(
    (row) => managed === undefined || managed.includes(row.table)
  );
}

export const postgresControlDialect: ControlDialect = {
  placeholder: (index) => `$${index}`,
  jsonField: (field) => `payload::json->>'${field}'`,
  markerMatch: (first, { revision, pathHash }) => ({
    sql: `(payload::json->>'revision')::bigint = $${first} AND payload::json->>'pathHash' = $${first + 1}`,
    params: [revision, pathHash],
  }),
  createTableSql: (driver, table) =>
    `CREATE TABLE IF NOT EXISTS ${qualifiedName(driver, CONTROL_TABLES[table])} ${sqlControlDefinition("postgresql", table)}`,
  async readCatalog(producer, driver) {
    const catalog = await readPostgresControlCatalog(producer, driver);
    return {
      statePresent: catalog.state !== undefined,
      logPresent: catalog.log !== undefined,
      catalog,
    };
  },
  inspectPresence(producer, driver) {
    return this.readCatalog!(producer, driver);
  },
  async assertAuthentic(producer, driver, scope, catalog) {
    assertPostgresControlAuthentic(
      (catalog as PostgresControlCatalog | undefined) ??
        (await readPostgresControlCatalog(producer, driver)),
      scope
    );
  },
  readInvalidIndexes: readPgInvalidIndexes,
};
