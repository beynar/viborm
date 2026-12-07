import { type AnyModel, getModelKeyCatalog } from "@schema/model";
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
    select: CoreSchemas<M, F>["findSelect"];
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

const extractRankSpec = (
  orderBy: unknown
): Record<string, unknown> | undefined => {
  if (Array.isArray(orderBy)) {
    const found = orderBy.find(
      (item) => isRecord(item) && item._rank !== undefined
    );
    return isRecord(found) && isRecord(found._rank) ? found._rank : undefined;
  }
  return isRecord(orderBy) && isRecord(orderBy._rank)
    ? orderBy._rank
    : undefined;
};

const countDistanceTerms = (entries: readonly unknown[]): number => {
  let count = 0;
  for (const entry of entries) {
    if (!isRecord(entry)) continue;
    for (const val of Object.values(entry)) {
      if (isRecord(val) && val._distance !== undefined) count++;
    }
  }
  return count;
};

const countRelevanceTerms = (entries: readonly unknown[]): number => {
  let count = 0;
  for (const entry of entries) {
    if (isRecord(entry) && entry._relevance !== undefined) count++;
  }
  return count;
};

const refuseInvalidFindClauses =
  (model: AnyModel) =>
  (args: Record<string, unknown>): string | undefined => {
    const orderBy = args.orderBy;
    const rankSpec = extractRankSpec(orderBy);
    if (rankSpec !== undefined) {
      if (Array.isArray(orderBy)) {
        if (orderBy.length > 1) {
          return "'orderBy._rank' cannot be combined with other 'orderBy' items.";
        }
        const first = orderBy[0];
        if (
          isRecord(first) &&
          Object.keys(first).filter((k) => first[k] !== undefined).length > 1
        ) {
          return "'orderBy._rank' cannot be combined with other 'orderBy' keys.";
        }
      } else if (
        isRecord(orderBy) &&
        Object.keys(orderBy).filter((k) => orderBy[k] !== undefined).length > 1
      ) {
        return "'orderBy._rank' cannot be combined with other 'orderBy' keys.";
      }
      if (args.cursor !== undefined) {
        return "'orderBy._rank' cannot be used with 'cursor'.";
      }
      if (typeof args.take === "number" && args.take < 0) {
        return "'orderBy._rank' cannot be used with negative 'take'.";
      }
      if (getModelKeyCatalog(model).addressableKeys.length === 0) {
        return "'orderBy._rank' requires a model or view with a key.";
      }
    }
    const select = args.select;
    if (isRecord(select)) {
      if (select._score === true && rankSpec === undefined) {
        return "'select._score' requires 'orderBy._rank'.";
      }
      if (select._relevance === true) {
        const hasTopRel = hasOrderByKey(orderBy, "_relevance");
        const rankRelCount =
          rankSpec && Array.isArray(rankSpec.by)
            ? countRelevanceTerms(rankSpec.by)
            : 0;
        if (!hasTopRel && rankRelCount !== 1) {
          return "'select._relevance' requires 'orderBy._relevance' or a single '_relevance' arm in 'orderBy._rank'.";
        }
      }
      if (select._distance === true) {
        const topEntries = Array.isArray(orderBy)
          ? orderBy
          : orderBy
            ? [orderBy]
            : [];
        const topDistCount = countDistanceTerms(topEntries);
        const rankDistCount =
          rankSpec && Array.isArray(rankSpec.by)
            ? countDistanceTerms(rankSpec.by)
            : 0;
        if (topDistCount !== 1 && rankDistCount !== 1) {
          return "'select._distance: true' requires a single '_distance' term in 'orderBy' or 'orderBy._rank'.";
        }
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
        { optional: true, refuse: refuseInvalidFindClauses(model) }
      ),
      model,
      operation
    );

export const getFindFirstArgs = getFindArgs("findFirst");
export const getFindManyArgs = getFindArgs("findMany");
