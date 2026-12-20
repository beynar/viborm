/**
 * `viborm/migrations/clickhouse`: the `viborm/migrations` API with only the
 * ClickHouse migration driver registered. ClickHouse is read, never migrated:
 * this entry is what introspection of a warehouse binds to, and every command
 * that would write is refused before it sends anything.
 */

import { registerMigrationDriver } from "../drivers";
import { clickhouseMigrationDriver } from "../drivers/clickhouse";

registerMigrationDriver(clickhouseMigrationDriver);

export * from "../index";
