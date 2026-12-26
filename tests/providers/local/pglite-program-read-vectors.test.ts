import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PGliteDriver } from "@drivers/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { vectorReads } from "@tests/fixtures/program-read/search";
import { afterAll } from "vitest";
import { runProgramReads } from "./program-read-cases";

const location = mkdtempSync(join(tmpdir(), "viborm-program-vectors-"));
afterAll(() => rmSync(location, { recursive: true, force: true }));

runProgramReads(
  "PGlite, of vectors",
  {
    child: "pglite",
    location,
    extension: "vector",
    createDriver: () =>
      new PGliteDriver({
        dataDir: location,
        options: { extensions: { vector } },
        pgvector: true,
      }),
  },
  vectorReads
);
