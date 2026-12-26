import type { ScalarState } from "@schema/scalars/common";
import { lazyScalarSchemas } from "../lazy";
import { blob } from "../primitives/blob";
import { object } from "../primitives/object";
import { valueNodeOr } from "../primitives/parameter";
import type { V } from "../primitives/v";
import { buildSetUpdate, type SetUpdateSchema } from "./family";
import {
  buildNegatableFilterSchema,
  type NegatableFilterSchema,
} from "./negatable-filter";

const blobList = valueNodeOr(blob({ array: true }), true);

type BlobFilterBase<S extends V.Schema> = {
  equals: S;
  in: V.Blob<{ array: true }>;
  notIn: V.Blob<{ array: true }>;
};

type BlobFilterSchema<S extends V.Schema> = NegatableFilterSchema<
  S,
  BlobFilterBase<S>
>;

const buildBlobFilterSchema = <S extends V.Schema>(
  schema: S
): BlobFilterSchema<S> => {
  // A program's input stands for a blob; a rule's argument does not.
  const operand = valueNodeOr(schema, true);
  const filter = object({
    equals: operand,
    in: blobList,
    notIn: blobList,
  });
  return buildNegatableFilterSchema<S, BlobFilterBase<S>>(filter, operand);
};

export interface BlobSchemas<F extends ScalarState<"blob">> {
  base: F["base"];
  create: V.Blob<F>;
  update: SetUpdateSchema<F["base"]>;
  filter: BlobFilterSchema<F["base"]>;
}

export const buildBlobSchema = <F extends ScalarState<"blob">>(
  state: F
): BlobSchemas<F> => {
  return lazyScalarSchemas<BlobSchemas<F>>({
    base: state.base,
    create: () => blob(state),
    update: () => buildSetUpdate<F["base"]>(state.base),
    filter: () => buildBlobFilterSchema<F["base"]>(state.base),
  });
};
