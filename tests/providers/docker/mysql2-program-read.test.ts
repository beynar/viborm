import { programReads } from "@tests/fixtures/program-read/corpus";
import { placeReads } from "@tests/fixtures/program-read/places";
import { runProgramReads } from "@tests/providers/local/program-read-cases";
import { describe } from "vitest";
import {
  createMySQL2Driver,
  dropEveryLiveTable,
  TEST_CONNECTION_STRING,
} from "./mysql2-fixtures";

describe.skipIf(!TEST_CONNECTION_STRING)("mysql2", () => {
  const database = {
    child: "mysql" as const,
    location: TEST_CONNECTION_STRING!,
    createDriver: createMySQL2Driver,
    reset: dropEveryLiveTable,
  };
  runProgramReads("MySQL", database, programReads);
  runProgramReads("MySQL, of points", database, placeReads);
});
