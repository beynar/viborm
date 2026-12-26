/**
 * Runs one compiled write many times over a connection of its own, against
 * whoever else writes the file: it says it is ready, and starts when told to.
 */
import { once } from "node:events";
import Database from "better-sqlite3";

const [, , runnerUrl, location, plan, inputs, times] = process.argv;
const { run, sqliteSend } = await import(runnerUrl);
const db = new Database(location, { timeout: 30_000 });
const send = sqliteSend(db);
const program = JSON.parse(plan);
const given = JSON.parse(inputs);

process.stdout.write("ready\n");
await once(process.stdin, "data");
for (let made = 0; made < Number(times); made++)
  await run(send, program, given);
db.close();
process.stdin.destroy();
