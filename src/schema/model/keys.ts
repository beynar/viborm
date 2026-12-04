/**
 * The ordered model-key catalog — the one owner of how a row can be addressed.
 *
 * A model's key facts have exactly three shapes, and this module stores each
 * once, grouped and ordered, in TS-field-name space:
 *
 * - `rowKey` — the complete primary key in constraint order (the array given to
 *   `.id([...])`, or the one `.id()` scalar). Optional: a model may declare no
 *   primary key.
 * - `addressableKeys` — the exact keys a public unique selector can name. A key
 *   with a `name` is a grouped constraint whose selector is that name and whose
 *   value is an object of members (`where: { region_slug: { region, slug } }`);
 *   a key without one is a bare scalar selector (`where: { email }`). That
 *   spelling difference is a real addressing fact — `.id(["a"])` and a scalar
 *   `.id()` on `a` accept different selectors — so it is stored, not inferred.
 * - `referenceableKeys` — every complete ordered key a foreign key may target:
 *   the addressable keys above plus total unique indexes. This is deliberately
 *   wider than the public selector grammar and is the one physical-key catalog
 *   consumed by schema validation and relation topology.
 * - `uniqueOverlapFields` — the conservative flattened view, used only to ask
 *   whether two selectors MAY overlap. Never a substitute for a grouped key.
 *
 * Public addressability and physical referenceability remain distinct views:
 * a foreign key may target a total unique INDEX no selector can address.
 *
 * A second deliberate survivor: the validation whereUnique factories
 * (`validation/model/core/filter.ts` / `where.ts`) keep reading the constraint
 * slots directly, because they need the member `VibSchema` VALUES to build the
 * parser and its inferred type — something a field-name catalog structurally
 * cannot supply. That is the preserved type/runtime-projection distinction,
 * not a missed migration.
 *
 * The catalog's arrays are cached for the model's lifetime and handed out
 * uncopied; every consumer treats them as the `readonly` types say. A consumer
 * that needs to mutate must copy first, as `getPrimaryKeyFields` does.
 *
 * Field-name space only: hydration binds column names after model construction,
 * so caching resolved columns here would freeze pre-hydration names. Every
 * column resolution is a downstream projection through `getColumnName`.
 */

import { mapGet, stateOf } from "../record";
import { isTotalIndex, type Model } from "./model";

export interface OrderedModelKey {
  readonly kind: "primary" | "unique" | "compoundUnique";
  readonly name?: string;
  readonly fields: readonly string[];
}

export interface ModelKeyCatalog {
  readonly rowKey?: OrderedModelKey;
  readonly addressableKeys: readonly OrderedModelKey[];
  readonly referenceableKeys: readonly (readonly string[])[];
  readonly uniqueOverlapFields: readonly string[];
}

const catalogCache = new WeakMap<object, ModelKeyCatalog>();

export function getModelKeyCatalog(model: Model<any>): ModelKeyCatalog {
  return mapGet(catalogCache, model, () => buildModelKeyCatalog(model));
}

export function findAddressableKey(
  model: Model<any>,
  selectorKey: string
): OrderedModelKey | undefined {
  for (const key of getModelKeyCatalog(model).addressableKeys) {
    if ((key.name ?? key.fields[0]) === selectorKey) return key;
  }
  return;
}

const LOGICAL_FILTER_NAMES = ["AND", "OR", "NOT"] as const;

export function getAmbiguousPublicSelectorNames(
  model: Model<any>
): readonly string[] {
  const state = stateOf(model);
  const occupied = new Set<string>([
    ...Object.keys(state.shape),
    ...LOGICAL_FILTER_NAMES,
  ]);
  const ambiguous = new Set<string>();
  const compoundNames = [
    ...Object.keys(state.compoundId ?? {}),
    ...Object.keys(state.compoundUniques ?? {}),
  ];
  for (const name of compoundNames) {
    if (occupied.has(name)) ambiguous.add(name);
    occupied.add(name);
  }
  return [...ambiguous];
}

export function findReferenceableKey(
  model: Model<any>,
  fields: readonly string[]
): readonly string[] | undefined {
  let setMatch: readonly string[] | undefined;
  for (const candidate of getModelKeyCatalog(model).referenceableKeys) {
    if (
      candidate.length !== fields.length ||
      !candidate.every((field) => fields.includes(field))
    ) {
      continue;
    }
    if (candidate.every((field, position) => field === fields[position])) {
      return candidate;
    }
    setMatch ??= candidate;
  }
  return setMatch;
}

function buildModelKeyCatalog(model: Model<any>): ModelKeyCatalog {
  const state = stateOf(model);
  const addressableKeys: OrderedModelKey[] = [];
  const overlap = new Set<string>();

  let scalarRowKey: OrderedModelKey | undefined;
  for (const field of Object.keys(state.uniques)) {
    const scalar = state.scalars[field];
    const isId = scalar !== undefined && stateOf(scalar).isId === true;
    const key: OrderedModelKey = isId
      ? { kind: "primary", fields: [field] }
      : { kind: "unique", fields: [field] };
    if (isId && !scalarRowKey) scalarRowKey = key;
    addressableKeys.push(key);
    overlap.add(field);
  }

  const compoundIds: Record<string, { entries: Record<string, unknown> }> =
    state.compoundId ?? {};
  let compoundRowKey: OrderedModelKey | undefined;
  let firstCompoundId = true;
  for (const [name, constraint] of Object.entries(compoundIds)) {
    const fields = Object.keys(constraint.entries);
    const key: OrderedModelKey = { kind: "primary", name, fields };
    if (firstCompoundId) {
      firstCompoundId = false;
      if (name && fields.length > 0) compoundRowKey = key;
    }
    addressableKeys.push(key);
    for (const f of fields) overlap.add(f);
  }

  const compoundUniques: Record<string, { entries: Record<string, unknown> }> =
    state.compoundUniques ?? {};
  for (const [name, constraint] of Object.entries(compoundUniques)) {
    const fields = Object.keys(constraint.entries);
    addressableKeys.push({ kind: "compoundUnique", name, fields });
    for (const f of fields) overlap.add(f);
  }

  const referenceableKeys: readonly (readonly string[])[] = [
    ...addressableKeys.map((key) => key.fields),
    ...state.indexes
      .filter((index) => index.options.unique && isTotalIndex(index.options))
      .map((index) => index.fields),
  ];

  return {
    rowKey: compoundRowKey ?? scalarRowKey,
    addressableKeys,
    referenceableKeys,
    uniqueOverlapFields: [...overlap],
  };
}

/**
 * A model's row key: the fields of its primary key in constraint order, and
 * the compound key's name where it has one. None where the model has no key.
 */
export const getRowKey = (
  model: Model<any>
): { readonly name?: string; readonly fields: readonly string[] } | undefined =>
  getModelKeyCatalog(model).rowKey;
