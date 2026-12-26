/** `send` over a client's own driver: a program runs where its client does. */
import type { AnyDriver } from "@drivers/exports";
import { UnsupportedOperationError } from "@errors";
import { Sql } from "@sql";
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

/** Several statements are one transaction, a batch where the driver has no other. */
export function driverSend(driver: AnyDriver): Send {
  return async (batch) => {
    if (batch.length === 1)
      return [await driver._execute(new WrittenSql(batch[0]!))];
    if (!driver.supportsTransactions)
      return driver._executeBatch(
        batch.map(({ sql, params }) => ({ sql, params: [...params] }))
      );
    return driver.withTransaction(async (tx) => {
      const results: SendResult[] = [];
      for (const query of batch)
        results.push(await tx._execute(new WrittenSql(query)));
      return results;
    });
  };
}
