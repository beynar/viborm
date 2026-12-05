/**
 * Verify V1: locked live-schema verification against the marked estate state.
 * Leaf module so runtime callers never pull offline authoring or rollback code.
 */

import { MigrationError, VibORMErrorCode } from "../errors";
import type { MigrationClient } from "./client-driver";
import { loadMigrationGraph, requireStateSnapshot } from "./graph";
import { withLockedMigrationProducer } from "./pinned-session";
import { assertNoDrift, managedAt, markerStanding } from "./proof";
import { openCommand, readCommandControl } from "./resume";
import type { MigrationStorageReader } from "./storage/contract";

export interface VerifyV1Result {
  readonly ok: boolean;
  /** Present, with `ok: false`, when the marker names a state this estate does not hold. */
  readonly markerState?: "ahead" | "unknown";
}

export async function verifyV1(
  client: MigrationClient,
  storage: MigrationStorageReader
): Promise<VerifyV1Result> {
  const graph = await loadMigrationGraph(storage);
  const driver = openCommand(client, graph, "effectful", "verify()");
  return withLockedMigrationProducer(
    client.$driver,
    driver,
    async (pinned, command) => {
      const control = await readCommandControl(pinned, command);
      if (control.presence.kind !== "present") {
        throw new MigrationError(
          "verify requires present control tables",
          VibORMErrorCode.MIGRATION_NOT_FOUND
        );
      }
      const { marker } = control;
      if (!marker) {
        throw new MigrationError(
          "verify requires a migration marker",
          VibORMErrorCode.MIGRATION_NOT_FOUND
        );
      }
      const standing = markerStanding(graph, marker);
      if (standing !== "known") return { ok: false, markerState: standing };
      const markedSnapshot = requireStateSnapshot(graph, marker.stateId);
      await command.preflightSchemaRequirements(
        [markedSnapshot],
        (sql, params) => pinned._executeRaw(sql, params),
        []
      );
      await assertNoDrift(
        pinned,
        managedAt(command, graph, marker.stateId),
        graph,
        marker
      );
      return { ok: true };
    }
  );
}
