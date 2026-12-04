// The TWO facts about EMPTYING a relation — deliberately two.
//
// `slotMayBeEmpty` is the PUBLIC shape: may this relation hold nothing? It is
// what makes `delete` spellable — deleting the related record leaves the slot
// empty, whatever the storage looks like.
//
// `clearableMembership` is PHYSICAL storage: HOW the membership is cleared while
// both records survive. That is what makes `disconnect` spellable, and it is not
// a boolean: a junction clears by deleting its membership row, while a row
// reference clears by nulling an exact ordered subset of its columns — a mixed
// compound foreign key nulls its nullable members and keeps its required
// context ones.
//
// Both read the RESOLVED edge. Neither rescans the graph, and neither reads a
// declared `.optional()` flag on a model-target relation — that flag no longer
// exists, because emptiness follows from the stored tuple's nullability.

import type { AnyModel } from "@schema/model";
import { stateOf } from "@schema/record";
import type {
  ResolvedRelationEdge,
  ResolvedSlot,
} from "@schema/validation/relation-resolution";
import type { RelationSlot } from "./types";

/** How a membership is emptied without deleting either record. */
export type ClearableMembership =
  | { readonly kind: "none" }
  /** Deleting the junction row clears it, whatever the inverse cardinality. */
  | { readonly kind: "junctionRow" }
  | {
      readonly kind: "columns";
      readonly fields: readonly [string, ...string[]];
    };

const isJunction = (
  edge: ResolvedRelationEdge
): edge is Extract<
  ResolvedRelationEdge,
  { kind: "junction" | "variantJunctionCarrier" }
> => edge.kind === "junction" || edge.kind === "variantJunctionCarrier";

export const slotMayBeEmpty = (resolved: ResolvedSlot): boolean => {
  const edge = resolved.edge;
  if (isJunction(edge)) return true;
  if (edge.kind === "variantRowCarrier") {
    return isSlot(edge.carrier, resolved.slot)
      ? edge.storage.typeColumn.nullable
      : true;
  }
  return isSlot(edge.owner, resolved.slot)
    ? nullableForeignFields(edge).length > 0
    : true;
};

export const clearableMembership = (
  resolved: ResolvedSlot
): ClearableMembership => {
  const edge = resolved.edge;
  if (isJunction(edge)) return { kind: "junctionRow" };
  if (edge.kind === "variantRowCarrier") {
    return edge.storage.typeColumn.nullable
      ? {
          kind: "columns",
          fields: [edge.storage.typeColumn.name, edge.storage.idColumn.name],
        }
      : { kind: "none" };
  }
  const [head, ...rest] = nullableForeignFields(edge);
  return head ? { kind: "columns", fields: [head, ...rest] } : { kind: "none" };
};

export const membershipCanBeCleared = (resolved: ResolvedSlot): boolean =>
  clearableMembership(resolved).kind !== "none";

function isSlot(one: RelationSlot, other: RelationSlot): boolean {
  return one.source === other.source && one.field === other.field;
}

function nullableForeignFields(
  edge: Extract<ResolvedRelationEdge, { kind: "foreignKey" }>
): readonly string[] {
  const scalars: Record<string, AnyModel["~"]["state"]["scalars"][string]> =
    stateOf(edge.owner.source).scalars;
  return edge.reference.members
    .map((member) => member.foreignField)
    .filter((field) => {
      const s = scalars[field];
      return s !== undefined && stateOf(s).nullable === true;
    });
}
