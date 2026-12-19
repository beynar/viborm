import { ClientInitializationError } from "@errors";

function configuration(
  provider: string,
  message: string
): ClientInitializationError {
  return new ClientInitializationError(message, {
    meta: { driver: provider.toLowerCase(), operation: "configuration" },
  });
}

export const RSA = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
const PEM = /-----BEGIN ([A-Z ]+)-----([\s\S]*?)-----END \1-----/;
const PADDING = /=+$/;
const PLUS = /\+/g;
const SLASH = /\//g;

export function base64ToBytes(text: string): Uint8Array<ArrayBuffer> {
  const binary = atob(text.replace(/\s+/g, ""));
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++)
    bytes[index] = binary.charCodeAt(index);
  return bytes;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

const base64Url = (bytes: Uint8Array): string =>
  bytesToBase64(bytes)
    .replace(PADDING, "")
    .replace(PLUS, "-")
    .replace(SLASH, "_");

const utf8 = (text: string): Uint8Array<ArrayBuffer> =>
  new Uint8Array(new TextEncoder().encode(text));

/** One DER length. */
function derLength(length: number): number[] {
  if (length < 0x80) return [length];
  const bytes: number[] = [];
  for (let rest = length; rest > 0; rest = Math.floor(rest / 256))
    bytes.unshift(rest % 256);
  return [0x80 + bytes.length, ...bytes];
}

function der(tag: number, content: Uint8Array): Uint8Array<ArrayBuffer> {
  const head = [tag, ...derLength(content.length)];
  const out = new Uint8Array(head.length + content.length);
  out.set(head);
  out.set(content, head.length);
  return out;
}

function concat(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(
    parts.reduce((size, part) => size + part.length, 0)
  );
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/** `AlgorithmIdentifier { rsaEncryption, NULL }`. */
const RSA_ALGORITHM = new Uint8Array([
  0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01,
  0x05, 0x00,
]);

/** A PKCS#1 `RSAPrivateKey` wrapped as the PKCS#8 WebCrypto imports. */
export function pkcs1ToPkcs8(pkcs1: Uint8Array): Uint8Array<ArrayBuffer> {
  return der(
    0x30,
    concat(new Uint8Array([0x02, 0x01, 0x00]), RSA_ALGORITHM, der(0x04, pkcs1))
  );
}

/** The private key a PEM holds, as the PKCS#8 bytes WebCrypto imports. */
export function parseRsaPrivateKeyPem(
  pem: string,
  provider: string,
  extractable = false
): Uint8Array<ArrayBuffer> {
  // An environment variable often holds the PEM's line breaks as "\n".
  const match = PEM.exec(pem.replaceAll("\\n", "\n"));
  if (!match)
    throw configuration(
      provider,
      `The ${provider} private key must be a PEM block: -----BEGIN PRIVATE KEY----- (PKCS#8) or -----BEGIN RSA PRIVATE KEY----- (PKCS#1).`
    );
  const [, label, body] = match;
  if (label === "PRIVATE KEY") return base64ToBytes(body!);
  if (label === "RSA PRIVATE KEY") return pkcs1ToPkcs8(base64ToBytes(body!));
  if (label === "ENCRYPTED PRIVATE KEY")
    throw configuration(
      provider,
      `The ${provider} private key is encrypted. Decrypt it first (openssl pkcs8 -in key.p8 -out key.pem), or import it yourself and pass the CryptoKey${extractable ? ", extractable" : ""}.`
    );
  throw configuration(
    provider,
    `A "${label}" PEM block is not an RSA private key.`
  );
}

export async function importRsaPrivateKey(
  key: string | CryptoKey,
  provider: string,
  extractable = false
): Promise<CryptoKey> {
  if (typeof key !== "string") return key;
  try {
    return await crypto.subtle.importKey(
      "pkcs8",
      parseRsaPrivateKeyPem(key, provider, extractable),
      RSA,
      extractable,
      ["sign"]
    );
  } catch (error) {
    if (error instanceof ClientInitializationError) throw error;
    throw configuration(
      provider,
      `The ${provider} private key could not be imported as an RSA key: ${error instanceof Error ? error.message : String(error)}.`
    );
  }
}

export async function signRs256Jwt(
  header: object,
  payload: object,
  key: CryptoKey
): Promise<string> {
  const signingInput = `${base64Url(utf8(JSON.stringify(header)))}.${base64Url(utf8(JSON.stringify(payload)))}`;
  const signature = new Uint8Array(
    await crypto.subtle.sign(RSA, key, utf8(signingInput))
  );
  return `${signingInput}.${base64Url(signature)}`;
}
