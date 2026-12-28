import type pg from "pg";
import { vi } from "vitest";

type NeonQuery = Record<"text" | "values" | "types", any>;

/** Neon's HTTP client over `pool`: a query is sent by `transaction`, or alone. */
export function neonOver(pool: pg.Pool) {
  const transaction = vi.fn(async (queries: NeonQuery[]) => {
    const connection = await pool.connect();
    try {
      await connection.query("BEGIN");
      const results: unknown[] = [];
      for (const query of queries) results.push(await connection.query(query));
      await connection.query("COMMIT");
      return results;
    } catch (error) {
      await connection.query("ROLLBACK");
      throw error;
    } finally {
      connection.release();
    }
  });
  const alone = vi.fn((asked: NeonQuery) =>
    pool.query(asked as pg.QueryConfig)
  );
  const query = (text: string, values: unknown[], options: { types: any }) => {
    const asked: NeonQuery = { text, values, types: options.types };
    return {
      ...asked,
      // Neon's query is a thenable, sent when it is awaited.
      then: (held: () => void, refused: () => void) =>
        alone(asked).then(held, refused),
    };
  };
  return { alone, query, transaction };
}
