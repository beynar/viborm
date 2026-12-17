/**
 * Runtime catalog helpers needed by `control.ts`, `status-v1.ts`, `apply-v1.ts`,
 * and live drivers without pulling the authoring probe compilers from
 * `catalog-probes.ts`.
 */

import type { AnyDriver } from "../drivers/driver";
import { MigrationError, VibORMErrorCode } from "../errors";
import { renderQualifiedIdentifier } from "../sql/identifiers";
import type { BoundMigrationDriver, MigrationDriver } from "./drivers";
import type { MigrationParameterV1 } from "./v1-types";

export interface CatalogProbe {
  readonly id: string;
  readonly sql: string;
  readonly parameters: readonly MigrationParameterV1[];
  readonly equals: boolean;
}

export type CatalogProbeLifetime = "live-command" | "stored-artifact";

export function driverNamespace(driver: MigrationDriver): string | undefined {
  return (
    driver.namespace ??
    (driver.target?.dialect === "postgresql"
      ? driver.target.namespace
      : undefined)
  );
}

export function boundCatalogNamespace(driver: MigrationDriver): string {
  const value = driverNamespace(driver);
  if (value) return value;
  throw new MigrationError(
    "Catalog probe requires a bound migration namespace",
    VibORMErrorCode.MIGRATION_INVALID_STATE,
    { meta: { driver: driver.dialect } }
  );
}

export const PG_CLASS_NS =
  "pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace";
export const SURREAL_TABLE_EXISTS_SQL =
  "RETURN [{ present: (INFO FOR DB STRUCTURE).tables.name CONTAINS $p1 }]";
export const MYSQL_TABLE_EXISTS_SQL =
  "SELECT EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = ? AND table_name = ?)";
export const SQLITE_TABLE_EXISTS_SQL =
  "SELECT EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?)";

export function tableExistsProbe(
  driver: MigrationDriver,
  tableName: string,
  exists: boolean,
  lifetime: CatalogProbeLifetime = "live-command"
): CatalogProbe {
  const d = driver.dialect;
  const str = (value: string): MigrationParameterV1 => ({
    kind: "string",
    value,
  });
  const [sql, parameters]: [string, MigrationParameterV1[]] =
    d === "surrealql"
      ? [SURREAL_TABLE_EXISTS_SQL, [str(tableName)]]
      : d === "postgresql"
        ? [
            `SELECT EXISTS (SELECT 1 FROM ${PG_CLASS_NS} WHERE n.nspname = $1 AND c.relname = $2 AND c.relkind IN ('r', 'p'))`,
            [str(boundCatalogNamespace(driver)), str(tableName)],
          ]
        : d === "mysql"
          ? [
              MYSQL_TABLE_EXISTS_SQL,
              [
                lifetime === "stored-artifact"
                  ? { kind: "target-namespace" }
                  : str(boundCatalogNamespace(driver)),
                str(tableName),
              ],
            ]
          : [SQLITE_TABLE_EXISTS_SQL, [str(tableName)]];
  return {
    id: `table:${exists ? "exists" : "absent"}:${tableName}`,
    sql,
    parameters,
    equals: exists,
  };
}

/** One index an interrupted CONCURRENTLY build left INVALID. */
export interface InvalidIndex {
  readonly table: string;
  readonly index: string;
}

/**
 * The INVALID indexes on the estate's managed tables. Only PostgreSQL has the
 * state: MySQL and SQLite build an index or fail without leaving one behind.
 */
export async function readInvalidIndexes(
  producer: AnyDriver,
  driver: BoundMigrationDriver
): Promise<readonly InvalidIndex[]> {
  return (
    (await driver.controlDialect?.readInvalidIndexes?.(producer, driver)) ?? []
  );
}

export function boundNamespace(
  driver: BoundMigrationDriver
): string | undefined {
  return driverNamespace(driver);
}

/**
 * One object's name as a live statement spells it: qualified with the bound
 * namespace, or bare on SQLite and on unbound MySQL.
 */
export function qualifiedName(
  driver: BoundMigrationDriver,
  name: string
): string {
  return renderQualifiedIdentifier(
    (part) => driver.escapeIdentifier(part),
    driver.target.dialect === "sqlite" || driver.target.dialect === "surrealql"
      ? undefined
      : driverNamespace(driver),
    name
  );
}
