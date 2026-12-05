/**
 * Whether the live database is what the durable record says (plan D5, S5):
 * the marker's standing in a history, drift against an authenticated
 * snapshot, and the lock not let go since a decision. One function per proof;
 * nothing here knows a command or a transport.
 */

import { MigrationError, VibORMErrorCode } from "../errors";
import {
  type appendLedger,
  CONTROL_TABLES,
  readControlState,
  sameMarker,
  unfinishedAttempts,
} from "./control";
import type { BoundMigrationDriver } from "./drivers";
import { type MigrationGraph, requireStateSnapshot, routeEdges } from "./graph";
import type { Sha256 } from "./identity";
import { introspectManaged } from "./introspect-managed";
import { lockedSinceDecision } from "./pinned-session";
import { fingerprintLive } from "./push-fingerprint";
import { managedTables, withManagedTables } from "./target";
import type { SchemaSnapshot } from "./types";
import { corrupt } from "./v1-parse-shared";
import type { MarkerIndexPredicateV1, MigrationMarkerV1 } from "./v1-types";

/**
 * The command, its inventories selecting what an estate with a `tables` list
 * manages at state `at` (`managedTables`): the estate's frozen list and the
 * state's tables. Across the edge to or from `beside`, the other end's tables
 * too, so a proof on either side of a transition also sees what it creates or
 * drops — except a table the edge adopts, on the parent's side, where it is
 * still the user's raw table. Never the client's list. Without a list, the
 * command as it is.
 */
export function managedAt(
  command: BoundMigrationDriver,
  graph: MigrationGraph,
  at: Sha256 | null,
  beside?: Sha256 | null
): BoundMigrationDriver {
  const listed = graph.descriptor.target.tables;
  if (listed === undefined) return command;
  const own = requireStateSnapshot(graph, at);
  if (beside === undefined) {
    return withManagedTables(command, managedTables(listed, [own]));
  }
  // The graph admits an adoption only of a table the parent lacks.
  const edge =
    beside === null
      ? undefined
      : graph.states
          .get(beside)
          ?.parents.find((parent) => parent.fromState === at);
  return withManagedTables(
    command,
    managedTables(
      listed,
      [own, requireStateSnapshot(graph, beside)],
      edge?.adopts
    )
  );
}

/**
 * Where the live marker stands relative to this history. A marker naming a
 * state the graph holds — or no state — is `known`, and `assertNoDrift` proves
 * the rest. Otherwise its arrival path tells version skew from a stranger: the
 * marker is `ahead` when that path passes through a state of this estate
 * before leaving it (newer code applied the rest), and `unknown` when nothing
 * on it belongs here.
 */
export function markerStanding(
  graph: MigrationGraph,
  marker: MigrationMarkerV1 | null
): "known" | "ahead" | "unknown" {
  if (!marker?.stateId || graph.states.has(marker.stateId)) return "known";
  return marker.estateHash === graph.estateHash &&
    marker.path.some((edge) => graph.states.has(edge.stateId))
    ? "ahead"
    : "unknown";
}

/**
 * Refuses a group whose decision was taken under a lock the command has since
 * let go (plans D1, S5): an earlier group committed, or SQLite committed the
 * decision's transaction to switch foreign keys. Read as the group's first
 * statements, under its own lock: if another command moved the marker in
 * between, nothing of this group runs. Apply leaves an attempt of its own open
 * between two groups only inside an edge split at Neki's commit boundaries,
 * and passes it with the steps it has confirmed: the attempt must be the only
 * one open, as far as this command left it, or another command resumed it.
 * Any other unfinished one is another command's. `down` passes `ownAttempt`
 * only for the attempt it resumes, and `reset` once its own attempt is open:
 * while it is, no other command opens one.
 */
export async function assertLockedSinceDecision(
  pinned: Parameters<typeof appendLedger>[0],
  producer: Parameters<typeof appendLedger>[0],
  command: BoundMigrationDriver,
  expected: MigrationMarkerV1 | null,
  ownAttempt:
    | boolean
    | { readonly attemptId: Sha256; readonly steps: number } = false
): Promise<void> {
  if (lockedSinceDecision(pinned)) return;
  const { marker, ledger } = await readControlState(producer, command, {
    ledger: "open",
  });
  const open = unfinishedAttempts(ledger);
  const own =
    typeof ownAttempt === "boolean"
      ? ownAttempt || open.length === 0
      : open.length === 1 &&
        open[0]!.attemptId === ownAttempt.attemptId &&
        ledger.filter(
          (event) =>
            event.attemptId === ownAttempt.attemptId &&
            event.kind === "step-confirmed" &&
            event.effectState === "committed"
        ).length === ownAttempt.steps;
  if (sameMarker(marker, expected) && own) {
    return;
  }
  throw new MigrationError(
    "Marker moved concurrently; retry.",
    VibORMErrorCode.MIGRATION_MARKER_CONFLICT
  );
}

const drift = (message: string, meta?: Record<string, unknown>) =>
  new MigrationError(
    message,
    VibORMErrorCode.MIGRATION_DRIFT,
    meta ? { meta } : undefined
  );

export async function assertNoDrift(
  producer: Parameters<typeof introspectManaged>[0],
  command: BoundMigrationDriver,
  graph: MigrationGraph,
  marker: MigrationMarkerV1
): Promise<void> {
  await proveLive(producer, command, graph, markedSnapshotHash(graph, marker));
}

export function markedSnapshotHash(
  graph: MigrationGraph,
  marker: MigrationMarkerV1
): Sha256 {
  if (marker.estateHash !== graph.estateHash) {
    throw drift("Marker estate mismatch", {
      estateHash: marker.estateHash,
    });
  }
  if (marker.stateId) {
    const state = graph.states.get(marker.stateId);
    if (!state) corrupt("Marker state missing from estate");
    if (state.snapshotHash !== marker.snapshotHash)
      throw drift("Marker snapshot mismatch");
  } else if (marker.snapshotHash !== graph.emptySnapshotHash) {
    throw drift("Empty-path marker snapshot mismatch");
  }
  if ((marker.path.at(-1)?.stateId ?? null) !== marker.stateId)
    corrupt("Marker path end mismatch");
  let from: Sha256 | null = null;
  for (const edge of marker.path) {
    const state = graph.states.get(edge.stateId);
    const parent = state?.parents.find(
      (item) =>
        item.transitionHash === edge.transitionHash && item.fromState === from
    );
    if (!(state && parent)) corrupt("Marker path invalid");
    from = edge.stateId;
  }
  return marker.snapshotHash;
}

export async function proveLive(
  producer: Parameters<typeof introspectManaged>[0],
  command: BoundMigrationDriver,
  graph: MigrationGraph,
  snapshotHash: Sha256,
  refusal: (
    differences: () => Promise<string>
  ) => Promise<string> | string = async (differences) =>
    `Live schema drifted from snapshot: ${await differences()}`
): Promise<readonly MarkerIndexPredicateV1[]> {
  const expected = graph.snapshots.get(snapshotHash)!;
  const fingerprint = await fingerprintLive(expected, command, producer);
  const digest = await command.catalogDigest?.(producer, CONTROL_TABLES);
  if (digest !== undefined && digest === fingerprint) return [];
  const live = await introspectManaged(producer, command);
  if ((await fingerprintLive(live, command, producer)) !== fingerprint) {
    throw drift(
      await refusal(async () => JSON.stringify(summarizeDrift(live, expected)))
    );
  }
  if (digest !== undefined) {
    throw new MigrationError(
      "PostgreSQL catalog digest disagrees with introspected schema.",
      VibORMErrorCode.INTERNAL_ERROR
    );
  }
  if (command.target.dialect !== "postgresql") return [];
  return [...live.tables, ...(live.views ?? [])].flatMap((relation) =>
    (relation.indexes ?? []).flatMap((index) =>
      index.where
        ? [{ table: relation.name, index: index.name, deparsed: index.where }]
        : []
    )
  );
}

export async function assertAdoptable(
  producer: Parameters<typeof introspectManaged>[0],
  command: BoundMigrationDriver,
  graph: MigrationGraph,
  origin: Sha256 | null,
  path: readonly Sha256[]
): Promise<void> {
  const adopted = routeEdges(graph, origin, path).flatMap(
    ({ transition }) => transition.adopts ?? []
  );
  if (adopted.length === 0) return;
  const hazards = await command.adoptionHazards(adopted, (sql, params) =>
    producer._executeRaw(sql, params)
  );
  const [first] = hazards;
  if (first === undefined) return;
  const features = hazards
    .filter(({ table }) => table === first.table)
    .map(({ feature }) => feature);
  throw drift(
    `Cannot adopt "${first.table}": unrepresented features (${features.join(", ")}).`,
    { table: first.table }
  );
}

export async function assertEmptyManaged(
  producer: Parameters<typeof introspectManaged>[0],
  command: BoundMigrationDriver
): Promise<void> {
  const live = await introspectManaged(producer, command);
  if (
    live.tables.length > 0 ||
    (live.enums?.length ?? 0) > 0 ||
    (live.views?.length ?? 0) > 0
  ) {
    throw new MigrationError(
      "apply requires empty target; use baseline to adopt.",
      VibORMErrorCode.MIGRATION_INVALID_STATE
    );
  }
}

function summarizeDrift(live: SchemaSnapshot, expected: SchemaSnapshot) {
  const byName = <T extends { readonly name: string }>(
    items: readonly T[] | undefined
  ) => new Map((items ?? []).map((item) => [item.name, item]));
  const diffSet = <T extends { readonly name: string }>(
    a: readonly T[] | undefined,
    b: readonly T[] | undefined
  ) => {
    const left = byName(a);
    const right = byName(b);
    const extra = [...left.keys()].filter((name) => !right.has(name)).sort();
    const missing = [...right.keys()].filter((name) => !left.has(name)).sort();
    const changed = [...left.keys()]
      .filter(
        (name) =>
          right.has(name) &&
          JSON.stringify(left.get(name)) !== JSON.stringify(right.get(name))
      )
      .sort();
    return {
      ...(extra.length > 0 ? { extra } : {}),
      ...(missing.length > 0 ? { missing } : {}),
      ...(changed.length > 0 ? { changed } : {}),
    };
  };
  return {
    tables: diffSet(live.tables, expected.tables),
    enums: diffSet(live.enums, expected.enums),
    views: diffSet(live.views, expected.views),
  };
}
