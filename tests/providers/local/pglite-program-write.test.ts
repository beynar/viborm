import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PGliteDriver } from "@drivers/pglite";
import { afterAll } from "vitest";
import { runProgramWrites } from "./program-write-cases";

const location = mkdtempSync(join(tmpdir(), "viborm-program-write-"));
afterAll(() => rmSync(location, { recursive: true, force: true }));

runProgramWrites("PGlite", {
  dialect: "postgresql",
  child: "pglite",
  location,
  createDriver: () => new PGliteDriver({ dataDir: location }),
});
