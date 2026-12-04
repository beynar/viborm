// Mutation operation args schema factories

import type { AnyModel } from "@schema/model";
import { isRecord } from "@validation/value-guards";
import { array } from "../../primitives/array";
import { boolean } from "../../primitives/boolean";
import { lazyRef } from "../../primitives/lazy";
import {
  type ObjectOptions,
  type ObjectSchema,
  object,
} from "../../primitives/object";
import type { V } from "../../primitives/v";
import type { CoreSchemas } from "../core";
import type { ScalarSchemas } from "../index";
import { restrictToScalarProjection } from "./bulk-write-projection";
import { refusingUndefinedOnlyWhere } from "./bulk-write-where";
import {
  type OmitSchema,
  projectionRefs,
  withOmitProjection,
  withProjection,
} from "./omit";
import { type BulkWriteLimitSchema, bulkWriteLimit } from "./pagination";

const bulkProjectionRefs = <M extends AnyModel, F extends ScalarSchemas<M>>(
  core: CoreSchemas<M, F>
) => ({
  select: lazyRef(() => core.scalarSelect),
  omit: lazyRef(() => core.omit),
});

const withBulkProjection = <TEntries, TOpts extends ObjectOptions | undefined>(
  schema: ObjectSchema<TEntries, TOpts>,
  model: AnyModel,
  operation: string
): ObjectSchema<TEntries, TOpts> =>
  withOmitProjection(
    restrictToScalarProjection(schema, model, operation),
    model,
    operation
  );

export type CreateArgs<
  M extends AnyModel,
  F extends ScalarSchemas<M>,
> = V.Object<
  {
    data: CoreSchemas<M, F>["create"];
    select: CoreSchemas<M, F>["select"];
    include: CoreSchemas<M, F>["include"];
    omit: OmitSchema<M>;
  },
  { atLeast: ["data"] }
>;
export const getCreateArgs = <M extends AnyModel, F extends ScalarSchemas<M>>(
  model: M,
  core: CoreSchemas<M, F>
): CreateArgs<M, F> =>
  withProjection(
    object(
      { data: lazyRef(() => core.create), ...projectionRefs(core) },
      { atLeast: ["data"] }
    ),
    model,
    "create"
  );

export const refuseDefaultOnlySkipDuplicates = (
  value: Record<string, unknown>
): string | undefined => {
  if (value.skipDuplicates !== true) return undefined;
  return (value.data as unknown[]).some(
    (row) =>
      isRecord(row) &&
      Object.values(row).every((member) => member === undefined)
  )
    ? "skipDuplicates requires an explicit scalar per row."
    : undefined;
};

type AvailableCreateManyArgs<
  M extends AnyModel,
  F extends ScalarSchemas<M>,
> = V.Object<
  {
    data: V.Array<CoreSchemas<M, F>["bulkCreate"]>;
    skipDuplicates: V.Boolean<{ optional: true }>;
    select: CoreSchemas<M, F>["scalarSelect"];
    omit: OmitSchema<M>;
  },
  { atLeast: ["data"] }
>;
export type CreateManyArgs<
  M extends AnyModel,
  F extends ScalarSchemas<M>,
> = AvailableCreateManyArgs<M, F>;
export const getCreateManyArgs = <
  M extends AnyModel,
  F extends ScalarSchemas<M>,
>(
  model: M,
  core: CoreSchemas<M, F>
): CreateManyArgs<M, F> =>
  withBulkProjection(
    object(
      {
        data: lazyRef(() => array(core.bulkCreate)),
        skipDuplicates: boolean({ optional: true }),
        ...bulkProjectionRefs(core),
      },
      { atLeast: ["data"], refuse: refuseDefaultOnlySkipDuplicates }
    ),
    model,
    "createMany"
  ) as CreateManyArgs<M, F>;

export type UpdateArgs<
  M extends AnyModel,
  F extends ScalarSchemas<M>,
> = V.Object<
  {
    where: CoreSchemas<M, F>["whereUniqueExtended"];
    data: CoreSchemas<M, F>["update"];
    select: CoreSchemas<M, F>["select"];
    include: CoreSchemas<M, F>["include"];
    omit: OmitSchema<M>;
  },
  { atLeast: ["where", "data"] }
>;

export const getUpdateArgs = <M extends AnyModel, F extends ScalarSchemas<M>>(
  model: M,
  core: CoreSchemas<M, F>
): UpdateArgs<M, F> =>
  withProjection(
    object(
      {
        where: lazyRef(() => core.whereUniqueExtended),
        data: lazyRef(() => core.update),
        ...projectionRefs(core),
      },
      { atLeast: ["where", "data"] }
    ),
    model,
    "update"
  );

const bulkWhereMutation = <
  M extends AnyModel,
  F extends ScalarSchemas<M>,
  TExtra extends Record<string, unknown>,
  TOpts extends ObjectOptions | undefined,
>(
  model: M,
  core: CoreSchemas<M, F>,
  operation: "updateMany" | "deleteMany",
  extra: TExtra,
  options: TOpts
) =>
  withBulkProjection(
    refusingUndefinedOnlyWhere(
      object(
        {
          where: lazyRef(() => core.where),
          ...extra,
          ...bulkProjectionRefs(core),
          limit: bulkWriteLimit(),
        },
        options
      ),
      operation,
      false,
      "where"
    ),
    model,
    operation
  );

export type UpdateManyArgs<
  M extends AnyModel,
  F extends ScalarSchemas<M>,
> = V.Object<
  {
    where: CoreSchemas<M, F>["where"];
    data: CoreSchemas<M, F>["update"];
    select: CoreSchemas<M, F>["scalarSelect"];
    omit: OmitSchema<M>;
    limit: BulkWriteLimitSchema;
  },
  { atLeast: ["data"] }
>;
export const getUpdateManyArgs = <
  M extends AnyModel,
  F extends ScalarSchemas<M>,
>(
  model: M,
  core: CoreSchemas<M, F>
): UpdateManyArgs<M, F> =>
  bulkWhereMutation(
    model,
    core,
    "updateMany",
    { data: lazyRef(() => core.update) },
    { atLeast: ["data"] }
  );

export type DeleteArgs<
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
export const getDeleteArgs = <M extends AnyModel, F extends ScalarSchemas<M>>(
  model: M,
  core: CoreSchemas<M, F>
): DeleteArgs<M, F> =>
  withProjection(
    object(
      {
        where: lazyRef(() => core.whereUniqueExtended),
        ...projectionRefs(core),
      },
      { atLeast: ["where"] }
    ),
    model,
    "delete"
  );

export type DeleteManyArgs<
  M extends AnyModel,
  F extends ScalarSchemas<M>,
> = V.Object<
  {
    where: CoreSchemas<M, F>["where"];
    select: CoreSchemas<M, F>["scalarSelect"];
    omit: OmitSchema<M>;
    limit: BulkWriteLimitSchema;
  },
  { optional: true }
>;
export const getDeleteManyArgs = <
  M extends AnyModel,
  F extends ScalarSchemas<M>,
>(
  model: M,
  core: CoreSchemas<M, F>
): DeleteManyArgs<M, F> =>
  bulkWhereMutation(model, core, "deleteMany", {}, { optional: true });

export type UpsertArgs<
  M extends AnyModel,
  F extends ScalarSchemas<M>,
> = V.Object<
  {
    where: CoreSchemas<M, F>["whereUniqueExtended"];
    create: CoreSchemas<M, F>["create"];
    update: CoreSchemas<M, F>["update"];
    select: CoreSchemas<M, F>["select"];
    include: CoreSchemas<M, F>["include"];
    omit: OmitSchema<M>;
    targetWhere: CoreSchemas<M, F>["where"];
    setWhere: CoreSchemas<M, F>["where"];
  },
  { atLeast: ["where", "create", "update"] }
>;

export const getUpsertArgs = <M extends AnyModel, F extends ScalarSchemas<M>>(
  model: M,
  core: CoreSchemas<M, F>
): UpsertArgs<M, F> =>
  withProjection(
    object(
      {
        where: lazyRef(() => core.whereUniqueExtended),
        create: lazyRef(() => core.create),
        update: lazyRef(() => core.update),
        ...projectionRefs(core),
        targetWhere: lazyRef(() => core.where),
        setWhere: lazyRef(() => core.where),
      },
      { atLeast: ["where", "create", "update"] }
    ),
    model,
    "upsert"
  );
