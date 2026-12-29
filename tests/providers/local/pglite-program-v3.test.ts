/**
 * Live PGlite integration suite for VibORM Programs v3:
 * - PostGIS `point` inputs (`where.distance`, antimeridian ±180°, nullable point)
 * - pgvector `vector` & `halfvec` inputs (`select._distance`, `orderBy._distance`,
 *   conditional `restore` between plans in `runMany`)
 * - JSON path filter inputs (`string_contains`, `mode: "insensitive"`, `array_contains`)
 * - PostgreSQL DB Program Store (`store(client)` + `stored(pgSend)` + advisory-locked
 *   `sync`, `verifyActive` `unnest`, non-`public` schema, HKDF/AES-GCM encryption)
 */
import { createClient } from "@client/client";
import { PGliteDriver } from "@drivers/pglite";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { postgis } from "@electric-sql/pglite-postgis";
import { s } from "@schema";
import { PG } from "@schema/scalars/native-types";
import { define, store } from "@src/program";
import { pgSend, run, runMany } from "@src/program/run-entry";
import { stored } from "@src/program/store-entry";
import { syncLiveSchema } from "@tests/fixtures/sync-schema";
import { expect, test } from "vitest";

const spot = s
  .model({
    id: s.string().id(),
    name: s.string(),
    loc: s.point(),
    alt: s.point().nullable(),
    embedding: s.vector().dimension(3),
    half: s.vector(PG.VECTOR.HALFVEC).dimension(3).nullable(),
    meta: s.json().nullable(),
  })
  .map("v3_spots");

test("PGlite live parity: point, vector/halfvec, JSON filters, multi-plan runMany, and DB store", async () => {
  const client = new PGlite({ extensions: { postgis, vector } });
  try {
    await client.exec("CREATE EXTENSION postgis");
    await client.exec("CREATE EXTENSION vector");
    await client.exec('CREATE SCHEMA "app_store"');

    const db = createClient({
      schema: { spot },
      driver: new PGliteDriver({ client, postgis: true, pgvector: true }),
    });
    await syncLiveSchema(db);

    const sender = pgSend(client);

    // 1. Create with point, nullable point, vector, halfvec, and json
    const insertSpot = define(
      db,
      {
        input: {
          id: "string",
          name: "string",
          loc: "point",
          alt: "point | null",
          embedding: { type: "vector", dimension: 3 },
          half: { type: "vector", dimension: 3, nullable: true },
          meta: "json",
        },
      },
      ({ db, input }) =>
        db.spot.create({
          data: {
            id: input.id,
            name: input.name,
            loc: input.loc,
            alt: input.alt,
            embedding: input.embedding,
            half: input.half,
            meta: input.meta,
          },
          select: {
            id: true,
            loc: true,
            alt: true,
            embedding: true,
            half: true,
          },
        })
    );

    await run(sender, insertSpot.plan, {
      id: "paris",
      name: "Paris",
      loc: { longitude: 2.3522, latitude: 48.8566 },
      alt: null,
      embedding: [1, 0, 0],
      half: [1, 0, 0],
      meta: { tag: "Capital_City%1", tags: ["europe", "france"] },
    });
    await run(sender, insertSpot.plan, {
      id: "lyon",
      name: "Lyon",
      loc: { longitude: 4.8357, latitude: 45.764 },
      alt: { longitude: -180, latitude: 0 },
      embedding: [0, 1, 0],
      half: [0, 1, 0],
      meta: { tag: "southern_hub", tags: ["europe"] },
    });
    await run(sender, insertSpot.plan, {
      id: "fiji",
      name: "Fiji",
      loc: { longitude: -180, latitude: -16.5 },
      alt: null,
      embedding: [0, 0, 1],
      half: null,
      meta: { tag: "island", tags: ["pacific"] },
    });

    // 2. PostGIS point equality with antimeridian ±180° and where.distance
    const byPoint = define(db, { input: { p: "point" } }, ({ db, input }) =>
      db.spot.findMany({ where: { loc: input.p }, select: { id: true } })
    );
    expect(
      await run(sender, byPoint.plan, {
        p: { longitude: 180, latitude: -16.5 },
      })
    ).toEqual([{ id: "fiji" }]);

    const nearby = define(
      db,
      { input: { origin: "point", maxM: "number" } },
      ({ db, input }) =>
        db.spot.findMany({
          where: {
            loc: { distance: { to: input.origin, lte: input.maxM } },
          },
          orderBy: { id: "asc" },
          select: { id: true },
        })
    );
    expect(
      await run(sender, nearby.plan, {
        origin: { longitude: 2.3522, latitude: 48.8566 },
        maxM: 50_000,
      })
    ).toEqual([{ id: "paris" }]);

    // 3. pgvector distance select + orderBy + JSON filters (string_contains + array_contains)
    const vecSearch = define(
      db,
      { input: { q: { type: "vector", dimension: 3 } } },
      ({ db, input }) =>
        db.spot.findMany({
          select: {
            id: true,
            embedding: { _distance: { to: input.q, metric: "cosine" } },
          },
          orderBy: {
            embedding: { _distance: { to: input.q, metric: "cosine" } },
          },
          take: 2,
        })
    );
    const vecDirect = await db.spot.findMany({
      select: {
        id: true,
        embedding: { _distance: { to: [0.9, 0.1, 0], metric: "cosine" } },
      },
      orderBy: {
        embedding: { _distance: { to: [0.9, 0.1, 0], metric: "cosine" } },
      },
      take: 2,
    });
    expect(await run(sender, vecSearch.plan, { q: [0.9, 0.1, 0] })).toEqual(
      vecDirect
    );

    const jsonFilter = define(
      db,
      { input: { needle: "string", tag: "string" } },
      ({ db, input }) =>
        db.spot.findMany({
          where: {
            AND: [
              {
                meta: {
                  path: ["tag"],
                  string_contains: input.needle,
                  mode: "insensitive",
                },
              },
              { meta: { path: ["tags"], array_contains: input.tag } },
            ],
          },
          select: { id: true },
        })
    );
    expect(
      await run(sender, jsonFilter.plan, {
        needle: "city%1",
        tag: "france",
      })
    ).toEqual([{ id: "paris" }]);

    // 4. PostgreSQL DB Store in non-public schema with advisory-locked sync + verifyActive unnest + in-place overwrite
    const pub = store(db, {
      schema: "app_store",
      scope: "org-pg",
      secret: "pg-secret",
    });
    const countSpots = define(db, ({ db }) => db.spot.count());
    await pub.sync("v1", {
      nearby: { plan: nearby, meta: { tag: "v1" } },
      countSpots: { plan: countSpots, meta: { tag: "v1" } },
    });

    const runner = stored<
      { nearby: typeof nearby; countSpots: typeof countSpots },
      { tag: string }
    >(sender, {
      schema: "app_store",
      scope: "org-pg",
      secret: "pg-secret",
      verifyActive: true,
      revision: "v1",
    });
    const [nearRes, countRes] = await runner.many([
      [
        "nearby",
        { origin: { longitude: 2.3522, latitude: 48.8566 }, maxM: 50_000 },
      ],
      ["countSpots"],
    ]);
    expect(nearRes).toEqual([{ id: "paris" }]);
    expect(countRes).toBe(3);

    // Overwrite in-place -> verifyActive detects content_hash change & auto-retries!
    const altCount = define(db, ({ db }) =>
      db.spot.count({ where: { id: { not: "fiji" } } })
    );
    await pub.save("countSpots", altCount, {
      revision: "v1",
      meta: { tag: "v2" },
    });
    expect(await runner.exec("countSpots")).toBe(2);

    // Also verify runMany with guard directly on PGlite
    expect(
      await runMany(sender, [[countSpots.plan], [altCount.plan]], {
        guard: { check: "1 = 1", tag: "ok" },
      })
    ).toEqual([3, 2]);
  } finally {
    await client.close();
  }
}, 120_000);
