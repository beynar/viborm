import { createIdentifierQuoter } from "../../../sql/identifiers";

const quote = createIdentifierQuoter("`");
const INVALID = /[`\\\r\n\0]/;
const SIMPLE_ALIAS = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ALIAS_PREFIX = "__vba_";
const textEncoder = new TextEncoder();

/** GoogleSQL also treats backslash as an escape inside quoted names. */
export function quoteBigQuery(name: string): string {
  if (INVALID.test(name)) throw new TypeError("Invalid BigQuery identifier.");
  return quote(name);
}

/**
 * GoogleSQL rewrites projected column and STRUCT field aliases containing `$`,
 * `:` or leading digits (`$access`, `0viborm_gate:0`) to `f0_`/`_field_1`, and
 * compares aliases case-insensitively. Encode non-simple names and case-
 * insensitive prefix collisions into `__vba_<hex>`, keeping `__vba_<non-hex>`
 * (`__vba_k0`, `__vba_o0`, `__vba_rn`, `__vba_v`) disjoint for internal keys.
 */
export function encodeBigQueryAlias(name: string, force = false): string {
  if (
    !force &&
    SIMPLE_ALIAS.test(name) &&
    !name.toLowerCase().startsWith(ALIAS_PREFIX)
  )
    return name;
  let hex = "";
  for (const byte of textEncoder.encode(name))
    hex += byte.toString(16).padStart(2, "0");
  return `${ALIAS_PREFIX}${hex}`;
}
