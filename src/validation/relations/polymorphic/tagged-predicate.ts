import type { VariantRelationState } from "@schema/relation";
import { literal } from "@validation/primitives/literal";
import { object } from "@validation/primitives/object";
import { union } from "@validation/primitives/union";
import type {
  CoreInputAt,
  CoreOutputAt,
  PolymorphicTargetSchemaGetters,
} from "./types";
import { polymorphicPublicTypes } from "./types";

type TaggedPredicateFor<Getters, PublicType extends keyof Getters, IsAt> =
  | { readonly type: PublicType; readonly is?: never; readonly isNot?: never }
  | {
      readonly type: PublicType;
      readonly is: IsAt;
      readonly isNot?: never;
    }
  | {
      readonly type: PublicType;
      readonly is?: never;
      readonly isNot: IsAt;
    };

export type TaggedPredicateInput<Getters> = {
  [PublicType in keyof Getters]: TaggedPredicateFor<
    Getters,
    PublicType,
    CoreInputAt<Getters, PublicType, "where">
  >;
}[keyof Getters];

export type TaggedPredicateOutput<Getters> = {
  [PublicType in keyof Getters]: TaggedPredicateFor<
    Getters,
    PublicType,
    CoreOutputAt<Getters, PublicType, "where">
  >;
}[keyof Getters];

export function taggedTargetPredicate<State extends VariantRelationState>(
  state: State,
  targetSchemas: PolymorphicTargetSchemaGetters<State>
) {
  return union(
    polymorphicPublicTypes(state).flatMap((publicType) => {
      const type = literal(publicType);
      const where = () => targetSchemas[publicType]().core.where;
      return [
        object({ type }, { partial: false }),
        object({ type, is: where }, { partial: false }),
        object({ type, isNot: where }, { partial: false }),
      ];
    })
  );
}
