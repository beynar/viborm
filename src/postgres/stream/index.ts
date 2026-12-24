/**
 * `viborm/postgres/stream`: the rows of one `findMany` read through a
 * PostgreSQL cursor, a batch at a time, instead of all at once.
 *
 * Everything that can refuse a stream does so in the call itself, before a
 * connection is taken: the options, the operation, the driver, and the
 * operation's own admission (its extensions' `call` moments, its validation
 * and its SQL). The operation is then reserved, so it runs once, as this
 * stream. Nothing is sent until the first row is asked for.
 */
import { FeatureNotSupportedError, QueryError } from "@errors";
import type { PendingOperation } from "@query-engine/pending-operation";
import { readTransactionOperation } from "@query-engine/transaction-operation";
import { isRecord } from "@validation/value-guards";
import { readBatches } from "./cursor";

export interface StreamOptions {
  /** Rows read per round trip, and held in memory at once. Default: 500. */
  readonly batch?: number;
  /**
   * Ends the stream: the next row asked for rejects with the signal's reason,
   * and the connection is released even while nothing is being asked for.
   */
  readonly signal?: AbortSignal;
}

const DEFAULT_BATCH = 500;

/** The rows of `operation`, an unawaited `findMany()`, one at a time. */
export function stream<Row>(
  operation: PendingOperation<Row[]>,
  options?: StreamOptions
): AsyncIterableIterator<Row> {
  const admitted = admitOptions(options);
  return eachRow(open(operation, admitted), admitted.signal);
}

/** The rows of `operation`, an unawaited `findMany()`, a batch at a time. */
export function streamBatches<Row>(
  operation: PendingOperation<Row[]>,
  options?: StreamOptions
): AsyncIterableIterator<Row[]> {
  return open(operation, admitOptions(options));
}

async function* eachRow<Row>(
  batches: AsyncIterable<Row[]>,
  signal: AbortSignal | undefined
): AsyncGenerator<Row, void, undefined> {
  for await (const rows of batches)
    for (const row of rows) {
      signal?.throwIfAborted();
      yield row;
    }
}

const unsupported = (method: string, reason: string) =>
  new FeatureNotSupportedError("stream", method, reason);

function admitOptions(options: unknown): {
  batch: number;
  signal: AbortSignal | undefined;
} {
  const refuse = (reason: string) =>
    new QueryError(`Invalid stream options: ${reason}`, {
      meta: { method: "stream" },
    });
  if (options === undefined) return { batch: DEFAULT_BATCH, signal: undefined };
  if (!isRecord(options)) throw refuse("expected an options object.");
  for (const key of Reflect.ownKeys(options))
    if (key !== "batch" && key !== "signal")
      throw refuse(`unknown option "${String(key)}".`);
  const { batch = DEFAULT_BATCH, signal } = options;
  if (typeof batch !== "number" || !Number.isSafeInteger(batch) || batch < 1)
    throw refuse('"batch" must be a positive safe integer.');
  if (signal !== undefined && !(signal instanceof AbortSignal))
    throw refuse('"signal" must be an AbortSignal.');
  return { batch, signal };
}

function open<Row>(
  operation: PendingOperation<Row[]>,
  {
    batch,
    signal,
  }: { readonly batch: number; readonly signal: AbortSignal | undefined }
): AsyncGenerator<Row[], void, undefined> {
  // JavaScript callers pass an awaited result, or a promise, by mistake.
  const owner = isRecord(operation)
    ? readTransactionOperation(operation)
    : undefined;
  const verb = owner?.operation(operation);
  const driver = owner?.driver?.(operation);
  if (owner === undefined || driver === undefined || verb !== "findMany")
    throw unsupported(
      verb ?? "operation",
      "Pass one findMany() call that was not awaited."
    );
  if (driver.dialect !== "postgresql" || !driver.supportsTransactions)
    throw unsupported(
      driver.driverName,
      "A cursor needs a PostgreSQL driver with interactive transactions. Page by key instead."
    );
  signal?.throwIfAborted();

  owner.prepareAdmission(operation, "plan");
  if (owner.around(operation).handlers?.length)
    throw unsupported(
      "around",
      "An extension's around() waits for the whole result of this findMany(). Stream from a client without that extension."
    );
  const take = owner.admittedArgs?.(operation).take;
  if (typeof take === "number" && take < 0)
    throw unsupported(
      "take",
      "A negative take is read backwards and reversed once whole. Reverse the orderBy and take a positive number."
    );
  // A read that is not one statement alone: a vector search the adapter tunes
  // with settings sent around it.
  const statement = operation.buildStatement();
  if (statement === undefined || owner.prepare(operation) === undefined)
    throw unsupported(
      "vectorSearch",
      "An approximate vector search sends its settings around the statement. Await this findMany() with a take."
    );

  owner.reserveWith(operation, driver);
  return readBatches({
    batch,
    context: owner.context(operation),
    decode: (result) => {
      const rows = owner.parseResult(operation, result);
      // The operation's own parser and last step made these: its rows.
      return (owner.finishResult?.(operation, rows) ?? rows) as Row[];
    },
    driver,
    signal,
    statement,
    unit: () => owner.unit(operation),
  });
}
