import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SQLite3Driver } from "@drivers/sqlite3";
import { afterAll } from "vitest";
import { runProgramReads } from "./program-read-cases";

const directory = mkdtempSync(join(tmpdir(), "viborm-program-read-"));
const location = join(directory, "reads.sqlite");
afterAll(() => rmSync(directory, { recursive: true, force: true }));

runProgramReads("SQLite", {
  child: "sqlite",
  location,
  createDriver: () => new SQLite3Driver({ dataDir: location }),
});
