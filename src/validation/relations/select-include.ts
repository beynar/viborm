// Relation Select & Include Schemas

import type { AnyModel } from "@schema/model";
import type { StringKeyOf } from "@schema/model/helper";
import type { AnyRelation } from "@schema/relation";
import type { JunctionModelOf } from "@schema/relation/static-membership";
import type { RelationState } from "@schema/relation/types";
import type { ResolvedSlot } from "@schema/validation/relation-resolution";
import { withOmitProjection } from "../model/args/omit";
import {
  type PaginationSkipSchema,
  type PaginationTakeSchema,
  paginationSkip,
  paginationTake,
} from "../model/args/pagination";
import { rejectSelectInclude } from "../model/args/select-include-exclusivity";
import { refuseRankOrderBy } from "../model/core/orderby";
import { projectableScalarNames } from "../model/core/projection";
import {
  getThroughSelectSchema,
  type ThroughSelectSchema,
} from "../model/core/select";
import { boolean } from "../primitives/boolean";
import { enum_ } from "../primitives/enum";
import { type ObjectEntries, object } from "../primitives/object";
import { optional } from "../primitives/optional";
import { refused } from "../primitives/refused";
import { termOrList } from "../primitives/single-or-array";
import { coerce } from "../primitives/transform";
import { union } from "../primitives/union";
import type { V } from "../primitives/v";
import type { VibSchema } from "../types";
import {
  coreProjectionEntries,
  type GetTargetSchemas,
  type JunctionSchemas,
  junctionModelOf,
  type SchemaGetter,
  type TargetModel,
  type WhereWithLinkFilter,
  whereWithLinkFilter,
} from "./helpers";
import {
  type RecurrenceFor,
  type RecurrenceSchema,
  recurrenceSchema,
  type UnavailableRecurrenceSchema,
  type UnavailableRecursiveClauseSchema,
  unavailableRecurrence,
  unavailableRecursiveClause,
  withRecursiveNode,
} from "./recurrence";

// =============================================================================
// TRANSFORM HELPERS
// =============================================================================

/**
 * `settleTarget` is the one sanctioned getter invocation: the target is settled
 * once per declaration and every schema graph reusing this terminal observes
 * the same return or the same normalized `Error`.
 */
const getTargetModel = (relation: AnyRelation): AnyModel =>
  relation["~"].settleTarget() as AnyModel;

/**
 * The default selection of each target model, of which the node `true` or an
 * include-only node admits is a fresh copy: copying one object of a settled
 * shape is cheaper than setting its members one by one, which was 1.8 % of a
 * three-level read's client CPU, and 15 % of its validation (2026-11-16).
 */
const defaultSelections = new WeakMap<AnyModel, Record<string, true>>();

const buildSelectionForModel = (target: AnyModel): Record<string, true> => {
  let selection = defaultSelections.get(target);
  if (selection === undefined) {
    selection = {};
    for (const field of projectableScalarNames(target)) selection[field] = true;
    defaultSelections.set(target, selection);
  }
  return { ...selection };
};

const nestedOmitLabel = (relation: AnyRelation): string => {
  const name = relation["~"].state.name;
  return name ? `include.${name}` : "a nested include";
};

export const nestedProjectionNode = <TEntries extends ObjectEntries>(
  target: AnyModel,
  label: string,
  entries: TEntries
) =>
  coerce(
    withOmitProjection(rejectSelectInclude(object(entries)), target, label),
    includeToFieldForModel(target)
  );

const askingKeyRefusal = (key: string) =>
  optional(refused(`${key} cannot be selected inside recurse`));

type ProjectionWithoutAsking<Schema extends V.Object<any, any>, Key> = V.Object<
  Omit<Schema["entries"], Extract<Key, keyof Schema["entries"]>> &
    Record<Extract<Key, string>, ReturnType<typeof askingKeyRefusal>>
>;

const projectionWithoutAsking = (
  schema: V.Object<any, any>,
  key: string,
  throughModel: AnyModel | undefined
) =>
  schema.extend({
    [key]: askingKeyRefusal(key),
    ...(throughModel && { $through: THROUGH_ON_A_WALK }),
  });

const THROUGH_ON_A_WALK = optional(
  refused("$through is not supported on recurse.")
);

const coreWithThrough = <Core extends ToManyNestedTargetCore>(
  core: () => Core,
  model: AnyModel | undefined,
  junctionSchemas: JunctionSchemas
): (() => Core) => {
  if (!model) return core;
  const through = { $through: getThroughSelectSchema(model) };
  let select: VibSchema<any, any> | undefined;
  let include: VibSchema<any, any> | undefined;
  const where = whereWithLinkFilter(() => core().where, junctionSchemas);
  return () => {
    const own = core();
    return {
      get where() {
        return where();
      },
      get orderBy() {
        return own.orderBy;
      },
      get whereUnique() {
        return own.whereUnique;
      },
      get omit() {
        return own.omit;
      },
      get select() {
        return (select ??= (own.select as V.Object<any, any>).extend(through));
      },
      get include() {
        return (include ??= (own.include as V.Object<any, any>).extend(
          through
        ));
      },
    } as Core;
  };
};

/** The clauses a to-many recursive node adds beside the shared entries. */
type RecursiveClauses = Readonly<
  Record<string, VibSchema<any, any> | (() => VibSchema<any, any>)>
>;

/**
 * The one recursive node: the four entries every recursive node shares, beside
 * the collection clauses a to-many node adds, under the ordinary node's
 * `rejectSelectInclude` + `withNestedOmit` + `includeToField` chain.
 */
const buildRecursiveNode = <S extends RelationState, T extends SchemaGetter<S>>(
  target: AnyModel,
  label: string,
  field: string,
  recurrence: RecurrenceSchema,
  targetSchemas: T,
  collectionClauses: RecursiveClauses = {},
  throughModel?: AnyModel
) => {
  const proj = (schema: V.Object<any, any>) =>
    projectionWithoutAsking(schema, field, throughModel);
  return nestedProjectionNode(target, label, {
    ...collectionClauses,
    select: () => proj(targetSchemas().core.select),
    include: () => proj(targetSchemas().core.include),
    omit: () => targetSchemas().core.omit,
    recurse: recurrence,
  });
};

/**
 * The factory tail every relation node shares: the ordinary language alone
 * where the slot cannot recurse, and beside it the recursive node where it can.
 * The collection clauses are built only for a slot that recurses.
 */
const withRecurrence = <S extends RelationState, T extends SchemaGetter<S>>(
  ordinary: V.Union<readonly [VibSchema<any, any>, VibSchema<any, any>]>,
  target: AnyModel,
  label: string,
  resolved: ResolvedSlot,
  reader: AnyModel,
  targetSchemas: T,
  collectionClauses?: () => RecursiveClauses
) => {
  const recurrence = recurrenceSchema(resolved, reader);
  if (!recurrence) return ordinary;
  return withRecursiveNode(
    ordinary,
    buildRecursiveNode(
      target,
      label,
      resolved.slot.field,
      recurrence,
      targetSchemas,
      collectionClauses?.(),
      junctionModelOf(resolved)
    )
  );
};

type RecursiveProjectionSchemas<S extends RelationState, Key> = {
  readonly select: ProjectionWithoutAsking<
    GetTargetSchemas<S>["core"]["select"],
    Key
  >;
  readonly include: ProjectionWithoutAsking<
    GetTargetSchemas<S>["core"]["include"],
    Key
  >;
};

type ToOneRecursiveNodeSchema<
  Source extends AnyModel,
  Key,
  S extends RelationState,
> = IncludeToField<
  V.Object<
    {
      recurse: RecurrenceFor<Source, Key, S>;
      where: UnavailableRecursiveClauseSchema;
      orderBy: UnavailableRecursiveClauseSchema;
      select: () => RecursiveProjectionSchemas<S, Key>["select"];
      include: () => RecursiveProjectionSchemas<S, Key>["include"];
      omit: () => GetTargetSchemas<S>["core"]["omit"];
    },
    { atLeast: ["recurse"] }
  >
>;

// Eligibility belongs to the node's required `recurse` value. Choosing the
// whole arm eagerly compares cyclic model graphs for ordinary includes too.
// Ineligible nodes retain `recurse: never` and cannot admit a payload.

/**
 * Nested `distinct`: scalar field names of the RELATED model, deduplicating
 * that relation's ordered rows before `take`/`skip` window them (the same
 * enum-of-scalars schema the top-level findMany args use).
 */
type NestedDistinctSchema<S extends RelationState> = V.Enum<
  StringKeyOf<TargetModel<S>["~"]["state"]["scalars"]>[],
  { array: true }
>;

type IncludeToField<Schema extends V.Object<any, any>> = V.Coerce<
  Schema,
  Schema[" vibInferred"]["1"] & { select?: Record<string, true> }
>;

const includeToFieldForModel =
  (target: AnyModel) =>
  <V extends Record<string, any>>(
    value: V
  ): V & { select?: Record<string, true> } =>
    (Object.hasOwn(value, "select") && value.select !== false) ||
    projectableScalarNames(target).length === 0
      ? value
      : { ...value, select: buildSelectionForModel(target) };

type BooleanToSelect = V.Coerce<
  V.Boolean,
  { select?: Record<string, true> } | false
>;

/**
 * The node a bare `true` desugars to: an explicit projection of the target's
 * projectable scalars, FRESH on every parse so the engine never receives a
 * schema-level singleton it could mutate. A target with nothing projectable
 * yields `{}`, which the builder reads as "default row".
 */
export const defaultSelectionNode = (
  target: AnyModel
): { select?: Record<string, true> } => {
  return projectableScalarNames(target).length > 0
    ? { select: buildSelectionForModel(target) }
    : {};
};

const booleanToSelect = (target: AnyModel): BooleanToSelect =>
  coerce(
    boolean(),
    (value: boolean): { select?: Record<string, true> } | false =>
      value ? defaultSelectionNode(target) : false
  );

export type ToOneIncludeSchema<
  Source extends AnyModel,
  Key,
  S extends RelationState,
> = V.Union<
  readonly [
    BooleanToSelect,
    IncludeToField<
      V.Object<{
        select: () => GetTargetSchemas<S>["core"]["select"];
        include: () => GetTargetSchemas<S>["core"]["include"];
        omit: () => GetTargetSchemas<S>["core"]["omit"];
        recurse: UnavailableRecurrenceSchema;
      }>
    >,
    ToOneRecursiveNodeSchema<Source, Key, S>,
  ]
>;
export const toOneIncludeFactory = <
  Source extends AnyModel,
  Key,
  S extends RelationState,
  T extends SchemaGetter<S>,
>(
  relation: AnyRelation,
  resolved: ResolvedSlot,
  reader: AnyModel,
  targetSchemas: T
): ToOneIncludeSchema<Source, Key, S> => {
  const target = getTargetModel(relation);
  const label = nestedOmitLabel(relation);
  const ordinary = union([
    booleanToSelect(target),
    nestedProjectionNode(target, label, {
      ...coreProjectionEntries(() => targetSchemas().core),
      recurse: unavailableRecurrence(),
    }),
  ]);
  return withRecurrence(
    ordinary,
    target,
    label,
    resolved,
    reader,
    targetSchemas
  ) as never;
};

/**
 * THE TO-MANY NESTED NODE — `{ where, orderBy, take, skip, cursor, distinct,
 * select, include, omit }`, with `select`/`include` mutually exclusive on the
 * same node (Prisma parity).
 *
 * `take`/`skip`/`cursor`/`distinct` are the very schemas the top level uses: a
 * negative `take` is Prisma's "last N" (the relation subquery runs the reversed
 * order with an absolute limit and the parser restores the logical order), a
 * non-integer take or a negative skip is refused with the top-level message,
 * `cursor` is a whereUnique of the RELATED model applied per parent, and
 * `distinct` names scalars of the RELATED model.
 *
 * DECOUPLED FROM `RelationState` on purpose. Everything the node needs reduces
 * to four facts — the target model (default projection + `omit` desugaring),
 * the label an `omit` failure carries, the target's core schemas, and the
 * target's scalar names for `distinct`. Naming those four directly is what lets
 * a SECOND caller build the identical node without a relation to read them off:
 * a polymorphic collection's per-variant arm
 * (`./polymorphic/select-include.ts`), whose target is chosen by a
 * discriminator rather than by an edge.
 *
 * Extracted rather than hand-copied. Two hand-written copies of these nine keys
 * under `rejectSelectInclude` + `withOmitProjection` + `includeToField` would be
 * two things to keep in step, and the drift would be silent — a polymorphic arm
 * quietly missing `cursor`, say, reads as "not supported" rather than as a bug.
 * `to-many.core.test.ts` is the regression net for the extraction itself.
 */
/** The six core schemas of the related model a to-many node reaches for. */
export type ToManyNestedTargetCore = {
  readonly where: VibSchema<any, any>;
  readonly orderBy: VibSchema<any, any>;
  readonly whereUnique: VibSchema<any, any>;
  readonly select: VibSchema<any, any>;
  readonly include: VibSchema<any, any>;
  readonly omit: VibSchema<any, any>;
};

export type ToManyNestedNodeSchema<
  Core extends ToManyNestedTargetCore,
  Distinct,
> = IncludeToField<
  V.Object<{
    where: () => Core["where"];
    orderBy: () => V.Union<
      readonly [Core["orderBy"], V.Array<Core["orderBy"]>]
    >;
    take: PaginationTakeSchema;
    skip: PaginationSkipSchema;
    cursor: () => Core["whereUnique"];
    distinct: Distinct;
    select: () => Core["select"];
    include: () => Core["include"];
    omit: () => Core["omit"];
    recurse: UnavailableRecurrenceSchema;
  }>
>;

export const buildToManyNestedNode = <
  Core extends ToManyNestedTargetCore,
  ScalarNames extends string[],
>(config: {
  readonly targetModel: AnyModel;
  readonly label: string;
  readonly core: () => Core;
  readonly scalarNames: ScalarNames;
}): ToManyNestedNodeSchema<Core, V.Enum<ScalarNames, { array: true }>> => {
  const { targetModel, label, scalarNames } = config;
  // ELEMENT access, not `core().where`: a dotted read on a value of generic
  // type collapses to the CONSTRAINT's property (`VibSchema<any, any>`), which
  // erases the caller's real schema and with it the whole nested node's input
  // type. Keying with a generic `K` keeps the deferred `Core[K]`.
  const at = <K extends keyof Core>(key: K): Core[K] => config.core()[key];
  return nestedProjectionNode(targetModel, label, {
    where: () => at("where"),
    orderBy: () => refuseRankOrderBy(termOrList(at("orderBy"))),
    take: paginationTake(),
    skip: paginationSkip(),
    cursor: () => at("whereUnique"),
    distinct: enum_(scalarNames, { array: true }),
    select: () => at("select"),
    include: () => at("include"),
    omit: () => at("omit"),
    recurse: unavailableRecurrence(),
  });
};

type ToManyRecursiveNodeSchema<
  Source extends AnyModel,
  Key,
  S extends RelationState,
> = IncludeToField<
  V.Object<
    {
      where: () => GetTargetSchemas<S>["core"]["where"];
      orderBy: () => V.Union<
        readonly [
          GetTargetSchemas<S>["core"]["orderBy"],
          V.Array<GetTargetSchemas<S>["core"]["orderBy"]>,
        ]
      >;
      take: UnavailableRecursiveClauseSchema;
      skip: UnavailableRecursiveClauseSchema;
      cursor: UnavailableRecursiveClauseSchema;
      distinct: UnavailableRecursiveClauseSchema;
      select: () => RecursiveProjectionSchemas<S, Key>["select"];
      include: () => RecursiveProjectionSchemas<S, Key>["include"];
      omit: () => GetTargetSchemas<S>["core"]["omit"];
      recurse: RecurrenceFor<Source, Key, S>;
    },
    { atLeast: ["recurse"] }
  >
>;

/**
 * The target's core as a slot with a declared junction model reads it, and the
 * target's own core everywhere else. Nothing here resolves the junction model
 * until a query's own selection reads this slot's `select` or `include`.
 */
type ThroughCore<Source, Key, S extends RelationState, Core> = [
  JunctionModelOf<Source, Key, { readonly "~": { readonly state: S } }>,
] extends [never]
  ? Core
  : Core extends ToManyNestedTargetCore
    ? JunctionModelOf<
        Source,
        Key,
        { readonly "~": { readonly state: S } }
      > extends infer M extends AnyModel
      ? Omit<Core, "where" | "select" | "include"> & {
          readonly where: WhereWithLinkFilter<Core["where"], M>;
          readonly select: WithThroughKey<Core["select"], M>;
          readonly include: WithThroughKey<Core["include"], M>;
        }
      : Core
    : Core;

/**
 * Reads the projection's inferred halves and never its entries: rebuilding the
 * object from `entries` would resolve the target's relation members while one
 * of them is being resolved, which is circular in every self relation (TS2615).
 */
type WithThroughKey<
  Schema extends VibSchema<any, any>,
  M extends AnyModel,
> = VibSchema<
  Schema[" vibInferred"]["0"] & {
    $through?: ThroughSelectSchema<M>[" vibInferred"]["0"];
  },
  Schema[" vibInferred"]["1"]
>;

export type ToManyIncludeSchema<
  Source extends AnyModel,
  Key,
  S extends RelationState,
> = V.Union<
  readonly [
    BooleanToSelect,
    ToManyNestedNodeSchema<
      ThroughCore<Source, Key, S, GetTargetSchemas<S>["core"]>,
      NestedDistinctSchema<S>
    >,
    ToManyRecursiveNodeSchema<Source, Key, S>,
  ]
>;
export const toManyIncludeFactory = <
  Source extends AnyModel,
  Key,
  S extends RelationState,
  T extends SchemaGetter<S>,
>(
  relation: AnyRelation,
  resolved: ResolvedSlot,
  reader: AnyModel,
  targetSchemas: T,
  junctionSchemas: JunctionSchemas = undefined
): ToManyIncludeSchema<Source, Key, S> => {
  const target = getTargetModel(relation);
  const label = nestedOmitLabel(relation);
  const ordinary = union([
    booleanToSelect(target),
    buildToManyNestedNode({
      targetModel: target,
      label,
      core: coreWithThrough(
        () => targetSchemas().core,
        junctionModelOf(resolved),
        junctionSchemas
      ),
      scalarNames: Object.keys(target["~"].state.scalars),
    }),
  ]);
  return withRecurrence(
    ordinary,
    target,
    label,
    resolved,
    reader,
    targetSchemas,
    () => ({
      where: () => targetSchemas().core.where,
      orderBy: () =>
        refuseRankOrderBy(termOrList(targetSchemas().core.orderBy)),
      take: unavailableRecursiveClause("take"),
      skip: unavailableRecursiveClause("skip"),
      cursor: unavailableRecursiveClause("cursor"),
      distinct: unavailableRecursiveClause("distinct"),
    })
  ) as never;
};

/**
 * Relation-level args are the same shape in select and include position
 * (Prisma parity: select/include can alternate down the relation tree)
 */
export type ToOneSelectSchema<
  Source extends AnyModel,
  Key,
  S extends RelationState,
> = ToOneIncludeSchema<Source, Key, S>;
export const toOneSelectFactory = toOneIncludeFactory;

export type ToManySelectSchema<
  Source extends AnyModel,
  Key,
  S extends RelationState,
> = ToManyIncludeSchema<Source, Key, S>;
export const toManySelectFactory = toManyIncludeFactory;
