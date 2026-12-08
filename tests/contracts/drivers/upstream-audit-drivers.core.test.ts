import { EventEmitter } from "node:events";
import vm from "node:vm";
import { normalizeDriverError } from "@drivers/error-mapping";
import { PgDriver } from "@drivers/pg";
import { vibormTypes } from "@drivers/postgres";
import {
  parseDatabaseUrl,
  systemRootAsVerifyFull,
} from "@drivers/shared/driver-options";
import { parseMySQLUrl } from "@drivers/shared/mysql-utils";
import {
  convertValueForSQLite,
  isSQLiteBinaryValue,
} from "@drivers/shared/sqlite-utils";
import {
  CheckConstraintError,
  NotNullConstraintError,
  QueryError,
  TransactionError,
  UniqueConstraintError,
} from "@errors";
import v from "@validation/primitives/v";
import {
  isArrayBuffer,
  isDate,
  isPlainPrototype,
  isUint8Array,
} from "@validation/value-guards";
import { describe, expect, test } from "vitest";

describe("upstream ORM audit — pure driver, URL, error-mapping & cross-realm contracts (F-06, F-14, F-16, F-20, F-26, F-28..F-30, F-34, F-35, F-37)", () => {
  // F-14
  test("F-14: empty-host DSNs work across parseMySQLUrl, systemRootAsVerifyFull, parseDatabaseUrl & PgDriver without leaking passwords", () => {
    expect(
      parseMySQLUrl("mysql://user:pw@/mydb?socketPath=/tmp/m.sock")
    ).toEqual({
      database: "mydb",
      user: "user",
      password: "pw",
      socketPath: "/tmp/m.sock",
    });
    expect(parseMySQLUrl("mysql:///mydb")).toEqual({ database: "mydb" });
    expect(
      systemRootAsVerifyFull("postgres://user@/mydb?sslrootcert=system")
    ).toBe("postgres://user@/mydb?sslmode=verify-full");
    expect(parseDatabaseUrl("postgres://user@/mydb")?.emptyHost).toBe(true);

    // Invalid URLs must NOT leak embedded passwords into error messages.
    try {
      parseMySQLUrl("mysql://admin:supersecret@:badport/db");
      expect.unreachable("should have thrown TypeError");
    } catch (error) {
      expect(error).toBeInstanceOf(TypeError);
      expect((error as Error).message).toBe("Invalid URL");
      expect((error as Error).message).not.toContain("supersecret");
    }

    const pgDriver = new PgDriver({
      databaseUrl: "postgres://user@/mydb?sslrootcert=system",
      options: { database: "otherdb" },
    });
    const config = (
      pgDriver as unknown as {
        _p: { c: { connectionString?: string; database?: string } };
      }
    )._p.c;
    expect(config.connectionString).toBe(
      "postgres://user@/otherdb?sslmode=verify-full"
    );
    expect(config.database).toBe("otherdb");
  });

  // F-16, F-28, F-29, F-30
  test("F-16/F-28/F-29/F-30: error mapping covers real MySQL 1263/1364/1586, PlanetScale Vitess forgery, SQLite PK, MariaDB 4025 & CHECK constraint names", () => {
    const e1263 = normalizeDriverError(
      Object.assign(
        new Error(
          "Column set to default value; NULL supplied to NOT NULL column 'email' at row 1"
        ),
        { errno: 1263, code: "ER_WARN_NULL_TO_NOTNULL" }
      ),
      { driverName: "mysql2", dialect: "mysql" }
    );
    expect(e1263).toBeInstanceOf(NotNullConstraintError);
    expect(e1263.prismaCode).toBe("P2011");
    expect(e1263.meta.columns).toEqual(["email"]);

    const e1364 = normalizeDriverError(
      Object.assign(new Error("Field 'name' doesn't have a default value"), {
        errno: 1364,
        code: "ER_NO_DEFAULT_FOR_FIELD",
      }),
      { driverName: "mysql2", dialect: "mysql" }
    );
    expect(e1364).toBeInstanceOf(NotNullConstraintError);
    expect(e1364.meta.columns).toEqual(["name"]);

    const forged = normalizeDriverError(
      Object.assign(
        new Error(
          "Duplicate entry 'x' for key 'evil.fake' for key 'users.users_email_key'"
        ),
        { errno: 1586, code: "ER_DUP_ENTRY_WITH_KEY_NAME" }
      ),
      { driverName: "mysql2", dialect: "mysql" }
    );
    expect(forged).toBeInstanceOf(UniqueConstraintError);
    expect(forged.meta.table).toBe("users");
    expect(forged.meta.constraint).toBe("users_email_key");

    // Vitess / PlanetScale appends SQL + BindVars in `during query: ...` after the real key.
    const vitessForged = normalizeDriverError(
      Object.assign(
        new Error(
          "target: app.0.primary: vttablet: rpc error: code = AlreadyExists desc = Duplicate entry 'x' for key 'users.users_email_key' (errno 1062) (sqlstate 23000) during query: insert into users (email) values ('x\\' for key \\'evil.fake\\' (errno 1062) (sqlstate 23000)')"
        ),
        { code: "ALREADY_EXISTS" }
      ),
      { driverName: "planetscale", dialect: "mysql" }
    );
    expect(vitessForged).toBeInstanceOf(UniqueConstraintError);
    expect(vitessForged.meta.table).toBe("users");
    expect(vitessForged.meta.constraint).toBe("users_email_key");

    const pkErr = normalizeDriverError(
      Object.assign(new Error("PRIMARY KEY constraint failed: items.id"), {
        code: "SQLITE_CONSTRAINT_PRIMARYKEY",
      }),
      { driverName: "sqlite3", dialect: "sqlite" }
    );
    expect(pkErr).toBeInstanceOf(UniqueConstraintError);
    expect(pkErr.meta.columns).toEqual(["id"]);

    const mariaCheck = normalizeDriverError(
      Object.assign(
        new Error("CONSTRAINT `price_positive` failed for `app`.`items`"),
        { errno: 4025 }
      ),
      { driverName: "mysql2", dialect: "mysql" }
    );
    expect(mariaCheck).toBeInstanceOf(CheckConstraintError);
    expect(mariaCheck.meta.constraint).toBe("price_positive");

    const sqliteErrorNotCheck = normalizeDriverError(
      Object.assign(new Error("syntax error near 'CHECK constraint failed'"), {
        code: "SQLITE_ERROR",
      }),
      { driverName: "sqlite3", dialect: "sqlite" }
    );
    expect(sqliteErrorNotCheck).toBeInstanceOf(QueryError);
    expect(sqliteErrorNotCheck).not.toBeInstanceOf(CheckConstraintError);

    const pgNotSqliteMessage = normalizeDriverError(
      new Error("CHECK constraint failed: something"),
      { driverName: "pg", dialect: "postgresql" }
    );
    expect(pgNotSqliteMessage).toBeInstanceOf(QueryError);
    expect(pgNotSqliteMessage).not.toBeInstanceOf(CheckConstraintError);
  });

  // F-26
  test("F-26: cross-realm objects, Dates, Uint8Arrays and ArrayBuffers pass guards while non-plain null-proto chains are rejected", () => {
    const vmObj = vm.runInNewContext("({ a: 1, nested: { b: 'ok' } })");
    const vmDate = vm.runInNewContext("new Date('2026-01-15T10:00:00.000Z')");
    const vmBytes = vm.runInNewContext("new Uint8Array([1, 2, 3])");
    const vmBuf = vm.runInNewContext("new ArrayBuffer(4)");

    expect(isPlainPrototype(vmObj)).toBe(true);
    expect(isPlainPrototype(Object.create(null))).toBe(true);
    expect(isPlainPrototype(Object.create(Object.create(null)))).toBe(false);
    expect(
      isPlainPrototype(
        Object.create(Object.assign(Object.create(null), { inherited: 1 }))
      )
    ).toBe(false);
    expect(v.json()["~standard"].validate(vmObj)).toEqual({
      value: { a: 1, nested: { b: "ok" } },
    });
    expect(isDate(vmDate)).toBe(true);
    expect(isDate({})).toBe(false);
    expect(isDate([])).toBe(false);
    expect(isUint8Array(vmBytes)).toBe(true);
    expect(isArrayBuffer(vmBuf)).toBe(true);
    expect(isArrayBuffer(vmBytes)).toBe(false);
    expect(isSQLiteBinaryValue(vmBuf)).toBe(true);
    expect(isSQLiteBinaryValue(vmBytes)).toBe(true);
    expect(convertValueForSQLite(vmDate)).toBe("2026-01-15T10:00:00.000Z");
  });

  // F-06
  test("F-06: PgDriver immediately releases a dead PoolClient during a hanging callback", async () => {
    const releases: unknown[][] = [];
    const client = Object.assign(new EventEmitter(), {
      query: async () => ({ rows: [], rowCount: 0, command: "BEGIN" }),
      release: (...args: unknown[]) => {
        releases.push(args);
      },
    });
    const pool = Object.assign(new EventEmitter(), {
      connect: async () => client,
      query: async () => ({ rows: [], rowCount: 0, command: "SELECT" }),
      end: async () => undefined,
    });
    const driver = new PgDriver({ pool: pool as never });
    const dropError = Object.assign(new Error("terminating connection"), {
      code: "57P01",
    });

    let resumeCallback!: () => void;
    const txPromise = driver.withTransaction(async () => {
      await new Promise<void>((resolve) => {
        resumeCallback = resolve;
      });
    });

    await new Promise((r) => setTimeout(r, 15));
    expect(releases).toHaveLength(0);

    client.emit("error", dropError);
    expect(releases).toEqual([[dropError]]);

    resumeCallback();
    await expect(txPromise).rejects.toThrow();
    expect(releases).toHaveLength(1);
  });

  // F-20
  test("F-20: PgDriver.transaction() rejects when COMMIT returns command ROLLBACK without destroying the healthy connection", async () => {
    const releases: unknown[][] = [];
    const client = Object.assign(new EventEmitter(), {
      query: async (stmt: string) => ({
        rows: [],
        rowCount: 0,
        command: stmt === "COMMIT" ? "ROLLBACK" : stmt,
      }),
      release: (...args: unknown[]) => {
        releases.push(args);
      },
    });
    const pool = Object.assign(new EventEmitter(), {
      connect: async () => client,
      query: async () => ({ rows: [], rowCount: 0, command: "SELECT" }),
      end: async () => undefined,
    });
    const driver = new PgDriver({ pool: pool as never });
    await expect(
      driver.withTransaction(async () => "ok")
    ).rejects.toBeInstanceOf(TransactionError);
    expect(releases).toEqual([[]]);
  });

  // F-34 & F-35
  test("F-34 & F-35: postgres.js timestamp serializer formats extended years (>= 10000) and BC eras", () => {
    const serialize = vibormTypes.timestamp!.serialize!;
    expect(serialize(new Date("+010000-01-01T00:00:00.000Z"))).toBe(
      "10000-01-01T00:00:00.000Z"
    );
    expect(serialize(new Date("0000-06-15T12:00:00.000Z"))).toBe(
      "0001-06-15T12:00:00.000Z BC"
    );
    expect(serialize(new Date("-000001-03-10T08:00:00.000Z"))).toBe(
      "0002-03-10T08:00:00.000Z BC"
    );
  });

  // F-37
  test("F-37: PgDriver validateConnection discards both errored and hung sockets via probe timeout", async () => {
    const probed: string[] = [];
    const releases: unknown[][] = [];
    let connects = 0;
    const hung = Object.assign(new EventEmitter(), {
      query: (q: string | { text: string }) => {
        const text = typeof q === "string" ? q : q.text;
        probed.push(`hung:${text}`);
        return new Promise(() => {
          /* intentionally never settles to simulate a hung TCP socket */
        });
      },
      release: (...args: unknown[]) => releases.push(["hung", ...args]),
    });
    const stale = Object.assign(new EventEmitter(), {
      query: async (q: string | { text: string }) => {
        const text = typeof q === "string" ? q : q.text;
        probed.push(`stale:${text}`);
        throw new Error("Connection terminated unexpectedly");
      },
      release: (...args: unknown[]) => releases.push(["stale", ...args]),
    });
    const healthy = Object.assign(new EventEmitter(), {
      query: async (q: string | { text: string }) => {
        const text = typeof q === "string" ? q : q.text;
        probed.push(`healthy:${text}`);
        return { rows: [{ ok: 1 }], rowCount: 1, command: "SELECT" };
      },
      release: (...args: unknown[]) => releases.push(["healthy", ...args]),
    });
    const pool = Object.assign(new EventEmitter(), {
      connect: async () => {
        connects += 1;
        return connects === 1 ? hung : connects === 2 ? stale : healthy;
      },
      query: async () => ({ rows: [], rowCount: 0, command: "SELECT" }),
      end: async () => undefined,
    });

    const driver = new PgDriver({
      pool: pool as never,
      validateConnection: { timeoutMs: 25 },
    });
    const res = await driver._executeRaw("SELECT 1 AS ok");
    expect(res.rows).toEqual([{ ok: 1 }]);
    expect(probed).toEqual([
      "hung:SELECT 1",
      "stale:SELECT 1",
      "healthy:SELECT 1",
      "healthy:SELECT 1 AS ok",
    ]);
    expect(releases[0]?.[0]).toBe("hung");
    expect(releases[0]?.[1]).toBeInstanceOf(Error);
    expect(releases[1]?.[0]).toBe("stale");
    expect(releases[1]?.[1]).toBeInstanceOf(Error);
  });

  test("F-37: PgDriver validateConnection catches async client 'error' events during probe without crashing", async () => {
    const releases: unknown[][] = [];
    let connects = 0;
    const crashing = Object.assign(new EventEmitter(), {
      query: () =>
        new Promise(() => {
          // Emit a socket-level 'error' event while SELECT 1 is in flight.
          queueMicrotask(() => {
            crashing.emit("error", new Error("ECONNRESET during probe"));
          });
        }),
      release: (...args: unknown[]) => releases.push(["crashing", ...args]),
    });
    const healthy = Object.assign(new EventEmitter(), {
      query: async () => ({
        rows: [{ ok: 2 }],
        rowCount: 1,
        command: "SELECT",
      }),
      release: (...args: unknown[]) => releases.push(["healthy", ...args]),
    });
    const pool = Object.assign(new EventEmitter(), {
      connect: async () => {
        connects += 1;
        return connects === 1 ? crashing : healthy;
      },
      query: async () => ({ rows: [], rowCount: 0, command: "SELECT" }),
      end: async () => undefined,
    });

    const driver = new PgDriver({
      pool: pool as never,
      validateConnection: { timeoutMs: 250 },
    });
    const res = await driver._executeRaw("SELECT 2 AS ok");
    expect(res.rows).toEqual([{ ok: 2 }]);
    expect(releases[0]?.[0]).toBe("crashing");
    expect(releases[0]?.[1]).toBeInstanceOf(Error);
    expect(crashing.listenerCount("error")).toBe(0);
    expect(healthy.listenerCount("error")).toBe(0);
  });
});
