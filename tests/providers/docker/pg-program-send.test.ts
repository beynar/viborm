import { runProgramSendCases } from "@tests/providers/local/program-send-cases";
import { Client, Pool } from "pg";
import { describe } from "vitest";
import { TEST_CONNECTION_STRING } from "./pg-fixtures";

(TEST_CONNECTION_STRING ? describe : describe.skip)("pg", () => {
  runProgramSendCases("a pg pool", async () => {
    const client = new Pool({ connectionString: TEST_CONNECTION_STRING });
    return { client, close: () => client.end() };
  });
  runProgramSendCases("a pg client", async () => {
    const client = new Client({ connectionString: TEST_CONNECTION_STRING });
    await client.connect();
    return { client, close: () => client.end() };
  });
});
