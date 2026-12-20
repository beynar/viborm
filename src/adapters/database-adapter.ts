import type { NativeTypeDeclaration } from "@schema/scalars/native-types";
import type { Sql } from "@sql";
import type { TimeStep } from "@validation/model/args/time-step";
import type { DecimalDescriptor } from "@validation/primitives/decimal-codec";
import type {
  GeoBounds,
  GeoPoint,
  GeoPolygon,
} from "@validation/primitives/geo-values";
import type { IdRepresentation } from "@validation/primitives/id-codec";
import type { DatabaseAdapterCapabilities } from "./adapter-capabilities";
import type { ArithmeticTarget, CastType } from "./adapter-core-types";
import type { AdapterResultParser } from "./adapter-result-parser";

export type { DatabaseAdapterCapabilities } from "./adapter-capabilities";
export type {
  ArithmeticTarget,
  CastType,
} from "./adapter-core-types";
export type { AdapterResultParser } from "./adapter-result-parser";

/**
 * The column a time-step period is taken of: a calendar date or a date and
 * time, whether it declares a zone, and its native type, which may state the
 * zone instead.
 */
export interface PeriodSource {
  readonly date: boolean;
  readonly withTimezone: boolean;
  readonly nativeType: NativeTypeDeclaration | undefined;
}

/** A `groupBy` time step's period: computed once, then spelled. */
export interface PeriodSql {
  /**
   * The first day of the `step` period holding `column`, as a date: what a
   * grouped read groups and orders. A column that stores an instant is read
   * as wall time in `zone` (an admitted IANA name); a date, or a date and
   * time with no zone, as written.
   */
  readonly of: (
    column: Sql,
    step: TimeStep,
    source: PeriodSource,
    zone: string
  ) => Sql;
  /**
   * That date as the text the engine publishes from, `YYYY-MM-DD AD` or
   * `YYYY-MM-DD BC`, whatever the session's date style or the driver.
   */
  readonly text: (period: Sql) => Sql;
}

/** Full-text search query parsing modes. */
export type FulltextSearchMode = "plain" | "websearch" | "phrase";

export interface FulltextColumnRef {
  /** Quoted column SQL expression (e.g. `"t0"."snippet"`). */
  readonly column: Sql;
  /** Physical SQL column name. */
  readonly columnName: string;
  /** Logical schema field name. */
  readonly fieldName: string;
  /** True when the column stores native PostgreSQL `tsvector`. */
  readonly isPrecomputedTsvector: boolean;
}

export interface FulltextMatchContext {
  readonly tableAlias: string;
  readonly tableName: string;
  readonly namespace?: string | undefined;
  readonly columns: readonly FulltextColumnRef[];
  readonly query: string;
  readonly mode: FulltextSearchMode;
  readonly language?: string | undefined;
  readonly indexName?: string | undefined;
  readonly isView?: boolean | undefined;
}

export interface FulltextScoreResult {
  /** Higher-is-better numeric relevance score expression (for SELECT `_relevance`). */
  readonly expr: Sql;
  /**
   * Optional index-servable ordering expression when the engine's index orders
   * by a raw operator (e.g. Lakebase / `pg_textsearch` `<@>` ascending) that
   * cannot be wrapped in negation without disabling PostgreSQL Index Scan.
   */
  readonly orderExpr?: Sql | undefined;
  /** Best-first order direction for `orderExpr ?? expr` (`"desc"` when omitted). */
  readonly orderDirection?: "asc" | "desc" | undefined;
  /** Default best-first order direction for `expr` (always `"desc"`). */
  readonly direction: "desc";
  /** Optional match predicate to exclude non-matching rows when ranking. */
  readonly match?: Sql | undefined;
}

/** Optional dialect-owned full-text search SQL protocol. */
export interface FulltextSql {
  readonly engineId: string;
  readonly requiresBaseTableCtid?: boolean | undefined;
  readonly match: (ctx: FulltextMatchContext) => Sql;
  readonly score: (ctx: FulltextMatchContext) => FulltextScoreResult;
}

/** The one physical SQL vocabulary for a logical EPSG:4326 GeoPoint. */
export interface GeoPointSql {
  /** Construct a stored point from already-bound longitude and latitude. */
  readonly value: (longitude: Sql, latitude: Sql) => Sql;
  /** Project the logical longitude from a stored point. */
  readonly longitude: (point: Sql) => Sql;
  /** Project the logical latitude from a stored point. */
  readonly latitude: (point: Sql) => Sql;
  /** Exact canonical coordinate equality. */
  readonly equals: (point: Sql, expected: GeoPoint) => Sql;
  /** Inclusive coordinate bounds, including antimeridian-crossing bounds. */
  readonly withinBounds: (point: Sql, bounds: GeoBounds) => Sql;
  /** Inclusive geographic polygon membership on full-tier providers. */
  readonly withinPolygon?: (point: Sql, polygon: GeoPolygon) => Sql;
  /** Fixed-radius spherical distance in meters on full-tier providers. */
  readonly distance?: (left: Sql, right: Sql) => Sql;
}

/** Install the adapter's settled GeoPoint protocol as one immutable fact. */
export function installGeoPointSql(
  adapter: object,
  geoPoint: GeoPointSql | undefined
): void {
  let installed: GeoPointSql | undefined;
  if (geoPoint) {
    const withinPolygon = geoPoint.withinPolygon;
    const distance = geoPoint.distance;
    installed = Object.freeze<GeoPointSql>({
      value: geoPoint.value,
      longitude: geoPoint.longitude,
      latitude: geoPoint.latitude,
      equals: geoPoint.equals,
      withinBounds: geoPoint.withinBounds,
      ...(withinPolygon ? { withinPolygon } : {}),
      ...(distance ? { distance } : {}),
    });
  }
  Object.defineProperty(adapter, "geoPoint", {
    value: installed,
    writable: false,
    enumerable: true,
    configurable: false,
  });
}

/**
 * DatabaseAdapter Interface
 *
 * A monadic, composable interface for database-specific SQL generation.
 * Each method is a pure function that transforms Sql fragments or primitives
 * into new Sql fragments, enabling clean composition without side effects.
 *
 * DESIGN PRINCIPLES:
 * - Pure functions: Same inputs always produce same outputs
 * - Composable: Outputs can be inputs to other methods
 * - Database-agnostic inputs: Query engine speaks neutral language
 * - Database-specific outputs: Adapter handles syntax differences
 *
 * USAGE:
 * The query engine calls adapter methods to build SQL fragments,
 * then composes them into complete queries. The adapter never
 * needs to understand query semantics - just SQL syntax.
 */
/** The three substring filters, as `insensitiveText` names them. */
export type TextMatch = "contains" | "startsWith" | "endsWith";

/** Automatic ANN search tuning requested by a filtered approximate vector read. */
export interface VectorSearchPlan {
  /** Minimum HNSW `ef_search` to cover the candidate budget. */
  readonly efSearch: number;
  /** `"relaxed_order"` inside RRF arms (re-ranked by `_d`); `"strict_order"` at root. */
  readonly iterativeScan: "relaxed_order" | "strict_order";
}

/** Dialect-owned SQL statements for transaction-scoped ANN search tuning. */
export interface VectorSearchTuning {
  /** Read current session/tx settings so a caller `$transaction` can restore them. */
  readonly readCurrent: () => Sql;
  /** Build `set_config(..., is_local=true)` statements from the plan and current probe row. */
  readonly applyStatements: (
    plan: VectorSearchPlan,
    current?: Record<string, unknown>
  ) => readonly Sql[];
  /** Restore statements for a caller `$transaction` `finally` block. */
  readonly restoreStatements: (
    current: Record<string, unknown>
  ) => readonly Sql[];
}

/** Driver-level pgvector search tuning defaults. */
export interface PgVectorOptions {
  /** Minimum `hnsw.ef_search` (overrides default when larger). */
  readonly efSearch?: number | undefined;
  /** Optional `hnsw.max_scan_tuples` cap for iterative scans. */
  readonly maxScanTuples?: number | undefined;
  /** Override iterative scan mode (`"off"` disables automatic iterative_scan). */
  readonly iterativeScan?: "relaxed_order" | "strict_order" | "off" | undefined;
}

/** A vector distance as an order key: see {@link DatabaseAdapter.vector}. */
export type VectorOrderKey = "exact" | "servable";

/**
 * What the engine reads of a driver in any language: strategy and decoding, and
 * nothing that spells a statement. A database with no SQL declares only this.
 */
export interface EngineFacts
  extends Pick<DatabaseAdapter, "namespace" | "capabilities" | "result"> {
  /** Set when this database holds a geographic point, however it writes one. */
  readonly geoPoint?: object;
  /** Set when this database supports full-text search. */
  readonly fulltext?: FulltextSql;
  readonly mutations: Pick<
    DatabaseAdapter["mutations"],
    "skipDuplicatesStrategy" | "upserted"
  >;
  readonly aggregates: Partial<
    Pick<DatabaseAdapter["aggregates"], "numberSum" | "integerSum">
  >;
}

export interface DatabaseAdapter {
  /**
   * NAMESPACE
   * The one normalized SQL qualification value for this adapter's persistent
   * objects — a PostgreSQL schema, a MySQL database, or a requested Vitess
   * keyspace qualifier. `undefined` means deliberately unqualified: unbound
   * MySQL and every SQLite adapter. It is selected once at construction and
   * installed non-writable, and THAT INSTALL is where its immutability lives —
   * not a ban on copies: the two readers that capture it once, the bound
   * migration driver at bind time and the `readDriverIdentity` snapshot a cached
   * read takes, cannot go stale because the property they read can never be
   * reassigned.
   */
  readonly namespace?: string;

  /**
   * RAW
   * Escape hatch for raw SQL strings (use sparingly)
   */
  raw: (sqlString: string) => Sql;

  /**
   * IDENTIFIERS
   * Database-specific identifier escaping (table names, column names, aliases)
   */
  identifiers: {
    /** Escape a single identifier: "name" or `name` */
    escape: (name: string) => Sql;
    /** Create qualified column reference: "alias"."field" */
    column: (alias: string, field: string) => Sql;
    /**
     * The one renderer for a persistent model or junction table: applies the
     * adapter's namespace and, when an alias is given, the `AS` clause.
     * Statement-local names — CTEs, aliases, columns, constraints — use
     * `escape` instead, and an omitted alias is for a site that splices its own.
     */
    table: (tableName: string, alias?: string) => Sql;
    /** Create aliased expression: expr AS "alias" */
    aliased: (expression: Sql, alias: string) => Sql;
  };

  /**
   * LITERALS
   * Value wrapping with proper parameterization
   */
  literals: {
    /** Wrap a value as parameterized SQL */
    value: (v: unknown) => Sql;
    /** NULL keyword */
    null: () => Sql;
    /** TRUE literal (database-specific: TRUE vs 1) */
    true: () => Sql;
    /** FALSE literal (database-specific: FALSE vs 0) */
    false: () => Sql;
    /**
     * Returns the dialect's membership operand, valid only as `operators.in` /
     * `notIn` input: a parenthesized list, a PostgreSQL array parameter, or,
     * past 25 members, a SQLite `json_each` subquery.
     */
    list: (values: Sql[]) => Sql;
    /** JSON value (PG: native, MySQL/SQLite: JSON.stringify) */
    json: (v: unknown) => Sql;
    /**
     * Datetime operand from a validated ISO-8601 string, in the PHYSICAL form
     * the destination column holds (PG: as-is, MySQL: naive UTC
     * 'YYYY-MM-DD HH:MM:SS.mmm').
     *
     * `nativeType` is the field's own declaration, threaded because SQLite has
     * no temporal type: a `s.dateTime(SQLITE.DATETIME.INTEGER)` column holds
     * epoch milliseconds and a `REAL` one holds a Julian day, so an ISO string
     * bound into either compares against nothing and stores text the typed read
     * then refuses. A list member carries the same declaration so adapters
     * can distinguish native temporal arrays from JSON storage.
     */
    dateTime: (
      iso: string,
      nativeType?: NativeTypeDeclaration,
      member?: boolean
    ) => Sql;
    /** Time-of-day operand from a validated ISO time string (PG TIMETZ suffixes `+00`). */
    time?: (iso: string, nativeType?: NativeTypeDeclaration) => Sql;
    /**
     * Decimal operand from a canonical decimal string, in the DOMAIN it is
     * being compared or assigned against.
     *
     * The value binds as text and the DIALECT decides how to read it, because
     * the reading is where precision is won or lost. PostgreSQL and MySQL cast
     * it into their exact decimal type — MySQL in particular compares a
     * `DECIMAL` column against an uncast string operand as a *double*, which
     * would make an exact column compare inexactly with nothing to show for it.
     * SQLite has no exact decimal type and stores the unscaled integer
     * coefficient, so there the operand becomes that same coefficient.
     *
     * The descriptor is the operand's domain, which is USUALLY the field's and
     * deliberately not always: a `having: { _sum: ... }` operand is compared
     * against a sum that may legitimately be wider than any single row's
     * column, so the aggregate's caller widens the precision it passes. The
     * scale is the field's on every path — it is what makes the operand and the
     * column the same physical kind of number.
     */
    decimal: (canonical: string, descriptor: DecimalDescriptor) => Sql;
    /**
     * Identifier operand, in the PHYSICAL representation its column holds.
     *
     * The value arrives already encoded by the codec — canonical public text,
     * canonical UUID text, or the payload's own bytes — so nothing here reads a
     * format, a prefix or an alphabet. What the dialect owns is the BINDING: a
     * PostgreSQL `uuid` column takes text and wants the operand typed as
     * `uuid`, because an untyped text operand against a `uuid` column is
     * `operator does not exist: uuid = text`; a `bytea`, `BINARY(n)` or `BLOB`
     * column takes the bytes as an ordinary binary parameter, which every
     * driver already serializes for blob scalars.
     *
     * Separate from {@link DatabaseAdapter.literals.value} for the reason
     * `decimal` is: the operand and the column have to be ONE physical kind, and
     * a generic parameter leaves that to inference at every site.
     */
    id: (
      physical: string | Uint8Array,
      representation: IdRepresentation
    ) => Sql;
  };

  /**
   * OPERATORS
   * Comparison and logical operators (pure Sql -> Sql)
   */
  operators: {
    // Comparison
    eq: (left: Sql, right: Sql) => Sql;
    neq: (left: Sql, right: Sql) => Sql;
    lt: (left: Sql, right: Sql) => Sql;
    lte: (left: Sql, right: Sql) => Sql;
    gt: (left: Sql, right: Sql) => Sql;
    gte: (left: Sql, right: Sql) => Sql;

    // Pattern matching
    /** Case-sensitive substring predicates, independent of database collation. */
    containsText: (column: Sql, value: Sql) => Sql;
    startsWithText: (column: Sql, value: Sql) => Sql;
    endsWithText: (column: Sql, value: Sql) => Sql;
    /**
     * The same three predicates under `mode: "insensitive"`: letter case is
     * ignored the way THIS database folds it (its own `LOWER`/`ILIKE`), so the
     * answer for a non-ASCII letter follows the database and its locale.
     * Accents and every other difference still count.
     *
     * Both operands arrive raw: neither folded nor wrapped in
     * `caseSensitiveText`. A plain string `value` is a bare bound parameter,
     * which an adapter matching with `LIKE` escapes client-side.
     */
    insensitiveText: (
      kind: TextMatch,
      column: Sql,
      value: Sql,
      nativeType?: NativeTypeDeclaration
    ) => Sql;
    /**
     * `startsWithText` for a plain string operand, spelled so the dialect's
     * planner can turn it into an index range.
     *
     * Same answer as `startsWithText` on every input — it exists only because
     * `startsWithText` wraps the COLUMN in a function (`LEFT`/`substr`), which
     * no planner can range on. This one takes the raw JS string instead of a
     * bound `Sql` so the adapter can escape it into its own pattern language
     * and bind the finished pattern; a pattern assembled in SQL from the
     * operand would be non-constant and lose the range again.
     *
     * Only the where-builder's default-mode, plain-string, `string`-scalar path
     * reaches it. A field-reference operand, a JSON path, an enum column and
     * `mode: "insensitive"` all keep `startsWithText`: each of those either has
     * no client-side string to escape, or already wraps the column in a fold
     * that forecloses the range anyway.
     *
     * Each dialect's implementation must hold the case-sensitivity contract
     * `startsWithText` documents. See the per-adapter comments — the three
     * answers are not the same shape, and the measurements that forced that
     * are recorded in `docs/architecture/query-performance-plan.md`, §7.3.
     */
    startsWithPrefix: (
      column: Sql,
      value: string,
      nativeType?: NativeTypeDeclaration
    ) => Sql;

    /**
     * `column = value` and `column IN (values)` on a TEXT column, under the
     * case-sensitive semantics `caseSensitiveText` spells, written so the
     * dialect's planner can still use an index.
     *
     * `column` arrives unwrapped: each adapter applies its own
     * `caseSensitiveText` where its own semantics need it, and is free to put
     * an index-usable conjunct in front of it. On PostgreSQL and SQLite that
     * is exactly `caseSensitiveText(column) <op> …` and nothing more — their
     * case-sensitive spellings are already index-usable. MySQL's is not: the
     * `BINARY` cast is a function of the column, so the planner drops to a full
     * scan, and MySQL adds a collation-native conjunct in front. See
     * `docs/architecture/query-performance-plan.md`, §10.2 for the plans.
     *
     * The operands are BOUND values, never referenced columns — the caller
     * routes a reference to the plain comparison, which has no index lookup to
     * preserve.
     */
    exactTextEq: (
      column: Sql,
      value: Sql,
      nativeType?: NativeTypeDeclaration
    ) => Sql;
    exactTextIn: (
      column: Sql,
      values: Sql,
      nativeType?: NativeTypeDeclaration
    ) => Sql;

    // Set membership
    in: (column: Sql, values: Sql) => Sql;
    notIn: (column: Sql, values: Sql) => Sql;

    // Null checks
    isNull: (expr: Sql) => Sql;
    isNotNull: (expr: Sql) => Sql;

    // Range
    between: (column: Sql, min: Sql, max: Sql) => Sql;
    notBetween: (column: Sql, min: Sql, max: Sql) => Sql;

    // Logical
    and: (...conditions: Sql[]) => Sql;
    or: (...conditions: Sql[]) => Sql;
    not: (condition: Sql) => Sql;

    // Subquery existence
    exists: (subquery: Sql) => Sql;
    notExists: (subquery: Sql) => Sql;
  };

  /**
   * EXPRESSIONS
   * Computed values and functions
   */
  expressions: {
    /** Portable searched CASE expression. */
    caseWhen: (
      branches: readonly { readonly when: Sql; readonly then: Sql }[],
      otherwise: Sql
    ) => Sql;

    // Arithmetic
    add: (left: Sql, right: Sql) => Sql;
    subtract: (left: Sql, right: Sql) => Sql;
    multiply: (left: Sql, right: Sql) => Sql;
    divide: (left: Sql, right: Sql) => Sql;
    /**
     * The integer quotient of two integer operands, truncated toward zero.
     *
     * The same fact {@link DatabaseAdapter.set.divide}'s `target.integer` flag
     * already carries, as an EXPRESSION rather than an assignment: naming the
     * value an integer column will hold after `{ divide }` needs the dialect's
     * own truncation, and `/` does not agree across dialects. SQLite and
     * PostgreSQL truncate natively once both operands are integers, while MySQL
     * `/` yields a DECIMAL quotient and needs `TRUNCATE(…, 0)`. Casting the
     * quotient afterwards is not a substitute: MySQL and PostgreSQL ROUND on
     * cast, only SQLite truncates.
     */
    integerDivide: (left: Sql, right: Sql) => Sql;

    // String operations
    concat: (...parts: Sql[]) => Sql;
    upper: (expr: Sql) => Sql;
    lower: (expr: Sql) => Sql;
    /**
     * Fold letter case the way this database does natively (its own `LOWER`),
     * for `mode: "insensitive"` equality, membership and ranges. The caller
     * compares the result under `caseSensitiveText`, so case is the only
     * difference it ignores. `expr` arrives raw, never wrapped in
     * `caseSensitiveText`, with the native type of the column it reads.
     */
    caseFold: (expr: Sql, nativeType?: NativeTypeDeclaration) => Sql;
    /** Force exact text comparison semantics independent of column/database collation. */
    caseSensitiveText: (
      expr: Sql,
      nativeType?: NativeTypeDeclaration,
      textOperation?: boolean
    ) => Sql;
    /** Normalize a time column expression for comparison (e.g. PostgreSQL `timetz AT TIME ZONE 'UTC'`). */
    normalizeTime?: (expr: Sql, nativeType?: NativeTypeDeclaration) => Sql;

    /** Cast a deferred value into one fixed-decimal field's exact domain. */
    decimalCast: (expr: Sql, descriptor: DecimalDescriptor) => Sql;

    /**
     * Bind a DEFERRED identifier back into its column's physical type — the
     * INVERSE of the transport spelling a byte column travels in (lowercase
     * hex, `query-engine/raptor3/shared/identifier.ts`
     * `transportedIdentifier`).
     *
     * NO ENGINE CALLER since the Raptor 3 port: that engine has no deferred
     * identifier — a located key is a raw column sub-select, already physical,
     * and the batch scratch carries integers only. The member stays declared
     * and pinned (`tests/contracts/adapters/identifier-storage.core.test.ts`)
     * until its owner retires or re-adopts it; the provenance below is the
     * retired engine's.
     *
     * The sibling of {@link DatabaseAdapter.expressions.decimalCast}, and
     * needed for the same reason: a relation key whose value does not exist at
     * build time — a `Ref` into a located parent's captured column — cannot go
     * through `literals.id`, and the generic `text` cast names a type the
     * column does not have. `CAST($1 AS TEXT)` against a PostgreSQL `uuid`
     * column is the 42804 this exists to avoid.
     *
     * A deferred value has exactly ONE provenance — a step output, which is a
     * row the driver returned — so it arrives in the spelling that projection
     * published: LOWERCASE HEX for a `bytes` column, canonical text for a
     * `uuid` or text-stored one. A plain cast of that hex into the binary type
     * would bind the hex text's own bytes, so the binary arm decodes it
     * (`decode(…, 'hex')`, `UNHEX`, `unhex`). SQLite's `unhex()` arrived in
     * 3.41, above this adapter's 3.35 floor: a compact identifier on SQLite
     * needs 3.41, and so does a bytes list longer than `literals.list` keeps
     * parenthesized; nothing else here does.
     */
    idCast: (expr: Sql, representation: IdRepresentation) => Sql;

    // Utility
    coalesce: (...exprs: Sql[]) => Sql;
    /** Window `ROW_NUMBER() OVER (ORDER BY ...)`. */
    rowNumber: (orderBy: Sql) => Sql;
    /** True iff `expr` is neither NULL nor IEEE-754 NaN (PG overrides because `'NaN' = 'NaN'` is true in PG). */
    isNotNaN: (expr: Sql) => Sql;
    /** Reserved — not called by the query engine yet. */
    greatest: (...exprs: Sql[]) => Sql;
    /** Reserved — not called by the query engine yet. */
    least: (...exprs: Sql[]) => Sql;
    cast: (expr: Sql, type: CastType) => Sql;
    /**
     * Hex-encode a binary column for JSON embedding — JSON can't hold binary
     * (PG: encode(x, 'hex'), MySQL/SQLite: lower(hex(x))).
     * The result parser decodes hex back to Uint8Array.
     */
    blobToHex: (expr: Sql) => Sql;
  };

  /**
   * AGGREGATES
   * Aggregate functions
   */
  aggregates: {
    count: (expr?: Sql) => Sql;
    countDistinct: (expr: Sql) => Sql;
    sum: (expr: Sql) => Sql;
    /**
     * A double column's sum as two `SUM`s no row count can overflow: its
     * members of magnitude at least 1e-288 divided by 2^64, and the smaller
     * ones as they are. Dividing such a double by 2^64 is exact, so the first
     * part is the plain sum scaled exactly, and the reader's
     * `high * 2^64 + low` is that sum — `±Infinity` past the double range,
     * where PostgreSQL's own `SUM` raises and MySQL's answers 0 (engine-10).
     *
     * `having` compares `value` and a grouped `orderBy` sorts by `order`, so
     * a group is kept and placed by the sum the projection publishes.
     */
    numberSum: (expr: Sql) => {
      readonly parts: readonly [high: Sql, low: Sql];
      /** The joined sum as one comparable expression. */
      readonly value: Sql;
      /** Sort keys, most significant first, ordering by the joined sum. */
      readonly order: readonly Sql[];
    };
    /**
     * Stated only where an integer `SUM` is int64 and raises past it
     * (SQLite): an int64 column's sum as two `SUM`s no realistic row count
     * can overflow — each member's high 32 bits and the rest — read back
     * exactly as `high * 2^32 + low` (engine-10), compared and sorted as
     * `numberSum` states. PostgreSQL and MySQL already sum integers as exact
     * numerics.
     */
    integerSum?: DatabaseAdapter["aggregates"]["numberSum"];
    avg: (expr: Sql, integer?: boolean) => Sql;
    min: (expr: Sql, boolean?: boolean) => Sql;
    max: (expr: Sql, boolean?: boolean) => Sql;
    /**
     * The average of an EXACT decimal column, in the column's own physical
     * domain and quantized to the field's scale with round-half-to-even.
     *
     * Separate from {@link DatabaseAdapter.aggregates.avg} because `AVG()` is a
     * different function on a decimal: SQLite computes it in a double, and
     * PostgreSQL/MySQL choose the result's scale themselves. This one is
     * derived from the exact `SUM` and `COUNT(column)` — so it is NULL for an
     * empty or all-null group — and rounds by the one shared rule rather than
     * by a provider default.
     */
    decimalAvg: (column: Sql, descriptor: DecimalDescriptor) => Sql;

    /**
     * The widened precision needed to cast this exact coefficient as a
     * `having _sum` operand, or `undefined` when the dialect cannot represent
     * that value exactly.
     *
     * `_sum` may exceed one row's precision, but its comparison domain is not
     * unbounded. PostgreSQL and MySQL admit by their exact decimal precision;
     * SQLite admits by signed-int64 VALUE, whose valid range contains some but
     * not all 19-digit coefficients. The adapter owns that provider fact so the
     * query engine never branches on a dialect or silently binds a saturated
     * value.
     */
    decimalSumOperandPrecision: (coefficient: string) => number | undefined;
  };

  /**
   * JSON
   * Database-specific JSON building and extraction
   */
  json: {
    /** Structural JSON equality: object key order is insignificant. */
    equals: (left: Sql, right: Sql) => Sql;
    /** Convert a SQL predicate into a JSON boolean value. */
    boolean: (condition: Sql) => Sql;
    /** Preserve a SQL expression as a JSON document when embedding it in JSON. */
    document: (expression: Sql) => Sql;
    /** Carry a finite number through JSON without losing binary precision. */
    number: (expression: Sql) => Sql;
    /** Build JSON object from key-value pairs */
    object: (pairs: [string, Sql][]) => Sql;
    /** Build JSON array from items */
    array: (items: Sql[]) => Sql;
    /** Empty JSON array literal: '[]'::json (PG), JSON_ARRAY() (MySQL), '[]' (SQLite) */
    emptyArray: () => Sql;
    /**
     * Aggregate rows into a JSON array. An empty aggregate is the empty array,
     * never SQL NULL, so no caller wraps it in its own COALESCE. `expr` is a
     * JSON value as built here (`object`, `array`): one read back through a
     * subquery column goes through `document` first, which SQLite needs to
     * keep it a JSON value rather than a quoted string.
     */
    agg: (expr: Sql) => Sql;
    /** Build JSON object from explicit column list (works on all databases) */
    objectFromColumns: (columns: [string, Sql][]) => Sql;
    /**
     * Extract the JSON value at a path (empty path = document root) in a
     * form comparable against `json.value` params. Integer segments address
     * array elements. Used by JSON path filters in the where-builder.
     */
    extract: (column: Sql, path: string[]) => Sql;
    /**
     * Extract the value at a path as text (strings unquoted; empty path =
     * document root). Used by JSON string_contains/starts_with/ends_with.
     */
    extractText: (column: Sql, path: string[]) => Sql;
    /**
     * The value at `path` as a double-precision number, or SQL NULL when the
     * path is absent or the JSON value there is NOT a JSON number. Every
     * dialect gates the cast behind its own JSON type test (PG jsonb_typeof,
     * MySQL JSON_TYPE, SQLite json_type) so a non-numeric value yields NULL
     * instead of a cast error. Used by JSON lt/lte/gt/gte with number
     * operands: NULL never satisfies a comparison, so mismatched types and
     * absent paths never match and never error.
     */
    numberAtPath: (column: Sql, path: string[]) => Sql;
    /**
     * The value at `path` as unquoted text under a byte-ordered collation
     * (PG COLLATE "C", MySQL VARBINARY, SQLite COLLATE BINARY), or SQL NULL
     * when the path is absent or the JSON value there is NOT a JSON string.
     * The forced collation makes `<`/`>` code-point ordering on every
     * dialect instead of the database's default (locale) collation. Used by
     * JSON lt/lte/gt/gte with string operands.
     */
    stringAtPath: (column: Sql, path: string[]) => Sql;
    /**
     * `stringAtPath` in the database's own text type and collation, for
     * `mode: "insensitive"`: the byte-ordered pin stops a database folding
     * case (`LOWER`/`ILIKE` under PG `COLLATE "C"` fold `A`-`Z` only, and
     * MySQL's `LOWER` leaves a binary string as it is).
     */
    foldableStringAtPath: (column: Sql, path: string[]) => Sql;
    /**
     * JSON array containment: target is an array containing every element
     * of the candidate JSON array value (PG @>, MySQL JSON_CONTAINS,
     * SQLite json_each). Used by the array_contains filter.
     */
    contains: (target: Sql, value: Sql) => Sql;
    /**
     * Last element of a JSON array (PG -> -1, MySQL $[last],
     * SQLite $[#-1]). Used by the array_ends_with filter.
     */
    lastElement: (target: Sql) => Sql;
    /**
     * Parameterized JSON value usable in comparisons against a JSON column.
     * PG: plain param (jsonb), MySQL: CAST(? AS JSON) so equality compares
     * JSON documents instead of coercing to a JSON string scalar,
     * SQLite: canonical JSON text param.
     */
    value: (v: unknown) => Sql;
  };

  /**
   * ARRAYS
   * Array operations (PG: native arrays, MySQL/SQLite: JSON-based)
   */
  arrays: {
    /**
     * Create array literal. Reserved — not called by the query engine yet.
     */
    literal: (items: Sql[]) => Sql;
    /**
     * Parameterized value for a complete list in the dialect's storage
     * format: native array param (PG), CAST(? AS JSON) (MySQL), canonical
     * JSON text param (SQLite). Used for list writes and equals/not filters.
     */
    value: (
      values: unknown[],
      temporal?: "date" | "datetime" | "time",
      nativeType?: NativeTypeDeclaration
    ) => Sql;
    /**
     * Parameterized value for a complete ENUM list.
     *
     * The one list whose element type no driver can serialize: a PostgreSQL
     * managed enum is created by the estate, so its array OID is in no driver's
     * serializer table and the native array parameter above reaches the server
     * as `ADMIN,USER` (22P02). PostgreSQL binds the array literal as ONE
     * untyped parameter and lets the column or operand it meets resolve the
     * type, so the enum's NAME stays with the migration driver that generated
     * it and never appears in runtime SQL. The JSON-backed dialects answer with
     * the same container every other list uses — there, an enum list has no
     * element type to spell at all.
     */
    enumValue: (values: unknown[]) => Sql;
    /**
     * The values a one-column `query` answers, as one array, empty where it
     * answers none (PostgreSQL `ARRAY(…)`). A row tests a key set held this
     * way by {@link has} rather than by joining it: the array is computed once
     * per statement, where a joined set is read again for each row of a
     * correlated subquery. Absent where the dialect has no array value.
     */
    ofRows?: (query: Sql) => Sql;
    /** Check if array contains value */
    has: (column: Sql, value: Sql) => Sql;
    /** Check if array contains all values */
    hasEvery: (column: Sql, values: Sql) => Sql;
    /** Check if array contains any value */
    hasSome: (column: Sql, values: Sql) => Sql;
    /** Check if array is empty */
    isEmpty: (column: Sql) => Sql;
    /**
     * Project a numeric list without a provider/JSON carrier rounding members.
     *
     * Decimal, bigint and floating-point lists share this transport boundary.
     * On a native-array dialect the members are exact text, and
     * the whole-column TEXT cast every other decimal projection uses yields the
     * dialect's own array literal (`{1.20,-0.03}`) rather than an array of
     * members — while embedding the column in a JSON carrier uncast yields JSON
     * NUMBERS, which round past 2^53. Casting ELEMENT-WISE answers both: the
     * flat read gets an array of exact text and the carrier gets a JSON array of
     * strings. On a JSON-backed dialect the container is already an array of
     * coefficient strings and what this owns is that it arrives as TEXT rather
     * than as a driver-parsed document.
     *
     * One name, one meaning, three dialect spellings — the query engine asks for
     * a readable numeric list and never for a dialect cast.
     */
    exactNumericProjection: (column: Sql) => Sql;
    /** Get array length. Reserved — not called by the query engine yet. */
    length: (column: Sql) => Sql;
    /** Get element at index. Reserved — not called by the query engine yet. */
    get: (column: Sql, index: Sql) => Sql;
    /**
     * Append value to array. Reserved — not called by the query engine yet.
     */
    push: (column: Sql, value: Sql) => Sql;
    /** Set value at index. Reserved — not called by the query engine yet. */
    set: (column: Sql, index: Sql, value: Sql) => Sql;
  };

  /**
   * ORDER BY
   * Ordering helpers
   */
  orderBy: {
    asc: (column: Sql) => Sql;
    desc: (column: Sql) => Sql;
    /** Directed order placing NULLs first (native on PG, IS NULL sort-key emulation on MySQL/SQLite) */
    nullsFirst: (column: Sql, direction: "asc" | "desc") => Sql;
    /** Directed order placing NULLs last (native on PG, IS NULL sort-key emulation on MySQL/SQLite) */
    nullsLast: (column: Sql, direction: "asc" | "desc") => Sql;
  };

  /**
   * CLAUSES
   * SQL clause keywords
   */
  /**
   * LIMIT value meaning "no limit", for dialects that reject OFFSET without
   * LIMIT (MySQL: 18446744073709551615, SQLite: -1).
   * Omit when the dialect supports bare OFFSET (PostgreSQL).
   *
   * It is also the bound an ORDERED derived table states when its caller asked
   * for no window: MySQL merges an unlimited derived table into the query that
   * reads it and the merge takes the ORDER BY with it, so a page whose order a
   * reader consumes (the to-many include's aggregate) spells this value rather
   * than losing it. A dialect that keeps a derived order unbounded declares
   * none and emits nothing.
   */
  noLimitValue?: Sql;

  clauses: {
    select: (columns: Sql) => Sql;
    selectDistinct: (columns: Sql) => Sql;
    from: (table: Sql) => Sql;
    where: (condition: Sql) => Sql;
    orderBy: (orders: Sql) => Sql;
    limit: (count: Sql) => Sql;
    offset: (count: Sql) => Sql;
    groupBy: (columns: Sql) => Sql;
    having: (condition: Sql) => Sql;
  };

  /**
   * SET
   * UPDATE SET operations
   */
  set: {
    /** Simple assignment: "col" = value */
    assign: (column: Sql, value: Sql) => Sql;
    /** Increment: "col" = "col" + value */
    increment: (column: Sql, by: Sql, target?: ArithmeticTarget) => Sql;
    /** Decrement: "col" = "col" - value */
    decrement: (column: Sql, by: Sql, target?: ArithmeticTarget) => Sql;
    /**
     * Multiply: "col" = "col" * value.
     * A decimal target rounds the product back to its scale (see
     * {@link ArithmeticTarget}); every other target multiplies natively.
     */
    multiply: (column: Sql, by: Sql, target?: ArithmeticTarget) => Sql;
    /**
     * Divide: "col" = "col" / value.
     * `target.integer` tells the adapter the target column is integer-typed
     * so it can force integer division where the dialect would otherwise do
     * real division. SQLite binds the operand as REAL, while MySQL `/` returns
     * a decimal quotient even for integer columns; both adapters use the flag
     * to preserve truncation toward zero. PostgreSQL integer division already
     * has that behavior and ignores the flag. A decimal target instead rounds
     * the quotient to its scale.
     */
    divide: (column: Sql, by: Sql, target?: ArithmeticTarget) => Sql;
    /**
     * Array push: append the complete provider-encoded `values` container.
     * The query engine selects the scalar's list vocabulary once; the adapter
     * owns only how its dialect concatenates two containers.
     */
    push: (column: Sql, values: Sql) => Sql;
    /** Array unshift: prepend the complete provider-encoded container. */
    unshift: (column: Sql, values: Sql) => Sql;
  };

  /**
   * FILTERS
   * Relation filter wrappers for subqueries
   */
  filters: {
    /** `EXISTS`: a row of the subquery exists (`some`, `is`). */
    some: (subquery: Sql) => Sql;
    /** `NOT EXISTS`: none does (`none`, `isNot`, and `every` over the negated condition). */
    none: (subquery: Sql) => Sql;
  };

  /**
   * SUBQUERIES
   * Subquery wrappers
   */
  subqueries: {
    /** Scalar subquery: (SELECT ...) */
    scalar: (query: Sql) => Sql;
    /** Correlated subquery with alias */
    correlate: (query: Sql, alias: string) => Sql;
    /** Build EXISTS-style subquery: SELECT 1 FROM table WHERE condition */
    existsCheck: (from: Sql, where: Sql) => Sql;
    /**
     * `condition`, a conjunct of a `WHERE` (a NULL and a false refuse its
     * row alike), placed where its own depth is not added to the
     * expression that holds it: the identity, except where the transport
     * bounds expression depth and the dialect sums nested heights.
     */
    isolated: (condition: Sql) => Sql;
    /**
     * A raw read's `FROM` item for one model's rows (`$rows`): `from` read
     * as `row`, filtered by `where` (every row without one), named `alias`.
     * `implicitRowid`: the table keeps a rowid `SELECT *` leaves out; SQLite
     * carries it as `rowid`, the key an FTS5 table joins on.
     */
    rows: (
      from: Sql,
      row: string,
      where: Sql | undefined,
      alias: string,
      implicitRowid: boolean
    ) => Sql;
  };

  /**
   * CTE
   * Common Table Expressions
   */
  cte: {
    /**
     * Build WITH clause: WITH name AS (query), ... A member `inlined` is read
     * correlated to each outer row through its own columns: PostgreSQL would
     * materialize a member read twice and scan it, without an index, once
     * per row, so it is written `NOT MATERIALIZED` there. A member
     * `inlined: false` is computed once: SQLite would inline it at every
     * use, so it is written `MATERIALIZED` there. Without `inlined`, the
     * database decides. A `recursive` member's query is its two terms,
     * `anchor UNION recursive`, and makes the clause `WITH RECURSIVE`.
     */
    with: (
      definitions: {
        name: string;
        query: Sql;
        inlined?: boolean;
        materialized?: boolean;
        recursive?: boolean;
      }[]
    ) => Sql;
    /**
     * Build recursive CTE: WITH RECURSIVE name AS (anchor UNION ALL recursive).
     * The query engine calls only the `"distinct"` mode (`UNION`); the default
     * `"all"` mode is reserved — not called by the query engine yet.
     */
    recursive: (
      name: string,
      anchor: Sql,
      recursive: Sql,
      union?: "all" | "distinct"
    ) => Sql;
    /** Whether `query` opens with its own `WITH`: a statement holds only one. */
    opens: (query: Sql) => boolean;
  };

  /**
   * MUTATIONS
   * Insert, Update, Delete operations
   */
  mutations: {
    /** How top-level bulk create realizes duplicate-only skipping. */
    skipDuplicatesStrategy: "sql" | "recoverableUniqueError";
    /** INSERT INTO table (cols) from literal rows or a SELECT source. */
    insert: (
      table: Sql,
      columns: string[],
      source: Sql[][] | { readonly select: Sql },
      prefix?: Sql
    ) => Sql;
    /**
     * INSERT the rows that are not there, by `key`, the columns of one unique
     * constraint of `table`: a row that is there stays as it is, or takes
     * `sets`, unless it holds `unless` already. One statement where the
     * dialect names a conflict target, and elsewhere the statements that
     * leave the table the same.
     */
    insertAbsent: (
      table: Sql,
      columns: string[],
      rows: Sql[][],
      key: readonly string[],
      sets?: Sql,
      unless?: Sql
    ) => Sql[];
    /** Insert one row using only database defaults. */
    insertDefault: (table: Sql) => Sql;
    /** UPDATE table SET ... WHERE ... */
    update: (table: Sql, sets: Sql, where?: Sql) => Sql;
    /**
     * UPDATE table SET ... from `source` (a derived table, aliased) joined
     * `on` the row written, WHERE ...: `UPDATE … FROM` (PostgreSQL, SQLite),
     * `UPDATE … JOIN` (MySQL).
     */
    updateFrom: (
      table: Sql,
      sets: Sql,
      source: Sql,
      on: Sql,
      where?: Sql
    ) => Sql;
    /** DELETE FROM table WHERE ... */
    delete: (table: Sql, where?: Sql) => Sql;
    /** RETURNING clause (PG/SQLite) or empty (MySQL) */
    returning: (columns: Sql) => Sql;
    /**
     * A `RETURNING` expression true where an `INSERT … ON CONFLICT DO UPDATE`
     * inserted its row rather than updated it (PostgreSQL: `xmax = 0`).
     * Absent where the statement cannot say: an upsert that must report its
     * arm then reads the row first.
     */
    upserted?: Sql;
    /**
     * ON CONFLICT / ON DUPLICATE KEY
     * @param target - Conflict target columns (e.g., "id")
     * @param action - Action to take (e.g., UPDATE SET ...)
     * @param targetWhere - Optional WHERE for partial unique index matching
     *                      PostgreSQL: ON CONFLICT (id) WHERE <targetWhere> DO UPDATE ...
     */
    onConflict: (target: Sql | null, action: Sql, targetWhere?: Sql) => Sql;
    /**
     * Build update action for ON CONFLICT (PG/SQLite: UPDATE SET ..., MySQL: just the SET part)
     * @param sets - SET clause assignments
     * @param setWhere - Optional WHERE for conditional updates
     *                   PostgreSQL: ... DO UPDATE SET x = y WHERE <setWhere>
     */
    onConflictUpdate: (sets: Sql, setWhere?: Sql) => Sql;
    /**
     * The action that leaves a row in conflict as it is. Present where the
     * dialect has a targeted upsert (PostgreSQL, SQLite): MySQL's
     * `ON DUPLICATE KEY UPDATE` has no such action.
     */
    onConflictNothing?: () => Sql;
    /**
     * Skip duplicate key errors (for createMany with skipDuplicates: true)
     * PostgreSQL/SQLite: ON CONFLICT DO NOTHING (suffix)
     * MySQL: duplicate-key-only no-op update (suffix)
     *
     * UNTARGETED ON PURPOSE, and that is the whole distinction from
     * {@link DatabaseAdapter.mutations.onConflict}: `createMany({
     * skipDuplicates: true })` promises to skip a row that collides with ANY
     * unique constraint, so naming one would be the wrong answer. A JUNCTION
     * membership insert asks the opposite question — skip only an exact repeat
     * of this complete `(owner, target)` key, and let a target-side UNIQUE
     * (a singular polymorphic member's occupied slot) raise — so it goes
     * through the targeted door instead. See `junctionDuplicateSkip` in
     * `query-engine/builders/many-to-many-utils.ts`; do not route it back here.
     */
    skipDuplicates: (duplicateNoopColumn: string) => {
      prefix: Sql;
      suffix: Sql;
    };
  };

  /**
   * ASSERTIONS
   * Dialect-specific statements that abort a batch when a precondition fails.
   */
  assertions: {
    /** Abort unless the provided SELECT returns at least one row. */
    exists: (query: Sql) => Sql;
    /** Abort unless the provided SELECT returns no rows. */
    notExists: (query: Sql) => Sql;
  };

  /** Optional dialect-owned full-text search protocol. */
  readonly fulltext?: FulltextSql | undefined;

  capabilities: DatabaseAdapterCapabilities;

  /**
   * LAST INSERT ID
   * Returns SQL for getting the last auto-generated ID.
   * Used only where the provider exposes an exact statement-local identity.
   *
   * PostgreSQL: lastval() exists for legacy/direct SQL uses, but batchRefs does not
   * expose it because another generated column or trigger can change the session value
   * SQLite: last_insert_rowid() - returns last ROWID inserted
   * MySQL: LAST_INSERT_ID() - returns last AUTO_INCREMENT value
   */
  lastInsertId: () => Sql;

  /**
   * JOINS
   * Join operations
   */
  joins: {
    inner: (table: Sql, condition: Sql) => Sql;
    left: (table: Sql, condition: Sql) => Sql;
    right: (table: Sql, condition: Sql) => Sql;
    full: (table: Sql, condition: Sql) => Sql;
    cross: (table: Sql) => Sql;
    /**
     * LATERAL subquery join (PostgreSQL 9.3+, MySQL 8.0.14+)
     * Allows referencing columns from preceding tables in the subquery.
     * Used for efficient nested includes.
     *
     * @param subquery - The lateral subquery (must be a complete SELECT)
     * @param alias - Alias for the lateral result
     * @returns JOIN LATERAL (subquery) AS alias ON true
     */
    lateral: (subquery: Sql, alias: string) => Sql;
    /**
     * LEFT JOIN LATERAL - same as lateral but with LEFT JOIN semantics
     * Returns NULL for the joined columns when subquery returns no rows.
     *
     * @param subquery - The lateral subquery (must be a complete SELECT)
     * @param alias - Alias for the lateral result
     * @returns LEFT JOIN LATERAL (subquery) AS alias ON true
     */
    lateralLeft: (subquery: Sql, alias: string) => Sql;
  };

  /**
   * SET OPERATIONS
   * UNION, INTERSECT, EXCEPT operations
   */
  setOperations: {
    /** UNION (removes duplicates) */
    union: (...queries: Sql[]) => Sql;
    /** UNION ALL (keeps duplicates). */
    unionAll: (...queries: Sql[]) => Sql;
    /** INTERSECT */
    intersect: (...queries: Sql[]) => Sql;
    /** EXCEPT / MINUS */
    except: (left: Sql, right: Sql) => Sql;
  };

  /**
   * VECTOR
   * Vector operations for similarity search (pgvector)
   *
   * The `_distance` metrics `{ l2, cosine, ip }`: the selected distance, and the
   * order key of a distance `orderBy`. `ip` returns the negative inner product
   * (pgvector `<#>`) so ascending order consistently means nearest / highest
   * inner product. Drivers that don't support vector operations can override
   * this property with an object that throws FeatureNotSupportedError.
   *
   * Without `order` a metric is the distance VALUE. With it, an order key: an
   * `"exact"` key is one no index can serve, so the order is exact whatever
   * index the column has; a `"servable"` key is one a nearest-neighbour index
   * may serve, and is approximate where it does.
   */
  vector: {
    /** Create a vector literal from number array: '[1,2,3]'::vector or ::halfvec */
    literal: (values: number[], storage?: "vector" | "halfvec") => Sql;
    /** L2 (Euclidean) distance: column <-> vector */
    l2: (column: Sql, vector: Sql, order?: VectorOrderKey) => Sql;
    /** Cosine distance: column <=> vector */
    cosine: (column: Sql, vector: Sql, order?: VectorOrderKey) => Sql;
    /** Negative inner product: column <#> vector (ascending = highest inner product) */
    ip: (column: Sql, vector: Sql, order?: VectorOrderKey) => Sql;
    /** Optional dialect-owned ANN search tuning (e.g. pgvector `ef_search` / `iterative_scan`). */
    readonly searchTuning?: VectorSearchTuning | undefined;
  };

  /**
   * Exact EPSG:4326 point SQL. Absence means this adapter has no physical
   * GeoPoint tier; optional members distinguish the full polygon/distance tier.
   */
  readonly geoPoint?: GeoPointSql;

  /**
   * The periods of a `by` member grouped by a time step. Absence means this
   * adapter groups by no time step, and the engine refuses such a call before
   * any statement is sent.
   */
  readonly period?: PeriodSql;

  /**
   * The statement that recomputes the materialized view stored as `table`
   * (`$refresh()`), `concurrently` without blocking its readers. Absence
   * means this database stores no view's rows: a materialized view is an
   * ordinary one there, and `$refresh()` sends nothing.
   */
  readonly refresh?: (table: string, concurrently: boolean) => Sql;

  /**
   * The statements that recompute a view kept by triggers (`refresh: "auto"`)
   * from its body view, run atomically by `$refresh()`. Absence means the
   * database keeps the view itself (SurrealDB) and `$refresh()` sends nothing.
   */
  readonly refreshAuto?: (
    table: string,
    body: string,
    source: string,
    keyColumn: string
  ) => Sql[];

  result: AdapterResultParser;
}
