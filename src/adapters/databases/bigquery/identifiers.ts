import { createIdentifierQuoter } from "../../../sql/identifiers";

const quote = createIdentifierQuoter("`");
const INVALID = /[`\\\r\n\0]/;
/** GoogleSQL also treats backslash as an escape inside quoted names. */
export function quoteBigQuery(name: string): string {
  if (INVALID.test(name)) throw new TypeError("Invalid BigQuery identifier.");
  return quote(name);
}
