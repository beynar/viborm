/**
 * The parameter each dialect is sent for one validated value, by the encoder
 * an executor without an adapter uses. Where the engine binds the same value,
 * the two are compared, so the wire has one spelling.
 */
import { MySQLAdapter } from "@adapters/databases/mysql/mysql-adapter";
import { PostgresAdapter } from "@adapters/databases/postgres/postgres-adapter";
import { SQLiteAdapter } from "@adapters/databases/sqlite/sqlite-adapter";
import { readArrayLiteralText } from "@adapters/shared/array-literal";
import {
  admitWireDecimal,
  encodeWireList,
  encodeWireMembers,
  encodeWireScalar,
  type WireDialect,
  type WireScalarSpec,
} from "@adapters/shared/wire-encode";
import { EngineSchema } from "@query-engine/raptor3/shared/schema";
import { SqlQueries } from "@query-engine/raptor3/shared/sql-queries";
import { s } from "@schema";
import { SQLITE } from "@schema/scalars/native-types";
import { describe, expect, test } from "vitest";

const DIALECTS: readonly WireDialect[] = ["postgresql", "mysql", "sqlite"];
const ADAPTERS = {
  postgresql: () => new PostgresAdapter(),
  mysql: () => new MySQLAdapter(),
  sqlite: () => new SQLiteAdapter(),
};
const money = { precision: 10, scale: 2 };
const ISO = "2024-03-05T06:07:08.090Z";
const ULID = "01ARZ3NDEKTSV4RRFFQ69G5FAV";

const across = (value: unknown, spec: WireScalarSpec) =>
  DIALECTS.map((dialect) => encodeWireScalar(value, spec, dialect));
const listed = (values: unknown[], spec: WireScalarSpec) =>
  DIALECTS.map((dialect) => encodeWireList(values, spec, dialect));

describe("encodeWireScalar", () => {
  test("sends a value the driver binds as it is, and nothing as NULL", () => {
    for (const [type, value] of [
      ["string", "a"],
      ["int", 3],
      ["number", 1.5],
      ["enum", "ADMIN"],
    ] as const)
      expect(across(value, { type })).toEqual([value, value, value]);
    expect(across(null, { type: "json" })).toEqual([null, null, null]);
    expect(across(undefined, { type: "int" })).toEqual([null, null, null]);
  });

  test("spells what SQLite has no type for", () => {
    expect(across(true, { type: "boolean" })).toEqual([true, true, 1]);
    expect(across("12.5", { type: "decimal", decimal: money })).toEqual([
      "12.5",
      "12.5",
      "1250",
    ]);
  });

  test("spells a bigint for D1, which binds none", () => {
    const max = 2n ** 63n - 1n;
    const bigint = { type: "bigint" };
    expect(across(max, bigint)).toEqual([max, max, max]);
    expect(
      encodeWireScalar(-max - 1n, { ...bigint, castBigInt: true }, "sqlite")
    ).toBe("-9223372036854775808");
  });

  test("spells each temporal as its column reads it", () => {
    expect(across(ISO, { type: "datetime" })).toEqual([
      ISO,
      "2024-03-05 06:07:08.090",
      ISO,
    ]);
    expect(
      encodeWireScalar(
        ISO,
        { type: "datetime", dateTime: "epochMillis" },
        "sqlite"
      )
    ).toBe(Date.parse(ISO));
    expect(across("0000-02-29", { type: "date" })).toEqual([
      "0001-02-29 BC",
      "0000-02-29",
      "0000-02-29",
    ]);
    expect(across("06:07:08", { type: "time", timeWithZone: true })).toEqual([
      "06:07:08+00",
      "06:07:08",
      "06:07:08",
    ]);
  });

  test("sends a compact identifier as its payload", () => {
    const domain = { format: "ulid", prefix: "usr" } as const;
    const id = { domain, representation: "bytes" } as const;
    const [sent] = across(`usr-${ULID}`, { type: "string", id });
    expect(sent).toBeInstanceOf(Uint8Array);
    expect(sent).toHaveLength(16);
  });

  test("agrees with the parameter the engine binds", () => {
    const row = s.model({
      id: s.string().ulid().id(),
      flagged: s.dateTime(SQLITE.DATETIME.INTEGER),
      at: s.dateTime(),
      day: s.date(),
      clock: s.time(),
      price: s.decimal(money),
      big: s.bigInt(),
      doc: s.json(),
    });
    const values: Record<string, unknown> = {
      id: ULID,
      flagged: ISO,
      at: ISO,
      day: "0000-02-29",
      clock: "06:07:08.000",
      price: "12.5",
      big: 7n,
      doc: { a: [1] },
    };
    for (const dialect of DIALECTS) {
      const queries = new SqlQueries(
        new EngineSchema({ row }),
        ADAPTERS[dialect]()
      );
      const { shape } = queries.prepareProjection(row, {});
      if (shape.kind !== "object") throw new Error("Expected a row");
      for (const [field, value] of Object.entries(values)) {
        const leaf = shape.fields[field] as unknown as WireScalarSpec;
        const [bound] = queries.fieldValue(row, field, value).values;
        const sent = encodeWireScalar(value, leaf, dialect);
        // PostgreSQL's json parameter is an object that writes itself.
        if (field === "doc") expect(sent).toBe('{"a":[1]}');
        else expect([dialect, field, sent]).toEqual([dialect, field, bound]);
      }
    }
  });
});

describe("encodeWireList", () => {
  test("sends PostgreSQL an array, and the others JSON", () => {
    expect(listed([1, 2], { type: "int" })).toEqual([[1, 2], "[1,2]", "[1,2]"]);
    expect(listed([], { type: "enum" })).toEqual(["{}", "[]", "[]"]);
    expect(listed([true, false], { type: "boolean" })).toEqual([
      [true, false],
      "[true,false]",
      "[true,false]",
    ]);
    expect(
      listed(["1.5"], { type: "decimal", decimal: money }).slice(1)
    ).toEqual(['["150"]', '["150"]']);
    expect(listed([{ a: 1 }], { type: "json" }).slice(1)).toEqual([
      '[{"a":1}]',
      '[{"a":1}]',
    ]);
    expect(listed([5n], { type: "bigint" }).slice(1)).toEqual([
      '["5"]',
      '["5"]',
    ]);
    // The column's own numeric form is a scalar's alone.
    const instants = { type: "datetime", dateTime: "epochMillis" } as const;
    expect(listed([ISO], instants).slice(1)).toEqual([
      `["${ISO}"]`,
      `["${ISO}"]`,
    ]);
  });

  test("writes as array text what a PostgreSQL driver cannot, and reads back", () => {
    const labels = ["", "NULL", 'a"b', "c\\d", "{e,f}"];
    const text = encodeWireList(labels, { type: "enum" }, "postgresql");
    expect(readArrayLiteralText(text as string)).toEqual(labels);
    expect(
      encodeWireList([new Uint8Array([0, 255])], { type: "blob" }, "postgresql")
    ).toBe('{"\\\\x00ff"}');
    expect(
      encodeWireList(["1.5"], { type: "decimal", decimal: money }, "postgresql")
    ).toBe('{"1.5"}');
  });

  test("is what a spec that names a list encodes with", () => {
    const spec = { type: "int", list: true };
    expect(encodeWireScalar([1], spec, "sqlite")).toBe("[1]");
    expect(encodeWireScalar(null, spec, "sqlite")).toBeNull();
  });
});

test("a member bound by itself is a column's value, not a stored list's", () => {
  const held = (values: unknown[], spec: WireScalarSpec) =>
    DIALECTS.map((dialect) => encodeWireMembers(values, spec, dialect));
  const booleans = [true, false];
  expect(held(booleans, { type: "boolean", list: true })).toEqual([
    booleans,
    booleans,
    [1, 0],
  ]);
  expect(held(["1.5"], { type: "decimal", decimal: money })).toEqual([
    ["1.5"],
    ["1.5"],
    ["150"],
  ]);
});

test("a decimal is admitted in its canonical text where its column holds it", () => {
  expect(admitWireDecimal("1.50", money)).toBe("1.5");
  expect(admitWireDecimal("1.505", money)).toBeUndefined();
  expect(admitWireDecimal(1.5, money)).toBeUndefined();
});

test("encodes point coordinates, vector literals, and jsonArrayWrap operands", () => {
  const pt = { longitude: 2.35, latitude: 48.85 };
  expect(
    encodeWireScalar(pt, { type: "point", coord: "lon" }, "postgresql")
  ).toBe(2.35);
  expect(encodeWireScalar(pt, { type: "point", coord: "lat" }, "sqlite")).toBe(
    48.85
  );
  expect(encodeWireScalar([1, 2.5, 0], { type: "vector" }, "postgresql")).toBe(
    "[1,2.5,0]"
  );
  expect(
    encodeWireScalar("tag", { type: "json", jsonArrayWrap: true }, "postgresql")
  ).toBe('["tag"]');
  expect(
    encodeWireScalar(
      ["a", "b"],
      { type: "json", jsonArrayWrap: true },
      "postgresql"
    )
  ).toBe('["a","b"]');
});
