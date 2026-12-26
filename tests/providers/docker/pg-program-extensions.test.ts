import { PgDriver } from "@drivers/pg";
import { EXTENSIONS } from "@tests/fixtures/program-extensions/corpus";
import { runCorpus } from "@tests/providers/local/program-write-cases";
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
});
