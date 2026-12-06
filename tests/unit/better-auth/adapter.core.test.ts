import { MySQLAdapter } from "@adapters/databases/mysql/mysql-adapter";
import { PostgresAdapter } from "@adapters/databases/postgres/postgres-adapter";
import { SQLiteAdapter } from "@adapters/databases/sqlite/sqlite-adapter";
import { namedStatements } from "@drivers/shared/named-statements";
import type { Dialect, QueryExecutionContext } from "@drivers/types";
import { ClientInitializationError } from "@errors";
import { renderVibormSchema, vibormAdapter } from "@src/better-auth";
import { createClient, s } from "@src/index";
import { SqlOnlyDriver } from "@tests/fixtures/drivers/sql-only";
import type { BetterAuthOptions } from "better-auth";
import { getAuthTables } from "better-auth/db";
import { afterEach, describe, expect, test, vi } from "vitest";

interface SentStatement {
  readonly sql: string;
  readonly params: readonly unknown[];
  readonly named: boolean | undefined;
}

const COUNT_ALIAS = /COUNT\([^)]*\)\s+AS\s+["`]?([^"`\s]+)/i;

class RecordingDriver extends SqlOnlyDriver {
  readonly sent: SentStatement[] = [];
  override readonly supportsTransactions: boolean;
  rowsToReturn: Record<string, unknown>[] = [];
  rowCountToReturn = 1;

  constructor(
    dialect: Dialect = "postgresql",
    options?: { supportsTransactions?: boolean }
  ) {
    const adapter =
      dialect === "mysql"
        ? new MySQLAdapter()
        : dialect === "sqlite"
          ? new SQLiteAdapter()
          : new PostgresAdapter();
    super(adapter, dialect);
    this.supportsTransactions = options?.supportsTransactions ?? true;
  }

  protected override async execute<T>(
    _client?: null,
    sql = "",
    params: unknown[] = [],
    context?: QueryExecutionContext
  ): Promise<{ rows: T[]; rowCount: number }> {
    this.sent.push({ sql, params, named: context?.named });
    if (sql.includes("COUNT(")) {
      const alias = COUNT_ALIAS.exec(sql)?.[1] ?? "count";
      return { rows: [{ [alias]: 1 } as T], rowCount: 1 };
    }
    return {
      rows: this.rowsToReturn as T[],
      rowCount: this.rowCountToReturn,
    };
  }
}

const clients: { $disconnect(): Promise<void> }[] = [];
afterEach(async () => {
  for (const client of clients.splice(0)) await client.$disconnect();
});

const user = s.model({
  id: s.string().id(),
  name: s.string(),
  email: s.string().unique(),
  emailVerified: s.boolean().default(false),
  image: s.string().nullable(),
  role: s.enum(["admin", "member"]).default("member"),
  createdAt: s.dateTime(),
  updatedAt: s.dateTime(),
  sessions: s.toMany(() => session),
  accounts: s.toMany(() => account),
  profile: s.toOne(() => profile),
});

const session = s.model({
  id: s.string().id(),
  expiresAt: s.dateTime(),
  token: s.string().unique(),
  createdAt: s.dateTime(),
  updatedAt: s.dateTime(),
  ipAddress: s.string().nullable(),
  userAgent: s.string().nullable(),
  userId: s.string(),
  user: s
    .toOne(() => user)
    .fields("userId")
    .references("id")
    .onDelete("cascade"),
});

const account = s.model({
  id: s.string().id(),
  accountId: s.string(),
  providerId: s.string(),
  userId: s.string(),
  accessToken: s.string().nullable(),
  refreshToken: s.string().nullable(),
  idToken: s.string().nullable(),
  accessTokenExpiresAt: s.dateTime().nullable(),
  refreshTokenExpiresAt: s.dateTime().nullable(),
  scope: s.string().nullable(),
  password: s.string().nullable(),
  createdAt: s.dateTime(),
  updatedAt: s.dateTime(),
  user: s
    .toOne(() => user)
    .fields("userId")
    .references("id")
    .onDelete("cascade"),
});

const verification = s.model({
  id: s.string().id(),
  identifier: s.string(),
  value: s.string(),
  expiresAt: s.dateTime(),
  createdAt: s.dateTime().nullable(),
  updatedAt: s.dateTime().nullable(),
});

const profile = s.model({
  id: s.string().id(),
  bio: s.string().nullable(),
  meta: s.json().nullable(),
  requiredMeta: s.json(),
  userId: s.string().unique(),
  user: s
    .toOne(() => user)
    .fields("userId")
    .references("id")
    .onDelete("cascade"),
});

const baseSchema = { user, session, account, verification, profile };

const baseOptions: BetterAuthOptions = {
  user: {
    additionalFields: {
      role: {
        type: ["admin", "member"],
        required: true,
        defaultValue: "member",
      },
    },
  },
  plugins: [
    {
      id: "profile-plugin",
      schema: {
        profile: {
          fields: {
            bio: { type: "string", required: false },
            meta: { type: "json", required: false },
            requiredMeta: { type: "json", required: true },
            userId: {
              type: "string",
              unique: true,
              references: { model: "user", field: "id" },
            },
          },
        },
      },
    },
  ],
};

function setup(
  dialect: Dialect = "postgresql",
  driverOptions?: { supportsTransactions?: boolean }
) {
  const driver = new RecordingDriver(dialect, driverOptions);
  const client = createClient({ schema: baseSchema, driver });
  clients.push(client);
  return { client, driver };
}

describe("vibormAdapter core behavior", () => {
  test("refuses missing model before sending SQL", async () => {
    const driver = new RecordingDriver();
    const client = createClient({
      schema: { widget: s.model({ id: s.string().id() }) },
      driver,
    });
    clients.push(client);
    const adapter = vibormAdapter(client)({});
    await expect(
      adapter.findOne({ model: "user", where: [{ field: "id", value: "u1" }] })
    ).rejects.toThrow("vibormAdapter: the VibORM client has no model 'user'");
    expect(driver.sent).toEqual([]);
  });

  test("refuses negative limit on findMany", async () => {
    const { client, driver } = setup();
    const adapter = vibormAdapter(client)(baseOptions);
    await expect(
      adapter.findMany({ model: "user", limit: -1 })
    ).rejects.toThrow("vibormAdapter: a limit of -1 rows is negative");
    expect(driver.sent).toEqual([]);
  });

  test("auto-detects driver transaction support and honors explicit override", async () => {
    const { client: txClient } = setup("postgresql", {
      supportsTransactions: true,
    });
    const txAdapter = vibormAdapter(txClient)(baseOptions);
    expect(typeof txAdapter.options?.adapterConfig.transaction).toBe(
      "function"
    );

    const { client: nonTxClient } = setup("sqlite", {
      supportsTransactions: false,
    });
    const nonTxAdapter = vibormAdapter(nonTxClient)(baseOptions);
    expect(nonTxAdapter.options?.adapterConfig.transaction).toBe(false);

    const disabledAdapter = vibormAdapter(txClient, { transaction: false })(
      baseOptions
    );
    expect(disabledAdapter.options?.adapterConfig.transaction).toBe(false);
  });

  test("executes callback transactions through client.$transaction", async () => {
    const { client, driver } = setup("postgresql");
    driver.rowsToReturn = [
      {
        id: "u1",
        name: "Ada",
        email: "ada@example.com",
        emailVerified: false,
        image: null,
        role: "member",
        createdAt: new Date("2026-01-01T00:00:00.000Z"),
        updatedAt: new Date("2026-01-01T00:00:00.000Z"),
      },
    ];
    const adapter = vibormAdapter(client)(baseOptions);
    const created = await adapter.transaction(async (tx) => {
      return tx.findOne({
        model: "user",
        where: [{ field: "id", value: "u1" }],
      });
    });
    expect(created).toMatchObject({ id: "u1", email: "ada@example.com" });
  });

  test("unique update, consumeOne, and incrementOne emit a single statement without LIMIT subquery; non-unique adds LIMIT 1", async () => {
    const { client, driver } = setup("postgresql");
    driver.rowsToReturn = [
      {
        id: "v1",
        identifier: "reset:ada",
        value: "tok",
        expiresAt: new Date("2026-01-02T00:00:00.000Z"),
        createdAt: null,
        updatedAt: null,
      },
    ];
    const adapter = vibormAdapter(client)(baseOptions);

    // Unique consumeOne (by id): direct DELETE ... WHERE id = $1 RETURNING ...
    await adapter.consumeOne({
      model: "verification",
      where: [{ field: "id", value: "v1" }],
    });
    expect(driver.sent[0]!.sql).toContain(
      'DELETE FROM "public"."verification"'
    );
    expect(driver.sent[0]!.sql).not.toContain("LIMIT");

    // Non-unique consumeOne (by identifier): single atomic statement with LIMIT 1
    driver.sent.length = 0;
    await adapter.consumeOne({
      model: "verification",
      where: [{ field: "identifier", value: "reset:ada" }],
    });
    expect(driver.sent).toHaveLength(1);
    expect(driver.sent[0]!.sql).toContain(
      'DELETE FROM "public"."verification"'
    );
    expect(driver.sent[0]!.sql).toContain("LIMIT");

    // Unique update (by unique email): no LIMIT subquery
    driver.sent.length = 0;
    driver.rowsToReturn = [
      {
        id: "u1",
        name: "Ada",
        email: "ada@example.com",
        emailVerified: true,
        image: null,
        role: "member",
        createdAt: new Date("2026-01-01T00:00:00.000Z"),
        updatedAt: new Date("2026-01-01T00:00:00.000Z"),
      },
    ];
    await adapter.update({
      model: "user",
      where: [{ field: "email", value: "ada@example.com" }],
      update: { name: "Ada L." },
    });
    expect(driver.sent).toHaveLength(1);
    expect(driver.sent[0]!.sql).toContain('UPDATE "public"."user"');
    expect(driver.sent[0]!.sql).not.toContain("LIMIT");

    // Non-unique update (by name, or case-insensitive email): bounded to 1 row
    driver.sent.length = 0;
    await adapter.update({
      model: "user",
      where: [
        { field: "email", value: "ADA@EXAMPLE.COM", mode: "insensitive" },
      ],
      update: { name: "Ada L." },
    });
    expect(driver.sent).toHaveLength(1);
    expect(driver.sent[0]!.sql).toContain("LIMIT");
  });

  test("handles JSON null sentinels (DbNull, JsonNull) and literal one-key { set } envelopes", async () => {
    const { client, driver } = setup("postgresql");
    const adapter = vibormAdapter(client)(baseOptions);
    driver.rowsToReturn = [
      {
        id: "p1",
        bio: null,
        meta: null,
        requiredMeta: null,
        userId: "u1",
      },
    ];

    // Nullable JSON null -> DbNull (SQL NULL), required JSON null -> JsonNull
    await adapter.create({
      model: "profile",
      data: {
        bio: null,
        meta: null,
        requiredMeta: null,
        userId: "u1",
      },
    });
    expect(driver.sent).toHaveLength(1);

    // Literal `{ set: "raw" }` JSON document is wrapped so VibORM stores `{ set: "raw" }`
    driver.sent.length = 0;
    await adapter.update({
      model: "profile",
      where: [{ field: "id", value: "p1" }],
      update: { meta: { set: "literal-payload" } },
    });
    expect(driver.sent).toHaveLength(1);
    expect(driver.sent[0]!.params).toContainEqual(
      expect.objectContaining({
        json: JSON.stringify({ set: "literal-payload" }),
      })
    );

    // Filtering JSON column against null uses IS NULL / IS NOT NULL
    driver.sent.length = 0;
    await adapter.count({
      model: "profile",
      where: [{ field: "meta", value: null }],
    });
    expect(driver.sent[0]!.sql).toContain("IS NULL");

    // Filtering a required (non-nullable) JSON column against null matches JsonNull
    // so reads/updates/deletes align with what writes store (never folding ne: null to TRUE).
    driver.sent.length = 0;
    await adapter.count({
      model: "profile",
      where: [{ field: "requiredMeta", value: null }],
    });
    expect(driver.sent[0]!.sql).not.toContain("FALSE");
    expect(driver.sent[0]!.params).toContainEqual(
      expect.objectContaining({ json: "null" })
    );
  });

  test("omits mode: insensitive on enum columns while preserving it on plain text columns", async () => {
    const { client, driver } = setup("postgresql");
    const adapter = vibormAdapter(client)(baseOptions);
    driver.rowsToReturn = [];

    await adapter.findMany({
      model: "user",
      where: [
        { field: "role", value: "admin", mode: "insensitive" },
        { field: "email", value: "ADA@EXAMPLE.COM", mode: "insensitive" },
      ],
    });
    expect(driver.sent).toHaveLength(1);
    // Email uses lower(), enum role does not throw ValidationError.
    expect(driver.sent[0]!.sql.toLowerCase()).toContain("lower(");
  });

  test("resolves joins from client.$schema for custom relation names, 1-to-1, 1-to-many limits, and skips undeclared joins cleanly", async () => {
    // Hand-authored schema with custom relation names (`owner` instead of `user`, `mySessions` instead of `sessions`)
    const customUser = s.model({
      id: s.string().id(),
      name: s.string(),
      email: s.string().unique(),
      emailVerified: s.boolean().default(false),
      image: s.string().nullable(),
      createdAt: s.dateTime(),
      updatedAt: s.dateTime(),
      mySessions: s.toMany(() => customSession),
      // Note: deliberately NO relation to `account` declared -> must fall back cleanly!
    });
    const customSession = s.model({
      id: s.string().id(),
      expiresAt: s.dateTime(),
      token: s.string().unique(),
      createdAt: s.dateTime(),
      updatedAt: s.dateTime(),
      ipAddress: s.string().nullable(),
      userAgent: s.string().nullable(),
      userId: s.string(),
      owner: s
        .toOne(() => customUser)
        .fields("userId")
        .references("id")
        .onDelete("cascade"),
    });
    const customAccount = s.model({
      id: s.string().id(),
      accountId: s.string(),
      providerId: s.string(),
      userId: s.string(),
      accessToken: s.string().nullable(),
      refreshToken: s.string().nullable(),
      idToken: s.string().nullable(),
      accessTokenExpiresAt: s.dateTime().nullable(),
      refreshTokenExpiresAt: s.dateTime().nullable(),
      scope: s.string().nullable(),
      password: s.string().nullable(),
      createdAt: s.dateTime(),
      updatedAt: s.dateTime(),
    });

    const driver = new RecordingDriver("postgresql");
    const client = createClient({
      schema: {
        user: customUser,
        session: customSession,
        account: customAccount,
      },
      driver,
    });
    clients.push(client);
    const joinOptions: BetterAuthOptions = {
      advanced: { database: { joins: true } },
    };
    const adapter = vibormAdapter(client)(joinOptions);

    // 1. plain unique findOne uses findUnique (no ORDER BY, no LIMIT, single param)
    driver.rowsToReturn = [];
    await adapter.findOne({
      model: "session",
      where: [{ field: "token", value: "tok" }],
    });
    expect(driver.sent).toHaveLength(1);
    expect(driver.sent[0]!.sql).not.toContain("ORDER BY");
    expect(driver.sent[0]!.sql).not.toContain("LIMIT");
    expect(driver.sent[0]!.params).toEqual(["tok"]);

    // 1a. session -> user join resolves custom relation `owner` in ONE query
    //     using findUnique (no ORDER BY) + cached include projection!
    driver.sent.length = 0;
    await adapter.findOne({
      model: "session",
      where: [{ field: "token", value: "tok" }],
      join: { user: true },
    });
    expect(driver.sent).toHaveLength(1);
    expect(driver.sent[0]!.sql).toContain('"public"."user"');
    expect(driver.sent[0]!.sql).not.toContain("ORDER BY");

    // 1b. findOne with explicit select + join uses select with relation node
    driver.sent.length = 0;
    await adapter.findOne({
      model: "session",
      where: [{ field: "token", value: "tok" }],
      select: ["id", "userId"],
      join: { user: true },
    });
    expect(driver.sent).toHaveLength(1);
    expect(driver.sent[0]!.sql).toContain('"public"."user"');
    expect(driver.sent[0]!.sql).not.toContain("ORDER BY");

    // 1c. findOne on non-unique field falls back to findFirst (with ORDER BY / LIMIT)
    driver.sent.length = 0;
    await adapter.findOne({
      model: "session",
      where: [{ field: "userId", value: "u1" }],
      select: ["id", "userId"],
      join: { user: true },
    });
    expect(driver.sent).toHaveLength(1);
    expect(driver.sent[0]!.sql).toContain("LIMIT");
    expect(driver.sent[0]!.sql).toContain('"public"."user"');

    // 1d. non-unique findOne with join and no explicit select uses include on findFirst
    driver.sent.length = 0;
    await adapter.findOne({
      model: "session",
      where: [{ field: "userId", value: "u1" }],
      join: { user: true },
    });
    expect(driver.sent).toHaveLength(1);
    expect(driver.sent[0]!.sql).toContain("LIMIT");
    expect(driver.sent[0]!.sql).toContain('"public"."user"');

    // 2. user -> session join resolves custom inverse `mySessions` with limit
    driver.sent.length = 0;
    await adapter.findOne({
      model: "user",
      where: [{ field: "id", value: "u1" }],
      join: { session: { limit: 5 } },
    });
    expect(driver.sent).toHaveLength(1);
    expect(driver.sent[0]!.sql).toContain('"public"."session"');
    expect(driver.sent[0]!.params).toContain(5);

    // 3. user -> account has NO declared relation -> skips nested select without error
    driver.sent.length = 0;
    await adapter.findOne({
      model: "user",
      where: [{ field: "id", value: "u1" }],
      join: { account: true },
    });
    expect(driver.sent).toHaveLength(1);
    expect(driver.sent[0]!.sql).not.toContain('"public"."account"');

    // 3b. undeclared join with explicit select preserves select without relation
    driver.sent.length = 0;
    await adapter.findOne({
      model: "user",
      where: [{ field: "id", value: "u1" }],
      select: ["id"],
      join: { account: true },
    });
    expect(driver.sent).toHaveLength(1);
    expect(driver.sent[0]!.sql).not.toContain('"public"."account"');

    // 3c. findMany with join and non-identity rename maps joined rows
    driver.sent.length = 0;
    const now = new Date("2026-01-01T00:00:00.000Z");
    driver.rowsToReturn = [
      {
        id: "s1",
        expiresAt: now,
        token: "t1",
        createdAt: now,
        updatedAt: now,
        ipAddress: null,
        userAgent: null,
        userId: "u1",
        owner: [
          "u1",
          "Ada",
          "ada@example.com",
          true,
          null,
          now.toISOString(),
          now.toISOString(),
        ],
      },
    ];
    const joinedMany = await adapter.findMany<{
      token: string;
      user: { email: string };
    }>({
      model: "session",
      where: [{ field: "userId", value: "u1" }],
      join: { user: true },
    });
    expect(joinedMany).toHaveLength(1);
    expect(joinedMany[0]!.user.email).toBe("ada@example.com");
  });

  test("resolves named multi-FK joins and unique-index columns accurately", async () => {
    const member = s
      .model({
        id: s.string().id(),
        email: s.string(),
        sentInvites: s.toMany(() => invite).name("invite_sender"),
        receivedInvites: s.toMany(() => invite).name("invite_receiver"),
      })
      .index(["email"], { unique: true });

    const invite = s.model({
      id: s.string().id(),
      senderId: s.string(),
      receiverId: s.string(),
      sender: s
        .toOne(() => member)
        .fields("senderId")
        .references("id")
        .name("invite_sender"),
      receiver: s
        .toOne(() => member)
        .fields("receiverId")
        .references("id")
        .name("invite_receiver"),
    });

    const driver = new RecordingDriver("postgresql");
    const client = createClient({ schema: { member, invite }, driver });
    clients.push(client);
    const pluginOptions: BetterAuthOptions = {
      advanced: { database: { joins: true } },
      plugins: [
        {
          id: "inv",
          schema: {
            member: { fields: { email: { type: "string", unique: true } } },
            invite: {
              fields: {
                senderId: {
                  type: "string",
                  references: { model: "member", field: "id" },
                },
              },
            },
          },
        },
      ],
    };
    const adapter = vibormAdapter(client)(pluginOptions);
    driver.rowsToReturn = [];
    // Single-column unique index counts as unique -> no LIMIT subquery on update
    await adapter.update({
      model: "member",
      where: [{ field: "email", value: "a@b.c" }],
      update: { email: "b@b.c" },
    });
    expect(driver.sent[0]!.sql).not.toContain("LIMIT");

    // Named inverse relation matches by exact `.name(...)`
    driver.sent.length = 0;
    await adapter.findOne({
      model: "member",
      where: [{ field: "id", value: "m1" }],
      join: { invite: true },
    });
    expect(driver.sent).toHaveLength(1);
    expect(driver.sent[0]!.sql).toContain('"public"."invite"');
  });

  test("generates MySQL and SQLite SQL cleanly", async () => {
    for (const dialect of ["mysql", "sqlite"] as const) {
      const { client, driver } = setup(dialect);
      const adapter = vibormAdapter(client)(baseOptions);
      driver.rowsToReturn = [];
      await adapter.findOne({
        model: "session",
        where: [{ field: "token", value: "t1" }],
      });
      await adapter.findMany({
        model: "user",
        where: [{ field: "email", value: "a@b.com", mode: "insensitive" }],
        sortBy: { field: "createdAt", direction: "desc" },
        limit: 10,
        offset: 2,
      });
      await adapter.delete({
        model: "session",
        where: [{ field: "token", value: "t1" }],
      });
      await adapter.deleteMany({
        model: "verification",
        where: [{ field: "expiresAt", operator: "lt", value: new Date() }],
      });
      await adapter.updateMany({
        model: "user",
        where: [{ field: "emailVerified", value: false }],
        update: { emailVerified: true },
      });
      expect(driver.sent.length).toBeGreaterThanOrEqual(5);
    }
  });

  test("createSchema respects file override, config.schema defaults, usePlural, and generateId: serial", async () => {
    const { client } = setup();
    const options: BetterAuthOptions = {
      emailAndPassword: { enabled: true },
      advanced: { database: { generateId: "serial" } },
    };
    const adapter = vibormAdapter(client, {
      usePlural: true,
      schema: {
        path: "./src/db/auth.ts",
        exportName: "myAuthSchema",
        inverses: [
          { model: "user", key: "posts", target: "post", from: "./post" },
        ],
      },
    })(options);

    const created = await adapter.createSchema!(options);
    expect(created).toEqual({
      code: renderVibormSchema(getAuthTables(options), {
        path: "./src/db/auth.ts",
        exportName: "myAuthSchema",
        usePlural: true,
        numericIds: true,
        inverses: [
          { model: "user", key: "posts", target: "post", from: "./post" },
        ],
      }),
      path: "./src/db/auth.ts",
      overwrite: true,
    });
    expect((await adapter.createSchema!(options, "override.ts")).path).toBe(
      "override.ts"
    );

    const defaultPathAdapter = vibormAdapter(client)({});
    expect((await defaultPathAdapter.createSchema!({})).path).toBe(
      "./auth-schema.ts"
    );
  });
});

describe("vibormAdapter namedStatements option", () => {
  test("omits `named` when unconfigured and passes `false` for every call when disabled", async () => {
    const { client, driver } = setup();
    const defaultAdapter = vibormAdapter(client)(baseOptions);
    await defaultAdapter.findOne({
      model: "session",
      where: [{ field: "token", value: "tok" }],
    });
    expect(driver.sent[0]!.named).toBeUndefined();

    driver.sent.length = 0;
    const disabledAdapter = vibormAdapter(client, { namedStatements: false })(
      baseOptions
    );
    await disabledAdapter.findOne({
      model: "session",
      where: [{ field: "token", value: "tok" }],
    });
    await disabledAdapter.count({ model: "user" });
    expect(driver.sent.map((s) => s.named)).toEqual([false, false]);
  });

  test("marks bounded hot-path queries named: true and dynamic/unbounded shapes named: false", async () => {
    const { client, driver } = setup();
    const options: BetterAuthOptions = {
      ...baseOptions,
      advanced: { database: { joins: true } },
    };
    const adapter = vibormAdapter(client, { namedStatements: true })(options);
    driver.rowsToReturn = [];

    // Hot paths -> named: true
    await adapter.findOne({
      model: "session",
      where: [{ field: "token", value: "tok" }],
      join: { user: true },
    });
    await adapter.findOne({
      model: "user",
      where: [{ field: "email", value: "ada@example.com" }],
    });
    await adapter.findMany({
      model: "account",
      where: [
        { field: "providerId", value: "google" },
        { field: "accountId", value: "123" },
      ],
      limit: 2,
    });
    await adapter.consumeOne({
      model: "verification",
      where: [{ field: "id", value: "v1" }],
    });
    await adapter.delete({
      model: "session",
      where: [{ field: "token", value: "tok" }],
    });
    expect(driver.sent.map((s) => s.named)).toEqual([
      true,
      true,
      true,
      true,
      true,
    ]);

    // Unbounded / non-hot-path shapes -> named: false
    driver.sent.length = 0;
    // 1. Dynamic IN list (variable arity)
    await adapter.findMany({
      model: "session",
      where: [{ field: "token", operator: "in", value: ["a", "b", "c"] }],
    });
    // 2. Dynamic NOT IN list
    await adapter.findMany({
      model: "session",
      where: [{ field: "token", operator: "not_in", value: ["a", "b"] }],
    });
    // 3. OR connector
    await adapter.findOne({
      model: "user",
      where: [
        { field: "id", value: "u1" },
        { field: "email", value: "a@b.c", connector: "OR" },
      ],
    });
    // 4. More than 4 conditions
    await adapter.findMany({
      model: "account",
      where: [
        { field: "userId", value: "u1" },
        { field: "providerId", value: "p" },
        { field: "accountId", value: "a" },
        { field: "scope", value: "s" },
        { field: "idToken", value: "t" },
      ],
    });
    // 5. Custom select subset
    await adapter.findOne({
      model: "user",
      where: [{ field: "id", value: "u1" }],
      select: ["id", "email"],
    });
    // 6. Paginated findMany with offset
    await adapter.findMany({
      model: "user",
      where: [{ field: "emailVerified", value: true }],
      limit: 10,
      offset: 20,
    });
    // 7. findMany with join
    await adapter.findMany({
      model: "session",
      where: [{ field: "userId", value: "u1" }],
      join: { user: true },
    });
    // 8. Empty where on findMany (full table scan)
    await adapter.findMany({ model: "user", limit: 50 });
    // 9. Undefined value in where
    await adapter.findOne({
      model: "user",
      where: [{ field: "email", value: undefined as never }],
    });
    // 10. Non-default operations (create, update, updateMany, deleteMany, count)
    await adapter.count({ model: "user" });
    await adapter.update({
      model: "user",
      where: [{ field: "id", value: "u1" }],
      update: { name: "Ada" },
    });
    await adapter.updateMany({
      model: "user",
      where: [{ field: "emailVerified", value: false }],
      update: { emailVerified: true },
    });
    await adapter.deleteMany({
      model: "verification",
      where: [{ field: "expiresAt", operator: "lt", value: new Date() }],
    });
    expect(driver.sent.every((s) => s.named === false)).toBe(true);
  });

  test("supports scoped { models, operations } and bounds update column counts", async () => {
    const { client, driver } = setup();
    const adapter = vibormAdapter(client, {
      namedStatements: {
        models: ["session"],
        operations: ["create", "findOne", "update", "count", "incrementOne"],
      },
    })(baseOptions);
    driver.rowsToReturn = [
      {
        id: "s1",
        expiresAt: new Date("2026-01-02T00:00:00.000Z"),
        token: "tok",
        createdAt: new Date("2026-01-01T00:00:00.000Z"),
        updatedAt: new Date("2026-01-01T00:00:00.000Z"),
        ipAddress: null,
        userAgent: null,
        userId: "u1",
      },
    ];

    // Included model + operation -> named: true
    await adapter.findOne({
      model: "session",
      where: [{ field: "token", value: "tok" }],
    });
    await adapter.create({
      model: "session",
      data: {
        expiresAt: new Date("2026-01-02T00:00:00.000Z"),
        token: "tok",
        createdAt: new Date("2026-01-01T00:00:00.000Z"),
        updatedAt: new Date("2026-01-01T00:00:00.000Z"),
        userId: "u1",
      },
    });
    await adapter.count({ model: "session" });
    await adapter.update({
      model: "session",
      where: [{ field: "token", value: "tok" }],
      update: { expiresAt: new Date("2026-01-03T00:00:00.000Z") },
    });
    expect(driver.sent.map((s) => s.named)).toEqual([true, true, true, true]);

    // Excluded model -> named: false
    driver.sent.length = 0;
    driver.rowsToReturn = [];
    await adapter.findOne({
      model: "user",
      where: [{ field: "id", value: "u1" }],
    });
    // Wide update (> 4 columns) -> named: false
    await adapter.update({
      model: "session",
      where: [{ field: "token", value: "tok" }],
      update: {
        expiresAt: new Date("2026-01-03T00:00:00.000Z"),
        updatedAt: new Date("2026-01-03T00:00:00.000Z"),
        ipAddress: "127.0.0.1",
        userAgent: "ua",
        userId: "u1",
      },
    });
    expect(driver.sent.map((s) => s.named)).toEqual([false, false]);
  });

  test("protects NamedStatements cache under both 'explicit' and automatic modes from dynamic IN-list poisoning", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const { client, driver } = setup();
      const adapter = vibormAdapter(client, { namedStatements: true })({
        ...baseOptions,
        advanced: { database: { joins: true } },
      });
      driver.rowsToReturn = [];

      // Simulate 120 varying-arity IN queries (exceeding NAMED_STATEMENTS_MAX = 100)
      // interleaved with hot session validation reads.
      for (let arity = 1; arity <= 120; arity++) {
        const tokens = Array.from({ length: arity }, (_, i) => `t${i}`);
        await adapter.findMany({
          model: "session",
          where: [{ field: "token", operator: "in", value: tokens }],
        });
      }
      await adapter.findOne({
        model: "session",
        where: [{ field: "token", value: "hot-token" }],
        join: { user: true },
      });

      const explicitRegistry = namedStatements("pg", "explicit")!;
      const autoRegistry = namedStatements("pg", true)!;

      const explicitNames = new Set<string>();
      const autoNames = new Set<string>();
      for (const stmt of driver.sent) {
        const eName = explicitRegistry.name(stmt.sql, stmt.named);
        if (eName) explicitNames.add(eName);
        const aName = autoRegistry.name(stmt.sql, stmt.named);
        if (aName) autoNames.add(aName);
      }

      // Only the 1 hot-path session lookup got named — none of the 120 IN lists!
      expect(explicitNames.size).toBe(1);
      expect(autoNames.size).toBe(1);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  test("refuses invalid namedStatements configuration at initialization", () => {
    const { client } = setup();
    for (const invalid of [
      "explicit",
      123,
      null,
      [],
      { models: "session" },
      { models: [""] },
      { operations: "findOne" },
      { operations: ["findUnique"] },
    ]) {
      expect(() =>
        vibormAdapter(client, { namedStatements: invalid as never })
      ).toThrow(ClientInitializationError);
    }
  });

  test("covers incrementOne (unique and non-unique), joined row renaming, normal JSON writes, compact UUID ids, and models-only namedStatements", async () => {
    // 1. incrementOne on unique vs non-unique where + null return + models-only config
    const counter = s
      .model({
        id: s.string().id().uuid(),
        tag: s.string(),
        remaining: s.int(),
        requestCount: s.int().default(0),
        meta: s.json().nullable(),
        holder: s.toOne({ user: () => user }).optional(),
      })
      .index(["tag"]);
    const driver = new RecordingDriver("postgresql");
    const client = createClient({
      schema: { ...baseSchema, counter },
      driver,
    });
    clients.push(client);
    const opts: BetterAuthOptions = {
      ...baseOptions,
      advanced: { database: { joins: true } },
      plugins: [
        ...(baseOptions.plugins ?? []),
        {
          id: "counter-plugin",
          schema: {
            counter: {
              fields: {
                tag: { type: "string", required: true },
                remaining: { type: "number", required: true },
                requestCount: {
                  type: "number",
                  required: true,
                  defaultValue: 0,
                },
                meta: { type: "json", required: false },
              },
            },
          },
        },
      ],
    };
    const adapter = vibormAdapter(client, {
      namedStatements: { models: ["counter", "session"] },
    })(opts);

    // Unique incrementOne returns updated row
    driver.rowsToReturn = [
      {
        id: "550e8400-e29b-41d4-a716-446655440000",
        tag: "a",
        remaining: 1,
        requestCount: 1,
        meta: { ok: true },
      },
    ];
    const incUnique = await adapter.incrementOne<{ remaining: number }>({
      model: "counter",
      where: [{ field: "id", value: "550e8400-e29b-41d4-a716-446655440000" }],
      increment: { remaining: -1, requestCount: 1 },
      set: { meta: { ok: true } },
    });
    expect(incUnique?.remaining).toBe(1);
    expect(driver.sent[0]!.sql).not.toContain("LIMIT");
    expect(driver.sent[0]!.named).toBe(true);

    // Non-unique incrementOne (OR condition) uses LIMIT 1 and returns null on empty rows
    driver.sent.length = 0;
    driver.rowsToReturn = [];
    const incMissing = await adapter.incrementOne({
      model: "counter",
      where: [
        { field: "tag", value: "a" },
        { field: "tag", value: "b", connector: "OR" },
      ],
      increment: { remaining: -1 },
    });
    expect(incMissing).toBeNull();
    expect(driver.sent[0]!.sql).toContain("LIMIT");
    expect(driver.sent[0]!.named).toBe(false);

    // Empty where on consumeOne uses LIMIT 1
    driver.sent.length = 0;
    await adapter.consumeOne({ model: "counter", where: [] });
    expect(driver.sent[0]!.sql).toContain("LIMIT");

    // Compact UUID column skips mode: insensitive without ValidationError
    driver.sent.length = 0;
    await adapter.findOne({
      model: "counter",
      where: [
        {
          field: "id",
          value: "550e8400-e29b-41d4-a716-446655440000",
          mode: "insensitive",
        },
      ],
    });
    expect(driver.sent).toHaveLength(1);

    // Non-null joined row exercises rename (sessions -> session)
    driver.sent.length = 0;
    const now = new Date("2026-01-01T00:00:00.000Z");
    driver.rowsToReturn = [
      {
        id: "u1",
        name: "Ada",
        email: "ada@example.com",
        emailVerified: true,
        image: null,
        role: "member",
        createdAt: now,
        updatedAt: now,
        sessions: [
          [
            "s1",
            now.toISOString(),
            "tok1",
            now.toISOString(),
            now.toISOString(),
            null,
            null,
            "u1",
          ],
        ],
      },
    ];
    const joinedUser = await adapter.findOne<{
      id: string;
      session: { token: string }[];
    }>({
      model: "user",
      where: [{ field: "id", value: "u1" }],
      join: { session: true },
    });
    expect(joinedUser?.session).toHaveLength(1);
    expect(joinedUser?.session[0]?.token).toBe("tok1");

    // Client without $driver defaults transaction to enabled
    const minimalClient = {
      $schema: client.$schema,
      $transaction: client.$transaction.bind(client),
    };
    const minimalAdapter = vibormAdapter(minimalClient)(opts);
    expect(typeof minimalAdapter.options?.adapterConfig.transaction).toBe(
      "function"
    );

    // Join targeting a model missing from client.$schema falls back cleanly
    const partialDriver = new RecordingDriver("postgresql");
    const partialClient = createClient({
      schema: {
        user: s.model({
          id: s.string().id(),
          name: s.string(),
          email: s.string().unique(),
          emailVerified: s.boolean().default(false),
          image: s.string().nullable(),
          createdAt: s.dateTime(),
          updatedAt: s.dateTime(),
        }),
      },
      driver: partialDriver,
    });
    clients.push(partialClient);
    const partialAdapter = vibormAdapter(partialClient)({
      advanced: { database: { joins: true } },
    });
    partialDriver.rowsToReturn = [];
    await partialAdapter.findOne({
      model: "user",
      where: [{ field: "id", value: "u1" }],
      join: { session: true },
    });
    expect(partialDriver.sent).toHaveLength(1);
    expect(partialDriver.sent[0]!.sql).not.toContain('"public"."session"');

    // Out-of-sync Better Auth field missing from VibORM schema fails cleanly at VibORM validation
    const outOfSyncAdapter = vibormAdapter(partialClient)({
      user: {
        additionalFields: {
          missingCol: { type: "string", required: false },
        },
      },
    });
    await expect(
      outOfSyncAdapter.findOne({
        model: "user",
        where: [
          {
            field: "missingCol",
            value: "abc",
            mode: "insensitive",
          },
        ],
      })
    ).rejects.toThrow();

    // findMany with explicit select exercises custom-select path on findMany
    driver.sent.length = 0;
    driver.rowsToReturn = [];
    await adapter.findMany({
      model: "session",
      where: [{ field: "token", value: "tok" }],
      select: ["id", "token"],
    });
    expect(driver.sent[0]!.named).toBe(false);

    // Bidirectional FKs + polymorphic variant relation on base model during Case 2 join resolution
    const org = s.model({
      id: s.string().id(),
      leadId: s.string().nullable(),
      target: s.toOne({ person: () => person }).optional(),
      lead: s
        .toOne(() => person)
        .fields("leadId")
        .references("id")
        .name("org_lead"),
      members: s.toMany(() => person).name("org_member"),
    });
    const person = s.model({
      id: s.string().id(),
      orgId: s.string(),
      org: s
        .toOne(() => org)
        .fields("orgId")
        .references("id")
        .name("org_member"),
      ledOrgs: s.toMany(() => org).name("org_lead"),
    });
    const biDriver = new RecordingDriver("postgresql");
    const biClient = createClient({
      schema: { org, person },
      driver: biDriver,
    });
    clients.push(biClient);
    const biAdapter = vibormAdapter(biClient)({
      advanced: { database: { joins: true } },
      plugins: [
        {
          id: "bi",
          schema: {
            org: { fields: {} },
            person: {
              fields: {
                orgId: {
                  type: "string",
                  references: { model: "org", field: "id" },
                },
              },
            },
          },
        },
      ],
    });
    biDriver.rowsToReturn = [];
    await biAdapter.findOne({
      model: "org",
      where: [{ field: "id", value: "o1" }],
      join: { person: true },
    });
    expect(biDriver.sent[0]!.sql).toContain('"public"."person"');

    // Join where Better Auth joins on a non-matching FK column skips nested select
    const note = s.model({
      id: s.string().id(),
      ownerId: s.string(),
      owner: s
        .toOne(() => author)
        .fields("ownerId")
        .references("id")
        .name("note_owner"),
    });
    const author = s.model({
      id: s.string().id(),
      notes: s.toMany(() => note).name("note_owner"),
    });
    const polyDriver = new RecordingDriver("postgresql");
    const polyClient = createClient({
      schema: { note, author },
      driver: polyDriver,
    });
    clients.push(polyClient);
    const polyAdapter = vibormAdapter(polyClient)({
      advanced: { database: { joins: true } },
      plugins: [
        {
          id: "poly",
          schema: {
            author: { fields: {} },
            note: {
              fields: {
                otherId: {
                  type: "string",
                  references: { model: "author", field: "id" },
                },
              },
            },
          },
        },
      ],
    });
    polyDriver.rowsToReturn = [];
    await polyAdapter.findOne({
      model: "author",
      where: [{ field: "id", value: "a1" }],
      join: { note: true },
    });
    expect(polyDriver.sent[0]!.sql).not.toContain('"public"."note"');
  });

  it("treats partial unique indexes as non-unique for single-row mutation limits", async () => {
    const token = s
      .model({
        id: s.string().id(),
        identifier: s.string(),
        code: s.string(),
        revoked: s.boolean(),
        attempts: s.int(),
      })
      .index(["identifier"], { unique: true, where: "revoked = false" })
      .index(["code"], { unique: true })
      .unique(["identifier", "code"]);
    const driver = new RecordingDriver("postgresql");
    const client = createClient({ schema: { token }, driver });
    clients.push(client);
    const adapter = vibormAdapter(client)({
      plugins: [
        {
          id: "tokens",
          schema: {
            token: {
              fields: {
                identifier: { type: "string" },
                code: { type: "string" },
                revoked: { type: "boolean" },
                attempts: { type: "number" },
              },
            },
          },
        },
      ],
    });

    const row = {
      id: "t1",
      identifier: "reset:ada",
      code: "c1",
      revoked: true,
      attempts: 1,
    };

    // Partial unique index: update, consumeOne, and incrementOne MUST retain LIMIT 1.
    driver.rowsToReturn = [row];
    driver.sent.length = 0;
    await adapter.update({
      model: "token",
      where: [{ field: "identifier", value: "reset:ada" }],
      update: { attempts: 2 },
    });
    expect(driver.sent[0]!.sql).toContain("LIMIT");

    driver.rowsToReturn = [row];
    driver.sent.length = 0;
    await adapter.consumeOne?.({
      model: "token",
      where: [{ field: "identifier", value: "reset:ada" }],
    });
    expect(driver.sent[0]!.sql).toContain("LIMIT");

    driver.rowsToReturn = [row];
    driver.sent.length = 0;
    await adapter.incrementOne?.({
      model: "token",
      where: [{ field: "identifier", value: "reset:ada" }],
      increment: { attempts: 1 },
    });
    expect(driver.sent[0]!.sql).toContain("LIMIT");

    // Total unique index: unconditional uniqueness allows omitting LIMIT.
    driver.rowsToReturn = [row];
    driver.sent.length = 0;
    await adapter.update({
      model: "token",
      where: [{ field: "code", value: "c1" }],
      update: { attempts: 3 },
    });
    expect(driver.sent[0]!.sql).not.toContain("LIMIT");
  });
});
