// viborm/ordering moves: the key a moved row takes, computed by the UPDATE
// that writes it, from the keys around its place (`keys.ts` for the grammar).
//
// A move computes its key so on PostgreSQL and SQLite (D1, libSQL, PGlite)
// only: MySQL refuses a subquery on the table an UPDATE writes, and its reads
// there take locks, so a move on MySQL reads its neighbours first, as its
// appends do. Respacing computes its keys so on every dialect, in a derived
// table its UPDATE joins (MySQL materializes it).
//
// The key is any key strictly between the two, not the midpoint `keyBetween`
// draws: the integer after `lower`'s where the gap holds one, else `lower`
// extended by a random pair of digits, behind as many zeros as keep it below
// `upper` where `upper` extends `lower`. A key grows by one or two digits
// each time a row is placed into the same gap; past MAX_KEY_LENGTH, or
// between tied keys, the expression is NULL, and the move respaces the list.

import type { ModelSql } from "../index";
import { type Sql, sql } from "../sql/sql";
import { MAX_KEY_LENGTH } from "./keys";

const ZEROS = sql.raw(`'${"0".repeat(MAX_KEY_LENGTH)}'`);
const POWERS = sql.raw("'1000000000'");

/**
 * Each field of `values` equal to its value, under `alias` where given; a
 * NULL one is `nothing` (`IS NULL`, SurrealDB's `= NONE`).
 */
export const equal = (
  q: ModelSql,
  values: Readonly<Record<string, unknown>>,
  nothing: string,
  alias?: string
): Sql[] =>
  Object.entries(values).map(([field, value]) =>
    value === null
      ? sql`${q.column(field, alias)} ${sql.raw(nothing)}`
      : sql`${q.column(field, alias)} = ${q.value(field, value)}`
  );

/** The dialect's spellings the key expression needs. */
export interface Spelling {
  /** `a` and `b` equal, NULL equal to NULL. */
  readonly same: (a: Sql, b: Sql) => Sql;
  /** `a` strictly before `b` in byte order (avoids MySQL collation mixes). */
  readonly lt: (a: Sql, b: Sql) => Sql;
  /** `key` holds two digits or more and nothing else. */
  readonly digits: (key: Sql) => Sql;
  readonly small: (value: Sql) => Sql;
  readonly big: (value: Sql) => Sql;
  readonly pad: (text: Sql, length: Sql) => Sql;
  /** Text concatenated (MySQL's `||` is OR). */
  readonly concat: (...parts: Sql[]) => Sql;
  readonly text: (value: Sql) => Sql;
  /** `text` without its leading zeros. */
  readonly trimZeros: (text: Sql) => Sql;
  /** Ends a derived table its outer query must not flatten (PostgreSQL
   * would copy its subqueries into every reference to its columns). */
  readonly fence: Sql;
}

/** PostgreSQL's and SQLite's spellings of text. */
const piped = {
  lt: (a: Sql, b: Sql) => sql`${a} < ${b}`,
  concat: (...parts: Sql[]) => sql`(${sql.join(parts, " || ")})`,
  text: (value: Sql) => sql`CAST(${value} AS TEXT)`,
  trimZeros: (text: Sql) => sql`ltrim(${text}, '0')`,
};
const integer = (value: Sql) => sql`CAST(${value} AS INTEGER)`;
const signed = (value: Sql) => sql`CAST(${value} AS SIGNED)`;

export const spellings: Readonly<
  Record<"postgresql" | "sqlite" | "mysql", Spelling>
> = {
  postgresql: {
    // Not IS NOT DISTINCT FROM, which no index serves.
    same: (a, b) => sql`(${a} = ${b} OR (${a} IS NULL AND ${b} IS NULL))`,
    digits: (key) => sql`${key} ~ '^[0-9]{2,}$'`,
    small: (value) => sql`CAST(${value} AS integer)`,
    big: (value) => sql`CAST(${value} AS bigint)`,
    pad: (text, length) => sql`lpad(${text}, ${length}, '0')`,
    ...piped,
    fence: sql` OFFSET 0`,
  },
  sqlite: {
    same: (a, b) => sql`${a} IS ${b}`,
    digits: (key) => sql`length(${key}) >= 2 AND ${key} NOT GLOB '*[^0-9]*'`,
    small: integer,
    big: integer,
    pad: (text, length) => sql`substr('000000000' || ${text}, -(${length}))`,
    ...piped,
    fence: sql.empty,
  },
  mysql: {
    same: (a, b) => sql`${a} <=> ${b}`,
    lt: (a, b) => sql`CAST(${a} AS BINARY) < CAST(${b} AS BINARY)`,
    digits: (key) => sql`${key} REGEXP '^[0-9]{2,}$'`,
    small: signed,
    big: signed,
    pad: (text, length) => sql`LPAD(${text}, ${length}, '0')`,
    concat: (...parts) => sql`CONCAT(${sql.join(parts, ", ")})`,
    text: (value) => sql`CAST(${value} AS CHAR)`,
    trimZeros: (text) => sql`TRIM(LEADING '0' FROM ${text})`,
    fence: sql.empty,
  },
};

/** The integer a key's integer part encodes; NULL for a malformed one. */
function decoded(s: Spelling, key: Sql): Sql {
  const head = s.small(sql`substr(${key}, 1, 1)`);
  const second = s.small(sql`substr(${key}, 2, 1)`);
  const negWidth = sql`9 - ${second}`;
  const negBody = s.big(sql`substr(${key}, 3, ${negWidth})`);
  const negPower = s.big(sql`substr(${POWERS}, 1, 10 - ${second})`);
  const negMinPower = s.big(sql`substr(${POWERS}, 1, ${negWidth})`);
  const lastChar = sql`substr(${key}, length(${key}), 1)`;
  return sql`CASE
    WHEN ${key} IS NULL OR NOT (${s.digits(key)}) THEN NULL
    WHEN substr(${key}, 1, 1) = '0' THEN
      CASE
        WHEN ${second} < 9
          AND length(${key}) >= 2 + ${negWidth}
          AND (length(${key}) = 2 + ${negWidth} OR ${lastChar} <> '0')
          AND ${negBody} >= 1
          AND ${negBody} <= 9 * ${negMinPower}
        THEN ${negBody} - ${negPower}
        ELSE NULL
      END
    ELSE
      CASE
        WHEN length(${key}) >= 1 + ${head}
          AND (${head} = 1 OR substr(${key}, 2, 1) <> '0')
          AND (length(${key}) = 1 + ${head} OR ${lastChar} <> '0')
        THEN ${s.big(sql`substr(${key}, 2, ${head})`)}
        ELSE NULL
      END
  END`;
}

/** The integer part encoding `value` (a column `n`); NULL past 10^9. */
function encoded(s: Spelling, value: Sql): Sql {
  const n = sql.raw("e.n");
  const width = sql`length(${s.text(sql`-${n}`)})`;
  return sql`(SELECT CASE WHEN ${n} IS NULL OR ${n} > 999999999 OR ${n} < -999999999 THEN NULL WHEN ${n} >= 0 THEN ${s.concat(
    s.text(sql`length(${s.text(n)})`),
    s.text(n)
  )} ELSE ${s.concat(
    sql`'0'`,
    s.text(sql`9 - ${width}`),
    s.pad(
      s.text(sql`${s.big(sql`substr(${POWERS}, 1, ${width} + 1)`)} + ${n}`),
      width
    )
  )} END FROM (SELECT ${value} AS n${s.fence}) AS e)`;
}

/**
 * A key strictly between `lower` and `upper` (SQL scalars, NULL an open
 * end), with `jitter` (two digits, the last not zero) as its random part;
 * NULL where none is computed: tied or unordered bounds, a malformed one, an
 * anchor (`required`) that is missing, a key past MAX_KEY_LENGTH. `jitter`
 * may be an expression (respacing's rank digits, fixed width, the last
 * not zero).
 */
export function between(
  s: Spelling,
  lower: Sql,
  upper: Sql,
  jitter: string | Sql,
  required?: "lower" | "upper"
): Sql {
  const lo = sql.raw("c.lo");
  const hi = sql.raw("c.hi");
  const il = sql.raw("c.il");
  const ih = sql.raw("c.ih");
  const r = typeof jitter === "string" ? sql`${jitter}` : jitter;
  const rest = sql`substr(${hi}, length(${lo}) + 1)`;
  const zeros = sql`length(${rest}) - length(${s.trimZeros(rest)}) + 1`;
  const missing = required
    ? sql`${required === "lower" ? lo : hi} IS NULL`
    : sql`FALSE`;
  const key = sql`CASE
    WHEN ${missing} THEN NULL
    WHEN (${lo} IS NOT NULL AND ${il} IS NULL) OR (${hi} IS NOT NULL AND ${ih} IS NULL) THEN NULL
    WHEN ${lo} IS NULL AND ${hi} IS NULL THEN ${s.concat(sql`'10'`, r)}
    WHEN ${hi} IS NULL THEN ${s.concat(encoded(s, sql`CASE WHEN ${il} < 0 THEN 0 ELSE ${il} + 1 END`), r)}
    WHEN ${lo} IS NULL THEN ${s.concat(encoded(s, sql`${ih} - 1`), r)}
    WHEN NOT (${s.lt(lo, hi)}) THEN NULL
    WHEN ${ih} - ${il} >= 2 THEN ${s.concat(encoded(s, sql`${il} + 1`), r)}
    WHEN substr(${hi}, 1, length(${lo})) = ${lo} THEN CASE WHEN ${s.trimZeros(rest)} = '' THEN NULL ELSE ${s.concat(lo, sql`substr(${ZEROS}, 1, ${zeros})`, r)} END
    ELSE ${s.concat(lo, r)}
  END`;
  return sql`(SELECT CASE WHEN length(d.k) <= ${sql.raw(String(MAX_KEY_LENGTH))} AND (d.lo IS NULL OR ${s.lt(sql.raw("d.lo"), sql.raw("d.k"))}) AND (d.hi IS NULL OR ${s.lt(sql.raw("d.k"), sql.raw("d.hi"))}) THEN d.k END FROM (SELECT c.lo, c.hi, ${key} AS k FROM (SELECT b.lo, b.hi, ${decoded(s, sql.raw("b.lo"))} AS il, ${decoded(s, sql.raw("b.hi"))} AS ih FROM (SELECT (${lower}) AS lo, (${upper}) AS hi${s.fence}) AS b${s.fence}) AS c${s.fence}) AS d)`;
}

/** Two random digits, the last not zero: a moved key's random part. */
export function jitter(): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  const digits = [...bytes].filter((byte) => byte < 250).map((b) => b % 10);
  const first = digits[0] ?? 5;
  const last = digits.slice(1).find((digit) => digit !== 0) ?? 5;
  return `${first}${last}`;
}
