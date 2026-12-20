import { BigQueryAuthenticator } from "@drivers/bigquery/auth";
import { parseRsaPrivateKeyPem, RSA } from "@drivers/shared/webcrypto-jwt";
import { ClientInitializationError } from "@errors";
import { expect, it, vi } from "vitest";

it("signs a read-only service assertion and deduplicates refresh per instance, including retries", async () => {
  const pair = await crypto.subtle.generateKey(
    { ...RSA, modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) },
    true,
    ["sign", "verify"]
  );
  const pem = Buffer.from(
    await crypto.subtle.exportKey("pkcs8", pair.privateKey)
  ).toString("base64");
  const credentials = {
    client_email: "account@example.com",
    private_key: `-----BEGIN PRIVATE KEY-----\\n${pem}\\n-----END PRIVATE KEY-----`,
    token_uri: "https://oauth.example/token",
  };
  let calls = 0;
  const exchange = async (url: string, init: RequestInit) => {
    calls++;
    expect(url).toBe(credentials.token_uri);
    expect(init.method).toBe("POST");
    const body = new URLSearchParams(String(init.body));
    expect(body.get("grant_type")).toBe(
      "urn:ietf:params:oauth:grant-type:jwt-bearer"
    );
    const [header, payload, signature] = body.get("assertion")!.split(".");
    expect(JSON.parse(Buffer.from(header!, "base64url").toString())).toEqual({
      alg: "RS256",
      typ: "JWT",
    });
    const claims = JSON.parse(Buffer.from(payload!, "base64url").toString());
    expect(claims).toEqual({
      iss: credentials.client_email,
      scope: "https://www.googleapis.com/auth/bigquery.readonly",
      aud: credentials.token_uri,
      iat: expect.any(Number),
      exp: claims.iat + 3600,
    });
    expect(
      await crypto.subtle.verify(
        RSA,
        pair.publicKey,
        Buffer.from(signature!, "base64url"),
        new TextEncoder().encode(`${header}.${payload}`)
      )
    ).toBe(true);
    if (calls === 1)
      return Response.json({ error: "unavailable" }, { status: 503 });
    return Response.json({ access_token: `token-${calls}`, expires_in: 3600 });
  };
  const auth = new BigQueryAuthenticator(undefined, credentials, exchange);
  await expect(
    Promise.all([auth.authorization(), auth.authorization()])
  ).rejects.toThrow(ClientInitializationError);
  expect(calls).toBe(1);
  expect(
    await Promise.all([auth.authorization(), auth.authorization()])
  ).toEqual(["token-2", "token-2"]);
  expect(await auth.authorization()).toBe("token-2");
  expect(
    await new BigQueryAuthenticator(
      undefined,
      credentials,
      exchange
    ).authorization()
  ).toBe("token-3");
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now + 3_540_000);
  try {
    expect(await auth.authorization()).toBe("token-4");
  } finally {
    clock.mockRestore();
  }
  for (const response of [
    { access_token: "", expires_in: 10 },
    { access_token: "t", expires_in: 0 },
    { access_token: "t", expires_in: "60" },
  ]) {
    await expect(
      new BigQueryAuthenticator(
        undefined,
        { ...credentials, private_key: pair.privateKey },
        async () => Response.json(response)
      ).authorization()
    ).rejects.toThrow(ClientInitializationError);
  }
});
it("refuses encrypted PEM, insecure token exchange and empty provider tokens", async () => {
  expect(() =>
    parseRsaPrivateKeyPem(
      "-----BEGIN ENCRYPTED PRIVATE KEY-----QUJD-----END ENCRYPTED PRIVATE KEY-----",
      "BigQuery"
    )
  ).toThrow("pass the CryptoKey.");
  expect(
    () =>
      new BigQueryAuthenticator(
        undefined,
        {
          client_email: "a",
          private_key: "x",
          token_uri: "http://example.test",
        },
        fetch
      )
  ).toThrow(ClientInitializationError);
  await expect(
    new BigQueryAuthenticator(() => " ", undefined, fetch).authorization()
  ).rejects.toThrow(ClientInitializationError);
});

it("recovers after a stalled OAuth refresh without aborting concurrent waiters or caching stale late tokens", async () => {
  const pair = await crypto.subtle.generateKey(
    { ...RSA, modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) },
    true,
    ["sign", "verify"]
  );
  const credentials = {
    client_email: "account@example.com",
    private_key: pair.privateKey,
    token_uri: "https://oauth.example/token",
  };
  let calls = 0;
  let firstAborted = false;
  let sendStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    sendStarted = resolve;
  });
  let resolveIgnored!: (response: Response) => void;
  const auth = new BigQueryAuthenticator(
    undefined,
    credentials,
    (_url, init) => {
      calls++;
      if (calls === 1) {
        init.signal?.addEventListener(
          "abort",
          () => {
            firstAborted = true;
          },
          { once: true }
        );
        sendStarted();
        return new Promise<Response>((resolve) => {
          resolveIgnored = resolve;
        });
      }
      return Promise.resolve(
        Response.json({ access_token: `fresh-${calls}`, expires_in: 3600 })
      );
    }
  );

  // Two concurrent callers share one exchange; aborting the first detaches #pending
  // immediately so a third caller starts a fresh exchange without an idle gap, while
  // keeping the first exchange alive until its last remaining waiter aborts.
  const first = new AbortController();
  const second = new AbortController();
  const p1 = auth.authorization(first.signal);
  const p2 = auth.authorization(second.signal);
  await started;
  first.abort(new Error("caller-1-timeout"));
  await expect(p1).rejects.toThrow("caller-1-timeout");
  expect(firstAborted).toBe(false);
  expect(calls).toBe(1);

  // Overlapping caller arrives while caller-2 is still waiting on the stalled exchange.
  expect(await auth.authorization()).toBe("fresh-2");
  expect(calls).toBe(2);
  expect(firstAborted).toBe(false);

  // Once the last waiter on the stalled exchange aborts, its AbortController fires.
  second.abort(new Error("caller-2-timeout"));
  await expect(p2).rejects.toThrow("caller-2-timeout");
  expect(firstAborted).toBe(true);

  // Even if the stalled first fetch ignores its abort signal and resolves late,
  // it must not overwrite the newer cached token.
  resolveIgnored(Response.json({ access_token: "stale-1", expires_in: 3600 }));
  await Promise.resolve();
  await Promise.resolve();
  expect(await auth.authorization()).toBe("fresh-2");
});
