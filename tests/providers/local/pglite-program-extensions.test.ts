import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PGliteDriver } from "@drivers/pglite";
import { EXTENSIONS } from "@tests/fixtures/program-extensions/corpus";
import { afterAll } from "vitest";
import { runCorpus } from "./program-write-cases";

const location = mkdtempSync(join(tmpdir(), "viborm-program-extensions-"));
afterAll(() => rmSync(location, { recursive: true, force: true }));

runCorpus("program extensions on PGlite", EXTENSIONS, {
  dialect: "postgresql",
  child: "pglite",
  location,
  createDriver: () => new PGliteDriver({ dataDir: location }),
});
