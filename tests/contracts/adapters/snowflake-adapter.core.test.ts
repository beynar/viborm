import { getAdapterInternals } from "@adapters/adapter-internals";
import type { DatabaseAdapter } from "@adapters/database-adapter";
import {
  normalizeSnowflakeTime,
  normalizeSnowflakeTimestamp,
  SnowflakeAdapter,
  snowflakeString,
} from "@adapters/databases/snowflake/snowflake-adapter";
import { FeatureNotSupportedError, UnsupportedOperationError } from "@errors";
import { sql } from "@sql";
import { describe, expect, it } from "vitest";

const render = (fragment: { toStatement(): string }) => fragment.toStatement();

describe("SnowflakeAdapter SQL contracts", () => {
  it("validates namespace and escapes string literals", () => {
    expect(() => new SnowflakeAdapter("")).toThrow(TypeError);
    expect(() => new SnowflakeAdapter(42 as unknown as string)).toThrow(
      TypeError
    );
    expect(new SnowflakeAdapter("ANALYTICS").namespace).toBe("ANALYTICS");
    expect(snowflakeString("a\\b'c")).toBe("'a\\\\b\\'c'");
  });

  it("normalizes Snowflake time and timestamp text", () => {
    expect(normalizeSnowflakeTime("12:34:56")).toBe("12:34:56");
    expect(normalizeSnowflakeTime("12:34:56.120000000")).toBe("12:34:56.12");
    expect(normalizeSnowflakeTime("12:34:56.000000000")).toBe("12:34:56");

    expect(normalizeSnowflakeTimestamp("not-a-ts")).toBe("not-a-ts");
    expect(normalizeSnowflakeTimestamp("2024-01-02 03:04:05")).toBe(
      "2024-01-02T03:04:05Z"
    );
    expect(
      normalizeSnowflakeTimestamp("2024-01-02 03:04:05.123456789 -0800")
    ).toBe("2024-01-02T03:04:05.123456-0800");
  });

  it("renders literals, operators, expressions, aggregates, and geo-point SQL", () => {
    const adapter = new SnowflakeAdapter();
    const col = sql.raw('"c"');
    const val = sql.raw('"v"');
    const dec = { precision: 10, scale: 2 };

    // Literals
    expect(render(adapter.literals.dateTime("2024-01-02T00:00:00.000Z"))).toBe(
      "?"
    );
    expect(render(adapter.literals.true())).toBe("TRUE");
    expect(render(adapter.literals.false())).toBe("FALSE");
    expect(render(adapter.literals.json({ a: 1 }))).toContain("PARSE_JSON");
    expect(render(adapter.literals.decimal("12.34", dec))).toContain(
      "NUMBER(10,2)"
    );
    expect(() =>
      adapter.literals.decimal("12.34", { precision: 40, scale: 38 })
    ).toThrow(UnsupportedOperationError);
    expect(() =>
      adapter.literals.decimal("9".repeat(37), { precision: 38, scale: 2 })
    ).toThrow(UnsupportedOperationError);
    expect(render(adapter.literals.id("abc"))).toBe("?");

    // Operators
    expect(render(adapter.operators.containsText(col, val))).toBe(
      'CONTAINS("c", "v")'
    );
    expect(render(adapter.operators.startsWithText(col, val))).toBe(
      'STARTSWITH("c", "v")'
    );
    expect(render(adapter.operators.endsWithText(col, val))).toBe(
      'ENDSWITH("c", "v")'
    );
    expect(
      render(adapter.operators.insensitiveText("contains", col, val))
    ).toBe('CONTAINS(LOWER("c"), LOWER("v"))');
    expect(render(adapter.operators.startsWithPrefix(col, "ab%_"))).toContain(
      "ESCAPE '\\\\'"
    );
    expect(render(adapter.operators.exactTextEq(col, val))).toBe('"c" = "v"');
    expect(render(adapter.operators.exactTextIn(col, val))).toBe('"c" IN "v"');
    expect(render(adapter.operators.in(col, val))).toBe('"c" IN "v"');
    expect(render(adapter.operators.notIn(col, val))).toBe('"c" NOT IN "v"');

    // Expressions
    expect(render(adapter.expressions.caseSensitiveText(col))).toBe('"c"');
    expect(render(adapter.expressions.caseFold(col))).toBe('LOWER("c")');
    expect(render(adapter.expressions.concat())).toBe("''");
    expect(render(adapter.expressions.concat(col))).toBe('"c"');
    expect(render(adapter.expressions.concat(col, val))).toBe('("c" || "v")');
    expect(render(adapter.expressions.greatest(col, val))).toBe(
      'GREATEST("c", "v")'
    );
    expect(render(adapter.expressions.least(col, val))).toBe('LEAST("c", "v")');
    expect(render(adapter.expressions.integerDivide(col, val))).toContain(
      "MOD("
    );
    expect(render(adapter.expressions.decimalCast(col, dec))).toContain(
      "NUMBER(10,2)"
    );
    expect(render(adapter.expressions.idCast(col, "bytes"))).toBe(
      "TO_BINARY(\"c\", 'HEX')"
    );
    expect(render(adapter.expressions.idCast(col, "text"))).toBe(
      'CAST("c" AS VARCHAR)'
    );
    expect(render(adapter.expressions.cast(col, "bigint"))).toBe(
      'CAST("c" AS NUMBER(38,0))'
    );
    expect(render(adapter.expressions.blobToHex(col))).toBe(
      'HEX_ENCODE("c", 0)'
    );

    // Aggregates
    expect(render(adapter.aggregates.avg(col))).toBe('CAST(AVG("c") AS FLOAT)');
    expect(render(adapter.aggregates.min(col))).toBe('MIN("c")');
    expect(render(adapter.aggregates.min(col, true))).toBe('BOOLAND_AGG("c")');
    expect(render(adapter.aggregates.max(col))).toBe('MAX("c")');
    expect(render(adapter.aggregates.max(col, true))).toBe('BOOLOR_AGG("c")');
    expect(render(adapter.aggregates.decimalAvg(col, dec))).toContain("MOD(");

    // GeoPoint
    const geo = (adapter as DatabaseAdapter).geoPoint!;
    expect(render(geo.value(col, val))).toBe('ST_MAKEPOINT("c", "v")');
    expect(render(geo.longitude(col))).toBe('ST_X("c")');
    expect(render(geo.latitude(col))).toBe('ST_Y("c")');
    expect(
      render(
        geo.withinPolygon!(col, {
          outer: [
            { longitude: 0, latitude: 0 },
            { longitude: 1, latitude: 0 },
            { longitude: 1, latitude: 1 },
          ],
          holes: [],
        })
      )
    ).toContain("ST_INTERSECTS");
    expect(render(geo.distance!(col, val))).toContain("ASIN(SQRT(");
  });

  it("renders JSON, array, orderBy, relation, select, vector, and join SQL and refuses writes", () => {
    const adapter = new SnowflakeAdapter();
    const col = sql.raw('"c"');
    const val = sql.raw('"v"');

    // JSON
    expect(render(adapter.json.equals(col, val))).toBe('("c") = ("v")');
    expect(render(adapter.json.boolean(col))).toBe('"c"');
    expect(render(adapter.json.document(col))).toBe('"c"');
    expect(render(adapter.json.number(col))).toBe('TO_VARCHAR("c")');
    expect(render(adapter.json.object([]))).toBe("OBJECT_CONSTRUCT()");
    expect(render(adapter.json.object([["k", col]]))).toContain(
      "OBJECT_CONSTRUCT_KEEP_NULL('k'"
    );
    expect(render(adapter.json.array([col]))).toContain("ARRAY_CONSTRUCT");
    expect(render(adapter.json.emptyArray())).toBe("ARRAY_CONSTRUCT()");
    expect(render(adapter.json.agg(col))).toContain("ARRAY_AGG");
    expect(render(adapter.json.extract(col, []))).toBe('"c"');
    expect(render(adapter.json.extract(col, ["a", "0"]))).toBe(
      "(\"c\")['a'][0]"
    );
    expect(render(adapter.json.extractText(col, ["a"]))).toContain(
      "TO_VARCHAR"
    );
    expect(render(adapter.json.numberAtPath(col, ["a"]))).toContain(
      "AS_DOUBLE"
    );
    expect(render(adapter.json.stringAtPath(col, ["a"]))).toContain("TYPEOF(");
    expect(render(adapter.json.contains(col, val))).toContain("IS_ARRAY");
    expect(render(adapter.json.lastElement(col))).toContain("ARRAY_SIZE");
    expect(render(adapter.json.value({ x: 1 }))).toContain("PARSE_JSON");

    // Arrays
    expect(render(adapter.arrays.literal([col]))).toContain("ARRAY_CONSTRUCT");
    expect(render(adapter.arrays.value([1, 2]))).toContain("::ARRAY");
    expect(render(adapter.arrays.enumValue(["a"]))).toContain("::ARRAY");
    expect(render(adapter.arrays.has(col, val))).toContain("ARRAYS_OVERLAP");
    expect(render(adapter.arrays.hasEvery(col, val))).toContain("ARRAY_EXCEPT");
    expect(render(adapter.arrays.hasSome(col, val))).toContain(
      "ARRAYS_OVERLAP"
    );
    expect(render(adapter.arrays.isEmpty(col))).toContain("ARRAY_SIZE");
    expect(render(adapter.arrays.exactNumericProjection(col))).toContain(
      "TRANSFORM("
    );
    expect(render(adapter.arrays.length(col))).toBe('ARRAY_SIZE("c")');
    expect(render(adapter.arrays.get(col, val))).toBe('GET("c", "v")');
    expect(() => adapter.arrays.push(col, val)).toThrow(
      FeatureNotSupportedError
    );
    expect(() => adapter.arrays.set(col, val, col)).toThrow(
      FeatureNotSupportedError
    );

    // OrderBy
    expect(render(adapter.orderBy.nullsFirst(col, "asc"))).toBe(
      '"c" ASC NULLS FIRST'
    );
    expect(render(adapter.orderBy.nullsFirst(col, "desc"))).toBe(
      '"c" DESC NULLS FIRST'
    );
    expect(render(adapter.orderBy.nullsLast(col, "asc"))).toBe(
      '"c" ASC NULLS LAST'
    );
    expect(render(adapter.orderBy.nullsLast(col, "desc"))).toBe(
      '"c" DESC NULLS LAST'
    );

    // Relations
    expect(render(adapter.relations.rank([col], undefined))).toContain(
      "ORDER BY 1"
    );
    expect(render(adapter.relations.rank([col], val))).toContain(
      'ORDER BY "v"'
    );
    expect(render(adapter.relations.qualify(col, val))).toBe('"c" QUALIFY "v"');
    expect(render(adapter.relations.arrayAgg(col, undefined))).toBe(
      'ARRAY_AGG("c")'
    );
    expect(render(adapter.relations.arrayAgg(col, val))).toContain(
      "WITHIN GROUP"
    );
    expect(render(adapter.relations.first(col))).toBe('GET("c", 0)');
    expect(render(adapter.relations.timestampText(col))).toContain(
      "TIMESTAMP_TZ"
    );
    expect(render(adapter.relations.dateText(col))).toContain("YYYY-MM-DD");
    expect(render(adapter.relations.timeText(col))).toContain("HH24:MI:SS.FF9");
    expect(render(adapter.relations.vectorText(col))).toContain(
      "ARRAY_TO_STRING"
    );
    expect(render(adapter.relations.pointObject(col))).toContain("ST_X(");

    // Joins and vectors
    expect(render(adapter.joins.full(col, val))).toBe(
      'FULL OUTER JOIN "c" ON "v"'
    );
    expect(() => adapter.joins.lateral(col, "x")).toThrow(
      UnsupportedOperationError
    );
    expect(() => adapter.joins.lateralLeft(col, "x")).toThrow(
      UnsupportedOperationError
    );
    expect(render(adapter.vector.literal([1, 2]))).toContain(
      "::VECTOR(FLOAT, 2)"
    );
    expect(render(adapter.vector.l2(col, val))).toBe(
      'VECTOR_L2_DISTANCE("c", "v")'
    );
    expect(render(adapter.vector.cosine(col, val))).toContain(
      "VECTOR_COSINE_SIMILARITY"
    );
    expect(render(adapter.vector.ip(col, val))).toBe(
      '-VECTOR_INNER_PRODUCT("c", "v")'
    );

    const internals = getAdapterInternals(adapter);
    expect(() => internals.constraints.primaryKey("orders", ["id"])).toThrow(
      FeatureNotSupportedError
    );
    expect(
      render(
        internals.select({
          columns: sql.raw('"id"'),
          from: sql.raw('"t"'),
        })
      )
    ).toContain('SELECT "id" FROM "t"');
    expect(
      render(
        internals.select({
          columns: sql.raw('"id"'),
          from: sql.raw('"t"'),
          distinct: sql.raw('"id"'),
          distinctColumnAliases: ["id"],
        })
      )
    ).toContain("ROW_NUMBER()");

    // Refused read/write spellings
    expect(() => adapter.cte.recursive("r", col, val)).toThrow(
      UnsupportedOperationError
    );
    expect(() => adapter.set.assign(col, val)).toThrow(
      FeatureNotSupportedError
    );
    expect(() => adapter.set.multiply(col, val)).toThrow(
      FeatureNotSupportedError
    );
    expect(() => adapter.set.divide(col, val)).toThrow(
      FeatureNotSupportedError
    );
    expect(() => adapter.set.push(col, val)).toThrow(FeatureNotSupportedError);
    expect(() => adapter.set.unshift(col, val)).toThrow(
      FeatureNotSupportedError
    );
    expect(() => adapter.assertions.exists(col)).toThrow(
      FeatureNotSupportedError
    );
    expect(() => adapter.assertions.notExists(col)).toThrow(
      FeatureNotSupportedError
    );
    expect(() => adapter.mutations.insert(col, ["c"], [[val]])).toThrow(
      FeatureNotSupportedError
    );
    expect(() => adapter.mutations.insertDefault(col)).toThrow(
      FeatureNotSupportedError
    );
    expect(() => adapter.mutations.update(col, val)).toThrow(
      FeatureNotSupportedError
    );
    expect(() => adapter.mutations.delete(col)).toThrow(
      FeatureNotSupportedError
    );
    expect(() => adapter.mutations.returning(col)).toThrow(
      FeatureNotSupportedError
    );
    expect(() => adapter.mutations.onConflict(col, val)).toThrow(
      FeatureNotSupportedError
    );
    expect(() => adapter.mutations.onConflictUpdate(val)).toThrow(
      FeatureNotSupportedError
    );
    expect(() =>
      adapter.mutations.insertAbsent(col, ["c"], [[val]], ["c"])
    ).toThrow(FeatureNotSupportedError);
    expect(() => adapter.mutations.skipDuplicates("c")).toThrow(
      FeatureNotSupportedError
    );
    expect(() => adapter.lastInsertId()).toThrow(FeatureNotSupportedError);
    expect(() => internals.batchRefs.setup("b")).toThrow(
      FeatureNotSupportedError
    );
    expect(() => internals.batchRefs.cleanup("b")).toThrow(
      FeatureNotSupportedError
    );
    expect(() => internals.batchRefs.store("b", "k0", col)).toThrow(
      FeatureNotSupportedError
    );
    expect(() => internals.batchRefs.read("b", "k0")).toThrow(
      FeatureNotSupportedError
    );

    // Result parsing
    expect(adapter.result.parseRelation("raw", () => "parsed")).toBe("parsed");
    expect(
      adapter.result.parseField(
        "2024-01-02 03:04:05.120000000 -0800",
        "datetime",
        (v) => v
      )
    ).toBe("2024-01-02T03:04:05.120000-0800");
    expect(
      adapter.result.parseField("12:34:56.120000000", "time", (v) => v)
    ).toBe("12:34:56.12");
    expect(adapter.result.parseField(123, "int", () => "pass")).toBe("pass");
  });
});
