/**
 * Phase 4: Live PGlite `installExtensions`, Timescale `pgTextSearchFulltext()`,
 * ParadeDB `paradeDbFulltext()`, and SurrealDB `ReadBackend` BM25 + HNSW `_rank`.
 */

import { lakebaseFulltext } from "@adapters/databases/postgres/fulltext/lakebase";
import { paradeDbFulltext } from "@adapters/databases/postgres/fulltext/paradedb";
import { pgTextSearchFulltext } from "@adapters/databases/postgres/fulltext/pg-textsearch";
import { createClient } from "@client/client";
import { PGliteDriver } from "@drivers/pglite";
import { SurrealDriver } from "@drivers/surrealdb";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import "@migrations/dialects/postgres";
import { s } from "@schema";
import { pushV1 } from "@src/migrations/push-v1";
import { ScriptedDriver } from "@tests/fixtures/drivers/scripted";
import { describe, expect, it } from "vitest";

const VECTOR_RE = /vector/i;

describe("Phase 4: installExtensions, pg_textsearch, ParadeDB & SurrealDB hybrid parity", () => {
  it("installs missing PG extensions opt-in via installExtensions before DDL, stays idempotent, and refuses unavailable extensions", async () => {
    // Fresh PGlite with vector extension available but NOT yet CREATE EXTENSION'd!
    const pg = new PGlite({ extensions: { vector } });
    const driver = new PGliteDriver({ client: pg, pgvector: true });

    const doc = s
      .model({
        id: s.string().id(),
        embedding: s.vector().dimension(3).omit("default"),
      })
      .index(["embedding"], {
        type: "vector",
        method: "hnsw",
        metric: "cosine",
      })
      .map("p4_ext_vec");

    const client = createClient({ driver, schema: { doc } });
    try {
      // Without installExtensions: preflight MUST fail closed
      await expect(pushV1(client)).rejects.toThrow(VECTOR_RE);

      // With installExtensions: true -> installs vector in explicit SCHEMA "public", then pushes DDL
      const applied = await pushV1(client, { installExtensions: true });
      expect(applied.outcome).toBe("applied");

      // Extension is now installed in public schema
      const extRow = await pg.query<{ extname: string; nspname: string }>(
        "SELECT e.extname, n.nspname FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace WHERE e.extname = 'vector'"
      );
      expect(extRow.rows).toEqual([{ extname: "vector", nspname: "public" }]);

      // Subsequent push without installExtensions is a clean noop (never drops extension!)
      const noop = await pushV1(client, { dryRun: true });
      expect(noop.operations).toHaveLength(0);

      // Unavailable extension is refused cleanly before any DDL effect
      const missingExtModel = s
        .model({
          id: s.string().id(),
          body: s.string(),
        })
        .rawIndex("p4_missing_ext_idx", {
          pg: [
            {
              requires: ["viborm_nonexistent_ext"],
              text: "CREATE INDEX {name} ON {table} ({body})",
            },
          ],
        })
        .map("p4_missing_ext_tbl");
      const missingClient = createClient({
        driver,
        schema: { missingExtModel },
      });
      await expect(
        pushV1(missingClient, { installExtensions: { schema: "public" } })
      ).rejects.toThrow("viborm_nonexistent_ext");
    } finally {
      await client.$disconnect();
    }
  });

  it("emits Timescale pg_textsearch & ParadeDB pg_search SQL and refuses missing extensions in preflight", async () => {
    const doc = s
      .model({
        id: s.string().id(),
        body: s.string(),
      })
      .index(["body"], { type: "fulltext", language: "english" })
      .map("p4_bm25_docs");

    // 1. pgTextSearchFulltext() SQL shape + preflight refusal
    const pgTsScripted = new ScriptedDriver("postgresql");
    (pgTsScripted as any).adapter = new PGliteDriver({
      fulltext: pgTextSearchFulltext(),
    }).adapter;
    const pgTsClient = createClient({ driver: pgTsScripted, schema: { doc } });
    await pgTsClient.doc.findMany({
      where: {
        body: { search: { query: "quarterly budget", mode: "phrase" } },
      },
      orderBy: { _relevance: { fields: ["body"], search: "quarterly budget" } },
      select: { id: true, _relevance: true },
    });
    const tsSql = pgTsScripted.sent[0]!.sql;
    expect(tsSql).toContain("<@> to_bm25query(");
    expect(tsSql).toContain("-(");
    // ORDER BY MUST sort by the raw `<@>` expression ASC (not negated DESC) so
    // PostgreSQL's `bm25` AM can plan an Index Scan!
    const tsOrderIdx = tsSql.lastIndexOf("ORDER BY");
    expect(tsOrderIdx).toBeGreaterThan(-1);
    const tsOrderClause = tsSql.slice(tsOrderIdx);
    expect(tsOrderClause).toContain("<@> to_bm25query(");
    expect(tsOrderClause).not.toContain("-(");
    expect(tsOrderClause).toContain(" ASC");

    // 1b. lakebaseFulltext() SQL shape: to_bm25query(to_tsvector(...), '...'::regclass)
    //     ordered by bare `<@>` ASC for lakebase_bm25 Index Scan (both standalone & _rank!)
    const lbScripted = new ScriptedDriver("postgresql");
    (lbScripted as any).adapter = new PGliteDriver({
      fulltext: lakebaseFulltext(),
    }).adapter;
    const lbClient = createClient({ driver: lbScripted, schema: { doc } });
    await lbClient.doc.findMany({
      orderBy: { _relevance: { fields: ["body"], search: "maison duval" } },
      select: { id: true, _relevance: true },
      take: 5,
    });
    const lbSql = lbScripted.sent[0]!.sql;
    expect(lbSql).toContain(`to_bm25query(to_tsvector('english'::regconfig, $`);
    expect(lbSql).toContain('\'"public"."p4_bm25_docs_body_idx"\'::regclass');
    const lbOrderIdx = lbSql.lastIndexOf("ORDER BY");
    const lbOrderClause = lbSql.slice(lbOrderIdx);
    expect(lbOrderClause).toContain("<@> to_bm25query(to_tsvector(");
    expect(lbOrderClause).not.toContain("-(");
    expect(lbOrderClause).toContain(" ASC");

    await lbClient.doc.findMany({
      orderBy: {
        _rank: {
          by: [
            { _relevance: { fields: ["body"], search: "maison duval" } },
            { id: "asc" },
          ],
        },
      },
      select: { id: true, _score: true, _relevance: true },
      take: 5,
    });
    const lbRankSql = lbScripted.sent[1]!.sql;
    // Materialized raw arm MUST order by bare `<@>` ASC (not negated DESC)!
    const rawArmOrder = lbRankSql.slice(
      lbRankSql.indexOf("ORDER BY"),
      lbRankSql.indexOf("LIMIT")
    );
    expect(rawArmOrder).toContain("<@> to_bm25query(to_tsvector(");
    expect(rawArmOrder).not.toContain("-(");
    expect(rawArmOrder).toContain(" ASC");

    const pgTsLive = createClient({
      driver: new PGliteDriver({ fulltext: pgTextSearchFulltext() }),
      schema: { doc },
    });
    try {
      await expect(pushV1(pgTsLive)).rejects.toThrow("pg_textsearch");
    } finally {
      await pgTsLive.$disconnect();
    }

    // 2. paradeDbFulltext() SQL shape + Tantivy escaping + preflight refusal
    const pdbScripted = new ScriptedDriver("postgresql");
    (pdbScripted as any).adapter = new PGliteDriver({
      fulltext: paradeDbFulltext({ keyField: "id" }),
    }).adapter;
    const pdbClient = createClient({ driver: pdbScripted, schema: { doc } });
    await pdbClient.doc.findMany({
      where: {
        body: { search: { query: "budget -draft", mode: "websearch" } },
      },
      orderBy: { _relevance: { fields: ["body"], search: "budget" } },
      select: { id: true, _relevance: true },
    });
    const pdbSql = pdbScripted.sent[0]!.sql;
    expect(pdbSql).toContain("@@@");
    expect(pdbSql).toContain('paradedb.score("q0"."id")');

    const pdbLive = createClient({
      driver: new PGliteDriver({ fulltext: paradeDbFulltext() }),
      schema: { doc },
    });
    try {
      await expect(pushV1(pdbLive)).rejects.toThrow("pg_search");
    } finally {
      await pdbLive.$disconnect();
    }
  });

  it("lowers where.<col>.search, orderBy._relevance, and hybrid orderBy._rank (BM25 + HNSW + distinct) on SurrealDB ReadBackend", async () => {
    const chunk = s
      .model({
        id: s.string().id(),
        fileId: s.string(),
        body: s.string(),
        embedding: s.vector().dimension(3).omit("default"),
      })
      .rawIndex("embedding_hnsw", {
        surrealdb:
          "DEFINE INDEX {name} ON TABLE {table} FIELDS {embedding} HNSW DIMENSION 3 DIST COSINE",
      })
      .map("p4_surreal_chunks");

    const captured: { query: string; vars: Record<string, unknown> }[] = [];
    const fakeSurreal = {
      query: async (q: string, vars?: Record<string, unknown>) => {
        captured.push({ query: q, vars: vars ?? {} });
        return [[]];
      },
      close: async () => {
        return;
      },
    };
    const driver = new SurrealDriver({ client: fakeSurreal as never });
    const client = createClient({ driver, schema: { chunk } });

    // 1. where.body.search + orderBy._relevance + select._relevance
    await client.chunk.findMany({
      where: { body: { search: "quarterly" } },
      orderBy: { _relevance: { fields: ["body"], search: "quarterly" } },
      select: { id: true, _relevance: true },
      take: 5,
    });
    const relQuery = captured[0]!.query;
    expect(relQuery).toContain("@0@");
    expect(relQuery).toContain("search::score(");

    // 2. Hybrid orderBy._rank combining HNSW vector + BM25 + distinct + _score + _relevance
    await client.chunk.findMany({
      distinct: ["fileId"],
      orderBy: {
        _rank: {
          by: [
            {
              embedding: {
                _distance: {
                  to: [1, 0, 0],
                  metric: "cosine",
                  approximate: true,
                },
              },
            },
            { _relevance: { fields: ["body"], search: "quarterly" } },
          ],
          k: 60,
          candidates: 50,
        },
      },
      select: { id: true, _score: true, _relevance: true },
      take: 10,
    });
    const rankQuery = captured[1]!.query;
    expect(rankQuery).toContain("LET $__rk_0");
    expect(rankQuery).toContain("<|50,");
    expect(rankQuery).toContain("vector::magnitude(");
    expect(rankQuery).toContain("LET $__rk_1");
    expect(rankQuery).toContain("search::score(");
    expect(rankQuery).toContain("LET $__rk_fused");
    expect(rankQuery).toContain("math::sum(part) AS _score");
    expect(rankQuery).toContain("LET $__rk_dedup");
    expect(rankQuery).toContain("LET $__rk_win");
  });
});
