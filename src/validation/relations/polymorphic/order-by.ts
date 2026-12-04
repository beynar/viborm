import { enum_ } from "@validation/primitives/enum";
import { object } from "@validation/primitives/object";
import { refused } from "@validation/primitives/refused";
import type { V } from "@validation/primitives/v";
import type { VibSchema } from "@validation/types";

export type PolymorphicCollectionOrderBySchema = V.Object<{
  _count: V.Enum<["asc", "desc"]>;
}>;

const POLY_COLLECTION_ORDER_BY: PolymorphicCollectionOrderBySchema = object({
  _count: enum_(["asc", "desc"]),
});
const POLY_TO_ONE_ORDER_BY_REFUSAL = refused(
  "Cannot order by polymorphic to-one slot."
);

export const polymorphicCollectionOrderByFactory =
  (): PolymorphicCollectionOrderBySchema => POLY_COLLECTION_ORDER_BY;

export const polymorphicToOneOrderByRefusal = (): VibSchema<never, never> =>
  POLY_TO_ONE_ORDER_BY_REFUSAL;
