/**
 * `guards()` apart from a database: which `where` states no condition, and
 * which configuration is refused when the extension is made.
 */

import { ClientInitializationError } from "@errors";
import { guards } from "@src/guards";
import { isEmptyWhere } from "@src/guards/where";
import { Decimal } from "@src/index";
import { describe, expect, test } from "vitest";

const itself: Record<string, unknown> = {};
itself.AND = itself;
const itselfInAList: Record<string, unknown> = { NOT: [] };
itselfInAList.OR = [itselfInAList, {}];
const itselfWithACondition: Record<string, unknown> = {};
itselfWithACondition.AND = [itselfWithACondition];
itselfWithACondition.id = 1;

describe("isEmptyWhere", () => {
  test.each<[string, unknown]>([
    ["undefined", undefined],
    ["null", null],
    ["{}", {}],
    ["an object without a prototype", Object.create(null)],
    ["an undefined field", { id: undefined }],
    ["several undefined fields", { id: undefined, name: undefined }],
    ["AND: []", { AND: [] }],
    ["OR: []", { OR: [] }],
    ["NOT: []", { NOT: [] }],
    ["AND: {}", { AND: {} }],
    ["OR: {}", { OR: {} }],
    ["NOT: {}", { NOT: {} }],
    ["AND: undefined", { AND: undefined }],
    ["an undefined arm", { AND: [undefined, null] }],
    ["every combinator, empty", { AND: [], OR: [{}], NOT: { AND: {} } }],
    ["nested arms", { AND: [{}, { OR: [{ id: undefined }] }] }],
    ["a filter of undefined operators", { id: { equals: undefined } }],
    ["a filter without operators", { id: {} }],
    ["a nested undefined filter", { NOT: { id: { gt: undefined } } }],
    ["every, over nothing", { posts: { every: {} } }],
    ["every, over undefined", { posts: { every: { id: undefined } } }],
    ["a where that contains itself", itself],
    ["a where that contains itself in a list", itselfInAList],
  ])("%s states no condition", (_, where) => {
    expect(isEmptyWhere(where)).toBe(true);
  });

  test.each<[string, unknown]>([
    ["a value", { status: "active" }],
    ["null", { id: null }],
    ["false", { active: false }],
    ["zero", { views: 0 }],
    ["an empty string", { name: "" }],
    ["equals: null", { deletedAt: { equals: null } }],
    ["an empty in", { id: { in: [] } }],
    ["one operator of two", { id: { gt: undefined, lt: 3 } }],
    ["a Date", { createdAt: new Date(0) }],
    ["a Decimal", { price: new Decimal("1.5") }],
    ["bytes", { payload: new Uint8Array() }],
    ["a list", { tags: [] }],
    ["one arm of AND", { AND: [{ active: true }] }],
    ["one arm among empty ones", { AND: [{}, { OR: [{}, { id: 1 }] }] }],
    ["NOT over a condition", { NOT: { id: 1 } }],
    ["a condition beside an empty combinator", { AND: [], id: 1 }],
    ["some, over nothing", { posts: { some: {} } }],
    ["none, over nothing", { posts: { none: {} } }],
    ["is: null", { author: { is: null } }],
    ["every, over a condition", { posts: { every: { id: 1 } } }],
    ["a where that contains itself, and a condition", itselfWithACondition],
    ["what is no object", true],
  ])("%s is a condition", (_, where) => {
    expect(isEmptyWhere(where)).toBe(false);
  });

  test("one object used in two places is read in both", () => {
    const nothing = {};
    const something = { id: 1 };
    expect(isEmptyWhere({ AND: [nothing, nothing] })).toBe(true);
    expect(isEmptyWhere({ AND: nothing, OR: [nothing, something] })).toBe(
      false
    );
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
