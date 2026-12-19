/** GoogleSQL for reads. The driver owns the job and REST representation. */
import { FeatureNotSupportedError, UnsupportedOperationError } from "@errors";
import {
  type NativeTypeDeclaration,
  nativeTypeFor,
} from "@schema/scalars/native-types-core";
import { Sql, sql } from "@sql";
import { toDecimal } from "@validation/primitives/decimal-codec";
import { installAdapterInternals } from "../../adapter-internals";
import type { QueryParts } from "../../adapter-query-parts";
import {
  passThroughParseField,
  passThroughParseRelation,
  passThroughParseResult,
} from "../../adapter-result-parser";
import { createNamedConstraintIdentities } from "../../constraint-identity";
import {
  type DatabaseAdapter,
  installGeoPointSql,
  type TextMatch,
} from "../../database-adapter";
import { roundHalfEven, scaleUnitSql } from "../../shared/decimal-arithmetic";
import {
  createGeoPointCoordinatePredicates,
  geoPolygonJson,
} from "../../shared/geo-point";
import {
  assembleDistinctOnEmulation,
  assembleSelectQuery,
} from "../../shared/select-assembly";
import {
  createAggregateFunctions,
  createCastExpression,
  createCommonExpressions,
  createComparisonOperators,
  createCoreJoins,
  createCteBuilders,
  createDecimalSumOperandPrecision,
  createDirectionOrderBy,
  createExistenceOperators,
  createIdentifiers,
  createLogicalOperators,
  createMembershipOperators,
  createNativeNullsOrderBy,
  createNullOperators,
  createRangeOperators,
  createRawSql,
  createRelationFilters,
  createStandardClauses,
  createStandardLiterals,
  createSubqueries,
  identitySql,
  stringifyJson,
} from "../../shared/standard-sql";
import { quoteBigQuery } from "./identifiers";

function write(): never {
  throw new FeatureNotSupportedError(
    "bigquery",
    "write",
    "VibORM only reads BigQuery."
  );
}
function unsupported(): never {
  throw new UnsupportedOperationError(
    "BigQuery reads do not support lateral joins, recursive walks or vector distance.",
    { meta: { dialect: "bigquery" } }
  );
}

const INDEX = /^\d+$/;
function path(column: Sql, segments: string[]): Sql {
  let result = column;
  for (const segment of segments)
    result = sql`(${result})[${INDEX.test(segment) ? BigInt(segment) : segment}]`;
  return result;
}
const jsonString = (column: Sql, segments: string[]) =>
  sql`SAFE.STRING(${path(column, segments)})`;
const jsonValue = (value: unknown) => sql`PARSE_JSON(${stringifyJson(value)})`;
const jsonObject = (pairs: [string, Sql][]) =>
  sql`JSON_OBJECT(${sql.join(
    pairs.map(([name, value]) => sql`${name}, ${value}`),
    ", "
  )})`;
const matches: Record<TextMatch, (column: Sql, value: Sql) => Sql> = {
  contains: (column, value) => sql`STRPOS(${column}, ${value}) > 0`,
  startsWith: (column, value) => sql`STARTS_WITH(${column}, ${value})`,
  endsWith: (column, value) => sql`ENDS_WITH(${column}, ${value})`,
};
const longitude = (point: Sql) => sql`ST_X(${point})`;
const latitude = (point: Sql) => sql`ST_Y(${point})`;
const civil = (native: NativeTypeDeclaration | undefined) =>
  nativeTypeFor(native, "bigquery")?.type === "DATETIME";
const TEMPORAL = { date: "DATE", datetime: "TIMESTAMP", time: "TIME" };
const sum = (column: Sql) => sql`SUM(CAST(${column} AS BIGNUMERIC))`;
const RADIX = sql.raw("BIGNUMERIC '10000000000000000000'");

// Split each value at 10^19 before summing so neither the high sum
// (<= n * 5.79e19) nor the combined remainder (< 2n * 10^19) overflows
// BIGNUMERIC for any INT64 row count, then divide out the exact remainder
// so rounding half-to-even is exact at every scale up to 38.
const decimalAvg: DatabaseAdapter["aggregates"]["decimalAvg"] = (
  column,
  { scale }
) => {
  const value = sql`CAST(${column} AS BIGNUMERIC)`;
  const unit = sql`BIGNUMERIC '${scaleUnitSql(scale)}'`;
  const high = sql`SUM(DIV(${value}, ${RADIX}))`;
  const low = sql`SUM(MOD(${value}, ${RADIX}))`;
  const count = sql`NULLIF(COUNT(${column}), 0)`;
  const mixed = sql`(MOD(${high}, ${count}) * ${RADIX} + ${low})`;
  const step = sql`(${count} * ${unit})`;
  const remainder = sql`MOD(${mixed}, ${step})`;
  const truncated = sql`(DIV(${high}, ${count}) * ${RADIX} + (${mixed} - ${remainder}) / ${count})`;
  return roundHalfEven(
    truncated,
    remainder,
    step,
    sql`MOD(${truncated}, 2 * ${unit})`,
    unit
  );
};
// GoogleSQL has no array equality operator. Preserve the list operand
// until comparison so scalar equality keeps its native type and semantics.
class ListOperand extends Sql {}
const listValue: DatabaseAdapter["arrays"]["value"] = (
  values,
  temporal,
  native
) => {
  if (!values.length) return new ListOperand(["ARRAY<STRING>[]"], []);
  if (!temporal) return new ListOperand(["", ""], [values]);
  const converted =
    temporal === "datetime" && civil(native)
      ? "DATETIME(CAST(x AS TIMESTAMP), 'UTC')"
      : `CAST(x AS ${TEMPORAL[temporal]})`;
  return new ListOperand(
    [`ARRAY(SELECT ${converted} FROM UNNEST(`, ") x WITH OFFSET i ORDER BY i)"],
    [values]
  );
};
// ARRAY(subquery) collapses NULL to [], and TO_JSON_STRING turns NULL
// into the string "null". Guard the column before either conversion.
const stringList = (column: Sql) =>
  sql`ARRAY(SELECT CAST(x AS STRING) FROM UNNEST(${column}) x WITH OFFSET i ORDER BY i)`;

const exactList = (column: Sql) =>
  sql`IF(${column} IS NULL, NULL, ${stringList(column)})`;

// TO_JSON encodes SQL NULL as JSON null, which IFNULL cannot replace.
const arrayAgg = (value: Sql) =>
  sql`IF(COUNT(*) = 0, JSON_ARRAY(), TO_JSON(ARRAY_AGG(${value})))`;

export class BigQueryAdapter implements DatabaseAdapter {
  declare readonly namespace: string;
  declare readonly projectId: string;
  readonly identifiers: DatabaseAdapter["identifiers"];
  constructor(projectId: string, dataset: string) {
    Object.defineProperties(this, {
      namespace: { value: dataset, enumerable: true },
      projectId: { value: projectId, enumerable: true },
    });
    const names = createIdentifiers(
      quoteBigQuery,
      dataset,
      this.capabilities.namesQualifiedColumns
    );
    const project = names.escape(projectId);
    this.identifiers = {
      ...names,
      table: (name, alias) => sql`${project}.${names.table(name, alias)}`,
    };
    installGeoPointSql(this, {
      longitude,
      latitude,
      ...createGeoPointCoordinatePredicates(
        longitude,
        latitude,
        this.operators
      ),
      value: (x, y) => sql`ST_GEOGPOINT(${x}, ${y})`,
      withinPolygon: (point, polygon) =>
        sql`ST_INTERSECTS(${point}, ST_GEOGFROMGEOJSON(${geoPolygonJson(polygon)}))`,
      distance: (left, right) => sql`ST_DISTANCE(${left}, ${right})`,
    });
    installAdapterInternals(this, {
      batchRefs: { setup: write, cleanup: write, store: write, read: write },
      constraints: createNamedConstraintIdentities(write),
      select: this.#select,
    });
  }

  raw = createRawSql();
  literals: DatabaseAdapter["literals"] = {
    ...createStandardLiterals(),
    true: () => sql.raw("TRUE"),
    false: () => sql.raw("FALSE"),
    dateTime: (iso, native) =>
      iso.length === 10
        ? sql`DATE(${iso})`
        : civil(native)
          ? sql`DATETIME(${new Date(iso)}, 'UTC')`
          : sql`${new Date(iso)}`,
    time: (iso) => sql`CAST(${iso} AS TIME)`,
    decimal: (canonical) => sql`${toDecimal(canonical)}`,
    id: (physical) => sql`${physical}`,
    json: jsonValue,
  };
  operators = {
    ...createComparisonOperators(),
    ...createMembershipOperators(),
    ...createNullOperators(),
    ...createRangeOperators(),
    ...createLogicalOperators(this.literals.true, this.literals.false),
    ...createExistenceOperators(),
    eq: (left: Sql, right: Sql) =>
      right instanceof ListOperand
        ? sql`IF(${left} IS NULL, NULL, TO_JSON_STRING(${stringList(left)}) = TO_JSON_STRING(${stringList(right)}))`
        : sql`${left} = ${right}`,
    containsText: matches.contains,
    startsWithText: matches.startsWith,
    endsWithText: matches.endsWith,
    startsWithPrefix: (column: Sql, value: string) =>
      matches.startsWith(column, sql`${value}`),
    insensitiveText: (kind: TextMatch, column: Sql, value: Sql) =>
      matches[kind](sql`LOWER(${column})`, sql`LOWER(${value})`),
    exactTextEq: createComparisonOperators().eq,
    exactTextIn: createMembershipOperators().in,
    regexpContains: (column: Sql, pattern: Sql) =>
      sql`REGEXP_CONTAINS(${column}, ${pattern})`,
  };
  expressions: DatabaseAdapter["expressions"] = {
    ...createCommonExpressions(),
    caseSensitiveText: identitySql,
    caseFold: (expr) => sql`LOWER(${expr})`,
    concat: (...parts) =>
      parts.length ? sql`CONCAT(${sql.join(parts, ", ")})` : sql.raw("''"),
    greatest: (...parts) => sql`GREATEST(${sql.join(parts, ", ")})`,
    least: (...parts) => sql`LEAST(${sql.join(parts, ", ")})`,
    integerDivide: (left, right) => sql`DIV(${left}, ${right})`,
    decimalCast: (expr) => sql`CAST(${expr} AS BIGNUMERIC)`,
    idCast: (expr, representation) =>
      representation === "bytes"
        ? sql`FROM_HEX(${expr})`
        : sql`CAST(${expr} AS STRING)`,
    cast: createCastExpression({
      text: "STRING",
      integer: "INT64",
      bigint: "INT64",
      float: "FLOAT64",
      numeric: "FLOAT64",
      boolean: "BOOL",
    }),
    blobToHex: (expr) => sql`TO_HEX(${expr})`,
  };
  aggregates: DatabaseAdapter["aggregates"] = {
    ...createAggregateFunctions("CAST('inf' AS FLOAT64)"),
    // Floating sums use numberSum, including in HAVING and ORDER BY.
    sum,
    decimalAvg,
    decimalSumOperandPrecision: createDecimalSumOperandPrecision(77),
  };
  json: DatabaseAdapter["json"] = {
    equals: (left, right) =>
      sql`TO_JSON_STRING(${left}) = TO_JSON_STRING(${right})`,
    boolean: identitySql,
    document: identitySql,
    number: identitySql,
    object: jsonObject,
    objectFromColumns: jsonObject,
    array: (items) => sql`JSON_ARRAY(${sql.join(items, ", ")})`,
    emptyArray: () => sql.raw("JSON_ARRAY()"),
    agg: arrayAgg,
    extract: path,
    extractText: (column, segments) =>
      sql`JSON_VALUE(${path(column, segments)})`,
    numberAtPath: (column, segments) =>
      sql`SAFE.FLOAT64(${path(column, segments)})`,
    stringAtPath: jsonString,
    foldableStringAtPath: jsonString,
    contains: (target, value) =>
      sql`(JSON_TYPE(${target}) = 'array' AND NOT EXISTS (SELECT 1 FROM UNNEST(JSON_QUERY_ARRAY(${value})) x WHERE NOT EXISTS (SELECT 1 FROM UNNEST(JSON_QUERY_ARRAY(${target})) y WHERE TO_JSON_STRING(x) = TO_JSON_STRING(y))))`,
    lastElement: (target) =>
      sql`ARRAY_REVERSE(JSON_QUERY_ARRAY(${target}))[SAFE_OFFSET(0)]`,
    value: jsonValue,
  };
  arrays: DatabaseAdapter["arrays"] = {
    literal: (items) => sql`[${sql.join(items, ", ")}]`,
    value: listValue,
    enumValue: listValue,
    // The engine binds decimal and bigint list members as exact text.
    has: (column, value) =>
      sql`(${column} IS NOT NULL AND CAST(${value} AS STRING) IN UNNEST(${stringList(column)}))`,
    hasEvery: (column, values) =>
      sql`(${column} IS NOT NULL AND NOT EXISTS (SELECT 1 FROM UNNEST(${values}) x WHERE CAST(x AS STRING) NOT IN UNNEST(${stringList(column)})))`,
    hasSome: (column, values) =>
      sql`(${column} IS NOT NULL AND EXISTS (SELECT 1 FROM UNNEST(${values}) x WHERE CAST(x AS STRING) IN UNNEST(${stringList(column)})))`,
    isEmpty: (column) => sql`IFNULL(ARRAY_LENGTH(${column}), 0) = 0`,
    exactNumericProjection: exactList,
    length: (column) => sql`ARRAY_LENGTH(${column})`,
    get: (column, index) => sql`(${column})[SAFE_OFFSET(${index})]`,
    push: write,
    set: write,
  };
  orderBy = { ...createDirectionOrderBy(), ...createNativeNullsOrderBy() };
  relations = {
    rank: (partition: readonly Sql[], order: Sql | undefined) =>
      sql`ROW_NUMBER() OVER (PARTITION BY ${sql.join(partition, ", ")} ORDER BY ${order ?? sql.raw("1")})`,
    qualify: (page: Sql, condition: Sql) =>
      sql`SELECT * FROM (${page}) WHERE ${condition}`,
    // Keep nested schema.fields intact through the REST boundary.
    // Typeless GoogleSQL STRUCT drops field names without an explicit AS alias.
    row: (members: [string, Sql][]) =>
      sql`STRUCT(${sql.join(
        members.map(
          ([name, value]) => sql`${value} AS ${this.identifiers.escape(name)}`
        ),
        ", "
      )})`,
    emptyArray: () => sql.raw("[]"),
    arrayAgg: (value: Sql, order?: Sql) =>
      sql`ARRAY_AGG(${value}${order ? sql` ORDER BY ${order}` : sql.empty})`,
    first: (array: Sql) => sql`(${array})[SAFE_OFFSET(0)]`,
    vectorText: unsupported,
    pointObject: (point: Sql) =>
      sql`IF(${point} IS NULL, NULL, JSON_OBJECT('longitude', ST_X(${point}), 'latitude', ST_Y(${point})))`,
  };
  geography = {
    withinDistance: (left: Sql, right: Sql, distance: Sql) =>
      sql`ST_DWITHIN(${left}, ${right}, ${distance})`,
    fromText: (wkt: Sql) => sql`ST_GEOGFROMTEXT(${wkt})`,
    asGeoJson: (point: Sql) => sql`ST_ASGEOJSON(${point})`,
  };
  noLimitValue = sql.raw("9223372036854775807");
  clauses = createStandardClauses();
  filters = createRelationFilters();
  subqueries = createSubqueries(quoteBigQuery);
  readonly #select = (parts: QueryParts): Sql => {
    if (parts.forUpdate) write();
    return parts.distinct
      ? assembleDistinctOnEmulation(
          parts,
          parts.distinct,
          this.identifiers.escape,
          this.noLimitValue
        )
      : assembleSelectQuery(parts, {
          forUpdate: "omit",
          noLimitValue: this.noLimitValue,
        });
  };
  cte = { ...createCteBuilders(quoteBigQuery), recursive: unsupported };
  set = {
    assign: write,
    increment: write,
    decrement: write,
    multiply: write,
    divide: write,
    push: write,
    unshift: write,
  };
  mutations: DatabaseAdapter["mutations"] = {
    skipDuplicatesStrategy: "recoverableUniqueError",
    insert: write,
    insertAbsent: write,
    insertDefault: write,
    update: write,
    updateFrom: write,
    delete: write,
    returning: write,
    onConflict: write,
    onConflictUpdate: write,
    skipDuplicates: write,
  };
  assertions = { exists: write, notExists: write };
  lastInsertId = write;
  capabilities: DatabaseAdapter["capabilities"] = {
    namesQualifiedColumns: true,
    supportsReturning: false,
    supportsCteWithMutations: false,
    supportsFullOuterJoin: true,
    supportsLateralJoins: false,
    supportsVector: false,
    supportsUpsertWhere: false,
    supportsTargetedUpsert: false,
    supportsMutationTargetInSubquery: false,
    supportsMutationRowLimit: false,
    supportsRowLocks: false,
  };
  joins = {
    ...createCoreJoins(),
    full: (table: Sql, condition: Sql) =>
      sql`FULL OUTER JOIN ${table} ON ${condition}`,
    lateral: unsupported,
    lateralLeft: unsupported,
  };
  setOperations: DatabaseAdapter["setOperations"] = {
    union: (...queries) => sql.join(queries, " UNION DISTINCT "),
    unionAll: (...queries) => sql.join(queries, " UNION ALL "),
    intersect: (...queries) => sql.join(queries, " INTERSECT DISTINCT "),
    except: (left, right) => sql`${left} EXCEPT DISTINCT ${right}`,
  };
  vector = {
    literal: unsupported,
    l2: unsupported,
    cosine: unsupported,
    ip: unsupported,
  };
  result = {
    parseResult: passThroughParseResult,
    parseRelation: passThroughParseRelation,
    parseField: passThroughParseField,
  };
}
