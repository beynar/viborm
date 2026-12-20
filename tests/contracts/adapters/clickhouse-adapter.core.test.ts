import { getAdapterInternals } from "@adapters/adapter-internals";
import { ClickHouseAdapter } from "@adapters/databases/clickhouse/clickhouse-adapter";
import {
  FeatureNotSupportedError,
  UnsupportedOperationError,
  VibORMErrorCode,
} from "@errors";
import { type Sql, sql } from "@sql";
import { expect, it } from "vitest";

const adapter = new ClickHouseAdapter("sales");
const c = sql.raw("c"),
  v = sql.raw("v");
const render = (query: Sql) => query.toStatement();

it("qualifies tables and refuses quoting escapes, writes and locking", () => {
  expect(render(adapter.identifiers.table("order", "t"))).toBe(
    "`sales`.`order` AS `t`"
  );
  for (const name of ["bad\\", "a`b", "a\0", "a\n"])
    expect(() => adapter.identifiers.escape(name)).toThrow(TypeError);
  expect(Object.getOwnPropertyDescriptor(adapter, "namespace")).toMatchObject({
    writable: false,
    configurable: false,
  });
  const { select } = getAdapterInternals(adapter);
  const parts = { columns: c, from: v };
  expect(render(select({ ...parts, offset: c }))).toContain(
    "LIMIT 9223372036854775807 OFFSET c"
  );
  expect(
    render(select({ ...parts, distinct: c, distinctColumnAliases: ["c"] }))
  ).toContain("ROW_NUMBER()");
  expect(() => select({ ...parts, forUpdate: true })).toThrow(
    FeatureNotSupportedError
  );
  expect(() => adapter.vector.ip()).toThrow(UnsupportedOperationError);
});
it("renders exact literals, UTF-8 predicates, casts and numeric expressions", () => {
  const { literals: l, expressions: e, operators: o } = adapter;
  expect(
    [
      l.true(),
      l.false(),
      l.dateTime("2024-01-01"),
      l.dateTime("2024-01-01T00:00:00Z"),
      l.decimal("1.2", { precision: 5, scale: 2 }),
      l.id("id", "text"),
    ].map(render)
  ).toEqual(["TRUE", "FALSE", "toDate32(?)", "?", "?", "?"]);
  expect(
    [
      o.containsText(c, v),
      o.startsWithText(c, v),
      o.endsWithText(c, v),
      o.startsWithPrefix(c, "a%"),
      o.insensitiveText("contains", c, v),
      o.insensitiveText("startsWith", c, v),
      o.insensitiveText("endsWith", c, v),
      o.regexpContains(c, v),
    ].map(render)
  ).toEqual([
    "positionUTF8(concat(c, ''), concat(v, '')) > 0",
    "startsWith(concat(c, ''), concat(v, ''))",
    "endsWith(concat(c, ''), concat(v, ''))",
    "startsWith(concat(c, ''), concat(?, ''))",
    "positionCaseInsensitiveUTF8(concat(c, ''), concat(v, '')) > 0",
    "startsWith(lowerUTF8(concat(c, '')), lowerUTF8(concat(v, '')))",
    "endsWith(lowerUTF8(concat(c, '')), lowerUTF8(concat(v, '')))",
    "match(concat(c, ''), concat(v, ''))",
  ]);
  expect(
    [o.exactTextEq(c, v), o.exactTextIn(c, v), o.lt(c, v), o.gt(c, v)].map(
      render
    )
  ).toEqual(["c = v", "c IN v", "c < v", "c > v"]);
  expect(
    [
      e.concat(),
      e.concat(c, v),
      e.greatest(c, v),
      e.least(c, v),
      e.integerDivide(c, v),
      e.decimalCast(c, { precision: 10, scale: 2 }),
      e.cast(c, "text"),
      e.cast(c, "integer"),
    ].map(render)
  ).toEqual([
    "''",
    "concat(c, v)",
    "greatest(c, v)",
    "least(c, v)",
    "intDiv(c, v)",
    "toDecimal256(c, 2)",
    "toString(c)",
    "CAST(c AS Int32)",
  ]);
});
it("refuses dates and temporal list members that ClickHouse would clamp", () => {
  const { literals, arrays } = adapter;
  for (const day of ["1900-01-01", "2299-12-31"])
    expect(literals.dateTime(day).values).toEqual([day]);
  for (const day of ["1800-01-01", "2300-01-01"]) {
    const error = expect.objectContaining({
      code: VibORMErrorCode.QUERY_OUT_OF_RANGE,
      meta: { dialect: "clickhouse" },
    });
    expect(() => literals.dateTime(day)).toThrow(error);
    expect(() => arrays.value(["1900-01-01", day], "date")).toThrow(error);
    expect(() => arrays.value([`${day}T00:00:00.000Z`], "datetime")).toThrow(
      error
    );
  }
});
it("uses nullable aggregates and an exact coefficient quotient for averages", () => {
  const a = adapter.aggregates;
  expect(
    [
      a.sum(c),
      a.avg(c),
      a.avg(c, true),
      a.min(c),
      a.max(c),
      adapter.json.array([c, v]),
    ].map(render)
  ).toEqual([
    expect.stringContaining("sumOrNull((c * toDecimal256(1, 0))) + throwIf("),
    "avgOrNull(c)",
    "avgOrNull(toInt256(c))",
    "minOrNull(c)",
    "maxOrNull(c)",
    "toJSONString(tuple(c, v))",
  ]);
  expect(render(a.decimalAvg(c, { precision: 76, scale: 12 }))).toContain(
    "reinterpretAsInt256(toDecimal256(c, 12))"
  );
});
it("renders arrays, sets and joins", () => {
  const { arrays: a, setOperations: set } = adapter;
  const x = "arrayMap(x -> concat(x, ''), c)";
  expect(render(adapter.operators.eq(c, a.value(["1.2"])))).toBe(
    `${x} = arrayMap(x -> concat(x, ''), ?)`
  );
  expect(render(adapter.operators.eq(c, a.value([0.1])))).toBe(
    "arrayMap(x -> toFloat64(x), c) = ?"
  );
  expect(render(adapter.operators.eq(c, a.value([1, 1.5])))).toBe(
    "arrayMap(x -> toFloat64(x), c) = ?"
  );
  expect(render(adapter.operators.eq(c, a.value([1, 2])))).toBe(
    "arrayMap(x -> toFloat64(x), c) = arrayMap(x -> toFloat64(x), ?)"
  );
  // First element of a numeric array is inspected once.
  let firstReads = 0;
  const oneShot: number[] = [1];
  Object.defineProperty(oneShot, 0, {
    enumerable: true,
    get: () => (++firstReads === 1 ? 1 : Number.NaN),
  });
  expect(render(a.value(oneShot))).toBe("arrayMap(x -> toFloat64(x), ?)");
  expect(firstReads).toBe(1);
  // First element of a bigint array is also inspected once.
  let bigintReads = 0;
  const oneShotBigInt: bigint[] = [1n, 2n];
  Object.defineProperty(oneShotBigInt, 0, {
    enumerable: true,
    get: () => (++bigintReads === 1 ? 1n : 99n),
  });
  expect(a.value(oneShotBigInt).values).toEqual([["1", "2"]]);
  expect(bigintReads).toBe(1);
  expect(render(adapter.operators.eq(c, v))).toBe("c = v");
  expect(a.value([1n]).values).toEqual([["1"]]);
  expect(render(adapter.json.array([adapter.json.array([c, v])]))).toBe(
    "toJSONString(tuple(tuple(c, v)))"
  );
  expect(render(a.has(c, sql`${"x"}`))).toBe(`has(${x}, concat(?, ''))`);
  expect(render(a.value(["2024-01-01T00:00:00Z"], "datetime"))).toContain(
    "parseDateTime64BestEffort"
  );
  expect(
    [
      a.literal([v]),
      a.value([]),
      a.value(["x"]),
      a.value(["2024-01-01"], "date"),
      a.has(c, v),
      a.hasEvery(c, v),
      a.hasSome(c, v),
      a.isEmpty(c),
      a.exactNumericProjection(c),
      a.length(c),
      a.get(c, v),
    ].map(render)
  ).toEqual([
    "[v]",
    "[]",
    "arrayMap(x -> concat(x, ''), ?)",
    "arrayMap(x -> toDate32(x), ?)",
    "has(c, v)",
    "hasAll(c, v)",
    "hasAny(c, v)",
    "empty(c)",
    "c",
    "length(c)",
    "arrayElementOrNull(c, v + 1)",
  ]);
  expect(adapter.capabilities.supportsNullableArrays).toBe(false);
  expect(
    [
      set.union(c, v),
      set.unionAll(c, v),
      set.except(c, v),
      set.intersect(c, v),
      adapter.joins.full(c, v),
    ].map(render)
  ).toEqual([
    "c UNION DISTINCT v",
    "c UNION ALL v",
    "c EXCEPT DISTINCT v",
    "c INTERSECT DISTINCT v",
    "FULL OUTER JOIN c ON v",
  ]);
});
