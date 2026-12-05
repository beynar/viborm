import { createClient } from "@client/client";
import { CLIENT_DIAGNOSTICS } from "@drivers/execution-context";
import { s } from "@schema";
import { VibORMErrorCode } from "@src/errors";
import { createMigrationClient } from "@src/migrations/client";
import {
  appendLedgerIfCheckHolds,
  assertControlTablesAuthentic,
  readPostgresDecision,
} from "@src/migrations/control";
import "@src/migrations/dialects/mysql-runtime";
import "@src/migrations/dialects/postgres-runtime";
import "@src/migrations/dialects/sqlite-runtime";
import {
  getMigrationDriver,
  getRuntimeMigrationDriver,
  registerMigrationDriver,
  registerRuntimeMigrationDriver,
} from "@src/migrations/drivers";
import {
  MySQLRuntimeMigrationDriver,
  mysqlRuntimeMigrationDriver,
} from "@src/migrations/drivers/mysql/runtime";
import {
  COLUMNS_SOURCE,
  DECISION_SNAPSHOT_QUERY,
  parseDecisionSnapshotPayload,
} from "@src/migrations/drivers/postgres/introspect";
import {
  PostgresRuntimeMigrationDriver,
  postgresRuntimeMigrationDriver,
} from "@src/migrations/drivers/postgres/runtime";
import { RuntimeMigrationDriver } from "@src/migrations/drivers/runtime-base";
import { SQLite3MigrationDriver } from "@src/migrations/drivers/sqlite";
import { sqliteLockBridge } from "@src/migrations/drivers/sqlite/lock-bridge";
import { SQLiteRuntimeMigrationDriver } from "@src/migrations/drivers/sqlite/runtime";
import { surrealControlDialect } from "@src/migrations/drivers/surrealql/control";
import { executeOperations } from "@src/migrations/execute-dispatch";
import { sha256Hex } from "@src/migrations/identity";
import {
  applyMigrations,
  createRuntimeMigrationClient,
  getMigrationLog,
  getMigrationStatus,
  verifyMigrations,
} from "@src/migrations/runtime-client";
import { MemoryEstateStorage } from "@src/migrations/storage/memory";
import { createInMemorySQLite3Driver } from "@tests/fixtures/drivers/sqlite3";
import { describe, expect, test, vi } from "vitest";
import {
  mysqlEstateDriver,
  pgEstateDriver,
  postgresControlCatalogAnswer,
  sqliteEstateDriver,
} from "./_estate";

const user = s.model({
  id: s.string().id(),
  email: s.string().unique(),
});

const userWithName = s.model({
  id: s.string().id(),
  email: s.string().unique(),
  name: s.string().nullable(),
});

describe("runtime migration client and standalone functions", () => {
  test("createRuntimeMigrationClient runs status, apply, verify, log, and no-op apply on SQLite", async () => {
    const storage = new MemoryEstateStorage();
    const author = createClient({
      schema: { user },
      driver: createInMemorySQLite3Driver(),
    });
    const full = createMigrationClient(author, { storage });
    await full.generate({ name: "init" });
    await author.$disconnect();

    const db = createClient({
      schema: { user },
      driver: createInMemorySQLite3Driver(),
    });
    try {
      const runtime = createRuntimeMigrationClient(db, { storage });
      const before = await runtime.status();
      expect(before.pending).toHaveLength(1);
      expect(before.marker).toBeNull();
      expect(before.control).toBe("absent");

      const applied = await runtime.apply();
      expect(applied.outcome).toBe("applied");
      expect(applied.path).toEqual([before.pending[0]]);

      const noop = await runtime.apply();
      expect(noop.outcome).toBe("noop");
      expect(noop.path).toEqual([]);

      const verified = await runtime.verify();
      expect(verified.ok).toBe(true);

      const log = await runtime.log();
      expect(log.length).toBeGreaterThanOrEqual(1);
    } finally {
      await db.$disconnect();
    }
  });

  test("standalone tree-shakable functions applyMigrations, getMigrationStatus, verifyMigrations, getMigrationLog work end-to-end", async () => {
    const storage = new MemoryEstateStorage();
    const authorV1 = createClient({
      schema: { user },
      driver: createInMemorySQLite3Driver(),
    });
    const gen1 = await createMigrationClient(authorV1, { storage }).generate({
      name: "v1",
    });
    await authorV1.$disconnect();

    const authorV2 = createClient({
      schema: { user: userWithName },
      driver: createInMemorySQLite3Driver(),
    });
    await createMigrationClient(authorV2, { storage }).generate({
      name: "v2",
      from: gen1.stateId,
    });
    await authorV2.$disconnect();

    const db = createClient({
      schema: { user: userWithName },
      driver: createInMemorySQLite3Driver(),
    });
    try {
      const opts = { storage };
      const before = await getMigrationStatus(db, opts);
      expect(before.control).toBe("absent");
      expect(before.pending).toHaveLength(1);

      const applied = await applyMigrations(db, opts);
      expect(applied.outcome).toBe("applied");
      expect(applied.path).toHaveLength(2);

      const verified = await verifyMigrations(db, opts);
      expect(verified.ok).toBe(true);

      const log = await getMigrationLog(db);
      expect(log.length).toBeGreaterThanOrEqual(2);
    } finally {
      await db.$disconnect();
    }
  });

  test("registerRuntimeMigrationDriver never overwrites an already-registered full MigrationDriver", () => {
    const fullBefore = getMigrationDriver(sqliteEstateDriver());
    registerRuntimeMigrationDriver(new SQLiteRuntimeMigrationDriver("sqlite3"));
    const fullAfter = getMigrationDriver(sqliteEstateDriver());
    expect(fullAfter.constructor.name).toBe(fullBefore.constructor.name);

    // Fresh name inserts cleanly and is superseded when a full driver registers
    const freshName = "test-runtime-fresh-slot";
    const rt = new SQLiteRuntimeMigrationDriver(freshName);
    registerRuntimeMigrationDriver(rt);
    const fullCustom = new SQLite3MigrationDriver();
    Object.defineProperty(fullCustom, "driverName", { value: freshName });
    registerMigrationDriver(fullCustom);
  });
});

describe("PostgresRuntimeMigrationDriver", () => {
  test("decisionSnapshotQuery and parseDecisionSnapshotPayload decode valid snapshots and abstain cleanly on invalid payloads", () => {
    const scope = {
      namespace: "public",
      admittedExtensionTypes: new Set<string>(),
    };
    expect(DECISION_SNAPSHOT_QUERY).toContain("json_build_object");
    expect(parseDecisionSnapshotPayload(null, scope)).toBeUndefined();
    expect(parseDecisionSnapshotPayload("", scope)).toBeUndefined();
    expect(parseDecisionSnapshotPayload("{bad json", scope)).toBeUndefined();
    expect(parseDecisionSnapshotPayload("123", scope)).toBeUndefined();

    const parsed = parseDecisionSnapshotPayload(
      JSON.stringify({
        tables: [
          {
            table_name: "users",
            relation_kind: "r",
            is_partition: false,
          },
        ],
        columns: [
          {
            table_name: "users",
            column_name: "id",
            data_type: "text",
            udt_schema: "pg_catalog",
            udt_name: "text",
            is_nullable: "NO",
            column_default: null,
            generated_kind: "",
            character_maximum_length: null,
            numeric_precision: null,
            numeric_scale: null,
            formatted_type: "text",
            type_extension: null,
            type_extension_schema: null,
            ordinal_position: 1,
          },
        ],
        primary_keys: [
          {
            table_name: "users",
            constraint_name: "users_pkey",
            column_name: "id",
            ordinal_position: 1,
          },
        ],
        indexes: [],
        foreign_keys: [],
        crossing_foreign_keys: [],
        unique_constraints: [],
        enums: [],
        views: [],
      }),
      scope
    );
    expect(parsed?.tables).toHaveLength(1);
    expect(parsed?.tables[0]?.name).toBe("users");

    const refused = parseDecisionSnapshotPayload(
      JSON.stringify({
        tables: [
          {
            table_name: "events",
            relation_kind: "p",
            is_partition: true,
          },
        ],
      }),
      scope
    );
    expect(refused).toBeUndefined();
  });

  test("readPostgresDecision uses decisionSnapshotQuery when catalogDigestQuery is absent", async () => {
    const driver = pgEstateDriver("public");
    driver.respond = (sql) => {
      const cat = postgresControlCatalogAnswer(sql, {
        state: true,
        log: true,
        check: "CHECK ((singleton = 1))",
      });
      if (cat !== undefined) return cat;
      if (sql.includes("AS digest WHERE")) {
        return [
          {
            marker: null,
            ledger: null,
            digest: JSON.stringify({
              tables: [
                {
                  table_name: "users",
                  relation_kind: "r",
                  is_partition: false,
                },
              ],
              columns: [],
              primary_keys: [],
              indexes: [],
              foreign_keys: [],
              crossing_foreign_keys: [],
              unique_constraints: [],
              enums: [],
              views: [],
            }),
          },
        ];
      }
      return [];
    };
    const bound = Object.assign(Object.create(postgresRuntimeMigrationDriver), {
      namespace: "public",
      target: { dialect: "postgresql" as const, namespace: "public" },
      executionDriver: driver,
    });
    const decision = await readPostgresDecision(driver, bound, "TRUE");
    expect(decision?.digest).toBeUndefined();
    expect(decision?.liveSnapshot?.tables.map((t) => t.name)).toEqual([
      "users",
    ]);
  });

  test("exposes runtime lock, preflight, adoption, introspection, and identifier methods", async () => {
    const rt = new PostgresRuntimeMigrationDriver();
    expect(rt.escapeIdentifier('a"b')).toBe('"a""b"');
    expect(rt.generateAcquireLock(1)).toContain("pg_try_advisory_xact_lock(1)");
    expect(rt.generateReleaseLock(1)).toBe(
      "SELECT pg_advisory_unlock(1) AS released"
    );
    expect(rt.generateSessionLock(1)).toBe(
      "SELECT pg_try_advisory_lock(1) AS acquired"
    );
    expect(rt.generateLockFree(1)).toBe("pg_try_advisory_xact_lock(1)");
    expect(rt.provesLockAcquired([{ acquired: true }])).toBe(true);
    expect(rt.provesLockReleased([{ released: true }])).toBe(true);
    expect(rt.commitsSchemaChangesAlone()).toBe(false);

    const bound = Object.assign(Object.create(rt), {
      namespace: "public",
      target: { dialect: "postgresql" as const, namespace: "public" },
    });
    const exec = async <T>(sql: string): Promise<{ rows: T[] }> => {
      if (sql.includes("pg_namespace")) return { rows: [{ present: 1 } as T] };
      if (sql.includes("indnullsnotdistinct"))
        return { rows: [{ present: false } as T] };
      if (sql.includes("(Neki)")) return { rows: [{ neki: false } as T] };
      if (sql.includes("AS tables"))
        return {
          rows: [
            {
              tables: "[]",
              columns: "[]",
              primary_keys: "[]",
              foreign_keys: "[]",
              crossing_foreign_keys: "[]",
              unique_constraints: "[]",
              enums: "[]",
              views: "[]",
            } as T,
          ],
        };
      return { rows: [] };
    };
    expect(await bound.holdsSessionLock(exec)).toBe(false);
    expect(await bound.introspect(exec)).toEqual({
      tables: [],
      enums: undefined,
    });
    expect(await bound.adoptionHazards([], exec)).toEqual([]);
    expect(
      await bound.preflightSchemaRequirements([{ tables: [] }], exec, [])
    ).toBe(false);
    expect(await bound.canonicalizeIndexPredicates("users", [], exec)).toEqual(
      []
    );
  });
});

describe("SQLiteRuntimeMigrationDriver and MySQLRuntimeMigrationDriver", () => {
  test("SQLiteRuntimeMigrationDriver exposes runtime introspection, hazards, preflight, and locks", async () => {
    const rt = new SQLiteRuntimeMigrationDriver("sqlite3");
    expect(rt.escapeIdentifier('a"b')).toBe('"a""b"');
    expect(rt.generateAcquireLock(1)).toBeNull();
    expect(rt.generateReleaseLock(1)).toBeNull();

    const db = createInMemorySQLite3Driver();
    try {
      const exec = <T>(sql: string, params?: unknown[]) =>
        db._executeRaw<T>(sql, params);
      const snap = await rt.introspect(exec);
      expect(snap.tables).toEqual([]);
      expect(await rt.adoptionHazards(["users"], exec)).toEqual([]);
      expect(await rt.preflightSchemaRequirements([], exec, [])).toBe(false);
    } finally {
      await db.disconnect();
    }
  });

  test("MySQLRuntimeMigrationDriver exposes runtime locks, namespace proof, preflight, hazards, and session proof", async () => {
    const rt = new MySQLRuntimeMigrationDriver();
    expect(rt.escapeIdentifier("a`b")).toBe("`a``b`");
    expect(() => rt.escapeIdentifier(null as unknown as string)).toThrowError(
      "Cannot escape"
    );
    expect(rt.generateSelectTarget()).toBeNull();
    expect(rt.provesLockAcquired([{ acquired: 1 }])).toBe(true);
    expect(rt.provesLockReleased([{ released: 1 }])).toBe(true);
    await expect(rt.programPreamble()).rejects.toMatchObject({
      code: VibORMErrorCode.MIGRATION_INVALID_STATE,
    });

    const bound = Object.assign(Object.create(mysqlRuntimeMigrationDriver), {
      namespace: "app",
      target: { dialect: "mysql" as const },
    });
    expect(bound.generateAcquireLock(1)).toContain("GET_LOCK");
    expect(bound.generateReleaseLock(1)).toContain("RELEASE_LOCK");
    expect(bound.generateSelectTarget()).toBe("USE `app`");

    const driver = mysqlEstateDriver({ namespace: "app", attested: true });
    driver.respond = (sql) => {
      if (sql.includes("information_schema.SCHEMATA")) {
        return [{ name: "app", SCHEMA_NAME: "app", schema_name: "app" }];
      }
      if (sql.includes("@@SESSION.sql_mode")) {
        return [
          {
            sql_mode: "STRICT_TRANS_TABLES,NO_ZERO_DATE",
            server_version: "8.4.11",
          },
        ];
      }
      return [];
    };
    const exec = <T>(sql: string, params?: unknown[]) =>
      driver._executeRaw<T>(sql, params);
    await bound.proveNamespaceExists(exec);
    expect(await bound.introspect(exec)).toEqual({
      tables: [],
      enums: undefined,
    });
    expect(await bound.adoptionHazards([], exec)).toEqual([]);
    expect(await bound.preflightSchemaRequirements([], exec)).toBe(false);
    const proved = await bound.proveSession(exec);
    expect(await proved.programPreamble(driver)).toEqual([]);
  });

  test("RuntimeMigrationDriver base hooks, adoption hazards, SQLite lock bridge, fused ledger write, and SurrealQL control dialect", async () => {
    class MinimalRuntime extends RuntimeMigrationDriver {
      readonly dialect = "sqlite" as const;
      readonly driverName = "minimal";
      readonly capabilities = new SQLiteRuntimeMigrationDriver().capabilities;
      escapeIdentifier = (name: string) => `"${name}"`;
      introspect = async () => ({ tables: [] });
      generateAcquireLock = () => null;
      generateReleaseLock = () => null;
    }
    const minimal = new MinimalRuntime();
    expect(
      await minimal.preflightSchemaRequirements(
        [],
        async () => ({ rows: [] }),
        []
      )
    ).toBe(false);
    expect(await minimal.holdsSessionLock(async () => ({ rows: [] }))).toBe(
      false
    );

    const pgBound = Object.assign(
      Object.create(postgresRuntimeMigrationDriver),
      {
        namespace: "public",
        target: { dialect: "postgresql" as const, namespace: "public" },
      }
    );
    const pgHazards = await pgBound.adoptionHazards(["t"], async () => ({
      rows: [
        {
          table: "t",
          unlogged: true,
          rowSecurity: true,
          triggers: true,
          rules: true,
          checks: true,
          deferrable: true,
          collated: "col1",
        },
      ],
    }));
    expect(pgHazards.map((h: { feature: string }) => h.feature)).toEqual([
      "triggers",
      "rules",
      "row-level security",
      "UNLOGGED storage",
      "CHECK constraints",
      "DEFERRABLE keys",
      "a collation on col1",
    ]);

    const mysqlBound = Object.assign(
      Object.create(mysqlRuntimeMigrationDriver),
      { namespace: "app", target: { dialect: "mysql" as const } }
    );
    const mysqlHazards = await mysqlBound.adoptionHazards(
      ["t"],
      async (sql: string) => {
        if (sql.includes("information_schema.SCHEMATA"))
          return {
            rows: [{ name: "app", SCHEMA_NAME: "app", schema_name: "app" }],
          };
        if (sql.includes("information_schema.TABLES"))
          return {
            rows: [
              {
                tbl: "t",
                ENGINE: "MyISAM",
                TABLE_COLLATION: "latin1_swedish_ci",
              },
            ],
          };
        if (sql.includes("information_schema.TRIGGERS"))
          return { rows: [{ tbl: "t", name: "tr1" }] };
        if (sql.includes("information_schema.TABLE_CONSTRAINTS"))
          return { rows: [{ tbl: "t", name: "ck1" }] };
        if (sql.includes("information_schema.COLUMNS"))
          return { rows: [{ tbl: "t", name: "c1" }] };
        return { rows: [] };
      }
    );
    expect(mysqlHazards.map((h: { feature: string }) => h.feature)).toEqual([
      'trigger "tr1"',
      'CHECK constraint "ck1"',
      "ENGINE=MyISAM",
      "the table collation latin1_swedish_ci",
      'a collation on column "c1"',
    ]);

    const sqliteDb = createInMemorySQLite3Driver();
    try {
      const sqliteRt = new SQLiteRuntimeMigrationDriver("sqlite3");
      const lifted = await sqliteRt.runWithForeignKeysLifted(
        sqliteDb,
        [],
        false,
        (inside) => inside(sqliteDb, async () => "ok")
      );
      expect(lifted).toBe("ok");
      await sqliteRt.canonicalizeLiveStorage(sqliteDb, [], {}, { tables: [] });
    } finally {
      await sqliteDb.disconnect();
    }

    const boundFrame = {
      limits: { lockWait: 5000 },
      sqliteMigrationCapability: { exclusion: "frame" },
    } as unknown as Parameters<typeof sqliteLockBridge.beginImmediate>[1];
    const bareDriver = sqliteEstateDriver();
    await expect(
      sqliteLockBridge.beginImmediate(bareDriver, boundFrame, async () => ({
        rows: [],
      }))
    ).rejects.toMatchObject({ code: VibORMErrorCode.DRIVER_NOT_SUPPORTED });
    const fakeFrame = {
      commit: () => Promise.resolve(),
      rollback: () => Promise.resolve(),
    };
    const frameDriver = Object.assign(Object.create(bareDriver), {
      openMigrationFrame: async () => fakeFrame,
    });
    expect(
      await sqliteLockBridge.beginImmediate(
        frameDriver,
        boundFrame,
        async () => ({ rows: [] })
      )
    ).toBe(fakeFrame);

    const pgDrv = pgEstateDriver("public");
    let inserted = 0;
    const origExec = pgDrv._executeRaw.bind(pgDrv);
    pgDrv._executeRaw = async <T>(sql: string, params?: unknown[]) => {
      if (sql.startsWith("INSERT INTO")) {
        inserted++;
        return { rows: [] as T[], rowCount: inserted === 1 ? 1 : 0 };
      }
      return origExec<T>(sql, params);
    };
    const hash = "0".repeat(64);
    const ledgerEvent = {
      format: "1" as const,
      eventId: hash,
      attemptId: hash,
      kind: "step-confirmed" as const,
      estateHash: hash,
      snapshotHash: hash,
      sqlHash: hash,
      fromState: null,
      toState: hash,
      transitionHash: hash,
      direction: "forward" as const,
      operationId: "op1",
      dispatchId: hash,
      effectState: "committed" as const,
      startedAt: "2026-01-01T00:00:00.000Z",
      finishedAt: "2026-01-01T00:00:00.000Z",
      toolVersion: "1.0.0",
      failure: null,
    };
    expect(
      await appendLedgerIfCheckHolds(
        pgDrv,
        pgBound,
        ledgerEvent,
        "EXISTS (SELECT 1)",
        []
      )
    ).toBe(true);
    expect(
      await appendLedgerIfCheckHolds(
        pgDrv,
        pgBound,
        ledgerEvent,
        "EXISTS (SELECT 1)",
        []
      )
    ).toBe(false);

    const surrealBound = {
      escapeIdentifier: (n: string) => n,
      target: { dialect: "surrealql" as const },
    } as unknown as Parameters<typeof surrealControlDialect.createTableSql>[0];
    expect(surrealControlDialect.placeholder(1)).toBe("$p1");
    expect(surrealControlDialect.jsonField("revision")).toBe(
      "encoding::json::decode(payload).revision"
    );
    expect(
      surrealControlDialect.markerMatch(1, { revision: 1, pathHash: "h" })
    ).toEqual({
      sql: "encoding::json::decode(payload).revision = $p1 AND encoding::json::decode(payload).pathHash = $p2",
      params: [1, "h"],
    });
    expect(
      surrealControlDialect.createTableSql(surrealBound, "state")
    ).toContain("DEFINE TABLE _viborm_migration_state SCHEMAFULL;");
    expect(surrealControlDialect.createTableSql(surrealBound, "log")).toContain(
      "DEFINE TABLE _viborm_migration_log SCHEMAFULL;"
    );

    const mockSurreal = (fn: (sql: string, params?: unknown[]) => unknown[]) =>
      ({
        _executeRaw: async (sql: string, params?: unknown[]) => ({
          rows: fn(sql, params),
          rowCount: 1,
        }),
      }) as unknown as Parameters<
        typeof surrealControlDialect.inspectPresence
      >[0];

    expect(
      await surrealControlDialect.inspectPresence(
        mockSurreal((_sql, params) => [
          { present: params?.[0] === "_viborm_migration_state" },
        ]),
        surrealBound
      )
    ).toEqual({ statePresent: true, logPresent: false });

    await expect(
      surrealControlDialect.inspectPresence(
        mockSurreal(() => []),
        surrealBound
      )
    ).rejects.toMatchObject({ code: VibORMErrorCode.MIGRATION_INVALID_STATE });

    await surrealControlDialect.assertAuthentic(
      mockSurreal((sql) => [
        sql.includes("_viborm_migration_state")
          ? {
              fields: [{ name: "singleton" }, { name: "payload" }],
              indexes: [{ name: "_viborm_migration_state_key" }],
              events: [],
            }
          : {
              fields: [
                { name: "event_id" },
                { name: "attempt_id" },
                { name: "kind" },
                { name: "payload" },
              ],
              indexes: [{ name: "_viborm_migration_log_key" }],
              events: [],
            },
      ]),
      surrealBound,
      "pair"
    );

    await expect(
      surrealControlDialect.assertAuthentic(
        mockSurreal(() => {
          throw new Error("boom");
        }),
        surrealBound,
        "state"
      )
    ).rejects.toMatchObject({ code: VibORMErrorCode.MIGRATION_INVALID_STATE });

    await expect(
      surrealControlDialect.assertAuthentic(
        mockSurreal(() => [
          {
            fields: [{ name: "wrong" }],
            indexes: [],
            events: [],
          },
        ]),
        surrealBound,
        "state"
      )
    ).rejects.toMatchObject({ code: VibORMErrorCode.MIGRATION_INVALID_STATE });

    await expect(
      surrealControlDialect.assertAuthentic(
        mockSurreal(() => [
          {
            fields: [{ name: "singleton" }, { name: "payload" }],
            indexes: [{ name: "_viborm_migration_state_key" }],
            events: [{ name: "ev1" }],
          },
        ]),
        surrealBound,
        "state"
      )
    ).rejects.toMatchObject({ code: VibORMErrorCode.MIGRATION_INVALID_STATE });
  });

  test("adversarial regression guards: runtime-only driver refusal, SQLite control FK auth, runtime-client parity, PG DOMAIN SQL, and stepwise fusion", async () => {
    // Bug #6: runtime-only driver refuses authoring getMigrationDriver, allows getRuntimeMigrationDriver
    vi.resetModules();
    const isolatedRegistry = await import("@src/migrations/drivers/registry");
    const { postgresRuntimeMigrationDriver: isolatedPgRt } = await import(
      "@src/migrations/drivers/postgres/runtime"
    );
    isolatedRegistry.registerRuntimeMigrationDriver(isolatedPgRt);
    const pgMock = pgEstateDriver("public");
    expect(isolatedRegistry.getRuntimeMigrationDriver(pgMock).driverName).toBe(
      "postgresql"
    );
    expect(() => isolatedRegistry.getMigrationDriver(pgMock)).toThrowError(
      "only registered its runtime driver"
    );
    vi.resetModules();

    // Bug #2: SQLite control authentication rejects tampered _viborm_migration_log with outgoing FK
    const db = createInMemorySQLite3Driver();
    try {
      await db._executeRaw("CREATE TABLE parent_t (id TEXT PRIMARY KEY)");
      await db._executeRaw(
        "CREATE TABLE _viborm_migration_state (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), payload TEXT NOT NULL)"
      );
      await db._executeRaw(
        "CREATE TABLE _viborm_migration_log (event_id TEXT PRIMARY KEY, attempt_id TEXT NOT NULL, kind TEXT NOT NULL, payload TEXT NOT NULL, FOREIGN KEY (attempt_id) REFERENCES parent_t(id))"
      );
      await expect(
        assertControlTablesAuthentic(db, getRuntimeMigrationDriver(db))
      ).rejects.toMatchObject({
        code: VibORMErrorCode.MIGRATION_INVALID_STATE,
      });
    } finally {
      await db.disconnect();
    }

    // Bug #4: runtime-client parity (frozen, Snowflake refusal, unknown keys, storage validation, diagnostics, meta.step)
    const storage = new MemoryEstateStorage();
    const okDb = createClient({
      schema: { user },
      driver: createInMemorySQLite3Driver(),
    });
    try {
      const runtime = createRuntimeMigrationClient(okDb, { storage });
      expect(Object.isFrozen(runtime)).toBe(true);
      expect(() =>
        createRuntimeMigrationClient(okDb, {
          storage,
          extra: true,
        } as unknown as Parameters<typeof createRuntimeMigrationClient>[1])
      ).toThrowError("unknown key extra");
      expect(() =>
        createRuntimeMigrationClient(okDb, {
          storage: {} as unknown as typeof storage,
        })
      ).toThrowError("MigrationStorageReader");

      // Snowflake refusal
      const snowClient = {
        $driver: { ...okDb.$driver, dialect: "snowflake" },
        $schema: {},
      } as unknown as Parameters<typeof createRuntimeMigrationClient>[0];
      expect(() =>
        createRuntimeMigrationClient(snowClient, { storage })
      ).toThrowError("Snowflake has no migrations");

      // Preserves [CLIENT_DIAGNOSTICS] and annotates apply failures with step: "apply"
      const diagClient = Object.assign(Object.create(okDb), {
        [CLIENT_DIAGNOSTICS]: { includeParams: true },
      });
      await expect(
        applyMigrations(diagClient, { storage, tables: ["users"] })
      ).rejects.toMatchObject({
        meta: expect.objectContaining({ step: "apply" }),
      });
    } finally {
      await okDb.$disconnect();
    }

    // Bug #5: PG COLUMNS_SOURCE handles DOMAIN NOT NULL and base typmod unwrapping
    expect(COLUMNS_SOURCE).toContain("t.typtype='d' AND t.typnotnull");
    expect(COLUMNS_SOURCE).toContain("t.typbasetype");
    expect(COLUMNS_SOURCE).toContain("t.typtypmod");

    // Bug #3 & #8: executeOperations skips confirmProvenStep for trusted-read postchecks,
    // invalidates provenOrigin after an opaque step, and checks non-complement prechecks
    const sqlText = "SELECT 1;SELECT pre;SELECT 2;SELECT post;";
    const blob = new TextEncoder().encode(sqlText);
    const slice = (offset: number, length: number) => {
      const hash = sha256Hex(blob.subarray(offset, offset + length));
      return {
        dispatchId: hash,
        sqlHash: hash,
        offset,
        length,
        parameters: [] as const,
      };
    };
    const queries: string[] = [];
    let ddlRan = false;
    const mockProducer = {
      _executeRaw: async <T>(sql: string) => {
        queries.push(sql);
        if (sql.startsWith("SELECT 2")) {
          ddlRan = true;
          return { rows: [] as T[], rowCount: 1 };
        }
        if (sql.startsWith("SELECT pre")) {
          return { rows: [{ ok: !ddlRan } as T], rowCount: 1 };
        }
        if (sql.startsWith("SELECT post")) {
          return { rows: [{ ok: ddlRan } as T], rowCount: 1 };
        }
        return { rows: [] as T[], rowCount: 1 };
      },
    } as unknown as Parameters<typeof executeOperations>[0];
    let fusedCalls = 0;
    await executeOperations(
      mockProducer,
      blob,
      [
        {
          id: "op1",
          label: "opaque then proven trusted-read",
          origin: "manual",
          risk: "opaque",
          steps: [
            { retry: "opaque", execute: slice(0, 8) },
            {
              retry: "proven",
              precheck: {
                kind: "driver",
                id: "pre",
                query: slice(9, 10),
                equals: true,
              },
              execute: slice(20, 8),
              postcheck: {
                kind: "trusted-read",
                id: "post",
                query: slice(29, 11),
                equals: true,
              },
            },
          ],
        },
      ],
      "stepwise",
      undefined,
      undefined,
      undefined,
      {
        provenOrigin: true,
        confirmProvenStep: async () => {
          fusedCalls++;
          return true;
        },
      }
    );
    expect(fusedCalls).toBe(0);
    // After the opaque step, pre-DDL postcheck + precheck MUST run (provenOrigin invalidated),
    // then DDL, then standalone trusted-read postcheck (not fused via confirmProvenStep)
    expect(queries).toEqual([
      "SELECT 1",
      "SELECT post",
      "SELECT pre",
      "SELECT 2",
      "SELECT post",
    ]);
  });

  test("SQLite introspection preserves partial-index predicates for index names matching sqlite_% LIKE wildcard (e.g. sqliteX_active)", async () => {
    const driver = createInMemorySQLite3Driver();
    try {
      await driver._executeRaw(
        'CREATE TABLE "accounts" ("id" TEXT PRIMARY KEY, "state" TEXT)'
      );
      await driver._executeRaw(
        'CREATE INDEX "sqliteX_active" ON "accounts" ("state") WHERE "state" IS NOT NULL'
      );
      const rt = new SQLiteRuntimeMigrationDriver("sqlite3");
      const snapshot = await rt.introspect((sql, params) =>
        driver._executeRaw(sql, params)
      );
      const accounts = snapshot.tables.find((t) => t.name === "accounts");
      expect(accounts).toBeDefined();
      const idx = accounts?.indexes.find((i) => i.name === "sqliteX_active");
      expect(idx).toMatchObject({
        name: "sqliteX_active",
        columns: ["state"],
        where: '"state" IS NOT NULL',
      });
    } finally {
      await driver.disconnect();
    }
  });

  test("batched runtime-only PostgreSQL apply refuses before bootstrapping control tables on a fresh database", async () => {
    const schema = {
      item: s.model({
        id: s.string().id(),
      }),
    };
    const storage = new MemoryEstateStorage();
    const authorClient = createClient({
      driver: pgEstateDriver("public"),
      schema,
    });
    await createMigrationClient(authorClient, { storage }).generate({
      name: "init",
    });

    const batchDriver = pgEstateDriver("public");
    // Simulate a stateless batch transport (like Neon HTTP) using ONLY the
    // lightweight runtime PostgreSQL driver (no catalogDigestQuery).
    Object.defineProperty(batchDriver, "supportsTransactions", {
      value: false,
    });
    Object.defineProperty(batchDriver, "supportsBatch", { value: true });
    Object.defineProperty(batchDriver, "supportsOrderedCommittedSegments", {
      value: true,
    });
    Object.defineProperty(batchDriver, "pinnedSession", { value: undefined });
    batchDriver.respond = (sql) => {
      const cat = postgresControlCatalogAnswer(sql, {
        state: false,
        log: false,
      });
      if (cat !== undefined) return cat;
      if (sql.includes("pg_namespace WHERE nspname")) return [{ present: 1 }];
      if (sql.includes("pg_catalog.version()")) return [{ neki: false }];
      return [];
    };

    const runtimeClient = createClient({
      driver: batchDriver,
      schema,
    });
    const runtime = createRuntimeMigrationClient(runtimeClient, { storage });
    // Simulate a runtime-only bundle where PostgresMigrationDriver's
    // catalogDigestQuery is absent.
    const registeredPg = Object.getPrototypeOf(
      getRuntimeMigrationDriver(batchDriver)
    ) as Record<string, unknown>;
    Object.defineProperty(registeredPg, "catalogDigestQuery", {
      value: undefined,
      configurable: true,
    });
    try {
      await expect(runtime.apply()).rejects.toThrow(
        'Stateless batch drivers require the full "viborm/migrations/postgres" entrypoint'
      );
      expect(
        batchDriver.statements.some((q) =>
          q.toUpperCase().includes("CREATE TABLE")
        )
      ).toBe(false);
    } finally {
      Reflect.deleteProperty(registeredPg, "catalogDigestQuery");
    }
  });

  test("SQLite force-reset push removes sqliteX_legacy tables while excluding sqlite_ internal tables", async () => {
    const driver = createInMemorySQLite3Driver();
    try {
      await driver._executeRaw(
        'CREATE TABLE "sqliteX_legacy" ("id" INTEGER PRIMARY KEY AUTOINCREMENT, "name" TEXT)'
      );
      await driver._executeRaw(
        'INSERT INTO "sqliteX_legacy" ("name") VALUES (\'old\')'
      );
      const client = createClient({
        driver,
        schema: {
          accounts: s.model({
            id: s.string().id(),
          }),
        },
      });
      const migrations = createMigrationClient(client);
      const preview = await migrations.push({ forceReset: true, dryRun: true });
      expect(preview.outcome).toBe("planned");
      expect(preview.consent).toBeDefined();
      const applied = await migrations.push({
        forceReset: true,
        consent: preview.consent,
      });
      expect(applied.outcome).toBe("applied");

      const remaining = await driver._executeRaw<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT GLOB 'sqlite_*' ORDER BY name"
      );
      expect(remaining.rows.map((r) => r.name)).toEqual(["accounts"]);
      const internal = await driver._executeRaw<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sqlite_sequence'"
      );
      expect(internal.rows).toHaveLength(1);
    } finally {
      await driver.disconnect();
    }
  });
});
