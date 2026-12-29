/**
 * Canonical JSON envelope, SHA-256 content hashing, and native Web Crypto
 * HKDF-SHA-256 + AES-256-GCM envelope with AAD binding for `_viborm_programs`.
 *
 * Pure leaf module: uses Web Crypto (`globalThis.crypto`) only, zero Node deps.
 */
import { isRecord } from "@validation/value-guards";
import { ProgramError } from "./error";
import type { CompiledPlan, PlanBody } from "./types";

const UTF8 = new TextEncoder();
const UTF8_DECODER = new TextDecoder();
const HKDF_SALT = UTF8.encode("viborm:program-store:v1");
const HEX_64 = /^[0-9a-f]{64}$/;
const B64URL = /^[A-Za-z0-9_-]+$/;
const AES_IV_BYTES = 12;
const AES_TAG_MIN_BYTES = 16;

/** Deterministic sorted-key JSON serializer matching `JSON.stringify` semantics. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (const item of value) {
      parts.push(
        item === undefined ||
          typeof item === "function" ||
          typeof item === "symbol"
          ? "null"
          : canonicalJson(item)
      );
    }
    return `[${parts.join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  const entries: string[] = [];
  for (const key of keys) {
    const v = record[key];
    if (v === undefined || typeof v === "function" || typeof v === "symbol")
      continue;
    entries.push(`${JSON.stringify(key)}:${canonicalJson(v)}`);
  }
  return `{${entries.join(",")}}`;
}

function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (const b of bytes) out += b.toString(16).padStart(2, "0");
  return out;
}

function toBase64Url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function fromBase64Url(text: string): Uint8Array | undefined {
  if (!B64URL.test(text)) return undefined;
  const pad = (4 - (text.length % 4)) % 4;
  const b64 = text.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat(pad);
  try {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return undefined;
  }
}

export async function sha256Hex(text: string): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest(
    "SHA-256",
    UTF8.encode(text)
  );
  return bytesToHex(new Uint8Array(digest));
}

/** Strips fingerprint metadata (`id`, `schemaHash`, `rulesHash`, `tables`) from a compiled plan. */
export function stripPlan(plan: CompiledPlan | PlanBody): PlanBody {
  const {
    id: _id,
    schemaHash: _schemaHash,
    rulesHash: _rulesHash,
    tables: _tables,
    ...body
  } = plan as CompiledPlan;
  return body;
}

export interface SecretMaterial {
  readonly aesKey: CryptoKey;
  readonly keyId: string;
}

/** Validates a caller secret and returns a defensive byte copy. */
export function copySecretBytes(secret: string | Uint8Array): Uint8Array {
  const bytes =
    typeof secret === "string" ? UTF8.encode(secret) : new Uint8Array(secret);
  if (bytes.byteLength === 0)
    throw new ProgramError("INVALID_INPUT", "Store secret cannot be empty.");
  return bytes;
}

/** Derives per-scope AES-256-GCM key and 128-bit cache partition `keyId` via HKDF-SHA-256. */
export async function deriveSecretMaterial(
  secretBytes: Uint8Array,
  scope: string
): Promise<SecretMaterial> {
  const subtle = globalThis.crypto.subtle;
  const copy = new Uint8Array(secretBytes);
  const ikm = await subtle.importKey("raw", copy, "HKDF", false, [
    "deriveKey",
    "deriveBits",
  ]);
  const aesKey = await subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: HKDF_SALT,
      info: UTF8.encode(JSON.stringify(["enc", scope])),
    },
    ikm,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"]
  );
  const kidBits = await subtle.deriveBits(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: HKDF_SALT,
      info: UTF8.encode(JSON.stringify(["kid", scope])),
    },
    ikm,
    128
  );
  return { aesKey, keyId: bytesToHex(new Uint8Array(kidBits)) };
}

function envelopeAad(
  scope: string,
  hash: string,
  contentHash: string,
  revision: string
): Uint8Array<ArrayBuffer> {
  return new Uint8Array(
    UTF8.encode(
      JSON.stringify(["viborm:program:v1", scope, hash, contentHash, revision])
    )
  );
}

export function canonicalEnvelopeString(body: PlanBody, meta: unknown): string {
  return canonicalJson(meta !== undefined ? { p: body, m: meta } : { p: body });
}

export interface EncodeContext {
  readonly scope: string;
  readonly hash: string;
  readonly revision: string;
  readonly material?: SecretMaterial;
}

export async function encodeStoredPayload(
  body: PlanBody,
  meta: unknown,
  ctx: EncodeContext
): Promise<{ readonly payload: string; readonly contentHash: string }> {
  const canonical = canonicalEnvelopeString(body, meta);
  const contentHash = await sha256Hex(canonical);
  if (!ctx.material) return { payload: canonical, contentHash };

  const iv = globalThis.crypto.getRandomValues(new Uint8Array(AES_IV_BYTES));
  const aad = envelopeAad(ctx.scope, ctx.hash, contentHash, ctx.revision);
  const encrypted = await globalThis.crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: aad },
    ctx.material.aesKey,
    UTF8.encode(canonical)
  );
  return {
    payload: `v1.${toBase64Url(iv)}.${toBase64Url(new Uint8Array(encrypted))}`,
    contentHash,
  };
}

export interface DecodeContext {
  readonly scope: string;
  readonly hash: string;
  readonly revision: string;
  readonly contentHash: string;
  readonly material?: SecretMaterial;
}

function invalidPayload(hash: string, reason: string, cause?: unknown): never {
  throw new ProgramError(
    "INVALID_PAYLOAD",
    `Stored program '${hash}' payload is invalid: ${reason}`,
    cause !== undefined ? { cause } : undefined
  );
}

/**
 * Decodes and authenticates a stored payload (encrypted or plaintext), verifying
 * AES-256-GCM AAD when `secret` is set and strict `content_hash` equality always.
 * Never falls back to plaintext when `secret` is configured.
 */
export async function decodeStoredPayload(
  rawPayload: unknown,
  ctx: DecodeContext
): Promise<{ readonly plan: unknown; readonly meta: unknown }> {
  if (typeof rawPayload !== "string" || rawPayload.length === 0)
    invalidPayload(ctx.hash, "payload is not a non-empty string.");
  if (typeof ctx.contentHash !== "string" || !HEX_64.test(ctx.contentHash))
    invalidPayload(ctx.hash, "content_hash is malformed.");

  let plaintext: string;
  if (ctx.material) {
    if (!rawPayload.startsWith("v1."))
      invalidPayload(ctx.hash, "encrypted v1 envelope expected.");
    const parts = rawPayload.split(".");
    if (parts.length !== 3)
      invalidPayload(ctx.hash, "malformed encrypted envelope.");
    const iv = fromBase64Url(parts[1]!);
    const cipher = fromBase64Url(parts[2]!);
    if (
      !iv ||
      iv.byteLength !== AES_IV_BYTES ||
      !cipher ||
      cipher.byteLength < AES_TAG_MIN_BYTES
    )
      invalidPayload(ctx.hash, "invalid IV or ciphertext length.");
    const aad = envelopeAad(ctx.scope, ctx.hash, ctx.contentHash, ctx.revision);
    try {
      const ivCopy = new Uint8Array(iv);
      const cipherCopy = new Uint8Array(cipher);
      const decrypted = await globalThis.crypto.subtle.decrypt(
        { name: "AES-GCM", iv: ivCopy, additionalData: aad },
        ctx.material.aesKey,
        cipherCopy
      );
      plaintext = UTF8_DECODER.decode(decrypted);
    } catch (cause) {
      invalidPayload(ctx.hash, "decryption or authentication failed.", cause);
    }
  } else {
    plaintext = rawPayload;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(plaintext);
  } catch (cause) {
    invalidPayload(ctx.hash, "JSON parse failed.", cause);
  }
  if (!isRecord(parsed))
    invalidPayload(ctx.hash, "envelope must be an object.");
  for (const key of Object.keys(parsed))
    if (key !== "p" && key !== "m")
      invalidPayload(ctx.hash, `unexpected envelope key '${key}'.`);
  if (!Object.hasOwn(parsed, "p"))
    invalidPayload(ctx.hash, "envelope missing plan 'p'.");

  const hasMeta = Object.hasOwn(parsed, "m") && parsed.m !== undefined;
  const recomputed = await sha256Hex(
    canonicalJson(hasMeta ? { p: parsed.p, m: parsed.m } : { p: parsed.p })
  );
  if (recomputed !== ctx.contentHash)
    invalidPayload(ctx.hash, "content_hash mismatch.");

  return { plan: parsed.p, meta: hasMeta ? parsed.m : undefined };
}
