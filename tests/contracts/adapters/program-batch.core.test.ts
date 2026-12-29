/**
 * The SQL a program of several statements is written with: what each database
 * is sent, and on SQLite that a reference gives back the very value its column
 * holds. A reference that reads back something near it finds no row, or the
 * wrong one.
 */
import type { DatabaseAdapter } from "@adapters/database-adapter";
import { MySQLAdapter } from "@adapters/databases/mysql/mysql-adapter";
import { PostgresAdapter } from "@adapters/databases/postgres/postgres-adapter";
import { SQLiteAdapter } from "@adapters/databases/sqlite/sqlite-adapter";
import { JUDGED } from "@adapters/judged";
import { guardFailureSql } from "@adapters/shared/assertion-sentinel";
import {
  batchRefsCleanup,
  batchRefsRead,
  batchRefsSetup,
  batchRefsStore,
  batchRefsStoreLastInsertId,
  batchRefValueExpr,
  castBatchRefRead,
  indexedAssertion,
  indexedJudgement,
  mysqlRefRead,
  mysqlRefStore,
  mysqlRefStoreLastInsertId,
  pgAuthorizedReadRow,
  pgCteCapture,
} from "@adapters/shared/program-batch";
import {
  insertRowSeries,
  insertSelectRowSeries,
} from "@adapters/shared/standard-sql";
import type { WireDialect } from "@adapters/shared/wire-encode";
import { UnsupportedOperationError } from "@errors";
import { PG_TYPE_DEFAULTS } from "@migrations/drivers/postgres/type-mapping";
import { s } from "@schema";
import type { Scalar } from "@schema/scalars/base";
import { MYSQL, PG, SQLITE } from "@schema/scalars/native-types";
import { type Sql, sql } from "@sql";
import type { IdentifierColumn } from "@validation/primitives/id-codec";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

const ADAPTERS: Record<WireDialect, DatabaseAdapter> = {
  postgresql: new PostgresAdapter(),
  mysql: new MySQLAdapter(),
  sqlite: new SQLiteAdapter(),
};
const batchId = sql`${"batch"}`;
const PRECISION = /\(3\)$/;

const REF = `"__viborm_batch_refs"`;
const MYSQL_REF = "`__viborm_batch_refs`";

describe("batch references", () => {
  test.each([
    [
      "postgresql",
      "CREATE TEMP TABLE IF NOT EXISTS",
      `DELETE FROM ${REF} WHERE "batch_id" = ?`,
      `INSERT INTO ${REF} ("batch_id", "ref_key", "ref_value") VALUES (?, ?, CAST((?) AS TEXT)) ON CONFLICT ("batch_id", "ref_key") DO UPDATE SET "ref_value" = EXCLUDED."ref_value"`,
      `(SELECT "ref_value" FROM ${REF} WHERE "batch_id" = ? AND "ref_key" = ? LIMIT 1)`,
    ],
    [
      "sqlite",
      "CREATE TEMP TABLE IF NOT EXISTS",
      `DELETE FROM ${REF} WHERE "batch_id" = ?`,
      `INSERT INTO ${REF} ("batch_id", "ref_key", "ref_value") VALUES (?, ?, CAST((?) AS TEXT)) ON CONFLICT ("batch_id", "ref_key") DO UPDATE SET "ref_value" = EXCLUDED."ref_value"`,
      `(SELECT "ref_value" FROM ${REF} WHERE "batch_id" = ? AND "ref_key" = ? LIMIT 1)`,
    ],
    [
      "mysql",
      "CREATE TEMPORARY TABLE IF NOT EXISTS",
      `DELETE FROM ${MYSQL_REF} WHERE \`batch_id\` = ?`,
      `INSERT INTO ${MYSQL_REF} (\`batch_id\`, \`ref_key\`, \`ref_value\`) VALUES (?, ?, CAST((?) AS CHAR)) ON DUPLICATE KEY UPDATE \`ref_value\` = VALUES(\`ref_value\`)`,
      `(SELECT \`ref_value\` FROM ${MYSQL_REF} WHERE \`batch_id\` = ? AND \`ref_key\` = ? LIMIT 1)`,
    ],
  ] as const)("%s: the batch is a parameter of every statement", (dialect, create, cleanup, store, read) => {
    const adapter = ADAPTERS[dialect];
    const [setup, ...others] = batchRefsSetup(adapter);
    expect(setup!.toStatement().startsWith(create)).toBe(true);
    expect(setup!.values).toEqual([]);
    expect(others).toEqual([]);

    const removed = batchRefsCleanup(adapter, batchId);
    expect(removed.toStatement()).toBe(cleanup);
    expect(removed.values).toEqual(["batch"]);

    const stored = batchRefsStore(adapter, batchId, "a.id", sql`${7}`);
    expect(stored.toStatement()).toBe(store);
    expect(stored.values).toEqual(["batch", "a.id", 7]);

    const found = batchRefsRead(adapter, batchId, "a.id");
    expect(found.toStatement()).toBe(read);
    expect(found.values).toEqual(["batch", "a.id"]);
  });

  test("the generated key is what the database says it is", () => {
    expect(
      batchRefsStoreLastInsertId(ADAPTERS.sqlite, batchId, "a.id").toStatement()
    ).toContain("CAST((last_insert_rowid()) AS TEXT)");
    expect(
      batchRefsStoreLastInsertId(ADAPTERS.mysql, batchId, "a.id").toStatement()
    ).toContain("CAST((LAST_INSERT_ID()) AS CHAR)");
  });
});

test("on MySQL a reference is a variable of its session, by its number", () => {
  const value = sql`SELECT ${7}`;
  expect(mysqlRefStore(3, value).toStatement()).toBe(
    "SET @__viborm_ref_3 := (SELECT ?)"
  );
  expect(mysqlRefStore(3, value).values).toEqual([7]);
  expect(mysqlRefStoreLastInsertId(0).toStatement()).toBe(
    "SET @__viborm_ref_0 := (LAST_INSERT_ID())"
  );
  expect(mysqlRefRead(3).toStatement()).toBe("@__viborm_ref_3");
});

describe("indexedAssertion", () => {
  const probe = sql`SELECT 1 FROM t WHERE id = ${9}`;
  const PROBE = "SELECT 1 FROM t WHERE id = ?";
  const failure = {
    postgresql: "CAST((SELECT '__viborm_assert__12') AS integer)",
    sqlite: "json_extract('{}', '__viborm_assert__12')",
    mysql: "LENGTH(UUID_TO_BIN('__viborm_assert__12'))",
  };

  test.each(["postgresql", "sqlite", "mysql"] as const)("%s", (dialect) => {
    const write = (premise: "exists" | "notExists") =>
      indexedAssertion(ADAPTERS[dialect], dialect, probe, premise, 12);
    const quote = dialect === "mysql" ? "`" : '"';
    const spelled = (not: string, checked: string) =>
      `SELECT CASE WHEN ${not}EXISTS (${checked}) THEN 1 ELSE ${failure[dialect]} END AS ${quote}__viborm_assert__${quote}`;

    expect(write("exists").toStatement()).toBe(spelled("", PROBE));
    expect(write("notExists").toStatement()).toBe(spelled("NOT ", PROBE));
    expect(write("exists").values).toEqual([9]);
  });
});

describe("pgCteCapture", () => {
  const mutation = sql`INSERT INTO "a" ("n") VALUES (${1})`;
  const id = sql.raw('"id"');
  const token = sql.raw('"token"');
  const captures = [
    { key: "a.id", column: id },
    {
      key: "a.token",
      column: token,
      toText: ADAPTERS.postgresql.expressions.blobToHex,
    },
  ];
  const stored = `INSERT INTO ${REF} ("batch_id", "ref_key", "ref_value") SELECT $2, $3, CAST("id" AS TEXT) FROM "__viborm_m" UNION ALL SELECT $4, $5, CAST(encode("token", 'hex') AS TEXT) FROM "__viborm_m" ON CONFLICT ("batch_id", "ref_key") DO UPDATE SET "ref_value" = EXCLUDED."ref_value"`;

  test("stores what the mutation returned, in its statement", () => {
    const captured = pgCteCapture(mutation, batchId, captures);
    expect(captured.toStatement("$n")).toBe(
      `WITH "__viborm_m" AS (INSERT INTO "a" ("n") VALUES ($1) RETURNING "id", "token") ${stored}`
    );
    expect(captured.values).toEqual([1, "batch", "a.id", "batch", "a.token"]);
  });

  test("asserts, stores, and optionally projects an authorized read in one statement", () => {
    const read = sql`SELECT "id" FROM "a" WHERE "n" = ${1} FOR UPDATE`;
    const guardOnly = pgAuthorizedReadRow(read, [], 4);
    expect(guardOnly.toStatement("$n")).toBe(
      `WITH "__viborm_m" AS (SELECT "id" FROM "a" WHERE "n" = $1 FOR UPDATE) SELECT CASE WHEN EXISTS (SELECT 1 FROM "__viborm_m") THEN 1 ELSE CAST((SELECT '__viborm_assert__4') AS integer) END AS "__viborm_assert__"`
    );
    expect(guardOnly.values).toEqual([1]);

    const captureOnly = pgAuthorizedReadRow(
      read,
      [id],
      5,
      batchId,
      captures.slice(0, 1)
    );
    expect(captureOnly.toStatement("$n")).toBe(
      `WITH "__viborm_m" ("id") AS (SELECT "id" FROM "a" WHERE "n" = $1 FOR UPDATE), "__viborm_s" AS (INSERT INTO ${REF} ("batch_id", "ref_key", "ref_value") SELECT $2, $3, CAST("id" AS TEXT) FROM "__viborm_m" ON CONFLICT ("batch_id", "ref_key") DO UPDATE SET "ref_value" = EXCLUDED."ref_value") SELECT CASE WHEN EXISTS (SELECT 1 FROM "__viborm_m") THEN 1 ELSE CAST((SELECT '__viborm_assert__5') AS integer) END AS "__viborm_assert__"`
    );
    expect(captureOnly.values).toEqual([1, "batch", "a.id"]);

    const answering = pgAuthorizedReadRow(
      read,
      [id],
      6,
      batchId,
      captures.slice(0, 1),
      (source) => sql.raw(`SELECT "id" FROM "${source}"`)
    );
    expect(answering.toStatement("$n")).toBe(
      `WITH "__viborm_m" ("id") AS (SELECT "id" FROM "a" WHERE "n" = $1 FOR UPDATE), "__viborm_s" AS (INSERT INTO ${REF} ("batch_id", "ref_key", "ref_value") SELECT $2, $3, CAST("id" AS TEXT) FROM "__viborm_m" ON CONFLICT ("batch_id", "ref_key") DO UPDATE SET "ref_value" = EXCLUDED."ref_value"), "__viborm_g" AS MATERIALIZED (SELECT CASE WHEN EXISTS (SELECT 1 FROM "__viborm_m") THEN 1 ELSE CAST((SELECT '__viborm_assert__6') AS integer) END AS "_g") SELECT "__viborm_r".* FROM "__viborm_g" LEFT JOIN (SELECT "id" FROM "__viborm_m") AS "__viborm_r" ON TRUE WHERE "__viborm_g"."_g" = 1`
    );
  });

  test("answers over the rows, each column returned once", () => {
    const captured = pgCteCapture(mutation, batchId, captures, {
      columns: [id, sql.raw('"n"')],
      select: (source) => sql.raw(`SELECT "id", "n" FROM "${source}"`),
    });
    expect(captured.toStatement("$n")).toBe(
      `WITH "__viborm_m" AS (INSERT INTO "a" ("n") VALUES ($1) RETURNING "id", "token", "n"), "__viborm_s" AS (${stored}) SELECT "id", "n" FROM "__viborm_m"`
    );
  });
});

const BYTES: IdentifierColumn = {
  domain: { format: "ulid" },
  representation: "bytes",
};
const UUID: IdentifierColumn = {
  domain: { format: "uuid" },
  representation: "uuid",
};
const TEXT: IdentifierColumn = {
  domain: { format: "uuid" },
  representation: "text",
};

describe("what a reference keeps, and is read back as", () => {
  const written = (
    dialect: "postgresql" | "sqlite",
    scalar: Scalar,
    id?: IdentifierColumn
  ) =>
    batchRefValueExpr(
      ADAPTERS[dialect],
      dialect,
      sql.raw("c"),
      scalar,
      id
    ).toStatement();
  const readBack = (
    dialect: "postgresql" | "sqlite",
    scalar: Scalar,
    id?: IdentifierColumn
  ) =>
    castBatchRefRead(
      ADAPTERS[dialect],
      dialect,
      sql.raw("r"),
      scalar,
      id
    ).toStatement();

  test.each([
    ["string", s.string(), "CAST(r AS text)"],
    ["int", s.int(), "CAST(r AS integer)"],
    ["bigint", s.bigInt(), "CAST(r AS bigint)"],
    ["number", s.number(), "CAST(r AS double precision)"],
    ["boolean", s.boolean(), "CAST(r AS boolean)"],
    [
      "decimal",
      s.decimal({ precision: 9, scale: 2 }),
      "CAST(r AS NUMERIC(9,2))",
    ],
    ["datetime", s.dateTime(), "CAST(r AS timestamptz)"],
    ["local datetime", s.dateTime().withoutTimezone(), "CAST(r AS timestamp)"],
    ["date", s.date(), "CAST(r AS date)"],
    ["time", s.time(), "CAST(r AS time)"],
    ["enum", s.enum(["a", "b"]).name("kind"), 'CAST(r AS "public"."kind")'],
    ["declared", s.string(PG.STRING.CITEXT), "CAST(r AS citext)"],
    ["declared elsewhere", s.string(MYSQL.STRING.CHAR(3)), "CAST(r AS text)"],
  ] as [
    string,
    Scalar,
    string,
  ][])("postgresql: %s, in its column's type", (_name, scalar, read) => {
    expect(readBack("postgresql", scalar)).toBe(read);
    expect(written("postgresql", scalar)).toBe("c");
  });

  test("postgresql: a type no column has declared is the one migrations give it", () => {
    const {
      vector,
      point,
      enum: _enum,
      blob,
      timetz,
      json,
      ...compared
    } = PG_TYPE_DEFAULTS;
    const scalars: Record<keyof typeof compared, Scalar> = {
      string: s.string(),
      int: s.int(),
      number: s.number(),
      boolean: s.boolean(),
      datetime: s.dateTime().withoutTimezone(),
      datetimetz: s.dateTime(),
      date: s.date(),
      time: s.time(),
      bigint: s.bigInt(),
    };
    // Without its precision, which the stored value already has.
    for (const [name, type] of Object.entries(compared))
      expect(
        readBack("postgresql", scalars[name as keyof typeof scalars])
      ).toBe(`CAST(r AS ${type.replace(PRECISION, "")})`);
  });

  test("postgresql: an enum type only its table names is refused", () => {
    expect(() => readBack("postgresql", s.enum(["a"]))).toThrow(
      UnsupportedOperationError
    );
  });

  test("an identifier goes as its bytes' digits where bytes are stored", () => {
    const key = s.string();
    expect(written("postgresql", key, BYTES)).toBe("encode(c, 'hex')");
    expect(readBack("postgresql", key, BYTES)).toBe("decode(r, 'hex')");
    expect(written("postgresql", key, UUID)).toBe("c");
    expect(readBack("postgresql", key, UUID)).toBe("CAST(r AS UUID)");
    expect(readBack("postgresql", key, TEXT)).toBe("CAST(r AS text)");
  });
});

describe("on SQLite", () => {
  let db: InstanceType<typeof Database>;
  beforeEach(() => {
    db = new Database(":memory:");
    for (const statement of batchRefsSetup(ADAPTERS.sqlite)) execute(statement);
  });
  afterEach(() => {
    db.close();
  });
  const execute = (statement: Sql) =>
    db.prepare(statement.toStatement()).run(...statement.values);

  test.each([
    ["string", s.string(), "TEXT", ["", "O'Brien \u{1f600}", "007"]],
    ["enum", s.enum(["a"]), "TEXT", ["a"]],
    ["int", s.int(), "INTEGER", [0, -1, 9_007_199_254_740_991]],
    ["bigint", s.bigInt(), "INTEGER", [2n ** 63n - 1n, -(2n ** 63n)]],
    ["boolean", s.boolean(), "INTEGER", [0, 1]],
    [
      "number",
      s.number(),
      "REAL",
      [0.1 + 0.2, -1 / 3, 5e-324, 1.797_693_134_862_315_7e308, 3, 1e21],
    ],
    [
      "decimal",
      s.decimal({ precision: 18, scale: 4 }),
      "INTEGER",
      [999_999_999_999_999_999n, -1n],
    ],
    ["datetime", s.dateTime(), "TEXT", ["2026-02-03 04:05:06.789"]],
    [
      "datetime of milliseconds",
      s.dateTime(SQLITE.DATETIME.INTEGER),
      "INTEGER",
      [1_770_091_506_789],
    ],
    [
      "datetime of days",
      s.dateTime(SQLITE.DATETIME.REAL),
      "REAL",
      [2_461_074.670_217_465],
    ],
    ["date", s.date(), "TEXT", ["2026-02-03"]],
    ["time", s.time(), "TEXT", ["04:05:06.789"]],
    [
      "identifier",
      s.string(),
      "BLOB",
      [Buffer.from([0, 1, 254]), Buffer.alloc(0)],
      BYTES,
    ],
  ] as [
    string,
    Scalar,
    string,
    unknown[],
    IdentifierColumn?,
  ][])("a %s finds the row it came from", (_name, scalar, type, values, id) => {
    const adapter = ADAPTERS.sqlite;
    db.exec(`CREATE TABLE t (n INTEGER PRIMARY KEY, c ${type})`);
    const read = castBatchRefRead(
      adapter,
      "sqlite",
      batchRefsRead(adapter, batchId, "c"),
      scalar,
      id
    );
    for (const [n, value] of [...values, null].entries()) {
      db.prepare("INSERT INTO t VALUES (?, ?)").run(n, value);
      // Written over the one before it.
      execute(
        batchRefsStore(
          adapter,
          batchId,
          "c",
          sql`SELECT ${batchRefValueExpr(adapter, "sqlite", sql.raw("c"), scalar, id)} FROM t WHERE n = ${n}`
        )
      );
      const found = sql`SELECT n, typeof(${read}) = typeof(c) AS typed FROM t WHERE c IS ${read}`;
      expect(db.prepare(found.toStatement()).all(...found.values)).toEqual([
        { n, typed: 1 },
      ]);
    }
  });

  test("the generated key, and nothing after the cleanup", () => {
    const adapter = ADAPTERS.sqlite;
    db.exec(
      "CREATE TABLE t (id INTEGER PRIMARY KEY); INSERT INTO t VALUES (41)"
    );
    execute(batchRefsStoreLastInsertId(adapter, batchId, "id"));
    const read = sql`SELECT ${batchRefsRead(adapter, batchId, "id")} AS v`;
    const value = () => db.prepare(read.toStatement()).get(...read.values);
    expect(value()).toEqual({ v: "41" });
    execute(batchRefsCleanup(adapter, sql`${"another"}`));
    expect(value()).toEqual({ v: "41" });
    execute(batchRefsCleanup(adapter, batchId));
    expect(value()).toEqual({ v: null });
  });

  test("a guard that fails says its number, and one that holds answers", () => {
    const guard = (probe: string, premise: "exists" | "notExists") => () =>
      db
        .prepare(
          indexedAssertion(
            ADAPTERS.sqlite,
            "sqlite",
            sql.raw(probe),
            premise,
            3
          ).toStatement()
        )
        .get();
    const none = "SELECT 1 WHERE 0";
    expect(guard(none, "exists")).toThrow("__viborm_assert__3");
    expect(guard("SELECT 1", "notExists")).toThrow("__viborm_assert__3");
    expect(guard(none, "notExists")()).toEqual({ __viborm_assert__: 1 });
    expect(guard("SELECT 1", "exists")()).toEqual({ __viborm_assert__: 1 });
  });

  test("a write refused by the rows it leaves says its number, and not why", () => {
    db.exec("CREATE TABLE judged (id INTEGER)");
    const write = (holds: boolean) => {
      const judged = sql`INSERT INTO judged SELECT 1 WHERE CASE WHEN ${holds ? 1 : 0} THEN 1 ELSE ${sql.raw(JUDGED.sqlite!.refused)} END = 1`;
      const indexed = indexedJudgement("sqlite", judged, 7);
      return db.prepare(indexed.toStatement()).run(...indexed.values);
    };
    expect(() => write(false)).toThrow("__viborm_assert__7");
    expect(write(true).changes).toBe(1);
  });
});

describe("structural row series", () => {
  test("insertRowSeries and insertSelectRowSeries handle omitted, empty, and non-empty prefixes", () => {
    const a = ADAPTERS.sqlite;
    const esc = (n: string) => a.identifiers.escape(n);
    const table = esc("items");
    const plain = insertRowSeries(
      esc,
      table,
      ["id", "name"],
      [sql`${1}`, sql`${"a"}`]
    );
    expect(plain.prefix.toStatement()).toBe(
      'INSERT INTO "items" ("id", "name") VALUES '
    );
    expect(plain.row.toStatement()).toBe("(?, ?)");
    expect(plain.separator).toBe(", ");
    expect(plain.suffix.toStatement()).toBe("");

    const emptyPrefix = insertRowSeries(
      esc,
      table,
      ["id"],
      [sql`${1}`],
      sql.raw("")
    );
    expect(emptyPrefix.prefix.toStatement()).toBe(
      'INSERT INTO "items" ("id") VALUES '
    );

    const ignorePrefix = insertRowSeries(
      esc,
      table,
      ["id"],
      [sql`${1}`],
      sql.raw("OR IGNORE")
    );
    expect(ignorePrefix.prefix.toStatement()).toBe(
      'INSERT OR IGNORE INTO "items" ("id") VALUES '
    );

    const sqliteHead = {
      head: sql.raw('SELECT "id" FROM "items" WHERE 0'),
      from: sql.raw('"items" AS "t0"'),
      table: sql.raw('"items"'),
      alias: "t0",
      columns: ["id"],
    };
    const src = JUDGED.sqlite!.typedRowSeries(a, sqliteHead, [sql`${1}`], "q0");
    const wrapped = insertSelectRowSeries(
      esc,
      table,
      ["id"],
      src,
      sql.raw("OR IGNORE")
    );
    expect(wrapped.prefix.toStatement()).toBe(
      'INSERT OR IGNORE INTO "items" ("id") (SELECT "id" FROM "items" WHERE 0 UNION ALL VALUES '
    );
    expect(wrapped.row.toStatement()).toBe("(?)");
    expect(wrapped.separator).toBe(", ");
    expect(wrapped.suffix.toStatement()).toBe(') AS "q0"');
  });

  test("typedRowSeries emits dialect-native row series for PostgreSQL, SQLite, and MySQL", () => {
    const pgHead = {
      head: sql.raw('SELECT "id", "name" FROM "items" WHERE FALSE'),
      from: sql.raw('"items" AS "t0"'),
      table: sql.raw('"items"'),
      alias: "t0",
      columns: ["id", "name"],
    };
    const pgSeries = JUDGED.postgresql!.typedRowSeries(
      ADAPTERS.postgresql,
      pgHead,
      [sql`${1}`, sql`${"a"}`],
      "q0"
    );
    expect(pgSeries.prefix.toStatement("$n")).toBe(
      '(SELECT NULL::"items" AS "row") AS "t0" CROSS JOIN LATERAL (VALUES '
    );
    expect(pgSeries.first!.toStatement("$n")).toBe(
      '(COALESCE($1, ("t0"."row")."id"), COALESCE($2, ("t0"."row")."name"))'
    );
    expect(pgSeries.row.toStatement("$n")).toBe("($1, $2)");
    expect(pgSeries.separator).toBe(", ");
    expect(pgSeries.suffix.toStatement("$n")).toBe(') AS "q0"("id", "name")');

    const mysqlHead = {
      head: sql.raw("SELECT `id`, `name` FROM `items` WHERE FALSE"),
      from: sql.raw("`items` AS `t0`"),
      table: sql.raw("`items`"),
      alias: "t0",
      columns: ["id", "name"],
    };
    const mysqlSeries = JUDGED.mysql!.typedRowSeries(
      ADAPTERS.mysql,
      mysqlHead,
      [sql`${1}`, sql`${"a"}`],
      "q0"
    );
    expect(mysqlSeries.prefix.toStatement()).toBe(
      "(SELECT `id`, `name` FROM `items` WHERE FALSE UNION ALL "
    );
    expect(mysqlSeries.first).toBeUndefined();
    expect(mysqlSeries.row.toStatement()).toBe("SELECT ?, ?");
    expect(mysqlSeries.separator).toBe(" UNION ALL ");
    expect(mysqlSeries.suffix.toStatement()).toBe(") AS `q0`");
  });

  test("guardFailureSql formats dialect sentinel expressions", () => {
    expect(guardFailureSql("postgresql", "'__viborm_assert__0'")).toBe(
      "CAST((SELECT '__viborm_assert__0') AS integer)"
    );
    expect(guardFailureSql("sqlite", "'__viborm_assert__0'")).toBe(
      "json_extract('{}', '__viborm_assert__0')"
    );
    expect(guardFailureSql("mysql", "'__viborm_assert__0'")).toBe(
      "LENGTH(UUID_TO_BIN('__viborm_assert__0'))"
    );
  });
});
