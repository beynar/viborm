import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SQLite3Driver } from "@drivers/sqlite3";
import { EXTENSIONS } from "@tests/fixtures/program-extensions/corpus";
import { runPolicyVersion } from "@tests/fixtures/program-extensions/policy-version";
import { syncLiveSchema } from "@tests/fixtures/sync-schema";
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
