/**
 * Program reads inside a Durable Object, by the client and by the compiled
 * program: its storage binds a hundred values a statement, as D1 does.
 */
import { createDurableObjectDriver } from "@src/drivers/durable-object";
import { createMigrationClient } from "@src/migrations/client";
import type { MigrationClient } from "@src/migrations/client-driver";
import {
  type ProgramReads,
  programReads,
  settleReads,
} from "@tests/fixtures/program-read/corpus";
import { placeReads } from "@tests/fixtures/program-read/places";
import { expect, test } from "vitest";
import { inObject } from "./objects";

const answers = <TClient extends MigrationClient>(
  reads: ProgramReads<TClient>
) =>
  inObject(async ({ storage }) => {
    const db = reads.client(createDurableObjectDriver(storage));
    const migrations = createMigrationClient(db);
    const { consent } = await migrations.push({ dryRun: true });
    await migrations.push({ consent });
    return settleReads(reads, db);
  });

test("a program answers what the client does", async () => {
  const { direct, program } = await answers(programReads);
  expect(direct.filter((read) => read.error)).toEqual([
    { name: "findUniqueOrThrow #1", error: "NOT_FOUND" },
    { name: "findFirstOrThrow #1", error: "NOT_FOUND" },
  ]);
  expect(program).toEqual(direct);
}, 60_000);
test("a program answers the points the client does", async () => {
  const { direct, program } = await answers(placeReads);
  expect(direct.filter((read) => read.error)).toEqual([]);
  expect(program).toEqual(direct);
}, 60_000);
