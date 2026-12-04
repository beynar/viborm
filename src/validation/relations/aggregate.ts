// Relation Aggregate Schema
// The `_aggregate` entry of one relation: the target's `aggregate` arguments,
// without the page, over the rows that relation reaches.

import type { RelationState } from "@schema/relation/types";
import { object } from "../primitives/object";
import { refused } from "../primitives/refused";
import type { V } from "../primitives/v";
import type { VibSchema } from "../types";
import { isRecord } from "../value-guards";
import type { GetTargetSchemas, SchemaGetter } from "./helpers";

type AggregateEntries<S extends RelationState> =
  GetTargetSchemas<S>["args"]["aggregate"]["entries"];

const requireAggregate = (
  entry: Record<string, unknown>
): string | undefined =>
  Object.entries(entry).some(
    ([key, selection]) =>
      key !== "where" &&
      (selection === true ||
        (isRecord(selection) && Object.values(selection).some(Boolean)))
  )
    ? undefined
    : "Relation aggregate requires _count, _sum, _avg, _min, or _max.";

export type RelationAggregateSchema<S extends RelationState> = V.Object<
  Pick<
    AggregateEntries<S>,
    "where" | "_count" | "_avg" | "_sum" | "_min" | "_max"
  >,
  { readonly refuse: typeof requireAggregate }
>;

export const relationAggregateFactory = <
  S extends RelationState,
  T extends SchemaGetter<S>,
>(
  targetSchemas: T
): RelationAggregateSchema<S> => {
  const { where, _count, _avg, _sum, _min, _max } =
    targetSchemas().args.aggregate.entries;
  return object(
    { where, _count, _avg, _sum, _min, _max },
    { refuse: requireAggregate }
  ) as RelationAggregateSchema<S>;
};

const TO_ONE_AGGREGATE_REFUSAL = refused("Cannot aggregate to-one relation.");
const POLYMORPHIC_AGGREGATE_REFUSAL = refused(
  "Polymorphic aggregate unsupported; use _count."
);

/** A to-one relation reaches one row at most: its aggregate is the field itself. */
export const toOneAggregateRefusal = (): VibSchema<never, never> =>
  TO_ONE_AGGREGATE_REFUSAL;

/** The arms of a polymorphic slot share no column to aggregate. */
export const polymorphicAggregateRefusal = (): VibSchema<never, never> =>
  POLYMORPHIC_AGGREGATE_REFUSAL;
