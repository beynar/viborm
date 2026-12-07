/**
 * Phase 0: Live PGlite push tests for extension-conditioned `.rawIndex()` alternatives
 * and `pg_am` / `pg_extension` preflight.
 */

import { createClient } from "@client/client";
import { PGliteDriver } from "@drivers/pglite";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { s } from "@schema";
import { pushV1 } from "@src/migrations/push-v1";
import { describe, expect, it } from "vitest";

describe("Phase 0: live PGlite push with conditional .rawIndex()", () => {
  const docsWithVectorFallback = () =>
    s
      .model({
        id: s.string().id(),
        title: s.string(),
        embedding: s.vector().dimension(3),
      })
      .rawIndex("docs_search_idx", {
        pg: [
          {
            requires: "vector",
            text: "CREATE INDEX {name} ON {table} USING hnsw ({embedding} vector_cosine_ops)",
          },
          {
            text: "CREATE INDEX {name} ON {table} ({title})",
          },
        ],
      })
      .map("docs");

  it("pushes primary when extension exists, is idempotent, and pushes fallback when absent", async () => {
    const pgWith = new PGlite({ extensions: { vector } });
    await pgWith.exec("CREATE EXTENSION vector;");
    const driverWith = new PGliteDriver({ client: pgWith, pgvector: true });
    const clientWith = createClient({
      driver: driverWith,
      schema: { doc: docsWithVectorFallback() },
    });

    const first = await pushV1(clientWith);
    expect(first.outcome).toBe("applied");
    const amWith = await pgWith.query<{ amname: string }>(
      "SELECT am.amname FROM pg_class i JOIN pg_am am ON am.oid = i.relam WHERE i.relname = 'docs_search_idx'"
    );
    expect(amWith.rows[0]?.amname).toBe("hnsw");

    const second = await pushV1(clientWith);
    expect(second.outcome).toBe("noop");
    await driverWith.disconnect();

    const textFallback = () =>
      s
        .model({
          id: s.string().id(),
          title: s.string(),
        })
        .rawIndex("notes_search_idx", {
          pg: [
            {
              requires: "nonexistent_bm25",
              text: "CREATE INDEX {name} ON {table} USING nonexistent_bm25 ({title})",
            },
            {
              text: "CREATE INDEX {name} ON {table} USING gin ((to_tsvector('simple', {title})))",
            },
          ],
        })
        .map("notes");

    const pgWithout = new PGlite();
    const driverWithout = new PGliteDriver({ client: pgWithout });
    const clientWithout = createClient({
      driver: driverWithout,
      schema: { note: textFallback() },
    });

    const fbFirst = await pushV1(clientWithout);
    expect(fbFirst.outcome).toBe("applied");
    const amWithout = await pgWithout.query<{ amname: string }>(
      "SELECT am.amname FROM pg_class i JOIN pg_am am ON am.oid = i.relam WHERE i.relname = 'notes_search_idx'"
    );
    expect(amWithout.rows[0]?.amname).toBe("gin");

    const fbSecond = await pushV1(clientWithout);
    expect(fbSecond.outcome).toBe("noop");
    await driverWithout.disconnect();

    // Swapping from satisfied primary to fallback plans DROP + CREATE
    const pgSwap = new PGlite();
    const driverSwap = new PGliteDriver({ client: pgSwap });
    const swapModelA = s
      .model({ id: s.string().id(), title: s.string() })
      .rawIndex("swap_idx", {
        pg: [
          {
            requires: "plpgsql",
            text: "CREATE INDEX {name} ON {table} USING hash ({title})",
          },
          {
            text: "CREATE INDEX {name} ON {table} ({title})",
          },
        ],
      })
      .map("swap_tbl");
    const swapModelB = s
      .model({ id: s.string().id(), title: s.string() })
      .rawIndex("swap_idx", {
        pg: [
          {
            requires: "removed_ext",
            text: "CREATE INDEX {name} ON {table} USING hash ({title})",
          },
          {
            text: "CREATE INDEX {name} ON {table} ({title})",
          },
        ],
      })
      .map("swap_tbl");

    const swapClientA = createClient({
      driver: driverSwap,
      schema: { swap: swapModelA },
    });
    expect((await pushV1(swapClientA)).outcome).toBe("applied");
    const amBefore = await pgSwap.query<{ amname: string }>(
      "SELECT am.amname FROM pg_class i JOIN pg_am am ON am.oid = i.relam WHERE i.relname = 'swap_idx'"
    );
    expect(amBefore.rows[0]?.amname).toBe("hash");

    const swapClientB = createClient({
      driver: driverSwap,
      schema: { swap: swapModelB },
    });
    expect((await pushV1(swapClientB)).outcome).toBe("applied");
    const amAfter = await pgSwap.query<{ amname: string }>(
      "SELECT am.amname FROM pg_class i JOIN pg_am am ON am.oid = i.relam WHERE i.relname = 'swap_idx'"
    );
    expect(amAfter.rows[0]?.amname).toBe("btree");

    await driverSwap.disconnect();
  });

  it("refuses an unconditioned raw index whose USING access method is missing from pg_am before any DDL", async () => {
    const pg = new PGlite();
    const driver = new PGliteDriver({ client: pg });
    const badModel = s
      .model({ id: s.string().id(), title: s.string() })
      .rawIndex("bad_am_idx", {
        pg: "CREATE INDEX {name} ON {table} USING nonexistent_am ({title})",
      })
      .map("bad_am_tbl");
    const client = createClient({ driver, schema: { bad: badModel } });

    await expect(pushV1(client)).rejects.toThrow(
      /Raw index "bad_am_tbl\.bad_am_idx" uses access method "nonexistent_am", which is not installed in pg_am/
    );
    // Verify ZERO DDL ran (table was never created)
    const tables = await pg.query<{ relname: string }>(
      "SELECT relname FROM pg_class WHERE relname = 'bad_am_tbl'"
    );
    expect(tables.rows).toHaveLength(0);
    await driver.disconnect();
  });
});
