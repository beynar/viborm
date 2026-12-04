import type { VariantRelationState } from "@schema/relation";
import { literal } from "@validation/primitives/literal";
import { object } from "@validation/primitives/object";
import { union } from "@validation/primitives/union";
import { createSchema, fail, validateSchema } from "../../primitives/helpers";
import type { VibSchema } from "../../types";
import { isRecord } from "../../value-guards";
import {
  quantifierEntries,
  requireQuantifier,
  TO_MANY_QUANTIFIERS,
} from "../helpers";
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

type FilterInput<Getters> = TaggedPredicateInput<Getters>;

type FilterOutput<Getters> = TaggedPredicateOutput<Getters>;

type PresenceFilter =
  | { readonly is: null; readonly isNot?: never }
  | { readonly is?: never; readonly isNot: null };

export type PolymorphicFilterSchema<
  State extends VariantRelationState,
  Getters,
> = PolymorphicSchema<
  | FilterInput<Getters>
  | (State["optional"] extends true ? PresenceFilter | null : never),
  | FilterOutput<Getters>
  | (State["optional"] extends true ? PresenceFilter : never)
>;

const MISSING_TYPE = "Expected polymorphic filter with a type";
const PRESENCE_FILTER = union([
  object({ is: literal(null) }, { partial: false }),
  object({ isNot: literal(null) }, { partial: false }),
]);
const NULL_SHORTHAND = literal(null, {
  transform: (): { readonly is: null } => ({ is: null }),
});

export function polymorphicFilterFactory<
  State extends VariantRelationState,
  Getters extends PolymorphicTargetSchemaGetters<State>,
>(
  state: State,
  targetSchemas: ExactPolymorphicTargetSchemaGetters<State, Getters>
): PolymorphicFilterSchema<State, Getters> {
  const targetFilter = taggedTargetPredicate(state, targetSchemas);
  const optional = state.optional === true;
  const options: readonly VibSchema<unknown, unknown>[] = optional
    ? [NULL_SHORTHAND, PRESENCE_FILTER, targetFilter]
    : [targetFilter];
  const schema = createSchema<unknown, unknown>("union", (value) => {
    if (value === null) {
      return optional
        ? validateSchema(NULL_SHORTHAND, value)
        : fail(MISSING_TYPE);
    }
    if (!isRecord(value)) return fail("Expected object");
    if (Object.hasOwn(value, "type")) {
      return validateSchema(targetFilter, value);
    }
    return optional
      ? validateSchema(PRESENCE_FILTER, value)
      : fail(MISSING_TYPE);
  });
  return Object.assign(schema, { options }) as PolymorphicFilterSchema<
    State,
    Getters
  >;
}

export type PolymorphicCollectionFilterSchema<Getters> = PolymorphicSchema<
  {
    readonly some?: FilterInput<Getters>;
    readonly every?: FilterInput<Getters>;
    readonly none?: FilterInput<Getters>;
  },
  {
    readonly some?: FilterOutput<Getters>;
    readonly every?: FilterOutput<Getters>;
    readonly none?: FilterOutput<Getters>;
  }
>;

export function polymorphicCollectionFilterFactory<
  State extends VariantRelationState,
  Getters extends PolymorphicTargetSchemaGetters<State>,
>(
  slot: string,
  state: State,
  targetSchemas: ExactPolymorphicTargetSchemaGetters<State, Getters>
): PolymorphicCollectionFilterSchema<Getters> {
  return object(
    quantifierEntries(taggedTargetPredicate(state, targetSchemas)),
    {
      refuse: requireQuantifier(
        `Polymorphic collection filter '${slot}'`,
        TO_MANY_QUANTIFIERS
      ),
    }
  ) as PolymorphicCollectionFilterSchema<Getters>;
}
