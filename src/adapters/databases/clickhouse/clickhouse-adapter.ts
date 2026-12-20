/** ClickHouse SQL for read operations. */
import {
  FeatureNotSupportedError,
  QueryError,
  UnsupportedOperationError,
  VibORMErrorCode,
} from "@errors";
import { Sql, sql } from "@sql";
import { toDecimal } from "@validation/primitives/decimal-codec";
import { installAdapterInternals } from "../../adapter-internals";
import type { QueryParts } from "../../adapter-query-parts";
import {
  passThroughParseField,
  passThroughParseRelation,
  passThroughParseResult,
} from "../../adapter-result-parser";
import type { DatabaseAdapter, TextMatch } from "../../database-adapter";
import { halfEvenQuotient } from "../../shared/decimal-arithmetic";
import { createReadOnlyWriteParts } from "../../shared/read-only";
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
} from "../../shared/standard-sql";
import { quoteClickHouse } from "./identifiers";

function write(): never {
  throw new FeatureNotSupportedError(
    "clickhouse",
    "write",
    "VibORM only reads ClickHouse."
  );
}
const readOnly = createReadOnlyWriteParts(write);
function unsupported(): never {
  throw new UnsupportedOperationError(
    "ClickHouse reads do not support this operation.",
    { meta: { dialect: "clickhouse" } }
  );
}

// `concat(x, '')` stringifies UUID and Enum values without stripping trailing
// NUL bytes from FixedString, matching what JSONCompact reads return.
const asText = (expr: Sql) => sql`toString(${expr})`;
const text = (expr: Sql) => sql`concat(${expr}, '')`;
const fold = (x: Sql) => sql`lowerUTF8(${text(x)})`;
const matches = {
  contains: (column: Sql, value: Sql) =>
    sql`positionUTF8(${text(column)}, ${text(value)}) > 0`,
  startsWith: (column: Sql, value: Sql, coerce = text) =>
    sql`startsWith(${coerce(column)}, ${coerce(value)})`,
  endsWith: (column: Sql, value: Sql, coerce = text) =>
    sql`endsWith(${coerce(column)}, ${coerce(value)})`,
};

// Date32 and DateTime64 silently clamp out-of-range ISO input.
export function clickHouseDate(iso: string) {
  if (iso < "1900-01-01" || iso >= "2300-01-01")
    throw new QueryError("ClickHouse dates must be in years 1900–2299.", {
      code: VibORMErrorCode.QUERY_OUT_OF_RANGE,
      meta: { dialect: "clickhouse" },
    });
  return iso;
}

// A Decimal256 coefficient can fill 76 digits. Split it before summing:
// each limb plus a UInt64 row count fits in 58 digits. Divide the high
// sum first, carrying its remainder into the low limb. The radix is even,
// so rounding the low quotient once also settles ties in the full result.
const radix = sql.raw("toInt256('100000000000000000000000000000000000000')");
const highSum = (coefficient: Sql) =>
  sql`sum(intDiv(${coefficient}, ${radix}))`;
// Multiplying by a scale-zero Decimal256 keeps the source scale, including
// scale zero for integer columns. Even Decimal256 can wrap. The discarded
// low limbs sum to less than 10^58 for any UInt64 count. Above two radix
// units in the high sum we are outside 76 digits, below it safely inside
// signed Int256. throwIf returns zero on success.
function exactSum(column: Sql) {
  const wide = sql`(${column} * toDecimal256(1, 0))`;
  const high = highSum(sql`reinterpretAsInt256(${wide})`);
  return sql`(sumOrNull(${wide}) + throwIf(abs(${high}) >= ${radix} * 2, 'ClickHouse sum exceeds Decimal256'))`;
}
const decimalAvg: DatabaseAdapter["aggregates"]["decimalAvg"] = (
  column,
  { scale }
) => {
  const digits = sql.raw(String(scale));
  const coefficient = sql`reinterpretAsInt256(toDecimal256(${column}, ${digits}))`;
  const n = sql`nullIf(toInt256(count(${column})), 0)`;
  const high = highSum(coefficient);
  const low = sql`sum(modulo(${coefficient}, ${radix}))`;
  const mixed = sql`(modulo(${high}, ${n}) * ${radix} + ${low})`;
  const rounded = halfEvenQuotient(
    {
      quotient: (a, b) => sql`intDiv(${a}, ${b})`,
      remainder: (a, b) => sql`modulo(${a}, ${b})`,
    },
    mixed,
    n
  );
  return sql`reinterpret(intDiv(${high}, ${n}) * ${radix} + ${rounded}, 'Decimal(76, ${digits})')`;
};
// A split floating sum is itself an array inside the aggregate record.
// Embed its tuple directly so the outer toJSONString serializes it once.
class CarriedTuple extends Sql {
  readonly tuple: Sql;
  constructor(tuple: Sql) {
    super(["toJSONString(", ")"], [tuple]);
    this.tuple = tuple;
  }
}
function array(items: Sql[]) {
  const members = items.map((item) =>
    item instanceof CarriedTuple ? item.tuple : item
  );
  return new CarriedTuple(sql`tuple(${sql.join(members, ", ")})`);
}
// The engine supplies exact decimal list members as canonical text.
// Compare string/bigint/decimal lists in the text domain to avoid
// signed/unsigned and decimal/string coercions, while comparing floating and
// JS number lists in Float64 so Float32 values round-trip identically to
// scalar comparisons. Temporal lists compare as instants.
class TextList extends Sql {}
class NumberList extends Sql {}
const list: DatabaseAdapter["arrays"]["value"] = (values, temporal) => {
  if (!values.length) return sql.raw("[]");
  if (temporal === "date" || temporal === "datetime") {
    for (const value of values) clickHouseDate(String(value));
    return temporal === "date"
      ? sql`arrayMap(x -> toDate32(x), ${values})`
      : sql`arrayMap(x -> parseDateTime64BestEffort(x, 3, 'UTC'), ${values})`;
  }
  const first: unknown = values[0];
  if (typeof first === "number") {
    // Non-integer arrays bind through reinterpretAsFloat64, already Array(Float64).
    // Safe-integer arrays bind as Array(Int64) and need widening to Float64.
    let safe = Number.isSafeInteger(first);
    for (let i = 1; safe && i < values.length; i++)
      if (!Number.isSafeInteger(values[i])) safe = false;
    return new NumberList(
      safe ? ["arrayMap(x -> toFloat64(x), ", ")"] : ["", ""],
      [values]
    );
  }
  if (typeof first === "bigint") {
    const items = [String(first)];
    for (let i = 1; i < values.length; i++) items.push(String(values[i]));
    return new TextList(["arrayMap(x -> concat(x, ''), ", ")"], [items]);
  }
  return new TextList(["arrayMap(x -> concat(x, ''), ", ")"], [values]);
};
const stringList = (expr: Sql) => sql`arrayMap(x -> concat(x, ''), ${expr})`;
const floatList = (expr: Sql) => sql`arrayMap(x -> toFloat64(x), ${expr})`;
const listColumn = (column: Sql, values: Sql) =>
  values instanceof TextList
    ? stringList(column)
    : values instanceof NumberList
      ? floatList(column)
      : column;
const cast = createCastExpression({
  text: "String",
  integer: "Int32",
  bigint: "Int64",
  float: "Float64",
  numeric: "Float64",
  boolean: "Bool",
});
export class ClickHouseAdapter implements DatabaseAdapter {
  declare readonly namespace: string;
  readonly identifiers: DatabaseAdapter["identifiers"];
  constructor(database: string) {
    Object.defineProperty(this, "namespace", {
      value: database,
      enumerable: true,
    });
    this.identifiers = createIdentifiers(
      quoteClickHouse,
      database,
      this.capabilities.namesQualifiedColumns
    );
    installAdapterInternals(this, {
      batchRefs: readOnly.batchRefs,
      constraints: readOnly.constraints,
      select: this.#select,
    });
  }

  raw = createRawSql();
  literals: DatabaseAdapter["literals"] = {
    ...createStandardLiterals(),
    true: () => sql.raw("TRUE"),
    false: () => sql.raw("FALSE"),
    dateTime: (iso) =>
      iso.length === 10
        ? sql`toDate32(${clickHouseDate(iso)})`
        : sql`${new Date(iso)}`,
    time: unsupported,
    decimal: (canonical) => sql`${toDecimal(canonical)}`,
    id: (physical) => sql`${physical}`,
    json: unsupported,
  };
  operators = {
    ...createComparisonOperators(),
    ...createMembershipOperators(),
    ...createNullOperators(),
    ...createRangeOperators(),
    ...createLogicalOperators(this.literals.true, this.literals.false),
    ...createExistenceOperators(),
    eq: (left: Sql, right: Sql) => sql`${listColumn(left, right)} = ${right}`,
    containsText: matches.contains,
    startsWithText: matches.startsWith,
    endsWithText: matches.endsWith,
    startsWithPrefix: (column: Sql, value: string) =>
      matches.startsWith(column, sql`${value}`),
    insensitiveText: (kind: TextMatch, column: Sql, value: Sql) =>
      kind === "contains"
        ? sql`positionCaseInsensitiveUTF8(${text(column)}, ${text(value)}) > 0`
        : matches[kind](column, value, fold),
    exactTextEq: createComparisonOperators().eq,
    exactTextIn: createMembershipOperators().in,
    regexpContains: (column: Sql, pattern: Sql) =>
      sql`match(${text(column)}, ${text(pattern)})`,
  };
  expressions: DatabaseAdapter["expressions"] = {
    ...createCommonExpressions(),
    caseSensitiveText: identitySql,
    caseFold: fold,
    concat: (...parts) =>
      parts.length ? sql`concat(${sql.join(parts, ", ")})` : sql.raw("''"),
    greatest: (...parts) => sql`greatest(${sql.join(parts, ", ")})`,
    least: (...parts) => sql`least(${sql.join(parts, ", ")})`,
    integerDivide: (left, right) => sql`intDiv(${left}, ${right})`,
    decimalCast: (expr, descriptor) =>
      sql`toDecimal256(${expr}, ${sql.raw(String(descriptor.scale))})`,
    idCast: asText,
    cast: (expr, type) => (type === "text" ? asText(expr) : cast(expr, type)),
    blobToHex: unsupported,
  };
  aggregates: DatabaseAdapter["aggregates"] = {
    ...createAggregateFunctions("inf"),
    sum: exactSum,
    avg: (column, integer) =>
      integer ? sql`avgOrNull(toInt256(${column}))` : sql`avgOrNull(${column})`,
    min: (column) => sql`minOrNull(${column})`,
    max: (column) => sql`maxOrNull(${column})`,
    decimalAvg,
    decimalSumOperandPrecision: createDecimalSumOperandPrecision(76),
  };
  json: DatabaseAdapter["json"] = {
    equals: unsupported,
    boolean: identitySql,
    document: identitySql,
    number: identitySql,
    object: unsupported,
    objectFromColumns: unsupported,
    array,
    emptyArray: unsupported,
    agg: unsupported,
    extract: unsupported,
    extractText: unsupported,
    numberAtPath: unsupported,
    stringAtPath: unsupported,
    foldableStringAtPath: unsupported,
    contains: unsupported,
    lastElement: unsupported,
    value: unsupported,
  };
  arrays: DatabaseAdapter["arrays"] = {
    literal: (items) => sql`[${sql.join(items, ", ")}]`,
    value: list,
    enumValue: list,
    has: (column, value) =>
      typeof value.values[0] === "string"
        ? sql`has(${stringList(column)}, ${text(value)})`
        : sql`has(${column}, ${value})`,
    hasEvery: (column, values) =>
      sql`hasAll(${listColumn(column, values)}, ${values})`,
    hasSome: (column, values) =>
      sql`hasAny(${listColumn(column, values)}, ${values})`,
    isEmpty: (column) => sql`empty(${column})`,
    exactNumericProjection: identitySql,
    length: (column) => sql`length(${column})`,
    get: (column, index) => sql`arrayElementOrNull(${column}, ${index} + 1)`,
    push: write,
    set: write,
  };
  orderBy = { ...createDirectionOrderBy(), ...createNativeNullsOrderBy() };
  noLimitValue = sql.raw("9223372036854775807");
  clauses = createStandardClauses();
  filters = createRelationFilters();
  subqueries = createSubqueries(quoteClickHouse);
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
  cte = { ...createCteBuilders(quoteClickHouse), recursive: unsupported };
  set = readOnly.set;
  mutations = readOnly.mutations;
  assertions = readOnly.assertions;
  lastInsertId = readOnly.lastInsertId;
  capabilities: DatabaseAdapter["capabilities"] = {
    namesQualifiedColumns: true,
    carriesDocumentsAsArrays: true,
    supportsNullableArrays: false,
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
