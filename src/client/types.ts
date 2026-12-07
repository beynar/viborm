import type { ClientSchema } from "@client/schema-links";
/**
 * Client Types
 *
 * Provides the typed Client interface for ORM operations.
 * All input types are inferred from schema validation.
 * All result types are inferred from result-types.ts.
 */

import type { PendingOperation } from "@query-engine/pending-operation";
import type { Model, ModelState } from "@schema/model";
import type { ModelShape } from "@schema/model/helper";
import type { AnyRelation } from "@schema/relation";
import type {
  Cardinality,
  JunctionModelOf,
  TargetKind,
  VariantEntries,
} from "@schema/relation/static-membership";
import type { Scalar, ScalarState, ScalarType } from "@schema/scalars";
import type { MaterializedView } from "@schema/view/facts";
import type { Prettify } from "@validation";
import type {
  ModelArgsSchemas,
  ModelCoreInput,
  ModelOperationInput,
  ModelOperationOutput,
} from "@validation/model";
import type { LinkWriteKeys } from "@validation/relations/helpers";
import type {
  ForeignKeyFilterRecurse,
  ForeignKeyRecurse,
  GraphFilterRecurse,
  GraphRecurse,
} from "@validation/relations/recurrence";
import type { DecimalUpdateOperationKeys } from "@validation/scalars";
import type {
  NoArguments,
  OperationArguments,
  StampedFieldNames,
  StampedFields,
} from "../extensions/contract";
import type { ModelResultFields } from "../extensions/result-types";
import type { VibORMConfig } from "./client";
import type { CachedProjectedOperations } from "./projected-types";
import type {
  AggregateResultType,
  ApplyOmit,
  BatchPayload,
  ClientHiddenContext,
  ClientResultOmitContext,
  ClientResultOmitEntry,
  CountResultType,
  GetTargetModel,
  GroupByResultType,
  InferScalarOutput,
  InferSelectInclude,
  MergeClientOmit,
  ModelResultSurface,
  NamedPeriodKeys,
  NodeInclude,
  NodeOmit,
  NodeSelect,
  SameModelResultSurface,
} from "./result-types";

export type Schema = Record<string, Model<any>>;

/**
 * Schema-only application types, keyed by the schema's model names.
 * Row uses the default scalar projection and respects schema-level omission;
 * client extensions and defaultOmit are not part of this schema-only view.
 * On a client whose extensions' rules filter rows, a to-one relation can read
 * `null` where these types say it cannot: use `ExtendedOperationResult`.
 */
export type InferDatabase<S extends Schema> = {
  [K in keyof S]: {
    Row: OperationResult<"findMany", S[K], Record<never, never>>[number];
    Create: ModelCoreInput<S[K], "create">;
    Update: ModelCoreInput<S[K], "update">;
    Where: ModelCoreInput<S[K], "where">;
    FindMany: OperationPayload<"findMany", S[K]>;
  };
};

export type Operations =
  | "findFirst"
  | "findMany"
  | "findUnique"
  | "create"
  | "createMany"
  | "update"
  | "updateMany"
  | "delete"
  | "deleteMany"
  | "findUniqueOrThrow"
  | "findFirstOrThrow"
  | "count"
  | "aggregate"
  | "groupBy"
  | "upsert"
  | "exist";

/**
 * Operations that can be cached (read-only operations)
 */
export type CacheableOperations =
  | "findFirst"
  | "findMany"
  | "findUnique"
  | "findUniqueOrThrow"
  | "findFirstOrThrow"
  | "count"
  | "aggregate"
  | "groupBy"
  | "exist";

/**
 * What a table's model is and a view's (`s.view`) is not: a view is read and
 * never written, so its delegate has the reads alone. A delegate asks it once
 * per schema key, in its value: a key set that depends on it (`[O in …]`), or
 * a delegate alias around it, makes every generic client signature compare
 * the whole delegate (TS2589 in `createClient`'s own body). Asked as "is a
 * table", a model of `any` state (a loose schema's) keeps every operation.
 */
export interface DeclaredTable {
  readonly "~": {
    readonly state: { readonly shape: unknown; readonly view?: undefined };
  };
}

/** A view whose query projects no key of its source: no key names a row. */
interface KeylessView {
  readonly "~": {
    readonly state: {
      readonly uniques: Record<string, never>;
      readonly compoundId: Record<string, never> | undefined;
      readonly compoundUniques: Record<string, never> | undefined;
    };
  };
}

/**
 * A view's operations: its reads, the unique ones only where it has a key.
 * The key set of a view's delegate, asked in the view arm of the per-key
 * {@link DeclaredTable} test, so a table never asks it.
 */
export type ViewOperations<M> = M extends KeylessView
  ? Exclude<CacheableOperations, "findUnique" | "findUniqueOrThrow">
  : CacheableOperations;

/** The options of a materialized view's `$refresh`. */
export interface RefreshOptions {
  readonly concurrently?: boolean;
}

/** What a materialized view's delegate has beside its reads. */
export interface ViewRefresh {
  /**
   * Recomputes the view's stored rows (PostgreSQL's `REFRESH MATERIALIZED
   * VIEW`), on the connection this client runs on: inside a transaction, in
   * it. `concurrently` does not block the view's readers, and needs a view
   * with a key. A database that stores no view's rows sends nothing. Sent
   * once, when first awaited, as an operation is. A key that is no option is
   * refused, in a held object as in a literal.
   */
  $refresh<Options extends RefreshOptions>(
    options?: Options &
      Record<Exclude<keyof Options, keyof RefreshOptions>, never>
  ): PromiseLike<void>;
}

/**
 * Operations that mutate data (not cacheable)
 */
export type MutationOperations =
  | "create"
  | "createMany"
  | "update"
  | "updateMany"
  | "delete"
  | "deleteMany"
  | "upsert";

/**
 * Extract shape from a Model - works with Model<any>
 */
type ExtractFields<M> =
  M extends Model<infer S>
    ? S extends { shape: infer F }
      ? F extends ModelShape
        ? F
        : ModelShape
      : ModelShape
    : ModelShape;

/**
 * Operation payload type - passes Model directly to args types
 * Each args type extracts what it needs internally from schema inference
 */
export type OperationPayload<
  O extends Operations,
  M extends Model<any>,
> = O extends "findMany"
  ? ModelOperationInput<M, "findMany">
  : O extends "findUnique"
    ? ModelOperationInput<M, "findUnique">
    : O extends "findFirst"
      ? ModelOperationInput<M, "findFirst">
      : O extends "create"
        ? ModelOperationInput<M, "create">
        : O extends "update"
          ? ModelOperationInput<M, "update">
          : O extends "delete"
            ? ModelOperationInput<M, "delete">
            : O extends "deleteMany"
              ? ModelOperationInput<M, "deleteMany">
              : O extends "upsert"
                ? ModelOperationInput<M, "upsert">
                : O extends "findUniqueOrThrow"
                  ? ModelOperationInput<M, "findUnique">
                  : O extends "findFirstOrThrow"
                    ? ModelOperationInput<M, "findFirst">
                    : O extends "count"
                      ? ModelOperationInput<M, "count">
                      : O extends "aggregate"
                        ? ModelOperationInput<M, "aggregate">
                        : O extends "groupBy"
                          ? ModelOperationInput<M, "groupBy">
                          : O extends "createMany"
                            ? ModelOperationInput<M, "createMany">
                            : O extends "updateMany"
                              ? ModelOperationInput<M, "updateMany">
                              : O extends "exist"
                                ? ModelOperationInput<M, "exist">
                                : never;

type OperationSchemaName<O extends Operations> = O extends "findUniqueOrThrow"
  ? "findUnique"
  : O extends "findFirstOrThrow"
    ? "findFirst"
    : O;

/** The Standard Schema that owns one public operation's payload language. */
export type OperationPayloadSchema<
  O extends Operations,
  M extends Model<any>,
> = ModelArgsSchemas<M>[Extract<
  OperationSchemaName<O>,
  keyof ModelArgsSchemas<M>
>];

/** The normalized value produced by an operation payload schema. */
export type ValidatedOperationPayload<
  O extends Operations,
  M extends Model<any>,
> = Exclude<
  ModelOperationOutput<
    M,
    Extract<OperationSchemaName<O>, keyof ModelArgsSchemas<M>>
  >,
  undefined
>;

/**
 * IMPLICIT RETURNING (maintainer decision D-1: `createManyAndReturn` /
 * `updateManyAndReturn` are removed, not aliased). A bulk write returns
 * `{ count }` unless the call carries a `select` or `omit`, in which case it
 * returns projected rows. The conditional stays zero-codegen: `Args` is
 * inferred from the call-site literal.
 *
 * The rule covers `deleteMany` too, which has no Prisma counterpart at all: the
 * rows come back as they are removed, so a caller no longer has to read-then-
 * delete and hope nothing moved in between.
 *
 * The runtime discriminant is
 * `args.select !== undefined || args.omit !== undefined` (routing.ts), so this
 * type discriminates on values, not key presence. The naked conditionals keep
 * every runtime world when either value may be `undefined`.
 */
type BulkWriteResult<
  S extends ModelState,
  Args,
  DefaultOmit = undefined,
  Selection = NodeSelect<Args>,
  Omission = NodeOmit<Args>,
> = Selection extends undefined
  ? Omission extends undefined
    ? BatchPayload
    : BulkProjectionRows<S, undefined, MergeClientOmit<DefaultOmit, Omission>>
  : BulkProjectionRows<S, Selection, Omission>;

/** One row-returning bulk world, after both projection values are known. */
type BulkProjectionRows<S extends ModelState, Selection, Omission> = Prettify<
  InferSelectInclude<S, { select: Selection; omit: Omission }>
>[];

// =============================================================================
// CLIENT-LEVEL `omit`, AT THE TYPE LEVEL
// =============================================================================

/*
 * `defaultOmit()({ user: { passwordHash: true } })` is a DEFAULT the runtime
 * folds into an unselected node's `omit` before validation
 * (`applyClientOmit`, ./omit.ts). The types below apply that default only in
 * the same unselected result world; an explicit select uses the caller's local
 * omit alone.
 *
 * Threading it matters in one direction in particular: without it the runtime
 * drops the column while the type still promises a `string`, which is the lie
 * that survives review and reaches production.
 *
 * Nested results use a compact client-owned carrier made only from scalar,
 * relation, and polymorphic-relation key sets. It avoids the full structural
 * model comparison that collapses mutually-recursive consts. A unique surface
 * resolves exactly; an indistinguishable surface softens possibly omitted
 * fields to optional because the public model types carry no nominal identity.
 */

/** The private default-omit carrier, or `undefined` when the client has none. */
type ConfigOmit<C> = C extends unknown
  ? "omit" extends keyof C
    ? C[Extract<"omit", keyof C>]
    : undefined
  : never;

/**
 * Discard a record keyed by an INDEX SIGNATURE rather than by names.
 *
 * A schema-generic derived client may widen the private carrier to
 * `{ [model: string]: { [field: string]: boolean } }`. That names nothing.
 * Reading it as "every field of every model might be hidden" would make every
 * result key optional, so it is read as no default stated.
 */
type NamedOnly<O> = O extends unknown
  ? string extends keyof NonNullable<O>
    ? undefined
    : O
  : never;

/** The private carrier entry for one model key, `undefined` when none. */
type ModelOmitEntry<All, K extends PropertyKey> = All extends unknown
  ? [All] extends [undefined]
    ? undefined
    : K extends keyof All
      ? All[K]
      : undefined
  : never;

type PossibleOmitFieldKeys<O> = O extends unknown
  ? [O] extends [undefined]
    ? never
    : keyof O
  : never;

type PossibleOmitFieldValue<O, K extends PropertyKey> = O extends unknown
  ? [O] extends [undefined]
    ? false
    : K extends keyof O
      ? O[K]
      : false
  : never;

type NormalizePossibleOmit<O> = {
  [K in PossibleOmitFieldKeys<O>]: [PossibleOmitFieldValue<O, K>] extends [true]
    ? true
    : [PossibleOmitFieldValue<O, K>] extends [false]
      ? false
      : boolean;
};

/**
 * A default the type cannot pin down degrades to MAYBE, never to "no": every
 * field it could name becomes a widened `boolean`, which `ApplyOmit` renders as
 * an OPTIONAL key — the same convention a widened query-level flag already
 * follows. Reading an uncertain default as "absent" would claim a field is
 * present exactly when the config that hides it is in play.
 */
type SoftenOmit<O> = [O] extends [undefined]
  ? undefined
  : NormalizePossibleOmit<O>;

/** What this client hides by default for one model of its schema. */
export type ClientDefaultOmit<
  C extends VibORMConfig,
  K extends keyof ClientSchema<C>,
> = NamedOnly<SoftenOmit<ModelOmitEntry<NamedOnly<ConfigOmit<C>>, K>>>;

type ConfiguredOmitRecordKeys<O> = O extends unknown
  ? [O] extends [undefined]
    ? never
    : keyof O
  : never;

type ConfiguredOmitModelKeys<C extends VibORMConfig> = Extract<
  ConfiguredOmitRecordKeys<NamedOnly<ConfigOmit<C>>>,
  keyof ClientSchema<C>
>;

type ModelsWithResultSurface<
  C extends VibORMConfig,
  K extends keyof ClientSchema<C>,
> = {
  [Candidate in keyof ClientSchema<C>]: SameModelResultSurface<
    ModelResultSurface<ClientSchema<C>[K]>,
    ModelResultSurface<ClientSchema<C>[Candidate]>
  > extends true
    ? Candidate
    : never;
}[keyof ClientSchema<C>];

type HasUniqueResultSurface<
  C extends VibORMConfig,
  K extends keyof ClientSchema<C>,
> = SameModelResultSurface<
  ModelResultSurface<ClientSchema<C>[K]>,
  ModelResultSurface<ClientSchema<C>[K]>
> extends true
  ? [Exclude<ModelsWithResultSurface<C, K>, K>] extends [never]
    ? true
    : false
  : false;

type ClientRelationOmitEntries<C extends VibORMConfig> = {
  [K in ConfiguredOmitModelKeys<C>]: ClientResultOmitEntry<
    ModelResultSurface<ClientSchema<C>[K]>,
    ClientDefaultOmit<C, K>,
    HasUniqueResultSurface<C, K>
  >;
}[ConfiguredOmitModelKeys<C>];

type ClientRelationOmitContext<C extends VibORMConfig> = [
  ConfiguredOmitModelKeys<C>,
] extends [never]
  ? never
  : ClientResultOmitContext<ClientRelationOmitEntries<C>>;

/**
 * The result context of a client whose chain's rules filter `Models`:
 * its relation omission defaults, and the shallow surfaces of the models a
 * relation read can find hidden. Without rules, exactly the omission context.
 * The schema's names are filtered BY `Models`, so a definition typed over
 * every string hides every model rather than none.
 */
export type ClientRowsContext<C extends VibORMConfig, Models extends string> =
  | ClientRelationOmitContext<C>
  | ([Models] extends [never]
      ? never
      : ClientHiddenContext<
          {
            [K in Extract<keyof ClientSchema<C>, Models>]: ModelResultSurface<
              ClientSchema<C>[K]
            >;
          }[Extract<keyof ClientSchema<C>, Models>]
        >);

declare const defaultOperationResultArgs: unique symbol;
type DefaultOperationResultArgs = typeof defaultOperationResultArgs;

type ResolvedOperationResultArgs<Args, Merged> =
  Merged extends DefaultOperationResultArgs ? Args : Merged;

type ResolvedOperationResultOmit<Args, DefaultOmit, Merged> =
  Merged extends DefaultOperationResultArgs
    ? MergeClientOmit<DefaultOmit, NodeOmit<Args>>
    : NodeOmit<Merged>;

/** The verbs whose result is the selected row, wrapped by cardinality. */
type RowOperation =
  | "findFirst"
  | "findUnique"
  | "findFirstOrThrow"
  | "findUniqueOrThrow"
  | "findMany"
  | "create"
  | "update"
  | "delete"
  | "upsert";

type RowCardinality<O, Row> = O extends "findFirst" | "findUnique"
  ? Row | null
  : O extends "findMany"
    ? Row[]
    : Row;

/**
 * Operation result type - infers result shape based on select/include args
 * This provides full type safety for ORM operation results
 *
 * `DefaultOmit` is the client-level default for THIS model (`ClientDefaultOmit`);
 * it defaults to `undefined`, so calling this type with three arguments is the
 * unconfigured client and behaves exactly as it did before. It is merged only
 * into the unselected result world. A selected world ignores the client
 * default but still applies the query's own `omit`, matching `rewriteNode`.
 * The private merged-args marker distinguishes ordinary public arguments from
 * the effective argument shape carried by one concrete client.
 */
type OperationResultWithClientDefaults<
  O extends Operations,
  M extends Model<any>,
  Args,
  DefaultOmit,
  ClientDefaults,
  Merged = DefaultOperationResultArgs,
  ResultArgs = ResolvedOperationResultArgs<Args, Merged>,
  UnselectedOmit = ResolvedOperationResultOmit<Args, DefaultOmit, Merged>,
> = M extends Model<infer S>
  ? O extends RowOperation
    ? RowCardinality<
        O,
        Prettify<
          InferSelectInclude<
            S,
            ResultArgs,
            NodeSelect<ResultArgs>,
            UnselectedOmit,
            ClientDefaults
          >
        >
      >
    : O extends "createMany" | "updateMany" | "deleteMany"
      ? BulkWriteResult<S, Args, DefaultOmit>
      : O extends "count"
        ? CountResultType<Args>
        : O extends "exist"
          ? boolean
          : O extends "aggregate"
            ? AggregateResultType<ExtractFields<M>, Args>
            : O extends "groupBy"
              ? GroupByResultType<ExtractFields<M>, Args>[]
              : never
  : never;

/**
 * Public operation result helper for one operation and its declared args.
 * Schema-only: on a client whose extensions' rules filter rows, a to-one relation
 * can read `null` where this type says it cannot. `ExtendedOperationResult`
 * types a derived client's results.
 */
export type OperationResult<
  O extends Operations,
  M extends Model<any>,
  Args,
  DefaultOmit = undefined,
> = OperationResultWithClientDefaults<O, M, Args, DefaultOmit, never>;

/**
 * One concrete client's result under the result context it computed: its
 * top-level and relation defaults, and the surfaces its rules can hide
 * (`ClientRowsContext`). The one owner every client-bound result reads.
 */
export type ContextualOperationResult<
  C extends VibORMConfig,
  ModelName extends keyof ClientSchema<C>,
  O extends Operations,
  Args,
  ClientDefaults,
> = OperationResultWithClientDefaults<
  O,
  ClientSchema<C>[ModelName],
  Args,
  ClientDefaultOmit<C, ModelName>,
  ClientDefaults
>;

/**
 * Client type - provides fully typed access to all model operations
 * Each operation returns a Promise with the properly inferred result type
 */
export type Client<
  C extends VibORMConfig,
  ClientDefaults = ClientRelationOmitContext<C>,
  Arguments extends object = NoArguments,
> = {
  [K in keyof ClientSchema<C>]: ClientSchema<C>[K] extends DeclaredTable
    ? {
        [O in Operations]: Operation<
          O,
          ClientSchema<C>[K],
          ClientDefaultOmit<C, K>,
          ClientDefaults,
          PlacedOperationArguments<Arguments, K, O>
        >;
      }
    : {
        [O in ViewOperations<ClientSchema<C>[K]>]: Operation<
          O,
          ClientSchema<C>[K],
          ClientDefaultOmit<C, K>,
          ClientDefaults,
          PlacedOperationArguments<Arguments, K, O>
        >;
      } & (ClientSchema<C>[K] extends MaterializedView ? ViewRefresh : unknown);
};

/**
 * What every operation of every client takes beside its payload, whatever its
 * driver: a driver without named statements accepts it and does nothing, so
 * code written for one database runs on another.
 */
export interface CallOptions {
  /**
   * Named statements for this call (`namedStatements` on `viborm/pg` and
   * `viborm/postgres`): `true` names every statement of the call at its first
   * sending, within `max`; `false` never names them. Absent, the client's mode
   * decides. It changes neither the SQL nor what an extension sees.
   */
  readonly named?: boolean;
}

/** The arguments one (model, operation) accepts; none without a declaration. */
export type PlacedOperationArguments<Arguments, ModelName, O> = [
  keyof Arguments,
] extends [never]
  ? NoArguments
  : OperationArguments<Arguments, ModelName, O>;

// =============================================================================
// `data`: A FIELD A CHAIN WRITES ON CREATE MAY BE LEFT OUT
// =============================================================================

/** The operations that write a model's data: where `data` narrows. */
export type StampedOperation =
  | "create"
  | "createMany"
  | "update"
  | "updateMany"
  | "upsert";

/**
 * One model's write operations on a client whose chain declares `data` for
 * creates. The fields the chain writes on a create are optional there, even
 * where the schema requires them, in the call's own rows and in every create
 * it nests through a relation: the chain writes each one the caller leaves
 * out, and a caller who writes one keeps its value (owner rulings, plan v4
 * §7.5 and §7.1).
 */
export type StampedOperations<
  C extends VibORMConfig,
  ClientDefaults,
  Arguments,
  Data,
  K extends keyof ClientSchema<C>,
> = {
  [O in StampedOperation]: Operation<
    O,
    ClientSchema<C>[K],
    ClientDefaultOmit<C, K>,
    ClientDefaults,
    PlacedOperationArguments<Arguments, K, O>,
    StampedPayload<
      O,
      OperationPayload<O, ClientSchema<C>[K]>,
      ClientSchema<C>[K],
      StampedFieldNames<Data, K>,
      Stamps<Data, ClientSchema<C>>
    >
  >;
};

// =============================================================================
// `result`: FIELDS A CHAIN COMPUTES ON THE ROWS IT RETURNS
// =============================================================================

/**
 * The operations whose rows a chain's computed fields reach, and whose
 * `select` and `omit` name them.
 */
export type ComputedOperation =
  | RowOperation
  | "createMany"
  | "updateMany"
  | "deleteMany";

/** What a computed result type reads: the chain's fields and the schema. */
export interface ComputedResultContext<Result, S, ModelName> {
  readonly result: Result;
  readonly schema: S;
  readonly model: ModelName;
}

/**
 * One model's projecting operations on a client whose chain declares
 * `result`: `select` and `omit` also name the computed fields, and the rows
 * returned carry them, nested relation rows included. Only a chain with
 * `result` reaches this type, so every other client keeps its own
 * operation types untouched.
 */
export type ComputedOperations<
  C extends VibORMConfig,
  ClientDefaults,
  Arguments,
  Data,
  K extends keyof ClientSchema<C>,
  Result,
> = {
  [O in ComputedOperation]: ComputedOperationMethod<
    O,
    ClientSchema<C>[K],
    ClientDefaultOmit<C, K>,
    ClientDefaults,
    PlacedOperationArguments<Arguments, K, O>,
    WithComputedKeys<
      O extends StampedOperation
        ? [Data] extends [never]
          ? OperationPayload<O, ClientSchema<C>[K]>
          : StampedPayload<
              O,
              OperationPayload<O, ClientSchema<C>[K]>,
              ClientSchema<C>[K],
              StampedFieldNames<Data, K>,
              Stamps<Data, ClientSchema<C>>
            >
        : OperationPayload<O, ClientSchema<C>[K]>,
      Extract<keyof ModelResultFields<Result, K>, string>
    >,
    ComputedResultContext<Result, ClientSchema<C>, K>
  >;
};

type ComputedOperationMethod<
  O extends Operations,
  M extends Model<any>,
  DefaultOmit,
  ClientDefaults,
  Arguments,
  Payload,
  Context,
> = undefined extends Payload
  ? <Arg extends Payload>(
      args?: WithArguments<
        NoExtraOperationKeys<
          O,
          Exclude<Arg, undefined>,
          Exclude<Payload, undefined>,
          M,
          Arguments
        >,
        Arguments
      >
    ) => PendingOperation<
      WithComputedResult<
        OperationResultWithClientDefaults<
          O,
          M,
          Arg,
          DefaultOmit,
          ClientDefaults
        >,
        M,
        Arg,
        Context
      >
    >
  : <Arg extends Payload>(
      args: WithArguments<
        NoExtraOperationKeys<O, Arg, Payload, M, Arguments>,
        Arguments
      >
    ) => PendingOperation<
      WithComputedResult<
        OperationResultWithClientDefaults<
          O,
          M,
          Arg,
          DefaultOmit,
          ClientDefaults
        >,
        M,
        Arg,
        Context
      >
    >;

/** A payload whose `select` and `omit` also name the computed fields. */
type WithComputedKeys<Payload, Names extends string> = Payload extends object
  ? Omit<Payload, "select" | "omit"> & {
      [Key in Extract<keyof Payload, "select" | "omit">]?:
        | (NonNullable<Payload[Key]> & { readonly [Name in Names]?: boolean })
        | Extract<Payload[Key], undefined>;
    }
  : Payload;

/**
 * An operation's value with the computed fields added to each row: a list
 * item by item, `null` and `{ count }` as they are.
 */
export type WithComputedResult<Value, M, Args, Context> =
  Value extends readonly (infer Row)[]
    ? ComputedRow<Row, M, Args, Context>[]
    : Value extends null | BatchPayload
      ? Value
      : ComputedRow<Value, M, Args, Context>;

/** The computed fields of one model: by name at the root, by surface below. */
type ComputedFieldsFor<M, Context> =
  Context extends ComputedResultContext<infer Result, infer S, infer ModelName>
    ? [ModelName] extends [never]
      ? SurfaceNames<M, S> extends infer Names
        ? [Names] extends [never]
          ? Record<never, never>
          : OnlyName<Names> extends infer Name
            ? [Name] extends [never]
              ? AmbiguousReplacements<M, Result, Names>
              : ModelResultFields<Result, Name>
            : never
        : never
      : ModelResultFields<Result, ModelName>
    : never;

/**
 * The fields of a row whose model shares its surface with another: only the
 * ones that replace a column, each typed as that column or any candidate's
 * computed value. A field that adds a key is left out, as the row may be of
 * a model without it.
 */
type AmbiguousReplacements<M, Result, Names> =
  M extends Model<infer State>
    ? {
        [Key in ReplacedColumns<Result, Names, State>]:
          | (State["scalars"][Key] extends Scalar
              ? InferScalarOutput<State["scalars"][Key]>
              : never)
          | ComputedTypeAt<Result, Names, Key>;
      }
    : never;

type ReplacedColumns<
  Result,
  Names,
  State extends ModelState,
> = Names extends unknown
  ? Extract<keyof ModelResultFields<Result, Names>, keyof State["scalars"]>
  : never;

type ComputedTypeAt<Result, Names, Key> = Names extends unknown
  ? Key extends keyof ModelResultFields<Result, Names>
    ? ModelResultFields<Result, Names>[Key]
    : never
  : never;

/**
 * The schema's names whose model has `M`'s shallow surface. The public model
 * types carry no identity, so two models with the same scalar and relation
 * keys are indistinguishable here.
 */
type SurfaceNames<M, S> =
  M extends Model<any>
    ? {
        [K in keyof S]: S[K] extends Model<any>
          ? true extends SameModelResultSurface<
              ModelResultSurface<M>,
              ModelResultSurface<S[K]>
            >
            ? K
            : never
          : never;
      }[keyof S]
    : never;

/**
 * The one name, or `never` when none or several match: a nested row of a
 * model that shares its surface is typed with no added field rather than
 * with another model's (it carries its own at runtime).
 */
type OnlyName<Names, All = Names> = [Names] extends [never]
  ? never
  : Names extends unknown
    ? [All] extends [Names]
      ? Names
      : never
    : never;

/** The context one relation level down: the model is found by its surface. */
type NestedComputedContext<Context> =
  Context extends ComputedResultContext<infer Result, infer S, unknown>
    ? ComputedResultContext<Result, S, never>
    : never;

/** The computed fields one node's projection keeps; `omit` subtracts from both. */
type KeptComputedFields<Fields, Args, Selection = NodeSelect<Args>> = [
  Selection,
] extends [undefined]
  ? ApplyOmit<Fields, NodeOmit<Args>>
  : undefined extends Selection
    ? Partial<Fields>
    : ApplyOmit<
        {
          [K in keyof Selection & keyof Fields as Selection[K] extends true
            ? K
            : never]: Fields[K];
        } & {
          [K in keyof Selection & keyof Fields as Selection[K] extends true
            ? never
            : true extends Selection[K]
              ? K
              : never]?: Fields[K];
        },
        NodeOmit<Args>
      >;

/** The relations one node projects, with the node each one states. */
type ProjectedRelations<Args> = [NodeSelect<Args>] extends [undefined]
  ? NodeInclude<Args>
  : NodeSelect<Args>;

/**
 * One row of `M` with its computed fields, a field replacing a column it
 * shadows, and its projected relation rows rebuilt for their own models.
 * A recursive relation's deeper levels keep their columns' type only.
 */
type ComputedRow<
  Row,
  M,
  Args,
  Context,
  Added = KeptComputedFields<ComputedFieldsFor<M, Context>, Args>,
  Relations = ProjectedRelations<Args>,
> = Row extends unknown
  ? Prettify<
      Omit<Row, keyof Added | RebuiltRelationKeys<M, Relations>> &
        Added & {
          [Key in RebuiltRelationKeys<M, Relations> &
            keyof Row]: WithComputedResult<
            Row[Key],
            RelationTarget<M, Key>,
            Relations[Key & keyof Relations] extends true
              ? undefined
              : Relations[Key & keyof Relations],
            NestedComputedContext<Context>
          >;
        }
    >
  : never;

/** The relation keys of a projection whose rows are rebuilt. */
type RebuiltRelationKeys<M, Relations> = Relations extends object
  ? {
      [Key in keyof Relations]: [RelationTarget<M, Key>] extends [never]
        ? never
        : Relations[Key] extends true | object
          ? Key
          : never;
    }[keyof Relations]
  : never;

/**
 * The call's own clauses, rebuilt: a create's rows, and an update's for the
 * creates they nest.
 */
type StampedPayload<O, Payload, M, Fields extends PropertyKey, Context> = {
  [Key in keyof Payload]: Key extends CreateClause<O>
    ? StampedRow<Payload[Key], M, Fields, Context>
    : Key extends UpdateClause<O>
      ? StampedRow<Payload[Key], M, never, Context>
      : Payload[Key];
};

type CreateClause<O> = O extends "upsert"
  ? "create"
  : O extends "create" | "createMany"
    ? "data"
    : never;

type UpdateClause<O> = O extends "upsert"
  ? "update"
  : O extends "update" | "updateMany"
    ? "data"
    : never;

/** What a nested write needs to find the fields its target's stamps write. */
interface Stamps<Data, S> {
  readonly data: Data;
  readonly schema: S;
}

/**
 * A row of `M` whose `Fields` are optional, each with its own type: a field
 * the schema requires may be left out, and a value passed is the caller's.
 * Its relations' writes are rebuilt for their own targets. Mapped types
 * resolve a member only when it is read, so a call pays for the depth it
 * spells, never for the schema's.
 */
type StampedRow<
  Row,
  M,
  Fields extends PropertyKey,
  Context,
> = Row extends readonly (infer Item)[]
  ? StampedRow<Item, M, Fields, Context>[]
  : Row extends object
    ? M extends Model<infer State>
      ? {
          [Key in keyof Row as Key extends Fields
            ? never
            : Key]: Key extends keyof State["relations"]
            ? StampedRelation<
                Row[Key],
                GetTargetModel<State["relations"][Key]>,
                Context
              >
            : Row[Key];
        } & {
          [Key in keyof Row as Key extends Fields ? Key : never]?: Row[Key];
        }
      : Row
    : Row;

/** A relation with variants has no one target: it is not rebuilt. */
type StampedRelation<Value, Target, Context> = [Target] extends [never]
  ? Value
  : Target extends Model<any>
    ? Value extends object
      ? {
          [Verb in keyof Value]: StampedVerb<
            Verb,
            Value[Verb],
            Target,
            Context
          >;
        }
      : Value
    : Value;

/** The verbs that create or update a target; every other verb is left alone. */
type StampedVerb<
  Verb,
  Value,
  Target extends Model<any>,
  Context,
> = Verb extends "create"
  ? StampedRow<Value, Target, TargetStampedFields<Context, Target>, Context>
  : Verb extends "createMany"
    ? StampedArms<Value, Target, "data", never, Context>
    : Verb extends "connectOrCreate" | "upsert"
      ? StampedArms<Value, Target, "create", "update", Context>
      : Verb extends "update" | "updateMany"
        ? StampedUpdate<Value, Target, Context>
        : Value;

/** A nested update: a row, or its target and then its data. */
type StampedUpdate<
  Value,
  Target extends Model<any>,
  Context,
> = Value extends readonly (infer Item)[]
  ? StampedUpdate<Item, Target, Context>[]
  : Value extends { readonly data: unknown }
    ? StampedArms<Value, Target, never, "data", Context>
    : StampedRow<Value, Target, never, Context>;

/** A nested verb's create and update arms, rebuilt; an array, item by item. */
type StampedArms<
  Value,
  Target extends Model<any>,
  CreateKey,
  UpdateKey,
  Context,
> = Value extends readonly (infer Item)[]
  ? StampedArms<Item, Target, CreateKey, UpdateKey, Context>[]
  : Value extends object
    ? {
        [Key in keyof Value]: Key extends CreateKey
          ? StampedRow<
              Value[Key],
              Target,
              TargetStampedFields<Context, Target>,
              Context
            >
          : Key extends UpdateKey
            ? StampedRow<Value[Key], Target, never, Context>
            : Value[Key];
      }
    : Value;

/**
 * The fields the chain writes on a create of a relation's target. A target
 * is found by its shallow surface, as a rule finds a hidden one: a model
 * that shares its surface with a stamped model is narrowed with it.
 */
type TargetStampedFields<
  Context,
  Target extends Model<any>,
> = Context extends Stamps<infer Data, infer S>
  ? Data extends StampedFields<infer Models, infer Fields extends PropertyKey>
    ? true extends NamesTarget<Extract<Models, keyof S>, Target, S>
      ? Fields
      : never
    : never
  : never;

type NamesTarget<Names, Target extends Model<any>, S> = Names extends keyof S
  ? S[Names] extends Model<any>
    ? SameModelResultSurface<
        ModelResultSurface<Target>,
        ModelResultSurface<S[Names]>
      >
    : never
  : never;

/**
 * An operation's parameter with its placed arguments beside the payload's own
 * keys. Arguments join the PARAMETER, never the payload the call's argument is
 * inferred against: an intersection there is rebuilt in every inference and
 * every guard of every operation, which measured as most of the type cost of
 * a client with arguments. The parameter gives an argument value its contextual
 * literal type all the same.
 */
export type WithArguments<Parameter, Arguments> = [keyof Arguments] extends [
  never,
]
  ? Parameter
  : Parameter & Arguments;

/**
 * Every key ONE clause accepts, taking the union across a union-typed clause
 * rather than `keyof` of the union — `keyof (A | B)` is the keys A and B SHARE,
 * which would refuse `cursor: { email }` on a model whose unique variants are a
 * union. A key any member accepts is accepted.
 */
type ClauseKeys<Allowed> = Allowed extends unknown ? keyof Allowed : never;

/**
 * The keys a caller SPELLED on one value — `never` for anything with no spelled
 * key to misspell:
 *  - an ARRAY, because `keyof` a tuple is its indices;
 *  - an object with a string INDEX SIGNATURE (`Record<string, unknown>`, the
 *    shape a helper that forwards a dynamically-built clause has), because it
 *    declares no spelled key and a key nobody spelled cannot be misspelled —
 *    this rule is about literal surfaces;
 *  - a primitive.
 *
 * Distributive, so a union of element types contributes every member's keys.
 */
type SpelledClauseKeys<Given> = Given extends object
  ? Given extends readonly unknown[]
    ? never
    : string extends keyof Given
      ? never
      : keyof Given
  : never;

/**
 * The keys spelled inside an ARRAY clause that no element of the payload
 * accepts — the array spelling's equivalent of the `Exclude` below.
 */
type UnknownArrayClauseKeys<
  Given extends readonly unknown[],
  Allowed,
  Always extends PropertyKey,
> = Exclude<
  Exclude<SpelledClauseKeys<Given[number]>, Always>,
  ClauseKeys<NonNullable<Allowed>>
>;

/**
 * What the ARRAY spelling of a clause is refused WITH. The key cannot be
 * reported on itself there (see `NoExtraClauseKeys`), so the clause as a whole
 * is refused and this type carries the offending key into the message:
 * `… is not assignable to type '… & UnknownClauseKey<"ttitle">'`.
 */
type UnknownClauseKey<K> = { readonly __unknownKeyInClause: K };

/**
 * The unknown keys of one clause value (`where`, `select`, `orderBy`, …).
 *
 * An ARRAY — `orderBy: [{ title: "asc" }, { pages: "desc" }]`, Prisma's standard
 * multi-key spelling — is checked at its ELEMENTS, and refused as a WHOLE when
 * any element spells a key the payload does not accept. Both halves of that are
 * measured, not chosen:
 *
 *  - `keyof` the array itself cannot be subtracted: a tuple's `keyof` includes
 *    its indices while an unbounded array's does not, so the subtraction would
 *    demand `never` at index 0 and refuse `orderBy: [{ title: "asc" }]` outright.
 *    That is why the element type is what gets the key set.
 *  - the per-KEY form the object spelling uses does not survive on an element.
 *    Stated as `readonly Partial<Record<extra, never>>[]`, tsc 5.8.3 reports the
 *    CORRECT key and one more: on `[{ title: "asc", ttitle: "asc" }]` both
 *    `title` and `ttitle` came back "not assignable to never", because that
 *    element type becomes the literal's contextual type and comes back through
 *    the same inference. Worse, it also declares the typo a KNOWN property, so
 *    `orderBy: [{ ttitle: "asc" }]` — refused today by excess-property checking —
 *    started compiling. Refusing the clause loses the caret on the key and keeps
 *    both of those from happening; `UnknownClauseKey` puts the key in the message
 *    instead.
 *
 * `unknown` — no refusal — for an index-signature object and for a primitive,
 * for the reasons on `SpelledClauseKeys`.
 *
 * `Given` arrives with `undefined`/`null` already stripped (see `ClauseGuard`).
 */
type NoExtraClauseKeys<
  Given,
  Allowed,
  Always extends PropertyKey = never,
> = Given extends readonly unknown[]
  ? [UnknownArrayClauseKeys<Given, Allowed, Always>] extends [never]
    ? unknown
    : UnknownClauseKey<UnknownArrayClauseKeys<Given, Allowed, Always>>
  : string extends keyof Given
    ? unknown
    : Given extends object
      ? Record<
          Exclude<
            Exclude<keyof Given, Always>,
            ClauseKeys<NonNullable<Allowed>>
          >,
          never
        >
      : unknown;

/**
 * The typo'd keys of an operation's args, at the operation's OWN level and at
 * each clause inside it.
 *
 * The clause level is not decoration. `Arg` is inferred FROM the literal, so
 * every key the caller wrote is "known" to `Arg` by construction and
 * excess-property checking has nothing to say at any depth; and `Arg extends
 * Payload` does not refuse a typo either, because a clause payload is a weak
 * type (all-optional) and an object with extra keys is structurally assignable
 * to it. What DID refuse `where: { ttitle: "x" }` was TypeScript's weak-type
 * detection — an object sharing NO property with a weak type is an error — and
 * that stops the moment one real key sits beside the typo:
 * `where: { title: "x", ttitle: "x" }` compiled and filtered on `title` alone.
 * A probe with the typo alone therefore measures weak-type detection, not this
 * surface.
 *
 * The clause value has its `undefined`/`null` STRIPPED before it is keyed, and
 * that is not a nicety: `NoExtraClauseKeys` is a conditional on a naked `Given`,
 * so it distributes, and the `undefined` member is not an array, has no index
 * signature and is not `object` — it fell through to `unknown`, and
 * `X | unknown` is `unknown`. One optional clause value therefore switched the
 * guard off entirely, for exactly the spelling real code uses
 * (`where: userId ? { userId } : undefined`, or a helper forwarding an optional
 * property). Stripping it keys the shape the caller can actually pass; the
 * clause property stays OPTIONAL, so `where: undefined` itself is still legal —
 * that is the parse-boundary rule (`{ f: undefined }` behaves as `{}`) the whole
 * client surface follows.
 *
 * The clause list is EXPLICIT, and it is explicit because the general form does
 * not survive. Mapping over `keyof Arg` — guarding every clause — crashes
 * tsc 5.8.3 outright (`TypeError: Cannot read properties of undefined (reading
 * 'kind')` inside `getModifierFlagsWorker`). Naming the clauses instead, the
 * measured ceiling is:
 *
 *  - `where` / `select` / `include` / `orderBy` / `omit` — guarded, in all three
 *    spellings a caller writes them: a fresh literal, a value that may be
 *    `undefined`, and (for `orderBy`) an array. Their key sets are the model's
 *    scalars and relation NAMES, a finite set TypeScript already computes.
 *    Estate type-check 34s → 45s when the guard landed; adding the other two
 *    spellings cost nothing measurable (same tree, back-to-back runs: 83.3s vs
 *    78.1s user, the difference inside the noise of a loaded machine).
 *  - `data` / `create` / `update` — not keyed against the payload. A write
 *    clause's payload is the recursive nested-write union, and reaching for its
 *    keys expands it: six estate sites turn `TS2589: Type instantiation is
 *    excessively deep`, and the type-check goes to 172s. Direct write names
 *    are keyed from the model state instead (`DirectWriteKeysGuard`), nested
 *    write data by walking the caller's literal (`NestedClauseGuard`).
 *  - `cursor` / `having` / `cache` — NOT guarded. Three more TS2589 sites, on
 *    compound-unique and aggregate payloads.
 *
 * Below the root, every check walks the literal the caller wrote, never the
 * payload: `NestedClauseGuard` (WHERE model field names, nested write data),
 * `OperatorBagGuard` (root WHERE operator bags) and
 * `RecursiveProjectionRootGuard` (nested `select` / `include` / `where`,
 * `recurse` bags). A guard that inspects a value cannot key a type parameter,
 * so the projection and operator guards keep each leaf's own arm in a union,
 * which is what keeps a generic leaf assignable. What stays unguarded —
 * operator bags below the root WHERE, selectors, variant arms — is pinned as a
 * compiling misspelling in `tests/types/client/contextual-typing-gate.core.types.ts`
 * and listed on the quick start.
 */
/**
 * The root-reported walks (WHERE model keys, nested write data) follow the
 * LITERAL the caller wrote, key each spelled object against a key set read
 * from the model's state, and report what is left as ONE `UnknownClauseKey` on
 * the root clause. Neither follows a payload's own optional keys, which is
 * what expands the recursive payloads (see above): following them through a
 * held value typed as the payload enumerated every path through the model
 * graph (TS2589 in 1.2.0). The write walk descends only REQUIRED keys
 * (`RequiredSpelledKeys`); the WHERE walk descends every key of a finite
 * value and stops at the payload (`WhereWalkKeys`). Cycle detection uses the
 * exact spelled-value/model pair, never a numeric depth cap, so a held
 * recursive type stops at its first repeat. `NoInfer` keeps that comparison
 * from inferring through a relinked model (a mapped type), which would walk
 * its whole relation graph.
 */
type SameValue<A, B> =
  (<T>() => T extends NoInfer<A> ? 1 : 2) extends <T>() => T extends NoInfer<B>
    ? 1
    : 2
    ? true
    : false;
type SeenValue<Given, M, Seen> = true extends (
  Seen extends unknown
    ? SameValue<readonly [Given, M], Seen>
    : never
)
  ? true
  : false;
type ElementOf<Value> = Value extends readonly (infer Element)[]
  ? Element
  : Value;
type WhereLogicalKey = "AND" | "OR" | "NOT";
// Declared fields replace the logical entries in the authoritative WhereSchema.
type WhereLogicalKeys<M extends Model<any>> = Exclude<
  WhereLogicalKey,
  keyof M["~"]["state"]["shape"]
>;

type WhereModelKeys<M extends Model<any>> =
  | keyof M["~"]["state"]["shape"]
  | WhereLogicalKey;

/** The unknown keys inside the quantifiers `Q` a relation filter spelled. */
type QuantifiedWhereUnknownKeys<
  Given,
  R extends AnyRelation,
  Seen,
  Q extends PropertyKey,
  LinkModel = never,
> = {
  [K in Extract<SpelledClauseKeys<Given>, Q>]:
    | WhereUnknownKeys<
        ValueAt<Given, K>,
        GetTargetModel<R>,
        Seen,
        | WhereModelKeys<GetTargetModel<R>>
        | ([LinkModel] extends [never] ? never : "$through")
      >
    | LinkFilterUnknownKeys<ValueAt<Given, K>, LinkModel>;
}[Extract<SpelledClauseKeys<Given>, Q>];

/** A `$through` filter's keys: the junction model's scalars and nothing else. */
type LinkFilterUnknownKeys<Given, LinkModel> = [LinkModel] extends [never]
  ? never
  : LinkModel extends Model<any>
    ? Given extends { readonly $through: infer Filter }
      ? Exclude<keyof Filter, keyof LinkModel["~"]["state"]["scalars"]>
      : never
    : never;

/**
 * The selectors among `Q` that `Given` spells with a value. The runtime reads
 * one whose only value is `undefined` as absent (`withRecursiveNode` drops an
 * undefined `recurse` and `self`; `isExplicitToOneFilter` reads `is` beside a
 * field as the shorthand), so such a key selects no form.
 */
type DefinedSelectors<Given, Q extends PropertyKey> = {
  [K in Q]: [Exclude<ValueAt<Given, K>, undefined>] extends [never] ? never : K;
}[Q];

/**
 * A `recurse` with a value selects the recursive filter on either cardinality
 * (the runtime dispatcher's rule), so its quantifiers are walked and its
 * option bag is sealed exactly as on the select side. Otherwise a to-one
 * filter with a defined `is` / `isNot` is the explicit form, and any other is
 * the shorthand, beside which an undefined `recurse` / `self` is absent.
 */
type RelationWhereUnknownKeys<
  Given,
  R extends AnyRelation,
  Seen,
  LinkModel = never,
> = TargetKind<R> extends "model"
  ? [DefinedSelectors<Given, "recurse">] extends [never]
    ? Cardinality<R> extends "one"
      ? [DefinedSelectors<Given, "is" | "isNot">] extends [never]
        ? WhereUnknownKeys<
            Given,
            GetTargetModel<R>,
            Seen,
            | WhereModelKeys<GetTargetModel<R>>
            | Exclude<"recurse" | "self", DefinedSelectors<Given, "self">>
          >
        : QuantifiedWhereUnknownKeys<Given, R, Seen, "is" | "isNot">
      : QuantifiedWhereUnknownKeys<
          Given,
          R,
          Seen,
          "some" | "every" | "none",
          LinkModel
        >
    :
        | QuantifiedWhereUnknownKeys<Given, R, Seen, "some" | "every" | "none">
        | MisspelledRecurrenceKeys<
            ValueAt<Given, "recurse">,
            FilterRecurrenceOptionKey
          >
  : never; // Variant tagged filters require their existing entry discrimination.

/**
 * The misspelled model keys of one WHERE value, at every depth it names. An
 * `any` value states no key and is not walked: its array arm would unwrap it
 * to itself until TS2589.
 */
type WhereUnknownKeys<
  Given,
  M extends Model<any>,
  Seen = never,
  Allowed extends PropertyKey = WhereModelKeys<M>,
> = 0 extends 1 & Given
  ? never
  : Given extends readonly unknown[]
    ? WhereUnknownKeys<Given[number], M, Seen, Allowed>
    : Given extends object
      ? string extends keyof Given
        ? never
        :
            | Exclude<keyof Given, Allowed>
            | (SeenValue<Given, M, Seen> extends true
                ? never
                : {
                    [K in Extract<
                      WhereWalkKeys<Given, M>,
                      WhereLogicalKeys<M> | keyof M["~"]["state"]["relations"]
                    >]: K extends WhereLogicalKeys<M>
                      ? WhereUnknownKeys<
                          NonNullable<Given[K]>,
                          M,
                          Seen | readonly [Given, M]
                        >
                      : K extends keyof M["~"]["state"]["relations"]
                        ? RelationWhereUnknownKeys<
                            NonNullable<Given[K]>,
                            M["~"]["state"]["relations"][K],
                            Seen | readonly [Given, M],
                            LinkRowKey<M, K>
                          >
                        : never;
                  }[Extract<
                    WhereWalkKeys<Given, M>,
                    WhereLogicalKeys<M> | keyof M["~"]["state"]["relations"]
                  >])
      : never;

/**
 * The keys of one WHERE object the walk descends. A value whose type states
 * every key of the model's WHERE is the client's own payload, under any of its
 * spellings (`Parameters<…>`, `ModelCoreInput<…, "where">`, `InferDatabase`'s
 * `Where`, an `AND` element, a quantifier's target) or spread into a literal:
 * only what its type requires was written, and following its optional
 * relation keys would enumerate every path through the model graph (TS2589 in
 * 1.2.0). Any other value is finite, so every key it names is walked,
 * optional ones included: a held filter's and a conditional spread's. A
 * relation filter typed by a type parameter is refused there, as under a
 * required key: its keys cannot be read.
 */
type WhereWalkKeys<Given, M extends Model<any>> = [
  Exclude<WhereModelKeys<M>, keyof Given>,
] extends [never]
  ? RequiredSpelledKeys<Given>
  : keyof Given;

/**
 * The data objects one relation's write verbs carry: `create`,
 * `createMany.data`, `connectOrCreate.create`, `upsert.create` / `.update`,
 * and the `data` of `update` / `updateMany`. A to-one `update` is read as the
 * parse boundary reads it (`to-one-update-form.ts`): the `{ where?, data }`
 * envelope when `where` is spelled or the target owns no `data` field, the
 * bare data otherwise.
 */
type NestedWriteData<Verbs, TargetKeys> =
  | ElementOf<ValueAt<Verbs, "create">>
  | ElementOf<ValueAt<ValueAt<Verbs, "createMany">, "data">>
  | ValueAt<ElementOf<ValueAt<Verbs, "connectOrCreate" | "upsert">>, "create">
  | ValueAt<ElementOf<ValueAt<Verbs, "upsert">>, "update">
  | ValueAt<ElementOf<ValueAt<Verbs, "updateMany">>, "data">
  | UpdateFormData<ElementOf<ValueAt<Verbs, "update">>, TargetKeys>;

type UpdateFormData<Update, TargetKeys> = Update extends {
  data: infer Data;
}
  ? "where" extends keyof Update
    ? Data
    : "data" extends TargetKeys
      ? Update
      : Data
  : Update;

/**
 * The keys an object SPELLED: its required ones. A union of literals (a
 * ternary between two payload forms) carries each arm's missing keys as
 * optional `?: undefined` members nobody wrote, and a held value typed as the
 * payload carries every key as optional and has nothing misspelled. Written
 * as a key-remapped `keyof` so a generic node resolves through its
 * constraint: the indexed `{ … }[keyof Given]` form leaves `{ posts }` with
 * `N extends { select?: { title?: true } }` unprovable.
 */
type RequiredSpelledKeys<Given> = Given extends object
  ? keyof {
      [K in keyof Given as Record<never, never> extends Pick<Given, K>
        ? never
        : K]: 0;
    }
  : never;

/**
 * Every key an object names beside an index signature, optional ones
 * included, in the key-remapped form that resolves a generic node through its
 * constraint.
 */
type WrittenKeys<Given> = Given extends object
  ? keyof { [K in keyof Given as string extends K ? never : K]: 0 }
  : never;

/**
 * The keys nested write data spells that its model does not declare, at
 * every depth below the root data (whose own keys `DirectWriteKeysGuard`
 * reports on the key itself). Only spelled keys are read, so a payload-typed
 * value's recursive schema is never expanded, which also bounds the walk.
 * Selectors (`where`, `connect`, …) stay unkeyed, as
 * `contextual-typing-gate.core.types.ts` pins.
 */
type NestedWriteUnknownKeys<
  Data,
  M extends Model<any>,
> = Data extends readonly unknown[]
  ? NestedWriteUnknownKeys<Data[number], M>
  : {
      [K in Extract<
        RequiredSpelledKeys<Data>,
        keyof M["~"]["state"]["relations"]
      >]: TargetKind<M["~"]["state"]["relations"][K]> extends "model"
        ?
            | TargetWriteUnknownKeys<
                NonNullable<ValueAt<Data, K>>,
                GetTargetModel<M["~"]["state"]["relations"][K]>,
                | keyof GetTargetModel<
                    M["~"]["state"]["relations"][K]
                  >["~"]["state"]["shape"]
                | ([LinkRowKey<M, K>] extends [never] ? never : "$through")
              >
            | LinkWriteUnknownKeys<
                NonNullable<ValueAt<Data, K>>,
                LinkWriteKeys<M, K, M["~"]["state"]["relations"][K]>,
                LinkRowKey<M, K>
              >
        : never;
    }[Extract<RequiredSpelledKeys<Data>, keyof M["~"]["state"]["relations"]>];

/**
 * The keys a nested write's `$through` names outside what the slot may write,
 * and the key itself where the slot has no link row to write. Only the verbs
 * that link read one, each entry walked as the caller wrote it.
 */
type LinkWriteUnknownKeys<Verbs, Allowed, LinkModel> =
  ElementOf<
    NonNullable<
      ValueAt<
        Verbs,
        Extract<
          RequiredSpelledKeys<Verbs>,
          "connect" | "create" | "connectOrCreate" | "set"
        >
      >
    >
  > extends infer Entry
    ? Entry extends { readonly $through: infer Written }
      ? [LinkModel] extends [never]
        ? "$through"
        : Exclude<keyof Written, Allowed>
      : never
    : never;

type TargetWriteUnknownKeys<
  Verbs,
  T extends Model<any>,
  Keys extends PropertyKey = keyof T["~"]["state"]["shape"],
> = NestedWriteData<Verbs, Keys> extends infer Data
  ? Data extends object
    ? Exclude<RequiredSpelledKeys<Data>, Keys> | NestedWriteUnknownKeys<Data, T>
    : never
  : never;

/**
 * Whether the argument SPELLED `Clause`. A literal's keys are required; a
 * payload type's are optional — an omitted or generically forwarded argument
 * — and walking one would expand its recursive schema as though every
 * optional key was spelled.
 */
type SpelledClause<Arg, Clause extends PropertyKey> = [Arg] extends [
  { [Key in Clause]: unknown },
]
  ? true
  : false;

/**
 * One spelled root clause, refused as a whole with the keys its walk finds:
 * `where` walks model field names through relation and logical filters,
 * `data` / `create` / `update` walk nested write data. A clause spelling no
 * relation or logical group has nothing below its root to walk. A `where`
 * typed as the payload stops at its root (`WhereWalkKeys`), which is what
 * `Parameters<…>` hands this guard: it instantiates the argument with the
 * payload, where a unique `where` is required and is a union of arms that
 * each require their key.
 */
type NestedClauseGuard<
  Arg,
  Payload,
  M extends Model<any>,
  Clause extends "where" | "data" | "create" | "update",
> = Clause extends keyof Arg
  ? SpelledClause<Arg, Clause> extends true
    ? Clause extends keyof Payload
      ? [
          Extract<
            SpelledClauseKeys<ElementOf<NonNullable<Arg[Clause]>>>,
            WhereLogicalKeys<M> | keyof M["~"]["state"]["relations"]
          >,
        ] extends [never]
        ? unknown
        : (
              Clause extends "where"
                ? WhereUnknownKeys<
                    NonNullable<Arg[Clause]>,
                    M,
                    never,
                    ClauseKeys<NonNullable<Payload[Clause]>>
                  >
                : NestedWriteUnknownKeys<NonNullable<Arg[Clause]>, M>
            ) extends infer Extra
          ? [Extra] extends [never]
            ? unknown
            : { [Key in Clause]?: UnknownClauseKey<Extra> }
          : unknown
      : unknown
    : unknown
  : unknown;

/**
 * A root WHERE operator bag, sealed at the bag: an object spelled for a
 * scalar is keyed against every key the field's object arms declare, so
 * `{ contains: "x", mdoe: "insensitive" }` is refused on `mdoe`. The value's
 * own primitive, list and `Date` arms stay in the union, which is what keeps
 * a generic leaf (`title: t`, `T extends string`) assignable: TypeScript
 * cannot key a type parameter, so a guard that inspected one would refuse it.
 * Bags inside relation filters and logical groups are not sealed.
 */
type OperatorBagGuard<
  Arg,
  Payload,
  M extends Model<any>,
> = "where" extends keyof Arg
  ? SpelledClause<Arg, "where"> extends true
    ? "where" extends keyof Payload
      ? {
          where?: {
            [K in Extract<
              SpelledClauseKeys<NonNullable<Arg["where"]>>,
              keyof M["~"]["state"]["scalars"]
            >]?: OperatorBagSeal<
              ValueAt<NonNullable<Arg["where"]>, K>,
              ValueAt<NonNullable<Payload["where"]>, K>
            >;
          };
        }
      : unknown
    : unknown
  : unknown;

type OperatorBagSeal<Given, Input> =
  | Exclude<Input, object>
  | Extract<Input, readonly unknown[] | Date>
  | Record<
      Exclude<
        SpelledClauseKeys<NonNullable<Given>>,
        ClauseKeys<Extract<NonNullable<Input>, object>>
      >,
      never
    >;

type ClauseGuard<Arg, Payload, K extends string> = K extends keyof Arg
  ? K extends keyof Payload
    ? { [P in K]?: NoExtraClauseKeys<NonNullable<Arg[K]>, Payload[K]> }
    : unknown
  : unknown;

type ValueAt<Container, Key extends PropertyKey> = Container extends unknown
  ? Key extends keyof Container
    ? Container[Key]
    : never
  : never;

type PolymorphicVariantKeys<Relation> = keyof VariantEntries<Relation>;

/**
 * The VARIANT-target keys of the one relation map — the only members whose
 * projection is a discriminator map or a collection envelope rather than an
 * ordinary relation node. Reading target kind here is what replaces the second
 * model-level map the guard used to be handed.
 */
type VariantRelationKeys<Relations> = {
  [Key in keyof Relations]: TargetKind<Relations[Key]> extends "variants"
    ? Key
    : never;
}[keyof Relations];

type UsedPolymorphicFields<Clause, Relations> = Extract<
  SpelledClauseKeys<NonNullable<Clause>>,
  VariantRelationKeys<Relations>
>;

type PolymorphicVariantMapGuard<Projection, Relation> = Record<
  Exclude<
    SpelledClauseKeys<Exclude<Projection, boolean | null | undefined>>,
    PolymorphicVariantKeys<Relation>
  >,
  never
>;

/**
 * A COLLECTION projection is an envelope, not a discriminator map, so the key
 * set to seal against is `only` / `variants` — sealing against the VARIANT
 * names would resolve both of them to `never` and refuse every legal payload.
 *
 * A supplied `only` list also bounds the keys of the supplied `variants` bag
 * using their own literals; that does not inspect any target model.
 * The model-aware guard stops HERE, at depth two. Descending into `variants` to seal one
 * arm's key set is depth three, the measured cost frontier documented above:
 * it walks INTO a target model mid-inference, which is exactly what
 * `RelationState.getter: any` exists to prevent. A misspelling inside
 * `variants` therefore compiles and is refused at runtime by the strict
 * envelope — pinned as such in `contextual-typing-gate.core.types.ts`, so the
 * boundary stays a measured fact rather than an assumption.
 */
type PolymorphicCollectionEnvelopeGuard<Projection> = Record<
  Exclude<
    SpelledClauseKeys<Exclude<Projection, boolean | null | undefined>>,
    "only" | "variants"
  >,
  never
> &
  (Projection extends {
    only: readonly (infer Name)[];
    variants: infer Variants;
  }
    ? { variants?: Record<Exclude<keyof Variants, Name>, never> }
    : unknown);

/** ONE dispatch on cardinality, through the shared reader. */
type PolymorphicProjectionNodeGuard<Projection, Relation> =
  Cardinality<Relation> extends "many"
    ? PolymorphicCollectionEnvelopeGuard<Projection>
    : PolymorphicVariantMapGuard<Projection, Relation>;

type PolymorphicClauseGuard<Clause, Relations> = [
  UsedPolymorphicFields<Clause, Relations>,
] extends [never]
  ? unknown
  : {
      [RelationName in UsedPolymorphicFields<
        Clause,
        Relations
      >]?: PolymorphicProjectionNodeGuard<
        ValueAt<NonNullable<Clause>, RelationName>,
        Relations[RelationName]
      >;
    };

/**
 * Seal the finite key set at a direct polymorphic projection — the
 * discriminator map for a to-one slot, the `only` / `variants` envelope for a
 * collection. Looking inside either (one variant, or one arm under `variants`)
 * would resolve recursive target models during generic inference and crosses
 * the measured depth-three type-cost boundary.
 */
type DirectPolymorphicProjectionGuard<
  Arg,
  M extends Model<any>,
  Clause extends "select" | "include",
> = M extends Model<infer State>
  ? string extends keyof State["relations"]
    ? unknown
    : Clause extends keyof Arg
      ? {
          [Key in Clause]?: PolymorphicClauseGuard<
            Arg[Key],
            State["relations"]
          >;
        }
      : unknown
  : unknown;

/**
 * The only keys a `recurse` option bag may spell, on every topology, read from
 * the admission owner's own bag types. A foreign-key bag refuses
 * `preventCycles` through its own payload type, so the typo seal below needs
 * no relation membership and resolves no target model.
 */
type RecurrenceOptionKey = keyof Exclude<
  ForeignKeyRecurse | GraphRecurse,
  true
>;

/** A `where` filter's: no output budget nor `fewRows`, and its walk's `selective`. */
type FilterRecurrenceOptionKey = keyof Exclude<
  ForeignKeyFilterRecurse | GraphFilterRecurse,
  true
>;

/** The keys a caller spelled beside the real recurrence options. */
type MisspelledRecurrenceKeys<Bag, Keys = RecurrenceOptionKey> = Exclude<
  SpelledClauseKeys<Exclude<Bag, boolean | null | undefined>>,
  Keys
>;

/**
 * Each misspelled option key, refused. A bag with none adds no constraint at
 * all (`unknown`, never `{}`), so the payload type's own refusals keep their
 * messages.
 */
type RecurrenceBagGuard<Bag> = [MisspelledRecurrenceKeys<Bag>] extends [never]
  ? unknown
  : Record<MisspelledRecurrenceKeys<Bag>, never>;

/**
 * The clauses a relation node spells for itself. Any other key a node spells
 * is a to-one variant arm, which is itself a node.
 */
type RelationNodeClauseKey =
  | "where"
  | "orderBy"
  | "take"
  | "skip"
  | "cursor"
  | "distinct"
  | "select"
  | "include"
  | "omit"
  | "recurse"
  | "only"
  | "variants";

/**
 * The relation nodes of an operation's projection, sealed at every depth the
 * caller spelled. The walk follows the LITERAL — a node's `select`,
 * `include`, `where`, collection `variants` and to-one variant arms — and
 * reads a target model only for a relation key the caller spelled, so it
 * costs what the argument contains. On a model-target node it keys `select`
 * against the target's fields, `include` against its relations (both beside
 * `_count`), walks `where` as the root WHERE is walked, and seals `recurse`
 * option bags; variant arms and `variants` are sealed by
 * `DirectPolymorphicProjectionGuard`, not keyed here. An `any` argument (what
 * an erased signature passes, as `Parameters<…>` reads it) is not walked.
 */
type RecursiveProjectionRootGuard<Arg, M extends Model<any>> = 0 extends 1 & Arg
  ? unknown
  : RecursiveRootClause<Arg, M, "select"> &
      RecursiveRootClause<Arg, M, "include">;

/**
 * A clause the argument spelled — a REQUIRED key of the argument. The guard
 * names no key the caller did not, and an optional clause belongs to a payload
 * type (an erased signature's, as `Parameters<…>` reads it), never walked.
 */
type RecursiveRootClause<
  Arg,
  M extends Model<any>,
  Clause extends "select" | "include",
> = Clause extends keyof Arg
  ? SpelledClause<Arg, Clause> extends true
    ? { [Key in Clause]?: RecursiveRootMembers<Arg[Key], M> }
    : unknown
  : unknown;

/**
 * The operation's own projection. Its members meet the node guard directly,
 * so a misspelling one relation deep is reported on the key itself.
 */
type RecursiveRootMembers<Clause, M> = {
  [Key in SpelledClauseKeys<NonNullable<Clause>>]?: RecursiveNodeGuard<
    ValueAt<NonNullable<Clause>, Key>,
    RelationTarget<M, Key>,
    LinkRowKey<M, Key>
  >;
};

/** The model a slot's `$through` reads; `never` where it has none to read. */
type LinkRowKey<M, Key> =
  M extends Model<any>
    ? Key extends keyof M["~"]["state"]["relations"]
      ? JunctionModelOf<M, Key, M["~"]["state"]["relations"][Key]>
      : never
    : never;

/** A node's `$through`: its `select` names the junction model's scalars only. */
type LinkRowSeal<Clause, LinkModel> = [LinkModel] extends [never]
  ? unknown
  : LinkModel extends Model<any>
    ? "$through" extends keyof NonNullable<Clause>
      ? NonNullable<Clause>["$through" & keyof NonNullable<Clause>] extends {
          readonly select: infer Selected;
        }
        ? {
            $through?: {
              select?: {
                [Key in Exclude<
                  WrittenKeys<NonNullable<Selected>>,
                  keyof LinkModel["~"]["state"]["scalars"]
                >]?: undefined;
              };
            };
          }
        : unknown
      : unknown
    : unknown;

/** The model a relation key targets; `never` (nothing to key) otherwise. */
type RelationTarget<M, Key> =
  M extends Model<any>
    ? Key extends keyof M["~"]["state"]["relations"]
      ? TargetKind<M["~"]["state"]["relations"][Key]> extends "model"
        ? GetTargetModel<M["~"]["state"]["relations"][Key]>
        : never
      : never
    : never;

/**
 * Only an object is a node to walk. A leaf, or a payload type wide enough to
 * admit one, states nothing: the guard is for what a caller spelled, and TS
 * falls back to the payload type itself when an argument fails it.
 */
type RecursiveNodeGuard<Node, T, LinkKey = never> = [
  Exclude<Node, null | undefined>,
] extends [object]
  ? RecursiveNodeObjectGuard<Exclude<Node, null | undefined>, T, LinkKey>
  : unknown;

type ExclusiveSelection<Node> = Node extends {
  select: object;
  include: object;
}
  ? { select?: undefined } | { include?: undefined }
  : unknown;

type RecursiveNodeObjectGuard<Node, T, LinkKey> = ExclusiveSelection<Node> &
  ("recurse" extends keyof Node
    ? { recurse?: RecurrenceBagGuard<Node["recurse"]> }
    : unknown) &
  ("select" extends keyof Node
    ? {
        select?: RecursiveProjectionGuard<Node["select"], T> &
          ProjectionKeySeal<
            Node["select"],
            T,
            "select",
            "recurse" extends keyof Node ? never : LinkKey
          >;
      }
    : unknown) &
  ("include" extends keyof Node
    ? {
        include?: RecursiveProjectionGuard<Node["include"], T> &
          ProjectionKeySeal<
            Node["include"],
            T,
            "include",
            "recurse" extends keyof Node ? never : LinkKey
          >;
      }
    : unknown) &
  ("where" extends keyof Node
    ? {
        where?: NodeWhereSeal<
          Node["where"],
          T,
          "recurse" extends keyof Node ? never : LinkKey
        >;
      }
    : unknown) &
  ("variants" extends keyof Node
    ? { variants?: RecursiveProjectionGuard<Node["variants"], never> }
    : unknown) &
  RecursiveProjectionGuard<Node, never, RelationNodeClauseKey>;

/**
 * A nested projection map. Its members are boolean leaves or nodes; naming
 * the leaf keeps a generic leaf assignable, because TypeScript cannot resolve
 * the walk through a type parameter. A generic NODE whose constraint spells
 * `select`, `include` or `where` is refused: those keys cannot be proven.
 */
type RecursiveProjectionGuard<
  Clause,
  T,
  Skipped extends PropertyKey = never,
> = {
  [Key in Exclude<SpelledClauseKeys<NonNullable<Clause>>, Skipped>]?:
    | boolean
    | RecursiveNodeGuard<
        ValueAt<NonNullable<Clause>, Key>,
        RelationTarget<T, Key>,
        LinkRowKey<T, Key>
      >;
};

/**
 * A model-target node's `select` / `include` keys, beside `_count` and
 * `_aggregate`: every
 * key the value names, optional ones included, is refused as `?: undefined`.
 * That is the type of the one unknown key nobody wrote: a held node (typed as
 * the payload, as `Parameters<…>` reads it) is a union of the ordinary and the
 * recursive node, and the recursive arm's projection carries the asking key as
 * a refused `?: undefined` member.
 */
type ProjectionKeySeal<
  Clause,
  T,
  Kind extends "select" | "include",
  LinkModel,
> = [T] extends [never]
  ? unknown
  : T extends Model<any>
    ? {
        [Key in Exclude<
          WrittenKeys<NonNullable<Clause>>,
          | "_count"
          | "_aggregate"
          | (Kind extends "select"
              ? "_relevance" | "_score" | "_distance"
              : never)
          | ([LinkModel] extends [never] ? never : "$through")
          | keyof T["~"]["state"][Kind extends "select" ? "shape" : "relations"]
        >]?: undefined;
      } & LinkRowSeal<Clause, LinkModel>
    : unknown;

/** A model-target node's `where`, walked as the root WHERE is. */
type NodeWhereSeal<Where, T, LinkModel = never> = [T] extends [never]
  ? unknown
  : T extends Model<any>
    ?
        | WhereUnknownKeys<
            NonNullable<Where>,
            T,
            never,
            | WhereModelKeys<T>
            | ([LinkModel] extends [never] ? never : "$through")
          >
        | LinkFilterUnknownKeys<
            NonNullable<Where>,
            LinkModel
          > extends infer Extra
      ? [Extra] extends [never]
        ? unknown
        : UnknownClauseKey<Extra>
      : unknown
    : unknown;

type ScalarStateOf<Field, Kind extends ScalarType> = Field extends {
  readonly "~": {
    readonly state: infer State extends ScalarState<Kind>;
  };
}
  ? State
  : never;

type ScalarKeysOf<State extends ModelState, Kind extends ScalarType> = {
  [Key in keyof State["scalars"]]: [
    ScalarStateOf<State["scalars"][Key], Kind>,
  ] extends [never]
    ? never
    : Key;
}[keyof State["scalars"]];

/**
 * Refuse only keys the caller spelled BESIDE a real decimal operation.
 *
 * The recognized-key condition leaves scalar shorthand values alone and the
 * array condition keeps a list shorthand's own `.push()` method from looking
 * like the list-update operation. A broad index signature names no misspelled
 * key (`Extract<string, "set">` is `never`) and therefore stays under the
 * operation schema's ordinary structural contract. Keys are collected across
 * every union arm before ONE refusal record is built, so a legal shorthand,
 * null, or undefined arm cannot erase a bad operation-object arm.
 */
type SpelledDecimalUpdateObjectKeys<
  Given,
  OperationKeys extends PropertyKey,
> = Given extends readonly unknown[]
  ? never
  : Given extends object
    ? string extends keyof Given
      ? never
      : [Extract<keyof Given, OperationKeys>] extends [never]
        ? never
        : keyof Given
    : never;

type NoExtraDecimalUpdateLeafKeys<
  Given,
  State extends ScalarState<"decimal">,
  OperationKeys extends PropertyKey = DecimalUpdateOperationKeys<State>,
> = Record<
  Exclude<SpelledDecimalUpdateObjectKeys<Given, OperationKeys>, OperationKeys>,
  never
>;

type UsedDirectDecimalFields<Given, State extends ModelState> = Extract<
  SpelledClauseKeys<Given>,
  ScalarKeysOf<State, "decimal">
>;

/** One direct-field map after union branches have contributed their keys. */
type DirectDecimalUpdateObjectGuard<
  Given,
  M extends Model<any>,
> = M extends Model<infer State>
  ? {
      [Key in UsedDirectDecimalFields<
        Given,
        State
      >]?: NoExtraDecimalUpdateLeafKeys<
        ValueAt<Given, Key>,
        ScalarStateOf<State["scalars"][Key], "decimal">
      >;
    }
  : unknown;

type DirectDecimalUpdateClauseGuard<
  Arg,
  M extends Model<any>,
  Clause extends "data" | "update",
> = Clause extends keyof Arg
  ? {
      [Key in Clause]?: DirectDecimalUpdateObjectGuard<
        NonNullable<Arg[Key]>,
        M
      >;
    }
  : unknown;

type DirectDecimalUpdateGuard<
  O extends Operations,
  Arg,
  M extends Model<any>,
> = O extends "update" | "updateMany"
  ? DirectDecimalUpdateClauseGuard<Arg, M, "data">
  : O extends "upsert"
    ? DirectDecimalUpdateClauseGuard<Arg, M, "update">
    : unknown;

type NoExtraRecognizedKeys<
  Given,
  Allowed extends PropertyKey,
  Recognized extends PropertyKey = Allowed,
> = Given extends readonly unknown[]
  ? unknown
  : Given extends object
    ? string extends keyof Given
      ? unknown
      : [Extract<keyof Given, Recognized>] extends [never]
        ? unknown
        : Record<Exclude<keyof Given, Allowed>, never>
    : unknown;

type GeoPointValueGuard<Given> = NoExtraRecognizedKeys<
  Given,
  "longitude" | "latitude"
>;

type GeoBoundsValueGuard<Given> = NoExtraRecognizedKeys<
  Given,
  "south" | "west" | "north" | "east"
>;

type GeoPolygonValueGuard<Given> = Given extends object
  ? NoExtraRecognizedKeys<Given, "outer" | "holes"> &
      ("outer" extends keyof Given
        ? {
            outer?: Given["outer"] extends readonly (infer Point)[]
              ? readonly GeoPointValueGuard<Point>[]
              : unknown;
          }
        : unknown) &
      ("holes" extends keyof Given
        ? {
            holes?: NonNullable<Given["holes"]> extends readonly (infer Ring)[]
              ? readonly (Ring extends readonly (infer Point)[]
                  ? readonly GeoPointValueGuard<Point>[]
                  : unknown)[]
              : unknown;
          }
        : unknown)
  : unknown;

type GeoAreaValueGuard<Given> = Given extends object
  ? NoExtraRecognizedKeys<Given, "bounds" | "polygon"> &
      ("bounds" extends keyof Given
        ? "polygon" extends keyof Given
          ? { polygon?: never }
          : unknown
        : unknown) &
      ("bounds" extends keyof Given
        ? { bounds?: GeoBoundsValueGuard<Given["bounds"]> }
        : unknown) &
      ("polygon" extends keyof Given
        ? { polygon?: GeoPolygonValueGuard<Given["polygon"]> }
        : unknown)
  : unknown;

type GeoDistanceValueGuard<Given> = Given extends object
  ? NoExtraRecognizedKeys<Given, "to" | "lt" | "lte" | "gt" | "gte"> &
      ("to" extends keyof Given
        ? { to?: GeoPointValueGuard<Given["to"]> }
        : unknown)
  : unknown;

type GeoPointFilterValueGuard<Given> = Given extends object
  ? [Extract<keyof Given, "equals" | "within" | "distance" | "not">] extends [
      never,
    ]
    ? GeoPointValueGuard<Given>
    : NoExtraRecognizedKeys<Given, "equals" | "within" | "distance" | "not"> &
        ("equals" extends keyof Given
          ? { equals?: GeoPointValueGuard<Given["equals"]> }
          : unknown) &
        ("within" extends keyof Given
          ? { within?: GeoAreaValueGuard<Given["within"]> }
          : unknown) &
        ("distance" extends keyof Given
          ? { distance?: GeoDistanceValueGuard<Given["distance"]> }
          : unknown) &
        ("not" extends keyof Given
          ? { not?: GeoPointFilterValueGuard<Given["not"]> }
          : unknown)
  : unknown;

type GeoPointWriteValueGuard<Given> = Given extends object
  ? "set" extends keyof Given
    ? NoExtraRecognizedKeys<Given, "set"> & {
        set?: GeoPointValueGuard<Given["set"]>;
      }
    : GeoPointValueGuard<Given>
  : unknown;

type UsedGeoPointKeys<Row, PointKeys extends PropertyKey> = Extract<
  SpelledClauseKeys<Row>,
  PointKeys
>;

type GeoPointRowGuard<
  Given,
  PointKeys extends PropertyKey,
  Mode extends "filter" | "write",
  Row = Given extends readonly (infer Member)[] ? Member : Given,
> = [UsedGeoPointKeys<Row, PointKeys>] extends [never]
  ? unknown
  : Row extends object
    ? {
        [Key in UsedGeoPointKeys<Row, PointKeys>]?: Mode extends "filter"
          ? GeoPointFilterValueGuard<ValueAt<Row, Key>>
          : GeoPointWriteValueGuard<ValueAt<Row, Key>>;
      }
    : unknown;

type DirectGeoPointClauseGuard<
  Arg,
  Clause extends PropertyKey,
  PointKeys extends PropertyKey,
  Mode extends "filter" | "write",
> = Clause extends keyof Arg
  ? {
      [Key in Clause]?: GeoPointRowGuard<
        NonNullable<Arg[Key]>,
        PointKeys,
        Mode
      >;
    }
  : unknown;

type DirectGeoPointGuard<
  O extends Operations,
  Arg,
  M extends Model<any>,
  PointKeys extends PropertyKey = M extends Model<infer State>
    ? ScalarKeysOf<State, "point">
    : never,
> = [PointKeys] extends [never]
  ? unknown
  : DirectGeoPointClauseGuard<Arg, "where", PointKeys, "filter"> &
      (O extends "create" | "createMany" | "update" | "updateMany"
        ? DirectGeoPointClauseGuard<Arg, "data", PointKeys, "write">
        : O extends "upsert"
          ? DirectGeoPointClauseGuard<Arg, "create", PointKeys, "write"> &
              DirectGeoPointClauseGuard<Arg, "update", PointKeys, "write">
          : unknown);

/** Direct write names come from State, never the recursive write payload. */
type DirectWriteKeysGuard<
  O extends Operations,
  Arg,
  M extends Model<any>,
  Keys extends PropertyKey = keyof M["~"]["state"]["shape"],
> = O extends "create" | "createMany" | "update" | "updateMany"
  ? ClauseGuard<Arg, { data: Record<Keys, unknown> }, "data">
  : O extends "upsert"
    ? ClauseGuard<Arg, { create: Record<Keys, unknown> }, "create"> &
        ClauseGuard<Arg, { update: Record<Keys, unknown> }, "update">
    : unknown;

/** The field a `by` member groups: a column, or the one `{ column: step }` names. */
type GroupedField<Member> = Member extends PropertyKey
  ? Member
  : NamedPeriodKeys<Member>;

/**
 * groupBy `orderBy` names an aggregate or a field the literal `by` grouped,
 * by a time step or not. Aggregates are admitted before `by` is read, so a
 * `by` list that is a type parameter still orders by aggregates, while a field
 * beside it is refused: no grouped key can be proven. An empty `by` stays a
 * runtime refusal (V4001) because refusing `[]` here would refuse every
 * generic `by` list too.
 */
type GroupByOrderGuard<
  O extends Operations,
  Arg,
  Payload,
  M extends Model<any>,
> = O extends "groupBy"
  ? "orderBy" extends keyof Arg
    ? {
        orderBy?: NoExtraClauseKeys<
          NonNullable<Arg["orderBy"]>,
          Record<
            GroupedField<ElementOf<NonNullable<ValueAt<Arg, "by">>>>,
            unknown
          >,
          Exclude<
            ClauseKeys<ElementOf<NonNullable<ValueAt<Payload, "orderBy">>>>,
            keyof M["~"]["state"]["scalars"]
          >
        >;
      }
    : unknown
  : unknown;

/**
 * groupBy `by` members spelled as `{ column: step }` name model scalars only:
 * a typo beside a real column (`{ date: "month", dtae: "month" }`) is refused
 * when the member is held in a variable too, where excess-property checking
 * does not reach. Column members are strings and spell no key. The columns
 * arm keeps a generic `by` of columns assignable (a type parameter cannot be
 * keyed, so the seal alone would refuse it, as `OperatorBagGuard` notes).
 */
type GroupByMembersGuard<
  O extends Operations,
  Arg,
  M extends Model<any>,
> = O extends "groupBy"
  ? "by" extends keyof Arg
    ? {
        by?:
          | NoExtraClauseKeys<
              NonNullable<Arg["by"]>,
              M["~"]["state"]["scalars"]
            >
          | string
          | readonly string[];
      }
    : unknown
  : unknown;

type ScoringSelectKeys = "_relevance" | "_score" | "_distance";

type ScoringSelectGuard<O extends Operations, Arg> = "select" extends keyof Arg
  ? Extract<keyof NonNullable<Arg["select"]>, ScoringSelectKeys> extends never
    ? unknown
    : ("_relevance" extends keyof NonNullable<Arg["select"]>
        ? [ValueAt<NonNullable<Arg["select"]>, "_relevance">] extends [true]
          ? O extends "findMany" | "findFirst"
            ? Arg extends {
                readonly orderBy:
                  | { readonly _relevance: object }
                  | { readonly _rank: object }
                  | readonly unknown[];
              }
              ? unknown
              : { readonly select?: { readonly _relevance?: never } }
            : { readonly select?: { readonly _relevance?: never } }
          : unknown
        : unknown) &
        ("_score" extends keyof NonNullable<Arg["select"]>
          ? [ValueAt<NonNullable<Arg["select"]>, "_score">] extends [true]
            ? O extends "findMany" | "findFirst"
              ? Arg extends { readonly orderBy: { readonly _rank: object } }
                ? unknown
                : { readonly select?: { readonly _score?: never } }
              : { readonly select?: { readonly _score?: never } }
            : unknown
          : unknown) &
        ("_distance" extends keyof NonNullable<Arg["select"]>
          ? [ValueAt<NonNullable<Arg["select"]>, "_distance">] extends [true]
            ? O extends "findMany" | "findFirst"
              ? Arg extends { readonly orderBy: object }
                ? unknown
                : { readonly select?: { readonly _distance?: never } }
              : { readonly select?: { readonly _distance?: never } }
            : unknown
          : unknown)
  : unknown;

export type NoExtraOperationKeys<
  O extends Operations,
  Arg,
  Payload,
  M extends Model<any>,
  Arguments = NoArguments,
> = Arg &
  ExclusiveSelection<Arg> &
  CallOptions &
  Record<
    Exclude<keyof Arg, keyof Payload | keyof Arguments | keyof CallOptions>,
    never
  > &
  ClauseGuard<Arg, Payload, "where"> &
  NestedClauseGuard<Arg, Payload, M, "where"> &
  OperatorBagGuard<Arg, Payload, M> &
  ClauseGuard<Arg, Payload, "select"> &
  ScoringSelectGuard<O, Arg> &
  ClauseGuard<Arg, Payload, "include"> &
  ClauseGuard<Arg, Payload, "orderBy"> &
  ClauseGuard<Arg, Payload, "omit"> &
  ClauseGuard<Arg, Arguments, "cache"> &
  DirectPolymorphicProjectionGuard<Arg, M, "select"> &
  DirectPolymorphicProjectionGuard<Arg, M, "include"> &
  RecursiveProjectionRootGuard<Arg, M> &
  DirectWriteKeysGuard<O, Arg, M> &
  NestedClauseGuard<Arg, Payload, M, "data"> &
  NestedClauseGuard<Arg, Payload, M, "create"> &
  NestedClauseGuard<Arg, Payload, M, "update"> &
  GroupByOrderGuard<O, Arg, Payload, M> &
  GroupByMembersGuard<O, Arg, M> &
  DirectDecimalUpdateGuard<O, Arg, M> &
  DirectGeoPointGuard<O, Arg, M>;

/**
 * One client method signature. `Pending` picks its carrier: a PendingOperation
 * (PromiseLike, so it can be awaited directly or batched in
 * `$transaction([op1, op2])`), or a plain Promise for a cached read, which is
 * not batchable.
 */
type OperationMethod<
  O extends Operations,
  M extends Model<any>,
  DefaultOmit,
  ClientDefaults,
  Arguments,
  Payload,
  Pending extends boolean,
> = undefined extends Payload
  ? <Arg extends Payload>(
      args?: WithArguments<
        NoExtraOperationKeys<
          O,
          Exclude<Arg, undefined>,
          Exclude<Payload, undefined>,
          M,
          Arguments
        >,
        Arguments
      >
    ) => OperationCarrier<
      OperationResultWithClientDefaults<O, M, Arg, DefaultOmit, ClientDefaults>,
      Pending
    >
  : <Arg extends Payload>(
      args: WithArguments<
        NoExtraOperationKeys<O, Arg, Payload, M, Arguments>,
        Arguments
      >
    ) => OperationCarrier<
      OperationResultWithClientDefaults<O, M, Arg, DefaultOmit, ClientDefaults>,
      Pending
    >;

type OperationCarrier<Result, Pending extends boolean> = Pending extends true
  ? PendingOperation<Result>
  : Promise<Result>;

type Operation<
  O extends Operations,
  M extends Model<any>,
  DefaultOmit = undefined,
  ClientDefaults = never,
  Arguments = NoArguments,
  Payload = OperationPayload<O, M>,
> = OperationMethod<
  O,
  M,
  DefaultOmit,
  ClientDefaults,
  Arguments,
  Payload,
  true
>;

type CachedOperation<
  O extends Operations,
  M extends Model<any>,
  DefaultOmit = undefined,
  ClientDefaults = never,
  Arguments = NoArguments,
> = OperationMethod<
  O,
  M,
  DefaultOmit,
  ClientDefaults,
  Arguments,
  OperationPayload<O, M>,
  false
>;

/**
 * Cached client type - provides typed access to only cacheable (read) operations
 * Returns Promises directly (not PendingOperation) - cache operations are not batchable
 *
 * Keyed by the CONFIG, not by the schema alone, because `$withCache` runs the
 * same `applyClientOmit` rewrite the plain client does (and keys the cache on
 * the rewritten payload) — a cached read of a configured model must not be
 * typed as if the default were off.
 */
export type CachedClient<
  C extends VibORMConfig,
  ClientDefaults = ClientRelationOmitContext<C>,
  Arguments extends object = NoArguments,
  Models extends object = Record<never, never>,
> = {
  [K in keyof ClientSchema<C>]: (ClientSchema<C>[K] extends DeclaredTable
    ? {
        [O in CacheableOperations]: CachedOperation<
          O,
          ClientSchema<C>[K],
          ClientDefaultOmit<C, K>,
          ClientDefaults,
          PlacedOperationArguments<Arguments, K, O>
        >;
      }
    : {
        [O in ViewOperations<ClientSchema<C>[K]>]: CachedOperation<
          O,
          ClientSchema<C>[K],
          ClientDefaultOmit<C, K>,
          ClientDefaults,
          PlacedOperationArguments<Arguments, K, O>
        >;
      }) &
    CachedProjectedOperations<
      C,
      K,
      ClientDefaults,
      Arguments,
      K extends keyof Models ? Models[K] : Record<never, never>
    >;
};
