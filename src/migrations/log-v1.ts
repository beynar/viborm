/**
 * Log V1: read-only ledger event history.
 * Leaf module with zero authoring or push-planner dependencies.
 */

import { MigrationError, VibORMErrorCode } from "../errors";
import { admitLiveMigrationCapability } from "./admission";
import {
  getRuntimeClientDriver,
  type MigrationClient,
} from "./client-driver";
import { readControlState, refusePartialControl } from "./control";
import { resolveCommandDriver } from "./pinned-session";
import type { LedgerEventV1 } from "./v1-types";

export async function logV1(
  client: MigrationClient
): Promise<readonly LedgerEventV1[]> {
  const driver = getRuntimeClientDriver(client);
  admitLiveMigrationCapability(driver, "read-only", "log()");
  const command = await resolveCommandDriver(client.$driver, driver);
  const control = await readControlState(client.$driver, command);
  if (control.presence.kind !== "present") {
    refusePartialControl(control.presence);
    throw new MigrationError(
      "log requires present control tables",
      VibORMErrorCode.MIGRATION_NOT_FOUND
    );
  }
  return control.ledger;
}
