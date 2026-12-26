import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { pathToFileURL } from "node:url";
import { SQLite3Driver } from "@drivers/sqlite3";
import {
  programWriteClient,
  transferProgram,
} from "@tests/fixtures/program-write/corpus";
import { REPOSITORY_ROOT } from "@tests/fixtures/repo-paths";
import { syncLiveSchema } from "@tests/fixtures/sync-schema";
import Database from "better-sqlite3";
import { afterAll, expect, test } from "vitest";
import { RUNNER, runProgramWrites } from "./program-write-cases";

const directory = mkdtempSync(join(tmpdir(), "viborm-program-write-"));
afterAll(() => rmSync(directory, { recursive: true, force: true }));

const location = join(directory, "writes.sqlite");
runProgramWrites("SQLite", {
  dialect: "sqlite",
  child: "sqlite",
  location,
  createDriver: () => new SQLite3Driver({ dataDir: location }),
});

test("two connections write one file at once, and none is refused", async () => {
  const TIMES = 400;
  const file = join(directory, "race.sqlite");
  // A reader of this mode goes on while another connection writes: what it
  // read is then too old to write from.
  const client = new Database(file);
  client.pragma("journal_mode = WAL");
  const db = programWriteClient(new SQLite3Driver({ client }));
  await syncLiveSchema(db);
  await db.account.createMany({
    data: [
      { id: "a", ownerId: "ada", email: "a", balance: 5000 },
      { id: "b", ownerId: "bob", email: "b", balance: 5000 },
    ],
  });
  const plan = JSON.stringify(transferProgram(db).compile());

  const racer = (inputs: object) => {
    const child = spawn(process.execPath, [
      join(REPOSITORY_ROOT, "tests/fixtures/program-write/race.mjs"),
      pathToFileURL(RUNNER).href,
      file,
      plan,
      JSON.stringify(inputs),
      String(TIMES),
    ]);
    const said = text(child.stderr);
    return { child, ready: once(child.stdout, "data"), said };
  };
  const racers = [
    racer({ from: "a", to: "b", amount: 3 }),
    racer({ from: "b", to: "a", amount: 1 }),
  ];
  await Promise.all(racers.map(({ ready }) => ready));
  for (const { child } of racers) child.stdin.write("go\n");
  expect(await Promise.all(racers.map(({ said }) => said))).toEqual(["", ""]);

  const rows = await db.account.findMany({ orderBy: { id: "asc" } });
  expect(rows.map(({ balance }) => balance)).toEqual([
    5000 - 2 * TIMES,
    5000 + 2 * TIMES,
  ]);
  expect(await db.transfer.count()).toBe(2 * TIMES);
  await db.$disconnect();
  client.close();
}, 60_000);
