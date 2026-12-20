import { ClientInitializationError } from "@errors";
import { isRecord } from "@validation/value-guards";
import { cancelResponseBody } from "../shared/http-response";
import { importRsaPrivateKey, signRs256Jwt } from "../shared/webcrypto-jwt";

export interface BigQueryServiceAccount {
  readonly client_email: string;
  readonly private_key: string | CryptoKey;
  readonly token_uri?: string;
}

export type Send = (input: string, init: RequestInit) => Promise<Response>;
export type Token = string | (() => string | Promise<string>);

export function configuration(message: string) {
  return new ClientInitializationError(message, {
    meta: { driver: "bigquery", operation: "configuration" },
  });
}

export function secureUrl(value: string): string {
  if (typeof value === "string" && URL.canParse(value)) {
    const url = new URL(value);
    if (
      url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash
    )
      return value;
  }
  throw configuration(
    "BigQuery endpoint and token_uri must be HTTPS URLs without credentials, query or fragment."
  );
}

export function nonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/** One refresh per driver, even when several jobs start together. */
export class BigQueryAuthenticator {
  readonly #token?: Token;
  readonly #credentials?: BigQueryServiceAccount;
  readonly #send: Send;
  #key?: CryptoKey;
  #pending: Promise<string> | undefined;
  #cached?: { token: string; renewAt: number };

  constructor(
    token: Token | undefined,
    credentials: BigQueryServiceAccount | undefined,
    send: Send
  ) {
    this.#send = send;
    if ((token === undefined) === (credentials === undefined))
      throw configuration(
        "BigQuery needs exactly one of token or credentials."
      );
    if (credentials !== undefined) {
      const account = { ...credentials };
      if (
        !(
          nonEmpty(account.client_email) &&
          (nonEmpty(account.private_key) ||
            (typeof account.private_key === "object" &&
              account.private_key?.type === "private"))
        )
      )
        throw configuration(
          "BigQuery credentials need client_email and private_key."
        );
      if (account.token_uri !== undefined) secureUrl(account.token_uri);
      this.#credentials = account;
    } else if (typeof token === "function" || nonEmpty(token))
      this.#token = token;
    else throw configuration("BigQuery needs a non-empty token.");
  }

  // The service account exchange requests only bigquery.readonly.
  get canCancel() {
    return this.#token !== undefined;
  }

  async authorization(): Promise<string> {
    if (this.#token !== undefined) {
      const value =
        typeof this.#token === "function" ? await this.#token() : this.#token;
      if (!nonEmpty(value))
        throw configuration("The BigQuery token provider returned no token.");
      return value;
    }
    if (this.#cached && this.#cached.renewAt > Date.now())
      return this.#cached.token;
    return (this.#pending ??= this.#exchange(this.#credentials!).finally(() => {
      this.#pending = undefined;
    }));
  }

  async #exchange({
    client_email,
    private_key,
    token_uri = "https://oauth2.googleapis.com/token",
  }: BigQueryServiceAccount) {
    this.#key ??= await importRsaPrivateKey(private_key, "BigQuery");
    const iat = Math.floor(Date.now() / 1000);
    const assertion = await signRs256Jwt(
      { alg: "RS256", typ: "JWT" },
      {
        iss: client_email,
        scope: "https://www.googleapis.com/auth/bigquery.readonly",
        aud: token_uri,
        iat,
        exp: iat + 3600,
      },
      this.#key
    );
    const response = await this.#send(token_uri, {
      method: "POST",
      redirect: "manual",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        assertion,
      }).toString(),
    });
    if (!response.ok) {
      const error = configuration(
        `BigQuery OAuth exchange failed (HTTP ${response.status}).`
      );
      cancelResponseBody(response, error);
      throw error;
    }
    const data: unknown = await response.json().catch(() => undefined);
    if (
      !(isRecord(data) && nonEmpty(data.access_token)) ||
      typeof data.expires_in !== "number" ||
      !Number.isFinite(data.expires_in) ||
      data.expires_in <= 0
    )
      throw configuration(
        `BigQuery OAuth exchange failed (HTTP ${response.status}).`
      );
    this.#cached = {
      token: data.access_token,
      renewAt: (iat + data.expires_in - 60) * 1000,
    };
    return data.access_token;
  }
}
