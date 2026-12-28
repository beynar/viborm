import type { AnyModel } from "@schema/model";
import { fromObject } from "@validation/primitives/from-object";
import {
  type NonNullableSchema,
  nonNullable,
} from "@validation/primitives/non-nullable";
import { type ObjectSchema, object } from "@validation/primitives/object";
import { valueNodeOr } from "@validation/primitives/parameter";
import type { V } from "../../primitives/v";
import type { VibSchema } from "../../types";
import type { ScalarSchemas } from "../index";

type ModelStateOf<M extends AnyModel> = M["~"]["state"];
type UniqueScalarSchemas<M extends AnyModel, F extends ScalarSchemas<M>> = Pick<
  F["scalars"],
  Extract<keyof F["scalars"], keyof ModelStateOf<M>["uniques"]>
>;

export type ScalarFilterSchema<
  M extends AnyModel,
  F extends ScalarSchemas<M>,
> = V.FromObject<F["scalars"], "filter">;
export const getScalarFilter = <M extends AnyModel, F extends ScalarSchemas<M>>(
  fieldSchemas: F
): ScalarFilterSchema<M, F> => fromObject(fieldSchemas.scalars, "filter");

export const UNIQUE_NULL_REFUSAL = "A unique selector cannot be null.";

type UniqueMember<S> = S extends {
  readonly base: infer Base extends VibSchema<any, any>;
}
  ? NonNullableSchema<Base>
  : never;

const uniqueMember = (base: VibSchema<any, any>) =>
  valueNodeOr(nonNullable(base, UNIQUE_NULL_REFUSAL));

export type UniqueFilterSchema<
  M extends AnyModel,
  F extends ScalarSchemas<M>,
> = V.Object<{
  [K in keyof UniqueScalarSchemas<M, F>]: UniqueMember<
    UniqueScalarSchemas<M, F>[K]
  >;
}>;
export const getUniqueFilter = <M extends AnyModel, F extends ScalarSchemas<M>>(
  model: M,
  fieldSchemas: F
): UniqueFilterSchema<M, F> => {
  const members: Record<string, VibSchema<any, any>> = {};
  for (const key of Object.keys(model["~"].state.uniques)) {
    members[key] = uniqueMember(fieldSchemas.scalars[key]!.base);
  }
  return object(members) as UniqueFilterSchema<M, F>;
};

export type RelationFilterSchema<
  M extends AnyModel,
  F extends ScalarSchemas<M>,
> = V.FromObject<F["relations"], "filter">;

export const getRelationFilter = <
  M extends AnyModel,
  F extends ScalarSchemas<M>,
>(
  fieldSchemas: F
): RelationFilterSchema<M, F> => fromObject(fieldSchemas.relations, "filter");

/**
 * Build compound constraint filter schema
 * Creates an object schema where each compound key maps to an optional object of field base schemas
 */

/** A declared compound selector with every member's `null` removed. */
type NonNullSelectors<Selectors> = {
  [Name in keyof Selectors]: Selectors[Name] extends ObjectSchema<
    infer Members,
    infer Options
  >
    ? ObjectSchema<
        {
          [Member in keyof Members]: Members[Member] extends VibSchema<any, any>
            ? NonNullableSchema<Members[Member]>
            : Members[Member];
        },
        Options
      >
    : Selectors[Name];
};

type CompoundConstraintEntries<M extends AnyModel> =
  (ModelStateOf<M>["compoundId"] extends Record<string, ObjectSchema<any>>
    ? NonNullSelectors<ModelStateOf<M>["compoundId"]>
    : Record<never, never>) &
    (ModelStateOf<M>["compoundUniques"] extends Record<
      string,
      ObjectSchema<any>
    >
      ? NonNullSelectors<ModelStateOf<M>["compoundUniques"]>
      : Record<never, never>);

export type CompoundConstraintFilterSchema<M extends AnyModel> = ObjectSchema<
  CompoundConstraintEntries<M>
>;

/**
 * One compound selector, with each member taken from the FIELD's own schema.
 *
 * `Model.id([...])` / `.unique([...])` snapshot `state.base` at declaration
 * time, which is the PRE-DOMAIN schema: a `.uuid()` member was validated as a
 * plain string there, so an out-of-domain value crossed the args boundary and
 * an alias was never folded — one row addressed by two cache keys. The member
 * names and their order are the declaration's; what each member ADMITS is the
 * field's, which is where an identifier domain (declared or derived) lives.
 */
/** The per-field schemas a compound member is rebuilt from. */
type CompoundMemberSources = Readonly<
  Record<string, { readonly base: V.Schema } | undefined>
>;

/** One rebuilt selector: the same shape `Model.id([...])` stored, member for member. */
type CompoundSelectorSchema = V.Object<
  Record<string, V.Schema>,
  { readonly partial: false }
>;

const compoundSelectors = (
  declared: Record<string, ObjectSchema<Record<string, V.Schema>>> | undefined,
  scalars: CompoundMemberSources
): Record<string, CompoundSelectorSchema> => {
  const selectors: Record<string, CompoundSelectorSchema> = {};
  for (const [name, entry] of Object.entries(declared ?? {})) {
    const members: Record<string, V.Schema> = {};
    for (const field of Object.keys(entry.entries)) {
      members[field] = uniqueMember(scalars[field]!.base);
    }
    selectors[name] = object(members, { partial: false });
  }
  return selectors;
};

export const getCompoundConstraintFilter = <
  M extends AnyModel,
  F extends ScalarSchemas<M>,
>(
  model: M,
  fieldSchemas: F
): CompoundConstraintFilterSchema<M> => {
  const state = model["~"].state;
  if (!(state.compoundUniques || state.compoundId)) {
    return object({}) as CompoundConstraintFilterSchema<M>;
  }
  const scalars = fieldSchemas.scalars as CompoundMemberSources;
  return object({
    ...compoundSelectors(state.compoundUniques, scalars),
    ...compoundSelectors(state.compoundId, scalars),
  }) as CompoundConstraintFilterSchema<M>;
};

export type CompoundIdFilterSchema<M extends AnyModel> = V.Object<
  NonNullSelectors<ModelStateOf<M>["compoundId"]>
>;
export const getCompoundIdFilter = <
  M extends AnyModel,
  F extends ScalarSchemas<M>,
>(
  model: M,
  fieldSchemas: F
): CompoundIdFilterSchema<M> => {
  const state = model["~"].state;
  if (!state.compoundId) {
    return object({}) as CompoundIdFilterSchema<M>;
  }
  return object(
    compoundSelectors(state.compoundId, fieldSchemas.scalars)
  ) as CompoundIdFilterSchema<M>;
};
