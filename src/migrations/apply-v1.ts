/**
 * Apply V1: authenticate the graph, lock, refuse drift, execute exact slices,
 * then CAS the marker. Production never evaluates TypeScript.
 */

import { isVibORMError, MigrationError, VibORMErrorCode } from "../errors";
import type { MigrationClient } from "./client-driver";
import {
  type AttemptEvents,
  advanceMarker,
  appendLedger,
  appendLedgerIfCheckHolds,
  attemptEvents,
  CONTROL_TABLES,
  ensureControlTables,
  markerFromPath,
  markerUnmovedCondition,
  markerWrite,
  readControlState,
  readPostgresDecision,
  refuseIncompatibleHistory,
  sameMarker,
  unfinishedAttempts,
} from "./control";
import type { BoundMigrationDriver } from "./drivers";
import {
  annotateMigrationFailure,
  assertAllChecks,
  checkCondition,
  executeOperations,
} from "./execute-dispatch";
import {
  loadMigrationGraph,
  type MigrationGraph,
  type RouteEdge,
  requireStateSnapshot,
  resolveStateSelector,
  routeEdges,
  selectRoute,
} from "./graph";
import type { Sha256 } from "./identity";
import type { introspectManaged } from "./introspect-managed";
import {
  commitLockedTransaction,
  type MigrationBatch,
  migrationLockFree,
  openMigrationBatch,
  runProgram,
  runsMigrationBatches,
  withLockedMigrationProducer,
} from "./pinned-session";
import {
  assertAdoptable,
  assertEmptyManaged,
  assertLockedSinceDecision,
  assertNoDrift,
  managedAt,
  markedSnapshotHash,
  markerStanding,
  proveLive,
} from "./proof";
import { fingerprintDeparsed, fingerprintSnapshot } from "./push-fingerprint";
import { openCommand, readCommandControl, remainingSteps } from "./resume";
import {
  assertTransactionalBoundaryHonored,
  classifyStoredAtomicity,
  groupContiguousAtomicity,
  refuseSqliteStepwise,
  stepStatements,
} from "./runtime-dispatch";
import { sliceDispatch } from "./sql-blob";
import { catalogCommitBoundaries, UNCHANGED_CATALOG } from "./statement-safety";
import type { MigrationStorageReader } from "./storage/contract";
import type { SchemaSnapshot } from "./types";
import type {
  ApplyV1Options,
  LedgerEventV1,
  MarkerPathEdgeV1,
  MigrationBooleanCheckV1,
  MigrationMarkerV1,
  MigrationOperationV1,
} from "./v1-types";

export interface ApplyV1Result {
  readonly outcome: "applied" | "noop" | "preview";
  readonly path: readonly Sha256[];
  readonly statements: readonly string[];
  /**
   * Present only when the migration committed but releasing a session lock
   * failed after it (MySQL, PostgreSQL). The session was discarded, so the
   * lock does not outlive it.
   */
  readonly warnings?: readonly string[];
}

export async function applyV1(
  client: MigrationClient,
  storage: MigrationStorageReader,
  options: ApplyV1Options = {}
): Promise<ApplyV1Result> {
  const graph = await loadMigrationGraph(storage);
  const dryRun = options.dryRun === true;
  const driver = openCommand(
    client,
    graph,
    dryRun ? "read-only" : "batch",
    dryRun ? "apply({ dryRun: true })" : "apply()"
  );
  const target = resolveStateSelector(graph, options.to);

  if (dryRun) {
    const control = await readCommandControl(client.$driver, driver);
    const decision = decide(graph, control.marker, target, options);
    if (!decision || decision.origin === target) {
      return { outcome: "noop", path: [], statements: [] };
    }
    const { origin, path, statements } = decision;
    // An edge split at Neki's commit boundaries previews what is left of it.
    const unfinished = unfinishedAttempts(control.ledger);
    const resume = mayResume(unfinished, control.marker)
      ? resumableAttempt(
          driver,
          graph,
          decision,
          unfinished[0]!,
          control.ledger
        )
      : undefined;
    return {
      outcome: "preview",
      path,
      statements: resume
        ? routeSql(graph, origin, path, resume).statements
        : statements,
    };
  }

  // Set once the path committed: a failure after it is the lock's release.
  const committed: { result?: ApplyV1Result } = {};
  const locked = withLockedMigrationProducer<ApplyV1Result>(
    client.$driver,
    driver,
    async (pinned, command) => {
      const control = await readCommandControl(pinned, command, true);
      const { marker, ledger } = control;
      const needsBootstrap = control.presence.kind !== "present";
      refuseIncompatibleHistory(marker, ledger);
      const unfinished = unfinishedAttempts(ledger);
      if (unfinished.length > 0 && !mayResume(unfinished, marker)) {
        throw unfinishedAttemptBlocks();
      }
      const decision = decide(graph, marker, target, options);
      // A transport with no session runs no edge as committed parts.
      const resume =
        unfinished.length === 0 || runsMigrationBatches(pinned)
          ? undefined
          : resumableAttempt(command, graph, decision, unfinished[0]!, ledger);
      if (unfinished.length > 0 && !resume) throw unfinishedAttemptBlocks();
      if (!decision) return { outcome: "noop", path: [], statements: [] };
      const { origin, path } = decision;
      const route = routeSql(graph, origin, path, resume);
      const splits = await command.preflightSchemaRequirements(
        [
          requireStateSnapshot(graph, origin),
          ...path.map((stateId) => requireStateSnapshot(graph, stateId)),
        ],
        (sql, params) => pinned._executeRaw(sql, params),
        route.chunks,
        // One request per group holds no part's progress: refused instead.
        !runsMigrationBatches(pinned)
      );
      await assertAdoptable(pinned, command, graph, origin, path);
      // A resumed edge's committed parts are already past the marker's
      // snapshot: the destination proof of its last part proves the rest.
      // Across the first edge: a table it adopts is not proven yet.
      if (resume === undefined && marker) {
        await assertNoDrift(
          pinned,
          managedAt(command, graph, origin, path[0]),
          graph,
          marker
        );
      } else if (resume === undefined) {
        await assertEmptyManaged(
          pinned,
          managedAt(command, graph, null, path[0])
        );
      }
      if (origin === target) {
        return { outcome: "noop", path: [], statements: [] };
      }
      // On MySQL the whole path is one sequential program.
      await runProgram(pinned, command, undefined, (producer) =>
        applyPathUnderLock(
          producer,
          command,
          graph,
          marker,
          origin,
          path,
          client.$schema,
          needsBootstrap,
          { splits, resume }
        )
      );
      committed.result = {
        outcome: "applied",
        path,
        statements: resume ? route.statements : decision.statements,
      };
      return committed.result;
    },
    driver.target.dialect === "postgresql"
      ? (session, lockFree) =>
          provenNoop(
            session,
            lockFree,
            managedAt(driver, graph, target),
            graph,
            target,
            options
          )
      : undefined
  );
  return keepCommittedOutcome(committed, locked);
}

/**
 * Plan D5 (decision 7): a PostgreSQL apply with nothing to do proves it
 * before the lock, in two statements: the control tables' definition, then
 * the marker, the open attempts and the catalog digest, read in one snapshot
 * while no other command holds the lock (`lockFree`). A database at the
 * target, with nothing open and no drift, was there at that instant, which is
 * all a no-op claims, and it writes nothing a lock would protect. Anything
 * else — another command at work included — or anything this read cannot
 * decide, goes to the locked path, which decides again under the lock.
 */
async function provenNoop(
  session: Parameters<typeof introspectManaged>[0],
  lockFree: string,
  driver: BoundMigrationDriver,
  graph: MigrationGraph,
  target: Sha256,
  options: ApplyV1Options
): Promise<ApplyV1Result | undefined> {
  const decision = await readPostgresDecision(
    session,
    driver,
    lockFree,
    target
  );
  const marker = decision?.marker;
  if (!marker || unfinishedAttempts(decision.ledger).length > 0) return;
  // A refusal thrown here is decided again, and thrown, under the lock.
  if (followsAheadPolicy(graph, marker, options)) {
    return { outcome: "noop", path: [], statements: [] };
  }
  if (marker.stateId !== target) return;
  const liveDigest =
    decision.digest ??
    (decision.liveSnapshot
      ? fingerprintSnapshot(decision.liveSnapshot, driver)
      : undefined);
  if (liveDigest === undefined) return;
  // `markedSnapshotHash` proved the snapshot is in the estate. Partial-index
  // predicates compare as the server deparsed them: the live ones in the
  // digest/snapshot, the snapshot's from the record beside the marker.
  const expected = graph.snapshots.get(markedSnapshotHash(graph, marker))!;
  return liveDigest ===
    fingerprintDeparsed(expected, decision.predicates, driver)
    ? { outcome: "noop", path: [], statements: [] }
    : undefined;
}

/**
 * The outcome of a command whose work committed, even when ending its session
 * afterwards failed (releasing a session lock, or closing a locked read): the
 * marker already proves the commit (plan S3).
 */
async function keepCommittedOutcome(
  committed: { readonly result?: ApplyV1Result },
  command: Promise<ApplyV1Result>
): Promise<ApplyV1Result> {
  try {
    return await command;
  } catch (failure) {
    if (committed.result === undefined) throw failure;
    return {
      ...committed.result,
      warnings: [
        `Migration committed, but session close failed (${describeFailure(failure)}).`,
      ],
    };
  }
}

/** True when `ifAhead: "noop"` applies; refuses every other marker this history does not hold. */
function followsAheadPolicy(
  graph: MigrationGraph,
  marker: MigrationMarkerV1 | null,
  options: ApplyV1Options
): boolean {
  const standing = markerStanding(graph, marker);
  if (standing === "known") return false;
  if (standing === "ahead" && options.ifAhead === "noop") return true;
  throw new MigrationError(
    standing === "ahead"
      ? `Marker is ahead of history (${marker?.stateId}); deploy newer code or pass apply({ ifAhead: "noop" }).`
      : `Marker names unknown state ${marker?.stateId}.`,
    VibORMErrorCode.MIGRATION_NOT_FOUND
  );
}

/**
 * What apply does from `marker`, shared by the dry run and the locked apply:
 * its ahead policy, origin, route and authenticated artifacts. `undefined`
 * when `ifAhead: "noop"` applies.
 */
function decide(
  graph: MigrationGraph,
  marker: MigrationMarkerV1 | null,
  target: Sha256,
  options: ApplyV1Options
):
  | { origin: Sha256 | null; path: readonly Sha256[]; statements: string[] }
  | undefined {
  if (followsAheadPolicy(graph, marker, options)) return;
  const origin = marker?.stateId ?? null;
  const path =
    origin === target ? [] : selectRoute(graph, origin, target, options.via);
  return { origin, path, statements: previewStatements(graph, origin, path) };
}

async function applyPathUnderLock(
  pinned: import("../drivers/driver").AnyDriver,
  command: BoundMigrationDriver,
  graph: MigrationGraph,
  marker: MigrationMarkerV1 | null,
  origin: Sha256 | null,
  path: readonly Sha256[],
  models: MigrationClient["$schema"],
  needsBootstrap: boolean,
  { splits, resume }: { readonly splits: boolean; readonly resume?: Resume }
): Promise<void> {
  const batched = runsMigrationBatches(pinned);
  if (batched) requireBatchDigest(command);
  const prepared = routeEdges(graph, origin, path).map((edge) => {
    const requested = edge.transition.requestedForwardBoundary;
    assertTransactionalBoundaryHonored(
      pinned.supportsTransactions || batched,
      requested
    );
    const boundary = classifyStoredAtomicity(
      command,
      requested,
      edge.transition.operations,
      edge.blob
    );
    refuseSqliteStepwise(command, requested, edge.to);
    if (batched && boundary === "stepwise") {
      refuseBatchedStepwise(pinned, edge.to);
    }
    return { ...edge, boundary };
  });

  let current = marker;
  const nextPath = marker ? [...marker.path] : [];
  // Before the program, as statements of their own: on Neki (where schema
  // changes cannot share a transaction with later writes) bootstrap commits
  // immediately; on standard PostgreSQL keeping the open advisory-locked
  // transaction avoids dropping the lock between concurrent initializers.
  if (needsBootstrap) {
    await ensureControlTables(pinned, command);
    if (command.commitsSchemaChangesAlone()) {
      await commitLockedTransaction(pinned, command);
    }
  }
  const statementsOf = ({ transition, blob }: PreparedForwardEdge) =>
    stepStatements(blob, transition.operations);
  const groups = groupContiguousAtomicity(prepared, statementsOf);
  const first = groups[0]?.items[0];
  for (const group of splits || resume
    ? splitAtCatalogBoundaries(graph, groups, splits, resume)
    : groups) {
    if ("split" in group) {
      current = await applySplitEdge(
        pinned,
        command,
        graph,
        group.split,
        current,
        nextPath,
        models
      );
      continue;
    }
    if (batched) {
      current = await applyGroupBatch(
        pinned,
        command,
        graph,
        group.items,
        current,
        nextPath,
        models
      );
      continue;
    }
    const running: { attempt?: ForwardAttempt } = {};
    // The edge the group is running, which a failure no statement named is.
    const runningEdge: { to?: Sha256 } = {};
    // A resumed stepwise edge: its attempt stays open, as apply left it.
    const resumed = group.items[0] === first ? resume : undefined;
    const run = async (
      producer: Parameters<typeof appendLedger>[0],
      atomic: boolean
    ) => {
      await assertLockedSinceDecision(
        pinned,
        producer,
        command,
        current,
        resumed && {
          attemptId: resumed.attempt.attemptId,
          steps: resumed.completed,
        }
      );
      if (atomic) {
        current = await executeAtomicGroup(
          producer,
          command,
          graph,
          group.items,
          running,
          current,
          nextPath,
          models
        );
        return;
      }
      // Edge by edge, each step probed and recorded as it runs.
      for (const [index, item] of group.items.entries()) {
        runningEdge.to = item.to;
        const own = index === 0 ? resumed : undefined;
        const attempt = forwardAttempt(graph, item, own?.attempt.attemptId);
        if (own === undefined) {
          await appendLedger(
            producer,
            command,
            attempt.event("started", "none")
          );
        }
        await runForwardEdge(
          producer,
          command,
          graph,
          attempt,
          nextPath,
          models,
          true,
          undefined,
          own && {
            operations: own.operations,
            origin: own.completed === 0,
            destination: true,
          },
          item === first &&
            own === undefined &&
            !item.transition.adopts?.length &&
            (!needsBootstrap || command.commitsSchemaChangesAlone())
        );
        current = await commitEdgeArrival(
          producer,
          command,
          graph,
          item,
          current,
          nextPath,
          attempt
        );
      }
    };
    const phase = { committing: false, committed: false };
    const program = {
      transactional: group.boundary === "transactional",
      statements: group.items.flatMap(statementsOf),
      phase,
    };
    try {
      // On MySQL the path already runs as one sequential program (`applyV1`).
      await (command.target.dialect === "mysql"
        ? run(pinned, false)
        : runProgram(pinned, command, program, run));
    } catch (raised) {
      // A failure no statement named is this group's: its commit, its lock.
      const failure = annotateMigrationFailure(raised, {
        step: "apply",
        strategy: group.boundary,
        stateId: running.attempt?.item.to ?? runningEdge.to,
      });
      // Past the commit only the foreign-key restore can fail: it is reported.
      if (phase.committed) throw failure;
      if (
        phase.committing &&
        (await commitLanded(pinned, command, group.items, current, failure))
      ) {
        // Its COMMIT landed: what it builds in the background is waited for.
        await command.awaitIndexBuilds?.(pinned, program.statements);
        continue;
      }
      await recordFailedAttempt(pinned, command, running, failure);
      throw failure;
    }
  }
}

/**
 * Plan D7, refused while the path is prepared, before any of it runs: a
 * transport with no session runs only transactional groups, each as one
 * request.
 */
async function commitEdgeArrival(
  producer: Parameters<typeof appendLedger>[0],
  command: BoundMigrationDriver,
  graph: MigrationGraph,
  item: PreparedForwardEdge,
  current: MigrationMarkerV1 | null,
  nextPath: readonly MarkerPathEdgeV1[],
  attempt: ForwardAttempt
): Promise<MigrationMarkerV1> {
  const { snapshotHash } = item.state;
  const next = await advanceMarker(
    producer,
    command,
    graph.estateHash,
    current,
    [...nextPath],
    snapshotHash,
    1,
    await proveLive(
      producer,
      managedAt(command, graph, item.to, item.from),
      graph,
      snapshotHash
    )
  );
  await appendLedger(producer, command, attempt.event("applied", "committed"));
  return next;
}

function refuseBatchedStepwise(
  pinned: import("../drivers/driver").AnyDriver,
  toState: Sha256
): never {
  throw new MigrationError(
    `Driver "${pinned.driverName}" cannot run stepwise; use a session driver.`,
    VibORMErrorCode.MIGRATION_UNSUPPORTED_PROVIDER,
    { meta: { dialect: "postgresql", toState, feature: "stepwise execution" } }
  );
}

/** One committed part of a forward edge: its steps, and which checks it runs. */
interface ForwardPart {
  readonly operations: readonly MigrationOperationV1[];
  readonly origin: boolean;
  readonly destination: boolean;
}

/**
 * One forward edge, from its origin checks to its destination checks, its
 * arrival pushed onto `nextPath`; the caller proves the destination, moves
 * the marker and records the arrival. A `probed` edge runs step by step and
 * records each confirmed step; otherwise it runs inside a real transaction,
 * or one request (`batch`), whose rollback is the proof of every step. A
 * `part` of an edge split at Neki's commit boundaries runs only its steps,
 * each recorded in the part's transaction, and the checks it holds.
 */
async function runForwardEdge(
  producer: Parameters<typeof appendLedger>[0],
  command: BoundMigrationDriver,
  graph: MigrationGraph,
  attempt: ForwardAttempt,
  nextPath: MarkerPathEdgeV1[],
  models: MigrationClient["$schema"],
  probed: boolean,
  batch?: MigrationBatch,
  part?: ForwardPart,
  provenOrigin = false
): Promise<void> {
  const { from, to, transition, state, blob, boundary } = attempt.item;
  if (part?.origin ?? true) {
    await assertAllChecks(
      producer,
      blob,
      transition.originChecks,
      command.namespace,
      "Origin checks failed",
      batch
    );
  }
  await executeOperations(
    producer,
    blob,
    part?.operations ?? transition.operations,
    probed ? boundary : "atomic",
    probed || part
      ? (progress, effect, failure) =>
          appendLedger(
            producer,
            command,
            attempt.event(
              "step-confirmed",
              progress.skipped ? "committed" : effect,
              progress,
              failure
            )
          )
      : undefined,
    command.namespace,
    { fromState: from, toState: to, step: "apply" },
    probed
      ? {
          provenOrigin,
          ...(command.target.dialect === "postgresql"
            ? {
                confirmProvenStep: (postcheck, progress) => {
                  const { sql, params } = checkCondition(
                    blob,
                    postcheck,
                    command.namespace
                  );
                  return appendLedgerIfCheckHolds(
                    producer,
                    command,
                    attempt.event("step-confirmed", "committed", progress),
                    sql,
                    params
                  );
                },
              }
            : {}),
        }
      : undefined
  );
  if (!(part?.destination ?? true)) return;
  // Manual SQL may store text typed queries cannot compare (`datetime('now')`).
  await command.canonicalizeLiveStorage?.(
    producer,
    transition.operations,
    models,
    requireStateSnapshot(graph, to)
  );
  await assertAllChecks(
    producer,
    blob,
    state.destinationChecks,
    command.namespace,
    "Destination checks failed",
    batch
  );
  nextPath.push({
    stateId: to,
    transitionHash: transition.transitionHash,
    baselineBoundary: false,
  });
}

/**
 * One group inside a real transaction (plan D5). Its rollback is the proof
 * of every step, so the statements run unprobed and leave no progress rows
 * or `started` events; the group's last state is proven once, the marker
 * moves once (by one revision per edge, as edge by edge), and every edge's
 * `applied` event lands in one statement. Between the first DDL and the
 * COMMIT this sends the DDL, the authored checks and three control
 * statements.
 */
async function executeAtomicGroup(
  producer: Parameters<typeof appendLedger>[0],
  command: BoundMigrationDriver,
  graph: MigrationGraph,
  items: readonly PreparedForwardEdge[],
  running: { attempt?: ForwardAttempt },
  current: MigrationMarkerV1 | null,
  nextPath: MarkerPathEdgeV1[],
  models: MigrationClient["$schema"],
  batch?: MigrationBatch
): Promise<MigrationMarkerV1> {
  const arrivals: LedgerEventV1[] = [];
  for (const item of items) {
    running.attempt = forwardAttempt(graph, item);
    await runForwardEdge(
      producer,
      command,
      graph,
      running.attempt,
      nextPath,
      models,
      false,
      batch
    );
    arrivals.push(running.attempt.event("applied", "committed"));
  }
  const last = items.at(-1)!;
  const { snapshotHash } = last.state;
  // The destination proves every table the last edge adopts.
  const destination = managedAt(command, graph, last.to, last.from);
  let next: MigrationMarkerV1;
  if (batch) {
    assertDigest(batch, destination, requireStateSnapshot(graph, last.to));
    next = markerFromPath(
      graph.estateHash,
      snapshotHash,
      [...nextPath],
      (current?.revision ?? 0) + items.length
    );
    // The request asserted `current` under its lock first.
    const write = markerWrite(command, current, next);
    await producer._executeRaw(write.sql, write.params);
  } else {
    next = await advanceMarker(
      producer,
      command,
      graph.estateHash,
      current,
      [...nextPath],
      snapshotHash,
      items.length,
      await proveLive(producer, destination, graph, snapshotHash)
    );
  }
  await appendLedger(producer, command, ...arrivals);
  return next;
}

/**
 * Plan D7: one transactional group as ONE request, on a transport with no
 * session. The request takes the transaction lock, asserts that the marker
 * is still the one this command decided on and that no attempt is open
 * ({@link assertLockedSinceDecision} in SQL), then runs the group as
 * {@link executeAtomicGroup} does, its checks and destination proof asserted
 * in SQL. A request the server refused rolled back; after a lost reply the
 * marker says whether it committed ({@link commitLanded}).
 */
async function applyGroupBatch(
  driver: Parameters<typeof appendLedger>[0],
  command: BoundMigrationDriver,
  graph: MigrationGraph,
  items: readonly PreparedForwardEdge[],
  current: MigrationMarkerV1 | null,
  nextPath: MarkerPathEdgeV1[],
  models: MigrationClient["$schema"]
): Promise<MigrationMarkerV1> {
  const batch = openMigrationBatch(driver, command);
  const unmoved = markerUnmovedCondition(command, current);
  batch.assert(
    unmoved.sql,
    unmoved.params,
    new MigrationError(
      "Marker moved concurrently; retry.",
      VibORMErrorCode.MIGRATION_MARKER_CONFLICT
    )
  );
  const running: { attempt?: ForwardAttempt } = {};
  const next = await executeAtomicGroup(
    batch.producer,
    command,
    graph,
    items,
    running,
    current,
    nextPath,
    models,
    batch
  );
  try {
    await batch.send();
  } catch (failure) {
    if (
      !(failure instanceof MigrationError) &&
      (await commitLanded(driver, command, items, next, failure))
    ) {
      return next;
    }
    // Refused for the lock or a moved marker, the request ran none of the
    // group: a session refuses both before the attempt, recording nothing.
    const refusedBeforeGroup =
      failure instanceof MigrationError &&
      (failure.code === VibORMErrorCode.MIGRATION_LOCK_FAILED ||
        failure.code === VibORMErrorCode.MIGRATION_MARKER_CONFLICT);
    if (!refusedBeforeGroup) {
      await recordFailedAttempt(driver, command, running, failure);
    }
    throw failure;
  }
  return next;
}

/**
 * The destination proof inside one request (plan D7): the catalog digest
 * (`catalog-digest.ts`) is the snapshot's fingerprint. Where the digest
 * abstains, the request cannot prove the destination, and is refused.
 */
function requireBatchDigest(
  command: BoundMigrationDriver
): asserts command is BoundMigrationDriver & {
  readonly catalogDigestQuery: NonNullable<
    BoundMigrationDriver["catalogDigestQuery"]
  >;
} {
  if (!command.catalogDigestQuery) {
    throw new MigrationError(
      'Stateless batch drivers require the full "viborm/migrations/postgres" entrypoint (catalogDigestQuery is not included in the runtime-only driver).',
      VibORMErrorCode.MIGRATION_UNSUPPORTED_PROVIDER
    );
  }
}

function assertDigest(
  batch: MigrationBatch,
  command: BoundMigrationDriver,
  snapshot: SchemaSnapshot
): void {
  requireBatchDigest(command);
  const digest = command.catalogDigestQuery(CONTROL_TABLES);
  batch.assert(
    `(${digest.sql}) IS NOT NULL`,
    digest.parameters,
    new MigrationError(
      "Catalog digest abstains; use a session driver.",
      VibORMErrorCode.MIGRATION_UNSUPPORTED_PROVIDER
    )
  );
  batch.assert(
    `(${digest.sql}) = $7`,
    [...digest.parameters, fingerprintSnapshot(snapshot, command)],
    new MigrationError(
      "Live schema drifted from snapshot",
      VibORMErrorCode.MIGRATION_DRIFT
    )
  );
}

/**
 * Whether a transaction whose COMMIT was sent, and then failed, committed.
 * The marker it compare-and-swapped answers: it commits with the transition
 * or not at all. When even the marker cannot be read, the outcome is the
 * ambiguous commit V11020 it is (plan S3). Without a session (plan D7) it is
 * read only while no command holds the lock, so never while the request
 * whose reply was lost may still run.
 */
async function commitLanded(
  pinned: Parameters<typeof appendLedger>[0],
  command: BoundMigrationDriver,
  items: readonly PreparedForwardEdge[],
  expected: MigrationMarkerV1 | null,
  failure: unknown
): Promise<boolean> {
  // On a lost connection the pinned view refuses this read (plan S2).
  const marker = await (runsMigrationBatches(pinned)
    ? readPostgresDecision(pinned, command, migrationLockFree(command)).then(
        (decision) => decision?.marker
      )
    : readControlState(pinned, command, {
        ledger: "open",
      }).then((control) => control.marker)
  ).catch(() => undefined);
  if (marker === undefined) {
    const fromState = items[0]?.from ?? null;
    throw new MigrationError(
      "COMMIT reply lost and marker unreadable; check status() or retry apply().",
      VibORMErrorCode.MIGRATION_AMBIGUOUS_COMMIT,
      {
        cause: failure instanceof Error ? failure : undefined,
        meta: {
          ...(fromState === null ? {} : { fromState }),
          toState: items.at(-1)?.to,
          effectState: "may-have-committed",
          commitCertainty: "may-have-committed",
        },
      }
    );
  }
  return marker !== null && sameMarker(marker, expected);
}

/**
 * Leaves the durable record of a rolled-back attempt, whose own events the
 * rollback took with it: a `failed` event, in a transaction of its own, after
 * bootstrapping the control tables a failed first apply rolled back. The pinned
 * view sends nothing on a lost connection (plan S2), and a record that cannot be written
 * never replaces the failure it records.
 */
async function recordFailedAttempt(
  pinned: Parameters<typeof appendLedger>[0],
  command: BoundMigrationDriver,
  running: { readonly attempt?: ForwardAttempt },
  failure: unknown
): Promise<void> {
  const { attempt } = running;
  if (attempt === undefined) return;
  const meta = isVibORMError(failure) ? failure.meta : {};
  const event = attempt.event(
    "failed",
    "none",
    {
      operationId:
        typeof meta.operationId === "string" ? meta.operationId : null,
      dispatchId: typeof meta.dispatchId === "string" ? meta.dispatchId : null,
    },
    describeFailure(failure)
  );
  try {
    if (runsMigrationBatches(pinned)) {
      // Its control tables were made before the request (plan D7).
      await appendLedger(pinned, command, event);
      return;
    }
    await pinned.withTransaction(async (transaction) => {
      await ensureControlTables(transaction, command);
      await appendLedger(transaction, command, event);
    });
  } catch {
    // Best effort: the caller is owed the failure itself, not this one.
  }
}

function describeFailure(failure: unknown): string {
  if (isVibORMError(failure)) return `${failure.code}: ${failure.message}`;
  return failure instanceof Error ? failure.name : "a non-error value";
}

interface PreparedForwardEdge extends RouteEdge {
  readonly boundary: "transactional" | "stepwise";
}

/** One edge's attempt: the edge, and the builder of its ledger events. */
interface ForwardAttempt extends AttemptEvents {
  readonly item: PreparedForwardEdge;
}

function forwardAttempt(
  graph: MigrationGraph,
  item: PreparedForwardEdge,
  attemptId?: Sha256
): ForwardAttempt {
  return {
    item,
    ...attemptEvents(
      {
        estateHash: graph.estateHash,
        snapshotHash: item.state.snapshotHash,
        sqlHash: item.state.sqlHash,
        fromState: item.from,
        toState: item.to,
        transitionHash: item.transition.transitionHash,
        direction: "forward",
      },
      attemptId
    ),
  };
}

function previewStatements(
  graph: MigrationGraph,
  origin: Sha256 | null,
  path: readonly Sha256[]
): string[] {
  return routeEdges(graph, origin, path).flatMap(({ blob, transition }) =>
    stepStatements(blob, transition.operations)
  );
}

function unfinishedAttemptBlocks(): MigrationError {
  return new MigrationError(
    "Unfinished attempt blocks work",
    VibORMErrorCode.MIGRATION_UNFINISHED_ATTEMPT
  );
}

/**
 * Whether the open attempts may be one apply resumes: one forward attempt,
 * opened from the marker. Read before the route, so any other open attempt
 * blocks as it always has.
 */
function mayResume(
  unfinished: readonly LedgerEventV1[],
  marker: MigrationMarkerV1 | null
): boolean {
  const [attempt] = unfinished;
  return (
    unfinished.length === 1 &&
    attempt?.kind === "started" &&
    attempt.direction === "forward" &&
    attempt.fromState === (marker?.stateId ?? null)
  );
}

/**
 * An unfinished edge apply resumes: one split at Neki's commit boundaries
 * whose first parts committed, or a stepwise one whose next unconfirmed step
 * can be decided safely (a proven step, an unannounced or server-refused
 * opaque step, or all steps already confirmed).
 */
interface Resume {
  readonly attempt: LedgerEventV1;
  /** The steps its committed parts confirmed. */
  readonly completed: number;
  /** The operations past them. */
  readonly operations: readonly MigrationOperationV1[];
}

/**
 * What apply resumes of `attempt`, which {@link mayResume} admitted, or
 * `undefined`, on the first edge of the route apply selected, on PostgreSQL:
 * - a transactional edge split at Neki's commit boundaries: each committed
 *   part recorded its steps in its own transaction, so their prefix is exact;
 * - a stepwise edge whose next unconfirmed step has no ambiguous opaque
 *   dispatch in flight: a proven step (re-checked via its postcheck/precheck),
 *   an opaque step that was never announced or whose announcement was answered
 *   by a recorded server refusal, or an attempt whose steps all committed
 *   before destination proof/marker commit. An announced opaque step with no
 *   recorded refusal (a lost connection mid-opaque-SQL, `DO`, `CONCURRENTLY`)
 *   still blocks.
 * Either way the origin checks ran before the first step, against the
 * origin; the resumed steps run without them, against the confirmed prefix,
 * and the destination checks and proof close the edge.
 */
function resumableAttempt(
  command: BoundMigrationDriver,
  graph: MigrationGraph,
  decision: ReturnType<typeof decide>,
  attempt: LedgerEventV1,
  ledger: readonly LedgerEventV1[]
): Resume | undefined {
  if (!decision?.path.length || command.target.dialect !== "postgresql") {
    return;
  }
  const [edge] = routeEdges(graph, decision.origin, decision.path);
  const { from, to, transition, state, blob } = edge!;
  const boundary = classifyStoredAtomicity(
    command,
    transition.requestedForwardBoundary,
    transition.operations,
    blob
  );
  if (
    attempt.toState !== to ||
    attempt.transitionHash !== transition.transitionHash
  ) {
    return;
  }
  let remaining: ReturnType<typeof remainingSteps>;
  try {
    remaining = remainingSteps(
      ledger,
      attempt,
      {
        direction: "forward",
        estateHash: graph.estateHash,
        fromState: from,
        toState: to,
        transitionHash: transition.transitionHash,
        sqlHash: state.sqlHash,
        operations: transition.operations,
        boundary,
      },
      "Forward"
    );
  } catch (error) {
    // An announced opaque stepwise step with no recorded refusal may have
    // committed: apply refuses it as an unfinished attempt (V11016).
    if (
      boundary === "stepwise" &&
      error instanceof MigrationError &&
      error.code === VibORMErrorCode.MIGRATION_AMBIGUOUS_COMMIT
    ) {
      return;
    }
    throw error;
  }
  return { attempt, ...remaining };
}

/**
 * The SQL one transaction runs for an edge, in its order: the origin checks
 * (unless `origin` is false: a resumed edge ran them), `operations`' steps
 * and the destination checks. `before` counts the origin checks.
 */
function edgeSql(
  { transition, state, blob }: RouteEdge,
  operations: readonly MigrationOperationV1[],
  origin: boolean
): {
  readonly chunks: string[];
  readonly steps: string[];
  readonly before: number;
} {
  const checks = (list: readonly MigrationBooleanCheckV1[]) =>
    list.map((check) => sliceDispatch(blob, check.query));
  const before = origin ? checks(transition.originChecks) : [];
  const steps = stepStatements(blob, operations);
  return {
    chunks: [...before, ...steps, ...checks(state.destinationChecks)],
    steps,
    before: before.length,
  };
}

/**
 * What apply runs along `path`, a resumed first edge from its remaining
 * steps: every edge's checks and steps (`chunks`, which PlanetScale's Neki
 * reads for commit boundaries) and the steps alone (`statements`).
 */
function routeSql(
  graph: MigrationGraph,
  origin: Sha256 | null,
  path: readonly Sha256[],
  resume: Resume | undefined
): { readonly chunks: string[]; readonly statements: string[] } {
  const chunks: string[] = [];
  const statements: string[] = [];
  for (const [index, edge] of routeEdges(graph, origin, path).entries()) {
    const resumed = index === 0 ? resume : undefined;
    const sql = edgeSql(
      edge,
      resumed?.operations ?? edge.transition.operations,
      resumed === undefined
    );
    chunks.push(...sql.chunks);
    statements.push(...sql.steps);
  }
  return { chunks, statements };
}

/** One edge apply runs as committed parts, alone in its group. */
interface SplitEdge {
  readonly attempt: ForwardAttempt;
  /** Whether its attempt is open already: its first parts committed earlier. */
  readonly resumed: boolean;
  /** The steps confirmed before this command. */
  readonly completed: number;
  /**
   * Each part's operations, in order. The origin checks run with the first,
   * the destination checks and the marker with the last, which holds no step
   * when the checks themselves need a commit.
   */
  readonly parts: readonly (readonly MigrationOperationV1[])[];
}

type PlannedGroup =
  | ReturnType<typeof groupContiguousAtomicity<PreparedForwardEdge>>[number]
  | { readonly split: SplitEdge };

/** The steps `from` (inclusive) to `to` (exclusive) of `operations`. */
function stepRange(
  operations: readonly MigrationOperationV1[],
  from: number,
  to: number
): MigrationOperationV1[] {
  let index = 0;
  return operations.flatMap((operation) => {
    const first = index;
    index += operation.steps.length;
    const steps = operation.steps.filter(
      (_, position) => first + position >= from && first + position < to
    );
    return steps.length === 0 ? [] : [{ ...operation, steps }];
  });
}

/**
 * Plan D5's groups, on PlanetScale's Neki (`splits`), cut where its planner
 * needs a commit (`catalogCommitBoundaries`): an edge joins the group before
 * it while none of its statements needs one; one that needs one only because
 * of that group starts a group of its own; one that needs one because of its
 * own changes runs alone, as committed parts. A resumed first edge runs alone
 * from its remaining steps, on any PostgreSQL. A stepwise group commits each
 * statement already.
 */
function splitAtCatalogBoundaries(
  graph: MigrationGraph,
  groups: ReturnType<typeof groupContiguousAtomicity<PreparedForwardEdge>>,
  splits: boolean,
  resume: Resume | undefined
): PlannedGroup[] {
  const planned: PlannedGroup[] = [];
  const first = groups[0]?.items[0];
  for (const group of groups) {
    if (group.boundary !== "transactional") {
      planned.push(group);
      continue;
    }
    let items: PreparedForwardEdge[] = [];
    let changes = UNCHANGED_CATALOG;
    const flush = () => {
      if (items.length > 0) planned.push({ boundary: group.boundary, items });
      items = [];
      changes = UNCHANGED_CATALOG;
    };
    const read = (chunks: readonly string[], since = UNCHANGED_CATALOG) =>
      splits
        ? catalogCommitBoundaries(chunks, since)
        : { boundaries: [], changes: UNCHANGED_CATALOG };
    for (const item of group.items) {
      const resumed = item === first ? resume : undefined;
      const operations = resumed?.operations ?? item.transition.operations;
      const sql = edgeSql(item, operations, resumed === undefined);
      const joined = read(sql.chunks, changes);
      if (resumed === undefined && joined.boundaries.length === 0) {
        items.push(item);
        changes = joined.changes;
        continue;
      }
      flush();
      const alone = read(sql.chunks);
      if (resumed === undefined && alone.boundaries.length === 0) {
        items = [item];
        changes = alone.changes;
        continue;
      }
      // A commit before an origin check or the first step divides nothing.
      const cuts = [
        ...new Set(
          alone.boundaries
            .map((position) =>
              Math.min(position - sql.before, sql.steps.length)
            )
            .filter((cut) => cut > 0)
        ),
      ];
      const ends = [0, ...cuts, sql.steps.length];
      planned.push({
        split: {
          attempt: forwardAttempt(graph, item, resumed?.attempt.attemptId),
          resumed: resumed !== undefined,
          completed: resumed?.completed ?? 0,
          parts: ends
            .slice(1)
            .map((end, index) => stepRange(operations, ends[index]!, end)),
        },
      });
    }
    flush();
  }
  return planned;
}

/**
 * One edge as successive committed parts (PlanetScale's Neki), each in its
 * own locked transaction: the first runs the origin checks and opens the
 * attempt (`started`), each records its steps (`step-confirmed`) in the
 * transaction they ran in, and the last runs the destination checks, proves
 * the destination, moves the marker and closes the attempt (`applied`).
 *
 * Between two parts the lock is let go, so each part first proves the marker
 * unmoved and the attempt as far as this command left it. A first part that
 * fails leaves nothing, recorded as one `failed` event, as an atomic group
 * does. A later failure leaves the attempt open at its last committed part,
 * the marker on the edge's origin: `status()` reports it unfinished, and the
 * next `apply()` resumes the remaining parts ({@link resumableAttempt}).
 */
async function applySplitEdge(
  pinned: import("../drivers/driver").AnyDriver,
  command: BoundMigrationDriver,
  graph: MigrationGraph,
  { attempt, resumed, completed, parts }: SplitEdge,
  current: MigrationMarkerV1 | null,
  nextPath: MarkerPathEdgeV1[],
  models: MigrationClient["$schema"]
): Promise<MigrationMarkerV1 | null> {
  const { item } = attempt;
  let confirmed = completed;
  let next = current;
  for (const [index, operations] of parts.entries()) {
    const opens = index === 0 && !resumed;
    const closes = index === parts.length - 1;
    const phase = { committing: false, committed: false };
    // Set once the part holds the lock as this command left it: a failure
    // before that is another command's doing, and records nothing.
    let admitted = false;
    try {
      await runProgram(
        pinned,
        command,
        {
          transactional: true,
          statements: stepStatements(item.blob, operations),
          phase,
        },
        async (producer) => {
          await assertLockedSinceDecision(
            pinned,
            producer,
            command,
            current,
            opens ? false : { attemptId: attempt.attemptId, steps: confirmed }
          );
          admitted = true;
          if (opens) {
            await assertAllChecks(
              producer,
              item.blob,
              item.transition.originChecks,
              command.namespace,
              "Origin checks failed"
            );
            await appendLedger(
              producer,
              command,
              attempt.event("started", "none")
            );
          }
          await runForwardEdge(
            producer,
            command,
            graph,
            attempt,
            nextPath,
            models,
            false,
            undefined,
            { operations, origin: false, destination: closes }
          );
          if (!closes) return;
          next = await commitEdgeArrival(
            producer,
            command,
            graph,
            item,
            current,
            nextPath,
            attempt
          );
        }
      );
    } catch (failure) {
      if (phase.committed) throw failure;
      if (
        closes &&
        phase.committing &&
        (await commitLanded(pinned, command, [item], next, failure))
      ) {
        return next;
      }
      // Only a first part that rolled back left nothing open to resume: one
      // whose COMMIT failed did when its attempt is open, or unreadable.
      if (
        opens &&
        admitted &&
        !(
          phase.committing &&
          (await attemptOpened(pinned, command, attempt.attemptId))
        )
      ) {
        await recordFailedAttempt(pinned, command, { attempt }, failure);
      }
      throw failure;
    }
    confirmed += operations.reduce(
      (count, operation) => count + operation.steps.length,
      0
    );
  }
  return next;
}

/**
 * Whether the attempt `attemptId` is open, read after its first part's
 * COMMIT failed: `true` too when the ledger cannot be read, so a `failed`
 * event never closes an attempt whose part may have committed.
 */
function attemptOpened(
  pinned: Parameters<typeof appendLedger>[0],
  command: BoundMigrationDriver,
  attemptId: Sha256
): Promise<boolean> {
  return readControlState(pinned, command, { ledger: "open" }).then(
    ({ ledger }) =>
      unfinishedAttempts(ledger).some((event) => event.attemptId === attemptId),
    () => true
  );
}
