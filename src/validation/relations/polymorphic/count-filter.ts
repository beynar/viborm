import type { VariantRelationState } from "@schema/relation";
import { literal } from "@validation/primitives/literal";
import { object } from "@validation/primitives/object";
import { refused } from "@validation/primitives/refused";
import { union } from "@validation/primitives/union";
import type { VibSchema } from "@validation/types";
import type {
  TaggedPredicateInput,
  TaggedPredicateOutput,
} from "./tagged-predicate";
import { taggedTargetPredicate } from "./tagged-predicate";
import type {
  ExactPolymorphicTargetSchemaGetters,
  PolymorphicSchema,
  PolymorphicTargetSchemaGetters,
} from "./types";

export type PolymorphicCollectionCountFilterSchema<Getters> = PolymorphicSchema<
  true | { readonly where?: TaggedPredicateInput<Getters> },
  true | { readonly where?: TaggedPredicateOutput<Getters> }
>;

export function polymorphicCollectionCountFilterFactory<
  State extends VariantRelationState,
  Getters extends PolymorphicTargetSchemaGetters<State>,
>(
  state: State,
  targetSchemas: ExactPolymorphicTargetSchemaGetters<State, Getters>
): PolymorphicCollectionCountFilterSchema<Getters> {
  const schemaGetters: PolymorphicTargetSchemaGetters<State> = targetSchemas;
  return union([
    literal(true),
    object({
      where: taggedTargetPredicate(state, schemaGetters),
    }),
  ]) as PolymorphicCollectionCountFilterSchema<Getters>;
}

const POLY_TO_ONE_COUNT_REFUSAL = refused(
  "Cannot count polymorphic to-one slot."
);

export const polymorphicToOneCountFilterRefusal = (): VibSchema<never, never> =>
  POLY_TO_ONE_COUNT_REFUSAL;
