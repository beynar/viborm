import { Sql, sql } from "@sql";
import {
  createQualifiedIdentifierRenderer,
  type IdentifierQuoter,
} from "../../sql/identifiers";
import type {
  ArithmeticTarget,
  CastType,
  DatabaseAdapter,
} from "../database-adapter";

type StandardLiterals = Pick<
  DatabaseAdapter["literals"],
  "value" | "null" | "list"
>;

type ComparisonOperators = Pick<
  DatabaseAdapter["operators"],
  "eq" | "neq" | "lt" | "lte" | "gt" | "gte"
>;

type NullOperators = Pick<DatabaseAdapter["operators"], "isNull" | "isNotNull">;

type RangeOperators = Pick<
  DatabaseAdapter["operators"],
  "between" | "notBetween"
>;

type ExistenceOperators = Pick<
  DatabaseAdapter["operators"],
  "exists" | "notExists"
>;

type DirectionOrderBy = Pick<DatabaseAdapter["orderBy"], "asc" | "desc">;

type NumericSetOperations = Pick<
  DatabaseAdapter["set"],
  "assign" | "increment" | "decrement"
>;

export { bytesToHex } from "@validation/primitives/binary-shapes";
export { stringifyJson } from "./wire-encode";

type MutationCommands = Pick<
  DatabaseAdapter["mutations"],
  "update" | "updateFrom" | "delete"
>;

export const createRawSql = (): DatabaseAdapter["raw"] => {
  return (sqlString: string): Sql => sql.raw(sqlString);
};

export const JSON_PATH_ARRAY_INDEX = /^\d+$/;

/**
 * Build a MySQL/SQLite JSONPath string from path segments: '$' plus `[N]`
 * for integer segments (array indices) and `."seg"` for object keys.
 * Keys are JSON-string-escaped so quotes/dots/backslashes in a segment
 * cannot alter the path structure; the result is bound as a parameter.
 */
export const buildJsonPath = (path: string[]): string => {
  let jsonPath = "$";
  for (const segment of path) {
    jsonPath += JSON_PATH_ARRAY_INDEX.test(segment)
      ? `[${segment}]`
      : `.${JSON.stringify(segment)}`;
  }
  return jsonPath;
};

const SQL_NULL = sql.raw("NULL");

export const createStandardLiterals = (): StandardLiterals => ({
  value: (v: unknown): Sql => sql`${v}`,
  null: (): Sql => SQL_NULL,
  list: (values: Sql[]): Sql => {
    if (values.length === 0) return sql.raw("()");
    return sql`(${sql.join(values, ", ")})`;
  },
});

const unary = (prefix: string, suffix = "") => {
  const strings = [prefix, suffix];
  return (x: Sql): Sql => new Sql(strings, [x]);
};

const binary = (op: string, prefix = "", suffix = "") => {
  const strings = [prefix, op, suffix];
  return (left: Sql, right: Sql): Sql => new Sql(strings, [left, right]);
};

const rangeOp = (op: string) => {
  const strings = ["", ` ${op} `, " AND ", ""];
  return (column: Sql, min: Sql, max: Sql): Sql =>
    new Sql(strings, [column, min, max]);
};

const joinOp = (kind: string) => {
  const strings = [`${kind} JOIN `, " ON ", ""];
  return (table: Sql, condition: Sql): Sql =>
    new Sql(strings, [table, condition]);
};

const setOp =
  (sep: string) =>
  (...queries: Sql[]): Sql =>
    sql.join(queries, sep);

const deltaOp = (op: string) => {
  const strings = ["", " = ", op, ""];
  return (column: Sql, by: Sql, target?: ArithmeticTarget): Sql =>
    new Sql(strings, [column, target?.source ?? column, by]);
};

export const createComparisonOperators = (): ComparisonOperators => ({
  eq: binary(" = "),
  neq: binary(" <> "),
  lt: binary(" < "),
  lte: binary(" <= "),
  gt: binary(" > "),
  gte: binary(" >= "),
});

export const createNullOperators = (): NullOperators => ({
  isNull: unary("", " IS NULL"),
  isNotNull: unary("", " IS NOT NULL"),
});

export const createRangeOperators = (): RangeOperators => ({
  between: rangeOp("BETWEEN"),
  notBetween: rangeOp("NOT BETWEEN"),
});

export const createExistenceOperators = (): ExistenceOperators => ({
  exists: unary("EXISTS (", ")"),
  notExists: unary("NOT EXISTS (", ")"),
});

type StandardAggregates = Omit<
  DatabaseAdapter["aggregates"],
  "decimalAvg" | "decimalSumOperandPrecision"
>;

/**
 * The aggregate functions every dialect spells identically. `decimalAvg` is
 * deliberately absent: an exact decimal average is derived from `SUM` and
 * `COUNT` in the column's own physical domain, which is the one thing the three
 * dialects do not agree on, so each adapter states it.
 * `decimalSumOperandPrecision` is absent because each dialect also owns exact
 * admission of an operand compared with a widened sum.
 *
 * `infinity` is the dialect's infinite double literal; MySQL has none.
 */
export const createAggregateFunctions = (
  infinity?: string
): StandardAggregates => ({
  count: (expr?: Sql): Sql =>
    expr ? sql`COUNT(${expr})` : sql.raw("COUNT(*)"),
  countDistinct: unary("COUNT(DISTINCT ", ")"),
  sum: unary("SUM(", ")"),
  numberSum: (expr: Sql) => {
    const high = sql`SUM(CASE WHEN ABS(${expr}) >= 1e-288 THEN ${expr} / 4294967296.0 / 4294967296.0 END)`;
    const low = sql`SUM(CASE WHEN ABS(${expr}) < 1e-288 THEN ${expr} END)`;
    // The reader's join in SQL: scaling `high` back by 2^64 is exact below
    // 2^960 and leaves the double range from there, where this multiplies
    // nothing — PostgreSQL and MySQL raise on an overflowing product. Without
    // an infinite double (MySQL) the overflow clamps to the largest finite
    // one, which a `having` operand of exactly that value cannot tell apart,
    // and `high` then sorts an infinite sum past a clamped one.
    const bound = sql.raw(infinity ?? "1.7976931348623157e308");
    const value = sql`CASE WHEN ${high} IS NULL THEN ${low} WHEN ABS(${high}) < 9.7453140114e288 THEN ${high} * 4294967296.0 * 4294967296.0 + COALESCE(${low}, 0) WHEN ${high} > 0 THEN ${bound} ELSE -${bound} END`;
    return {
      parts: [high, low] as const,
      value,
      order: infinity ? [value] : [value, high],
    };
  },
  avg: unary("AVG(", ")"),
  min: unary("MIN(", ")"),
  max: unary("MAX(", ")"),
});

/** The widened precision carried by one trusted coefficient spelling. */
export function decimalCoefficientPrecision(coefficient: string): number {
  return coefficient.startsWith("-")
    ? coefficient.length - 1
    : coefficient.length;
}

/** Exact-decimal aggregate operand admission for precision-bounded dialects. */
export function createDecimalSumOperandPrecision(
  maxPrecision: number
): (coefficient: string) => number | undefined {
  return (coefficient) => {
    const precision = decimalCoefficientPrecision(coefficient);
    return precision <= maxPrecision ? precision : undefined;
  };
}

export const createDirectionOrderBy = (): DirectionOrderBy => ({
  asc: unary("", " ASC"),
  desc: unary("", " DESC"),
});

const directionKeyword = (direction: "asc" | "desc"): Sql =>
  direction === "desc" ? sql.raw("DESC") : sql.raw("ASC");

export const createNativeNullsOrderBy = (): Pick<
  DatabaseAdapter["orderBy"],
  "nullsFirst" | "nullsLast"
> => ({
  nullsFirst: (column: Sql, direction: "asc" | "desc"): Sql =>
    sql`${column} ${directionKeyword(direction)} NULLS FIRST`,
  nullsLast: (column: Sql, direction: "asc" | "desc"): Sql =>
    sql`${column} ${directionKeyword(direction)} NULLS LAST`,
});

/**
 * NULLS FIRST/LAST emulation for dialects without native support
 * (MySQL, SQLite): prepend an IS NULL sort key. IS NULL yields 1 for
 * NULL rows, so DESC puts them first and ASC puts them last.
 */
export const createEmulatedNullsOrderBy = (): Pick<
  DatabaseAdapter["orderBy"],
  "nullsFirst" | "nullsLast"
> => ({
  nullsFirst: (column: Sql, direction: "asc" | "desc"): Sql =>
    sql`(${column} IS NULL) DESC, ${column} ${directionKeyword(direction)}`,
  nullsLast: (column: Sql, direction: "asc" | "desc"): Sql =>
    sql`(${column} IS NULL) ASC, ${column} ${directionKeyword(direction)}`,
});

export const createStandardClauses = (): DatabaseAdapter["clauses"] => ({
  select: unary("SELECT "),
  selectDistinct: unary("SELECT DISTINCT "),
  from: unary("FROM "),
  where: unary("WHERE "),
  orderBy: unary("ORDER BY "),
  limit: unary("LIMIT "),
  offset: unary("OFFSET "),
  groupBy: unary("GROUP BY "),
  having: unary("HAVING "),
});

/**
 * The native arithmetic every dialect shares.
 *
 * `increment`/`decrement` are complete here for EVERY scalar including decimal:
 * addition of two values already in the column's domain — logical decimals on
 * PostgreSQL/MySQL, unscaled coefficients at the same scale on SQLite — creates
 * no digit beyond that domain and therefore never rounds.
 *
 * `multiply` and `divide` do create such digits, so each adapter overrides them
 * to route a decimal target through the shared half-even rule.
 */
export const createNumericSetOperations = (): NumericSetOperations => ({
  assign: binary(" = "),
  increment: deltaOp(" + "),
  decrement: deltaOp(" - "),
});

export const createRelationFilters = (): DatabaseAdapter["filters"] => ({
  some: unary("EXISTS (", ")"),
  none: unary("NOT EXISTS (", ")"),
});

export const identitySql = (expression: Sql): Sql => expression;

export const pipeConcat = (...parts: Sql[]): Sql =>
  parts.length === 0
    ? sql.raw("''")
    : parts.length === 1
      ? parts[0]!
      : sql`(${sql.join(parts, " || ")})`;

export const createMutationCommands = (): MutationCommands => ({
  update: (table: Sql, sets: Sql, where?: Sql): Sql =>
    sql`UPDATE ${table} SET ${sets}${where ? sql` WHERE ${where}` : sql.empty}`,
  updateFrom: (table, sets, source, on, where) =>
    sql`UPDATE ${table} SET ${sets} FROM ${source} WHERE (${on})${
      where ? sql` AND (${where})` : sql.empty
    }`,
  delete: (table: Sql, where?: Sql): Sql =>
    sql`DELETE FROM ${table}${where ? sql` WHERE ${where}` : sql.empty}`,
});

/** One row's values, in order: `(a, b)`: a judged write's produced rows (`judged.ts`). */
export const rowValues = (row: readonly Sql[]): Sql =>
  sql`(${sql.join(row, ", ")})`;

/** Structural SQL for a multi-row statement whose repeated body is spliced per chunk. */
export interface RowSeriesSql {
  readonly prefix: Sql;
  readonly first?: Sql;
  readonly row: Sql;
  readonly separator: string;
  readonly suffix: Sql;
}

const insertPrefix = (prefix?: Sql): Sql =>
  prefix && Sql.leafText(prefix) !== "" ? sql`${prefix} ` : sql``;

/** Structural `INSERT [prefix ]INTO table (cols) VALUES ` row series for chunked execution. */
export function insertRowSeries(
  quote: (name: string) => Sql,
  table: Sql,
  columns: readonly string[],
  rowCells: readonly Sql[],
  prefix?: Sql
): RowSeriesSql {
  const colList = sql.join(columns.map(quote), ", ");
  return {
    prefix: sql`INSERT ${insertPrefix(prefix)}INTO ${table} (${colList}) VALUES `,
    row: rowValues(rowCells),
    separator: ", ",
    suffix: sql``,
  };
}

/** Structural `INSERT [prefix ]INTO table (cols) <select-series>` for judged chunked inserts. */
export function insertSelectRowSeries(
  quote: (name: string) => Sql,
  table: Sql,
  columns: readonly string[],
  source: RowSeriesSql,
  prefix?: Sql
): RowSeriesSql {
  const colList = sql.join(columns.map(quote), ", ");
  return {
    ...source,
    prefix: sql`INSERT ${insertPrefix(prefix)}INTO ${table} (${colList}) ${source.prefix}`,
  };
}

export const createSetOperations = (): DatabaseAdapter["setOperations"] => ({
  union: setOp(" UNION "),
  unionAll: setOp(" UNION ALL "),
  intersect: setOp(" INTERSECT "),
  except: binary(" EXCEPT "),
});

// ============================================================
// Dialect-parameterized factories: identical grammar across
// adapters, differing only in the identifier quote character.
// ============================================================

/**
 * Whether `text` is exactly `<one quoted identifier>.<quotedName>`: a column
 * reference through a table alias whose column is the name itself.
 */
const isQualifiedColumnNamed = (
  text: string | undefined,
  quotedName: string,
  quote: string
): boolean => {
  if (text === undefined || !text.endsWith(quotedName)) return false;
  // The qualifier is `text` before `.` + `quotedName`: quoted at both ends,
  // and every quote between them doubled. Read in place, once per projected
  // column of every statement, so nothing is sliced.
  const close = text.length - quotedName.length - 2;
  if (close < 1 || text[close + 1] !== "." || text[0] !== quote) return false;
  if (text[close] !== quote) return false;
  for (let at = 1; at < close; at++)
    if (text[at] === quote && (at + 1 >= close || text[++at] !== quote))
      return false;
  return true;
};

/**
 * `namespace` is the adapter's prevalidated database namespace, or `undefined`
 * for the unqualified dialects. It is quoted once here, at adapter
 * construction — `table()` runs once per persistent table per compiled
 * statement and must not re-quote it.
 *
 * `namesQualifiedColumns`: the dialect names an unaliased `"t"."c"` result
 * column `c` (PostgreSQL, MySQL), so `aliased` leaves out an alias that only
 * repeats the column's own name. SQLite promises no name for an unaliased
 * column, so it always states the alias.
 */
/** How many column and table fragments one adapter keeps ({@link createIdentifiers}). */
const COLUMN_FRAGMENTS = 4096;
export const createIdentifiers = (
  quoteIdent: IdentifierQuoter,
  namespace?: string,
  namesQualifiedColumns = false
): DatabaseAdapter["identifiers"] => {
  const qualify = createQualifiedIdentifierRenderer(quoteIdent, namespace);
  const quote = quoteIdent("")[0]!;
  // One fragment per alias and column. A read names the same qualified
  // columns at every call, and each reference was a string and a fragment
  // more to make: 5.8 kB of a two-level read's 74 kB. The text is a fact of
  // the dialect and of two names, never of a call. A fragment is immutable,
  // so one serves every statement. Bounded: past `COLUMN_FRAGMENTS` a
  // reference is made as it was.
  const columns = new Map<string, Map<string | undefined, Sql>>();
  const tables: typeof columns = new Map();
  let kept = 0;
  const keep = (
    by: typeof columns,
    first: string,
    second: string | undefined,
    fragment: Sql
  ): Sql => {
    if (kept < COLUMN_FRAGMENTS) {
      kept++;
      const held = by.get(first);
      if (held) held.set(second, fragment);
      else by.set(first, new Map([[second, fragment]]));
    }
    return fragment;
  };
  return {
    escape: (name: string): Sql => sql.raw(quoteIdent(name)),

    column: (alias: string, field: string): Sql =>
      columns.get(alias)?.get(field) ??
      keep(
        columns,
        alias,
        field,
        sql.raw(
          alias
            ? `${quoteIdent(alias)}.${quoteIdent(field)}`
            : quoteIdent(field)
        )
      ),

    // One fragment per table and alias, as a column has: the `FROM` item
    // of every table of every read was a string and a fragment more.
    table: (tableName: string, alias?: string): Sql =>
      tables.get(tableName)?.get(alias) ??
      keep(
        tables,
        tableName,
        alias,
        sql.raw(
          alias === undefined
            ? qualify(tableName)
            : `${qualify(tableName)} AS ${quoteIdent(alias)}`
        )
      ),

    aliased: (expression: Sql, alias: string): Sql => {
      const quoted = quoteIdent(alias);
      return namesQualifiedColumns &&
        isQualifiedColumnNamed(Sql.leafText(expression), quoted, quote)
        ? expression
        : new Sql(["", ` AS ${quoted}`], [expression]);
    },
  };
};

export const createSubqueries = (
  quoteIdent: IdentifierQuoter,
  rowid = false
): DatabaseAdapter["subqueries"] => ({
  scalar: (query: Sql): Sql => sql`(${query})`,

  // The alias is text of the fragment itself, not a fragment of its own.
  correlate: (query: Sql, alias: string): Sql =>
    new Sql(["(", `) AS ${quoteIdent(alias)}`], [query]),

  existsCheck: (from: Sql, where: Sql): Sql =>
    sql`SELECT 1 FROM ${from} WHERE ${where}`,

  isolated: (condition: Sql): Sql => condition,

  rows: (from, row, where, alias, implicitRowid) =>
    sql`(SELECT ${
      rowid && implicitRowid
        ? sql.raw(`${quoteIdent(row)}.${quoteIdent("rowid")} AS rowid, *`)
        : sql.raw("*")
    } FROM ${from} WHERE ${where ?? sql.raw("1 = 1")}) AS ${sql.raw(
      quoteIdent(alias)
    )}`,
});

/**
 * `hints` spell a member's form where the dialect would otherwise pick the
 * other one: `inlining` is PostgreSQL 12+'s `NOT MATERIALIZED` (it
 * materializes a member read twice), `materializing` SQLite 3.35+'s
 * `MATERIALIZED` (it inlines every member, compiling its body again at each
 * use). Neither, where the database decides alone.
 */
export const createCteBuilders = (
  quoteIdent: IdentifierQuoter,
  hints: {
    readonly inlining?: Sql;
    readonly materializing?: Sql;
    readonly forceMaterializing?: Sql;
  } = {}
): DatabaseAdapter["cte"] => ({
  with: (
    definitions: {
      name: string;
      query: Sql;
      inlined?: boolean;
      materialized?: boolean;
      recursive?: boolean;
    }[]
  ): Sql => {
    const defs = definitions.map(({ name, query, inlined, materialized }) => {
      // Explicit `materialized: true` fences single-use CTEs on PG/SQLite.
      // Otherwise `inlined` selects the dialect hint; absent leaves it to the DB.
      let hint: Sql | undefined;
      if (materialized) {
        hint = hints.forceMaterializing ?? hints.materializing;
      } else if (inlined !== undefined) {
        hint = inlined ? hints.inlining : hints.materializing;
      }
      return hint
        ? sql`${sql.raw(quoteIdent(name))} AS ${hint} (${query})`
        : sql`${sql.raw(quoteIdent(name))} AS (${query})`;
    });
    // One recursive member makes the whole list `WITH RECURSIVE`.
    return definitions.some((definition) => definition.recursive)
      ? sql`WITH RECURSIVE ${sql.join(defs, ", ")}`
      : sql`WITH ${sql.join(defs, ", ")}`;
  },

  recursive: (
    name: string,
    anchor: Sql,
    recursive: Sql,
    union: "all" | "distinct" = "all"
  ): Sql => {
    const unionKeyword =
      union === "all" ? sql.raw("UNION ALL") : sql.raw("UNION");
    return sql`WITH RECURSIVE ${sql.raw(quoteIdent(name))} AS (
        ${anchor}
        ${unionKeyword}
        ${recursive}
      )`;
  },

  opens: (query: Sql): boolean =>
    Sql.peek(query).strings[0]!.trimStart().startsWith("WITH"),
});

export const createInsertStatement =
  (quoteIdent: IdentifierQuoter): DatabaseAdapter["mutations"]["insert"] =>
  (
    table: Sql,
    columns: string[],
    source: Sql[][] | { readonly select: Sql },
    prefix?: Sql
  ): Sql => {
    const colList = columns.map(quoteIdent).join(", ");
    if (!Array.isArray(source)) {
      const prefixPart = prefix ? sql`${prefix} ` : sql``;
      return sql`INSERT ${prefixPart}INTO ${table} (${sql.raw(colList)}) ${source.select}`;
    }
    const strings: string[] = [];
    const values: unknown[] = [];
    let current = "INSERT ";
    const pushSql = (part: Sql) => {
      if (Sql.isSingleBound(part)) {
        strings.push(current);
        values.push(Sql.singleBoundValue(part));
        current = "";
        return;
      }
      const raw = Sql.leafText(part);
      if (raw !== undefined) {
        current += raw;
      } else {
        strings.push(current);
        values.push(part);
        current = "";
      }
    };
    if (prefix) {
      pushSql(prefix);
      if (current !== "INSERT ") current += " ";
    }
    current += "INTO ";
    pushSql(table);
    current += ` (${colList}) VALUES `;
    for (let r = 0; r < source.length; r++) {
      current += r === 0 ? "(" : ", (";
      const row = source[r]!;
      for (let c = 0; c < row.length; c++) {
        if (c > 0) current += ", ";
        pushSql(row[c]!);
      }
      current += ")";
    }
    strings.push(current);
    return new Sql(strings, values);
  };

/** `INSERT … ON CONFLICT (key) DO NOTHING | UPDATE SET …`: PostgreSQL and SQLite. */
export const createInsertAbsent =
  (
    quoteIdent: IdentifierQuoter
  ): DatabaseAdapter["mutations"]["insertAbsent"] =>
  (table, columns, rows, key, sets, unless) => [
    sql`${createInsertStatement(quoteIdent)(table, columns, rows)} ON CONFLICT (${sql.join(
      key.map((column) => sql.raw(quoteIdent(column))),
      ", "
    )}) DO ${sets ? sql`UPDATE SET ${sets}` : sql`NOTHING`}${
      unless ? sql` WHERE NOT (${unless})` : sql.empty
    }`,
  ];

/**
 * Standard ON CONFLICT grammar shared by PostgreSQL and SQLite.
 * MySQL's ON DUPLICATE KEY UPDATE is a different grammar with different
 * semantics — it stays in the MySQL adapter.
 */
export const createOnConflictBuilders = (): Pick<
  DatabaseAdapter["mutations"],
  "onConflict" | "onConflictUpdate" | "onConflictNothing" | "skipDuplicates"
> => ({
  onConflict: (target: Sql | null, action: Sql, targetWhere?: Sql): Sql =>
    target
      ? sql`ON CONFLICT (${target})${targetWhere ? sql` WHERE ${targetWhere}` : sql.empty} DO ${action}`
      : sql`ON CONFLICT DO ${action}`,

  onConflictUpdate: (sets: Sql, setWhere?: Sql): Sql =>
    sql`UPDATE SET ${sets}${setWhere ? sql` WHERE ${setWhere}` : sql.empty}`,

  onConflictNothing: (): Sql => sql`NOTHING`,

  // The UNTARGETED skip, and the only caller left is top-level `createMany`,
  // whose `skipDuplicates: true` means "any unique constraint". Junction
  // membership inserts want the opposite — only an exact repeat of the complete
  // membership key — and reach `onConflict` above with that key as the target.
  skipDuplicates: () => ({
    prefix: sql``,
    suffix: sql`ON CONFLICT DO NOTHING`,
  }),
});

/** Standard `DEFAULT VALUES` + `RETURNING` + `ON CONFLICT` mutations shared by PostgreSQL and SQLite. */
export const createOnConflictMutations = (
  quoteIdent: IdentifierQuoter
): DatabaseAdapter["mutations"] => ({
  skipDuplicatesStrategy: "sql",
  insert: createInsertStatement(quoteIdent),
  insertAbsent: createInsertAbsent(quoteIdent),
  insertDefault: (table: Sql): Sql => sql`INSERT INTO ${table} DEFAULT VALUES`,
  ...createMutationCommands(),
  returning: (columns: Sql): Sql => sql`RETURNING ${columns}`,
  ...createOnConflictBuilders(),
});

export const createMembershipOperators = (): Pick<
  DatabaseAdapter["operators"],
  "in" | "notIn"
> => ({
  in: binary(" IN "),
  notIn: binary(" NOT IN "),
});

const logicalJoin =
  (separator: string, vacuous: () => Sql) =>
  (...conditions: Sql[]): Sql =>
    conditions.length === 0
      ? vacuous()
      : conditions.length === 1
        ? conditions[0]!
        : sql.join(conditions, separator, "(", ")");

/**
 * AND/OR/NOT with vacuous-case literals: the dialect's TRUE for an empty
 * AND and FALSE for an empty OR (pass the adapter's literals.true/false).
 */
export const createLogicalOperators = (
  vacuousTrue: () => Sql,
  vacuousFalse: () => Sql
): Pick<DatabaseAdapter["operators"], "and" | "or" | "not"> => ({
  // The parentheses are the join's own ends: one fragment, where the list
  // inside a wrapper was two for every conjunction of every statement (with
  // `correlate`, the lateral joins and PostgreSQL's JSON object, 2 % to 4 %
  // of a relation read's client CPU).
  and: logicalJoin(" AND ", vacuousTrue),
  or: logicalJoin(" OR ", vacuousFalse),
  not: unary("NOT (", ")"),
});

export const createCommonExpressions = (): Pick<
  DatabaseAdapter["expressions"],
  | "caseWhen"
  | "add"
  | "subtract"
  | "multiply"
  | "divide"
  | "upper"
  | "lower"
  | "coalesce"
  | "rowNumber"
  | "isNotNaN"
> => ({
  caseWhen: (branches, otherwise): Sql =>
    branches.length === 0
      ? otherwise
      : sql`CASE ${sql.join(
          branches.map(
            (branch) => sql`WHEN ${branch.when} THEN ${branch.then}`
          ),
          " "
        )} ELSE ${otherwise} END`,
  add: binary(" + ", "(", ")"),
  subtract: binary(" - ", "(", ")"),
  multiply: binary(" * ", "(", ")"),
  divide: binary(" / ", "(", ")"),
  upper: unary("UPPER(", ")"),
  lower: unary("LOWER(", ")"),
  coalesce: (...exprs: Sql[]): Sql => sql`COALESCE(${sql.join(exprs, ", ")})`,
  rowNumber: (orderBy: Sql): Sql =>
    sql`ROW_NUMBER() OVER (ORDER BY ${orderBy})`,
  isNotNaN: (expr: Sql): Sql =>
    sql`(${expr} IS NOT NULL AND ${expr} = ${expr})`,
});

export const createCastExpression =
  (typeMap: Record<CastType, string>): DatabaseAdapter["expressions"]["cast"] =>
  (expr: Sql, type: CastType): Sql =>
    sql`CAST(${expr} AS ${sql.raw(typeMap[type])})`;

export const createCoreJoins = (): Pick<
  DatabaseAdapter["joins"],
  "inner" | "left" | "right" | "cross"
> => ({
  inner: joinOp("INNER"),
  left: joinOp("LEFT"),
  right: joinOp("RIGHT"),
  cross: unary("CROSS JOIN "),
});

export const createLateralJoins = (
  quoteIdent: IdentifierQuoter
): Pick<DatabaseAdapter["joins"], "lateral" | "lateralLeft"> => {
  const join =
    (prefix: string) =>
    (subquery: Sql, alias: string): Sql =>
      new Sql([prefix, `) AS ${quoteIdent(alias)} ON TRUE`], [subquery]);
  return {
    lateral: join("JOIN LATERAL ("),
    lateralLeft: join("LEFT JOIN LATERAL ("),
  };
};

/**
 * Escape a user value so a SQL `LIKE` pattern matches it literally.
 *
 * `%`, `_` and the escape character itself become escaped; every other
 * character is left alone. The caller appends its own wildcard and must emit
 * a matching `ESCAPE` clause — backslash is only the escape character because
 * every `ESCAPE` clause in this codebase spells backslash.
 */
export const escapeLikeLiteral = (value: string): string =>
  value.replace(/[\\%_]/g, (char) => `\\${char}`);

/**
 * Escape a user value so a SQLite `GLOB` pattern matches it literally.
 *
 * GLOB has no `ESCAPE` clause, so a metacharacter is quoted by wrapping it in
 * a one-character class: `*` becomes `[*]`. Only `*`, `?` and `[` need it —
 * a `]` outside a class is already literal in SQLite's GLOB, and backslash is
 * not a GLOB metacharacter at all.
 */
export const escapeGlobLiteral = (value: string): string =>
  value.replace(/[*?[]/g, (char) => `[${char}]`);
