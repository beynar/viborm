/**
 * $queryRaw sends SQL verbatim. Give the server user SELECT only. The
 * request's readonly=1 is an additional guard, not an authorization policy.
 */
import { ClickHouseAdapter } from "@adapters/databases/clickhouse/clickhouse-adapter";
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
  readOnlyRefusal,
} from "../shared/read-only";
import { unsupportedCallbackTransactionError } from "../shared/transactions";
import type { QueryResult } from "../types";
import { ClickHouseQueries } from "./queries";
import { ClickHouseTransport } from "./transport";
import { parameterSql } from "./values";

export interface ClickHouseDriverOptions {
  readonly url: string;
  readonly database?: string;
  readonly username?: string;
  readonly password?: string;
  /** Overall deadline in milliseconds. Defaults to 30 seconds. */
  readonly timeout?: number | false;
  readonly fetch?: (input: string, init: RequestInit) => Promise<Response>;
  readonly settings?: Readonly<{
    max_result_rows?: string | number;
    max_result_bytes?: string | number;
    max_memory_usage?: string | number;
  }>;
}
export type ClickHouseClientConfig<C extends DriverConfig> =
  ClickHouseDriverOptions & C;
const KEYS: Record<keyof ClickHouseDriverOptions, true> = {
  url: true,
  database: true,
  username: true,
  password: true,
  timeout: true,
  fetch: true,
  settings: true,
};
const refuse = (operation: string) =>
  readOnlyRefusal("clickhouse", operation, "VibORM only reads ClickHouse.");
const ClickHouseOperationContext = readOnlyOperationContext(refuse);
export class ClickHouseDriver extends Driver<
  ClickHouseTransport,
  ClickHouseTransport
> {
  declare readonly adapter: ClickHouseAdapter;
  override readonly backend = queryBackend({
    queries: ClickHouseQueries,
    context: ClickHouseOperationContext,
    writer: Writer,
  });
  readonly supportsTransactions = false;
  readonly supportsBatch = false;
  readonly supportsOrderedCommittedSegments = false;
  readonly #transport: ClickHouseTransport;

  constructor(options: ClickHouseDriverOptions) {
    super("clickhouse", "clickhouse");
    refuseUnknownDriverConfigKeys(options, "clickhouse", KEYS);
    const { database = "default" } = options;
    this.#transport = new ClickHouseTransport(options, database);
    defineImmutableDriverFact(this, "adapter", new ClickHouseAdapter(database));
  }
  protected override get numbersPlaceholders() {
    return false;
  }
  protected override buildStatement(query: Sql): string {
    const { strings, values } = query;
    let text = strings[0]!;
    for (let i = 1; i < strings.length; i++)
      text += `${parameterSql(`p${i - 1}`, values[i - 1])}${strings[i]}`;
    return text;
  }
  protected async initClient() {
    return this.#transport;
  }
  protected async closeClient(): Promise<void> {
    // Stateless HTTPS has no session to release.
  }
  protected async execute<T>(
    client: ClickHouseTransport,
    statement: string,
    params: unknown[],
    context?: QueryExecutionContext
  ): Promise<QueryResult<T>> {
    if (isRawWrite(context?.operation)) throw refuse(context!.operation!);
    const rows = await client.run<T>(statement, params, undefined, true);
    return { rows, rowCount: rows.length };
  }
  protected async executeRaw<T>(
    client: ClickHouseTransport,
    statement: string,
    params?: unknown[],
    context?: QueryExecutionContext
  ): Promise<QueryResult<T>> {
    if (isRawWrite(context?.operation)) throw refuse(context!.operation!);
    const rows = await client.run<T>(statement, params ?? []);
    return { rows, rowCount: rows.length };
  }
  protected override transactionOptionSupport(): TransactionOptionSupport {
    const reason =
      "ClickHouse runs each statement as an independent HTTP request";
    return {
      isolationLevel: "unsupported",
      isolationLevelReason: reason,
      timeout: false,
      timeoutReason: reason,
      maxWait: "unsupported",
      maxWaitReason: reason,
    };
  }
  protected transaction<T>(): Promise<T> {
    return Promise.reject(unsupportedCallbackTransactionError(this.driverName));
  }
}

export function createClient<S extends Schema, C extends DriverConfig<S>>(
  config: ClickHouseClientConfig<C> &
    DriverConfig<S> &
    NoExtraDriverConfigKeys<C, ClickHouseDriverOptions, S>
): VibORMClient<{
  [P in keyof LinkedClientConfig<
    C & { driver: ClickHouseDriver }
  >]: LinkedClientConfig<C & { driver: ClickHouseDriver }>[P];
}> {
  return createClientFromDriverConfig<S, C, ClickHouseDriver>(
    config,
    new ClickHouseDriver(config)
  );
}
