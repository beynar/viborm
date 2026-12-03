import type { AnyModel } from "@schema/model";
import type { DecimalListScalarKeys, StringKeyOf } from "@schema/model/helper";
import type { ScalarState } from "@schema/scalars";
import { lazyEntriesFromObject } from "../../primitives/from-object";
import { entriesFromKeys } from "../../primitives/record";
import v, { type V } from "../../primitives/v";
import type { VibSchema } from "../../types";
import type { ScalarSchemas } from "../index";

const orderEnum = v.enum(["asc", "desc"]);
const vectorDistanceMetricSchema = v.enum(["l2", "cosine"]);
const forbiddenOrderByKeySchema = (key: string): VibSchema<never, never> =>
  v.refused(`OrderBy key '${key}' is not valid here.`);

export const sortOrderSchema = v.union([
  orderEnum,
  v.object(
    {
      sort: orderEnum,
      nulls: v.enum(["first", "last"]),
      _distance: forbiddenOrderByKeySchema("_distance"),
    },
    { atLeast: ["sort"] }
  ),
]);
export type SortOrderSchema = typeof sortOrderSchema;

export const vectorDistanceOrderSchema = v.object(
  {
    _distance: v.object(
      {
        to: v.array(v.number()),
        metric: vectorDistanceMetricSchema,
        sort: orderEnum,
        /** Nearest first, an index may answer: approximate, possibly short of `take`. */
        approximate: v.boolean(),
      },
      { atLeast: ["to", "metric"] }
    ),
    sort: forbiddenOrderByKeySchema("sort"),
    nulls: forbiddenOrderByKeySchema("nulls"),
  },
  { atLeast: ["_distance"] }
);

export const pointDistanceOrderSchema = v.object(
  {
    _distance: v.object(
      {
        to: v.point(),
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

export const vectorSortOrderSchema = v.union([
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

export const decimalListOrderByRefusalSchema = v.refused(
  "A decimal list cannot be used for numeric ordering."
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
  const vectorScalarKeys: VectorScalarKeys<M>[] = [];
  const pointScalarKeys: PointScalarKeys<M>[] = [];
  const nonVectorScalarKeys: NonVectorScalarKeys<M>[] = [];
  const decimalListScalarKeys: ModelDecimalListScalarKeys<M>[] = [];

  const scalarKeys = Object.keys(
    model["~"].state.scalars
  ) as ModelScalarKey<M>[];

  for (const fieldName of scalarKeys) {
    if (isDecimalListScalarKey(model, fieldName)) {
      decimalListScalarKeys.push(fieldName);
      continue;
    }
    const scalar = model["~"].state.scalars[fieldName];
    const state = scalar["~"].state;
    if (state.type === "vector") {
      vectorScalarKeys.push(fieldName as VectorScalarKeys<M>);
      continue;
    }
    if (state.type === "point") {
      pointScalarKeys.push(fieldName as PointScalarKeys<M>);
      continue;
    }
    nonVectorScalarKeys.push(fieldName as NonVectorScalarKeys<M>);
  }

  const scalarEntries = entriesFromKeys<
    NonVectorScalarKeys<M>[],
    typeof sortOrderSchema
  >(nonVectorScalarKeys, sortOrderSchema);
  const vectorEntries = entriesFromKeys<
    VectorScalarKeys<M>[],
    typeof vectorSortOrderSchema
  >(vectorScalarKeys, vectorSortOrderSchema);
  const pointEntries = entriesFromKeys<
    PointScalarKeys<M>[],
    PointDistanceOrderSchema
  >(pointScalarKeys, pointDistanceOrderSchema);
  const decimalListEntries = entriesFromKeys<
    ModelDecimalListScalarKeys<M>[],
    DecimalListOrderByRefusalSchema
  >(decimalListScalarKeys, decimalListOrderByRefusalSchema);

  const relationEntries = lazyEntriesFromObject<F["relations"], "orderBy">(
    fieldSchemas.relations,
    "orderBy"
  );
  const polymorphicEntries = lazyEntriesFromObject<F["polymorphic"], "orderBy">(
    fieldSchemas.polymorphic,
    "orderBy"
  );

  const schema = v.object({
    ...scalarEntries,
    ...vectorEntries,
    ...pointEntries,
    ...decimalListEntries,
    ...relationEntries,
    ...polymorphicEntries,
  });
  // This fresh model-owned object retains entries/extend; only its validation
  // closes the unsupported expression boundary before enum/union matching.
  const closed = v.noOperandExpression(schema, "'orderBy'");
  Reflect.set(schema["~standard"], "validate", closed["~standard"].validate);
  return schema;
};
