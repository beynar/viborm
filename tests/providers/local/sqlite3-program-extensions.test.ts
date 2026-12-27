import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SQLite3Driver } from "@drivers/sqlite3";
import { sqliteSend } from "@src/program/run-entry";
import { EXTENSIONS } from "@tests/fixtures/program-extensions/corpus";
import { runPolicyVersion } from "@tests/fixtures/program-extensions/policy-version";
import { runManyParity } from "@tests/fixtures/program-extensions/run-many";
import { syncLiveSchema } from "@tests/fixtures/sync-schema";
import Database from "better-sqlite3";
import { afterAll } from "vitest";
import { runCorpus, runElsewhere } from "./program-write-cases";

const directory = mkdtempSync(join(tmpdir(), "viborm-program-extensions-"));
afterAll(() => rmSync(directory, { recursive: true, force: true }));

const location = join(directory, "extensions.sqlite");
runCorpus("program extensions on SQLite", EXTENSIONS, {
  dialect: "sqlite",
  child: "sqlite",
  location,
  createDriver: () => new SQLite3Driver({ dataDir: location }),
});

const versions = join(directory, "versions.sqlite");
runPolicyVersion("SQLite", {
  createDriver: () => new SQLite3Driver({ dataDir: versions }),
  sync: syncLiveSchema,
  away: async ({ seed, tables, ...asked }) =>
    runElsewhere("sqlite", versions, {
      reset: [],
      seed,
      tables,
      cases: [asked],
    })[0]!,
});

const grouped = join(directory, "grouped.sqlite");
runManyParity("SQLite", {
  createDriver: () => new SQLite3Driver({ dataDir: grouped }),
  sync: syncLiveSchema,
  open: () => {
    const raw = new Database(grouped);
    return { send: sqliteSend(raw), close: async () => raw.close() };
  },
});
