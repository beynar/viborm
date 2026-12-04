// Update schema factories

import type { AnyModel } from "@schema/model";
import {
  fromObject,
  lazyEntriesFromObject,
} from "../../primitives/from-object";
import type { V } from "../../primitives/v";
import type { ScalarSchemas } from "../index";

export type ScalarUpdateSchema<
  M extends AnyModel,
  F extends ScalarSchemas<M>,
> = V.FromObject<F["scalars"], "update">;
export const getScalarUpdate = <M extends AnyModel, F extends ScalarSchemas<M>>(
  fieldSchemas: F
): ScalarUpdateSchema<M, F> => {
  return fromObject<F["scalars"], "update">(fieldSchemas.scalars, "update");
};

export type RelationUpdateSchema<
  M extends AnyModel,
  F extends ScalarSchemas<M>,
> = V.FromObject<F["relations"], "update">;
export const getRelationUpdate = <
  M extends AnyModel,
  F extends ScalarSchemas<M>,
>(
  fieldSchemas: F
): RelationUpdateSchema<M, F> => {
  return fromObject<F["relations"], "update">(fieldSchemas.relations, "update");
};

// =============================================================================
// FULL UPDATE SCHEMA
// =============================================================================

/**
 * Build full update schema - scalar + relation updates (all optional)
 */
export type UpdateSchema<
  M extends AnyModel,
  F extends ScalarSchemas<M>,
> = V.Object<
  ScalarUpdateSchema<M, F>["entries"] &
    RelationUpdateSchema<M, F>["entries"] &
    V.FromObject<F["polymorphic"], "update">["entries"]
>;
export const getUpdateSchema = <M extends AnyModel, F extends ScalarSchemas<M>>(
  fieldSchemas: F
): UpdateSchema<M, F> => {
  const relationUpdate = lazyEntriesFromObject<F["relations"], "update">(
    fieldSchemas.relations,
    "update"
  );
  const polymorphicUpdate = lazyEntriesFromObject<F["polymorphic"], "update">(
    fieldSchemas.polymorphic,
    "update"
  );
  return getScalarUpdate<M, F>(fieldSchemas)
    .extend(relationUpdate)
    .extend(polymorphicUpdate);
};
