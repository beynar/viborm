/**
 * Client-to-migration-driver binding.
 *
 * Leaf module so runtime commands (`apply`, `status`, `verify`, `log`, `resume`)
 * resolve the bound migration driver without importing `push/planner.ts`
 * or `drivers/base.ts`.
 */

import type { AnyDriver } from "../drivers/driver";
import { CLIENT_DIAGNOSTICS } from "../drivers/execution-context";
import type { DiagnosticDisclosure } from "../errors";
import type { AnyModel } from "../schema/model";
import {
  type BoundMigrationDriver,
  getMigrationDriver,
  getRuntimeMigrationDriver,
} from "./drivers/registry";
import type { ResolvedMigrationLimits } from "./limits";
import { MANAGED_TABLES, MIGRATION_LIMITS } from "./target";

/**
 * Minimal client interface required for migrations.
 * Allows migration commands to work with any object that has `$driver` and `$schema`.
 */
export interface MigrationClient {
  $driver: AnyDriver;
  $schema: Record<string, AnyModel>;
  readonly [MANAGED_TABLES]?: readonly string[] | undefined;
  readonly [MIGRATION_LIMITS]?: ResolvedMigrationLimits | undefined;
  /** The client's own `instrumentation({ diagnostics })`, when it has one. */
  readonly [CLIENT_DIAGNOSTICS]?: DiagnosticDisclosure | undefined;
}

export function getPushMigrationDriver(
  client: MigrationClient
): BoundMigrationDriver {
  return getMigrationDriver(
    client.$driver,
    client[MANAGED_TABLES],
    client[MIGRATION_LIMITS],
    client[CLIENT_DIAGNOSTICS]
  );
}

export function getRuntimeClientDriver(
  client: MigrationClient
): BoundMigrationDriver {
  return getRuntimeMigrationDriver(
    client.$driver,
    client[MANAGED_TABLES],
    client[MIGRATION_LIMITS],
    client[CLIENT_DIAGNOSTICS]
  );
}
