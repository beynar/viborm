import { EXTENSIONS } from "@tests/fixtures/program-extensions/corpus";
import { runCorpus } from "@tests/providers/local/program-write-cases";
import { describe } from "vitest";
import {
  createMySQL2Driver,
  dropEveryLiveTable,
  TEST_CONNECTION_STRING,
} from "./mysql2-fixtures";

describe.skipIf(!TEST_CONNECTION_STRING)("mysql2", () => {
  runCorpus("program extensions on MySQL", EXTENSIONS, {
    dialect: "mysql",
    child: "mysql",
    location: TEST_CONNECTION_STRING!,
    createDriver: createMySQL2Driver,
    drop: dropEveryLiveTable,
  });
});
