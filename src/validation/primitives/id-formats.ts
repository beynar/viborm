/**
 * The identifier formats as the schema language raises them.
 *
 * `id-formats-core.ts` owns what a UUID, a ULID and a KSUID are; this module
 * owns the one error a refusal is here, a `ValidationError` naming the builder,
 * for every length, instant and entropy the core cannot serve.
 */

import { ValidationError } from "@errors";
import {
  KSUID_BYTE_LENGTH,
  ksuidBytes as ksuidBytesOr,
  bytesToKsuid as ksuidText,
  randomBytes as randomBytesOr,
  ULID_BYTE_LENGTH,
  UUID_BYTE_LENGTH,
  ulidBytes as ulidBytesOr,
  bytesToUlid as ulidText,
  bytesToUuid as uuidText,
  uuidV7Bytes as uuidV7BytesOr,
} from "./id-formats-core";

export {
  applyIdPrefix,
  BASE62,
  CROCKFORD,
  CUID_TEXT,
  hasIdPrefix,
  KSUID_BYTE_LENGTH,
  KSUID_EPOCH_SECONDS,
  KSUID_MAX_TEXT,
  KSUID_PAYLOAD_LENGTH,
  KSUID_TEXT_LENGTH,
  ksuidToBytes,
  MAX_KSUID_UNIX_SECONDS,
  MAX_MILLISECOND_TIMESTAMP,
  MAX_RANDOM_BYTES,
  NANOID_ALPHABET,
  NANOID_DEFAULT_LENGTH,
  ULID_BYTE_LENGTH,
  ULID_RANDOM_LENGTH,
  ULID_TEXT_LENGTH,
  UUID_BYTE_LENGTH,
  UUID_TEXT,
  UUIDV7_RANDOM_LENGTH,
  ulidToBytes,
  uuidToBytes,
  uuidV4Bytes,
} from "./id-formats-core";

/**
 * The one refusal an identifier declaration or generation raises.
 *
 * Every failure here is a DECLARATION failure in the end — a length the format
 * has no value for, an instant it cannot name, a prefix that contradicts one
 * already declared, or a runtime that cannot produce the entropy the declared
 * format requires — so they all name the builder that was spelled and the part
 * of the declaration at fault.
 */
export function refuseId(
  builder: string,
  path: string,
  message: string
): never {
  throw new ValidationError({ kind: "schema-builder", builder, path }, [
    { path, message },
  ]);
}

export const randomBytes = (length: number, format: string): Uint8Array =>
  randomBytesOr(length, format, refuseId);

export const uuidV7Bytes = (
  timeMillis: number,
  random: Uint8Array
): Uint8Array => uuidV7BytesOr(timeMillis, random, refuseId);

export const ulidBytes = (timeMillis: number, random: Uint8Array): Uint8Array =>
  ulidBytesOr(timeMillis, random, refuseId);

export const ksuidBytes = (
  unixSeconds: number,
  payload: Uint8Array
): Uint8Array => ksuidBytesOr(unixSeconds, payload, refuseId);

function assertByteLength(
  bytes: Uint8Array,
  expected: number,
  format: string,
  label: string
): void {
  if (bytes.length !== expected) {
    refuseId(
      `s.string().${format}`,
      "generate",
      `${label} must be ${expected} bytes; got ${bytes.length}`
    );
  }
}

export function bytesToUuid(bytes: Uint8Array): string {
  assertByteLength(bytes, UUID_BYTE_LENGTH, "uuid", "UUID");
  return uuidText(bytes);
}

export function bytesToUlid(bytes: Uint8Array): string {
  assertByteLength(bytes, ULID_BYTE_LENGTH, "ulid", "ULID");
  return ulidText(bytes);
}

export function bytesToKsuid(bytes: Uint8Array): string {
  assertByteLength(bytes, KSUID_BYTE_LENGTH, "ksuid", "KSUID");
  return ksuidText(bytes);
}
