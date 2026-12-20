import { BigQueryDriver } from "@drivers/bigquery";
import { BigQueryAuthenticator, type Send } from "@drivers/bigquery/auth";
import { BigQueryTransport } from "@drivers/bigquery/transport";
import { readSuppressedFailures } from "@drivers/shared/suppressed-failure";
import {
  ClientInitializationError,
  ConnectionError,
  VibORMErrorCode,
} from "@errors";
import { expect, it, vi } from "vitest";

const options = {
  projectId: "my-project",
  dataset: "sales",
  location: "EU",
  token: "t",
};
function transport(send: Send, timeout: number | false = false) {
  return new BigQueryTransport({
    ...options,
    endpoint: "https://example.test",
    authenticator: new BigQueryAuthenticator(options.token, undefined, send),
    fetch: send,
    timeout,
    maximumBytesBilled: "0",
    useQueryCache: false,
  });
}
const job = { jobId: "job/1", location: "europe-west1" };
const pending = { jobComplete: false, jobReference: job };
const complete = {
  jobComplete: true,
  schema: { fields: [{ name: "id", type: "INT64" }] },
  rows: [{ f: [{ v: "1" }] }],
};

it("polls and pages the same regional job and reuses the initial schema", async () => {
  const answers = [
    { jobReference: job },
    { jobComplete: false },
    { ...complete, pageToken: "a+b/=" },
    { jobComplete: true, rows: [{ f: [{ v: "2" }] }] },
  ];
  const calls: { url: string; init: RequestInit }[] = [];
  const client = transport(async (url, init) => {
    calls.push({ url, init });
    return Response.json(answers.shift());
  }, 10_000);
  expect(await client.run("SELECT @p0", [1])).toEqual([{ id: 1n }, { id: 2n }]);
  expect(calls[0]!.url).toBe(
    "https://example.test/bigquery/v2/projects/my-project/queries"
  );
  const body = JSON.parse(String(calls[0]!.init.body));
  expect(body).toMatchObject({
    useLegacySql: false,
    location: "EU",
    defaultDataset: { projectId: "my-project", datasetId: "sales" },
    maximumBytesBilled: "0",
    useQueryCache: false,
    parameterMode: "NAMED",
    formatOptions: { useInt64Timestamp: true },
    queryParameters: [
      {
        name: "p0",
        parameterType: { type: "INT64" },
        parameterValue: { value: "1" },
      },
    ],
  });
  expect(body.timeoutMs).toBeLessThanOrEqual(10_000);
  expect(body.jobTimeoutMs).toBe(String(body.timeoutMs));
  expect(calls).toHaveLength(4);
  for (const { url, init } of calls.slice(1)) {
    const parsed = new URL(url);
    expect(init.method).toBe("GET");
    expect(parsed.pathname).toBe(
      "/bigquery/v2/projects/my-project/queries/job%2F1"
    );
    expect(parsed.searchParams.get("location")).toBe("europe-west1");
    expect(parsed.searchParams.get("formatOptions.useInt64Timestamp")).toBe(
      "true"
    );
  }
  expect(new URL(calls[3]!.url).searchParams.get("pageToken")).toBe("a+b/=");
});
it("cancels a stalled page on timeout without waiting on cancellation", async () => {
  vi.useFakeTimers();
  try {
    const urls: string[] = [];
    const client = transport(async (url) => {
      urls.push(url);
      if (url.endsWith("/queries"))
        return Response.json({
          ...complete,
          jobReference: { jobId: "abc" },
          pageToken: "next",
        });
      if (url.includes("cancel")) throw new Error("cancel failed");
      return new Promise<Response>(() => {
        /* simulate stalled I/O */
      });
    }, 30);
    const result = client.run("SELECT 1", []).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(31);
    expect(await result).toMatchObject({ code: VibORMErrorCode.QUERY_TIMEOUT });
    expect(urls.at(-1)).toBe(
      "https://example.test/bigquery/v2/projects/my-project/jobs/abc/cancel?location=EU"
    );
  } finally {
    vi.useRealTimers();
  }
});
it.each([
  "timeout",
  "abort",
])("handles a late fetch rejection after %s", async (mode) => {
  const unhandled: unknown[] = [];
  const record = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", record);
  vi.useFakeTimers();
  try {
    const caller = new AbortController();
    const reason = new Error("cancelled by caller");
    const failed = vi.fn();
    const client = transport(
      (_, { signal }) =>
        new Promise<Response>((_, reject) => {
          signal!.addEventListener("abort", () => {
            setTimeout(() => {
              failed();
              reject(new Error("fetch aborted"));
            }, 1);
          });
        }),
      30
    );
    const result = client
      .run("SELECT 1", [], caller.signal)
      .catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(0);
    if (mode === "abort") caller.abort(reason);
    else await vi.advanceTimersByTimeAsync(30);
    if (mode === "abort") expect(await result).toBe(reason);
    else
      expect(await result).toMatchObject({
        code: VibORMErrorCode.QUERY_TIMEOUT,
      });
    await vi.advanceTimersByTimeAsync(1);
    expect(failed).toHaveBeenCalledOnce();
    vi.useRealTimers();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(unhandled).toEqual([]);
  } finally {
    vi.useRealTimers();
    process.off("unhandledRejection", record);
  }
});
it("preserves the caller's abort reason and the job location", async () => {
  const abort = new AbortController();
  const reason = new Error("stopped");
  const calls: string[] = [];
  const client = transport(async (url) => {
    calls.push(url);
    if (url.endsWith("/queries")) return Response.json(pending);
    abort.abort(reason);
    throw new Error("fetch failed");
  });
  await expect(client.run("x", [], abort.signal)).rejects.toBe(reason);
  expect(calls.at(-1)).toContain("/jobs/job%2F1/cancel?location=europe-west1");
  await expect(client.run("x", [], abort.signal)).rejects.toBe(reason);
  expect(calls).toHaveLength(3);
});
it("retains completed rows with advisory errors on submission and polling", async () => {
  const errors = [{ reason: "warning", message: "advisory" }];
  for (const answers of [
    [{ ...complete, errors }],
    [
      { ...pending, errors },
      { ...complete, errors },
    ],
  ]) {
    const client = transport(async () => Response.json(answers.shift()));
    expect(await client.run("x", [])).toEqual([{ id: 1n }]);
  }
});

it("uses the remaining server deadline without attempting jobs.cancel for read-only credentials", async () => {
  const authenticator = new BigQueryAuthenticator(
    undefined,
    { client_email: "reader@example.com", private_key: "test" },
    fetch
  );
  vi.useFakeTimers();
  try {
    vi.spyOn(authenticator, "authorization")
      .mockImplementationOnce(async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        return "readonly";
      })
      .mockResolvedValue("readonly");
    const calls: string[] = [];
    const client = new BigQueryTransport({
      ...options,
      endpoint: "https://example.test",
      authenticator,
      timeout: 30,
      fetch: async (url, init) => {
        calls.push(url);
        if (url.endsWith("/queries")) {
          expect(JSON.parse(String(init.body))).toMatchObject({
            timeoutMs: 25,
            jobTimeoutMs: "25",
          });
          return Response.json(pending);
        }
        return new Promise<Response>(() => {
          /* stalled poll */
        });
      },
    });
    const result = client.run("x", []).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(31);
    expect(await result).toMatchObject({ code: VibORMErrorCode.QUERY_TIMEOUT });
    expect(calls).toHaveLength(2);
    expect(calls[1]).toContain("/queries/job%2F1?");
  } finally {
    vi.useRealTimers();
  }
});
it("maps REST reasons, including errors returned with HTTP success", async () => {
  const codes = VibORMErrorCode;
  for (const [reason, code] of Object.entries({
    notFound: codes.QUERY_SCHEMA_MISMATCH,
    duplicate: codes.UNIQUE_CONSTRAINT,
    invalidQuery: codes.QUERY_SYNTAX,
    billingTierLimitExceeded: codes.QUERY_OUT_OF_RANGE,
    bytesBilledLimitExceeded: codes.QUERY_OUT_OF_RANGE,
    rateLimitExceeded: codes.CONNECTION_CAPACITY,
    backendError: codes.CONNECTION_FAILED,
    timeout: codes.QUERY_TIMEOUT,
    unknown: codes.QUERY_FAILED,
  })) {
    const errors = [{ reason, message: "test" }];
    for (const response of [
      Response.json({ error: { message: "test", errors } }, { status: 400 }),
      Response.json({ errors }),
      Response.json({ ...complete, error: { message: "test", errors } }),
      Response.json({ ...complete, status: { errorResult: errors[0] } }),
    ])
      await expect(
        transport(async () => response).run("x", [])
      ).rejects.toMatchObject({ code, meta: { driver: "bigquery" } });
  }
  await expect(
    transport(async () =>
      Response.json({ errors: [{ reason: "accessDenied" }] })
    ).run("x", [])
  ).rejects.toThrow(ClientInitializationError);
  await expect(
    transport(async () => new Response("bad", { status: 502 })).run("x", [])
  ).rejects.toMatchObject({ code: codes.CONNECTION_FAILED });
  let canceled = false;
  await expect(
    transport(async (_url, init) => {
      expect(init.redirect).toBe("manual");
      return new Response(
        new ReadableStream({
          cancel() {
            canceled = true;
          },
        }),
        { status: 302, headers: { Location: "https://other.invalid" } }
      );
    }).run("x", [])
  ).rejects.toMatchObject({ code: codes.CONNECTION_FAILED });
  expect(canceled).toBe(true);
  const clonedRedirect = new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array([1]));
        controller.close();
      },
    }),
    { status: 302, headers: { Location: "https://other.invalid" } }
  );
  const unreadClone = clonedRedirect.clone();
  await expect(
    transport(async () => clonedRedirect).run("x", [])
  ).rejects.toThrow(ConnectionError);
  expect(unreadClone.bodyUsed).toBe(false);
  await unreadClone.body?.cancel();
  const cancelFailure = new Error("cancel failed");
  const rejected = await transport(
    async () =>
      new Response(
        new ReadableStream({
          cancel() {
            return Promise.reject(cancelFailure);
          },
        }),
        { status: 302, headers: { Location: "https://other.invalid" } }
      )
  )
    .run("x", [])
    .catch((error) => error);
  await Promise.resolve();
  expect(rejected).toBeInstanceOf(ConnectionError);
  expect(readSuppressedFailures(rejected)).toEqual([cancelFailure]);
});
it("recovers on subsequent queries after a stalled OAuth exchange times out", async () => {
  const pair = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      hash: "SHA-256",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
    },
    true,
    ["sign", "verify"]
  );
  let oauthCalls = 0;
  let queryCalls = 0;
  const send: Send = async (url, init) => {
    if (url === "https://oauth.example/token") {
      oauthCalls++;
      if (oauthCalls === 1)
        return new Promise<Response>(() => {
          /* stall first OAuth exchange */
        });
      return Response.json({
        access_token: "recovered-token",
        expires_in: 3600,
      });
    }
    queryCalls++;
    expect(new Headers(init.headers).get("Authorization")).toBe(
      "Bearer recovered-token"
    );
    return Response.json({ ...complete, totalRows: "1" });
  };
  const authenticator = new BigQueryAuthenticator(
    undefined,
    {
      client_email: "reader@example.com",
      private_key: pair.privateKey,
      token_uri: "https://oauth.example/token",
    },
    send
  );
  const client = new BigQueryTransport({
    ...options,
    endpoint: "https://example.test",
    authenticator,
    fetch: send,
    timeout: 60,
  });
  // Fire overlapping requests every 25ms (no idle gap longer than the 60ms timeout).
  const launched: Promise<unknown>[] = [];
  for (let i = 0; i < 6; i++) {
    launched.push(client.run("SELECT 1", []).catch((error: unknown) => error));
    if (i < 5) await new Promise((resolve) => setTimeout(resolve, 25));
  }
  const outcomes = await Promise.all(launched);
  expect(outcomes[0]).toMatchObject({ code: VibORMErrorCode.QUERY_TIMEOUT });
  expect(outcomes.at(-1)).toEqual([{ id: 1n }]);
  expect(oauthCalls).toBeGreaterThanOrEqual(2);
  expect(queryCalls).toBeGreaterThanOrEqual(2);
});

it("rejects malformed or incomplete responses", async () => {
  for (const data of [
    {},
    null,
    { jobComplete: false },
    { jobComplete: true, rows: [{ f: [] }] },
    { ...complete, rows: {} },
    { ...complete, schema: null },
    { ...complete, pageToken: "p" },
    { ...complete, jobReference: job, pageToken: "loop" },
    { ...complete, totalRows: "2" },
    { ...complete, totalRows: "0" },
    { ...complete, totalRows: "-1" },
    { ...complete, totalRows: "bad" },
    { ...complete, totalRows: 1 },
    { jobComplete: true, totalRows: "1", schema: complete.schema },
  ]) {
    await expect(
      transport(async () => Response.json(data)).run("x", [])
    ).rejects.toMatchObject({ code: VibORMErrorCode.QUERY_RESULT_INVALID });
  }
  // Multi-page totalRows disagreement must be rejected.
  const mismatch = [
    { ...complete, jobReference: job, totalRows: "2", pageToken: "p1" },
    { jobComplete: true, totalRows: "3", rows: [{ f: [{ v: "2" }] }] },
  ];
  await expect(
    transport(async () => Response.json(mismatch.shift())).run("x", [])
  ).rejects.toMatchObject({ code: VibORMErrorCode.QUERY_RESULT_INVALID });
  // Consistent multi-page totalRows and zero-row completed responses succeed.
  const validPages = [
    { ...complete, jobReference: job, totalRows: "2", pageToken: "p1" },
    { jobComplete: true, totalRows: "2", rows: [{ f: [{ v: "2" }] }] },
  ];
  expect(
    await transport(async () => Response.json(validPages.shift())).run("x", [])
  ).toEqual([{ id: 1n }, { id: 2n }]);
  expect(
    await transport(async () =>
      Response.json({
        jobComplete: true,
        totalRows: "0",
        schema: complete.schema,
      })
    ).run("x", [])
  ).toEqual([]);
});
it("validates options before sending, preserving exact byte limits", async () => {
  for (const overrides of [
    { projectId: " " },
    { dataset: "" },
    { location: "" },
    { timeout: 0 },
    { timeout: 1.5 },
    { timeout: 2_147_483_648 },
    { endpoint: "http://example.test" },
    { token: undefined },
    { token: "" },
    { credentials: { client_email: "a", private_key: "b" } },
    { unknown: true },
    ...[
      -1,
      -1n,
      1.1,
      Number.MAX_SAFE_INTEGER + 1,
      "",
      "-1",
      "1.0",
      "1e10",
      " 1",
    ].map((maximumBytesBilled) => ({ maximumBytesBilled })),
  ])
    expect(() => new BigQueryDriver({ ...options, ...overrides })).toThrow(
      ClientInitializationError
    );
  for (const maximumBytesBilled of [0, 1234567890123456789n, "0123"]) {
    const driver = new BigQueryDriver({
      ...options,
      maximumBytesBilled,
      timeout: false,
      fetch: async (_, init) => {
        const body = JSON.parse(String(init.body));
        expect(body.maximumBytesBilled).toBe(String(maximumBytesBilled));
        expect(body).not.toHaveProperty("timeoutMs");
        expect(body).not.toHaveProperty("jobTimeoutMs");
        expect(body).not.toHaveProperty("parameterMode");
        return Response.json(complete);
      },
    });
    await driver._executeRaw("SELECT 1");
  }
});

it("does not report a later caller abort after a poll failure settles", async () => {
  let rejectPoll!: (error: Error) => void;
  let calls = 0;
  let cancels = 0;
  const controller = new AbortController();
  const runner = transport((url) => {
    calls++;
    if (url.includes("/cancel")) {
      cancels++;
      return Promise.resolve(new Response(null, { status: 200 }));
    }
    if (calls === 1)
      return Promise.resolve(
        Response.json({
          jobComplete: false,
          jobReference: { jobId: "job-race", location: "US" },
        })
      );
    return new Promise<Response>((_, reject) => {
      rejectPoll = reject;
    });
  });
  const pending = runner.run("SELECT 1", [], controller.signal);
  await new Promise((resolve) => setTimeout(resolve, 10));
  rejectPoll(new Error("network"));
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  controller.abort("stop");
  await expect(pending).rejects.toThrow("network");
  expect(cancels).toBe(0);
});
