/**
 * Lightweight MySQL Runtime Migration Driver
 *
 * Implements only what live migration execution (`apply`, `status`, `verify`,
 * `log`) needs: introspection, database namespace proof, named locks, strict
 * session proof, interrupted decimal recovery, preflight, and adoption hazards.
 *
 * Imports ZERO DDL generators, ZERO `MySQLAdapter`, ZERO `compile.ts`,
 * ZERO `native-rename.ts`, ZERO `drivers/base.ts`.
 */

import { mysqlStringLiteral } from "../../../adapters/databases/mysql/string-literal";
import type { AnyDriver } from "../../../drivers/driver";
import { MigrationError, VibORMErrorCode } from "../../../errors";
import type { CatalogRead, CommandNamespaceResolver } from "../../target";
import type { SchemaSnapshot } from "../../types";
import {
  type LiveRelation,
  refuseRelationCollision,
  viewRelationNames,
} from "../../view";
import {
  type AdoptionHazard,
  RuntimeMigrationDriver,
} from "../runtime-base";
import type { MigrationCapabilities } from "../types";
import { type CatalogReader, resolveCatalogNamespace } from "./catalog";
import { planInterruptedMySQLDecimalRecovery } from "./decimal-recovery";
import { runSequentialProgram } from "./sequential-program";
import { mysqlControlDialect } from "./control";
import { introspect as introspectMySQL } from "./introspect";
import {
  mysqlAcquireLockStatement,
  mysqlLockAnswer,
  mysqlReleaseLockStatement,
  mysqlSelectTargetStatement,
  proveMySQLExactValueSession,
} from "./pinned-session";

export const MYSQL_TABLE_ENGINE = "InnoDB";
export const MYSQL_TABLE_COLLATION = "utf8mb4_0900_bin";
export const MYSQL_LOCK_TIMEOUT_SECONDS = 30;

export const MYSQL_CAPABILITIES: MigrationCapabilities = {
  supportsNativeEnums: true,
  supportsAddEnumValueInTransaction: false,
  supportsIndexTypes: ["btree", "fulltext", "spatial"],
  supportsNativeArrays: false,
  supportsAddForeignKeyViaAlter: true,
  introspectionReadsConstraintNames: true,
};

export function mysqlRequireLockScope(
  driver: Pick<RuntimeMigrationDriver, "namespace">
): string {
  if (driver.namespace === undefined) {
    throw new MigrationError(
      "MySQL migration driver is not bound to a database; configure namespace or database.",
      VibORMErrorCode.MIGRATION_INVALID_STATE,
      { meta: { dialect: "mysql", type: "unbound-database" } }
    );
  }
  return driver.namespace;
}

export async function mysqlPreflightSchemaRequirements(
  driver: Pick<RuntimeMigrationDriver, "namespace">,
  snapshots: readonly SchemaSnapshot[],
  executeRaw: CatalogReader
): Promise<boolean> {
  const names = new Set(
    snapshots.flatMap((snapshot) => [
      ...snapshot.tables.map((table) => table.name),
      ...(snapshot.views ?? []).flatMap(viewRelationNames),
    ])
  );
  if (names.size === 0) return false;
  const namespace = await resolveCatalogNamespace(executeRaw, driver.namespace);
  const relations = await executeRaw<{
    TABLE_NAME: string;
    TABLE_TYPE: string;
    VIEW_DEFINITION: string | null;
    TABLE_COMMENT: string | null;
  }>(
    "SELECT t.TABLE_NAME, t.TABLE_TYPE, v.VIEW_DEFINITION, t.TABLE_COMMENT FROM information_schema.TABLES t LEFT JOIN information_schema.VIEWS v ON v.TABLE_SCHEMA = t.TABLE_SCHEMA AND v.TABLE_NAME = t.TABLE_NAME WHERE t.TABLE_SCHEMA = ?",
    [namespace]
  );
  refuseRelationCollision(
    "MySQL",
    snapshots,
    relations.rows.flatMap((row): LiveRelation[] =>
      names.has(row.TABLE_NAME)
        ? [
            {
              name: row.TABLE_NAME,
              kind: row.TABLE_TYPE === "VIEW" ? "view" : "table",
              definition: row.VIEW_DEFINITION,
              comment: row.TABLE_COMMENT ?? undefined,
            },
          ]
        : []
    )
  );
  return false;
}

export async function mysqlAdoptionHazards(
  driver: Pick<RuntimeMigrationDriver, "namespace">,
  tables: readonly string[],
  executeRaw: CatalogReader
): Promise<readonly AdoptionHazard[]> {
  if (tables.length === 0) return [];
  const namespace = await resolveCatalogNamespace(executeRaw, driver.namespace);
  const placeholders = tables.map(() => "?").join(", ");
  const scope = [namespace, ...tables];
  const shapes = await executeRaw<{
    tbl: string;
    ENGINE: string | null;
    TABLE_COLLATION: string | null;
  }>(
    `SELECT TABLE_NAME AS tbl, ENGINE, TABLE_COLLATION FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME IN (${placeholders})`,
    scope
  );
  const triggers = await executeRaw<{ tbl: string; name: string }>(
    `SELECT EVENT_OBJECT_TABLE AS tbl, TRIGGER_NAME AS name FROM information_schema.TRIGGERS WHERE EVENT_OBJECT_SCHEMA = ? AND EVENT_OBJECT_TABLE IN (${placeholders}) ORDER BY TRIGGER_NAME`,
    scope
  );
  const checks = await executeRaw<{ tbl: string; name: string }>(
    `SELECT TABLE_NAME AS tbl, CONSTRAINT_NAME AS name FROM information_schema.TABLE_CONSTRAINTS WHERE TABLE_SCHEMA = ? AND TABLE_NAME IN (${placeholders}) AND CONSTRAINT_TYPE = 'CHECK' ORDER BY CONSTRAINT_NAME`,
    scope
  );
  const collated = await executeRaw<{ tbl: string; name: string }>(
    `SELECT TABLE_NAME AS tbl, COLUMN_NAME AS name FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME IN (${placeholders}) AND COLLATION_NAME IS NOT NULL AND COLLATION_NAME <> ? ORDER BY ORDINAL_POSITION`,
    [...scope, MYSQL_TABLE_COLLATION]
  );
  const shapeByTable = new Map(shapes.rows.map((r) => [r.tbl, r]));
  const group = (rows: readonly { tbl: string; name: string }[]) => {
    const map = new Map<string, string[]>();
    for (const row of rows) {
      let bucket = map.get(row.tbl);
      if (!bucket) {
        bucket = [];
        map.set(row.tbl, bucket);
      }
      bucket.push(row.name);
    }
    return map;
  };
  const triggersByTable = group(triggers.rows);
  const checksByTable = group(checks.rows);
  const collatedByTable = group(collated.rows);
  const hazards: AdoptionHazard[] = [];
  for (const table of tables) {
    const shape = shapeByTable.get(table);
    const features = [
      ...(triggersByTable.get(table) ?? []).map((name) => `trigger "${name}"`),
      ...(checksByTable.get(table) ?? []).map(
        (name) => `CHECK constraint "${name}"`
      ),
      ...(shape?.ENGINE && shape.ENGINE !== MYSQL_TABLE_ENGINE
        ? [`ENGINE=${shape.ENGINE}`]
        : []),
      ...(shape?.TABLE_COLLATION &&
      shape.TABLE_COLLATION !== MYSQL_TABLE_COLLATION
        ? [`the table collation ${shape.TABLE_COLLATION}`]
        : []),
      ...(collatedByTable.get(table) ?? []).map(
        (name) => `a collation on column "${name}"`
      ),
    ];
    hazards.push(...features.map((feature) => ({ table, feature })));
  }
  return hazards;
}

export async function mysqlProveSession<T extends RuntimeMigrationDriver>(
  driver: T,
  read: CatalogRead
): Promise<T> {
  await proveMySQLExactValueSession(
    read,
    `database "${driver.namespace ?? "(unbound)"}"`
  );
  const namespace = mysqlRequireLockScope(driver);
  let taken = false;
  let planned: Promise<readonly string[]> | undefined;
  const command: T = Object.create(driver);
  Object.defineProperty(command, "programPreamble", {
    value: async (producer: AnyDriver): Promise<readonly string[]> => {
      if (taken) return [];
      if (planned !== undefined) {
        await planned;
        return [];
      }
      planned = planInterruptedMySQLDecimalRecovery(
        (sql, params) => producer._executeRaw(sql, params),
        namespace,
        (name) => driver.escapeIdentifier(name)
      );
      try {
        const statements = await planned;
        taken = true;
        return statements;
      } catch (error) {
        planned = undefined;
        throw error;
      }
    },
  });
  Object.freeze(command);
  return command;
}

export function mysqlUnboundProgramPreamble(): Promise<readonly string[]> {
  return Promise.reject(
    new MigrationError(
      "MySQL sequential program is not bound to a locked command's recovery scope.",
      VibORMErrorCode.MIGRATION_INVALID_STATE,
      { meta: { dialect: "mysql", type: "unbound-migration-command" } }
    )
  );
}

export class MySQLRuntimeMigrationDriver
  extends RuntimeMigrationDriver
  implements CommandNamespaceResolver
{
  readonly dialect = "mysql" as const;
  readonly driverName = "mysql";
  readonly capabilities: MigrationCapabilities = MYSQL_CAPABILITIES;
  override readonly controlDialect = mysqlControlDialect;
  override readonly runSequentialProgram = runSequentialProgram;

  escapeIdentifier(name: string): string {
    if (name == null) {
      throw new MigrationError(
        "Cannot escape null or undefined identifier",
        VibORMErrorCode.INVALID_INPUT
      );
    }
    return `\`${String(name).replace(/`/g, "``")}\``;
  }

  introspect(executeRaw: CatalogReader): Promise<SchemaSnapshot> {
    return introspectMySQL(executeRaw, this.namespace, this.target?.tables);
  }

  override preflightSchemaRequirements(
    snapshots: readonly SchemaSnapshot[],
    executeRaw: CatalogReader
  ): Promise<boolean> {
    return mysqlPreflightSchemaRequirements(this, snapshots, executeRaw);
  }

  override adoptionHazards(
    tables: readonly string[],
    executeRaw: CatalogReader
  ): Promise<readonly AdoptionHazard[]> {
    return mysqlAdoptionHazards(this, tables, executeRaw);
  }

  override async proveNamespaceExists(
    executeRaw: CatalogReader
  ): Promise<void> {
    await this.resolveCommandNamespace(executeRaw);
  }

  async resolveCommandNamespace(read: CatalogRead): Promise<string> {
    return await resolveCatalogNamespace(read, this.namespace);
  }

  generateAcquireLock(_lockId: number): string | null {
    return mysqlAcquireLockStatement(
      mysqlRequireLockScope(this),
      MYSQL_LOCK_TIMEOUT_SECONDS,
      (value) => mysqlStringLiteral(value)
    );
  }

  generateReleaseLock(_lockId: number): string | null {
    return mysqlReleaseLockStatement(mysqlRequireLockScope(this), (value) =>
      mysqlStringLiteral(value)
    );
  }

  override provesLockAcquired(rows: readonly unknown[]): boolean {
    return mysqlLockAnswer(rows, "acquired");
  }

  override provesLockReleased(rows: readonly unknown[]): boolean {
    return mysqlLockAnswer(rows, "released");
  }

  override generateSelectTarget(): string | null {
    if (this.namespace === undefined) {
      return null;
    }
    return mysqlSelectTargetStatement(this.namespace, (name) =>
      this.escapeIdentifier(name)
    );
  }

  override proveSession(read: CatalogRead): Promise<this> {
    return mysqlProveSession(this, read);
  }

  override programPreamble(): Promise<readonly string[]> {
    return mysqlUnboundProgramPreamble();
  }
}

export const mysqlRuntimeMigrationDriver = new MySQLRuntimeMigrationDriver();
