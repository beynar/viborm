/**
 * The identifier formats as the schema language raises them.
 *
 * `id-formats-core.ts` owns what a UUID, a ULID and a KSUID are; this module
 * owns the one error a refusal is here, a `ValidationError` naming the builder,
 * for every length, instant and entropy a format has no value for.
 */

import { ValidationError } from "@errors";
import {
  KSUID_BYTE_LENGTH,
  KSUID_EPOCH_SECONDS,
  ksuidBytes as ksuidLayout,
  bytesToKsuid as ksuidText,
  MAX_MILLISECOND_TIMESTAMP,
  randomBytes as randomBytesOf,
  ULID_BYTE_LENGTH,
  UUID_BYTE_LENGTH,
  ulidBytes as ulidLayout,
  bytesToUlid as ulidText,
  bytesToUuid as uuidText,
  uuidV7Bytes as uuidV7Layout,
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

/** The widest second a 32-bit KSUID timestamp names, as a Unix second. */
export const MAX_KSUID_UNIX_SECONDS = KSUID_EPOCH_SECONDS + 4_294_967_295;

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

/** {@link randomBytesOf}, or a refusal naming the generator that asked. */
export function randomBytes(length: number, format: string): Uint8Array {
  if (typeof globalThis.crypto?.getRandomValues !== "function")
    refuseId(
      `s.string().${format}`,
      "generate",
      `Cannot generate ${format}: crypto.getRandomValues unavailable`
    );
  return randomBytesOf(length);
}

function assertInstant(
  format: string,
  label: string,
  time: number,
  min: number,
  max: number
): void {
  if (!Number.isInteger(time) || time < min || time > max) {
    refuseId(
      `s.string().${format}`,
      "generate",
      `${label} timestamp must be integer in ${min}..${max}; got ${time}`
    );
  }
}

export function uuidV7Bytes(
  timeMillis: number,
  random: Uint8Array
): Uint8Array {
  assertInstant("uuidv7", "uuidv7", timeMillis, 0, MAX_MILLISECOND_TIMESTAMP);
  return uuidV7Layout(timeMillis, random);
}

export function ulidBytes(timeMillis: number, random: Uint8Array): Uint8Array {
  assertInstant("ulid", "ulid", timeMillis, 0, MAX_MILLISECOND_TIMESTAMP);
  return ulidLayout(timeMillis, random);
}

export function ksuidBytes(
  unixSeconds: number,
  payload: Uint8Array
): Uint8Array {
  assertInstant(
    "ksuid",
    "KSUID",
    unixSeconds,
    KSUID_EPOCH_SECONDS,
    MAX_KSUID_UNIX_SECONDS
  );
  return ksuidLayout(unixSeconds, payload);
}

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
