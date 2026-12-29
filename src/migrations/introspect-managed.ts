/**
 * Managed-schema introspection helper (excludes VibORM's two control tables).
 *
 * Leaf module so runtime commands (`proof.ts`, `apply-v1.ts`, `status-v1.ts`,
 * `verify-v1.ts`) never pull `push-plan.ts` (which imports `differ.ts`,
 * `serializer.ts`, `compile.ts`, `live-reset.ts`, and `push/planner.ts`).
 */

import type { AnyDriver } from "../drivers/driver";
import { CONTROL_TABLES, isProgramStoreTable } from "./control";
import type { MigrationDriver } from "./drivers";
import { assertProgramStoreIsolation } from "./target";
import type { SchemaSnapshot } from "./types";

export function withoutControlTables(
  snapshot: SchemaSnapshot,
  dialect?: string
): SchemaSnapshot {
  assertProgramStoreIsolation(snapshot, dialect);
  return {
    ...snapshot,
    tables: snapshot.tables.filter(
      (table) =>
        table.name !== CONTROL_TABLES.state &&
        table.name !== CONTROL_TABLES.log &&
        !isProgramStoreTable(table.name, dialect)
    ),
  };
}

export async function introspectManaged(
  producer: AnyDriver,
  driver: MigrationDriver
): Promise<SchemaSnapshot> {
  return withoutControlTables(
    await driver.introspect((sql, params) => producer._executeRaw(sql, params)),
    driver.dialect
  );
}
