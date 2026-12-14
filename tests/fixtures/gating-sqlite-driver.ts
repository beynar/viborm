import type { QueryResult } from "@drivers";
import { SQLite3Driver } from "@drivers/sqlite3";
import type { DataScheduler } from "@tanstack/oracles";
import type Database from "better-sqlite3";

/**
 * Deterministic gating SQLite3 driver driven by `@tanstack/oracles`'s
 * `scheduleFrom(choices)` (`DataScheduler`).
 *
 * When armed, every SQL execution suspends both before dispatch to SQLite and
 * after execution before delivering the result to the caller. This lets
 * single-process credential-free oracles explore real async interleavings
 * (e.g., an SWR background DB read capturing pre-write rows, suspending while
 * a concurrent write commits and invalidates, then resuming to attempt a stale
 * cache fill) with 100% deterministic replay and shrinking.
 */
export class GatingSQLiteDriver extends SQLite3Driver {
  readonly #scheduler: DataScheduler;
  #armed = false;
  #seq = 0;

  constructor(scheduler: DataScheduler) {
    super();
    this.#scheduler = scheduler;
  }

  arm(): void {
    this.#armed = true;
  }

  disarm(): void {
    this.#armed = false;
  }

  protected override async execute<T = Record<string, unknown>>(
    client: Database.Database,
    sqlText: string,
    params: unknown[],
    context?: Parameters<SQLite3Driver["execute"]>[3]
  ): Promise<QueryResult<T>> {
    if (!this.#armed) {
      return super.execute<T>(client, sqlText, params, context);
    }
    const id = ++this.#seq;
    const op = context?.operation ?? "sql";
    const model = context?.model ?? "db";
    const queue = `${model}:${op}`;
    await this.#scheduler.schedule(
      Promise.resolve(),
      `${id}:before:${queue}`,
      queue
    );
    const result = await super.execute<T>(client, sqlText, params, context);
    await this.#scheduler.schedule(
      Promise.resolve(),
      `${id}:after:${queue}`,
      queue
    );
    return result;
  }
}

/**
 * Repeatedly drains `scheduler` until `work` settles (including any tasks
 * scheduled by continuations of `work`).
 */
export async function drainScheduled<T>(
  scheduler: DataScheduler,
  work: Promise<T>
): Promise<T> {
  let done = false;
  const tracked = work.finally(() => {
    done = true;
  });
  tracked.catch(() => undefined);
  let idleTurns = 0;
  while (!done) {
    await scheduler.waitIdle();
    await Promise.resolve();
    if (!done && ++idleTurns > 10_000) {
      throw new Error(
        "drainScheduled: work did not settle after 10000 idle scheduler turns"
      );
    }
  }
  return work;
}
