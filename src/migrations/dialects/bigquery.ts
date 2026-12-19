/**
 * `viborm/migrations/bigquery`: the `viborm/migrations` API with only the
 * BigQuery migration driver registered. BigQuery is read, never migrated:
 * this entry is what introspection of a warehouse binds to, and every command
 * that would write is refused before it sends anything.
 */

import { registerMigrationDriver } from "../drivers";
import { bigqueryMigrationDriver } from "../drivers/bigquery";

registerMigrationDriver(bigqueryMigrationDriver);

export * from "../index";
