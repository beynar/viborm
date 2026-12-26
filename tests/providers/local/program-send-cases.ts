/**
 * `pgSend` over a PostgreSQL client, the same for `pg` and PGlite: a program's
 * instants are the ones stored, whatever zone the process is in, and several
 * statements stand or fall together.
 */
import {
  type CompiledPlan,
  type Leaf,
  pgSend,
  run,
  type Send,
} from "@src/program/run-entry";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

const TABLE = '"program_send_probe"';
const leaf = (type: string, more: Partial<Leaf> = {}): Leaf => ({
  kind: "scalar",
  type,
  nullable: false,
  ...more,
});

/** The rows from `since` on, in every type a client's own parser would change. */
const probe: CompiledPlan<
  { since: string | Date; ids: number[]; day: string },
  Record<string, unknown>[]
> = JSON.parse(
  JSON.stringify({
    v: 1,
    id: "0".repeat(64),
    schemaHash: "1".repeat(64),
    rulesHash: "2".repeat(64),
    tables: { read: ["program_send_probe"], write: [] },
    dialect: "postgresql",
    target: "pg",
    profile: { dec: "text", arrayText: true },
    inputs: [
      { name: "since", kind: "datetime" },
      { name: "ids", kind: "int", list: true },
      { name: "day", kind: "date" },
    ],
    binds: [
      { k: "in", i: 0 },
      { k: "in", i: 1, pgArray: true },
      { k: "in", i: 2 },
    ],
    choices: [{ k: "empty", i: 1 }],
    statements: [
      {
        parts: [
          `SELECT * FROM ${TABLE} WHERE "zoned" >= `,
          { p: 0 },
          "::timestamptz AND ",
          {
            c: 0,
            b: {
              empty: ["true"],
              nonEmpty: ['"id" = ANY(', { p: 1 }, "::int[])"],
            },
          },
          ' AND "day" = ',
          { p: 2 },
          "::date",
        ],
      },
    ],
    answer: {
      step: 0,
      as: "many",
      shape: {
        kind: "object",
        fields: {
          id: leaf("int"),
          big: leaf("bigint"),
          price: leaf("decimal", { decimal: { precision: 30, scale: 10 } }),
          day: leaf("date"),
          local: leaf("datetime"),
          zoned: leaf("datetime"),
          moments: leaf("datetime", { list: true }),
          body: leaf("blob"),
          doc: leaf("json"),
        },
      },
    },
  })
);

export function runProgramSendCases(
  name: string,
  open: () => Promise<{
    readonly client: Parameters<typeof pgSend>[0];
    readonly close: () => Promise<void>;
  }>
): void {
  describe(`programs over ${name}`, () => {
    let send: Send;
    let close: () => Promise<void>;
    const zone = process.env.TZ;

    beforeAll(async () => {
      // Far from UTC: a `Date` a client builds in local time would show.
      process.env.TZ = "America/New_York";
      const opened = await open();
      send = pgSend(opened.client);
      close = opened.close;
      const statements = [
        `DROP TABLE IF EXISTS ${TABLE}`,
        `CREATE TABLE ${TABLE} ("id" int PRIMARY KEY, "big" bigint, "price" numeric(30,10), "day" date, "local" timestamp, "zoned" timestamptz, "moments" timestamptz[], "body" bytea, "doc" jsonb)`,
        `INSERT INTO ${TABLE} VALUES (1, 9007199254740993, 12345678901234567890.0123456789, '2024-01-02', '2024-01-02 03:04:05.678', '2024-01-02T03:04:05.678Z', ARRAY['2024-01-02T03:04:05Z'::timestamptz], '\\x00ff', '{"a":[1]}')`,
      ];
      await send(statements.map((sql) => ({ sql, params: [] })));
    });
    afterAll(async () => {
      await send([{ sql: `DROP TABLE ${TABLE}`, params: [] }]);
      await close();
      if (zone === undefined) Reflect.deleteProperty(process.env, "TZ");
      else process.env.TZ = zone;
    });

    test("reads the instants, days and exact numbers stored", async () => {
      expect(new Date(2024, 0, 2).getUTCHours()).toBe(5);
      const at = new Date("2024-01-02T03:04:05.678Z");
      const day = "2024-01-02";
      const [row, ...others] = await run(send, probe, {
        since: at,
        ids: [1, 2],
        day,
      });
      expect(others).toEqual([]);
      expect({ ...row, price: String(row!.price) }).toEqual({
        id: 1,
        big: 9_007_199_254_740_993n,
        price: "12345678901234567890.0123456789",
        day: new Date("2024-01-02T00:00:00.000Z"),
        local: at,
        zoned: at,
        moments: [new Date("2024-01-02T03:04:05Z")],
        body: Uint8Array.of(0, 255),
        doc: { a: [1] },
      });
      const later = "2024-01-02T03:04:05.679Z";
      expect(await run(send, probe, { since: later, ids: [], day })).toEqual(
        []
      );
    });

    test("keeps nothing of statements one of which fails", async () => {
      const remove = { sql: `DELETE FROM ${TABLE}`, params: [] };
      await expect(
        send([remove, { sql: "SELECT 1 / 0", params: [] }])
      ).rejects.toMatchObject({ code: "22012" });
      const count = {
        sql: `SELECT count(*)::int AS n FROM ${TABLE}`,
        params: [],
      };
      const [counted] = await send([count]);
      expect(counted!.rows).toEqual([{ n: 1 }]);
    });
  });
}
