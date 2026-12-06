import { createClient } from "@client/client";
import { PGliteDriver } from "@drivers/pglite";
import { createMigrationClient } from "@migrations";
import { CONTROL_TABLES } from "@migrations/control-types";
import { getMigrationDriver } from "@migrations/drivers";
import { postgresCatalogDigest } from "@migrations/drivers/postgres/catalog-digest";
import { introspectManaged } from "@migrations/introspect-managed";
import { fingerprintLive } from "@migrations/push-fingerprint";
import type { ResolveChange } from "@migrations/types";
import { s } from "@schema";
import { PG } from "@schema/scalars/native-types";
import { VibORMErrorCode } from "@src/errors";
import { usePGliteSchemaFamily } from "@tests/fixtures/drivers/pglite";
import { syncLiveSchema } from "@tests/fixtures/sync-schema";
import { describe, expect, test } from "vitest";

const family = usePGliteSchemaFamily({});
function schema(
  values: readonly ["a", "c"] | readonly ["a", "b", "c"] | readonly ["a", "b"],
  fallback: "a" | "b" | "c"
) {
  return {
    entry: s
      .model({
        id: s.string().id(),
        stamp: s
          .dateTime(PG.DATETIME.TIMESTAMP(3))
          .default("2024-01-15T10:30:00Z"),
        zoned: s.dateTime(PG.DATETIME.TIMESTAMPTZ(6)).nullable(),
        clock: s.time(PG.DATETIME.TIME(3)).default("12:30:00"),
        bit: s.string(PG.STRING.BIT(3)).nullable(),
        varbit: s.string(PG.STRING.VARBIT(8)).nullable(),
        zoneclock: s.time(PG.DATETIME.TIMETZ(3)).nullable(),
        handle: s.string(PG.STRING.VARCHAR(8)).nullable(),
        tags: s.string(PG.STRING.VARCHAR(8)).array(),
        chars: s.string(PG.STRING.CHAR(8)).array(),
        currentUtc: s.dateTime().withoutTimezone().now(),
        microStamp: s
          .dateTime(PG.DATETIME.TIMESTAMP(6))
          .withoutTimezone()
          .now(),
        microZoned: s.dateTime(PG.DATETIME.TIMESTAMPTZ(6)).now(),
        today: s.date().now(),
        currentClock: s.time().now(),
        microClock: s.time(PG.DATETIME.TIME(6)).now(),
        microZoneClock: s.time(PG.DATETIME.TIMETZ(6)).now(),
        zonedClock: s.time(PG.DATETIME.TIMETZ(3)).now(),
        ancient: s.dateTime().default("0000-01-01T00:00:00.000Z"),
        ancientDate: s.date().default("0000-01-01"),
        negative: s.int().default(-1),
        fractional: s.number().default(-0.5),
        tiny: s.number().default(1e-7),
        exponent: s.number().default(1e21),
        negativeExponent: s.number().default(-1e21),
        huge: s.number().default(1e300),
        largest: s.number().default(Number.MAX_VALUE),
        status: s
          .enum([...values])
          .name("adversarial_status")
          .default(fallback),
      })
      .map("roundtrip"),
  };
}

describe("adversarial PostgreSQL round trip", () => {
  test("literal defaults backfill populated PostgreSQL rows and repeat no-op", async () => {
    const fixture = family();
    const isolatedNamespace = `${fixture.namespace}_defaults`;
    await fixture.database.exec(`CREATE SCHEMA "${isolatedNamespace}"`);
    const driver = new PGliteDriver({
      client: fixture.database,
      namespace: isolatedNamespace,
    });
    const base = s.model({ id: s.string().id() }).map("default_rows");
    const before = createClient({ schema: { entry: base }, driver });
    await syncLiveSchema(before);
    await before.entry.create({ data: { id: "one" } });
    const extended = base.extends({
      names: s
        .string()
        .array()
        .default(["a,b", 'quoted"', "slash\\", "apostrophe'"]),
      numbers: s.int().array().default([1, -2]),
      empty: s.int().array().default([]),
      flags: s.boolean().array().default([true, false]),
      payload: s.json().default({ a: 1, nested: [null, true] }),
      normalized: s
        .json()
        .schema({
          "~standard": {
            version: 1,
            vendor: "fixture",
            validate: () => ({ value: { normalized: true } }),
          },
        })
        .default({ input: true }),
      documents: s.json().default([{ a: 1 }, { quoted: "'quote\"" }]),
      huge: s.bigInt().default(9007199254740993n),
      instant: s.dateTime().default(new Date("2024-01-15T10:30:00.123Z")),
      day: s.date().default(new Date("0000-01-15T10:30:00.123Z")),
    });
    const after = createClient({ schema: { entry: extended }, driver });
    await syncLiveSchema(after);
    await expect(
      after.entry.findUnique({ where: { id: "one" } })
    ).resolves.toMatchObject({
      names: ["a,b", 'quoted"', "slash\\", "apostrophe'"],
      numbers: [1, -2],
      empty: [],
      flags: [true, false],
      payload: { a: 1, nested: [null, true] },
      normalized: { normalized: true },
      documents: [{ a: 1 }, { quoted: "'quote\"" }],
      huge: 9007199254740993n,
      instant: new Date("2024-01-15T10:30:00.123Z"),
      day: new Date("0000-01-15T00:00:00.000Z"),
    });
    await expect(syncLiveSchema(after)).resolves.toMatchObject({
      outcome: "noop",
    });
    const required = createClient({
      schema: {
        entry: extended.extends({
          generated: s.string().default(() => "value"),
        }),
      },
      driver,
    });
    await expect(
      createMigrationClient(required).push({ dryRun: true })
    ).rejects.toMatchObject({
      message: expect.stringContaining(
        "without default to populated table; add nullable, backfill, then SET NOT NULL"
      ),
    });
  });

  test("generated columns, partitions and mapped views refuse while excluded objects remain independent", async () => {
    const fixture = family();
    const database = fixture.database;
    const namespace = `${fixture.namespace}_native`;
    await database.exec(`CREATE SCHEMA "${namespace}"`);
    const driver = new PGliteDriver({ client: database, namespace });
    const quote = getMigrationDriver(driver).escapeIdentifier.bind(
      getMigrationDriver(driver)
    );
    await database.exec(
      `CREATE TABLE ${quote(namespace)}.generated_rows (id TEXT PRIMARY KEY, value INTEGER GENERATED ALWAYS AS (length(id)) STORED); INSERT INTO ${quote(namespace)}.generated_rows (id) VALUES ('keep'); CREATE TABLE ${quote(namespace)}.partition_rows (id INTEGER) PARTITION BY RANGE(id); CREATE VIEW ${quote(namespace)}.mapped_view AS SELECT 1 AS id`
    );
    const isolated = createClient({
      schema: { entry: s.model({ id: s.string().id() }).map("managed_rows") },
      driver,
    });
    await createMigrationClient(isolated, { tables: ["managed_rows"] }).push();
    await expect(
      createMigrationClient(isolated, { tables: ["managed_rows"] }).push()
    ).resolves.toMatchObject({ outcome: "noop" });
    for (const name of ["generated_rows", "partition_rows", "mapped_view"]) {
      const client = createClient({
        schema: { entry: s.model({ id: s.string().id() }).map(name) },
        driver,
      });
      await expect(
        createMigrationClient(client, { tables: [name] }).push({ dryRun: true })
      ).rejects.toMatchObject({
        code: VibORMErrorCode.MIGRATION_INVALID_STATE,
      });
    }
    expect(
      (
        await database.query<{ value: number }>(
          `SELECT value FROM ${quote(namespace)}.generated_rows`
        )
      ).rows
    ).toEqual([{ value: 4 }]);
    expect(
      (
        await database.query<{ id: number }>(
          `SELECT id FROM ${quote(namespace)}.mapped_view`
        )
      ).rows
    ).toEqual([{ id: 1 }]);
  });

  test("native precision/defaults converge and enum changes stay atomic with data", async () => {
    const { driver, database, namespace } = family();
    const migrationDriver = getMigrationDriver(driver);
    const acquire = migrationDriver.generateAcquireLock(12_345);
    if (acquire === null)
      throw new Error("PostgreSQL must supply a lock statement");
    // A transaction lock (plan D1): it ends with its transaction, so no
    // session-level unlock finds it afterwards.
    await database.exec("BEGIN");
    expect((await database.query<{ acquired: boolean }>(acquire)).rows).toEqual(
      [{ acquired: true }]
    );
    await database.exec("COMMIT");
    expect(
      (
        await database.query<{ released: boolean }>(
          "SELECT pg_advisory_unlock(12345) AS released"
        )
      ).rows
    ).toEqual([{ released: false }]);
    await database.exec("SET TIME ZONE 'Pacific/Kiritimati'");
    const initial = createClient({ schema: schema(["a", "c"], "a"), driver });
    await syncLiveSchema(initial);
    expect((await syncLiveSchema(initial)).outcome).toBe("noop");
    const defaults = await database.query<{
      date_ok: boolean;
      time_ok: boolean;
      zone_ok: boolean;
    }>(
      `INSERT INTO ${migrationDriver.escapeIdentifier(namespace)}."roundtrip" ("id", "tags", "chars") VALUES ('default-oracle', '{}', '{}') RETURNING "today"="currentUtc"::date AS date_ok, "currentClock"="currentUtc"::time(3) AS time_ok, EXTRACT(TIMEZONE FROM "zonedClock")=0 AS zone_ok, EXTRACT(MICROSECONDS FROM "microClock")::bigint % 1000=0 AS clock_ms, EXTRACT(MICROSECONDS FROM "microZoneClock")::bigint % 1000=0 AS zoneclock_ms, EXTRACT(TIMEZONE FROM "microZoneClock")=0 AS micro_zone_ok`
    );
    expect(defaults.rows).toEqual([
      {
        date_ok: true,
        time_ok: true,
        zone_ok: true,
        clock_ms: true,
        zoneclock_ms: true,
        micro_zone_ok: true,
      },
    ]);
    const generatedSix = await initial.entry.findUniqueOrThrow({
      where: { id: "default-oracle" },
    });
    for (const value of [generatedSix.microStamp, generatedSix.microZoned])
      expect(value).toBeInstanceOf(Date);
    expect(generatedSix).toMatchObject({
      exponent: 1e21,
      negativeExponent: -1e21,
      huge: 1e300,
      largest: Number.MAX_VALUE,
    });
    await expect(
      initial.entry.findUniqueOrThrow({
        where: {
          id: "default-oracle",
          microStamp: generatedSix.microStamp,
          microZoned: generatedSix.microZoned,
          microClock: generatedSix.microClock,
        },
      })
    ).resolves.toMatchObject({ id: "default-oracle" });
    expect(
      (
        await database.query<{ stamp_ms: boolean; zoned_ms: boolean }>(
          `SELECT EXTRACT(MICROSECONDS FROM "microStamp")::bigint % 1000=0 AS stamp_ms, EXTRACT(MICROSECONDS FROM "microZoned")::bigint % 1000=0 AS zoned_ms FROM ${migrationDriver.escapeIdentifier(namespace)}."roundtrip" WHERE id='default-oracle'`
        )
      ).rows
    ).toEqual([{ stamp_ms: true, zoned_ms: true }]);
    await initial.entry.create({
      data: { id: "one", tags: [], chars: [], status: "c" },
    });
    const added = createClient({
      schema: schema(["a", "b", "c"], "b"),
      driver,
    });
    await syncLiveSchema(added);
    expect((await syncLiveSchema(added)).outcome).toBe("noop");
    expect(
      (
        await database.query<{ enumlabel: string }>(
          "SELECT enumlabel FROM pg_enum e JOIN pg_type t ON t.oid=e.enumtypid JOIN pg_namespace n ON n.oid=t.typnamespace WHERE n.nspname=$1 AND t.typname=$2 ORDER BY enumsortorder",
          [namespace, "adversarial_status"]
        )
      ).rows.map((row) => row.enumlabel)
    ).toEqual(["a", "b", "c"]);
    await added.entry.create({
      data: { id: "two", tags: [], chars: [], status: "b" },
    });
    const removed = createClient({ schema: schema(["a", "b"], "b"), driver });
    const resolver = (change: ResolveChange) =>
      change.type === "enumValueRemoval"
        ? change.mapValues({ c: "b" })
        : change.type === "destructive"
          ? change.proceed()
          : change.reject();
    await syncLiveSchema(removed, { resolve: resolver });
    expect(
      (await removed.entry.findUnique({ where: { id: "one" } }))?.status
    ).toBe("b");
    expect((await syncLiveSchema(removed)).outcome).toBe("noop");
    await expect(
      createMigrationClient(removed).push({ dryRun: true })
    ).resolves.toMatchObject({ outcome: "noop" });
    const tableReference = `${migrationDriver.escapeIdentifier(namespace)}."roundtrip"`;
    await database.exec(
      `ALTER TABLE ${tableReference} RENAME CONSTRAINT roundtrip_pkey TO legacy_primary`
    );
    await expect(createMigrationClient(removed).push()).rejects.toMatchObject({
      code: VibORMErrorCode.FEATURE_NOT_SUPPORTED,
      message: expect.stringContaining("legacy_primary"),
    });
    expect(
      (
        await database.query<{ present: number }>(
          "SELECT 1 AS present FROM pg_constraint c JOIN pg_namespace n ON n.oid=c.connamespace WHERE n.nspname=$1 AND c.conname='legacy_primary'",
          [namespace]
        )
      ).rows
    ).toEqual([{ present: 1 }]);
    await database.exec(
      `ALTER TABLE ${tableReference} RENAME CONSTRAINT legacy_primary TO roundtrip_pkey`
    );
    // Native descending order is outside the declaration language. A dry-run
    // must preserve it and refuse instead of planning drop/create as plain ASC.
    const quote = migrationDriver.escapeIdentifier.bind(migrationDriver);
    await database.exec(
      `CREATE INDEX native_desc ON ${quote(namespace)}."roundtrip" ("negative" DESC)`
    );
    await expect(
      createMigrationClient(removed).push({ dryRun: true })
    ).rejects.toMatchObject({
      code: VibORMErrorCode.FEATURE_NOT_SUPPORTED,
      message: expect.stringContaining("native_desc"),
    });
    expect(
      (
        await database.query<{ definition: string }>(
          "SELECT pg_get_indexdef(i.oid) AS definition FROM pg_class i JOIN pg_namespace n ON n.oid=i.relnamespace WHERE n.nspname=$1 AND i.relname='native_desc'",
          [namespace]
        )
      ).rows[0]?.definition
    ).toContain("DESC");
  });

  test("push refuses a polymorphic stored-value change that orphans stored rows", async () => {
    const fixture = family();
    const namespace = `${fixture.namespace}_tagged`;
    await fixture.database.exec(`CREATE SCHEMA "${namespace}"`);
    const driver = new PGliteDriver({ client: fixture.database, namespace });
    const tagged = (postValue: string) => {
      const post = s
        .model({ id: s.string().id(), title: s.string() })
        .map("tagged_post");
      const note = s
        .model({
          id: s.string().id(),
          subject: s.toOne(
            { post: () => post },
            { values: { post: postValue } }
          ),
        })
        .map("tagged_note");
      return { post, note };
    };
    const before = createClient({ schema: tagged("post.v1"), driver });
    await syncLiveSchema(before);
    await before.post.create({ data: { id: "p1", title: "Post" } });
    await before.note.create({
      data: {
        id: "n1",
        subject: { connect: { type: "post", where: { id: "p1" } } },
      },
    });
    const after = createClient({ schema: tagged("post.v2"), driver });
    await expect(createMigrationClient(after).push()).rejects.toMatchObject({
      code: VibORMErrorCode.MIGRATION_DESTRUCTIVE_REJECTED,
      message: expect.stringContaining(
        'Polymorphic "tagged_note.subject" stores undeclared "post.v1"'
      ),
    });
    await expect(
      before.note.findUnique({
        where: { id: "n1" },
        include: { subject: true },
      })
    ).resolves.toMatchObject({ subject: { type: "post", data: { id: "p1" } } });
  });

  test("enabling PostgreSQL autoIncrement does not hijack colliding sequence names and handles negative IDs", async () => {
    const fixture = family();
    const namespace = `${fixture.namespace}_autoinc_seq`;
    await fixture.database.exec(`CREATE SCHEMA "${namespace}"`);
    const driver = new PGliteDriver({ client: fixture.database, namespace });

    // `order_line.id` owns `order_line_id_seq` and holds IDs 1..50;
    // `order.line_id` has the colliding conventional sequence name `order_line_id_seq`
    // and holds negative IDs (-10, -5).
    await fixture.database.exec(`
      CREATE TABLE "${namespace}"."order_line" (
        "id" SERIAL PRIMARY KEY,
        "label" text NOT NULL
      );
      INSERT INTO "${namespace}"."order_line" ("label")
        SELECT 'item-' || g FROM generate_series(1, 50) g;
      CREATE TABLE "${namespace}"."order" (
        "line_id" integer PRIMARY KEY,
        "note" text NOT NULL
      );
      INSERT INTO "${namespace}"."order" ("line_id", "note")
        VALUES (-10, 'neg1'), (-5, 'neg2');
    `);

    const orderLine = s
      .model({
        id: s.int().id().increment(),
        label: s.string(),
      })
      .map("order_line");
    const order = s
      .model({
        lineId: s.int().id().increment().map("line_id"),
        note: s.string(),
      })
      .map("order");

    const client = createClient({
      schema: { orderLine, order },
      driver,
    });
    await syncLiveSchema(client);

    // Repeating push must converge to a no-op (attidentity recognized as autoIncrement).
    await expect(syncLiveSchema(client)).resolves.toMatchObject({
      outcome: "noop",
    });

    // `order_line` must keep its original sequence counter at 51 (never reset!).
    const nextLine = await client.orderLine.create({
      data: { label: "item-51" },
    });
    expect(nextLine.id).toBe(51);

    // `order` must allocate 1 (clamped above negative IDs).
    const nextOrder = await client.order.create({
      data: { note: "pos1" },
    });
    expect(nextOrder.lineId).toBe(1);

    // Removing increment must cleanly drop the identity without error.
    const orderPlain = s
      .model({
        lineId: s.int().id().map("line_id"),
        note: s.string(),
      })
      .map("order");
    const droppedClient = createClient({
      schema: { orderLine, order: orderPlain },
      driver,
    });
    await syncLiveSchema(droppedClient);
    await expect(syncLiveSchema(droppedClient)).resolves.toMatchObject({
      outcome: "noop",
    });
  });

  test("dropping an enum-bearing table with CHECK constraints while reordering the shared enum keeps surviving checks", async () => {
    const fixture = family();
    const namespace = `${fixture.namespace}_enum_drop_chk`;
    await fixture.database.exec(`CREATE SCHEMA "${namespace}"`);
    const driver = new PGliteDriver({ client: fixture.database, namespace });

    const beforeStatus = s.enum(["open", "closed"]).name("shared_order_status");
    const activeOrdersBefore = s
      .model({ id: s.string().id(), status: beforeStatus })
      .map("active_orders");
    const oldOrdersBefore = s
      .model({ id: s.string().id(), status: beforeStatus })
      .map("old_orders");
    const beforeClient = createClient({
      schema: {
        activeOrders: activeOrdersBefore,
        oldOrders: oldOrdersBefore,
      },
      driver,
    });
    await syncLiveSchema(beforeClient);

    // Attach CHECK constraints referencing the enum on both tables.
    await fixture.database.exec(`
      ALTER TABLE "${namespace}"."old_orders"
        ADD CONSTRAINT "old_orders_status_chk" CHECK ("status" IN ('open', 'closed'));
      ALTER TABLE "${namespace}"."active_orders"
        ADD CONSTRAINT "active_orders_status_chk" CHECK ("status" IS NOT NULL);
    `);
    await beforeClient.activeOrders.create({
      data: { id: "a1", status: "open" },
    });

    // Drop `old_orders` while reordering `shared_order_status` labels.
    const afterStatus = s.enum(["closed", "open"]).name("shared_order_status");
    const activeOrdersAfter = s
      .model({ id: s.string().id(), status: afterStatus })
      .map("active_orders");
    const afterClient = createClient({
      schema: { activeOrders: activeOrdersAfter },
      driver,
    });
    await syncLiveSchema(afterClient);

    // Surviving table keeps its row and its CHECK constraint.
    expect(
      await afterClient.activeOrders.findUnique({ where: { id: "a1" } })
    ).toEqual({ id: "a1", status: "open" });
    const checks = await fixture.database.query<{ conname: string }>(
      `SELECT con.conname FROM pg_constraint con
       JOIN pg_class c ON c.oid = con.conrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = $1 AND c.relname = 'active_orders' AND con.contype = 'c'`,
      [namespace]
    );
    expect(checks.rows.map((r) => r.conname)).toEqual([
      "active_orders_status_chk",
    ]);
  });

  test("identity and serial columns match catalogDigest/proveLive and preserve grants/counters across nullable transitions", async () => {
    const fixture = family();
    const namespace = `${fixture.namespace}_identity_nullable`;
    await fixture.database.exec(`CREATE SCHEMA "${namespace}"`);
    const driver = new PGliteDriver({ client: fixture.database, namespace });
    const migrationDriver = getMigrationDriver(driver);

    // 1. Hand-written GENERATED BY DEFAULT AS IDENTITY table must match catalogDigest
    //    and cleanly drop identity + NOT NULL when changed to `.nullable()`.
    await fixture.database.exec(`
      CREATE TABLE "${namespace}"."hand_identity" (
        "id" text PRIMARY KEY,
        "seq" integer GENERATED BY DEFAULT AS IDENTITY NOT NULL
      );
      INSERT INTO "${namespace}"."hand_identity" ("id") VALUES ('h1');
    `);
    const handIntro = await introspectManaged(driver, migrationDriver);
    const handFullFp = await fingerprintLive(
      handIntro,
      migrationDriver,
      driver
    );
    const handDigestFp = await postgresCatalogDigest(
      driver,
      migrationDriver,
      CONTROL_TABLES
    );
    expect(handDigestFp).toBe(handFullFp);
    expect(await migrationDriver.catalogDigest?.(driver, CONTROL_TABLES)).toBe(
      handFullFp
    );

    const handNullableModel = s
      .model({ id: s.string().id(), seq: s.int().nullable() })
      .map("hand_identity");
    const handAfter = createClient({
      schema: { handIdentity: handNullableModel },
      driver,
    });
    await syncLiveSchema(handAfter);
    await expect(
      handAfter.handIdentity.create({ data: { id: "h2", seq: null } })
    ).resolves.toEqual({ id: "h2", seq: null });
    await expect(syncLiveSchema(handAfter)).resolves.toMatchObject({
      outcome: "noop",
    });

    // 2. Non-null column -> `.increment()` -> `.nullable().increment()` preserves
    //    both the counter (including after deleting highest row) and existing grants.
    const ticketPlain = s
      .model({ id: s.string().id(), seq: s.int() })
      .map("ticket");
    const ticketInc = s
      .model({ id: s.string().id(), seq: s.int().increment() })
      .map("ticket");
    const ticketNullableInc = s
      .model({ id: s.string().id(), seq: s.int().nullable().increment() })
      .map("ticket");
    const ticketNullablePlain = s
      .model({ id: s.string().id(), seq: s.int().nullable() })
      .map("ticket");

    // Also create a SERIAL table with a separate application role granted USAGE on its sequence.
    const serialInc = s
      .model({ id: s.string().id(), seq: s.int().increment() })
      .map("serial_ticket");
    const serialNullableInc = s
      .model({ id: s.string().id(), seq: s.int().nullable().increment() })
      .map("serial_ticket");

    const c1 = createClient({
      schema: {
        handIdentity: handNullableModel,
        ticket: ticketPlain,
        serialTicket: serialInc,
      },
      driver,
    });
    await syncLiveSchema(c1);
    await c1.ticket.create({ data: { id: "t1", seq: 10 } });

    // Grant USAGE on the original SERIAL sequence to an application role,
    // and grant ONLY table INSERT/SELECT (NO sequence grants) on `ticket`.
    const roleName = `app_role_${namespace.replace(/[^a-z0-9_]/gi, "")}`;
    await fixture.database.exec(`
      CREATE ROLE "${roleName}";
      GRANT USAGE ON SCHEMA "${namespace}" TO "${roleName}";
      GRANT INSERT, SELECT ON "${namespace}"."ticket" TO "${roleName}";
      GRANT INSERT, SELECT ON "${namespace}"."serial_ticket" TO "${roleName}";
      GRANT USAGE ON SEQUENCE "${namespace}"."serial_ticket_seq_seq" TO "${roleName}";
    `);

    // Enable `.increment()` on non-null `ticket.seq`: uses native IDENTITY so
    // the existing writer role (with NO sequence grant) can still insert omitting `seq`.
    const c2 = createClient({
      schema: {
        handIdentity: handNullableModel,
        ticket: ticketInc,
        serialTicket: serialInc,
      },
      driver,
    });
    await syncLiveSchema(c2);
    // Catalog digest matches live fingerprint right after IDENTITY addition.
    const idIntro = await introspectManaged(driver, migrationDriver);
    const idFullFp = await fingerprintLive(idIntro, migrationDriver, driver);
    expect(
      await postgresCatalogDigest(driver, migrationDriver, CONTROL_TABLES)
    ).toBe(idFullFp);

    // Existing application writer with ONLY table INSERT/SELECT (no sequence grant)
    // inserts omitting `seq` -> must succeed and allocate 11!
    await fixture.database.exec(`
      SET LOCAL ROLE "${roleName}";
      INSERT INTO "${namespace}"."ticket" ("id") VALUES ('t2');
      RESET ROLE;
    `);
    const created2 = await c2.ticket.findUnique({ where: { id: "t2" } });
    expect(created2?.seq).toBe(11);
    await c2.ticket.delete({ where: { id: "t2" } });

    // Transition BOTH `ticket.seq` (IDENTITY) and `serial_ticket.seq` (SERIAL)
    // to `.nullable().increment()`.
    const c3 = createClient({
      schema: {
        handIdentity: handNullableModel,
        ticket: ticketNullableInc,
        serialTicket: serialNullableInc,
      },
      driver,
    });
    await syncLiveSchema(c3);

    // `ticket.seq` must continue at 12 (preserved IDENTITY counter after delete) and accept null.
    const created3 = await c3.ticket.create({ data: { id: "t3" } });
    expect(created3.seq).toBe(12);
    const createdNull = await c3.ticket.create({
      data: { id: "t4", seq: null },
    });
    expect(createdNull.seq).toBeNull();

    // Separate application role must STILL be able to insert into `serial_ticket` omitting `seq`
    // because the original `serial_ticket_seq_seq` and its USAGE grant were preserved.
    await fixture.database.exec(`
      SET LOCAL ROLE "${roleName}";
      INSERT INTO "${namespace}"."serial_ticket" ("id") VALUES ('s1');
      RESET ROLE;
    `);
    expect(await c3.serialTicket.findUnique({ where: { id: "s1" } })).toEqual({
      id: "s1",
      seq: 1,
    });
    await expect(syncLiveSchema(c3)).resolves.toMatchObject({
      outcome: "noop",
    });

    // And disabling `.increment()` cleanly drops the default.
    const c4 = createClient({
      schema: {
        handIdentity: handNullableModel,
        ticket: ticketNullablePlain,
        serialTicket: serialNullableInc,
      },
      driver,
    });
    await syncLiveSchema(c4);
    await expect(syncLiveSchema(c4)).resolves.toMatchObject({
      outcome: "noop",
    });
  });

  test("delegated table ownership succeeds for non-null IDENTITY, IDENTITY->nullable, and direct nullable .increment()", async () => {
    const fixture = family();
    const namespace = `${fixture.namespace}_delegated_owner`;
    const suffix = namespace.replace(/[^a-z0-9_]/gi, "");
    const ownerRole = `schema_owner_${suffix}`;
    const migratorRole = `migrator_${suffix}`;
    const writerRole = `writer_${suffix}`;

    await fixture.database.exec(`
      CREATE ROLE "${ownerRole}";
      CREATE ROLE "${migratorRole}" INHERIT;
      CREATE ROLE "${writerRole}";
      GRANT "${ownerRole}" TO "${migratorRole}";
      CREATE SCHEMA "${namespace}" AUTHORIZATION "${ownerRole}";
      SET LOCAL ROLE "${ownerRole}";
      CREATE TABLE "${namespace}"."delegated" (
        "id" text PRIMARY KEY,
        "req_seq" integer NOT NULL,
        "opt_seq" integer
      );
      INSERT INTO "${namespace}"."delegated" ("id", "req_seq", "opt_seq") VALUES ('d1', 5, 20);
      GRANT USAGE ON SCHEMA "${namespace}" TO "${writerRole}";
      GRANT INSERT, SELECT ON "${namespace}"."delegated" TO "${writerRole}";
      RESET ROLE;
    `);

    const driver = new PGliteDriver({ client: fixture.database, namespace });

    // Execute migrations as `migratorRole` (inherits `ownerRole`, does NOT match `ownerRole`).
    await fixture.database.exec(`SET ROLE "${migratorRole}"`);
    try {
      // Step 1: Enable `.increment()` on both non-null `req_seq` (IDENTITY)
      // and nullable `opt_seq` (owner-matched sequence).
      const step1Model = s
        .model({
          id: s.string().id(),
          req_seq: s.int().increment(),
          opt_seq: s.int().nullable().increment(),
        })
        .map("delegated");
      const c1 = createClient({ schema: { delegated: step1Model }, driver });
      await syncLiveSchema(c1);

      const row2 = await c1.delegated.create({ data: { id: "d2" } });
      expect(row2).toEqual({ id: "d2", req_seq: 6, opt_seq: 21 });

      // Step 2: Transition `req_seq` (IDENTITY owned by `ownerRole`) to `.nullable().increment()`.
      await c1.delegated.delete({ where: { id: "d2" } });
      const step2Model = s
        .model({
          id: s.string().id(),
          req_seq: s.int().nullable().increment(),
          opt_seq: s.int().nullable().increment(),
        })
        .map("delegated");
      const c2 = createClient({ schema: { delegated: step2Model }, driver });
      await syncLiveSchema(c2);

      // Counter preserved at 7 (not 6), and both columns accept null.
      const row3 = await c2.delegated.create({ data: { id: "d3" } });
      expect(row3).toEqual({ id: "d3", req_seq: 7, opt_seq: 22 });
      const rowNull = await c2.delegated.create({
        data: { id: "d4", req_seq: null, opt_seq: null },
      });
      expect(rowNull).toEqual({ id: "d4", req_seq: null, opt_seq: null });
      await expect(syncLiveSchema(c2)).resolves.toMatchObject({
        outcome: "noop",
      });

      // Verify both sequences are owned by `ownerRole` (matching the table owner).
      const seqOwners = await fixture.database.query<{
        relname: string;
        owner: string;
      }>(
        `SELECT c.relname, pg_catalog.pg_get_userbyid(c.relowner) AS owner
         FROM pg_catalog.pg_class c
         JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = $1 AND c.relkind = 'S'
         ORDER BY c.relname`,
        [namespace]
      );
      expect(seqOwners.rows.length).toBe(2);
      for (const row of seqOwners.rows) {
        expect(row.owner).toBe(ownerRole);
      }
    } finally {
      await fixture.database.exec("RESET ROLE");
    }

    // Also verify writerRole can insert into a delegated table where a non-null column gained `.increment()`.
    await fixture.database.exec(`
      SET LOCAL ROLE "${ownerRole}";
      CREATE TABLE "${namespace}"."delegated_writer" (
        "id" text PRIMARY KEY,
        "seq" integer NOT NULL
      );
      GRANT INSERT, SELECT ON "${namespace}"."delegated_writer" TO "${writerRole}";
      RESET ROLE;
    `);
    await fixture.database.exec(`SET ROLE "${migratorRole}"`);
    try {
      const delegatedBoth = {
        delegated: s
          .model({
            id: s.string().id(),
            req_seq: s.int().nullable().increment(),
            opt_seq: s.int().nullable().increment(),
          })
          .map("delegated"),
        delegatedWriter: s
          .model({
            id: s.string().id(),
            seq: s.int().increment(),
          })
          .map("delegated_writer"),
      };
      await syncLiveSchema(createClient({ schema: delegatedBoth, driver }));
    } finally {
      await fixture.database.exec("RESET ROLE");
    }

    await fixture.database.exec(`
      SET LOCAL ROLE "${writerRole}";
      INSERT INTO "${namespace}"."delegated_writer" ("id") VALUES ('w1');
      RESET ROLE;
    `);
    const written = await fixture.database.query<{ id: string; seq: number }>(
      `SELECT "id", "seq" FROM "${namespace}"."delegated_writer" WHERE "id" = 'w1'`
    );
    expect(written.rows).toEqual([{ id: "w1", seq: 1 }]);
  });

  test("re-enabling .increment() on a former SERIAL column seeds the identity sequence and avoids column-name collisions", async () => {
    const fixture = family();
    const namespace = `${fixture.namespace}_reserial_and_colnames`;
    await fixture.database.exec(`CREATE SCHEMA "${namespace}"`);
    const driver = new PGliteDriver({ client: fixture.database, namespace });

    // 1. Create a populated SERIAL PK table (rows 1..10), disable `.increment()`,
    //    then re-enable `.increment()`. The leftover SERIAL sequence (deptype='a')
    //    must NOT be seeded instead of the new IDENTITY sequence (deptype='i').
    const serialModel = s
      .model({ id: s.int().id().increment(), label: s.string() })
      .map("re_serial");
    const c1 = createClient({ schema: { reSerial: serialModel }, driver });
    await syncLiveSchema(c1);
    for (let i = 1; i <= 10; i++) {
      await c1.reSerial.create({ data: { label: `r${i}` } });
    }

    const disabledModel = s
      .model({ id: s.int().id(), label: s.string() })
      .map("re_serial");
    const c2 = createClient({ schema: { reSerial: disabledModel }, driver });
    await syncLiveSchema(c2);

    // Re-enable `.increment()` on the former SERIAL column.
    const c3 = createClient({ schema: { reSerial: serialModel }, driver });
    await syncLiveSchema(c3);
    const row11 = await c3.reSerial.create({ data: { label: "r11" } });
    expect(row11.id).toBe(11);

    // Also verify IDENTITY -> `.nullable().increment()` on a column that has a
    // leftover owned SERIAL sequence (deptype='a') reads the IDENTITY counter (11),
    // not the stale SERIAL counter.
    const serialNonPk = s
      .model({ id: s.string().id(), seq: s.int().increment() })
      .map("re_serial_nullable");
    const plainNonPk = s
      .model({ id: s.string().id(), seq: s.int() })
      .map("re_serial_nullable");
    const nullableNonPk = s
      .model({ id: s.string().id(), seq: s.int().nullable().increment() })
      .map("re_serial_nullable");

    const n1 = createClient({
      schema: { reSerial: serialModel, item: serialNonPk },
      driver,
    });
    await syncLiveSchema(n1);
    await n1.item.create({ data: { id: "a" } }); // SERIAL allocates 1
    const n2 = createClient({
      schema: { reSerial: serialModel, item: plainNonPk },
      driver,
    });
    await syncLiveSchema(n2);
    await n2.item.create({ data: { id: "b", seq: 10 } }); // manual 10 while SERIAL sits at 1
    const n3 = createClient({
      schema: { reSerial: serialModel, item: serialNonPk },
      driver,
    });
    await syncLiveSchema(n3);
    const cItem = await n3.item.create({ data: { id: "c" } }); // IDENTITY allocates 11
    expect(cItem.seq).toBe(11);
    await n3.item.delete({ where: { id: "c" } }); // IDENTITY last_value=11 > MAX=10, SERIAL still 1

    const n4 = createClient({
      schema: { reSerial: serialModel, item: nullableNonPk },
      driver,
    });
    await syncLiveSchema(n4);
    const dItem = await n4.item.create({ data: { id: "d" } });
    expect(dItem.seq).toBe(12);

    // 2. Column names matching PL/pgSQL variable names (`next_val`, `max_val`,
    //    `_viborm_next_val`) must never trigger ambiguous column/variable errors.
    const colBefore = s
      .model({
        id: s.string().id(),
        next_val: s.int().nullable(),
        max_val: s.int(),
        _viborm_next_val: s.int().nullable(),
      })
      .map("tricky_cols");
    const colMid = s
      .model({
        id: s.string().id(),
        next_val: s.int().nullable().increment(),
        max_val: s.int().increment(),
        _viborm_next_val: s.int().nullable().increment(),
      })
      .map("tricky_cols");
    const colAfter = s
      .model({
        id: s.string().id(),
        next_val: s.int().nullable().increment(),
        max_val: s.int().nullable().increment(),
        _viborm_next_val: s.int().nullable().increment(),
      })
      .map("tricky_cols");

    const t1 = createClient({
      schema: { reSerial: serialModel, item: nullableNonPk, tricky: colBefore },
      driver,
    });
    await syncLiveSchema(t1);
    await t1.tricky.create({
      data: { id: "k1", next_val: 7, max_val: 30, _viborm_next_val: 40 },
    });

    const t2 = createClient({
      schema: { reSerial: serialModel, item: nullableNonPk, tricky: colMid },
      driver,
    });
    await syncLiveSchema(t2);
    const k2 = await t2.tricky.create({ data: { id: "k2" } });
    expect(k2).toEqual({
      id: "k2",
      next_val: 8,
      max_val: 31,
      _viborm_next_val: 41,
    });
    await t2.tricky.delete({ where: { id: "k2" } });

    const t3 = createClient({
      schema: { reSerial: serialModel, item: nullableNonPk, tricky: colAfter },
      driver,
    });
    await syncLiveSchema(t3);
    const k3 = await t3.tricky.create({ data: { id: "k3" } });
    expect(k3).toEqual({
      id: "k3",
      next_val: 9,
      max_val: 32,
      _viborm_next_val: 42,
    });
  });
});
