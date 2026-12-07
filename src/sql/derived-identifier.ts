import { sha256 } from "../validation/primitives/sha256";

const UTF8 = new TextEncoder();

function sha256Hex(bytes: Uint8Array): string {
  let hex = "";
  for (const byte of sha256(bytes)) hex += byte.toString(16).padStart(2, "0");
  return hex;
}

/**
 * Bound a derived PostgreSQL/MySQL identifier to 63 UTF-8 bytes while keeping
 * deterministic uniqueness via an 8-hex SHA-256 suffix.
 */
export function derivedIdentifierName(name: string): string {
  const bytes = UTF8.encode(name);
  if (bytes.length <= 63) return name;
  let prefix = "";
  for (const character of name) {
    if (UTF8.encode(prefix + character).length > 54) break;
    prefix += character;
  }
  return `${prefix}_${sha256Hex(bytes).slice(0, 8)}`;
}
