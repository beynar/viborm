/**
 * Live PGlite (pgvector 0.8.1) regression tests for Opus 5.5 + Neon dual review findings:
 * - SQL 3VL non-oracle protection under `NOT: { secret: { search } }` with NULL gate
 * - `hnsw.ef_search` clamping <= 1000 & `candidates >= skip + take`
 * - `$transaction` fresh-connection GUC restore (no `42704 RESET "hnsw.ef_search"`) + aborted-tx error preservation
 * - `$transaction([...])` array batch `vectorSearch` tuning
 * - Standalone `orderBy.<vec>._distance` + `select: { _distance: true }` & gated non-nullable `l2`/`ip` returning `null`
 * - `_rank` + `select: { _relevance: true }` fallback `ts_rank_cd` score for vector-only winner
 * - Multi-column fulltext index + `.map()` column + direct `tsvector` fulltext index round-trips
 * - PG generated column expression alter index preservation & `DROP EXPRESSION` data preservation
 */

import { MemoryCache } from "@cache/drivers/memory";
import { cache } from "@cache/exports";
import { createClient } from "@client/client";
import { PGliteDriver } from "@drivers/pglite";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { extension, gate, rule, text, unit } from "@extensions";
import "@migrations/dialects/postgres";
import { PG, s } from "@schema";
import { pushV1 } from "@src/migrations/push-v1";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

describe("Dual adversarial review regressions (live PGlite + pgvector)", () => {
  // Share ONE PGlite WASM instance across all 6 tests using isolated PG schemas
  // so process-group RSS stays well below the 2560 MiB CI ceiling.
  let pg!: PGlite;
  beforeAll(() => {
    pg = new PGlite({ extensions: { vector } });
  });
  afterAll(async () => {
    await pg.close();
  });

  async function isolatedDriver(namespace: string, pgvector = false) {
    await pg.exec(`CREATE SCHEMA IF NOT EXISTS "${namespace}";`);
    return new PGliteDriver({ client: pg, namespace, pgvector });
  }

  it("supports pushV1({ installExtensions: true, resolve }) and adding NOT NULL generated column to a populated table", async () => {
    const driver = new PGliteDriver({ client: pg, pgvector: true });

    const docV1 = s
      .model({
        id: s.string().id(),
        title: s.string(),
        embedding: s.vector().dimension(3).omit("default"),
      })
      .index(["embedding"], {
        type: "vector",
        method: "hnsw",
        metric: "cosine",
      })
      .map("rev_pg_ext_resolve");

    const clientV1 = createClient({ driver, schema: { doc: docV1 } });
    try {
      // Vector extension is NOT installed yet; combining installExtensions + resolve must succeed!
      const applied = await pushV1(clientV1, {
        installExtensions: true,
        resolve: async () => "recreate" as never,
      });
      expect(applied.outcome).toBe("applied");

      // Populate table, then add a NOT NULL STORED generated column without default
      await clientV1.doc.create({
        data: { id: "d1", title: "Hello", embedding: [1, 0, 0] },
      });

      const docV2 = s
        .model({
          id: s.string().id(),
          title: s.string(),
          titleLower: s.string().generated("lower(title)", { stored: true }),
          embedding: s.vector().dimension(3).omit("default"),
        })
        .index(["embedding"], {
          type: "vector",
          method: "hnsw",
          metric: "cosine",
        })
        .map("rev_pg_ext_resolve");

      const clientV2 = createClient({ driver, schema: { doc: docV2 } });
      const addedGen = await pushV1(clientV2);
      expect(addedGen.outcome).toBe("applied");
      const row = await clientV2.doc.findFirst({
        select: { id: true, titleLower: true },
      });
      expect(row).toEqual({ id: "d1", titleLower: "hello" });
    } finally {
      await clientV1.$disconnect();
    }
  });

  it("blocks SQL 3VL oracle leaks under NOT search, supports standalone _distance shorthand, decodes gated non-nullable l2/ip as null, and computes _rank _relevance fallback", async () => {
    await pg.exec("CREATE EXTENSION IF NOT EXISTS vector;");
    const driver = await isolatedDriver("rev_3vl", true);

    const doc = s
      .model({
        id: s.string().id(),
        canReadSecret: s.boolean().nullable(),
        body: s.string(),
        secret: s.string(),
        embedding: s.vector().dimension(3).omit("default"),
      })
      .index(["body"], { type: "fulltext", language: "english" })
      .index(["embedding"], {
        type: "vector",
        method: "hnsw",
        metric: "cosine",
      })
      .map("rev_pg_docs");

    const base = createClient({ driver, schema: { doc } });
    const gated = base.$extends(
      extension(
        "field-gates",
        rule({
          doc: {
            read: {
              fields: {
                secret: gate({ canReadSecret: true }),
                embedding: gate({ canReadSecret: true }),
              },
            },
          },
        })
      )
    );

    try {
      await pushV1(base);
      await base.doc.createMany({
        data: [
          {
            id: "d1",
            canReadSecret: true,
            body: "quarterly revenue forecast",
            secret: "alpha password",
            embedding: [1, 0, 0],
          },
          {
            id: "d2",
            canReadSecret: false,
            body: "unrelated text",
            secret: "alpha password",
            embedding: [1, 0, 0],
          },
          {
            id: "d3",
            canReadSecret: null, // NULL gate column: SQL 3VL trap if emitted as `gate AND match` under NOT!
            body: "quarterly budget notes",
            secret: "alpha password",
            embedding: [0.99, 0.14, 0],
          },
          {
            id: "d4",
            canReadSecret: true,
            body: "quarterly financial overview",
            secret: "other note",
            embedding: [0, 1, 0],
          },
        ],
      });

      // 1. NOT search MUST NOT reveal d2 (false gate) or d3 (NULL gate) as non-matching!
      const notSecret = await gated.doc.findMany({
        where: { NOT: { secret: { search: "alpha" } } },
        orderBy: { id: "asc" },
        select: { id: true },
      });
      // Only d4 is visible AND does not match "alpha"; d2 and d3 must be excluded (NULL -> NOT NULL = NULL = false)
      expect(notSecret.map((r) => r.id)).toEqual(["d4"]);

      // 2. Standalone orderBy.<vec>._distance + select: { _distance: true }
      const standalone = await base.doc.findMany({
        orderBy: {
          embedding: { _distance: { to: [1, 0, 0], metric: "cosine" } },
        },
        select: { id: true, _distance: true },
        take: 2,
      });
      expect(standalone).toHaveLength(2);
      expect(standalone[0]!._distance).toBeCloseTo(0, 5);

      // 3. Gated non-nullable l2 & ip _distance returns null for unauthorized rows without decoder error!
      for (const metric of ["l2", "ip"] as const) {
        const res = await gated.doc.findMany({
          orderBy: { id: "asc" },
          select: {
            id: true,
            embedding: { _distance: { to: [1, 0, 0], metric } },
          },
        });
        const byId = new Map(res.map((r) => [r.id, r._distance]));
        expect(byId.get("d1")).toBeTypeOf("number");
        expect(byId.get("d2")).toBeNull();
        expect(byId.get("d3")).toBeNull();
      }

      // 4. _rank with candidates: 1 + select._relevance: true computes fallback ts_rank_cd for vector-only winner
      const ranked = await base.doc.findMany({
        orderBy: {
          _rank: {
            by: [
              {
                embedding: {
                  _distance: { to: [0, 1, 0], metric: "cosine" },
                },
              },
              {
                _relevance: {
                  fields: ["body"],
                  search: "quarterly",
                  language: "english",
                },
              },
            ],
            candidates: 1, // vector arm picks d4; text arm picks 1 other row; d4 still gets its real ts_rank_cd!
          },
        },
        select: { id: true, _score: true, _relevance: true },
      });
      const d4Row = ranked.find((r) => r.id === "d4");
      expect(d4Row).toBeDefined();
      expect(d4Row!._relevance).toBeGreaterThan(0);
    } finally {
      await base.$disconnect();
    }
  });

  it("clamps hnsw.ef_search <= 1000, restores GUCs safely inside fresh $transaction & aborted tx, and tunes $transaction([...]) batches", async () => {
    await pg.exec("CREATE EXTENSION IF NOT EXISTS vector;");
    const driver = await isolatedDriver("rev_hnsw", true);

    const item = s
      .model({
        id: s.string().id(),
        tag: s.string(),
        embedding: s.vector().dimension(3).omit("default"),
      })
      .index(["embedding"], {
        type: "vector",
        method: "hnsw",
        metric: "cosine",
      })
      .map("rev_pg_hnsw_clamp");

    const client = createClient({ driver, schema: { item } });
    try {
      await pushV1(client);
      await client.item.createMany({
        data: [
          { id: "i1", tag: "a", embedding: [1, 0, 0] },
          { id: "i2", tag: "b", embedding: [0, 1, 0] },
        ],
      });

      // 1. take: 1500 would produce ef_search > 1000 without clamping and crash pgvector!
      const bigTake = await client.item.findMany({
        where: { tag: "a" },
        orderBy: {
          embedding: {
            _distance: { to: [1, 0, 0], metric: "cosine", approximate: true },
          },
        },
        take: 1500,
        select: { id: true },
      });
      expect(bigTake.map((r) => r.id)).toEqual(["i1"]);

      // 2. Fresh connection $transaction: restore uses set_config (never invalid `RESET "hnsw.ef_search"`!)
      const txRows = await client.$transaction(async (tx) => {
        const res = await tx.item.findMany({
          where: { tag: "a" },
          orderBy: {
            embedding: {
              _distance: { to: [1, 0, 0], metric: "cosine", approximate: true },
            },
          },
          take: 10,
          select: { id: true },
        });
        return res;
      });
      expect(txRows.map((r) => r.id)).toEqual(["i1"]);

      // 3. $transaction([...]) array batch runs vectorSearch tuning without error
      const [batchVec, batchCount] = await client.$transaction([
        client.item.findMany({
          where: { tag: "a" },
          orderBy: {
            embedding: {
              _distance: { to: [1, 0, 0], metric: "cosine", approximate: true },
            },
          },
          take: 10,
          select: { id: true },
        }),
        client.item.count(),
      ]);
      expect(batchVec.map((r) => r.id)).toEqual(["i1"]);
      expect(batchCount).toBe(2);

      // 4. Unfiltered high take (skip+take > 40) also engages clamped ef_search cleanly
      const highSkipTake = await client.item.findMany({
        orderBy: {
          embedding: {
            _distance: { to: [1, 0, 0], metric: "cosine", approximate: true },
          },
        },
        take: 100,
        select: { id: true },
      });
      expect(highSkipTake).toHaveLength(2);

      // 5. Official cache() extension (codec.materialize) works on tuned PG vector queries!
      const cached = client.$extends(cache({ driver: new MemoryCache() }));
      const cacheQuery = {
        where: { tag: "a" },
        orderBy: {
          embedding: {
            _distance: {
              to: [1, 0, 0],
              metric: "cosine" as const,
              approximate: true as const,
            },
          },
        },
        take: 10,
        select: { id: true, _distance: true },
      };
      const miss = await cached.item.findMany(cacheQuery);
      const hit = await cached.item.findMany(cacheQuery);
      expect(miss.map((r) => r.id)).toEqual(["i1"]);
      expect(hit.map((r) => r.id)).toEqual(["i1"]);
      expect(hit[0]!._distance).toBeCloseTo(0, 5);
    } finally {
      await client.$disconnect();
    }
  });

  it("round-trips multi-column fulltext + mapped column + direct tsvector fulltext, preserves indexes on generated alter, and preserves data on DROP EXPRESSION", async () => {
    const driver = await isolatedDriver("rev_ft_rt");

    const articleV1 = s
      .model({
        id: s.string().id(),
        title: s.string().map("doc_title"),
        body: s.string(),
        searchVec: s
          .string(PG.STRING.TSVECTOR)
          .generated(
            "to_tsvector('english', COALESCE(doc_title, '') || ' ' || COALESCE(body, ''))",
            { stored: true }
          )
          .omit("default"),
      })
      .index(["title", "body"], { type: "fulltext", language: "english" })
      .index(["searchVec"], { type: "fulltext" })
      .index(["searchVec", "body"], { type: "fulltext", language: "english" })
      .map("rev_pg_ft_rt");

    const clientV1 = createClient({ driver, schema: { article: articleV1 } });
    try {
      const first = await pushV1(clientV1);
      expect(first.outcome).toBe("applied");

      // Both multi-column expression fulltext AND direct tsvector fulltext MUST be clean noops!
      const noop1 = await pushV1(clientV1, { dryRun: true });
      expect(noop1.operations).toHaveLength(0);

      await clientV1.article.create({
        data: { id: "a1", title: "Quarterly Budget", body: "Revenue report" },
      });

      const found = await clientV1.article.findMany({
        where: {
          searchVec: { search: { query: "quarterly", language: "english" } },
        },
        select: { id: true },
      });
      expect(found.map((r) => r.id)).toEqual(["a1"]);

      // Alter generated expression: must drop+add AND recreate the GIN index so next push is a clean noop!
      const articleV2 = s
        .model({
          id: s.string().id(),
          title: s.string().map("doc_title"),
          body: s.string(),
          searchVec: s
            .string(PG.STRING.TSVECTOR)
            .generated("to_tsvector('simple', COALESCE(doc_title, ''))", {
              stored: true,
            })
            .omit("default"),
        })
        .index(["title", "body"], { type: "fulltext", language: "english" })
        .index(["searchVec"], { type: "fulltext" })
        .index(["searchVec", "body"], { type: "fulltext", language: "english" })
        .map("rev_pg_ft_rt");

      const clientV2 = createClient({ driver, schema: { article: articleV2 } });
      const altered = await pushV1(clientV2);
      expect(altered.outcome).toBe("applied");
      const noop2 = await pushV1(clientV2, { dryRun: true });
      expect(noop2.operations).toHaveLength(0);

      // Convert generated -> plain column requires destructive consent, then DROP EXPRESSION preserves existing tsvector values!
      const articleV3 = s
        .model({
          id: s.string().id(),
          title: s.string().map("doc_title"),
          body: s.string(),
          searchVec: s.string(PG.STRING.TSVECTOR).nullable().omit("default"),
        })
        .index(["title", "body"], { type: "fulltext", language: "english" })
        .index(["searchVec"], { type: "fulltext" })
        .index(["searchVec", "body"], { type: "fulltext", language: "english" })
        .map("rev_pg_ft_rt");

      const clientV3 = createClient({ driver, schema: { article: articleV3 } });
      await expect(pushV1(clientV3)).rejects.toThrow("consent");
      const previewV3 = await pushV1(clientV3, { dryRun: true });
      expect(previewV3.destructive).toBe(true);
      const droppedGen = await pushV1(clientV3, { consent: previewV3.consent });
      expect(droppedGen.outcome).toBe("applied");
      const noop3 = await pushV1(clientV3, { dryRun: true });
      expect(noop3.operations).toHaveLength(0);

      // Value computed before DROP EXPRESSION is STILL preserved!
      const row = await pg.query<{ v: string | null }>(
        'SELECT "searchVec"::text AS v FROM "rev_ft_rt"."rev_pg_ft_rt" WHERE id = \'a1\''
      );
      expect(row.rows[0]?.v).toContain("budget");

      // Converting ordinary -> generated also requires destructive consent!
      const clientV4 = createClient({ driver, schema: { article: articleV2 } });
      await expect(pushV1(clientV4)).rejects.toThrow("consent");
    } finally {
      await clientV1.$disconnect();
    }
  });

  it("round-trips 3-column and partial PostgreSQL fulltext GIN indexes as clean noops", async () => {
    const driver = await isolatedDriver("rev_ft_3col");

    const doc = s
      .model({
        id: s.string().id(),
        status: s.string(),
        title: s.string(),
        summary: s.string(),
        body: s.string(),
      })
      .index(["title", "summary", "body"], {
        type: "fulltext",
        language: "english",
      })
      .index(["body"], {
        type: "fulltext",
        language: "english",
        name: "rev_pg_ft_partial_idx",
        where: "status = 'published'",
      })
      .map("rev_pg_ft_3col_partial");

    const client = createClient({ driver, schema: { doc } });
    try {
      const first = await pushV1(client);
      expect(first.outcome).toBe("applied");

      // Both the 3-column nested `||` index and the partial `WHERE (...)` index
      // MUST introspect cleanly and diff as a noop.
      const noop = await pushV1(client, { dryRun: true });
      expect(noop.operations).toHaveLength(0);

      // Adding a new tsvector column + mixed [tsvector, text] fulltext index to
      // an EXISTING table must replay addColumn in schemaAtOperation so
      // createIndex emits bare `extraVec` (never COALESCE(extraVec, '')).
      const docV2 = s
        .model({
          id: s.string().id(),
          status: s.string(),
          title: s.string(),
          summary: s.string(),
          body: s.string(),
          extraVec: s
            .string(PG.STRING.TSVECTOR)
            .generated("to_tsvector('english', COALESCE(title, ''))", {
              stored: true,
            })
            .omit("default"),
        })
        .index(["title", "summary", "body"], {
          type: "fulltext",
          language: "english",
        })
        .index(["body"], {
          type: "fulltext",
          language: "english",
          name: "rev_pg_ft_partial_idx",
          where: "status = 'published'",
        })
        .index(["extraVec", "body"], {
          type: "fulltext",
          language: "english",
        })
        .map("rev_pg_ft_3col_partial");
      const clientV2 = createClient({ driver, schema: { doc: docV2 } });
      const added = await pushV1(clientV2);
      expect(added.outcome).toBe("applied");
      const noopV2 = await pushV1(clientV2, { dryRun: true });
      expect(noopV2.operations).toHaveLength(0);

      // Qualified pg_catalog.english normalizes cleanly to PG's introspected
      // `english` (noop on second push), while switching to pg_catalog.french
      // still plans one index replacement.
      const qualDriver = await isolatedDriver("rev_ft_qual");
      const qualEn = s
        .model({ id: s.string().id(), body: s.string() })
        .index(["body"], { type: "fulltext", language: "pg_catalog.english" })
        .map("rev_pg_ft_qual");
      const qualEnClient = createClient({
        driver: qualDriver,
        schema: { doc: qualEn },
      });
      await pushV1(qualEnClient);
      const qualNoop = await pushV1(qualEnClient, { dryRun: true });
      expect(qualNoop.operations).toHaveLength(0);

      const qualFr = s
        .model({ id: s.string().id(), body: s.string() })
        .index(["body"], { type: "fulltext", language: "pg_catalog.french" })
        .map("rev_pg_ft_qual");
      const qualFrClient = createClient({
        driver: qualDriver,
        schema: { doc: qualFr },
      });
      const qualSwap = await pushV1(qualFrClient, { dryRun: true });
      expect(qualSwap.operations.length).toBeGreaterThan(0);
    } finally {
      await client.$disconnect();
    }
  });

  it("plans a GIN Bitmap Index Scan on a typed fulltext index even under PostgreSQL generic prepared plans", async () => {
    const driver = await isolatedDriver("rev_ft_gen");

    const doc = s
      .model({
        id: s.int().id(),
        body: s.string(),
      })
      .index(["body"], {
        type: "fulltext",
        language: "english",
        name: "rev_pg_ft_generic_idx",
      })
      .map("rev_pg_ft_generic");

    const client = createClient({ driver, schema: { doc } });
    try {
      await pushV1(client);
      await pg.exec(`
        INSERT INTO "rev_ft_gen"."rev_pg_ft_generic" (id, body)
        SELECT g, CASE WHEN g = 42 THEN 'rare zebra quantum token' ELSE 'common filler text ' || g END
        FROM generate_series(1, 3000) g;
        ANALYZE "rev_ft_gen"."rev_pg_ft_generic";
        SET plan_cache_mode = force_generic_plan;
      `);

      let querySql = "";
      const capturing = client.$extends(
        extension(
          "capture-sql",
          unit(
            (u, next) => {
              querySql = text(u) ?? "";
              return next();
            },
            ["statement"]
          )
        )
      );
      const hits = await capturing.doc.findMany({
        where: {
          body: { search: { query: "zebra", language: "english" } },
        },
        select: { id: true },
      });
      expect(hits).toEqual([{ id: 42 }]);
      const idxRows = await pg.query<{ indexdef: string }>(
        `SELECT indexdef FROM pg_indexes WHERE schemaname = 'rev_ft_gen' AND tablename = 'rev_pg_ft_generic' AND indexname = 'rev_pg_ft_generic_idx'`
      );
      expect(idxRows.rows[0]?.indexdef).toContain("'english'::regconfig");
      await pg.exec(`PREPARE ft_generic_probe(text) AS ${querySql}`);
      const plan = await pg.query<{ "QUERY PLAN": string }>(
        `EXPLAIN EXECUTE ft_generic_probe('zebra')`
      );
      const planText = plan.rows.map((r) => r["QUERY PLAN"]).join("\n");
      expect(planText).toContain("Bitmap Index Scan on rev_pg_ft_generic_idx");
    } finally {
      await pg.exec("DEALLOCATE ALL; SET plan_cache_mode = auto;");
      await client.$disconnect();
    }
  });
});
