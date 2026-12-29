/**
 * Streamlined, automagic database-backed program runner & store operations
 * (`viborm/program/store`).
 *
 * Pure leaf entry: imports zero ORM, schema, client, driver, adapter, or
 * migration modules.
 */
import type { WireDialect } from "@adapters/shared/wire-encode";
import { isRecord } from "@validation/value-guards";
import { ProgramError } from "./error";
import {
  guardProofOf,
  isPlanWriteBearing,
  mapOwn,
  normalizeBatchGuard,
  runManyWithProof,
} from "./run";
import { sendTargetOf } from "./send";
import {
  type CachedPlanEntry,
  cacheEvict,
  cachePartitionGen,
  cacheResolveMany,
  cacheSet,
  estimateEntryBytes,
  isolationKeyFor,
  type ProgramCache,
  programCache,
} from "./store-cache";
import {
  canonicalEnvelopeString,
  canonicalJson,
  copySecretBytes,
  decodeStoredPayload,
  deriveSecretMaterial,
  encodeStoredPayload,
  type SecretMaterial,
  stripPlan,
} from "./store-codec";
import {
  clearScopeQuery,
  ddlQueries,
  decodeNullableText,
  decodeStoreText,
  decodeUpdatedAt,
  deleteHashesQueries,
  getManyQueries,
  isMissingStoreTable,
  listQuery,
  MAX_HASH_BYTES,
  MAX_REVISION_BYTES,
  MAX_SCOPE_BYTES,
  PROGRAM_STORE_TABLE,
  pruneExceptQuery,
  qualifyTable,
  type StoreRowInput,
  syncQueries,
  upsertManyQueries,
  validateIdentifier,
  validateStoreKey,
  verifyActiveGuards,
} from "./store-sql";
import { deepFreezeClone, validatePlanBody } from "./store-validate";
import type {
  AnyPlanEntry,
  BatchGuard,
  CompiledPlan,
  PlanArguments,
  PlanBody,
  PlanResult,
  ProgramTarget,
  Send,
  SendQuery,
  SendResult,
} from "./types";

/** Any compiled plan, stripped plan body, or `Program` handle returned by `define()`. */
export type ProgramOrPlan<
  TPlan extends PlanBody<any, any, any> = PlanBody<any, any, any>,
> = TPlan | { readonly plan: TPlan };

/** Extracts the underlying `PlanBody` type from a `Program`, `CompiledPlan`, or `PlanBody`. */
export type PlanOf<T> = T extends {
  readonly plan: infer P extends PlanBody<any, any, any>;
}
  ? P
  : T extends PlanBody<any, any, any>
    ? T
    : PlanBody<any, any, any>;

/** Entry accepted by `save`, `saveMany`, `sync`, and `onMiss`. */
export interface StoredSaveInput<TMeta = unknown> {
  readonly plan: ProgramOrPlan;
  readonly revision?: string;
  readonly meta?: TMeta;
}

export interface StoredSaveEntry<TMeta = unknown>
  extends StoredSaveInput<TMeta> {
  readonly hash: string;
}

/** Map returned by `onMiss(hashes)` for any missing hashes it chose to compile. */
export type MissingPlansMap<TMeta = unknown> = Readonly<
  Record<string, ProgramOrPlan | StoredSaveInput<TMeta> | undefined>
>;

/** Metadata row returned by `list()`. */
export interface StoredListItem {
  readonly hash: string;
  readonly revision: string;
  readonly contentHash: string;
  readonly schemaHash: string | null;
  readonly rulesHash: string | null;
  readonly updatedAt: number;
}

/** Resolved, validated, deeply frozen plan entry returned by `resolve()` / `resolveMany()`. */
export interface ResolvedStoredPlan<TMeta = unknown> {
  readonly hash: string;
  readonly plan: PlanBody;
  readonly meta: TMeta | undefined;
  readonly revision: string;
  readonly contentHash: string;
}

/**
 * Preamble guard for `stored()`.
 * - Declarative `{ check }`: wrapped in the dialect assertion sentinel; supports `retryOnStale`.
 * - Raw `{ sql }`: verbatim SQL; never supports `retryOnStale` (enforced at both compile time and runtime).
 */
export type StoredGuard =
  | {
      readonly check: string;
      readonly params?: readonly unknown[];
      readonly message?: string;
      readonly tag?: string;
      readonly retryOnStale?: boolean;
      readonly sql?: undefined;
      readonly isFailure?: undefined;
    }
  | {
      readonly sql: string;
      readonly params?: readonly unknown[];
      readonly message?: string;
      readonly tag?: string;
      readonly isFailure?: (error: unknown) => boolean;
      readonly check?: undefined;
      readonly retryOnStale?: never;
    };

export type StoredGuardInput =
  | StoredGuard
  | readonly StoredGuard[]
  | (() => StoredGuard | readonly StoredGuard[] | undefined);

export interface StoredStaleInfo {
  readonly hashes: readonly string[];
  readonly error: ProgramError;
}

export interface StoredOptions<TMeta = unknown> {
  /** Logical scope isolating rows, LRU cache partition, and HKDF encryption key (default `""`). */
  readonly scope?: string;
  /** Explicit database identity shared across publishers and runners sharing one `ProgramCache`. */
  readonly database?: string;
  /** Secret key enabling native Web Crypto HKDF-SHA-256 + AES-256-GCM encryption with AAD binding. */
  readonly secret?: string | Uint8Array;
  /** In-memory LRU + singleflight cache (default: per-runner 8 MiB LRU; pass shared `programCache()` or `false`). */
  readonly cache?: ProgramCache | false;
  /** Optional pinned revision verified by `verifyActive` and used as default revision on writes. */
  readonly revision?: string;
  /** Prepend an automatic step-0 `(hash, content_hash)` guard checking plans are still active (default `false`). */
  readonly verifyActive?: boolean;
  /** Optional preamble guard(s) run at the start of every `exec` / `many` batch. */
  readonly guard?: StoredGuardInput;
  /** Optional lazy compiler invoked on DB misses; returned plans are safely persisted via `INSERT ... DO NOTHING`. */
  readonly onMiss?: (
    hashes: readonly string[]
  ) => Promise<MissingPlansMap<TMeta>> | MissingPlansMap<TMeta>;
  /** Optional notification hook invoked before a single automatic stale retry. */
  readonly onStale?: (info: StoredStaleInfo) => void | Promise<void>;
  /** Custom physical table name (default `"_viborm_programs"`). */
  readonly table?: string;
  /** Optional database schema / namespace (e.g. PostgreSQL schema name). */
  readonly schema?: string;
  /** SQL dialect; auto-detected for built-in `*Send` helpers, required for custom `Send` functions. */
  readonly dialect?: WireDialect;
}

export interface StoredCallOptions {
  /** Additional preamble guard(s) for this call. */
  readonly guard?: StoredGuard | readonly StoredGuard[];
  /** Override `verifyActive` for this call. */
  readonly verifyActive?: boolean;
}

export interface StoredSaveOptions<TMeta = unknown> {
  readonly revision?: string;
  readonly meta?: TMeta;
}

export type StoredManyEntry<
  TPrograms extends Readonly<Record<string, ProgramOrPlan>>,
  TMeta,
> = {
  readonly [K in keyof TPrograms & string]:
    | readonly [hash: K, ...args: PlanArguments<PlanOf<TPrograms[K]>>]
    | readonly [
        hash: K,
        build: (meta: TMeta | undefined) => PlanArguments<PlanOf<TPrograms[K]>>,
      ];
}[keyof TPrograms & string];

export type StoredManyResults<
  TPrograms extends Readonly<Record<string, ProgramOrPlan>>,
  TEntries extends readonly unknown[],
> = {
  [I in keyof TEntries]: TEntries[I] extends readonly [
    infer K extends keyof TPrograms & string,
    ...unknown[],
  ]
    ? PlanResult<PlanOf<TPrograms[K]>>
    : unknown;
};

/** Direct store write/read management operations shared by `stored()` and `store(client)`. */
export interface StoreManagement<TMeta = unknown> {
  ensureTable(): Promise<void>;
  save(
    hash: string,
    programOrPlan: ProgramOrPlan,
    options?: StoredSaveOptions<TMeta>
  ): Promise<{ readonly hash: string; readonly contentHash: string }>;
  saveMany(
    entries:
      | readonly StoredSaveEntry<TMeta>[]
      | Readonly<Record<string, ProgramOrPlan | StoredSaveInput<TMeta>>>,
    options?: { readonly revision?: string }
  ): Promise<
    readonly { readonly hash: string; readonly contentHash: string }[]
  >;
  sync(
    revision: string,
    entries:
      | readonly StoredSaveEntry<TMeta>[]
      | Readonly<Record<string, ProgramOrPlan | StoredSaveInput<TMeta>>>
  ): Promise<
    readonly { readonly hash: string; readonly contentHash: string }[]
  >;
  pruneExcept(revision: string): Promise<number | undefined>;
  delete(hashes: string | readonly string[]): Promise<number | undefined>;
  clear(): Promise<number | undefined>;
  list(revision?: string): Promise<readonly StoredListItem[]>;
}

export interface StoredRunner<
  TPrograms extends Readonly<Record<string, ProgramOrPlan>> = Record<
    string,
    ProgramOrPlan
  >,
  TMeta = unknown,
> extends StoreManagement<TMeta> {
  exec<K extends keyof TPrograms & string>(
    hash: K,
    ...args: PlanArguments<PlanOf<TPrograms[K]>>
  ): Promise<PlanResult<PlanOf<TPrograms[K]>>>;
  exec<K extends keyof TPrograms & string>(
    hash: K,
    build: (meta: TMeta | undefined) => PlanArguments<PlanOf<TPrograms[K]>>
  ): Promise<PlanResult<PlanOf<TPrograms[K]>>>;
  many<const TEntries extends readonly StoredManyEntry<TPrograms, TMeta>[]>(
    entries: TEntries,
    options?: StoredCallOptions
  ): Promise<StoredManyResults<TPrograms, TEntries>>;
  resolve(hash: string): Promise<ResolvedStoredPlan<TMeta> | undefined>;
  resolveMany(
    hashes: readonly string[]
  ): Promise<ReadonlyMap<string, ResolvedStoredPlan<TMeta>>>;
  evict(hashes?: string | readonly string[]): void;
}

const loaderIds = new WeakMap<object, number>();
let nextLoaderId = 1;

function loaderIdFor(fn: unknown): number {
  if (typeof fn !== "function") return 0;
  let id = loaderIds.get(fn);
  if (id === undefined) {
    id = nextLoaderId++;
    loaderIds.set(fn, id);
  }
  return id;
}

const isProgramLike = (value: unknown): value is { readonly plan: unknown } =>
  (typeof value === "object" || typeof value === "function") &&
  value !== null &&
  "plan" in value;

function unwrapPlanSource(input: ProgramOrPlan): {
  readonly raw: PlanBody | CompiledPlan;
  readonly schemaHash: string | null;
  readonly rulesHash: string | null;
} {
  const candidate =
    isProgramLike(input) && isRecord(input.plan) ? input.plan : input;
  if (!isRecord(candidate))
    throw new ProgramError(
      "INVALID_INPUT",
      "Expected a compiled plan or Program handle."
    );
  const compiled = candidate as Partial<CompiledPlan>;
  return {
    raw: compiled as PlanBody | CompiledPlan,
    schemaHash:
      typeof compiled.schemaHash === "string" ? compiled.schemaHash : null,
    rulesHash:
      typeof compiled.rulesHash === "string" ? compiled.rulesHash : null,
  };
}

function isSaveInputObject<TMeta>(
  value: ProgramOrPlan | StoredSaveInput<TMeta>
): value is StoredSaveInput<TMeta> {
  return isRecord(value) && "plan" in value;
}

function normalizeSaveEntries<TMeta>(
  entries:
    | readonly StoredSaveEntry<TMeta>[]
    | Readonly<Record<string, ProgramOrPlan | StoredSaveInput<TMeta>>>,
  defaultRevision: string
): readonly {
  readonly hash: string;
  readonly programOrPlan: ProgramOrPlan;
  readonly revision: string;
  readonly meta: TMeta | undefined;
}[] {
  const out: {
    readonly hash: string;
    readonly programOrPlan: ProgramOrPlan;
    readonly revision: string;
    readonly meta: TMeta | undefined;
  }[] = [];
  const seen = new Set<string>();
  const push = (
    hash: unknown,
    programOrPlan: ProgramOrPlan,
    explicitRevision?: unknown,
    explicitMeta?: TMeta
  ) => {
    const validHash = validateStoreKey(hash, "hash", MAX_HASH_BYTES, false);
    if (seen.has(validHash))
      throw new ProgramError(
        "INVALID_INPUT",
        `Duplicate program hash '${validHash}' in store write.`
      );
    seen.add(validHash);
    const rev = validateStoreKey(
      explicitRevision ?? defaultRevision,
      "revision",
      MAX_REVISION_BYTES,
      true
    );
    out.push({
      hash: validHash,
      programOrPlan,
      revision: rev,
      meta: explicitMeta,
    });
  };
  if (Array.isArray(entries)) {
    for (const entry of entries) {
      if (!isRecord(entry))
        throw new ProgramError(
          "INVALID_INPUT",
          "Each store entry must be an object with { hash, plan }."
        );
      push(
        entry.hash,
        entry.plan as ProgramOrPlan,
        entry.revision,
        entry.meta as TMeta | undefined
      );
    }
  } else if (isRecord(entries)) {
    for (const [hash, item] of Object.entries(entries)) {
      if (item === undefined) continue;
      if (isSaveInputObject(item))
        push(hash, item.plan, item.revision, item.meta);
      else push(hash, item);
    }
  } else {
    throw new ProgramError(
      "INVALID_INPUT",
      "Expected an array or record map of program entries."
    );
  }
  return out;
}

function sumRowCounts(results: readonly SendResult[]): number | undefined {
  let total = 0;
  let seen = false;
  for (const res of results) {
    if (typeof res.rowCount === "number") {
      total += res.rowCount;
      seen = true;
    }
  }
  return seen ? total : undefined;
}

interface NormalizedStoredGuard {
  readonly guard: BatchGuard;
  readonly retryOnStale: boolean;
}

function normalizeStoredGuards(
  given: StoredGuard | readonly StoredGuard[] | undefined
): readonly NormalizedStoredGuard[] {
  if (given === undefined) return [];
  const list = Array.isArray(given) ? given : [given];
  return mapOwn(list, (item, index) => {
    const guard = normalizeBatchGuard(item, index);
    const hasSql = "sql" in guard && guard.sql !== undefined;
    const retryOnStale = Object.hasOwn(item, "retryOnStale")
      ? (item as Record<string, unknown>).retryOnStale
      : undefined;
    if (retryOnStale !== undefined) {
      if (hasSql)
        throw new ProgramError(
          "INVALID_INPUT",
          `guard[${index}]: raw { sql } guards do not support retryOnStale; use a declarative { check } guard instead.`
        );
      if (typeof retryOnStale !== "boolean")
        throw new ProgramError(
          "INVALID_INPUT",
          `guard[${index}].retryOnStale expects a boolean.`
        );
    }
    return { guard, retryOnStale: retryOnStale === true };
  });
}

function freezeMeta<TMeta>(
  meta: TMeta | undefined,
  fromJson: boolean
): TMeta | undefined {
  if (meta === undefined) return undefined;
  return deepFreezeClone(
    fromJson ? meta : (JSON.parse(canonicalJson(meta)) as TMeta)
  );
}

/**
 * Creates a streamlined, database-backed program runner & store handle.
 * Works directly over any VibORM `*Send` (`pgSend`, `neonHttpSend`, `sqliteSend`,
 * `d1Send`, `mysqlSend`) or custom atomic `Send` (with `dialect`).
 */
export function stored<
  TPrograms extends Readonly<Record<string, ProgramOrPlan>> = Record<
    string,
    ProgramOrPlan
  >,
  TMeta = unknown,
>(
  send: Send,
  options: StoredOptions<TMeta> = {}
): StoredRunner<TPrograms, TMeta> {
  if (typeof send !== "function")
    throw new ProgramError(
      "INVALID_INPUT",
      "stored() requires a send function."
    );

  const senderInfo = sendTargetOf(send);
  const dialect = options.dialect ?? senderInfo?.dialect;
  if (!dialect)
    throw new ProgramError(
      "INVALID_INPUT",
      "Cannot infer SQL dialect from custom send; pass options.dialect ('postgresql' | 'sqlite' | 'mysql')."
    );
  if (senderInfo && options.dialect && options.dialect !== senderInfo.dialect)
    throw new ProgramError(
      "INVALID_INPUT",
      `options.dialect '${options.dialect}' disagrees with sender dialect '${senderInfo.dialect}'.`
    );

  const expectedTarget: ProgramTarget | undefined = senderInfo?.target;
  const boundStore = senderInfo?.store;
  const table = validateIdentifier(
    options.table ?? boundStore?.table ?? PROGRAM_STORE_TABLE,
    "options.table"
  );
  const schema =
    options.schema !== undefined
      ? validateIdentifier(options.schema, "options.schema")
      : boundStore?.schema;
  const scope = validateStoreKey(
    options.scope ?? boundStore?.scope ?? "",
    "options.scope",
    MAX_SCOPE_BYTES,
    true
  );
  const database =
    options.database !== undefined
      ? validateStoreKey(
          options.database,
          "options.database",
          MAX_SCOPE_BYTES,
          false
        )
      : boundStore?.database;
  const defaultRevision =
    options.revision !== undefined
      ? validateStoreKey(
          options.revision,
          "options.revision",
          MAX_REVISION_BYTES,
          true
        )
      : undefined;

  const secretBytes =
    options.secret !== undefined ? copySecretBytes(options.secret) : undefined;
  let materialPromise: Promise<SecretMaterial> | undefined;
  const getMaterial = (): Promise<SecretMaterial | undefined> => {
    if (!secretBytes) return Promise.resolve(undefined);
    materialPromise ??= deriveSecretMaterial(secretBytes, scope);
    return materialPromise;
  };

  const cache: ProgramCache | undefined =
    options.cache === false ? undefined : (options.cache ?? programCache());
  const isolation = isolationKeyFor(send, database);
  const loaderId = loaderIdFor(options.onMiss);
  const qtable = qualifyTable(dialect, table, schema);
  const ddl = ddlQueries(dialect, table, schema);
  // SQLite resolves an unqualified table to `main` (unless shadowed by `temp`) and compares
  // schema/table names case-insensitively: normalize for eviction space while keeping exact
  // `table`/`schema` in `view` so read hits never merge across a shadowing `temp` table.
  const spaceTable = dialect === "sqlite" ? table.toLowerCase() : table;
  const spaceSchema =
    dialect === "sqlite"
      ? schema === undefined || schema.toLowerCase() === "main"
        ? ""
        : schema.toLowerCase()
      : (schema ?? "");
  const storeSpace = JSON.stringify([
    isolation,
    dialect,
    spaceTable,
    spaceSchema,
    scope,
  ]);

  let cachedView: string | undefined;
  const getView = async (): Promise<string> => {
    if (cachedView !== undefined) return cachedView;
    const mat = await getMaterial();
    const keyId = mat ? mat.keyId : "plain";
    cachedView = JSON.stringify([
      expectedTarget ?? dialect,
      table,
      schema ?? "",
      defaultRevision ?? "",
      keyId,
    ]);
    return cachedView;
  };

  const evictCache = (hashes?: readonly string[]): void => {
    if (!cache) return;
    cacheEvict(cache, storeSpace, hashes);
  };

  let bootstrapped = false;
  let bootstrapPromise: Promise<void> | undefined;

  const ensureTable = async (): Promise<void> => {
    if (bootstrapped) return;
    if (!bootstrapPromise) {
      bootstrapPromise = (async () => {
        await send(ddl);
        bootstrapped = true;
      })().finally(() => {
        bootstrapPromise = undefined;
      });
    }
    await bootstrapPromise;
  };

  const isMissingTable = async (error: unknown): Promise<boolean> => {
    if (isMissingStoreTable(error, dialect, table, schema)) return true;
    return (
      (await boundStore?.probeMissingTable?.(error, table, schema)) ?? false
    );
  };

  const executeWrite = async (
    queries: readonly SendQuery[]
  ): Promise<readonly SendResult[]> => {
    const runWithBootstrap = async (): Promise<readonly SendResult[]> => {
      if (dialect === "mysql") {
        await ensureTable();
        return send(queries);
      }
      const all = [...ddl, ...queries];
      const results = await send(all);
      bootstrapped = true;
      return results.slice(ddl.length);
    };

    if (!bootstrapped) return runWithBootstrap();
    try {
      return await send(queries);
    } catch (error) {
      if (await isMissingTable(error)) {
        bootstrapped = false;
        return runWithBootstrap();
      }
      throw error;
    }
  };

  const withMissingTableFallback = async <T>(
    action: () => Promise<T>,
    fallback: () => T | Promise<T>
  ): Promise<T> => {
    try {
      return await action();
    } catch (error) {
      if (await isMissingTable(error)) {
        bootstrapped = false;
        return fallback();
      }
      throw error;
    }
  };

  const encodeEntry = async (
    hash: string,
    programOrPlan: ProgramOrPlan,
    revision: string,
    meta: TMeta | undefined,
    material: SecretMaterial | undefined,
    now: number
  ): Promise<{
    readonly row: StoreRowInput;
    readonly body: PlanBody;
    readonly frozenMeta: TMeta | undefined;
  }> => {
    const { raw, schemaHash, rulesHash } = unwrapPlanSource(programOrPlan);
    const body = validatePlanBody(stripPlan(raw), {
      hash,
      expectedDialect: dialect,
      expectedTarget,
    });
    const frozenMeta = freezeMeta(meta, false);
    const { payload, contentHash } = await encodeStoredPayload(
      body,
      frozenMeta,
      {
        scope,
        hash,
        revision,
        material,
      }
    );
    return {
      row: {
        scope,
        hash,
        revision,
        contentHash,
        schemaHash,
        rulesHash,
        payload,
        updatedAt: now,
      },
      body,
      frozenMeta,
    };
  };

  const prepareRows = async (
    entries: readonly {
      readonly hash: string;
      readonly programOrPlan: ProgramOrPlan;
      readonly revision: string;
      readonly meta: TMeta | undefined;
    }[]
  ): Promise<{
    readonly rows: StoreRowInput[];
    readonly summaries: {
      readonly hash: string;
      readonly contentHash: string;
    }[];
  }> => {
    const material = await getMaterial();
    const now = Date.now();
    const rows: StoreRowInput[] = [];
    const summaries: { readonly hash: string; readonly contentHash: string }[] =
      [];
    for (const entry of entries) {
      const { row } = await encodeEntry(
        entry.hash,
        entry.programOrPlan,
        entry.revision,
        entry.meta,
        material,
        now
      );
      rows.push(row);
      summaries.push({ hash: row.hash, contentHash: row.contentHash });
    }
    return { rows, summaries };
  };

  const decodeRowsInto = async (
    results: readonly SendResult[],
    target: Map<string, CachedPlanEntry<TMeta>>,
    material: SecretMaterial | undefined
  ): Promise<void> => {
    for (const res of results) {
      for (const row of res.rows) {
        const hash = decodeStoreText(row.hash);
        const rawPayload = decodeStoreText(row.payload);
        const revision = decodeStoreText(row.revision);
        const contentHash = decodeStoreText(row.content_hash);
        const { plan: rawPlan, meta } = await decodeStoredPayload(rawPayload, {
          scope,
          hash,
          revision,
          contentHash,
          material,
        });
        const plan = validatePlanBody(rawPlan, {
          hash,
          expectedDialect: dialect,
          expectedTarget,
        });
        target.set(hash, {
          hash,
          plan,
          meta: freezeMeta(meta as TMeta | undefined, true),
          revision,
          contentHash,
          bytes: estimateEntryBytes(rawPayload, hash),
        });
      }
    }
  };

  const loadFromDb = async (
    hashes: readonly string[],
    allowOnMiss: boolean
  ): Promise<Map<string, CachedPlanEntry<TMeta>>> => {
    const unique = [...new Set(hashes)];
    const material = await getMaterial();
    const found = new Map<string, CachedPlanEntry<TMeta>>();
    const results = await withMissingTableFallback(
      () => send(getManyQueries(dialect, qtable, scope, unique)),
      () => [] as readonly SendResult[]
    );
    await decodeRowsInto(results, found, material);

    const stillMissing = unique.filter((h) => !found.has(h));
    if (stillMissing.length > 0 && allowOnMiss && options.onMiss) {
      const produced = await options.onMiss(stillMissing);
      if (isRecord(produced)) {
        const toPersist: StoreRowInput[] = [];
        const staged = new Map<string, CachedPlanEntry<TMeta>>();
        const now = Date.now();
        for (const hash of stillMissing) {
          const entry = produced[hash];
          if (entry === undefined) continue;
          const isObj = isSaveInputObject(entry);
          const rev = validateStoreKey(
            (isObj ? entry.revision : undefined) ?? defaultRevision ?? "",
            "revision",
            MAX_REVISION_BYTES,
            true
          );
          const { row, body, frozenMeta } = await encodeEntry(
            hash,
            isObj ? entry.plan : entry,
            rev,
            isObj ? entry.meta : undefined,
            material,
            now
          );
          toPersist.push(row);
          staged.set(hash, {
            hash,
            plan: body,
            meta: frozenMeta,
            revision: rev,
            contentHash: row.contentHash,
            bytes: estimateEntryBytes(
              canonicalEnvelopeString(body, frozenMeta),
              hash
            ),
          });
        }
        if (toPersist.length > 0) {
          const writeResults = await executeWrite(
            upsertManyQueries(dialect, qtable, toPersist, "insertOnly")
          );
          if (sumRowCounts(writeResults) === toPersist.length) {
            for (const [h, item] of staged) found.set(h, item);
          } else {
            const reRead = await send(
              getManyQueries(dialect, qtable, scope, [...staged.keys()])
            );
            await decodeRowsInto(reRead, found, material);
          }
        }
      }
    }

    return found;
  };

  const resolveEntries = async (
    hashes: readonly string[],
    bypassCache = false
  ): Promise<Map<string, CachedPlanEntry<TMeta>>> => {
    const valid = hashes.map((h) =>
      validateStoreKey(h, "hash", MAX_HASH_BYTES, false)
    );
    if (valid.length === 0) return new Map();
    if (!cache || bypassCache) {
      const startGen = cache ? cachePartitionGen(cache, storeSpace) : 0;
      const loaded = await loadFromDb(valid, !bypassCache);
      if (cache) {
        const view = await getView();
        for (const entry of loaded.values())
          cacheSet(cache, storeSpace, view, entry, startGen);
      }
      return loaded;
    }
    const view = await getView();
    return cacheResolveMany<TMeta>(
      cache,
      storeSpace,
      view,
      loaderId,
      valid,
      (miss) => loadFromDb(miss, true)
    );
  };

  const toPublicResolved = (
    entry: CachedPlanEntry<TMeta>
  ): ResolvedStoredPlan<TMeta> => ({
    hash: entry.hash,
    plan: entry.plan,
    meta: entry.meta,
    revision: entry.revision,
    contentHash: entry.contentHash,
  });

  const executeMany = async (
    rawEntries: readonly (readonly [string, ...unknown[]])[],
    callOptions?: StoredCallOptions
  ): Promise<unknown[]> => {
    if (rawEntries.length === 0) return [];
    const hashes = rawEntries.map((entry, idx) => {
      if (!Array.isArray(entry) || entry.length < 1)
        throw new ProgramError(
          "INVALID_INPUT",
          `many() entry[${idx}] must be a tuple [hash, ...args].`
        );
      return validateStoreKey(entry[0], `entries[${idx}][0]`, MAX_HASH_BYTES);
    });
    const uniqueHashes = [...new Set(hashes)];
    const effectiveVerifyActive =
      callOptions?.verifyActive ?? options.verifyActive ?? false;

    let overrideResolved: Map<string, CachedPlanEntry<TMeta>> | undefined;
    for (let attempt = 0; ; attempt++) {
      const resolvedMap =
        overrideResolved ?? (await resolveEntries(uniqueHashes, attempt > 0));
      overrideResolved = undefined;
      const resolvedList = hashes.map((hash) => {
        const found = resolvedMap.get(hash);
        if (!found)
          throw new ProgramError(
            "PLAN_NOT_FOUND",
            `Stored program '${hash}' not found.`,
            { path: hash }
          );
        return found;
      });

      const builtEntries: AnyPlanEntry[] = rawEntries.map((rawEntry, index) => {
        const resolved = resolvedList[index]!;
        if (rawEntry.length === 2 && typeof rawEntry[1] === "function") {
          const builtArgs = (
            rawEntry[1] as (meta: TMeta | undefined) => readonly unknown[]
          )(resolved.meta);
          if (!Array.isArray(builtArgs))
            throw new ProgramError(
              "INVALID_INPUT",
              `many() entry[${index}] lazy callback must return an argument tuple.`
            );
          return [resolved.plan, ...builtArgs] as AnyPlanEntry;
        }
        return [resolved.plan, ...rawEntry.slice(1)] as AnyPlanEntry;
      });

      const runnerGuards = normalizeStoredGuards(
        typeof options.guard === "function" ? options.guard() : options.guard
      );
      const callGuards = normalizeStoredGuards(callOptions?.guard);
      const allBatchGuards: BatchGuard[] = [];
      const retryableGuards = new Set<BatchGuard>();

      // Prepend internal freshness checks before caller guards so staleness is detected first.
      if (effectiveVerifyActive) {
        const activeChecks = uniqueHashes.map((hash) => {
          const entry = resolvedMap.get(hash)!;
          return { hash: entry.hash, contentHash: entry.contentHash };
        });
        const activeGuards = verifyActiveGuards(
          dialect,
          qtable,
          scope,
          activeChecks,
          defaultRevision
        );
        for (const ag of activeGuards) {
          allBatchGuards.push(ag);
          retryableGuards.add(ag);
        }
      }

      for (const { guard, retryOnStale } of [...runnerGuards, ...callGuards]) {
        allBatchGuards.push(guard);
        if (retryOnStale) retryableGuards.add(guard);
      }

      const dispatchToken = {};
      try {
        return await runManyWithProof(
          send,
          builtEntries,
          allBatchGuards.length > 0 ? { guard: allBatchGuards } : undefined,
          dispatchToken
        );
      } catch (error) {
        if (
          attempt === 0 &&
          effectiveVerifyActive &&
          cache !== undefined &&
          error instanceof ProgramError &&
          error.code === "INVALID_INPUT"
        ) {
          const beforeGen = cachePartitionGen(cache, storeSpace);
          const fresh = await loadFromDb(uniqueHashes, false);
          const changed = uniqueHashes.some((hash) => {
            const prev = resolvedMap.get(hash)!;
            const next = fresh.get(hash);
            return (
              next === undefined ||
              next.contentHash !== prev.contentHash ||
              next.revision !== prev.revision
            );
          });
          if (changed) {
            if (cachePartitionGen(cache, storeSpace) === beforeGen) {
              const gen = cacheEvict(cache, storeSpace, uniqueHashes);
              const view = await getView();
              for (const entry of fresh.values())
                cacheSet(cache, storeSpace, view, entry, gen);
              overrideResolved = fresh;
            }
            await options.onStale?.({ hashes: uniqueHashes, error });
            continue;
          }
        }
        const proof =
          error instanceof ProgramError ? guardProofOf(error) : undefined;
        const canRetryGuard =
          proof !== undefined &&
          proof.dispatch === dispatchToken &&
          retryableGuards.has(proof.guard);
        const batchWrites = resolvedList.some(({ plan }) =>
          isPlanWriteBearing(plan)
        );
        const safeToRetry = !batchWrites || senderInfo !== undefined;

        if (attempt === 0 && canRetryGuard && safeToRetry) {
          evictCache(uniqueHashes);
          await options.onStale?.({
            hashes: uniqueHashes,
            error: error as ProgramError,
          });
          continue;
        }
        throw error;
      }
    }
  };

  const runner: StoredRunner<TPrograms, TMeta> = {
    ensureTable,

    async save(hash, programOrPlan, saveOpts) {
      const [summary] = await runner.saveMany([
        {
          hash,
          plan: programOrPlan,
          revision: saveOpts?.revision,
          meta: saveOpts?.meta,
        },
      ]);
      return summary!;
    },

    async saveMany(entries, saveOpts) {
      const rev = saveOpts?.revision ?? defaultRevision ?? "";
      const normalized = normalizeSaveEntries<TMeta>(entries, rev);
      if (normalized.length === 0) return [];
      const { rows, summaries } = await prepareRows(normalized);
      await executeWrite(upsertManyQueries(dialect, qtable, rows, "replace"));
      evictCache(summaries.map((s) => s.hash));
      return summaries;
    },

    async sync(revision, entries) {
      const validRev = validateStoreKey(
        revision,
        "revision",
        MAX_REVISION_BYTES,
        false
      );
      const normalized = normalizeSaveEntries<TMeta>(entries, validRev).map(
        (entry) => ({ ...entry, revision: validRev })
      );
      const { rows, summaries } = await prepareRows(normalized);
      await executeWrite(
        syncQueries(dialect, table, schema, qtable, scope, rows)
      );
      evictCache();
      return summaries;
    },

    async pruneExcept(revision) {
      const validRev = validateStoreKey(
        revision,
        "revision",
        MAX_REVISION_BYTES,
        false
      );
      return withMissingTableFallback(
        async () => {
          const res = await send([
            pruneExceptQuery(dialect, qtable, scope, validRev),
          ]);
          evictCache();
          return sumRowCounts(res);
        },
        () => {
          evictCache();
          return 0;
        }
      );
    },

    async delete(hashes) {
      const list = Array.isArray(hashes) ? hashes : [hashes];
      const valid = [
        ...new Set(
          list.map((h) => validateStoreKey(h, "hash", MAX_HASH_BYTES, false))
        ),
      ];
      if (valid.length === 0) return 0;
      return withMissingTableFallback(
        async () => {
          const res = await send(
            deleteHashesQueries(dialect, qtable, scope, valid)
          );
          evictCache(valid);
          return sumRowCounts(res);
        },
        () => {
          evictCache(valid);
          return 0;
        }
      );
    },

    async clear() {
      return withMissingTableFallback(
        async () => {
          const res = await send([clearScopeQuery(dialect, qtable, scope)]);
          evictCache();
          return sumRowCounts(res);
        },
        () => {
          evictCache();
          return 0;
        }
      );
    },

    async list(revision) {
      const validRev =
        revision !== undefined
          ? validateStoreKey(revision, "revision", MAX_REVISION_BYTES, true)
          : undefined;
      return withMissingTableFallback(
        async () => {
          const [res] = await send([
            listQuery(dialect, qtable, scope, validRev),
          ]);
          return res!.rows.map((row) => ({
            hash: decodeStoreText(row.hash),
            revision: decodeStoreText(row.revision),
            contentHash: decodeStoreText(row.content_hash),
            schemaHash: decodeNullableText(row.schema_hash),
            rulesHash: decodeNullableText(row.rules_hash),
            updatedAt: decodeUpdatedAt(row.updated_at),
          }));
        },
        () => []
      );
    },

    async resolve(hash) {
      const valid = validateStoreKey(hash, "hash", MAX_HASH_BYTES, false);
      const map = await resolveEntries([valid]);
      const found = map.get(valid);
      return found ? toPublicResolved(found) : undefined;
    },

    async resolveMany(hashes) {
      const map = await resolveEntries(hashes);
      const out = new Map<string, ResolvedStoredPlan<TMeta>>();
      for (const [hash, entry] of map) out.set(hash, toPublicResolved(entry));
      return out;
    },

    evict(hashes) {
      if (!cache) return;
      const list =
        hashes === undefined
          ? undefined
          : Array.isArray(hashes)
            ? hashes
            : [hashes];
      evictCache(list);
    },

    async exec(hash, ...args) {
      const [result] = await executeMany([[hash, ...args]]);
      return result as never;
    },

    async many(entries, callOptions) {
      return (await executeMany(
        entries as readonly (readonly [string, ...unknown[]])[],
        callOptions
      )) as never;
    },
  };

  return runner;
}

export { PROGRAM_STORE_TABLE } from "./store-sql";
