/**
 * Programs v3 — Brick 3: Automagic DB Program Store (`viborm/program/store` & `store(client)`)
 * - DDL/DML across SQLite (`better-sqlite3`), PostgreSQL (`PGlite`), and MySQL SQL generation
 * - Strict missing-table detection (PG 42P01, SQLite/D1 envelopes, MySQL 1146; rejects suffixes & columns)
 * - Native Web Crypto HKDF-SHA-256 + AES-256-GCM + AAD binding `(scope, hash, contentHash, revision)`
 * - Canonical `content_hash` verification (plaintext & encrypted) and deep `validatePlanBody` + deep freeze
 * - Database-isolated LRU `programCache` + generation-keyed singleflight + generation fencing
 * - `verifyActive` in-place overwrite detection, single auto-retry, lazy `(meta) => args` recomputation,
 *   private guard provenance (forged `ProgramError` never retries), non-resurrection of revoked plans,
 *   `onMiss` `ON CONFLICT DO NOTHING` non-overwrite, and `StoredGuard` compile-time + runtime safety
 */
import { createClient } from "@client/client";
import { BigQueryDriver } from "@drivers/bigquery";
import { D1Driver } from "@drivers/d1";
import { MySQL2Driver } from "@drivers/mysql2";
import { PgDriver } from "@drivers/pg";
import { SQLite3Driver } from "@drivers/sqlite3";
import {
  QueryError,
  UnsupportedOperationError,
  VibORMErrorCode,
} from "@errors";
import { PROGRAM_STORE_TABLE as MIGRATION_PROGRAM_STORE_TABLE } from "@migrations/control-types";
import { s } from "@schema";
import { define, store } from "@src/program";
import {
  isProgramError,
  ProgramError,
  type Send,
  sqliteSend,
} from "@src/program/run-entry";
import {
  cacheEvict,
  cachePartitionGen,
  cacheSet,
} from "@src/program/store-cache";
import {
  canonicalJson,
  copySecretBytes,
  decodeStoredPayload,
  deriveSecretMaterial,
  encodeStoredPayload,
  stripPlan,
} from "@src/program/store-codec";
import {
  PROGRAM_STORE_TABLE,
  programCache,
  type StoredGuard,
  stored,
} from "@src/program/store-entry";
import {
  clearScopeQuery,
  ddlQueries,
  decodeNullableText,
  decodeStoreText,
  decodeUpdatedAt,
  deleteHashesQueries,
  getManyQueries,
  isMissingStoreTable,
  listQuery,
  pruneExceptQuery,
  storeIndexName,
  syncQueries,
  upsertManyQueries,
  utf8Bytes,
  validateIdentifier,
  validateStoreKey,
  verifyActiveGuards,
} from "@src/program/store-sql";
import { validatePlanBody } from "@src/program/store-validate";
import { softDelete } from "@src/soft-delete";
import { syncLiveSchema } from "@tests/fixtures/sync-schema";
import Database from "better-sqlite3";
import { beforeAll, beforeEach, describe, expect, test } from "vitest";

const item = s
  .model({
    id: s.string().id(),
    title: s.string(),
    qty: s.int(),
  })
  .map("store_items");

const sqliteRaw = new Database(":memory:");
const sqliteDb = createClient({
  schema: { item },
  driver: new SQLite3Driver({ client: sqliteRaw }),
});
const sqliteSender = sqliteSend(sqliteRaw);

beforeAll(async () => {
  await syncLiveSchema(sqliteDb);
});

beforeEach(() => {
  sqliteRaw.exec('DELETE FROM "store_items"');
  sqliteRaw.exec('DROP TABLE IF EXISTS "_viborm_programs"');
});

describe("contract parity, identifier validation, and missing-table classification", () => {
  test("PROGRAM_STORE_TABLE matches migration control-types constant", () => {
    expect(PROGRAM_STORE_TABLE).toBe("_viborm_programs");
    expect(PROGRAM_STORE_TABLE).toBe(MIGRATION_PROGRAM_STORE_TABLE);
  });

  test("storeIndexName stays <= 63 UTF-8 bytes even for long and multi-byte table names", () => {
    expect(storeIndexName("_viborm_programs")).toBe(
      "_viborm_programs_scope_rev_idx"
    );
    const longAscii = "a".repeat(63);
    const longMulti = "é".repeat(31); // 62 UTF-8 bytes
    for (const name of [longAscii, longMulti]) {
      const idx = storeIndexName(name);
      expect(utf8Bytes(idx)).toBeLessThanOrEqual(63);
      expect(idx.endsWith("_sr_idx")).toBe(true);
    }
    expect(storeIndexName(`${"a".repeat(62)}1`)).not.toBe(
      storeIndexName(`${"a".repeat(62)}2`)
    );
  });

  test("isMissingStoreTable matches exact table across PG, SQLite/D1, MySQL and rejects suffixes/columns/permissions", () => {
    // SQLite & D1
    expect(
      isMissingStoreTable(
        new Error("no such table: _viborm_programs"),
        "sqlite",
        "_viborm_programs"
      )
    ).toBe(true);
    expect(
      isMissingStoreTable(
        new Error("D1_ERROR: no such table: _viborm_programs: SQLITE_ERROR"),
        "sqlite",
        "_viborm_programs"
      )
    ).toBe(true);
    expect(
      isMissingStoreTable(
        new Error('SQLiteError: no such table: main."_viborm_programs"'),
        "sqlite",
        "_viborm_programs"
      )
    ).toBe(true);
    // Rejects suffixed table names and missing column
    expect(
      isMissingStoreTable(
        new Error("no such table: _viborm_programs-old"),
        "sqlite",
        "_viborm_programs"
      )
    ).toBe(false);
    expect(
      isMissingStoreTable(
        new Error(
          "D1_ERROR: no such table: _viborm_programs-old: SQLITE_ERROR"
        ),
        "sqlite",
        "_viborm_programs"
      )
    ).toBe(false);
    expect(
      isMissingStoreTable(
        new Error("no such column: content_hash"),
        "sqlite",
        "_viborm_programs"
      )
    ).toBe(false);

    // PostgreSQL
    expect(
      isMissingStoreTable(
        Object.assign(
          new Error('relation "public._viborm_programs" does not exist'),
          { code: "42P01" }
        ),
        "postgresql",
        "_viborm_programs",
        "public"
      )
    ).toBe(true);
    expect(
      isMissingStoreTable(
        Object.assign(
          new Error('relation "public._viborm_programs-old" does not exist'),
          { code: "42P01" }
        ),
        "postgresql",
        "_viborm_programs",
        "public"
      )
    ).toBe(false);
    expect(
      isMissingStoreTable(
        Object.assign(new Error("permission denied"), { code: "42501" }),
        "postgresql",
        "_viborm_programs"
      )
    ).toBe(false);

    // MySQL
    expect(
      isMissingStoreTable(
        Object.assign(new Error("Table 'app._viborm_programs' doesn't exist"), {
          code: "ER_NO_SUCH_TABLE",
          errno: 1146,
        }),
        "mysql",
        "_viborm_programs"
      )
    ).toBe(true);
    expect(
      isMissingStoreTable(
        Object.assign(
          new Error("Table 'app._viborm_programs-old' doesn't exist"),
          { code: "ER_NO_SUCH_TABLE", errno: 1146 }
        ),
        "mysql",
        "_viborm_programs"
      )
    ).toBe(false);
    expect(
      isMissingStoreTable(
        Object.assign(new Error("Unknown column 'content_hash'"), {
          code: "ER_BAD_FIELD_ERROR",
          errno: 1054,
        }),
        "mysql",
        "_viborm_programs"
      )
    ).toBe(false);
  });

  test("MySQL DDL uses VARBINARY + InnoDB and verifyActiveGuards quotes dialect identifiers & consecutive PG params", () => {
    const [mysqlDdl] = ddlQueries("mysql", "_viborm_programs");
    expect(mysqlDdl!.sql).toContain("VARBINARY(191)");
    expect(mysqlDdl!.sql).toContain("ENGINE=InnoDB");
    expect(mysqlDdl!.sql).toContain("LONGTEXT");

    const [pgNoRev] = verifyActiveGuards(
      "postgresql",
      '"_viborm_programs"',
      "org1",
      [{ hash: "h1", contentHash: "a".repeat(64) }]
    );
    expect("check" in pgNoRev! && pgNoRev.check).toContain("$4");
    expect("check" in pgNoRev! && pgNoRev.check).not.toContain("$5");
    expect(pgNoRev!.params).toHaveLength(4);

    const [pgWithRev] = verifyActiveGuards(
      "postgresql",
      '"_viborm_programs"',
      "org1",
      [{ hash: "h1", contentHash: "a".repeat(64) }],
      "v2"
    );
    expect("check" in pgWithRev! && pgWithRev.check).toContain("$5");
    expect(pgWithRev!.params).toHaveLength(5);

    const [mysqlGuard] = verifyActiveGuards(
      "mysql",
      "`_viborm_programs`",
      "org1",
      [{ hash: "h1", contentHash: "a".repeat(64) }],
      "v2"
    );
    expect("check" in mysqlGuard! && mysqlGuard.check).toContain(
      "`scope` = ? AND `revision` = ?"
    );
    expect("check" in mysqlGuard! && mysqlGuard.check).toContain(
      "(`hash` = ? AND `content_hash` = ?)"
    );
  });

  test("store(client) rejects read-only drivers before any DB call", () => {
    const bqClient = createClient({
      schema: { item },
      driver: new BigQueryDriver({
        projectId: "p",
        dataset: "d",
        credentials: { client_email: "a@b.c", private_key: "k" },
      }),
    });
    expect(() => store(bqClient)).toThrow(UnsupportedOperationError);
  });
});

describe("SQLite & PostgreSQL end-to-end store lifecycle, chunking, sync, and re-bootstrap", () => {
  test("SQLite: store(client) save/saveMany (>11 chunked)/sync/pruneExcept/delete/clear/list + re-bootstrap after drop", async () => {
    await sqliteDb.item.createMany({
      data: [
        { id: "i1", title: "Alpha", qty: 5 },
        { id: "i2", title: "Beta", qty: 10 },
      ],
    });

    const getById = define(
      sqliteDb,
      { input: { id: "string" } },
      ({ db, input }) =>
        db.item.findUnique({
          where: { id: input.id },
          select: { id: true, title: true, qty: true },
        })
    );
    const listAll = define(sqliteDb, ({ db }) =>
      db.item.findMany({ orderBy: { id: "asc" }, select: { id: true } })
    );

    const publisher = store(sqliteDb, { scope: "org-a" });
    // Before bootstrap: list returns [] and pruneExcept/delete/clear return 0
    expect(await publisher.list()).toEqual([]);
    expect(await publisher.pruneExcept("v1")).toBe(0);
    expect(await publisher.delete("missing")).toBe(0);
    expect(await publisher.clear()).toBe(0);

    // saveMany with 15 rows (>11 SQLite chunk cap!)
    const manyEntries = Array.from({ length: 15 }, (_, i) => ({
      hash: `h-${String(i).padStart(2, "0")}`,
      plan: i === 0 ? getById : listAll,
      revision: "r1",
    }));
    const saved = await publisher.saveMany(manyEntries);
    expect(saved).toHaveLength(15);
    expect((await publisher.list()).length).toBe(15);

    // Duplicate hash refused
    const dupErr = await publisher
      .saveMany([
        { hash: "dup", plan: listAll },
        { hash: "dup", plan: listAll },
      ])
      .catch((e) => e);
    expect(isProgramError(dupErr)).toBe(true);
    expect(dupErr.code).toBe("INVALID_INPUT");

    // sync replaces scope atomically (even when reusing revision "r1")
    await publisher.sync("r1", {
      getById,
      listAll,
    });
    const afterSync = await publisher.list();
    expect(afterSync.map((r) => r.hash)).toEqual(["getById", "listAll"]);
    expect(afterSync[0]!.revision).toBe("r1");
    expect(typeof afterSync[0]!.updatedAt).toBe("number");

    // Execute via typed stored() runner
    const catalog = { getById, listAll };
    const runner = stored<typeof catalog>(sqliteSender, { scope: "org-a" });
    expect(await runner.exec("getById", { id: "i1" })).toEqual({
      id: "i1",
      title: "Alpha",
      qty: 5,
    });
    expect(await runner.many([["getById", { id: "i2" }], ["listAll"]])).toEqual(
      [{ id: "i2", title: "Beta", qty: 10 }, [{ id: "i1" }, { id: "i2" }]]
    );

    // pruneExcept keeps matching revision, drops older
    await publisher.save("newOne", listAll, { revision: "r2" });
    expect(await publisher.pruneExcept("r2")).toBe(2);
    expect((await publisher.list()).map((r) => r.hash)).toEqual(["newOne"]);

    // Empty sync clears scope
    await publisher.sync("r3", []);
    expect(await publisher.list()).toEqual([]);

    // Drop table externally (simulating live-reset) -> already-bootstrapped publisher re-bootstraps automatically!
    sqliteRaw.exec('DROP TABLE "_viborm_programs"');
    await publisher.save("afterReset", listAll, { revision: "r4" });
    expect((await publisher.list()).map((r) => r.hash)).toEqual(["afterReset"]);
  });

  test("SQLite verifyActive detects in-place overwrite (same hash & revision) and recomputes lazy meta callback on retry", async () => {
    await sqliteDb.item.createMany({
      data: [
        { id: "v1", title: "One", qty: 11 },
        { id: "v2", title: "Two", qty: 22 },
      ],
    });
    const byIdTitle = define(
      sqliteDb,
      { input: { id: "string" } },
      ({ db, input }) =>
        db.item.findUnique({
          where: { id: input.id },
          select: { id: true, title: true },
        })
    );
    const byIdQty = define(
      sqliteDb,
      { input: { id: "string" } },
      ({ db, input }) =>
        db.item.findUnique({
          where: { id: input.id },
          select: { id: true, qty: true },
        })
    );

    const pub = store(sqliteDb, { scope: "overwrite", secret: "sec-1" });
    await pub.sync("rev-1", {
      byId: { plan: byIdTitle, meta: { version: 1 } },
    });

    const staleEvents: string[][] = [];
    const runner = stored<
      { byId: typeof byIdTitle | typeof byIdQty },
      { version: number }
    >(sqliteSender, {
      scope: "overwrite",
      secret: "sec-1",
      verifyActive: true,
      revision: "rev-1",
      onStale: ({ hashes }) => {
        staleEvents.push([...hashes]);
      },
    });

    expect(await runner.exec("byId", { id: "v1" })).toEqual({
      id: "v1",
      title: "One",
    });

    await pub.save("byId", byIdQty, {
      revision: "rev-1",
      meta: { version: 2 },
    });

    const seenMetas: (number | undefined)[] = [];
    const [fresh] = await runner.many([
      [
        "byId",
        (meta) => {
          seenMetas.push(meta?.version);
          return [{ id: "v2" }];
        },
      ],
    ]);
    expect(staleEvents).toEqual([["byId"]]);
    expect(seenMetas).toEqual([1, 2]);
    expect(fresh).toEqual({ id: "v2", qty: 22 });
  });
});

describe("encryption, AAD binding, content_hash integrity, and deep structural validation", () => {
  test("HKDF + AES-256-GCM + AAD detects wrong secret, wrong scope, row swap, revision downgrade, and plaintext fallback", async () => {
    const p = define(sqliteDb, ({ db }) => db.item.count());
    const pub = store(sqliteDb, { scope: "s1", secret: "secret-A" });
    await pub.save("h1", p, { revision: "r1" });

    // Valid read with matching secret & scope
    const okRunner = stored(sqliteSender, {
      scope: "s1",
      secret: "secret-A",
      cache: false,
    });
    const resolved = await okRunner.resolve("h1");
    expect(resolved).toBeDefined();
    expect(Object.isFrozen(resolved!.plan)).toBe(true);
    expect(Object.isFrozen(resolved!.plan.statements)).toBe(true);

    // Wrong secret -> INVALID_PAYLOAD (no fallback)
    const wrongSecret = stored(sqliteSender, {
      scope: "s1",
      secret: "secret-B",
      cache: false,
    });
    const err1 = await wrongSecret.resolve("h1").catch((e) => e);
    expect(isProgramError(err1)).toBe(true);
    expect(err1.code).toBe("INVALID_PAYLOAD");

    // Row swap (copy row from hash 'h1' to hash 'h2') -> AAD fails!
    sqliteRaw.exec(`
      INSERT INTO "_viborm_programs" ("scope", "hash", "revision", "content_hash", "payload", "updated_at")
      SELECT "scope", 'h2', "revision", "content_hash", "payload", "updated_at"
      FROM "_viborm_programs" WHERE "hash" = 'h1'
    `);
    const swapErr = await okRunner.resolve("h2").catch((e) => e);
    expect(isProgramError(swapErr)).toBe(true);
    expect(swapErr.code).toBe("INVALID_PAYLOAD");

    // Scope swap -> AAD fails!
    sqliteRaw.exec(`
      INSERT INTO "_viborm_programs" ("scope", "hash", "revision", "content_hash", "payload", "updated_at")
      SELECT 's2', "hash", "revision", "content_hash", "payload", "updated_at"
      FROM "_viborm_programs" WHERE "hash" = 'h1'
    `);
    const scopeRunner = stored(sqliteSender, {
      scope: "s2",
      secret: "secret-A",
      cache: false,
    });
    const scopeErr = await scopeRunner.resolve("h1").catch((e) => e);
    expect(isProgramError(scopeErr)).toBe(true);
    expect(scopeErr.code).toBe("INVALID_PAYLOAD");

    // Revision column downgrade -> AAD fails!
    sqliteRaw.exec(
      `UPDATE "_viborm_programs" SET "revision" = 'r0' WHERE "scope" = 's1' AND "hash" = 'h1'`
    );
    const revErr = await okRunner.resolve("h1").catch((e) => e);
    expect(isProgramError(revErr)).toBe(true);
    expect(revErr.code).toBe("INVALID_PAYLOAD");

    // Plaintext row under secret runner -> refused (zero plaintext fallback!)
    const plainPub = store(sqliteDb, { scope: "plain-scope" });
    await plainPub.save("p1", p, { revision: "r1" });
    const secretOnPlain = stored(sqliteSender, {
      scope: "plain-scope",
      secret: "secret-A",
      cache: false,
    });
    const plainErr = await secretOnPlain.resolve("p1").catch((e) => e);
    expect(isProgramError(plainErr)).toBe(true);
    expect(plainErr.code).toBe("INVALID_PAYLOAD");

    // Plaintext content_hash tamper -> refused!
    sqliteRaw.exec(
      `UPDATE "_viborm_programs" SET "content_hash" = '${"0".repeat(64)}' WHERE "scope" = 'plain-scope' AND "hash" = 'p1'`
    );
    const plainRunner = stored(sqliteSender, {
      scope: "plain-scope",
      cache: false,
    });
    const tamperErr = await plainRunner.resolve("p1").catch((e) => e);
    expect(isProgramError(tamperErr)).toBe(true);
    expect(tamperErr.code).toBe("INVALID_PAYLOAD");
  });

  test("validatePlanBody rejects malformed plans before execution", () => {
    const valid = define(sqliteDb, ({ db }) => db.item.count()).plan;
    const badPlans: unknown[] = [
      null,
      { ...valid, v: 99 },
      { ...valid, target: "oracle" },
      { ...valid, statements: [[{ p: 999 }]] },
      { ...valid, choices: [["t", 0]] }, // cyclic choice
      { ...valid, answer: { as: "unknown" } },
      {
        ...valid,
        guards: [
          { statement: 99, model: "x", operation: "y", kind: "notFound" },
        ],
      },
    ];
    for (const bad of badPlans) {
      expect(() => validatePlanBody(bad)).toThrow(ProgramError);
    }
    // Dialect mismatch rejected
    expect(() =>
      validatePlanBody(valid, { expectedDialect: "postgresql" })
    ).toThrow(ProgramError);
  });
});

describe("database-isolated LRU cache, generation-keyed singleflight, onMiss, and retry safety", () => {
  test("two databases with default scope '' never collide in shared programCache; explicit scopes isolate", async () => {
    const rawA = new Database(":memory:");
    const rawB = new Database(":memory:");
    const dbA = createClient({
      schema: { item },
      driver: new SQLite3Driver({ client: rawA }),
    });
    const dbB = createClient({
      schema: { item },
      driver: new SQLite3Driver({ client: rawB }),
    });
    await syncLiveSchema(dbA);
    await syncLiveSchema(dbB);
    await dbA.item.create({ data: { id: "1", title: "From A", qty: 1 } });
    await dbB.item.create({ data: { id: "1", title: "From B", qty: 2 } });

    const qTitle = define(dbA, ({ db }) =>
      db.item.findUnique({ where: { id: "1" }, select: { title: true } })
    );
    const qQty = define(dbB, ({ db }) =>
      db.item.findUnique({ where: { id: "1" }, select: { qty: true } })
    );

    await store(dbA).save("sameHash", qTitle);
    await store(dbB).save("sameHash", qQty);

    const shared = programCache();
    const runnerA = stored(sqliteSend(rawA), { cache: shared });
    const runnerB = stored(sqliteSend(rawB), { cache: shared });

    expect(await runnerA.exec("sameHash")).toEqual({ title: "From A" });
    expect(await runnerB.exec("sameHash")).toEqual({ qty: 2 });
    expect(shared.size).toBe(2);
    rawA.close();
    rawB.close();
  });

  test("singleflight coalesces concurrent loads, fences post-eviction flights, and onMiss never overwrites newer deployments", async () => {
    await sqliteDb.item.create({ data: { id: "s1", title: "V1", qty: 1 } });
    const p1 = define(sqliteDb, ({ db }) =>
      db.item.findUnique({ where: { id: "s1" }, select: { title: true } })
    );
    const p2 = define(sqliteDb, ({ db }) =>
      db.item.findUnique({ where: { id: "s1" }, select: { qty: true } })
    );

    let dbGets = 0;
    let releaseFirst!: () => void;
    const firstBlocked = new Promise<void>((r) => {
      releaseFirst = r;
    });
    const slowSend: Send = async (batch) => {
      const isGet = batch.some((q) => q.sql.includes('SELECT "hash"'));
      if (isGet) {
        dbGets++;
        if (dbGets === 1) await firstBlocked;
      }
      return sqliteSender(batch);
    };

    const cache = programCache();
    await store(sqliteDb).save("k1", p1);
    const runner = stored(slowSend, {
      dialect: "sqlite",
      cache,
      scope: "sf",
    });
    await runner.save("k1", p1);

    // Evict and fire two concurrent resolves -> coalesced into 1 DB get
    runner.evict();
    dbGets = 0;
    const req1 = runner.resolve("k1");
    const req2 = runner.resolve("k1");
    // While req1/req2 are in flight, overwrite k1 in DB and evict -> req3 starts a NEW generation flight!
    await store(sqliteDb, { scope: "sf" }).save("k1", p2);
    runner.evict("k1");
    const req3 = runner.resolve("k1");
    expect((await req3)!.plan).toEqual(
      validatePlanBody({
        ...p2.plan,
        id: undefined,
        schemaHash: undefined,
        rulesHash: undefined,
        tables: undefined,
      })
    );

    // Release old flight: generation fencing ensures stale p1 does NOT overwrite p2 in LRU!
    releaseFirst();
    await Promise.all([req1, req2]);
    const cached = await runner.resolve("k1");
    expect(cached!.contentHash).toBe((await req3)!.contentHash);

    // onMiss persists via INSERT ... DO NOTHING: never overwrites an existing authoritative row,
    // AND the losing onMiss compilation executes and caches the WINNING DB row (p2), NOT p1!
    let onMissCalls = 0;
    const raceCache = programCache();
    const runnerOnMiss = stored<{ m1: typeof p1 }>(sqliteSender, {
      scope: "miss-scope",
      cache: raceCache,
      onMiss: async (hashes) => {
        onMissCalls++;
        // Simulate a deployment landing while onMiss was compiling!
        await store(sqliteDb, { scope: "miss-scope" }).save(hashes[0]!, p2, {
          revision: "authoritative",
        });
        return { [hashes[0]!]: { plan: p1, revision: "lazy" } };
      },
    });
    const resolvedOnRace = await runnerOnMiss.resolve("m1");
    expect(onMissCalls).toBe(1);
    expect(resolvedOnRace!.revision).toBe("authoritative");
    // Subsequent cached resolve & exec ALSO use the winning p2 (never stale p1)!
    const cachedAfterRace = await runnerOnMiss.resolve("m1");
    expect(cachedAfterRace!.revision).toBe("authoritative");
    expect(await runnerOnMiss.exec("m1")).toEqual({ qty: 1 });
    const [storedRow] = await store(sqliteDb, { scope: "miss-scope" }).list();
    // Authoritative deployment won (ON CONFLICT DO NOTHING protected it!)
    expect(storedRow!.revision).toBe("authoritative");

    // When a transport reports rowCount: undefined on onMiss insert, re-read still returns winning DB row!
    const noRowCountSend: Send = async (batch) =>
      (await sqliteSender(batch)).map((r) => ({ rows: r.rows }));
    const noRcRunner = stored<{ nr: typeof p1 }>(noRowCountSend, {
      scope: "miss-norc",
      dialect: "sqlite",
      cache: programCache(),
      onMiss: async (hashes) => {
        await store(sqliteDb, { scope: "miss-norc" }).save(hashes[0]!, p2, {
          revision: "winner-norc",
        });
        return { [hashes[0]!]: { plan: p1, revision: "loser-norc" } };
      },
    });
    const nrResolved = await noRcRunner.resolve("nr");
    expect(nrResolved!.revision).toBe("winner-norc");
  });

  test("revoked plan throws PLAN_NOT_FOUND on verifyActive retry without calling onMiss, forged ProgramError never retries, and raw sql retryOnStale is rejected", async () => {
    const p = define(sqliteDb, ({ db }) => db.item.count());
    let onMissCalls = 0;
    const runner = stored<{ c: typeof p }>(sqliteSender, {
      scope: "revoke",
      verifyActive: true,
      onMiss: async (hashes) => {
        onMissCalls++;
        return { [hashes[0]!]: p };
      },
    });

    // Warm via onMiss -> persisted in DB
    expect(await runner.exec("c")).toBe(0);
    expect(onMissCalls).toBe(1);

    // Revoke in DB directly (leaving runner LRU stale)
    await store(sqliteDb, { scope: "revoke" }).delete("c");

    // verifyActive detects deletion, retries DB-only WITHOUT calling onMiss, and throws PLAN_NOT_FOUND!
    const err = await runner.exec("c").catch((e) => e);
    expect(isProgramError(err)).toBe(true);
    expect(err.code).toBe("PLAN_NOT_FOUND");
    expect(onMissCalls).toBe(1);

    // Forged ProgramError thrown by custom Send NEVER triggers auto-retry
    let forgedAttempts = 0;
    const forgedSend: Send = async (batch) => {
      if (batch.some((q) => q.sql.includes('SELECT "hash"')))
        return sqliteSender(batch);
      forgedAttempts++;
      throw new ProgramError("GUARD_FAILED", "forged", {
        meta: { batchGuard: 0, guardTag: "verifyActive" },
      });
    };
    await store(sqliteDb, { scope: "forged" }).save("c", p);
    const forgedRunner = stored(forgedSend, {
      dialect: "sqlite",
      scope: "forged",
      verifyActive: true,
    });
    const forgedErr = await forgedRunner.exec("c").catch((e) => e);
    expect(isProgramError(forgedErr)).toBe(true);
    expect(forgedAttempts).toBe(1);

    // Raw { sql } guard with retryOnStale refused at both compile time and runtime
    const rawWithRetry = { sql: "SELECT 1", retryOnStale: true };
    // @ts-expect-error raw { sql } guards do not allow retryOnStale
    const _typedCheck: StoredGuard = rawWithRetry;
    expect(_typedCheck).toBeDefined();
    const badGuardErr = await runner
      .many([["c"]], { guard: rawWithRetry as unknown as StoredGuard })
      .catch((e) => e);
    expect(isProgramError(badGuardErr)).toBe(true);
    expect(badGuardErr.code).toBe("INVALID_INPUT");
  });

  test("covers all cache, codec, SQL, validator, store, and runner edge branches", async () => {
    const p = define(sqliteDb, ({ db }) => db.item.count());

    // 1. store-cache edge cases: invalid limits, getters, clear(), foreign cache, oversized entry, LRU eviction, error propagation
    expect(() => programCache({ maxBytes: 0 })).toThrow(ProgramError);
    expect(() => programCache({ maxEntries: -1 })).toThrow(ProgramError);
    const smallCache = programCache({ maxBytes: 4096, maxEntries: 1 });
    expect(smallCache.maxBytes).toBe(4096);
    expect(smallCache.maxEntries).toBe(1);
    expect(smallCache.bytes).toBe(0);
    const tinyCache = programCache({ maxBytes: 10, maxEntries: 4 });
    await store(sqliteDb, { scope: "ev" }).saveMany({ a: p, b: p });
    const evRunner = stored(sqliteSender, { scope: "ev", cache: smallCache });
    await evRunner.resolve("a");
    expect(smallCache.size).toBe(1);
    expect(smallCache.bytes).toBeGreaterThan(0);
    await evRunner.resolve("b"); // triggers LRU eviction (maxEntries = 1)
    expect(smallCache.size).toBe(1);
    evRunner.evict(); // full partition eviction
    expect(smallCache.size).toBe(0);
    await evRunner.resolve("a");
    smallCache.clear();
    expect(smallCache.size).toBe(0);
    expect(smallCache.bytes).toBe(0);

    // Oversized entry (> maxBytes) returns without polluting cache
    const tinyRunner = stored(sqliteSender, { scope: "ev", cache: tinyCache });
    expect(await tinyRunner.resolve("a")).toBeDefined();
    expect(tinyCache.size).toBe(0);

    // Foreign cache handle rejected
    const fakeCache = {
      maxBytes: 100,
      maxEntries: 10,
      size: 0,
      bytes: 0,
      clear: () => undefined,
    };
    const badCacheRunner = stored(sqliteSender, {
      scope: "ev",
      cache: fakeCache,
    });
    await expect(badCacheRunner.resolve("a")).rejects.toThrow(ProgramError);

    // Singleflight error propagation to concurrent joined waiters
    let releaseFail!: () => void;
    const failGate = new Promise<void>((r) => {
      releaseFail = r;
    });
    const failingSend: Send = async () => {
      await failGate;
      throw new Error("db exploded");
    };
    const failRunner = stored(failingSend, { dialect: "sqlite" });
    const f1 = failRunner.resolve("x");
    const f2 = failRunner.resolve("x");
    releaseFail();
    await expect(f1).rejects.toThrow("db exploded");
    await expect(f2).rejects.toThrow("db exploded");

    // Cache overwrite existing key, two partitions in shared cache, concurrent miss singleflight, sameSend reuse
    const noCacheRunner = stored(sqliteSender, { scope: "ev", cache: false });
    noCacheRunner.evict("a");
    // Same send reused twice with default scope "" (covers store-cache.ts:75)
    const sameSend1 = stored(sqliteSender);
    const sameSend2 = stored(sqliteSender);
    expect(await sameSend1.resolve("missing-x")).toBeUndefined();
    expect(
      await Promise.all([
        sameSend2.resolve("missing-y"),
        sameSend2.resolve("missing-y"),
      ])
    ).toEqual([undefined, undefined]);
    // Shared cache with 2 scopes: evicting scope A leaves scope B (covers store-cache.ts:236)
    const twoPartCache = programCache({ maxBytes: 8192, maxEntries: 8 });
    await store(sqliteDb, { scope: "pA" }).save("k", p);
    await store(sqliteDb, { scope: "pB" }).save("k", p);
    const rA = stored(sqliteSender, { scope: "pA", cache: twoPartCache });
    const rB = stored(sqliteSender, { scope: "pB", cache: twoPartCache });
    await rA.resolve("k");
    await rB.resolve("k");
    rA.evict();
    expect(twoPartCache.size).toBe(1);
    rB.evict(["k"]);
    expect(twoPartCache.size).toBe(0);
    // Direct cacheSet overwrite on existing key (covers store-cache.ts:198-200)
    const gen = cachePartitionGen(twoPartCache, "p-ow");
    const fakeEntry = {
      hash: "h",
      plan: stripPlan(p.plan),
      meta: undefined,
      revision: "r",
      contentHash: "a".repeat(64),
      bytes: 512,
    };
    cacheSet(twoPartCache, "p-ow", "v", fakeEntry, gen);
    cacheSet(twoPartCache, "p-ow", "v", { ...fakeEntry, bytes: 600 }, gen);
    expect(twoPartCache.bytes).toBe(600);

    // 2. store-codec edge cases: canonicalJson undefined handling, empty secret, Uint8Array secret, malformed encrypted & plaintext envelopes
    expect(canonicalJson([1, undefined, () => 1])).toBe("[1,null,null]");
    expect(canonicalJson({ b: 2, a: undefined, c: 1 })).toBe('{"b":2,"c":1}');
    expect(() => copySecretBytes("")).toThrow(ProgramError);
    expect(() => copySecretBytes(new Uint8Array(0))).toThrow(ProgramError);
    const mat = await deriveSecretMaterial(
      copySecretBytes(new Uint8Array([1, 2, 3, 4])),
      "sc"
    );
    const validHash = "a".repeat(64);
    for (const [payload, ch] of [
      ["", validHash],
      ["not-json", "short"],
      ["v1.onlytwo", validHash],
      ["v1.!!!.abc", validHash],
      ["v1.a.abcde", validHash],
      ["v1.AA.AA", validHash],
    ] as const) {
      await expect(
        decodeStoredPayload(payload, {
          scope: "sc",
          hash: "h",
          revision: "r",
          contentHash: ch,
          material: mat,
        })
      ).rejects.toThrow(ProgramError);
    }
    for (const badPlain of ["{bad", "123", '{"p":1,"extra":2}', '{"m":1}']) {
      await expect(
        decodeStoredPayload(badPlain, {
          scope: "sc",
          hash: "h",
          revision: "r",
          contentHash: validHash,
        })
      ).rejects.toThrow(ProgramError);
    }
    const enc = await encodeStoredPayload(
      p.plan,
      { ok: true },
      {
        scope: "sc",
        hash: "h",
        revision: "r",
        material: mat,
      }
    );
    expect(
      (
        await decodeStoredPayload(enc.payload, {
          scope: "sc",
          hash: "h",
          revision: "r",
          contentHash: enc.contentHash,
          material: mat,
        })
      ).meta
    ).toEqual({ ok: true });

    // 3. store-sql edge cases: identifier/key bounds, decoders, PG/MySQL/chunked queries
    expect(() => validateIdentifier(123, "t")).toThrow(ProgramError);
    expect(() => validateIdentifier("a\0b", "t")).toThrow(ProgramError);
    expect(() => validateIdentifier("", "t")).toThrow(ProgramError);
    expect(() => validateIdentifier("a".repeat(64), "t")).toThrow(ProgramError);
    expect(() => validateStoreKey(123, "k", 10)).toThrow(ProgramError);
    expect(() => validateStoreKey("a\0b", "k", 10)).toThrow(ProgramError);
    expect(() => validateStoreKey("", "k", 10, false)).toThrow(ProgramError);
    expect(() => validateStoreKey("a".repeat(11), "k", 10, true)).toThrow(
      ProgramError
    );
    expect(decodeStoreText(new TextEncoder().encode("hi"))).toBe("hi");
    expect(decodeStoreText(42)).toBe("42");
    expect(decodeNullableText(null)).toBeNull();
    expect(decodeNullableText(undefined)).toBeNull();
    expect(decodeNullableText("x")).toBe("x");
    // isMissingStoreTable: circular cause, PG rec.table match, PG without schema, meta.cause wrapper, non-string message
    const cyclic: { cause?: unknown } = {};
    cyclic.cause = cyclic;
    expect(isMissingStoreTable(cyclic, "sqlite", "_viborm_programs")).toBe(
      false
    );
    expect(
      isMissingStoreTable(
        { code: "42P01", table: "_viborm_programs" },
        "postgresql",
        "_viborm_programs"
      )
    ).toBe(true);
    expect(
      isMissingStoreTable(
        {
          meta: {
            cause: Object.assign(
              new Error('relation "_viborm_programs" does not exist'),
              { code: "42P01" }
            ),
          },
        },
        "postgresql",
        "_viborm_programs"
      )
    ).toBe(true);
    expect(decodeUpdatedAt(100)).toBe(100);
    expect(decodeUpdatedAt(100n)).toBe(100);
    expect(decodeUpdatedAt("200")).toBe(200);
    expect(getManyQueries("sqlite", '"t"', "s", [])).toEqual([]);
    expect(
      getManyQueries(
        "sqlite",
        '"t"',
        "s",
        Array.from({ length: 95 }, (_, i) => `h${i}`)
      )
    ).toHaveLength(2);
    expect(getManyQueries("postgresql", '"t"', "s", ["a"])).toHaveLength(1);
    expect(upsertManyQueries("sqlite", '"t"', [], "replace")).toEqual([]);
    const dummyRow = {
      scope: "s",
      hash: "h",
      revision: "r",
      contentHash: validHash,
      schemaHash: null,
      rulesHash: null,
      payload: "{}",
      updatedAt: 1,
    };
    expect(
      upsertManyQueries("mysql", "`t`", [dummyRow], "replace")[0]!.sql
    ).toContain("ON DUPLICATE KEY UPDATE");
    expect(
      upsertManyQueries("mysql", "`t`", [dummyRow], "insertOnly")[0]!.sql
    ).toContain("INSERT IGNORE");
    expect(
      syncQueries("postgresql", "t", "s", '"s"."t"', "sc", [])
    ).toHaveLength(2);
    expect(
      syncQueries("postgresql", "t", undefined, '"t"', "sc", [dummyRow])
    ).toHaveLength(3);
    expect(pruneExceptQuery("postgresql", '"t"', "s", "r").sql).toContain("$2");
    expect(deleteHashesQueries("sqlite", '"t"', "s", [])).toEqual([]);
    expect(deleteHashesQueries("postgresql", '"t"', "s", ["a"])).toHaveLength(
      1
    );
    expect(
      deleteHashesQueries(
        "sqlite",
        '"t"',
        "s",
        Array.from({ length: 95 }, (_, i) => `h${i}`)
      )
    ).toHaveLength(2);
    expect(clearScopeQuery("postgresql", '"t"', "s").sql).toContain("$1");
    expect(listQuery("postgresql", '"t"', "s").sql).toContain("$1");
    expect(listQuery("postgresql", '"t"', "s", "r1").sql).toContain("$2");
    expect(listQuery("sqlite", '"t"', "s", "r1").sql).toContain("?");
    expect(verifyActiveGuards("sqlite", '"t"', "s", [])).toEqual([]);
    expect(
      verifyActiveGuards(
        "sqlite",
        '"t"',
        "s",
        Array.from({ length: 50 }, (_, i) => ({
          hash: `h${i}`,
          contentHash: validHash,
        }))
      )
    ).toHaveLength(2);

    // 4. store-validate rich valid plan + targeted failure branches
    const richPlan = {
      v: 3,
      target: "pg",
      numbered: true,
      profile: { jsonAsText: true },
      inputs: [
        ["a", "string"],
        {
          name: "b",
          type: "decimal",
          decimal: [10, 2],
          id: ["uuid", "text"],
          dimension: 3,
          vectorStorage: "vector",
          enumValues: ["x"],
          default: { $t: "point", v: [1, 2] },
        },
        {
          name: "rows",
          type: "rows",
          fields: [["f", "string"]],
        },
        {
          name: "h",
          type: "vector",
          dimension: 3,
          vectorStorage: "halfvec",
        },
      ],
      bound: [
        { name: "s", type: "string", default: { $t: "bigint", v: "1" } },
        { name: "brows", type: "rows", fields: [["bf", "int"]] },
      ],
      scopes: [["admin"], { admin: ["read"] }],
      binds: [
        0,
        { v: [null, true, 1, "x", { $t: "date", v: "2025-01-01" }] },
        { g: "uuid" },
        { r: 2, f: 0 },
        { i: 0 },
      ],
      choices: [
        ["p", 0],
        ["a", 0, 1],
        ["t", 0, 1],
        ["c", 0, { exists: true }],
        ["c", 0, { equals: "x" }],
        ["c", 0, { in: ["x"] }],
        ["c", 0, { has: "x" }],
        ["c", 0, { hasSome: ["x"] }],
      ],
      statements: [
        [
          "SELECT ",
          { p: 0 },
          { i: 1 },
          { e: 2, w: ["(", ")"] },
          { g: 0 },
          { t: 0 },
          { o: 0, y: ["Y"], n: "N" },
          { c: 0, b: { present: ["P"] } },
        ],
        { w: [[0, "present"]], s: ["SELECT 1"] },
        {
          w: [[0, "present"]],
          r: 2,
          p: ["INSERT "],
          f: ["("],
          t: ["("],
          d: ",",
          x: [")"],
        },
      ],
      guards: [
        {
          statement: 0,
          model: "m",
          operation: "update",
          kind: "notFound",
          message: "not found",
        },
        {
          statement: 0,
          model: "m",
          operation: "delete",
          kind: "foreignKey",
          message: "fk blocked",
          relation: "children",
          reason: "restricted",
        },
      ],
      restore: [{ w: [[0, "present"]], s: ["SELECT 1"] }],
      writes: true,
      deferredRefusal: true,
      answer: {
        as: "record",
        entries: [
          ["v", { as: "void" }],
          ["c", { as: "count", step: 0, count: "rows" }],
          [
            "t",
            {
              as: "tuple",
              items: [
                {
                  as: "field",
                  step: 0,
                  field: "k",
                  reversed: 0,
                  shape: {
                    fields: {
                      s: "string",
                      d: { type: "int" },
                      v: { relation: "r", arms: { a: "string" } },
                      col: { reversed: 0, row: "string" },
                      rec: {
                        relation: "r",
                        recurrence: { depth: 2 },
                        row: "string",
                        identity: ["string"],
                      },
                    },
                  },
                },
              ],
            },
          ],
          ["k", { as: "cases", arms: [[[[0, "present"]], { as: "void" }]] }],
        ],
      },
    };
    expect(validatePlanBody(richPlan, { hash: "rich" })).toBeDefined();
    expect(() =>
      validatePlanBody(
        { ...richPlan, target: "sqlite" },
        { expectedTarget: "d1" }
      )
    ).toThrow(ProgramError);
    for (const mutated of [
      { ...richPlan, binds: [{ v: { $t: "point", v: [1] } }] },
      { ...richPlan, binds: [{ v: { $t: "date", v: 123 } }] },
      { ...richPlan, binds: [{ v: {} }] },
      { ...richPlan, binds: [{ g: "nope" }] },
      { ...richPlan, binds: [{ r: 0, f: 0 }] },
      { ...richPlan, binds: [{ i: 99 }] },
      { ...richPlan, binds: [{}] },
      { ...richPlan, binds: [99] },
      {
        ...richPlan,
        inputs: [
          ["dup", "string"],
          ["dup", "string"],
        ],
      },
      { ...richPlan, inputs: [["a", "bogus"]] },
      { ...richPlan, inputs: [123] },
      { ...richPlan, choices: [["a", 99]] },
      { ...richPlan, choices: [["p", 99]] },
      { ...richPlan, choices: [["p", 0, 1]] },
      { ...richPlan, choices: [["v", 0]] },
      { ...richPlan, choices: [["c", 0]] },
      { ...richPlan, choices: [["c", 0, "not-obj"]] },
      { ...richPlan, choices: [["c", 0, {}]] },
      { ...richPlan, choices: [["c", 0, { exists: "yes" }]] },
      { ...richPlan, choices: [["c", 0, { in: "bad" }]] },
      { ...richPlan, choices: [["c", 0, { hasSome: "bad" }]] },
      { ...richPlan, choices: [["c", 0, { unknown: 1 }]] },
      { ...richPlan, statements: [[{ g: 999 }]] },
      { ...richPlan, statements: [[{ i: 0, g: 7 }]], guards: [] },
      { ...richPlan, restore: [{ s: [{ e: 0, g: 7 }] }] },
      {
        ...richPlan,
        statements: [["SELECT 1"], [{ g: 0 }]],
        guards: [
          {
            statement: 0,
            model: "m",
            operation: "update",
            kind: "notFound",
            message: "x",
          },
        ],
      },
      { ...richPlan, restore: [{ s: [{ g: 0 }] }] },
      {
        ...richPlan,
        guards: [
          { statement: 0, model: "m", operation: "u", kind: "notFound" },
        ],
      },
      {
        ...richPlan,
        guards: [
          {
            statement: 0,
            model: "m",
            operation: "u",
            kind: "notFound",
            message: "x",
            relation: 123,
          },
        ],
      },
      {
        ...richPlan,
        guards: [
          {
            statement: 0,
            model: "m",
            operation: "u",
            kind: "notFound",
            message: "x",
            reason: 123,
          },
        ],
      },
      { ...richPlan, statements: [[{ bad: 1 }]] },
      { ...richPlan, statements: [123] },
      { ...richPlan, statements: [{ s: [123] }] },
      { ...richPlan, restore: [123] },
      { ...richPlan, answer: { as: "first", shape: { bad: 1 } } },
      { ...richPlan, answer: { as: "cases", arms: [123] } },
      { ...richPlan, inputs: [{ name: "r", type: "rows", fields: "bad" }] },
      {
        ...richPlan,
        inputs: [
          {
            name: "r",
            type: "rows",
            fields: [{ name: "nested", type: "rows", fields: [["x", "int"]] }],
          },
        ],
      },
      { ...richPlan, binds: [{ r: -1, f: 0 }] },
      { ...richPlan, statements: [{ w: "bad", s: ["SELECT 1"] }] },
      { ...richPlan, writes: false },
      { ...richPlan, deferredRefusal: false },
    ]) {
      expect(() => validatePlanBody(mutated, { hash: "badHash" })).toThrow(
        ProgramError
      );
    }
    // Valid D1 target match + statements/restore without optional w/f
    const d1PlanValid = validatePlanBody(
      {
        v: 3,
        target: "d1",
        inputs: [{ name: "rows", type: "rows", fields: [["f", "string"]] }],
        statements: [
          { s: ["SELECT 1"] },
          { r: 0, p: ["INSERT "], t: ["("], d: ",", x: [")"] },
        ],
        restore: [{ s: ["SELECT 1"] }],
        answer: { as: "void" },
      },
      { expectedTarget: "d1" }
    );
    expect(d1PlanValid.target).toBe("d1");
    // Depth limit check
    let deepConst: unknown = 1;
    for (let i = 0; i < 70; i++) deepConst = [deepConst];
    expect(() =>
      validatePlanBody({ ...richPlan, binds: [{ v: deepConst }] })
    ).toThrow(ProgramError);

    // D1 target in store(client) + PG without adapter namespace + non-schema-mismatch error
    const d1Driver = new D1Driver({ database: {} as never });
    d1Driver._execute = (async () => ({
      rows: [],
      rowCount: 0,
    })) as typeof d1Driver._execute;
    const d1Client = createClient({
      schema: { item },
      driver: d1Driver,
    });
    expect(await store(d1Client).list()).toEqual([]);

    let pgCall = 0;
    const pgNoNs = {
      dialect: "postgresql",
      driverName: "pg",
      adapter: {},
      supportsTransactions: true,
      async _execute() {
        pgCall++;
        if (pgCall === 1)
          throw new QueryError("Table or column not found", {
            code: VibORMErrorCode.QUERY_SCHEMA_MISMATCH,
          });
        return { rows: [], rowCount: 0 };
      },
    };
    expect(await store({ $driver: pgNoNs as never }).list()).toEqual([]);
    pgNoNs._execute = async () => {
      throw new Error("network down");
    };
    await expect(store({ $driver: pgNoNs as never }).list()).rejects.toThrow(
      "network down"
    );

    // 5. store.ts PG/MySQL tableExistsQuery branches (schema present/absent & probe present/failing)
    for (const [driverFactory, schemaOpt] of [
      [
        () =>
          new PgDriver({
            databaseUrl: "postgres://none/none",
            namespace: "custom_ns",
          }),
        undefined,
      ],
      [() => new PgDriver({ databaseUrl: "postgres://none/none" }), undefined],
      [() => new MySQL2Driver({ databaseUrl: "mysql://none/none" }), "my_db"],
      [() => new MySQL2Driver({ pool: {} as never }), undefined],
    ] as const) {
      const drv = driverFactory();
      let callNum = 0;
      drv._execute = (async () => {
        callNum++;
        if (callNum === 1)
          throw new QueryError("Table or column not found", {
            code: VibORMErrorCode.QUERY_SCHEMA_MISMATCH,
          });
        // Table absent on probe -> list() returns []
        return { rows: [], rowCount: 0 };
      }) as typeof drv._execute;
      const c = createClient({ schema: { item }, driver: drv });
      expect(await store(c, { schema: schemaOpt }).list()).toEqual([]);

      // When table DOES exist on probe (e.g. malformed column) -> rethrows original QueryError!
      callNum = 0;
      drv._execute = (async () => {
        callNum++;
        if (callNum === 1)
          throw new QueryError("Table or column not found", {
            code: VibORMErrorCode.QUERY_SCHEMA_MISMATCH,
          });
        return { rows: [{ found: 1 }], rowCount: 1 };
      }) as typeof drv._execute;
      await expect(store(c, { schema: schemaOpt }).list()).rejects.toThrow(
        QueryError
      );

      // When probe itself throws -> preserves original QueryError
      drv._execute = (async () => {
        throw new QueryError("Table or column not found", {
          code: VibORMErrorCode.QUERY_SCHEMA_MISMATCH,
        });
      }) as typeof drv._execute;
      await expect(store(c, { schema: schemaOpt }).list()).rejects.toThrow(
        QueryError
      );
    }

    // 6. stored.ts remaining branches: invalid send, dialect disagreement, MySQL bootstrap + re-bootstrap,
    //    guard function + retryOnStale declarative guard, empty calls, bad many/saveMany inputs, evict before getPartition
    expect(() => stored("bad" as unknown as Send)).toThrow(ProgramError);
    expect(() => stored(async () => [])).toThrow(ProgramError);
    expect(() => stored(sqliteSender, { dialect: "postgresql" })).toThrow(
      ProgramError
    );

    // ensureTable idempotency + concurrent coalescing + post-bootstrap non-missing write error + undefined rowCount
    let ddlCalls = 0;
    let failWrite = false;
    const ensureSend: Send = async (batch) => {
      if (batch[0]!.sql.startsWith("CREATE TABLE")) {
        ddlCalls++;
        await Promise.resolve();
        return batch.map(() => ({ rows: [] }));
      }
      if (failWrite) throw new Error("disk full");
      return batch.map(() => ({ rows: [] }));
    };
    const ensureRunner = stored(ensureSend, {
      dialect: "sqlite",
      scope: "ens",
    });
    await Promise.all([ensureRunner.ensureTable(), ensureRunner.ensureTable()]);
    await ensureRunner.ensureTable();
    expect(ddlCalls).toBe(1);
    expect(await ensureRunner.clear()).toBeUndefined();
    failWrite = true;
    await expect(ensureRunner.save("x", stripPlan(p.plan))).rejects.toThrow(
      "disk full"
    );

    // Same onMiss function reused across two runners + onMiss returning non-record / undefined hash
    const sharedMiss = async (hashes: readonly string[]) =>
      hashes[0] === "nullish"
        ? (null as unknown as Record<string, never>)
        : { [hashes[0]!]: undefined };
    const missR1 = stored(sqliteSender, {
      scope: "miss-edge",
      onMiss: sharedMiss,
    });
    const missR2 = stored(sqliteSender, {
      scope: "miss-edge",
      onMiss: sharedMiss,
    });
    expect(await missR1.resolve("nullish")).toBeUndefined();
    expect(await missR2.resolve("skip-me")).toBeUndefined();

    // Full guard options (params/message/tag/isFailure) + non-ProgramError during exec + write plan on custom Send does NOT retry
    const writePlan = define(sqliteDb, ({ db }) =>
      db.item.deleteMany({ where: { id: "none" } })
    );
    await store(sqliteDb, { scope: "custom-wr" }).save("w", writePlan);
    let customAttempts = 0;
    const customWriteSend: Send = async (batch) => {
      if (batch.some((q) => q.sql.includes('SELECT "hash"')))
        return sqliteSender(batch);
      customAttempts++;
      if (customAttempts === 1) return sqliteSender(batch);
      throw new Error("raw transport failure");
    };
    const customWrRunner = stored(customWriteSend, {
      dialect: "sqlite",
      scope: "custom-wr",
      verifyActive: true,
    });
    // Trigger declarative guard failure on writing plan over custom Send -> must NOT auto-retry (not proven atomic!)
    const noRetryErr = await customWrRunner
      .many([["w"]], {
        guard: [
          {
            check: "1 = ?",
            params: [0],
            message: "custom check",
            tag: "ct",
            retryOnStale: true,
          },
          {
            sql: "SELECT ?",
            params: [1],
            message: "custom raw",
            tag: "rt",
            isFailure: () => false,
          },
        ],
      })
      .catch((e) => e);
    expect(isProgramError(noRetryErr)).toBe(true);
    expect(customAttempts).toBe(1);
    // Second call hits non-ProgramError transport failure
    await expect(customWrRunner.exec("w")).rejects.toThrow(
      "raw transport failure"
    );

    let mysqlDropped = false;
    let mysqlDdlCount = 0;
    const fakeMysqlSend: Send = async (batch) => {
      if (batch[0]!.sql.startsWith("CREATE TABLE")) {
        mysqlDdlCount++;
        return [{ rows: [], rowCount: 0 }];
      }
      if (mysqlDropped) {
        mysqlDropped = false;
        throw Object.assign(
          new Error("Table 'app._viborm_programs' doesn't exist"),
          { code: "ER_NO_SUCH_TABLE", errno: 1146 }
        );
      }
      return batch.map(() => ({ rows: [], rowCount: 1 }));
    };
    const mysqlRunner = stored(fakeMysqlSend, {
      dialect: "mysql",
      schema: "app",
      scope: "my",
    });
    mysqlRunner.evict("before-init");
    const mysqlPlan = define(
      createClient({
        schema: { item },
        driver: new MySQL2Driver({ databaseUrl: "mysql://none/none" }),
      }),
      ({ db }) => db.item.count()
    ).plan;
    await mysqlRunner.save("m1", mysqlPlan);
    expect(mysqlDdlCount).toBe(1);
    mysqlDropped = true;
    await mysqlRunner.save("m1", mysqlPlan); // re-bootstraps after missing table!
    expect(mysqlDdlCount).toBe(2);

    // Non-table error during read/write/delete/clear/pruneExcept/list re-throws
    const hardErrSend: Send = async () => {
      throw new Error("boom");
    };
    const hardRunner = stored(hardErrSend, { dialect: "sqlite" });
    await expect(hardRunner.resolve("h")).rejects.toThrow("boom");
    await expect(hardRunner.delete("h")).rejects.toThrow("boom");
    await expect(hardRunner.clear()).rejects.toThrow("boom");
    await expect(hardRunner.pruneExcept("r")).rejects.toThrow("boom");
    await expect(hardRunner.list()).rejects.toThrow("boom");

    // Empty / invalid inputs on saveMany, delete, resolveMany, many, lazy callback, guard fn & retryOnStale
    const r2 = stored(sqliteSender, {
      scope: "misc",
      guard: () => [{ check: "1 = 1", retryOnStale: true }],
    });
    expect(await r2.saveMany([])).toEqual([]);
    expect(
      await r2.saveMany({ skip: undefined as unknown as typeof p })
    ).toEqual([]);
    expect(await r2.delete([])).toBe(0);
    expect((await r2.resolveMany([])).size).toBe(0);
    expect(await r2.many([])).toEqual([]);
    await expect(r2.saveMany("bad" as never)).rejects.toThrow(ProgramError);
    await expect(r2.saveMany([null as never])).rejects.toThrow(ProgramError);
    await expect(r2.save("x", 123 as never)).rejects.toThrow(ProgramError);
    await r2.save("ok", p, { revision: "r1" });
    expect((await r2.list("r1")).length).toBe(1);
    expect((await r2.resolveMany(["ok"])).get("ok")).toBeDefined();
    await expect(r2.many([[] as never])).rejects.toThrow(ProgramError);
    await expect(
      r2.many([["ok", (() => "not-array") as never]])
    ).rejects.toThrow(ProgramError);
    await expect(
      r2.many([["ok"]], { guard: null as unknown as StoredGuard })
    ).rejects.toThrow(ProgramError);
    expect(await r2.many([["ok"]], { guard: { sql: "SELECT 1" } })).toEqual([
      0,
    ]);
    expect(await r2.delete("ok")).toBe(1);
    expect(await r2.clear()).toBe(0);
  });

  test("Astra review regressions: stored update/delete exec, malformed guards & verifyActive ordering, frozen meta, bounded partitionGens, wrapper normalization, lazy exec & bound store.define", async () => {
    // 1. Bound `store(client).define(...)` & `{ plan: program }` wrapper without meta/revision
    const pub = store(sqliteDb, { scope: "astra-reg" });
    const countAll = pub.define(({ db }) => db.item.count());
    const updateOne = pub.define(
      { input: { id: "string", title: "string" } },
      ({ db, input }) =>
        db.item.update({
          where: { id: input.id },
          data: { title: input.title },
          select: { id: true, title: true },
        })
    );
    const deleteOne = pub.define({ input: { id: "string" } }, ({ db, input }) =>
      db.item.delete({
        where: { id: input.id },
        select: { id: true },
      })
    );
    const byId = pub.define({ input: { id: "string" } }, ({ db, input }) =>
      db.item.findUnique({
        where: { id: input.id },
        select: { id: true, title: true },
      })
    );

    // Save using `{ plan: program }` wrapper with NO meta and NO revision!
    await pub.saveMany({
      countAll: { plan: countAll },
      updateOne: { plan: updateOne },
      deleteOne: { plan: deleteOne },
    });
    await pub.sync("r-reg", {
      countAll: { plan: countAll },
      updateOne: { plan: updateOne },
      deleteOne: { plan: deleteOne },
      byId: {
        plan: byId,
        meta: { nested: { defaultId: "i-reg" }, tags: ["v1"] },
      },
    });

    await sqliteDb.item.create({
      data: { id: "i-reg", title: "Before", qty: 1 },
    });

    type Meta = { nested: { defaultId: string }; tags: string[] };
    const runner = stored<
      {
        countAll: typeof countAll;
        updateOne: typeof updateOne;
        deleteOne: typeof deleteOne;
        byId: typeof byId;
      },
      Meta
    >(sqliteSender, {
      scope: "astra-reg",
      cache: programCache(),
    });

    // 2. Ordinary single-row stored update & delete execute via `exec`!
    expect(
      await runner.exec("updateOne", { id: "i-reg", title: "After" })
    ).toEqual({ id: "i-reg", title: "After" });

    // 3. Cached metadata is detached and recursively frozen; lazy `exec` callback types & runs!
    const resolved = await runner.resolve("byId");
    expect(Object.isFrozen(resolved!.meta)).toBe(true);
    expect(Object.isFrozen(resolved!.meta!.nested)).toBe(true);
    expect(Object.isFrozen(resolved!.meta!.tags)).toBe(true);
    expect(() => {
      (resolved!.meta as Meta).nested.defaultId = "tampered";
    }).toThrow(TypeError);
    expect(
      await runner.exec("byId", (meta) => [{ id: meta!.nested.defaultId }])
    ).toEqual({ id: "i-reg", title: "After" });

    // 4. `onMiss` also detaches & freezes metadata even if caller mutates original object after returning
    const mutableMeta = { nested: { defaultId: "i-reg" }, tags: ["orig"] };
    const onMissRunner = stored<{ byId: typeof byId }, Meta>(sqliteSender, {
      scope: "astra-meta-miss",
      cache: programCache(),
      onMiss: async () => ({
        byId: { plan: byId, meta: mutableMeta },
      }),
    });
    const missResolved = await onMissRunner.resolve("byId");
    mutableMeta.nested.defaultId = "mutated-externally";
    mutableMeta.tags.push("extra");
    expect(missResolved!.meta).toEqual({
      nested: { defaultId: "i-reg" },
      tags: ["orig"],
    });
    expect(Object.isFrozen(missResolved!.meta!.nested)).toBe(true);
    expect(
      await onMissRunner.exec("byId", (meta) => [
        { id: meta!.nested.defaultId },
      ])
    ).toEqual({ id: "i-reg", title: "After" });

    // Delete works via `exec`
    expect(await runner.exec("deleteOne", { id: "i-reg" })).toEqual({
      id: "i-reg",
    });

    // 5. Malformed stored guards rejected BEFORE execution!
    for (const badGuard of [
      { check: "0", sql: "SELECT 1" },
      { check: "0", isFailure: () => true },
      { check: "1 = 1", retryOnStale: "yes" },
      { sql: "SELECT 1", retryOnStale: true },
    ]) {
      await expect(
        runner.many([["countAll"]], {
          guard: badGuard as unknown as StoredGuard,
        })
      ).rejects.toThrow(ProgramError);
    }

    // Inherited `sql` on own `{ check: "0" }` executes own `check` (fails GUARD_FAILED), NEVER inherited `sql`
    const inheritedGuard = Object.assign(Object.create({ sql: "SELECT 1" }), {
      check: "0",
      message: "stored-own-check",
    }) as StoredGuard;
    const inhErr = await runner
      .many([["countAll"]], { guard: inheritedGuard })
      .catch((e) => e);
    expect(isProgramError(inhErr)).toBe(true);
    if (isProgramError(inhErr)) {
      expect(inhErr.code).toBe("GUARD_FAILED");
      expect(inhErr.message).toBe("stored-own-check");
    }

    // Even Object.prototype.sql pollution cannot hijack stored declarative guards
    Object.defineProperty(Object.prototype, "sql", {
      value: "SELECT 1",
      configurable: true,
      writable: true,
    });
    try {
      const protoGuardErr = await runner
        .many([["countAll"]], {
          guard: { check: "0", message: "stored-proto-safe" },
        })
        .catch((e) => e);
      expect(isProgramError(protoGuardErr)).toBe(true);
      if (isProgramError(protoGuardErr)) {
        expect(protoGuardErr.code).toBe("GUARD_FAILED");
        expect(protoGuardErr.message).toBe("stored-proto-safe");
      }
    } finally {
      Reflect.deleteProperty(Object.prototype, "sql");
    }

    // `save` and array `saveMany` with `{ plan: body }` wrapper preserve explicit `meta` and `revision`!
    const wrappedMeta: Meta = {
      nested: { defaultId: "kept-meta" },
      tags: ["w"],
    };
    await pub.save(
      "wrappedSave",
      { plan: countAll.plan },
      { meta: wrappedMeta, revision: "w-rev" }
    );
    await pub.saveMany([
      {
        hash: "wrappedArr",
        plan: { plan: countAll.plan },
        meta: wrappedMeta,
        revision: "w-arr",
      },
    ]);
    const rWrapped = await runner.resolve("wrappedSave");
    const rWrappedArr = await runner.resolve("wrappedArr");
    expect(rWrapped!.meta).toEqual(wrappedMeta);
    expect(rWrapped!.revision).toBe("w-rev");
    expect(rWrappedArr!.meta).toEqual(wrappedMeta);
    expect(rWrappedArr!.revision).toBe("w-arr");

    // Own `__proto__` key in JSON metadata is preserved as an own frozen data property without prototype pollution!
    const protoMeta = JSON.parse('{"__proto__":{"polluted":true},"ok":1}');
    const protoRunner = stored<Record<string, typeof countAll>, unknown>(
      sqliteSender,
      { scope: "astra-proto", cache: programCache() }
    );
    await protoRunner.save("protoHash", countAll, { meta: protoMeta });
    const protoResolved = await protoRunner.resolve("protoHash");
    const metaObj = protoResolved!.meta as Record<string, unknown>;
    expect(Object.hasOwn(metaObj, "__proto__")).toBe(true);
    expect(Object.getPrototypeOf(metaObj)).toBe(Object.prototype);
    expect((metaObj as { polluted?: unknown }).polluted).toBeUndefined();
    expect(
      Object.getOwnPropertyDescriptor(metaObj, "__proto__")!.value
    ).toEqual({ polluted: true });
    expect(
      Object.isFrozen(
        Object.getOwnPropertyDescriptor(metaObj, "__proto__")!.value
      )
    ).toBe(true);

    // 6. `verifyActive` runs BEFORE caller guards: stale cache is detected, evicted, and refreshed first!
    const staleCache = programCache();
    const staleRunner = stored<{ countAll: typeof countAll }>(sqliteSender, {
      scope: "astra-order",
      cache: staleCache,
      verifyActive: true,
    });
    const stalePub = store(sqliteDb, { scope: "astra-order" });
    const countItemsAlt = stalePub.define(({ db }) =>
      db.item.count({ where: { title: "never" } })
    );
    await stalePub.save("countAll", countAll, { revision: "v1" });
    // Warm cache with v1
    expect(await staleRunner.exec("countAll")).toBe(0);
    // Replace DB row with v2 so cached v1 is stale
    await stalePub.save("countAll", countItemsAlt, { revision: "v2" });
    // Pass a failing caller guard! If caller guard ran first, stale cache would NOT be evicted.
    // Because `verifyActive` runs FIRST, attempt 0 fails verifyActive -> evicts & reloads v2 ->
    // attempt 1 passes verifyActive and then fails the caller guard!
    const orderErr = await staleRunner
      .many([["countAll"]], {
        guard: { check: "1 = 0", message: "caller-guard-hit" },
      })
      .catch((e) => e);
    expect(isProgramError(orderErr)).toBe(true);
    if (isProgramError(orderErr)) {
      expect(orderErr.code).toBe("GUARD_FAILED");
      expect(orderErr.message).toBe("caller-guard-hit");
    }
    // Cache now holds v2 (proving verifyActive ran first and refreshed before caller guard failed!)
    expect((await staleRunner.resolve("countAll"))!.revision).toBe("v2");

    // 7. Bounded `partitionGens` with `maxEntries: 1`: evicting A then B still rejects A's stale flight via `floorGen`!
    const tiny = programCache({ maxEntries: 1 });
    const genA0 = cachePartitionGen(tiny, "part-A");
    expect(genA0).toBe(0);
    cacheEvict(tiny, "part-A"); // partitionGens = { A => 1 }
    cacheEvict(tiny, "part-B"); // evicts A from partitionGens, bumps floorGen = 1; partitionGens = { B => 2 }
    // A stale flight on A from genA0 = 0 must STILL be rejected because floorGen === 1 !== 0!
    cacheSet(
      tiny,
      "part-A",
      "v",
      {
        hash: "h",
        plan: countAll.plan,
        meta: undefined,
        revision: "stale",
        contentHash: "0".repeat(64),
        bytes: 100,
      },
      genA0
    );
    expect(tiny.size).toBe(0);
    // And clear() bumps floorGen cleanly while clearing partitionGens
    tiny.clear();
    expect(cachePartitionGen(tiny, "brand-new")).toBeGreaterThan(1);

    // 8. Real D1 parameterized plan stored & executed through `sqliteSend`!
    const d1Client = createClient({
      schema: { item },
      driver: new D1Driver({ database: {} as never }),
    });
    const d1Repeated = define(
      d1Client,
      { input: { q: "string" } },
      ({ db, input }) =>
        db.item.findMany({
          where: { OR: [{ id: input.q }, { title: input.q }] },
          select: { id: true },
        })
    );
    await sqliteDb.item.create({
      data: { id: "d1-s", title: "d1-s", qty: 1 },
    });
    const d1Store = stored<{ d1q: typeof d1Repeated }>(sqliteSender, {
      scope: "astra-d1-sqlite",
    });
    await d1Store.save("d1q", d1Repeated);
    expect(await d1Store.exec("d1q", { q: "d1-s" })).toEqual([{ id: "d1-s" }]);

    // 9. Real compiler-generated `foreignKey` guard (soft-delete with restricting relation) round-trips cleanly!
    const parent = s
      .model({
        id: s.string().id(),
        deletedAt: s.dateTime().nullable(),
        children: s.toMany(() => child),
      })
      .map("sd_parent");
    const child = s
      .model({
        id: s.string().id(),
        parentId: s.string(),
        parent: s
          .toOne(() => parent)
          .fields("parentId")
          .references("id")
          .onDelete("restrict"),
      })
      .map("sd_child");
    const sdRaw = new Database(":memory:");
    try {
      const sdDb = createClient({
        schema: { parent, child },
        driver: new SQLite3Driver({ client: sdRaw }),
      }).$extends(
        softDelete({ models: { parent: { deletedAt: "deletedAt" } } })
      );
      const delParent = define(
        sdDb,
        { input: { id: "string" } },
        ({ db, input }) => db.parent.delete({ where: { id: input.id } })
      );
      expect(delParent.plan.guards?.some((g) => g.kind === "foreignKey")).toBe(
        true
      );
      const validatedFk = validatePlanBody(delParent.plan, {
        expectedDialect: "sqlite",
      });
      expect(validatedFk.guards?.some((g) => g.kind === "foreignKey")).toBe(
        true
      );
    } finally {
      sdRaw.close();
    }
  });

  test("Devin PR #287 regressions: DB cache isolation, cross-revision invalidation, input-change reload, and qualified SQLite schema", async () => {
    // 1) Two distinct SQLite databases using the SAME explicit scope & shared cache NEVER cross boundaries!
    const rawA = new Database(":memory:");
    const rawB = new Database(":memory:");
    try {
      const dbA = createClient({
        schema: { item },
        driver: new SQLite3Driver({ client: rawA }),
      });
      const dbB = createClient({
        schema: { item },
        driver: new SQLite3Driver({ client: rawB }),
      });
      await syncLiveSchema(dbA);
      await syncLiveSchema(dbB);
      await dbA.item.create({ data: { id: "a1", title: "keep-a", qty: 10 } });
      await dbB.item.create({ data: { id: "b1", title: "keep-b", qty: 20 } });

      const progA = define(dbA, ({ db }) =>
        db.item.findMany({ where: { qty: 10 }, select: { id: true } })
      );
      const progB = define(dbB, ({ db }) =>
        db.item.findMany({ where: { qty: 20 }, select: { id: true } })
      );
      const sharedCache = programCache();
      const sA = store(dbA, { scope: "default-org", cache: sharedCache });
      const sB = store(dbB, { scope: "default-org", cache: sharedCache });
      await sA.save("archive", progA);
      await sB.save("archive", progB);

      const rA = stored<{ archive: typeof progA }>(sqliteSend(rawA), {
        scope: "default-org",
        cache: sharedCache,
      });
      const rB = stored<{ archive: typeof progB }>(sqliteSend(rawB), {
        scope: "default-org",
        cache: sharedCache,
      });
      // Warm DB A first, then execute on DB B: DB B MUST run its own plan (qty = 20), NOT DB A's (qty = 10)!
      expect(await rA.exec("archive")).toEqual([{ id: "a1" }]);
      expect(await rB.exec("archive")).toEqual([{ id: "b1" }]);

      // 2) Default scope ("") + store(db, { cache }) publishing invalidates runners sharing the same cache
      //    — both via matching underlying handle (`sqliteSend(rawA)`), via `s.send`, AND across different revisions!
      const defCache = programCache();
      const pubDef = store(dbA, { cache: defCache });
      const pubV2 = store(dbA, { cache: defCache, revision: "v2" });
      const runDef = stored<{ k: typeof progA }>(sqliteSend(rawA), {
        cache: defCache,
      });
      const runViaStoreSend = stored<{ k: typeof progA }>(pubDef.send, {
        cache: defCache,
        revision: "v1",
      });
      // Unrelated DB B runner on same shared cache must NEVER be evicted by DB A writes
      const runOtherDb = stored<{ k: typeof progB }>(sqliteSend(rawB), {
        cache: defCache,
      });
      await store(dbB, { cache: defCache }).save("k", progB);
      expect(await runOtherDb.exec("k")).toEqual([{ id: "b1" }]);

      const progA1 = define(dbA, ({ db }) =>
        db.item.findMany({ where: { qty: 10 }, select: { id: true } })
      );
      const progA2 = define(dbA, ({ db }) =>
        db.item.findMany({ where: { qty: 99 }, select: { id: true } })
      );
      await pubDef.save("k", progA1, { revision: "v1" });
      expect(await runDef.exec("k")).toEqual([{ id: "a1" }]);
      expect(await runViaStoreSend.exec("k")).toEqual([{ id: "a1" }]);
      const sizeBeforeOverwrite = defCache.size;
      expect(sizeBeforeOverwrite).toBe(3);

      // Overwriting via publisher with different revision ("v2") evicts BOTH default-rev & v1 runners on DB A,
      // while leaving DB B's cached entry intact!
      await pubV2.save("k", progA2);
      expect(defCache.size).toBe(1); // Only DB B remains cached!
      expect(await runDef.exec("k")).toEqual([]);
      expect(await runViaStoreSend.exec("k")).toEqual([]);

      // Explicit `database` option lets distinct custom senders share a cache partition cleanly
      const explicitCache = programCache();
      const sSend1 = sqliteSend(rawA);
      const custom1: Send = (batch) => sSend1(batch);
      const custom2: Send = (batch) => sSend1(batch);
      const rExp1 = stored<{ k: typeof progA2 }>(custom1, {
        dialect: "sqlite",
        database: "db-a-explicit",
        cache: explicitCache,
      });
      let custom2Calls = 0;
      const rExp2 = stored<{ k: typeof progA2 }>(
        (batch) => {
          custom2Calls++;
          return custom2(batch);
        },
        {
          dialect: "sqlite",
          database: "db-a-explicit",
          cache: explicitCache,
        }
      );
      expect(await rExp1.resolve("k")).toBeDefined();
      expect(await rExp2.resolve("k")).toBeDefined();
      expect(custom2Calls).toBe(0); // Shared cache hit via explicit `database`!
      expect(() =>
        stored(custom1, { dialect: "sqlite", database: "" })
      ).toThrow(ProgramError);

      // Driver without pre-existing `.client` falls back stably to driver identity on repeated store() calls
      const lazyDriver = new SQLite3Driver();
      const lazyClient = createClient({ schema: { item }, driver: lazyDriver });
      try {
        const sLazy1 = store(lazyClient);
        const sLazy2 = store(lazyClient);
        expect(typeof sLazy1.send).toBe("function");
        expect(typeof sLazy2.send).toBe("function");
      } finally {
        await lazyClient.$disconnect();
      }

      // 3) Input changes under `verifyActive: true` reload from DB without invoking `onMiss`, retry once,
      //    and preserve original `INVALID_INPUT` when the DB plan has NOT changed!
      const progById = define(
        dbA,
        { input: { id: "string" } },
        ({ db, input }) =>
          db.item.findUnique({ where: { id: input.id }, select: { id: true } })
      );
      const progByTitle = define(
        dbA,
        { input: { title: "string" } },
        ({ db, input }) =>
          db.item.findMany({
            where: { title: input.title },
            select: { id: true },
          })
      );
      const reloadCache = programCache();
      const pubReload = store(dbA, { scope: "reload-input" });
      await pubReload.save("lookup", progById, { revision: "v1" });

      let missCount = 0;
      const staleEvents: string[][] = [];
      const reloadRunner = stored<{ lookup: typeof progByTitle }>(
        sqliteSend(rawA),
        {
          scope: "reload-input",
          cache: reloadCache,
          verifyActive: true,
          onMiss: () => {
            missCount++;
            return {};
          },
          onStale: ({ hashes }) => {
            staleEvents.push([...hashes]);
          },
        }
      );
      // Warm cache with `{ id }` plan
      expect(await reloadRunner.exec("lookup", { id: "a1" } as never)).toEqual({
        id: "a1",
      });
      // Genuine invalid input while DB plan is unchanged: preserves INVALID_INPUT, NO onMiss, NO onStale
      const badErr = await reloadRunner
        .exec("lookup", { title: "keep-a" })
        .catch((e) => e);
      expect(isProgramError(badErr)).toBe(true);
      if (isProgramError(badErr)) expect(badErr.code).toBe("INVALID_INPUT");
      expect(missCount).toBe(0);
      expect(staleEvents).toHaveLength(0);

      // Now deploy replacement plan taking `{ title }` (without sharing cache with publisher)
      await pubReload.save("lookup", progByTitle, { revision: "v2" });
      expect(await reloadRunner.exec("lookup", { title: "keep-a" })).toEqual([
        { id: "a1" },
      ]);
      expect(missCount).toBe(0);
      expect(staleEvents).toEqual([["lookup"]]);

      // Deleted plan while cached + invalid input -> reloads, sees missing, throws PLAN_NOT_FOUND without onMiss
      await pubReload.delete("lookup");
      const deletedErr = await reloadRunner
        .exec("lookup", { id: "a1" } as never)
        .catch((e) => e);
      expect(isProgramError(deletedErr)).toBe(true);
      if (isProgramError(deletedErr))
        expect(deletedErr.code).toBe("PLAN_NOT_FOUND");
      expect(missCount).toBe(0);

      // Concurrent cache eviction during pre-dispatch INVALID_INPUT reload falls through safely to attempt=1
      await pubReload.save("lookup", progById, { revision: "v3" });
      const raceCache = programCache();
      const baseSendA = sqliteSend(rawA);
      let triggerConcurrentEvict = false;
      const raceRunner = stored<{ lookup: typeof progByTitle }>(
        async (batch) => {
          const out = await baseSendA(batch);
          if (triggerConcurrentEvict) {
            triggerConcurrentEvict = false;
            raceRunner.evict("lookup");
          }
          return out;
        },
        {
          dialect: "sqlite",
          scope: "reload-input",
          cache: raceCache,
          verifyActive: true,
        }
      );
      expect(await raceRunner.exec("lookup", { id: "a1" } as never)).toEqual({
        id: "a1",
      });
      await pubReload.save("lookup", progByTitle, { revision: "v4" });
      triggerConcurrentEvict = true;
      expect(await raceRunner.exec("lookup", { title: "keep-a" })).toEqual([
        { id: "a1" },
      ]);

      // 4) Qualified SQLite store (`schema: "main"`) bootstraps `CREATE INDEX` cleanly and probes `main.sqlite_master`!
      const qualRaw = new Database(":memory:");
      try {
        const qualDb = createClient({
          schema: { item },
          driver: new SQLite3Driver({ client: qualRaw }),
        });
        await syncLiveSchema(qualDb);
        await qualDb.item.create({
          data: { id: "q1", title: "qualified", qty: 1 },
        });
        const qualProg = define(qualDb, ({ db }) =>
          db.item.findMany({ select: { id: true } })
        );
        const qualStore = store(qualDb, { schema: "main" });
        // Trigger tableExistsQuery on main.sqlite_master before table exists
        expect(await qualStore.list()).toEqual([]);
        await qualStore.save("all", qualProg);
        const qualRunner = stored<{ all: typeof qualProg }>(
          sqliteSend(qualRaw),
          { schema: "main" }
        );
        expect(await qualRunner.exec("all")).toEqual([{ id: "q1" }]);

        // 5) `stored(s.send, { cache })` inherits publisher's custom table, schema, scope, and database,
        //    while explicit overrides are preserved and missing-table markers stay tied to exact (table, schema).
        const inheritCache = programCache();
        const customStore = store(qualDb, {
          table: "custom_prog_store",
          schema: "main",
          scope: "custom-scope",
          database: "qual-db-id",
          cache: inheritCache,
        });
        await customStore.save("all", qualProg);
        const inheritedRunner = stored<{ all: typeof qualProg }>(
          customStore.send,
          { cache: inheritCache }
        );
        expect(await inheritedRunner.exec("all")).toEqual([{ id: "q1" }]);
        // Explicit override on s.send points elsewhere and probes the overridden (table, schema) accurately
        const overrideRunner = stored<{ all: typeof qualProg }>(
          customStore.send,
          { table: "other_prog_store", cache: inheritCache }
        );
        expect(await overrideRunner.list()).toEqual([]);
        // And after bootstrapping the overridden table, saving & running works independently
        await overrideRunner.save("all", qualProg);
        expect(await overrideRunner.exec("all")).toEqual([{ id: "q1" }]);

        // 6) SQLite `schema: "main"` and omitted schema share eviction space (so warming unqualified
        //    before publishing via `schema: "main"` invalidates the cache), while keeping cache reads
        //    separate if a shadowing TEMP table exists, and leaving attached schema `aux` isolated!
        const aliasCache = programCache();
        const qualProgEmpty = define(qualDb, ({ db }) =>
          db.item.findMany({ where: { qty: 999 }, select: { id: true } })
        );
        const unqualRunner = stored<{ all: typeof qualProg }>(
          sqliteSend(qualRaw),
          { cache: aliasCache }
        );
        // Warm unqualified runner BEFORE publishing through `schema: "main"`
        expect(await unqualRunner.exec("all")).toEqual([{ id: "q1" }]);
        expect(aliasCache.size).toBe(1);
        await store(qualDb, { schema: "main", cache: aliasCache }).save(
          "all",
          qualProgEmpty
        );
        expect(aliasCache.size).toBe(0);
        expect(await unqualRunner.exec("all")).toEqual([]);

        // Attached schema `aux` has its own storeSpace and does NOT evict `main` / unqualified
        qualRaw.exec("ATTACH DATABASE ':memory:' AS aux");
        const auxStore = store(qualDb, { schema: "aux", cache: aliasCache });
        await auxStore.save("all", qualProg);
        const auxRunner = stored<{ all: typeof qualProg }>(
          sqliteSend(qualRaw),
          { schema: "aux", cache: aliasCache }
        );
        expect(await auxRunner.exec("all")).toEqual([{ id: "q1" }]);
        // Both unqualified (`main`) and `aux` are cached; publishing to `aux` leaves `main` cached
        expect(aliasCache.size).toBe(2);
        await auxStore.save("all", qualProgEmpty);
        expect(aliasCache.size).toBe(1);

        // Shadowing TEMP table: unqualified and `schema: "main"` NEVER merge cache read hits!
        const tempCache = programCache();
        await store(qualDb, { schema: "main", cache: tempCache }).save(
          "all",
          qualProg
        );
        qualRaw.exec(
          `CREATE TEMP TABLE "_viborm_programs" AS SELECT * FROM "main"."_viborm_programs" WHERE 0`
        );
        const mainOnlyRunner = stored<{ all: typeof qualProg }>(
          sqliteSend(qualRaw),
          { schema: "main", cache: tempCache }
        );
        const tempShadowRunner = stored<{ all: typeof qualProg }>(
          sqliteSend(qualRaw),
          { cache: tempCache }
        );
        // Warm `main` first; unqualified hits the empty TEMP table, NOT `main`'s cache entry!
        expect(await mainOnlyRunner.exec("all")).toEqual([{ id: "q1" }]);
        expect(await tempShadowRunner.resolve("all")).toBeUndefined();
      } finally {
        qualRaw.close();
      }
    } finally {
      rawA.close();
      rawB.close();
    }
  });
});
