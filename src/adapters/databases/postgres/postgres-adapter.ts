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
import { passThroughParseResult } from "../../adapter-result-parser";
import { createNamedConstraintIdentities } from "../../constraint-identity";
import {
  type DatabaseAdapter,
  type GeoPointSql,
  installGeoPointSql,
  type PeriodSource,
  type PeriodSql,
  type TextMatch,
  type VectorOrderKey,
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
} from "../../shared/standard-sql";
import { arrayLiteralText } from "./array-literal";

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
/** The strings of `json_build_array` over `count` members, made once per count. */
const ARRAY_STRINGS: string[][] = [];
function postgresJsonArray(items: Sql[]): Sql {
  if (items.length === 0) return sql.raw`'[]'::json`;
  // One call: its strings are a fact of the member count alone, and the
  // caller's own list holds its values, so a related row's document is one
  // fragment and nothing else.
  if (items.length <= 100) {
    let strings = ARRAY_STRINGS[items.length];
    if (strings === undefined) {
      strings = ["json_build_array("];
      for (let at = 1; at < items.length; at++) strings.push(", ");
      strings.push(")");
      ARRAY_STRINGS[items.length] = strings;
    }
    return new Sql(strings, items);
  }
  const chunks: Sql[] = [];
  // PostgreSQL limits a function call to 100 arguments, and one fragment
  // per call is what {@link postgresJsonObject} measured.
  for (let start = 0; start < items.length; start += 100) {
    const end = Math.min(items.length, start + 100);
    const strings = ["jsonb_build_array("];
    for (let at = start + 1; at < end; at++) strings.push(", ");
    strings.push(")");
    chunks.push(new Sql(strings, items.slice(start, end)));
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
    if (value instanceof Uint8Array)
      elements.push(
        `\\x${Array.from(value, (byte) => byte.toString(16).padStart(2, "0")).join("")}`
      );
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

export class PostgresAdapter implements DatabaseAdapter {
  /**
   * The bound schema. PostgreSQL always qualifies, so this adapter has no
   * unbound mode: an omitted or explicitly `undefined` argument means the
   * `public` schema, whatever a connection's `search_path` says.
   */
  declare readonly namespace: string;
  readonly geoPoint: GeoPointSql | undefined;

  constructor(namespace = "public", postgis = false) {
    installAdapterNamespace(this, namespace, "postgresql");
    // Reads the installed value, so it cannot be a field initializer: those run
    // before the constructor body.
    this.identifiers = createIdentifiers(
      quoteIdent,
      this.namespace,
      this.capabilities.namesQualifiedColumns
    );
    installGeoPointSql(this, postgis ? this.#createGeoPointSql() : undefined);
    installAdapterInternals(this, {
      batchRefs: this.#batchRefs,
      constraints: POSTGRES_CONSTRAINTS,
      // Always qualified by its schema.
      pinnedTable: this.identifiers.table,
      select: this.#assemble.select,
    });
  }

  raw = createRawSql();

  /**
   * `date_trunc` reads a `timestamptz` in the SESSION zone and turns a `date`
   * into one, so the wall time it truncates is always stated: the instant in
   * `zone`, a `timestamp` as stored, a `date` as a `timestamp`. The period is
   * a `date`, grouped and ordered as one, so it keeps its era (year zero is
   * 1 BC here); its text is `to_char`'s over a `timestamp`, which neither the
   * session's `DateStyle` nor its zone changes. A `week` starts on Monday.
   */
  period: PeriodSql = Object.freeze({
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
    // `to_char` has no `date` form: given one, PostgreSQL picks the
    // `timestamptz` form, whose midnight is the session zone's and may not
    // exist there (Samoa skipped 2011-12-30). A `timestamp` has no zone.
    text: (period: Sql): Sql =>
      sql`to_char(CAST(${period} AS TIMESTAMP), 'YYYY-MM-DD BC')`,
  });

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

  literals = {
    ...createStandardLiterals(),

    dateTime: (iso: string): Sql => sql`${encodePostgresTemporal(iso)}`,

    true: (): Sql => sql.raw`TRUE`,

    false: (): Sql => sql.raw`FALSE`,

    // Serialized JSON text — PG casts the param to json/jsonb from the column
    // context. Stringifying (not raw binding) keeps primitives valid: a bare
    // 'hello' is not valid JSON input, '"hello"' is. The carrier is what tells
    // a transport that this text is already a document; see json-parameter.ts.
    json: (v: unknown): Sql => sql`${JsonParameter.from(v)}`,

    // Cast into the operand's own `NUMERIC(p,s)` domain, the same type the DDL
    // emits for the field. PostgreSQL would usually infer `numeric` from the
    // column context anyway; saying it makes the comparison independent of what
    // the surrounding expression does to the operand's inferred type, and
    // naming the precision keeps the operand and the column one domain rather
    // than two that happen to agree.
    decimal: (canonical: string, descriptor: DecimalDescriptor): Sql =>
      new CastParameter(
        encodePhysicalDecimal(canonical, descriptor, "text"),
        decimalColumnType("pg", descriptor)
      ),

    // A `uuid` column takes canonical text and is TYPED: PostgreSQL has no
    // `uuid = text` operator, so an untyped operand raises 42883 rather than
    // comparing. `bytea` takes the payload's bytes as an ordinary binary
    // parameter — the same parameter every blob scalar already binds — and a
    // text-stored domain takes the public string unchanged.
    id: (
      physical: string | Uint8Array,
      representation: IdRepresentation
    ): Sql =>
      representation === "uuid"
        ? new CastParameter(physical, "UUID")
        : sql`${physical}`,

    list: (values: Sql[]): Sql =>
      arrayParameter(values) ?? PARENTHESIZED_LIST(values),
  };

  operators = {
    ...createComparisonOperators(),

    containsText: (column: Sql, value: Sql): Sql =>
      sql`${column} LIKE ${postgresLikePattern("contains", value)} ESCAPE '\\'`,
    startsWithText: (column: Sql, value: Sql): Sql =>
      sql`${column} LIKE ${postgresLikePattern("startsWith", value)} ESCAPE '\\'`,
    endsWithText: (column: Sql, value: Sql): Sql =>
      sql`${column} LIKE ${postgresLikePattern("endsWith", value)} ESCAPE '\\'`,
    // `ILIKE` folds case as the column's collation does: every letter on a
    // libc or ICU locale, ASCII only on a `C` one. On the bare column, so a
    // trigram index on it serves the filter.
    insensitiveText: (
      kind: TextMatch,
      column: Sql,
      value: Sql,
      nativeType?: NativeTypeDeclaration
    ): Sql =>
      sql`${this.expressions.caseSensitiveText(column, nativeType, true)} ILIKE ${postgresLikePattern(kind, value)} ESCAPE '\\'`,
    // PostgreSQL is the one dialect where the escaped LIKE spelling is both
    // exact and index-usable, so it stands alone here: `LIKE` is case- and
    // accent-sensitive natively, which is the contract `startsWithText` holds,
    // and `match_pattern_prefix` extracts `name >= 'x' AND name < 'y'` from the
    // constant-folded pattern even though it arrives as a bound parameter.
    //
    // THE INDEX RANGE HAS A COLLATION PRECONDITION, and the common case does
    // not meet it. Measured, 20k rows, plain btree index:
    //   - C-collated database (PGlite, `datcollate = 'C'`): Bitmap Index Scan
    //     over 111 rows, where `LEFT(col, LENGTH($1)) = $1` is a Seq Scan over
    //     all 20000.
    //   - `en_US.utf8` (postgres:16 — the project's own test container, and
    //     what a default `initdb` produces): BOTH spellings Seq Scan. Only a
    //     `(col text_pattern_ops)` index ranges, and `generateCreateIndex`
    //     (src/migrations/drivers/postgres/index.ts) emits no opclass, so
    //     viborm cannot create one.
    // What survives on a default-locale cluster — and the reason this spelling
    // still stands there — is the row estimate: `LIKE` tracks the data
    // (202/1010/11111/19998 against truths 111/1111/11111/20000) while
    // `LEFT(...)` is an opaque function estimated at a flat 100 for every
    // prefix width, a 111x error at `name1%` that propagates into the row
    // estimate of any join above it. It is never worse than the spelling it
    // replaced on any measured leg. Full record: Decision 7.3 in
    // docs/architecture/query-performance-plan.md.
    startsWithPrefix: (
      column: Sql,
      value: string,
      nativeType?: NativeTypeDeclaration
    ): Sql =>
      sql`${this.expressions.caseSensitiveText(column, nativeType, true)} LIKE ${`${escapeLikeLiteral(value)}%`} ESCAPE '\\'`,

    // Preserve native equality and indexes; the shared text boundary refuses
    // native types such as XML that cannot express an exact comparison.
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

    // Set membership: a bound list (`literals.list`) is an array, read by
    // ANY/ALL; a parenthesized list or a subquery is read by IN.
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

    ...createLogicalOperators(this.literals.true, this.literals.false),

    ...createExistenceOperators(),
  };

  expressions = {
    ...createCommonExpressions(),

    caseSensitiveText: (
      expr: Sql,
      nativeType?: NativeTypeDeclaration,
      textOperation = false
    ): Sql => {
      const type = nativeTypeFor(nativeType, "pg")?.type;
      if (!textOperation && type?.toLowerCase() === "xml")
        throw new UnsupportedOperationError(
          "PostgreSQL XML has no equality or ordering operator; use a text pattern filter or raw SQL.",
          { meta: { dialect: "pg", scalarType: "string" } }
        );
      return textOperation && type && NON_TEXT_STRING_TYPE.test(type)
        ? sql`CAST(${expr} AS TEXT)`
        : expr;
    },
    caseFold: (expr: Sql, nativeType?: NativeTypeDeclaration): Sql =>
      sql`LOWER(${this.expressions.caseSensitiveText(expr, nativeType, true)})`,

    concat: (...parts: Sql[]): Sql => {
      if (parts.length === 0) return sql.raw`''`;
      if (parts.length === 1) return parts[0]!;
      return sql`(${sql.join(parts, " || ")})`;
    },

    greatest: (...exprs: Sql[]): Sql => sql`GREATEST(${sql.join(exprs, ", ")})`,
    least: (...exprs: Sql[]): Sql => sql`LEAST(${sql.join(exprs, ", ")})`,

    // PostgreSQL integer division already truncates toward zero, which is why
    // `set.divide` ignores `target.integer` here as well. Casting either side
    // would narrow a `bigint` operand to `int4`.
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
    }),

    blobToHex: (expr: Sql): Sql => sql`encode(${expr}, 'hex')`,
  };

  aggregates = {
    ...createAggregateFunctions("'Infinity'::float8"),

    min: (column: Sql, boolean = false): Sql =>
      boolean ? sql`BOOL_AND(${column})` : sql`MIN(${column})`,
    max: (column: Sql, boolean = false): Sql =>
      boolean ? sql`BOOL_OR(${column})` : sql`MAX(${column})`,

    decimalAvg: (column: Sql, descriptor: DecimalDescriptor): Sql =>
      logicalDecimalAverage(POSTGRES_INTEGERS, column, descriptor),

    // `sum(numeric)` is itself unbounded on PostgreSQL; 1000 is the widest
    // `NUMERIC(p,s)` an operand can be CAST into to meet it, which is the
    // domain a comparison against that sum is actually limited by.
    decimalSumOperandPrecision: createDecimalSumOperandPrecision(1000),
  };

  json = {
    equals: (left: Sql, right: Sql): Sql =>
      sql`(${left})::jsonb = (${right})::jsonb`,
    boolean: (condition: Sql): Sql => condition,
    document: (expression: Sql): Sql => expression,
    number: (expression: Sql): Sql => expression,

    object: postgresJsonObject,

    array: postgresJsonArray,

    emptyArray: (): Sql => sql.raw`'[]'::json`,

    agg: (expr: Sql): Sql => sql`COALESCE(json_agg(${expr}), '[]'::json)`,

    objectFromColumns: postgresJsonObject,

    // #>/#>> with a text[] param handles every path shape uniformly:
    // '{}' returns the document root, and integer segments address array
    // elements (a single-segment `-> '0'` would only match an object key)
    extract: (column: Sql, path: string[]): Sql =>
      sql`(${column})::jsonb#>${path}::text[]`,

    extractText: (column: Sql, path: string[]): Sql =>
      sql`(${column})::jsonb#>>${path}::text[]`,

    // jsonb_typeof gates the cast: a non-number (or an absent path, where
    // jsonb_typeof is NULL) short-circuits to NULL instead of raising
    // "invalid input syntax for type double precision"
    numberAtPath: (column: Sql, path: string[]): Sql =>
      sql`(CASE WHEN jsonb_typeof((${column})::jsonb#>${path}::text[]) = 'number' THEN ((${column})::jsonb#>>${path}::text[])::double precision END)`,

    // COLLATE "C" pins byte (= code point) ordering; the database's default
    // collation (en_US.UTF-8 and friends) orders 'a' before 'B', which would
    // make < / > disagree with MySQL and SQLite
    stringAtPath: (column: Sql, path: string[]): Sql =>
      sql`(${this.json.foldableStringAtPath(column, path)} COLLATE "C")`,
    foldableStringAtPath: (column: Sql, path: string[]): Sql =>
      sql`(CASE WHEN jsonb_typeof((${column})::jsonb#>${path}::text[]) = 'string' THEN (${column})::jsonb#>>${path}::text[] END)`,

    contains: (target: Sql, value: Sql): Sql =>
      sql`(${target})::jsonb @> ${value}`,

    lastElement: (target: Sql): Sql => sql`(${target})::jsonb -> -1`,

    // Serialized JSON text, same format literals.json writes — PG casts the
    // param to jsonb from the comparison context
    value: (v: unknown): Sql => sql`${JsonParameter.from(v)}`,
  };

  arrays = {
    literal: (items: Sql[]): Sql => {
      if (items.length === 0) return sql.raw`'{}'`;
      return sql`ARRAY[${sql.join(items, ", ")}]`;
    },

    // Native array parameter; drivers serialize JS arrays to PG array format
    value: (values: unknown[], temporal?: "date" | "datetime"): Sql =>
      sql`${temporal ? values.map((value) => (typeof value === "string" ? encodePostgresTemporal(value) : value)) : values}`,

    // One untyped parameter holding PostgreSQL's own array literal. A managed
    // enum's array OID is created by the estate, so no driver has a serializer
    // for it and the native parameter above arrives malformed; an unknown
    // parameter instead takes its type from the column or operand it meets,
    // which is how the enum type is reached without naming it here.
    enumValue: (values: unknown[]): Sql => sql`${arrayLiteralText(values)}`,

    ofRows: (query: Sql): Sql => sql`ARRAY(${query})`,

    has: (column: Sql, value: Sql): Sql => sql`${value} = ANY(${column})`,

    hasEvery: (column: Sql, values: Sql): Sql => sql`${column} @> ${values}`,

    hasSome: (column: Sql, values: Sql): Sql => sql`${column} && ${values}`,

    isEmpty: (column: Sql): Sql =>
      sql`(cardinality(${column}) = 0 OR ${column} IS NULL)`,

    // `numeric[]::text[]` casts every ELEMENT. `numeric[]::text` would produce
    // one string holding PostgreSQL's array literal, and `to_json(numeric[])`
    // JSON numbers — the two spellings a decimal list cannot survive.
    exactNumericProjection: (column: Sql): Sql =>
      sql`CAST(${column} AS TEXT[])`,

    length: (column: Sql): Sql => sql`cardinality(${column})`,

    get: (column: Sql, index: Sql): Sql => sql`${column}[${index}]`,

    push: (column: Sql, value: Sql): Sql =>
      sql`array_append(${column}, ${value})`,

    set: (column: Sql, index: Sql, value: Sql): Sql =>
      sql`${column}[:${index}-1] || ARRAY[${value}] || ${column}[${index}+1:]`,
  };

  orderBy = {
    ...createDirectionOrderBy(),
    nullsFirst: (column: Sql, direction: "asc" | "desc"): Sql =>
      direction === "desc"
        ? sql`${column} DESC NULLS FIRST`
        : sql`${column} ASC NULLS FIRST`,
    nullsLast: (column: Sql, direction: "asc" | "desc"): Sql =>
      direction === "desc"
        ? sql`${column} DESC NULLS LAST`
        : sql`${column} ASC NULLS LAST`,
  };

  clauses = createStandardClauses();

  set = {
    ...createNumericSetOperations(),

    // A decimal target rounds the product/quotient back to the field's scale
    // half-to-even; every other numeric column keeps PostgreSQL's own
    // arithmetic, whose integer division already truncates toward zero.
    multiply: (column: Sql, by: Sql, target?: ArithmeticTarget): Sql =>
      target?.decimal
        ? logicalDecimalMultiply(POSTGRES_INTEGERS, column, by, target.decimal)
        : sql`${column} = ${column} * ${by}`,

    divide: (column: Sql, by: Sql, target?: ArithmeticTarget): Sql =>
      target?.decimal
        ? logicalDecimalDivide(POSTGRES_INTEGERS, column, by, target.decimal)
        : sql`${column} = ${column} / ${by}`,

    // `values` is already the destination field's one complete list crossing:
    // a native array parameter for ordinary lists or an untyped PostgreSQL
    // array literal for managed enums. `array_cat` lets the column resolve that
    // one parameter's exact array type and keeps bind/SQL size constant.
    push: (column: Sql, values: Sql): Sql =>
      sql`${column} = array_cat(COALESCE(${column}, '{}'), ${values})`,

    unshift: (column: Sql, values: Sql): Sql =>
      sql`${column} = array_cat(${values}, COALESCE(${column}, '{}'))`,
  };

  filters = createRelationFilters();

  subqueries = createSubqueries(quoteIdent);

  readonly #assemble = {
    select: (parts: QueryParts): Sql => {
      // DISTINCT ON requires ORDER BY to lead with the distinct columns, which
      // would override the user's ordering — emulate via ROW_NUMBER() instead
      if (parts.distinct && parts.orderBy) {
        return assembleDistinctOnEmulation(
          parts,
          parts.distinct,
          this.identifiers.escape
        );
      }

      // PostgreSQL supports DISTINCT ON (columns)
      return assembleSelectQuery(
        parts,
        { forUpdate: "append" },
        parts.distinct
      );
    },
  };

  cte = createCteBuilders(quoteIdent, {
    inlining: sql.raw("NOT MATERIALIZED"),
  });

  mutations = {
    skipDuplicatesStrategy: "sql" as const,
    insert: createInsertStatement(quoteIdent),
    insertAbsent: createInsertAbsent(quoteIdent),
    insertDefault: (table: Sql): Sql =>
      sql`INSERT INTO ${table} DEFAULT VALUES`,

    ...createMutationCommands(),

    returning: (columns: Sql): Sql => sql`RETURNING ${columns}`,
    // An inserted row version has no deleting transaction yet; the row an
    // ON CONFLICT update rewrote carries the updating one.
    upserted: sql.raw("(xmax = 0)"),

    ...createOnConflictBuilders(),
  };

  assertions = {
    exists: (query: Sql): Sql =>
      sql`SELECT 1 / CASE WHEN EXISTS (${query}) THEN 1 ELSE 0 END AS "__viborm_assert__"`,
    notExists: (query: Sql): Sql =>
      sql`SELECT 1 / CASE WHEN NOT EXISTS (${query}) THEN 1 ELSE 0 END AS "__viborm_assert__"`,
  };

  joins = {
    ...createCoreJoins(),

    full: (table: Sql, condition: Sql): Sql =>
      sql`FULL OUTER JOIN ${table} ON ${condition}`,

    ...createLateralJoins(quoteIdent),
  };

  setOperations = createSetOperations();

  capabilities: DatabaseAdapter["capabilities"] = {
    namesQualifiedColumns: true,
    supportsReturning: true,
    supportsCteWithMutations: true,
    supportsFullOuterJoin: true,
    supportsLateralJoins: true,
    supportsVector: false,
    supportsUpsertWhere: true, // PostgreSQL supports WHERE in ON CONFLICT
    supportsTargetedUpsert: true, // ON CONFLICT (cols) arbitrates on those cols
    supportsMutationTargetInSubquery: true,
    supportsMutationRowLimit: false, // PostgreSQL has no UPDATE/DELETE ... LIMIT
    supportsRowLocks: true,
    joinsJunctionFilters: "unbounded",
    readsNodesByKey: true,
    joinsToOneLaterally: true,
    carriesDocumentsAsArrays: true,
  };

  lastInsertId = (): Sql => sql.raw`lastval()`;

  readonly #cteBatchRefs = createOnConflictBatchRefs({
    table: sql.raw`"__viborm_batch_refs"`,
    batchIdColumn: sql.raw`"batch_id"`,
    keyColumn: sql.raw`"ref_key"`,
    valueColumn: sql.raw`"ref_value"`,
    // The table is not ON COMMIT DROP, so it survives the native batch that
    // created it (D-50); the scratch itself belongs to the dispatched batch —
    // each batch stores its own reference rows, reads back what it stored at
    // its own end and deletes them there (D-58), so a later batch never names
    // a reference an earlier one stored. The table lingers on the session like
    // the SQLite and MySQL scratch tables do.
    createTable: sql.raw`CREATE TEMP TABLE IF NOT EXISTS "__viborm_batch_refs" ("batch_id" TEXT NOT NULL, "ref_key" TEXT NOT NULL, "ref_value" TEXT, PRIMARY KEY ("batch_id", "ref_key"))`,
    castValue: (valueSql) => sql`CAST((${valueSql}) AS TEXT)`,
    // The exact identity of an INSERT, carried by the statement that runs it:
    // the INSERT is the data-modifying CTE, its RETURNING feeds the reference
    // row, and nothing session-global (lastval) is read.
    storeReturning: (batchId, key, insert, column) =>
      sql`WITH "__viborm_inserted" AS (${insert} RETURNING ${column}) INSERT INTO "__viborm_batch_refs" ("batch_id", "ref_key", "ref_value") SELECT ${batchId}, ${key}, CAST(${column} AS TEXT) FROM "__viborm_inserted"`,
  });

  // Whether this provider can mutate inside a CTE is the capability's fact,
  // read live: the CTE store and the key store it derives are offered only
  // while `capabilities.supportsCteWithMutations` holds, and a PostgreSQL
  // without it offers no exact key store at all (lastval() is not exact).
  readonly #batchRefs: BatchReferenceSqlAdapter = (() => {
    const withCte = this.#cteBatchRefs;
    const capabilities = this.capabilities;
    return {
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
  })();

  vector = {
    literal: (values: number[]): Sql => {
      if (values.some((value) => !Number.isFinite(Math.fround(value))))
        throw new QueryError(
          "PostgreSQL vector components must fit a finite float32 value.",
          { code: VibORMErrorCode.INVALID_INPUT }
        );
      return sql`${`[${values.join(",")}]`}::vector`;
    },

    // pgvector's index serves `column <-> vector` as an ORDER BY key, and
    // nothing else: an exact order adds a zero it cannot see through.
    l2: (column: Sql, vector: Sql, order?: VectorOrderKey): Sql =>
      order === "exact"
        ? sql`(${column} <-> ${vector}) + 0`
        : sql`${column} <-> ${vector}`,

    // A zero vector's cosine distance is NaN; the value reads it as NULL, and
    // so does an exact order, which that NULLIF already keeps from an index.
    cosine: (column: Sql, vector: Sql, order?: VectorOrderKey): Sql =>
      order === "servable"
        ? sql`${column} <=> ${vector}`
        : sql`NULLIF(${column} <=> ${vector}, 'NaN'::double precision)`,
  };

  #createGeoPointSql(): GeoPointSql {
    const longitude = (point: Sql): Sql => sql`ST_X(${point}::geometry)`;
    const latitude = (point: Sql): Sql => sql`ST_Y(${point}::geometry)`;
    return {
      value: (pointLongitude, pointLatitude) =>
        sql`ST_SetSRID(ST_MakePoint(${pointLongitude}, ${pointLatitude}), 4326)::geography`,
      longitude,
      latitude,
      ...createGeoPointCoordinatePredicates(
        longitude,
        latitude,
        this.operators,
        (point, bounds) => {
          const polygons = geoBoundsIndexPolygons(bounds);
          if (polygons.length === 0) return;
          return this.operators.or(
            ...polygons.map(
              (polygon) =>
                sql`${point} && ST_SetSRID(ST_GeomFromGeoJSON(${polygon}), 4326)::geography`
            )
          );
        }
      ),
      withinPolygon: (point, polygon) => {
        const geography = sql`ST_SetSRID(ST_GeomFromGeoJSON(${geoPolygonJson(
          polygon
        )}), 4326)::geography`;
        return sql`ST_Intersects(${geography}, ${point})`;
      },
      distance: (left, right) => {
        const leftLongitude = sql`RADIANS(ST_X(${left}::geometry))`;
        const leftLatitude = sql`RADIANS(ST_Y(${left}::geometry))`;
        const rightLongitude = sql`RADIANS(ST_X(${right}::geometry))`;
        const rightLatitude = sql`RADIANS(ST_Y(${right}::geometry))`;
        const haversine = sql`POWER(SIN((${rightLatitude} - ${leftLatitude}) / 2), 2) + COS(${leftLatitude}) * COS(${rightLatitude}) * POWER(SIN((${rightLongitude} - ${leftLongitude}) / 2), 2)`;
        // PostgreSQL's LEAST/GREATEST ignore NULL operands. The explicit arm is
        // what keeps a nullable source point's distance NULL rather than zero.
        return sql`CASE WHEN ${left} IS NULL OR ${right} IS NULL THEN NULL ELSE CAST(${GEO_POINT_EARTH_RADIUS_METERS} AS double precision) * 2 * ASIN(SQRT(LEAST(1, GREATEST(0, ${haversine})))) END`;
      },
    };
  }

  result: DatabaseAdapter["result"] = {
    // PostgreSQL returns native JS scalars and parseField below is a pure
    // passthrough, so the result parser may take the identity fast path for
    // plain string/int/number/boolean columns (byte-identical, guarded).
    nativeScalarPassthrough: true,

    // A managed enum's array OID is in no driver's result-type table, so an
    // enum LIST comes back as the array's own text rather than a JS array.
    enumListRepresentation: "arrayText",

    // The one physical promise an identifier column makes, derived from the
    // ONE storage owner so the column the migration creates, the parameter the
    // write binds and the value this reads back cannot be three decisions.
    idRepresentation: (domain, nativeType) =>
      idStorageOf(domain, nativeType, "pg")?.representation ?? "text",

    // The contract's shape, deciding nothing. This leg used to offer
    // `convertBigIntToNumber(raw)`, but `Queries.decodeResult` hands it the
    // operation's ROW ARRAY, which is never a bigint, and an integer's width
    // is a VALUE's fact that the engine's `int` codec owns - it turns a bigint
    // or an integer text into a number and refuses one outside the safe range
    // (`raptor3/shared/query.ts`). Measured on live PostgreSQL over seven
    // operations and both routes, on `pg` and on `postgres.js`: 40 asks, 40
    // `undefined` (Arnaud's D-40, `g4/rulings/o2/receipts/leg-probe-pg.log`
    // and `leg-probe-postgresjs-2.log`), with `COUNT(*)` arriving as the text
    // `"2"` on both transports.
    parseResult: passThroughParseResult,

    parseRelation: (
      _value: unknown,
      next: (value?: unknown) => unknown
    ): unknown => {
      // PostgreSQL returns native JSON objects - passthrough
      return next();
    },

    parseField: (
      _value: unknown,
      _scalarType: string,
      next: (value?: unknown) => unknown
    ): unknown => {
      // PostgreSQL has native types - passthrough
      return next();
    },
  };
}
