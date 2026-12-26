/** The raw client of `database`, and the runner's `send` over it. */
export async function open(
  { mysqlSend, pgSend, sqliteSend },
  database,
  location,
  { extension, readonly = false } = {}
) {
  if (database === "sqlite") {
    const { default: Database } = await import("better-sqlite3");
    const db = new Database(location, { readonly });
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
