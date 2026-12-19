import { getAdapterInternals } from "@adapters/adapter-internals";
import type { DatabaseAdapter } from "@adapters/database-adapter";
import { BigQueryAdapter } from "@adapters/databases/bigquery/bigquery-adapter";
import { FeatureNotSupportedError, UnsupportedOperationError } from "@errors";
import type { NativeType } from "@schema/scalars/native-types";
import { type Sql, sql } from "@sql";
import { expect, it } from "vitest";

const adapter = new BigQueryAdapter("my-project", "sales");
const c = sql.raw("c"),
  v = sql.raw("v");
const render = (query: Sql) => query.toStatement();

it("qualifies tables alone and rejects GoogleSQL identifier escapes", () => {
  expect(render(adapter.identifiers.table("order", "t"))).toBe(
    "`my-project`.`sales`.`order` AS `t`"
  );
  expect(render(adapter.identifiers.column("t", "key"))).toBe("`t`.`key`");
  expect(() => adapter.identifiers.escape("a`b")).toThrow(TypeError);
  expect(() => adapter.identifiers.table("bad\\")).toThrow(TypeError);
  for (const name of ["namespace", "projectId"])
    expect(Object.getOwnPropertyDescriptor(adapter, name)).toMatchObject({
      writable: false,
      configurable: false,
    });
});

it("binds typed values and renders GoogleSQL comparisons and expressions", () => {
  const { literals: l, expressions: e, operators: o, aggregates: a } = adapter;
  expect(
    [
      l.true(),
      l.false(),
      l.null(),
      l.dateTime("2026-01-01"),
      l.dateTime("2026-01-01T00:00:00Z"),
      l.time!("12:00:00"),
      l.id("id", "text"),
      l.decimal("1.2", { precision: 5, scale: 2 }),
    ].map(render)
  ).toEqual([
    "TRUE",
    "FALSE",
    "NULL",
    "DATE(?)",
    "?",
    "CAST(? AS TIME)",
    "?",
    "?",
  ]);
  expect(
    [
      o.containsText(c, v),
      o.startsWithText(c, v),
      o.endsWithText(c, v),
      o.startsWithPrefix(c, "a%"),
      o.insensitiveText("contains", c, v),
      o.regexpContains(c, v),
    ].map(render)
  ).toEqual([
    "STRPOS(c, v) > 0",
    "STARTS_WITH(c, v)",
    "ENDS_WITH(c, v)",
    "STARTS_WITH(c, ?)",
    "STRPOS(LOWER(c), LOWER(v)) > 0",
    "REGEXP_CONTAINS(c, v)",
  ]);
  expect(
    [
      e.caseFold(c),
      e.concat(),
      e.concat(c, v),
      e.greatest(c, v),
      e.least(c, v),
      e.integerDivide(c, v),
      e.decimalCast(c, { precision: 8, scale: 1 }),
      e.idCast(c, "bytes"),
      e.idCast(c, "text"),
      e.blobToHex(c),
      a.sum(c),
    ].map(render)
  ).toEqual([
    "LOWER(c)",
    "''",
    "CONCAT(c, v)",
    "GREATEST(c, v)",
    "LEAST(c, v)",
    "DIV(c, v)",
    "CAST(c AS BIGNUMERIC)",
    "FROM_HEX(c)",
    "CAST(c AS STRING)",
    "TO_HEX(c)",
    "SUM(CAST(c AS BIGNUMERIC))",
  ]);
});

it.each([0, 2, 37, 38])("rounds the exact sum once at scale %i", (scale) => {
  const unit = scale
    ? `BIGNUMERIC '0.${"0".repeat(scale - 1)}1'`
    : "BIGNUMERIC '1'";
  const total = "SUM(CAST(c AS BIGNUMERIC))";
  const count = "NULLIF(COUNT(c), 0)";
  const step = `(${count} * ${unit})`;
  const r = `MOD(${total}, ${step})`;
  const q = `((${total} - ${r}) / ${count})`;
  const avg = render(
    adapter.aggregates.decimalAvg(c, { precision: 76, scale })
  );
  expect(avg).toBe(
    `(${q} + (CASE WHEN ABS(${r}) > ${step} - ABS(${r}) OR (ABS(${r}) = ${step} - ABS(${r}) AND MOD(${q}, 2 * ${unit}) <> 0) THEN (CASE WHEN ${r} < 0 THEN -${unit} ELSE ${unit} END) ELSE 0 END))`
  );
});

it("keeps JSON paths parameterized, including numeric array offsets", () => {
  const j = adapter.json;
  expect(j.extract(c, ["a'", "0"]).values).toEqual(["a'", 0n]);
  expect(
    [
      j.value({}),
      j.equals(c, v),
      j.object([["a", c]]),
      j.array([c, v]),
      j.emptyArray(),
      j.agg(c),
      j.extract(c, []),
      j.extractText(c, ["a"]),
      j.numberAtPath(c, []),
      j.stringAtPath(c, []),
      j.lastElement(c),
    ].map(render)
  ).toEqual([
    "PARSE_JSON(?)",
    "TO_JSON_STRING(c) = TO_JSON_STRING(v)",
    "JSON_OBJECT(?, c)",
    "JSON_ARRAY(c, v)",
    "JSON_ARRAY()",
    "IF(COUNT(*) = 0, JSON_ARRAY(), TO_JSON(ARRAY_AGG(c)))",
    "c",
    "JSON_VALUE((c)[?])",
    "SAFE.FLOAT64(c)",
    "SAFE.STRING(c)",
    "ARRAY_REVERSE(JSON_QUERY_ARRAY(c))[SAFE_OFFSET(0)]",
  ]);
  expect(render(j.contains(c, v))).toContain("JSON_TYPE(c) = 'array'");
});

it("uses native arrays with typed temporal members and preserves list order", () => {
  const a = adapter.arrays;
  const civil = {
    db: "bigquery",
    type: "DATETIME",
  } satisfies NativeType;
  const iso = "2024-01-02T03:04:05.000Z";
  expect(render(adapter.literals.dateTime(iso, civil))).toBe(
    "DATETIME(?, 'UTC')"
  );
  expect(render(a.value([iso], "datetime", civil))).toContain(
    "DATETIME(CAST(x AS TIMESTAMP), 'UTC')"
  );
  expect(render(a.value([iso], "datetime"))).toContain("CAST(x AS TIMESTAMP)");
  expect(
    [
      a.literal([c, v]),
      a.value([]),
      a.value([1]),
      a.isEmpty(c),
      a.length(c),
      a.get(c, v),
    ].map(render)
  ).toEqual([
    "[c, v]",
    "ARRAY<STRING>[]",
    "?",
    "IFNULL(ARRAY_LENGTH(c), 0) = 0",
    "ARRAY_LENGTH(c)",
    "(c)[SAFE_OFFSET(v)]",
  ]);
  expect(render(a.value(["2024-01-02"], "date"))).toContain("CAST(x AS DATE)");
  const strings =
    "ARRAY(SELECT CAST(x AS STRING) FROM UNNEST(c) x WITH OFFSET i ORDER BY i)";
  expect(render(a.exactNumericProjection(c))).toBe(
    `IF(c IS NULL, NULL, ${strings})`
  );
  expect(render(adapter.operators.eq(c, a.value([])))).toBe(
    `IF(c IS NULL, NULL, TO_JSON_STRING(${strings}) = TO_JSON_STRING(ARRAY(SELECT CAST(x AS STRING) FROM UNNEST(ARRAY<STRING>[]) x WITH OFFSET i ORDER BY i)))`
  );
  expect(render(a.has(c, v))).toBe(
    `(c IS NOT NULL AND CAST(v AS STRING) IN UNNEST(${strings}))`
  );
  expect(render(a.hasEvery(c, a.value([])))).toBe(
    `(c IS NOT NULL AND NOT EXISTS (SELECT 1 FROM UNNEST(ARRAY<STRING>[]) x WHERE CAST(x AS STRING) NOT IN UNNEST(${strings})))`
  );
  expect(render(a.hasSome(c, v))).toBe(
    `(c IS NOT NULL AND EXISTS (SELECT 1 FROM UNNEST(v) x WHERE CAST(x AS STRING) IN UNNEST(${strings})))`
  );
});

it("uses geographic primitives", () => {
  const db: DatabaseAdapter = adapter;
  const g = db.geoPoint!;
  expect(
    [
      g.value(c, v),
      g.longitude(c),
      g.latitude(c),
      g.distance!(c, v),
      adapter.geography.withinDistance(c, v, c),
      adapter.geography.fromText(c),
      adapter.geography.asGeoJson(c),
    ].map(render)
  ).toEqual([
    "ST_GEOGPOINT(c, v)",
    "ST_X(c)",
    "ST_Y(c)",
    "ST_DISTANCE(c, v)",
    "ST_DWITHIN(c, v, c)",
    "ST_GEOGFROMTEXT(c)",
    "ST_ASGEOJSON(c)",
  ]);
  expect(
    render(
      g.withinPolygon!(c, {
        outer: [
          { longitude: 0, latitude: 0 },
          { longitude: 1, latitude: 0 },
          { longitude: 1, latitude: 1 },
        ],
        holes: [],
      })
    )
  ).toContain("ST_INTERSECTS");
});

it("renders windowed relation pages, distinct, set operations and explicit refusals", () => {
  const r = adapter.relations;
  expect(render(r.rank([c], v))).toContain("PARTITION BY c ORDER BY v");
  expect(render(r.rank([c], undefined))).toContain("ORDER BY 1");
  expect(render(r.qualify(c, v))).toBe("SELECT * FROM (c) WHERE v");
  expect(render(r.row([["value", c]]))).toBe("STRUCT(c AS `value`)");
  expect(render(r.emptyArray())).toBe("[]");
  expect(render(r.arrayAgg(c, v))).toBe("ARRAY_AGG(c ORDER BY v)");
  expect(render(r.first(r.arrayAgg(c, undefined)))).toBe(
    "(ARRAY_AGG(c))[SAFE_OFFSET(0)]"
  );
  expect(
    render(adapter.operators.eq(c, adapter.arrays.value(["one"])))
  ).toContain("TO_JSON_STRING(ARRAY(");
  expect(render(adapter.operators.eq(c, v))).toBe("c = v");
  expect(render(r.pointObject(c))).toContain("JSON_OBJECT");
  const { select } = getAdapterInternals(adapter);
  const parts = { columns: c, from: v };
  expect(render(select({ ...parts, offset: c }))).toContain(
    "LIMIT 9223372036854775807 OFFSET c"
  );
  expect(
    render(select({ ...parts, distinct: c, distinctColumnAliases: ["c"] }))
  ).toContain("ROW_NUMBER()");
  const set = adapter.setOperations;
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
  expect(() => select({ ...parts, forUpdate: true })).toThrow(
    FeatureNotSupportedError
  );
  expect(() => adapter.vector.l2()).toThrow(UnsupportedOperationError);
});
