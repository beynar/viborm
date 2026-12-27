/**
 * Programs of clients with extensions in the runtime a plan is made for: by
 * the bound client, by the program, and by the plan over the raw D1 binding.
 */
import { env } from "cloudflare:test";
import { D1Driver } from "@src/drivers/d1";
import { createMigrationClient } from "@src/migrations/client";
import { d1Send, run } from "@src/program/run-entry";
import {
  EXTENSION_TABLES,
  EXTENSIONS,
  extendedClients,
} from "@tests/fixtures/program-extensions/corpus";
import {
  POLICY_TABLES,
  runPolicyVersion,
} from "@tests/fixtures/program-extensions/policy-version";
import {
  RUN_MANY_TABLES,
  runManyParity,
} from "@tests/fixtures/program-extensions/run-many";
import { settle } from "@tests/fixtures/program-write/settle";
import { beforeAll, expect, test, vi } from "vitest";

const db = extendedClients(new D1Driver({ database: env.DB }));
let answered: Awaited<ReturnType<typeof EXTENSIONS.settle>>;

/** Makes the tables of `client`, beside those another made in this database. */
const sync = async (
  client: Parameters<typeof createMigrationClient>[0],
  tables: readonly string[]
) => {
  const migrations = createMigrationClient(client, { tables });
  const { statements } = await migrations.push({ dryRun: true });
  for (const { sql } of statements) await env.DB.prepare(sql).run();
};

beforeAll(async () => {
  await sync(db.base, EXTENSION_TABLES);
  answered = await EXTENSIONS.settle({
    db,
    reset: EXTENSIONS.resets.sqlite,
    send: d1Send(env.DB),
  });
}, 120_000);

test("a program answers what the client does, and leaves the same rows", () => {
  expect(answered.program).toEqual(answered.direct);
});

test("so does its plan over the raw binding", () => {
  expect(answered.plan).toEqual(answered.direct);
});

/** `d1Send` over the binding, and each batch it was asked for. */
const counting = () => {
  const batch = vi.fn((statements: Parameters<typeof env.DB.batch>[0]) =>
    env.DB.batch(statements)
  );
  return {
    batch,
    send: d1Send({ prepare: (sql) => env.DB.prepare(sql), batch }),
  };
};

runManyParity("D1", {
  createDriver: () => new D1Driver({ database: env.DB }),
  sync: (client) => sync(client, RUN_MANY_TABLES),
  open: counting,
});

/** How many batches each call of a stored plan was. */
const batches: number[] = [];
runPolicyVersion("D1", {
  createDriver: () => new D1Driver({ database: env.DB }),
  sync: (client) => sync(client, POLICY_TABLES),
  away: async ({ seed, plan, inputs, server, tables }) => {
    const { send, batch } = counting();
    await run(send, seed);
    batch.mockClear();
    const outcome = await settle(() => run(send, plan, inputs, server));
    batches.push(batch.mock.calls.length);
    const state = tables.map((table) => run(send, table));
    return { ...outcome, state: await Promise.all(state) };
  },
});

test("every step of a stored plan, and what refuses it, is one batch", () => {
  expect(batches).toEqual([1, 1]);
});
