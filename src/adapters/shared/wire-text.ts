/**
 * What a provider's client library is asked to leave as text, because its own
 * parser loses the value: a `Date` built in the process's time zone, a number
 * past 2^53. The drivers and the program runner's `send` helpers ask alike, so
 * the one decoder reads the same rows from both. Plain data and closures: it
 * imports nothing.
 */

const asText = (value: string): string => value;

/**
 * PostgreSQL `date`, `timestamp`, `timestamptz` and their arrays, each read as
 * its text: the `parsers` of a PGlite query.
 */
export const pgliteTextTemporals: Readonly<Record<number, typeof asText>> =
  /* @__PURE__ */ Object.freeze({
    1082: asText,
    1114: asText,
    1184: asText,
    1115: asText,
    1182: asText,
    1185: asText,
  });

/**
 * node-postgres's parser lookup, as its clients and `pg-types` answer it. The
 * overloads they declare per format are more than one closure can state.
 */
export interface PgTypes {
  getTypeParser(oid: number, format?: any): any;
}

/** `types` for a node-postgres query, to the same end: the rest as `types` reads it. */
export const pgTextTemporals = (types: PgTypes): PgTypes => ({
  getTypeParser: (oid, format) =>
    (format !== "binary" && pgliteTextTemporals[oid]) ||
    types.getTypeParser(oid, format),
});

const MYSQL_TEXT_TYPES = [
  "DATE",
  "DATETIME",
  "TIMESTAMP",
  "LONGLONG",
  "NEWDECIMAL",
];

/** `typeCast` for a mysql2 query: exact numbers and temporals as their text. */
export const mysqlTextCast = (
  field: { readonly type: string; string(): string | null },
  next: () => unknown
): unknown => (MYSQL_TEXT_TYPES.includes(field.type) ? field.string() : next());
