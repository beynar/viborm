import { UnsupportedOperationError, unsupportedVector } from "@errors";
import { sqliteDateTimePhysicalForm } from "@schema/scalars/datetime/physical";
import type { NativeTypeDeclaration } from "@schema/scalars/native-types";
import { idStorageOf } from "@schema/scalars/string/id-domain";
import { Sql, sql } from "@sql";
import { encodePhysicalDateTime } from "@validation/primitives/datetime-physical-codec";
import {
  type DecimalDescriptor,
  encodePhysicalDecimal,
} from "@validation/primitives/decimal-codec";
import type { IdRepresentation } from "@validation/primitives/id-codec";
import { createIdentifierQuoter } from "../../../sql/identifiers";
import type {
  ArithmeticTarget,
  BatchReferenceSqlAdapter,
} from "../../adapter-core-types";
import { installAdapterInternals } from "../../adapter-internals";
import type { QueryParts } from "../../adapter-query-parts";
import {
  type AdapterResultParser,
  passThroughParseField,
  passThroughParseRelation,
  passThroughParseResult,
} from "../../adapter-result-parser";
import { sqliteConstraintIdentities } from "../../constraint-identity";
import {
  type DatabaseAdapter,
  type FulltextMatchContext,
  type FulltextSql,
  type GeoPointSql,
  installGeoPointSql,
  type TextMatch,
} from "../../database-adapter";
import {
  BATCH_REFS_TABLE,
  createOnConflictBatchRefs,
} from "../../shared/batch-refs";
import {
  type ExactIntegerArithmetic,
  halfEvenQuotient,
  scaleFactorSql,
  signedNumerator,
} from "../../shared/decimal-arithmetic";
import { createGeoPointCoordinatePredicates } from "../../shared/geo-point";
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
  createDirectionOrderBy,
  createExistenceOperators,
  createIdentifiers,
  createInsertAbsent,
  createInsertStatement,
  createLogicalOperators,
  createMembershipOperators,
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
  decimalCoefficientPrecision,
  escapeGlobLiteral,
  pipeConcat,
  stringifyJson,
} from "../../shared/standard-sql";
import {
  defaultSqliteFts5IndexName,
  formatSqliteFts5Query,
  sqliteFts5TableName,
} from "./storage/fts5";
import { SQLITE_BINARY64_FORMAT } from "./storage/json-number";

const quoteIdent = createIdentifierQuoter('"');

/**
 * Every SQLite decimal expression is signed-int64 integer arithmetic on the
 * stored unscaled coefficient, so `/` IS truncating integer division and `%`
 * carries the dividend's sign. Neither is true once an operand becomes REAL or
 * TEXT, which is why every operand below arrives as an INTEGER column, an
 * integer literal, or a `CAST(... AS INTEGER)` bind.
 */
const SQLITE_INTEGERS: ExactIntegerArithmetic = {
  quotient: (n: Sql, d: Sql): Sql => sql`(${n} / ${d})`,
  remainder: (n: Sql, d: Sql): Sql => sql`(${n} % ${d})`,
};

const SQLITE_INT64_NEGATIVE_MAGNITUDE = "9223372036854775808";
const SQLITE_INT64_MAX = "9223372036854775807";

/** Admit the exact TEXT-to-INTEGER cast domain, including its 19-digit edges. */
function sqliteIntegerPrecision(coefficient: string): number | undefined {
  const precision = decimalCoefficientPrecision(coefficient);
  if (precision < 19) return precision;
  if (precision > 19) return undefined;
  const isAdmitted = coefficient.startsWith("-")
    ? coefficient.slice(1) <= SQLITE_INT64_NEGATIVE_MAGNITUDE
    : coefficient <= SQLITE_INT64_MAX;
  return isAdmitted ? precision : undefined;
}

/**
 * The widest intermediate the guarded arms will evaluate: 10^18.
 *
 * SQLite does not raise on an integer multiply that overflows — it converts the
 * expression to REAL, which is the one representation an exact decimal must
 * never touch. So the arms are GUARDED: the guard compares magnitudes by
 * DIVISION (`|x| <= LIMIT / |y|`, exact for integers) instead of computing the
 * product it is protecting, and a `CASE` evaluates only the branch it selects.
 *
 * 10^18 is not arbitrary, and it is not independent. `precision + scale <= 18`
 * is SQLite's declared field limit (plan 3.1), ENFORCED once when the schema is
 * bound (`schema/scalars/decimal/provider-limits.ts`), so every mathematically
 * in-range result has `|x * y| <= 10^(p+s) <= 10^18`: the guard never rejects
 * an answer that fits the field, and int64 keeps a factor of nine in reserve
 * for the `+/- 1` step and the `d - |r|` tie test.
 *
 * THE COUPLING IS LOAD-BEARING, in both directions. This constant is flat where
 * the per-descriptor bound would be `B = scale === 0 ? M : M*F + F/2 - 1`, and
 * that is only equivalent because no descriptor past `p + s = 18` can reach it:
 * a product in `(B, 10^18]` is admitted here and then refused by the range
 * CHECK instead of by the sentinel — the same loud, atomic failure by the other
 * mechanism. Remove the bind limit and the flat guard stops being a bound on
 * the FIELD at all, which is exactly what {@link overflowCoefficient} depends
 * on below.
 */
const SQLITE_INTERMEDIATE_LIMIT = sql.raw("1000000000000000000");

/**
 * The coefficient an unsafe or out-of-domain arithmetic result becomes: 10^p,
 * the smallest integer OUTSIDE a `precision: p` field's declared range.
 *
 * The DDL's range check refuses it, so the statement fails atomically and
 * nothing is written — which is the contract for an overflow that is only
 * knowable mid-statement.
 *
 * THE CLAMP DEPENDS ON THE BIND LIMIT, and is only correct because of it. At 19
 * digits and beyond, `10^p` is a REAL to SQLite's own parser, so the sentinel
 * would stop being an integer the CHECK can refuse — and `min(p, 18)` would put
 * it INSIDE the range of a `precision >= 19` column, which is a silently
 * written wrong value rather than a failure. No such column exists: plan 3.1's
 * `precision <= 18 && precision + scale <= 18` is proven once at schema bind
 * (`schema/scalars/decimal/provider-limits.ts`), before any I/O, so
 * `min(p, 18)` is `p` for every descriptor that ever reaches here. The clamp is
 * what an unreachable arm does when it is reached anyway, not a policy — and it
 * is why the bind limit is load-bearing rather than ergonomic.
 */
const overflowCoefficient = (descriptor: DecimalDescriptor): Sql =>
  sql.raw(`1${"0".repeat(Math.min(descriptor.precision, 18))}`);

/**
 * `column = <exact coefficient arithmetic>`, or the constraint-breaking
 * coefficient when the intermediate would leave int64.
 *
 * A NULL column is safe by definition and takes the guarded arm, where every
 * operator is null-strict and the assignment stays NULL.
 */
const guardedCoefficientAssignment = (
  column: Sql,
  source: Sql,
  safe: Sql,
  value: Sql,
  descriptor: DecimalDescriptor
): Sql =>
  sql`${column} = CASE WHEN ${source} IS NULL OR ${safe} THEN ${value} ELSE ${overflowCoefficient(descriptor)} END`;

// `zeroblob(2147483648)` exceeds SQLite's hard 2 GiB SQLITE_MAX_LENGTH limit
// before allocating any memory, aborting atomically with SQLITE_TOOBIG. Using a
// non-JSON core function keeps arithmetic aborts distinct from nested-write
// existence assertions (`malformed JSON`) in batches without statement indexes.
const SQLITE_ARITHMETIC_ABORT = sql.raw("zeroblob(2147483648)");

/**
 * Guarded SQLite numeric assignment for non-decimal scalars (`int`, `bigint`,
 * `number`). SQLite silently converts overflowing int64 arithmetic to REAL,
 * overflowing REAL arithmetic to `±Infinity` (`9e999`), and division by zero to
 * NULL — any of which would commit before result decoding throws and leave the
 * table unreadable. The `CASE` aborts the statement atomically before writing.
 */
const guardedNumericAssignment = (
  column: Sql,
  source: Sql,
  expr: Sql,
  domain: "int" | "bigint" | "number"
): Sql => {
  const valid =
    domain === "bigint"
      ? sql`typeof(${expr}) = 'integer'`
      : domain === "int"
        ? sql`typeof(${expr}) = 'integer' AND (${expr}) BETWEEN -9007199254740991 AND 9007199254740991`
        : sql`ABS(CAST(${expr} AS REAL)) < 9e999`;
  return sql`${column} = CASE WHEN ${source} IS NULL THEN NULL WHEN ${valid} THEN (${expr}) ELSE ${SQLITE_ARITHMETIC_ABORT} END`;
};

const sqliteOperand = (by: Sql, domain: "int" | "bigint" | "number"): Sql =>
  domain === "number" ? by : sql`CAST(${by} AS INTEGER)`;

const JSON_ARRAY_INDEX_SEGMENT = /^\d+$/;
const JSON_UNADDRESSABLE_LABEL = /["\\]/;

// Each path segment binds as its own single-leg JSONPath ('$[N]' for
// array indices, '$."seg"' otherwise) chained with -> , so segments can
// never splice extra legs into the path. SQLite's path grammar has no
// escape syntax inside quoted labels, so the portable query contract rejects
// keys containing " or \ before adapter execution. This throw is defensive.
const jsonPathLeg = (segment: string): string => {
  if (JSON_ARRAY_INDEX_SEGMENT.test(segment)) {
    return `$[${segment}]`;
  }
  if (JSON_UNADDRESSABLE_LABEL.test(segment)) {
    throw new Error('SQLite JSON path cannot contain " or \\.');
  }
  return `$."${segment}"`;
};

/** Chain one bound `-> '$leg'` per path segment ('$' alone = document root). */
const jsonExtract = (column: Sql, path: string[]): Sql => {
  let expr = sql`${column} -> '$'`;
  for (const segment of path) expr = sql`${expr} -> ${jsonPathLeg(segment)}`;
  return expr;
};

/** Same chain, but the final leg uses `->>` so strings come back unquoted. */
const jsonExtractText = (column: Sql, path: string[]): Sql => {
  if (path.length === 0) return sql`${column} ->> '$'`;
  let expr = column;
  for (let i = 0; i < path.length - 1; i++)
    expr = sql`${expr} -> ${jsonPathLeg(path[i]!)}`;
  return sql`${expr} ->> ${jsonPathLeg(path.at(-1)!)}`;
};

/**
 * Concatenate two JSON array texts by string surgery: strip `left`'s closing
 * bracket and `right`'s opening bracket. SQLite has no JSON array-concat
 * function, and json_insert('$[#]') can only append one element per pair.
 * Both sides must be canonical JSON (json() output or JSON.stringify).
 */
const jsonArrayConcat = (left: Sql, right: Sql): Sql =>
  sql`(CASE WHEN ${left} = '[]' THEN ${right} WHEN ${right} = '[]' THEN ${left} ELSE substr(${left}, 1, length(${left}) - 1) || ',' || substr(${right}, 2) END)`;

/** The one JSON list container every SQLite list value crosses as. */
const sqliteJsonListValue = (values: unknown[]): Sql =>
  sql`${stringifyJson(values)}`;

/** A bare operand, and a decimal operand: its coefficient read as INTEGER. */
const PARAMETER = ["", ""];
const COEFFICIENT = ["CAST(", " AS INTEGER)"];
const LONE_SURROGATE = /\p{Cs}/u;
const PARENTHESIZED_LIST = createStandardLiterals().list;
/**
 * The longest list kept parenthesized. Without `sqlite_stat1` SQLite sizes an
 * `IN (SELECT …)` at 25 rows and a list at its length, so up to 25 members the
 * list is planned no worse: a key list beside another indexed equality still
 * seeks the key. It is also a quarter of D1's 100-value bind budget.
 */
const PLANNED_LIST = 25;

/**
 * One member as JSON text that `json_each` reads back as the value its own
 * parameter binds, or `undefined`. A non-integer number is not one: SQLite
 * reparses JSON text with an error in the last place for some doubles; nor is
 * a string with a lone surrogate, which a driver binds as U+FFFD.
 */
function jsonMember(value: unknown): string | undefined {
  if (typeof value === "string")
    return LONE_SURROGATE.test(value) ? undefined : JSON.stringify(value);
  if (value instanceof Uint8Array) return `"${bytesToHex(value)}"`;
  return typeof value === "bigint" ||
    typeof value === "boolean" ||
    Number.isSafeInteger(value)
    ? String(value)
    : undefined;
}

/**
 * engine-09: a list longer than {@link PLANNED_LIST} whose members are each one
 * parameter under one spelling — bare, or a decimal's coefficient cast — as
 * ONE parameter, a JSON array `json_each` reads back and spells per element as
 * each member was, so `IN` and `NOT IN` keep their answers, NULLs included.
 * Blobs travel as hex, read through `unhex` (SQLite 3.41). Any other list
 * keeps a parameter per member.
 */
function sqliteList(members: Sql[]): Sql {
  if (members.length <= PLANNED_LIST) return PARENTHESIZED_LIST(members);
  const [first] = members;
  const spelling =
    first?.strings[0] === COEFFICIENT[0] ? COEFFICIENT : PARAMETER;
  const elements: string[] = [];
  let blobs = 0;
  for (const member of members) {
    const [head, tail, extra] = member.strings;
    const value = member.values[0];
    const element = jsonMember(value);
    if (
      element === undefined ||
      head !== spelling[0] ||
      tail !== spelling[1] ||
      extra !== undefined
    )
      return PARENTHESIZED_LIST(members);
    if (value instanceof Uint8Array) blobs++;
    elements.push(element);
  }
  // Blobs beside other values: nothing one spelling reads.
  if (blobs !== 0 && blobs !== members.length)
    return PARENTHESIZED_LIST(members);
  const read = new Sql(spelling, [
    sql.raw(blobs === 0 ? "value" : "unhex(value)"),
  ]);
  return sql`(SELECT ${read} FROM json_each(${`[${elements.join(",")}]`}))`;
}

/** Facts a SQLite driver states about its transport. */
export interface SQLiteAdapterOptions {
  /**
   * Whether the transport admits temporary objects (`CREATE TEMP TABLE`).
   * better-sqlite3, libSQL and bun:sqlite do; Cloudflare D1's authorizer
   * rejects them with `SQLITE_AUTH`, and rejects the whole batch with them.
   * Defaults to `true`.
   */
  readonly temporaryObjects?: boolean;
  /**
   * Whether the transport compiles deep expression trees. SQLite counts a
   * subquery's `WHERE` in the height of the expression that holds it, and sums
   * those heights again while it resolves names, so k nested relation filters
   * cost about k² of `SQLITE_MAX_EXPR_DEPTH`: SQLite's default (1000) admits
   * that; Cloudflare D1 compiles with 100 and refuses "Expression tree is too
   * large". Where it does not, each relation filter reads its rows from a
   * derived table, whose `WHERE` neither count reaches through the expression:
   * about four per level, the same plan (SQLite flattens it), one statement.
   * A conjunction of many members nests as a balanced tree where it does not,
   * as the engine already nests a disjunction: SQLite parses `a AND b AND …`
   * one level per member. A level's row domain, where the filter goes on
   * below it, is isolated the same way (`subqueries.isolated`), so a policy
   * costs its height once and not at every level (measured on D1: a
   * three-arm read policy 10 per level, failing at 9 levels; isolated, 5 per
   * level, 94 at the 15 levels admission takes).
   * Defaults to `true`.
   */
  readonly deepExpressions?: boolean;
  /**
   * Whether a statement states each relation filter body it repeats once
   * (`capabilities.sharesRelationBodies`), for a
   * transport that bounds statement text (Cloudflare D1: 100 KB). Defaults
   * to `false`.
   */
  readonly sharedRelationBodies?: boolean;
  /**
   * The most terms one compound `SELECT` may chain
   * (`capabilities.compoundSelectTerms`): Cloudflare D1 compiles SQLite with
   * 5 and refuses a sixth ("too many terms in compound SELECT"). Defaults to
   * SQLite's own bound, which the engine never reaches.
   */
  readonly compoundSelectTerms?: number;
  /**
   * Where bodies are shared, the relations a statement may reference before
   * its repeated walks become reaching sets and its rows join the key sets
   * they test (`capabilities.relationsPerStatement`). Absent: unbounded.
   */
  readonly relationsPerStatement?: number;
  /**
   * Whether the transport's affected-row count also counts the rows a foreign
   * key's cascade changed (`capabilities.countsCascadedChanges`): Cloudflare
   * D1's `meta.changes` does. Defaults to `false`, SQLite's own count.
   */
  readonly countsCascadedChanges?: boolean;
  /**
   * Whether `bigint` parameters must be cast with `CAST(? AS INTEGER)` because
   * the transport binds them as decimal strings (Cloudflare D1 binds every
   * bigint as TEXT; Durable Objects bind `|x| > 2^53 - 1` as TEXT). Without the
   * cast, affinity-less expressions such as `HAVING MAX(col) > ?` compare
   * INTEGER against TEXT by storage class. Defaults to `false`.
   */
  readonly castBigIntLiterals?: boolean;
}

/**
 * The dialect's stateless SQL builders, built once per module. Each adapter
 * takes its own shallow copy of every group, so a driver that overrides one
 * hook (`driver.adapter.result.parseField = …`) changes only its own adapter,
 * as before, while a driver per request no longer rebuilds every closure.
 */
const SQLITE_CAST_BIGINT_VALUE = (value: unknown): Sql => {
  if (typeof value === "bigint") {
    const digits = String(value);
    if (sqliteIntegerPrecision(digits) === undefined)
      throw new UnsupportedOperationError(
        "SQLite bigint values must fit signed 64-bit integers."
      );
    return new Sql(COEFFICIENT, [digits]);
  }
  return sql`${value}`;
};

const SQLITE_LITERALS = {
  ...createStandardLiterals(),

  value: (value: unknown): Sql => {
    if (
      typeof value === "bigint" &&
      sqliteIntegerPrecision(String(value)) === undefined
    )
      throw new UnsupportedOperationError(
        "SQLite bigint values must fit signed 64-bit integers."
      );
    return sql`${value}`;
  },

  // SQLite uses 1/0 for booleans
  true: (): Sql => sql.raw("1"),

  false: (): Sql => sql.raw("0"),

  // SQLite requires JSON values to be stringified
  json: (v: unknown): Sql => sql`${JSON.stringify(v)}`,

  // SQLite has no temporal type, so the field's declaration is what the column
  // physically holds and the operand has to be the same kind of value: an ISO
  // string bound against an epoch-millisecond INTEGER matches no row and,
  // written, stores text the typed read then refuses. A TEXT-declared or
  // undeclared field keeps the ISO spelling byte for byte. The string is a
  // validated ISO timestamp — the ISO boundary owns that — and every
  // four-digit public instant round-trips through the Julian-day double.
  dateTime: (iso: string, nativeType?: NativeTypeDeclaration): Sql =>
    sql`${encodePhysicalDateTime(iso, sqliteDateTimePhysicalForm(nativeType))}`,

  // SQLite has no exact decimal type, so a decimal column stores the UNSCALED
  // INTEGER COEFFICIENT and an operand becomes that same coefficient. Integer
  // comparison is then exact numeric comparison, and ordering, aggregation
  // and arithmetic are exact for the same reason.
  //
  // The digits bind as TEXT and `CAST(... AS INTEGER)` reads them, rather than
  // riding a JavaScript number (which rounds above 2^53) or a bigint (which
  // D1 will not bind). SQLite's TEXT-to-INTEGER cast is a decimal integer
  // parse, not a float one.
  decimal: (canonical: string, descriptor: DecimalDescriptor): Sql =>
    new Sql(COEFFICIENT, [
      encodePhysicalDecimal(canonical, descriptor, "coefficient"),
    ]),

  // Every compact domain is a `BLOB` here and takes the payload's bytes as
  // the ordinary binary parameter a blob scalar already binds; a text-stored
  // domain takes the public string unchanged.
  id: (physical: string | Uint8Array, _representation: IdRepresentation): Sql =>
    sql`${physical}`,

  list: sqliteList,
};

const SQLITE_OPERATORS = {
  ...createComparisonOperators(),

  containsText: (column: Sql, value: Sql): Sql =>
    sql`instr(${column}, ${value}) > 0`,
  startsWithText: (column: Sql, value: Sql): Sql =>
    sql`substr(${column}, 1, length(${value})) COLLATE BINARY = ${value}`,
  endsWithText: (column: Sql, value: Sql): Sql =>
    sql`substr(${column}, length(${column}) - length(${value}) + 1) COLLATE BINARY = ${value}`,
  // SQLite's own `lower` folds ASCII only, unless the ICU extension replaced it.
  insensitiveText(kind: TextMatch, column: Sql, value: Sql): Sql {
    return this[`${kind}Text`](sql`lower(${column})`, sql`lower(${value})`);
  },
  // GLOB, not LIKE — and this is the one place the "portable escaped LIKE"
  // premise of Decision 7.3 does not survive contact with SQLite. Both of
  // SQLite's LIKE-optimization preconditions fail here: an ESCAPE clause
  // disqualifies the optimization outright, and with `case_sensitive_like`
  // off (the default, and connection-global, so not ours to flip) the
  // optimization additionally wants a NOCASE-collated index, while `push()`
  // only ever creates BINARY ones. Measured on better-sqlite3, 20k rows,
  // plain index: `col LIKE ? ESCAPE '\'` is a SCAN — exactly what the
  // `substr` spelling above already costs — AND it answers case-insensitively,
  // which would break the case-sensitivity contract this operator holds.
  //
  // GLOB has neither problem. It compares bytes, so it is case- and
  // accent-sensitive by construction (that is what `COLLATE BINARY` buys
  // above, so nothing is lost by dropping it), and it ranges on the ordinary
  // BINARY index: the same probe plans this as a covering index SEARCH over
  // 111 rows against a 20000-row SCAN. Its wildcards are `*`/`?`/`[`, and it
  // has no ESCAPE clause, so `escapeGlobLiteral` quotes them as classes.
  startsWithPrefix: (column: Sql, value: string): Sql =>
    sql`${column} GLOB ${`${escapeGlobLiteral(value)}*`}`,

  // `COLLATE BINARY` names a COLLATION, not a function of the column, and
  // SQLite's ordinary index is a BINARY index — so the case-sensitive
  // spelling is already the index-usable one and there is nothing to add.
  // Byte-identical to what shipped before §10.2.
  exactTextEq: (column: Sql, value: Sql): Sql =>
    sql`${column} COLLATE BINARY = ${value}`,
  exactTextIn: (column: Sql, values: Sql): Sql =>
    sql`${column} COLLATE BINARY IN ${values}`,

  ...createMembershipOperators(),

  ...createNullOperators(),

  ...createRangeOperators(),

  // Logical (vacuous cases use SQLite's 1/0 booleans)
  ...createLogicalOperators(SQLITE_LITERALS.true, SQLITE_LITERALS.false),

  ...createExistenceOperators(),
};

const SQLITE_EXPRESSIONS = {
  ...createCommonExpressions(),

  // SQLite lower() intentionally provides the portable ASCII-only contract.
  caseFold: (expr: Sql): Sql => sql`lower(${expr})`,
  caseSensitiveText: (expr: Sql): Sql => sql`${expr} COLLATE BINARY`,

  concat: pipeConcat,

  // SQLite has no GREATEST/LEAST; multi-arg MAX/MIN are the scalar forms
  greatest: (...exprs: Sql[]): Sql => sql`MAX(${sql.join(exprs, ", ")})`,
  least: (...exprs: Sql[]): Sql => sql`MIN(${sql.join(exprs, ", ")})`,

  // The expression form of `set.divide`'s integer arm, and for the same
  // reason: SQLite drivers bind JS numbers as REAL, so `x / ?` would run real
  // division. Casting the divisor to INTEGER makes it native INT/INT
  // division, truncating toward zero.
  integerDivide: (left: Sql, right: Sql): Sql =>
    sql`(${left} / CAST(${right} AS INTEGER))`,

  // A deferred SQLite decimal is already a captured coefficient. The
  // descriptor still travels through the common contract so no caller can
  // select this physical cast without naming the destination domain.
  decimalCast: (expr: Sql, _descriptor: DecimalDescriptor): Sql =>
    sql`CAST(${expr} AS INTEGER)`,

  idCast: (expr: Sql, representation: IdRepresentation): Sql =>
    representation === "bytes"
      ? sql`unhex(${expr})`
      : sql`CAST(${expr} AS TEXT)`,

  // SQLite type mappings
  cast: createCastExpression({
    text: "TEXT",
    integer: "INTEGER",
    bigint: "INTEGER",
    boolean: "INTEGER",
    numeric: "NUMERIC",
    float: "REAL",
  }),

  blobToHex: (expr: Sql): Sql => sql`lower(hex(${expr}))`,
};

const SQLITE_AGGREGATES = {
  ...createAggregateFunctions("9e999"),

  // The average of a coefficient column IS the half-even integer quotient of
  // its exact sum by its non-null count: dividing both the sum and the count
  // of `logical x 10^s` values leaves `average x 10^s`, so no scale factor
  // appears at all. `COUNT(column)` is zero exactly when `SUM` is NULL, so
  // the null-strict operators answer NULL for an empty or all-null group and
  // the zero divisor is never reached with a value.
  decimalAvg: (column: Sql, _descriptor: DecimalDescriptor): Sql =>
    halfEvenQuotient(
      SQLITE_INTEGERS,
      sql`SUM(${column})`,
      sql`COUNT(${column})`
    ),

  // A SQLite decimal aggregate is an int64 `SUM` over coefficients. Exact
  // operand admission follows the signed range rather than digit count: some
  // 19-digit values fit, while the next value past either endpoint would make
  // `CAST(... AS INTEGER)` saturate. The sum itself is `integerSum`'s, exact
  // past that range.
  decimalSumOperandPrecision: sqliteIntegerPrecision,

  // `>>` is arithmetic, so an int64 member is exactly `(x >> 32) * 2^32` plus
  // its second part. That part stays REAL for a non-integer member, which the
  // reader refuses as it refused the plain `SUM`.
  // `low` sums non-negative 32-bit remainders: carrying its high bits into
  // `high` leaves a pair that sorts exactly as the total. `value` is that
  // total inside int64 and its nearest double outside, below -2^63 at most
  // `-2^63 - 2048`: SQLite compares an integer with a double exactly, so it
  // is exact against every int64 operand (a decimal coefficient's whole
  // domain), and a number operand past int64 is told apart from every total
  // but those that round to it.
  integerSum: (column: Sql) => {
    const high = sql`SUM(${column} >> 32)`;
    const low = sql`SUM(${column} - ((${column} >> 32) << 32))`;
    const carried = sql`(${high} + (${low} >> 32))`;
    const rest = sql`(${low} & 4294967295)`;
    const double = sql`${carried} * 4294967296.0 + ${rest}`;
    return {
      parts: [high, low] as const,
      value: sql`CASE WHEN ${carried} > 2147483647 THEN ${double} WHEN ${carried} >= -2147483648 THEN ${carried} * 4294967296 + ${rest} ELSE MIN(${double}, -9223372036854777856.0) END`,
      order: [carried, rest],
    };
  },
};

// Compare every node, including empty containers. Array indices remain part
// of the path; object property insertion order does not. JSON numbers share
// one domain, while booleans, strings and JSON null retain their distinct type.
function sqliteJsonEquals(left: Sql, right: Sql): Sql {
  const nodes = (value: Sql) =>
    sql`SELECT fullkey, CASE WHEN type IN ('integer', 'real') THEN 'number' ELSE type END, atom FROM json_tree(${value})`;
  return sql`(CASE WHEN ${left} IS NULL OR ${right} IS NULL THEN NULL ELSE NOT EXISTS (${nodes(left)} EXCEPT ${nodes(right)}) AND NOT EXISTS (${nodes(right)} EXCEPT ${nodes(left)}) END)`;
}

const SQLITE_JSON_OBJECT_CHUNK = 50;
const SQLITE_JSON_SET_CHUNK = 49;
const SQLITE_JSON_ARRAY_CHUNK = 100;
const SQLITE_JSON_INSERT_CHUNK = 49;

const sqliteJsonObject = (pairs: [string, Sql][]): Sql => {
  if (pairs.length === 0) return sql.raw("json_object()");
  const first =
    pairs.length <= SQLITE_JSON_OBJECT_CHUNK
      ? pairs
      : pairs.slice(0, SQLITE_JSON_OBJECT_CHUNK);
  let expr = sql`json_object(${sql.join(
    first.flatMap(([key, value]) => [sql`${key}`, value]),
    ", "
  )})`;
  for (
    let i = SQLITE_JSON_OBJECT_CHUNK;
    i < pairs.length;
    i += SQLITE_JSON_SET_CHUNK
  ) {
    const chunk = pairs.slice(i, i + SQLITE_JSON_SET_CHUNK);
    const args = chunk.flatMap(([key, value]) => [
      sql`${`$.${JSON.stringify(key)}`}`,
      value,
    ]);
    expr = sql`json_set(${expr}, ${sql.join(args, ", ")})`;
  }
  return expr;
};

const sqliteJsonArray = (items: Sql[]): Sql => {
  if (items.length === 0) return sql.raw("json_array()");
  if (items.length <= SQLITE_JSON_ARRAY_CHUNK)
    return sql`json_array(${sql.join(items, ", ")})`;
  let expr = sql`json_array(${sql.join(
    items.slice(0, SQLITE_JSON_ARRAY_CHUNK),
    ", "
  )})`;
  for (
    let i = SQLITE_JSON_ARRAY_CHUNK;
    i < items.length;
    i += SQLITE_JSON_INSERT_CHUNK
  ) {
    const chunk = items.slice(i, i + SQLITE_JSON_INSERT_CHUNK);
    const args = chunk.flatMap((value) => [sql.raw("'$[#]'"), value]);
    expr = sql`json_insert(${expr}, ${sql.join(args, ", ")})`;
  }
  return expr;
};

const SQLITE_JSON = {
  equals: sqliteJsonEquals,
  number: (expression: Sql): Sql =>
    sql`CASE WHEN ${expression} IS NULL THEN NULL ELSE printf(${sql.raw(`'${SQLITE_BINARY64_FORMAT}'`)}, ${expression}) END`,
  boolean: (condition: Sql): Sql =>
    sql`json(CASE WHEN ${condition} THEN 'true' ELSE 'false' END)`,
  // SQLite drops the JSON subtype across scalar-subquery boundaries. Restore it
  // before embedding the value in json_object/json_array, or an object becomes a
  // quoted JSON string inside the outer document.
  document: (expression: Sql): Sql => sql`json(${expression})`,

  object: sqliteJsonObject,

  array: sqliteJsonArray,

  emptyArray: (): Sql => sql.raw("json_array()"),

  // `expr` carries the JSON subtype (a json_object call, or a subquery
  // column restored through `document`), so it is aggregated as JSON, not
  // quoted as a string. Over no rows json_group_array is `[]`, never NULL.
  agg: (expr: Sql): Sql => sql`json_group_array(${expr})`,

  objectFromColumns: sqliteJsonObject,

  // `->` returns the value as canonical JSON text ('"str"', '2', 'null'),
  // the same format json.value binds, so extracted values compare with
  // plain equality (json_extract would return native SQL values instead)
  extract: jsonExtract,

  // `->>` returns text with strings unquoted, for LIKE matching
  extractText: jsonExtractText,

  // json_type reads the chained `->` result (canonical JSON text), so it
  // sees 'integer'/'real' only for real JSON numbers; every other shape —
  // and an absent path, where `->` is NULL — falls through to NULL
  numberAtPath(column: Sql, path: string[]): Sql {
    return sql`(CASE WHEN json_type(${this.extract(column, path)}) IN ('integer', 'real') THEN CAST(${this.extractText(column, path)} AS REAL) END)`;
  },

  // COLLATE BINARY is SQLite's default for these columns; naming it keeps
  // the code-point ordering contract explicit alongside PG's COLLATE "C"
  stringAtPath(column: Sql, path: string[]): Sql {
    return sql`((CASE WHEN json_type(${this.extract(column, path)}) = 'text' THEN ${this.extractText(column, path)} END) COLLATE BINARY)`;
  },
  // `lower` folds the same way under any collation, so the pin can stay.
  foldableStringAtPath(column: Sql, path: string[]): Sql {
    return this.stringAtPath(column, path);
  },

  contains: (target: Sql, value: Sql): Sql =>
    sql`(json_type(${target}) = 'array' AND NOT EXISTS (SELECT 1 FROM json_each(${value}) AS required WHERE NOT EXISTS (SELECT 1 FROM json_each(${target}) AS candidate WHERE ${sqliteJsonEquals(sql`${target} -> candidate.fullkey`, sql`${value} -> required.fullkey`)})))`,

  lastElement: (target: Sql): Sql => sql`${target} -> '$[#-1]'`,

  value: (v: unknown): Sql => sql`${stringifyJson(v)}`,
};

const SQLITE_ARRAYS = {
  // SQLite uses JSON arrays
  literal: sqliteJsonArray,

  value: sqliteJsonListValue,

  // Deliberately the same container, by identity: SQLite stores an enum LIST
  // as JSON like every other list, so its members are ordinary JSON strings
  // and there is no element type to spell. The `TEXT CHECK(col IN ...)`
  // describes one member.
  enumValue: sqliteJsonListValue,

  // Check if value exists in JSON array using json_each; preserve SQL 3-valued
  // NULL semantics when the column itself is NULL (matching PG, MySQL, Snowflake).
  has: (column: Sql, value: Sql): Sql =>
    sql`CASE WHEN ${column} IS NULL THEN NULL ELSE EXISTS (SELECT 1 FROM json_each(${column}) WHERE value = ${value}) END`,

  hasEvery: (column: Sql, values: Sql): Sql =>
    sql`CASE WHEN ${column} IS NULL THEN NULL ELSE (SELECT COUNT(*) FROM json_each(${values}) WHERE value IN (SELECT value FROM json_each(${column}))) = json_array_length(${values}) END`,

  hasSome: (column: Sql, values: Sql): Sql =>
    sql`CASE WHEN ${column} IS NULL THEN NULL ELSE EXISTS (SELECT 1 FROM json_each(${column}) AS a, json_each(${values}) AS b WHERE a.value = b.value) END`,

  isEmpty: (column: Sql): Sql =>
    sql`(json_array_length(${column}) = 0 OR ${column} IS NULL)`,

  // The column already stores the container as TEXT (its declared type is
  // TEXT, not JSON, precisely so the descriptor's CHECK can hold it). The
  // cast is what stops a JSON carrier from embedding it as a document and a
  // driver from handing back anything but the stored bytes.
  exactNumericProjection: (column: Sql): Sql => sql`CAST(${column} AS TEXT)`,

  length: (column: Sql): Sql => sql`json_array_length(${column})`,

  get: (column: Sql, index: Sql): Sql =>
    sql`json_extract(${column}, '$[' || ${index} || ']')`,

  push: (column: Sql, value: Sql): Sql =>
    sql`json_insert(${column}, '$[#]', ${value})`,

  set: (column: Sql, index: Sql, value: Sql): Sql =>
    sql`json_set(${column}, '$[' || ${index} || ']', ${value})`,
};

const SQLITE_ORDER_BY = {
  ...createDirectionOrderBy(),
  ...createNativeNullsOrderBy(),
};

const SQLITE_SET = {
  ...createNumericSetOperations(),

  increment: (column: Sql, by: Sql, target?: ArithmeticTarget): Sql => {
    const src = target?.source ?? column;
    const domain = target?.domain;
    if (!domain) return sql`${column} = ${src} + ${by}`;
    return guardedNumericAssignment(
      column,
      src,
      sql`${src} + ${sqliteOperand(by, domain)}`,
      domain
    );
  },

  decrement: (column: Sql, by: Sql, target?: ArithmeticTarget): Sql => {
    const src = target?.source ?? column;
    const domain = target?.domain;
    if (!domain) return sql`${column} = ${src} - ${by}`;
    return guardedNumericAssignment(
      column,
      src,
      sql`${src} - ${sqliteOperand(by, domain)}`,
      domain
    );
  },

  // `x * y / 10^s` in coefficient space, rounded half to even. The guard is
  // the multiply's own: `x * y` is the only intermediate here that can leave
  // int64, and it does so exactly when the result cannot fit the field.
  multiply: (column: Sql, by: Sql, target?: ArithmeticTarget): Sql => {
    const src = target?.source ?? column;
    const descriptor = target?.decimal;
    if (descriptor) {
      return guardedCoefficientAssignment(
        column,
        src,
        sql`${by} = 0 OR ABS(${src}) <= ${SQLITE_INTERMEDIATE_LIMIT} / ABS(${by})`,
        halfEvenQuotient(
          SQLITE_INTEGERS,
          sql`(${src} * ${by})`,
          scaleFactorSql(descriptor.scale)
        ),
        descriptor
      );
    }
    const domain = target?.domain;
    if (!domain) return sql`${column} = ${src} * ${by}`;
    return guardedNumericAssignment(
      column,
      src,
      sql`${src} * ${sqliteOperand(by, domain)}`,
      domain
    );
  },

  // `x * 10^s / y` in coefficient space, rounded half to even; the divisor's
  // sign moves onto the numerator so the rule always sees a positive divisor.
  // `y` is never zero — division by canonical zero is refused before I/O.
  //
  // SQLite drivers bind JS numbers as REAL, so `col / ?` runs real division
  // and would persist a fractional value into an INTEGER column. Casting the
  // divisor to INTEGER makes it native INT/INT division (truncating toward
  // zero, matching Postgres) for integer columns; real columns keep real
  // division since the column itself carries REAL affinity.
  divide: (column: Sql, by: Sql, target?: ArithmeticTarget): Sql => {
    const src = target?.source ?? column;
    const descriptor = target?.decimal;
    if (descriptor) {
      const factor = scaleFactorSql(descriptor.scale);
      return guardedCoefficientAssignment(
        column,
        src,
        sql`ABS(${src}) <= ${SQLITE_INTERMEDIATE_LIMIT} / ${factor}`,
        halfEvenQuotient(
          SQLITE_INTEGERS,
          signedNumerator(sql`(${src} * ${factor})`, by),
          sql`ABS(${by})`
        ),
        descriptor
      );
    }
    const domain = target?.domain;
    if (domain) {
      return guardedNumericAssignment(
        column,
        src,
        sql`${src} / ${sqliteOperand(by, domain)}`,
        domain
      );
    }
    return target?.integer
      ? sql`${column} = ${src} / CAST(${by} AS INTEGER)`
      : sql`${column} = ${src} / ${by}`;
  },

  push: (column: Sql, values: Sql): Sql =>
    sql`${column} = ${jsonArrayConcat(
      sql`json(COALESCE(${column}, '[]'))`,
      values
    )}`,

  unshift: (column: Sql, values: Sql): Sql =>
    sql`${column} = ${jsonArrayConcat(
      values,
      sql`json(COALESCE(${column}, '[]'))`
    )}`,
};

const SQLITE_MUTATIONS = {
  skipDuplicatesStrategy: "sql" as const,
  insert: createInsertStatement(quoteIdent),
  insertAbsent: createInsertAbsent(quoteIdent),
  insertDefault: (table: Sql): Sql => sql`INSERT INTO ${table} DEFAULT VALUES`,

  ...createMutationCommands(),

  // SQLite 3.35+ supports RETURNING
  returning: (columns: Sql): Sql => sql`RETURNING ${columns}`,

  // SQLite uses same ON CONFLICT syntax as PostgreSQL (3.24+/3.35+)
  ...createOnConflictBuilders(),
};

const sqliteAssert =
  (not: string) =>
  (query: Sql): Sql =>
    sql`SELECT CASE WHEN ${sql.raw(not)}EXISTS (${query}) THEN 1 ELSE json_extract('x', '$') END AS "__viborm_assert__"`;

const SQLITE_ASSERTIONS = {
  exists: sqliteAssert(""),
  notExists: sqliteAssert("NOT "),
};

const noSqliteJoin =
  (feature: string) =>
  (..._args: unknown[]): never => {
    throw new Error(`SQLite does not support ${feature}.`);
  };

const SQLITE_JOINS = {
  ...createCoreJoins(),
  right: noSqliteJoin("RIGHT JOIN"),
  full: noSqliteJoin("FULL OUTER JOIN"),
  lateral: noSqliteJoin("LATERAL joins"),
  lateralLeft: noSqliteJoin("LATERAL joins"),
};

const SQLITE_CAPABILITIES = {
  carriesDocumentsAsArrays: true,
  supportsReturning: true, // SQLite 3.35+
  // FALSE IN FACT, and it read `true` until the Phase 8 fold gave the flag its
  // first reader (query-performance-plan Phase 10.1). SQLite's `WITH` grammar
  // admits a SELECT and nothing else: measured on SQLite 3.51.2, each of
  // `WITH x AS (UPDATE …/INSERT …/DELETE … RETURNING …) SELECT * FROM x` is a
  // parse error (`near "UPDATE": syntax error`). Kept as a capability rather
  // than deleted because Phase 8's `WITH u AS (UPDATE … RETURNING *) SELECT …`
  // fold reads it to decide whether it may emit at all.
  supportsCteWithMutations: false,
  supportsFullOuterJoin: false,
  supportsLateralJoins: false, // SQLite does not support LATERAL joins
  supportsVector: false,
  supportsUpsertWhere: true, // SQLite supports WHERE in ON CONFLICT (3.24+)
  supportsTargetedUpsert: true, // ON CONFLICT (cols) arbitrates on those cols
  supportsMutationTargetInSubquery: true,
  // UPDATE/DELETE ... LIMIT needs SQLITE_ENABLE_UPDATE_DELETE_LIMIT, which is
  // off in the builds this project targets (better-sqlite3, libSQL, D1).
  supportsMutationRowLimit: false,
  supportsRowLocks: false,
  joinsJunctionFilters: true,
};

const SQLITE_RESULT: AdapterResultParser = {
  // SQLite has no exact decimal type: a decimal column IS its unscaled
  // integer coefficient, and every projection casts it to text before a
  // driver turns an int64 into a double. The result boundary cannot tell the
  // two vocabularies apart by inspection, so the promise is declared here.
  decimalRepresentation: "coefficient",

  // A decimal LIST is TEXT holding a JSON array of those same coefficients,
  // stated separately because the two facts are separate: a dialect can spell
  // its scalar decimals exactly and still have no exact decimal inside JSON.
  decimalListRepresentation: "coefficient",

  // The same reading the `dateTime` literal above lowers through, so a column
  // is read back in the vocabulary it was written in.
  dateTimeRepresentation: sqliteDateTimePhysicalForm,

  // Derived from the ONE storage owner, so the column the migration creates
  // and the value this reads back cannot be two decisions.
  idRepresentation: (domain, nativeType) =>
    idStorageOf(domain, nativeType, "sqlite")?.representation ?? "text",

  parseResult: passThroughParseResult,
  parseRelation: passThroughParseRelation,
  parseField: passThroughParseField,
};

const SQLITE_IDENTIFIERS = createIdentifiers(quoteIdent);
// The main database's tables: a caller's CTE cannot stand for one of them.
const SQLITE_PINNED_TABLE = createIdentifiers(quoteIdent, "main").table;

const SQLITE_CLAUSES = createStandardClauses();

const SQLITE_FILTERS = createRelationFilters();

// Every table but a WITHOUT ROWID one keeps an implicit rowid.
const SQLITE_SUBQUERIES = createSubqueries(quoteIdent, true);

// A member is written once and inlined at every use: one a nested body reads
// is compiled again inside each use of that body, so it is materialized.
const SQLITE_CTE = createCteBuilders(quoteIdent, {
  materializing: sql.raw("MATERIALIZED"),
});

const SQLITE_SET_OPERATIONS = createSetOperations();

const SQLITE_RAW = createRawSql();

/**
 * `and` nesting its members as a balanced tree, about log2(n) levels for n
 * members, where `and` itself nests one level per member.
 */
function balancedConjunction(
  and: (...conditions: Sql[]) => Sql
): (...conditions: Sql[]) => Sql {
  const balanced = (...conditions: Sql[]): Sql => {
    if (conditions.length <= 2) return and(...conditions);
    const middle = Math.floor(conditions.length / 2);
    return and(
      balanced(...conditions.slice(0, middle)),
      balanced(...conditions.slice(middle))
    );
  };
  return balanced;
}

const SQLITE_NO_LIMIT = sql.raw("-1");
const SQLITE_LAST_INSERT_ID = (): Sql => sql.raw("last_insert_rowid()");
const SQLITE_BALANCED_AND = balancedConjunction(SQLITE_OPERATORS.and);
const SQLITE_SHALLOW_EXISTS_CHECK: typeof SQLITE_SUBQUERIES.existsCheck = (
  from,
  where
) => sql`SELECT 1 FROM (${SQLITE_SUBQUERIES.existsCheck(from, where)})`;
const SQLITE_SHALLOW_ISOLATED: NonNullable<
  typeof SQLITE_SUBQUERIES.isolated
> = (condition) => sql`EXISTS (SELECT 1 FROM (SELECT 1 WHERE ${condition}))`;

function createSqliteGeoPoint(adapter: SQLiteAdapter): GeoPointSql {
  const longitude = (point: Sql): Sql =>
    adapter.json.numberAtPath(point, ["longitude"]);
  const latitude = (point: Sql): Sql =>
    adapter.json.numberAtPath(point, ["latitude"]);
  const ops = {
    and: (...conditions: Sql[]) => adapter.operators.and(...conditions),
    or: (...conditions: Sql[]) => adapter.operators.or(...conditions),
    eq: (left: Sql, right: Sql) => adapter.operators.eq(left, right),
    gte: (left: Sql, right: Sql) => adapter.operators.gte(left, right),
    lte: (left: Sql, right: Sql) => adapter.operators.lte(left, right),
  };
  return {
    value: (pointLongitude, pointLatitude) =>
      sql`json_object('longitude', ${adapter.json.document(adapter.json.number(pointLongitude))}, 'latitude', ${adapter.json.document(adapter.json.number(pointLatitude))})`,
    longitude,
    latitude,
    ...createGeoPointCoordinatePredicates(longitude, latitude, ops),
  };
}

function createSqliteBatchRefs(
  adapter: SQLiteAdapter,
  temporaryObjects: boolean
): BatchReferenceSqlAdapter {
  const table = sql.raw(quoteIdent(BATCH_REFS_TABLE));
  const create = sql.raw(
    temporaryObjects
      ? "CREATE TEMP TABLE IF NOT EXISTS"
      : "CREATE TABLE IF NOT EXISTS"
  );
  return createOnConflictBatchRefs({
    table,
    batchIdColumn: sql.raw('"batch_id"'),
    keyColumn: sql.raw('"ref_key"'),
    valueColumn: sql.raw('"ref_value"'),
    createTable: sql`${create} ${table} ("batch_id" TEXT NOT NULL, "ref_key" TEXT NOT NULL, "ref_value" TEXT, PRIMARY KEY ("batch_id", "ref_key"))`,
    castValue: (valueSql) => sql`CAST((${valueSql}) AS TEXT)`,
    lastInsertId: () => adapter.lastInsertId(),
  });
}

/** Canonical unmutated SQLiteAdapter per option profile for `sharedQueries`. */
const STOCK_SQLITE_ADAPTERS = new Map<string, SQLiteAdapter>();
let creatingCanonicalSqlite = false;

/** Check an own data property without invoking getters on accessor overrides. */
function ownDataEquals(obj: object, key: string, expected: unknown): boolean {
  const desc = Object.getOwnPropertyDescriptor(obj, key);
  if (desc === undefined) return false;
  return "value" in desc && desc.value === expected;
}

/** Check every own data property of `live` matches `stock` without invoking getters. */
function sameOwnData(live: object, stock: object): boolean {
  const stockKeys = Object.keys(stock);
  const liveKeys = Object.keys(live);
  if (liveKeys.length !== stockKeys.length) return false;
  for (const key of stockKeys) {
    const desc = Object.getOwnPropertyDescriptor(live, key);
    if (
      desc === undefined ||
      !("value" in desc) ||
      desc.value !== (stock as Record<string, unknown>)[key]
    )
      return false;
  }
  return true;
}

const SQLITE_GROUP_KEYS = [
  "identifiers",
  "literals",
  "operators",
  "expressions",
  "aggregates",
  "json",
  "arrays",
  "orderBy",
  "clauses",
  "set",
  "filters",
  "subqueries",
  "cte",
  "mutations",
  "assertions",
  "joins",
  "setOperations",
  "capabilities",
  "vector",
  "result",
] as const;

export class SQLiteAdapter implements DatabaseAdapter {
  constructor(options: SQLiteAdapterOptions = {}) {
    const isCanonical = creatingCanonicalSqlite;
    const {
      temporaryObjects = true,
      deepExpressions = true,
      sharedRelationBodies = false,
      compoundSelectTerms,
      relationsPerStatement,
      countsCascadedChanges,
      castBigIntLiterals = false,
    } = options;
    this.geoPoint = createSqliteGeoPoint(this);
    installGeoPointSql(this, this.geoPoint);
    if (castBigIntLiterals) {
      this.literals.value = SQLITE_CAST_BIGINT_VALUE;
    }
    if (!deepExpressions) {
      this.subqueries.existsCheck = SQLITE_SHALLOW_EXISTS_CHECK;
      // A derived table's `WHERE` is resolved on its own branch: a level's
      // row domain costs its height there, once, not at every level below.
      this.subqueries.isolated = SQLITE_SHALLOW_ISOLATED;
      this.operators.and = SQLITE_BALANCED_AND;
      this.capabilities.boundsExpressionDepth = true;
    }
    if (sharedRelationBodies) this.capabilities.sharesRelationBodies = true;
    if (compoundSelectTerms !== undefined)
      this.capabilities.compoundSelectTerms = compoundSelectTerms;
    if (relationsPerStatement !== undefined)
      this.capabilities.relationsPerStatement = relationsPerStatement;
    if (countsCascadedChanges) this.capabilities.countsCascadedChanges = true;
    const profileKey = `${temporaryObjects ? 1 : 0}:${deepExpressions ? 1 : 0}:${sharedRelationBodies ? 1 : 0}:${compoundSelectTerms ?? ""}:${relationsPerStatement ?? ""}:${countsCascadedChanges ? 1 : 0}:${castBigIntLiterals ? 1 : 0}`;
    const adapter = this;
    let batchRefs: BatchReferenceSqlAdapter | undefined;
    installAdapterInternals(this, {
      get batchRefs() {
        batchRefs ??= createSqliteBatchRefs(adapter, temporaryObjects);
        return batchRefs;
      },
      constraints: sqliteConstraintIdentities,
      pinnedTable: SQLITE_PINNED_TABLE,
      select: (parts: QueryParts): Sql => {
        // SQLite doesn't support DISTINCT ON natively
        // Simulate using ROW_NUMBER() OVER (PARTITION BY ... ORDER BY ...)
        if (parts.distinct) {
          return assembleDistinctOnEmulation(
            parts,
            parts.distinct,
            this.identifiers.escape,
            this.noLimitValue
          );
        }
        // SQLite uses database-level locking, so FOR UPDATE is a no-op
        // (ignoring parts.forUpdate intentionally)
        return assembleSelectQuery(parts, {
          forUpdate: "omit",
          noLimitValue: this.noLimitValue,
        });
      },
      sharedAdapter: isCanonical
        ? () => this
        : () => {
            if (Object.getPrototypeOf(this) !== SQLiteAdapter.prototype)
              return undefined;
            if (
              !(
                ownDataEquals(this, "raw", SQLITE_RAW) &&
                ownDataEquals(this, "noLimitValue", SQLITE_NO_LIMIT) &&
                ownDataEquals(this, "lastInsertId", SQLITE_LAST_INSERT_ID) &&
                Object.getOwnPropertyDescriptor(this, "refreshAuto") ===
                  undefined
              )
            )
              return undefined;
            let canonical = STOCK_SQLITE_ADAPTERS.get(profileKey);
            if (canonical === undefined) {
              creatingCanonicalSqlite = true;
              try {
                canonical = new SQLiteAdapter(options);
              } finally {
                creatingCanonicalSqlite = false;
              }
              STOCK_SQLITE_ADAPTERS.set(profileKey, canonical);
            }
            for (const key of SQLITE_GROUP_KEYS) {
              const desc = Object.getOwnPropertyDescriptor(this, key);
              if (
                desc === undefined ||
                !("value" in desc) ||
                typeof desc.value !== "object" ||
                desc.value === null ||
                !sameOwnData(desc.value as object, canonical[key])
              )
                return undefined;
            }
            return canonical;
          },
    });
  }

  raw = SQLITE_RAW;

  identifiers = { ...SQLITE_IDENTIFIERS };

  literals = { ...SQLITE_LITERALS };

  operators = { ...SQLITE_OPERATORS };

  expressions = { ...SQLITE_EXPRESSIONS };

  aggregates = { ...SQLITE_AGGREGATES };

  // SQLite 3.38+ JSON functions
  json = { ...SQLITE_JSON };

  arrays = { ...SQLITE_ARRAYS };

  // SQLite parses NULLS FIRST/LAST natively since 3.30 (2019-10-04), which is
  // below this adapter's documented 3.35+ floor. The `(col IS NULL)` emulation
  // this replaces was an extra leading sort key, and an index can never supply
  // a sort key that is an expression: on a 100,000-row table with an index over
  // the sort columns, the emulated spelling planned `SCAN t | USE TEMP B-TREE
  // FOR ORDER BY` at 3.356 ms per page and the native one plans `SCAN t USING
  // INDEX` at 0.005 ms. MySQL keeps the emulation — it has no native syntax at
  // any version.
  orderBy = { ...SQLITE_ORDER_BY };

  clauses = { ...SQLITE_CLAUSES };

  set = { ...SQLITE_SET };

  filters = { ...SQLITE_FILTERS };

  subqueries = { ...SQLITE_SUBQUERIES };

  // SQLite has no bare OFFSET; LIMIT -1 means "no limit"
  noLimitValue = SQLITE_NO_LIMIT;

  cte = { ...SQLITE_CTE };

  mutations = { ...SQLITE_MUTATIONS };

  assertions = { ...SQLITE_ASSERTIONS };

  joins = { ...SQLITE_JOINS };

  setOperations = { ...SQLITE_SET_OPERATIONS };

  capabilities: DatabaseAdapter["capabilities"] = { ...SQLITE_CAPABILITIES };

  lastInsertId = SQLITE_LAST_INSERT_ID;

  vector = { ...unsupportedVector };

  fulltext: FulltextSql = {
    engineId: "sqlite-fts5",
    requiresBaseTableCtid: true,
    match(ctx: FulltextMatchContext): Sql {
      if (ctx.isView) {
        throw new UnsupportedOperationError(
          `SQLite FTS5 full-text search is not supported on views ("${ctx.tableName}").`
        );
      }
      const ftsQuery = formatSqliteFts5Query(ctx.query, ctx.mode);
      if (ftsQuery === undefined) return sql`(1 = 0)`;
      const indexName =
        ctx.indexName ??
        defaultSqliteFts5IndexName(
          ctx.tableName,
          ctx.columns.map((c) => c.fieldName)
        );
      const ftsTable = sql.raw(quoteIdent(sqliteFts5TableName(indexName)));
      const alias = sql.raw(quoteIdent(ctx.tableAlias));
      return sql`(${alias}."rowid" IN (SELECT "rowid" FROM ${ftsTable} WHERE ${ftsTable} MATCH ${ftsQuery}))`;
    },
    score(ctx: FulltextMatchContext) {
      if (ctx.isView) {
        throw new UnsupportedOperationError(
          `SQLite FTS5 full-text relevance is not supported on views ("${ctx.tableName}").`
        );
      }
      const ftsQuery = formatSqliteFts5Query(ctx.query, ctx.mode);
      if (ftsQuery === undefined) {
        return {
          expr: sql`0.0`,
          direction: "desc" as const,
          match: sql`(1 = 0)`,
        };
      }
      const indexName =
        ctx.indexName ??
        defaultSqliteFts5IndexName(
          ctx.tableName,
          ctx.columns.map((c) => c.fieldName)
        );
      const ftsTable = sql.raw(quoteIdent(sqliteFts5TableName(indexName)));
      const alias = sql.raw(quoteIdent(ctx.tableAlias));
      return {
        expr: sql`COALESCE((SELECT (-bm25(${ftsTable})) FROM ${ftsTable} WHERE ${ftsTable} MATCH ${ftsQuery} AND ${ftsTable}."rowid" = ${alias}."rowid"), 0.0)`,
        direction: "desc" as const,
        match: sql`(${alias}."rowid" IN (SELECT "rowid" FROM ${ftsTable} WHERE ${ftsTable} MATCH ${ftsQuery}))`,
      };
    },
  };

  readonly geoPoint: GeoPointSql;

  refreshAuto(table: string, body: string): Sql[] {
    const stored = this.identifiers.table(table);
    return [
      sql`DELETE FROM ${stored}`,
      sql`INSERT INTO ${stored} SELECT * FROM ${this.identifiers.table(body)}`,
    ];
  }

  result: AdapterResultParser = { ...SQLITE_RESULT };
}
