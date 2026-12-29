/**
 * Migration V1 isolation & PostgreSQL catalog-digest parity for `_viborm_programs` on PGlite:
 * - Non-`public` schema + live `_viborm_programs` produces a non-undefined `postgresCatalogDigest`
 *   bit-for-bit identical to `fingerprintLive(introspectManaged(...))` and pre-store digest
 * - `push({ dryRun: true })` and `verify()` report zero drift & zero drops
 * - Cross-boundary FK or shared PG enum on `_viborm_programs` makes `postgresCatalogDigest`
 *   abstain (`undefined`) and `push` / `introspectManaged` refuse
 * - Malformed `_viborm_programs` (expression index) abstains cleanly
 * - `introspectSchema` (`viborm pull`) skips `_viborm_programs`
 * - Full `reset` drops `_viborm_programs` and `store` auto-rebootstraps
 */
import { createClient } from "@drivers/pglite";
import { CONTROL_TABLES, PROGRAM_STORE_TABLE } from "@migrations/control";
import {
  createMigrationClient,
  MemoryEstateStorage,
} from "@migrations/dialects/all";
import { postgresCatalogDigest } from "@migrations/drivers/postgres/catalog-digest";
import { introspectSchema } from "@migrations/introspect";
import { getPushMigrationDriver } from "@migrations/push/planner";
import { s } from "@schema";
import { define, store } from "@src/program";
import { openTestPGlite } from "@tests/fixtures/pglite-lifecycle";
import { beforeAll, describe, expect, it } from "vitest";
import { digestAndFingerprint } from "./_catalog-digest-corpus";

const RX_CROSSES_RESERVED = /crosses the reserved/;
const RX_SHARES_ENUM = /shares a managed enum/;

const database = openTestPGlite();
beforeAll(() => database.waitReady);

const statusEnum = s.enum(["open", "closed"]).name("ticket_status");
const ticket = s
  .model({
    id: s.string().id(),
    title: s.string(),
    status: statusEnum,
  })
  .map("tickets");

describe("PostgreSQL Migration V1 & catalog-digest isolation for `_viborm_programs`", () => {
  it("keeps catalog digest bit-for-bit identical in a non-public schema with `_viborm_programs` present", async () => {
    const namespace = "prog_store_ns";
    await database.exec(`CREATE SCHEMA "${namespace}"`);
    const orm = createClient({
      client: database,
      schema: { ticket },
      namespace,
    });
    const storage = new MemoryEstateStorage();
    const mig = createMigrationClient(orm, { storage });
    await mig.generate({ name: "init" });
    await mig.apply();

    const beforeStore = await digestAndFingerprint(orm);
    expect(beforeStore.digest).toBeTruthy();
    expect(beforeStore.digest).toBe(beforeStore.fingerprint);

    // Bootstrap `_viborm_programs` in `prog_store_ns` via `store(orm)`
    const programStore = store(orm);
    const countTickets = define(orm, ({ db }) => db.ticket.count());
    await programStore.save("countTickets", countTickets, { revision: "v1" });

    // Catalog digest MUST remain defined and bit-for-bit identical to pre-store digest AND full fingerprint!
    const withStore = await digestAndFingerprint(orm);
    expect(withStore.digest).toBe(beforeStore.digest);
    expect(withStore.digest).toBe(withStore.fingerprint);

    // Dry-run push and verify report zero drift and zero drops
    const dryRun = await mig.push({ dryRun: true });
    expect(dryRun.statements).toEqual([]);
    const verified = await mig.verify();
    expect(verified.ok).toBe(true);

    // `viborm pull` skips `_viborm_programs`
    const pulled = await introspectSchema({ driver: orm.$driver });
    expect(pulled.skipped).toContainEqual({
      kind: "table",
      name: PROGRAM_STORE_TABLE,
      reason: "VibORM program store table",
    });
    expect(JSON.stringify(pulled.document)).not.toContain(PROGRAM_STORE_TABLE);

    // Full reset drops `_viborm_programs`; publisher re-bootstraps automatically
    await mig.reset();
    const checkTable = await database.query(
      "SELECT 1 FROM information_schema.tables WHERE table_schema = $1 AND table_name = $2",
      [namespace, PROGRAM_STORE_TABLE]
    );
    expect(checkTable.rows).toHaveLength(0);

    await programStore.save("afterReset", countTickets, { revision: "v2" });
    expect((await programStore.list()).map((r) => r.hash)).toEqual([
      "afterReset",
    ]);
  });

  it("abstains in catalog digest and refuses in push when an FK or managed enum crosses `_viborm_programs`", async () => {
    const namespace = "prog_store_boundary";
    await database.exec(`CREATE SCHEMA "${namespace}"`);
    const orm = createClient({
      client: database,
      schema: { ticket },
      namespace,
    });
    const mig = createMigrationClient(orm);
    await mig.push();

    const programStore = store(orm);
    await programStore.ensureTable();
    const pushDriver = getPushMigrationDriver(orm);

    // 1. Cross-boundary FK referencing `_viborm_programs`
    await database.exec(
      `CREATE TABLE "${namespace}"."bad_ref" ("id" TEXT PRIMARY KEY, "scope" TEXT, "hash" TEXT, FOREIGN KEY ("scope", "hash") REFERENCES "${namespace}"."_viborm_programs"("scope", "hash"))`
    );
    const fkDigest = await postgresCatalogDigest(
      orm.$driver,
      pushDriver,
      CONTROL_TABLES
    );
    expect(fkDigest).toBeUndefined();
    await expect(mig.push({ dryRun: true })).rejects.toThrow(
      RX_CROSSES_RESERVED
    );
    await database.exec(`DROP TABLE "${namespace}"."bad_ref"`);

    // 2. `_viborm_programs` sharing a managed PG enum
    await database.exec(
      `ALTER TABLE "${namespace}"."_viborm_programs" ADD COLUMN "extra_status" "${namespace}"."ticket_status"`
    );
    const enumDigest = await postgresCatalogDigest(
      orm.$driver,
      pushDriver,
      CONTROL_TABLES
    );
    expect(enumDigest).toBeUndefined();
    await expect(mig.push({ dryRun: true })).rejects.toThrow(RX_SHARES_ENUM);
    await database.exec(
      `ALTER TABLE "${namespace}"."_viborm_programs" DROP COLUMN "extra_status"`
    );

    // 3. Expression index on `_viborm_programs` makes digest abstain cleanly
    await database.exec(
      `CREATE INDEX "bad_expr_idx" ON "${namespace}"."_viborm_programs" (lower("scope"))`
    );
    const exprDigest = await postgresCatalogDigest(
      orm.$driver,
      pushDriver,
      CONTROL_TABLES
    );
    expect(exprDigest).toBeUndefined();
  });
});
