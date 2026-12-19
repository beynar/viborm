// Model Class Implementation
// Defines database models with scalars and relations

import type { ObjectSchema, VibSchema } from "@validation";
import v from "@validation/primitives/v";
import { isRecord } from "@validation/value-guards";
import { isValidSchemaIdentifier } from "../identifier";
import { emptyRecord, put, stateOf } from "../record";
import type { AnyRelation } from "../relation";
import type { Scalar } from "../scalars/base";
import type {
  HydratedSchemaNames,
  OmitMode,
  SchemaNames,
} from "../scalars/common";
import {
  type DeclaredViewState,
  type MaterializedOptions,
  type MaterializedViewState,
  viewFacts,
} from "../view/facts";
import {
  classifyShape,
  type DeclaredModelShape,
  getNameFromKeys,
  type ModelShape,
  type NameFromKeys,
  type NonNullablePointScalarKeys,
  type PortableKeyScalarKeys,
  type RelationMap,
  type ScalarMap,
  type StringKeyOf,
  type UniqueScalarMap,
  type VectorScalarKeys,
} from "./helper";
// Re-export types from helpers for external use

// =============================================================================
// TYPE INFERENCE HELPER
// =============================================================================

export interface ModelState {
  shape: ModelShape;
  compoundId:
    | Record<string, ObjectSchema<Record<string, VibSchema>>>
    | undefined;
  compoundUniques:
    | Record<string, ObjectSchema<Record<string, VibSchema>>>
    | undefined;
  tableName: string | undefined;
  indexes: IndexDefinition[];
  omit: Record<string, true | OmitMode> | undefined;
  scalars: Record<string, Scalar>;
  /** ONE canonical relation map, holding both target domains in shape order. */
  relations: Record<string, AnyRelation>;
  uniques: Record<string, Scalar>;
}

/** The writable delegate surface. A loose schema's `any` keeps every operation. */
export interface WritableModel {
  readonly "~": {
    readonly state: {
      readonly shape: unknown;
      readonly view?: undefined;
      readonly readOnly?: undefined;
    };
  };
}

/** Initial model projections stay named when a consumer emits recursive graphs. */
export interface InitialModelState<Shape extends ModelShape>
  extends ModelState {
  shape: Shape;
  compoundId: undefined;
  compoundUniques: undefined;
  scalars: ScalarMap<Shape>;
  relations: RelationMap<Shape>;
  uniques: UniqueScalarMap<Shape>;
  omit: undefined;
}

/**
 * Internal accessor return type for Model["~"]
 * Explicit type annotation to avoid TS7056 (type too complex to serialize)
 */
export interface ModelInternal<T extends ModelState> {
  state: T;
  names: SchemaNames;
  nameRegistry: {
    fields: Map<string, SchemaNames>;
  };
  getFieldName: (key: string) => HydratedSchemaNames;
  /** Cached scalar field names (computed once on first access) */
  scalarFieldNames: string[];
  /** Cached relation names (computed once on first access) */
  relationNames: string[];
  /** Indexes in the database's own language: see {@link Model.rawIndex}. */
  readonly rawIndexes: readonly RawIndexDefinition[];
  /** SQLite clusters the table by its primary key: see {@link Model.withoutRowid}. */
  readonly withoutRowid: boolean;
}

/**
 * The index kinds a schema may declare. The union is the whole of what any
 * dialect accepts, not what all of them accept — `validateIndexType` in
 * `migrations/drivers/base.ts` refuses each one on the dialects whose
 * `supportsIndexTypes` does not list it, by name, at push time.
 *
 * `fulltext` and `spatial` are here because MySQL's whole round trip already
 * exists and only this union could not spell it: the emitter writes the
 * `FULLTEXT`/`SPATIAL` prefix and refuses to combine either with `UNIQUE`
 * (`mysql/index.ts`), the introspection reads them back and normalizes MySQL's
 * `RTREE` to `spatial` (`mysql/introspect.ts`), the migration snapshot's
 * `IndexDef` already carries both (`migrations/types.ts`), and the capability
 * list already declares them. See Phase 10 item 6 in
 * `docs/architecture/query-performance-plan.md`.
 */
export type IndexType =
  | "btree"
  | "hash"
  | "gin"
  | "gist"
  | "fulltext"
  | "spatial"
  | "vector";

export type VectorIndexMethod = "hnsw" | "ivfflat";
export type VectorIndexMetric = "cosine" | "l2" | "ip";

export interface IndexOptions {
  name?: string;
  unique?: boolean;
  type?: IndexType;
  where?: string; // For partial indexes (PostgreSQL)
  /** Vector index access method (`"hnsw"` default, or `"ivfflat"`). */
  method?: VectorIndexMethod;
  /** Vector index distance metric (`"cosine"` default, `"l2"`, or `"ip"`). */
  metric?: VectorIndexMetric;
  /** HNSW max connections per layer (positive integer). */
  m?: number;
  /** HNSW dynamic candidate list size during build (positive integer). */
  efConstruction?: number;
  /** IVFFlat number of inverted lists (positive integer). */
  lists?: number;
  /** Text search language/config for fulltext indexes (e.g. "english", "french", "simple"). */
  language?: string;
}

type OrdinaryIndexOptions = Pick<
  IndexOptions,
  "name" | "unique" | "where" | "language"
> & {
  type?: Exclude<IndexType, "spatial" | "vector">;
};

type GeoPointSpatialIndexOptions = {
  name?: string;
  type: "spatial";
  unique?: never;
  where?: never;
};

export type VectorIndexOptions = {
  name?: string;
  type: "vector";
  method?: VectorIndexMethod;
  metric?: VectorIndexMetric;
  m?: number;
  efConstruction?: number;
  lists?: number;
  unique?: never;
  where?: string;
};

/**
 * One index per dialect, written in that database's own language, for what the
 * index declaration cannot say (pgvector's HNSW, SurrealDB's HNSW, an expression).
 * Each text is a template: `{name}`, `{table}` and `{<field>}` become the driver's
 * escaped identifiers, the table qualified by the bound namespace. A dialect
 * without a text has no such index.
 */
/**
 * One extension-conditioned PostgreSQL raw index alternative. When an array of
 * alternatives is given to `.rawIndex()`, `push()` selects the first whose
 * `requires` extensions (and optional `>= minVersion`) are installed on the
 * target database. Offline `generate()` requires an explicit `extensions`
 * profile (or a single unconditional string template).
 */
export interface RawIndexAlternative {
  readonly requires?: string | readonly string[] | undefined;
  readonly text: string;
}

export type RawIndexEntry = string | readonly RawIndexAlternative[];

export interface RawIndexTemplates {
  pg?: RawIndexEntry;
  mysql?: string;
  sqlite?: string;
  surrealdb?: string;
}

export interface RawIndexDefinition {
  readonly name: string;
  readonly templates: Readonly<RawIndexTemplates>;
}

export interface IndexDefinition<
  Keys extends string[] = string[],
  O extends IndexOptions = IndexOptions,
> {
  fields: Keys;
  options: O;
}

/** A partial index cannot constrain rows excluded by its predicate. */
export function isTotalIndex(options: Pick<IndexOptions, "where">): boolean {
  return !options.where;
}

export type UpdateIndexDefinition<
  State extends ModelState,
  Index extends IndexDefinition,
> = [...State["indexes"], Index];

/** The name a compound `.id()` / `.unique()` constraint may be given. */
export interface CompoundKeyOptions {
  name?: string;
}

/**
 * An options bag that carries the surface's own keys and NOTHING else.
 *
 * A generic `O extends Options` is no guard on its own: when inference produces
 * a bag the constraint would reject, TypeScript CLAMPS `O` to the constraint and
 * only excess-property checking is left to catch the stray key — and that needs
 * a fresh object literal, so `.index(["a"], sharedIndexOptions)` sails through
 * with `uniqu: true` recorded as nothing at all. Demanding `never` for the
 * unknown keys refuses structurally instead, whatever the argument's freshness.
 * Same instrument as `UnknownOmitKeys` below.
 */
type ExactOptions<Given, Allowed> = Given &
  Record<Exclude<keyof Given, keyof Allowed>, never>;

/**
 * The constraint name: the caller's `name` when they gave one, otherwise the
 * underscore-joined field names. Read off the options bag rather than a separate
 * inferred parameter so that ONE type parameter carries the whole literal — the
 * parameter `ExactOptions` needs in order to see the unknown keys.
 */
type CompoundKeyName<
  Keys extends string[],
  O extends CompoundKeyOptions,
> = O extends { name: infer N extends string } ? N : NameFromKeys<Keys>;

export const mergeIndexDefinitions = <
  State extends ModelState,
  Index extends IndexDefinition,
>(
  state: State,
  index: Index
): UpdateIndexDefinition<State, Index> => {
  return [...state.indexes, index] as UpdateIndexDefinition<State, Index>;
};

// Publish the same completed state as fluent returns so a legacy explicit
// Model<UpdateState<...>> annotation retains exact relation-link identity.
export type UpdateState<
  State extends ModelState,
  Update extends Partial<ModelState>,
> = {
  [P in keyof (Omit<State, keyof Update> & Update)]: (Omit<
    State,
    keyof Update
  > &
    Update)[P];
};

/**
 * The keys a proposed `.omit()` names that this model does NOT have as a
 * scalar: the typos and the relation names.
 *
 * `Hidden` is inferred from the argument's own keys and is deliberately NOT
 * constrained to the scalar names. A constrained type parameter is no guard
 * here: when inference produces something the constraint rejects, TypeScript
 * silently CLAMPS the parameter to the constraint and only excess-property
 * checking — which needs a fresh object literal — is left to catch the bad
 * key. Anything non-fresh (`as const`, a spread, an annotated variable, a
 * widened `Record<string, true>`) then sails through and records a
 * hidden-column claim nobody wrote. Excluding the unknown keys and demanding
 * `never` for them refuses structurally instead, whatever the argument's
 * freshness, and a `never` the caller cannot produce is a compile error at the
 * offending key.
 *
 * Relations are absent from the accepted set because `State["scalars"]` is the
 * scalar half of the shape (`ScalarMap`), the same source `.index()` /
 * `.id()` / `.unique()` key off. Reading it never touches a relation's
 * `getter`, the member that must not be resolved while two model consts still
 * refer to each other (see `RelationState.getter`).
 */
type UnknownOmitKeys<Hidden extends string, State extends ModelState> = Exclude<
  Hidden,
  StringKeyOf<State["scalars"]>
>;

/**
 * This model's scalar names, each optionally flagged `true`.
 *
 * It carries NO refusal — `UnknownOmitKeys` does that — and it adds no
 * requirement, every key being optional. It is in the parameter for one
 * reason: an editor offers the keys of a CONCRETE contextual type, and
 * `Record<Hidden, true>` is not concrete until `Hidden` has been inferred from
 * the very literal being typed. Without this member `.omit({ ` autocompletes
 * the global scope; with it, the model's scalars.
 */
type OmitItemValue = true | OmitMode;

type MutableOmit<Items> = {
  -readonly [K in keyof Items]: Items[K];
};

type ExactOmitItems<Items> = {
  [K in keyof Items]-?: Exclude<Items[K], undefined> & OmitItemValue;
};

export type ModelOmitInput<State extends ModelState> = Partial<
  Record<StringKeyOf<State["scalars"]>, OmitItemValue>
>;

/**
 * Merge a new compound constraint into the existing record so repeated
 * .id()/.unique() calls accumulate instead of replacing each other.
 * Resolves to just `Added` when nothing was set yet.
 */
type MergeCompound<Existing, Added> = Added &
  (Existing extends Record<string, ObjectSchema<Record<string, VibSchema>>>
    ? Existing
    : unknown);

/**
 * Resolve compound-key members to their base schemas, refusing any name that
 * is not a scalar of the model AT THE DECLARING SITE. The typed surface
 * already refuses these names; this throw is the runtime backstop for
 * untyped callers and JSON documents (the document interpreter relocates it
 * onto the `ids[]`/`uniques[]` node that wrote it), and it must fire on the
 * rule-free paths (`serializeModels`, `generate`,
 * `push({ skipValidation: true })`) that never run the advisory rules. I003
 * keeps its own coverage: post-construction shape drift (`.extends()`
 * shadowing a key member) is invisible to this constructor.
 *
 * A module function rather than a `Model` method: adding members to the class
 * perturbs how TS compares mutually-recursive model instantiations.
 */
function compoundMembers(
  state: ModelState,
  fields: readonly string[],
  label: string
): Record<string, VibSchema> {
  refuseDuplicateModelKeyMembers(fields, label);
  const members = emptyRecord<VibSchema>();
  for (const fieldName of fields) {
    // `in` is exact here: both maps come from the extractors, which build
    // prototype-free records, so no key can resolve an inherited member.
    const scalar =
      fieldName in state.scalars ? state.scalars[fieldName] : undefined;
    if (!scalar) {
      throw new Error(
        fieldName in state.relations
          ? `${label} field '${fieldName}' is a relation`
          : `${label} field '${fieldName}' does not exist`
      );
    }
    put(members, fieldName, stateOf(scalar).base);
  }
  return members;
}

function withCompound(
  state: ModelState,
  slot: "compoundId" | "compoundUniques",
  label: "Compound ID" | "Compound unique",
  fields: readonly string[],
  options: CompoundKeyOptions | undefined
): Model<any> {
  const storedFields = snapshotModelKeyMembers(fields, label);
  const declared = options?.name;
  if (declared !== undefined && !isValidSchemaIdentifier(declared)) {
    throw new Error(
      `${label} name '${String(declared)}' is not a valid identifier`
    );
  }
  const name = getNameFromKeys(declared, storedFields);
  if (Object.hasOwn(state[slot] ?? {}, name)) {
    throw new Error(`${label} name '${name}' already used`);
  }
  const fieldsRecord = compoundMembers(state, storedFields, label);
  const nextKeys = Object.assign(
    emptyRecord<
      ObjectSchema<Record<string, VibSchema>, { readonly partial: false }>
    >(),
    state[slot]
  );
  put(nextKeys, name, v.object(fieldsRecord, { partial: false }));
  return new Model({
    ...state,
    [slot]: nextKeys,
  });
}

/** Snapshot one declaration tuple without consulting caller iteration hooks. */
function snapshotModelKeyMembers(fields: unknown, label: string): string[] {
  function fail(): never {
    throw new Error(`${label} fields must be strings`);
  }
  if (!Array.isArray(fields)) fail();
  const members = new Array<string>(fields.length);
  for (let i = 0; i < members.length; i++) {
    const member = Object.hasOwn(fields, i) ? fields[i] : undefined;
    if (typeof member !== "string") fail();
    members[i] = member;
  }
  return members;
}

/** Snapshot the public index options, validating vector tuning parameters. */
function snapshotIndexOptions(options: IndexOptions): IndexOptions {
  const {
    name,
    unique,
    type,
    where,
    method,
    metric,
    m,
    efConstruction,
    lists,
    language,
  } = options;
  const out: IndexOptions = {};
  if (name !== undefined) out.name = name;
  if (unique !== undefined) out.unique = unique;
  if (type !== undefined) out.type = type;
  if (where !== undefined) out.where = where;
  if (language !== undefined) out.language = language;
  if (type === "vector") {
    if (unique) {
      throw new Error("Vector index cannot be unique");
    }
    const resolvedMethod = method ?? "hnsw";
    if (resolvedMethod !== "hnsw" && resolvedMethod !== "ivfflat") {
      throw new Error(
        `Invalid vector index method '${String(resolvedMethod)}'`
      );
    }
    if (method !== undefined) out.method = resolvedMethod;
    const resolvedMetric = metric ?? "cosine";
    if (
      resolvedMetric !== "cosine" &&
      resolvedMetric !== "l2" &&
      resolvedMetric !== "ip"
    ) {
      throw new Error(
        `Invalid vector index metric '${String(resolvedMetric)}'`
      );
    }
    if (metric !== undefined) out.metric = resolvedMetric;
    const assertPosInt = (val: unknown, label: string): number => {
      if (typeof val !== "number" || !Number.isSafeInteger(val) || val <= 0) {
        throw new Error(`Vector index '${label}' must be a positive integer`);
      }
      return val;
    };
    if (m !== undefined) {
      if (resolvedMethod !== "hnsw")
        throw new Error("Vector index 'm' is only valid for method 'hnsw'");
      out.m = assertPosInt(m, "m");
    }
    if (efConstruction !== undefined) {
      if (resolvedMethod !== "hnsw")
        throw new Error(
          "Vector index 'efConstruction' is only valid for method 'hnsw'"
        );
      out.efConstruction = assertPosInt(efConstruction, "efConstruction");
    }
    if (lists !== undefined) {
      if (resolvedMethod !== "ivfflat")
        throw new Error(
          "Vector index 'lists' is only valid for method 'ivfflat'"
        );
      out.lists = assertPosInt(lists, "lists");
    }
  }
  return out;
}

/** One physical key/index tuple cannot name the same column twice. */
function refuseDuplicateModelKeyMembers(
  fields: readonly string[],
  label: string
): void {
  if (new Set(fields).size !== fields.length) {
    throw new Error(`${label} duplicate field`);
  }
}

/**
 * Name registry for scalars and relations.
 * Maps scalar/relation keys to their resolved names (ts and sql).
 * This is populated during hydration.
 */
export interface NameRegistry {
  /** Scalar names: key -> {ts, sql} */
  fields: Map<string, SchemaNames>;
}

export class Model<State extends ModelState> {
  // biome-ignore lint/style/useReadonlyClassProperties: <it is reassigned when hydrating schemas>
  #names: SchemaNames = {};
  // biome-ignore lint/style/useReadonlyClassProperties: <it is reassigned when hydrating schemas>
  #nameRegistry: NameRegistry = {
    fields: new Map(),
  };
  readonly #state: State;

  // Cached field metadata (lazily computed on first access)
  #scalarFieldNames: string[] | undefined;
  #relationNames: string[] | undefined;
  #internal: ModelInternal<State> | undefined;

  constructor(state: State) {
    this.#state = state;
  }

  /** An external table or view. Its rows can be read without declaring a key. */
  readOnly<S extends State & { readonly view?: undefined }>(
    this: Model<S>
  ): Model<S & { readonly readOnly: true }> {
    return new Model({ ...this.#state, readOnly: true });
  }

  // Materialize each completed modifier state inline before a recursive getter
  // captures it. A helper alias retains the whole prior modifier chain.
  /**
   * Maps the model to a specific database table name
   */
  map<Name extends string>(tableName: Name) {
    return new Model({ ...this.#state, tableName }) as unknown as Model<{
      [KState in keyof UpdateState<State, { tableName: Name }>]: UpdateState<
        State,
        { tableName: Name }
      >[KState];
    }>;
  }

  /**
   * Hide scalars from every result of this model — the schema-level exclusion.
   *
   * Keyed to the model's own SCALARS, so a typo or a relation name is a
   * compile error instead of an `omit` that quietly hides nothing. That
   * matters more here than anywhere else the builder takes field names: this
   * is the spelling used for secrets, and a silently-ignored key is a leaked
   * column. The refusal is per KEY, not per call: `{ secret: true, tokne:
   * true }` fails on `tokne` even though `secret` is real — two secrets with
   * one misspelled is the realistic case, and it is exactly the case an
   * excess-property-only refusal would wave through (see `UnknownOmitKeys`).
   *
   * Every value must be `true`. `false` has no meaning here (model-level omit
   * only ever hides) and a flag that may be `undefined` hides nothing at
   * runtime — `projectableScalarNames` compares against `true` — so
   * `Record<Hidden, true>` refuses both rather than recording a claim the
   * runtime would not honor.
   *
   * The literal survives the round trip — `.omit({ secret: true })` carries
   * exactly `{ secret: true }` into the state, not a widened record — which is
   * what every downstream `keyof State["omit"]` reads. `Hidden` defaults to
   * `never` for the one call with nothing to infer from, `.omit({})`: a bare
   * `extends string` would fall back to `string` there and hand the state a
   * record keyed by every conceivable name.
   */
  omit<
    const Items extends Record<string, OmitItemValue> = Record<never, never>,
  >(
    items: Items &
      ExactOmitItems<Items> &
      Record<UnknownOmitKeys<StringKeyOf<Items>, State>, never> &
      ModelOmitInput<State>
  ) {
    return new Model({
      ...this.#state,
      omit: items,
    }) as unknown as Model<{
      [KState in keyof UpdateState<
        State,
        { omit: MutableOmit<Items> }
      >]: UpdateState<State, { omit: MutableOmit<Items> }>[KState];
    }>;
  }

  index<
    const Keys extends PortableKeyScalarKeys<State["scalars"]>[],
    O extends OrdinaryIndexOptions = OrdinaryIndexOptions,
  >(
    fields: Keys,
    options?: ExactOptions<O, OrdinaryIndexOptions>
  ): Model<{
    [KState in keyof UpdateState<
      State,
      { indexes: UpdateIndexDefinition<State, { fields: Keys; options: O }> }
    >]: UpdateState<
      State,
      { indexes: UpdateIndexDefinition<State, { fields: Keys; options: O }> }
    >[KState];
  }>;
  index<
    const O extends GeoPointSpatialIndexOptions | VectorIndexOptions,
    const Key extends O extends { readonly type: "vector" }
      ? VectorScalarKeys<State["scalars"]>
      : NonNullablePointScalarKeys<State["scalars"]>,
  >(
    fields: [Key],
    options: ExactOptions<
      O,
      O extends { readonly type: "vector" }
        ? VectorIndexOptions
        : GeoPointSpatialIndexOptions
    >
  ): Model<{
    [KState in keyof UpdateState<
      State,
      { indexes: UpdateIndexDefinition<State, { fields: [Key]; options: O }> }
    >]: UpdateState<
      State,
      { indexes: UpdateIndexDefinition<State, { fields: [Key]; options: O }> }
    >[KState];
  }>;
  index(fields: string[], options: IndexOptions = {}): Model<any> {
    const storedFields = snapshotModelKeyMembers(fields, "Index");
    refuseDuplicateModelKeyMembers(storedFields, "Index");
    const storedOptions = snapshotIndexOptions(options);
    return new Model({
      ...this.#state,
      indexes: mergeIndexDefinitions(this.#state, {
        fields: storedFields,
        options: storedOptions,
      }),
    });
  }

  /**
   * An index the declaration cannot say, in each database's own language, which
   * migrations create, recognize and recreate when its text changes. It is never a
   * key and never covers a foreign key.
   */
  rawIndex(name: string, templates: RawIndexTemplates): Model<State> {
    // The migration that renders a template is what checks it. The list rides
    // the state object, so every builder's spread carries it, but not its type:
    // every state type maps over ModelState's keys, per model.
    const { pg, ...rest } = templates;
    const captured: RawIndexTemplates = rest;
    if (pg !== undefined)
      captured.pg = Array.isArray(pg)
        ? pg.map(({ requires, text }) => ({
            ...(requires === undefined
              ? {}
              : {
                  requires: Array.isArray(requires) ? [...requires] : requires,
                }),
            text,
          }))
        : pg;
    const state = {
      ...this.#state,
      rawIndexes: [...this["~"].rawIndexes, { name, templates: captured }],
    };
    return new Model<State>(state);
  }

  /**
   * On SQLite, a `WITHOUT ROWID` table: rows are stored in the primary key's
   * order, with no hidden rowid. Migrations create, recreate and verify it
   * so; other databases ignore it. A key generated by `.increment()` refuses
   * it (SQLite has no AUTOINCREMENT without a rowid).
   */
  withoutRowid(): Model<State> {
    // Held beside the typed state, as `rawIndex` is: see there.
    return new Model<State>({ ...this.#state, withoutRowid: true });
  }

  /**
   * A view whose rows the database stores: on PostgreSQL a materialized view,
   * which `.index()` may index and `$refresh()` recomputes. Elsewhere it is an
   * ordinary view. With `refresh: "auto"`, a table on every database, kept
   * current by triggers on its source at each write (SurrealDB keeps every
   * view so), for a view of one table's own fields. Only a view is
   * materialized: the `this` type refuses a table, and the call refuses one
   * a cast lets through.
   *
   * Generic over `this`, and marked by an intersection rather than a mapped
   * state: every signature of `Model` is compared whenever two model types
   * are, and a mapped return type cost a schema without a view 4,300
   * instantiations (+0.8 %) on the packed 50-model extended fixture.
   */
  materialized<
    S extends State & DeclaredViewState,
    const O extends MaterializedOptions = Record<never, never>,
  >(
    this: Model<S>,
    options?: ExactOptions<O, MaterializedOptions>
  ): Model<S & MaterializedViewState> {
    const view = viewFacts(this);
    if (view === undefined) throw new Error("Only views are materialized");
    const valid =
      options === undefined ||
      (isRecord(options) &&
        Object.keys(options).every((key) => key === "refresh"));
    const refresh = valid ? options?.refresh : undefined;
    if (!valid || (refresh !== undefined && refresh !== "auto"))
      throw new Error('materialized() takes { refresh?: "auto" }');
    return new Model({
      ...this.#state,
      view: {
        ...view,
        materialized: true,
        refresh,
      },
    }) as never;
  }

  id<
    const Keys extends PortableKeyScalarKeys<State["scalars"]>[],
    const O extends CompoundKeyOptions = Record<never, never>,
  >(fields: Keys, options?: ExactOptions<O, CompoundKeyOptions>) {
    return withCompound(
      this.#state,
      "compoundId",
      "Compound ID",
      fields,
      options
    ) as unknown as Model<{
      [KState in keyof UpdateState<
        State,
        {
          compoundId: MergeCompound<
            State["compoundId"],
            {
              [K in CompoundKeyName<Keys, O>]: ObjectSchema<{
                [K2 in Keys[number]]: State["scalars"][K2]["~"]["state"]["base"];
              }>;
            }
          >;
        }
      >]: UpdateState<
        State,
        {
          compoundId: MergeCompound<
            State["compoundId"],
            {
              [K in CompoundKeyName<Keys, O>]: ObjectSchema<{
                [K2 in Keys[number]]: State["scalars"][K2]["~"]["state"]["base"];
              }>;
            }
          >;
        }
      >[KState];
    }>;
  }

  unique<
    const Keys extends PortableKeyScalarKeys<State["scalars"]>[],
    const O extends CompoundKeyOptions = Record<never, never>,
  >(fields: Keys, options?: ExactOptions<O, CompoundKeyOptions>) {
    return withCompound(
      this.#state,
      "compoundUniques",
      "Compound unique",
      fields,
      options
    ) as unknown as Model<{
      [KState in keyof UpdateState<
        State,
        {
          compoundUniques: MergeCompound<
            State["compoundUniques"],
            {
              [K in CompoundKeyName<Keys, O>]: ObjectSchema<{
                [K2 in Keys[number]]: State["scalars"][K2]["~"]["state"]["base"];
              }>;
            }
          >;
        }
      >]: UpdateState<
        State,
        {
          compoundUniques: MergeCompound<
            State["compoundUniques"],
            {
              [K in CompoundKeyName<Keys, O>]: ObjectSchema<{
                [K2 in Keys[number]]: State["scalars"][K2]["~"]["state"]["base"];
              }>;
            }
          >;
        }
      >[KState];
    }>;
  }

  extends<ETShape extends DeclaredModelShape>(shape: ETShape) {
    const newShape = { ...this.#state.shape, ...shape } as State["shape"] &
      ETShape;
    return new Model({
      ...this.#state,
      shape: newShape,
      ...classifyShape(newShape),
    }) as unknown as Model<
      UpdateState<
        State,
        {
          shape: State["shape"] & ETShape;
          scalars: ScalarMap<State["shape"] & ETShape>;
          relations: RelationMap<State["shape"] & ETShape>;
          uniques: UniqueScalarMap<State["shape"] & ETShape>;
        }
      >
    >;
  }

  get "~"(): ModelInternal<State> {
    if (this.#internal) {
      return this.#internal;
    }
    // Capture model instance for use in getters
    const model = this;

    this.#internal = {
      state: this.#state,
      // getters so hydration after first access is still observed
      get names() {
        return model.#names;
      },
      get nameRegistry() {
        return model.#nameRegistry;
      },
      /**
       * Get the resolved names for a field.
       * Throws if the schema has not been hydrated.
       */
      getFieldName: (key: string): HydratedSchemaNames => {
        const registered = model.#nameRegistry.fields.get(key);
        if (registered) {
          return registered as HydratedSchemaNames;
        }
        throw new Error(`Unknown scalar "${key}"`);
      },
      /** Cached scalar field names (computed once on first access) */
      get scalarFieldNames(): string[] {
        return (model.#scalarFieldNames ??= Object.keys(model.#state.scalars));
      },
      /** Cached relation names (computed once on first access) */
      get relationNames(): string[] {
        return (model.#relationNames ??= Object.keys(model.#state.relations));
      },
      get rawIndexes(): readonly RawIndexDefinition[] {
        // Held beside the typed state: see Model.rawIndex.
        return (
          (model.#state as { rawIndexes?: readonly RawIndexDefinition[] })
            .rawIndexes ?? []
        );
      },
      get withoutRowid(): boolean {
        return (model.#state as { withoutRowid?: true }).withoutRowid === true;
      },
    };
    return this.#internal;
  }
}

export const model = <TShape extends DeclaredModelShape>(
  shape: TShape
): Model<InitialModelState<TShape>> =>
  new Model({
    compoundId: undefined,
    compoundUniques: undefined,
    tableName: undefined,
    indexes: [],
    omit: undefined,
    shape,
    ...classifyShape(shape),
  });

export type AnyModel = Model<any>;

/**
 * SQL table name for a model: hydrated name, then .map() tableName, then
 * the given fallback.
 */
export function getTableName(model: AnyModel, fallback = "unknown"): string {
  return model["~"].names.sql ?? stateOf(model).tableName ?? fallback;
}

/**
 * SQL column name for a field, resolved through the model's nameRegistry
 * (supports field reuse across models) with .map() and field-name fallbacks.
 */
export function getColumnName(model: AnyModel, fieldName: string): string {
  return model["~"].getFieldName(fieldName).sql;
}
