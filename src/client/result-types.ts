/**
 * Result Types for ORM Client
 *
 * Provides type inference for operation results based on select/include args.
 * Works directly with ModelState for full type context (including omit settings).
 */

import type { Model, ModelState } from "@schema/model";
import type { ModelShape } from "@schema/model/helper";
import type { AnyRelation } from "@schema/relation";
import type {
  Cardinality,
  JunctionModelOf,
  SlotMayBeEmpty,
  StateSlotOwner,
  TargetGetter,
  TargetKind,
  VariantEntries,
} from "@schema/relation/static-membership";
import type { Scalar, ScalarState } from "@schema/scalars";
import type { StandardSchemaV1 } from "@standard-schema/spec";
import type { Prettify } from "@validation";
import type {
  StateAlwaysOmittedKeys,
  StateDefaultOmit,
  StateDocumentKeys,
} from "@validation/model/core/projection";
import type { Decimal } from "@validation/primitives/decimal-value";
import type { EnumValues } from "@validation/primitives/enum";
import type { GeoPoint } from "@validation/primitives/geo-point-codec";

// =============================================================================
// SCALAR OUTPUT TYPE MAPPING
// =============================================================================

/**
 * Maps VibORM scalar types to their DATABASE RESULT types.
 * This is what the ORM returns after querying the database.
 *
 * Key difference from validation schema output:
 * - datetime/date/time: returns Date (not ISO string)
 * - json: inferred from custom schema if present, otherwise unknown
 * - enum: inferred from schema values
 */
type ScalarResultTypeMap = {
  string: string;
  int: number;
  number: number;
  // A decimal reads back as a fresh `Decimal` — the one exact value type, built
  // once per selected value at this boundary. A JS number could not carry what a
  // `NUMERIC(p,s)` column holds, and a string would make every comparison and
  // every sum the application's problem.
  decimal: Decimal;
  boolean: boolean;
  datetime: Date; // Database results are Date objects, not ISO strings
  date: Date;
  time: string; // Time-only value as "HH:MM:SS" string
  bigint: bigint;
  json: unknown;
  blob: Uint8Array;
  vector: number[];
  point: GeoPoint;
  enum: string;
};

/**
 * Extract the ScalarState from a Scalar using infer to preserve literal types.
 */
type ExtractScalarState<F> = F extends { "~": { state: infer S } }
  ? S extends ScalarState
    ? S
    : never
  : never;

/**
 * Get the base scalar type for a field, handling custom schemas.
 * For json/enum scalars with custom schemas, infer from the schema.
 * For datetime fields, always return Date (regardless of validation schema output).
 *
 * The enum arm reads the scalar's own `base` schema, so an enum's literal union
 * survives a relation read exactly as it does a direct one: this helper is
 * reached through the same `InferScalarOutput` on both paths.
 */
type GetScalarResultType<F extends Scalar> =
  ExtractScalarState<F> extends infer S
    ? S extends ScalarState
      ? S["type"] extends "json"
        ? S["schema"] extends StandardSchemaV1<any, infer O>
          ? O
          : unknown
        : S["type"] extends "enum"
          ? EnumValues<S["base"]>[number]
          : ScalarResultTypeMap[S["type"]]
      : unknown
    : unknown;

/**
 * Apply nullable wrapper based on scalar state.
 * Uses non-distributive check to handle boolean literals correctly.
 */
type ApplyNullable<T, Nullable> = [Nullable] extends [true] ? T | null : T;

/**
 * Apply array wrapper based on scalar state.
 * Uses non-distributive check to handle boolean literals correctly.
 */
type ApplyArray<T, IsArray> = [IsArray] extends [true] ? T[] : T;

/**
 * Infer the DATABASE RESULT type for a scalar.
 *
 * This is the canonical helper for inferring output types from scalars.
 * It correctly handles:
 * - All scalar types with proper DB result mapping (datetime → Date)
 * - Custom schemas for json/enum scalars
 * - Nullable scalars
 * - Array scalars
 *
 * @example
 * // For s.dateTime().nullable() → Date | null
 * // For s.string().array() → string[]
 * // For s.json().schema(z.object({...})) → { ... }
 */

export type InferScalarOutput<F extends Scalar> =
  ExtractScalarState<F> extends infer S
    ? S extends ScalarState
      ? ApplyNullable<
          ApplyArray<GetScalarResultType<F>, S["array"]>,
          S["nullable"]
        >
      : never
    : never;

// =============================================================================
// BATCH PAYLOAD
// =============================================================================

/**
 * Result for batch operations (createMany, updateMany, deleteMany)
 */
export interface BatchPayload {
  count: number;
}

// =============================================================================
// COUNT RESULT
// =============================================================================

/**
 * Result type for count operations
 * Supports select for per-field counts like Prisma: count({ select: { _all: true, name: true } })
 */
/** Literal selections are required; runtime choices expose optional fields. */
type SelectedFields<Selection, Fields> = {
  [K in keyof Selection & keyof Fields as Selection[K] extends true | object
    ? K
    : never]: Fields[K];
} & {
  [K in keyof Selection & keyof Fields as Selection[K] extends true | object
    ? never
    : Extract<Selection[K], true | object> extends never
      ? never
      : K]?: Fields[K];
};

type SelectedCountResult<Selection> = Prettify<
  SelectedFields<
    Selection,
    {
      [K in keyof Selection]: number;
    }
  >
>;

export type CountResultType<
  Args,
  Selected = Args extends { select: infer Selection }
    ? SelectedCountResult<Selection>
    : never,
> = Args extends { select: unknown }
  ? keyof Selected extends never
    ? number
    : Selected
  : number;

// =============================================================================
// MODEL STATE HELPERS
// =============================================================================

/**
 * The non-recursive part of a model that result inference can compare safely.
 *
 * Full `Model` equality walks relation getters and collapses mutually-recursive
 * model consts. These two key sets identify the usual case without touching any
 * scalar implementation, external schema, or relation target. There are two,
 * not three, because a model now holds ONE relation map across both target
 * domains (§5.2).
 */
export type ModelResultSurface<M extends Model<any>> =
  M extends Model<infer S>
    ? readonly [
        Extract<keyof S["scalars"], string>,
        Extract<keyof S["relations"], string>,
      ]
    : never;

type SameKeySet<Left, Right> = [Exclude<Left, Right>] extends [never]
  ? [Exclude<Right, Left>] extends [never]
    ? true
    : false
  : false;

type IsUsableModelResultSurface<Surface> = [Surface] extends [never]
  ? false
  : Surface extends readonly [infer Scalars, infer Relations]
    ? string extends Scalars
      ? false
      : string extends Relations
        ? false
        : true
    : false;

/** Exact equality for the two shallow key sets above. */
export type SameModelResultSurface<Left, Right> =
  IsUsableModelResultSurface<Left> extends true
    ? IsUsableModelResultSurface<Right> extends true
      ? Left extends readonly [infer LS, infer LR]
        ? Right extends readonly [infer RS, infer RR]
          ? SameKeySet<LS, RS> extends true
            ? SameKeySet<LR, RR>
            : false
          : false
        : false
      : false
    : false;

/**
 * The shallow surfaces of the models whose rows a client's rules can hide
 * from a relation read (`ClientRowsContext`, ./types.ts). It rides the same
 * result context as the omission defaults, as one more member of the union.
 */
export interface ClientHiddenContext<Surfaces> {
  readonly hidden: Surfaces;
}

/**
 * `null` where a relation read can find this target hidden, and nothing
 * otherwise. Models are compared by their shallow surface, as the omission
 * defaults are: a target that shares its surface with a hidden model widens
 * with it, and a surface too wide to compare widens too, both on the `| null`
 * side. It distributes over the context, so a client whose rules filter nothing never
 * resolves a target, and TypeScript measures the context parameter of every
 * result type through it cheaply: the `[Hidden] extends [never]` form it
 * replaces cost the schema-only floor 33,535 types (measured, U7 repair).
 */
type HiddenTargetNull<
  R extends AnyRelation,
  Context,
> = Context extends ClientHiddenContext<infer Hidden>
  ? true extends HidesTarget<R, Hidden>
    ? null
    : never
  : never;

type HidesTarget<R extends AnyRelation, Hidden> = Hidden extends unknown
  ? IsUsableModelResultSurface<Hidden> extends false
    ? true
    : MatchesSurface<TargetSurfaces<R>, Hidden>
  : never;

type MatchesSurface<Surface, Hidden> = Surface extends unknown
  ? IsUsableModelResultSurface<Surface> extends false
    ? true
    : SameModelResultSurface<Surface, Hidden>
  : never;

/** The shallow surface of each model a relation can target. */
type TargetSurfaces<R extends AnyRelation> =
  IsVariantTarget<R> extends true
    ? ModelResultSurface<GetPolymorphicTarget<R, PolymorphicPublicTypes<R>>>
    : ModelResultSurface<GetTargetModel<R>>;

/** One configured model's compact, client-owned result default. */
export interface ClientResultOmitEntry<Surface, Omission, Unique> {
  readonly surface: Surface;
  readonly omission: Omission;
  readonly unique: Unique;
}

/** Named boundary so TypeScript can cache the carrier during result recursion. */
export interface ClientResultOmitContext<Entries> {
  readonly entries: Entries;
}

type EntrySurface<Entry> =
  Entry extends ClientResultOmitEntry<infer Surface, unknown, unknown>
    ? Surface
    : never;

type MatchingClientOmitEntries<
  M extends Model<any>,
  Context,
  Entries = Context extends ClientResultOmitContext<infer E> ? E : never,
> = M extends unknown
  ? Entries extends unknown
    ? true extends SameModelResultSurface<
        ModelResultSurface<M>,
        EntrySurface<Entries>
      >
      ? Entries
      : never
    : never
  : never;

type IsUnion<T, Whole = T> = T extends Whole
  ? [Whole] extends [T]
    ? false
    : true
  : never;

type HasMultipleModelResultSurfaces<
  M extends Model<any>,
  WholeSurface = ModelResultSurface<M>,
> = M extends unknown
  ? SameModelResultSurface<ModelResultSurface<M>, WholeSurface> extends true
    ? false
    : true
  : never;

type EntryOmission<Entry> =
  Entry extends ClientResultOmitEntry<unknown, infer Omission, unknown>
    ? Omission
    : never;

type EntryUnique<Entry> =
  Entry extends ClientResultOmitEntry<unknown, unknown, infer Unique>
    ? Unique
    : never;

type PossibleOmitKeys<Entry> = Entry extends unknown
  ? keyof Exclude<EntryOmission<Entry>, undefined>
  : never;

type SoftenedResolvedOmit<Keys extends PropertyKey> = [Keys] extends [never]
  ? undefined
  : { [K in Keys]: boolean };

/**
 * Resolve a nested target's client default without comparing model graphs.
 *
 * A unique shallow surface identifies the configured model exactly. When two
 * schema models have the same surface, the current public types contain no
 * nominal identity that can distinguish their runtime objects. In that case,
 * every possibly omitted field becomes a widened boolean; `ApplyOmit` renders
 * it optional, which is honest in both runtime worlds.
 */
type ResolveClientOmit<
  M extends Model<any>,
  Context,
  Matches = MatchingClientOmitEntries<M, Context>,
  AmbiguousKeys extends PropertyKey = PossibleOmitKeys<Matches>,
> = [Context] extends [never]
  ? undefined
  : [Matches] extends [never]
    ? undefined
    : true extends HasMultipleModelResultSurfaces<M>
      ? SoftenedResolvedOmit<AmbiguousKeys>
      : true extends IsUnion<EntryOmission<Matches>>
        ? SoftenedResolvedOmit<AmbiguousKeys>
        : false extends EntryUnique<Matches>
          ? SoftenedResolvedOmit<AmbiguousKeys>
          : EntryOmission<Matches>;

/** Get the target model itself without resolving its recursive state. */
export type GetTargetModel<R extends AnyRelation> =
  TargetGetter<R> extends () => infer Target
    ? Target extends Model<any>
      ? Target
      : never
    : never;

/**
 * Get the target model's state from a relation
 */
type GetTargetModelState<R extends AnyRelation> =
  GetTargetModel<R> extends infer T
    ? T extends Model<infer S>
      ? S extends ModelState
        ? S
        : never
      : never
    : never;

/**
 * Infer the output type for a model, respecting omit settings.
 * Uses InferScalarOutput for correct DB result types (e.g., Date for datetime).
 * A view's row also carries its JSON columns, as its declared query returns
 * them.
 */
export type InferModelOutput<S extends ModelState> = S extends {
  readonly view: object;
}
  ? ViewModelOutput<S>
  : [StateAlwaysOmittedKeys<S>] extends [never]
    ? {
        [K in keyof S["scalars"]]: S["scalars"][K] extends Scalar
          ? InferScalarOutput<S["scalars"][K]>
          : never;
      }
    : Omit<
        {
          [K in keyof S["scalars"]]: S["scalars"][K] extends Scalar
            ? InferScalarOutput<S["scalars"][K]>
            : never;
        },
        StateAlwaysOmittedKeys<S>
      >;

/** A view's row: its scalars, then its JSON columns (a view omits nothing). */
type ViewModelOutput<S extends ModelState> = {
  [K in keyof S["scalars"] | DocumentKeys<S>]: K extends keyof S["scalars"]
    ? S["scalars"][K] extends Scalar
      ? InferScalarOutput<S["scalars"][K]>
      : never
    : ViewDocument<S, K>;
};

/** A view's JSON columns, by name (`ViewDocumentKeys`); a table has none. */
type DocumentKeys<S extends ModelState> = StateDocumentKeys<S>;

/**
 * A view's JSON column `K`: its declared query's own result for that key on
 * its source (`OperationResult` of `findMany`, one row), which is the
 * document the source read carries and the engine decodes the column as.
 */
type ViewDocument<S extends ModelState, K> = S extends {
  readonly view: {
    readonly source: Model<infer Source extends ModelState>;
    readonly query: infer Query;
  };
}
  ? ViewSourceRow<Source, Query>[K & keyof ViewSourceRow<Source, Query>]
  : never;

/** One row of a view's declared query on its source, a source view's columns included. */
type ViewSourceRow<Source extends ModelState, Query> = InferSelectInclude<
  Source,
  Query
>;

// =============================================================================
// OMIT
// =============================================================================

/**
 * `omit` at the TYPE level.
 *
 * Three cases, mirroring what the runtime can and cannot know:
 *  - `true` — the key is gone;
 *  - `false` (or absent) — the key stays;
 *  - a widened `boolean` (a variable, a spread, `cond ? true : false`) — only
 *    the runtime decides, so the key becomes OPTIONAL rather than being guessed
 *    into one arm. Claiming it is present would be a lie exactly when the flag
 *    is `true`, which is the case a caller writes this for.
 *
 * Model-level `.omit()` never appears here: those fields are absent from
 * `InferModelOutput` already, and the `omit` schema has no key to name them
 * with (see `src/validation/model/core/projection.ts`).
 */
type DefinitelyOmittedKeys<O> = {
  [K in keyof O]: [O[K]] extends [true] ? K : never;
}[keyof O];

type MaybeOmittedKeys<O> = {
  [K in keyof O]: [O[K]] extends [true]
    ? never
    : [O[K]] extends [false]
      ? never
      : boolean extends O[K]
        ? K
        : never;
}[keyof O];

type ReduceOmit<T, O> = Omit<
  T,
  Extract<DefinitelyOmittedKeys<O> | MaybeOmittedKeys<O>, keyof T>
> &
  Partial<Pick<T, Extract<MaybeOmittedKeys<O>, keyof T>>>;

/**
 * An `omit` that MAY be absent decides nothing on its own, so every key it
 * names softens to a widened `boolean` — which {@link ReduceOmit} renders as an
 * OPTIONAL key, the same convention a widened flag already follows. It is the
 * spread idiom's other half: `{ ...(cond && { omit: { title: true } }) }` types
 * `omit` as optional, and promising `title` outright would be a lie exactly
 * when `cond` holds.
 */
type SoftenNodeOmit<O> = { [F in keyof O]: boolean };

export type ApplyOmit<T, O> = [O] extends [undefined]
  ? T
  : undefined extends O
    ? ReduceOmit<T, SoftenNodeOmit<Exclude<O, undefined>>>
    : ReduceOmit<T, O>;

/**
 * Layer a query-local omission over a configured client default, per field.
 * A local `false` restores one configured field; an optional local omission
 * softens only the fields whose runtime value remains undecided.
 */
export type MergeClientOmit<Default, Local> = [Default] extends [undefined]
  ? Local
  : [Local] extends [undefined]
    ? Default
    : undefined extends Local
      ? Prettify<
          Omit<Default, keyof Exclude<Local, undefined>> & {
            [F in keyof Exclude<Local, undefined>]: boolean;
          }
        >
      : Prettify<Omit<Default, keyof Local> & Local>;

/**
 * The value a node STATES under one projection key, or `undefined` when it
 * states none.
 *
 * INDEXED ACCESS, not `Node extends { omit: infer O }`: a conditional matches a
 * REQUIRED property, so it reads an OPTIONAL one — the exact shape TypeScript
 * gives the spread idiom, `{ ...(cond && { select: sel }) }` -> `{ select?: Sel }`
 * — as "no such key", and the key would silently decide nothing. Indexed access
 * reports it as `Sel | undefined`, which is the truth: only the runtime knows.
 *
 * An object with a string INDEX SIGNATURE states nothing, for the same reason
 * `NoExtraClauseKeys` (./types.ts) refuses to police one: it declares no spelled
 * key, and reading `Record<string, unknown>["select"]` as a projection would
 * turn every dynamically-built payload into the ambiguous arm.
 */
type NodeKey<Node, Key extends string> = string extends keyof Node
  ? undefined
  : Key extends keyof Node
    ? Node[Extract<Key, keyof Node>]
    : undefined;

/**
 * Exported so the client layer can keep this query-local value distinct from
 * its configured default: selected worlds apply only this value, while
 * unselected worlds merge both before reducing the result.
 */
export type NodeOmit<Node> = NodeKey<Node, "omit">;

/**
 * The parse boundary treats an explicitly-`undefined` key as an ABSENT key
 * (`src/validation/primitives/object.ts`), which is what makes the
 * spread-an-optional idiom work; so `{ select: undefined }` and `{}` are the
 * same payload, and this helper reports them the same way.
 */
export type NodeSelect<Node> = NodeKey<Node, "select">;

export type NodeInclude<Node> = NodeKey<Node, "include">;

/** The public recurrence request stated by one admitted relation node. */
type NodeRecurse<Node> = NodeKey<Node, "recurse">;

/** The two keys of a polymorphic COLLECTION projection envelope. */
type NodeOnly<Projection> = NodeKey<Projection, "only">;
type NodeVariants<Projection> = NodeKey<Projection, "variants">;

/**
 * The model that OWNS one asking slot, reconstructed from the state result
 * inference already carries.
 *
 * `Model<State>` is the identity `s.model(...)` returns for that exact state,
 * which is what the static membership projection compares getters against. It
 * is not a second model concept: it is the same type, spelled from the half of
 * it these mapped types thread.
 */
/** The model whose slots `S` reads: a view reads its source table's. */
type SourceModelOf<S extends ModelState> = StateSlotOwner<S, Model<S>>;

/** Does this relation name variants rather than one model? */
type IsVariantTarget<R extends AnyRelation> =
  TargetKind<R> extends "variants" ? true : false;

/** The configured target model at one public discriminator. */
type GetPolymorphicTarget<
  R extends AnyRelation,
  PublicType extends PropertyKey,
> = PublicType extends keyof VariantEntries<R>
  ? VariantEntries<R>[PublicType] extends { readonly getter: infer Getter }
    ? Getter extends () => infer Target
      ? Target extends Model<any>
        ? Target
        : never
      : never
    : never
  : never;

type PolymorphicPublicTypes<R extends AnyRelation> = Extract<
  keyof VariantEntries<R>,
  string
>;

// =============================================================================
// RELATION RESULT
// =============================================================================

/**
 * Result for a relation when included
 * - To-many relations return arrays
 * - To-one relations return single objects (nullable if optional)
 */
/**
 * The relation's cardinality wrapper, applied to an already-built element type
 * (plan §8.1's `RelationResult`): a to-many slot is an array, and a singular
 * slot is nullable unless the static membership projection PROVES it cannot be
 * empty. `SlotMayBeEmpty` answering a widened `boolean` therefore reads as
 * nullable, which is the safe direction — the promise "this is always present"
 * is the one that breaks callers.
 *
 * The asking key travels with the relation. Dropping it would let a self
 * relation select its own declaration as its inverse (§8.1 step 2).
 */
type WrapRelation<
  S extends ModelState,
  K,
  R extends AnyRelation,
  T,
> = Cardinality<R> extends "many"
  ? T[]
  : SlotMayBeEmpty<SourceModelOf<S>, K, R> extends false
    ? T
    : T | null;

type WrapRelationNode<S extends ModelState, K, R extends AnyRelation, T> = [
  T,
] extends [never]
  ? never
  : WrapRelation<S, K, R, T>;

/**
 * A singular slot whose target the client's rules can hide reads `null` when
 * it is hidden, whatever the membership proves about the stored reference.
 * Applied beside {@link WrapRelation}, never inside it: a recursive slot is
 * always a self relation, which may be empty already (CM002), so only the
 * outer slot of a node ever needs it.
 */
type OrHidden<T, R extends AnyRelation, ClientDefaults> = [T] extends [never]
  ? never
  : Cardinality<R> extends "many"
    ? T
    : T | HiddenTargetNull<R, ClientDefaults>;

/**
 * One finite named wrapper for an ordinary inferred node. The wrapper recurs
 * only through its relation property, so the ordinary projection is inferred
 * once rather than expanded once per requested depth. The repeated key is
 * wrapped by {@link WrapRelation}, the same cardinality and emptiness rule as
 * the outer slot, and its arguments are the same at every level.
 */
type RecursiveRelationNode<
  Node,
  S extends ModelState,
  K,
  R extends AnyRelation,
  Exhaustive extends boolean,
> = Node &
  (Exhaustive extends true
    ? {
        [Field in Extract<K, PropertyKey>]: WrapRelation<
          S,
          K,
          R,
          RecursiveRelationNode<Node, S, K, R, Exhaustive>
        >;
      }
    : {
        [Field in Extract<K, PropertyKey>]?: WrapRelation<
          S,
          K,
          R,
          RecursiveRelationNode<Node, S, K, R, Exhaustive>
        >;
      });

type IsExhaustiveRecurrence<Node> = [NodeRecurse<Node>] extends [
  { readonly depth: false },
]
  ? true
  : false;

type ApplyRecurrence<
  S extends ModelState,
  K,
  R extends AnyRelation,
  Node,
  Inferred,
> = [NodeRecurse<Node>] extends [undefined]
  ? Inferred
  : RecursiveRelationNode<Inferred, S, K, R, IsExhaustiveRecurrence<Node>>;

export type InferRelationResult<
  S extends ModelState,
  K,
  R extends AnyRelation,
  ClientDefaults = never,
> = OrHidden<
  WrapRelation<
    S,
    K,
    R,
    ApplyOmit<
      InferModelOutput<GetTargetModelState<R>>,
      MergeClientOmit<
        StateDefaultOmit<GetTargetModelState<R>>,
        ResolveClientOmit<GetTargetModel<R>, ClientDefaults>
      >
    >
  >,
  R,
  ClientDefaults
>;

type InferPolymorphicTargetVariant<
  Target extends Model<any>,
  Override,
  ClientDefaults,
> = Target extends Model<infer TargetState>
  ? TargetState extends ModelState
    ? Override extends true
      ? ApplyOmit<
          InferModelOutput<TargetState>,
          MergeClientOmit<
            StateDefaultOmit<TargetState>,
            ResolveClientOmit<Target, ClientDefaults>
          >
        >
      : Override extends object
        ? InferSelectInclude<
            TargetState,
            Override,
            NodeSelect<Override>,
            MergeClientOmit<
              ResolveClientOmit<Target, ClientDefaults>,
              NodeOmit<Override>
            >,
            ClientDefaults
          >
        : ApplyOmit<
            InferModelOutput<TargetState>,
            MergeClientOmit<
              StateDefaultOmit<TargetState>,
              ResolveClientOmit<Target, ClientDefaults>
            >
          >
    : never
  : never;

/**
 * One configured polymorphic target. A missing projection key does not filter
 * that discriminator; it keeps the target model's default scalar output.
 */
type InferPolymorphicVariant<
  R extends AnyRelation,
  PublicType extends PolymorphicPublicTypes<R>,
  Override,
  ClientDefaults,
> = GetPolymorphicTarget<R, PublicType> extends infer Target
  ? Target extends Model<any>
    ? InferPolymorphicTargetVariant<Target, Override, ClientDefaults>
    : never
  : never;

type PolymorphicProjectionAt<
  Projection,
  PublicType extends PropertyKey,
> = PublicType extends keyof Projection ? Projection[PublicType] : undefined;

/**
 * One arm out of a collection's `variants` container.
 *
 * The `Exclude` + re-added `undefined` is not decoration: `PolymorphicProjectionAt`
 * distributes over the KEY, not over the container, and `keyof (X | undefined)`
 * is `never` — so a container that MAY be undefined would answer `undefined`
 * for every arm, i.e. "no projection stated", i.e. the full default row. That
 * is the unsafe direction: the runtime may well apply the projection and return
 * fewer columns than the type promised.
 *
 * Splitting the container instead hands `InferPolymorphicTargetVariant` a
 * `Configured | undefined` override, which it already distributes into
 * `Selected | Default` — the honest union a caller in this position narrows.
 */
type PolymorphicArmAt<Variants, PublicType extends PropertyKey> =
  | PolymorphicProjectionAt<Exclude<Variants, undefined>, PublicType>
  | (undefined extends Variants ? undefined : never);

/**
 * Exhaustive direct polymorphic result. Projection objects override individual
 * targets; omitted targets remain in the union with their default projection.
 */
type PolymorphicVariants<
  R extends AnyRelation,
  Projection = undefined,
  ClientDefaults = never,
> = {
  [PublicType in PolymorphicPublicTypes<R>]: {
    readonly type: PublicType;
    readonly data: InferPolymorphicVariant<
      R,
      PublicType,
      PolymorphicProjectionAt<Projection, PublicType>,
      ClientDefaults
    >;
  };
}[PolymorphicPublicTypes<R>];

/**
 * The variants a COLLECTION projection can still produce, after `only`.
 *
 * The two `undefined` tests are ordered, and the order is the whole point:
 *
 *  - `[Only] extends [undefined]` — the key is ABSENT (or the payload has an
 *    index signature, which states nothing). Every variant survives.
 *  - `undefined extends Only` — the key MAY be undefined, the shape real code
 *    produces (`only: cond ? ["post"] : undefined`, or a forwarded optional
 *    property). Only the runtime knows, so nothing is narrowed. This MUST be
 *    tested BEFORE the element extraction: `readonly ["post"] | undefined`
 *    matches `readonly (infer T)[]` on its defined member and would otherwise
 *    narrow to `"post"` on a call that may not narrow at all.
 *  - the tuple/array case narrows to the named members.
 *  - anything else (a `string[]` built at runtime, an unresolvable generic)
 *    narrows nothing, which is the honest answer.
 */
type AllowedPublicTypes<R extends AnyRelation, Only> = [Only] extends [
  undefined,
]
  ? PolymorphicPublicTypes<R>
  : undefined extends Only
    ? PolymorphicPublicTypes<R>
    : Only extends readonly (infer T)[]
      ? Extract<T, PolymorphicPublicTypes<R>>
      : PolymorphicPublicTypes<R>;

/**
 * One element of a collection result: the same `{ type, data }` envelope the
 * to-one slot produces, but reached through `variants` rather than through the
 * projection's top level — which is what lets a public variant literally named
 * `only` or `variants` keep working.
 */
type PolymorphicCollectionVariants<
  R extends AnyRelation,
  Projection,
  ClientDefaults,
> = {
  [PublicType in AllowedPublicTypes<R, NodeOnly<Projection>>]: {
    readonly type: PublicType;
    readonly data: InferPolymorphicVariant<
      R,
      PublicType,
      PolymorphicArmAt<NodeVariants<Projection>, PublicType>,
      ClientDefaults
    >;
  };
}[AllowedPublicTypes<R, NodeOnly<Projection>>];

/**
 * CARDINALITY FIRST, through the same reader both target domains use — never by
 * testing `state.cardinality` inline, so one rule governs both levels.
 *
 * A collection is NEVER `| null`: an empty collection is `[]`, and `.optional()`
 * is unspellable on a collection state precisely so emptiness has one reading.
 * The singular arm asks the SAME `SlotMayBeEmpty` an ordinary slot asks; for a
 * variant target that projection is exactly the declared `.optional()` (§8.1).
 *
 * The array wrapper is applied UNCONDITIONALLY, outside `WrapRelationNode`'s
 * never-collapse. `only: []` legitimately produces a `never` element union, and
 * collapsing that to `never` would type a call that returns a fresh empty array
 * as returning nothing at all; `readonly never[]` is the shape that matches.
 */
export type InferPolymorphicResult<
  S extends ModelState,
  K,
  R extends AnyRelation,
  Projection = undefined,
  ClientDefaults = never,
> = Cardinality<R> extends "many"
  ? readonly PolymorphicCollectionVariants<R, Projection, ClientDefaults>[]
  : SlotMayBeEmpty<SourceModelOf<S>, K, R> extends false
    ?
        | PolymorphicVariants<R, Projection, ClientDefaults>
        | HiddenTargetNull<R, ClientDefaults>
    : PolymorphicVariants<R, Projection, ClientDefaults> | null;

// =============================================================================
// SELECT/INCLUDE RESULT INFERENCE
// =============================================================================

/**
 * Infer result from select/include args
 * - select: ONLY returns selected fields
 * - include: returns base model + included relations
 * - neither: returns base model output
 *
 * The dispatch is on the select VALUE, not on key presence. `{ select: undefined }`
 * is the spread-an-optional idiom collapsed to a literal `undefined`, and the
 * parse boundary hands the engine a payload with no projection at all — so it
 * returns the full default row, exactly like `{}`. Reading it as "a selection of
 * nothing" typed that call `{}`, and `rows[0].id` stopped compiling on a call
 * that returns `id` at runtime.
 *
 * `select` + `include` is refused only when both keys carry values. `omit`
 * composes with either projection mode: in the selected world it subtracts
 * from the selected shape; in the unselected world it subtracts from the
 * default scalar shape.
 */
export type InferSelectInclude<
  S extends ModelState,
  Args,
  Selection = NodeSelect<Args>,
  UnselectedOmit = NodeOmit<Args>,
  ClientDefaults = never,
> = [Selection] extends [undefined]
  ? InferUnselectedRow<S, Args, UnselectedOmit, ClientDefaults>
  : undefined extends Selection
    ? // Only the runtime value decides, so the result is the honest UNION of
      // both worlds — the same ambiguous arm `BulkWriteResult` takes for
      // `updateMany({ select: maybeSelect })`. Collapsing it to the full row
      // (which is what reading the key's PRESENCE did) claimed every column on a
      // call that returns one; collapsing it to the projection would claim the
      // opposite. A caller in this position narrows, which is exactly the choice
      // they deferred to runtime.
        | InferUnselectedRow<S, Args, UnselectedOmit, ClientDefaults>
        | InferSelectedRow<
            S,
            Args,
            Exclude<Selection, undefined>,
            ClientDefaults
          >
    : InferSelectedRow<S, Args, Selection, ClientDefaults>;

/**
 * The row a node returns in the world where its `select` carries a value.
 *
 * `select` is exclusive with `include`, so a definite include makes this world
 * impossible. A local `omit` is different: it subtracts from the selected
 * result. Keys outside the selected shape have no effect.
 */
type InferSelectedRow<
  S extends ModelState,
  Args,
  Selection,
  ClientDefaults,
> = undefined extends NodeInclude<Args>
  ? InferSelectResult<S, Selection, NodeOmit<Args>, ClientDefaults>
  : never;

/**
 * The row a node returns when it states no `select`: the model's own output,
 * plus whatever `include` adds, reduced by the node's `omit`.
 *
 * An `include` that MAY be absent is read as ABSENT — the common ground of both
 * worlds — while a MAYBE `omit` softens instead (`ApplyOmit`). The asymmetry is
 * the direction of the lie: `include` only ADDS keys, so promising the smaller
 * row promises nothing that is missing at runtime, and the caller who wants the
 * relation spells the `include` definitely; `omit` REMOVES them, so reading a
 * maybe-omit as absent would promise a column the runtime may have dropped.
 */
type InferUnselectedRow<
  S extends ModelState,
  Args,
  Omission = NodeOmit<Args>,
  ClientDefaults = never,
  EffectiveOmit = MergeClientOmit<StateDefaultOmit<S>, Omission>,
> = undefined extends NodeInclude<Args>
  ? ApplyOmit<InferModelOutput<S>, EffectiveOmit>
  : ApplyOmit<
      InferIncludeResult<S, NodeInclude<Args>, ClientDefaults>,
      EffectiveOmit
    >;

/**
 * Result when select is provided - ONLY selected fields are returned
 */
export type InferSelectResult<
  S extends ModelState,
  Selection,
  Omission = undefined,
  ClientDefaults = never,
> = Prettify<
  ApplyOmit<
    InferSelectedFields<S, Selection, ClientDefaults> &
      InferRelationCountSelection<S, Selection>,
    Omission
  > &
    InferDistanceSelection<S, Selection, Omission>
>;

/**
 * ONE mapped type over the model's shape, dispatching per member on TARGET KIND.
 *
 * There is no second polymorphic pass any more: both target domains live in the
 * one relation map (§5.2), and what still differs is only the ELEMENT shape a
 * variant slot produces — a discriminated `{ type, data }` union reached through
 * its own projection envelope. Splitting the map again here would put the same
 * key through two mapped types and let their guards drift apart.
 */
type InferSelectedFields<
  S extends ModelState,
  Selection,
  ClientDefaults,
> = SelectedFields<
  Selection,
  {
    [K in keyof Selection &
      (
        | keyof S["shape"]
        | "_aggregate"
        | "_relevance"
        | "_score"
        | "_distance"
        | DocumentKeys<S>
      ) as K extends keyof S["shape"]
      ? S["shape"][K] extends Scalar
        ? true extends Selection[K]
          ? K
          : never
        : K
      : K extends "_relevance" | "_score" | "_distance"
        ? true extends Selection[K]
          ? K
          : never
        : K]: K extends keyof S["shape"]
      ? S["shape"][K] extends Scalar
        ? InferScalarOutput<S["shape"][K]>
        : S["shape"][K] extends AnyRelation
          ? InferSelectedRelation<
              S,
              K,
              S["shape"][K],
              Selection[K],
              ClientDefaults
            >
          : never
      : NonShapeMember<S, K, Selection[K]>;
  }
>;

type NonShapeMember<S extends ModelState, K, Value> = K extends
  | "_relevance"
  | "_score"
  ? number
  : K extends "_distance"
    ? number | null
    : K extends DocumentKeys<S>
      ? ViewDocument<S, K>
      : RelationAggregatesResult<S, Value>;

/** One selected relation member, per target kind then per projection value. */
type InferSelectedRelation<
  S extends ModelState,
  K,
  R extends AnyRelation,
  Projection,
  ClientDefaults,
> = IsVariantTarget<R> extends true
  ? Projection extends true
    ? InferPolymorphicResult<S, K, R, undefined, ClientDefaults>
    : Projection extends object
      ? InferPolymorphicResult<S, K, R, Projection, ClientDefaults>
      : never
  : Projection extends true
    ? InferRelationResult<S, K, R, ClientDefaults>
    : Projection extends object
      ? InferRelationNodeResult<S, K, R, Projection, ClientDefaults>
      : never;

type VectorScalarFieldKeys<S extends ModelState> = {
  [K in keyof S["shape"]]: S["shape"][K] extends Scalar
    ? [ExtractScalarState<S["shape"][K]>] extends [ScalarState<"vector">]
      ? K
      : never
    : never;
}[keyof S["shape"]];

type PointScalarFieldKeys<S extends ModelState> = {
  [K in keyof S["shape"]]: S["shape"][K] extends Scalar
    ? [ExtractScalarState<S["shape"][K]>] extends [ScalarState<"point">]
      ? K
      : never
    : never;
}[keyof S["shape"]];

type NullableDistanceScalarFieldKeys<S extends ModelState> = {
  [K in DistanceScalarFieldKeys<S>]: S["shape"][K] extends Scalar
    ? ExtractScalarState<S["shape"][K]>["nullable"] extends true
      ? K
      : never
    : never;
}[DistanceScalarFieldKeys<S>];

type DistanceScalarFieldKeys<S extends ModelState> =
  | VectorScalarFieldKeys<S>
  | PointScalarFieldKeys<S>;

type SelectedDistanceKeys<S extends ModelState, Selection> = {
  [K in keyof Selection & DistanceScalarFieldKeys<S>]: Selection[K] extends {
    _distance: unknown;
  }
    ? K
    : never;
}[keyof Selection & DistanceScalarFieldKeys<S>];

type SelectedDistanceSources<S extends ModelState, Selection> = {
  [K in SelectedDistanceKeys<S, Selection>]: true;
};

type RemainingDistanceSources<
  S extends ModelState,
  Selection,
  Omission,
> = ApplyOmit<SelectedDistanceSources<S, Selection>, Omission>;

type RequiredKeys<T> = {
  [K in keyof T]-?: Record<never, never> extends Pick<T, K> ? never : K;
}[keyof T];

type CosineDistanceKeys<S extends ModelState, Selection> = {
  [K in keyof Selection & VectorScalarFieldKeys<S>]: Selection[K] extends {
    _distance: { metric: infer Metric };
  }
    ? "cosine" extends Metric
      ? K
      : never
    : never;
}[keyof Selection & VectorScalarFieldKeys<S>];

type DistanceValueForSources<
  S extends ModelState,
  Sources,
  Selection,
> = Extract<
  keyof Sources,
  NullableDistanceScalarFieldKeys<S> | CosineDistanceKeys<S, Selection>
> extends never
  ? number
  : number | null;

type InferDistanceSelection<
  S extends ModelState,
  Selection,
  Omission = undefined,
  Remaining = RemainingDistanceSources<S, Selection, Omission>,
> = [keyof Remaining] extends [never]
  ? Record<never, never>
  : [RequiredKeys<Remaining>] extends [never]
    ? { _distance?: DistanceValueForSources<S, Remaining, Selection> }
    : { _distance: DistanceValueForSources<S, Remaining, Selection> };

/**
 * To-many (list) relation keys — the exact set Prisma's `_count: true`
 * shorthand expands to (`<Model>CountOutputType` holds only list relations).
 *
 * ONE rule for both target domains: a variant collection is a list relation by
 * every reading that matters here — it holds many rows and it has a count.
 */
type ToManyRelationKeys<S extends ModelState> = {
  [K in keyof S["relations"]]: S["relations"][K] extends AnyRelation
    ? Cardinality<S["relations"][K]> extends "many"
      ? K
      : never
    : never;
}[keyof S["relations"]];

/**
 * The relation keys the EXPLICIT `_count: { select: … }` form may name.
 *
 * A deliberate superset of Prisma's, minus one cell: a variant SINGULAR slot's
 * `countFilter` family is a named refusal, so naming it must not compile either.
 * An ordinary singular relation stays nameable, as it is today.
 */
type CountableRelationKeys<S extends ModelState> = {
  [K in keyof S["relations"]]: S["relations"][K] extends AnyRelation
    ? IsVariantTarget<S["relations"][K]> extends true
      ? Cardinality<S["relations"][K]> extends "many"
        ? K
        : never
      : K
    : never;
}[keyof S["relations"]];

type InferRelationCountSelection<
  S extends ModelState,
  Selection,
> = Selection extends { _count: { select: infer CountSelection } }
  ? {
      _count: {
        [K in keyof CountSelection &
          CountableRelationKeys<S> as CountSelection[K] extends true | object
          ? K
          : never]: number;
      };
    }
  : Selection extends { _count: true }
    ? { _count: { [K in ToManyRelationKeys<S>]: number } }
    : Record<never, never>;

/**
 * `_aggregate: { posts: { _sum: { views: true } } }` → `{ _aggregate: { posts:
 * { _sum: { views: number | null } } } }`: each entry is typed as the target
 * model's own `aggregate` result for the same selection, which is what the
 * engine decodes it with. Admission admits an entry on a to-many relation
 * only, so a key that is not one never reaches a value here.
 *
 * `_aggregate` is one more key of the select and include mapped types, never
 * a conditional intersected beside them: that form cost the 50-model extended
 * client 6,400 more types (`tests/package/type-budgets.json`), this one none.
 */
type RelationAggregatesResult<S extends ModelState, Entries> = {
  [K in keyof Entries & keyof S["relations"] as Entries[K] extends object
    ? K
    : never]: S["relations"][K] extends AnyRelation
    ? AggregateResultType<
        GetTargetModelState<S["relations"][K]>["shape"],
        Entries[K]
      >
    : never;
};

/**
 * Result when include is provided - base result + included relations
 */
export type InferIncludeResult<
  S extends ModelState,
  Include,
  ClientDefaults = never,
> = Prettify<
  InferModelOutput<S> & {
    [K in keyof Include &
      (keyof S["relations"] | "_aggregate") as Include[K] extends true | object
      ? K
      : never]: K extends keyof S["relations"]
      ? S["relations"][K] extends AnyRelation
        ? InferSelectedRelation<
            S,
            K,
            S["relations"][K],
            Include[K],
            ClientDefaults
          >
        : never
      : RelationAggregatesResult<S, Include[K]>;
  } & InferRelationCountSelection<S, Include>
>;

/** What a node asks of its link row: `never` where it asks for nothing. */
type NodeLinkRow<Node> =
  NodeSelect<Node> extends {
    readonly $through: infer Asked;
  }
    ? Asked
    : NodeInclude<Node> extends { readonly $through: infer Asked }
      ? Asked
      : never;

/**
 * A node's row beside the columns its `$through` selects of the junction model.
 * Only a node that names the key reaches the junction model's type at all.
 */
type WithLinkRow<
  Source,
  K,
  R extends AnyRelation,
  Node,
  Row,
  ClientDefaults,
> = [NodeLinkRow<Node>] extends [never]
  ? Row
  : NodeLinkRow<Node> extends true | object
    ? JunctionModelOf<Source, K, R> extends infer M
      ? M extends Model<infer State>
        ? State extends ModelState
          ? Prettify<
              Row & {
                $through: NodeLinkRow<Node> extends true
                  ? ApplyOmit<
                      InferModelOutput<State>,
                      MergeClientOmit<
                        StateDefaultOmit<State>,
                        ResolveClientOmit<M, ClientDefaults>
                      >
                    >
                  : InferSelectInclude<
                      State,
                      NodeLinkRow<Node>,
                      NodeSelect<NodeLinkRow<Node>>,
                      never,
                      ClientDefaults
                    >;
              }
            >
          : Row
        : Row
      : Row
    : Row;

/**
 * A relation node in `select`/`include` position: `{ select }`, `{ include }`,
 * `{ omit }`, pagination-only (`{ where, take, … }`), or any combination the
 * parse boundary accepts. A selected node applies its local omit after the
 * selection. An unselected node applies it to the default/include shape.
 * Pagination-only nodes fall through to the full relation payload.
 */
type InferRelationNodeResult<
  S extends ModelState,
  K,
  R extends AnyRelation,
  Node,
  ClientDefaults = never,
> = OrHidden<
  WrapRelationNode<
    S,
    K,
    R,
    ApplyRecurrence<
      S,
      K,
      R,
      Node,
      WithLinkRow<
        SourceModelOf<S>,
        K,
        R,
        Node,
        InferSelectInclude<
          GetTargetModelState<R>,
          Node,
          NodeSelect<Node>,
          MergeClientOmit<
            ResolveClientOmit<GetTargetModel<R>, ClientDefaults>,
            NodeOmit<Node>
          >,
          ClientDefaults
        >,
        ClientDefaults
      >
    >
  >,
  R,
  ClientDefaults
>;

// =============================================================================
// AGGREGATE RESULT TYPES
// =============================================================================

/**
 * Extract scalar keys from a ModelShape
 */
type ScalarKeys<T extends ModelShape> = {
  [K in keyof T]: T[K] extends Scalar ? K : never;
}[keyof T];

/**
 * Infer base type from a scalar for aggregates.
 * Uses InferScalarOutput for correct DB result types.
 */
type InferScalarBase<F> = F extends Scalar ? InferScalarOutput<F> : never;

/** True when the scalar is a decimal, whose aggregates stay exact Decimals. */
type IsDecimalScalar<F> =
  ExtractScalarState<F> extends { type: "decimal" } ? true : false;

/**
 * Result type for aggregate operations
 * Dynamically typed based on which aggregates are requested
 *
 * THE RULE, and it is the RESULT PARSER's rule, not a guess:
 * `result-aggregate-parser.ts` marks `_sum` / `_min` / `_max` as `typed` and
 * decodes them through the FIELD'S OWN scalar decoder, so those three come back
 * spelled exactly like the column — `_sum` of an `s.bigInt()` is a `bigint`,
 * `_sum` of an `s.decimal({ precision, scale })` is an exact `Decimal`
 * (widened in precision, but still the field's scale). Only `_avg` takes the
 * widen-to-number path, and even it stays a `Decimal` for a decimal, because an
 * average of decimals is still a decimal — quantized to the field scale with
 * round-half-to-even.
 *
 * `_sum` used to be typed `number` for everything but a decimal, which made
 * `agg._sum.big * 2` type-check and then throw "Cannot mix BigInt and other
 * types" — and, worse, `agg._sum.big === 150` silently false. The decoder is the
 * half that is pinned behaviorally (tests/drivers/scalar-roundtrip-behavior.ts),
 * so the type follows it.
 */
export type AggregateResultType<T extends ModelShape, Args> = Prettify<
  SelectedFields<
    Args,
    {
      [K in keyof Args as K extends `_${string}`
        ? K
        : never]: K extends "_count"
        ? Args[K] extends boolean
          ? number
          : Args[K] extends object
            ? SelectedCountResult<Args[K]>
            : never
        : K extends "_sum"
          ? Args[K] extends object
            ? SelectedFields<
                Args[K],
                {
                  // Decoded through the field's own scalar: bigint -> bigint,
                  // decimal -> Decimal, int/number -> number.
                  [F in keyof Args[K]]:
                    | (F extends ScalarKeys<T> ? InferScalarBase<T[F]> : number)
                    | null;
                }
              >
            : never
          : K extends "_avg"
            ? Args[K] extends object
              ? SelectedFields<
                  Args[K],
                  {
                    // An average OF decimals is still a decimal; every other numeric
                    // widens to a JS number, bigint included.
                    [F in keyof Args[K]]:
                      | (F extends ScalarKeys<T>
                          ? IsDecimalScalar<T[F]> extends true
                            ? Decimal
                            : number
                          : number)
                      | null;
                  }
                >
              : never
            : K extends "_min" | "_max"
              ? Args[K] extends object
                ? SelectedFields<
                    Args[K],
                    {
                      [F in keyof Args[K]]: F extends ScalarKeys<T>
                        ? InferScalarBase<T[F]> | null
                        : never;
                    }
                  >
                : never
              : never;
    }
  >
>;

// =============================================================================
// GROUPBY RESULT TYPES
// =============================================================================

/**
 * The columns a `by` member grouped by a time step names: its keys that are
 * required and not `undefined` (a closer such as `jour?: never`, or a key
 * spelled `undefined`, names nothing; admission strips it). Distributive: for
 * a member typed as a union of arms, every arm's columns.
 */
export type NamedPeriodKeys<Member> = Member extends object
  ? {
      [P in keyof Member]-?: undefined extends Member[P] ? never : P;
    }[keyof Member]
  : never;

/** The columns every arm of a member names: those its rows surely have. */
type SurePeriodKeys<Member, All = NamedPeriodKeys<Member>> = Exclude<
  All,
  Member extends object ? Exclude<All, NamedPeriodKeys<Member>> : All
>;

type PeriodValue<F> = ExtractScalarState<F>["nullable"] extends true
  ? string | null
  : string;

/**
 * The fields the members of `by` grouped by a time step publish: the
 * period's first day as `YYYY-MM-DD`, the string an `s.date()` value is
 * written as, `null` too where the column is nullable (the rows with no
 * date). In a tuple each member is read on its own, so a column only some
 * arms of one member name may be absent from a row; the element type of an
 * array is the members it holds, each present.
 */
type GroupedPeriods<
  T extends ModelShape,
  B extends readonly unknown[],
> = number extends B["length"]
  ? PeriodFields<T, NamedPeriodKeys<B[number]>, never>
  : PeriodFields<
      T,
      { [I in keyof B]: SurePeriodKeys<B[I]> }[number],
      { [I in keyof B]: NamedPeriodKeys<B[I]> }[number]
    >;

type PeriodFields<T extends ModelShape, Sure, Named> = {
  [F in Sure & ScalarKeys<T> & keyof T]: PeriodValue<T[F]>;
} & {
  [F in Exclude<Named, Sure> & ScalarKeys<T> & keyof T]?: PeriodValue<T[F]>;
};

/**
 * Result type for groupBy operations
 * Includes the grouped-by fields plus any requested aggregates
 */
export type GroupByResultType<T extends ModelShape, Args> = Args extends {
  by: infer B;
}
  ? Prettify<
      // Grouped-by fields
      (B extends readonly (infer K)[]
        ? {
            [F in Extract<K, ScalarKeys<T> & keyof T>]: InferScalarBase<T[F]>;
          } & GroupedPeriods<T, B>
        : B extends ScalarKeys<T> & keyof T
          ? { [F in B]: InferScalarBase<T[F]> }
          : B extends object
            ? GroupedPeriods<T, [B]>
            : never) &
        // Aggregate fields
        AggregateResultType<T, Args>
    >
  : never;
