import { runProgramReads } from "@tests/providers/local/program-read-cases";
import { describe } from "vitest";
import {
  createMySQL2Driver,
  dropEveryLiveTable,
  TEST_CONNECTION_STRING,
} from "./mysql2-fixtures";

describe.skipIf(!TEST_CONNECTION_STRING)("mysql2", () => {
  runProgramReads("MySQL", {
    child: "mysql",
    location: TEST_CONNECTION_STRING!,
    createDriver: createMySQL2Driver,
    reset: dropEveryLiveTable,
  });
});
