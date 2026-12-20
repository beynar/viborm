import { createIdentifierQuoter } from "../../../sql/identifiers";

const quote = createIdentifierQuoter("`");
const INVALID = /[`\\\r\n\0]/;
/** ClickHouse also treats backslash as an escape inside quoted names. */
export function quoteClickHouse(name: string): string {
  if (INVALID.test(name)) throw new TypeError("Invalid ClickHouse identifier.");
  return quote(name);
}
