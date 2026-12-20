import { createIdentifierQuoter } from "../../../sql/identifiers";

const quote = createIdentifierQuoter("`");
const INVALID = /[`\\\r\n\0]/;
const SIMPLE_ALIAS = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ALIAS_PREFIX = "__vba_";
const HEX = /^[0-9a-f]+$/;
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/** GoogleSQL also treats backslash as an escape inside quoted names. */
export function quoteBigQuery(name: string): string {
  if (INVALID.test(name)) throw new TypeError("Invalid BigQuery identifier.");
  return quote(name);
}

/**
 * GoogleSQL rewrites projected column and STRUCT field aliases containing `$`,
 * `:` or leading digits (`$access`, `0viborm_gate:0`) to `f0_`/`_field_1`.
 * Encode only those (and literal prefix collisions) reversibly into valid names.
 */
export function encodeBigQueryAlias(name: string): string {
  if (SIMPLE_ALIAS.test(name) && !name.startsWith(ALIAS_PREFIX)) return name;
  let hex = "";
  for (const byte of textEncoder.encode(name))
    hex += byte.toString(16).padStart(2, "0");
  return `${ALIAS_PREFIX}${hex}`;
}

export function decodeBigQueryAlias(name: string): string {
  if (!name.startsWith(ALIAS_PREFIX)) return name;
  const hex = name.slice(ALIAS_PREFIX.length);
  if (hex.length === 0 || hex.length % 2 !== 0 || !HEX.test(hex)) return name;
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++)
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return textDecoder.decode(bytes);
}
