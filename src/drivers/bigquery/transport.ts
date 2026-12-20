import {
  ClientInitializationError,
  ConnectionError,
  QueryError,
  UniqueConstraintError,
  type VibORMError,
  VibORMErrorCode,
} from "@errors";
import { isRecord } from "@validation/value-guards";
import {
  cancelResponseBody,
  rejectRedirectResponse,
  runWithDeadline,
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

function bigQueryFailure(
  status: number,
  reason: string | undefined,
  detail: string
): VibORMError {
  const options = {
    meta: { driver: "bigquery", providerCode: reason, status },
    cause: new Error(detail),
  };
  switch (reason) {
    case "notFound":
      return new QueryError("BigQuery object not found", {
        ...options,
        code: VibORMErrorCode.QUERY_SCHEMA_MISMATCH,
      });
    case "duplicate":
      return new UniqueConstraintError("Duplicate BigQuery resource", options);
    case "accessDenied":
    case "invalidCredentials":
      return new ClientInitializationError("BigQuery access denied", options);
    case "invalidQuery":
      return new QueryError("Invalid BigQuery query", {
        ...options,
        code: VibORMErrorCode.QUERY_SYNTAX,
      });
    case "billingTierLimitExceeded":
    case "bytesBilledLimitExceeded":
    case "resourcesExceeded":
      return new QueryError("BigQuery billing or resource limit exceeded", {
        ...options,
        code: VibORMErrorCode.QUERY_OUT_OF_RANGE,
      });
    case "jobTimeout":
    case "timeout":
      return new QueryError("BigQuery query timed out", {
        ...options,
        code: VibORMErrorCode.QUERY_TIMEOUT,
      });
    case "rateLimitExceeded":
    case "jobRateLimitExceeded":
    case "quotaExceeded":
      return new ConnectionError("BigQuery capacity exceeded", {
        ...options,
        code: VibORMErrorCode.CONNECTION_CAPACITY,
      });
    case "backendError":
    case "internalError":
    case "jobBackendError":
    case "jobInternalError":
      return new ConnectionError("BigQuery service unavailable", options);
    default:
      if (status >= 500 || status === 429)
        return new ConnectionError("BigQuery service unavailable", options);
      return new QueryError("BigQuery query failed", options);
  }
}

async function answer(response: Response) {
  rejectRedirectResponse(response, "BigQuery");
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
    let jobId: string | undefined;
    let location = this.#options.location;
    let bearer: string | undefined;
    return runWithDeadline(
      {
        timeoutMs: timeout,
        signal,
        onTimeout: () =>
          new QueryError("BigQuery query timed out", {
            code: VibORMErrorCode.QUERY_TIMEOUT,
            meta: { driver: "bigquery" },
          }),
        onFailure: (_error, aborted) => {
          if (!(aborted && jobId && bearer && authenticator.canCancel)) return;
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
        },
      },
      async (deadline) => {
        const rows: T[] = [];
        let decode: ((row: unknown) => T) | undefined;
        let pageToken: string | undefined;
        let expectedTotal: bigint | undefined;
        const seen = new Set<string>();
        for (;;) {
          bearer = `Bearer ${await authenticator.authorization(deadline.signal)}`;
          const remaining = deadline.remainingMs();
          if (remaining !== undefined && remaining <= 0) deadline.expire();
          deadline.signal.throwIfAborted();
          const headers = {
            Authorization: bearer,
            "Content-Type": "application/json",
          };
          const init = {
            headers,
            signal: deadline.signal,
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
          deadline.signal.throwIfAborted();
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
      }
    );
  }
}
