import { physicalType } from "@drivers/clickhouse/types";
import {
  parameter,
  parameterSql,
  rowDecoder,
} from "@drivers/clickhouse/values";
import { QueryError, VibORMErrorCode } from "@errors";
import { Decimal } from "@validation/primitives/decimal-value";
import { expect, it } from "vitest";

it("parses wrappers, decimal widths, escaped enum labels and temporal zones", () => {
  expect(
    physicalType(
      String.raw`Array(LowCardinality(Nullable(Enum16('it\'s,=' = -2, 'c\\d' = 3))))`
    )
  ).toEqual({
    type: "array",
    element: {
      type: "nullable",
      element: { type: "enum", enum: ["it's,=", "c\\d"] },
    },
  });
  for (const [bits, precision] of [
    [32, 9],
    [64, 18],
    [128, 38],
    [256, 76],
  ])
    expect(physicalType(`Decimal${bits}(3)`)).toEqual({
      type: "decimal",
      precision,
      scale: 3,
    });
  for (const name of [
    "Decimal(1,2)",
    "Enum8('x'=1, y)",
    "Map(String, Int32)",
    "JSON",
    "Object('json')",
    "IPv4",
    "Tuple(UInt64)",
    "AggregateFunction(sum, UInt8)",
  ])
    expect(physicalType(name).type).toBe("unsupported");
  expect(physicalType("DateTime('Europe/Paris')")).toEqual({
    type: "datetime",
    zone: "Europe/Paris",
    precision: 0,
  });
  expect(physicalType("DateTime64(9)")).toMatchObject({ precision: 9 });
});
it("binds exact values and refuses ambiguous or lossy inputs", () => {
  expect(parameter(new Decimal("0.001"))).toEqual({
    type: "Decimal(3, 3)",
    text: "0.001",
  });
  expect(parameter([1, 1.5])).toEqual({
    type: "Array(Float64)",
    text: "[1,1.5]",
  });
  expect(parameter(1.25)).toEqual({
    type: "Float64",
    text: "1.25",
  });
  expect(parameter([1, 1.5], true)).toEqual({
    type: "Array(Float64)",
    text: "[4607182418800017408,4609434218613702656]",
  });
  expect(parameter(Number.MIN_VALUE, true)).toEqual({
    type: "Float64",
    text: "1",
  });
  // Shadowed array methods and single-read element getters must not break encoding.
  let reads = 0;
  const shadowed = Object.assign([1, 1.5], { map: "label", some: "label" });
  Object.defineProperty(shadowed, 0, {
    enumerable: true,
    get: () => {
      reads++;
      return 1;
    },
  });
  expect(parameter(shadowed, true)).toEqual({
    type: "Array(Float64)",
    text: "[4607182418800017408,4609434218613702656]",
  });
  expect(reads).toBe(1);
  // A sparse array fails on its first invalid slot without reading the rest.
  let sparseReads = 0;
  const sparse = new Proxy(new Array<number>(10_000), {
    get(target, prop, receiver) {
      if (prop === "0" || prop === "1") sparseReads++;
      return Reflect.get(target, prop, receiver);
    },
  });
  expect(() => parameter(sparse)).toThrow(QueryError);
  expect(sparseReads).toBe(1);
  // Date.toISOString() is validated and formatted from a single call.
  let isoCalls = 0;
  const trickyDate = new Date(0);
  trickyDate.toISOString = () =>
    ++isoCalls === 1 ? "1970-01-01T00:00:00.000Z" : "2300-01-01T00:00:00.000Z";
  expect(parameter(trickyDate)).toEqual({
    type: "DateTime64(3, 'UTC')",
    text: "1970-01-01 00:00:00.000",
  });
  expect(isoCalls).toBe(1);
  expect(parameterSql("p0", Number.MIN_VALUE)).toBe(
    "reinterpretAsFloat64({p0:Int64})"
  );
  expect(parameterSql("p1", [1, 1.5])).toBe(
    "arrayMap(x -> reinterpretAsFloat64(x), {p1:Array(Int64)})"
  );
  expect(parameterSql("p2", 42)).toBe("{p2:Int64}");
  expect(parameter([new Decimal("1.2"), new Decimal("12.34")])).toEqual({
    type: "Array(Decimal(4, 2))",
    text: "[1.2,12.34]",
  });
  expect(parameter([-1n, 18446744073709551615n])).toEqual({
    type: "Array(Int128)",
    text: "[-1,18446744073709551615]",
  });
  expect(parameter(2n ** 63n).type).toBe("UInt64");
  expect(parameter(new Date(0)).text).toBe("1970-01-01 00:00:00.000");
  expect(parameter(["x'\n\\"]).text).toBe(String.raw`['x\'\n\\']`);
  for (const value of [
    null,
    [],
    [1, "x"],
    [1n, 2.1],
    [new Decimal("1.2"), "x"],
    ["x", new Decimal("1.2")],
    [new Decimal("9".repeat(75)), new Decimal("0.01")],
    Number.NaN,
    2n ** 64n,
    new Decimal("9".repeat(77)),
    new Date(Number.NaN),
  ])
    expect(() => parameter(value)).toThrow(QueryError);
});
it("binds only instants in the DateTime64 millisecond range", () => {
  for (const iso of ["1900-01-01T00:00:00.000Z", "2299-12-31T23:59:59.999Z"])
    expect(parameter(new Date(iso)).text).toBe(
      iso.slice(0, -1).replace("T", " ")
    );
  for (const iso of ["1899-12-31T23:59:59.999Z", "2300-01-01T00:00:00.000Z"]) {
    const date = new Date(iso);
    for (const value of [date, [new Date(0), date]])
      expect(() => parameter(value)).toThrow(
        expect.objectContaining({ code: VibORMErrorCode.QUERY_OUT_OF_RANGE })
      );
  }
});
it("restores Float32 precision from JSON without rounding Float64", () => {
  const read = rowDecoder([
    { name: "f", type: "Array(Nullable(Float32))" },
    { name: "g", type: "Float64" },
  ]);
  expect(read([[0.1, null], 0.1])).toEqual({
    f: [Math.fround(0.1), null],
    g: 0.1,
  });
});
it("decodes ClickHouse quoted denormal floats across Float32, Float64, Nullable and Array", () => {
  const read = rowDecoder<{
    f32: number[];
    f64: number[];
    opt: (number | null)[];
  }>([
    { name: "f32", type: "Array(Float32)" },
    { name: "f64", type: "Array(Float64)" },
    { name: "opt", type: "Array(Nullable(Float64))" },
  ]);
  const row = read([
    ["nan", "-nan", "+nan", "inf", "+inf", "-inf"],
    ["NaN", "Infinity", "+Infinity", "-Infinity"],
    [null, "nan", "inf", "-inf"],
  ]);
  expect(Number.isNaN(row.f32[0])).toBe(true);
  expect(Number.isNaN(row.f32[1])).toBe(true);
  expect(Number.isNaN(row.f32[2])).toBe(true);
  expect(row.f32.slice(3)).toEqual([
    Number.POSITIVE_INFINITY,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
  ]);
  expect(Number.isNaN(row.f64[0])).toBe(true);
  expect(row.f64.slice(1)).toEqual([
    Number.POSITIVE_INFINITY,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
  ]);
  expect(row.opt[0]).toBeNull();
  expect(Number.isNaN(row.opt[1])).toBe(true);
  expect(row.opt.slice(2)).toEqual([
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
  ]);
  expect(() => rowDecoder([{ name: "x", type: "Float64" }])(["1.5"])).toThrow(
    QueryError
  );
});
it("names the physical type and column when rejecting unsupported result columns", () => {
  expect(() =>
    rowDecoder([{ name: "bad_col", type: "Map(String, String)" }])
  ).toThrow("unsupported physical type Map(String, String) for column bad_col");
});
it("compiles one decoder for every row, including a literal __proto__ column", () => {
  const read = rowDecoder([
    { name: "__proto__", type: "UInt64" },
    { name: "a", type: "Array(Nullable(Decimal(76, 2)))" },
    { name: "b", type: "LowCardinality(String)" },
    { name: "c", type: "UInt32" },
    { name: "d", type: "Int256" },
  ]);
  const row = read([
    "18446744073709551615",
    ["99999999999999999.12", null],
    "x",
    4_294_967_295,
    "-123",
  ]);
  expect(Object.getPrototypeOf(row)).toBe(Object.prototype);
  expect(row).toEqual({
    ["__proto__"]: 18446744073709551615n,
    a: ["99999999999999999.12", null],
    b: "x",
    c: 4294967295n,
    d: -123n,
  });
  for (const invalid of [[], {}, null, [1, 2]])
    expect(() => read(invalid)).toThrow(QueryError);
});
it("rejects malformed schemas and cell representations", () => {
  const id = { name: "id", type: "Int32" };
  for (const meta of [
    null,
    [],
    [{}],
    [id, id],
    [{ ...id, name: "" }],
    [{ ...id, type: "Map(String, String)" }],
  ])
    expect(() => rowDecoder(meta)).toThrow(QueryError);
  for (const [type, cell] of [
    ["Int64", 2 ** 63],
    ["Decimal(38, 2)", 1.1],
    ["Int32", "1"],
    ["Bool", 1],
    ["String", null],
    ["Float32", null],
    ["Float32", Number.POSITIVE_INFINITY],
    ["Float64", null],
    ["Array(Int8)", 1],
    ["Nothing", null],
    ["Nullable(Nothing)", 1],
    ["Array(Nothing)", [1]],
  ])
    expect(() => rowDecoder([{ name: "a", type }])([cell])).toThrow(QueryError);
  expect(
    rowDecoder([
      { name: "n", type: "Nullable(Nothing)" },
      { name: "e", type: "Array(Nothing)" },
    ])([null, []])
  ).toEqual({ n: null, e: [] });
});
