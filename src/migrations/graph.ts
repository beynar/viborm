/**
 * One immutable estate graph. Commands consume this instance; they do not
 * rescan storage or invent apply order from names.
 */

import { MigrationError, VibORMErrorCode } from "../errors";
import { bytesEqual } from "./canonical-json";
import { emptyManagedSnapshot } from "./empty-snapshot";
import type { Sha256 } from "./identity";
import { freezeDeep } from "./push-fingerprint";
import {
  type ParsedSnapshotArtifact,
  parseSnapshotArtifact,
  type ResolvedSnapshotArtifact,
  resolveSnapshotArtifacts,
} from "./snapshot-artifacts";
import { sliceDispatch, validateSqlRanges } from "./sql-blob";
import { assertArtifactExecutionSafe } from "./statement-safety";
import type { MigrationStorageReader } from "./storage/contract";
import type { MigrationTarget, SchemaSnapshot } from "./types";
import {
  encodeSnapshot,
  encodeSqlBlob,
  parseEstateDescriptor,
  parseStateManifest,
} from "./v1-parse";
import { corrupt } from "./v1-parse-shared";
import type {
  MigrationBooleanCheckV1,
  MigrationDispatchV1,
  MigrationEstateDescriptorV1,
  MigrationOperationV1,
  MigrationParentTransitionV1,
  MigrationStateManifestV1,
  PathWitness,
  SnapshotDeltaV1,
  StateSelector,
} from "./v1-types";

export interface MigrationGraph {
  readonly estateHash: Sha256;
  readonly descriptor: MigrationEstateDescriptorV1;
  readonly states: ReadonlyMap<Sha256, MigrationStateManifestV1>;
  readonly snapshots: ReadonlyMap<Sha256, SchemaSnapshot>;
  readonly snapshotArtifacts: ReadonlyMap<Sha256, ResolvedSnapshotArtifact>;
  readonly sql: ReadonlyMap<Sha256, Uint8Array>;
  readonly roots: readonly Sha256[];
  readonly leaves: readonly Sha256[];
  readonly emptySnapshotHash: Sha256;
}

const invalidEstate = (message: string) =>
  new MigrationError(message, VibORMErrorCode.MIGRATION_INVALID_ESTATE);
const notFound = (message: string) =>
  new MigrationError(message, VibORMErrorCode.MIGRATION_NOT_FOUND);
const pathError = (message: string) =>
  new MigrationError(message, VibORMErrorCode.MIGRATION_PATH_REQUIRED);

export function requireStateSnapshot(
  graph: MigrationGraph,
  stateId: Sha256 | null
): SchemaSnapshot {
  const snapshotHash =
    stateId === null
      ? graph.emptySnapshotHash
      : graph.states.get(stateId)?.snapshotHash;
  const snapshot = snapshotHash ? graph.snapshots.get(snapshotHash) : undefined;
  if (!snapshot) corrupt("State missing snapshot");
  return snapshot;
}

type CachedArtifact =
  | { readonly bytes: Uint8Array; readonly snapshot: SchemaSnapshot }
  | {
      readonly bytes: Uint8Array;
      readonly delta: SnapshotDeltaV1;
      readonly snapshot?: SchemaSnapshot;
      readonly decodedBytes?: number;
    }
  | { readonly bytes: Uint8Array; readonly manifest: MigrationStateManifestV1 };

/**
 * Parsed artifacts, keyed by their own content hash: never by the estate
 * hash, which every estate with the same target shares. Only the parse is
 * skipped. Every command still lists and reads the tenant's storage, and an
 * entry answers only bytes identical to the ones it was parsed from, so
 * changed bytes are parsed, and refused, as if nothing were cached. Values
 * are deep-frozen because commands and tenants share them. Least recently
 * used entries are dropped once the held bytes exceed `maxBytes`. A retained
 * delta reconstruction charges its full canonical size as well as delta bytes.
 */
export class ArtifactCache {
  private readonly e = new Map<Sha256, CachedArtifact>();
  private readonly m: number;
  private h = 0;

  constructor(maxBytes: number) {
    this.m = maxBytes;
  }

  get heldBytes(): number {
    return this.h;
  }

  storedSnapshot(bytes: Uint8Array, hash: Sha256): ParsedSnapshotArtifact {
    const hit = cacheHit(this.e, hash, bytes);
    if (hit && "delta" in hit)
      return { kind: "delta", delta: hit.delta, snapshot: hit.snapshot };
    if (hit && "snapshot" in hit)
      return { kind: "full", snapshot: hit.snapshot };
    const artifact = freezeDeep(parseSnapshotArtifact(bytes, hash));
    this.h = cacheKeep(
      this.e,
      this.m,
      this.h,
      hash,
      artifact.kind === "full"
        ? { bytes: bytes.slice(), snapshot: artifact.snapshot }
        : { bytes: bytes.slice(), delta: artifact.delta }
    );
    return artifact;
  }

  rememberSnapshot(
    hash: Sha256,
    bytes: Uint8Array,
    snapshot: SchemaSnapshot
  ): void {
    const entry = cacheHit(this.e, hash, bytes);
    if (!(entry && "delta" in entry) || entry.snapshot) return;
    this.e.delete(hash);
    this.h -= entry.bytes.length;
    this.h = cacheKeep(this.e, this.m, this.h, hash, {
      ...entry,
      snapshot: freezeDeep(snapshot),
      decodedBytes: encodeSnapshot(snapshot).bytes.length,
    });
  }

  manifest(id: Sha256, bytes: Uint8Array): MigrationStateManifestV1 {
    const hit = cacheHit(this.e, id, bytes);
    if (hit && "manifest" in hit) return hit.manifest;
    const manifest = freezeDeep(parseStateManifest(bytes, id));
    this.h = cacheKeep(this.e, this.m, this.h, id, {
      bytes: bytes.slice(),
      manifest,
    });
    return manifest;
  }
}

function cacheHit(
  entries: Map<Sha256, CachedArtifact>,
  hash: Sha256,
  bytes: Uint8Array
): CachedArtifact | undefined {
  const entry = entries.get(hash);
  if (!(entry && bytesEqual(entry.bytes, bytes))) return undefined;
  entries.delete(hash);
  entries.set(hash, entry);
  return entry;
}

const entrySize = (entry: CachedArtifact) =>
  entry.bytes.length +
  ("decodedBytes" in entry ? (entry.decodedBytes ?? 0) : 0);

function cacheKeep(
  entries: Map<Sha256, CachedArtifact>,
  maxBytes: number,
  held: number,
  hash: Sha256,
  entry: CachedArtifact
): number {
  entries.set(hash, entry);
  let total = held + entrySize(entry);
  for (const [key, oldest] of entries) {
    if (total <= maxBytes) break;
    entries.delete(key);
    total -= entrySize(oldest);
  }
  return total;
}

/**
 * One per isolate. 8 MiB of artifact bytes hold a 200-state estate of twenty
 * 15-column tables; the parsed values add about as much again.
 */
const artifacts = new ArtifactCache(8 * 1024 * 1024);

export async function loadMigrationGraph(
  storage: MigrationStorageReader,
  cache: ArtifactCache = artifacts
): Promise<MigrationGraph> {
  const estateBytes = await storage.readEstate();
  if (!estateBytes) throw invalidEstate("Estate descriptor missing");
  const { descriptor, estateHash } = parseEstateDescriptor(estateBytes);
  const emptySnapshotHash = encodeSnapshot(emptyManagedSnapshot()).snapshotHash;
  const stateIds = await storage.listStates();
  const states = new Map<Sha256, MigrationStateManifestV1>();
  const neededSnapshots = new Set<Sha256>();
  const neededSql = new Set<Sha256>();

  for (const id of stateIds) {
    const bytes = await storage.readState(id);
    if (!bytes) corrupt(`State ${id} unreadable`);
    if (states.has(id)) corrupt(`State ${id} duplicated`);
    const manifest = cache.manifest(id, bytes);
    if (manifest.estateHash !== estateHash)
      throw invalidEstate(`State ${id} wrong estate`);
    states.set(id, manifest);
    if (
      manifest.snapshotArtifactHash !== undefined ||
      manifest.snapshotHash !== emptySnapshotHash
    )
      neededSnapshots.add(
        manifest.snapshotArtifactHash ?? manifest.snapshotHash
      );
    neededSql.add(manifest.sqlHash);
  }

  const snapshots = new Map<Sha256, SchemaSnapshot>();
  snapshots.set(emptySnapshotHash, emptyManagedSnapshot());
  const snapshotArtifacts = await resolveSnapshotArtifacts(
    storage,
    neededSnapshots,
    new Map(),
    cache
  );
  for (const artifact of snapshotArtifacts.values()) {
    if (!Object.isFrozen(artifact.snapshot)) freezeDeep(artifact.snapshot);
  }
  for (const manifest of states.values()) {
    if (
      manifest.snapshotArtifactHash === undefined &&
      manifest.snapshotHash === emptySnapshotHash
    )
      continue;
    const artifact = snapshotArtifacts.get(
      manifest.snapshotArtifactHash ?? manifest.snapshotHash
    )!;
    if (artifact.snapshotHash !== manifest.snapshotHash)
      corrupt(`State ${manifest.stateId} snapshot mismatch`);
    snapshots.set(manifest.snapshotHash, artifact.snapshot);
  }

  const sql = new Map<Sha256, Uint8Array>();
  for (const hash of neededSql) {
    const bytes = await storage.readSql(hash);
    if (!bytes) corrupt(`SQL blob ${hash} missing`);
    if (encodeSqlBlob(bytes) !== hash)
      corrupt(`SQL blob ${hash} hash mismatch`);
    sql.set(hash, bytes);
  }

  for (const manifest of states.values()) {
    const blob = sql.get(manifest.sqlHash)!;
    const dispatches: MigrationDispatchV1[] = [];
    for (const parent of manifest.parents) {
      collectDispatches(parent, dispatches);
    }
    collectChecks(manifest.destinationChecks, dispatches);
    validateSqlRanges(blob, dispatches);
    assertStoredParameterDialect(
      dispatches,
      descriptor.target.dialect,
      manifest.name
    );
    assertArtifactExecutionSafe(
      dispatches.map((dispatch) => sliceDispatch(blob, dispatch)),
      descriptor.target.dialect,
      manifest.name
    );
  }

  const outgoing = new Map<Sha256, Sha256[]>();
  for (const id of states.keys()) {
    outgoing.set(id, []);
  }

  for (const [id, manifest] of states) {
    for (const parent of manifest.parents) {
      assertAdoption(id, parent, descriptor.target, (stateId) => {
        const hash =
          stateId === null
            ? emptySnapshotHash
            : states.get(stateId)?.snapshotHash;
        return hash === undefined ? undefined : snapshots.get(hash);
      });
      if (parent.fromState === null) continue;
      if (!states.has(parent.fromState)) {
        throw invalidEstate(`State ${id} has dangling parent`);
      }
      outgoing.get(parent.fromState)!.push(id);
    }
  }

  const roots = [...states.keys()].filter((id) =>
    states.get(id)!.parents.some((parent) => parent.fromState === null)
  );
  const leaves = [...states.keys()].filter(
    (id) => (outgoing.get(id) ?? []).length === 0
  );
  assertNoCycle(states, outgoing);

  if (states.size > 0 && roots.length === 0) {
    throw invalidEstate("Estate has states but no virtual-root transition");
  }
  assertReachableFromEmpty(states, outgoing, roots);

  return {
    estateHash,
    descriptor,
    states,
    snapshots,
    snapshotArtifacts,
    sql,
    roots,
    leaves,
    emptySnapshotHash,
  };
}

/**
 * An adoption names only tables of its state that its parent lacks, outside
 * the estate's frozen list: the proofs leave an adopted table out on the
 * parent's side (`managedAt`), which is sound only for such a table.
 */
function assertAdoption(
  stateId: Sha256,
  parent: MigrationParentTransitionV1,
  target: MigrationTarget,
  snapshotOf: (stateId: Sha256 | null) => SchemaSnapshot | undefined
): void {
  if (parent.adopts === undefined) return;
  const has = (snapshot: SchemaSnapshot | undefined, name: string) =>
    snapshot?.tables.some((table) => table.name === name) === true;
  const own = snapshotOf(stateId);
  const before = snapshotOf(parent.fromState);
  for (const name of parent.adopts) {
    if (
      target.tables === undefined ||
      target.tables.includes(name) ||
      !has(own, name) ||
      has(before, name)
    )
      throw invalidEstate(`State ${stateId} invalid adoption "${name}"`);
  }
}

function assertStoredParameterDialect(
  dispatches: readonly MigrationDispatchV1[],
  dialect: MigrationEstateDescriptorV1["target"]["dialect"],
  artifact: string
): void {
  if (dialect === "mysql") return;
  for (const dispatch of dispatches) {
    if (
      dispatch.parameters.some(
        (parameter) => parameter.kind === "target-namespace"
      )
    )
      throw new MigrationError(
        `Migration "${artifact}" has target-namespace parameter outside MySQL`,
        VibORMErrorCode.MIGRATION_INVALID_STATE,
        { meta: { migrationName: artifact } }
      );
  }
}

function collectDispatches(
  parent: MigrationParentTransitionV1,
  into: MigrationDispatchV1[]
): void {
  collectChecks(parent.originChecks, into);
  collectOperations(parent.operations, into);
  if (parent.rollback.kind !== "irreversible") {
    collectOperations(parent.rollback.operations, into);
  }
}

function collectOperations(
  operations: readonly MigrationOperationV1[],
  into: MigrationDispatchV1[]
): void {
  for (const operation of operations) {
    for (const step of operation.steps) {
      if (step.retry === "proven") {
        into.push(step.precheck.query);
      }
      into.push(step.execute);
      if (step.retry === "proven") {
        into.push(step.postcheck.query);
      }
    }
  }
}

function collectChecks(
  checks: readonly MigrationBooleanCheckV1[],
  into: MigrationDispatchV1[]
): void {
  for (const check of checks) {
    into.push(check.query);
  }
}

function assertNoCycle(
  states: ReadonlyMap<Sha256, MigrationStateManifestV1>,
  outgoing: ReadonlyMap<Sha256, readonly Sha256[]>
): void {
  const color = new Map<Sha256, 0 | 1 | 2>();
  for (const id of states.keys()) color.set(id, 0);
  for (const start of states.keys()) {
    if (color.get(start) !== 0) continue;
    const stack: Array<{ id: Sha256; next: number }> = [{ id: start, next: 0 }];
    color.set(start, 1);
    while (stack.length > 0) {
      const frame = stack.at(-1)!;
      const edges = outgoing.get(frame.id) ?? [];
      if (frame.next < edges.length) {
        const next = edges[frame.next++]!;
        const seen = color.get(next) ?? 0;
        if (seen === 1) {
          throw invalidEstate("Estate graph contains a cycle");
        }
        if (seen === 0) {
          color.set(next, 1);
          stack.push({ id: next, next: 0 });
        }
        continue;
      }
      color.set(frame.id, 2);
      stack.pop();
    }
  }
}

function assertReachableFromEmpty(
  states: ReadonlyMap<Sha256, MigrationStateManifestV1>,
  outgoing: ReadonlyMap<Sha256, readonly Sha256[]>,
  roots: readonly Sha256[]
): void {
  const reachable = new Set<Sha256>();
  const pending = [...roots];
  while (pending.length > 0) {
    const id = pending.pop()!;
    if (reachable.has(id)) continue;
    reachable.add(id);
    for (const child of outgoing.get(id) ?? []) {
      pending.push(child);
    }
  }
  for (const id of states.keys()) {
    if (!reachable.has(id)) {
      throw invalidEstate(`State ${id} unreachable from empty`);
    }
  }
}

export function resolveStateSelector(
  graph: MigrationGraph,
  selector: StateSelector | undefined
): Sha256 {
  if (!selector) {
    if (graph.leaves.length === 1) return graph.leaves[0]!;
    if (graph.leaves.length === 0) {
      throw notFound("Estate has no states");
    }
    throw pathRequired(
      graph.leaves.map((leaf) => [leaf]),
      "Multiple leaves; specify --to / { to }"
    );
  }
  if ("id" in selector) {
    if (!graph.states.has(selector.id)) {
      throw notFound(`Unknown state ${selector.id}`);
    }
    return selector.id;
  }
  if ("prefix" in selector) {
    return singleMatch(
      [...graph.states.keys()].filter((id) => id.startsWith(selector.prefix)),
      `No state has prefix ${selector.prefix}`
    );
  }
  return singleMatch(
    [...graph.states.values()]
      .filter((state) => state.name === selector.name)
      .map((state) => state.stateId),
    `No state named ${selector.name}`
  );
}

function singleMatch(matches: readonly Sha256[], missing: string): Sha256 {
  if (matches.length === 1) return matches[0]!;
  if (matches.length === 0) throw notFound(missing);
  throw pathRequired(
    matches.map((id) => [id]),
    AMBIGUOUS_SELECTOR
  );
}

export function selectRoute(
  graph: MigrationGraph,
  origin: Sha256 | null,
  target: Sha256,
  via?: readonly Sha256[]
): readonly Sha256[] {
  if (via && via.length > 0) {
    if (via.at(-1) !== target) {
      throw pathError("via must end at resolved target");
    }
    const seen = new Set<string>();
    let previous = origin;
    for (const step of via) {
      if (seen.has(step)) {
        throw pathError("via repeats a state");
      }
      seen.add(step);
      if (!hasEdge(graph, previous, step)) {
        throw pathError("via is not a real estate edge");
      }
      previous = step;
    }
    return via;
  }

  const routes = enumerateRoutes(graph, origin, target, 2);
  if (routes.length === 1) return routes[0]!;
  if (routes.length === 0) {
    throw notFound("No path from marker to target");
  }
  throw pathRequired(routes, "Multiple paths; specify --via / { via }");
}

function hasEdge(
  graph: MigrationGraph,
  from: Sha256 | null,
  to: Sha256
): boolean {
  const state = graph.states.get(to);
  if (!state) return false;
  return state.parents.some((parent) => parent.fromState === from);
}

/**
 * Plan T4: what a history pruned at `checkpoint` keeps. The checkpoint, every
 * state after it, and every state those name as a parent, so no kept
 * transition dangles: a merge with older history keeps that history.
 */
export function statesFrom(
  graph: MigrationGraph,
  checkpoint: Sha256
): ReadonlySet<Sha256> {
  const children = childrenIndex(graph);
  const closure = (
    start: Iterable<Sha256>,
    next: (id: Sha256) => readonly (Sha256 | null)[]
  ) => {
    const seen = new Set<Sha256>();
    const pending = [...start];
    while (pending.length > 0) {
      const id = pending.pop()!;
      if (seen.has(id)) continue;
      seen.add(id);
      for (const step of next(id)) if (step !== null) pending.push(step);
    }
    return seen;
  };
  return closure(
    closure([checkpoint], (id) => children.get(id) ?? []),
    (id) => graph.states.get(id)!.parents.map((parent) => parent.fromState)
  );
}

function childrenIndex(graph: MigrationGraph): Map<string, Sha256[]> {
  const index = new Map<string, Sha256[]>();
  index.set("null", []);
  for (const id of graph.states.keys()) {
    index.set(id, []);
  }
  for (const [id, state] of graph.states) {
    for (const parent of state.parents) {
      const key = parent.fromState ?? "null";
      const list = index.get(key) ?? [];
      list.push(id);
      index.set(key, list);
    }
  }
  return index;
}

function enumerateRoutes(
  graph: MigrationGraph,
  origin: Sha256 | null,
  target: Sha256,
  limit: number
): Sha256[][] {
  const children = childrenIndex(graph);
  const found: Sha256[][] = [];
  const stack: Array<{ from: Sha256 | null; path: Sha256[] }> = [
    { from: origin, path: [] },
  ];
  while (stack.length > 0 && found.length < limit) {
    const frame = stack.pop()!;
    for (const child of children.get(frame.from ?? "null") ?? []) {
      if (frame.path.includes(child)) continue;
      const next = [...frame.path, child];
      if (child === target) {
        found.push(next);
        if (found.length >= limit) break;
        continue;
      }
      stack.push({ from: child, path: next });
    }
  }
  return found;
}

const AMBIGUOUS_SELECTOR =
  "Ambiguous state selector; pass longer prefix or full id";

function pathRequired(
  routes: readonly (readonly Sha256[])[],
  hint: string
): never {
  const witness: PathWitness = {
    routes: routes.slice(0, 2),
    frontier: firstFrontier(routes),
    more: routes.length > 2,
  };
  throw new MigrationError(
    `${hint}. Candidates: ${witness.routes
      .map((route) => route.join(" -> "))
      .join(" | ")}`,
    VibORMErrorCode.MIGRATION_PATH_REQUIRED,
    { meta: { pathWitness: witness } }
  );
}

function firstFrontier(routes: readonly (readonly Sha256[])[]): Sha256[] {
  if (routes.length < 2) return [];
  const first = routes[0]!;
  const second = routes[1]!;
  const frontier: Sha256[] = [];
  const max = Math.min(first.length, second.length);
  for (let i = 0; i < max; i++) {
    if (first[i] !== second[i]) {
      frontier.push(first[i]!, second[i]!);
      return frontier;
    }
  }
  return frontier;
}

/** One edge of a route: its endpoints, transition, arrival state and SQL. */
export interface RouteEdge {
  readonly from: Sha256 | null;
  readonly to: Sha256;
  readonly transition: MigrationParentTransitionV1;
  readonly state: MigrationStateManifestV1;
  readonly blob: Uint8Array;
}

/**
 * The edges of `path` walked from `origin`. `parentTransition` refuses a
 * missing edge; the loaded graph holds every state and blob an edge names.
 */
export function routeEdges(
  graph: MigrationGraph,
  origin: Sha256 | null,
  path: readonly Sha256[]
): RouteEdge[] {
  return path.map((to, index) => {
    const from = index === 0 ? origin : path[index - 1]!;
    const transition = parentTransition(graph, from, to);
    const state = graph.states.get(to)!;
    return { from, to, transition, state, blob: graph.sql.get(state.sqlHash)! };
  });
}

export function parentTransition(
  graph: MigrationGraph,
  from: Sha256 | null,
  to: Sha256
): MigrationParentTransitionV1 {
  const state = graph.states.get(to);
  if (!state) throw notFound(`Unknown state ${to}`);
  const found = state.parents.find((parent) => parent.fromState === from);
  if (!found) throw invalidEstate("Selected edge has no parent transition");
  return found;
}
