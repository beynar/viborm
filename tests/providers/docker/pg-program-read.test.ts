import { PgDriver } from "@drivers/pg";
import { programReads } from "@tests/fixtures/program-read/corpus";
import { textReads } from "@tests/fixtures/program-read/search";
import { runProgramReads } from "@tests/providers/local/program-read-cases";
import { describe } from "vitest";
import { dropEveryLiveTable, TEST_CONNECTION_STRING } from "./pg-fixtures";

describe.skipIf(!TEST_CONNECTION_STRING)("pg", () => {
  const database = {
    child: "pg" as const,
    location: TEST_CONNECTION_STRING!,
    createDriver: () => new PgDriver({ databaseUrl: TEST_CONNECTION_STRING }),
    reset: dropEveryLiveTable,
  };
  runProgramReads("PostgreSQL", database, programReads);
  runProgramReads("PostgreSQL, of texts", database, textReads);
});
