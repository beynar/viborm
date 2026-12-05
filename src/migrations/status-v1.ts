/**
 * Status V1: read-only migration state & pending-route check.
 * Leaf module so callers needing only `status` never pull `differ`, `serializer`,
 * `down`, `prune`, `baseline`, `reanchor`, or `resolve`.
 */

import { type InvalidIndex, readInvalidIndexes } from "./catalog-runtime";
import type { MigrationClient } from "./client-driver";
import { unfinishedAttempts } from "./control";
import { loadMigrationGraph, selectRoute } from "./graph";
import type { Sha256 } from "./identity";
import { resolveCommandDriver } from "./pinned-session";
import { managedAt, markerStanding } from "./proof";
import { openCommand, readCommandControl } from "./resume";
import type { MigrationStorageReader } from "./storage/contract";
import type { LedgerEventV1, MigrationMarkerV1 } from "./v1-types";

export interface StatusV1Result {
  readonly control: "absent" | "present";
  readonly marker: MigrationMarkerV1 | null;
  readonly pending: readonly Sha256[];
  readonly unfinished: boolean;
  /**
   * Present only when the marker names a state this estate does not hold:
   * `"ahead"` when its arrival path leaves this history after a state it holds
   * (newer code migrated the database), `"unknown"` when nothing on that path
   * belongs here. `pending` is then empty.
   */
  readonly markerState?: "ahead" | "unknown";
  /** Present only when a managed table carries an INVALID index (PostgreSQL). */
  readonly invalidIndexes?: readonly InvalidIndex[];
  /**
   * The latest `failed` ledger event, present once a rolled-back attempt left
   * one: its `toState`, `dispatchId` and `failure` say what failed and why.
   */
  readonly lastFailure?: LedgerEventV1;
}

export async function statusV1(
  client: MigrationClient,
  storage: MigrationStorageReader
): Promise<StatusV1Result> {
  const graph = await loadMigrationGraph(storage);
  const driver = openCommand(client, graph, "read-only", "status()");
  const command = await resolveCommandDriver(client.$driver, driver);
  const control = await readCommandControl(client.$driver, command);
  const marked = control.marker?.stateId ?? null;
  const invalidIndexes = await readInvalidIndexes(
    client.$driver,
    marked === null || graph.states.has(marked)
      ? managedAt(command, graph, marked)
      : command
  );
  const listed = invalidIndexes.length === 0 ? {} : { invalidIndexes };
  if (control.presence.kind !== "present") {
    return {
      control: "absent",
      marker: null,
      pending: [...graph.roots],
      unfinished: false,
      ...listed,
    };
  }
  const { marker, ledger } = control;
  const unfinished = unfinishedAttempts(ledger).length > 0;
  let lastFailure: LedgerEventV1 | undefined;
  for (const event of ledger) {
    if (event.kind === "failed") lastFailure = event;
  }
  const standing = markerStanding(graph, marker);
  let pending: Sha256[] = [];
  if (standing === "known" && graph.leaves.length === 1) {
    const leaf = graph.leaves[0]!;
    if ((marker?.stateId ?? null) !== leaf) {
      pending = [...selectRoute(graph, marker?.stateId ?? null, leaf)];
    }
  }
  return {
    control: "present",
    marker,
    pending,
    unfinished,
    ...(standing === "known" ? {} : { markerState: standing }),
    ...listed,
    ...(lastFailure ? { lastFailure } : {}),
  };
}
