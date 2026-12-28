import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PGliteDriver } from "@drivers/pglite";
import { programReads } from "@tests/fixtures/program-read/corpus";
import { afterAll } from "vitest";
import { runProgramReads } from "./program-read-cases";

const location = mkdtempSync(join(tmpdir(), "viborm-program-read-"));
afterAll(() => rmSync(location, { recursive: true, force: true }));

runProgramReads(
  "PGlite",
  {
    child: "pglite",
    location,
    createDriver: () => new PGliteDriver({ dataDir: location }),
  },
  programReads
);
