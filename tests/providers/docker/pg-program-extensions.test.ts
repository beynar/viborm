import { PgDriver } from "@drivers/pg";
import { EXTENSIONS } from "@tests/fixtures/program-extensions/corpus";
import { runPolicyVersion } from "@tests/fixtures/program-extensions/policy-version";
import { syncLiveSchema } from "@tests/fixtures/sync-schema";
import {
  runCorpus,
  runElsewhere,
} from "@tests/providers/local/program-write-cases";
import { describe } from "vitest";
import { dropEveryLiveTable, TEST_CONNECTION_STRING } from "./pg-fixtures";

describe.skipIf(!TEST_CONNECTION_STRING)("pg", () => {
  runCorpus("program extensions on PostgreSQL", EXTENSIONS, {
    dialect: "postgresql",
    child: "pg",
    location: TEST_CONNECTION_STRING!,
    createDriver: () => new PgDriver({ databaseUrl: TEST_CONNECTION_STRING }),
    drop: dropEveryLiveTable,
  });
  // A skipped suite is still described, and this one makes its driver there.
  if (!TEST_CONNECTION_STRING) return;
  const databaseUrl = TEST_CONNECTION_STRING;
  runPolicyVersion("PostgreSQL", {
    createDriver: () => new PgDriver({ databaseUrl }),
    sync: async (db) => {
      await dropEveryLiveTable();
      await syncLiveSchema(db);
    },
    away: async ({ seed, tables, ...asked }) =>
      runElsewhere("pg", databaseUrl, {
        reset: [],
        seed,
        tables,
        cases: [asked],
      })[0]!,
  });
});
