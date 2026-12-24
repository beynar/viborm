/**
 * One PostgreSQL cursor, read a batch at a time as an async generator.
 *
 * Two sides run at once. The scan (`runCursor`) holds the transaction and the
 * `operation` unit open for as long as it runs, as any read does, so what
 * wraps them needs to know nothing of generators. The generator
 * (`readBatches`) belongs to the consumer's loop. They meet in two hand-overs:
 * the consumer asks, the scan gives one batch. A loop that ends, however it
 * ends, tells the scan to stop and waits until it has.
 */
import {
  getExecutionExtensionChain,
  snapshotExecutionContext,
} from "@drivers/execution-context";
import type {
  AnyDriver,
  QueryExecutionContext,
  QueryResult,
} from "@drivers/exports";
import type { UnitSource } from "@extensions/unit-source";
import { withOperationErrorContext } from "@query-engine/execution-context";
import { type Sql, sql } from "@sql";

/** An admitted read, reserved for this cursor. */
export interface CursorRead<Row> {
  readonly batch: number;
  readonly context: QueryExecutionContext;
  readonly decode: (result: QueryResult<unknown>) => Row[];
  readonly driver: AnyDriver;
  readonly signal: AbortSignal | undefined;
  readonly statement: Sql;
  readonly unit: () => UnitSource;
}

/** What the scan knows of its consumer. */
interface Consumer<Row> {
  /** Resolves once more rows are wanted (`true`) or the loop is over. */
  readonly asked: () => Promise<boolean>;
  readonly entered: () => void;
  readonly give: (rows: Row[]) => void;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

const ignore = (): undefined => undefined;

export async function* readBatches<Row>(
  read: CursorRead<Row>
): AsyncGenerator<Row[], void, undefined> {
  const { signal } = read;
  signal?.throwIfAborted();
  let given = deferred<Row[] | undefined>();
  let asked = deferred<boolean>();
  let ended = false;
  let entered = false;
  const done = runCursor(read, {
    asked: () => asked.promise,
    entered: () => {
      entered = true;
    },
    give: (rows) => given.resolve(rows),
  });
  // Followed once, not raced against each batch: every race would keep its
  // batch reachable from `done` until the stream ends.
  const end = () => {
    ended = true;
    given.resolve(undefined);
  };
  done.then(end, end);
  // Wakes both sides: a scan waiting on a slow consumer (which hits
  // `signal.throwIfAborted()` and rolls back), and a consumer waiting on an
  // exhausted connection pool before `scan()` begins.
  const wake = () => {
    asked.resolve(true);
    if (!entered) given.resolve(undefined);
  };
  signal?.addEventListener("abort", wake, { once: true });

  let left = true;
  try {
    for (;;) {
      const rows = await given.promise;
      if (rows === undefined) {
        if (signal?.aborted) signal.throwIfAborted();
        break;
      }
      given = deferred();
      if (ended) given.resolve(undefined);
      yield rows;
      signal?.throwIfAborted();
      const next = asked;
      asked = deferred();
      next.resolve(true);
    }
    await done;
    left = false;
  } catch (error) {
    left = false;
    throw error;
  } finally {
    signal?.removeEventListener("abort", wake);
    asked.resolve(false);
    // If aborted before `scan()` even acquired a connection from a busy pool,
    // do not block rejection on pool acquisition: `scan()` checks the signal
    // first thing when the connection arrives and releases it cleanly.
    if (signal?.aborted && !entered) done.catch(ignore);
    // The consumer left on its own: what closing met is still told, except
    // the abort it made. Otherwise the failure already on its way is.
    else await (left && !signal?.aborted ? done : done.catch(ignore));
  }
}

/** The whole life of the cursor, inside the read's unit and its transaction. */
function runCursor<Row>(
  read: CursorRead<Row>,
  consumer: Consumer<Row>
): Promise<void> {
  const { context, driver } = read;
  const run = () =>
    withOperationErrorContext(context, () =>
      driver["inTransaction"]
        ? scan(read, consumer, driver, true)
        : driver.withTransaction(
            (tx) => scan(read, consumer, tx, false),
            undefined,
            context
          )
    );
  const observation = getExecutionExtensionChain(context)?.observation;
  return observation ? observation.run(read.unit(), run) : run();
}

/** Names cursors apart where one transaction holds several open. */
let opened = 0;

async function scan<Row>(
  { batch, context, decode, signal, statement }: CursorRead<Row>,
  { asked, entered, give }: Consumer<Row>,
  tx: AnyDriver,
  borrowed: boolean
): Promise<void> {
  entered();
  signal?.throwIfAborted();
  const cursor = sql.raw(`"viborm_stream_${++opened}"`);
  const fetch = sql`FETCH FORWARD ${sql.raw(String(batch))} FROM ${cursor}`;
  const sent = cursorContext(context);
  const declare = (select: Sql = statement) =>
    tx._execute(sql`DECLARE ${cursor} NO SCROLL CURSOR FOR ${select}`, sent);
  const rewrites = getExecutionExtensionChain(context)?.rewrites;
  await (rewrites
    ? rewrites.run(
        {
          kind: "statement",
          operation: context.operation,
          model: context.model,
          context,
          driver: tx,
          statement,
        },
        declare
      )
    : declare());
  try {
    do {
      signal?.throwIfAborted();
      const result = await tx._execute<unknown>(fetch, sent);
      signal?.throwIfAborted();
      if (result.rows.length > 0) give(decode(result));
      if (result.rows.length < batch) return;
    } while (await asked());
  } finally {
    // The end of its own transaction closes the cursor. In the caller's it
    // would stay open until that ends, so send CLOSE. A CLOSE that fails is
    // swallowed: either the transaction failed, or a nested savepoint is
    // currently active on `tx` (in which case PostgreSQL frees the cursor when
    // the outer transaction ends).
    if (borrowed) await tx._execute(sql`CLOSE ${cursor}`, sent).catch(ignore);
  }
}

/**
 * The context of the cursor's own statements: the operation's, without its
 * rewriting units, which are handed the SELECT and never a FETCH, and never
 * named: each cursor's texts are sent for it alone.
 */
function cursorContext(context: QueryExecutionContext): QueryExecutionContext {
  const chain = getExecutionExtensionChain(context);
  return snapshotExecutionContext(
    snapshotExecutionContext(
      { named: false },
      undefined,
      undefined,
      chain && { ...chain, rewrites: undefined }
    ),
    context
  );
}
