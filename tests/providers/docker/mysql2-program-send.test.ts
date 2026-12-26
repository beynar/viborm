/** `mysqlSend` over a real server: exact values, whatever zone the process is in. */
import {
  type CompiledPlan,
  type Leaf,
  mysqlSend,
  run,
} from "@src/program/run-entry";
import { createConnection, createPool } from "mysql2/promise";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { TEST_CONNECTION_STRING } from "./mysql2-fixtures";

const TABLE = "`program_send_probe`";
const leaf = (type: string, more: Partial<Leaf> = {}): Leaf => ({
  kind: "scalar",
  type,
  nullable: false,
  ...more,
});
const probe: CompiledPlan<
  { at: Date; bodies: Uint8Array[]; take: number },
  Record<string, unknown>[]
> = JSON.parse(
  JSON.stringify({
    v: 1,
    id: "0".repeat(64),
    schemaHash: "1".repeat(64),
    rulesHash: "2".repeat(64),
    tables: { read: ["program_send_probe"], write: [] },
    dialect: "mysql",
    target: "mysql",
    profile: { dec: "text" },
    inputs: [
      { name: "at", kind: "datetime" },
      { name: "bodies", kind: "blob", list: true },
      { name: "take", kind: "int", nonNegative: true },
    ],
    binds: [
      { k: "in", i: 0 },
      { k: "in", i: 1 },
      { k: "in", i: 2 },
    ],
    choices: [],
    statements: [
      {
        parts: [
          `SELECT * FROM ${TABLE} WHERE at = `,
          { p: 0 },
          " AND body IN (",
          { e: 1 },
          ") LIMIT ",
          { i: 2 },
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
          at: leaf("datetime"),
          body: leaf("blob"),
          doc: leaf("json"),
        },
      },
    },
  })
);

(TEST_CONNECTION_STRING ? describe : describe.skip)("mysql2", () => {
  const zone = process.env.TZ;
  const pool = createPool({ uri: TEST_CONNECTION_STRING });
  beforeAll(async () => {
    process.env.TZ = "America/New_York";
    await pool.query(`DROP TABLE IF EXISTS ${TABLE}`);
    await pool.query(
      `CREATE TABLE ${TABLE} (id INT PRIMARY KEY, big BIGINT, price DECIMAL(30,10), day DATE, at DATETIME(3), body VARBINARY(8), doc JSON)`
    );
    await pool.query(
      `INSERT INTO ${TABLE} VALUES (1, 9007199254740993, 12345678901234567890.0123456789, '2024-01-02', '2024-01-02 03:04:05.678', X'00FF', '{"a": [1]}')`
    );
  });
  afterAll(async () => {
    await pool.query(`DROP TABLE ${TABLE}`);
    await pool.end();
    if (zone === undefined) Reflect.deleteProperty(process.env, "TZ");
    else process.env.TZ = zone;
  });

  test("a program reads what is stored, over a pool or a connection", async () => {
    const at = new Date("2024-01-02T03:04:05.678Z");
    const inputs = {
      at,
      bodies: [Uint8Array.of(1), Uint8Array.of(0, 255)],
      take: 5,
    };
    const connection = await createConnection({ uri: TEST_CONNECTION_STRING! });
    for (const client of [pool, connection]) {
      const [row] = await run(mysqlSend(client), probe, inputs);
      expect({ ...row, price: String(row!.price) }).toEqual({
        id: 1,
        big: 9_007_199_254_740_993n,
        price: "12345678901234567890.0123456789",
        day: new Date("2024-01-02T00:00:00.000Z"),
        at,
        body: Uint8Array.of(0, 255),
        doc: { a: [1] },
      });
    }
    await connection.end();
  });

  test("statements one of which fails leave nothing", async () => {
    const send = mysqlSend(pool);
    const remove = { sql: `DELETE FROM ${TABLE}`, params: [] };
    await expect(
      send([remove, { sql: "SELECT nowhere", params: [] }])
    ).rejects.toMatchObject({ code: "ER_BAD_FIELD_ERROR" });
    const [counted] = await send([
      { sql: `SELECT id FROM ${TABLE}`, params: [] },
    ]);
    expect(counted!.rows).toEqual([{ id: 1 }]);
  });
});
