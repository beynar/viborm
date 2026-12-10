import {
  QueryError,
  UnsupportedOperationError,
  VibORMErrorCode,
} from "@errors";
import {
  type NativeTypeDeclaration,
  nativeTypeFor,
} from "@schema/scalars/native-types";
import { idStorageOf } from "@schema/scalars/string/id-domain";
import { Sql, sql } from "@sql";
import type { TimeStep } from "@validation/model/args/time-step";
import { encodePostgresTemporal } from "@validation/primitives/datetime-physical-codec";
import {
  type DecimalDescriptor,
  decimalColumnType,
  encodePhysicalDecimal,
} from "@validation/primitives/decimal-codec";
import { GEO_POINT_EARTH_RADIUS_METERS } from "@validation/primitives/geo-area-codec";
import type { IdRepresentation } from "@validation/primitives/id-codec";
import { createIdentifierQuoter } from "../../../sql/identifiers";
import { JsonParameter } from "../../../sql/json-parameter";
import type {
  ArithmeticTarget,
  BatchReferenceSqlAdapter,
} from "../../adapter-core-types";
import { installAdapterInternals } from "../../adapter-internals";
import { installAdapterNamespace } from "../../adapter-namespace";
import type { QueryParts } from "../../adapter-query-parts";
import {
  passThroughParseField,
  passThroughParseRelation,
  passThroughParseResult,
} from "../../adapter-result-parser";
import { createNamedConstraintIdentities } from "../../constraint-identity";
import {
  type DatabaseAdapter,
  type GeoPointSql,
  installGeoPointSql,
  type PeriodSource,
  type PeriodSql,
  type PgVectorOptions,
  type TextMatch,
  type VectorOrderKey,
  type VectorSearchPlan,
  type VectorSearchTuning,
} from "../../database-adapter";
import { createOnConflictBatchRefs } from "../../shared/batch-refs";
import {
  type ExactIntegerArithmetic,
  logicalDecimalAverage,
  logicalDecimalDivide,
  logicalDecimalMultiply,
} from "../../shared/decimal-arithmetic";
import {
  createGeoPointCoordinatePredicates,
  geoBoundsIndexPolygons,
  geoPolygonJson,
} from "../../shared/geo-point";
import {
  assembleDistinctOnEmulation,
  assembleSelectQuery,
} from "../../shared/select-assembly";
import {
  bytesToHex,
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
  createInsertAbsent,
  createInsertStatement,
  createLateralJoins,
  createLogicalOperators,
  createMutationCommands,
  createNativeNullsOrderBy,
  createNullOperators,
  createNumericSetOperations,
  createOnConflictBuilders,
  createRangeOperators,
  createRawSql,
  createRelationFilters,
  createSetOperations,
  createStandardClauses,
  createStandardLiterals,
  createSubqueries,
  escapeLikeLiteral,
  identitySql,
  JSON_PATH_ARRAY_INDEX,
  pipeConcat,
} from "../../shared/standard-sql";
import { arrayLiteralText } from "./array-literal";
import { tsvectorFulltext } from "./fulltext/tsvector";
import type { PostgresFulltextEngine } from "./fulltext/types";

const quoteIdent = createIdentifierQuoter('"');
/**
 * The `LIKE` pattern matching `value` literally where `kind` says. A plain
 * string (a bare bound parameter) is escaped here and bound as the finished
 * pattern; any other operand (a column, a JSON path) is escaped by the server.
 */
function postgresLikePattern(kind: TextMatch, value: Sql): Sql {
  const head = kind === "startsWith" ? "" : "%";
  const tail = kind === "endsWith" ? "" : "%";
  const [literal, other] = value.values;
  if (
    value.strings.join("") === "" &&
    typeof literal === "string" &&
    other === undefined
  )
    return sql`${head + escapeLikeLiteral(literal) + tail}`;
  return sql`(${sql.raw(head && "'%' || ")}REPLACE(REPLACE(REPLACE(CAST(${value} AS TEXT), CHR(92), CHR(92) || CHR(92)), '%', CHR(92) || '%'), '_', CHR(92) || '_')${sql.raw(tail && " || '%'")})`;
}
const postgresLike =
  (kind: TextMatch) =>
  (column: Sql, value: Sql): Sql =>
    sql`${column} LIKE ${postgresLikePattern(kind, value)} ESCAPE '\\'`;

const jsonCallStrings = (fn: string, count: number): string[] => {
  const strings = [`${fn}(`];
  for (let at = 1; at < count; at++) strings.push(", ");
  strings.push(")");
  return strings;
};

/** The strings of `json_build_array` over `count` members, made once per count. */
const ARRAY_STRINGS: string[][] = [];
function postgresJsonArray(items: Sql[]): Sql {
  if (items.length === 0) return sql.raw`'[]'::json`;
  if (items.length <= 100) {
    const strings = (ARRAY_STRINGS[items.length] ??= jsonCallStrings(
      "json_build_array",
      items.length
    ));
    return new Sql(strings, items);
  }
  const chunks: Sql[] = [];
  for (let start = 0; start < items.length; start += 100) {
    const slice = items.slice(start, start + 100);
    chunks.push(
      new Sql(jsonCallStrings("jsonb_build_array", slice.length), slice)
    );
  }
  return sql`(${sql.join(chunks, " || ")})::json`;
}
function postgresJsonObject(pairs: [string, Sql][]): Sql {
  if (pairs.length === 0) return sql.raw`'{}'::json`;
  const chunks: Sql[] = [];
  const buildObject =
    pairs.length > 50 ? "jsonb_build_object" : "json_build_object";
  // PostgreSQL limits a function call to 100 arguments. Chunking preserves
  // the surrounding aggregate scope, unlike moving values into a subquery.
  for (let start = 0; start < pairs.length; start += 50) {
    // One fragment per call, each key its parameter: a fragment per key,
    // the list of them and the function's name were as many more to make
    // and to walk for every object of every nested read.
    const strings: string[] = [];
    const values: unknown[] = [];
    for (let at = start; at < pairs.length && at < start + 50; at++) {
      const [key, value] = pairs[at]!;
      strings.push(at === start ? `${buildObject}(` : ", ", "::text, ");
      values.push(key, value);
    }
    strings.push(")");
    chunks.push(new Sql(strings, values));
  }
  return chunks.length === 1
    ? chunks[0]!
    : sql`(${sql.join(chunks, " || ")})::json`;
}
const POSTGRES_CONSTRAINTS = createNamedConstraintIdentities(
  (tableName) => `${tableName}_pkey`
);

/** An operand cast to the type its column holds: `uuid`, `NUMERIC(p,s)`. */
class CastParameter extends Sql {
  readonly type: string;
  constructor(value: unknown, type: string) {
    super(["CAST(", ` AS ${type})`], [value]);
    this.type = type;
  }
}

/** A value list bound as ONE array parameter: `= ANY(…)`, `<> ALL(…)`. */
class ArrayParameter extends Sql {}
const PARENTHESIZED_LIST = createStandardLiterals().list;

/**
 * engine-09: a list whose members are each one parameter — bare, or all cast
 * to one type — as one array parameter: PostgreSQL's own array text, typed by
 * the members' cast or, bare, by the compared column, as a list column's
 * parameter is. Any other list keeps a parameter per member.
 */
function arrayParameter(members: readonly Sql[]): ArrayParameter | undefined {
  const first = members[0];
  if (first === undefined) return;
  const type = first instanceof CastParameter ? first.type : undefined;
  const elements: string[] = [];
  for (const member of members) {
    const cast = member instanceof CastParameter ? member : undefined;
    const [head, tail, extra] = member.strings;
    if (
      cast?.type !== type ||
      (!cast && (head !== "" || tail !== "" || extra !== undefined))
    )
      return;
    const value = member.values[0];
    if (value instanceof Uint8Array) elements.push(`\\x${bytesToHex(value)}`);
    else if (
      typeof value === "string" ||
      typeof value === "number" ||
      typeof value === "bigint" ||
      typeof value === "boolean"
    )
      elements.push(String(value));
    else return;
  }
  const text = arrayLiteralText(elements);
  return type === undefined
    ? new ArrayParameter(["", ""], [text])
    : new ArrayParameter(["CAST(", ` AS ${type}[])`], [text]);
}

/**
 * `div`/`mod` rather than `/` and a hand-rolled remainder: both are exact on
 * `numeric` for any operand, including a fractional divisor, and `div`
 * truncates toward zero — which is what the half-even rule's quotient means.
 * `/` on numerics picks its own result scale and would round the last digit.
 */
const POSTGRES_INTEGERS: ExactIntegerArithmetic = {
  quotient: (n: Sql, d: Sql): Sql => sql`div(${n}, ${d})`,
  remainder: (n: Sql, d: Sql): Sql => sql`mod(${n}, ${d})`,
};

/** `date_trunc`'s field for each step: a closed table, never caller text. */
const PERIOD_FIELD: Readonly<Record<TimeStep, Sql>> = Object.freeze({
  day: sql.raw`'day'`,
  week: sql.raw`'week'`,
  month: sql.raw`'month'`,
  quarter: sql.raw`'quarter'`,
  year: sql.raw`'year'`,
});

/**
 * Whether the column stores an instant: declared with a zone, or a native
 * type PostgreSQL reads as `timestamptz` in any spelling — the rule the
 * PostgreSQL migration driver applies to the same column.
 */
const storesInstant = ({ withTimezone, nativeType }: PeriodSource): boolean => {
  const native = nativeTypeFor(nativeType, "pg")?.type.toLowerCase();
  return native === undefined
    ? withTimezone
    : native.includes("timestamptz") || native.includes("with time zone");
};

/** The two characters PostgreSQL reads structurally inside a quoted member. */

/**
 * PostgreSQL's own text spelling of one list, for a column whose element type
 * the driver cannot serialize.
 *
 * Every member is quoted, so a member that is empty, spells `NULL`, or holds a
 * brace, comma, quote or backslash is still exactly one member: those are the
 * only characters the server reads structurally, and quoting makes the reading
 * unambiguous without a per-member decision.
 */

const NON_TEXT_STRING_TYPE =
  /^(?:inet|cidr|macaddr8?|uuid|xml|tsvector|tsquery|bit|varbit)(?:\(|$)/i;

const pgAssert =
  (not: string) =>
  (query: Sql): Sql =>
    sql`SELECT 1 / CASE WHEN ${sql.raw(not)}EXISTS (${query}) THEN 1 ELSE 0 END AS "__viborm_assert__"`;

const PG_RAW = createRawSql();

const PG_PERIOD: PeriodSql = Object.freeze({
  of: (
    column: Sql,
    step: TimeStep,
    source: PeriodSource,
    zone: string
  ): Sql => {
    const wall = source.date
      ? sql`CAST(${column} AS TIMESTAMP)`
      : storesInstant(source)
        ? sql`(${column} AT TIME ZONE ${zone})`
        : column;
    return sql`CAST(date_trunc(${PERIOD_FIELD[step]}, ${wall}) AS DATE)`;
  },
  text: (period: Sql): Sql =>
    sql`to_char(CAST(${period} AS TIMESTAMP), 'YYYY-MM-DD BC')`,
});

const PG_PUBLIC_IDENTIFIERS = createIdentifiers(quoteIdent, "public", true);

const isTimeWithZone = (nativeType?: NativeTypeDeclaration): boolean => {
  const native = nativeTypeFor(nativeType, "pg")?.type.toLowerCase();
  return (
    native !== undefined &&
    (native.includes("timetz") || native.includes("with time zone"))
  );
};

const PG_LITERALS: DatabaseAdapter["literals"] = {
  ...createStandardLiterals(),
  dateTime: (iso: string): Sql => sql`${encodePostgresTemporal(iso)}`,
  time: (iso: string, nativeType?: NativeTypeDeclaration): Sql =>
    sql`${isTimeWithZone(nativeType) ? `${iso}+00` : iso}`,
  true: (): Sql => sql.raw`TRUE`,
  false: (): Sql => sql.raw`FALSE`,
  json: (v: unknown): Sql => sql`${JsonParameter.from(v)}`,
  decimal: (canonical: string, descriptor: DecimalDescriptor): Sql =>
    new CastParameter(
      encodePhysicalDecimal(canonical, descriptor, "text"),
      decimalColumnType("pg", descriptor)
    ),
  id: (physical: string | Uint8Array, representation: IdRepresentation): Sql =>
    representation === "uuid"
      ? new CastParameter(physical, "UUID")
      : sql`${physical}`,
  list: (values: Sql[]): Sql =>
    arrayParameter(values) ?? PARENTHESIZED_LIST(values),
};

const PG_EXPRESSIONS: DatabaseAdapter["expressions"] = {
  ...createCommonExpressions(),
  isNotNaN: (expr: Sql): Sql =>
    sql`(${expr} IS NOT NULL AND ${expr} <> 'NaN'::double precision)`,
  caseSensitiveText: (
    expr: Sql,
    nativeType?: NativeTypeDeclaration,
    textOperation = false
  ): Sql => {
    const type = nativeTypeFor(nativeType, "pg")?.type;
    if (!textOperation && type?.toLowerCase() === "xml")
      throw new UnsupportedOperationError(
        "PostgreSQL XML has no equality/order operator.",
        { meta: { dialect: "pg", scalarType: "string" } }
      );
    return textOperation && type && NON_TEXT_STRING_TYPE.test(type)
      ? sql`CAST(${expr} AS TEXT)`
      : expr;
  },
  normalizeTime: (expr: Sql, nativeType?: NativeTypeDeclaration): Sql =>
    isTimeWithZone(nativeType) ? sql`(${expr} AT TIME ZONE 'UTC')` : expr,
  caseFold(expr: Sql, nativeType?: NativeTypeDeclaration): Sql {
    return sql`LOWER(${this.caseSensitiveText(expr, nativeType, true)})`;
  },
  concat: pipeConcat,
  greatest: (...exprs: Sql[]): Sql => sql`GREATEST(${sql.join(exprs, ", ")})`,
  least: (...exprs: Sql[]): Sql => sql`LEAST(${sql.join(exprs, ", ")})`,
  integerDivide: (left: Sql, right: Sql): Sql => sql`(${left} / ${right})`,
  decimalCast: (expr: Sql, descriptor: DecimalDescriptor): Sql =>
    sql`CAST(${expr} AS ${sql.raw(decimalColumnType("pg", descriptor))})`,
  idCast: (expr: Sql, representation: IdRepresentation): Sql =>
    representation === "bytes"
      ? sql`decode(${expr}, 'hex')`
      : sql`CAST(${expr} AS ${sql.raw(
          representation === "uuid" ? "UUID" : "TEXT"
        )})`,
  cast: createCastExpression({
    text: "TEXT",
    integer: "INTEGER",
    bigint: "BIGINT",
    boolean: "BOOLEAN",
    numeric: "NUMERIC",
    float: "DOUBLE PRECISION",
  }),
  blobToHex: (expr: Sql): Sql => sql`encode(${expr}, 'hex')`,
};

const PG_BASE_OPERATORS = {
  ...createComparisonOperators(),
  containsText: postgresLike("contains"),
  startsWithText: postgresLike("startsWith"),
  endsWithText: postgresLike("endsWith"),
  in: (column: Sql, values: Sql): Sql =>
    values instanceof ArrayParameter
      ? sql`${column} = ANY(${values})`
      : sql`${column} IN ${values}`,
  notIn: (column: Sql, values: Sql): Sql =>
    values instanceof ArrayParameter
      ? sql`${column} <> ALL(${values})`
      : sql`${column} NOT IN ${values}`,
  ...createNullOperators(),
  ...createRangeOperators(),
  ...createLogicalOperators(PG_LITERALS.true, PG_LITERALS.false),
  ...createExistenceOperators(),
};

const PG_AGGREGATES: DatabaseAdapter["aggregates"] = {
  ...createAggregateFunctions("'Infinity'::float8"),
  min: (column: Sql, boolean = false): Sql =>
    boolean ? sql`BOOL_AND(${column})` : sql`MIN(${column})`,
  max: (column: Sql, boolean = false): Sql =>
    boolean ? sql`BOOL_OR(${column})` : sql`MAX(${column})`,
  decimalAvg: (column: Sql, descriptor: DecimalDescriptor): Sql =>
    logicalDecimalAverage(POSTGRES_INTEGERS, column, descriptor),
  decimalSumOperandPrecision: createDecimalSumOperandPrecision(1000),
};

const PG_NEGATIVE_ARRAY_INDEX = /^-\d+$/;

function pgJsonPathGuards(column: Sql, path: string[]): Sql | undefined {
  const guards: Sql[] = [];
  for (let i = 0; i < path.length; i++) {
    const segment = path[i]!;
    const isArrayIndex = JSON_PATH_ARRAY_INDEX.test(segment);
    const isNegativeIndex =
      !isArrayIndex && PG_NEGATIVE_ARRAY_INDEX.test(segment);
    if (!(isArrayIndex || isNegativeIndex)) continue;
    const parent =
      i === 0
        ? sql`(${column})::jsonb`
        : sql`(${column})::jsonb#>${path.slice(0, i)}::text[]`;
    guards.push(
      isArrayIndex
        ? sql`jsonb_typeof(${parent}) = 'array'`
        : sql`jsonb_typeof(${parent}) = 'object'`
    );
  }
  return guards.length > 0 ? sql.join(guards, " AND ") : undefined;
}

const PG_JSON: DatabaseAdapter["json"] = {
  equals: (left: Sql, right: Sql): Sql =>
    sql`(${left})::jsonb = (${right})::jsonb`,
  boolean: identitySql,
  document: identitySql,
  number: identitySql,
  object: postgresJsonObject,
  array: postgresJsonArray,
  emptyArray: (): Sql => sql.raw`'[]'::json`,
  agg: (expr: Sql): Sql => sql`COALESCE(json_agg(${expr}), '[]'::json)`,
  objectFromColumns: postgresJsonObject,
  extract: (column: Sql, path: string[]): Sql => {
    const raw = sql`(${column})::jsonb#>${path}::text[]`;
    const guard = pgJsonPathGuards(column, path);
    return guard ? sql`(CASE WHEN ${guard} THEN ${raw} END)` : raw;
  },
  extractText: (column: Sql, path: string[]): Sql => {
    const raw = sql`(${column})::jsonb#>>${path}::text[]`;
    const guard = pgJsonPathGuards(column, path);
    return guard ? sql`(CASE WHEN ${guard} THEN ${raw} END)` : raw;
  },
  numberAtPath(column: Sql, path: string[]): Sql {
    return sql`(CASE WHEN jsonb_typeof(${this.extract(column, path)}) = 'number' THEN (${this.extractText(column, path)})::double precision END)`;
  },
  stringAtPath(column: Sql, path: string[]): Sql {
    return sql`(${this.foldableStringAtPath(column, path)} COLLATE "C")`;
  },
  foldableStringAtPath(column: Sql, path: string[]): Sql {
    return sql`(CASE WHEN jsonb_typeof(${this.extract(column, path)}) = 'string' THEN ${this.extractText(column, path)} END)`;
  },
  contains: (target: Sql, value: Sql): Sql =>
    sql`(${target})::jsonb @> ${value}`,
  lastElement: (target: Sql): Sql =>
    sql`(CASE WHEN jsonb_typeof((${target})::jsonb) = 'array' THEN (${target})::jsonb -> -1 END)`,
  value: (v: unknown): Sql => sql`${JsonParameter.from(v)}`,
};

const PG_ARRAYS: DatabaseAdapter["arrays"] = {
  literal: (items: Sql[]): Sql => {
    if (items.length === 0) return sql.raw`'{}'`;
    return sql`ARRAY[${sql.join(items, ", ")}]`;
  },
  value: (
    values: unknown[],
    temporal?: "date" | "datetime" | "time",
    nativeType?: NativeTypeDeclaration
  ): Sql => {
    if (temporal === "time") {
      return isTimeWithZone(nativeType)
        ? sql`${values.map((value) => (typeof value === "string" ? `${value}+00` : value))}`
        : sql`${values}`;
    }
    return sql`${temporal ? values.map((value) => (typeof value === "string" ? encodePostgresTemporal(value) : value)) : values}`;
  },
  enumValue: (values: unknown[]): Sql => sql`${arrayLiteralText(values)}`,
  ofRows: (query: Sql): Sql => sql`ARRAY(${query})`,
  has: (column: Sql, value: Sql): Sql => sql`${value} = ANY(${column})`,
  hasEvery: (column: Sql, values: Sql): Sql => sql`${column} @> ${values}`,
  hasSome: (column: Sql, values: Sql): Sql => sql`${column} && ${values}`,
  isEmpty: (column: Sql): Sql =>
    sql`(cardinality(${column}) = 0 OR ${column} IS NULL)`,
  exactNumericProjection: (column: Sql): Sql => sql`CAST(${column} AS TEXT[])`,
  length: (column: Sql): Sql => sql`cardinality(${column})`,
  get: (column: Sql, index: Sql): Sql => sql`${column}[${index}]`,
  push: (column: Sql, value: Sql): Sql =>
    sql`array_append(${column}, ${value})`,
  set: (column: Sql, index: Sql, value: Sql): Sql =>
    sql`${column}[:${index}-1] || ARRAY[${value}] || ${column}[${index}+1:]`,
};

const PG_ORDER_BY: DatabaseAdapter["orderBy"] = {
  ...createDirectionOrderBy(),
  ...createNativeNullsOrderBy(),
};

const PG_CLAUSES = createStandardClauses();

const pgIdent = (s: string): string =>
  s.startsWith('"') && s.endsWith('"') ? s.slice(1, -1) : s.toLowerCase();

const pgIntNative = (target?: ArithmeticTarget): string | undefined => {
  const raw =
    target?.domain === "int"
      ? nativeTypeFor(target.nativeType, "pg")?.type.trim()
      : undefined;
  if (!raw) return undefined;
  const dot = raw.indexOf(".");
  if (dot < 0) return pgIdent(raw);
  return pgIdent(raw.slice(0, dot)) === "pg_catalog"
    ? pgIdent(raw.slice(dot + 1))
    : undefined;
};

const pgArithmeticAssign = (
  column: Sql,
  op: "+" | "-" | "*" | "/",
  by: Sql,
  target?: ArithmeticTarget
): Sql => {
  const src = target?.source ?? column;
  const n = pgIntNative(target);
  const lhs =
    n === "smallint" || n === "int2" || n === "smallserial" || n === "serial2"
      ? sql`CAST(${src} AS INT)`
      : src;
  const rhs = sql`${lhs}${sql.raw(` ${op} `)}${by}`;
  return n === "bigint" || n === "int8" || n === "bigserial" || n === "serial8"
    ? sql`${column} = CASE WHEN ${src} IS NULL THEN NULL WHEN (${rhs}) BETWEEN -9007199254740991 AND 9007199254740991 THEN (${rhs}) ELSE CAST((${rhs}) AS INT) END`
    : sql`${column} = ${rhs}`;
};

const PG_SET: DatabaseAdapter["set"] = {
  ...createNumericSetOperations(),
  increment: (column: Sql, by: Sql, target?: ArithmeticTarget): Sql =>
    pgArithmeticAssign(column, "+", by, target),
  decrement: (column: Sql, by: Sql, target?: ArithmeticTarget): Sql =>
    pgArithmeticAssign(column, "-", by, target),
  multiply: (column: Sql, by: Sql, target?: ArithmeticTarget): Sql =>
    target?.decimal
      ? logicalDecimalMultiply(
          POSTGRES_INTEGERS,
          column,
          by,
          target.decimal,
          target.source ?? column
        )
      : pgArithmeticAssign(column, "*", by, target),
  divide: (column: Sql, by: Sql, target?: ArithmeticTarget): Sql =>
    target?.decimal
      ? logicalDecimalDivide(
          POSTGRES_INTEGERS,
          column,
          by,
          target.decimal,
          target.source ?? column
        )
      : pgArithmeticAssign(column, "/", by, target),
  push: (column: Sql, values: Sql): Sql =>
    sql`${column} = array_cat(COALESCE(${column}, '{}'), ${values})`,
  unshift: (column: Sql, values: Sql): Sql =>
    sql`${column} = array_cat(${values}, COALESCE(${column}, '{}'))`,
};

const PG_FILTERS = createRelationFilters();
const PG_SUBQUERIES = createSubqueries(quoteIdent);

const PG_CTE = createCteBuilders(quoteIdent, {
  inlining: sql.raw("NOT MATERIALIZED"),
  forceMaterializing: sql.raw("MATERIALIZED"),
});

const PG_MUTATIONS: DatabaseAdapter["mutations"] = {
  skipDuplicatesStrategy: "sql" as const,
  insert: createInsertStatement(quoteIdent),
  insertAbsent: createInsertAbsent(quoteIdent),
  insertDefault: (table: Sql): Sql => sql`INSERT INTO ${table} DEFAULT VALUES`,
  ...createMutationCommands(),
  returning: (columns: Sql): Sql => sql`RETURNING ${columns}`,
  upserted: sql.raw("(xmax = 0)"),
  ...createOnConflictBuilders(),
};

const PG_ASSERTIONS: DatabaseAdapter["assertions"] = {
  exists: pgAssert(""),
  notExists: pgAssert("NOT "),
};

const PG_JOINS: DatabaseAdapter["joins"] = {
  ...createCoreJoins(),
  full: (table: Sql, condition: Sql): Sql =>
    sql`FULL OUTER JOIN ${table} ON ${condition}`,
  ...createLateralJoins(quoteIdent),
};

const PG_SET_OPERATIONS = createSetOperations();

const PG_CAPABILITIES: DatabaseAdapter["capabilities"] = {
  namesQualifiedColumns: true,
  supportsReturning: true,
  supportsCteWithMutations: true,
  supportsFullOuterJoin: true,
  supportsLateralJoins: true,
  supportsVector: false,
  supportsUpsertWhere: true,
  supportsTargetedUpsert: true,
  supportsMutationTargetInSubquery: true,
  supportsMutationRowLimit: false,
  supportsRowLocks: true,
  joinsJunctionFilters: "unbounded",
  readsNodesByKey: true,
  joinsToOneLaterally: true,
  carriesDocumentsAsArrays: true,
};

const PG_LAST_INSERT_ID = (): Sql => sql.raw`lastval()`;

let pgCteBatchRefs: BatchReferenceSqlAdapter | undefined;
function getPgCteBatchRefs(): BatchReferenceSqlAdapter {
  pgCteBatchRefs ??= createOnConflictBatchRefs({
    table: sql.raw`"__viborm_batch_refs"`,
    batchIdColumn: sql.raw`"batch_id"`,
    keyColumn: sql.raw`"ref_key"`,
    valueColumn: sql.raw`"ref_value"`,
    createTable: sql.raw`CREATE TEMP TABLE IF NOT EXISTS "__viborm_batch_refs" ("batch_id" TEXT NOT NULL, "ref_key" TEXT NOT NULL, "ref_value" TEXT, PRIMARY KEY ("batch_id", "ref_key"))`,
    castValue: (valueSql) => sql`CAST((${valueSql}) AS TEXT)`,
    storeReturning: (batchId, key, insert, column) =>
      sql`WITH "__viborm_inserted" AS (${insert} RETURNING ${column}) INSERT INTO "__viborm_batch_refs" ("batch_id", "ref_key", "ref_value") SELECT ${batchId}, ${key}, CAST(${column} AS TEXT) FROM "__viborm_inserted"`,
  });
  return pgCteBatchRefs;
}

const HALFVEC_MAX_FINITE = 65_504;

const PGVECTOR_MAX_EF_SEARCH = 1000;
const PGVECTOR_DEFAULT_EF_SEARCH = "40";
const PGVECTOR_DEFAULT_ITERATIVE_SCAN = "off";
const PGVECTOR_DEFAULT_MAX_SCAN_TUPLES = "20000";
const DIGITS_ONLY = /^\d+$/;

function createPgVectorSearchTuning(
  options?: PgVectorOptions
): VectorSearchTuning {
  return {
    readCurrent: () =>
      sql`SELECT current_setting('hnsw.ef_search', true) AS ef, current_setting('hnsw.iterative_scan', true) AS iter, current_setting('hnsw.max_scan_tuples', true) AS max_tuples`,
    applyStatements: (
      plan: VectorSearchPlan,
      current?: Record<string, unknown>
    ) => {
      const calls: Sql[] = [];
      const targetEf = Math.min(
        PGVECTOR_MAX_EF_SEARCH,
        Math.max(1, plan.efSearch, options?.efSearch ?? 0)
      );
      const currentEfRaw = current?.ef;
      const currentEf =
        typeof currentEfRaw === "string" && DIGITS_ONLY.test(currentEfRaw)
          ? Number.parseInt(currentEfRaw, 10)
          : 0;
      if (targetEf > currentEf) {
        calls.push(
          sql`set_config('hnsw.ef_search', ${String(targetEf)}, true)`
        );
      }
      const iterMode = options?.iterativeScan ?? plan.iterativeScan;
      if (iterMode !== "off" && current?.iter !== iterMode) {
        calls.push(sql`set_config('hnsw.iterative_scan', ${iterMode}, true)`);
      }
      if (
        options?.maxScanTuples !== undefined &&
        current?.max_tuples !== String(options.maxScanTuples)
      ) {
        calls.push(
          sql`set_config('hnsw.max_scan_tuples', ${String(options.maxScanTuples)}, true)`
        );
      }
      return calls.length === 0 ? [] : [sql`SELECT ${sql.join(calls, ", ")}`];
    },
    restoreStatements: (current: Record<string, unknown>) => {
      const calls: Sql[] = [
        sql`set_config('hnsw.ef_search', ${
          typeof current.ef === "string"
            ? current.ef
            : PGVECTOR_DEFAULT_EF_SEARCH
        }, true)`,
        sql`set_config('hnsw.iterative_scan', ${
          typeof current.iter === "string"
            ? current.iter
            : PGVECTOR_DEFAULT_ITERATIVE_SCAN
        }, true)`,
      ];
      if (
        typeof current.max_tuples === "string" ||
        options?.maxScanTuples !== undefined
      ) {
        calls.push(
          sql`set_config('hnsw.max_scan_tuples', ${
            typeof current.max_tuples === "string"
              ? current.max_tuples
              : PGVECTOR_DEFAULT_MAX_SCAN_TUPLES
          }, true)`
        );
      }
      return [sql`SELECT ${sql.join(calls, ", ")}`];
    },
  };
}

const PG_VECTOR: DatabaseAdapter["vector"] = {
  literal: (values: number[], storage?: "vector" | "halfvec"): Sql => {
    if (storage === "halfvec") {
      if (
        values.some(
          (value) =>
            !Number.isFinite(value) || Math.abs(value) > HALFVEC_MAX_FINITE
        )
      )
        throw new QueryError(
          `PG halfvec requires finite float16 values (|v| <= ${HALFVEC_MAX_FINITE}).`,
          {
            code: VibORMErrorCode.INVALID_INPUT,
          }
        );
      return sql`${`[${values.join(",")}]`}::halfvec`;
    }
    if (values.some((value) => !Number.isFinite(Math.fround(value))))
      throw new QueryError("PG vector requires finite float32.", {
        code: VibORMErrorCode.INVALID_INPUT,
      });
    return sql`${`[${values.join(",")}]`}::vector`;
  },
  l2: (column: Sql, vector: Sql, order?: VectorOrderKey): Sql =>
    order === "exact"
      ? sql`(${column} <-> ${vector}) + 0`
      : sql`${column} <-> ${vector}`,
  cosine: (column: Sql, vector: Sql, order?: VectorOrderKey): Sql =>
    order === "servable"
      ? sql`${column} <=> ${vector}`
      : sql`NULLIF(${column} <=> ${vector}, 'NaN'::double precision)`,
  ip: (column: Sql, vector: Sql, order?: VectorOrderKey): Sql =>
    order === "exact"
      ? sql`(${column} <#> ${vector}) + 0`
      : sql`${column} <#> ${vector}`,
};

function createPgGeoPoint(adapter: PostgresAdapter): GeoPointSql {
  const longitude = (point: Sql): Sql => sql`ST_X(${point}::geometry)`;
  const latitude = (point: Sql): Sql => sql`ST_Y(${point}::geometry)`;
  const geojson = (json: string): Sql =>
    sql`ST_SetSRID(ST_GeomFromGeoJSON(${json}), 4326)::geography`;
  const rad = (coord: Sql): Sql => sql`RADIANS(${coord})`;
  const ops = {
    and: (...conditions: Sql[]) => adapter.operators.and(...conditions),
    or: (...conditions: Sql[]) => adapter.operators.or(...conditions),
    eq: (left: Sql, right: Sql) => adapter.operators.eq(left, right),
    gte: (left: Sql, right: Sql) => adapter.operators.gte(left, right),
    lte: (left: Sql, right: Sql) => adapter.operators.lte(left, right),
  };
  return {
    value: (pointLongitude, pointLatitude) =>
      sql`ST_SetSRID(ST_MakePoint(${pointLongitude}, ${pointLatitude}), 4326)::geography`,
    longitude,
    latitude,
    ...createGeoPointCoordinatePredicates(
      longitude,
      latitude,
      ops,
      (point, bounds) => {
        const polygons = geoBoundsIndexPolygons(bounds);
        if (polygons.length === 0) return;
        return adapter.operators.or(
          ...polygons.map((polygon) => sql`${point} && ${geojson(polygon)}`)
        );
      }
    ),
    withinPolygon: (point, polygon) =>
      sql`ST_Intersects(${geojson(geoPolygonJson(polygon))}, ${point})`,
    distance: (left, right) => {
      const lLon = rad(longitude(left));
      const lLat = rad(latitude(left));
      const rLon = rad(longitude(right));
      const rLat = rad(latitude(right));
      const haversine = sql`POWER(SIN((${rLat} - ${lLat}) / 2), 2) + COS(${lLat}) * COS(${rLat}) * POWER(SIN((${rLon} - ${lLon}) / 2), 2)`;
      return sql`CASE WHEN ${left} IS NULL OR ${right} IS NULL THEN NULL ELSE CAST(${GEO_POINT_EARTH_RADIUS_METERS} AS double precision) * 2 * ASIN(SQRT(LEAST(1, GREATEST(0, ${haversine})))) END`;
    },
  };
}

const PG_RESULT: DatabaseAdapter["result"] = {
  nativeScalarPassthrough: true,
  enumListRepresentation: "arrayText",
  idRepresentation: (domain, nativeType) =>
    idStorageOf(domain, nativeType, "pg")?.representation ?? "text",
  parseResult: passThroughParseResult,
  parseRelation: passThroughParseRelation,
  parseField: passThroughParseField,
};

export class PostgresAdapter implements DatabaseAdapter {
  /**
   * The bound schema. PostgreSQL always qualifies, so this adapter has no
   * unbound mode: an omitted or explicitly `undefined` argument means the
   * `public` schema, whatever a connection's `search_path` says.
   */
  declare readonly namespace: string;
  readonly geoPoint: GeoPointSql | undefined;
  readonly fulltext: PostgresFulltextEngine;

  constructor(
    namespace = "public",
    postgis = false,
    fulltext?: PostgresFulltextEngine,
    pgvectorOptions?: PgVectorOptions
  ) {
    installAdapterNamespace(this, namespace, "postgresql");
    // Reads the installed value, so it cannot be a field initializer: those run
    // before the constructor body.
    this.identifiers =
      this.namespace === "public"
        ? { ...PG_PUBLIC_IDENTIFIERS }
        : createIdentifiers(
            quoteIdent,
            this.namespace,
            this.capabilities.namesQualifiedColumns
          );
    installGeoPointSql(this, postgis ? createPgGeoPoint(this) : undefined);
    const engine = fulltext ?? tsvectorFulltext();
    const ns = this.namespace;
    this.fulltext = Object.freeze<PostgresFulltextEngine>({
      ...engine,
      match: (ctx) =>
        engine.match(ctx.namespace ? ctx : { ...ctx, namespace: ns }),
      score: (ctx) =>
        engine.score(ctx.namespace ? ctx : { ...ctx, namespace: ns }),
    });
    this.vector = {
      ...PG_VECTOR,
      searchTuning: createPgVectorSearchTuning(pgvectorOptions),
    };
    const capabilities = this.capabilities;
    let batchRefs: BatchReferenceSqlAdapter | undefined;
    installAdapterInternals(this, {
      get batchRefs() {
        if (batchRefs === undefined) {
          const withCte = getPgCteBatchRefs();
          batchRefs = {
            setup: withCte.setup,
            cleanup: withCte.cleanup,
            store: withCte.store,
            read: withCte.read,
            get storeReturning() {
              return capabilities.supportsCteWithMutations
                ? withCte.storeReturning
                : undefined;
            },
            get storeInsertedKey() {
              return capabilities.supportsCteWithMutations
                ? withCte.storeInsertedKey
                : undefined;
            },
          };
        }
        return batchRefs;
      },
      constraints: POSTGRES_CONSTRAINTS,
      // Always qualified by its schema.
      pinnedTable: (table: string, alias?: string) =>
        this.identifiers.table(table, alias),
      select: (parts: QueryParts): Sql => {
        if (parts.distinct && parts.orderBy) {
          return assembleDistinctOnEmulation(
            parts,
            parts.distinct,
            this.identifiers.escape
          );
        }
        return assembleSelectQuery(
          parts,
          { forUpdate: "append" },
          parts.distinct
        );
      },
    });
  }

  raw = PG_RAW;

  period: PeriodSql = { ...PG_PERIOD };

  identifiers: DatabaseAdapter["identifiers"];

  // In the bound schema, as every table this adapter names.
  refresh(table: string, concurrently: boolean): Sql {
    return sql`REFRESH MATERIALIZED VIEW ${sql.raw(concurrently ? "CONCURRENTLY " : "")}${this.identifiers.table(table)}`;
  }

  refreshAuto(table: string, body: string, source: string): Sql[] {
    const stored = this.identifiers.table(table);
    return [
      sql`LOCK TABLE ${this.identifiers.table(source)} IN SHARE MODE`,
      sql`DELETE FROM ${stored}`,
      sql`INSERT INTO ${stored} SELECT * FROM ${this.identifiers.table(body)}`,
    ];
  }

  literals = { ...PG_LITERALS };

  operators: DatabaseAdapter["operators"] = {
    ...PG_BASE_OPERATORS,
    insensitiveText: (
      kind: TextMatch,
      column: Sql,
      value: Sql,
      nativeType?: NativeTypeDeclaration
    ): Sql =>
      sql`${this.expressions.caseSensitiveText(column, nativeType, true)} ILIKE ${postgresLikePattern(kind, value)} ESCAPE '\\'`,
    startsWithPrefix: (
      column: Sql,
      value: string,
      nativeType?: NativeTypeDeclaration
    ): Sql =>
      sql`${this.expressions.caseSensitiveText(column, nativeType, true)} LIKE ${`${escapeLikeLiteral(value)}%`} ESCAPE '\\'`,
    exactTextEq: (
      column: Sql,
      value: Sql,
      nativeType?: NativeTypeDeclaration
    ): Sql =>
      sql`${this.expressions.caseSensitiveText(column, nativeType, false)} = ${value}`,
    exactTextIn: (
      column: Sql,
      values: Sql,
      nativeType?: NativeTypeDeclaration
    ): Sql =>
      this.operators.in(
        this.expressions.caseSensitiveText(column, nativeType, false),
        values
      ),
  };

  expressions = { ...PG_EXPRESSIONS };

  aggregates = { ...PG_AGGREGATES };

  json = { ...PG_JSON };

  arrays = { ...PG_ARRAYS };

  orderBy = { ...PG_ORDER_BY };

  clauses = { ...PG_CLAUSES };

  set = { ...PG_SET };

  filters = { ...PG_FILTERS };

  subqueries = { ...PG_SUBQUERIES };

  cte = { ...PG_CTE };

  mutations = { ...PG_MUTATIONS };

  assertions = { ...PG_ASSERTIONS };

  joins = { ...PG_JOINS };

  setOperations = { ...PG_SET_OPERATIONS };

  capabilities: DatabaseAdapter["capabilities"] = { ...PG_CAPABILITIES };

  lastInsertId = PG_LAST_INSERT_ID;

  vector = { ...PG_VECTOR };

  result: DatabaseAdapter["result"] = { ...PG_RESULT };
}
