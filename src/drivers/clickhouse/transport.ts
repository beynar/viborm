import {
  ClientInitializationError,
  ConnectionError,
  FeatureNotSupportedError,
  QueryError,
  type QueryErrorCode,
  type VibORMError,
  VibORMErrorCode,
} from "@errors";
import { isRecord } from "@validation/value-guards";
import {
  rejectRedirectResponse,
  runWithDeadline,
} from "../shared/http-response";
import type { ClickHouseDriverOptions } from "./index";
import { malformed, parameterText, rowDecoder } from "./values";

function clickHouseFailure(
  status: number,
  providerCode: string | undefined,
  detail: string
): VibORMError {
  const options = {
    meta: { driver: "clickhouse", providerCode, status },
    cause: new Error(detail),
  };
  const query = (message: string, code: QueryErrorCode) =>
    new QueryError(`ClickHouse ${message}`, { ...options, code });
  switch (providerCode) {
    case "192":
    case "193":
    case "194":
    case "497":
    case "516":
      return new ClientInitializationError("ClickHouse access denied", options);
    case "16":
    case "47":
    case "60":
    case "81":
      return query("object not found", VibORMErrorCode.QUERY_SCHEMA_MISMATCH);
    case "62":
      return query("syntax error", VibORMErrorCode.QUERY_SYNTAX);
    case "159":
    case "209":
      return query("query timed out", VibORMErrorCode.QUERY_TIMEOUT);
    case "201":
    case "202":
    case "241":
    case "395":
    case "396":
      return query(
        "resource limit exceeded",
        VibORMErrorCode.QUERY_OUT_OF_RANGE
      );
    case "164":
      return new FeatureNotSupportedError(
        "clickhouse",
        "readonly",
        "ClickHouse refused a write or a setting change in readonly mode."
      );
    default:
      if (status === 401 || status === 403)
        return new ClientInitializationError(
          "ClickHouse access denied",
          options
        );
      if (status >= 500 || status === 429)
        return new ConnectionError("ClickHouse service unavailable", options);
      return new QueryError("ClickHouse query failed", options);
  }
}

const exception = /Code:\s*(\d+)\.\s*DB::Exception/;
async function answer<T>(response: Response) {
  rejectRedirectResponse(response, "ClickHouse");
  const body = await response.text().catch((cause: Error) => {
    throw new ConnectionError("ClickHouse response interrupted", { cause });
  });
  const code = response.headers.get("X-ClickHouse-Exception-Code");
  const failure = (detail: string) =>
    clickHouseFailure(
      response.status,
      code ?? exception.exec(detail)?.[1],
      detail
    );
  if (!response.ok || code) throw failure(body);
  let result: unknown;
  try {
    result = JSON.parse(body);
  } catch {
    if (exception.test(body)) throw failure(body);
    return malformed("truncated JSONCompact");
  }
  if (isRecord(result) && typeof result.exception === "string")
    throw failure(result.exception);
  if (!(isRecord(result) && Array.isArray(result.data)))
    return malformed("data");
  return result.data.map(rowDecoder<T>(result.meta));
}

const allowed = new Set([
  "max_result_rows",
  "max_result_bytes",
  "max_memory_usage",
]);
const digits = /^\d+$/;
const controls = /[\r\n\0]/;
export class ClickHouseTransport {
  readonly #url: string;
  readonly #headers: Record<string, string>;
  readonly #send: NonNullable<ClickHouseDriverOptions["fetch"]>;
  readonly #timeout: number | false;
  constructor(
    {
      url,
      username,
      password,
      timeout = 30_000,
      settings,
      fetch: send = globalThis.fetch,
    }: ClickHouseDriverOptions,
    database: string
  ) {
    if (
      typeof url !== "string" ||
      !URL.canParse(url) ||
      url.includes("?") ||
      url.includes("#")
    )
      throw new ClientInitializationError(
        "ClickHouse requires a plain HTTP(S) URL."
      );
    const endpoint = new URL(url);
    if (
      (endpoint.protocol !== "http:" && endpoint.protocol !== "https:") ||
      endpoint.username ||
      endpoint.password
    )
      throw new ClientInitializationError(
        "ClickHouse requires HTTP(S) without embedded credentials."
      );
    if (
      timeout !== false &&
      (!Number.isSafeInteger(timeout) ||
        timeout <= 0 ||
        timeout > 2_147_483_647)
    )
      throw new ClientInitializationError(
        "ClickHouse timeout must be 1–2147483647 milliseconds or false."
      );
    if (typeof send !== "function")
      throw new ClientInitializationError("ClickHouse requires fetch.");
    this.#send = send;
    this.#timeout = timeout;
    for (const value of [database, username, password])
      if (
        value !== undefined &&
        (typeof value !== "string" ||
          controls.test(value) ||
          value.trim() !== value)
      )
        throw new ClientInitializationError("Invalid ClickHouse header value.");
    if (!database || username === "")
      throw new ClientInitializationError(
        "ClickHouse requires nonempty database and user names."
      );
    this.#headers = { "X-ClickHouse-Database": database };
    if (username !== undefined) this.#headers["X-ClickHouse-User"] = username;
    if (password !== undefined) this.#headers["X-ClickHouse-Key"] = password;
    const params = endpoint.searchParams;
    params.set("default_format", "JSONCompact");
    params.set("session_timezone", "UTC");
    params.set("date_time_output_format", "iso");
    params.set("output_format_json_quote_64bit_integers", "1");
    params.set("output_format_json_quote_decimals", "1");
    params.set("output_format_json_quote_denormals", "1");
    if (timeout !== false)
      params.set("max_execution_time", String(Math.ceil(timeout / 1000)));
    if (settings !== undefined) {
      if (!isRecord(settings))
        throw new ClientInitializationError("Invalid ClickHouse settings.");
      for (const [key, value] of Object.entries(settings)) {
        if (
          !allowed.has(key) ||
          (value !== undefined &&
            !(typeof value === "string" && digits.test(value)) &&
            !(
              typeof value === "number" &&
              Number.isSafeInteger(value) &&
              value >= 0
            ))
        )
          throw new ClientInitializationError(
            `Invalid ClickHouse setting: ${key}`
          );
        if (value !== undefined) params.set(key, String(value));
      }
    }
    params.set("readonly", "1");
    this.#url = endpoint.href;
  }

  async run<T>(
    statement: string,
    params: unknown[],
    signal?: AbortSignal,
    exactFloatBits = false
  ): Promise<T[]> {
    signal?.throwIfAborted();
    const body = new FormData();
    body.set("query", statement);
    for (const [i, value] of params.entries())
      body.set(`param_p${i}`, parameterText(value, exactFloatBits));
    const send = this.#send;
    return runWithDeadline(
      {
        timeoutMs: this.#timeout,
        signal,
        onTimeout: () =>
          new QueryError("ClickHouse deadline exceeded", {
            code: VibORMErrorCode.QUERY_TIMEOUT,
          }),
      },
      async (deadline) => {
        let response: Response;
        try {
          response = await send(this.#url, {
            method: "POST",
            headers: { ...this.#headers },
            redirect: "manual",
            body,
            signal: deadline.signal,
          });
        } catch (cause) {
          throw new ConnectionError("ClickHouse request failed", {
            cause: cause instanceof Error ? cause : undefined,
          });
        }
        return answer<T>(response);
      }
    );
  }
}
