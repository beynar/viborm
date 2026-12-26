/**
 * Program reads in the runtime a plan is made for: by the client, by the
 * compiled program, and by the plan as JSON text over the raw D1 binding.
 */
import { env } from "cloudflare:test";
import { D1Driver } from "@src/drivers/d1";
import { createMigrationClient } from "@src/migrations/client";
import type { MigrationClient } from "@src/migrations/client-driver";
import { d1Send } from "@src/program/run-entry";
import {
  type ProgramReads,
  settleReads,
} from "@tests/fixtures/program-read/corpus";
import { beforeAll, expect, test } from "vitest";

export function runD1ProgramReads<TClient extends MigrationClient>(
  reads: ProgramReads<TClient>
): void {
  let answered: Awaited<ReturnType<typeof settleReads>>;

  beforeAll(async () => {
    const db = reads.client(new D1Driver({ database: env.DB }));
    const migrations = createMigrationClient(db);
    const { statements } = await migrations.push({ dryRun: true });
    for (const { sql } of statements) await env.DB.prepare(sql).run();
    answered = await settleReads(reads, db, d1Send(env.DB));
  });

  test("the client answers every read, but where there is no row", () => {
    const errors = answered.direct.flatMap(({ error }) => error ?? []);
    expect(errors.filter((error) => error !== "NOT_FOUND")).toEqual([]);
  });
  test("a program answers what the client does", () => {
    expect(answered.program).toEqual(answered.direct);
  });
  test("its plan answers it over the raw binding", () => {
    expect(answered.plan).toEqual(answered.direct);
  });
}
