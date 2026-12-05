/**
 * `viborm/migrations/postgres/runtime`: lightweight production runtime
 * migrations (`status`, `apply`, `verify`, `log`) with only the PostgreSQL
 * runtime migration driver registered (no DDL generators, no `catalog-digest`,
 * no offline authoring, diffing, push, reset, or rollback code).
 */

import { registerRuntimeMigrationDriver } from "../drivers/registry";
import { postgresRuntimeMigrationDriver } from "../drivers/postgres/runtime";

registerRuntimeMigrationDriver(postgresRuntimeMigrationDriver);

export * from "../runtime-index";
