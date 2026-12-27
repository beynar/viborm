/**
 * `guards()` apart from a database: which `where` matches every row, and
 * which configuration is refused when the extension is made.
 */

import { ClientInitializationError } from "@errors";
import { s } from "@schema";
import { guards } from "@src/guards";
import { isUnconditionedWhere } from "@src/guards/where";
import { Decimal } from "@src/index";
import { describe, expect, test } from "vitest";

const user = s.model({
  id: s.string().id(),
  name: s.string(),
  meta: s.json().nullable(),
  tags: s.string().array(),
  optTags: s.string().array().nullable(),
  posts: s.toMany(() => post),
});
const post = s.model({
  id: s.string().id(),
  title: s.string(),
  authorId: s.string(),
  author: s
    .toOne(() => user)
    .fields("authorId")
    .references("id"),
  parentId: s.string().nullable(),
  parent: s
    .toOne(() => post)
    .fields("parentId")
    .references("id"),
  children: s.toMany(() => post),
});
const board = s.model({
  id: s.string().id(),
  cover: s.toOne({ post: () => post, user: () => user }).optional(),
  items: s.toMany({ post: () => post, user: () => user }),
  pinned: s.toMany({ post: () => post }),
});
const namedCombinator = s.model({
  id: s.string().id(),
  NOT: s.string().nullable(),
});
const schema = { user, post, board, namedCombinator };

const itself: Record<string, unknown> = {};
itself.AND = itself;
const itselfInAList: Record<string, unknown> = { NOT: [] };
itselfInAList.AND = [itselfInAList, {}];
const itselfWithACondition: Record<string, unknown> = {};
itselfWithACondition.AND = [itselfWithACondition];
itselfWithACondition.id = 1;
const cyclicNot: Record<string, unknown> = {};
cyclicNot.not = cyclicNot;
class FilterDto {
  constructor(fields: Record<string, unknown>) {
    Object.assign(this, fields);
  }
}
const dto = (fields: Record<string, unknown>) => new FilterDto(fields);

describe("isUnconditionedWhere", () => {
  test.each<[string, unknown, typeof user | typeof post | typeof board]>([
    ["undefined", undefined, user],
    ["null", null, user],
    ["{}", {}, user],
    ["an object without a prototype", Object.create(null), user],
    ["an undefined field", { id: undefined }, user],
    ["several undefined fields", { id: undefined, name: undefined }, user],
    ["AND: []", { AND: [] }, user],
    ["NOT: []", { NOT: [] }, user],
    ["AND: {}", { AND: {} }, user],
    ["NOT: {}", { NOT: {} }, user],
    ["AND: undefined", { AND: undefined }, user],
    ["an undefined arm", { AND: [undefined, null] }, user],
    ["NOT: { OR: [] } (NOT FALSE = TRUE)", { NOT: { OR: [] } }, user],
    ["NOT: { OR: [{}] }", { NOT: { OR: [{}] } }, user],
    ["a filter of undefined operators", { id: { equals: undefined } }, user],
    ["a filter without operators", { id: {} }, user],
    ["a nested undefined filter", { NOT: { id: { gt: undefined } } }, user],
    ["every, over nothing", { posts: { every: {} } }, user],
    ["every, over undefined", { posts: { every: { id: undefined } } }, user],
    ["empty to-many relation filter", { posts: {} }, user],
    ["only recurse modifier on to-many", { posts: { recurse: true } }, user],
    [
      "recurse + every over nothing",
      { children: { recurse: true, every: {} } },
      post,
    ],
    [
      "recurse + self + every over nothing",
      { children: { recurse: { depth: 3 }, self: true, every: {} } },
      post,
    ],
    [
      "OR mixing a real condition with every: {}",
      { OR: [{ posts: { every: {} } }, { id: "u1" }] },
      user,
    ],
    [
      "OR mixing a real condition with NOT: { OR: [] }",
      { OR: [{ id: "u1" }, { NOT: { OR: [] } }] },
      user,
    ],
    [
      "OR mixing a real condition with to-one undefined shorthand",
      { OR: [{ author: { name: undefined } }, { id: "p1" }] },
      post,
    ],
    [
      "recursive to-one every: {}",
      { parent: { recurse: true, every: {} } },
      post,
    ],
    [
      "recursive to-one every over undefined field",
      { parent: { recurse: true, every: { title: undefined } } },
      post,
    ],
    [
      "recursive to-many with self: true and some: {}",
      { children: { recurse: true, self: true, some: {} } },
      post,
    ],
    [
      "recursive to-one with self: true and some: {}",
      { parent: { recurse: true, self: true, some: {} } },
      post,
    ],
    [
      "NOT over recursive self: true none: {}",
      { NOT: { children: { recurse: true, self: true, none: {} } } },
      post,
    ],
    [
      "NOT over recursive self: true every: { OR: [] }",
      { NOT: { children: { recurse: true, self: true, every: { OR: [] } } } },
      post,
    ],
    [
      "to-many none over constant FALSE (OR: [])",
      { posts: { none: { OR: [] } } },
      user,
    ],
    [
      "NOT over to-many some over constant FALSE",
      { NOT: { posts: { some: { OR: [] } } } },
      user,
    ],
    [
      "to-one isNot over constant FALSE",
      { author: { isNot: { OR: [] } } },
      post,
    ],
    [
      "NOT over to-one is over constant FALSE",
      { NOT: { author: { is: { OR: [] } } } },
      post,
    ],
    [
      "NOT over to-one shorthand over constant FALSE",
      { NOT: { author: { OR: [] } } },
      post,
    ],
    ["scalar notIn empty list", { id: { notIn: [] } }, user],
    [
      "scalar notIn empty list with mode: insensitive",
      { name: { notIn: [], mode: "insensitive" } },
      user,
    ],
    [
      "scalar mode: insensitive with not: { in: [] }",
      { name: { mode: "insensitive", not: { in: [] } } },
      user,
    ],
    ["NOT over scalar in empty list", { NOT: { id: { in: [] } } }, user],
    [
      "NOT over array hasSome empty list",
      { NOT: { id: { hasSome: [] } } },
      user,
    ],
    ["required list hasEvery empty list", { tags: { hasEvery: [] } }, user],
    ["scalar not over in empty list", { id: { not: { in: [] } } }, user],
    ["cyclic scalar not filter", { id: cyclicNot }, user],
    ["DTO instance scalar notIn empty list", { id: dto({ notIn: [] }) }, user],
    ["DTO instance to-many every: {}", { posts: dto({ every: {} }) }, user],
    [
      "DTO instance to-one undefined shorthand",
      { author: dto({ name: undefined }) },
      post,
    ],
    [
      "$through body with notIn empty list under every",
      { posts: { every: { $through: { level: { notIn: [] } } } } },
      user,
    ],
    [
      "$through body with in empty list under none",
      { posts: { none: { $through: { level: { in: [] } } } } },
      user,
    ],
    [
      "empty DTO instance as $through body under every",
      { posts: { every: { $through: dto({}) } } },
      user,
    ],
    [
      "to-one is over undefined field",
      { author: { is: { name: undefined } } },
      post,
    ],
    ["to-one is over empty object", { author: { is: {} } }, post],
    ["to-one shorthand over undefined", { author: { name: undefined } }, post],
    ["to-one shorthand over AND: []", { author: { AND: [] } }, post],
    [
      "to-one shorthand over nested every: {}",
      { author: { posts: { every: {} } } },
      post,
    ],
    [
      "to-one explicit undefined is/isNot",
      { author: { is: undefined, isNot: undefined } },
      post,
    ],
    [
      "to-one undefined recurse/self only",
      { author: { recurse: undefined, self: undefined } },
      post,
    ],
    ["NOT over empty to-one shorthand", { NOT: { author: {} } }, post],
    ["empty polymorphic to-one filter", { cover: {} }, board],
    [
      "polymorphic to-one filter with undefined fields",
      { cover: { type: undefined, is: undefined } },
      board,
    ],
    [
      "NOT over polymorphic to-one with constant-FALSE is",
      { NOT: { cover: { type: "post", is: { OR: [] } } } },
      board,
    ],
    [
      "NOT over polymorphic to-one with vacant isNot",
      { NOT: { cover: { type: "post", isNot: { title: undefined } } } },
      board,
    ],
    [
      "NOT over polymorphic to-one with empty DTO isNot",
      { NOT: { cover: { type: "post", isNot: dto({}) } } },
      board,
    ],
    [
      "polymorphic to-many every over empty object",
      { items: { every: {} } },
      board,
    ],
    [
      "polymorphic to-many none over constant FALSE",
      { items: { none: { type: "post", is: { OR: [] } } } },
      board,
    ],
    [
      "polymorphic to-many none over vacant isNot",
      { items: { none: { type: "post", isNot: { title: undefined } } } },
      board,
    ],
    [
      "polymorphic to-many none over empty DTO isNot",
      { items: { none: { type: "post", isNot: dto({}) } } },
      board,
    ],
    [
      "NOT over polymorphic to-many some over constant FALSE",
      { NOT: { items: { some: { type: "post", is: { OR: [] } } } } },
      board,
    ],
    [
      "NOT over polymorphic to-many some over vacant isNot",
      { NOT: { items: { some: { type: "post", isNot: {} } } } },
      board,
    ],
    [
      "NOT over polymorphic to-many some over empty DTO isNot",
      { NOT: { items: { some: { type: "post", isNot: dto({}) } } } },
      board,
    ],
    [
      "single-variant polymorphic to-many every over empty is",
      { pinned: { every: { type: "post", is: {} } } },
      board,
    ],
    [
      "single-variant polymorphic to-many every over empty DTO is",
      { pinned: { every: { type: "post", is: dto({}) } } },
      board,
    ],
    [
      "single-variant polymorphic to-many every over constant-FALSE isNot",
      { pinned: { every: { type: "post", isNot: { OR: [] } } } },
      board,
    ],
    ["a where that contains itself", itself, user],
    ["a where that contains itself in a list", itselfInAList, user],
  ])("%s matches every row", (_, where, model) => {
    expect(isUnconditionedWhere(where, model, schema)).toBe(true);
  });

  test.each<
    [
      string,
      unknown,
      typeof user | typeof post | typeof board | typeof namedCombinator,
    ]
  >([
    ["a value", { name: "active" }, user],
    ["null", { id: null }, user],
    ["false", { name: false }, user],
    ["zero", { name: 0 }, user],
    ["an empty string", { name: "" }, user],
    ["equals: null", { meta: { equals: null } }, user],
    ["JSON equals: {}", { meta: { equals: {} } }, user],
    ["JSON not: {}", { meta: { not: {} } }, user],
    ["an empty in", { id: { in: [] } }, user],
    ["nullable list hasEvery empty list", { optTags: { hasEvery: [] } }, user],
    [
      "NOT over required list hasEvery empty list",
      { NOT: { tags: { hasEvery: [] } } },
      user,
    ],
    [
      "required list not over hasEvery empty list",
      { tags: { not: { hasEvery: [] } } },
      user,
    ],
    ["scalar not over notIn empty list", { id: { not: { notIn: [] } } }, user],
    [
      "scalar notIn empty list beside real condition",
      { id: { notIn: [], gt: "a" } },
      user,
    ],
    [
      "recursive to-many self: true with conditioned some",
      { children: { recurse: true, self: true, some: { title: "x" } } },
      post,
    ],
    [
      "recursive to-many self: true with conditioned none",
      { children: { recurse: true, self: true, none: { title: "x" } } },
      post,
    ],
    [
      "recursive to-many self: true with conditioned every",
      { children: { recurse: true, self: true, every: { title: "x" } } },
      post,
    ],
    ["to-many unknown operator key", { posts: { bogus: 1 } }, user],
    [
      "polymorphic to-many some with variant condition",
      { items: { some: { type: "post", is: { title: "x" } } } },
      board,
    ],
    [
      "polymorphic to-many none with variant condition",
      { items: { none: { type: "post", is: { title: "x" } } } },
      board,
    ],
    [
      "polymorphic to-many with undefined quantifier and non-plain is",
      { items: { some: undefined, none: { type: "post", is: 5 } } },
      board,
    ],
    [
      "polymorphic to-many with conditioned isNot and non-filter isNot",
      {
        items: {
          some: { type: "post", isNot: { title: "x" } },
          none: { type: "post", isNot: 5 },
        },
      },
      board,
    ],
    [
      "polymorphic to-many some with undefined is",
      { items: { some: { type: "post" } } },
      board,
    ],
    ["polymorphic to-many unknown key", { items: { bogus: 1 } }, board],
    ["OR: [] (vacuously false, matches 0 rows)", { OR: [] }, user],
    ["OR: [{}] (vacuously false, matches 0 rows)", { OR: [{}] }, user],
    ["AND with OR: []", { AND: [{}, { OR: [{ id: undefined }] }] }, user],
    [
      "NOT: { posts: { every: {} } } (FALSE)",
      { NOT: { posts: { every: {} } } },
      user,
    ],
    ["one operator of two", { id: { gt: undefined, lt: "z" } }, user],
    ["a Date", { name: new Date(0) }, user],
    ["a Decimal", { name: new Decimal("1.5") }, user],
    ["bytes", { name: new Uint8Array() }, user],
    ["non-empty bytes", { name: new Uint8Array([1, 2, 3]) }, user],
    ["a list", { name: [] }, user],
    ["one arm of AND", { AND: [{ name: "a" }] }, user],
    ["a condition followed by an empty arm", { AND: [{ id: "1" }, {}] }, user],
    [
      "one arm among empty ones",
      { AND: [{}, { OR: [{}, { id: "1" }] }] },
      user,
    ],
    ["NOT over a condition", { NOT: { id: "1" } }, user],
    ["a condition beside an empty combinator", { AND: [], id: "1" }, user],
    ["some, over nothing", { posts: { some: {} } }, user],
    ["none, over nothing", { posts: { none: {} } }, user],
    ["is: null", { author: { is: null } }, post],
    ["isNot: null", { author: { isNot: null } }, post],
    [
      "to-one isNot with real condition",
      { author: { isNot: { name: "Ada" } } },
      post,
    ],
    ["to-one null", { author: null }, post],
    [
      "to-one is with real condition",
      { author: { is: { name: "Ada" } } },
      post,
    ],
    ["to-one shorthand with condition", { author: { name: "Ada" } }, post],
    ["to-one non-plain value", { author: new Date(0) }, post],
    ["to-one non-record is", { author: { is: 5 } }, post],
    [
      "to-one extra key beside undefined is",
      { author: { is: undefined, extra: 1 } },
      post,
    ],
    ["to-many non-record value", { posts: 5 }, user],
    ["every, over a condition", { posts: { every: { id: "1" } } }, user],
    ["model field literally named NOT", { NOT: null }, namedCombinator],
    ["non-record clause inside AND", { AND: [5] }, user],
    [
      "polymorphic to-one with type discriminator",
      { cover: { type: "post", is: {} } },
      board,
    ],
    ["polymorphic to-one is: null", { cover: { is: null } }, board],
    ["polymorphic to-one isNot: null", { cover: { isNot: null } }, board],
    ["polymorphic to-one unknown defined key", { cover: { extra: 1 } }, board],
    [
      "polymorphic to-many every naming a variant",
      { items: { every: { type: "post", is: {} } } },
      board,
    ],
    [
      "a where that contains itself, and a condition",
      itselfWithACondition,
      user,
    ],
    ["what is no object", true, user],
  ])("%s is a condition or zero-row filter", (_, where, model) => {
    expect(isUnconditionedWhere(where, model, schema)).toBe(false);
  });

  test("handles undefined model fallback cleanly", () => {
    expect(isUnconditionedWhere({ AND: [] }, undefined, schema)).toBe(true);
    expect(isUnconditionedWhere({ id: "1" }, undefined, schema)).toBe(false);
  });

  test("one object used in two places is read in both", () => {
    const nothing = {};
    const something = { id: "1" };
    expect(
      isUnconditionedWhere({ AND: [nothing, nothing] }, user, schema)
    ).toBe(true);
    expect(
      isUnconditionedWhere(
        { AND: nothing, OR: [nothing, something] },
        user,
        schema
      )
    ).toBe(false);
  });
});

describe("guards() refuses a wrong configuration when it is made", () => {
  test.each<[string, unknown, string]>([
    ["nothing", undefined, "takes an object"],
    ["null", null, "takes an object"],
    ["a list", [], "takes an object"],
    ["no guard", {}, "turn on one of requireTake, maxTake, requireWhere"],
    [
      "every guard off",
      { requireTake: false, requireWhere: false, maxTake: undefined },
      "turn on one of",
    ],
    ["an unknown guard", { maxtake: 5 }, 'unknown guard "maxtake"'],
    [
      "a symbol key",
      { [Symbol("extra")]: true, requireTake: true },
      "unknown guard",
    ],
    ["requireTake: 1", { requireTake: 1 }, "requireTake must be a boolean"],
    [
      "requireWhere: 'yes'",
      { requireWhere: "yes" },
      "requireWhere must be a boolean",
    ],
    ["maxTake: 0", { maxTake: 0 }, "maxTake must be a positive integer"],
    ["maxTake: -5", { maxTake: -5 }, "maxTake must be a positive integer"],
    ["maxTake: 1.5", { maxTake: 1.5 }, "maxTake must be a positive integer"],
    ["maxTake: '5'", { maxTake: "5" }, "maxTake must be a positive integer"],
    [
      "maxTake: Infinity",
      { maxTake: Number.POSITIVE_INFINITY },
      "maxTake must be a positive integer",
    ],
    [
      "maxTake: NaN",
      { maxTake: Number.NaN },
      "maxTake must be a positive integer",
    ],
    [
      "an unsafe maxTake",
      { maxTake: 2 ** 53 },
      "maxTake must be a positive integer",
    ],
  ])("%s", (_, config, message) => {
    const make = () => Reflect.apply(guards, undefined, [config]);
    expect(make).toThrow(ClientInitializationError);
    expect(make).toThrow(message);
  });

  test("one guard is enough, and the others may be off or left out", () => {
    for (const config of [
      { requireTake: true },
      { maxTake: 1 },
      { requireWhere: true },
      { requireTake: false, maxTake: 5, requireWhere: undefined },
    ])
      expect(guards(config).name).toBe("viborm.guards");
  });
});
