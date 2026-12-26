/** `send` over a client's own driver: a program runs where its client does. */
import type { AnyDriver } from "@drivers/exports";
import { UnsupportedOperationError } from "@errors";
import { createOperationExecutionContext } from "@query-engine/execution-context";
import { Sql } from "@sql";
import type { Asked } from "./compile";
import type { Send, SendQuery, SendResult } from "./types";

/**
 * A statement already written, its placeholders numbered by the runner. It is
 * sent, never composed.
 */
class WrittenSql extends Sql {
  readonly #query: SendQuery;
  constructor(query: SendQuery) {
    super([""], []);
    this.#query = query;
  }
  /** Read alone by a driver that would number again what exceeds its binds. */
  override get strings(): never {
    throw new UnsupportedOperationError(
      `The statement needs ${this.#query.params.length} bind params, more than the driver takes.`
    );
  }
  override get values(): unknown[] {
    return [...this.#query.params];
  }
  override toStatement(): string {
    return this.#query.sql;
  }
}

/**
 * Several statements are one transaction, a batch where the driver has no
 * other. What the database raises names the operation, as the client's does.
 */
export function driverSend(
  driver: AnyDriver,
  { model, verb }: Pick<Asked, "model" | "verb">
): Send {
  return async (batch) => {
    const context = createOperationExecutionContext(model, verb);
    if (batch.length === 1)
      return [await driver._execute(new WrittenSql(batch[0]!), context)];
    if (!driver.supportsTransactions)
      return driver._executeBatch(
        batch.map(({ sql, params }) => ({ sql, params: [...params] })),
        undefined,
        context
      );
    return driver.withTransaction(
      async (tx) => {
        const results: SendResult[] = [];
        for (const query of batch)
          results.push(await tx._execute(new WrittenSql(query), context));
        return results;
      },
      undefined,
      context
    );
  };
}
