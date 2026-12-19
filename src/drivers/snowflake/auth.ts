/**
 * How the driver authenticates to Snowflake's SQL API, with WebCrypto only, so
 * the same code signs in Node, Bun, a Worker and a Durable Object.
 *
 * Key-pair authentication signs a JWT with the user's RSA private key
 * (docs.snowflake.com/en/developer-guide/sql-api/authenticating):
 *
 * - `iss` is `ACCOUNT.USER.SHA256:<fingerprint>`, the fingerprint being the
 *   base64 SHA-256 of the public key's DER `SubjectPublicKeyInfo`;
 * - `sub` is `ACCOUNT.USER`, both upper-cased, the account without its region
 *   or any part after a period;
 * - the token is valid for at most an hour, so it is renewed a minute before.
 *
 * WebCrypto cannot export a public key from a private one, so the public key
 * is rebuilt from the private key's JWK modulus and exponent.
 *
 * An OAuth or programmatic access token is sent as given, or asked of the
 * caller's function on each request, which is where a refresh belongs.
 */

import { ClientInitializationError } from "@errors";
import {
  bytesToBase64,
  importRsaPrivateKey,
  parseRsaPrivateKeyPem,
  RSA,
  signRs256Jwt,
} from "../shared/webcrypto-jwt";

export type SnowflakeTokenType =
  | "KEYPAIR_JWT"
  | "OAUTH"
  | "PROGRAMMATIC_ACCESS_TOKEN";

export interface SnowflakeCredentials {
  readonly account: string;
  readonly username?: string;
  /** PKCS#8 (`BEGIN PRIVATE KEY`) or PKCS#1 (`BEGIN RSA PRIVATE KEY`) PEM, or a key you imported, extractable. */
  readonly privateKey?: string | CryptoKey;
  /** An OAuth or programmatic access token, or a function answering one. */
  readonly token?: string | (() => string | Promise<string>);
  readonly tokenType?: Exclude<SnowflakeTokenType, "KEYPAIR_JWT">;
}

export interface Authorization {
  readonly token: string;
  readonly type: SnowflakeTokenType;
}

const LIFETIME_SECONDS = 3600;
const RENEW_BEFORE_SECONDS = 60;
function configuration(message: string): ClientInitializationError {
  return new ClientInitializationError(message, {
    meta: { driver: "snowflake", operation: "configuration" },
  });
}

export { pkcs1ToPkcs8 } from "../shared/webcrypto-jwt";
export const privateKeyBytes = (pem: string) =>
  parseRsaPrivateKeyPem(pem, "Snowflake", true);

/** The account as a JWT names it: upper-cased, without region or suffix. */
export function jwtAccount(account: string): string {
  return account.split(".")[0]!.toUpperCase();
}

/** `SHA256:` and the base64 SHA-256 of the public key's DER encoding. */
export async function publicKeyFingerprint(key: CryptoKey): Promise<string> {
  if (!key.extractable)
    throw configuration(
      "The Snowflake private key's CryptoKey is not extractable: the driver reads its modulus and exponent to compute the fingerprint Snowflake checks. Import it with extractable set to true, or pass the PEM."
    );
  const jwk = await crypto.subtle.exportKey("jwk", key);
  const publicKey = await crypto.subtle.importKey(
    "jwk",
    { kty: "RSA", n: jwk.n, e: jwk.e, ext: true },
    RSA,
    true,
    ["verify"]
  );
  const spki = new Uint8Array(await crypto.subtle.exportKey("spki", publicKey));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", spki));
  return `SHA256:${bytesToBase64(digest)}`;
}

/** One signed key-pair JWT, issued at `now` (seconds). */
export async function signKeyPairJwt(
  account: string,
  username: string,
  key: CryptoKey,
  now: number,
  fingerprint?: string
): Promise<string> {
  const subject = `${jwtAccount(account)}.${username.toUpperCase()}`;
  const payload = {
    iss: `${subject}.${fingerprint ?? (await publicKeyFingerprint(key))}`,
    sub: subject,
    iat: now,
    exp: now + LIFETIME_SECONDS,
  };
  return signRs256Jwt({ alg: "RS256", typ: "JWT" }, payload, key);
}

/**
 * The Authorization a request carries. One per driver: it keeps the imported
 * key, its fingerprint and the current JWT, never anything module-wide.
 */
export class SnowflakeAuthenticator {
  readonly #credentials: SnowflakeCredentials;
  readonly #now: () => number;
  #key: Promise<{ key: CryptoKey; fingerprint: string }> | undefined;
  #jwt: { token: string; renewAt: number } | undefined;

  constructor(credentials: SnowflakeCredentials, now = () => Date.now()) {
    const { privateKey, token, username } = credentials;
    if ((privateKey === undefined) === (token === undefined))
      throw configuration(
        "Snowflake needs exactly one credential: a privateKey (with a username) for key-pair authentication, or a token for OAuth."
      );
    if (privateKey !== undefined && !username)
      throw configuration(
        "Snowflake key-pair authentication needs the username the key belongs to."
      );
    this.#credentials = credentials;
    this.#now = now;
  }

  async authorization(): Promise<Authorization> {
    const { token, tokenType } = this.#credentials;
    if (token !== undefined) {
      const value = typeof token === "function" ? await token() : token;
      if (typeof value !== "string" || value.length === 0)
        throw configuration("The Snowflake token function answered no token.");
      return { token: value, type: tokenType ?? "OAUTH" };
    }
    const now = Math.floor(this.#now() / 1000);
    if (this.#jwt && now < this.#jwt.renewAt)
      return { token: this.#jwt.token, type: "KEYPAIR_JWT" };
    this.#key ??= importRsaPrivateKey(
      this.#credentials.privateKey!,
      "Snowflake",
      true
    ).then(async (key) => ({
      key,
      fingerprint: await publicKeyFingerprint(key),
    }));
    let imported: { key: CryptoKey; fingerprint: string };
    try {
      imported = await this.#key;
    } catch (error) {
      this.#key = undefined;
      throw error;
    }
    const jwt = await signKeyPairJwt(
      this.#credentials.account,
      this.#credentials.username!,
      imported.key,
      now,
      imported.fingerprint
    );
    this.#jwt = {
      token: jwt,
      renewAt: now + LIFETIME_SECONDS - RENEW_BEFORE_SECONDS,
    };
    return { token: jwt, type: "KEYPAIR_JWT" };
  }
}
