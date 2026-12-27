/**
 * `viborm/postgres/stream`, in two parts.
 *
 * The contracts below run over a scripted PGlite: what a stream refuses, when
 * it refuses it, and the exact statements it sends. {@link runStreamBehavior}
 * is what a real server has to answer; `tests/providers/local/pglite-stream.test.ts`
 * and `tests/providers/docker/{pg,postgres}-stream.test.ts` run it on PGlite,
 * node-postgres and postgres.js.
 */

import { MemoryCache } from "@cache/drivers/memory";
import { cache } from "@cache/exports";
import { createClient } from "@client/client";
import type { AnyDriver } from "@drivers";
import { BigQueryDriver } from "@drivers/bigquery";
import { MySQL2Driver } from "@drivers/mysql2";
import { NeonHTTPDriver } from "@drivers/neon-http";
import { PGliteDriver } from "@drivers/pglite";
import { SQLite3Driver } from "@drivers/sqlite3";
import {
  FeatureNotSupportedError,
  PendingOperationError,
  VibORMError,
} from "@errors";
import { s } from "@schema";
import {
  args,
  around,
  call,
  extension,
  fields,
  oneOf,
  raw,
  rule,
  sql,
  statement,
  text,
  unit,
} from "@src/index";
import {
  type StreamOptions,
  stream,
  streamBatches,
} from "@src/postgres/stream";
import { softDelete } from "@src/soft-delete";
import { syncLiveSchema } from "@tests/fixtures/sync-schema";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  expectTypeOf,
  test,
} from "vitest";

const author = s
  .model({
    id: s.int().id(),
    name: s.string(),
    posts: s.toMany(() => post),
  })
  .map("stream_authors");
const post = s
  .model({
    id: s.int().id(),
    title: s.string(),
    kind: s.string(),
    score: s.decimal({ precision: 10, scale: 2 }),
    createdAt: s.dateTime(),
    deletedAt: s.dateTime().nullable(),
    authorId: s.int(),
    author: s
      .toOne(() => author)
      .fields("authorId")
      .references("id"),
  })
  .map("stream_posts");
const event = s
  .model({ id: s.int().id(), payload: s.string() })
  .map("stream_events");
const place = s
  .model({ id: s.int().id(), embedding: s.vector().dimension(3) })
  .map("stream_places");

/** What a database VibORM only reads accepts too. */
const reading = s.model({ id: s.int() }).readOnly();

const schema = { author, post, event };

const collect = async <T>(rows: AsyncIterable<T>): Promise<T[]> => {
  const all: T[] = [];
  for await (const row of rows) all.push(row);
  return all;
};

/** What `run` throws, now or as a rejection. */
const failureOf = async (run: () => unknown): Promise<unknown> => {
  try {
    await run();
  } catch (error) {
    return error;
  }
  throw new Error("expected a failure");
};

const settleTimers = () => new Promise((resolve) => setTimeout(resolve, 5));

/** Records every operation, transaction and statement unit as it starts and ends. */
const recorder = (log: string[]) =>
  extension(
    "recorder",
    unit(
      async (u, next) => {
        const name =
          u.kind === "statement" ? text(u)?.split(" ")[0] : u.operation;
        log.push(`${u.kind} ${name}`);
        const end = await next();
        if (u.kind !== "statement") log.push(`${u.kind} ${end.status}`);
      },
      ["operation", "transaction", "statement"]
    )
  );

// =============================================================================
// CONTRACTS OVER A SCRIPTED DATABASE
// =============================================================================

const FETCH = /^FETCH FORWARD (\d+)/;
const CURSOR_NAME = /"viborm_stream_\d+"/g;
const SELECT = /^SELECT /;
const LABELED = /^DECLARE cursor NO SCROLL CURSOR FOR \/\* stream \*\/ SELECT /;

/** A PGlite that answers each FETCH with the next rows of `rows`. */
function scripted(rows: number) {
  const log: string[] = [];
  const params: unknown[][] = [];
  const failing: { on?: string; error?: Error } = {};
  let sent = 0;
  const query = async (statementText: string, values?: unknown[]) => {
    const shown = statementText.replace(CURSOR_NAME, "cursor");
    log.push(shown);
    params.push(values ?? []);
    if (failing.on !== undefined && shown.startsWith(failing.on))
      throw failing.error;
    const size = Number(FETCH.exec(statementText)?.[1] ?? 0);
    const count = Math.min(size, rows - sent);
    const page = Array.from({ length: count }, (_, index) => ({
      id: sent + index + 1,
      payload: `event ${sent + index + 1}`,
    }));
    sent += count;
    return { rows: page, affectedRows: 0 };
  };
  const transaction = async (body: (tx: object) => Promise<unknown>) => {
    log.push("BEGIN");
    try {
      const value = await body({ query });
      log.push("COMMIT");
      return value;
    } catch (error) {
      log.push("ROLLBACK");
      throw error;
    }
  };
  const driver = new PGliteDriver({ client: { query, transaction } as never });
  return { db: createClient({ schema, driver }), driver, failing, log, params };
}

const DECLARE =
  'DECLARE cursor NO SCROLL CURSOR FOR SELECT "q0"."id", "q0"."payload" FROM "public"."stream_events" AS "q0"';

describe("viborm/postgres/stream: the statements of a stream", () => {
  test("a standalone stream is one transaction, which closes its own cursor", async () => {
    const { db, log, params } = scripted(5);
    const rows = await collect(
      stream(
        db.event.findMany({
          select: { id: true, payload: true },
          where: { id: { gt: 0 } },
          orderBy: { id: "asc" },
        }),
        { batch: 2 }
      )
    );
    expect(rows.map(({ id }) => id)).toEqual([1, 2, 3, 4, 5]);
    expect(log).toEqual([
      "BEGIN",
      `${DECLARE} WHERE "q0"."id" > $1 ORDER BY "q0"."id" ASC`,
      "FETCH FORWARD 2 FROM cursor",
      "FETCH FORWARD 2 FROM cursor",
      "FETCH FORWARD 2 FROM cursor",
      "COMMIT",
    ]);
    // The SELECT's values stay bound parameters of the DECLARE.
    expect(params[0]).toEqual([0]);
  });

  test("a last batch that is full is followed by one empty FETCH, which yields nothing", async () => {
    const { db, log } = scripted(4);
    const batches = await collect(
      streamBatches(db.event.findMany(), { batch: 2 })
    );
    expect(batches.map((rows) => rows.length)).toEqual([2, 2]);
    expect(log.filter((sent) => FETCH.test(sent))).toHaveLength(3);
  });

  test("500 rows a batch by default", async () => {
    const { db, log } = scripted(1);
    await collect(stream(db.event.findMany()));
    expect(log).toContain("FETCH FORWARD 500 FROM cursor");
  });

  test("reads the next batch only once it is asked for", async () => {
    const { db, log } = scripted(6);
    const batches = streamBatches(db.event.findMany(), { batch: 2 });
    expect(log).toEqual([]);
    await batches.next();
    await settleTimers();
    expect(log.filter((sent) => FETCH.test(sent))).toHaveLength(1);
    await batches.next();
    await settleTimers();
    expect(log.filter((sent) => FETCH.test(sent))).toHaveLength(2);
    await batches.return?.();
    expect(log.at(-1)).toBe("COMMIT");
  });

  test("a stream never iterated, or left before its first row, sends nothing", async () => {
    const { db, log } = scripted(6);
    const operation = db.event.findMany();
    const rows = stream(operation);
    await settleTimers();
    await rows.return?.();
    expect(await rows.next()).toEqual({ done: true, value: undefined });
    expect(log).toEqual([]);
    // It was still this operation's one run.
    expect(await failureOf(() => operation)).toBeInstanceOf(
      PendingOperationError
    );
  });

  test("in the caller's transaction the cursor is closed, and the transaction is not", async () => {
    const { db, log } = scripted(6);
    await db.$transaction(async (tx) => {
      for await (const _ of stream(tx.event.findMany(), { batch: 2 })) break;
      expect(log.slice(2)).toEqual([
        "FETCH FORWARD 2 FROM cursor",
        "CLOSE cursor",
      ]);
      await tx.event.findMany();
    });
    expect(log.at(-1)).toBe("COMMIT");
    expect(log.filter((sent) => sent === "BEGIN")).toHaveLength(1);
  });

  test("a FETCH that fails rejects the row asked for, and rolls back", async () => {
    const { db, log, failing } = scripted(6);
    const rows = stream(db.event.findMany(), { batch: 2 });
    await rows.next();
    await rows.next();
    failing.on = "FETCH";
    failing.error = new Error("disk full");
    await expect(rows.next()).rejects.toMatchObject({ name: "QueryError" });
    expect(log.at(-1)).toBe("ROLLBACK");
    expect(await rows.next()).toEqual({ done: true, value: undefined });
  });

  test("a failed CLOSE never replaces what the loop threw", async () => {
    const { db, failing } = scripted(6);
    failing.on = "CLOSE";
    failing.error = new Error("close failed");
    const thrown = new Error("the loop's own");
    const seen = await failureOf(() =>
      db.$transaction(async (tx) => {
        for await (const _ of stream(tx.event.findMany(), { batch: 2 }))
          throw thrown;
      })
    );
    expect(seen).toBe(thrown);
  });

  test("a COMMIT that fails is told to a loop that left on its own", async () => {
    const { db, driver, failing } = scripted(2);
    const commit = new Error("commit failed");
    const client: unknown = Reflect.get(driver, "client");
    Reflect.set(client as object, "transaction", async (body: never) => {
      await (body as (tx: unknown) => Promise<unknown>)(client);
      throw commit;
    });
    failing.on = undefined;
    const leave = async () => {
      for await (const _ of stream(db.event.findMany(), { batch: 2 })) break;
    };
    const told = await failureOf(leave);
    expect(told).toBeInstanceOf(VibORMError);
    const thrown = new Error("the loop's own");
    const rows = stream(db.event.findMany(), { batch: 2 });
    await rows.next().catch(() => undefined);
    await expect(rows.throw?.(thrown)).rejects.toBe(thrown);
  });

  test("the operation unit is open from the first row asked for until the stream ends", async () => {
    const { db, log: _ } = scripted(3);
    const log: string[] = [];
    const observed = db.$extends(recorder(log));
    const batches = streamBatches(observed.event.findMany(), { batch: 2 });
    expect(log).toEqual([]);
    await batches.next();
    expect(log).toEqual([
      "operation findMany",
      "transaction findMany",
      "statement DECLARE",
      "statement FETCH",
    ]);
    await batches.return?.();
    expect(log.slice(4)).toEqual(["transaction success", "operation success"]);
  });

  test("a rewriting unit is handed the SELECT, once, and never a FETCH", async () => {
    const { db, log } = scripted(3);
    const handed: string[] = [];
    const rewriting = db.$extends(
      extension(
        "label",
        unit(
          (u, next) => {
            const select = statement(u);
            if (select === undefined) return next();
            handed.push(select.toStatement("$n"));
            return next(sql`${raw("/* stream */ ")}${select}`);
          },
          ["statement"],
          { rewrites: true }
        )
      )
    );
    await collect(stream(rewriting.event.findMany(), { batch: 2 }));
    expect(handed).toHaveLength(1);
    expect(handed[0]).toMatch(SELECT);
    expect(log[1]).toMatch(LABELED);
    expect(log[2]).toBe("FETCH FORWARD 2 FROM cursor");
  });
});

describe("viborm/postgres/stream: an operation runs once", () => {
  test("a streamed operation is refused everywhere else, from the call on", async () => {
    const { db, log } = scripted(3);
    const operation = db.event.findMany();
    const rows = stream(operation);
    expect(await failureOf(() => operation)).toBeInstanceOf(
      PendingOperationError
    );
    expect(await failureOf(() => stream(operation))).toBeInstanceOf(
      PendingOperationError
    );
    expect(await failureOf(() => db.$transaction([operation]))).toBeInstanceOf(
      PendingOperationError
    );
    expect(log.filter((sent) => sent.startsWith("SELECT"))).toEqual([]);
    expect(await collect(rows)).toHaveLength(3);
  });

  test("an awaited operation cannot be streamed", async () => {
    const { db } = scripted(3);
    const operation = db.event.findMany();
    await operation;
    expect(await failureOf(() => stream(operation))).toBeInstanceOf(
      PendingOperationError
    );
  });

  test("a refused stream leaves its operation unused", async () => {
    const { db } = scripted(3);
    const operation = db.event.findMany({ take: -1 });
    expect(await failureOf(() => stream(operation))).toBeInstanceOf(
      FeatureNotSupportedError
    );
    await expect(operation).resolves.toEqual([]);
  });
});

describe("viborm/postgres/stream: refusals, before anything is sent", () => {
  test.each([
    ["batch 0", { batch: 0 }],
    ["a negative batch", { batch: -1 }],
    ["a fractional batch", { batch: 1.5 }],
    ["an unsafe batch", { batch: 2 ** 53 }],
    ["batch NaN", { batch: Number.NaN }],
    ["a batch in a string", { batch: "10; DROP TABLE x" }],
    ["a signal that is none", { signal: { aborted: false } }],
    ["an unknown option", { batchSize: 10 }],
    ["an array", [10]],
    ["null", null],
    ["a number", 10],
  ])("%s", async (_name, options) => {
    const { db, log } = scripted(3);
    const failure = await failureOf(() =>
      stream(db.event.findMany(), options as StreamOptions)
    );
    expect(failure).toMatchObject({ name: "QueryError" });
    expect(String(failure)).toContain("Invalid stream options");
    expect(log).toEqual([]);
  });

  test("every operation but findMany, and what is no operation", async () => {
    const { db, log } = scripted(3);
    const where = { id: 1 };
    const refused: [string, unknown][] = [
      ["findUnique", db.event.findUnique({ where })],
      ["findFirst", db.event.findFirst()],
      ["findUnique", db.event.findUniqueOrThrow({ where })],
      ["count", db.event.count()],
      ["exist", db.event.exist({ where })],
      ["aggregate", db.event.aggregate({ _count: true })],
      ["groupBy", db.event.groupBy({ by: ["payload"] })],
      ["create", db.event.create({ data: { id: 1, payload: "" } })],
      ["update", db.event.update({ where, data: { payload: "" } })],
      ["delete", db.event.delete({ where })],
      ["deleteMany", db.event.deleteMany()],
      ["$queryRaw", db.$queryRaw`SELECT 1`],
      ["operation", Promise.resolve([])],
      ["operation", []],
      ["operation", undefined],
    ];
    for (const [verb, operation] of refused) {
      const failure = await failureOf(() => stream(operation as never));
      expect(failure).toBeInstanceOf(FeatureNotSupportedError);
      expect(String(failure)).toContain(`stream.${verb} `);
    }
    expect(log).toEqual([]);
  });

  test("a driver without a PostgreSQL cursor", async () => {
    const drivers: AnyDriver[] = [
      new NeonHTTPDriver({ databaseUrl: "postgres://u:p@localhost/db" }),
      new SQLite3Driver(),
      new MySQL2Driver({ databaseUrl: "mysql://u:p@localhost/db" }),
      new BigQueryDriver({ projectId: "p", dataset: "d", token: "t" }),
    ];
    for (const driver of drivers) {
      const db = createClient({ schema: { reading }, driver });
      const failure = await failureOf(() => stream(db.reading.findMany()));
      expect(failure).toBeInstanceOf(FeatureNotSupportedError);
      expect(String(failure)).toContain(`stream.${driver.driverName} `);
    }
  });

  test("a negative take", async () => {
    const { db, log } = scripted(3);
    const failure = await failureOf(() =>
      stream(db.event.findMany({ take: -2, orderBy: { id: "asc" } }))
    );
    expect(failure).toBeInstanceOf(FeatureNotSupportedError);
    expect(String(failure)).toContain("stream.take ");
    expect(log).toEqual([]);
  });

  test("a negative take an extension's call() writes", async () => {
    const { db } = scripted(3);
    const patched = db.$extends(
      extension(
        "last",
        call((c) => {
          if (c.operation === "findMany") c.set({ take: -1 });
        })
      )
    );
    expect(
      String(await failureOf(() => stream(patched.event.findMany())))
    ).toContain("stream.take ");
  });

  test("an extension's around(), the official cache's included", async () => {
    const { db, log } = scripted(3);
    for (const client of [
      db.$extends(
        extension(
          "timed",
          around(() => (run) => run())
        )
      ),
      db.$extends(cache({ driver: new MemoryCache() })),
    ]) {
      const failure = await failureOf(() => stream(client.event.findMany()));
      expect(failure).toBeInstanceOf(FeatureNotSupportedError);
      expect(String(failure)).toContain("stream.around ");
    }
    expect(log).toEqual([]);
  });

  test("an approximate vector search, which sends settings of its own", async () => {
    const { driver, log } = scripted(3);
    const vectors = new PGliteDriver({
      client: Reflect.get(driver, "client") as never,
      pgvector: true,
    });
    const db = createClient({ schema: { place }, driver: vectors });
    const near = (approximate: boolean) =>
      db.place.findMany({
        select: { id: true },
        orderBy: {
          embedding: {
            _distance: { to: [1, 2, 3], metric: "l2", approximate },
          },
        },
        // More than one index scan answers untuned.
        take: 100,
      });
    const failure = await failureOf(() => stream(near(true)));
    expect(failure).toBeInstanceOf(FeatureNotSupportedError);
    expect(String(failure)).toContain("stream.vectorSearch ");
    expect(log).toEqual([]);
    // An exact one is an ordinary ordered SELECT.
    expect(await collect(stream(near(false), { batch: 5 }))).toHaveLength(3);
  });

  test("arguments and extension guards refuse in the call itself", async () => {
    const { db, log } = scripted(3);
    expect(() =>
      stream(db.event.findMany({ where: { nope: 1 } } as never))
    ).toThrow("nope");
    const refusal = new Error("signed out");
    const guarded = db.$extends(
      extension(
        "guard",
        call(() => {
          throw refusal;
        })
      )
    );
    expect(
      await failureOf(() => stream(guarded.event.findMany()))
    ).toMatchObject({
      name: "QueryError",
      message: expect.stringContaining('"guard" first moment'),
    });
    expect(log).toEqual([]);
  });
});

describe("viborm/postgres/stream: AbortSignal", () => {
  test("already aborted: refused, and the operation is left unused", async () => {
    const { db, log } = scripted(3);
    const reason = new Error("gone");
    const operation = db.event.findMany();
    expect(
      await failureOf(() =>
        stream(operation, { signal: AbortSignal.abort(reason) })
      )
    ).toBe(reason);
    expect(log).toEqual([]);
    await operation;
  });

  test("aborted before the first row: nothing is sent", async () => {
    const { db, log } = scripted(3);
    const controller = new AbortController();
    const rows = stream(db.event.findMany(), { signal: controller.signal });
    controller.abort();
    await expect(rows.next()).rejects.toBe(controller.signal.reason);
    expect(log).toEqual([]);
  });

  test("aborted within a batch: no other row of it is given", async () => {
    const { db, log } = scripted(6);
    const controller = new AbortController();
    const seen: number[] = [];
    const failure = await failureOf(async () => {
      for await (const { id } of stream(db.event.findMany(), {
        batch: 3,
        signal: controller.signal,
      })) {
        seen.push(id);
        controller.abort();
      }
    });
    expect(failure).toBe(controller.signal.reason);
    expect(seen).toEqual([1]);
    expect(log.at(-1)).toBe("ROLLBACK");
  });

  test("aborted while the consumer is idle: the transaction ends at once", async () => {
    const { db, log } = scripted(6);
    const controller = new AbortController();
    const batches = streamBatches(db.event.findMany(), {
      batch: 2,
      signal: controller.signal,
    });
    await batches.next();
    controller.abort();
    await settleTimers();
    expect(log.at(-1)).toBe("ROLLBACK");
    await expect(batches.next()).rejects.toBe(controller.signal.reason);
  });

  test("a loop that aborts and leaves is not told of its own abort", async () => {
    const { db, log } = scripted(6);
    const controller = new AbortController();
    for await (const _ of streamBatches(db.event.findMany(), {
      batch: 2,
      signal: controller.signal,
    })) {
      controller.abort();
      break;
    }
    expect(log.at(-1)).toBe("ROLLBACK");
  });

  test("aborted while waiting for a connection: rejects immediately and sends no DECLARE", async () => {
    const { db, driver, log } = scripted(3);
    let releaseConnection!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseConnection = resolve;
    });
    const original = driver.withTransaction.bind(driver);
    driver.withTransaction = async (fn, options, context) => {
      await gate;
      return original(fn, options, context);
    };
    const controller = new AbortController();
    const reason = new Error("pool-wait-abort");
    const rows = stream(db.event.findMany(), {
      batch: 2,
      signal: controller.signal,
    });
    const pending = rows.next();
    await settleTimers();
    controller.abort(reason);
    // Rejects immediately even while the pool gate is still held.
    await expect(pending).rejects.toBe(reason);
    releaseConnection();
    await settleTimers();
    expect(log.some((entry) => entry.startsWith("DECLARE"))).toBe(false);
  });

  test("aborted after the last short batch: next() rejects with signal.reason", async () => {
    const { db } = scripted(2);
    const controller = new AbortController();
    const batches = streamBatches(db.event.findMany(), {
      batch: 5,
      signal: controller.signal,
    });
    const first = await batches.next();
    expect(first.done).toBe(false);
    controller.abort(new Error("after-last"));
    await expect(batches.next()).rejects.toThrow("after-last");
  });

  test("options.signal is read once during admission", async () => {
    const { db } = scripted(1);
    const controller = new AbortController();
    let reads = 0;
    const options: StreamOptions = {
      batch: 2,
      get signal() {
        reads += 1;
        return controller.signal;
      },
    };
    expect(await collect(stream(db.event.findMany(), options))).toHaveLength(1);
    expect(reads).toBe(1);
  });
});

test("viborm/postgres/stream: a row is typed as findMany's own", () => {
  const { db } = scripted(0);
  const rows = stream(
    db.post.findMany({
      select: { id: true, author: { select: { name: true } } },
    })
  );
  type Row = { id: number; author: { name: string } };
  expectTypeOf(rows).toEqualTypeOf<AsyncIterableIterator<Row>>();
  const batches = streamBatches(db.event.findMany({ select: { id: true } }));
  expectTypeOf(batches).toEqualTypeOf<
    AsyncIterableIterator<{ id: number }[]>
  >();
});

// =============================================================================
// BEHAVIOR ON A SERVER
// =============================================================================

const DAY = 86_400_000;
const START = Date.UTC(2026, 0, 1);
const EVENTS = 6000;

/**
 * The behavior every PostgreSQL provider must show. `open` answers a driver
 * of ONE connection: a stream that kept it would hang what runs next.
 */
// biome-ignore lint/suspicious/noExportsInTest: the three provider files run this one suite, and the contracts that come with it need no database.
export function runStreamBehavior(
  open: () => Promise<{
    readonly driver: AnyDriver;
    readonly dispose?: () => Promise<void>;
  }>
): void {
  const connect = (driver: AnyDriver) => createClient({ schema, driver });
  let db: ReturnType<typeof connect>;
  let dispose: (() => Promise<void>) | undefined;
  const unhandled: unknown[] = [];
  const noteUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };

  beforeAll(async () => {
    const opened = await open();
    dispose = opened.dispose;
    db = connect(opened.driver);
    await syncLiveSchema(db);
    await db.author.createMany({
      data: [1, 2, 3].map((id) => ({ id, name: `author ${id}` })),
    });
    await db.post.createMany({
      data: Array.from({ length: 23 }, (_, index) => ({
        id: index + 1,
        title: `post ${index + 1}`,
        kind: ["news", "essay", "note"][index % 3]!,
        score: `${index}.50`,
        createdAt: new Date(START + index * DAY),
        deletedAt: index % 5 === 0 ? new Date(START) : null,
        // Author 3 wrote nothing.
        authorId: (index % 2) + 1,
      })),
    });
    for (let first = 1; first <= EVENTS; first += 2000)
      await db.event.createMany({
        data: Array.from({ length: 2000 }, (_, index) => ({
          id: first + index,
          payload: "x".repeat(200),
        })),
      });
  });

  beforeEach(() => {
    unhandled.length = 0;
    process.on("unhandledRejection", noteUnhandled);
  });

  afterEach(async () => {
    await settleTimers();
    process.off("unhandledRejection", noteUnhandled);
    // biome-ignore lint/suspicious/noMisplacedAssertion: holds after every test of the suite.
    expect(unhandled).toEqual([]);
  });

  afterAll(async () => {
    await db?.$disconnect();
    await dispose?.();
  });

  const openCursors = async (client: Pick<typeof db, "$queryRaw">) => {
    const [row] = await client.$queryRaw<{
      open: number;
    }>`SELECT count(*)::int AS open FROM pg_cursors WHERE name LIKE 'viborm_stream_%'`;
    return row?.open;
  };

  test("gives the rows findMany gives, in its order, whatever the batch", async () => {
    const queries = [
      () => db.post.findMany({ orderBy: { id: "asc" } }),
      () =>
        db.post.findMany({
          where: {
            kind: { in: ["news", "note"] },
            createdAt: { gte: new Date(START + 3 * DAY) },
            author: { name: { contains: "1" } },
          },
          orderBy: { createdAt: "desc" },
        }),
      () =>
        db.post.findMany({
          select: { title: true, score: true, deletedAt: true },
          orderBy: [{ kind: "asc" }, { id: "desc" }],
        }),
      () =>
        db.post.findMany({
          include: { author: { include: { posts: { take: 2 } } } },
          orderBy: { id: "asc" },
        }),
      () =>
        db.author.findMany({
          include: {
            posts: { orderBy: { id: "desc" }, where: { id: { gt: 4 } } },
          },
          orderBy: { id: "asc" },
        }),
      () => db.post.findMany({ orderBy: { id: "asc" }, skip: 4, take: 9 }),
      () =>
        db.post.findMany({
          distinct: ["kind"],
          orderBy: [{ kind: "asc" }, { id: "asc" }],
        }),
      () =>
        db.post.findMany({
          cursor: { id: 6 },
          orderBy: { id: "asc" },
          take: 8,
        }),
      () => db.post.findMany({ where: { id: { lt: 0 } } }),
      () => db.post.findMany({ take: 0 }),
    ];
    for (const query of queries) {
      const whole: unknown[] = await query();
      // Each branch of `queries` is its own row type.
      for (const batch of [1, 3, 23, 500])
        expect(await collect(stream(query() as never, { batch }))).toEqual(
          whole
        );
    }
  });

  test("streamBatches gives whole batches, and no empty one", async () => {
    const sizes = async (batch: number) =>
      (await collect(streamBatches(db.post.findMany(), { batch }))).map(
        (rows) => rows.length
      );
    expect(await sizes(10)).toEqual([10, 10, 3]);
    expect(await sizes(23)).toEqual([23]);
    expect(await sizes(100)).toEqual([23]);
  });

  test("6,000 rows, 250 at a time", async () => {
    let next = 1;
    let batches = 0;
    for await (const rows of streamBatches(
      db.event.findMany({ orderBy: { id: "asc" } }),
      { batch: 250 }
    )) {
      batches += 1;
      expect(rows).toHaveLength(250);
      for (const { id } of rows) if (id === next) next += 1;
    }
    expect(batches).toBe(EVENTS / 250);
    expect(next).toBe(EVENTS + 1);
  });

  test("a loop that leaves frees the only connection", async () => {
    for await (const _ of stream(db.event.findMany(), { batch: 50 })) break;
    expect(await db.author.count()).toBe(3);
    for await (const _ of streamBatches(db.event.findMany(), { batch: 50 }))
      break;
    expect(await db.author.count()).toBe(3);
    expect(await openCursors(db)).toBe(0);
  });

  test("a loop that throws frees it too, and throws its own error", async () => {
    const thrown = new Error("the loop's own");
    const failure = await failureOf(async () => {
      for await (const row of stream(db.event.findMany(), { batch: 50 }))
        if (row.id > 0) throw thrown;
    });
    expect(failure).toBe(thrown);
    expect(await db.author.count()).toBe(3);
  });

  test("an abort frees it without another row being asked for", async () => {
    const controller = new AbortController();
    const rows = stream(db.event.findMany(), {
      batch: 50,
      signal: controller.signal,
    });
    await rows.next();
    controller.abort();
    expect(await db.author.count()).toBe(3);
    await expect(rows.next()).rejects.toBe(controller.signal.reason);
  });

  /** Row 8 divides by zero as the server reads it. */
  const broken = () =>
    db.$extends(
      extension(
        "broken",
        unit(
          (u, next) => {
            const select = statement(u);
            return u.operation === "findMany" && select !== undefined
              ? next(
                  sql`SELECT * FROM (${select}) AS "q" WHERE 1 / ("q"."id" - 8) IS NOT NULL`
                )
              : next();
          },
          ["statement"],
          { rewrites: true }
        )
      )
    );
  const DIVISION = { meta: { providerSqlState: "22012" } };

  test("an error of the server mid-stream rejects after the rows before it", async () => {
    const seen: number[] = [];
    const failure = await failureOf(async () => {
      for await (const { id } of stream(
        broken().post.findMany({ orderBy: { id: "asc" } }),
        { batch: 3 }
      ))
        seen.push(id);
    });
    expect(seen).toEqual([1, 2, 3, 4, 5, 6]);
    expect(failure).toMatchObject(DIVISION);
    expect(await db.author.count()).toBe(3);
  });

  test("in a transaction it is that error, not the CLOSE it prevents", async () => {
    const failure = await failureOf(() =>
      broken().$transaction((tx) =>
        collect(
          stream(tx.post.findMany({ orderBy: { id: "asc" } }), { batch: 3 })
        )
      )
    );
    expect(failure).toMatchObject(DIVISION);
    expect(await db.author.count()).toBe(3);
  });

  test("in a transaction: beside other queries, over the rows as the stream began", async () => {
    const rollback = new Error("undo");
    const failure = await failureOf(() =>
      db.$transaction(async (tx) => {
        const titles: string[] = [];
        for await (const row of stream(
          tx.post.findMany({ orderBy: { id: "asc" } }),
          { batch: 4 }
        )) {
          titles.push(row.title);
          await tx.post.update({
            where: { id: row.id },
            data: { title: "seen" },
          });
          await tx.post.updateMany({
            where: { id: { gt: row.id } },
            data: { kind: "late" },
          });
        }
        expect(titles).toEqual(
          Array.from({ length: 23 }, (_, index) => `post ${index + 1}`)
        );
        expect(await tx.post.count({ where: { title: "seen" } })).toBe(23);
        expect(await openCursors(tx)).toBe(0);
        throw rollback;
      })
    );
    expect(failure).toBe(rollback);
    expect(await db.post.count({ where: { title: "seen" } })).toBe(0);
  });

  test("in a transaction: two streams interleaved, one left early, one in a savepoint", async () => {
    await db.$transaction(async (tx) => {
      const up = stream(tx.post.findMany({ orderBy: { id: "asc" } }), {
        batch: 2,
      });
      const down = stream(tx.event.findMany({ orderBy: { id: "desc" } }), {
        batch: 3,
      });
      const pairs: [number, number][] = [];
      for (let index = 0; index < 10; index += 1) {
        const [left, right] = await Promise.all([up.next(), down.next()]);
        pairs.push([left.value?.id, right.value?.id]);
      }
      expect(pairs).toEqual(
        Array.from({ length: 10 }, (_, index) => [index + 1, EVENTS - index])
      );
      await down.return?.();
      expect(await openCursors(tx)).toBe(1);
      const nested = await tx.$transaction((inner) =>
        collect(stream(inner.author.findMany(), { batch: 2 }))
      );
      expect(nested).toHaveLength(3);
      expect(await collect(up)).toHaveLength(13);
      expect(await openCursors(tx)).toBe(0);
    });
  });

  test("a stream outliving its transaction is refused there", async () => {
    const rows = await db.$transaction(async (tx) => {
      const open = stream(tx.event.findMany(), { batch: 1 });
      await open.next();
      return open;
    });
    expect(await failureOf(() => rows.next())).toMatchObject({
      name: "TransactionError",
    });
    expect(await db.author.count()).toBe(3);
  });

  test("an awaited operation, or a streamed one, runs no second time", async () => {
    const awaited = db.author.findMany();
    await awaited;
    expect(await failureOf(() => stream(awaited))).toBeInstanceOf(
      PendingOperationError
    );
    const streamed = db.author.findMany();
    expect(await collect(stream(streamed))).toHaveLength(3);
    expect(await failureOf(() => streamed)).toBeInstanceOf(
      PendingOperationError
    );
  });

  test("extensions: rules, soft delete, arguments and computed fields hold", async () => {
    const extended = db
      .$extends(softDelete({ models: { post: { deletedAt: "deletedAt" } } }))
      .$extends(
        extension(
          "essays",
          rule({ post: { read: { where: { kind: { not: "essay" } } } } })
        )
      )
      .$extends(
        extension(
          "label",
          fields({
            post: {
              label: {
                needs: { id: true, title: true },
                compute: (row) => `${row.id}: ${row.title}`,
              },
            },
          })
        )
      )
      .$extends(
        extension(
          "window",
          args({ span: oneOf("all", "week").default("all").on(["findMany"]) })
        )
      );
    const query = () =>
      extended.post.findMany({
        orderBy: { id: "asc" },
        include: { author: { include: { posts: true } } },
      });
    const whole = await query();
    expect(whole.length).toBeGreaterThan(5);
    expect(whole.length).toBeLessThan(23);
    expect(whole[0]?.label).toBe("3: post 3");
    expect(await collect(stream(query(), { batch: 4 }))).toEqual(whole);
    const removed = () =>
      extended.post.findMany({ deleted: "only", orderBy: { id: "asc" } });
    expect(await collect(stream(removed(), { batch: 2 }))).toEqual(
      await removed()
    );
  });

  test("extensions: one operation unit holds the statements of the stream", async () => {
    const log: string[] = [];
    const observed = db.$extends(recorder(log));
    await collect(stream(observed.post.findMany(), { batch: 10 }));
    expect(log).toEqual([
      "operation findMany",
      "transaction findMany",
      "statement DECLARE",
      "statement FETCH",
      "statement FETCH",
      "statement FETCH",
      "transaction success",
      "operation success",
    ]);
    log.length = 0;
    await observed.$transaction(async (tx) => {
      for await (const _ of stream(tx.post.findMany(), { batch: 10 })) break;
    });
    expect(log.slice(1, -1)).toEqual([
      "operation findMany",
      "statement DECLARE",
      "statement FETCH",
      "statement CLOSE",
      "operation success",
    ]);
  });
}
