// Aggregate operation args schema factories

import type { AnyModel } from "@schema/model";
import type {
  DecimalListScalarKeys,
  NonPointScalarKeys,
  NumericScalarKeys,
  PointScalarKeys,
  ScalarKeys,
} from "@schema/model/helper";
import type { ScalarState } from "@schema/scalars/common";
import type { DecimalDescriptor } from "@validation/primitives/decimal-codec";
import {
  noOperandExpression,
  scopeOperands,
} from "@validation/primitives/operand";
import { array } from "../../primitives/array";
import { boolean } from "../../primitives/boolean";
import { decimal } from "../../primitives/decimal";
import { enum_ } from "../../primitives/enum";
import { createSchema, fail } from "../../primitives/helpers";
import { lazyRef } from "../../primitives/lazy";
import { literal } from "../../primitives/literal";
import { number } from "../../primitives/number";
import { object } from "../../primitives/object";
import { optional } from "../../primitives/optional";
import { valueNodeOr } from "../../primitives/parameter";
import { entriesFromKeys, fromKeys } from "../../primitives/record";
import { refused } from "../../primitives/refused";
import { ok } from "../../primitives/result";
import { shorthandArray } from "../../primitives/shorthand";
import { termOrList } from "../../primitives/single-or-array";
import { union } from "../../primitives/union";
import type { V } from "../../primitives/v";
import type {
  InferInput,
  InferOutput,
  ValidationIssue,
  VibSchema,
} from "../../types";
import { isRecord } from "../../value-guards";
import type { CoreSchemas } from "../core";
import {
  type DecimalListOrderByRefusalSchema,
  decimalListOrderByRefusalSchema,
  isOrderableScalarState,
  type OrderableScalarKeys,
  orderEnum,
  refuseRankOrderBy,
  type SortOrderSchema,
  sortOrderSchema,
} from "../core/orderby";
import {
  type ModelOmittedKeys,
  projectableScalarNames,
} from "../core/projection";
import type { ScalarSchemas } from "../index";
import {
  type PaginationSkipSchema,
  type PaginationTakeSchema,
  paginationSkip,
  paginationTake,
} from "./pagination";
import {
  type GroupByMember,
  groupedColumn,
  isTimeZoneName,
  TIME_STEPS,
  type TimeStep,
} from "./time-step";

// =============================================================================
// AGGREGATE SCALAR SCHEMAS
// =============================================================================

/**
 * Build aggregate scalar schemas (for _count, _avg, _sum, _min, _max)
 * Following Prisma's API:
 * - _count: can be `true` or object with `_all` + all scalar names
 * - _avg, _sum: only numeric scalars (int, number, decimal, bigint)
 * - _min, _max: scalar columns, never list containers
 */
type OptionalBoolean = V.Boolean<{ optional: true }>;
type AggregateValueRefusalSchema = VibSchema<never, never>;

const SUMMABLE_SCALAR_TYPES = ["int", "number", "decimal", "bigint"];

/**
 * Whether `_sum` and `_avg` mean anything for this scalar.
 *
 * Numeric KIND is not enough on its own: a `s.decimal({...}).array()` is a
 * container — one JSON document per row on every provider that has one at all —
 * and there is no column-wide addition of documents to ask for. Plan 5.3 names
 * the shape: "the current aggregate/order builders must exclude list states
 * rather than sorting JSON or admitting `_sum` by scalar kind alone". Admitting
 * it by kind is what left a decimal list offering `_sum` with a `v.number()`
 * operand — the one operand shape this scalar exists to remove.
 *
 * `_count` remains available because a count of non-null containers is a row
 * count like any other. Value aggregates never order or combine list
 * containers.
 */
const isSummableScalar = (state: ScalarState): boolean =>
  state.array !== true && SUMMABLE_SCALAR_TYPES.includes(state.type);

/**
 * Count keys include "_all" plus all scalar names
 */
type ModelStateOf<M extends AnyModel> = M["~"]["state"];

/**
 * A field the model's `.omit()` hides never leaves the database, so no value
 * aggregate (`_avg`, `_sum`, `_min`, `_max`) and no `by` names it: each would
 * return the value, or a value computed from it, that `select` refuses.
 * `_count`, `where`, `having` and `orderBy` keep it, as `where` and `orderBy`
 * of a find do: none returns the value. So only the projections subtract it;
 * the eligible keys below are shared with the order members and keep it.
 */
type ProjectableKeys<M extends AnyModel, K> = Exclude<K, ModelOmittedKeys<M>>;

type AggregateScalarKeys<M extends AnyModel> = Exclude<
  NonPointScalarKeys<ModelStateOf<M>["scalars"]>,
  ListScalarKeys<M>
>;

export type CountScalarKeys<M extends AnyModel> =
  | "_all"
  | ScalarKeys<ModelStateOf<M>["scalars"]>;

type ListAggregateEntries<M extends AnyModel> = V.FromKeys<
  ListScalarKeys<M>[],
  AggregateValueRefusalSchema
>["entries"];

type PointAggregateEntries<M extends AnyModel> = V.FromKeys<
  PointScalarKeys<ModelStateOf<M>["scalars"]>[],
  AggregateValueRefusalSchema
>["entries"];

type AggregateValueSchema<M extends AnyModel, K extends string> = V.Object<
  V.FromKeys<ProjectableKeys<M, K>[], OptionalBoolean>["entries"] &
    ListAggregateEntries<M> &
    PointAggregateEntries<M>
>;

/**
 * Aggregate scalar schemas with proper typing
 */
export type AggregateScalarSchemas<M extends AnyModel> = {
  /** Count can include _all and any scalar */
  count: V.FromKeys<CountScalarKeys<M>[], OptionalBoolean>;
  /** Avg only works on numeric scalars */
  avg: AggregateValueSchema<M, NumericScalarKeys<ModelStateOf<M>["scalars"]>>;
  /** Sum only works on numeric scalars */
  sum: AggregateValueSchema<M, NumericScalarKeys<ModelStateOf<M>["scalars"]>>;
  /** Min works on scalar columns, not list containers */
  min: AggregateValueSchema<M, AggregateScalarKeys<M>>;
  /** Max works on scalar columns, not list containers */
  max: AggregateValueSchema<M, AggregateScalarKeys<M>>;
};

const listRefusal = (action: string) =>
  refused(`Lists cannot ${action}; use '_count'.`);

const geoPointAggRefusal = (action: string, aggregate: string) =>
  refused(
    `GeoPoint cannot ${action} '${aggregate}'; use '_distance' or '_count'.`
  );

const baseQueryEntries = <M extends AnyModel, F extends ScalarSchemas<M>>(
  core: CoreSchemas<M, F>
) => ({
  where: lazyRef(() => core.where),
  orderBy: lazyRef(() => refuseRankOrderBy(termOrList(core.orderBy))),
  cursor: lazyRef(() => core.whereUnique),
  take: paginationTake(),
  skip: paginationSkip(),
});

const aggSelectionEntries = <M extends AnyModel>(
  agg: AggregateScalarSchemas<M>
) => ({
  _count: union([literal(true), agg.count]),
  _avg: agg.avg,
  _sum: agg.sum,
  _min: agg.min,
  _max: agg.max,
});

const booleanOptional = boolean({ optional: true });

const buildAggGroup = (
  model: AnyModel,
  valueSchema: VibSchema<any, any>,
  listVerb: string,
  pointVerb: string,
  forOrder: boolean
) => {
  const scalars = model["~"].state.scalars;
  const countKeys = ["_all"];
  const numericKeys: string[] = [];
  const extremeKeys: string[] = [];
  const listKeys: string[] = [];
  const pointKeys: string[] = [];
  const unorderedKeys: string[] = [];
  const projectable = forOrder
    ? undefined
    : new Set(projectableScalarNames(model));

  for (const name of Object.keys(scalars)) {
    const scalar = scalars[name]!["~"].state;
    countKeys.push(name);
    if (scalar.array === true) listKeys.push(name);
    else if (scalar.type === "point") pointKeys.push(name);
    else if (forOrder && UNORDERED_EXTREMES.includes(scalar.type))
      unorderedKeys.push(name);
    else if (!projectable || projectable.has(name)) {
      extremeKeys.push(name);
      if (isSummableScalar(scalar)) numericKeys.push(name);
    }
  }

  const aggObj = (
    aggregate: "_avg" | "_sum" | "_min" | "_max",
    keys: string[]
  ) =>
    object({
      ...entriesFromKeys(keys, valueSchema),
      ...(forOrder && (aggregate === "_min" || aggregate === "_max")
        ? entriesFromKeys(
            unorderedKeys,
            refused(
              `JSON, vector, and blob cannot be ordered by '${aggregate}'.`
            )
          )
        : {}),
      ...entriesFromKeys(listKeys, listRefusal(`${listVerb} '${aggregate}'`)),
      ...entriesFromKeys(pointKeys, geoPointAggRefusal(pointVerb, aggregate)),
    });
  return {
    countKeys,
    _avg: aggObj("_avg", numericKeys),
    _sum: aggObj("_sum", numericKeys),
    _min: aggObj("_min", extremeKeys),
    _max: aggObj("_max", extremeKeys),
  };
};

export const getAggregateScalarSchemas = <M extends AnyModel>(
  model: M
): AggregateScalarSchemas<M> => {
  const {
    countKeys,
    _avg: avg,
    _sum: sum,
    _min: min,
    _max: max,
  } = buildAggGroup(model, booleanOptional, "be projected by", "use", false);
  return {
    count: fromKeys(countKeys, booleanOptional),
    avg,
    sum,
    min,
    max,
  } as AggregateScalarSchemas<M>;
};

// =============================================================================
// COUNT ARGS
// =============================================================================

/**
 * Count args following Prisma's API:
 * - where: filter records before counting
 * - orderBy: order records before cursor/take/skip pagination
 * - cursor: cursor-based pagination
 * - take: limit number of records
 * - skip: skip number of records
 * - select: which scalars to count (including _all for total count)
 */
export type CountArgs<
  M extends AnyModel,
  F extends ScalarSchemas<M>,
> = V.Object<
  {
    where: CoreSchemas<M, F>["where"];
    orderBy: V.Union<
      readonly [
        CoreSchemas<M, F>["orderBy"],
        V.Array<CoreSchemas<M, F>["orderBy"]>,
      ]
    >;
    cursor: CoreSchemas<M, F>["whereUnique"];
    take: PaginationTakeSchema;
    skip: PaginationSkipSchema;
    select: AggregateScalarSchemas<M>["count"];
  },
  { optional: true }
>;

export const getCountArgs = <M extends AnyModel, F extends ScalarSchemas<M>>(
  model: M,
  core: CoreSchemas<M, F>
): CountArgs<M, F> =>
  object(
    {
      ...baseQueryEntries(core),
      select: getAggregateScalarSchemas(model).count,
    },
    { optional: true }
  ) as CountArgs<M, F>;

export type ExistArgs<
  M extends AnyModel,
  F extends ScalarSchemas<M>,
> = V.Object<{ where: CoreSchemas<M, F>["where"] }, { optional: true }>;

export const getExistArgs = <M extends AnyModel, F extends ScalarSchemas<M>>(
  core: CoreSchemas<M, F>
): ExistArgs<M, F> =>
  object({ where: lazyRef(() => core.where) }, { optional: true });

// =============================================================================
// AGGREGATE ARGS
// =============================================================================

/**
 * Aggregate args: { where?, orderBy?, cursor?, take?, skip?, _count?, _avg?, _sum?, _min?, _max? }
 */

export type AggregateArgs<
  M extends AnyModel,
  F extends ScalarSchemas<M>,
> = V.Object<{
  where: CoreSchemas<M, F>["where"];
  orderBy: V.Union<
    readonly [
      CoreSchemas<M, F>["orderBy"],
      V.Array<CoreSchemas<M, F>["orderBy"]>,
    ]
  >;
  cursor: CoreSchemas<M, F>["whereUnique"];
  take: PaginationTakeSchema;
  skip: PaginationSkipSchema;
  _count: V.Union<
    readonly [V.Literal<true>, AggregateScalarSchemas<M>["count"]]
  >;
  _avg: AggregateScalarSchemas<M>["avg"];
  _sum: AggregateScalarSchemas<M>["sum"];
  _min: AggregateScalarSchemas<M>["min"];
  _max: AggregateScalarSchemas<M>["max"];
}>;
export const getAggregateArgs = <
  M extends AnyModel,
  F extends ScalarSchemas<M>,
  C extends CoreSchemas<M, F> = CoreSchemas<M, F>,
>(
  model: M,
  core: C
): AggregateArgs<M, F> =>
  object({
    ...baseQueryEntries(core),
    ...aggSelectionEntries(getAggregateScalarSchemas(model)),
  }) as AggregateArgs<M, F>;

// =============================================================================
// GROUP BY HAVING SCHEMA
// =============================================================================

/**
 * Having schema for groupBy follows Prisma's pattern.
 *
 * Allows filtering on:
 * - Direct scalar filters (for scalars in `by`): { country: "USA" } / { country: { in: ["USA", "UK"] } }
 * - Aggregate values: { profileViews: { _avg: { gt: 100 } }, id: { _count: { gte: 5 } } }
 *
 * For each scalar key, we accept either:
 * - the scalar's regular filter schema (same as WHERE), OR
 * - an aggregate filter object with _count/_avg/_sum/_min/_max.
 */
/**
 * One aggregate's comparison operators, over whatever operand the aggregate
 * answers in. `equals`/`not` accept null so aggregates over all-null groups
 * (e.g. `_min`) can be filtered with IS NULL / IS NOT NULL semantics.
 */
type AggregateFilterOps<O extends V.Schema, N extends V.Schema> = V.Object<
  {
    equals: N;
    in: V.Array<O>;
    notIn: V.Array<O>;
    gt: O;
    gte: O;
    lt: O;
    lte: O;
    not: N;
  },
  { optional: true }
>;

type NumericFilterOps = AggregateFilterOps<
  V.Number,
  V.Number<{
    nullable: true;
  }>
>;

type AggregateNullFilter = V.Object<
  { equals: V.Literal<null>; not: V.Literal<null> },
  { optional: true }
>;

/**
 * A decimal aggregate's operands are DECIMALS, not doubles.
 *
 * `having: { amount: { _sum: { gt: x } } }` compares against a value the
 * database computed exactly; typing `x` as a JavaScript number puts the
 * comparison back through 53 bits of mantissa, which is the one thing this
 * scalar exists to avoid. The descriptor each operand is validated against is a
 * runtime fact (the field's own, widened for `_sum`); at the type level a
 * decimal operand is the same accepted family everywhere.
 */
type DecimalFilterOps = AggregateFilterOps<
  V.Decimal,
  V.Decimal<{
    nullable: true;
  }>
>;

/**
 * `_count` is a ROW COUNT on every scalar — an integer that has nothing to do
 * with the column's domain — so it keeps the numeric operand while the four
 * value aggregates take the column's own.
 */
export type HavingAggregateScalarSchema<
  Ops extends V.Schema = NumericFilterOps,
  ValueOps extends V.Schema = Ops,
> = V.Object<
  {
    _count: NumericFilterOps;
    _avg: Ops;
    _sum: Ops;
    _min: ValueOps;
    _max: ValueOps;
  },
  { optional: true }
>;

type ListHavingAggregateScalarSchema = V.Object<
  {
    _count: NumericFilterOps;
    _avg: AggregateValueRefusalSchema;
    _sum: AggregateValueRefusalSchema;
    _min: AggregateValueRefusalSchema;
    _max: AggregateValueRefusalSchema;
  },
  { optional: true }
>;

type ListScalarKeys<M extends AnyModel> = {
  [K in keyof ModelStateOf<M>["scalars"]]: ModelStateOf<M>["scalars"][K] extends {
    "~": { state: { array: true } };
  }
    ? K
    : never;
}[keyof ModelStateOf<M>["scalars"]] &
  string;

/** The scalar keys of `M` whose declared type is `decimal`. */
type DecimalScalarKeys<M extends AnyModel> = {
  [K in keyof ModelStateOf<M>["scalars"]]: ModelStateOf<M>["scalars"][K] extends {
    "~": { state: { type: "decimal" } };
  }
    ? K
    : never;
}[keyof ModelStateOf<M>["scalars"]];

type HavingAggregateOf<
  M extends AnyModel,
  K,
  S extends V.Schema,
> = K extends DecimalScalarKeys<M>
  ? HavingAggregateScalarSchema<DecimalFilterOps>
  : HavingAggregateScalarSchema<
      K extends NumericScalarKeys<ModelStateOf<M>["scalars"]>
        ? NumericFilterOps
        : AggregateValueRefusalSchema,
      V.Union<readonly [S, AggregateNullFilter]>
    >;

type ScalarFilterBundle = {
  scalars: Record<string, { filter: V.Schema }>;
};

type ScalarFilterEntries<F extends ScalarFilterBundle> = V.FromObject<
  F["scalars"],
  "filter"
>["entries"];

/**
 * A list has one having object arm. Its shorthand array stays untouched; its
 * filter-object member receives the aggregate entries directly. A separate
 * union arm would let a forbidden aggregate key escape beside a real filter
 * key from the other arm.
 */
type WithListHavingAggregates<Value, Aggregates> =
  Value extends readonly unknown[]
    ? Value
    : Value extends object
      ? Value & Aggregates
      : Value;

type ListHavingFilterSchema<S extends V.Schema> = VibSchema<
  WithListHavingAggregates<
    InferInput<S>,
    InferInput<ListHavingAggregateScalarSchema>
  >,
  WithListHavingAggregates<
    InferOutput<S>,
    InferOutput<ListHavingAggregateScalarSchema>
  >
>;

type HavingScalarSchema<
  M extends AnyModel,
  K,
  S extends V.Schema,
> = K extends ListScalarKeys<M>
  ? ListHavingFilterSchema<S>
  : V.Union<readonly [HavingAggregateOf<M, K, S>, S]>;

export type HavingSchemaEntries<
  M extends AnyModel,
  F extends ScalarFilterBundle,
> = {
  [K in keyof ScalarFilterEntries<F>]: K extends PointScalarKeys<
    ModelStateOf<M>["scalars"]
  >
    ? AggregateValueRefusalSchema
    : ScalarFilterEntries<F>[K] extends infer S extends V.Schema
      ? HavingScalarSchema<M, K, S>
      : never;
};

/**
 * Boolean combinators, mirroring Prisma's `<Model>ScalarWhereWithAggregatesInput`
 * and viborm's own `WhereSchema`: `AND`/`NOT` take an object or an array, `OR`
 * takes an array. Thunks defer the self-reference (same recursion device the
 * where schema uses).
 */
export type HavingLogicalEntries<
  M extends AnyModel,
  F extends ScalarFilterBundle,
> = {
  AND: () => V.Optional<
    V.Union<readonly [HavingSchema<M, F>, V.Array<HavingSchema<M, F>>]>
  >;
  OR: () => V.Optional<V.Array<HavingSchema<M, F>>>;
  NOT: () => V.Optional<
    V.Union<readonly [HavingSchema<M, F>, V.Array<HavingSchema<M, F>>]>
  >;
};

export type HavingSchema<
  M extends AnyModel,
  F extends ScalarFilterBundle,
> = V.Object<
  HavingLogicalEntries<M, F> & HavingSchemaEntries<M, F>,
  { optional: true }
>;

/** The operators of one aggregate, `operand` stating its values and their null. */
const buildAggregateFilterOps = (
  operand: (options?: { nullable: true }) => V.Schema
) => {
  const nul = valueNodeOr(operand({ nullable: true }));
  const op = valueNodeOr(operand());
  const list = valueNodeOr(array(op));
  return object(
    {
      equals: nul,
      in: list,
      notIn: list,
      gt: op,
      gte: op,
      lt: op,
      lte: op,
      not: nul,
    },
    { optional: true }
  );
};

const numericFilterOps = buildAggregateFilterOps(number);

const aggregateNullFilter = object(
  { equals: literal(null), not: literal(null) },
  { optional: true }
);

type RuntimeListFilterSchema = V.Union<
  readonly [V.Schema, V.Object<Record<string, V.Schema>>]
>;

const isRuntimeListFilterSchema = (
  schema: V.Schema
): schema is RuntimeListFilterSchema => {
  const options = schema.type === "union" ? Reflect.get(schema, "options") : 0;
  return (
    Array.isArray(options) &&
    options.length === 2 &&
    isRecord(options[1]) &&
    options[1].type === "object"
  );
};

const listHavingSchema = (filter: V.Schema): V.Schema => {
  if (!isRuntimeListFilterSchema(filter)) {
    return refused("Unsupported list filter in 'having'.");
  }
  const aggregateEntries: Record<string, V.Schema> = {
    _count: numericFilterOps,
  };
  for (const aggregate of GROUP_AGGREGATE_KEYS) {
    aggregateEntries[aggregate] = listRefusal(`use '${aggregate}' in having`);
  }

  return noOperandExpression(
    union([filter.options[0], filter.options[1].extend(aggregateEntries)]),
    "'having'"
  );
};

const decimalFilterOps = (descriptor: DecimalDescriptor) =>
  buildAggregateFilterOps((options) =>
    decimal({ decimal: descriptor, ...options })
  );

const havingAggObject = (_avg: V.Schema, _sum: V.Schema, extreme: V.Schema) =>
  object(
    { _count: numericFilterOps, _avg, _sum, _min: extreme, _max: extreme },
    { optional: true }
  );

const havingAggregateSchema = (
  state: ScalarState | undefined,
  filter: V.Schema
) => {
  const descriptor = state?.type === "decimal" ? state.decimal : undefined;
  if (descriptor) {
    const fieldOps = decimalFilterOps(descriptor);
    return havingAggObject(
      fieldOps,
      decimalFilterOps({
        precision: Number.MAX_SAFE_INTEGER,
        scale: descriptor.scale,
      }),
      fieldOps
    );
  }
  const summable = state !== undefined && isSummableScalar(state);
  const numOrRefuse = (aggregate: "_avg" | "_sum") =>
    summable
      ? numericFilterOps
      : refused(`'${aggregate}' in having requires numeric scalar.`);
  return havingAggObject(
    numOrRefuse("_avg"),
    numOrRefuse("_sum"),
    union([filter, aggregateNullFilter])
  );
};

export function getHavingSchema<
  M extends AnyModel,
  F extends ScalarFilterBundle,
>(model: M, scalarSchemas: F): HavingSchema<M, F>;
export function getHavingSchema(
  model: AnyModel,
  scalarSchemas: ScalarFilterBundle
): V.Schema {
  const entries: Record<string, V.Schema> = {};

  for (const [name, schemas] of Object.entries(scalarSchemas.scalars)) {
    const state = model["~"].state.scalars[name]?.["~"].state;
    if (state?.type === "point") {
      entries[name] = refused("GeoPoint unsupported in 'having'.");
      continue;
    }
    entries[name] =
      state?.array === true
        ? listHavingSchema(schemas.filter)
        : noOperandExpression(
            union([
              havingAggregateSchema(state, schemas.filter),
              schemas.filter,
            ]),
            "'having'"
          );
  }

  const havingList = () => optional(termOrList(havingSchema));
  const havingSchema: V.Schema = object(
    {
      AND: havingList,
      OR: () => optional(array(havingSchema)),
      NOT: havingList,
    },
    { optional: true }
  ).extend(entries);

  return scopeOperands(havingSchema, model);
}

// =============================================================================
// GROUP BY ORDER BY
// =============================================================================

/**
 * GroupBy orderBy follows Prisma's shape: grouped scalar fields (membership
 * in `by` is enforced at query time) plus aggregate orderings like
 * { _count: { field: "desc" } }, with `_all` supported for _count.
 */
type OrderDirectionSchema = V.Enum<["asc", "desc"]>;

type AggregateOrderSchema<
  M extends AnyModel,
  K extends string,
  D extends VibSchema<any, any>,
> = V.Object<
  V.FromKeys<K[], D>["entries"] &
    ListAggregateEntries<M> &
    PointAggregateEntries<M>
>;

/** The types no provider orders a `_min` / `_max` of everywhere (`MAX(jsonb)` does not exist). */
const UNORDERED_EXTREMES = ["json", "vector", "blob"];
type UnorderedExtremeKeys<M extends AnyModel> = {
  [K in keyof ModelStateOf<M>["scalars"]]: ModelStateOf<M>["scalars"][K]["~"]["state"] extends {
    type: "json" | "vector" | "blob";
  }
    ? K & string
    : never;
}[keyof ModelStateOf<M>["scalars"]];
type ExtremeOrderSchema<
  M extends AnyModel,
  D extends VibSchema<any, any>,
> = V.Object<
  V.FromKeys<
    Exclude<AggregateScalarKeys<M>, UnorderedExtremeKeys<M>>[],
    D
  >["entries"] &
    ListAggregateEntries<M> &
    PointAggregateEntries<M> &
    V.FromKeys<
      UnorderedExtremeKeys<M>[],
      AggregateValueRefusalSchema
    >["entries"]
>;

/**
 * The value aggregates' order members over `model`, each admitted field
 * taking `D`: `groupBy`'s orderBy and a to-many relation's
 * (`validation/relations/order-by.ts`).
 */
export type AggregateOrderSchemas<
  M extends AnyModel,
  D extends VibSchema<any, any>,
> = {
  _avg: AggregateOrderSchema<
    M,
    NumericScalarKeys<ModelStateOf<M>["scalars"]>,
    D
  >;
  _sum: AggregateOrderSchema<
    M,
    NumericScalarKeys<ModelStateOf<M>["scalars"]>,
    D
  >;
  _min: ExtremeOrderSchema<M, D>;
  _max: ExtremeOrderSchema<M, D>;
};

export const getAggregateOrderSchemas = <
  M extends AnyModel,
  D extends VibSchema<any, any>,
>(
  model: M,
  direction: D
): AggregateOrderSchemas<M, D> => {
  const { _avg, _sum, _min, _max } = buildAggGroup(
    model,
    direction,
    "be ordered by",
    "be ordered by",
    true
  );
  return { _avg, _sum, _min, _max } as AggregateOrderSchemas<M, D>;
};

export type GroupByOrderBySchema<M extends AnyModel> = V.Object<
  V.FromKeys<OrderableScalarKeys<M>[], SortOrderSchema>["entries"] &
    V.FromKeys<
      DecimalListScalarKeys<ModelStateOf<M>["scalars"]>[],
      DecimalListOrderByRefusalSchema
    >["entries"] & {
      _count: V.FromKeys<CountScalarKeys<M>[], OrderDirectionSchema>;
    } & AggregateOrderSchemas<M, OrderDirectionSchema>
>;

export const getGroupByOrderBySchema = <M extends AnyModel>(
  model: M
): GroupByOrderBySchema<M> => {
  const scalars = model["~"].state.scalars;
  const allScalarKeys = Object.keys(scalars);
  const entries: Record<string, unknown> = {};

  for (const name of allScalarKeys) {
    const state = scalars[name]!["~"].state;
    if (state.type !== "point") {
      entries[name] = isOrderableScalarState(state)
        ? sortOrderSchema
        : decimalListOrderByRefusalSchema;
    }
  }

  return object({
    ...entries,
    _count: fromKeys(["_all", ...allScalarKeys], orderEnum),
    ...getAggregateOrderSchemas(model, orderEnum),
  }) as GroupByOrderBySchema<M>;
};

// =============================================================================
// GROUP BY ARGS
// =============================================================================

/**
 * GroupBy args: { by, where?, having?, orderBy?, take?, skip?, _count?, _avg?, _sum?, _min?, _max? }
 */
type GroupByScalarKeys<M extends AnyModel> = ProjectableKeys<
  M,
  NonPointScalarKeys<ModelStateOf<M>["scalars"]>
>;

type EnumOfScalarMap<M extends AnyModel> = V.Enum<GroupByScalarKeys<M>[]>;

/** The single `date` and `dateTime` columns a time step can group. */
type TemporalScalarKeys<M extends AnyModel> = ProjectableKeys<
  M,
  TemporalKeysOf<M>
>;
type TemporalKeysOf<M extends AnyModel> = {
  [K in keyof ModelStateOf<M>["scalars"]]: ModelStateOf<M>["scalars"][K]["~"]["state"] extends {
    array: true;
  }
    ? never
    : ModelStateOf<M>["scalars"][K]["~"]["state"] extends {
          type: "date" | "datetime";
        }
      ? K & string
      : never;
}[keyof ModelStateOf<M>["scalars"]];

/** What the runtime object below admits, before the one-key rule. */
type StepEntries = Partial<Record<string, TimeStep>>;

/**
 * `{ [column]: step }`: exactly one key, so a union of one-key objects, each
 * closing every other column (a union alone would admit a second key).
 */
type TimeStepMember<M extends AnyModel> = {
  [K in TemporalScalarKeys<M>]: { readonly [P in K]: TimeStep } & {
    readonly [P in Exclude<GroupByScalarKeys<M>, K>]?: never;
  };
}[TemporalScalarKeys<M>];

type GroupByMemberSchema<M extends AnyModel> = V.Union<
  readonly [EnumOfScalarMap<M>, VibSchema<TimeStepMember<M>, TimeStepMember<M>>]
>;

export type GroupByArgs<
  M extends AnyModel,
  F extends ScalarSchemas<M>,
> = V.Object<
  {
    by: V.Union<
      readonly [
        V.Array<GroupByMemberSchema<M>>,
        V.ShorthandArray<GroupByMemberSchema<M>>,
      ]
    >;
    timeZone: VibSchema<string, string>;
    where: CoreSchemas<M, F>["where"];
    having: HavingSchema<M, F>;
    orderBy: V.Union<
      readonly [GroupByOrderBySchema<M>, V.Array<GroupByOrderBySchema<M>>]
    >;
    take: PaginationTakeSchema;
    skip: PaginationSkipSchema;
    _count: V.Union<
      readonly [V.Literal<true>, AggregateScalarSchemas<M>["count"]]
    >;
    _avg: AggregateScalarSchemas<M>["avg"];
    _sum: AggregateScalarSchemas<M>["sum"];
    _min: AggregateScalarSchemas<M>["min"];
    _max: AggregateScalarSchemas<M>["max"];
  },
  {
    atLeast: ["by"];
  }
>;

/**
 * The two grouped-column collisions, refused where `by` is admitted.
 *
 * A duplicate `by` member and a grouped scalar named like a selected
 * aggregate both produce ONE output column for TWO requested facts: the
 * second aliases over the first and the caller reads a silently wrong answer
 * (the aggregate wins). Neither is a lowering question — both are complete
 * facts about the admitted arguments. `_count` is not listed: schema
 * validation refuses a member of that name (F010), so no grouped scalar has it.
 */
const GROUP_AGGREGATE_KEYS = ["_avg", "_sum", "_min", "_max"] as const;

/** What a grouped read may order by or compare besides a grouped field. */
const GROUPED_AGGREGATES: ReadonlySet<string> = new Set([
  "_count",
  ...GROUP_AGGREGATE_KEYS,
]);

const uncomparedHavingPath = (
  having: unknown,
  comparable: (field: string) => boolean,
  scalars: Readonly<Record<string, unknown>>
): PropertyKey[] | undefined => {
  for (const [key, value] of Object.entries(having ?? {})) {
    if (
      (key === "AND" || key === "OR" || key === "NOT") &&
      !Object.hasOwn(scalars, key)
    ) {
      const isArr = Array.isArray(value);
      const arms: unknown[] = isArr ? value : [value];
      for (const [index, arm] of arms.entries()) {
        const path = uncomparedHavingPath(arm, comparable, scalars);
        if (path) return isArr ? [key, index, ...path] : [key, ...path];
      }
      continue;
    }
    if (comparable(key)) continue;
    const aggregated =
      isRecord(value) &&
      Object.entries(value).some(
        ([name, operand]) =>
          operand !== undefined && GROUPED_AGGREGATES.has(name)
      );
    if (!aggregated) return [key];
  }
  return undefined;
};

const validateGroupBy = (
  value: Record<string, unknown>,
  scalars: Readonly<Record<string, unknown>>
): ValidationIssue | string | undefined => {
  const members = value.by as GroupByMember[];
  if (members.length === 0)
    return { message: "groupBy 'by' cannot be empty.", path: ["by"] };
  const columns = members.map(groupedColumn);
  const bySet = new Set(columns.map((column) => column.field));
  if (bySet.size !== columns.length) return "Duplicate groupBy 'by' field.";
  for (const aggregate of GROUP_AGGREGATE_KEYS) {
    if (value[aggregate] !== undefined && bySet.has(aggregate)) {
      return `Aggregate '${aggregate}' conflicts with field.`;
    }
  }
  const { having, orderBy } = value;
  const checkHaving = (
    okField: (field: string) => boolean,
    msg: (field: string) => string
  ): ValidationIssue | undefined => {
    const path = uncomparedHavingPath(having, okField, scalars);
    return (
      path && {
        message: msg(String(path.at(-1))),
        path: ["having", ...path],
      }
    );
  };
  const badHaving =
    checkHaving(
      (field) => bySet.has(field),
      (field) => `'having' '${field}' must be in 'by'.`
    ) ??
    checkHaving(
      (field) =>
        !columns.some((column) => column.field === field && column.step),
      (field) => `'having' cannot filter time-step '${field}'.`
    );
  if (badHaving) return badHaving;
  const isArr = Array.isArray(orderBy);
  const terms: unknown[] = isArr ? orderBy : [orderBy];
  for (const [index, term] of terms.entries())
    for (const [field, direction] of Object.entries(term ?? {})) {
      if (
        direction === undefined ||
        bySet.has(field) ||
        GROUPED_AGGREGATES.has(field)
      ) {
        continue;
      }
      return {
        message: `orderBy '${field}' must be in 'by' or aggregate.`,
        path: isArr ? ["orderBy", index, field] : ["orderBy", field],
      };
    }
  return undefined;
};

const timeZoneSchema = createSchema<string, string>("string", (value) =>
  typeof value === "string" && isTimeZoneName(value)
    ? ok(value)
    : fail("Invalid IANA timeZone.")
);

const stepSchema = enum_(TIME_STEPS);

export const getGroupByArgs = <M extends AnyModel, F extends ScalarSchemas<M>>(
  model: M,
  fieldSchemas: F,
  core: CoreSchemas<M, F>
): GroupByArgs<M, F> => {
  const state = model["~"].state;
  const scalarKeys = projectableScalarNames(model).filter(
    (field) => state.scalars[field]!["~"].state.type !== "point"
  ) as GroupByScalarKeys<M>[];

  const stepMap: Record<string, VibSchema<TimeStep, TimeStep>> = {};
  for (const field of scalarKeys) {
    const { type, array: isArray } = state.scalars[field]!["~"].state;
    stepMap[field] =
      (type === "date" || type === "datetime") && isArray !== true
        ? stepSchema
        : refused(`'${field}' is not date/dateTime.`);
  }
  const stepEntries: VibSchema<StepEntries, StepEntries> = object(stepMap, {
    refuse: (value) => {
      const [first, second] = Object.keys(value);
      return first !== undefined && second === undefined
        ? undefined
        : {
            message: "Time step requires one column.",
            path: second === undefined ? [] : [second],
          };
    },
  });
  const member = union([
    enum_(scalarKeys),
    stepEntries as VibSchema<TimeStepMember<M>, TimeStepMember<M>>,
  ]);

  const orderBySchema = getGroupByOrderBySchema(model);

  return object(
    {
      by: union([array(member), shorthandArray(member)]),
      timeZone: timeZoneSchema,
      where: lazyRef(() => core.where),
      having: getHavingSchema(model, fieldSchemas),
      orderBy: termOrList(orderBySchema),
      take: paginationTake(),
      skip: paginationSkip(),
      ...aggSelectionEntries(getAggregateScalarSchemas(model)),
    },
    {
      atLeast: ["by"],
      refuse: (value) => validateGroupBy(value, state.scalars),
    }
  ) as GroupByArgs<M, F>;
};
