/**
 * Phase 3: Live PGlite + SQL-shape tests for Hybrid RRF (`orderBy._rank`):
 * 1. Fractional `_score` (float8 arithmetic, no integer division), deterministic
 *    order stability (`_score DESC, pk ASC`), `select._distance: true` with
 *    COALESCE fallback for text-only hits, `select._relevance: true`, weighted
 *    arms, `skip`/`take`, `distinct`, and compound PKs.
 * 2. Zero-vector `NaN` exclusion under `metric: "cosine"`.
 * 3. Selective permissions (~1–2.5% visibility with HNSW index) verifying
 *    `hnsw.ef_search` + `hnsw.iterative_scan` prevents HNSW starvation.
 * 4. Read-gated field non-oracle protection in `_rank` (both vector & text arms).
 * 5. Pyxel-shaped recursive `upTree` permission + 2-arm `_rank` + `distinct` +
 *    `$access` + `include` emitting ONE top-level `WITH RECURSIVE` and staying
 *    well within the `<= 256` relation budget.
 * 6. `$transaction` GUC save/restore isolation + `NeonHTTPDriver`-style batch
 *    preamble dispatch + MySQL SQL shape (`ROW_NUMBER() OVER (ORDER BY _d, _k0)`).
 * 7. Validation refusals (`cursor`, negative `take`, mixed `orderBy`, empty `by`,
 *    mismatched `weights`, `select._score` without `_rank`, `select._distance: true`
 *    without a single vector arm).
 */

import { createClient } from "@client/client";
import { PGliteDriver } from "@drivers/pglite";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { extension } from "@extensions/extension";
import { accepts, arg, args, gate, rule } from "@extensions/index";
import "@migrations/dialects/postgres";
import { s } from "@schema";
import { pushV1 } from "@src/migrations/push-v1";
import { permissions } from "@src/permissions";
import { ScriptedDriver } from "@tests/fixtures/drivers/scripted";
import v from "@validation/primitives/v";
import { describe, expect, it } from "vitest";

const DOUBLE_WITH_RE = /\)\s*WITH\b/i;
const CURSOR_RE = /cursor/i;
const NEGATIVE_TAKE_RE = /negative|take/i;
const WEIGHTS_RE = /weights/i;

const countSqlRelations = (sqlText: string): number =>
  (sqlText.match(/\b(?:FROM|JOIN)\b/gi) ?? []).length;

describe("Phase 3: Hybrid RRF (orderBy._rank), permissions, distinct & iterative_scan", () => {
  it("computes float8 RRF _score, supports _distance/_relevance shorthand, weights, skip/take, distinct, compound PKs, and excludes zero-vector NaN", async () => {
    const pg = new PGlite({ extensions: { vector } });
    await pg.exec("CREATE EXTENSION vector;");
    const driver = new PGliteDriver({ client: pg, pgvector: true });

    const chunk = s
      .model({
        tenantId: s.string(),
        chunkNo: s.int(),
        fileId: s.string(),
        content: s.string(),
        embedding: s.vector().dimension(3).omit("default"),
      })
      .id(["tenantId", "chunkNo"])
      .index(["embedding"], {
        type: "vector",
        method: "hnsw",
        metric: "cosine",
      })
      .index(["content"], { type: "fulltext", language: "english" })
      .map("p3_chunks");

    const client = createClient({ driver, schema: { chunk } });
    try {
      await pushV1(client);

      await client.chunk.createMany({
        data: [
          // c1: strong match in BOTH vector ([1,0,0]) and full-text ("quarterly budget")
          {
            tenantId: "t1",
            chunkNo: 1,
            fileId: "f1",
            content: "quarterly budget forecast report",
            embedding: [1, 0, 0],
          },
          // c2: strong vector match ([0.98, 0.2, 0]), NO text match ("budget")
          {
            tenantId: "t1",
            chunkNo: 2,
            fileId: "f1",
            content: "engineering architecture diagram",
            embedding: [0.98, 0.2, 0],
          },
          // c3: strong text match ("budget budget budget"), weak orthogonal vector ([0,1,0])
          {
            tenantId: "t1",
            chunkNo: 3,
            fileId: "f2",
            content: "budget budget budget overview",
            embedding: [0, 1, 0],
          },
          // c4: ZERO vector ([0,0,0]) -> cosine distance is NaN; no text match -> must be EXCLUDED!
          {
            tenantId: "t1",
            chunkNo: 4,
            fileId: "f3",
            content: "unrelated cooking recipe",
            embedding: [0, 0, 0],
          },
          // c5: ZERO vector ([0,0,0]) WITH text match -> gets ONLY text arm score (no spurious vector rank!)
          {
            tenantId: "t1",
            chunkNo: 5,
            fileId: "f4",
            content: "budget memo",
            embedding: [0, 0, 0],
          },
        ],
      });

      const hits = await client.chunk.findMany({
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
              {
                _relevance: {
                  fields: ["content"],
                  search: "budget",
                  language: "english",
                },
              },
            ],
            k: 60,
            candidates: 20,
          },
        },
        select: {
          tenantId: true,
          chunkNo: true,
          fileId: true,
          _score: true,
          _distance: true,
          _relevance: true,
        },
        take: 10,
      });

      // c4 (zero vector + no text match) MUST be excluded (no NaN score!)
      expect(hits.map((h) => h.chunkNo)).not.toContain(4);

      // c1 matched rank 1 in vector and top in text -> MUST be #1 with fractional float8 score
      expect(hits[0]!.chunkNo).toBe(1);
      expect(hits[0]!._score).toBeGreaterThan(0);
      expect(hits[0]!._score).toBeLessThan(1);
      // Float8 check: rank 1 in vector (1/61) + rank <=3 in text (>= 1/63) > 0.03
      expect(hits[0]!._score).toBeGreaterThan(0.03);
      expect(hits[0]!._distance).toBeCloseTo(0, 5);
      expect(hits[0]!._relevance).toBeGreaterThan(0);

      // Strictly non-increasing _score order
      for (let i = 1; i < hits.length; i++) {
        expect(hits[i - 1]!._score).toBeGreaterThanOrEqual(hits[i]!._score);
      }

      // c5 (zero vector + text hit): _distance is null (cosine NaN -> NULLIF),
      // _score equals ONLY its text-arm RRF contribution (strictly < 1/60)
      const c5 = hits.find((h) => h.chunkNo === 5);
      expect(c5).toBeDefined();
      expect(c5!._distance).toBeNull();
      expect(c5!._score).toBeLessThanOrEqual(1 / 61 + 1e-9);
      expect(c5!._relevance).toBeGreaterThan(0);

      // c2 (vector-only hit): _relevance falls back to 0, _distance is small
      const c2 = hits.find((h) => h.chunkNo === 2);
      expect(c2).toBeDefined();
      expect(c2!._relevance).toBe(0);
      expect(c2!._distance).toBeGreaterThan(0);
      expect(c2!._distance).toBeLessThan(0.1);

      // distinct: ["fileId"] keeps only the highest-scoring chunk per file (c1 for f1, drops c2!)
      const deduped = await client.chunk.findMany({
        distinct: ["fileId"],
        orderBy: {
          _rank: {
            by: [
              {
                embedding: {
                  _distance: { to: [1, 0, 0], metric: "cosine" },
                },
              },
              {
                _relevance: {
                  fields: ["content"],
                  search: "budget",
                  language: "english",
                },
              },
            ],
            k: 60,
          },
        },
        select: { chunkNo: true, fileId: true, _score: true },
        take: 10,
      });
      const fileIds = deduped.map((r) => r.fileId);
      expect(new Set(fileIds).size).toBe(fileIds.length);
      expect(deduped.find((r) => r.fileId === "f1")?.chunkNo).toBe(1);

      // skip + take pagination over distinct results
      const page2 = await client.chunk.findMany({
        distinct: ["fileId"],
        orderBy: {
          _rank: {
            by: [
              {
                embedding: {
                  _distance: { to: [1, 0, 0], metric: "cosine" },
                },
              },
              {
                _relevance: {
                  fields: ["content"],
                  search: "budget",
                  language: "english",
                },
              },
            ],
            k: 60,
          },
        },
        select: { chunkNo: true, fileId: true, _score: true },
        skip: 1,
        take: 2,
      });
      expect(page2).toEqual(deduped.slice(1, 3));

      // Weights: heavy text weight (10x) pushes c3 (triple "budget") above c2 (vector-only)
      const textHeavy = await client.chunk.findMany({
        orderBy: {
          _rank: {
            by: [
              {
                embedding: {
                  _distance: { to: [1, 0, 0], metric: "cosine" },
                },
              },
              {
                _relevance: {
                  fields: ["content"],
                  search: "budget",
                  language: "english",
                },
              },
            ],
            weights: [1, 10],
            k: 60,
          },
        },
        select: { chunkNo: true, _score: true },
      });
      const idxC3 = textHeavy.findIndex((r) => r.chunkNo === 3);
      const idxC2 = textHeavy.findIndex((r) => r.chunkNo === 2);
      expect(idxC3).toBeGreaterThanOrEqual(0);
      expect(idxC3).toBeLessThan(idxC2);
    } finally {
      await client.$disconnect();
    }
  });

  it("prevents HNSW starvation under selective permissions (~2.5% visibility, take: 25 returns all 25) and isolates GUCs inside $transaction", async () => {
    const pg = new PGlite({ extensions: { vector } });
    await pg.exec("CREATE EXTENSION vector;");
    const driver = new PGliteDriver({ client: pg, pgvector: true });

    const doc = s
      .model({
        id: s.int().id(),
        ownerId: s.string(),
        body: s.string(),
        embedding: s.vector().dimension(3).omit("default"),
      })
      .index(["embedding"], {
        type: "vector",
        method: "hnsw",
        metric: "l2",
        m: 8,
        efConstruction: 32,
      })
      .map("p3_selective_docs");

    const baseClient = createClient({ driver, schema: { doc } });
    try {
      await pushV1(baseClient);

      // Insert 1000 rows: 975 owned by "other" (placed CLOSER to [1,0,0]),
      // and 25 owned by "alice" (placed FURTHER from [1,0,0], so naive HNSW
      // without iterative_scan + elevated ef_search would starve!).
      const rows: {
        id: number;
        ownerId: string;
        body: string;
        embedding: number[];
      }[] = [];
      for (let i = 1; i <= 975; i++) {
        rows.push({
          id: i,
          ownerId: "other",
          body: "noise document",
          embedding: [1 - i * 0.0001, i * 0.0001, 0],
        });
      }
      for (let i = 1; i <= 25; i++) {
        rows.push({
          id: 1000 + i,
          ownerId: "alice",
          body: "alice confidential report",
          embedding: [0, 0.5 + i * 0.01, 1],
        });
      }
      await baseClient.doc.createMany({ data: rows });
      await pg.exec("ANALYZE p3_selective_docs;");

      const secured = baseClient.$extends(
        permissions({
          actor: v.object({ userId: v.string() }),
          models: {
            doc: {
              actions: { read: [] },
              read: { ownerId: { actor: "userId" } },
            },
          },
        } as never)
      );

      // Force index scan so HNSW is genuinely exercised
      await pg.exec("SET enable_seqscan = off;");
      const results = await (
        secured.$as({ userId: "alice" } as never) as any
      ).doc.findMany({
        orderBy: {
          embedding: {
            _distance: { to: [1, 0, 0], metric: "l2", approximate: true },
          },
        },
        select: { id: true, ownerId: true },
        take: 25,
      });
      await pg.exec("SET enable_seqscan = on;");

      expect(results).toHaveLength(25);
      expect(
        results.every((r: { ownerId: string }) => r.ownerId === "alice")
      ).toBe(true);

      // Also verify _rank returns all 25 authorized rows without starvation
      await pg.exec("SET enable_seqscan = off;");
      const ranked = await (
        secured.$as({ userId: "alice" } as never) as any
      ).doc.findMany({
        orderBy: {
          _rank: {
            by: [
              {
                embedding: {
                  _distance: {
                    to: [1, 0, 0],
                    metric: "l2",
                    approximate: true,
                  },
                },
              },
              {
                _relevance: {
                  fields: ["body"],
                  search: "confidential",
                },
              },
            ],
          },
        },
        select: { id: true, _score: true },
        take: 25,
      });
      await pg.exec("SET enable_seqscan = on;");

      expect(ranked).toHaveLength(25);

      // Transaction isolation: settings inside $transaction must be restored
      // right after the approximate query — zero leakage to subsequent queries!
      await baseClient.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT set_config('hnsw.ef_search', '42', true)`;
        await tx.$executeRaw`SELECT set_config('hnsw.iterative_scan', 'off', true)`;

        await tx.doc.findMany({
          where: { ownerId: "alice" },
          orderBy: {
            embedding: {
              _distance: { to: [1, 0, 0], metric: "l2", approximate: true },
            },
          },
          select: { id: true },
          take: 10,
        });

        const after = await tx.$queryRaw<{ ef: string; iter: string }>`
          SELECT current_setting('hnsw.ef_search', true) AS ef,
                 current_setting('hnsw.iterative_scan', true) AS iter
        `;
        expect(after[0]?.ef).toBe("42");
        expect(after[0]?.iter).toBe("off");
      });
    } finally {
      await baseClient.$disconnect();
    }
  });

  it("enforces read-gated field non-oracle protection in both vector and relevance arms of _rank", async () => {
    const pg = new PGlite({ extensions: { vector } });
    await pg.exec("CREATE EXTENSION vector;");
    const driver = new PGliteDriver({ client: pg, pgvector: true });

    const secretDoc = s
      .model({
        id: s.string().id(),
        ownerId: s.string(),
        snippet: s.string(),
        embedding: s.vector().dimension(3).omit("default"),
      })
      .map("p3_gated_docs");

    const baseClient = createClient({ driver, schema: { secretDoc } });
    try {
      await pushV1(baseClient);

      await baseClient.secretDoc.createMany({
        data: [
          {
            id: "alice-doc",
            ownerId: "alice",
            snippet: "top secret merger merger merger",
            embedding: [1, 0, 0],
          },
          {
            id: "bob-doc",
            ownerId: "bob",
            snippet: "bob ordinary merger note",
            embedding: [0, 1, 0],
          },
        ],
      });

      const secured = baseClient.$extends(
        extension(
          "test.gatedRank",
          args({ userId: accepts(v.string()) }),
          rule({
            secretDoc: {
              read: {
                where: {},
                fields: {
                  snippet: gate({ ownerId: arg("userId") }),
                  embedding: gate({ ownerId: arg("userId") }),
                },
              },
            },
          } as never)
        )
      );

      // Bob queries for Alice's exact vector and exact keyword:
      // Alice's row must NOT appear in ranked results (zero rank/score oracle)!
      const bobHits = await (
        secured.secretDoc.findMany as unknown as (
          args: Record<string, unknown>
        ) => Promise<{ id: string }[]>
      )({
        userId: "bob",
        orderBy: {
          _rank: {
            by: [
              {
                embedding: {
                  _distance: { to: [1, 0, 0], metric: "cosine" },
                },
              },
              {
                _relevance: {
                  fields: ["snippet"],
                  search: "merger",
                },
              },
            ],
          },
        },
        select: { id: true, _score: true, _distance: true, _relevance: true },
      });
      expect(bobHits.map((r: { id: string }) => r.id)).toEqual(["bob-doc"]);

      // Charlie owns nothing -> zero hits
      const charlieHits = await (
        secured.secretDoc.findMany as unknown as (
          args: Record<string, unknown>
        ) => Promise<{ id: string }[]>
      )({
        userId: "charlie",
        orderBy: {
          _rank: {
            by: [
              {
                embedding: {
                  _distance: { to: [1, 0, 0], metric: "cosine" },
                },
              },
              {
                _relevance: {
                  fields: ["snippet"],
                  search: "merger",
                },
              },
            ],
          },
        },
        select: { id: true, _score: true },
      });
      expect(charlieHits).toEqual([]);
    } finally {
      await baseClient.$disconnect();
    }
  });

  it("emits ONE top-level WITH RECURSIVE within <= 256 relation budget for Pyxel-shaped recursive permissions + 2-arm _rank + distinct + $access + include", async () => {
    const folder = s
      .model({
        id: s.string().id(),
        ownerId: s.string(),
        parentId: s.string().nullable(),
        parent: s
          .toOne(() => folder)
          .fields("parentId")
          .references("id"),
        children: s.toMany(() => folder),
        files: s.toMany(() => file),
      })
      .map("p3_folders");

    const file = s
      .model({
        id: s.string().id(),
        title: s.string(),
        folderId: s.string(),
        folder: s
          .toOne(() => folder)
          .fields("folderId")
          .references("id"),
        chunks: s.toMany(() => fileChunk),
      })
      .map("p3_files");

    const fileChunk = s
      .model({
        id: s.string().id(),
        fileId: s.string(),
        text: s.string(),
        embedding: s.vector().dimension(3).omit("default"),
        file: s
          .toOne(() => file)
          .fields("fileId")
          .references("id"),
      })
      .map("p3_file_chunks");

    const policy = permissions({
      actor: v.object({ userId: v.string() }),
      models: {
        folder: {
          actions: { read: [] },
          read: {
            parent: {
              recurse: { depth: false },
              self: true,
              some: { ownerId: { actor: "userId" } },
            },
          },
        },
        file: {
          actions: { read: [], edit: [] },
          read: {
            folder: {
              parent: {
                recurse: { depth: false },
                self: true,
                some: { ownerId: { actor: "userId" } },
              },
            },
          },
          edit: {
            folder: { ownerId: { actor: "userId" } },
          },
        },
        fileChunk: {
          actions: { read: [], delete: [] },
          read: {
            file: {
              folder: {
                parent: {
                  recurse: { depth: false },
                  self: true,
                  some: { ownerId: { actor: "userId" } },
                },
              },
            },
          },
          delete: {
            file: { folder: { ownerId: { actor: "userId" } } },
          },
        },
      },
    } as never);

    // 1. Inspect SQL on ScriptedDriver: single top-level WITH RECURSIVE & <= 256 relations
    const scripted = new ScriptedDriver("postgresql");
    (scripted as any).adapter = new PGliteDriver({ pgvector: true }).adapter;
    const scriptedDb = createClient({
      driver: scripted,
      schema: { folder, file, fileChunk },
    }).$extends(policy);

    await (
      scriptedDb.$as({ userId: "alice" } as never) as any
    ).fileChunk.findMany({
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
            {
              _relevance: {
                fields: ["text"],
                search: "budget",
                language: "english",
              },
            },
          ],
        },
      },
      select: {
        id: true,
        text: true,
        _score: true,
        $access: ["delete"],
        file: { select: { id: true, title: true } },
      },
      take: 10,
    });

    const mainSql = scripted.sent
      .map((s) => s.sql)
      .find((s) => s.includes("__rk_fused"))!;
    expect(mainSql).toBeDefined();
    // ONE top-level WITH (never chained `WITH ... ) WITH ...`)
    expect(mainSql.trimStart().startsWith("WITH ")).toBe(true);
    expect(mainSql).not.toMatch(DOUBLE_WITH_RE);
    // Raw arms materialized on PG
    expect(mainSql).toContain("AS MATERIALIZED (");
    // Well within Neki / PlanetScale 256-relation budget
    expect(countSqlRelations(mainSql)).toBeLessThanOrEqual(256);

    // Force hoisting via tight relation budget -> verifies #sharingBodies
    // merges hoisted WITH RECURSIVE + RRF tail CTEs into ONE single WITH RECURSIVE!
    const tightScripted = new ScriptedDriver("postgresql");
    const tightAdapter = Object.create(
      new PGliteDriver({ pgvector: true }).adapter
    );
    tightAdapter.capabilities = {
      ...tightAdapter.capabilities,
      relationsPerStatement: 8,
    };
    (tightScripted as any).adapter = tightAdapter;
    const tightDb = createClient({
      driver: tightScripted,
      schema: { folder, file, fileChunk },
    }).$extends(policy);
    await (tightDb.$as({ userId: "alice" } as never) as any).fileChunk.findMany(
      {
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
              {
                _relevance: {
                  fields: ["text"],
                  search: "budget",
                  language: "english",
                },
              },
            ],
          },
        },
        select: {
          id: true,
          _score: true,
          $access: ["delete"],
          file: { select: { id: true, title: true } },
        },
        take: 10,
      }
    );
    const hoistedSql = tightScripted.sent
      .map((s) => s.sql)
      .find((s) => s.includes("__rk_fused"))!;
    expect(hoistedSql.trimStart().startsWith("WITH RECURSIVE ")).toBe(true);
    expect(hoistedSql).not.toMatch(DOUBLE_WITH_RE);
    expect(
      (hoistedSql.match(/\bWITH\s+(?:RECURSIVE\s+)?/gi) ?? []).length
    ).toBe(1);

    // 2. Also execute live on PGlite to prove the generated SQL runs cleanly end-to-end!
    const pg = new PGlite({ extensions: { vector } });
    await pg.exec("CREATE EXTENSION vector;");
    const pgDriver = new PGliteDriver({ client: pg, pgvector: true });
    const liveDb = createClient({
      driver: pgDriver,
      schema: { folder, file, fileChunk },
    });
    const liveSecured = liveDb.$extends(policy);
    try {
      await pushV1(liveDb);
      await liveDb.folder.create({
        data: { id: "root-a", ownerId: "alice", parentId: null },
      });
      await liveDb.folder.create({
        data: { id: "child-a", ownerId: "bob", parentId: "root-a" },
      });
      await liveDb.folder.create({
        data: { id: "root-b", ownerId: "bob", parentId: null },
      });
      await liveDb.file.createMany({
        data: [
          { id: "file-a", title: "Alice Nested Budget", folderId: "child-a" },
          { id: "file-b", title: "Bob Private Budget", folderId: "root-b" },
        ],
      });
      await liveDb.fileChunk.createMany({
        data: [
          {
            id: "ck-1",
            fileId: "file-a",
            text: "annual budget summary",
            embedding: [1, 0, 0],
          },
          {
            id: "ck-2",
            fileId: "file-a",
            text: "budget appendix",
            embedding: [0.9, 0.1, 0],
          },
          {
            id: "ck-3",
            fileId: "file-b",
            text: "secret budget figures",
            embedding: [1, 0, 0],
          },
        ],
      });

      const liveHits = await (
        liveSecured.$as({ userId: "alice" } as never) as any
      ).fileChunk.findMany({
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
              {
                _relevance: {
                  fields: ["text"],
                  search: "budget",
                  language: "english",
                },
              },
            ],
          },
        },
        select: {
          id: true,
          _score: true,
          $access: ["delete"],
          file: { select: { id: true, title: true } },
        },
        take: 10,
      });

      // Alice inherits read via root-a -> child-a, deduped to 1 chunk for file-a,
      // file-b excluded, and $access.delete is false (folder owner is bob, not alice)!
      expect(liveHits).toHaveLength(1);
      expect(liveHits[0]!.id).toBe("ck-1");
      expect(liveHits[0]!.file).toEqual({
        id: "file-a",
        title: "Alice Nested Budget",
      });
      expect(liveHits[0]!.$access).toEqual({ delete: false });
      expect(liveHits[0]!._score).toBeGreaterThan(0);
    } finally {
      await liveDb.$disconnect();
    }
  });

  it("emits deterministic ROW_NUMBER() OVER (ORDER BY ...) on MySQL and uses _executeBatch preamble on stateless batch drivers", async () => {
    const item = s
      .model({
        id: s.string().id(),
        title: s.string(),
        embedding: s.vector().dimension(3).omit("default"),
      })
      .map("p3_items");

    // 1. MySQL SQL shape: explicit ORDER BY inside ROW_NUMBER(), DOUBLE cast, no AS MATERIALIZED
    const mysqlDriver = new ScriptedDriver("mysql");
    const mysqlClient = createClient({ driver: mysqlDriver, schema: { item } });
    await mysqlClient.item.findMany({
      orderBy: {
        _rank: {
          by: [
            { _relevance: { fields: ["title"], search: "budget" } },
            { title: "asc" },
          ],
        },
      },
      select: { id: true, _score: true },
      take: 5,
    });
    const mysqlSql = mysqlDriver.sent[0]!.sql;
    expect(mysqlSql).toContain("ROW_NUMBER() OVER (ORDER BY");
    expect(mysqlSql).toContain("AS DOUBLE");
    expect(mysqlSql).not.toContain("AS MATERIALIZED");

    // 2. Stateless batch driver (supportsTransactions=false, supportsBatch=true, like NeonHTTPDriver)
    const batchDriver = new ScriptedDriver("postgresql");
    Object.defineProperty(batchDriver, "supportsTransactions", {
      value: false,
    });
    Object.defineProperty(batchDriver, "supportsBatch", { value: true });
    // Enable pgvector search tuning on the scripted PG adapter before creating client
    const tunedAdapter = new PGliteDriver({ pgvector: true }).adapter;
    (batchDriver as any).adapter = tunedAdapter;
    const pgClient = createClient({ driver: batchDriver, schema: { item } });

    const executedBatches: string[][] = [];
    const origBatch = batchDriver._executeBatch.bind(batchDriver);
    (batchDriver as any)._executeBatch = async (
      queries: { sql: string; params?: unknown[] }[],
      ...rest: unknown[]
    ) => {
      executedBatches.push(queries.map((q) => q.sql));
      return (
        origBatch as unknown as (
          q: unknown,
          ...r: unknown[]
        ) => Promise<unknown>
      )(queries, ...rest);
    };

    await pgClient.item.findMany({
      where: { title: "hello" },
      orderBy: {
        embedding: {
          _distance: { to: [1, 0, 0], metric: "cosine", approximate: true },
        },
      },
      select: { id: true },
      take: 5,
    });
    expect(executedBatches).toHaveLength(1);
    expect(
      executedBatches[0]!.some((q) => q.includes("set_config('hnsw.ef_search'"))
    ).toBe(true);
    expect(
      executedBatches[0]!.some((q) =>
        q.includes("set_config('hnsw.iterative_scan'")
      )
    ).toBe(true);
  });

  it("refuses invalid _rank and scoring projection combinations at validation time", async () => {
    const doc = s
      .model({
        id: s.string().id(),
        title: s.string(),
        embedding: s.vector().dimension(3).omit("default"),
      })
      .map("p3_invalid_docs");

    const driver = new ScriptedDriver("postgresql");
    const client = createClient({ driver, schema: { doc } });

    const validRank = {
      _rank: {
        by: [{ _relevance: { fields: ["title"] as const, search: "hello" } }],
      },
    };

    // 1. cursor with _rank
    await expect(
      client.doc.findMany({
        cursor: { id: "d1" },
        orderBy: validRank,
        select: { id: true },
      })
    ).rejects.toThrow(CURSOR_RE);

    // 2. negative take with _rank
    await expect(
      client.doc.findMany({
        take: -5,
        orderBy: validRank,
        select: { id: true },
      })
    ).rejects.toThrow(NEGATIVE_TAKE_RE);

    // 3. mixing _rank with another orderBy item
    await expect(
      client.doc.findMany({
        orderBy: [validRank, { id: "asc" }],
        select: { id: true },
      })
    ).rejects.toThrow("_rank");

    // 4. empty by array
    await expect(
      client.doc.findMany({
        orderBy: { _rank: { by: [] } },
        select: { id: true },
      })
    ).rejects.toThrow();

    // 5. mismatched weights length
    await expect(
      client.doc.findMany({
        orderBy: {
          _rank: {
            by: [{ _relevance: { fields: ["title"], search: "hello" } }],
            weights: [1, 2],
          },
        },
        select: { id: true },
      })
    ).rejects.toThrow(WEIGHTS_RE);

    // 6. select._score without orderBy._rank
    await expect(
      client.doc.findMany({
        // @ts-expect-error select._score requires orderBy._rank
        select: { id: true, _score: true },
      })
    ).rejects.toThrow("_score");

    // 7. select._distance: true without a single vector arm in orderBy._rank
    await expect(
      client.doc.findMany({
        orderBy: validRank,
        select: { id: true, _distance: true },
      })
    ).rejects.toThrow("_distance");
  });
});
