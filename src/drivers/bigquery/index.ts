/**
 * Read BigQuery through jobs.query with Web fetch and WebCrypto.
 * $queryRaw sends SQL verbatim. Always use read-only GCP IAM credentials
 * (roles/bigquery.jobUser on the project and roles/bigquery.dataViewer on
 * the dataset). Service accounts request the bigquery.readonly OAuth scope.
 */
import { BigQueryAdapter } from "@adapters/databases/bigquery/bigquery-adapter";
import {
  createClientFromDriverConfig,
  type DriverConfig,
  type LinkedClientConfig,
  type NoExtraDriverConfigKeys,
  type VibORMClient,
} from "@client/client";
import type { Schema } from "@client/types";
import { queryBackend } from "@query-engine/raptor3/shared/query-backend";
import { Writer } from "@query-engine/raptor3/write/statements";
import type { Sql } from "@sql";
import { Driver, type QueryExecutionContext } from "../driver";
import type { TransactionOptionSupport } from "../shared";
import {
  defineImmutableDriverFact,
  refuseUnknownDriverConfigKeys,
} from "../shared/driver-options";
import {
  isRawWrite,
  readOnlyOperationContext,
  readOnlyTransactionOptionSupport,
  readOnlyRefusal as refuseReadOnly,
} from "../shared/read-only";
import { unsupportedCallbackTransactionError } from "../shared/transactions";
import type { QueryResult } from "../types";
import {
  BigQueryAuthenticator,
  type BigQueryServiceAccount,
  configuration,
  nonEmpty,
  type Send,
  secureUrl,
  type Token,
} from "./auth";
import { BigQueryQueries } from "./queries";
import { BigQueryTransport } from "./transport";

export type { BigQueryServiceAccount } from "./auth";
export interface BigQueryDriverOptions {
  readonly projectId: string;
  readonly dataset: string;
  readonly location?: string;
  /** Supply either a bearer token (or provider) or service account credentials. */
  readonly token?: Token;
  readonly credentials?: BigQueryServiceAccount;
  readonly maximumBytesBilled?: bigint | number | string;
  /** Overall deadline in milliseconds, including every page. Default 30 minutes. false disables it. */
  readonly timeout?: number | false;
  readonly endpoint?: string;
  readonly fetch?: Send;
  readonly useQueryCache?: boolean;
}
export type BigQueryClientConfig<C extends DriverConfig> =
  BigQueryDriverOptions & C;

const KEYS: Record<keyof BigQueryDriverOptions, true> = {
  projectId: true,
  dataset: true,
  location: true,
  token: true,
  credentials: true,
  maximumBytesBilled: true,
  timeout: true,
  endpoint: true,
  fetch: true,
  useQueryCache: true,
};
const DIGITS = /^\d+$/;
const TRAILING_SLASHES = /\/+$/;
function byteLimit(value: BigQueryDriverOptions["maximumBytesBilled"]) {
  if (value === undefined) return;
  if (
    (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) ||
    (typeof value === "bigint" && value >= 0n) ||
    (typeof value === "string" && DIGITS.test(value))
  )
    return String(value);
  throw configuration(
    "maximumBytesBilled must be a non-negative integer. Use bigint or decimal digits for large limits."
  );
}

const readOnlyRefusal = (operation: string) =>
  refuseReadOnly(
    "bigquery",
    operation,
    "VibORM only reads BigQuery. BigQuery does not enforce primary or foreign keys. Use BigQuery directly for writes."
  );
const BigQueryOperationContext = readOnlyOperationContext(readOnlyRefusal);

export class BigQueryDriver extends Driver<
  BigQueryTransport,
  BigQueryTransport
> {
  declare readonly adapter: BigQueryAdapter;
  override readonly backend = queryBackend({
    queries: BigQueryQueries,
    context: BigQueryOperationContext,
    writer: Writer,
  });
  readonly supportsTransactions = false;
  readonly supportsBatch = false;
  readonly supportsOrderedCommittedSegments = false;
  readonly #transport: BigQueryTransport;

  constructor(options: BigQueryDriverOptions) {
    super("bigquery", "bigquery");
    refuseUnknownDriverConfigKeys(options, "bigquery", KEYS);
    const {
      projectId,
      dataset,
      location,
      timeout = 1_800_000,
      useQueryCache,
      endpoint = "https://bigquery.googleapis.com",
      fetch: send = globalThis.fetch,
      token,
      credentials,
      maximumBytesBilled,
    } = options;
    if (!(nonEmpty(projectId) && nonEmpty(dataset)))
      throw configuration(
        "BigQuery requires a non-empty projectId and dataset."
      );
    if (location !== undefined && !nonEmpty(location))
      throw configuration("BigQuery location must be a non-empty string.");
    if (
      timeout !== false &&
      (!Number.isSafeInteger(timeout) ||
        timeout <= 0 ||
        timeout > 2_147_483_647)
    )
      throw configuration(
        "BigQuery timeout must be 1–2147483647 milliseconds or false."
      );
    if (useQueryCache !== undefined && typeof useQueryCache !== "boolean")
      throw configuration("BigQuery useQueryCache must be boolean.");
    if (typeof send !== "function")
      throw configuration("BigQuery needs a fetch function.");
    const adapter = new BigQueryAdapter(projectId, dataset);
    defineImmutableDriverFact(this, "adapter", adapter);
    this.#transport = new BigQueryTransport({
      projectId: adapter.projectId,
      dataset: adapter.namespace,
      location,
      timeout,
      useQueryCache,
      maximumBytesBilled: byteLimit(maximumBytesBilled),
      endpoint: secureUrl(endpoint).replace(TRAILING_SLASHES, ""),
      fetch: send,
      authenticator: new BigQueryAuthenticator(
        token,
        credentials,
        (input, init) => send(input, init)
      ),
    });
  }

  protected override get numbersPlaceholders() {
    return false;
  }
  protected override buildStatement(query: Sql): string {
    const { strings } = query;
    let text = strings[0]!;
    for (let i = 1; i < strings.length; i++) text += `@p${i - 1}${strings[i]}`;
    return text;
  }
  protected async initClient() {
    return this.#transport;
  }
  protected async closeClient(): Promise<void> {
    // Stateless HTTPS has no session to release.
  }
  protected async execute<T>(
    client: BigQueryTransport,
    statement: string,
    params: unknown[],
    context?: QueryExecutionContext
  ): Promise<QueryResult<T>> {
    if (isRawWrite(context?.operation))
      throw readOnlyRefusal(context!.operation!);
    const rows = await client.run<T>(
      statement,
      params,
      undefined,
      context?.model
    );
    return { rows, rowCount: rows.length };
  }
  protected executeRaw<T>(
    client: BigQueryTransport,
    statement: string,
    params?: unknown[],
    context?: QueryExecutionContext
  ) {
    return this.execute<T>(client, statement, params ?? [], context);
  }
  protected override transactionOptionSupport(): TransactionOptionSupport {
    return readOnlyTransactionOptionSupport(
      "BigQuery runs each statement as an independent job"
    );
  }
  protected transaction<T>(): Promise<T> {
    return Promise.reject(unsupportedCallbackTransactionError(this.driverName));
  }
}

export function createClient<S extends Schema, C extends DriverConfig<S>>(
  config: BigQueryClientConfig<C> &
    DriverConfig<S> &
    NoExtraDriverConfigKeys<C, BigQueryDriverOptions, S>
): VibORMClient<{
  [P in keyof LinkedClientConfig<
    C & { driver: BigQueryDriver }
  >]: LinkedClientConfig<C & { driver: BigQueryDriver }>[P];
}> {
  return createClientFromDriverConfig<S, C, BigQueryDriver>(
    config,
    new BigQueryDriver(config)
  );
}
