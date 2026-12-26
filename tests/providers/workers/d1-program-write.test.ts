/**
 * Program writes in the runtime a plan is made for: by the client, by the
 * compiled program, and by the plan as JSON text over the raw D1 binding,
 * where a program is one `batch`.
 */
import { env } from "cloudflare:test";
import { D1Driver } from "@src/drivers/d1";
import { createMigrationClient } from "@src/migrations/client";
import { d1Send, run } from "@src/program/run-entry";
import {
  programWriteClient,
  RESETS,
  settleWrites,
  transferProgram,
} from "@tests/fixtures/program-write/corpus";
import { beforeAll, expect, test, vi } from "vitest";

const db = programWriteClient(new D1Driver({ database: env.DB }));
let answered: Awaited<ReturnType<typeof settleWrites>>;

beforeAll(async () => {
  const migrations = createMigrationClient(db);
  const { statements } = await migrations.push({ dryRun: true });
  for (const { sql } of statements) await env.DB.prepare(sql).run();
  answered = await settleWrites({
    db,
    reset: RESETS.sqlite,
    send: d1Send(env.DB),
  });
}, 120_000);

test("a program answers what the client does, and leaves the same rows", () => {
  expect(answered.program).toEqual(answered.direct);
});

test("so does its plan over the raw binding", () => {
  expect(answered.plan).toEqual(answered.direct);
});

test("a transfer is one batch, held or refused", async () => {
  const batch = vi.fn((statements: Parameters<typeof env.DB.batch>[0]) =>
    env.DB.batch(statements)
  );
  const send = d1Send({ prepare: (sql) => env.DB.prepare(sql), batch });
  const plan = JSON.parse(JSON.stringify(transferProgram(db).compile()));
  await db.account.deleteMany();
  await db.account.createMany({
    data: [
      { id: "a", ownerId: "ada", email: "a", balance: 100 },
      { id: "b", ownerId: "bob", email: "b", balance: 0 },
    ],
  });
  const inputs = { from: "a", to: "b", amount: 100 };
  await expect(run(send, plan, inputs)).resolves.toMatchObject({ left: 0 });
  expect(batch).toHaveBeenCalledTimes(1);
  await expect(run(send, plan, inputs)).rejects.toMatchObject({
    code: "NOT_FOUND",
    model: "account",
    operation: "update",
  });
  expect(batch).toHaveBeenCalledTimes(2);
  const rows = await db.account.findMany({ orderBy: { id: "asc" } });
  expect(rows.map(({ balance }) => balance)).toEqual([0, 100]);
});
