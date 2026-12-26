/**
 * The program corpus in the runtime a plan is made for: by the client, by the
 * compiled program, and by the plan as JSON text over the raw D1 binding.
 */
import { env } from "cloudflare:test";
import { D1Driver } from "@src/drivers/d1";
import { createMigrationClient } from "@src/migrations/client";
import { d1Send, run } from "@src/program/run-entry";
import {
  programReadClient,
  programReadCorpus,
  type SettledRead,
  seedProgramReads,
  settleRead,
} from "@tests/fixtures/program-read/corpus";
import { beforeAll, expect, test } from "vitest";

let direct: SettledRead[];
let program: SettledRead[];
let elsewhere: SettledRead[];

beforeAll(async () => {
  const db = programReadClient(new D1Driver({ database: env.DB }));
  const { statements } = await createMigrationClient(db).push({ dryRun: true });
  for (const { sql } of statements) await env.DB.prepare(sql).run();
  await seedProgramReads(db);
  const send = d1Send(env.DB);
  [direct, program, elsewhere] = [[], [], []];
  for (const read of programReadCorpus(db)) {
    const plan = JSON.parse(JSON.stringify(read.plan));
    direct.push(await settleRead(read.name, read.direct));
    program.push(await settleRead(read.name, read.program));
    elsewhere.push(
      await settleRead(read.name, () => run(send, plan, read.inputs))
    );
  }
});

test("a program answers what the client does", () => {
  expect(program).toEqual(direct);
});
test("its plan answers it over the raw binding", () => {
  expect(elsewhere).toEqual(direct);
});
