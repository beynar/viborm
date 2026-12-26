/** `d1Send` over a real D1 binding, in the runtime a compiled program is for. */
import { env } from "cloudflare:test";
import { type CompiledPlan, d1Send, run } from "@src/program/run-entry";
import { beforeAll, expect, test } from "vitest";

const probe: CompiledPlan<{ id: number; big: bigint }, unknown> = JSON.parse(
  JSON.stringify({
    v: 1,
    dialect: "sqlite",
    target: "d1",
    profile: { arrayDocs: true },
    inputs: [
      { name: "id", kind: "int" },
      { name: "big", kind: "bigint" },
    ],
    binds: [
      { k: "in", i: 0 },
      { k: "in", i: 1, spec: { type: "bigint", castBigInt: true } },
    ],
    choices: [],
    statements: [
      {
        parts: [
          "SELECT id, CAST(big AS TEXT) AS big FROM program_send_probe WHERE id = ",
          { p: 0 },
          " AND id + 0 = ",
          { p: 0 },
          " AND big = CAST(",
          { p: 1 },
          " AS INTEGER)",
        ],
      },
    ],
    answer: {
      step: 0,
      as: "first",
      empty: null,
      shape: {
        kind: "object",
        fields: {
          id: { kind: "scalar", type: "int", nullable: false },
          big: { kind: "scalar", type: "bigint", nullable: false },
        },
      },
    },
  })
);

beforeAll(async () => {
  await env.DB.batch([
    env.DB.prepare(
      "CREATE TABLE program_send_probe (id INTEGER PRIMARY KEY, big INTEGER)"
    ),
    env.DB.prepare(
      "INSERT INTO program_send_probe VALUES (1, 9007199254740993)"
    ),
  ]);
});

test("a program binds a repeated parameter once and reads it exactly", async () => {
  const send = d1Send(env.DB);
  const big = 9_007_199_254_740_993n;
  expect(await run(send, probe, { id: 1, big })).toEqual({ id: 1, big });
  expect(await run(send, probe, { id: 2, big })).toBeNull();
});

test("statements one of which fails leave nothing", async () => {
  const send = d1Send(env.DB);
  const insert = (id: number) => ({
    sql: "INSERT INTO program_send_probe VALUES (?1, ?1)",
    params: [id],
  });
  await expect(send([insert(2), insert(1)])).rejects.toThrow("UNIQUE");
  const [counted] = await send([
    { sql: "SELECT count(*) AS n FROM program_send_probe", params: [] },
  ]);
  expect(counted!.rows).toEqual([{ n: 1 }]);
});
