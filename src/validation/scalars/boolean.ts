import type { ScalarState } from "@schema/scalars/common";
import { boolean } from "../primitives/boolean";
import { object } from "../primitives/object";
import { comparisonOperand } from "../primitives/operand";
import type { V } from "../primitives/v";
import {
  buildSetUpdate,
  createScalarInterners,
  internedScalarSchemas,
  type ListFilterSchema,
  type ListUpdateSchema,
  listFilterFamily,
  listUpdateFamily,
  once,
  type SetUpdateSchema,
} from "./family";
import { scalarInternKey } from "./intern";
import {
  buildNegatableFilterSchema,
  type NegatableFilterSchema,
} from "./negatable-filter";

const booleanBase = once(() => boolean());
const booleanList = once(() => boolean({ array: true }));

type BooleanOperand<
  S extends V.Schema,
  C extends V.Operand<any>,
> = V.ComparisonOperand<"boolean", S, C>;

type BooleanFilterBase<S extends V.Schema, C extends V.Operand<any>> = {
  equals: BooleanOperand<S, C>;
};

type BooleanFilterSchema<
  S extends V.Schema,
  C extends V.Operand<any>,
> = NegatableFilterSchema<BooleanOperand<S, C>, BooleanFilterBase<S, C>>;

const buildBooleanFilterSchema = <S extends V.Schema, C extends V.Operand<any>>(
  schema: S
): BooleanFilterSchema<S, C> => {
  const operand = comparisonOperand("boolean", schema);
  return buildNegatableFilterSchema<
    BooleanOperand<S, C>,
    BooleanFilterBase<S, C>
  >(object({ equals: operand }), operand);
};

const buildBooleanListFilterSchema = listFilterFamily(booleanBase, booleanList);
const buildBooleanListUpdateSchema = listUpdateFamily(booleanBase, booleanList);

export interface BooleanSchemas<
  F extends ScalarState<"boolean">,
  C extends V.Operand<any> = V.Operand<any>,
> {
  base: F["base"];
  create: V.Boolean<F>;
  update: F["array"] extends true
    ? ListUpdateSchema<F["base"], V.Boolean, V.Boolean<{ array: true }>>
    : SetUpdateSchema<F["base"]>;
  filter: F["array"] extends true
    ? ListFilterSchema<F["base"], V.Boolean, V.Boolean<{ array: true }>>
    : BooleanFilterSchema<F["base"], C>;
}

const interners = createScalarInterners();

export const buildBooleanSchema = <
  F extends ScalarState<"boolean">,
  C extends V.Operand<any> = V.Operand<any>,
>(
  state: F
): BooleanSchemas<F, C> =>
  internedScalarSchemas<BooleanSchemas<F, C>>(
    interners,
    scalarInternKey(state),
    {
      base: state.base,
      create: () => boolean(state),
      update: () =>
        state.array
          ? buildBooleanListUpdateSchema(state.base)
          : buildSetUpdate(state.base),
      filter: () =>
        state.array
          ? buildBooleanListFilterSchema(state.base)
          : buildBooleanFilterSchema(state.base),
    }
  );
