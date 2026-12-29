/**
 * Database-isolated in-memory LRU cache with generation fencing and
 * generation-keyed singleflight for `viborm/program/store`.
 *
 * Pure leaf module: zero Node/ORM dependencies.
 */
import { ProgramError } from "./error";
import { utf8Bytes } from "./store-sql";
import type { PlanBody, Send } from "./types";

const DEFAULT_MAX_BYTES = 8 * 1024 * 1024; // 8 MiB
const DEFAULT_MAX_ENTRIES = 2048;

export interface ProgramCacheOptions {
  /** Maximum estimated resident memory in bytes (default 8 MiB). */
  readonly maxBytes?: number;
  /** Maximum number of cached plan entries (default 2048). */
  readonly maxEntries?: number;
}

export interface CachedPlanEntry<TMeta = unknown> {
  readonly hash: string;
  readonly plan: PlanBody;
  readonly meta: TMeta | undefined;
  readonly revision: string;
  readonly contentHash: string;
  readonly bytes: number;
}

/** Opaque handle returned by {@link programCache}, shareable across requests and scopes. */
export interface ProgramCache {
  readonly maxBytes: number;
  readonly maxEntries: number;
  readonly size: number;
  readonly bytes: number;
  clear(): void;
}

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(reason: unknown): void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  // Prevent unhandled-rejection crashes when no external waiter is attached yet.
  promise.catch(() => undefined);
  return { promise, resolve, reject };
}

interface CacheInternal {
  readonly maxBytes: number;
  readonly maxEntries: number;
  readonly entries: Map<string, CachedPlanEntry>;
  readonly partitionGens: Map<string, number>;
  readonly inFlight: Map<string, Promise<CachedPlanEntry | undefined>>;
  totalBytes: number;
  floorGen: number;
  nextGen: number;
}

const internals = new WeakMap<ProgramCache, CacheInternal>();
const sendIds = new WeakMap<Send, number>();
let nextSendId = 1;

/** Stable per-`Send` identity used when `scope === ""` so distinct databases never collide. */
export function isolationKeyFor(send: Send, scope: string): string {
  if (scope.length > 0) return "scope";
  let id = sendIds.get(send);
  if (id === undefined) {
    id = nextSendId++;
    sendIds.set(send, id);
  }
  return `send:${id}`;
}

export function estimateEntryBytes(rawPayload: string, hash: string): number {
  return utf8Bytes(rawPayload) * 2 + utf8Bytes(hash) * 2 + 256;
}

function validateLimit(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1)
    throw new ProgramError(
      "INVALID_INPUT",
      `${label} must be a positive safe integer.`
    );
  return value;
}

/** Creates an isolated LRU + singleflight cache shareable across `stored()` runners. */
export function programCache(options: ProgramCacheOptions = {}): ProgramCache {
  const maxBytes =
    options.maxBytes === undefined
      ? DEFAULT_MAX_BYTES
      : validateLimit(options.maxBytes, "cache.maxBytes");
  const maxEntries =
    options.maxEntries === undefined
      ? DEFAULT_MAX_ENTRIES
      : validateLimit(options.maxEntries, "cache.maxEntries");
  const state: CacheInternal = {
    maxBytes,
    maxEntries,
    entries: new Map(),
    partitionGens: new Map(),
    inFlight: new Map(),
    totalBytes: 0,
    floorGen: 0,
    nextGen: 1,
  };
  const handle: ProgramCache = {
    get maxBytes() {
      return state.maxBytes;
    },
    get maxEntries() {
      return state.maxEntries;
    },
    get size() {
      return state.entries.size;
    },
    get bytes() {
      return state.totalBytes;
    },
    clear() {
      state.entries.clear();
      state.totalBytes = 0;
      state.floorGen = state.nextGen++;
      state.partitionGens.clear();
    },
  };
  internals.set(handle, state);
  return handle;
}

function stateOf(cache: ProgramCache): CacheInternal {
  const state = internals.get(cache);
  if (!state)
    throw new ProgramError(
      "INVALID_INPUT",
      "Expected a ProgramCache created by programCache()."
    );
  return state;
}

const entryKey = (partition: string, hash: string): string =>
  JSON.stringify([partition, hash]);

const flightKey = (
  partition: string,
  gen: number,
  loaderId: number,
  hash: string
): string => JSON.stringify([partition, gen, loaderId, hash]);

export function cachePartitionGen(
  cache: ProgramCache,
  partition: string
): number {
  const state = stateOf(cache);
  return state.partitionGens.get(partition) ?? state.floorGen;
}

export function cacheGet<TMeta = unknown>(
  cache: ProgramCache,
  partition: string,
  hash: string
): CachedPlanEntry<TMeta> | undefined {
  const state = stateOf(cache);
  const key = entryKey(partition, hash);
  const found = state.entries.get(key);
  if (!found) return undefined;
  // Refresh LRU recency
  state.entries.delete(key);
  state.entries.set(key, found);
  return found as CachedPlanEntry<TMeta>;
}

export function cacheSet(
  cache: ProgramCache,
  partition: string,
  entry: CachedPlanEntry,
  expectedGen: number
): void {
  const state = stateOf(cache);
  if (cachePartitionGen(cache, partition) !== expectedGen) return;
  if (entry.bytes > state.maxBytes) return;

  const key = entryKey(partition, entry.hash);
  const existing = state.entries.get(key);
  if (existing) {
    state.totalBytes -= existing.bytes;
    state.entries.delete(key);
  }
  while (
    state.entries.size >= state.maxEntries ||
    state.totalBytes + entry.bytes > state.maxBytes
  ) {
    const [oldKey, oldEntry] = state.entries.entries().next().value!;
    state.entries.delete(oldKey);
    state.totalBytes -= oldEntry.bytes;
  }
  state.entries.set(key, entry);
  state.totalBytes += entry.bytes;
}

/** Evicts specific hashes (or all entries of `partition`) and bumps the partition generation. */
export function cacheEvict(
  cache: ProgramCache,
  partition: string,
  hashes?: readonly string[]
): number {
  const state = stateOf(cache);
  const nextGen = state.nextGen++;
  state.partitionGens.delete(partition);
  state.partitionGens.set(partition, nextGen);
  while (state.partitionGens.size > state.maxEntries) {
    const [oldPartition, oldGen] = state.partitionGens.entries().next().value!;
    state.partitionGens.delete(oldPartition);
    state.floorGen = Math.max(state.floorGen, oldGen);
  }
  if (hashes !== undefined) {
    for (const hash of hashes) {
      const key = entryKey(partition, hash);
      const found = state.entries.get(key);
      if (found) {
        state.entries.delete(key);
        state.totalBytes -= found.bytes;
      }
    }
    return nextGen;
  }
  const prefix = `${JSON.stringify([partition, ""])}`.slice(0, -3);
  for (const [key, entry] of state.entries) {
    if (key.startsWith(prefix)) {
      state.entries.delete(key);
      state.totalBytes -= entry.bytes;
    }
  }
  return nextGen;
}

/**
 * Resolves `hashes` through `cache` with generation-keyed per-key singleflight.
 * Any hash already in-flight for `(partition, currentGen, loaderId)` is joined;
 * all remaining misses are batched into a single `loadBatch(missing)` call.
 */
export async function cacheResolveMany<TMeta = unknown>(
  cache: ProgramCache,
  partition: string,
  loaderId: number,
  hashes: readonly string[],
  loadBatch: (
    missing: readonly string[]
  ) => Promise<ReadonlyMap<string, CachedPlanEntry<TMeta>>>
): Promise<Map<string, CachedPlanEntry<TMeta>>> {
  const state = stateOf(cache);
  const unique = [...new Set(hashes)];
  const result = new Map<string, CachedPlanEntry<TMeta>>();
  const gen = cachePartitionGen(cache, partition);
  const joinFlights: {
    readonly hash: string;
    readonly promise: Promise<CachedPlanEntry | undefined>;
  }[] = [];
  const toLoad: string[] = [];
  const owned = new Map<
    string,
    {
      readonly key: string;
      readonly deferred: Deferred<CachedPlanEntry | undefined>;
    }
  >();

  for (const hash of unique) {
    const hit = cacheGet<TMeta>(cache, partition, hash);
    if (hit) {
      result.set(hash, hit);
      continue;
    }
    const fKey = flightKey(partition, gen, loaderId, hash);
    const active = state.inFlight.get(fKey);
    if (active) {
      joinFlights.push({ hash, promise: active });
      continue;
    }
    const deferred = createDeferred<CachedPlanEntry | undefined>();
    state.inFlight.set(fKey, deferred.promise);
    owned.set(hash, { key: fKey, deferred });
    toLoad.push(hash);
  }

  let ownError: unknown;
  let hasOwnError = false;
  if (toLoad.length > 0) {
    try {
      const loaded = await loadBatch(toLoad);
      for (const hash of toLoad) {
        const entry = loaded.get(hash);
        if (entry) {
          cacheSet(cache, partition, entry, gen);
          result.set(hash, entry);
        }
        owned.get(hash)!.deferred.resolve(entry);
      }
    } catch (error) {
      ownError = error;
      hasOwnError = true;
      for (const hash of toLoad) owned.get(hash)!.deferred.reject(error);
    } finally {
      for (const { key } of owned.values()) state.inFlight.delete(key);
    }
  }

  // Wait for any joined flights before throwing or returning so no rejections leak.
  const settledJoined = await Promise.allSettled(
    joinFlights.map(async ({ hash, promise }) => ({
      hash,
      entry: await promise,
    }))
  );
  if (hasOwnError) throw ownError;
  for (const outcome of settledJoined) {
    if (outcome.status === "rejected") throw outcome.reason;
    if (outcome.value.entry)
      result.set(
        outcome.value.hash,
        outcome.value.entry as CachedPlanEntry<TMeta>
      );
  }
  return result;
}
