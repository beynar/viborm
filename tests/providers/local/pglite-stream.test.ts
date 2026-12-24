/** `viborm/postgres/stream` on PGlite: no server needed. */

import { PGliteDriver } from "@drivers/pglite";
import { runStreamBehavior } from "@tests/contracts/drivers/postgres-stream.core.test";
import { openTestPGlite } from "@tests/fixtures/pglite-lifecycle";
import { describe } from "vitest";

describe("PGlite: viborm/postgres/stream", () => {
  runStreamBehavior(async () => ({
    driver: new PGliteDriver({ client: openTestPGlite() }),
  }));
});
