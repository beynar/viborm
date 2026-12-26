/**
 * Runs compiled plans in a process that holds no VibORM: the built runner, a
 * raw database client, and the plans as the JSON text they were handed over in.
 */
import { readFileSync } from "node:fs";
import { portable, restored } from "./portable.mjs";

const [, , runnerUrl, database, location, extension] = process.argv;
const { isProgramError, mysqlSend, pgSend, run, sqliteSend } = await import(
  runnerUrl
);

async function open() {
  if (database === "sqlite") {
    const { default: Database } = await import("better-sqlite3");
    const db = new Database(location, { readonly: true });
    return { send: sqliteSend(db), close: () => db.close() };
  }
  if (database === "pglite") {
    const { PGlite } = await import("@electric-sql/pglite");
    const extensions =
      extension === "vector" && (await import("@electric-sql/pglite-pgvector"));
    const db = new PGlite(
      location,
      extensions && { extensions: { vector: extensions.vector } }
    );
    return { send: pgSend(db), close: () => db.close() };
  }
  if (database === "pg") {
    const { default: pg } = await import("pg");
    const pool = new pg.Pool({ connectionString: location });
    return { send: pgSend(pool), close: () => pool.end() };
  }
  const { createPool } = await import("mysql2/promise");
  const pool = createPool({ uri: location });
  return { send: mysqlSend(pool), close: () => pool.end() };
}

const { send, close } = await open();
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
