import { PgDriver } from "@drivers/pg";
import { runProgramReads } from "@tests/providers/local/program-read-cases";
import { describe } from "vitest";
import { dropEveryLiveTable, TEST_CONNECTION_STRING } from "./pg-fixtures";

describe.skipIf(!TEST_CONNECTION_STRING)("pg", () => {
  runProgramReads("PostgreSQL", {
    child: "pg",
    location: TEST_CONNECTION_STRING!,
    createDriver: () => new PgDriver({ databaseUrl: TEST_CONNECTION_STRING }),
    reset: dropEveryLiveTable,
  });
});
