/**
 * Runs compiled plans in a process that holds no VibORM: the built runner, a
 * raw database client, and the plans as the JSON text they were handed over in.
 */
import { readFileSync } from "node:fs";
import { open } from "./open.mjs";
import { portable, restored } from "./portable.mjs";

const [, , runnerUrl, database, location, extension] = process.argv;
const runner = await import(runnerUrl);
const { isProgramError, run } = runner;

const { send, close } = await open(runner, database, location, {
  extension,
  readonly: true,
});
const answers = [];
for (const { plan, inputs } of JSON.parse(readFileSync(0, "utf8"))) {
  try {
    const value = await run(send, plan, restored(inputs));
    answers.push({ value: JSON.stringify(portable(value)) });
  } catch (error) {
    answers.push({
      error: isProgramError(error) ? error.code : String(error),
    });
  }
}
await close();
process.stdout.write(JSON.stringify(answers));
