import {
  ClientInitializationError,
  ConnectionError,
  QueryError,
  VibORMErrorCode,
} from "@errors";
import { isRecord } from "@validation/value-guards";
import { clickHouseFailure } from "../error-mapping";
import { withSuppressedFailure } from "../shared/suppressed-failure";
import type { ClickHouseDriverOptions } from "./index";
import { malformed, parameter, rowDecoder } from "./values";

const exception = /Code:\s*(\d+)\.\s*DB::Exception/;
async function answer<T>(response: Response) {
  if (
    response.type === "opaqueredirect" ||
    (response.status >= 300 && response.status < 400)
  ) {
    const error = new ConnectionError("ClickHouse unexpected redirect.", {
      meta: { driver: "clickhouse", status: response.status },
    });
    try {
      // Start canceling without awaiting so an unread cloned redirect branch
      // cannot stall rejection or turn the redirect error into a timeout.
      response.body?.cancel().catch((cancelError) => {
        withSuppressedFailure(error, cancelError);
      });
    } catch (cancelError) {
      withSuppressedFailure(error, cancelError);
    }
    throw error;
  }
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
    signal?: AbortSignal
  ): Promise<T[]> {
    signal?.throwIfAborted();
    const body = new FormData();
    body.set("query", statement);
    for (const [i, value] of params.entries())
      body.set(`param_p${i}`, parameter(value).text);
    const controller = new AbortController();
    const cancel = () => controller.abort(signal?.reason);
    signal?.addEventListener("abort", cancel, { once: true });
    const timer =
      this.#timeout === false
        ? undefined
        : setTimeout(
            () =>
              controller.abort(
                new QueryError("ClickHouse deadline exceeded", {
                  code: VibORMErrorCode.QUERY_TIMEOUT,
                })
              ),
            this.#timeout
          );
    const aborted = new Promise<never>((_, reject) =>
      controller.signal.addEventListener(
        "abort",
        () => reject(controller.signal.reason),
        { once: true }
      )
    );
    aborted.catch(() => undefined);
    try {
      const send = this.#send;
      const request = send(this.#url, {
        method: "POST",
        headers: { ...this.#headers },
        redirect: "manual",
        body,
        signal: controller.signal,
      }).then(answer<T>, (cause: Error) => {
        throw new ConnectionError("ClickHouse request failed", { cause });
      });
      request.catch(() => undefined);
      return await Promise.race([request, aborted]);
    } catch (error) {
      throw controller.signal.aborted ? controller.signal.reason : error;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
    }
  }
}
