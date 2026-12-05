import type { Sql } from "@sql";
import type { BatchReferenceSqlAdapter } from "./adapter-core-types";
import type { QueryParts } from "./adapter-query-parts";
import type { ConstraintIdentities } from "./constraint-identity";
import type { DatabaseAdapter, EngineFacts } from "./database-adapter";

export type { QueryParts } from "./adapter-query-parts";

const ADAPTER_INTERNALS: unique symbol = Symbol("viborm.adapterInternals");

interface AdapterInternals {
  readonly select: (parts: QueryParts) => Sql;
  readonly batchRefs: BatchReferenceSqlAdapter;
  readonly constraints: ConstraintIdentities;
  /**
   * A persistent table named so that no name a statement's own text defines
   * (a caller's CTE) can stand for it; absent where the adapter cannot (an
   * unbound MySQL adapter).
   */
  readonly pinnedTable?: (tableName: string, alias?: string) => Sql;
  /**
   * Canonical unmutated adapter equivalent to this one for query-view caching,
   * or `undefined` when this adapter has been customized or mutated.
   */
  readonly sharedAdapter?: () => DatabaseAdapter | undefined;
}

interface AdapterWithInternals extends DatabaseAdapter {
  readonly [ADAPTER_INTERNALS]: AdapterInternals;
}

function hasAdapterInternals(
  adapter: DatabaseAdapter
): adapter is AdapterWithInternals {
  return ADAPTER_INTERNALS in adapter;
}

/** Install the one query-engine-only dialect seam on a concrete adapter. */
export function installAdapterInternals(
  adapter: DatabaseAdapter,
  internals: AdapterInternals
): void {
  Object.defineProperty(adapter, ADAPTER_INTERNALS, {
    configurable: false,
    enumerable: false,
    value: Object.freeze(internals),
    writable: false,
  });
}

/** Read the internal seam installed by a stock dialect adapter. */
export function getAdapterInternals(
  adapter: DatabaseAdapter
): AdapterInternals {
  if (!hasAdapterInternals(adapter)) {
    throw new TypeError("Adapter must extend VibORM dialect adapter.");
  }
  return adapter[ADAPTER_INTERNALS];
}

/** How this database names a key's refusal, where it names one at all. */
export function adapterConstraints(
  adapter: EngineFacts
): ConstraintIdentities | undefined {
  return ADAPTER_INTERNALS in adapter
    ? (adapter as AdapterWithInternals)[ADAPTER_INTERNALS].constraints
    : undefined;
}

/** Assemble one query-engine SELECT without exposing its parts publicly. */
export function assembleAdapterSelect(
  adapter: DatabaseAdapter,
  parts: QueryParts
): Sql {
  return getAdapterInternals(adapter).select(parts);
}

/** {@link AdapterInternals.pinnedTable}, where the adapter installs one. */
export function adapterPinnedTable(
  adapter: EngineFacts
): ((tableName: string, alias?: string) => Sql) | undefined {
  return ADAPTER_INTERNALS in adapter
    ? (adapter as AdapterWithInternals)[ADAPTER_INTERNALS].pinnedTable
    : undefined;
}

/**
 * Canonical unmutated adapter equivalent to `adapter` for `sharedQueries`
 * caching, or `adapter` itself when customized or mutated.
 */
export function sharedAdapterFor(adapter: EngineFacts): EngineFacts {
  return ADAPTER_INTERNALS in adapter
    ? ((adapter as AdapterWithInternals)[ADAPTER_INTERNALS].sharedAdapter?.() ??
        adapter)
    : adapter;
}
