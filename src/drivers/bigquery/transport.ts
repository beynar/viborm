import { ConnectionError, QueryError, VibORMErrorCode } from "@errors";
import { isRecord } from "@validation/value-guards";
import { bigQueryFailure } from "../error-mapping";
import {
  cancelResponseBody,
  isRedirectResponse,
} from "../shared/http-response";
import { type BigQueryAuthenticator, nonEmpty, type Send } from "./auth";
import { encodeParameters, malformed, rowDecoder } from "./values";

interface Options {
  readonly projectId: string;
  readonly dataset: string;
  readonly location?: string;
  readonly maximumBytesBilled?: string;
  readonly useQueryCache?: boolean;
  readonly timeout: number | false;
  readonly endpoint: string;
  readonly fetch: Send;
  readonly authenticator: BigQueryAuthenticator;
}

const TOTAL_ROWS = /^\d+$/;

async function answer(response: Response) {
  if (isRedirectResponse(response)) {
    const error = new ConnectionError("BigQuery unexpected redirect.", {
      meta: { driver: "bigquery", status: response.status },
    });
    cancelResponseBody(response, error);
    throw error;
  }
  const data: unknown = await response.json().catch(() => undefined);
  const failure =
    isRecord(data) && isRecord(data.status) && isRecord(data.status.errorResult)
      ? data.status.errorResult
      : undefined;
  const envelope =
    failure ?? (isRecord(data) && isRecord(data.error) ? data.error : data);
  const errors = isRecord(envelope) ? envelope.errors : undefined;
  if (
    !response.ok ||
    envelope !== data ||
    // A standalone error list has no query result. On a valid response
    // errors[] may instead report non-fatal warnings, even while polling.
    (Array.isArray(errors) &&
      errors.length &&
      isRecord(data) &&
      data.jobComplete === undefined &&
      !data.jobReference)
  ) {
    const first: unknown =
      failure ?? (Array.isArray(errors) ? errors[0] : envelope);
    const message =
      isRecord(envelope) && nonEmpty(envelope.message)
        ? envelope.message
        : isRecord(first) && nonEmpty(first.message)
          ? first.message
          : response.statusText;
    throw bigQueryFailure(
      response.status,
      isRecord(first) && nonEmpty(first.reason) ? first.reason : undefined,
      message
    );
  }
  if (
    !isRecord(data) ||
    (typeof data.jobComplete !== "boolean" &&
      !(
        data.jobComplete === undefined &&
        isRecord(data.jobReference) &&
        nonEmpty(data.jobReference.jobId)
      )) ||
    (errors !== undefined && !Array.isArray(errors))
  )
    malformed("job response");
  return data;
}

/** One deadline covers authentication, submission, polling and every page. */
export class BigQueryTransport {
  readonly #options: Options;
  readonly #base: string;
  constructor(options: Options) {
    this.#options = options;
    this.#base = `${options.endpoint}/bigquery/v2/projects/${encodeURIComponent(options.projectId)}`;
  }

  async run<T>(
    query: string,
    params: readonly unknown[],
    signal?: AbortSignal,
    model?: string
  ): Promise<T[]> {
    signal?.throwIfAborted();
    const queryParameters = encodeParameters(params);
    const {
      timeout,
      projectId,
      dataset,
      maximumBytesBilled,
      useQueryCache,
      authenticator,
      fetch: send,
    } = this.#options;
    const controller = new AbortController();
    const deadline = timeout === false ? undefined : Date.now() + timeout;
    const timedOut = () =>
      controller.abort(
        new QueryError("BigQuery query timed out", {
          code: VibORMErrorCode.QUERY_TIMEOUT,
          meta: { driver: "bigquery" },
        })
      );
    const timer = timeout === false ? undefined : setTimeout(timedOut, timeout);
    const onAbort = () => controller.abort(signal?.reason);
    signal?.addEventListener("abort", onAbort, { once: true });
    let jobId: string | undefined;
    let location = this.#options.location;
    let bearer: string | undefined;
    const cancelled = new Promise<never>((_, reject) => {
      controller.signal.addEventListener(
        "abort",
        () => reject(controller.signal.reason),
        { once: true }
      );
    });
    cancelled.catch(() => undefined);
    const pages = async () => {
      const rows: T[] = [];
      let decode: ((row: unknown) => T) | undefined;
      let pageToken: string | undefined;
      let expectedTotal: bigint | undefined;
      const seen = new Set<string>();
      for (;;) {
        bearer = `Bearer ${await authenticator.authorization(controller.signal)}`;
        const remaining =
          deadline === undefined ? undefined : deadline - Date.now();
        if (remaining !== undefined && remaining <= 0) timedOut();
        controller.signal.throwIfAborted();
        const headers = {
          Authorization: bearer,
          "Content-Type": "application/json",
        };
        const init = {
          headers,
          signal: controller.signal,
          redirect: "manual",
        } satisfies RequestInit;
        let response: Response;
        if (jobId) {
          const search = new URLSearchParams({
            "formatOptions.useInt64Timestamp": "true",
          });
          if (location) search.set("location", location);
          if (pageToken) search.set("pageToken", pageToken);
          if (remaining !== undefined)
            search.set("timeoutMs", String(remaining));
          response = await send(`${this.#base}/queries/${jobId}?${search}`, {
            ...init,
            method: "GET",
          });
        } else {
          response = await send(`${this.#base}/queries`, {
            ...init,
            method: "POST",
            body: JSON.stringify({
              query,
              useLegacySql: false,
              defaultDataset: { projectId, datasetId: dataset },
              location,
              maximumBytesBilled,
              useQueryCache,
              timeoutMs: remaining,
              jobTimeoutMs: remaining?.toString(),
              formatOptions: { useInt64Timestamp: true },
              ...(queryParameters.length
                ? { parameterMode: "NAMED", queryParameters }
                : {}),
            }),
          });
        }
        const data = await answer(response);
        controller.signal.throwIfAborted();
        if (isRecord(data.jobReference)) {
          if (nonEmpty(data.jobReference.jobId))
            jobId ??= encodeURIComponent(data.jobReference.jobId);
          if (nonEmpty(data.jobReference.location))
            location = data.jobReference.location;
        }
        if (!data.jobComplete) {
          if (!jobId) malformed("missing jobId");
          continue;
        }
        if (data.schema !== undefined) {
          if (!isRecord(data.schema)) malformed("schema");
          decode ??= rowDecoder<T>(
            data.schema.fields,
            model && model !== "$raw" ? "model" : "raw"
          );
        }
        if (data.totalRows !== undefined) {
          if (
            typeof data.totalRows !== "string" ||
            !TOTAL_ROWS.test(data.totalRows)
          )
            malformed("totalRows");
          const total = BigInt(data.totalRows);
          if (expectedTotal !== undefined && expectedTotal !== total)
            malformed("totalRows");
          expectedTotal = total;
        }
        if (data.rows !== undefined) {
          if (!Array.isArray(data.rows)) malformed("rows");
          for (const row of data.rows) {
            if (!decode) malformed("missing schema.fields");
            rows.push(decode(row));
          }
        }
        if (data.pageToken === undefined || data.pageToken === "") {
          if (
            expectedTotal !== undefined &&
            BigInt(rows.length) !== expectedTotal
          )
            malformed("incomplete rows");
          return rows;
        }
        if (!(jobId && nonEmpty(data.pageToken)) || seen.has(data.pageToken))
          malformed("pagination");
        pageToken = data.pageToken;
        seen.add(pageToken);
      }
    };
    try {
      const pending = pages();
      pending.catch(() => undefined);
      return await Promise.race([pending, cancelled]);
    } catch (error) {
      if (
        controller.signal.aborted &&
        jobId &&
        bearer &&
        authenticator.canCancel
      ) {
        const suffix = location
          ? `?location=${encodeURIComponent(location)}`
          : "";
        // Dispatch independently. A stalled cancellation must not postpone the deadline.
        try {
          send(`${this.#base}/jobs/${jobId}/cancel${suffix}`, {
            method: "POST",
            redirect: "manual",
            headers: { Authorization: bearer },
          }).then(
            (response) => cancelResponseBody(response),
            () => undefined
          );
        } catch {
          /* A caller's fetch may also throw synchronously. */
        }
      }
      throw controller.signal.aborted ? controller.signal.reason : error;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }
}
