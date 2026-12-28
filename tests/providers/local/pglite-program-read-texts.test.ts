import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PGliteDriver } from "@drivers/pglite";
import { textReads } from "@tests/fixtures/program-read/search";
import { afterAll } from "vitest";
import { runProgramReads } from "./program-read-cases";

const location = mkdtempSync(join(tmpdir(), "viborm-program-texts-"));
afterAll(() => rmSync(location, { recursive: true, force: true }));

runProgramReads(
  "PGlite, of texts",
  {
    child: "pglite",
    location,
    createDriver: () => new PGliteDriver({ dataDir: location }),
  },
  textReads
);
