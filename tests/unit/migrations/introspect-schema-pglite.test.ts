/**
 * `introspectSchema` on PostgreSQL, through PGlite: the round trip to an empty
 * push plan, the skipped report, and a database VibORM pushed itself.
 */

import { PGliteDriver } from "@drivers/pglite";
import type { PGlite } from "@electric-sql/pglite";
import {
  closeTestPGlite,
  openTestPGlite,
} from "@tests/fixtures/pglite-lifecycle";
import { postgresIntrospectionSuite } from "./_introspect-postgres-suite";

let current: PGlite | undefined;

postgresIntrospectionSuite({
  async fresh() {
    if (current !== undefined) {
      const previous = current;
      current = undefined;
      await closeTestPGlite(previous);
    }
    current = openTestPGlite();
    return new PGliteDriver({ client: current });
  },
});
