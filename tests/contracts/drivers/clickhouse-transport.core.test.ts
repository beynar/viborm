import { ClickHouseDriver, createClient } from "@drivers/clickhouse";
import { ClickHouseTransport } from "@drivers/clickhouse/transport";
import { readSuppressedFailures } from "@drivers/shared/suppressed-failure";
import {
  ClientInitializationError,
  ConnectionError,
  FeatureNotSupportedError,
  VibORMErrorCode,
} from "@errors";
import { s } from "@schema";
import { expect, it } from "vitest";

const url = "https://db.example.org:8443/";
const schema = { item: s.model({ id: s.int().id() }) };
it("sends a single multipart POST without interpolating parameters or credentials", async () => {
  const db = createClient({
    schema,
    url,
    username: "alice",
    password: "secret",
    timeout: 1100,
    settings: { max_result_rows: 100 },
    fetch: async (input, init) => {
      const endpoint = new URL(input);
      expect(input).not.toContain("secret");
      expect(Object.fromEntries(endpoint.searchParams)).toMatchObject({
        max_execution_time: "2",
        max_result_rows: "100",
        session_timezone: "UTC",
        date_time_output_format: "iso",
        output_format_json_quote_64bit_integers: "1",
        output_format_json_quote_decimals: "1",
        output_format_json_quote_denormals: "1",
        readonly: "1",
        default_format: "JSONCompact",
      });
      expect(init).toMatchObject({
        method: "POST",
        redirect: "manual",
        headers: {
          "X-ClickHouse-Database": "default",
          "X-ClickHouse-User": "alice",
          "X-ClickHouse-Key": "secret",
        },
      });
      if (!(init.body instanceof FormData))
        throw new Error("Missing multipart form");
      expect(init.body.get("query")).toBe(
        "SELECT '?' AS a, {p0:String} AS b, {p1:Bool} AS c /* ? */"
      );
      expect(init.body.get("param_p0")).toBe("x".repeat(100_000));
      expect(init.body.get("param_p1")).toBe("true");
      return Response.json({
        meta: [{ name: "b", type: "String" }],
        data: [["x"]],
      });
    },
  });
  expect(
    await db.$queryRaw`SELECT '?' AS a, ${"x".repeat(100_000)} AS b, ${true} AS c /* ? */`
  ).toEqual([{ b: "x" }]);
  for (const x of [null, []])
    await expect(db.$queryRaw`SELECT ${x}`).rejects.toMatchObject({
      code: VibORMErrorCode.INVALID_INPUT,
    });
});
it("rejects unsafe configuration before connecting", () => {
  for (const bad of [
    "ftp://host",
    "bad",
    "https://u:p@db",
    "https://db/?readonly=0",
    "https://db/#frag",
  ])
    expect(() => new ClickHouseDriver({ url: bad })).toThrow(
      ClientInitializationError
    );
  for (const config of [
    { timeout: 0 },
    { database: "" },
    { username: "user\n" },
    { password: "\r" },
    { timeout: 2_147_483_648 },
    { settings: { max_result_rows: -1 } },
    { url, endpoint: "bad" },
  ])
    expect(() => new ClickHouseDriver({ url, ...config })).toThrow(
      ClientInitializationError
    );
  for (const key of [
    "session_timezone",
    "readonly",
    "default_format",
    "date_time_output_format",
    "output_format_json_quote_decimals",
    "output_format_json_quote_denormals",
  ])
    expect(() => new ClickHouseDriver({ url, settings: { [key]: 0 } })).toThrow(
      ClientInitializationError
    );
});
function request(response: Response) {
  return new ClickHouseTransport(
    { url, timeout: false, fetch: async () => response },
    "default"
  ).run("SELECT 1", []);
}
it("rejects late failures, truncated payloads and HTTP errors even when a partial row is available", async () => {
  for (const text of [
    '{"meta":[],"data":[[1]],"exception":"Code: 159. DB::Exception: timeout"}',
    '{"meta":[],"data":[[1], Code: 159. DB::Exception: timeout',
  ])
    await expect(request(new Response(text))).rejects.toMatchObject({
      code: VibORMErrorCode.QUERY_TIMEOUT,
    });
  for (const body of ["{", "{}", "[]", '{"meta":[],"data":[]}'])
    await expect(request(new Response(body))).rejects.toMatchObject({
      code: VibORMErrorCode.QUERY_RESULT_INVALID,
    });
  for (const [providerCode, code] of [
    ["60", VibORMErrorCode.QUERY_SCHEMA_MISMATCH],
    ["62", VibORMErrorCode.QUERY_SYNTAX],
    ["241", VibORMErrorCode.QUERY_OUT_OF_RANGE],
  ])
    await expect(
      request(
        new Response("Failure", {
          status: 500,
          headers: { "X-ClickHouse-Exception-Code": String(providerCode) },
        })
      )
    ).rejects.toMatchObject({ code });
  await expect(
    request(new Response("Code: 164. DB::Exception: readonly", { status: 500 }))
  ).rejects.toThrow(FeatureNotSupportedError);
  await expect(request(new Response("", { status: 403 }))).rejects.toThrow(
    ClientInitializationError
  );
  let canceled = false;
  const streamingRedirect = new Response(
    new ReadableStream({
      cancel() {
        canceled = true;
      },
    }),
    { status: 302, headers: { Location: "https://evil.invalid" } }
  );
  await expect(request(streamingRedirect)).rejects.toThrow(ConnectionError);
  expect(canceled).toBe(true);
  const clonedSource = new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array([1]));
        controller.close();
      },
    }),
    { status: 302, headers: { Location: "https://evil.invalid" } }
  );
  const unreadClone = clonedSource.clone();
  await expect(request(clonedSource)).rejects.toThrow(ConnectionError);
  expect(unreadClone.bodyUsed).toBe(false);
  await unreadClone.body?.cancel();
  const cancelFailure = new Error("cancel failed");
  const failingRedirect = new Response(
    new ReadableStream({
      cancel() {
        return Promise.reject(cancelFailure);
      },
    }),
    { status: 302, headers: { Location: "https://evil.invalid" } }
  );
  const rejected = await request(failingRedirect).catch((error) => error);
  await Promise.resolve();
  expect(rejected).toBeInstanceOf(ConnectionError);
  expect(readSuppressedFailures(rejected)).toEqual([cancelFailure]);
  await expect(request(new Response("", { status: 503 }))).rejects.toThrow(
    ConnectionError
  );
});
it("covers fetch and body delays and ignores late rejections", async () => {
  const transport = new ClickHouseTransport(
    {
      url,
      timeout: 10,
      fetch: () =>
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error("late")), 25)
        ),
    },
    "default"
  );
  await expect(transport.run("SELECT 1", [])).rejects.toMatchObject({
    code: VibORMErrorCode.QUERY_TIMEOUT,
  });
  const controller = new AbortController();
  const pending = transport.run("SELECT 1", [], controller.signal);
  controller.abort(new Error("aborted"));
  await expect(pending).rejects.toThrow("aborted");
  await expect(
    transport.run("SELECT 1", [], controller.signal)
  ).rejects.toThrow("aborted");
  await new Promise((resolve) => setTimeout(resolve, 35));
  const fastAbort = new ClickHouseTransport(
    {
      url,
      timeout: 10,
      fetch: (_input, init) =>
        new Promise((_, reject) => {
          init.signal?.addEventListener(
            "abort",
            () => reject(new DOMException("Aborted", "AbortError")),
            { once: true }
          );
        }),
    },
    "default"
  );
  await expect(fastAbort.run("SELECT 1", [])).rejects.toMatchObject({
    code: VibORMErrorCode.QUERY_TIMEOUT,
  });
  const caller = new AbortController();
  const cancelled = fastAbort.run("SELECT 1", [], caller.signal);
  caller.abort(new Error("caller-stop"));
  await expect(cancelled).rejects.toThrow("caller-stop");
});
