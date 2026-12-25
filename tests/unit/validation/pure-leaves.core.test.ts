/**
 * The leaves an executor without a schema carries: what they refuse, they
 * refuse with no error class of the library's, or through their caller.
 */
import { VibORMError } from "@errors";
import { canonicalGeoPoint } from "@validation/primitives/geo-point-core";
import { randomBytes, ulidBytes } from "@validation/primitives/id-formats-core";
import { afterEach, describe, expect, test, vi } from "vitest";

describe("canonicalGeoPoint", () => {
  const judged = (value: unknown, all: boolean) => {
    const problems: [message: string, key?: string][] = [];
    const point = canonicalGeoPoint(value, (message, key) => {
      problems.push(key === undefined ? [message] : [message, key]);
      return all;
    });
    return { point, problems };
  };

  test("answers a fresh canonical point", () => {
    const given = { longitude: -180, latitude: -0 };
    const { point, problems } = judged(given, false);
    expect(point).toEqual({ longitude: 180, latitude: 0 });
    expect(point).not.toBe(given);
    expect(problems).toEqual([]);
  });

  test("stops at the first problem, or states every one when asked", () => {
    const wrong = { altitude: 3, longitude: 181 };
    expect(judged(wrong, false)).toEqual({
      point: undefined,
      problems: [["Unknown key: altitude", "altitude"]],
    });
    expect(judged(wrong, true)).toEqual({
      point: undefined,
      problems: [
        ["Unknown key: altitude", "altitude"],
        ["Longitude must be between -180 and 180", "longitude"],
        ["Missing required field: latitude", "latitude"],
      ],
    });
    expect(judged([1, 2], true).problems).toEqual([["Expected object"]]);
  });

  test("takes no inherited name of Object.prototype for a coordinate", () => {
    expect(
      judged({ longitude: 1, latitude: 2, toString: 3 }, false).problems
    ).toEqual([["Unknown key: toString", "toString"]]);
  });
});

describe("identifier formats without the schema language", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  test("refuse with a plain error", () => {
    const refusal = (act: () => unknown): unknown => {
      try {
        return act();
      } catch (error) {
        return error;
      }
    };
    const early = refusal(() => ulidBytes(-1, new Uint8Array(10)));
    expect(early).toBeInstanceOf(Error);
    expect(early).not.toBeInstanceOf(VibORMError);

    vi.stubGlobal("crypto", undefined);
    const dry = refusal(() => randomBytes(4, "ulid"));
    expect(dry).toBeInstanceOf(Error);
    expect(dry).not.toBeInstanceOf(VibORMError);
  });

  test("refuse in their caller's words when it gives them", () => {
    const refuse = vi.fn((builder: string, path: string): never => {
      throw new TypeError(`${builder} ${path}`);
    });
    expect(() => ulidBytes(-1, new Uint8Array(10), refuse)).toThrow(TypeError);
    expect(refuse).toHaveBeenCalledOnce();
  });
});
