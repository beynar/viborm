import { s } from "@schema";
import { createSchemaRegistry } from "@validation";
import { validateSchema } from "@validation/primitives/helpers";
import {
  type AdmittedFilters,
  admitConditionNode,
  admittingDomainPredicate,
  type DomainMarkers,
  valueNodeOr,
} from "@validation/primitives/parameter";
import { ok } from "@validation/primitives/result";
import v from "@validation/primitives/v";
import { describe, expect, it } from "vitest";

/**
 * The nodes a domain predicate's admission answers (Permissions plan K1(a)): while
 * one is admitted, each value position of the `where` schemas and each
 * `where`'s `$if` ask the admission what they stand for, so the schemas alone
 * decide which place is a value; the nodes are kept as they are, by
 * identity, then and later. Admitting one also lifts a caller's nesting bound
 * and asks every recursion for a written depth. Outside an admission a
 * marker is validated as what it is.
 */
describe("domain predicate nodes in the where schemas", () => {
  const node = s.model({
    id: s.string().id(),
    rank: s.int(),
    tags: s.string().array(),
    parentId: s.string().nullable(),
    parent: s
      .toOne(() => node)
      .fields("parentId")
      .references("id")
      .name("tree"),
    children: s.toMany(() => node).name("tree"),
  });
  const where = createSchemaRegistry({ node }).getModelSchemas(node).core.where;
  const parse = (value: unknown) =>
    validateSchema(where, value) as { value?: unknown; issues?: unknown[] } & {
      issues?: { message: string }[];
    };

  /** `{ control: "actor" }` is a call value; `$if: "ok"` a condition. */
  const actor = { node: "actor" };
  const condition = { node: "condition" };
  const markers: DomainMarkers = {
    value: (value) =>
      typeof value === "object" &&
      value !== null &&
      (value as { control?: unknown }).control === "actor"
        ? actor
        : undefined,
    // A filter word (`{ $if: … }` here) stands in a `where`'s place: alone,
    // or with the filter written with it (`{ $if: "ranked" }`).
    filter: (value) => {
      if (!("$if" in value)) return undefined;
      const spec = (value as { $if?: unknown }).$if;
      if (spec === "ok") return { nodes: [condition] };
      if (spec === "ranked") return { nodes: [condition], where: { rank: 1 } };
      return { message: "refused", path: ["$if"] };
    },
  };
  const admit = (value: unknown) =>
    admittingDomainPredicate(markers, () => parse(value));

  it("turns a marker into its node at every value position only while a domain predicate is admitted, and keeps the node by identity after", () => {
    /** Whether `value` holds `node` itself somewhere inside it. */
    const holds = (held: unknown): boolean =>
      held === actor ||
      (typeof held === "object" &&
        held !== null &&
        Object.values(held).some(holds));
    for (const filter of [
      { id: { control: "actor" } },
      { id: { contains: { control: "actor" } } },
      { rank: { in: { control: "actor" } } },
      { tags: { has: { control: "actor" } } },
      { tags: { equals: { control: "actor" } } },
      { parent: { is: { id: { control: "actor" } } } },
    ]) {
      const result = admit(filter);
      expect(result.issues, JSON.stringify(filter)).toBeUndefined();
      expect(holds(result.value), JSON.stringify(filter)).toBe(true);
      // Admitted, the predicate admits again, and parses, as itself.
      expect(parse(result.value).value, JSON.stringify(filter)).toEqual(
        result.value
      );
    }
    expect(parse({ rank: { in: { control: "actor" } } }).issues).toBeDefined();
    const wrapped = valueNodeOr(v.optional(v.string()));
    expect(
      (wrapped as unknown as { acceptsUndefined: boolean }).acceptsUndefined
    ).toBe(true);
  });

  it("reads a filter word where a where stands, alone or as the filter written with it, only while a domain predicate is admitted", () => {
    expect(admit({ OR: [{ $if: "ok" }] }).value).toEqual({ OR: [condition] });
    expect(
      (admit({ OR: [{ $if: "ok" }] }).value as { OR: unknown[] }).OR[0]
    ).toBe(condition);
    expect(admit({ OR: [{ $if: "ranked" }] }).value).toEqual({
      OR: [{ rank: { equals: 1 } }],
    });
    expect(parse({ OR: [condition] }).value).toEqual({ OR: [condition] });
    expect(admit({ OR: [{ $if: "no" }] }).issues).toEqual([
      { message: "refused", path: ["OR", 0, "$if"] },
    ]);
    expect(parse({ $if: "ok" }).issues).toBeDefined();
  });

  it("asks a recursion for a written depth only while a domain predicate is admitted, and lifts the caller's nesting bound there", () => {
    for (const recurse of [true, {}]) {
      const filter = { parent: { recurse, self: true, some: { rank: 1 } } };
      expect(parse(filter).issues).toBeUndefined();
      expect(admit(filter).issues?.[0]?.message).toBe(
        "Row recurse requires depth (false or number)"
      );
    }
    expect(
      admit({
        parent: { recurse: { depth: false }, self: true, some: { rank: 1 } },
      }).issues
    ).toBeUndefined();
    let deep: unknown = { rank: 1 };
    for (let depth = 0; depth < 20; depth++) deep = { AND: deep };
    expect(parse(deep).issues?.[0]?.message).toContain(
      "Filter nesting exceeds 16 levels"
    );
    expect(admit(deep).issues).toBeUndefined();
    // The bound and the depth rule are back once admission returns.
    expect(parse(deep).issues).toBeDefined();
    expect(
      parse({ parent: { recurse: true, self: true, some: { rank: 1 } } }).issues
    ).toBeUndefined();
  });

  it("parses a filter shared within one admission once and shares its admitted value, never a refusal", () => {
    let asked = 0;
    const counting: DomainMarkers = {
      ...markers,
      value: (value) => {
        const held = markers.value(value);
        if (held !== undefined) asked++;
        return held;
      },
    };
    const shared = { rank: { gt: { control: "actor" } } };
    const filters: AdmittedFilters = new WeakMap();
    const once = (value: unknown) =>
      admittingDomainPredicate(counting, () => parse(value), filters);
    const result = once({ OR: [shared, { parent: { is: shared } }] }).value as {
      OR: [unknown, { parent: { is: unknown } }];
    };
    expect(asked).toBe(1);
    expect(result.OR[1].parent.is).toBe(result.OR[0]);
    // The same admission's later predicate reuses it; another starts afresh.
    expect(once(shared).value).toBe(result.OR[0]);
    expect(asked).toBe(1);
    const fresh = admittingDomainPredicate(counting, () => parse(shared));
    expect(fresh.value).toEqual(result.OR[0]);
    expect(fresh.value).not.toBe(result.OR[0]);
    expect(asked).toBe(2);

    const refused = { $if: "no" };
    const filter = { OR: [{ rank: 1 }, { parent: { is: refused } }] };
    expect(once(filter).issues).toEqual(admit(filter).issues);
    expect(once({ AND: [refused] }).issues).toEqual(
      admit({ AND: [refused] }).issues
    );
  });

  it("shares the condition registry and seen cache between admitConditionNode and core.where", () => {
    const shared = { $if: "ok" };
    const seen: AdmittedFilters = new WeakMap();
    const viaHelper = admittingDomainPredicate(
      markers,
      () => admitConditionNode(node, shared, (v) => ok(v)),
      seen
    );
    expect(viaHelper.issues).toBeUndefined();
    if (!viaHelper.issues) expect(viaHelper.value).toBe(condition);
    // `core.where` reuses the exact cached condition node and keeps it by identity after.
    const viaWhere = admittingDomainPredicate(
      markers,
      () => parse({ OR: [shared] }),
      seen
    );
    expect((viaWhere.value as { OR: unknown[] }).OR[0]).toBe(condition);
    expect((parse({ OR: [condition] }).value as { OR: unknown[] }).OR[0]).toBe(
      condition
    );
  });
});
