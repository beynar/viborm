import { encodeParameters, rowDecoder } from "@drivers/bigquery/values";
import { QueryError } from "@errors";
import { Decimal } from "@validation/primitives/decimal-value";
import { expect, it } from "vitest";

const maximum =
  "578960446186580977117854925043439539266.34992332820282019728792003956564819967";
it("encodes named parameters including the partial 77th digit of BIGNUMERIC", () => {
  const parameters = encodeParameters([
    "a",
    2,
    3.5,
    9007199254740993n,
    false,
    new Uint8Array([0, 255]),
    new Date(0),
    new Decimal("0.12"),
    new Decimal(maximum),
    [null, 1n, 2n],
  ]);
  expect(parameters.map((p) => p.parameterType.type)).toEqual([
    "STRING",
    "INT64",
    "FLOAT64",
    "INT64",
    "BOOL",
    "BYTES",
    "TIMESTAMP",
    "NUMERIC",
    "BIGNUMERIC",
    "ARRAY",
  ]);
  expect(parameters.map((p) => p.parameterValue.value)).toEqual([
    "a",
    "2",
    "3.5",
    "9007199254740993",
    "false",
    "AP8=",
    "1970-01-01T00:00:00.000Z",
    "0.12",
    maximum,
    undefined,
  ]);
  expect(parameters.at(-1)).toEqual({
    name: "p9",
    parameterType: { type: "ARRAY", arrayType: { type: "INT64" } },
    parameterValue: {
      arrayValues: [{ value: null }, { value: "1" }, { value: "2" }],
    },
  });
  expect(
    encodeParameters([
      [1, 1.25],
      [new Decimal("1"), new Decimal(maximum)],
    ]).map((p) => p.parameterType)
  ).toEqual([
    { type: "ARRAY", arrayType: { type: "FLOAT64" } },
    { type: "ARRAY", arrayType: { type: "BIGNUMERIC" } },
  ]);
  // Shadowed array methods and single-read element getters must not break encoding.
  let reads = 0;
  const guarded = Object.assign([1, 1.25], { every: "x", some: "y" });
  Object.defineProperty(guarded, 0, {
    enumerable: true,
    get: () => {
      reads++;
      return 1;
    },
  });
  expect(encodeParameters([guarded])).toEqual([
    {
      name: "p0",
      parameterType: { type: "ARRAY", arrayType: { type: "FLOAT64" } },
      parameterValue: { arrayValues: [{ value: "1" }, { value: "1.25" }] },
    },
  ]);
  expect(reads).toBe(1);
  // A sparse array fails on its first invalid slot without reading the rest.
  let sparseReads = 0;
  const sparse = new Proxy(new Array<number>(10_000), {
    get(target, prop, receiver) {
      if (prop === "0" || prop === "1") sparseReads++;
      return Reflect.get(target, prop, receiver);
    },
  });
  expect(() => encodeParameters([sparse])).toThrow(QueryError);
  expect(sparseReads).toBe(1);
  for (const value of [
    null,
    undefined,
    [],
    [null],
    ["x", 1],
    [[]],
    {},
    2n ** 63n,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    new Date(Number.NaN),
    new Decimal("1".repeat(40)),
    new Decimal("6".repeat(39)),
    new Decimal(`0.${"1".repeat(39)}`),
  ]) {
    expect(() => encodeParameters([value])).toThrow(QueryError);
  }
});

const cell = (v: unknown) => ({ v });
const row = (...values: unknown[]) => ({ f: values.map(cell) });
it("recurses through repeated records without narrowing numeric and timestamp text", () => {
  const decode = rowDecoder([
    {
      name: "items",
      type: "RECORD",
      mode: "REPEATED",
      fields: [
        { name: "id", type: "INTEGER" },
        { name: "balance", type: "BIGNUMERIC" },
        { name: "at", type: "TIMESTAMP" },
        { name: "local", type: "DATETIME" },
        { name: "values", type: "FLOAT64", mode: "REPEATED" },
      ],
    },
  ]);
  expect(
    decode(
      row([
        cell(
          row(
            "9223372036854775807",
            maximum,
            "-1",
            "2024-01-01 01:02:03.123456",
            ["NaN", "Infinity", "-Infinity", "1.5"].map(cell)
          )
        ),
      ])
    )
  ).toEqual({
    items: [
      {
        id: 9223372036854775807n,
        balance: maximum,
        at: "1969-12-31T23:59:59.999999Z",
        local: "2024-01-01T01:02:03.123456",
        values: [
          Number.NaN,
          Number.POSITIVE_INFINITY,
          Number.NEGATIVE_INFINITY,
          1.5,
        ],
      },
    ],
  });
  expect(decode(row([]))).toEqual({ items: [] });
});

it("reads bytes, geography, date, time, JSON, boolean, NULL and far-future instants", () => {
  const types = [
    "BYTES",
    "GEOGRAPHY",
    "GEOGRAPHY",
    "DATE",
    "TIME",
    "JSON",
    "BOOLEAN",
    "BOOL",
    "STRING",
    "TIMESTAMP",
  ];
  const decode = rowDecoder(
    types.map((type, i) => ({ name: String(i), type }))
  );
  expect(
    decode(
      row(
        "AP8=",
        "POINT(-1.5 2)",
        '{"type":"Point","coordinates":[3,4]}',
        "2001-02-03",
        "12:00:00",
        '{"ok":true}',
        "true",
        "false",
        null,
        "253402300799999999"
      )
    )
  ).toEqual({
    0: new Uint8Array([0, 255]),
    1: { longitude: -1.5, latitude: 2 },
    2: { longitude: 3, latitude: 4 },
    3: "2001-02-03",
    4: "12:00:00",
    5: { ok: true },
    6: true,
    7: false,
    8: null,
    9: "9999-12-31T23:59:59.999999Z",
  });
});

it("refuses malformed cells, duplicate names and bad nested shapes", () => {
  const field = { name: "n", type: "INT64" };
  for (const fields of [
    undefined,
    {},
    [field, field],
    [{}],
    [{ ...field, type: "STRUCT" }],
  ])
    expect(() => rowDecoder(fields)).toThrow(QueryError);
  for (const [type, value] of [
    ["INT64", "1.2"],
    ["NUMERIC", "no"],
    ["BOOL", "yes"],
    ["BYTES", "!!"],
    ["JSON", "{"],
    ["GEOGRAPHY", "POINT(no 3)"],
    ["GEOGRAPHY", "POINT(2 Infinity)"],
    ["GEOGRAPHY", "POINT(-1e400 2)"],
    ["GEOGRAPHY", '{"type":"Point","coordinates":["1",2]}'],
    ["GEOGRAPHY", '{"type":"Point","coordinates":[2,null]}'],
    ["GEOGRAPHY", '{"type":"Point","coordinates":[1,1e400]}'],
    ["GEOGRAPHY", '{"type":"Point","coordinates":[1]}'],
    ["GEOGRAPHY", '{"type":"Point"}'],
    ["FLOAT", "x"],
    ["TIMESTAMP", "1.1"],
    ["TIMESTAMP", "1".repeat(35)],
    ["STRING", 1],
  ]) {
    expect(() => rowDecoder([{ name: "x", type }])(row(value))).toThrow(
      QueryError
    );
  }
  for (const value of [{}, { f: [null] }, row(), row("1", "2")])
    expect(() => rowDecoder([field])(value)).toThrow(QueryError);
  expect(() => rowDecoder([{ ...field, mode: "REPEATED" }])(row("1"))).toThrow(
    QueryError
  );
});

it("preserves literal __vba_* member names in stored STRUCTs recursively in model and raw modes", () => {
  const fields = [
    {
      name: "meta",
      type: "RECORD",
      fields: [
        { name: "id", type: "INT64" },
        { name: "__vba_6964", type: "INT64" },
        { name: "raw", type: "BYTES" },
        {
          name: "nested",
          type: "RECORD",
          fields: [
            { name: "id", type: "STRING" },
            { name: "__vba_6964", type: "STRING" },
          ],
        },
      ],
    },
  ];
  const sample = row(row("1", "9007199254740993", "AP8=", row("a", "b")));
  expect(rowDecoder(fields, "model")(sample)).toEqual({
    meta: {
      id: "1",
      __vba_6964: "9007199254740993",
      raw: "AP8=",
      nested: { id: "a", __vba_6964: "b" },
    },
  });
  expect(rowDecoder(fields, "raw")(sample)).toEqual({
    meta: {
      id: 1n,
      __vba_6964: 9007199254740993n,
      raw: new Uint8Array([0, 255]),
      nested: { id: "a", __vba_6964: "b" },
    },
  });
});
