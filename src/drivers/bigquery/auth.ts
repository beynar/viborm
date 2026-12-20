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

/** Deduplicates concurrent refreshes per driver and detaches on waiter abort. */
export class BigQueryAuthenticator {
  readonly #token?: Token;
  readonly #credentials?: BigQueryServiceAccount;
  readonly #send: Send;
  #key?: CryptoKey;
  #pending?: {
    promise: Promise<string>;
    controller: AbortController;
    waiters: number;
  };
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

  async authorization(signal?: AbortSignal): Promise<string> {
    signal?.throwIfAborted();
    if (this.#token !== undefined) {
      const value =
        typeof this.#token === "function" ? await this.#token() : this.#token;
      if (!nonEmpty(value))
        throw configuration("The BigQuery token provider returned no token.");
      return value;
    }
    if (this.#cached && this.#cached.renewAt > Date.now())
      return this.#cached.token;
    let entry = this.#pending;
    if (!entry) {
      const controller = new AbortController();
      const created = {
        controller,
        waiters: 0,
        promise: Promise.resolve(""),
      };
      created.promise = this.#exchange(
        this.#credentials!,
        controller.signal
      ).finally(() => {
        if (this.#pending === created) this.#pending = undefined;
      });
      created.promise.catch(() => undefined);
      this.#pending = created;
      entry = created;
    }
    entry.waiters++;
    if (!signal) {
      try {
        return await entry.promise;
      } finally {
        entry.waiters--;
      }
    }
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      entry.waiters--;
      // Detach immediately so subsequent callers start a fresh exchange even
      // under overlapping traffic, while keeping the in-flight request alive
      // until its last concurrent waiter settles or aborts.
      if (this.#pending === entry) this.#pending = undefined;
      if (entry.waiters === 0) entry.controller.abort(signal.reason);
    };
    return await new Promise<string>((resolve, reject) => {
      const onAbort = () => {
        release();
        reject(signal.reason);
      };
      signal.addEventListener("abort", onAbort, { once: true });
      entry.promise.then(
        (token) => {
          signal.removeEventListener("abort", onAbort);
          if (!released) {
            released = true;
            entry.waiters--;
            resolve(token);
          }
        },
        (error) => {
          signal.removeEventListener("abort", onAbort);
          if (!released) {
            released = true;
            entry.waiters--;
            reject(error);
          }
        }
      );
    });
  }

  async #exchange(
    {
      client_email,
      private_key,
      token_uri = "https://oauth2.googleapis.com/token",
    }: BigQueryServiceAccount,
    signal: AbortSignal
  ) {
    this.#key ??= await importRsaPrivateKey(private_key, "BigQuery");
    signal.throwIfAborted();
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
    signal.throwIfAborted();
    const response = await this.#send(token_uri, {
      method: "POST",
      redirect: "manual",
      signal,
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        assertion,
      }).toString(),
    });
    if (signal.aborted) {
      cancelResponseBody(response, signal.reason);
      throw signal.reason;
    }
    if (!response.ok) {
      const error = configuration(
        `BigQuery OAuth exchange failed (HTTP ${response.status}).`
      );
      cancelResponseBody(response, error);
      throw error;
    }
    const data: unknown = await response.json().catch(() => undefined);
    signal.throwIfAborted();
    if (
      !(isRecord(data) && nonEmpty(data.access_token)) ||
      typeof data.expires_in !== "number" ||
      !Number.isFinite(data.expires_in) ||
      data.expires_in <= 0
    )
      throw configuration(
        `BigQuery OAuth exchange failed (HTTP ${response.status}).`
      );
    const renewAt = (iat + data.expires_in - 60) * 1000;
    if (
      !this.#cached ||
      this.#cached.renewAt <= Date.now() ||
      renewAt > this.#cached.renewAt
    )
      this.#cached = { token: data.access_token, renewAt };
    return data.access_token;
  }
}
