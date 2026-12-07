/**
 * Phase 1: Live PGlite pgvector tests for:
 * - PG.VECTOR.HALFVEC DDL & queries
 * - metric: "ip" (<#>) exact & approximate ordering + select._distance
 * - typed `.index(["embedding"], { type: "vector", method, metric, m, efConstruction })`
 *   push + introspection round-trip (idempotent second push + diff on tuning change)
 * - read-gated vector field non-oracle protection (select + approximate orderBy)
 */

import { createClient } from "@client/client";
import { PGliteDriver } from "@drivers/pglite";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { extension } from "@extensions/extension";
import { accepts, arg, args, gate, rule } from "@extensions/index";
import { s } from "@schema";
import { PG } from "@schema/scalars/native-types";
import { pushV1 } from "@src/migrations/push-v1";
import v from "@validation/primitives/v";
import { describe, expect, it } from "vitest";

describe("Phase 1: PGlite pgvector halfvec, ip metric, typed vector index & read-gates", () => {
  it("pushes typed HNSW halfvec index, round-trips idempotently, diffs tuning changes, and queries l2/cosine/ip with omit('default')", async () => {
    const pg = new PGlite({ extensions: { vector } });
    await pg.exec("CREATE EXTENSION vector;");
    const driver = new PGliteDriver({ client: pg, pgvector: true });

    const chunkV1 = s
      .model({
        id: s.string().id(),
        label: s.string(),
        embedding: s.vector(PG.VECTOR.HALFVEC).dimension(3).omit("default"),
      })
      .index(["embedding"], {
        type: "vector",
        method: "hnsw",
        metric: "ip",
        m: 16,
        efConstruction: 64,
      })
      .map("chunks");

    const client = createClient({ driver, schema: { chunk: chunkV1 } });

    // 1. Push creates halfvec(3) column + HNSW index with halfvec_ip_ops + reloptions
    const first = await pushV1(client);
    expect(first.outcome).toBe("applied");

    const colType = await pg.query<{ formatted: string }>(
      "SELECT format_type(a.atttypid, a.atttypmod) AS formatted FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid WHERE c.relname = 'chunks' AND a.attname = 'embedding'"
    );
    expect(colType.rows[0]?.formatted).toBe("halfvec(3)");

    const idxInfo = await pg.query<{
      amname: string;
      opcname: string;
      reloptions: string[] | null;
    }>(
      "SELECT am.amname, opc.opcname, i.reloptions FROM pg_index ix JOIN pg_class i ON i.oid = ix.indexrelid JOIN pg_am am ON am.oid = i.relam JOIN pg_opclass opc ON opc.oid = ix.indclass[0] WHERE i.relname = 'chunks_embedding_idx'"
    );
    expect(idxInfo.rows[0]).toEqual({
      amname: "hnsw",
      opcname: "halfvec_ip_ops",
      reloptions: ["m=16", "ef_construction=64"],
    });

    // 2. Second push is a clean noop (introspection round-trip!)
    const second = await pushV1(client);
    expect(second.outcome).toBe("noop");

    // 3. Changing metric/m triggers index recreation cleanly
    const chunkV2 = s
      .model({
        id: s.string().id(),
        label: s.string(),
        embedding: s.vector(PG.VECTOR.HALFVEC).dimension(3).omit("default"),
      })
      .index(["embedding"], {
        type: "vector",
        method: "hnsw",
        metric: "cosine",
        m: 8,
        efConstruction: 32,
      })
      .map("chunks");
    const clientV2 = createClient({ driver, schema: { chunk: chunkV2 } });
    const third = await pushV1(clientV2);
    expect(third.outcome).toBe("applied");
    const fourth = await pushV1(clientV2);
    expect(fourth.outcome).toBe("noop");

    // 4. Insert halfvec rows and query with metric: "ip" (ascending = highest inner product!)
    await clientV2.chunk.create({
      data: { id: "c1", label: "low-ip", embedding: [1, 0, 0] },
    });
    await clientV2.chunk.create({
      data: { id: "c2", label: "high-ip", embedding: [10, 0, 0] },
    });
    await clientV2.chunk.create({
      data: { id: "c3", label: "neg-ip", embedding: [-5, 0, 0] },
    });

    // Default findMany omits embedding thanks to .omit("default")
    const defaultRows = await clientV2.chunk.findMany({
      orderBy: { id: "asc" },
    });
    expect(defaultRows).toEqual([
      { id: "c1", label: "low-ip" },
      { id: "c2", label: "high-ip" },
      { id: "c3", label: "neg-ip" },
    ]);

    // ip metric: <#> returns negative inner product, so ASC puts [10,0,0] (-10) first!
    const ipRows = await clientV2.chunk.findMany({
      orderBy: { embedding: { _distance: { to: [1, 0, 0], metric: "ip" } } },
      select: {
        id: true,
        label: true,
        embedding: { _distance: { to: [1, 0, 0], metric: "ip" } },
      },
    });
    expect(ipRows.map((r) => r.id)).toEqual(["c2", "c1", "c3"]);
    expect(ipRows[0]!._distance).toBeCloseTo(-10, 2);
    expect(ipRows[1]!._distance).toBeCloseTo(-1, 2);
    expect(ipRows[2]!._distance).toBeCloseTo(5, 2);

    // approximate: true with cosine on halfvec HNSW index
    const cosRows = await clientV2.chunk.findMany({
      orderBy: {
        embedding: {
          _distance: { to: [1, 0, 0], metric: "cosine", approximate: true },
        },
      },
      select: {
        id: true,
        embedding: { _distance: { to: [1, 0, 0], metric: "cosine" } },
      },
      take: 2,
    });
    expect(cosRows).toHaveLength(2);
    expect(cosRows[0]!._distance).toBeCloseTo(0, 3);

    await driver.disconnect();
  });

  it("prevents read-gated vector oracle leaks on both select._distance and approximate orderBy._distance", async () => {
    const pg = new PGlite({ extensions: { vector } });
    await pg.exec("CREATE EXTENSION vector;");
    const driver = new PGliteDriver({ client: pg, pgvector: true });

    const secretDoc = s
      .model({
        id: s.string().id(),
        ownerId: s.string(),
        embedding: s.vector().dimension(3).omit("default"),
      })
      .index(["embedding"], {
        type: "vector",
        method: "hnsw",
        metric: "cosine",
      })
      .map("secret_docs");

    const base = createClient({ driver, schema: { secretDoc } });
    await pushV1(base);

    await base.secretDoc.create({
      data: { id: "mine", ownerId: "u1", embedding: [0, 1, 0] },
    });
    await base.secretDoc.create({
      data: { id: "theirs-exact-match", ownerId: "u2", embedding: [1, 0, 0] },
    });

    // All rows are readable, but `embedding` is read-gated to ownerId === viewerId
    const gated = base.$extends(
      extension(
        "test.gatedVector",
        args({ viewerId: accepts(v.string()) }),
        rule({
          secretDoc: {
            read: {
              where: {},
              fields: {
                embedding: gate({ ownerId: arg("viewerId") }),
              },
            },
          },
        } as never)
      )
    );

    // Even though `theirs-exact-match` matches [1,0,0] with distance 0, u1 cannot probe it!
    const approxHits = await (
      gated.secretDoc.findMany as unknown as (
        args: Record<string, unknown>
      ) => Promise<{ id: string; _distance: number | null }[]>
    )({
      viewerId: "u1",
      orderBy: {
        embedding: {
          _distance: { to: [1, 0, 0], metric: "cosine", approximate: true },
        },
      },
      select: {
        id: true,
        embedding: { _distance: { to: [1, 0, 0], metric: "cosine" } },
      },
      take: 5,
    });
    // Under approximate: true, gated-out rows are filtered out by AND <gateHolds> (no oracle!)
    expect(approxHits.map((r: { id: string }) => r.id)).toEqual(["mine"]);
    expect(approxHits[0]?._distance).toBeCloseTo(1, 3);

    // Under exact read + select._distance, gated row returns NULL for _distance (never leaks 0!)
    const selectHits = await (
      gated.secretDoc.findMany as unknown as (
        args: Record<string, unknown>
      ) => Promise<{ id: string; _distance: number | null }[]>
    )({
      viewerId: "u1",
      orderBy: { id: "asc" },
      select: {
        id: true,
        embedding: { _distance: { to: [1, 0, 0], metric: "cosine" } },
      },
    });
    expect(selectHits).toEqual([
      { id: "mine", _distance: expect.closeTo(1, 3) },
      { id: "theirs-exact-match", _distance: null },
    ]);

    await driver.disconnect();
  });
});
