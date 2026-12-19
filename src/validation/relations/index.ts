// Relation Schema Factories
// Builds filter, create, update schemas for relations using Valibot
import type { RelationState } from "@schema/relation/types";

export { countFilterFactory } from "./count-filter";
export { toManyCreateFactory, toOneCreateFactory } from "./create";
export { toManyFilterFactory, toOneFilterFactory } from "./filter";
export { toManyOrderByFactory, toOneOrderByFactory } from "./order-by";
// Re-export individual schema factories
export {
  toManyIncludeFactory,
  toManySelectFactory,
  toOneIncludeFactory,
  toOneSelectFactory,
} from "./select-include";
export {
  toManyUpdateFactory,
  toOneUpdateFactory,
  toOneUpdateTargetFactory,
} from "./update";

import { ValidationError } from "@errors";
import type { AnyModel } from "@schema/model";
import type { WritableModel } from "@schema/model/model";
import { type AnyRelation, isVariantRelationState } from "@schema/relation";
import type {
  Cardinality,
  JunctionModelOf,
} from "@schema/relation/static-membership";
import type { ResolvedSlot } from "@schema/validation/relation-resolution";
import { lazyRecord } from "../lazy";
import { lazyRef } from "../primitives/lazy";
import type { VibSchema } from "../types";
import {
  type RelationAggregateSchema,
  relationAggregateFactory,
  toOneAggregateRefusal,
} from "./aggregate";
import { type CountFilterSchema, countFilterFactory } from "./count-filter";
import {
  type ToManyCreateSchema,
  type ToOneCreateSchema,
  toManyCreateFactory,
  toOneCreateFactory,
} from "./create";
import {
  type ToManyFilterSchema,
  type ToOneFilterSchema,
  toManyFilterFactory,
  toOneFilterFactory,
} from "./filter";
import {
  type JunctionSchemas,
  junctionModelOf,
  nestedWriteRefusal,
  refusedRelationSchemas,
  type SchemaGetter,
  type TargetModel,
} from "./helpers";
import {
  type ToManyOrderBySchema,
  type ToOneOrderBySchema,
  toManyOrderByFactory,
  toOneOrderByFactory,
} from "./order-by";
// Import for internal use
import {
  type ToManyIncludeSchema,
  type ToManySelectSchema,
  type ToOneIncludeSchema,
  type ToOneSelectSchema,
  toManyIncludeFactory,
  toOneIncludeFactory,
} from "./select-include";
import {
  type ToManyUpdateSchema,
  type ToOneUpdateSchema,
  toManyUpdateFactory,
  toOneUpdateFactory,
} from "./update";

// =============================================================================
// TYPE INFERENCE
// =============================================================================

type NestedWrite<S extends RelationState, Schema, Link = never> =
  | TargetModel<S>
  | Link extends WritableModel
  ? Schema
  : VibSchema<never, never>;

export type ToOneSchemas<
  Source extends AnyModel,
  Key,
  S extends RelationState,
> = {
  filter: ToOneFilterSchema<Source, Key, S>;
  create: NestedWrite<S, ToOneCreateSchema<Source, Key, S>>;
  update: NestedWrite<S, ToOneUpdateSchema<Source, Key, S>>;
  select: ToOneSelectSchema<Source, Key, S>;
  include: ToOneIncludeSchema<Source, Key, S>;
  orderBy: ToOneOrderBySchema<S>;
  countFilter: CountFilterSchema<S>;
  aggregate: VibSchema<never, never>;
};

type LinkModel<Source, Key, S> = JunctionModelOf<
  Source,
  Key,
  { readonly "~": { readonly state: S } }
>;

export type ToManySchemas<
  Source extends AnyModel,
  Key,
  S extends RelationState,
> = {
  filter: ToManyFilterSchema<Source, Key, S>;
  create: NestedWrite<
    S,
    ToManyCreateSchema<Source, Key, S>,
    LinkModel<Source, Key, S>
  >;
  update: NestedWrite<
    S,
    ToManyUpdateSchema<Source, Key, S>,
    LinkModel<Source, Key, S>
  >;
  select: ToManySelectSchema<Source, Key, S>;
  include: ToManyIncludeSchema<Source, Key, S>;
  orderBy: ToManyOrderBySchema<S>;
  countFilter: CountFilterSchema<S>;
  aggregate: RelationAggregateSchema<S>;
};

export type GetRelationSchemas<
  Source extends AnyModel,
  Key,
  S extends RelationState,
> = Cardinality<S> extends "many"
  ? ToManySchemas<Source, Key, S>
  : ToOneSchemas<Source, Key, S>;

// =============================================================================
// MAIN EXPORT
// =============================================================================

/** Get all schemas for a relation, from its own cardinality. */
export const getRelationSchemas = <
  Source extends AnyModel,
  Key,
  S extends RelationState,
  T extends SchemaGetter<S>,
>(
  relation: AnyRelation,
  resolved: ResolvedSlot,
  reader: AnyModel,
  targetSchemas: T,
  junctionSchemas?: JunctionSchemas
) => {
  const state = relation["~"].state as S;
  const isMany = state.cardinality === "many";
  const write = (build: () => VibSchema) =>
    lazyRef(
      () =>
        nestedWriteRefusal(targetSchemas().model) ??
        nestedWriteRefusal(junctionModelOf(resolved)) ??
        build()
    );
  const projection = () =>
    isMany
      ? toManyIncludeFactory<Source, Key, S, T>(
          relation,
          resolved,
          reader,
          targetSchemas,
          junctionSchemas
        )
      : toOneIncludeFactory<Source, Key, S, T>(
          relation,
          resolved,
          reader,
          targetSchemas
        );
  return {
    filter: lazyRef(() =>
      isMany
        ? toManyFilterFactory<Source, Key, S, T>(
            resolved,
            reader,
            targetSchemas,
            junctionSchemas
          )
        : toOneFilterFactory<Source, Key, S, T>(resolved, reader, targetSchemas)
    ),
    create: write(() =>
      isMany
        ? toManyCreateFactory<Source, Key, S, T>(
            resolved,
            targetSchemas,
            junctionSchemas
          )
        : toOneCreateFactory<Source, Key, S, T>(resolved, targetSchemas)
    ),
    update: write(() =>
      isMany
        ? toManyUpdateFactory<Source, Key, S, T>(
            resolved,
            targetSchemas,
            junctionSchemas
          )
        : toOneUpdateFactory<Source, Key, S, T>(state, resolved, targetSchemas)
    ),
    select: lazyRef(projection),
    include: lazyRef(projection),
    orderBy: isMany
      ? lazyRef(() => toManyOrderByFactory(relation))
      : toOneOrderByFactory<S, T>(relation, targetSchemas),
    countFilter: lazyRef(() => countFilterFactory(state, targetSchemas)),
    aggregate: isMany
      ? lazyRef(() => relationAggregateFactory<S, T>(targetSchemas))
      : lazyRef(toOneAggregateRefusal),
  } as unknown as GetRelationSchemas<Source, Key, S>;
};

/**
 * Every MODEL-target relation of one model, keyed by its own field key.
 *
 * The key is not decoration: it is the asking-slot identity the static
 * membership projection excludes in step 2, and a projection that dropped it
 * would let a self relation select its own declaration as its inverse.
 */
export const getRelationsSchemas = <Source extends AnyModel>(
  source: Source,
  createSchemasGetter: <S extends RelationState>(
    relation: AnyRelation
  ) => SchemaGetter<S>,
  slots: ReadonlyMap<string, ResolvedSlot>,
  uninherited?: (field: string) => string
) => {
  // Build each relation's schemas lazily: a relation's filter/create/update/
  // select/include schemas are only constructed when that relation is first
  // referenced (via `v.fromObject(relations, "<subkey>")`). A query that
  // touches no relations (e.g. findUnique by id) builds none of them.
  const builders: Record<string, () => unknown> = {};
  const relations: Record<string, AnyRelation> = source["~"].state.relations;
  for (const field in relations) {
    const relation = relations[field]!;
    if (isVariantRelationState(relation["~"].state)) continue;
    if (uninherited && !slots.has(field)) {
      builders[field] = () => refusedRelationSchemas(uninherited(field));
      continue;
    }
    const resolved = resolvedSlotOrThrow(source, field, slots);
    builders[field] = () => {
      const targetSchemas = createSchemasGetter(relation);
      const junctionModel = junctionModelOf(resolved);
      // The registry's one way to a model's schemas, asked for this model.
      const junctionSchemas =
        junctionModel &&
        (createSchemasGetter({
          "~": { settleTarget: () => junctionModel },
        } as unknown as AnyRelation) as unknown as JunctionSchemas);
      return getRelationSchemas(
        relation,
        resolved,
        source,
        targetSchemas,
        junctionSchemas
      );
    };
  }
  return lazyRecord(builders) as GetRelationsSchemas<Source>;
};

/**
 * The registry's operation schemas ARE topology answers — which mutation verbs a
 * caller may spell, which keys a nested payload owns — so a registry built over
 * an index that does not describe this schema has no answer to give. That is a
 * different failure from an invalid schema (the definition gate owns that one):
 * it means two different schema objects were composed at one boundary.
 */
const resolvedSlotOrThrow = (
  source: AnyModel,
  field: string,
  slots: ReadonlyMap<string, ResolvedSlot>
): ResolvedSlot => {
  const resolved = slots.get(field);
  if (resolved) return resolved;
  const model = source["~"].names.ts ?? "model";
  throw new ValidationError({ kind: "registry", property: field }, [
    {
      path: `${model}.${field}`,
      message: `Relation index missing '${model}.${field}'`,
    },
  ]);
};

/** The MODEL-target keys of a relation map — the half this module owns. */
type ModelRelationKeys<Relations> = {
  [Key in keyof Relations]: Relations[Key] extends {
    readonly "~": {
      readonly state: { readonly target: { readonly kind: "variants" } };
    };
  }
    ? never
    : Key;
}[keyof Relations];

export type GetRelationsSchemas<Source extends AnyModel> = {
  [R in ModelRelationKeys<
    Source["~"]["state"]["relations"]
  >]: GetRelationSchemas<
    Source,
    R,
    Source["~"]["state"]["relations"][R]["~"]["state"]
  >;
};
