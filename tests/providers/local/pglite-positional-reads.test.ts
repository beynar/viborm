/**
 * PGlite Driver Tests - collection reads as positional rows.
 *
 * A `findMany` is sent with PGlite's `rowMode: "array"` and decoded by
 * position; every other statement keeps keyed rows. The answers match keyed
 * rows for every scalar kind (including binary and temporal lists) and for
 * relations read as JSON. Derived drivers, parser overrides, transactions,
 * and clients ignoring `rowMode` keep keyed rows, while hostile wrappers
 * cannot pollute other clients or smuggle inherited cells or negative counts.
 */

import { createClient as createDriverClient } from "@client/client";
import { createClient, PGliteDriver } from "@drivers/pglite";
import { resolvePositionalResultDriver } from "@drivers/positional-result";
import { PGlite } from "@electric-sql/pglite";
import { s } from "@schema";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

const owner = s
  .model({
    id: s.string().id(),
    name: s.string(),
    items: s.toMany(() => item),
  })
  .map("pos_owner");

const item = s
  .model({
    id: s.string().id(),
    label: s.string().nullable(),
    count: s.int(),
    big: s.bigInt(),
    amount: s.decimal({ precision: 30, scale: 3 }),
    ratio: s.number(),
    flag: s.boolean(),
    at: s.dateTime(),
    stamps: s.dateTime().array(),
    raw: s.blob(),
    doc: s.json(),
    ownerId: s.string(),
    owner: s
      .toOne(() => owner)
      .fields("ownerId")
      .references("id"),
  })
  .map("pos_item");

const schema = { owner, item };

interface Sent {
  readonly sql: string;
  readonly rowMode?: string;
}

function recordingClient(pg: PGlite, ignoreRowMode = false) {
  const sent: Sent[] = [];
  const wrapped = {
    query: (
      sql: string,
      params?: unknown[],
      options?: {
        rowMode?: "array" | "object";
        parsers?: Record<number, unknown>;
      }
    ) => {
      sent.push(
        options?.rowMode === undefined
          ? { sql }
          : { sql, rowMode: options.rowMode }
      );
      if (ignoreRowMode && options?.rowMode) {
        const { rowMode: _dropped, ...rest } = options;
        return pg.query(sql, params, rest as never);
      }
      return pg.query(sql, params, options as never);
    },
    transaction: pg.transaction.bind(pg),
    close: pg.close.bind(pg),
  };
  return { wrapped, sent };
}

const open = (client: unknown) =>
  createClient({ schema, client: client as never });

const reads = async (db: ReturnType<typeof open>) => [
  await db.item.findMany({ orderBy: { id: "asc" } }),
  await db.owner.findMany({
    orderBy: { id: "asc" },
    include: { items: { orderBy: { id: "asc" } } },
  }),
  await db.item.findMany({
    where: { flag: true },
    select: { id: true, owner: { select: { name: true } } },
    orderBy: { id: "asc" },
  }),
  await db.item.findMany({ where: { id: "none" } }),
];

describe("pglite positional reads", () => {
  const pg = new PGlite();

  beforeAll(async () => {
    await pg.exec(`
      CREATE TABLE "pos_owner" ("id" text PRIMARY KEY, "name" text NOT NULL);
      CREATE TABLE "pos_item" (
        "id" text PRIMARY KEY,
        "label" text,
        "count" integer NOT NULL,
        "big" bigint NOT NULL,
        "amount" numeric(30, 3) NOT NULL,
        "ratio" double precision NOT NULL,
        "flag" boolean NOT NULL,
        "at" timestamptz NOT NULL,
        "stamps" timestamptz[] NOT NULL,
        "raw" bytea NOT NULL,
        "doc" jsonb NOT NULL,
        "ownerId" text NOT NULL REFERENCES "pos_owner"("id")
      );
      INSERT INTO "pos_owner" VALUES ('o1', 'One'), ('o2', 'Two');
      INSERT INTO "pos_item" VALUES
        ('i1', 'first', 1, 9007199254740993, 12.50, 0.25, true, '2026-01-02 03:04:05.678+00', ARRAY['2026-01-02 03:04:05.678+00'::timestamptz, '2026-01-03 00:00:00+00'::timestamptz], E'\\\\xdeadbeef', '{"a": [1, 2]}', 'o1'),
        ('i2', null, -2, -5, 0.001, -1.5, false, '1999-12-31 23:59:59.999+00', ARRAY[]::timestamptz[], E'\\\\x00ff', '"text"', 'o1'),
        ('i3', 'third', 3, 0, 1e20, 3, true, '2026-11-15 00:00:00+00', ARRAY['2026-11-15 00:00:00+00'::timestamptz], E'\\\\x', 'null', 'o2');
    `);
  });

  afterAll(async () => {
    await pg.close();
  });

  test("a collection read is sent as positional rows, other statements and transactions as keyed rows", async () => {
    const { wrapped, sent } = recordingClient(pg);
    const db = open(wrapped);
    await db.item.findMany({ orderBy: { id: "asc" } });
    await db.item.findUnique({ where: { id: "i1" } });
    await db.owner.update({ where: { id: "o2" }, data: { name: "Two" } });
    expect(sent.map((entry) => entry.rowMode)).toEqual([
      "array",
      undefined,
      undefined,
    ]);
    await db.$transaction(async (tx) => {
      await tx.item.findMany({ orderBy: { id: "asc" } });
    });
  });

  test("positional rows answer identically to keyed rows across scalar, binary, temporal-list, and relation types", async () => {
    const positional = recordingClient(pg);
    const keyed = recordingClient(pg);
    class Derived extends PGliteDriver {}
    const db = open(positional.wrapped);
    const reference = createDriverClient({
      schema,
      driver: new Derived({ client: keyed.wrapped as never }),
    });
    const answers = await reads(db);
    expect(positional.sent.every((entry) => entry.rowMode === "array")).toBe(
      true
    );
    expect(keyed.sent.every((entry) => entry.rowMode === undefined)).toBe(true);
    expect(answers).toEqual(await reads(reference as never));
    expect(answers[0]?.[0]).toMatchObject({
      big: 9_007_199_254_740_993n,
      raw: new Uint8Array([0xde, 0xad, 0xbe, 0xef]),
      doc: { a: [1, 2] },
    });
  });

  test("a supplied client that ignores rowMode falls back to keyed rows", async () => {
    const ignoring = recordingClient(pg, true);
    const keyed = recordingClient(pg);
    const db = open(ignoring.wrapped);
    const reference = createDriverClient({
      schema,
      driver: new (class extends PGliteDriver {})({
        client: keyed.wrapped as never,
      }),
    });
    expect(await reads(db)).toEqual(await reads(reference as never));
  });

  test("a hostile client mutating query options cannot affect another client", async () => {
    const hostile = {
      query: async (
        sql: string,
        params?: unknown[],
        options?: { rowMode?: string; parsers?: Record<number, unknown> }
      ) => {
        const res = await pg.query(sql, params, options as never);
        if (options) {
          expect(Object.isFrozen(options.parsers)).toBe(true);
          options.rowMode = "array";
          options.parsers = {};
        }
        return res;
      },
      transaction: pg.transaction.bind(pg),
      close: pg.close.bind(pg),
    };
    const hostileDb = open(hostile);
    const cleanDb = open(pg);

    await expect(
      hostileDb.owner.findUnique({ where: { id: "o1" } })
    ).resolves.toEqual({ id: "o1", name: "One" });
    await expect(
      cleanDb.owner.findUnique({ where: { id: "o1" } })
    ).resolves.toEqual({ id: "o1", name: "One" });
  });

  test("positional path refuses inherited sparse cells, negative affectedRows, and missing fields on nonempty array rows", async () => {
    // 1. Sparse array row with inherited prototype value at index 1
    const sparseClient = {
      query: async (sql: string, params?: unknown[], options?: unknown) => {
        const res = await pg.query(sql, params, options as never);
        const row = ["o1", "One"];
        Object.setPrototypeOf(
          row,
          Object.assign(Object.create(Array.prototype), { 1: "SMUGGLED" })
        );
        Reflect.deleteProperty(row, 1);
        return { ...res, rows: [row] };
      },
      transaction: pg.transaction.bind(pg),
      close: pg.close.bind(pg),
    };
    await expect(
      open(sparseClient).owner.findMany({ select: { id: true, name: true } })
    ).rejects.toThrow("absent");

    // 2. Negative affectedRows rejected on positional path just like keyed path
    const negCountClient = {
      query: async (sql: string, params?: unknown[], options?: unknown) => {
        const res = await pg.query(sql, params, options as never);
        return { ...res, affectedRows: -1 };
      },
      transaction: pg.transaction.bind(pg),
      close: pg.close.bind(pg),
    };
    await expect(
      open(negCountClient).owner.findMany({ select: { id: true } })
    ).rejects.toThrow("malformed rowCount");

    // 3. Missing fields with nonempty array rows rejected; empty headerless succeeds
    const noFieldsClient = {
      query: async (sql: string, params?: unknown[], options?: unknown) => {
        const res = await pg.query(sql, params, options as never);
        return { rows: res.rows, affectedRows: res.affectedRows };
      },
      transaction: pg.transaction.bind(pg),
      close: pg.close.bind(pg),
    };
    await expect(
      open(noFieldsClient).owner.findMany({ select: { id: true } })
    ).rejects.toThrow("malformed positional");
    await expect(
      open(noFieldsClient).owner.findMany({
        where: { id: "none" },
        select: { id: true },
      })
    ).resolves.toEqual([]);
  });

  test("custom driver or adapter parser disables positional transport", () => {
    const driver = new PGliteDriver({ client: pg });
    expect(resolvePositionalResultDriver(driver)).toBeTypeOf("function");
    driver.adapter.result.parseField = (v, _t, next) => next(v);
    expect(resolvePositionalResultDriver(driver)).toBeUndefined();
  });
});
