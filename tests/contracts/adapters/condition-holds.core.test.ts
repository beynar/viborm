import {
  type ConditionTest,
  holdsCondition,
} from "@adapters/shared/condition-holds";
import { expect, test } from "vitest";

const NONE = undefined;
test.each<[ConditionTest, holds: unknown[], fails: unknown[]]>([
  [{ exists: true }, ["", 0, false, []], [NONE]],
  [{ exists: false }, [NONE], ["", 0]],
  [{ equals: "a" }, ["a"], ["b", ["a"], NONE]],
  [{ in: ["a", 1] }, ["a", 1], ["b", "1", NONE]],
  [{ has: "a" }, [["b", "a"]], [["b"], [], "a", NONE]],
  [{ hasSome: ["a", "b"] }, [["c", "b"]], [["c"], [], "a", NONE]],
])("%j", (condition, holds, fails) => {
  for (const value of holds)
    expect(holdsCondition(value, condition)).toBe(true);
  for (const value of fails)
    expect(holdsCondition(value, condition)).toBe(false);
});
