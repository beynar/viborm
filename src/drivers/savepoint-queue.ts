/**
 * SavepointQueue - Serializes savepoint operations to prevent stack conflicts.
 *
 * PostgreSQL savepoints are stack-based: if you create savepoint A, then B,
 * you must release B before A. When multiple nested transactions are started
 * concurrently (e.g., via Promise.all), they can interleave and break.
 *
 * This queue ensures all savepoint operations within the same transaction
 * execute sequentially, even if they're initiated concurrently.
 *
 * @example
 * ```typescript
 * // Without queue - breaks due to interleaved savepoints
 * await Promise.all([
 *   tx.$transaction(async () => {}),  // SAVEPOINT A
 *   tx.$transaction(async () => {}),  // SAVEPOINT B
 * ]);
 * // Release order is unpredictable
 *
 * // With queue - works correctly
 * // All operations are serialized: A completes fully, then B
 * ```
 */
export interface QueueWaitBound {
  /** Milliseconds a job may sit in the queue before it is given up on. */
  readonly maxWaitMs: number;
  /** Builds the rejection for a job that waited too long. */
  readonly onMaxWaitExceeded: () => Error;
}

export class SavepointQueue {
  #queue: Array<() => Promise<void>> = [];
  #head = 0;
  #processing = false;

  /** Whether a job holds the queue (runs or waits to be flushed). */
  get busy(): boolean {
    return this.#processing;
  }

  enqueue<T>(fn: () => Promise<T>, wait?: QueueWaitBound): Promise<T> {
    return new Promise((resolve, reject) => {
      let abandoned = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      if (wait) {
        timer = setTimeout(() => {
          abandoned = true;
          reject(wait.onMaxWaitExceeded());
        }, wait.maxWaitMs);
      }
      let start!: () => void;
      const started = new Promise<void>((begin) => {
        start = begin;
      });
      const done = started.then(async () => {
        if (timer) clearTimeout(timer);
        if (abandoned) return;
        try {
          resolve(await fn());
        } catch (e) {
          reject(e);
        }
      });
      this.#queue.push(() => {
        start();
        return done;
      });
      this.#scheduleFlush();
    });
  }

  run<T>(fn: () => Promise<T>, wait?: QueueWaitBound): Promise<T> {
    if (this.#processing) return this.enqueue(fn, wait);
    this.#processing = true;
    let result: Promise<T>;
    try {
      result = fn();
    } catch (error) {
      this.#flush();
      return Promise.reject(error);
    }
    const release = () => this.#flush();
    result.then(release, release);
    return result;
  }

  #scheduleFlush(): void {
    if (!this.#processing) {
      this.#processing = true;
      queueMicrotask(() => this.#flush());
    }
  }

  async #flush(): Promise<void> {
    while (this.#head < this.#queue.length) {
      const op = this.#queue[this.#head++];
      if (op) {
        await op();
      }
    }
    this.#queue = [];
    this.#head = 0;
    this.#processing = false;
  }
}
