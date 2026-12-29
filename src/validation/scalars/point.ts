import type { ScalarState } from "@schema/scalars/common";
import { lazyScalarSchemas } from "../lazy";
import { geoAreaSchema } from "../primitives/geo-area-codec";
import { createSchema, fail } from "../primitives/helpers";
import { validateNumber } from "../primitives/number";
import { object } from "../primitives/object";
import { valueNodeOr } from "../primitives/parameter";
import { point } from "../primitives/point";
import { ok } from "../primitives/result";
import type { V } from "../primitives/v";
import { buildSetUpdate, type SetUpdateSchema } from "./family";
import {
  buildNegatableFilterSchema,
  type NegatableFilterSchema,
} from "./negatable-filter";

type PointFilterBase<S extends V.Schema> = {
  equals: S;
  distance: ReturnType<typeof pointDistanceSchema>;
  within: ReturnType<typeof geoAreaSchema>;
};

type PointFilterSchema<S extends V.Schema> = NegatableFilterSchema<
  S,
  PointFilterBase<S>
>;

const meters = createSchema<number, number>("number", (value) => {
  const result = validateNumber(value);
  if (result.issues) return result;
  return result.value < 0
    ? fail("Distance must be >= 0 meters")
    : ok(result.value);
});

const meterOperand = valueNodeOr(meters, true);
const pointOperand = valueNodeOr(point(), true);

const pointDistanceSchema = () =>
  object(
    {
      to: pointOperand,
      lt: meterOperand,
      lte: meterOperand,
      gt: meterOperand,
      gte: meterOperand,
    },
    { atLeast: ["to"], requiresOneOf: [["lt", "lte", "gt", "gte"]] }
  );

const buildPointFilterSchema = <S extends V.Schema>(
  schema: S
): PointFilterSchema<S> => {
  const operand = valueNodeOr(schema, true);
  return buildNegatableFilterSchema<S, PointFilterBase<S>>(
    object({
      equals: operand,
      distance: pointDistanceSchema(),
      within: geoAreaSchema(),
    }),
    operand
  );
};

export interface PointSchemas<F extends ScalarState<"point">> {
  base: F["base"];
  create: V.Point<F>;
  update: SetUpdateSchema<F["base"]>;
  filter: PointFilterSchema<F["base"]>;
}

export const buildPointSchema = <F extends ScalarState<"point">>(
  state: F
): PointSchemas<F> => {
  return lazyScalarSchemas<PointSchemas<F>>({
    base: state.base,
    create: () => point(state),
    update: () => buildSetUpdate<F["base"]>(state.base),
    filter: () => buildPointFilterSchema<F["base"]>(state.base),
  });
};
