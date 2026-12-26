import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SQLite3Driver } from "@drivers/sqlite3";
import { afterAll } from "vitest";
import { runProgramWrites } from "./program-write-cases";

const directory = mkdtempSync(join(tmpdir(), "viborm-program-write-"));
afterAll(() => rmSync(directory, { recursive: true, force: true }));

const location = join(directory, "writes.sqlite");
runProgramWrites("SQLite", {
  dialect: "sqlite",
  child: "sqlite",
  location,
  createDriver: () => new SQLite3Driver({ dataDir: location }),
});
