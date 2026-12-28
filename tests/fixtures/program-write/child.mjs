/**
 * Runs compiled writes in a process that holds no VibORM: the built runner, a
 * raw database client, and the plans as the JSON text they were handed over
 * in. Each case starts from the same rows, and answers with those it leaves.
 */
import { readFileSync } from "node:fs";
import { open } from "../program-read/open.mjs";
import { portable, restored } from "../program-read/portable.mjs";
import { refusalOf } from "./refusal.mjs";

const [, , runnerUrl, database, location] = process.argv;
const runner = await import(runnerUrl);
const { isProgramError, run } = runner;
const { send, close } = await open(runner, database, location);
const { reset, seed, tables, cases } = JSON.parse(readFileSync(0, "utf8"));

const outcomes = [];
for (const { plan, inputs, server } of cases) {
  for (const sql of reset) await send([{ sql, params: [] }]);
  await run(send, seed);
  const outcome = {};
  try {
    outcome.value = portable(
      await run(send, plan, restored(inputs), server && restored(server))
    );
  } catch (error) {
    outcome.error = isProgramError(error) ? refusalOf(error) : String(error);
  }
  outcome.state = [];
  for (const table of tables)
    outcome.state.push(portable(await run(send, table)));
  outcomes.push(outcome);
}
await close();
process.stdout.write(JSON.stringify(outcomes));
