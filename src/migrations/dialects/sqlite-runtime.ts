/**
 * `viborm/migrations/sqlite/runtime`: lightweight production runtime
 * migrations (`status`, `apply`, `verify`, `log`) with only the SQLite/LibSQL
 * runtime migration drivers registered (no DDL generators, no offline
 * authoring, diffing, push, reset, or rollback code).
 */

import { registerRuntimeMigrationDriver } from "../drivers/registry";
import {
  libsqlRuntimeMigrationDriver,
  sqlite3RuntimeMigrationDriver,
} from "../drivers/sqlite/runtime";

registerRuntimeMigrationDriver(sqlite3RuntimeMigrationDriver);
registerRuntimeMigrationDriver(libsqlRuntimeMigrationDriver);

export * from "../runtime-index";
