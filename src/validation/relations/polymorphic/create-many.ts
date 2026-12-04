import type { VariantRelationState } from "@schema/relation";
import { object } from "@validation/primitives/object";
import {
  type CoreInputAt,
  type CoreOutputAt,
  type ExactPolymorphicTargetSchemaGetters,
  type PolymorphicSchema,
  type PolymorphicTargetSchemaGetters,
  taggedVerbs,
} from "./types";

type ConnectInput<Getters> = {
  [PublicType in Extract<keyof Getters, string>]: {
    readonly connect: {
      readonly type: PublicType;
      readonly where: CoreInputAt<Getters, PublicType, "whereUnique">;
    };
  };
}[Extract<keyof Getters, string>];

type ConnectOutput<Getters> = {
  [PublicType in Extract<keyof Getters, string>]: {
    readonly connect: {
      readonly type: PublicType;
      readonly where: CoreOutputAt<Getters, PublicType, "whereUnique">;
    };
  };
}[Extract<keyof Getters, string>];

export type PolymorphicCreateManySchema<Getters> = PolymorphicSchema<
  ConnectInput<Getters>,
  ConnectOutput<Getters>
>;

export function polymorphicCreateManyFactory<
  State extends VariantRelationState,
  Getters extends PolymorphicTargetSchemaGetters<State>,
>(
  state: State,
  targetSchemas: ExactPolymorphicTargetSchemaGetters<State, Getters>
): PolymorphicCreateManySchema<Getters> {
  return object(
    {
      connect: taggedVerbs<State, Getters>(state, targetSchemas).core({
        where: "whereUnique",
      }),
    },
    { partial: false }
  ) as unknown as PolymorphicCreateManySchema<Getters>;
}
