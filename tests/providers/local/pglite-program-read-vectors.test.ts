import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PGliteDriver } from "@drivers/pglite";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { define } from "@src/program";
import { pgSend, run, type Send } from "@src/program/run-entry";
import { vectorReads } from "@tests/fixtures/program-read/search";
import { syncLiveSchema } from "@tests/fixtures/sync-schema";
import { afterAll, expect, test } from "vitest";
import { runProgramReads } from "./program-read-cases";

const SETTINGS = {
  sql: "SELECT current_setting('hnsw.iterative_scan', true) AS scan",
  params: [],
};

const location = mkdtempSync(join(tmpdir(), "viborm-program-vectors-"));
afterAll(() => rmSync(location, { recursive: true, force: true }));

runProgramReads(
  "PGlite, of vectors",
  {
    child: "pglite",
    location,
    extension: "vector",
    createDriver: () =>
      new PGliteDriver({
        dataDir: location,
        options: { extensions: { vector } },
        pgvector: true,
      }),
  },
  vectorReads
);

test("a row an approximate search chose leaves the steps after it untuned", async () => {
  const client = await PGlite.create({ extensions: { vector } });
  const db = vectorReads.client(new PGliteDriver({ client, pgvector: true }));
  try {
    await db.$executeRawUnsafe("CREATE EXTENSION vector");
    await syncLiveSchema(db);
    await vectorReads.seed(db);
    const { plan } = define(db, ({ db, step }) => {
      const nearest = step(
        db.chunk.findFirstOrThrow({
          where: { kind: "note" },
          orderBy: {
            embedding: {
              _distance: { to: [1, 0, 0], metric: "cosine", approximate: true },
            },
          },
        })
      );
      return db.chunk.findUnique({
        where: { id: nearest.id },
        select: { id: true, body: true },
      });
    });
    const settings: unknown[] = [];
    // What the transaction is left with, asked after each of its statements.
    const send: Send = async (batch) => {
      const asked = batch.flatMap((query) => [query, SETTINGS]);
      const results = await pgSend(client)(asked);
      settings.push(
        ...results.flatMap(({ rows }, index) => (index % 2 ? rows : []))
      );
      return results.filter((_, index) => index % 2 === 0);
    };
    expect(await run(send, plan)).toEqual({
      id: 2,
      body: "engineering architecture diagram",
    });
    const scans = settings.map((row) => (row as { scan: string }).scan);
    const tuned = scans.lastIndexOf("strict_order");
    // The statement that tunes and the one that chooses the row, and no other.
    expect(scans.filter((scan) => scan === "strict_order")).toHaveLength(2);
    expect(scans.slice(tuned + 1)).toContain("off");
    expect(scans.at(-1)).toBe("off");
  } finally {
    await db.$disconnect();
    await client.close();
  }
}, 60_000);
