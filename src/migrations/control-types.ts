/**
 * Shared control-table names, dialect protocol contract, and compact error
 * helpers used by `control.ts` and dialect-owned control adapters.
 */

import type { AnyDriver } from "../drivers/driver";
import { isRetryableError, MigrationError, VibORMErrorCode } from "../errors";
import { errorCause } from "../errors/diagnostic-safety";
import { type InvalidIndex, qualifiedName } from "./catalog-runtime";
import type { BoundMigrationDriver } from "./drivers";
import { providerFacts } from "./execute-dispatch";
import type { MigrationMarkerV1 } from "./v1-types";

/** The reserved control pair: the marker's table and the ledger's. */
export const CONTROL_TABLES: { readonly state: string; readonly log: string } =
  Object.freeze({
    state: "_viborm_migration_state",
    log: "_viborm_migration_log",
  });

/** The reserved table owned by VibORM's compiled program store (`viborm/program/store`). */
export const PROGRAM_STORE_TABLE = "_viborm_programs" as const;

export const isProgramStoreTable = (name: string, dialect?: string): boolean =>
  dialect === "sqlite" || dialect === "mysql"
    ? name.toLowerCase() === PROGRAM_STORE_TABLE
    : name === PROGRAM_STORE_TABLE;

export type ControlTable = keyof typeof CONTROL_TABLES;
export type MarkerIdentity = Pick<MigrationMarkerV1, "revision" | "pathHash">;

const CHECK_PREFIX = /^\s*check\s*/i;
const CHECK_FORMATTING = /[\s()"`]/g;

export function controlColumns(
  dialect: BoundMigrationDriver["target"]["dialect"],
  table: ControlTable
): readonly (readonly [name: string, type: string])[] {
  if (table === "state") {
    return [
      ["singleton", "INTEGER"],
      ["payload", "TEXT"],
    ];
  }
  const id = dialect === "mysql" ? "VARCHAR(64)" : "TEXT";
  return [
    ["event_id", id],
    ["attempt_id", id],
    ["kind", dialect === "mysql" ? "VARCHAR(32)" : "TEXT"],
    ["payload", "TEXT"],
  ];
}

export function sqlControlDefinition(
  dialect: BoundMigrationDriver["target"]["dialect"],
  table: ControlTable
): string {
  const check = table === "state" ? " CHECK (singleton = 1)" : "";
  const columns = controlColumns(dialect, table).map(([name, type], index) =>
    index === 0
      ? `${name} ${type} PRIMARY KEY${check}`
      : `${name} ${type} NOT NULL`
  );
  return `(\n      ${columns.join(",\n      ")}\n    )`;
}

export const sqlControlCreateTable =
  (
    dialect: "postgresql" | "mysql" | "sqlite"
  ): ControlDialect["createTableSql"] =>
  (driver, table) =>
    `CREATE TABLE IF NOT EXISTS ${qualifiedName(driver, CONTROL_TABLES[table])} ${sqlControlDefinition(dialect, table)}`;

export function normalizeSingletonCheck(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  return value
    .replace(CHECK_PREFIX, "")
    .replace(CHECK_FORMATTING, "")
    .toLowerCase();
}

export function invalidControlState(message: string): MigrationError {
  return new MigrationError(message, VibORMErrorCode.MIGRATION_INVALID_STATE);
}

export function unauthControlMessage(
  scope: "pair" | "state",
  kind: "unreadable" | "unexpected" | "attached"
): string {
  return `${scope === "state" ? "Partial state control table" : "Control tables"} ${
    kind === "unreadable"
      ? "cannot be authenticated"
      : kind === "unexpected"
        ? "unexpected definition"
        : "have executable attachments"
  }`;
}

export function unreadableControl(message: string, failure: unknown): unknown {
  const transient =
    isRetryableError(failure) ||
    (failure instanceof MigrationError &&
      failure.code === VibORMErrorCode.MIGRATION_LOCK_FAILED);
  return transient
    ? failure
    : new MigrationError(message, VibORMErrorCode.MIGRATION_INVALID_STATE, {
        cause: errorCause(failure),
        meta: providerFacts(failure),
      });
}

export interface ControlPresenceRead {
  readonly statePresent: boolean;
  readonly logPresent: boolean;
  readonly catalog?: unknown;
}

/** Dialect-owned control-table SQL and authentication hooks. */
export interface ControlDialect {
  placeholder(index: number): string;
  jsonField(field: string): string;
  markerMatch(
    first: number,
    expected: MarkerIdentity
  ): { readonly sql: string; readonly params: unknown[] };
  createTableSql(driver: BoundMigrationDriver, table: ControlTable): string;
  readonly dropTableVerb?: string;
  readonly readsAllLedger?: boolean;
  inspectPresence(
    producer: AnyDriver,
    driver: BoundMigrationDriver
  ): Promise<ControlPresenceRead>;
  assertAuthentic(
    producer: AnyDriver,
    driver: BoundMigrationDriver,
    scope: "pair" | "state",
    catalog?: unknown
  ): Promise<void>;
  readCatalog?(
    producer: AnyDriver,
    driver: BoundMigrationDriver
  ): Promise<ControlPresenceRead>;
  readInvalidIndexes?(
    producer: AnyDriver,
    driver: BoundMigrationDriver
  ): Promise<readonly InvalidIndex[]>;
}
