/**
 * The number of the guard a failure names: SQLite's path, or the text
 * PostgreSQL and MySQL could not read, quoted as their language does. A failure
 * that says the same text of something else, as MySQL's duplicate entry does,
 * or a client that repeats its statement, has no colon before it.
 */
export const ASSERTION_SENTINEL =
  /(?:: ?['"«»]\s?|near ')__viborm_assert__(\d*)/;
