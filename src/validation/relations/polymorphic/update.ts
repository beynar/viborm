import type { VariantRelationState } from "@schema/relation";
import { literal } from "@validation/primitives/literal";
import type { V } from "@validation/primitives/v";
import {
  type ToOneMutationSchema,
  toOneMutationSchema,
} from "../to-one-mutation-schema";
import {
  type PolymorphicCreateEntries,
  polymorphicSupplyEntries,
} from "./create";
import {
  type ExactPolymorphicTargetSchemaGetters,
  type PolymorphicTargetSchemaGetters,
  type TaggedSchema,
  taggedVerbs,
} from "./types";

type PolymorphicTargetedEntries<Getters> = PolymorphicCreateEntries<Getters> & {
  update: TaggedSchema<Getters, { where: "where"; data: "update" }, "data">;
  upsert: TaggedSchema<Getters, { create: "create"; update: "update" }>;
};

type PolymorphicRemovalEntries<Getters> = {
  delete: TaggedSchema<Getters, Record<never, never>>;
  disconnect: V.Literal<true>;
};

export type PolymorphicUpdateEntries<
  State extends VariantRelationState,
  Getters,
> = PolymorphicTargetedEntries<Getters> &
  (State["optional"] extends true
    ? PolymorphicRemovalEntries<Getters>
    : Record<never, never>);

export type PolymorphicUpdateSchema<
  State extends VariantRelationState,
  Getters,
> = ToOneMutationSchema<
  PolymorphicUpdateEntries<State, Getters>,
  undefined,
  false,
  "exactlyOne"
>;

export function polymorphicUpdateFactory<
  State extends VariantRelationState,
  Getters extends PolymorphicTargetSchemaGetters<State>,
>(
  state: State,
  targetSchemas: ExactPolymorphicTargetSchemaGetters<State, Getters>
): PolymorphicUpdateSchema<State, Getters> {
  const tagged = taggedVerbs<State, Getters>(state, targetSchemas);
  const targetedEntries = {
    ...polymorphicSupplyEntries(tagged),
    update: tagged.core({ where: "where", data: "update" }, ["data"]),
    upsert: tagged.core({ create: "create", update: "update" }),
  };
  return toOneMutationSchema(
    state.optional === true
      ? {
          ...targetedEntries,
          delete: tagged.core({}),
          disconnect: literal(true),
        }
      : targetedEntries,
    undefined,
    false,
    "exactlyOne"
  ) as unknown as PolymorphicUpdateSchema<State, Getters>;
}
