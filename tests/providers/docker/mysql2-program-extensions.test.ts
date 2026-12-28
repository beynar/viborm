import { mysqlSend } from "@src/program/run-entry";
import { EXTENSIONS } from "@tests/fixtures/program-extensions/corpus";
import { runManyParity } from "@tests/fixtures/program-extensions/run-many";
import { syncLiveSchema } from "@tests/fixtures/sync-schema";
import { runCorpus } from "@tests/providers/local/program-write-cases";
import { createPool } from "mysql2/promise";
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
  // A skipped suite is still described, and this one makes its driver there.
  if (!TEST_CONNECTION_STRING) return;
  const uri = TEST_CONNECTION_STRING;
  runManyParity("MySQL", {
    createDriver: createMySQL2Driver,
    sync: async (db) => {
      await dropEveryLiveTable();
      await syncLiveSchema(db);
    },
    open: () => {
      const pool = createPool({ uri });
      return { send: mysqlSend(pool), close: () => pool.end() };
    },
  });
});
