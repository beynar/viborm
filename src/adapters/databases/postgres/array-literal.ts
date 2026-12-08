export { readArrayLiteralText } from "@adapters/shared/array-literal";

const ARRAY_LITERAL_ESCAPES = /(["\\])/g;

/** The physical text of a PostgreSQL array; the destination supplies its type. */
export function arrayLiteralText(values: readonly unknown[]): string {
  const members = values.map(
    (value) => `"${String(value).replace(ARRAY_LITERAL_ESCAPES, "\\$1")}"`
  );
  return `{${members.join(",")}}`;
}
