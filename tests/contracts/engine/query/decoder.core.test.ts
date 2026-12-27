/**
 * The decoder as an executor without a schema reaches it: a shape that crossed
 * JSON, a dialect's profile, and no driver. And what the engine makes of the
 * errors it raises, which are no library error of their own.
 */

import { readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { QueryEngineError, UnsupportedOperationError } from "@errors";
import {
  compileReader,
  type DecodeProfile,
  InvalidRelationResult,
  type Leaf,
  RecursiveOutputOverBudget,
  type Shape,
  transportReader,
} from "@query-engine/raptor3/shared/decoder";
import { gatedDocument } from "@query-engine/raptor3/shared/gated-decoder";
import { SqlOperationContext } from "@query-engine/raptor3/shared/sql-operation-context";
import ts from "typescript";
import { describe, expect, test } from "vitest";

const leaf = (type: string, more: Partial<Leaf> = {}): Leaf => ({
  kind: "scalar",
  type,
  nullable: false,
  ...more,
});
const money = { precision: 10, scale: 2 };
/** Reads one top-level value of `shape` as it is once it crossed JSON. */
const read = (
  shape: Shape | Leaf,
  value: unknown,
  profile: DecodeProfile = {}
) =>
  compileReader(JSON.parse(JSON.stringify(shape)), {
    profile,
    fieldReader: transportReader(profile),
  })(value);

describe("a serialized shape", () => {
  test("reads a row and its carried documents without a schema", () => {
    const shape: Shape = {
      kind: "object",
      fields: {
        id: leaf("bigint"),
        role: leaf("enum", { enumValues: ["ADMIN", "USER"] }),
        posts: {
          kind: "collection",
          reversed: true,
          row: {
            kind: "object",
            fields: { n: leaf("int"), t: leaf("string") },
          },
        },
      },
    };
    const row = { id: "7", role: "USER" };
    const decoded = {
      id: 7n,
      role: "USER",
      posts: [
        { n: 2, t: "b" },
        { n: 1, t: "a" },
      ],
    };
    expect(
      read(shape, { ...row, posts: '[[1,"a"],[2,"b"]]' }, { arrayDocs: true })
    ).toEqual(decoded);
    expect(
      read(shape, {
        ...row,
        posts: [
          { n: 1, t: "a" },
          { n: 2, t: "b" },
        ],
      })
    ).toEqual(decoded);
    expect(() => read(shape, { ...row, role: "ROOT", posts: [] })).toThrow(
      "Invalid provider enum"
    );
  });

  test("reads each value by the profile's spelling of it", () => {
    const price = leaf("decimal", { decimal: money });
    const prices = leaf("decimal", { decimal: money, list: true });
    expect(String(read(price, "120"))).toBe("120");
    expect(String(read(price, "120", { dec: "coefficient" }))).toBe("1.2");
    expect(String(read(prices, ["120"]))).toBe("120");
    expect(String(read(prices, '["120"]', { decList: "coefficient" }))).toBe(
      "1.2"
    );
    const roles = leaf("enum", { list: true, enumValues: ["A"] });
    expect(read(roles, "{A}", { arrayText: true })).toEqual(["A"]);
    expect(() => read(roles, "{A}")).toThrow();
  });

  test("undoes what no driver parser undid, at the top level alone", () => {
    const sqlite = { jsonAsText: true };
    expect(read(leaf("json"), '{"a":1}', sqlite)).toEqual({ a: 1 });
    expect(read(leaf("json"), "null", sqlite)).toBeNull();
    expect(read(leaf("json"), '{"a":1}')).toBe('{"a":1}');
    expect(() => read(leaf("json"), "{", sqlite)).toThrow(
      "Invalid provider json"
    );
    const mysql = { stringBool: true };
    expect(read(leaf("boolean"), "1", mysql)).toBe(true);
    expect(read(leaf("boolean"), "0", mysql)).toBe(false);
    expect(() => read(leaf("boolean"), "1")).toThrow(
      "Invalid provider boolean"
    );
    const carried: Shape = { kind: "object", fields: { doc: leaf("json") } };
    expect(
      read({ kind: "collection", row: carried }, [{ doc: "{" }], sqlite)
    ).toEqual([{ doc: "{" }]);
  });

  test("joins a sum the statement carried in two parts", () => {
    const sum = (type: string, splitSum: Leaf["splitSum"]) =>
      leaf(type, { nullable: true, widened: true, splitSum });
    expect(read(sum("bigint", "integer"), ["2147483648", "1"])).toBe(
      2n ** 63n + 1n
    );
    expect(read(sum("number", "number"), [1, 2])).toBe(2 ** 64 + 2);
    expect(read(sum("bigint", "integer"), [null, null])).toBeNull();
  });

  test("gates members with the reader its runtime is given", () => {
    const shape: Shape = {
      kind: "object",
      fields: { id: leaf("int"), salary: leaf("int") },
      gated: { salary: { gate: "g", refused: "select.salary" } },
      gates: ["g"],
    };
    const row = compileReader(shape, {
      profile: {},
      gatedDocument: (...document) =>
        gatedDocument(
          (path) => {
            throw new RangeError(path);
          },
          ...document
        ),
    });
    expect(row({ id: 1, salary: 9, g: true })).toEqual({ id: 1, salary: 9 });
    expect(() => row({ id: 1, salary: null, g: false })).toThrow(
      new RangeError("select.salary")
    );
  });
});

describe("a value its driver made", () => {
  const dateOf = compileReader(leaf("date"), { profile: {} });
  test("a date is one reading of its instant", () => {
    const midnight = Date.UTC(2024, 0, 2);
    /** A `Date` that says another instant each time it is asked. */
    class Moving extends Date {
      asked = 0;
      override getTime(): number {
        return midnight + 1000 * this.asked++;
      }
    }
    const moving = new Moving(midnight);
    const day = dateOf(moving) as Date;
    expect(moving.asked).toBe(1);
    expect(day.getTime()).toBe(midnight);
    expect(() => dateOf(new Date(midnight + 1))).toThrow("date");
    expect(() => dateOf(new Date(Number.NaN))).toThrow("date");
  });
  test("a list has every member it counts", () => {
    const list = compileReader(leaf("string", { list: true }), { profile: {} });
    expect(list(["a", "b"])).toEqual(["a", "b"]);
    const sparse = expect.objectContaining({ reason: "sparse array" });
    expect(() => list(new Array(2))).toThrow(sparse);
    // biome-ignore lint/suspicious/noSparseArray: what is refused.
    expect(() => list(["a", , "b"])).toThrow(sparse);
  });
});

describe("the engine's words for what the decoder refuses", () => {
  const failure = (error: unknown) =>
    SqlOperationContext.prototype.failure.call(
      { operation: "findMany", modelName: "node" } as SqlOperationContext,
      error
    );

  test("a cycle, an output over its budget, and a slot without its record", () => {
    const cycle = failure(
      new InvalidRelationResult("Recursive 'children' has a cycle.", "children")
    );
    expect(cycle).toBeInstanceOf(UnsupportedOperationError);
    expect(cycle).toMatchObject({
      code: "V8003",
      message: "Recursive 'children' has a cycle.",
      meta: { relation: "children", feature: "cyclic recursive traversal" },
    });

    const budget = failure(new RecursiveOutputOverBudget("children", 5));
    expect(budget).toBeInstanceOf(UnsupportedOperationError);
    expect(budget).toMatchObject({
      message: "'findMany' exceeded maxOccurrences (5) on 'children'.",
      meta: {
        model: "node",
        operation: "findMany",
        relation: "children",
        feature: "recursive output budget",
      },
    });

    const message = "Polymorphic 'subject' missing 'post' record.";
    const slot = failure(new InvalidRelationResult(message));
    expect(slot).toBeInstanceOf(QueryEngineError);
    expect(slot).not.toBeInstanceOf(UnsupportedOperationError);
    expect(slot).toMatchObject({ message });
  });
});

describe("what a standalone executor carries", () => {
  const SRC = resolve(import.meta.dirname, "../../../../src");
  /** The files a module runs: its value imports, followed to the end. */
  const runs = (entry: string, seen = new Set<string>()): Set<string> => {
    if (seen.has(entry)) return seen;
    seen.add(entry);
    const { outputText } = ts.transpileModule(readFileSync(entry, "utf8"), {
      compilerOptions: {
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ESNext,
      },
    });
    for (const { fileName } of ts.preProcessFile(outputText).importedFiles) {
      const path = fileName.startsWith(".")
        ? join(dirname(entry), fileName)
        : join(SRC, fileName.replace("@", ""));
      runs(`${path}.ts`, seen);
    }
    return seen;
  };

  test("is codecs, and no error class, schema, driver, dialect or engine", () => {
    const files = new Set<string>();
    for (const entry of [
      "query-engine/raptor3/shared/decoder",
      "query-engine/raptor3/shared/gated-decoder",
      "adapters/shared/wire-encode",
    ])
      runs(join(SRC, `${entry}.ts`), files);
    expect([...files].map((file) => relative(SRC, file)).sort()).toEqual([
      "adapters/shared/array-literal.ts",
      "adapters/shared/wire-encode.ts",
      "query-engine/raptor3/shared/decimal-result.ts",
      "query-engine/raptor3/shared/decoder.ts",
      "query-engine/raptor3/shared/gated-decoder.ts",
      "query-engine/result-aliases.ts",
      "validation/primitives/binary-shapes.ts",
      "validation/primitives/datetime-physical-codec.ts",
      "validation/primitives/datetime-values.ts",
      "validation/primitives/decimal-codec.ts",
      "validation/primitives/decimal-value.ts",
      "validation/primitives/geo-point-core.ts",
      "validation/primitives/geo-values.ts",
      "validation/primitives/id-codec.ts",
      "validation/primitives/id-formats-core.ts",
      "validation/relations/recurrence-core.ts",
      "validation/value-guards.ts",
    ]);
  });
});
