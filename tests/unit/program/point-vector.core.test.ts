/**
 * Programs v3 — Brick 1:
 * - Singular `point` and `vector` inputs (`input`, `server`, `rows.fields`), wire v3
 * - SQLite NULL-preserving binary64 `%!.17g` geoPoint construction
 * - Antimeridian (`±180°`) `"m"` choice, `where.distance`, `select._distance`,
 *   `orderBy._distance` (exact + approximate + `_rank` + variable `sort`/`take`)
 * - JSON path filter inputs (`string_contains`, `string_starts_with`, `string_ends_with`,
 *   `mode: "insensitive"`, `lt`/`lte`/`gt`/`gte`, `array_contains`, `array_starts_with`,
 *   `array_ends_with`)
 */
import { createClient } from "@client/client";
import { PgDriver } from "@drivers/pg";
import { SQLite3Driver } from "@drivers/sqlite3";
import { ValidationError } from "@errors";
import { s } from "@schema";
import { PG } from "@schema/scalars/native-types";
import { define } from "@src/program";
import {
  isProgramError,
  type PlanBody as Plan,
  run,
  type Send,
  type SendQuery,
  sqliteSend,
} from "@src/program/run-entry";
import { syncLiveSchema } from "@tests/fixtures/sync-schema";
import Database from "better-sqlite3";
import { beforeAll, beforeEach, describe, expect, test } from "vitest";

const RX_REQUIRED = /required/;
const RX_DIST_BOUND =
  /Missing required field: one of lt, lte, gt, gte|at least one required distance bound/;
const RX_NO_LIST = /cannot be a list|has no known type/;
const RX_DIMENSION = /dimension/;
const RX_DIM_CONFLICT = /dimension 3.*dimension 4/;
const RX_DIFF_DOMAINS = /different domains/;
const RX_BOOLEAN = /boolean/;
const RX_MAX_DIM = /between 1 and 16000/;

const place = s
  .model({
    id: s.string().id(),
    name: s.string(),
    loc: s.point(),
    alt: s.point().nullable(),
    home: s.point().default({ longitude: 2.3522, latitude: 48.8566 }),
    embedding: s.vector().dimension(3),
    half: s.vector(PG.VECTOR.HALFVEC).dimension(3).nullable(),
    otherVec: s.vector().dimension(4).nullable(),
    freeVec: s.vector().nullable(),
    meta: s.json().nullable(),
  })
  .map("places");

const sqliteRaw = new Database(":memory:");
const sqliteDb = createClient({
  schema: { place },
  driver: new SQLite3Driver({ client: sqliteRaw }),
});
const sqliteSender = sqliteSend(sqliteRaw);

const pgDb = createClient({
  schema: { place },
  driver: new PgDriver({
    databaseUrl: "postgres://none/none",
    postgis: true,
    pgvector: true,
  }),
});

const pgJsonVecDb = createClient({
  schema: { place },
  driver: new PgDriver({
    databaseUrl: "postgres://none/none",
    postgis: true,
    pgvector: false,
  }),
});

const captureSql = (): {
  readonly send: Send;
  readonly batches: SendQuery[][];
} => {
  const batches: SendQuery[][] = [];
  const send: Send = async (batch) => {
    batches.push([...batch]);
    return batch.map(() => ({ rows: [], rowCount: 0 }));
  };
  return { send, batches };
};

beforeAll(async () => {
  await syncLiveSchema(sqliteDb);
});

beforeEach(() => {
  sqliteRaw.exec('DELETE FROM "places"');
});

describe("wire version v3", () => {
  test("emits v3 for point/vector slots and point defaults; rejects v4", async () => {
    const withPoint = define(pgDb, { input: { p: "point" } }, ({ db, input }) =>
      db.place.findMany({ where: { loc: input.p }, select: { id: true } })
    );
    expect(withPoint.plan.v).toBe(3);

    const withVector = define(
      pgDb,
      { input: { v: { type: "vector", dimension: 3 } } },
      ({ db, input }) =>
        db.place.findMany({
          orderBy: { embedding: { _distance: { to: input.v, metric: "l2" } } },
          select: { id: true },
        })
    );
    expect(withVector.plan.v).toBe(3);

    const withPointDefault = define(
      sqliteDb,
      { input: { id: "string", loc: "point", vec: "vector" } },
      ({ db, input }) =>
        db.place.create({
          data: {
            id: input.id,
            name: "Paris",
            loc: input.loc,
            embedding: input.vec,
          },
          select: { id: true, home: true },
        })
    );
    expect(withPointDefault.plan.v).toBe(3);

    const badPlan: Plan = {
      ...withPoint.plan,
      v: 4 as unknown as 3,
    };
    const err = await run(captureSql().send, badPlan, {
      p: { longitude: 0, latitude: 0 },
    }).catch((e) => e);
    expect(isProgramError(err)).toBe(true);
    if (isProgramError(err)) expect(err.code).toBe("UNSUPPORTED_VERSION");
  });
});

describe("point inputs on SQLite and PostgreSQL", () => {
  test("SQLite create, update, nullable NULL storage, %!.17g precision, and default round-trip", async () => {
    const createPlace = define(
      sqliteDb,
      {
        input: {
          id: "string",
          name: "string",
          loc: "point",
          alt: "point | null",
          vec: { type: "vector", dimension: 3 },
        },
      },
      ({ db, input }) =>
        db.place.create({
          data: {
            id: input.id,
            name: input.name,
            loc: input.loc,
            alt: input.alt,
            embedding: input.vec,
          },
          select: {
            id: true,
            loc: true,
            alt: true,
            home: true,
            embedding: true,
          },
        })
    );

    const precise = { longitude: 179.999_999_999_999_97, latitude: -0 };
    const created = await run(sqliteSender, createPlace.plan, {
      id: "p1",
      name: "Edge",
      loc: precise,
      alt: null,
      vec: [1, -0, 0.5],
    });

    expect(created).toEqual({
      id: "p1",
      loc: { longitude: 179.999_999_999_999_97, latitude: 0 },
      alt: null,
      home: { longitude: 2.3522, latitude: 48.8566 },
      embedding: [1, 0, 0.5],
    });

    // Raw SQLite storage: alt MUST be real SQL NULL (not {"longitude":null,...})
    // and loc MUST preserve binary64 precision + canonical integer 0 formatting.
    const rawRow = sqliteRaw
      .prepare('SELECT "loc", "alt" FROM "places" WHERE "id" = ?')
      .get("p1") as { loc: string; alt: string | null };
    expect(rawRow.alt).toBeNull();
    expect(rawRow.loc).toContain("179.99999999999997");

    // Direct client reads back identically
    expect(
      await sqliteDb.place.findUnique({
        where: { id: "p1" },
        select: { id: true, loc: true, alt: true, home: true, embedding: true },
      })
    ).toEqual(created);

    // Update nullable point from NULL -> non-NULL -> NULL
    const updateAlt = define(
      sqliteDb,
      { input: { id: "string", alt: "point | null" } },
      ({ db, input }) =>
        db.place.update({
          where: { id: input.id },
          data: { alt: input.alt },
          select: { id: true, alt: true },
        })
    );
    expect(
      await run(sqliteSender, updateAlt.plan, {
        id: "p1",
        alt: { longitude: -180, latitude: 12 },
      })
    ).toEqual({ id: "p1", alt: { longitude: 180, latitude: 12 } });
    expect(
      await run(sqliteSender, updateAlt.plan, { id: "p1", alt: null })
    ).toEqual({ id: "p1", alt: null });
    const afterClear = sqliteRaw
      .prepare('SELECT "alt" FROM "places" WHERE "id" = ?')
      .get("p1") as { alt: string | null };
    expect(afterClear.alt).toBeNull();
  });

  test("mixed null and non-null points in each() createMany", async () => {
    const bulk = define(
      sqliteDb,
      {
        input: {
          rows: {
            type: "rows",
            fields: {
              id: "string",
              name: "string",
              loc: "point",
              alt: "point | null",
              embedding: { type: "vector", dimension: 3 },
            },
          },
        },
      },
      ({ db, input, each }) =>
        db.place.createMany({
          data: each(input.rows, (row) => ({
            id: row.id,
            name: row.name,
            loc: row.loc,
            alt: row.alt,
            embedding: row.embedding,
          })),
        })
    );

    const res = await run(sqliteSender, bulk.plan, {
      rows: [
        {
          id: "b1",
          name: "A",
          loc: { longitude: 10, latitude: 20 },
          alt: null,
          embedding: [1, 0, 0],
        },
        {
          id: "b2",
          name: "B",
          loc: { longitude: -180, latitude: 0 },
          alt: { longitude: 180, latitude: 0 },
          embedding: [0, 1, 0],
        },
      ],
    });
    expect(res).toEqual({ count: 2 });

    const all = await sqliteDb.place.findMany({
      orderBy: { id: "asc" },
      select: { id: true, loc: true, alt: true },
    });
    expect(all).toEqual([
      { id: "b1", loc: { longitude: 10, latitude: 20 }, alt: null },
      {
        id: "b2",
        loc: { longitude: 180, latitude: 0 },
        alt: { longitude: 180, latitude: 0 },
      },
    ]);
  });

  test("point equality, antimeridian ±180° choice, optional/nullable in AND/OR/NOT", async () => {
    await sqliteDb.place.createMany({
      data: [
        {
          id: "eq1",
          name: "Meridian",
          loc: { longitude: -180, latitude: 0 },
          alt: null,
          embedding: [1, 0, 0],
        },
        {
          id: "eq2",
          name: "Paris",
          loc: { longitude: 2.3522, latitude: 48.8566 },
          alt: { longitude: 10, latitude: 10 },
          embedding: [0, 1, 0],
        },
      ],
    });

    const findEq = define(
      sqliteDb,
      { input: { p: "point?", alt: "point | null?" } },
      ({ db, input }) =>
        db.place.findMany({
          where: {
            AND: [{ loc: { equals: input.p } }, { alt: input.alt }],
          },
          orderBy: { id: "asc" },
          select: { id: true },
        })
    );

    // Antimeridian match for both -180 and +180
    expect(
      await run(sqliteSender, findEq.plan, {
        p: { longitude: 180, latitude: 0 },
      })
    ).toEqual([{ id: "eq1" }]);
    expect(
      await run(sqliteSender, findEq.plan, {
        p: { longitude: -180, latitude: 0 },
      })
    ).toEqual([{ id: "eq1" }]);
    // Nullable match
    expect(await run(sqliteSender, findEq.plan, { alt: null })).toEqual([
      { id: "eq1" },
    ]);
    // Both omitted
    expect(await run(sqliteSender, findEq.plan, {})).toEqual([
      { id: "eq1" },
      { id: "eq2" },
    ]);

    // PostgreSQL antimeridian choice ("m") switches SQL between ordinary and antimeridian form
    const pgEq = define(pgDb, { input: { p: "point" } }, ({ db, input }) =>
      db.place.findMany({ where: { loc: input.p }, select: { id: true } })
    );
    const cap = captureSql();
    await run(cap.send, pgEq.plan, { p: { longitude: 2, latitude: 48 } });
    await run(cap.send, pgEq.plan, { p: { longitude: -180, latitude: 0 } });
    const normalSql = cap.batches[0]![0]!.sql;
    const antiSql = cap.batches[1]![0]!.sql;
    expect(antiSql).not.toBe(normalSql);
    expect(cap.batches[1]![0]!.params).toContain(180);
    expect(cap.batches[1]![0]!.params).toContain(-180);
  });

  test("point where.distance on PG: token to, token bounds, optional sibling bound, probe omission", async () => {
    const bothTokens = define(
      pgDb,
      { input: { origin: "point", maxM: "number?" } },
      ({ db, input }) =>
        db.place.findMany({
          where: {
            loc: { distance: { to: input.origin, gte: 0, lte: input.maxM } },
          },
          select: { id: true },
        })
    );
    const cap = captureSql();
    await run(cap.send, bothTokens.plan, {
      origin: { longitude: 2.35, latitude: 48.85 },
      maxM: 5000,
    });
    await run(cap.send, bothTokens.plan, {
      origin: { longitude: 2.35, latitude: 48.85 },
    });
    // Both calls emit spherical distance without literal bounding-box probe
    expect(cap.batches[0]![0]!.sql).toContain("ASIN(SQRT");
    expect(cap.batches[0]![0]!.sql).not.toContain("ST_GeomFromGeoJSON");
    expect(cap.batches[0]![0]!.params).toContain(5000);
    expect(cap.batches[1]![0]!.sql).toContain("ASIN(SQRT");
    expect(cap.batches[1]![0]!.params).not.toContain(5000);

    // Negative distance bound is rejected at runtime
    const negErr = await run(cap.send, bothTokens.plan, {
      origin: { longitude: 0, latitude: 0 },
      maxM: -1,
    }).catch((e) => e);
    expect(isProgramError(negErr)).toBe(true);
    expect(negErr.code).toBe("INVALID_INPUT");

    // Literal distance filter still preserves ST_GeomFromGeoJSON bounding probe
    const literalDist = define(pgDb, ({ db }) =>
      db.place.findMany({
        where: {
          loc: {
            distance: {
              to: { longitude: 2.35, latitude: 48.85 },
              lte: 1000,
            },
          },
        },
        select: { id: true },
      })
    );
    const litCap = captureSql();
    await run(litCap.send, literalDist.plan);
    expect(litCap.batches[0]![0]!.sql).toContain("ST_GeomFromGeoJSON");

    // Optional `to` is refused
    expect(() =>
      define(pgDb, { input: { origin: "point?" } }, ({ db, input }) =>
        db.place.findMany({
          where: { loc: { distance: { to: input.origin, lte: 1000 } } },
        })
      )
    ).toThrow(RX_REQUIRED);

    // Sole optional bound is refused
    expect(() =>
      define(pgDb, { input: { maxM: "number?" } }, ({ db, input }) =>
        db.place.findMany({
          where: {
            loc: {
              distance: {
                to: { longitude: 0, latitude: 0 },
                lte: input.maxM as number,
              },
            },
          },
        })
      )
    ).toThrow(RX_DIST_BOUND);

    // SQLite geoPoint.distance remains refused
    expect(() =>
      define(sqliteDb, { input: { origin: "point" } }, ({ db, input }) =>
        db.place.findMany({
          where: { loc: { distance: { to: input.origin, lte: 1000 } } },
        })
      )
    ).toThrow();
  });

  test("point runtime and compile-time refusals", async () => {
    // point[] is refused
    expect(() =>
      define(pgDb, { input: { ps: "point[]" as never } }, ({ db }) =>
        db.place.findMany()
      )
    ).toThrow(RX_NO_LIST);

    // Point input default + nullable point default null (covers compile.ts:206 & run.ts revive point)
    const withPointInputDefault = define(
      sqliteDb,
      {
        input: {
          p: { type: "point", default: { longitude: 2, latitude: 48 } },
          q: { type: "point", nullable: true, default: null },
        },
      },
      ({ db, input }) =>
        db.place.findMany({
          where: { loc: input.p, alt: input.q },
          select: { id: true },
        })
    );
    expect(withPointInputDefault.plan.v).toBe(3);
    expect(await run(sqliteSender, withPointInputDefault.plan, {})).toEqual([]);

    // Singular `list` option validation on object spec (covers input.ts:558)
    expect(() =>
      define(
        pgDb,
        { input: { p: { type: "point", list: "yes" } } } as never,
        ({ db }) => db.place.findMany()
      )
    ).toThrow(RX_BOOLEAN);
    expect(() =>
      define(
        pgDb,
        { input: { p: { type: "point", list: true } as never } },
        ({ db }) => db.place.findMany()
      )
    ).toThrow(RX_NO_LIST);
    expect(
      define(
        pgDb,
        { input: { p: { type: "point", list: false } as never } },
        ({ db, input }) =>
          db.place.findMany({ where: { loc: input.p }, select: { id: true } })
      ).plan.v
    ).toBe(3);

    // StepRef in distance bound is refused (covers queries.ts:323)
    expect(() =>
      define(pgDb, { input: { id: "string" } }, ({ db, input, step }) => {
        const first = step(
          db.place.findUniqueOrThrow({
            where: { id: input.id },
            select: { id: true, name: true },
          })
        );
        return db.place.findMany({
          where: {
            loc: {
              distance: {
                to: { longitude: 0, latitude: 0 },
                lte: first.name as unknown as number,
              },
            },
          },
        });
      })
    ).toThrow();

    // Free vector column without declared dimension (covers statement.ts:216)
    const freeVecQuery = define(
      pgDb,
      { input: { v: "vector" } },
      ({ db, input }) =>
        db.place.findMany({ where: { freeVec: input.v }, select: { id: true } })
    );
    expect(freeVecQuery.plan.v).toBe(3);

    // Model vector column exceeding MAX_VECTOR_DIMENSION refused during sampling (covers samples.ts:141)
    const hugeModel = s
      .model({
        id: s.string().id(),
        huge: s.vector().dimension(20_000),
      })
      .map("huge_vecs");
    const hugeDb = createClient({
      schema: { hugeModel },
      driver: new PgDriver({
        databaseUrl: "postgres://none/none",
        pgvector: true,
      }),
    });
    expect(() =>
      define(hugeDb, { input: { v: "vector" } }, ({ db, input }) =>
        db.hugeModel.findMany({ where: { huge: input.v } })
      )
    ).toThrow(RX_MAX_DIM);

    // Non-finite vector element rejected at runtime (covers run.ts:1142)
    const badVecElem = await run(captureSql().send, freeVecQuery.plan, {
      v: [1, Number.NaN, 3],
    }).catch((e) => e);
    expect(isProgramError(badVecElem)).toBe(true);
    expect(badVecElem.code).toBe("INVALID_INPUT");

    // Runtime bad coordinates
    const p = define(pgDb, { input: { loc: "point" } }, ({ db, input }) =>
      db.place.findMany({ where: { loc: input.loc }, select: { id: true } })
    );
    for (const bad of [
      { longitude: 181, latitude: 0 },
      { longitude: 0, latitude: -91 },
      { longitude: Number.NaN, latitude: 0 },
      { longitude: 0, latitude: 0, extra: 1 },
      "not-a-point",
    ]) {
      const err = await run(captureSql().send, p.plan, {
        loc: bad as never,
      }).catch((e) => e);
      expect(isProgramError(err)).toBe(true);
      expect(err.code).toBe("INVALID_INPUT");
    }
  });
});

describe("vector inputs, search, dimensions, halfvec, and safety", () => {
  test("vector CRUD, equals, select._distance, orderBy._distance (exact, approximate, _rank, directed)", async () => {
    // Exact distance select + orderBy with variable sort & take
    const search = define(
      pgDb,
      {
        input: {
          q: { type: "vector", dimension: 3 },
          dir: "order",
          n: "int",
        },
      },
      ({ db, input }) =>
        db.place.findMany({
          select: {
            id: true,
            embedding: { _distance: { to: input.q, metric: "cosine" } },
          },
          orderBy: {
            embedding: {
              _distance: { to: input.q, metric: "cosine", sort: input.dir },
            },
          },
          take: input.n,
        })
    );
    const cap = captureSql();
    await run(cap.send, search.plan, { q: [1, -0, 0], dir: "asc", n: 5 });
    await run(cap.send, search.plan, { q: [0, 1, 0], dir: "desc", n: 3 });
    expect(cap.batches[0]![0]!.sql).toContain("ASC");
    expect(cap.batches[0]![0]!.params).toContain("[1,0,0]");
    expect(cap.batches[1]![0]!.sql).toContain("DESC");
    expect(cap.batches[1]![0]!.params).toContain("[0,1,0]");

    // Approximate vector search emits tuning + conditional restore
    const approx = define(pgDb, { input: { q: "vector" } }, ({ db, input }) =>
      db.place.findMany({
        where: { name: { not: "skip" } },
        select: { id: true },
        orderBy: {
          embedding: {
            _distance: { to: input.q, metric: "l2", approximate: true },
          },
        },
        take: 5,
      })
    );
    expect(approx.plan.statements).toHaveLength(2);
    expect(approx.plan.restore?.length).toBeGreaterThan(0);

    // Hybrid RRF _rank with vector token
    const hybrid = define(pgDb, { input: { q: "vector" } }, ({ db, input }) =>
      db.place.findMany({
        select: { id: true },
        orderBy: {
          _rank: {
            by: [{ embedding: { _distance: { to: input.q, metric: "ip" } } }],
          },
        },
        take: 5,
      })
    );
    const hCap = captureSql();
    await run(hCap.send, hybrid.plan, { q: [0.5, 0.5, 0] });
    expect(hCap.batches[0]![0]!.params).toContain("[0.5,0.5,0]");

    // PG JSON fallback (pgvector: false) encodes vector as JSON string
    const jsonFallback = define(
      pgJsonVecDb,
      { input: { q: "vector" } },
      ({ db, input }) =>
        db.place.findMany({
          where: { embedding: input.q },
          select: { id: true },
        })
    );
    const jCap = captureSql();
    await run(jCap.send, jsonFallback.plan, { q: [1, 2, 3] });
    expect(jCap.batches[0]![0]!.params).toContain("[1,2,3]");
  });

  test("vector dimension validation, cross-column conflicts, halfvec/float32 overflow, and Proxy array defense", async () => {
    // Dimension bounds
    for (const badDim of [0, -1, 1.5, 16_001, Number.NaN]) {
      expect(() =>
        define(
          pgDb,
          { input: { v: { type: "vector", dimension: badDim } } },
          ({ db }) => db.place.findMany()
        )
      ).toThrow();
    }

    // vector[] is refused
    expect(() =>
      define(pgDb, { input: { vs: "vector[]" as never } }, ({ db }) =>
        db.place.findMany()
      )
    ).toThrow(RX_NO_LIST);

    // Declared dimension mismatch against column dimension
    expect(() =>
      define(
        pgDb,
        { input: { v: { type: "vector", dimension: 4 } } },
        ({ db, input }) => db.place.findMany({ where: { embedding: input.v } })
      )
    ).toThrow(RX_DIMENSION);

    // Cross-column dimension conflict on same input
    expect(() =>
      define(pgDb, { input: { v: "vector" } }, ({ db, input }) =>
        db.place.findMany({
          where: { embedding: input.v, otherVec: input.v },
        })
      )
    ).toThrow(RX_DIM_CONFLICT);

    // Cross-column vector vs halfvec storage conflict
    expect(() =>
      define(pgDb, { input: { v: "vector" } }, ({ db, input }) =>
        db.place.findMany({
          where: { embedding: input.v, half: input.v },
        })
      )
    ).toThrow(RX_DIFF_DOMAINS);

    // Runtime float16 overflow on halfvec vs float32 overflow on vector
    const writeHalf = define(
      pgDb,
      { input: { v: "vector" } },
      ({ db, input }) =>
        db.place.update({
          where: { id: "1" },
          data: { half: input.v },
          select: { id: true },
        })
    );
    const halfErr = await run(captureSql().send, writeHalf.plan, {
      v: [70_000, 0, 0],
    }).catch((e) => e);
    expect(isProgramError(halfErr)).toBe(true);
    expect(halfErr.code).toBe("INVALID_INPUT");
    expect(halfErr.message).toContain("float16");

    const writeVec = define(pgDb, { input: { v: "vector" } }, ({ db, input }) =>
      db.place.update({
        where: { id: "1" },
        data: { embedding: input.v },
        select: { id: true },
      })
    );
    const f32Err = await run(captureSql().send, writeVec.plan, {
      v: [1e39, 0, 0],
    }).catch((e) => e);
    expect(isProgramError(f32Err)).toBe(true);
    expect(f32Err.code).toBe("INVALID_INPUT");
    expect(f32Err.message).toContain("float32");

    // Wrong length at runtime
    const lenErr = await run(captureSql().send, writeVec.plan, {
      v: [1, 2],
    }).catch((e) => e);
    expect(isProgramError(lenErr)).toBe(true);
    expect(lenErr.message).toContain("3 dimensions");

    // Proxy array with coercible length is rejected
    const fakeArr = new Proxy([1, 2, 3], {
      get(target, prop, receiver) {
        if (prop === "length") return "3";
        return Reflect.get(target, prop, receiver);
      },
    });
    const proxyErr = await run(captureSql().send, writeVec.plan, {
      v: fakeArr as unknown as number[],
    }).catch((e) => e);
    expect(isProgramError(proxyErr)).toBe(true);
    expect(proxyErr.code).toBe("INVALID_INPUT");
  });
});

describe("JSON path filter inputs (string_*, lt..gte, array_*)", () => {
  beforeEach(async () => {
    await sqliteDb.place.createMany({
      data: [
        {
          id: "j1",
          name: "Alpha",
          loc: { longitude: 0, latitude: 0 },
          embedding: [1, 0, 0],
          meta: {
            tag: "Hello World",
            score: 10,
            tags: ["red", "green", "blue"],
            nums: [1, 2, 3],
          },
        },
        {
          id: "j2",
          name: "Beta",
          loc: { longitude: 1, latitude: 1 },
          embedding: [0, 1, 0],
          meta: {
            tag: "foo_bar%baz",
            score: 25,
            tags: ["yellow", "blue"],
            nums: [4, 5],
          },
        },
        {
          id: "j3",
          name: "Gamma",
          loc: { longitude: 2, latitude: 2 },
          embedding: [0, 0, 1],
          meta: {
            tag: "worldwide",
            score: 50,
            tags: ["green"],
            nums: [2],
          },
        },
      ],
    });
  });

  test("SQLite live parity for string_contains / string_starts_with / string_ends_with (including mode: insensitive & optional)", async () => {
    const contains = define(
      sqliteDb,
      { input: { v: "string" } },
      ({ db, input }) =>
        db.place.findMany({
          where: { meta: { path: ["tag"], string_contains: input.v } },
          orderBy: { id: "asc" },
          select: { id: true },
        })
    );
    for (const v of ["World", "world", "_bar%"]) {
      const direct = await sqliteDb.place.findMany({
        where: { meta: { path: ["tag"], string_contains: v } },
        orderBy: { id: "asc" },
        select: { id: true },
      });
      expect(await run(sqliteSender, contains.plan, { v })).toEqual(direct);
    }

    const insensitiveOpt = define(
      sqliteDb,
      { input: { q: "string?" } },
      ({ db, input }) =>
        db.place.findMany({
          where: {
            meta: {
              path: ["tag"],
              string_contains: input.q,
              mode: "insensitive",
            },
          },
          orderBy: { id: "asc" },
          select: { id: true },
        })
    );
    expect(
      await run(sqliteSender, insensitiveOpt.plan, { q: "WORLD" })
    ).toEqual([{ id: "j1" }, { id: "j3" }]);
    // When q is omitted, mode: "insensitive" omits cleanly and returns all rows
    expect(await run(sqliteSender, insensitiveOpt.plan, {})).toEqual([
      { id: "j1" },
      { id: "j2" },
      { id: "j3" },
    ]);

    // Optional string_contains alongside equals with mode: "insensitive" (covers token.ts:369-372)
    const insensitiveSibling = define(
      sqliteDb,
      { input: { q: "string?" } },
      ({ db, input }) =>
        db.place.findMany({
          where: {
            meta: {
              path: ["tag"],
              equals: "Hello World",
              string_contains: input.q,
              mode: "insensitive",
            },
          },
          select: { id: true },
        })
    );
    expect(await run(sqliteSender, insensitiveSibling.plan, {})).toEqual([
      { id: "j1" },
    ]);

    // JSON ordered comparison with string input (covers queries.ts:478 string branch)
    const tagRange = define(
      sqliteDb,
      { input: { after: "string" } },
      ({ db, input }) =>
        db.place.findMany({
          where: { meta: { path: ["tag"], gt: input.after } },
          orderBy: { id: "asc" },
          select: { id: true },
        })
    );
    expect(await run(sqliteSender, tagRange.plan, { after: "a" })).toEqual([
      { id: "j2" },
      { id: "j3" },
    ]);

    const startsEnds = define(
      sqliteDb,
      { input: { pre: "string?", suf: "string?" } },
      ({ db, input }) =>
        db.place.findMany({
          where: {
            AND: [
              { meta: { path: ["tag"], string_starts_with: input.pre } },
              { meta: { path: ["tag"], string_ends_with: input.suf } },
            ],
          },
          orderBy: { id: "asc" },
          select: { id: true },
        })
    );
    expect(await run(sqliteSender, startsEnds.plan, { pre: "Hello" })).toEqual([
      { id: "j1" },
    ]);
    expect(await run(sqliteSender, startsEnds.plan, { suf: "wide" })).toEqual([
      { id: "j3" },
    ]);
  });

  test("SQLite live parity for JSON ordered (lt/lte/gt/gte) and array_* filters", async () => {
    const scoreRange = define(
      sqliteDb,
      { input: { min: "int?", max: "int?" } },
      ({ db, input }) =>
        db.place.findMany({
          where: { meta: { path: ["score"], gte: input.min, lt: input.max } },
          orderBy: { id: "asc" },
          select: { id: true },
        })
    );
    expect(
      await run(sqliteSender, scoreRange.plan, { min: 10, max: 50 })
    ).toEqual([{ id: "j1" }, { id: "j2" }]);
    expect(await run(sqliteSender, scoreRange.plan, { min: 25 })).toEqual([
      { id: "j2" },
      { id: "j3" },
    ]);

    const arrayFilters = define(
      sqliteDb,
      { input: { has: "string?", starts: "string?", ends: "string?" } },
      ({ db, input }) =>
        db.place.findMany({
          where: {
            AND: [
              { meta: { path: ["tags"], array_contains: input.has } },
              { meta: { path: ["tags"], array_starts_with: input.starts } },
              { meta: { path: ["tags"], array_ends_with: input.ends } },
            ],
          },
          orderBy: { id: "asc" },
          select: { id: true },
        })
    );
    expect(await run(sqliteSender, arrayFilters.plan, { has: "blue" })).toEqual(
      [{ id: "j1" }, { id: "j2" }]
    );
    expect(
      await run(sqliteSender, arrayFilters.plan, { starts: "red" })
    ).toEqual([{ id: "j1" }]);
    expect(
      await run(sqliteSender, arrayFilters.plan, { ends: "blue" })
    ).toEqual([{ id: "j1" }, { id: "j2" }]);
  });

  test("PostgreSQL JSON string_contains and array_contains SQL emission", async () => {
    const pgJson = define(
      pgDb,
      { input: { needle: "string", item: "string" } },
      ({ db, input }) =>
        db.place.findMany({
          where: {
            AND: [
              { meta: { path: ["tag"], string_contains: input.needle } },
              { meta: { path: ["tags"], array_contains: input.item } },
            ],
          },
          select: { id: true },
        })
    );
    const cap = captureSql();
    await run(cap.send, pgJson.plan, { needle: "a%b_c", item: "red" });
    const stmt = cap.batches[0]![0]!;
    // Server-side LIKE escaping uses REPLACE() over the bound parameter
    expect(stmt.sql).toContain("REPLACE");
    expect(stmt.params).toContain("a%b_c");
    // array_contains wraps string as a JSON array element for PG `@>`
    expect(stmt.params).toContain('["red"]');
  });

  test("v3 wire gating covers standalone array_contains and literal-origin distance bounds; vector rejects indexed getters", async () => {
    // Standalone JSON array_contains (requires jsonArrayWrap) -> wire v3
    const standaloneArrayContains = define(
      pgDb,
      { input: { tag: "string" } },
      ({ db, input }) =>
        db.place.findMany({
          where: { meta: { path: ["tags"], array_contains: input.tag } },
          select: { id: true },
        })
    );
    expect(standaloneArrayContains.plan.v).toBe(3);

    // Standalone literal-origin where.distance with numeric bound (requires nonNegative on number) -> wire v3
    const literalOriginDist = define(
      pgDb,
      { input: { maxM: "number" } },
      ({ db, input }) =>
        db.place.findMany({
          where: {
            loc: {
              distance: {
                to: { longitude: 0, latitude: 0 },
                lte: input.maxM,
              },
            },
          },
          select: { id: true },
        })
    );
    expect(literalOriginDist.plan.v).toBe(3);

    // Unchanged plain scalar read stays v1
    const plainRead = define(
      pgDb,
      { input: { id: "string" } },
      ({ db, input }) =>
        db.place.findMany({ where: { id: input.id }, select: { id: true } })
    );
    expect(plainRead.plan.v).toBe(1);

    // Vector admission refuses indexed getters WITHOUT invoking them, plus sparse arrays & non-arrays
    const vecPlan = define(
      pgDb,
      { input: { q: { type: "vector", dimension: 3 } } },
      ({ db, input }) =>
        db.place.findMany({
          where: { embedding: input.q },
          select: { id: true },
        })
    ).plan;

    let getterInvoked = false;
    const withGetter = [1, 2, 3];
    Object.defineProperty(withGetter, 1, {
      get() {
        getterInvoked = true;
        return 2;
      },
      enumerable: true,
      configurable: true,
    });
    const getterErr = await run(captureSql().send, vecPlan, {
      q: withGetter,
    }).catch((e) => e);
    expect(isProgramError(getterErr)).toBe(true);
    if (isProgramError(getterErr)) expect(getterErr.code).toBe("INVALID_INPUT");
    expect(getterInvoked).toBe(false);

    // `.with({ q: withGetter })` on a server vector NEVER invokes the getter during binding or execution
    const serverVecProg = define(
      sqliteDb,
      { server: { q: { type: "vector", dimension: 3 } } },
      ({ db, server }) =>
        db.place.findMany({
          where: { embedding: server.q },
          select: { id: true },
          orderBy: { id: "asc" },
        })
    );
    let serverGetterInvoked = false;
    const serverWithGetter = [1, 2, 3];
    Object.defineProperty(serverWithGetter, 1, {
      get() {
        serverGetterInvoked = true;
        return 2;
      },
      enumerable: true,
      configurable: true,
    });
    const boundServerVec = serverVecProg.with({ q: serverWithGetter });
    expect(serverGetterInvoked).toBe(false);
    await expect(boundServerVec()).rejects.toThrow(ValidationError);
    expect(serverGetterInvoked).toBe(false);
    await expect(
      serverVecProg.with({ q: Object.assign(new Array(3), { 0: 1, 2: 3 }) })()
    ).rejects.toThrow(ValidationError);

    // Non-vector server `rows` array with an index getter still works identically through `.with()`,
    // while a nested vector field inside that row STILL refuses indexed getters without invoking them!
    const serverRowsProg = define(
      sqliteDb,
      {
        server: {
          rows: {
            type: "rows",
            fields: {
              id: "string",
              name: "string",
              loc: "point",
              embedding: { type: "vector", dimension: 3 },
            },
          },
        },
      },
      ({ db, server, each }) =>
        db.place.createMany({
          data: each(server.rows, (r) => ({
            id: r.id,
            name: r.name,
            loc: r.loc,
            embedding: r.embedding,
          })),
        })
    );
    const getterRows: {
      id: string;
      name: string;
      loc: { longitude: number; latitude: number };
      embedding: number[];
    }[] = new Array(1);
    Object.defineProperty(getterRows, 0, {
      get() {
        return {
          id: "row-getter-1",
          name: "FromGetter",
          loc: { longitude: 1, latitude: 2 },
          embedding: [1, 0, 0],
        };
      },
      enumerable: true,
      configurable: true,
    });
    expect(await serverRowsProg.with({ rows: getterRows })()).toEqual({
      count: 1,
    });

    let nestedVecGetterInvoked = false;
    const badNestedVec = [1, 2, 3];
    Object.defineProperty(badNestedVec, 1, {
      get() {
        nestedVecGetterInvoked = true;
        return 2;
      },
      enumerable: true,
      configurable: true,
    });
    const boundBadNested = serverRowsProg.with({
      rows: [
        {
          id: "row-getter-2",
          name: "BadVec",
          loc: { longitude: 1, latitude: 2 },
          embedding: badNestedVec,
        },
      ],
    });
    expect(nestedVecGetterInvoked).toBe(false);
    await expect(boundBadNested()).rejects.toThrow(ValidationError);
    expect(nestedVecGetterInvoked).toBe(false);

    // 1) Shared row object between a JSON slot (`meta`) and a vector-bearing `rows` slot:
    //    must reject the vector getter regardless of key order (`{ meta: row, rows: [row] }`)!
    const sharedMetaAndRows = define(
      sqliteDb,
      {
        server: {
          meta: "json",
          rows: {
            type: "rows",
            fields: {
              id: "string",
              name: "string",
              loc: "point",
              embedding: { type: "vector", dimension: 3 },
            },
          },
        },
      },
      ({ db, server, each }) =>
        db.place.createMany({
          data: each(server.rows, (r) => ({
            id: r.id,
            name: r.name,
            loc: r.loc,
            embedding: r.embedding,
            meta: server.meta,
          })),
        })
    );
    const sharedRow = {
      id: "shared-1",
      name: "Shared",
      loc: { longitude: 1, latitude: 2 },
      embedding: badNestedVec,
    };
    await expect(
      sharedMetaAndRows.with({
        meta: sharedRow as unknown as { a: number },
        rows: [sharedRow],
      })()
    ).rejects.toThrow(ValidationError);
    await expect(
      sharedMetaAndRows.with({
        rows: [sharedRow],
        meta: sharedRow as unknown as { a: number },
      })()
    ).rejects.toThrow(ValidationError);

    // 2) Dotted server vector name `"meta.embedding"` must NEVER collide with JSON slot `meta.embedding`!
    const dottedVsJson = define(
      sqliteDb,
      {
        server: {
          "meta.embedding": { type: "vector", dimension: 3 },
          meta: "json",
        },
      },
      ({ db, server }) =>
        db.place.create({
          data: {
            id: "dotted-json-1",
            name: "Dotted",
            loc: { longitude: 1, latitude: 2 },
            embedding: server["meta.embedding"],
            meta: server.meta,
          },
          select: { id: true, meta: true },
        })
    );
    const jsonGetterArr = [1, 2, 3];
    Object.defineProperty(jsonGetterArr, 1, {
      get() {
        return 2;
      },
      enumerable: true,
      configurable: true,
    });
    expect(
      await dottedVsJson.with({
        "meta.embedding": [1, 0, 0],
        meta: { embedding: jsonGetterArr },
      })()
    ).toEqual({ id: "dotted-json-1", meta: { embedding: [1, 2, 3] } });

    // Edge branches of declaration-aware server vector/rows snapshotting:
    // non-object server, non-array vector/rows, invalid Proxy length, sparse rows, primitive/class row, deleting getter
    await expect(serverVecProg.with(null as never)()).rejects.toThrow(
      ValidationError
    );
    await expect(
      serverVecProg.with({ q: "not-array" as never })()
    ).rejects.toThrow(ValidationError);
    await expect(
      serverVecProg.with({
        q: new Proxy([1, 2, 3], {
          get(t, p, r) {
            return p === "length" ? -1 : Reflect.get(t, p, r);
          },
        }),
      })()
    ).rejects.toThrow(ValidationError);
    await expect(
      serverRowsProg.with({ rows: "not-array" as never })()
    ).rejects.toThrow(ValidationError);
    await expect(
      serverRowsProg.with({
        rows: new Proxy([], {
          get(t, p, r) {
            return p === "length" ? -1 : Reflect.get(t, p, r);
          },
        }),
      })()
    ).rejects.toThrow(ValidationError);
    await expect(
      serverRowsProg.with({
        rows: Object.assign(new Array(2), { 1: null }) as never,
      })()
    ).rejects.toThrow(ValidationError);
    class CustomRow {
      id = "c";
    }
    const delRow: Record<string, unknown> = {};
    Object.defineProperty(delRow, "a", {
      enumerable: true,
      configurable: true,
      get() {
        Reflect.deleteProperty(delRow, "b");
        return 1;
      },
    });
    delRow.b = 2;
    await expect(
      serverRowsProg.with({
        rows: [new CustomRow() as never, delRow as never],
      })()
    ).rejects.toThrow(ValidationError);
    const delServer: Record<string, unknown> = {};
    Object.defineProperty(delServer, "a", {
      enumerable: true,
      configurable: true,
      get() {
        Reflect.deleteProperty(delServer, "b");
        return 1;
      },
    });
    delServer.b = 2;
    await expect(serverVecProg.with(delServer as never)()).rejects.toThrow(
      ValidationError
    );
    class CustomServer {
      q = [1, 0, 0];
    }
    // Non-plain server instance with a valid vector passes admission and runs against SQLite
    expect(await serverVecProg.with(new CustomServer())()).toEqual([
      { id: "dotted-json-1" },
      { id: "j1" },
      { id: "row-getter-1" },
    ]);

    // Sparse array hole refused
    // biome-ignore lint/suspicious/noSparseArray: intentional sparse array test
    const sparse = [1, , 3] as number[];
    const sparseErr = await run(captureSql().send, vecPlan, {
      q: sparse,
    }).catch((e) => e);
    expect(isProgramError(sparseErr)).toBe(true);
    if (isProgramError(sparseErr)) expect(sparseErr.code).toBe("INVALID_INPUT");

    // Non-array and invalid Proxy length refused
    for (const bad of [
      "not-array",
      new Proxy([1, 2, 3], {
        get(target, prop, receiver) {
          if (prop === "length") return -1;
          return Reflect.get(target, prop, receiver);
        },
      }),
    ]) {
      const err = await run(captureSql().send, vecPlan, {
        q: bad as unknown as number[],
      }).catch((e) => e);
      expect(isProgramError(err)).toBe(true);
      if (isProgramError(err)) expect(err.code).toBe("INVALID_INPUT");
    }
  });
});
