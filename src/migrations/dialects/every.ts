/**
 * Writable drivers for migrations, plus read-only catalogs for introspection.
 * Callers register from their own entry
 * statement (`viborm/migrations`, the CLI), so the registration stays with
 * the entry a bundler keeps.
 */

import { registerMigrationDriver } from "../drivers";
import { bigqueryMigrationDriver } from "../drivers/bigquery";
import { clickhouseMigrationDriver } from "../drivers/clickhouse";
import { libsqlMigrationDriver } from "../drivers/libsql";
import { mysqlMigrationDriver } from "../drivers/mysql";
import { postgresMigrationDriver } from "../drivers/postgres";
import { snowflakeMigrationDriver } from "../drivers/snowflake";
import { sqlite3MigrationDriver } from "../drivers/sqlite";
import { surrealMigrationDriver } from "../drivers/surrealql";

export function registerWritableMigrationDrivers(): void {
  registerMigrationDriver(postgresMigrationDriver);
  registerMigrationDriver(sqlite3MigrationDriver);
  registerMigrationDriver(libsqlMigrationDriver);
  registerMigrationDriver(mysqlMigrationDriver);
  registerMigrationDriver(surrealMigrationDriver);
}

export function registerEveryMigrationDriver(): void {
  registerWritableMigrationDrivers();
  registerMigrationDriver(bigqueryMigrationDriver);
  registerMigrationDriver(clickhouseMigrationDriver);
  registerMigrationDriver(snowflakeMigrationDriver);
}
