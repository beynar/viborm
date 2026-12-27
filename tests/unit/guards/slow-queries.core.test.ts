/**
 * `slowQueries()` on in-memory SQLite, with the clock the core times units
 * by in the test's hands: what is reported, and that a reporter cannot fail
 * or hold the query it reports.
 */

import { createClient } from "@client/client";
import { SQLite3Driver } from "@drivers/sqlite3";
import { ClientInitializationError } from "@errors";
import { s } from "@schema";
import { type SlowQueryEvent, slowQueries } from "@src/guards";
import { sql } from "@src/index";
import { failure } from "@tests/fixtures/failure";
import { syncLiveSchema } from "@tests/fixtures/sync-schema";
import { afterEach, describe, expect, test, vi } from "vitest";

const user = s.model({ id: s.string().id(), name: s.string() });

/** A driver whose every statement takes `took` milliseconds of the clock. */
class TimedDriver extends SQLite3Driver {
  took = 0;
  protected override execute<T>(...sent: Parameters<SQLite3Driver["execute"]>) {
    vi.setSystemTime(Date.now() + this.took);
    return super.execute<T>(...sent);
  }
  protected override executeRaw<T>(
    ...sent: Parameters<SQLite3Driver["executeRaw"]>
  ) {
    vi.setSystemTime(Date.now() + this.took);
    return super.executeRaw<T>(...sent);
  }
}

const ignore = () => undefined;

const opened: { $disconnect(): Promise<void> }[] = [];

async function open() {
  const driver = new TimedDriver({ dataDir: ":memory:" });
  const base = createClient({ schema: { user }, driver });
  await syncLiveSchema(base);
  opened.push(base);
  // Only `Date`: the driver's own timers and microtasks stay real.
  vi.useFakeTimers({ toFake: ["Date"], now: 0 });
  return { base, driver };
}

afterEach(async () => {
  vi.useRealTimers();
  for (const base of opened.splice(0)) await base.$disconnect();
});

describe("what is reported", () => {
  test("a statement that took `over` or more, and no faster one", async () => {
    const { base, driver } = await open();
    const events: SlowQueryEvent[] = [];
    const db = base.$extends(
      slowQueries({ over: 200, report: (event) => events.push(event) })
    );

    driver.took = 199;
    await db.user.findMany();
    expect(events).toEqual([]);

    driver.took = 200;
    await db.user.findMany({ where: { name: "Ada" } });
    expect(events).toEqual([
      {
        durationMs: 200,
        sql: expect.stringContaining("SELECT"),
        driver: driver.driverName,
        model: "user",
        operation: "findMany",
        failed: false,
      },
    ]);
    // The text sent, never the caller's values.
    expect(events[0]?.sql).not.toContain("Ada");
    expect(Object.isFrozen(events[0])).toBe(true);
  });

  test("over: 0 reports every statement", async () => {
    const { base } = await open();
    const report = vi.fn();
    await base.$extends(slowQueries({ over: 0, report })).user.count();
    expect(report).toHaveBeenCalledTimes(1);
  });

  test('a raw statement, whose model is "$raw"', async () => {
    const { base, driver } = await open();
    const report = vi.fn();
    const db = base.$extends(slowQueries({ over: 5, report }));
    driver.took = 7;
    await db.$queryRaw(sql`SELECT ${1} AS one`);
    await db.$executeRawUnsafe("DELETE FROM user WHERE id = 'none'");
    expect(report.mock.calls.map(([event]) => event)).toEqual([
      {
        durationMs: 7,
        sql: expect.stringContaining("SELECT"),
        driver: driver.driverName,
        model: "$raw",
        operation: "$queryRaw",
        failed: false,
      },
      expect.objectContaining({
        sql: "DELETE FROM user WHERE id = 'none'",
        model: "$raw",
        operation: "$executeRawUnsafe",
      }),
    ]);
  });

  test("a slow statement that failed, whose own error the call throws", async () => {
    const { base, driver } = await open();
    const report = vi.fn();
    const db = base.$extends(slowQueries({ over: 5, report }));
    driver.took = 9;
    const unextended = await failure(
      base.$queryRawUnsafe("SELECT * FROM nowhere")
    );
    const error = await failure(db.$queryRawUnsafe("SELECT * FROM nowhere"));
    expect(String(error)).toBe(String(unextended));
    expect(report).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        durationMs: 9,
        sql: "SELECT * FROM nowhere",
        failed: true,
      })
    );
  });

  test("the configuration read when it was made, not later", async () => {
    const { base } = await open();
    const report = vi.fn();
    const config = { over: 0, report };
    const db = base.$extends(slowQueries(config));
    config.over = 1000;
    await db.user.count();
    expect(report).toHaveBeenCalledTimes(1);
  });
});

describe("a reporter never fails or holds the query", () => {
  const thrown = new Error("the logger is down");
  const failing = {
    throws: () => {
      throw thrown;
    },
    rejects: () => Promise.reject(thrown),
  };

  test.each(["throws", "rejects"] as const)("one that %s", async (how) => {
    const { base } = await open();
    const onError = vi.fn();
    const db = base.$extends(
      slowQueries({ over: 0, report: failing[how], onError })
    );
    await db.user.create({ data: { id: "u1", name: "Ada" } });
    expect(await base.user.count()).toBe(1);
    await vi.waitFor(() => expect(onError).toHaveBeenCalled());
    expect(onError).toHaveBeenCalledWith(
      thrown,
      expect.objectContaining({ model: "user", operation: "create" })
    );
  });

  test.each([
    "throws",
    "rejects",
  ] as const)("one that %s, with no onError, or an onError that fails too", async (how) => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      const { base } = await open();
      for (const onError of [undefined, failing.throws, failing.rejects])
        expect(
          await base
            .$extends(slowQueries({ over: 0, report: failing[how], onError }))
            .user.count()
        ).toBe(0);
      // A rejection nobody handles is announced after the microtasks.
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });

  test("one that never settles", async () => {
    const { base } = await open();
    const db = base.$extends(
      slowQueries({ over: 0, report: () => new Promise(() => undefined) })
    );
    expect(await db.user.count()).toBe(0);
  });

  test("a class-instance config keeps its prototype report and onError methods bound", async () => {
    const { base } = await open();
    class Reporter {
      over = 0;
      readonly #seen: SlowQueryEvent[] = [];
      readonly #errors: unknown[] = [];
      report(event: SlowQueryEvent) {
        this.#seen.push(event);
        if (this.#seen.length === 2) throw thrown;
      }
      onError(error: unknown) {
        this.#errors.push(error);
      }
      snapshot() {
        return { seen: this.#seen, errors: this.#errors };
      }
    }
    const config = new Reporter();
    const db = base.$extends(slowQueries(config));
    await db.user.count();
    await db.user.count();
    await vi.waitFor(() => expect(config.snapshot().seen).toHaveLength(2));
    await vi.waitFor(() => expect(config.snapshot().errors).toEqual([thrown]));
  });
});

test.each<[string, unknown, string]>([
  ["nothing", undefined, "takes an object"],
  ["an unknown option", { over: 1, report: ignore, sql: true }, '"sql"'],
  [
    "a symbol option",
    { over: 1, report: ignore, [Symbol("extra")]: true },
    "unknown option",
  ],
  ["no over", { report: ignore }, "over must be"],
  ["a negative over", { over: -1, report: ignore }, "over must be"],
  ["an infinite over", { over: 1 / 0, report: ignore }, "over must be"],
  ["an over that is no number", { over: "1", report: ignore }, "over must be"],
  ["no report", { over: 1 }, "report must be a function"],
  [
    "an onError that is no function",
    { over: 1, report: ignore, onError: true },
    "onError must be a function",
  ],
])("slowQueries() refuses %s when it is made", (_, config, message) => {
  const make = () => Reflect.apply(slowQueries, undefined, [config]);
  expect(make).toThrow(ClientInitializationError);
  expect(make).toThrow(message);
});
