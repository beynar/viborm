// Count Filter Schema
// Schema for _count filtering - accepts true or { where: ... }

import type { RelationState } from "@schema/relation/types";
import { literal } from "../primitives/literal";
import { object } from "../primitives/object";
import { union } from "../primitives/union";
import type { V } from "../primitives/v";
import type { GetTargetSchemas, SchemaGetter } from "./helpers";

export type CountFilterSchema<S extends RelationState> = V.Union<
  readonly [
    V.Literal<true>,
    V.Object<{
      where: () => GetTargetSchemas<S>["core"]["where"];
    }>,
  ]
>;
export const countFilterFactory = <
  S extends RelationState,
  T extends SchemaGetter<S>,
>(
  _state: S,
  targetSchemas: T
): CountFilterSchema<S> => {
  return union([
    literal(true),
    object({
      where: () => targetSchemas().core.where,
    }),
  ]);
};
