/**
 * `viborm/on` on in-memory SQLite (`on-behavior.ts`, which PGlite, PostgreSQL
 * and MySQL also run): the interactive driver, one without RETURNING
 * (MySQL's shape) and a batch-only one (D1's shape).
 */

import { createClient } from "@client/client";
import { s } from "@schema";
import { on } from "@src/on";
import { createInMemorySQLite3Driver } from "@tests/fixtures/drivers/sqlite3";
import { syncLiveSchema } from "@tests/fixtures/sync-schema";
import {
  createBatchOnlySQLite3Driver,
  createNonReturningSQLite3Driver,
} from "@tests/providers/local/sqlite3-fixtures";
import { expect, test } from "vitest";
import { runOnBehavior } from "./on-behavior";

runOnBehavior({ name: "SQLite3", createDriver: createInMemorySQLite3Driver });
runOnBehavior({
  name: "SQLite3 without RETURNING",
  createDriver: createNonReturningSQLite3Driver,
});
runOnBehavior({
  name: "SQLite3 batch-only",
  createDriver: createBatchOnlySQLite3Driver,
});

test("on() detaches Buffer blob fields into fresh Buffer copies", async () => {
  const fileModel = s.model({
    id: s.string().id(),
    payload: s.blob(),
  });
  const driver = createInMemorySQLite3Driver();
  const base = createClient({ schema: { file: fileModel }, driver });
  await syncLiveSchema(base as never);
  let seen: Buffer | Uint8Array | undefined;
  const db = base.$extends(
    on({
      file: {
        create: (rows) => {
          seen = rows[0]?.payload as Buffer | Uint8Array;
          if (seen) seen[0] = 0xff;
        },
      },
    })
  );
  try {
    const input = Buffer.from([1, 2, 3]);
    const created = await db.file.create({
      data: { id: "f1", payload: input },
    });
    expect(seen).toBeInstanceOf(Uint8Array);
    expect(created.payload[0]).toBe(1);
  } finally {
    await base.$disconnect();
  }
});
