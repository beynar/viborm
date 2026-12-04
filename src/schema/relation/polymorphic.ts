// Variant target domains: the normalization owner and the two variant terminals.
//
// "Polymorphic" is not a relation family. It is the derived observation that a
// declaration's TARGET DOMAIN holds named variants instead of one model, which
// is why the two variant terminals are reached through the same `s.toOne` /
// `s.toMany` factories as the model-target ones. What is irreducibly different
// is the legal local configuration: a row-held variant to-one may be
// `.optional()` and owns no public foreign key, and a member-junction variant
// to-many names one junction per variant through an exact `.through(...)` map.

import type { Model } from "@schema/model";
import type { Scalar } from "@schema/scalars/base";
import { isValidSchemaIdentifier } from "../identifier";
import {
  createTargetSettlement,
  declaredKeys,
  hasExactKeys,
  isPlainRecord,
  normalizeRelationName,
  type RelationBuilder,
  readCallerProperty,
  refuseRelationInput,
} from "./terminal";
import type {
  AnyRelation,
  Getter,
  RelationInternal,
  Replace,
  VariantEntry,
  VariantJunctionOverride,
  VariantManyEntry,
  VariantToManyState,
  VariantToOneState,
} from "./types";

/**
 * The stored-discriminator grammar. A stored value is written to a physical
 * column and read back by migrations and predicates, so it admits namespaced
 * and versioned spellings the public variant key does not.
 */
const STORED_VALUE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,190}$/;

const THROUGH_ENTRY_KEYS = ["table", "source", "target"] as const;

// =============================================================================
// FACTORY-LEVEL TYPES
// =============================================================================

export type VariantGetterMap = Readonly<Record<string, Getter>>;

/**
 * The map overload's phantom refusal.
 *
 * It is NOT redundant with {@link GetterOnly}. With the map overload first and
 * an unconstrained getter overload second, a structurally-map argument that
 * fails this guard would otherwise fall through to the getter overload, whose
 * conditional return answers `never` — and `never` is assignable to a model
 * shape, so the refusal would disappear entirely. This guard uniquely owns
 * "structurally a map, but not a legal variant map"; `GetterOnly` uniquely owns
 * "not a map at all and not a getter".
 */
export type VariantMapGuard<Entries> = string extends keyof Entries
  ? {
      readonly "a variant map needs literal keys, not a string index signature": never;
    }
  : [keyof Entries] extends [never]
    ? { readonly "a variant map needs at least one variant": never }
    : unknown;

export type VariantOptions<Entries> = {
  readonly values: { readonly [Key in keyof Entries]: string };
};

/**
 * The whole options bag is exact, not only `values`: a NON-FRESH bag with a
 * sibling key beside `values` sails through excess-property checking, so the
 * unknown keys are refused structurally.
 */
export type ExactVariantOptions<Options, Entries> = Options extends undefined
  ? unknown
  : Record<Exclude<keyof Options, "values">, never> & {
      readonly values: Record<
        Exclude<
          keyof (Options extends { readonly values: infer Values }
            ? Values
            : never),
          keyof Entries
        >,
        never
      >;
    };

/**
 * Normalized entries carry the getter's exact type and a plain `string` stored
 * value: the stored discriminator is runtime storage, never a public result
 * discriminator, so carrying its literal would be a public type parameter no
 * consumer reads.
 */
export type NormalizedOneEntries<Entries> = {
  readonly [Key in keyof Entries]: {
    readonly getter: Entries[Key];
    readonly storedValue: string;
  };
};

export type NormalizedManyEntries<Entries> = {
  readonly [Key in keyof Entries]: {
    readonly getter: Entries[Key];
    readonly storedValue: string;
    readonly junction?: VariantJunctionOverride;
  };
};

type VariantEntriesOfState<State> = State extends {
  readonly target: { readonly entries: infer Entries };
}
  ? Entries
  : never;

type VariantThroughMap<Entries> = {
  readonly [Key in keyof Entries]: VariantJunctionOverride;
};

type ExactVariantThroughMap<Given, Entries> = Record<
  Exclude<keyof Given, keyof Entries>,
  never
> & {
  readonly [Key in keyof Given]: Record<
    Exclude<keyof Given[Key], keyof VariantJunctionOverride>,
    never
  >;
};

// =============================================================================
// TERMINAL CAPABILITY SURFACES
// =============================================================================

/** A slot that holds at most one membership across its variants. */
export type VariantToOneRelation<State> = {
  readonly "~": RelationInternal<State>;
  name<const Name extends string>(
    name: Name
  ): VariantToOneRelation<Replace<State, { readonly name: Name }>>;
  optional(): VariantToOneRelation<Replace<State, { readonly optional: true }>>;
};

/**
 * A slot that holds a collection across its variants. No `.optional()`: an
 * empty collection is already the empty case.
 */
export type VariantToManyRelation<State> = {
  readonly "~": RelationInternal<State>;
  name<const Name extends string>(
    name: Name
  ): VariantToManyRelation<Replace<State, { readonly name: Name }>>;
  through<
    const ThroughMap extends VariantThroughMap<VariantEntriesOfState<State>>,
  >(
    map: ThroughMap &
      ExactVariantThroughMap<ThroughMap, VariantEntriesOfState<State>>
  ): VariantToManyRelation<State>;
};

// =============================================================================
// NORMALIZATION
// =============================================================================

/**
 * Read the target map and its options ONCE, judge every structurally knowable
 * fact, and build the single normalized entry map. There is no separately
 * stored `targets`, `values` or `through` map to keep in sync.
 *
 * Every own property at both map levels is read exactly once here and pinned as
 * a plain value: a live accessor could otherwise answer validation with one
 * value and the storage builder with another. Reading a property's value does
 * not invoke a target thunk; getters are stored as functions and stay lazy.
 */
export function normalizeVariantEntries(
  builder: RelationBuilder,
  variants: unknown,
  options: unknown
): Readonly<Record<string, VariantEntry>> {
  function fail(path: string, msg: string): never {
    refuseRelationInput(builder, path, msg);
  }
  if (!isPlainRecord(variants)) fail("target", "Invalid target");
  const variantKeys = declaredKeys(variants);
  if (variantKeys.length === 0) fail("target", "Empty variant map");
  const storedValues = readStoredValues(builder, variantKeys, options);
  const entries: Record<string, VariantEntry> = {};
  for (const k of variantKeys) {
    if (!isValidSchemaIdentifier(k))
      fail(`target.${k}`, `Invalid variant '${k}'`);
    const getter = readCallerProperty(builder, variants, k, `target.${k}`);
    if (typeof getter !== "function")
      fail(`target.${k}`, `Variant '${k}' must be a getter`);
    entries[k] = Object.freeze({
      getter,
      storedValue: storedValues[k] ?? k,
    });
  }
  return Object.freeze(entries);
}

const exactRecord = (
  v: unknown,
  keys: readonly string[]
): v is Record<string, unknown> =>
  isPlainRecord(v) && hasExactKeys(declaredKeys(v), keys);

function readStoredValues(
  builder: RelationBuilder,
  variantKeys: readonly string[],
  options: unknown
): Record<string, string> {
  if (options === undefined) return {};
  function fail(path: string, msg: string): never {
    refuseRelationInput(builder, path, msg);
  }
  if (!exactRecord(options, ["values"])) fail("options", "Expected { values }");
  const values = readCallerProperty(
    builder,
    options,
    "values",
    "options.values"
  );
  if (!isPlainRecord(values)) fail("options.values", "Expected plain record");
  if (!hasExactKeys(declaredKeys(values), variantKeys))
    fail("options.values", `Must match ${renderKeys(variantKeys)}`);
  const storedValues: Record<string, string> = {};
  const claimed = new Set<string>();
  for (const k of variantKeys) {
    const v = readCallerProperty(builder, values, k, `options.values.${k}`);
    if (typeof v !== "string" || !STORED_VALUE.test(v))
      fail(`options.values.${k}`, `Invalid value for '${k}'`);
    if (claimed.has(v)) fail(`options.values.${k}`, `Duplicate value '${v}'`);
    claimed.add(v);
    storedValues[k] = v;
  }
  return storedValues;
}

function renderKeys(keys: readonly string[]): string {
  return `[${keys.map((key) => `'${key}'`).join(", ")}]`;
}

function foldMemberJunctions(
  entries: Readonly<Record<string, VariantEntry>>,
  through: unknown
): Readonly<Record<string, VariantManyEntry>> {
  const variantKeys = Object.keys(entries);
  if (!isPlainRecord(through))
    refuseRelationInput("s.toMany", "through", "Expected plain map");
  if (!hasExactKeys(declaredKeys(through), variantKeys))
    refuseRelationInput(
      "s.toMany",
      "through",
      `Must match ${renderKeys(variantKeys)}`
    );
  const folded: Record<string, VariantManyEntry> = {};
  for (const [k, entry] of Object.entries(entries)) {
    const override = readCallerProperty("s.toMany", through, k, `through.${k}`);
    folded[k] = Object.freeze({
      ...entry,
      junction: readJunctionOverride(k, override),
    });
  }
  return Object.freeze(folded);
}

function readJunctionOverride(
  variantKey: string,
  override: unknown
): VariantJunctionOverride {
  const path = `through.${variantKey}`;
  function fail(msg: string): never {
    refuseRelationInput("s.toMany", path, msg);
  }
  if (!isPlainRecord(override))
    fail(`Junction '${variantKey}' requires { table, source, target }`);
  const read = (k: string) =>
    readCallerProperty("s.toMany", override, k, `${path}.${k}`);
  const table = read("table");
  const source = read("source");
  const target = read("target");
  if (
    !hasExactKeys(declaredKeys(override), THROUGH_ENTRY_KEYS) ||
    typeof table !== "string" ||
    typeof source !== "string" ||
    typeof target !== "string"
  )
    fail(`Invalid junction '${variantKey}'`);
  return Object.freeze({ table, source, target });
}

// =============================================================================
// TERMINALS
// =============================================================================

class VariantTerminal<S extends VariantToOneState | VariantToManyState> {
  protected readonly state: S;
  readonly #internal: RelationInternal<S>;

  constructor(state: S) {
    this.state = Object.freeze(state);
    this.#internal = Object.freeze({
      state: this.state,
      settleTarget: createTargetSettlement((k) =>
        k === undefined ? undefined : this.state.target.entries[k]?.getter
      ),
    });
  }

  get "~"(): RelationInternal<S> {
    return this.#internal;
  }
}

class VariantToOne extends VariantTerminal<VariantToOneState> {
  name(name: string): VariantToOne {
    return new VariantToOne({
      ...this.state,
      name: normalizeRelationName("s.toOne", name),
    });
  }

  optional(): VariantToOne {
    return new VariantToOne({ ...this.state, optional: true });
  }
}

class VariantToMany extends VariantTerminal<VariantToManyState> {
  name(name: string): VariantToMany {
    return new VariantToMany({
      ...this.state,
      name: normalizeRelationName("s.toMany", name),
    });
  }

  through(map: unknown): VariantToMany {
    return new VariantToMany({
      ...this.state,
      target: {
        kind: "variants",
        entries: foldMemberJunctions(this.state.target.entries, map),
      },
    });
  }
}

/** Construct the row-held variant terminal for `s.toOne`. */
export function variantToOneTerminal(state: VariantToOneState): AnyRelation {
  return new VariantToOne(state);
}

/** Construct the member-junction variant terminal for `s.toMany`. */
export function variantToManyTerminal(state: VariantToManyState): AnyRelation {
  return new VariantToMany(state);
}

// =============================================================================
// RESOLVED VARIANT STORAGE COLUMN
// =============================================================================
// Resolution OUTPUT, not declaration state: one private column the variant
// row-storage owner derives, carried on the resolved edge and read by the
// serializer and the engine. The descriptors that used to sit beside it are
// gone — the resolved edge IS the topology, and a second copy of it on the
// model was a second answer to every question the edge already answers.

export interface PolymorphicStorageColumn {
  readonly name: string;
  readonly scalar: Scalar;
  readonly nullable: boolean;
  /**
   * The KEY this private column stands in for, when it stands in for one.
   *
   * A row carrier's id column holds every variant's primary key, and what
   * those keys hold — an identifier domain above all — may be DERIVED rather
   * than declared: the ordinary one-to-one child whose primary key IS its
   * parent foreign key declares nothing and still holds uuids. The scalar
   * alone cannot answer that (derivation is keyed by model and field, never by
   * a scalar instance two models may share), so the column carries the pair
   * the one lookup takes. Every variant's key agrees on the answer or the
   * carrier does not exist — that agreement is what the identifier-domain
   * derivation refuses when it fails — so the FIRST member's key is the
   * carrier's key.
   *
   * The type discriminator column stands in for no key and carries none.
   */
  readonly reference?: {
    readonly model: Model<any>;
    readonly field: string;
  };
}
