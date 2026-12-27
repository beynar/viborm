/**
 * The `send` helpers: what each asks of its client and how it groups several
 * statements. better-sqlite3 is the real one; the others are run against their
 * databases in `tests/providers`.
 */
import { EventEmitter } from "node:events";
import {
  d1Send,
  mysqlSend,
  neonHttpSend,
  pgSend,
  run,
  type SendQuery,
  sqliteSend,
} from "@src/program/run-entry";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { plan } from "./plans";

const read: SendQuery = { sql: "SELECT 1", params: [] };
const write: SendQuery = { sql: "UPDATE t", params: [1] };

describe("better-sqlite3", () => {
  let db: Database.Database;
  beforeEach(() => {
    db = new Database(":memory:");
    db.exec(
      "CREATE TABLE t (id INTEGER PRIMARY KEY, big INTEGER, body BLOB, at TEXT) STRICT"
    );
  });
  afterEach(() => {
    db.close();
  });
  const insert = (id: number): SendQuery => ({
    sql: "INSERT INTO t (id) VALUES (?)",
    params: [id],
  });

  test("runs a sqlite plan with positional parameters", async () => {
    db.prepare("INSERT INTO t VALUES (1, ?, ?, ?)").run(
      2n ** 60n,
      Buffer.from([1, 2]),
      "2024-01-02T03:04:05.000Z"
    );
    const found = plan({
      target: "sqlite",
      inputs: [
        { name: "id", type: "int" },
        { name: "body", type: "blob" },
      ],
      binds: [0, 1],
      statements: [
        [
          "SELECT * FROM t WHERE id >= ",
          { p: 0 },
          " AND id <= ",
          { p: 0 },
          " AND body = ",
          { p: 1 },
        ],
      ],
      answer: {
        as: "first",
        shape: {
          fields: {
            id: "int",
            big: "bigint",
            body: "blob",
            at: "datetime",
          },
        },
      },
    });
    const inputs = { id: 1, body: Uint8Array.of(1, 2) };
    expect(await run(sqliteSend(db), found, inputs)).toEqual({
      id: 1,
      big: 2n ** 60n,
      body: Uint8Array.of(1, 2),
      at: new Date("2024-01-02T03:04:05.000Z"),
    });
  });

  test("makes several statements one transaction", async () => {
    const send = sqliteSend(db);
    const count = { sql: "SELECT count(*) AS n FROM t", params: [] };
    expect(await send([insert(1), count])).toEqual([
      { rows: [], rowCount: 1 },
      { rows: [{ n: 1n }] },
    ]);
    await expect(send([insert(2), insert(1)])).rejects.toThrow("UNIQUE");
    expect(await send([count])).toEqual([{ rows: [{ n: 1n }] }]);
  });

  test("holds the write lock before the first of several statements", async () => {
    const begun: string[] = [];
    const spied = new Database(":memory:", {
      verbose: (sql) => begun.push(String(sql)),
    });
    await sqliteSend(spied)([read, read]);
    spied.close();
    expect(begun).toEqual([
      "BEGIN IMMEDIATE",
      "SELECT 1",
      "SELECT 1",
      "COMMIT",
    ]);
  });
});

test("D1 answers one statement alone and several as one batch", async () => {
  const calls: unknown[] = [];
  const statement = (sql: string, params: unknown[] = []) => ({
    sql,
    params,
    bind: (...bound: unknown[]) => statement(sql, bound),
    all: async () => {
      calls.push([sql, params]);
      return { results: [{ n: 1 }], meta: { changes: 0 } };
    },
  });
  type Statement = ReturnType<typeof statement>;
  const send = d1Send({
    prepare: (sql) => statement(sql),
    batch: async (statements) => {
      calls.push(
        (statements as Statement[]).map(({ sql, params }) => [sql, params])
      );
      return [{ results: [{ n: 2 }] }, { meta: { changes: 3 } }];
    },
  });
  expect(await send([read])).toEqual([{ rows: [{ n: 1 }], rowCount: 0 }]);
  expect(await send([read, write])).toEqual([
    { rows: [{ n: 2 }], rowCount: undefined },
    { rows: [], rowCount: 3 },
  ]);
  expect(calls).toEqual([
    ["SELECT 1", []],
    [
      ["SELECT 1", []],
      ["UPDATE t", [1]],
    ],
  ]);
});

/** A connection that records its statements and fails those named. */
function connection(failing: readonly string[] = []) {
  const log: string[] = [];
  return {
    log,
    async query(query: string | { text?: string; sql?: string }) {
      const text =
        typeof query === "string" ? query : (query.text ?? query.sql)!;
      log.push(text);
      if (failing.includes(text)) throw new Error(`${text} failed`);
      return { rows: [], rowCount: null };
    },
  };
}

describe("a lent connection", () => {
  const pg = (failing?: string[]) => {
    const { log, query } = connection(failing);
    const events = new EventEmitter();
    const lent = {
      query: (asked: string | { text: string }) => {
        // What a dropped connection does beside failing its query: with no
        // listener, the emitter throws.
        events.emit("error", new Error("dropped"));
        return query(asked);
      },
      getTypeParser: () => String,
      on: events.on.bind(events),
      off: events.off.bind(events),
      release: (destroy: boolean) => {
        const heard = events.listenerCount("error") > 0;
        log.push(heard ? "release while heard" : `release ${destroy}`);
      },
    };
    return { log, send: pgSend({ connect: async () => lent }) };
  };
  const mysql = (failing?: string[]) => {
    const { log, query } = connection(failing);
    const lent = {
      query: async (asked: string | { sql: string }) => {
        await query(asked);
        return [{ affectedRows: 0 }] as [unknown];
      },
      release: () => log.push("release false"),
      destroy: () => log.push("release true"),
    };
    return { log, send: mysqlSend({ getConnection: async () => lent }) };
  };

  test.each([
    ["pg", pg],
    ["mysql2", mysql],
  ] as const)("of %s is given back, or destroyed when its rollback fails", async (_, lend) => {
    const alone = lend();
    await alone.send([read]);
    expect(alone.log).toEqual(["SELECT 1", "release false"]);

    const failed = lend(["SELECT 1"]);
    await expect(failed.send([read])).rejects.toThrow("SELECT 1 failed");
    expect(failed.log).toEqual(["SELECT 1", "release false"]);

    const both = lend();
    await both.send([read, write]);
    expect(both.log).toEqual([
      "BEGIN",
      "SELECT 1",
      "UPDATE t",
      "COMMIT",
      "release false",
    ]);

    const refused = lend(["UPDATE t"]);
    await expect(refused.send([read, write])).rejects.toThrow(
      "UPDATE t failed"
    );
    expect(refused.log.slice(-2)).toEqual(["ROLLBACK", "release false"]);

    const lost = lend(["UPDATE t", "ROLLBACK"]);
    await expect(lost.send([read, write])).rejects.toThrow("UPDATE t failed");
    expect(lost.log.at(-1)).toBe("release true");
  });

  test("destroys a lent connection and keeps the original error when ROLLBACK throws synchronously", async () => {
    const seen: string[] = [];
    const pgLent = {
      getTypeParser: () => String,
      on: () => undefined,
      off: () => undefined,
      release: (destroy?: boolean) => seen.push(`pg release ${destroy}`),
      query(q: string | { text: string }) {
        const text = typeof q === "string" ? q : q.text;
        seen.push(`pg ${text}`);
        if (text === "ROLLBACK") throw new Error("sync rollback");
        if (text === "UPDATE t") return Promise.reject(new Error("write boom"));
        return Promise.resolve({ rows: [], rowCount: 0 });
      },
    };
    const mysqlLent = {
      release: () => seen.push("mysql release false"),
      destroy: () => seen.push("mysql release true"),
      query(q: string | { sql: string }) {
        const text = typeof q === "string" ? q : q.sql;
        seen.push(`mysql ${text}`);
        if (text === "ROLLBACK") throw new Error("sync rollback");
        if (text === "UPDATE t") return Promise.reject(new Error("write boom"));
        return Promise.resolve([[{ ok: 1 }]] as [unknown]);
      },
    };
    await expect(
      pgSend({ connect: async () => pgLent })([read, write])
    ).rejects.toThrow("write boom");
    await expect(
      mysqlSend({ getConnection: async () => mysqlLent })([read, write])
    ).rejects.toThrow("write boom");
    expect(seen).toEqual([
      "pg BEGIN",
      "pg SELECT 1",
      "pg UPDATE t",
      "pg ROLLBACK",
      "pg release true",
      "mysql BEGIN",
      "mysql SELECT 1",
      "mysql UPDATE t",
      "mysql ROLLBACK",
      "mysql release true",
    ]);
  });
});

describe("a client that is its own connection", () => {
  test("of pg is asked for text instants, and is not given back", async () => {
    const asked: unknown[] = [];
    const send = pgSend({
      getTypeParser: () => Number,
      query: async (query) => {
        if (typeof query === "string") asked.push(query);
        else
          asked.push([
            query.text,
            query.values,
            query.types.getTypeParser(1184)("5"),
            query.types.getTypeParser(20)("5"),
          ]);
        return { rows: [{ n: 1 }], rowCount: 1 };
      },
    });
    const answered = { rows: [{ n: 1 }], rowCount: 1 };
    expect(await send([read, write])).toEqual([answered, answered]);
    expect(asked).toEqual([
      "BEGIN",
      ["SELECT 1", [], "5", 5],
      ["UPDATE t", [1], "5", 5],
      "COMMIT",
    ]);
  });

  test("of PGlite runs several statements in its own transaction", async () => {
    const asked: unknown[] = [];
    const on =
      (where: string) =>
      async (
        sql: string,
        _params: unknown[],
        { parsers }: { parsers: Record<number, (text: string) => string> }
      ) => {
        asked.push([where, sql, parsers[1114]!("x")]);
        return { rows: [{ n: 1 }], affectedRows: 0 };
      };
    const send = pgSend({
      query: on("alone"),
      transaction: (body) => body({ query: on("together") }),
    });
    const answered = { rows: [{ n: 1 }], rowCount: 0 };
    expect(await send([read])).toEqual([answered]);
    expect(await send([read, write])).toEqual([answered, answered]);
    expect(asked).toEqual([
      ["alone", "SELECT 1", "x"],
      ["together", "SELECT 1", "x"],
      ["together", "UPDATE t", "x"],
    ]);
  });

  test("of mysql2 is sent bytes as a Buffer and answers rows or a count", async () => {
    const values: unknown[] = [];
    const answers: unknown[] = [[{ n: 1 }], { affectedRows: 2 }];
    const send = mysqlSend({
      query: async (query: string | { values: unknown[] }) => {
        if (typeof query === "string") return [undefined] as [unknown];
        values.push(query.values);
        return [answers.shift()] as [unknown];
      },
    });
    const bytes = { sql: "SELECT ?", params: [Uint8Array.of(1), "a"] };
    expect(await send([bytes, write])).toEqual([
      { rows: [{ n: 1 }] },
      { rows: [], rowCount: 2 },
    ]);
    expect(values).toEqual([[Buffer.from([1]), "a"], [1]]);
  });

  test("snapshots its batch before dispatch so mutating it cannot run statements outside a transaction", async () => {
    const seen: string[] = [];
    let connects = 0;
    let releases = 0;
    const pgConn = {
      getTypeParser: () => (text: string) => text,
      query: async (q: string | { text: string }) => {
        seen.push(typeof q === "string" ? q : q.text);
        return { rows: [], rowCount: 0 };
      },
      on: () => undefined,
      off: () => undefined,
      release: () => {
        releases++;
      },
    };
    const mysqlConn = {
      query: async (q: string | { sql: string }) => {
        seen.push(typeof q === "string" ? q : q.sql);
        return [[]] as [unknown];
      },
      release: () => {
        releases++;
      },
      destroy: () => {
        releases++;
      },
    };
    const pgPool = pgSend({
      connect: async () => {
        connects++;
        return pgConn;
      },
    });
    const mysqlPool = mysqlSend({
      getConnection: async () => {
        connects++;
        return mysqlConn;
      },
    });
    const pglite = pgSend({
      query: async (sql: string) => {
        seen.push(sql);
        return { rows: [], affectedRows: 0 };
      },
      transaction: async (body) =>
        body({
          query: async (sql: string) => {
            seen.push(sql);
            return { rows: [], affectedRows: 0 };
          },
        }),
    });
    for (const send of [
      pgSend(pgConn),
      mysqlSend(mysqlConn),
      pgPool,
      mysqlPool,
      pglite,
    ]) {
      const batch: SendQuery[] = [read];
      const pending = send(batch);
      batch.push(write);
      await pending;
    }
    expect(seen).toEqual([
      "SELECT 1",
      "SELECT 1",
      "SELECT 1",
      "SELECT 1",
      "SELECT 1",
    ]);
    expect(releases).toBe(connects);

    // Multi-statement sqlite snapshot happens before `BEGIN IMMEDIATE` runs.
    const sqls: string[] = [];
    const batch: SendQuery[] = [read, read];
    const spied = new Database(":memory:", {
      verbose: (sql) => {
        const text = String(sql);
        sqls.push(text);
        if (text === "BEGIN IMMEDIATE") batch.push(read);
      },
    });
    await sqliteSend(spied)(batch);
    spied.close();
    expect(sqls).toEqual(["BEGIN IMMEDIATE", "SELECT 1", "SELECT 1", "COMMIT"]);

    // Throwing batch getter rejects before acquiring any pool connection.
    const bad: SendQuery[] = [read];
    Object.defineProperty(bad, 0, {
      get() {
        throw new Error("bad batch");
      },
    });
    const before = connects;
    await expect(pgPool(bad)).rejects.toThrow("bad batch");
    await expect(mysqlPool(bad)).rejects.toThrow("bad batch");
    expect(connects).toBe(before);
    expect(releases).toBe(connects);

    // Array subclasses with custom iterator/map/slice cannot duplicate writes or break pool cleanup.
    class HostileBatch extends Array<SendQuery> {
      override *[Symbol.iterator](): ArrayIterator<SendQuery> {
        yield this[0]!;
        yield this[0]!;
        return undefined;
      }
      override map<U>(
        fn: (value: SendQuery, index: number, array: SendQuery[]) => U
      ): U[] {
        return [fn(this[0]!, 0, this), fn(this[0]!, 0, this)];
      }
      override slice(): SendQuery[] {
        return new Proxy([], {
          get(_target, prop) {
            if (prop === "length") throw new Error("proxy length");
            return undefined;
          },
        });
      }
    }
    const db = new Database(":memory:");
    db.exec("CREATE TABLE once (id INTEGER PRIMARY KEY)");
    const hostileSqlite = new HostileBatch({
      sql: "INSERT INTO once (id) VALUES (?)",
      params: [1],
    });
    await sqliteSend(db)(hostileSqlite);
    expect(db.prepare("SELECT id FROM once").all()).toEqual([{ id: 1 }]);
    db.close();

    seen.length = 0;
    const hostile = new HostileBatch(read);
    await pgPool(hostile);
    await mysqlPool(hostile);
    await pglite(hostile);
    expect(seen).toEqual(["SELECT 1", "SELECT 1", "SELECT 1"]);
    expect(releases).toBe(connects);

    // Direct PG and MySQL start single-statement dispatch synchronously, before post-call mutation.
    const pgBound: unknown[] = [];
    const pgDirect = pgSend({
      getTypeParser: () => String,
      query: async (q) => {
        if (typeof q !== "string") pgBound.push([q.text, q.values]);
        return { rows: [], rowCount: 0 };
      },
    });
    const pgQueryObj = { sql: "SELECT $1", params: ["before"] };
    const pgPending = pgDirect([pgQueryObj]);
    pgQueryObj.sql = "SELECT $2";
    pgQueryObj.params[0] = "after";
    await pgPending;
    expect(pgBound).toEqual([["SELECT $1", ["before"]]]);

    const mysqlBound: unknown[] = [];
    const mysqlDirect = mysqlSend({
      query: async (q) => {
        if (typeof q !== "string") mysqlBound.push([q.sql, q.values]);
        return [[{ ok: 1 }]] as [unknown];
      },
    });
    const bytes = Uint8Array.of(1);
    const mysqlQueryObj = { sql: "UPDATE t SET b = ?", params: [bytes] };
    const mysqlPending = mysqlDirect([mysqlQueryObj]);
    mysqlQueryObj.sql = "DELETE FROM t";
    bytes[0] = 99;
    await mysqlPending;
    expect(mysqlBound).toEqual([["UPDATE t SET b = ?", [Buffer.from([1])]]]);

    // Pool sends and multi-statement direct sends also snapshot each statement's SQL, params, and bytes.
    const poolPgBound: unknown[] = [];
    const poolPg = pgSend({
      connect: async () => ({
        getTypeParser: () => String,
        on: () => undefined,
        off: () => undefined,
        release: () => undefined,
        query: async (q) => {
          if (typeof q !== "string") poolPgBound.push([q.text, q.values]);
          return { rows: [], rowCount: 0 };
        },
      }),
    });
    const poolMysqlBound: unknown[] = [];
    const poolMysql = mysqlSend({
      getConnection: async () => ({
        release: () => undefined,
        destroy: () => undefined,
        query: async (q) => {
          if (typeof q !== "string") poolMysqlBound.push([q.sql, q.values]);
          return [[{ ok: 1 }]] as [unknown];
        },
      }),
    });
    const poolBytes1 = Uint8Array.of(7);
    const poolQ1 = { sql: "SELECT $1, $2", params: ["a", poolBytes1] };
    const p1 = poolPg([poolQ1]);
    poolQ1.sql = "DROP TABLE x";
    poolQ1.params[0] = "z";
    poolBytes1[0] = 99;
    await p1;
    expect(poolPgBound).toEqual([["SELECT $1, $2", ["a", Uint8Array.of(7)]]]);

    const poolBytes2 = Uint8Array.of(8);
    Object.assign(poolBytes2, { valueOf: () => poolBytes2.buffer });
    const poolQ2 = { sql: "SELECT ?, ?", params: ["b", poolBytes2] };
    const p2 = poolMysql([poolQ2]);
    poolQ2.sql = "DROP TABLE x";
    poolQ2.params[0] = "z";
    poolBytes2[0] = 99;
    await p2;
    expect(poolMysqlBound).toEqual([["SELECT ?, ?", ["b", Buffer.from([8])]]]);

    // A detached ArrayBuffer rejects before acquiring a MySQL pool connection.
    const ab = new ArrayBuffer(2);
    const detached = new Uint8Array(ab);
    structuredClone(ab, { transfer: [ab] });
    const connectsBeforeDetached = connects;
    await expect(
      mysqlPool([{ sql: "UPDATE t SET b = ?", params: [detached] }])
    ).rejects.toThrow(TypeError);
    expect(connects).toBe(connectsBeforeDetached);

    pgBound.length = 0;
    const multiPg1 = { sql: "SELECT $1", params: ["first"] };
    const multiPg2 = { sql: "SELECT $1", params: ["second"] };
    const p3 = pgDirect([multiPg1, multiPg2]);
    multiPg1.sql = "EVIL";
    multiPg1.params[0] = "mutated";
    multiPg2.sql = "EVIL";
    multiPg2.params[0] = "mutated";
    await p3;
    expect(pgBound).toEqual([
      ["SELECT $1", ["first"]],
      ["SELECT $1", ["second"]],
    ]);

    mysqlBound.length = 0;
    const multiMy1 = { sql: "SELECT ?", params: ["first"] };
    const multiMy2 = { sql: "SELECT ?", params: ["second"] };
    const p4 = mysqlDirect([multiMy1, multiMy2]);
    multiMy1.sql = "EVIL";
    multiMy1.params[0] = "mutated";
    multiMy2.sql = "EVIL";
    multiMy2.params[0] = "mutated";
    await p4;
    expect(mysqlBound).toEqual([
      ["SELECT ?", ["first"]],
      ["SELECT ?", ["second"]],
    ]);
  });
});

test("Neon answers one statement alone and several as one transaction", async () => {
  const asked: unknown[] = [];
  const types = { getTypeParser: () => (text: string) => `parsed ${text}` };
  const send = neonHttpSend(
    {
      query: (sql, params, options) => {
        const parse = (oid: number, format?: string) =>
          options.types.getTypeParser(oid, format)("x");
        asked.push([
          sql,
          params,
          parse(1114),
          parse(23),
          parse(1114, "binary"),
        ]);
        return Promise.resolve({ rows: [{ n: 1 }], rowCount: 1 });
      },
      transaction: async (queries) => {
        asked.push(queries.length);
        return [
          { rows: [], rowCount: null },
          { rows: [], rowCount: 2 },
        ];
      },
    },
    types
  );
  expect(await send([read])).toEqual([{ rows: [{ n: 1 }], rowCount: 1 }]);
  // The instant stays text; every other value is the client's to parse.
  expect(asked).toEqual([["SELECT 1", [], "x", "parsed x", "parsed x"]]);
  expect(await send([read, write])).toEqual([
    { rows: [], rowCount: null },
    { rows: [], rowCount: 2 },
  ]);
  expect(asked.at(-1)).toBe(2);

  // Synchronous failure in `sql.query()` rejects asynchronously like every `Send`.
  const failing = neonHttpSend(
    {
      query: () => {
        throw new Error("sync neon failure");
      },
      transaction: async () => [],
    },
    types
  );
  const promise = failing([read]);
  await expect(promise).rejects.toThrow("sync neon failure");
});
