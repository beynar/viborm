/**
 * Programs of clients with extensions in the runtime a plan is made for: by
 * the bound client, by the program, and by the plan over the raw D1 binding.
 */
import { env } from "cloudflare:test";
import { D1Driver } from "@src/drivers/d1";
import { createMigrationClient } from "@src/migrations/client";
import { d1Send } from "@src/program/run-entry";
import {
  EXTENSIONS,
  extendedClients,
} from "@tests/fixtures/program-extensions/corpus";
import { beforeAll, expect, test } from "vitest";

const db = extendedClients(new D1Driver({ database: env.DB }));
let answered: Awaited<ReturnType<typeof EXTENSIONS.settle>>;

beforeAll(async () => {
  const migrations = createMigrationClient(db.base);
  const { statements } = await migrations.push({ dryRun: true });
  for (const { sql } of statements) await env.DB.prepare(sql).run();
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
