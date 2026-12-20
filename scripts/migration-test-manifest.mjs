import { readdirSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const migrationTestRoot = resolve(projectRoot, "tests/unit/migrations");

const localExtendedMigrationTests = Object.freeze([
  "constraint-identity.test.ts",
  "decimal-descriptor-ddl.test.ts",
  "decimal-sqlite-integrity.test.ts",
  "estate-adoption.test.ts",
  "geopoint-sqlite-convergence.test.ts",
  "introspect-schema-sqlite.test.ts",
  "migration-outcomes.test.ts",
  "incremental-snapshots-size.test.ts",
  "incremental-snapshots.test.ts",
  "polymorphic-push.test.ts",
  "reset-unknown-marker.test.ts",
  "sqlite-batch-refs-introspection.test.ts",
  "sqlite-datetime-diff-boundary.test.ts",
  "sqlite-datetime-recreation.test.ts",
  "sqlite-decimal-retype-rebuild.test.ts",
  "sqlite-exactly-once.test.ts",
  "sqlite-manual-storage-canonicalization.test.ts",
  "sqlite-recreation-foreign-key-parent.test.ts",
  "sqlite-recreation-indexes.test.ts",
  "sqlite-unique-constraint.test.ts",
  "sqlite-verified-foreign-key-lift.test.ts",
  "sqlite-without-rowid.test.ts",
  "table-drop-order.test.ts",
  "tenant-migrator.test.ts",
]);

// Catalog contracts for read-only drivers (ClickHouse, BigQuery and Snowflake) are core
// tests too. They run against in-memory catalog responses.
export const MIGRATION_COVERAGE_TESTS = Object.freeze(
  [
    ...readdirSync(migrationTestRoot).filter(
      (file) =>
        file.endsWith(".core.test.ts") && file !== "v1-cli-input.core.test.ts"
    ),
    ...localExtendedMigrationTests,
  ]
    .sort()
    .map((file) => `tests/unit/migrations/${file}`)
);

// Spawns OS processes of its own (two jiti runners per race), so it runs alone,
// as each provider-owning driver suite does; the rest split in two processes.
const SUBPROCESS_MIGRATION_TESTS = Object.freeze([
  "tests/unit/migrations/sqlite-exactly-once.test.ts",
]);
const inProcessMigrationTests = MIGRATION_COVERAGE_TESTS.filter(
  (test) => !SUBPROCESS_MIGRATION_TESTS.includes(test)
);
const half = Math.ceil(inProcessMigrationTests.length / 2);
export const MIGRATION_COVERAGE_TEST_GROUPS = Object.freeze([
  Object.freeze(inProcessMigrationTests.slice(0, half)),
  Object.freeze(inProcessMigrationTests.slice(half)),
  ...SUBPROCESS_MIGRATION_TESTS.map((test) => Object.freeze([test])),
]);
