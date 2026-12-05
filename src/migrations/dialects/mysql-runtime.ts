/**
 * `viborm/migrations/mysql/runtime`: lightweight production runtime
 * migrations (`status`, `apply`, `verify`, `log`) with only the MySQL
 * runtime migration driver registered (no DDL generators, no offline
 * authoring, diffing, push, reset, or rollback code).
 */

import { registerRuntimeMigrationDriver } from "../drivers/registry";
import { mysqlRuntimeMigrationDriver } from "../drivers/mysql/runtime";

registerRuntimeMigrationDriver(mysqlRuntimeMigrationDriver);

export * from "../runtime-index";
