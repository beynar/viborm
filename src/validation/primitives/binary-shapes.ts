/**
 * The ONE normalization of every shape a driver spells binary bytes in.
 *
 * Nine drivers return the same column nine ways — a Node `Buffer`, a
 * `Uint8Array`, an `ArrayBuffer`, a plain array of byte numbers, PostgreSQL's
 * `\x…` hex inside a JSON carrier, MySQL's `base64:typeNNN:…` inside one, and
 * the lowercase hex our own `blobToHex` cast emits — and every one of them
 * names the same bytes. Deciding which is which is a pure question about a
 * VALUE, not about a dialect or an operation, so it lives here as a leaf where
 * both readers of physical binary can share one answer: the blob scalar's
 * result parser and the identifier storage codec.
 *
 * It REPORTS rather than throws. The two callers are at different boundaries
 * and owe different messages — a blob column names the driver and the
 * operation, an identifier names the field and its declared format — so the
 * refusal's wording belongs to them and only the classification belongs here.
 */

const HEX_BYTES = /^(?:[0-9a-fA-F]{2})*$/;
const BASE64_PROVIDER =
  /^base64:type\d+:((?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?)$/;

/**
 * The bytes a driver value names, or the REPRESENTATION that could not be read.
 *
 * `unsupported` is the phrase a message says after "an unsupported": the shape
 * that was recognized but malformed (`"hex string"`, `"base64 string"`,
 * `"byte array"`), or the `typeof` of a value that is no binary shape at all.
 */
export type BinaryShape =
  | { readonly bytes: Uint8Array; readonly unsupported?: undefined }
  | { readonly bytes?: undefined; readonly unsupported: string };

/** Two lowercase hex digits a byte. */
export function bytesToHex(bytes: Uint8Array): string {
  let hex = "";
  for (const byte of bytes) hex += byte.toString(16).padStart(2, "0");
  return hex;
}

/** The bytes of `hex`, which holds two hex digits for each and nothing else. */
export function hexToBytes(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let index = 0; index < bytes.length; index++) {
    bytes[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  }
  return bytes;
}

/** Normalize any driver binary representation to plain bytes, or say why not. */
export function normalizeBinaryValue(value: unknown): BinaryShape {
  if (value instanceof ArrayBuffer) {
    return { bytes: new Uint8Array(value.slice(0)) };
  }
  if (ArrayBuffer.isView(value)) {
    return {
      bytes: new Uint8Array(
        value instanceof Uint8Array
          ? value
          : new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
      ),
    };
  }
  if (Array.isArray(value)) {
    for (const byte of value) {
      if (!Number.isInteger(byte) || byte < 0 || byte > 255) {
        return { unsupported: "byte array" };
      }
    }
    return { bytes: Uint8Array.from(value) };
  }
  if (typeof value === "string") {
    if (value.startsWith("base64:type")) {
      const base64 = BASE64_PROVIDER.exec(value)?.[1];
      return base64 === undefined
        ? { unsupported: "base64 string" }
        : { bytes: Uint8Array.from(atob(base64), (c) => c.charCodeAt(0)) };
    }
    const hex = value.startsWith("\\x") ? value.slice(2) : value;
    return HEX_BYTES.test(hex)
      ? { bytes: hexToBytes(hex) }
      : { unsupported: "hex string" };
  }
  return { unsupported: typeof value };
}
