/**
 * The number of the guard a failure names: SQLite's path, or the text
 * PostgreSQL and MySQL could not read, quoted as their language does. A failure
 * that says the same text of something else, as MySQL's duplicate entry does,
 * or a client that repeats its statement, has no colon before it.
 */
export const ASSERTION_SENTINEL =
  /(?:: ?['"«»]\s?|near ')__viborm_assert__(\d*)/;

/** The SQL prefix and suffix around a single-quoted sentinel string for each dialect. */
export const GUARD_FAILURE_PARTS: Readonly<
  Record<"postgresql" | "sqlite" | "mysql", readonly [string, string]>
> = {
  postgresql: ["CAST((SELECT ", ") AS integer)"],
  sqlite: ["json_extract('{}', ", ")"],
  mysql: ["LENGTH(UUID_TO_BIN(", "))"],
};

/** What fails naming the single-quoted sentinel `text`, in the type of the `1` beside it. */
export function guardFailureSql(
  dialect: "postgresql" | "sqlite" | "mysql",
  text: string
): string {
  const [before, after] = GUARD_FAILURE_PARTS[dialect];
  return `${before}${text}${after}`;
}
