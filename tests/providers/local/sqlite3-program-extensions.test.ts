import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SQLite3Driver } from "@drivers/sqlite3";
import { EXTENSIONS } from "@tests/fixtures/program-extensions/corpus";
import { afterAll } from "vitest";
import { runCorpus } from "./program-write-cases";

const directory = mkdtempSync(join(tmpdir(), "viborm-program-extensions-"));
afterAll(() => rmSync(directory, { recursive: true, force: true }));

const location = join(directory, "extensions.sqlite");
runCorpus("program extensions on SQLite", EXTENSIONS, {
  dialect: "sqlite",
  child: "sqlite",
  location,
  createDriver: () => new SQLite3Driver({ dataDir: location }),
});
