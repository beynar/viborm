/**
 * Migration V1 isolation contract for `_viborm_programs` (SQLite):
 * - Desired schemas and explicit `target.tables` refuse `_viborm_programs`
 * - Live `_viborm_programs` is ignored by push/dryRun (zero drift, zero drops)
 * - Cross-boundary FKs touching `_viborm_programs` are refused (unscoped & scoped)
 * - `introspectSchema` (`viborm pull`) skips `_viborm_programs` with explicit reason
 * - Full `reset` drops `_viborm_programs` and `store` auto-rebootstraps; scoped reset preserves it
 */
import { createClient } from "@client/client";
import { SQLite3Driver } from "@drivers/sqlite3";
import { MigrationError } from "@errors";
import { PROGRAM_STORE_TABLE } from "@migrations/control-types";
import {
  createMigrationClient,
  MemoryEstateStorage,
} from "@migrations/dialects/all";
import { introspectSchema } from "@migrations/introspect";
import { normalizeManagedTables } from "@migrations/target";
import { s } from "@schema";
import { define, store } from "@src/program";
import Database from "better-sqlite3";
import { describe, expect, test } from "vitest";

const RX_RESERVED = /reserved for VibORM's program store/;

const user = s
  .model({
    id: s.string().id(),
    name: s.string(),
  })
  .map("users");

describe("Migration V1 `_viborm_programs` isolation on SQLite", () => {
  test("refuses desired model, SQLite case-alias, and views colliding with `_viborm_programs`", async () => {
    expect(() => normalizeManagedTables([PROGRAM_STORE_TABLE])).toThrow(
      RX_RESERVED
    );
    expect(() =>
      normalizeManagedTables(["_VIBORM_PROGRAMS"], "sqlite")
    ).toThrow(RX_RESERVED);
    expect(() => normalizeManagedTables(["_VIBORM_PROGRAMS"], "mysql")).toThrow(
      RX_RESERVED
    );
    // PostgreSQL quoted identifiers are case-sensitive
    expect(normalizeManagedTables(["_VIBORM_PROGRAMS"], "postgresql")).toEqual([
      "_VIBORM_PROGRAMS",
    ]);

    for (const badName of [PROGRAM_STORE_TABLE, "_VIBORM_PROGRAMS"]) {
      const colliding = s.model({ id: s.string().id() }).map(badName);
      const raw = new Database(":memory:");
      try {
        const db = createClient({
          schema: { colliding },
          driver: new SQLite3Driver({ client: raw }),
        });
        const mig = createMigrationClient(db);
        await expect(mig.push({ dryRun: true })).rejects.toThrow(RX_RESERVED);
      } finally {
        raw.close();
      }
    }

    // Reserved view names (both lowercase and SQLite uppercase alias) are refused too!
    for (const badViewName of [PROGRAM_STORE_TABLE, "_VIBORM_PROGRAMS"]) {
      const raw = new Database(":memory:");
      try {
        const badView = s
          .view(() => user, { select: { id: true } })
          .map(badViewName);
        const db = createClient({
          schema: { user, badView },
          driver: new SQLite3Driver({ client: raw }),
        });
        const mig = createMigrationClient(db);
        await expect(mig.push({ dryRun: true })).rejects.toThrow(RX_RESERVED);
      } finally {
        raw.close();
      }
    }

    // Managed tables list with uppercase alias on SQLite migration client is refused!
    const rawAlias = new Database(":memory:");
    try {
      const db = createClient({
        schema: { user },
        driver: new SQLite3Driver({ client: rawAlias }),
      });
      expect(() =>
        createMigrationClient(db, { tables: ["_VIBORM_PROGRAMS"] })
      ).toThrow(RX_RESERVED);
    } finally {
      rawAlias.close();
    }
  });

  test("ignores live `_viborm_programs` in push, skips it in pull, refuses cross-boundary FK, and drops on full reset", async () => {
    const raw = new Database(":memory:");
    try {
      const db = createClient({
        schema: { user },
        driver: new SQLite3Driver({ client: raw }),
      });
      const storage = new MemoryEstateStorage();
      const mig = createMigrationClient(db, { storage });
      await mig.generate({ name: "init" });
      await mig.apply();

      // Bootstrap `_viborm_programs` via `store(db)`
      const programStore = store(db);
      const countUsers = define(db, ({ db }) => db.user.count());
      await programStore.save("countUsers", countUsers, { revision: "v1" });

      // Dry-run push sees zero changes and zero drops for `_viborm_programs`!
      const dryRun = await mig.push({ dryRun: true });
      expect(dryRun.statements).toEqual([]);

      // Verify confirms clean estate with zero drift!
      const verified = await mig.verify();
      expect(verified.ok).toBe(true);

      // `viborm pull` skips `_viborm_programs` with explicit reason
      const pulled = await introspectSchema({ driver: db.$driver });
      expect(pulled.skipped).toContainEqual({
        kind: "table",
        name: PROGRAM_STORE_TABLE,
        reason: "VibORM program store table",
      });
      expect(JSON.stringify(pulled.document)).not.toContain(
        PROGRAM_STORE_TABLE
      );

      // Incoming FK referencing `_viborm_programs` is refused!
      raw.exec(
        'CREATE TABLE "rogue_fk" ("id" TEXT PRIMARY KEY, "scope" TEXT, "hash" TEXT, FOREIGN KEY ("scope", "hash") REFERENCES "_viborm_programs"("scope", "hash"))'
      );
      await expect(mig.push({ dryRun: true })).rejects.toThrow(MigrationError);
      raw.exec('DROP TABLE "rogue_fk"');

      // Full reset drops `_viborm_programs`; store auto-rebootstraps on next write!
      await mig.reset();
      const existsAfterReset = raw
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?"
        )
        .get(PROGRAM_STORE_TABLE);
      expect(existsAfterReset).toBeUndefined();

      await programStore.save("afterReset", countUsers, { revision: "v2" });
      expect((await programStore.list()).map((r) => r.hash)).toEqual([
        "afterReset",
      ]);
    } finally {
      raw.close();
    }
  });
});
