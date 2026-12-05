/**
 * Migration Driver Exports & Registry
 *
 * Re-exports the runtime-safe driver registry alongside the full authoring
 * `MigrationDriver` base class. Runtime-only modules import `./registry`
 * directly so bundlers never merge `./base` into runtime chunks.
 */

export type {
  AddColumnOperation,
  AddForeignKeyOperation,
  AddPrimaryKeyOperation,
  AddUniqueConstraintOperation,
  AlterColumnOperation,
  AlterEnumOperation,
  CreateEnumOperation,
  CreateIndexOperation,
  CreateTableOperation,
  DDLContext,
  DropColumnOperation,
  DropEnumOperation,
  DropForeignKeyOperation,
  DropIndexOperation,
  DropPrimaryKeyOperation,
  DropTableOperation,
  DropUniqueConstraintOperation,
  RenameColumnOperation,
  RenameTableOperation,
} from "./base";
export { MigrationDriver } from "./base";
export {
  type BoundMigrationDriver,
  getMigrationDriver,
  getRuntimeMigrationDriver,
  registerMigrationDriver,
  registerRuntimeMigrationDriver,
} from "./registry";
export { RuntimeMigrationDriver } from "./runtime-base";
export type { Dialect, MigrationCapabilities } from "./types";
