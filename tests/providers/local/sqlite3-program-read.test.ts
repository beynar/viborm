import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SQLite3Driver } from "@drivers/sqlite3";
import { programReads } from "@tests/fixtures/program-read/corpus";
import { placeReads } from "@tests/fixtures/program-read/places";
import { afterAll } from "vitest";
import { runProgramReads } from "./program-read-cases";

const directory = mkdtempSync(join(tmpdir(), "viborm-program-read-"));
afterAll(() => rmSync(directory, { recursive: true, force: true }));

const database = (name: string) => {
  const location = join(directory, name);
  return {
    child: "sqlite" as const,
    location,
    createDriver: () => new SQLite3Driver({ dataDir: location }),
  };
};
runProgramReads("SQLite", database("reads.sqlite"), programReads);
runProgramReads("SQLite, of points", database("places.sqlite"), placeReads);
