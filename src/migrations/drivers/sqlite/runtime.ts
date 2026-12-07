/**
 * Lightweight SQLite / LibSQL Runtime Migration Driver
 *
 * Implements only what live migration execution (`apply`, `status`, `verify`,
 * `log`) needs: batched table-valued PRAGMA introspection, dependent-trigger
 * preflight, adoption hazards, foreign-key pragma lifting, and manual-SQL
 * storage canonicalization.
 *
 * Imports ZERO DDL generators, ZERO `SQLiteAdapter`, ZERO `differ.ts`,
 * ZERO `compile.ts`, ZERO `native-rename.ts`, ZERO `type-mapping.ts`.
 */

import type { AnyModel } from "@schema/model";
import {
  isSqliteBareIdentifierCharacter,
  readSqliteIdentifier,
  skipSqlNonStructuralRegion,
} from "../../../adapters/databases/sqlite/storage/sql-lexing";
import { isSqliteFts5TriggerName } from "../../../adapters/databases/sqlite/storage/fts5";
import type { AnyDriver } from "../../../drivers/driver";
import { MigrationError, VibORMErrorCode } from "../../../errors";
import {
  liftForeignKeyPragmas,
  withForeignKeysLifted,
} from "../../foreign-keys";
import { canonicalizeSqliteStorage } from "../../sqlite-storage-audit";
import type { SchemaSnapshot } from "../../types";
import type { MigrationOperationV1 } from "../../v1-types";
import {
  type LiveRelation,
  refuseRelationCollision,
  viewRelationNames,
} from "../../view";
import { type AdoptionHazard, RuntimeMigrationDriver } from "../runtime-base";
import type { MigrationCapabilities } from "../types";
import { sqliteControlDialect } from "./control";
import { autoTableComment, introspect, sqliteTableHazards } from "./introspect";
import { sqliteLockBridge } from "./lock-bridge";

const RECREATION_PREFIX = "__new_";
const CREATE_TABLE = /^CREATE\s+TABLE\s+/i;
const ALTER_TABLE = /^ALTER\s+TABLE\s+/i;
const RENAME_TO = /^\s+RENAME\s+TO\s+/i;
const CREATE_DEPENDENT =
  /^CREATE\s+(?:TEMP(?:ORARY)?\s+)?(TRIGGER|VIEW)\s+(?:IF\s+NOT\s+EXISTS\s+)?/i;
const DROP_DEPENDENT = /^DROP\s+(?:TRIGGER|VIEW)\s+(?:IF\s+EXISTS\s+)?/i;
const DROP_TABLE = /^DROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?/i;
const IDENTIFIER_OPENERS = '"`[';
const QUALIFIER_DOT = /^\s*\./;
const SQLITE_RESERVED_WORD =
  /^(?:add|all|alter|and|as|autoincrement|between|case|check|collate|commit|constraint|create|default|deferrable|delete|distinct|drop|else|escape|except|exists|foreign|from|group|having|in|index|insert|intersect|into|is|isnull|join|limit|not|nothing|notnull|null|on|or|order|primary|references|returning|select|set|table|then|to|transaction|union|unique|update|using|values|when|where)$/;

export interface SqliteDependent {
  readonly type: string;
  readonly name: string;
  readonly sql: string | null;
  readonly table?: string;
}

function readObjectName(text: string, index: number) {
  const first = readSqliteIdentifier(text, index);
  const dot = first ? QUALIFIER_DOT.exec(text.slice(first.end)) : null;
  return first && dot
    ? readSqliteIdentifier(text, first.end + dot[0].length)
    : first;
}

function sqlNamesTable(sql: string, ownName: string, table: string): boolean {
  let ownNamePending = true;
  let index = 0;
  while (index < sql.length) {
    const character = sql.charAt(index);
    const token =
      IDENTIFIER_OPENERS.includes(character) ||
      isSqliteBareIdentifierCharacter(character)
        ? readSqliteIdentifier(sql, index)
        : undefined;
    if (token) {
      const name = token.value.toLowerCase();
      if (ownNamePending && name === ownName.toLowerCase()) {
        ownNamePending = false;
      } else if (
        name === table &&
        (token.quoted || !SQLITE_RESERVED_WORD.test(name))
      ) {
        return true;
      }
      index = token.end;
    } else {
      index = Math.max(skipSqlNonStructuralRegion(sql, index), index + 1);
    }
  }
  return false;
}

export function lostSqliteDependents(
  program: readonly string[],
  catalog: readonly SqliteDependent[]
): { readonly table: string; readonly dependent: SqliteDependent }[] {
  const dependents = new Map(
    catalog.map((row) => [row.name.toLowerCase(), row])
  );
  const formerNames = new Map<string, string>();
  const lost: { table: string; dependent: SqliteDependent }[] = [];
  for (const statement of program) {
    let text = statement.trim();
    let skipped = skipSqlNonStructuralRegion(text, 0);
    while (skipped > 0) {
      text = text.slice(skipped).trimStart();
      skipped = skipSqlNonStructuralRegion(text, 0);
    }
    const create = CREATE_TABLE.exec(text);
    const alter = ALTER_TABLE.exec(text);
    const created = CREATE_DEPENDENT.exec(text);
    const drop = DROP_DEPENDENT.exec(text);
    const dropTable = DROP_TABLE.exec(text);
    const head = create ?? alter ?? created ?? drop ?? dropTable;
    const name = head && readObjectName(text, head[0].length);
    if (!name) continue;
    const key = name.value.toLowerCase();
    if (created) {
      const type = created[1]!.toLowerCase();
      dependents.set(key, { type, name: name.value, sql: text });
    } else if (drop) {
      dependents.delete(key);
    } else if (dropTable) {
      const live = (formerNames.get(key) ?? name.value).toLowerCase();
      for (const [dependentKey, dependent] of dependents) {
        if (dependent.type === "trigger" && dependent.table === live) {
          dependents.delete(dependentKey);
        }
      }
    } else if (create && key.startsWith(RECREATION_PREFIX)) {
      const rebuilt = name.value.slice(RECREATION_PREFIX.length);
      const table = formerNames.get(rebuilt.toLowerCase()) ?? rebuilt;
      const spellings = [rebuilt.toLowerCase(), table.toLowerCase()];
      for (const [dependentKey, dependent] of dependents) {
        if (
          dependent.type === "trigger" &&
          isSqliteFts5TriggerName(dependent.name)
        ) {
          dependents.delete(dependentKey);
          continue;
        }
        const sql = dependent.sql ?? "";
        if (!spellings.some((s) => sqlNamesTable(sql, dependent.name, s)))
          continue;
        lost.push({ table, dependent });
        dependents.delete(dependentKey);
      }
    } else if (alter && !key.startsWith(RECREATION_PREFIX)) {
      const rename = RENAME_TO.exec(text.slice(name.end));
      const to =
        rename && readSqliteIdentifier(text, name.end + rename[0].length);
      if (to)
        formerNames.set(
          to.value.toLowerCase(),
          formerNames.get(key) ?? name.value
        );
    }
  }
  return lost;
}

export const SQLITE_CAPABILITIES: MigrationCapabilities = {
  supportsNativeEnums: false,
  supportsAddEnumValueInTransaction: true,
  supportsIndexTypes: ["btree", "fulltext"],
  supportsNativeArrays: false,
  supportsAddForeignKeyViaAlter: false,
  introspectionReadsConstraintNames: false,
};

/** A trigger on the table, and what its stored definition declares beyond the snapshot. */
export async function sqliteAdoptionHazards(
  tables: readonly string[],
  executeRaw: Parameters<typeof introspect>[0]
): Promise<readonly AdoptionHazard[]> {
  if (tables.length === 0) return [];
  const hazards: AdoptionHazard[] = [];
  const rowsByTable = new Map<
    string,
    { type: string; name: string; sql: string | null }[]
  >();
  // Chunk at 50 params to stay well under Cloudflare D1's 100-param ceiling.
  for (let offset = 0; offset < tables.length; offset += 50) {
    const chunk = tables.slice(offset, offset + 50);
    const placeholders = chunk.map(() => "lower(?)").join(", ");
    const { rows } = await executeRaw<{
      tbl: string;
      type: string;
      name: string;
      sql: string | null;
    }>(
      `SELECT lower(tbl_name) AS tbl, type, name, sql FROM sqlite_master WHERE type IN ('table', 'trigger') AND lower(tbl_name) IN (${placeholders}) ORDER BY type, name`,
      chunk
    );
    for (const row of rows) {
      let bucket = rowsByTable.get(row.tbl);
      if (!bucket) {
        bucket = [];
        rowsByTable.set(row.tbl, bucket);
      }
      bucket.push(row);
    }
  }
  for (const table of tables) {
    const rows = rowsByTable.get(table.toLowerCase());
    if (!rows) continue;
    for (const row of rows) {
      const features =
        row.type === "trigger"
          ? [`trigger "${row.name}"`]
          : sqliteTableHazards(row.sql ?? "");
      hazards.push(...features.map((feature) => ({ table, feature })));
    }
  }
  return hazards;
}

/**
 * Also refuses, by name, every trigger and view a table recreation in
 * `program` would lose. A recreation drops the table, and SQLite drops its
 * triggers with it silently; a view or another table's trigger that reads it
 * fails the swap with an error that names neither.
 */
export async function sqlitePreflightSchemaRequirements(
  snapshots: readonly SchemaSnapshot[],
  executeRaw: Parameters<typeof introspect>[0],
  program: readonly string[]
): Promise<boolean> {
  const names = new Set(
    snapshots.flatMap((snapshot) => [
      ...snapshot.tables.map((table) => table.name),
      ...(snapshot.views ?? []).flatMap(viewRelationNames),
    ])
  );
  if (
    names.size === 0 &&
    !program.some((statement) =>
      statement.toLowerCase().includes(RECREATION_PREFIX)
    )
  ) {
    return false;
  }
  const objects = await executeRaw<SqliteDependent>(
    "SELECT type, name, sql, lower(tbl_name) AS \"table\" FROM sqlite_master WHERE type IN ('table', 'view', 'trigger')"
  );
  refuseRelationCollision(
    "SQLite",
    snapshots,
    objects.rows.flatMap((row): LiveRelation[] =>
      names.has(row.name) && (row.type === "table" || row.type === "view")
        ? [
            {
              name: row.name,
              kind: row.type,
              definition: row.sql,
              comment: autoTableComment(row.sql),
            },
          ]
        : []
    )
  );
  const lost = lostSqliteDependents(
    program,
    objects.rows.filter((row) => row.type !== "table")
  );
  if (lost.length > 0)
    throw new MigrationError(
      `Cannot rebuild SQLite ${lost.map(({ table, dependent }) => `"${table}" (${dependent.type} "${dependent.name}")`).join("; ")}; drop dependents first.`,
      VibORMErrorCode.MIGRATION_INVALID_STATE,
      {
        meta: {
          table: lost[0]!.table,
          dependents: lost.map(
            ({ dependent }) => `${dependent.type}:${dependent.name}`
          ),
          feature: "table recreation",
        },
      }
    );
  return false;
}

export function sqliteRunWithForeignKeysLifted<T>(
  pinned: AnyDriver,
  statements: readonly string[],
  transactional: boolean,
  run: (
    inside: <R>(
      transaction: AnyDriver,
      body: (producer: AnyDriver) => Promise<R>
    ) => Promise<R>
  ) => Promise<T>
): Promise<T> {
  const { bracket } = liftForeignKeyPragmas(pinned, [...statements]);
  if (!transactional) {
    return run((transaction, body) => body(transaction));
  }
  return withForeignKeysLifted(pinned, bracket, run);
}

export class SQLiteRuntimeMigrationDriver extends RuntimeMigrationDriver {
  readonly dialect = "sqlite" as const;
  readonly driverName: string;
  readonly capabilities: MigrationCapabilities = SQLITE_CAPABILITIES;
  override readonly controlDialect = sqliteControlDialect;
  override readonly sqliteLockBridge = sqliteLockBridge;

  constructor(driverName = "sqlite3") {
    super();
    this.driverName = driverName;
  }

  escapeIdentifier(name: string): string {
    return `"${name.replaceAll('"', '""')}"`;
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

  override adoptionHazards(
    tables: readonly string[],
    executeRaw: Parameters<typeof introspect>[0]
  ): Promise<readonly AdoptionHazard[]> {
    return sqliteAdoptionHazards(tables, executeRaw);
  }

  override preflightSchemaRequirements(
    snapshots: readonly SchemaSnapshot[],
    executeRaw: Parameters<typeof introspect>[0],
    program: readonly string[]
  ): Promise<boolean> {
    return sqlitePreflightSchemaRequirements(snapshots, executeRaw, program);
  }

  override runWithForeignKeysLifted<T>(
    pinned: AnyDriver,
    statements: readonly string[],
    transactional: boolean,
    run: (
      inside: <R>(
        transaction: AnyDriver,
        body: (producer: AnyDriver) => Promise<R>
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
    producer: AnyDriver,
    operations: readonly MigrationOperationV1[],
    models: Record<string, AnyModel>,
    snapshot: SchemaSnapshot
  ): Promise<void> {
    return canonicalizeSqliteStorage(producer, operations, models, snapshot);
  }

  generateAcquireLock(_lockId: number): string | null {
    return null;
  }

  generateReleaseLock(_lockId: number): string | null {
    return null;
  }
}

export const sqlite3RuntimeMigrationDriver = new SQLiteRuntimeMigrationDriver(
  "sqlite3"
);
export const libsqlRuntimeMigrationDriver = new SQLiteRuntimeMigrationDriver(
  "libsql"
);
