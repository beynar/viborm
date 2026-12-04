import type { AnyModel } from "@schema/model";
import type { DecimalListScalarKeys, StringKeyOf } from "@schema/model/helper";
import { type AnyRelation, isVariantRelationState } from "@schema/relation";
import type {
  Cardinality,
  TargetKind,
} from "@schema/relation/static-membership";
import type { RelationState } from "@schema/relation/types";
import type { ScalarState } from "@schema/scalars";
import {
  type AggregateOrderSchemas,
  getAggregateOrderSchemas,
} from "@validation/model/args/aggregate";
import {
  type DecimalListOrderByRefusalSchema,
  decimalListOrderByRefusalSchema,
  isDecimalListScalarKey,
  type OrderableScalarKeys,
  type SortOrderSchema,
  sortOrderSchema,
  type VectorSortOrderSchema,
  vectorSortOrderSchema,
} from "@validation/model/core/orderby";
import { enum_ } from "../primitives/enum";
import { lazyRef } from "../primitives/lazy";
import { object } from "../primitives/object";
import { refused } from "../primitives/refused";
import type { V } from "../primitives/v";
import type { SchemaGetter, TargetModel } from "./helpers";

type ModelStateOf<M extends AnyModel> = M["~"]["state"];
type ModelScalars<M extends AnyModel> = ModelStateOf<M>["scalars"];
type ModelScalarKey<M extends AnyModel> = StringKeyOf<ModelScalars<M>>;
type ModelDecimalListScalarKey<M extends AnyModel> = DecimalListScalarKeys<
  ModelScalars<M>
>;

type ScalarStateOf<F> = F extends { "~": { state: infer S } }
  ? S extends ScalarState
    ? S
    : never
  : never;

type VectorScalarKey<M extends AnyModel> = {
  [K in keyof ModelScalars<M>]: ScalarStateOf<
    ModelScalars<M>[K]
  >["type"] extends "vector"
    ? K extends string
      ? K
      : never
    : never;
}[keyof ModelScalars<M>];

type NonVectorScalarKey<M extends AnyModel> = Exclude<
  OrderableScalarKeys<M>,
  VectorScalarKey<M>
>;

type ModelScalarOrderByEntries<M extends AnyModel> = V.FromKeys<
  NonVectorScalarKey<M>[],
  SortOrderSchema
>["entries"] &
  V.FromKeys<VectorScalarKey<M>[], VectorSortOrderSchema>["entries"] &
  V.FromKeys<
    ModelDecimalListScalarKey<M>[],
    DecimalListOrderByRefusalSchema
  >["entries"];

type RuntimeRelationMap = Record<string, AnyRelation>;

/**
 * Maximum number of to-one relation hops an `orderBy` chain may cross, e.g.
 * `orderBy: { a: { b: { c: { name: 'asc' } } } }` is 3 hops.
 *
 * Raised 3 -> 8 by decision D-5 (docs/architecture/prisma-parity-v2-plan.md).
 * Lifting it further, or removing it, needs a lazy self-reference in the
 * orderBy schema rather than this bounded strict-schema recursion.
 *
 * This is the FRONT LINE: past the cap the schema simply stops offering
 * relation keys, so an over-deep chain is rejected here as an unknown key.
 * It is now also the ONLY line. The V1 builder that re-checked the same cap
 * while building joins (`query-engine/builders/relation-orderby-builder.ts`)
 * was retired with the pattern experiment, so there is no second constant to
 * keep equal; tests/contracts/engine/query/orderby-relation-depth.core.test.ts
 * pins that this one owns it.
 */
const MAX_RELATION_ORDER_DEPTH = 8;

/**
 * Type-level twin of MAX_RELATION_ORDER_DEPTH: one tuple element per allowed
 * hop, consumed by ConsumeRelationHop as the schema type recurses. Derived
 * from the constant so the two cannot drift.
 */
type BuildRelationOrderDepth<
  N extends number,
  Acc extends readonly unknown[] = [],
> = Acc["length"] extends N
  ? Acc
  : BuildRelationOrderDepth<N, [...Acc, unknown]>;

type RelationOrderDepth = BuildRelationOrderDepth<
  typeof MAX_RELATION_ORDER_DEPTH
>;

type ConsumeRelationHop<Depth extends readonly unknown[]> =
  Depth extends readonly [unknown, ...infer Rest extends readonly unknown[]]
    ? Rest
    : [];

type ToOneRelationKeys<M extends AnyModel> = {
  [K in keyof ModelStateOf<M>["relations"]]: Cardinality<
    ModelStateOf<M>["relations"][K]
  > extends "one"
    ? TargetKind<ModelStateOf<M>["relations"][K]> extends "model"
      ? K extends string
        ? K
        : never
      : never
    : never;
}[keyof ModelStateOf<M>["relations"]];

type RelationStateOf<R> = R extends { "~": { state: infer S } }
  ? S extends RelationState
    ? S
    : never
  : never;

type RelationTargetModel<R> = TargetModel<RelationStateOf<R>>;

type ToOneRelationOrderByEntries<
  M extends AnyModel,
  Depth extends readonly unknown[],
> = Depth extends readonly [unknown, ...infer Rest extends readonly unknown[]]
  ? {
      [K in ToOneRelationKeys<M>]: () => ToOneModelOrderBySchema<
        RelationTargetModel<ModelStateOf<M>["relations"][K]>,
        Rest
      >;
    }
  : Record<never, never>;

type ToOneModelOrderBySchema<
  M extends AnyModel,
  Depth extends readonly unknown[],
> = V.Object<
  ModelScalarOrderByEntries<M> & ToOneRelationOrderByEntries<M, Depth>
>;

type ToOneOrderByRemainingDepth = ConsumeRelationHop<RelationOrderDepth>;

const buildToOneOrderBySchema = <
  M extends AnyModel,
  Depth extends readonly unknown[] = ToOneOrderByRemainingDepth,
>(
  target: M,
  depth: number
): ToOneModelOrderBySchema<M, Depth> => {
  const entries: Record<string, unknown> = {};
  const { scalars, relations } = target["~"].state;
  for (const fieldName of Object.keys(scalars) as ModelScalarKey<M>[]) {
    entries[fieldName] = isDecimalListScalarKey(target, fieldName)
      ? decimalListOrderByRefusalSchema
      : scalars[fieldName]["~"].state.type === "vector"
        ? vectorSortOrderSchema
        : sortOrderSchema;
  }
  if (depth > 0) {
    for (const [relationName, relation] of Object.entries(
      relations as RuntimeRelationMap
    )) {
      const relationState = relation["~"].state;
      entries[relationName] =
        relationState.cardinality === "one" &&
        !isVariantRelationState(relationState)
          ? () =>
              lazyRef(() =>
                buildToOneOrderBySchema(
                  relation["~"].settleTarget() as AnyModel,
                  depth - 1
                )
              )
          : refused(
              `Relation orderBy '${relationName}' cannot order by to-many; use '_count'.`
            );
    }
  }
  return object(entries) as ToOneModelOrderBySchema<M, Depth>;
};

export type ToOneOrderBySchema<S extends RelationState> =
  () => ToOneModelOrderBySchema<TargetModel<S>, ToOneOrderByRemainingDepth>;

export const toOneOrderByFactory = <
  S extends RelationState,
  T extends SchemaGetter<S>,
>(
  relation: AnyRelation,
  _targetSchemas: T
): ToOneOrderBySchema<S> => {
  return () =>
    lazyRef(() =>
      buildToOneOrderBySchema(
        relation["~"].settleTarget() as TargetModel<S>,
        MAX_RELATION_ORDER_DEPTH - 1
      )
    );
};

const requireOneAggregate = (
  term: Record<string, unknown>
): string | undefined => {
  const keys = Object.keys(term);
  const aggregate = keys[0];
  return keys.length > 1 ||
    (aggregate !== undefined &&
      aggregate !== "_count" &&
      Object.keys(term[aggregate] as object).length !== 1)
    ? "To-many orderBy takes one aggregate; use array."
    : undefined;
};

export type ToManyOrderBySchema<S extends RelationState> = V.Object<
  {
    _count: V.Enum<["asc", "desc"]>;
  } & AggregateOrderSchemas<TargetModel<S>, SortOrderSchema>,
  { readonly refuse: typeof requireOneAggregate }
>;
export const toManyOrderByFactory = <S extends RelationState>(
  relation: AnyRelation
): ToManyOrderBySchema<S> =>
  object(
    {
      _count: enum_(["asc", "desc"]),
      ...getAggregateOrderSchemas(
        relation["~"].settleTarget() as AnyModel,
        sortOrderSchema
      ),
    },
    { refuse: requireOneAggregate }
  ) as ToManyOrderBySchema<S>;
