/**
 * `viborm/migrations/mysql/runtime`: lightweight production runtime
 * migrations (`status`, `apply`, `verify`, `log`) with only the MySQL
 * runtime migration driver registered (no DDL generators, no offline
 * authoring, diffing, push, reset, or rollback code).
 */

import { mysqlRuntimeMigrationDriver } from "../drivers/mysql/runtime";
import { registerRuntimeMigrationDriver } from "../drivers/registry";

registerRuntimeMigrationDriver(mysqlRuntimeMigrationDriver);

export * from "../runtime-index";
