import { getAdapterInternals } from "@adapters/adapter-internals";
import type { DatabaseAdapter } from "@adapters/database-adapter";
import { BigQueryAdapter } from "@adapters/databases/bigquery/bigquery-adapter";
import { encodeBigQueryAlias } from "@adapters/databases/bigquery/identifiers";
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

it.each([
  0, 2, 37, 38,
])("rounds the exact two-limb average once without intermediate sum overflow at scale %i", (scale) => {
  const unit = scale
    ? `BIGNUMERIC '0.${"0".repeat(scale - 1)}1'`
    : "BIGNUMERIC '1'";
  const radix = "BIGNUMERIC '10000000000000000000'";
  const value = "CAST(c AS BIGNUMERIC)";
  const high = `SUM(DIV(${value}, ${radix}))`;
  const low = `SUM(MOD(${value}, ${radix}))`;
  const count = "NULLIF(COUNT(c), 0)";
  const mixed = `(MOD(${high}, ${count}) * ${radix} + ${low})`;
  const step = `(${count} * ${unit})`;
  const r = `MOD(${mixed}, ${step})`;
  const q = `(DIV(${high}, ${count}) * ${radix} + (${mixed} - ${r}) / ${count})`;
  const avg = render(
    adapter.aggregates.decimalAvg(c, { precision: 76, scale })
  );
  expect(avg).toBe(
    `(${q} + (CASE WHEN ABS(${r}) > ${step} - ABS(${r}) OR (ABS(${r}) = ${step} - ABS(${r}) AND MOD(${q}, 2 * ${unit}) <> 0) THEN (CASE WHEN ${r} < 0 THEN -${unit} ELSE ${unit} END) ELSE 0 END))`
  );
});

it("evaluates the two-limb BIGNUMERIC average without overflow across extreme sums and ties", () => {
  // Exact 256-bit BIGNUMERIC arithmetic at fixed scale 38 (matching GoogleSQL).
  const S38 = 10n ** 38n;
  const RADIX = 10n ** 19n * S38;
  const checked = (n: bigint) => {
    if (BigInt.asIntN(256, n) !== n)
      throw new RangeError("BIGNUMERIC overflow");
    return n;
  };
  const evalTwoLimb = (xs: bigint[], scale: number): bigint => {
    const unit = 10n ** BigInt(38 - scale);
    let high = 0n;
    let low = 0n;
    for (const x of xs) {
      checked(x);
      high = checked(high + (x / RADIX) * S38);
      low = checked(low + (x % RADIX));
    }
    const n = BigInt(xs.length);
    const qH = checked((high / (n * S38)) * S38);
    const rH = checked(high % (n * S38));
    const mixed = checked((rH * RADIX) / S38 + low);
    const step = checked(n * unit);
    const rem = checked(mixed % step);
    const trunc = checked((qH * RADIX) / S38 + (mixed - rem) / n);
    const absR = rem < 0n ? -rem : rem;
    const parity = trunc % (2n * unit);
    const bump =
      absR > step - absR || (absR === step - absR && parity !== 0n)
        ? rem < 0n
          ? -unit
          : unit
        : 0n;
    return checked(trunc + bump);
  };
  const exactHalfEven = (xs: bigint[], scale: number): bigint => {
    const unit = 10n ** BigInt(38 - scale);
    const total = xs.reduce((a, b) => a + b, 0n);
    const n = BigInt(xs.length);
    const step = n * unit;
    const rem = total % step;
    const trunc = ((total - rem) / step) * unit;
    const absR = rem < 0n ? -rem : rem;
    const parity = trunc % (2n * unit);
    const bump =
      absR > step - absR || (absR === step - absR && parity !== 0n)
        ? rem < 0n
          ? -unit
          : unit
        : 0n;
    return trunc + bump;
  };

  // Sum exceeds BIGNUMERIC (~5.7896e38): two rows of 4e38 sum to 8e38.
  const fourE38 = 4n * 10n ** 38n * S38;
  expect(evalTwoLimb([fourE38, fourE38], 0)).toBe(fourE38);
  expect(evalTwoLimb([-fourE38, -fourE38], 0)).toBe(-fourE38);
  // Half-even ties above the BIGNUMERIC sum ceiling.
  expect(evalTwoLimb([fourE38, fourE38 + S38], 0)).toBe(fourE38);
  expect(evalTwoLimb([fourE38 + S38, fourE38 + 2n * S38], 0)).toBe(
    fourE38 + 2n * S38
  );
  // Opposite-sign limbs & scale-37 / scale-38 ties.
  for (const [scale, samples] of [
    [0, [RADIX, -3n * S38]],
    [0, [RADIX, -S38]],
    [0, [-RADIX, 3n * S38]],
    [37, [10n, 10n, 10n, 10n, 10n, 10n, 0n, 0n, 0n, 0n, 0n]],
    [37, [10n, 0n]],
    [37, [30n, 0n]],
    [38, [-1n, -2n]],
    [38, [fourE38 + 1n, fourE38 + 2n]],
    [38, [-fourE38 - 1n, -fourE38 - 2n]],
  ] as const) {
    expect(evalTwoLimb([...samples], scale)).toBe(
      exactHalfEven([...samples], scale)
    );
  }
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
  // Qualified page columns whose names already match still need explicit AS
  // aliases so GoogleSQL STRUCT members are never anonymous.
  expect(
    render(
      r.row([
        ["created", adapter.identifiers.column("q1", "created")],
        ["0viborm_gate:0", adapter.identifiers.column("q1", "0viborm_gate:0")],
      ])
    )
  ).toBe(
    "STRUCT(`q1`.`created` AS `created`, `q1`.`0viborm_gate:0` AS `0viborm_gate:0`)"
  );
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

const ENCODED_ALIAS = /^__vba_[0-9a-f]+$/;
it("encodes non-GoogleSQL and prefix-colliding aliases case-insensitively without colliding with internal names", () => {
  expect(encodeBigQueryAlias("plain_1")).toBe("plain_1");
  const forcedLower = encodeBigQueryAlias("b", true);
  const forcedUpper = encodeBigQueryAlias("B", true);
  expect(forcedLower).toMatch(ENCODED_ALIAS);
  expect(forcedUpper).toMatch(ENCODED_ALIAS);
  expect(forcedLower.toLowerCase()).not.toBe(forcedUpper.toLowerCase());
  const access = encodeBigQueryAlias("$access");
  const mixed = encodeBigQueryAlias(access.toUpperCase());
  const samples = [
    "$access",
    "0viborm_gate:0",
    "__vba_custom",
    "__vba_k0",
    "__vba_o0",
    "__vba_rn",
    "__VBA_RN",
    access.toUpperCase(),
    "é",
  ];
  const encoded = samples.map((name) => encodeBigQueryAlias(name));
  for (const alias of encoded) expect(alias).toMatch(ENCODED_ALIAS);
  expect(mixed.toLowerCase()).not.toBe(access.toLowerCase());
  const lower = new Set([
    ...encoded.map((alias) => alias.toLowerCase()),
    "__vba_k0",
    "__vba_o0",
    "__vba_rn",
    "__vba_v",
  ]);
  expect(lower.size).toBe(encoded.length + 4);
});
