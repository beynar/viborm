import type { AnyModel } from "@schema/model";
import type { NonPointScalarKeys } from "@schema/model/helper";
import { isRecord } from "@validation/value-guards";
import { enum_ } from "../../primitives/enum";
import { lazyRef } from "../../primitives/lazy";
import { object } from "../../primitives/object";
import { singleOrArray, termOrList } from "../../primitives/single-or-array";
import type { V } from "../../primitives/v";
import type { CoreSchemas } from "../core";
import type { ScalarSchemas } from "../index";
import { type OmitSchema, projectionRefs, withProjection } from "./omit";
import {
  type PaginationSkipSchema,
  type PaginationTakeSchema,
  paginationSkip,
  paginationTake,
} from "./pagination";

type ModelStateOf<M extends AnyModel> = M["~"]["state"];

type DistinctSchema<M extends AnyModel> = V.SingleOrArray<
  V.Enum<NonPointScalarKeys<ModelStateOf<M>["scalars"]>[]>
>;

const getDistinctSchema = <M extends AnyModel>(model: M): DistinctSchema<M> => {
  const fieldNames = Object.keys(model["~"].state.scalars).filter(
    (field) => model["~"].state.scalars[field]!["~"].state.type !== "point"
  ) as NonPointScalarKeys<ModelStateOf<M>["scalars"]>[];
  return singleOrArray(enum_(fieldNames)) as DistinctSchema<M>;
};

export type FindUniqueArgs<
  M extends AnyModel,
  F extends ScalarSchemas<M>,
> = V.Object<
  {
    where: CoreSchemas<M, F>["whereUniqueExtended"];
    select: CoreSchemas<M, F>["select"];
    include: CoreSchemas<M, F>["include"];
    omit: OmitSchema<M>;
  },
  { atLeast: ["where"] }
>;

export const getFindUniqueArgs = <
  M extends AnyModel,
  F extends ScalarSchemas<M>,
>(
  model: M,
  core: CoreSchemas<M, F>
): FindUniqueArgs<M, F> =>
  withProjection(
    object(
      {
        where: lazyRef(() => core.whereUniqueExtended),
        ...projectionRefs(core),
      },
      { atLeast: ["where"] }
    ),
    model,
    "findUnique"
  );

export type FindManyArgs<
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
    take: PaginationTakeSchema;
    skip: PaginationSkipSchema;
    cursor: CoreSchemas<M, F>["whereUnique"];
    select: CoreSchemas<M, F>["select"];
    include: CoreSchemas<M, F>["include"];
    omit: OmitSchema<M>;
    distinct: DistinctSchema<M>;
  },
  { optional: true }
>;

export type FindFirstArgs<
  M extends AnyModel,
  F extends ScalarSchemas<M>,
> = FindManyArgs<M, F>;

const hasOrderByKey = (orderBy: unknown, key: string): boolean => {
  if (Array.isArray(orderBy)) {
    return orderBy.some((item) => isRecord(item) && item[key] !== undefined);
  }
  return isRecord(orderBy) && orderBy[key] !== undefined;
};

const refuseInvalidFindClauses = (
  args: Record<string, unknown>
): string | undefined => {
  const select = args.select;
  if (isRecord(select) && select._relevance === true) {
    if (!hasOrderByKey(args.orderBy, "_relevance")) {
      return "'select._relevance' requires 'orderBy._relevance'.";
    }
  }
  return undefined;
};

const getFindArgs =
  (operation: "findFirst" | "findMany") =>
  <M extends AnyModel, F extends ScalarSchemas<M>>(
    model: M,
    core: CoreSchemas<M, F>
  ): FindManyArgs<M, F> =>
    withProjection(
      object(
        {
          where: lazyRef(() => core.where),
          orderBy: lazyRef(() => termOrList(core.orderBy)),
          take: paginationTake(),
          skip: paginationSkip(),
          cursor: lazyRef(() => core.whereUnique),
          select: lazyRef(() => core.findSelect),
          include: lazyRef(() => core.include),
          omit: lazyRef(() => core.omit),
          distinct: lazyRef(() => getDistinctSchema(model)),
        },
        { optional: true, refuse: refuseInvalidFindClauses }
      ),
      model,
      operation
    ) as FindManyArgs<M, F>;

export const getFindFirstArgs = getFindArgs("findFirst");
export const getFindManyArgs = getFindArgs("findMany");
