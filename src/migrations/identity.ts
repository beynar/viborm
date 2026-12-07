/**
 * Content-addressed identity for Migration V1.
 *
 * One hash owner: SHA-256 over a frozen ASCII domain label, 0x00, then the
 * exact bytes being authenticated. Filenames and stored hex digests are the
 * lowercase 64-hex form of that digest. There is no self-referential checksum
 * header and no second hasher.
 */

import { MigrationError, VibORMErrorCode } from "../errors";
import { sha256 } from "../validation/primitives/sha256";

export type Sha256 = string;

export const HASH_ALGORITHM = "sha256";

export const HASH_DOMAIN = {
  estate: "viborm.migration.estate.v1",
  snapshot: "viborm.migration.snapshot.v1",
  snapshotDelta: "viborm.migration.snapshot-delta.v1",
  sql: "viborm.migration.sql.v1",
  dispatch: "viborm.migration.dispatch.v1",
  transition: "viborm.migration.transition.v1",
  state: "viborm.migration.state.v1",
  path: "viborm.migration.path.v1",
  plan: "viborm.migration.plan.v1",
  resetPlan: "viborm.migration.reset-plan.v1",
  event: "viborm.migration.event.v1",
  rawIndex: "viborm.migration.raw-index.v1",
  view: "viborm.migration.view.v1",
  generatedColumn: "viborm.migration.generated-column.v1",
} as const;

export type HashDomain = (typeof HASH_DOMAIN)[keyof typeof HASH_DOMAIN];

const HEX64 = /^[0-9a-f]{64}$/;
const UTF8 = new TextEncoder();

export function isSha256(value: unknown): value is Sha256 {
  return typeof value === "string" && HEX64.test(value);
}

export function parseSha256(value: unknown, label: string): Sha256 {
  if (!isSha256(value)) {
    throw new MigrationError(
      `${label} is not a lowercase 64-hex SHA-256 digest`,
      VibORMErrorCode.MIGRATION_INVALID_ESTATE
    );
  }
  return value;
}

export function sha256Hex(bytes: Uint8Array): Sha256 {
  let hex = "";
  for (const byte of sha256(bytes)) hex += byte.toString(16).padStart(2, "0");
  return hex;
}

export function domainHash(domain: HashDomain, bytes: Uint8Array): Sha256 {
  const prefix = UTF8.encode(domain);
  const input = new Uint8Array(prefix.length + 1 + bytes.length);
  input.set(prefix, 0);
  input[prefix.length] = 0;
  input.set(bytes, prefix.length + 1);
  return sha256Hex(input);
}

export function utf8Bytes(text: string): Uint8Array {
  return UTF8.encode(text);
}

/**
 * Exactly the characters the bytes encode — a leading U+FEFF among them.
 *
 * These bytes are a VALUE (a catalog default, a blob's text), not a document
 * with a byte-order mark: the decoder's default of swallowing a leading U+FEFF
 * would report a value its source does not hold. A caller that refuses a BOM
 * refuses it as a byte, before this (`validateSqlRanges`).
 */
export function decodeUtf8(bytes: Uint8Array): string {
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
    bytes
  );
}
