// Relation Update Schemas

import type { AnyModel } from "@schema/model";
import {
  membershipCanBeCleared,
  slotMayBeEmpty,
} from "@schema/relation/clearability";
import type {
  MembershipCanBeCleared,
  SlotMayBeEmpty,
} from "@schema/relation/static-membership";
import type {
  ForeignKeyDeclaration,
  RelationState,
} from "@schema/relation/types";
import type { ResolvedSlot } from "@schema/validation/relation-resolution";
import { refusingUndefinedOnlyWhere } from "@validation/model/args/bulk-write-where";
import { boolean } from "../primitives/boolean";
import { createSchema, fail, validateSchema } from "../primitives/helpers";
import { lazy } from "../primitives/lazy";
import { object } from "../primitives/object";
import { ok } from "../primitives/result";
import { singleOrArray } from "../primitives/single-or-array";
import type { V } from "../primitives/v";
import type { NestedCreateManySchema } from "./create";
import {
  connectOrCreateSchema,
  type GetTargetSchemas,
  type JunctionSchemas,
  linkedMany,
  nestedCreateManySchema,
  type SchemaGetter,
  toOneSupplyEntries,
  upsertObject,
  type WithLinkWrite,
  withLinkWrite,
} from "./helpers";
import {
  nestedRelationDataProjection,
  type ProjectedNestedCreate,
  type ProjectedNestedUpdate,
  type ProjectedSelectedUpsertUpdate,
} from "./nested-data-projection";
import {
  type ToOneMutationSchema,
  toOneMutationSchema,
} from "./to-one-mutation-schema";
import {
  AMBIGUOUS_TO_ONE_UPDATE,
  readToOneUpdateForm,
  toOneUpdateEnvelope,
} from "./to-one-update-form";

// =============================================================================
// UPDATE FACTORY IMPLEMENTATIONS
// =============================================================================

/**
 * The `{ where?, data }` wrapper spelling of a to-one nested `update` (Prisma 5).
 * `where` is a NON-unique `WhereInput` — a to-one has exactly one connected record,
 * so this filters that record rather than selecting among candidates.
 */
type ToOneUpdateWrapperSchema<
  S extends RelationState,
  UpdateSchema extends V.Object<any, any>,
> = V.Object<
  {
    where: () => GetTargetSchemas<S>["core"]["where"];
    data: () => UpdateSchema;
  },
  { atLeast: ["data"] }
>;

/**
 * A to-one nested `update` payload: bare data OR the `{ where?, data }` wrapper.
 * Dispatch is DETERMINISTIC and structural — never try-this-then-that — so a
 * malformed wrapper surfaces the wrapper's own error rather than a union-wide miss,
 * and the form a payload takes never depends on the values inside it.
 *
 * This is the ONE place the rule is applied, because it is the only place that sees
 * the USER's payload: both arms emit the same canonical `{ data, where? }` envelope,
 * so no later reader (the update root, a target one level deeper, the nested-target
 * delegation) ever has to tell the spellings apart from an output that already
 * rewrote scalar shorthands. See {@link file://./to-one-update-form.ts} for the rule,
 * and for the collision it REFUSES: on a target that owns a field named `data`, the
 * envelope's shape is also how bare data spells that field, and only the caller can
 * say which was meant.
 */
export type ToOneUpdateTargetWithDataSchema<
  S extends RelationState,
  UpdateSchema extends V.Object<any, any>,
> = V.Union<readonly [ToOneUpdateWrapperSchema<S, UpdateSchema>, UpdateSchema]>;

export type ToOneUpdateTargetSchema<
  Source extends AnyModel,
  Key,
  S extends RelationState,
> = ToOneUpdateTargetWithDataSchema<S, ProjectedNestedUpdate<Source, Key, S>>;

/**
 * `getUpdateSchema` is REQUIRED — nested update data is always built from the
 * relation's nested-data projection ({@link ProjectedNestedUpdate}: the omitted-FK
 * schema for an ordinary edge, the omitted-relation-key one for a polymorphic
 * inverse). The optional parameter this used to take defaulted to the target's bare
 * `core.update`, which is precisely the schema that let a caller spell the enclosing
 * relation's foreign key (N1).
 */
export function toOneUpdateTargetFactory<
  S extends RelationState,
  T extends SchemaGetter<S>,
  UpdateSchema extends V.Object<any, any>,
>(
  targetSchemas: T,
  getUpdateSchema: () => UpdateSchema
): ToOneUpdateTargetWithDataSchema<S, UpdateSchema> {
  const updateSchema = getUpdateSchema;
  const wrapper = object(
    {
      where: () => targetSchemas().core.where,
      data: updateSchema,
    },
    { atLeast: ["data"] }
  );
  const bare = lazy(updateSchema);
  let ownsDataKey: boolean | undefined;
  const schema = createSchema<unknown, unknown>("union", (value) => {
    const ownsData = (ownsDataKey ??= Object.hasOwn(
      updateSchema().entries,
      "data"
    ));
    const form = readToOneUpdateForm(value, ownsData);
    if (form === "ambiguous") return fail(AMBIGUOUS_TO_ONE_UPDATE);
    if (form === "envelope") return validateSchema(wrapper, value);
    const parsed = validateSchema(bare, value);
    return parsed.issues
      ? parsed
      : ok(
          toOneUpdateEnvelope(parsed.value as Record<string, unknown>, ownsData)
        );
  });
  return Object.assign(schema, {
    options: [wrapper, bare],
  }) as unknown as ToOneUpdateTargetWithDataSchema<S, UpdateSchema>;
}

/**
 * To-one update: { create?, connect?, connectOrCreate?, update?, upsert?, disconnect?, delete? }
 * disconnect and delete only available for optional relations.
 */

type ToOneUpdateEntriesBase<
  Source extends AnyModel,
  Key,
  S extends RelationState,
> = {
  create: () => ProjectedNestedCreate<Source, Key, S>;
  connect: () => GetTargetSchemas<S>["core"]["whereUnique"];
  connectOrCreate: V.Object<
    {
      where: () => GetTargetSchemas<S>["core"]["whereUnique"];
      create: () => ProjectedNestedCreate<Source, Key, S>;
    },
    { partial: false }
  >;
  update: () => ToOneUpdateTargetSchema<Source, Key, S>;
  upsert: V.Object<
    {
      create: () => ProjectedNestedCreate<Source, Key, S>;
      update: () => ProjectedNestedUpdate<Source, Key, S>;
    },
    { partial: false }
  >;
};

type ToOneUpdateSchemaDisconnect = V.Object<{
  disconnect: V.Boolean;
}>;

type ToOneUpdateSchemaDelete = V.Object<{
  delete: V.Boolean;
}>;

/** A structural prohibition that survives generic public operation arguments. */
type ToOneUpdateSchemaNoDisconnect = {
  disconnect: never;
};

/**
 * Does the OTHER row hold this membership? A slot that completed
 * `.fields(...).references(...)` stores it itself; everything else — an
 * inverse, a junction side, a variant inverse — reads it from elsewhere, which
 * is what the to-one mutation envelope needs to know about its own row.
 */
type IsChildHeldToOne<S extends RelationState> = S extends {
  readonly foreignKey: ForeignKeyDeclaration;
}
  ? false
  : true;

/**
 * The two facts, read as the two availability rules they are: `delete` follows the
 * SLOT (this branch is only reached when it may be empty), `disconnect` follows the
 * MEMBERSHIP. They coincide on every shape except one — a slot whose membership
 * lives on storage that cannot be emptied, where the record can still be deleted
 * but the connection cannot be cut.
 */
type OptionalToOneUpdateEntries<
  Source extends AnyModel,
  Key,
  S extends RelationState,
> = ToOneUpdateSchemaDelete["entries"] &
  (MembershipCanBeCleared<Source, Key, S> extends true
    ? ToOneUpdateSchemaDisconnect["entries"]
    : ToOneUpdateSchemaNoDisconnect);

export type ToOneUpdateSchema<
  Source extends AnyModel,
  Key,
  S extends RelationState,
> = SlotMayBeEmpty<Source, Key, S> extends false
  ? ToOneMutationSchema<
      ToOneUpdateEntriesBase<Source, Key, S>,
      undefined,
      IsChildHeldToOne<S>
    >
  : ToOneMutationSchema<
      OptionalToOneUpdateEntries<Source, Key, S> &
        ToOneUpdateEntriesBase<Source, Key, S>,
      undefined,
      IsChildHeldToOne<S>
    >;

export const toOneUpdateFactory = <
  Source extends AnyModel,
  Key,
  S extends RelationState,
  T extends SchemaGetter<S>,
>(
  state: S,
  resolved: ResolvedSlot,
  targetSchemas: T
): ToOneUpdateSchema<Source, Key, S> => {
  const projection = nestedRelationDataProjection<S, T>(
    resolved,
    targetSchemas
  );
  const getCreateSchema = projection.getCreateSchema;
  // The same owner, applied to nested UPDATE data. See
  // {@link ProjectedNestedUpdate} for why the two contexts share one rule.
  //
  // This omission is the SINGLE owner of the spelled-owned-FK refusal on every
  // schema. The engine guard that once backed it up
  // (`assertOwnedFkAbsentFromUpdateData`, guard-ledger site 11) is deleted: its
  // only route was a zero-argument `.fields()` one scanner read as truthy while
  // the engine read length, and both readings now come from the ONE resolved
  // edge, so the divergent payload refuses here, as `Unknown key`, like every
  // other schema's.
  const getUpdateSchema = projection.getUpdateSchema;
  const getWhereUnique = () => targetSchemas().core.whereUnique;

  const entries: Record<string, unknown> = {
    ...toOneSupplyEntries(getCreateSchema, getWhereUnique),
    update: () =>
      toOneUpdateTargetFactory<S, T, ReturnType<typeof getUpdateSchema>>(
        targetSchemas,
        getUpdateSchema
      ),
    upsert: object(
      { create: getCreateSchema, update: getUpdateSchema },
      { partial: false }
    ),
  };
  if (slotMayBeEmpty(resolved)) {
    if (membershipCanBeCleared(resolved)) entries.disconnect = boolean();
    entries.delete = boolean();
  }

  return toOneMutationSchema(
    entries,
    undefined,
    state.foreignKey === undefined
  ) as unknown as ToOneUpdateSchema<Source, Key, S>;
};

/**
 * To-many update: {
 *   create?, createMany?, connect?, disconnect?, delete?,
 *   connectOrCreate?, set?, update?, updateMany?, upsert?, deleteMany?
 * }
 * Most operations accept single or array.
 */

type ToManyUpdateEntries<
  Source extends AnyModel,
  Key,
  S extends RelationState,
> = {
  create: () => V.SingleOrArray<
    WithLinkWrite<ProjectedNestedCreate<Source, Key, S>, Source, Key, S>
  >;
  createMany: NestedCreateManySchema<Source, Key, S>;
  connect: () => V.SingleOrArray<
    WithLinkWrite<GetTargetSchemas<S>["core"]["whereUnique"], Source, Key, S>
  >;
  delete: () => V.SingleOrArray<
    GetTargetSchemas<S>["core"]["whereUniqueExtended"]
  >;
  connectOrCreate: () => V.SingleOrArray<
    WithLinkWrite<
      V.Object<
        {
          where: () => GetTargetSchemas<S>["core"]["whereUnique"];
          create: () => ProjectedNestedCreate<Source, Key, S>;
        },
        { partial: false }
      >,
      Source,
      Key,
      S
    >
  >;
  set: () => V.SingleOrArray<
    WithLinkWrite<GetTargetSchemas<S>["core"]["whereUnique"], Source, Key, S>
  >;
  update: V.SingleOrArray<
    V.Object<
      {
        where: () => GetTargetSchemas<S>["core"]["whereUniqueExtended"];
        data: () => ProjectedNestedUpdate<Source, Key, S>;
      },
      { atLeast: ["where", "data"] }
    >
  >;
  updateMany: V.SingleOrArray<
    V.Object<
      {
        where: () => GetTargetSchemas<S>["core"]["where"];
        data: () => ProjectedNestedUpdate<Source, Key, S>;
      },
      { atLeast: ["data"] }
    >
  >;
  upsert: V.SingleOrArray<
    V.Object<
      {
        where: () => GetTargetSchemas<S>["core"]["whereUniqueExtended"];
        create: () => ProjectedNestedCreate<Source, Key, S>;
        update: () => ProjectedSelectedUpsertUpdate<Source, Key, S>;
      },
      { partial: false }
    >
  >;
  deleteMany: () => V.SingleOrArray<GetTargetSchemas<S>["core"]["where"]>;
};

type ToManyDisconnectEntry<S extends RelationState> = {
  disconnect: () => V.SingleOrArray<GetTargetSchemas<S>["core"]["whereUnique"]>;
};

type ToManyNoDisconnectEntry = {
  disconnect: never;
};

export type ToManyUpdateSchema<
  Source extends AnyModel,
  Key,
  S extends RelationState,
> = V.Object<
  ToManyUpdateEntries<Source, Key, S> &
    (MembershipCanBeCleared<Source, Key, S> extends true
      ? ToManyDisconnectEntry<S>
      : ToManyNoDisconnectEntry)
>;

export const toManyUpdateFactory = <
  Source extends AnyModel,
  Key,
  S extends RelationState,
  T extends SchemaGetter<S>,
>(
  resolved: ResolvedSlot,
  targetSchemas: T,
  junctionSchemas: JunctionSchemas = undefined
): ToManyUpdateSchema<Source, Key, S> => {
  const projection = nestedRelationDataProjection<S, T>(
    resolved,
    targetSchemas
  );
  const { getCreateSchema, getUpdateSchema, getSelectedUpsertUpdateSchema } =
    projection;
  const getWhereUnique = () => targetSchemas().core.whereUnique;
  const getWhereUniqueExtended = () => targetSchemas().core.whereUniqueExtended;
  const linked = withLinkWrite(resolved, junctionSchemas);
  const many = linkedMany(linked);

  return object({
    create: many(getCreateSchema),
    createMany: nestedCreateManySchema(getCreateSchema),
    connect: many(getWhereUnique),
    ...(membershipCanBeCleared(resolved)
      ? { disconnect: () => singleOrArray(getWhereUnique()) }
      : {}),
    delete: () => singleOrArray(getWhereUniqueExtended()),
    connectOrCreate: singleOrArray(
      linked(connectOrCreateSchema(getWhereUnique, getCreateSchema))
    ),
    set: many(getWhereUnique),
    update: singleOrArray(
      object(
        { where: getWhereUniqueExtended, data: getUpdateSchema },
        { atLeast: ["where", "data"] }
      )
    ),
    updateMany: singleOrArray(
      refusingUndefinedOnlyWhere(
        object(
          { where: () => targetSchemas().core.where, data: getUpdateSchema },
          { atLeast: ["data"] }
        ),
        "updateMany",
        true,
        "where"
      )
    ),
    upsert: singleOrArray(
      upsertObject(
        getWhereUniqueExtended,
        getCreateSchema,
        getSelectedUpsertUpdateSchema
      )
    ),
    deleteMany: () =>
      refusingUndefinedOnlyWhere(
        singleOrArray(targetSchemas().core.where),
        "deleteMany",
        true
      ),
  }) as unknown as ToManyUpdateSchema<Source, Key, S>;
};
