import { PGlite } from "@electric-sql/pglite";
import { runProgramSendCases } from "./program-send-cases";

runProgramSendCases("PGlite", async () => {
  const client = new PGlite();
  return { client, close: () => client.close() };
});
