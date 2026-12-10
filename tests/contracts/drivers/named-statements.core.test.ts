import {
  isStaleStatement,
  NamedStatements,
  namedStatements,
  REPLACED_TYPE,
  routineOf,
} from "@drivers/shared/named-statements";
import { ClientInitializationError } from "@errors";
import { describe, expect, it, vi } from "vitest";

const STMT_NAME_RE = /^v[0-9a-z]+$/;

describe("NamedStatements driver registry contracts", () => {
  it("parses and validates namedStatements options", () => {
    expect(namedStatements("pg", undefined)).toBeUndefined();
    expect(namedStatements("pg", false)).toBeUndefined();
    expect(namedStatements("pg", true)).toBeInstanceOf(NamedStatements);
    expect(namedStatements("pg", "explicit")).toBeInstanceOf(NamedStatements);
    expect(namedStatements("pg", { max: 5, auto: false })).toBeInstanceOf(
      NamedStatements
    );

    for (const bad of [
      "bad",
      { max: 0 },
      { max: 1.5 },
      { max: 2, auto: "yes" },
    ]) {
      expect(() => namedStatements("pg", bad as unknown as boolean)).toThrow(
        ClientInitializationError
      );
    }
  });

  it("assigns, reuses, retires, drops, and bounds named statements", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const reg = new NamedStatements("pg", { max: 2, auto: true });
      // Explicitly false never names
      expect(reg.name("SELECT 1", false)).toBeUndefined();
      // Auto mode names on second sighting
      expect(reg.name("SELECT 1", undefined)).toBeUndefined();
      const first = reg.name("SELECT 1", undefined);
      expect(first).toMatch(STMT_NAME_RE);
      expect(reg.name("SELECT 1", undefined)).toBe(first);

      // Explicit true names immediately
      const second = reg.name("SELECT 2", true);
      expect(second).toMatch(STMT_NAME_RE);

      // Bound reached: unnamed, warns once per text
      expect(reg.name("SELECT 3", undefined)).toBeUndefined();
      expect(reg.name("SELECT 3", true)).toBeUndefined();
      expect(reg.name("SELECT 3", true)).toBeUndefined();
      expect(warn).toHaveBeenCalledTimes(1);

      // Retire at capacity deletes the old name without minting a new one
      reg.retire("SELECT 1");
      expect(reg.name("SELECT 1", true)).toBeUndefined();

      // Retire under capacity mints a new suffixed name; drop prevents re-naming
      const reg2 = new NamedStatements("postgres", { max: 4, auto: false });
      expect(reg2.name("SELECT 10", undefined)).toBeUndefined();
      const n1 = reg2.name("SELECT 10", true)!;
      reg2.retire("SELECT 10");
      const n2 = reg2.name("SELECT 10", true)!;
      expect(n2).not.toBe(n1);
      reg2.drop("SELECT 10");
      expect(reg2.name("SELECT 10", true)).toBeUndefined();

      // Seen set rolls over past SEEN_MAX (256)
      const reg3 = new NamedStatements("pg", { max: 10, auto: true });
      for (let i = 0; i < 260; i++) {
        expect(reg3.name(`SELECT ${i}`, undefined)).toBeUndefined();
      }
    } finally {
      warn.mockRestore();
    }
  });

  it("classifies stale prepared statement server routines", () => {
    expect(routineOf(null)).toBeUndefined();
    expect(routineOf("str")).toBeUndefined();
    expect(routineOf({})).toBeUndefined();
    expect(routineOf({ routine: "FetchPreparedStatement" })).toBe(
      "FetchPreparedStatement"
    );

    expect(isStaleStatement({ routine: "FetchPreparedStatement" })).toBe(true);
    expect(isStaleStatement({ routine: "RevalidateCachedQuery" })).toBe(true);
    expect(isStaleStatement({ routine: REPLACED_TYPE })).toBe(true);
    expect(isStaleStatement({ routine: "OtherRoutine" })).toBe(false);
    expect(isStaleStatement({ routine: 123 })).toBe(false);
  });
});
