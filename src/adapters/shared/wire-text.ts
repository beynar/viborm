/**
 * What a provider's client library is asked to leave as text, because its own
 * parser loses the value: a `Date` built in the process's time zone, a number
 * past 2^53. The drivers and the program runner's `send` helpers ask alike, so
 * the one decoder reads the same rows from both. Plain data and closures: it
 * imports nothing.
 */

/** PostgreSQL `date`, `timestamp`, `timestamptz` and their arrays. */
const PG_TEMPORAL_OIDS = [1082, 1114, 1184, 1115, 1182, 1185];

const asText = (value: string): string => value;

/**
 * node-postgres's parser lookup, as its clients and `pg-types` answer it. The
 * overloads they declare per format are more than one closure can state.
 */
export interface PgTypes {
  getTypeParser(oid: number, format?: any): any;
}

/** `types` for a node-postgres query: every temporal as its text, the rest as `types` reads it. */
export const pgTextTemporals = (types: PgTypes): PgTypes => ({
  getTypeParser: (oid, format) =>
    format !== "binary" && PG_TEMPORAL_OIDS.includes(oid)
      ? asText
      : types.getTypeParser(oid, format),
});

/** `parsers` for a PGlite query, to the same end. */
export const pgliteTextTemporals: Record<number, typeof asText> =
  /* @__PURE__ */ Object.fromEntries(
    /* @__PURE__ */ PG_TEMPORAL_OIDS.map((oid) => [oid, asText])
  );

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
