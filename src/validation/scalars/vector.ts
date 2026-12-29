import type { ScalarState } from "@schema/scalars/common";
import { lazyScalarSchemas } from "../lazy";
import { object } from "../primitives/object";
import { valueNodeOr } from "../primitives/parameter";
import type { V } from "../primitives/v";
import { vector } from "../primitives/vector";
import { buildSetUpdate, type SetUpdateSchema } from "./family";
import {
  buildNegatableFilterSchema,
  type NegatableFilterSchema,
} from "./negatable-filter";

type VectorFilterBase<S extends V.Schema> = {
  equals: S;
};

type VectorFilterSchema<S extends V.Schema> = NegatableFilterSchema<
  S,
  VectorFilterBase<S>
>;

const buildVectorFilterSchema = <S extends V.Schema>(
  schema: S
): VectorFilterSchema<S> => {
  const operand = valueNodeOr(schema, true);
  return buildNegatableFilterSchema<S, VectorFilterBase<S>>(
    object({ equals: operand }),
    operand
  );
};

export interface VectorSchemas<F extends ScalarState<"vector">> {
  base: F["base"];
  create: V.Vector<F>;
  update: SetUpdateSchema<F["base"]>;
  filter: VectorFilterSchema<F["base"]>;
}

export const buildVectorSchema = <F extends ScalarState<"vector">>(
  state: F
): VectorSchemas<F> => {
  return lazyScalarSchemas<VectorSchemas<F>>({
    base: state.base,
    create: () => vector(state.dimension, state),
    update: () => buildSetUpdate<F["base"]>(state.base),
    filter: () => buildVectorFilterSchema<F["base"]>(state.base),
  });
};
