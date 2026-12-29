/**
 * What a program is compiled with, as its plan states it: the shorter of two
 * forms wherever one says all there is. `run.ts` writes each out again, once a
 * plan (`expandSlot`, `expandDomain`, `expandShape`).
 *
 * A member that says nothing is `undefined` here, and gone once the plan is JSON.
 */
import { holdsCondition } from "@adapters/shared/condition-holds";
import type { WireScalarSpec } from "@adapters/shared/wire-encode";
import type { Leaf, Shape } from "@query-engine/raptor3/shared/decoder";
import type { PlanState } from "./statement";
import { mapValues } from "./token";
import type {
  BoundSlot,
  PlanDomain,
  PlanId,
  PlanLeaf,
  PlanScopes,
  PlanShape,
  PlanWireSpec,
  Slot,
} from "./types";

function planId({ domain, representation }: NonNullable<Slot["id"]>): PlanId {
  const { format, prefix = "", length } = domain;
  if (length !== undefined) return [format, representation, prefix, length];
  return prefix ? [format, representation, prefix] : [format, representation];
}

/** `facts` of a column, its domain as tuples. */
const planDomain = <T extends Pick<Slot, keyof PlanDomain>>({
  decimal,
  id,
  ...facts
}: T) => ({
  ...facts,
  decimal: decimal && ([decimal.precision, decimal.scale] as const),
  id: id && planId(id),
});

/** `facts`, a physical timestamp left out where it is the ISO text of any other. */
const planColumn = <
  T extends Pick<Slot, keyof PlanDomain> & Pick<Leaf, "dateTime">,
>({
  dateTime,
  ...facts
}: T) => ({
  ...planDomain(facts),
  dateTime: dateTime === "text" ? undefined : dateTime,
});

export const planSpec = (spec: WireScalarSpec): PlanWireSpec =>
  planColumn(spec);

/** Whether `type` and its marks say all there is, each of `facts` left unsaid. */
const saysAll = (facts: object): boolean =>
  Object.values(facts).every((fact) => fact === undefined);

/** `type` with its marks, in the one order they are written. */
const planTag = <T extends string>(
  type: T,
  { list, nullable, optional }: Pick<Slot, "list" | "nullable" | "optional">
): `${T}${"[]" | ""}${"|null" | ""}${"?" | ""}` =>
  `${type}${list ? "[]" : ""}${nullable ? "|null" : ""}${optional ? "?" : ""}`;

/** One declared input, or, `path` its keys, one value the server gives. */
export function planSlot(
  { name, path: _, fields, ...slot }: Slot,
  path: readonly string[] = []
): BoundSlot {
  const { type, list, nullable, optional, ...facts } = slot;
  const more = {
    ...planDomain(facts),
    fields: fields?.map((field) => planSlot(field)),
    // A dot parts two keys of a name, so a key that has one says where it ends.
    path: path.some((key) => key.includes(".")) ? path : undefined,
  };
  return saysAll(more)
    ? [name, planTag(type, slot)]
    : ({ name, type, list, nullable, optional, ...more } as BoundSlot);
}

function planLeaf(leaf: Leaf): PlanLeaf {
  const { kind: _, scalar: _scalar, type, nullable, list, ...facts } = leaf;
  const { enumValues } = facts;
  const more = {
    ...planColumn(facts),
    enumValues: enumValues && [...enumValues],
  };
  return saysAll(more)
    ? planTag(type, leaf)
    : {
        type,
        nullable: nullable || undefined,
        list: list || undefined,
        ...more,
      };
}

export function planShape(shape: Shape | Leaf): PlanShape {
  switch (shape.kind) {
    case "scalar":
      return planLeaf(shape);
    case "object": {
      const { kind: _, fields, ...facts } = shape;
      // `nullable: false` is kept: it refuses the null an unsaid one answers.
      return { ...facts, fields: mapValues(fields, planShape) };
    }
    case "collection":
      return {
        row: planShape(shape.row),
        reversed: shape.reversed === false ? undefined : shape.reversed,
      };
    case "variants":
      return {
        relation: shape.relation,
        many: shape.many || undefined,
        arms: mapValues<Shape, PlanShape>(shape.arms, planShape),
      };
    default: {
      const { relation, recurrence, row, identity, many, optional } = shape;
      return {
        relation,
        many: many || undefined,
        optional: optional || undefined,
        recurrence,
        row: planShape(row),
        identity: identity.map(planLeaf),
      };
    }
  }
}

/**
 * Every name of `scopes`, and of what each allows the ones that decide a choice
 * of `plan`: a scope no test finds changes nothing where it stands.
 */
export function planScopes(
  scopes: NonNullable<PlanState["scopes"]>,
  { slots, choices }: PlanState
): PlanScopes {
  const allowed = slots.findIndex(
    ({ path }) => path?.join(".") === "scopes.allowed"
  );
  const tests = choices.flatMap((choice) =>
    choice[0] === "c" && choice[1] === allowed ? [choice[2]] : []
  );
  const implies = Object.entries(scopes).flatMap(([scope, list]) => {
    const found = list.filter(
      (implied) =>
        implied !== scope &&
        tests.some((test) => holdsCondition([implied], test))
    );
    return found.length > 0 ? [[scope, found] as const] : [];
  });
  const known = Object.keys(scopes);
  return implies.length > 0 ? [known, Object.fromEntries(implies)] : [known];
}
