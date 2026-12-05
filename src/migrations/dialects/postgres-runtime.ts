/**
 * `viborm/migrations/postgres/runtime`: lightweight production runtime
 * migrations (`status`, `apply`, `verify`, `log`) with only the PostgreSQL
 * runtime migration driver registered (no DDL generators, no `catalog-digest`,
 * no offline authoring, diffing, push, reset, or rollback code).
 */

import { postgresRuntimeMigrationDriver } from "../drivers/postgres/runtime";
import { registerRuntimeMigrationDriver } from "../drivers/registry";

registerRuntimeMigrationDriver(postgresRuntimeMigrationDriver);

export * from "../runtime-index";
