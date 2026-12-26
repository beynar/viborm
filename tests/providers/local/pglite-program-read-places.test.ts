/**
 * Its plan runs in this process: PostGIS in two at once is more memory than a
 * PGlite suite may take.
 */
import { PGliteDriver } from "@drivers/pglite";
import { PGlite } from "@electric-sql/pglite";
import { postgis } from "@electric-sql/pglite-postgis";
import { pgSend } from "@src/program/run-entry";
import { settleReads } from "@tests/fixtures/program-read/corpus";
import { placeReads } from "@tests/fixtures/program-read/places";
import { syncLiveSchema } from "@tests/fixtures/sync-schema";
import { expect, test } from "vitest";

test("points answer alike by the client, the program and its plan", async () => {
  const client = new PGlite({ extensions: { postgis } });
  try {
    await client.exec("CREATE EXTENSION postgis");
    const db = placeReads.client(new PGliteDriver({ client, postgis: true }));
    await syncLiveSchema(db);
    const answered = await settleReads(placeReads, db, pgSend(client));
    expect(answered.direct.filter((read) => read.error)).toEqual([]);
    expect(answered.program).toEqual(answered.direct);
    expect(answered.plan).toEqual(answered.direct);
  } finally {
    await client.close();
  }
}, 120_000);
