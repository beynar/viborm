import type { AnyModel } from "@schema/model";
import type { DecimalListScalarKeys, StringKeyOf } from "@schema/model/helper";
import type { ScalarState } from "@schema/scalars";
import { array } from "../../primitives/array";
import { boolean } from "../../primitives/boolean";
import { enum_ } from "../../primitives/enum";
import { lazyEntriesFromObject } from "../../primitives/from-object";
import { patchValidate } from "../../primitives/helpers";
import { number } from "../../primitives/number";
import { object } from "../../primitives/object";
import { noOperandExpression } from "../../primitives/operand";
import { point } from "../../primitives/point";
import { refused } from "../../primitives/refused";
import { union } from "../../primitives/union";
import type { V } from "../../primitives/v";
import type { VibSchema } from "../../types";
import type { ScalarSchemas } from "../index";

const orderEnum = enum_(["asc", "desc"]);
const vectorDistanceMetricSchema = enum_(["l2", "cosine", "ip"]);
const forbiddenOrderByKeySchema = (key: string): VibSchema<never, never> =>
  refused(`OrderBy key '${key}' is not valid here.`);

export const sortOrderSchema = union([
  orderEnum,
  object(
    {
      sort: orderEnum,
      nulls: enum_(["first", "last"]),
      _distance: forbiddenOrderByKeySchema("_distance"),
    },
    { atLeast: ["sort"] }
  ),
]);
export type SortOrderSchema = typeof sortOrderSchema;

export const vectorDistanceOrderSchema = object(
  {
    _distance: object(
      {
        to: array(number()),
        metric: vectorDistanceMetricSchema,
        sort: orderEnum,
        approximate: boolean(),
      },
      { atLeast: ["to", "metric"] }
    ),
    sort: forbiddenOrderByKeySchema("sort"),
    nulls: forbiddenOrderByKeySchema("nulls"),
  },
  { atLeast: ["_distance"] }
);

export const pointDistanceOrderSchema = object(
  {
    _distance: object(
      {
        to: point(),
        sort: orderEnum,
      },
      { partial: false }
    ),
    sort: forbiddenOrderByKeySchema("sort"),
    nulls: forbiddenOrderByKeySchema("nulls"),
  },
  { atLeast: ["_distance"] }
);
export type PointDistanceOrderSchema = typeof pointDistanceOrderSchema;

export const vectorSortOrderSchema = union([
  sortOrderSchema,
  vectorDistanceOrderSchema,
]);
export type VectorSortOrderSchema = typeof vectorSortOrderSchema;

/**
 * Build orderBy schema - sort direction for each scalar field and nested relation ordering
 */
type ModelStateOf<M extends AnyModel> = M["~"]["state"];
type ModelScalars<M extends AnyModel> = ModelStateOf<M>["scalars"];
type ModelScalarKey<M extends AnyModel> = StringKeyOf<ModelScalars<M>>;
type ScalarStateOf<F> = F extends { "~": { state: infer S } }
  ? S extends ScalarState
    ? S
    : never
  : never;
type ModelDecimalListScalarKeys<M extends AnyModel> = Extract<
  DecimalListScalarKeys<ModelScalars<M>>,
  ModelScalarKey<M>
>;
export type OrderableScalarKeys<M extends AnyModel> = Exclude<
  ModelScalarKey<M>,
  ModelDecimalListScalarKeys<M> | PointScalarKeys<M>
>;
type VectorScalarKeys<M extends AnyModel> = {
  [K in keyof ModelScalars<M>]: ScalarStateOf<
    ModelScalars<M>[K]
  >["type"] extends "vector"
    ? K extends string
      ? K
      : never
    : never;
}[keyof ModelScalars<M>];
type PointScalarKeys<M extends AnyModel> = {
  [K in keyof ModelScalars<M>]: ScalarStateOf<
    ModelScalars<M>[K]
  >["type"] extends "point"
    ? K extends string
      ? K
      : never
    : never;
}[keyof ModelScalars<M>];
type NonVectorScalarKeys<M extends AnyModel> = Exclude<
  OrderableScalarKeys<M>,
  VectorScalarKeys<M>
>;

/** A decimal list has equality semantics, but no portable numeric ordering. */
export const isOrderableScalarState = (state: ScalarState): boolean =>
  state.type !== "point" && (state.type !== "decimal" || state.array !== true);

export const decimalListOrderByRefusalSchema = refused(
  "Decimal list cannot be ordered."
);
export type DecimalListOrderByRefusalSchema =
  typeof decimalListOrderByRefusalSchema;

export function isDecimalListScalarKey<M extends AnyModel>(
  model: M,
  fieldName: ModelScalarKey<M>
): fieldName is ModelDecimalListScalarKeys<M> {
  const state = model["~"].state.scalars[fieldName]["~"].state;
  return state.type === "decimal" && state.array === true;
}

/**
 * A polymorphic slot is orderable exactly as far as its cardinality allows: a
 * COLLECTION offers `{ _count }` like any list relation, a to-one slot offers a
 * named refusal (there is no single column to sort by when the target model is
 * chosen per row). Both entries exist, because the family key set is identical
 * across cardinalities — see `relations/polymorphic/index.ts` for why.
 */
export type OrderBySchema<
  M extends AnyModel,
  F extends ScalarSchemas<M>,
> = V.Object<
  V.FromKeys<NonVectorScalarKeys<M>[], SortOrderSchema>["entries"] &
    V.FromKeys<VectorScalarKeys<M>[], VectorSortOrderSchema>["entries"] &
    V.FromKeys<PointScalarKeys<M>[], PointDistanceOrderSchema>["entries"] &
    V.FromKeys<
      ModelDecimalListScalarKeys<M>[],
      DecimalListOrderByRefusalSchema
    >["entries"] &
    V.FromObject<F["relations"], "orderBy">["entries"] &
    V.FromObject<F["polymorphic"], "orderBy">["entries"]
>;
export const getOrderBySchema = <
  M extends AnyModel,
  F extends ScalarSchemas<M>,
>(
  model: M,
  fieldSchemas: F
): OrderBySchema<M, F> => {
  const entries: Record<string, VibSchema<any, any>> = {};
  const scalars = model["~"].state.scalars;
  for (const fieldName of Object.keys(scalars) as ModelScalarKey<M>[]) {
    const type = scalars[fieldName]["~"].state.type;
    entries[fieldName] = isDecimalListScalarKey(model, fieldName)
      ? decimalListOrderByRefusalSchema
      : type === "vector"
        ? vectorSortOrderSchema
        : type === "point"
          ? pointDistanceOrderSchema
          : sortOrderSchema;
  }

  const schema = object({
    ...entries,
    ...lazyEntriesFromObject<F["relations"], "orderBy">(
      fieldSchemas.relations,
      "orderBy"
    ),
    ...lazyEntriesFromObject<F["polymorphic"], "orderBy">(
      fieldSchemas.polymorphic,
      "orderBy"
    ),
  }) as OrderBySchema<M, F>;
  const closed = noOperandExpression(schema, "'orderBy'");
  return patchValidate(schema, () => closed["~standard"].validate);
};
