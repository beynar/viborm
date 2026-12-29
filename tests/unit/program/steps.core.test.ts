/**
 * Programs of several operations: what each step leaves for the next, what
 * they answer, and what is refused when the program is defined.
 */
import { createClient } from "@client/client";
import { D1Driver } from "@drivers/d1";
import type { AnyDriver } from "@drivers/exports";
import { MySQL2Driver } from "@drivers/mysql2";
import { PgDriver } from "@drivers/pg";
import { SQLite3Driver } from "@drivers/sqlite3";
import { NotFoundError, ValidationError } from "@errors";
import { s } from "@schema";
import { type CompiledPlan, define, type InputShape } from "@src/program";
import { run, sqliteSend } from "@src/program/run-entry";
import {
  programWriteClient,
  programWrites,
  RESETS,
  settleWrites,
  transferProgram,
} from "@tests/fixtures/program-write/corpus";
import { syncLiveSchema } from "@tests/fixtures/sync-schema";
import Database from "better-sqlite3";
import { beforeAll, describe, expect, test, vi } from "vitest";

const owner = s
  .model({
    id: s.string().id(),
    email: s.string().unique(),
    nick: s.string().nullable(),
    things: s.toMany(() => thing),
  })
  .map("owners");
const thing = s
  .model({
    id: s.int().id().increment(),
    label: s.string(),
    size: s.int().default(1),
    ownerId: s.string().nullable(),
    owner: s
      .toOne(() => owner)
      .fields("ownerId")
      .references("id"),
  })
  .map("things");
/** One field of every kind a program holds differently, or not at all. */
const odd = s
  .model({
    id: s.string().id(),
    checked: s
      .string()
      .nullable()
      .schema({
        "~standard": {
          version: 1,
          vendor: "test",
          validate: (value: unknown) => ({ value: value as string }),
        },
      }),
    doc: s.json().nullable(),
    ratio: s.number().nullable(),
    body: s.blob().nullable(),
    tags: s.string().array().nullable(),
    level: s.enum(["low", "high"]).nullable(),
    price: s.decimal({ precision: 10, scale: 2 }).nullable(),
    rate: s.decimal({ precision: 10, scale: 4 }).nullable(),
    count: s.int().nullable(),
    token: s.string().uuid().nullable(),
    code: s.string().ulid().nullable(),
  })
  .map("odds");
const cuids = s
  .model({ id: s.string().id().cuid(), label: s.string() })
  .map("cuids");
const custom = s
  .model({ id: s.int().id(), label: s.string().default(() => "x") })
  .map("customs");
const loose = s
  .model({ code: s.string().unique(), size: s.int() })
  .map("looses");
const days = s
  .model({
    id: s.int().id(),
    day: s.date().now(),
    hour: s.time().now(),
    seen: s.date().now(),
  })
  .map("days");

const oddClient = (driver: AnyDriver) =>
  createClient({
    schema: { owner, thing, odd, cuids, custom, loose },
    driver,
  });

const raw = new Database(":memory:");
const db = programWriteClient(new SQLite3Driver({ client: raw }));
/** Clients that compile and never connect. */
const drivers = () => ({
  pg: new PgDriver({ databaseUrl: "postgres://none/none" }),
  mysql: new MySQL2Driver({ databaseUrl: "mysql://none/none" }),
  d1: new D1Driver({ database: {} as never }),
});
const odds = oddClient(new SQLite3Driver({ client: raw }));
const of = <T>(make: (driver: AnyDriver) => T) => {
  const { pg, mysql, d1 } = drivers();
  return { pg: make(pg), mysql: make(mysql), d1: make(d1) };
};
const writing = of(programWriteClient);
const oddly = of(oddClient);

beforeAll(async () => {
  await syncLiveSchema(db);
});

/** A plan's statements, each input, constant and generated value a `?`, and each guard ref its sentinel. */
const flatParts = (parts: readonly unknown[]): string =>
  parts
    .map((part) =>
      typeof part === "string"
        ? part
        : typeof part === "object" && part !== null && "g" in part
          ? `'__viborm_assert__${(part as { g: number }).g}'`
          : "?"
    )
    .join("");
const written = (plan: CompiledPlan): string[] =>
  plan.statements.map((statement) =>
    "r" in statement
      ? `${flatParts(statement.p)}${flatParts(statement.f ?? statement.t)}${flatParts(statement.x)}`
      : "s" in statement
        ? flatParts(statement.s)
        : flatParts(statement)
  );

const CHOSEN_BY_POSTGRES =
  /^WITH "__viborm_m" \("slug"\) AS \(SELECT "q\d+"\."slug" FROM .* ORDER BY "q\d+"\."whole" ASC.* LIMIT \? OFFSET \? FOR UPDATE\), "__viborm_s" AS \(INSERT INTO "__viborm_batch_refs".*\) SELECT CASE WHEN EXISTS \(SELECT 1 FROM "__viborm_m"\) THEN 1 ELSE CAST\(\(SELECT '__viborm_assert__0'\) AS integer\) END AS "__viborm_assert__"$/;
const CHOSEN_BY_MYSQL =
  /^SET @__viborm_ref_\d := \(\(SELECT .* ORDER BY .* LIMIT \S+ OFFSET \S+ FOR UPDATE\)\)$/;
const INSERTED = /^INSERT INTO /;
const UPSERTED = /^INSERT INTO .* ON CONFLICT /;

type Anything = Record<string, any>;
type Build = (inputs: Anything, step: Anything & any, client: Anything) => any;
const refusal = (
  shape: InputShape,
  build: Build,
  client: unknown = odds
): string => {
  try {
    define(client as typeof odds, { input: shape }, ({ input, step }) =>
      build(input, step, client as Anything)
    );
  } catch (error) {
    return `${(error as Error).name}: ${(error as Error).message}`;
  }
  return "accepted";
};

test("every write of the corpus answers and leaves alike by the client, the program and its plan", async () => {
  const { direct, program, plan } = await settleWrites({
    db,
    reset: RESETS.sqlite,
    send: sqliteSend(raw),
  });
  expect(program).toEqual(direct);
  expect(plan).toEqual(direct);
});

describe("a plan", () => {
  test("is the same data however often it is compiled", () => {
    const compiled = of((driver) =>
      programWrites(programWriteClient(driver)).map(({ plan }) => plan)
    );
    for (const target of ["pg", "mysql", "d1"] as const)
      expect(
        programWrites(writing[target]).map(({ plan }) => JSON.stringify(plan))
      ).toEqual(compiled[target].map((plan) => JSON.stringify(plan)));
  });

  test("a value known when it is defined is written where it is read", () => {
    const passed = (client: typeof db) =>
      define(client, { input: { text: "string" } }, ({ input, step }) => {
        const made = step(
          client.account.create({
            data: { id: input.text, ownerId: "o", email: "e", balance: 1 },
          })
        );
        const sent = step(
          client.transfer.create({
            data: { amount: made.balance, actorId: made.id },
          })
        );
        step(client.ticket.create({ data: { label: "t", from: sent.id } }));
      }).plan;
    for (const plan of Object.values(
      of((driver) => passed(programWriteClient(driver)))
    )) {
      expect(plan.statements).toHaveLength(3);
      expect(plan.answer).toEqual({ as: "void" });
      expect(written(plan).join()).not.toContain("__viborm");
    }
  });

  test("places of references are opened and closed once, around every step", () => {
    const of = written(transferProgram(writing.pg).plan);
    expect(of.filter((each) => each.startsWith("CREATE TEMP"))).toHaveLength(1);
    expect(of[0]).toContain("CREATE TEMP TABLE IF NOT EXISTS");
    expect(of.at(-1)).toContain('DELETE FROM "__viborm_batch_refs"');
    const named = written(transferProgram(writing.mysql).plan).join("\n");
    expect(named).toContain("SET @__viborm_ref_0 := ");
    expect(named).not.toContain("__viborm_batch_refs");
  });

  test("a guard is numbered where its statement is, and names its operation", () => {
    const { guards, statements } = transferProgram(writing.pg).plan;
    expect(guards).toMatchObject([
      { model: "account", operation: "update", kind: "notFound" },
      { model: "account", operation: "update", kind: "notFound" },
    ]);
    for (const [index, guard] of guards!.entries())
      expect(JSON.stringify(statements[guard.statement])).toContain(
        `{"g":${index}}`
      );
  });
});

describe("the row a program goes on from", () => {
  /** What finds a fact by none of its keys, on the client's database. */
  const first = (client: typeof db) =>
    written(
      define(client, { input: { word: "string" } }, ({ input, step }) => {
        const { slug } = step(
          client.fact.findFirstOrThrow({
            where: { word: input.word },
            orderBy: { whole: "desc" },
            cursor: { code: "c-1" },
            skip: 2,
            take: -1,
          })
        );
        step(client.fact.deleteMany({ where: { word: slug } }));
      }).plan
    ).filter((each) => each.includes("OFFSET"));

  test("is locked where PostgreSQL chooses it, all its key at once", () => {
    const [found, ...others] = first(writing.pg);
    expect(others).toEqual([]);
    expect(found).toMatch(CHOSEN_BY_POSTGRES);
  });
  test("is locked where MySQL chooses it, for each field of its key", () => {
    const found = first(writing.mysql);
    expect(found).toHaveLength(2);
    for (const each of found) expect(each).toMatch(CHOSEN_BY_MYSQL);
  });
  test("is chosen as it is where a database locks no row", () => {
    const found = first(writing.d1);
    expect(found).toHaveLength(2);
    expect(found.join()).not.toContain("FOR UPDATE");
  });
  const lockedIn = (plan: CompiledPlan) =>
    written(plan).filter((each) => each.includes("FOR UPDATE")).length;
  test.each([
    "pg",
    "mysql",
  ] as const)("is locked only where a step writes its table, on %s", (name) => {
    const client = oddly[name];
    const from = (work: (step: Anything & any) => void) =>
      lockedIn(define(client, ({ step }) => work(step)).plan);
    const unique = (step: Anything & any) =>
      step(client.owner.findUniqueOrThrow({ where: { email: "e" } }));
    const chosen = (step: Anything & any) =>
      step(client.owner.findFirstOrThrow({ where: { nick: "n" } }));
    for (const [find, withCapture, withoutCapture] of [
      // PG unifies observation + capture + guard into one statement (1 lock);
      // MySQL locks asks + capture when held (2 locks with capture, 1 without).
      [unique, name === "pg" ? 1 : 2, 1],
      // On PG, findFirstOrThrow is one unified CTE statement (1 lock);
      // on MySQL, key selection + asks both lock (2 locks).
      [chosen, name === "pg" ? 1 : 2, name === "pg" ? 1 : 2],
    ] as const) {
      // Another table is written.
      expect(
        from((step) => {
          const { id: ownerId } = find(step);
          step(client.thing.create({ data: { label: "l", ownerId } }));
        })
      ).toBe(0);
      // Its own is, by a step of it, which holds the row it writes too.
      expect(
        from((step) => {
          const { id } = find(step);
          step(client.owner.update({ where: { id }, data: { nick: "m" } }));
        })
      ).toBe(withCapture + 1);
      // Its own is, by a write another makes.
      expect(
        from((step) => {
          find(step);
          step(
            client.thing.create({
              data: {
                label: "l",
                owner: { create: { id: "o", email: "f" } },
              },
            })
          );
        })
      ).toBe(withoutCapture);
    }
  });
  test("is not locked where it is of a view", () => {
    const post = s.model({ id: s.int().id(), title: s.string() }).map("post");
    const titles = s
      .view(() => post, { select: { id: true, title: true } })
      .map("titles");
    const client = createClient({
      schema: { post, titles },
      driver: drivers().pg,
    });
    const statements = written(
      define(client, ({ step }) => {
        const { title } = step(client.titles.findFirstOrThrow());
        step(client.post.create({ data: { id: 1, title } }));
      }).plan
    );
    expect(statements.join()).not.toContain("FOR UPDATE");
  });
});

test("a row created that nobody reads is one statement", () => {
  const three = (client: typeof db) =>
    define(client, { input: { x: "string" } }, ({ input, step }) => {
      step(client.note.create({ data: { text: input.x } }));
      step(client.note.create({ data: { text: input.x } }));
      step(client.note.create({ data: { text: "z" } }));
    }).plan;
  for (const client of [writing.pg, writing.mysql, writing.d1, db]) {
    const statements = written(three(client));
    expect(statements).toHaveLength(3);
    for (const each of statements) expect(each).toMatch(INSERTED);
  }
});

test("thousands of related rows are written in one unit", async () => {
  const COUNT = 3000;
  const client = new Database(":memory:");
  const schema = { owner, thing };
  const sqlite = createClient({
    schema,
    driver: new SQLite3Driver({ client }),
  });
  await syncLiveSchema(sqlite);
  await sqlite.owner.create({ data: { id: "o", email: "e" } });
  await sqlite.thing.createMany({
    data: Array.from({ length: COUNT }, () => ({ label: "a", ownerId: "o" })),
  });
  const asked = (label: string) => ({
    where: { id: "o" },
    data: {
      things: {
        update: Array.from({ length: COUNT }, (_, index) => ({
          where: { id: index + 1 },
          data: { label },
        })),
      },
    },
  });
  const left = (label: string) => sqlite.thing.count({ where: { label } });

  await define(sqlite, () => sqlite.owner.update(asked("program")))();
  expect(await left("program")).toBe(COUNT);

  // A D1 binding over the same database: a transaction there is one batch.
  const batch = vi.fn(async (statements: (() => unknown)[]) =>
    client.transaction(() => statements.map((run) => run()))()
  );
  const prepare = (sql: string) => ({
    bind:
      (...params: unknown[]) =>
      () => {
        const statement = client.prepare(sql);
        const results = statement.reader ? statement.all(...params) : [];
        const { changes } = statement.reader
          ? { changes: 0 }
          : statement.run(...params);
        return { success: true, results, meta: { changes, last_row_id: 0 } };
      },
  });
  const d1 = createClient({
    schema,
    driver: new D1Driver({ database: { prepare, batch } as never }),
  });
  await d1.$transaction([d1.owner.update(asked("batch"))]);
  expect(batch).toHaveBeenCalledTimes(1);
  expect(await left("batch")).toBe(COUNT);
});

test("a client's upsert named by a Date writes one statement either way", async () => {
  const visit = s
    .model({ at: s.dateTime().id(), count: s.int() })
    .map("visits");
  const sent: string[] = [];
  const client = createClient({
    schema: { visit },
    driver: new SQLite3Driver({
      client: new Database(":memory:", {
        verbose: (statement) => sent.push(String(statement)),
      }),
    }),
  });
  await syncLiveSchema(client);
  const at = new Date("2024-02-29T23:59:59.123Z");
  const seen = () =>
    client.visit.upsert({
      where: { at },
      create: { at, count: 1 },
      update: { count: { increment: 1 } },
    });
  for (const count of [1, 2]) {
    sent.length = 0;
    expect(await seen()).toEqual({ at, count });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatch(UPSERTED);
  }
  expect(await client.visit.findMany()).toEqual([{ at, count: 2 }]);
});

test("each call generates its own identifiers and instants", async () => {
  const made = define(db, { input: { label: "string" } }, ({ db, input }) =>
    db.ticket.create({ data: { label: input.label } })
  );
  const first = await made({ label: "a" });
  await new Promise((resolve) => setTimeout(resolve, 5));
  const second = await made({ label: "a" });
  for (const field of ["id", "random", "sorted", "short", "tagged"] as const)
    expect(first[field]).not.toBe(second[field]);
  expect(second.openedAt.getTime()).toBeGreaterThan(first.openedAt.getTime());
  expect(second.touchedAt.getTime()).toBeGreaterThan(first.touchedAt.getTime());
  const { id } = first;
  const touched = define(db, { input: { id: "string" } }, ({ db, input }) =>
    db.ticket.update({ where: input, data: { label: "b" } })
  );
  const after = await touched({ id });
  expect(after.openedAt).toEqual(first.openedAt);
  expect(after.touchedAt.getTime()).toBeGreaterThan(first.touchedAt.getTime());
});

test("rows written at once each generate their own", async () => {
  await db.ticket.deleteMany();
  const made = define(db, { input: { label: "string" } }, ({ db, input }) =>
    db.ticket.createMany({
      data: [{ label: input.label }, { label: input.label }, { label: "z" }],
    })
  );
  expect(await made({ label: "a" })).toEqual({ count: 3 });
  const rows = await db.ticket.findMany();
  expect(new Set(rows.map(({ id }) => id)).size).toBe(3);
  expect(new Set(rows.map(({ tagged }) => tagged)).size).toBe(3);
});

test("a day and an hour are generated as their columns hold them", async () => {
  const dated = createClient({
    schema: { days },
    driver: new SQLite3Driver({ client: new Database(":memory:") }),
  });
  await syncLiveSchema(dated);
  const made = define(dated, { input: { id: "int" } }, ({ input }) =>
    dated.days.create({ data: { id: input.id } })
  );
  const direct = await dated.days.create({ data: { id: 1 } });
  const { day, hour, seen } = await made({ id: 2 });
  expect(Math.abs(day.getTime() - direct.day.getTime())).toBeLessThanOrEqual(
    86_400_000
  );
  expect(day.getUTCHours()).toBe(0);
  expect(seen).toEqual(day);
  expect(typeof hour).toBe(typeof direct.hour);
});

test("a zero that divides, or that MySQL would generate a key for, is refused by the call", async () => {
  const divided = define(db, { input: { by: "int" } }, ({ db, input }) =>
    db.account.updateMany({ data: { balance: { divide: input.by } } })
  );
  const refused = divided({ by: 0 });
  await expect(refused).rejects.toThrow(ValidationError);
  await expect(refused).rejects.toMatchObject({ issues: [{ path: "by" }] });
  const numbered = define(db, { input: { id: "int" } }, ({ db, input }) =>
    db.note.create({ data: { id: input.id, text: "n" } })
  );
  await expect(numbered({ id: 0 })).rejects.toThrow(ValidationError);
});

describe("a handle", () => {
  const handled = (use: (row: any) => unknown): string =>
    refusal({}, (_, step, client) => {
      const row = step(
        client.owner.create({ data: { id: "a", email: "a@x" } })
      );
      use(row);
      return row;
    });
  test("is no promise, and prints as nothing of its own", () => {
    expect(
      handled((row) => {
        expect(row.then).toBeUndefined();
        expect(row[Symbol.toStringTag]).toBeUndefined();
        expect(row.id).toBe(row.id);
      })
    ).toBe("accepted");
  });
  test.each<[string, (row: any) => unknown, string]>([
    ["a sum", (row) => row.id + 1, "Step 0's 'id' has no value"],
    ["a composed text", (row) => `${row.id}`, "Step 0's 'id' has no value"],
    [
      "a field as JSON",
      (row) => JSON.stringify(row.id),
      "Step 0's 'id' has no value",
    ],
    ["the row as JSON", (row) => JSON.stringify(row), "Step 0 has no value"],
    ["the row as text", (row) => `${row}`, "Step 0 has no value"],
    ["the row taken apart", (row) => ({ ...row }), "Step 0 has no value"],
    ["the row iterated", (row) => [...row], "Step 0 has no value"],
  ])("%s has no value yet", (_name, use, message) => {
    expect(handled(use)).toMatch(`TypeError: ${message}`);
  });
  test.each<[string, (client: Anything) => unknown, string, string]>([
    [
      "findUnique",
      (c) => c.odd.findUnique({ where: { id: "a" } }),
      "id",
      "may leave no row, or several",
    ],
    [
      "findFirst",
      (c) => c.odd.findFirst(),
      "id",
      "may leave no row, or several",
    ],
    ["findMany", (c) => c.odd.findMany(), "id", "may leave no row, or several"],
    [
      "updateMany",
      (c) => c.odd.updateMany({ data: { nick: "a" } }),
      "count",
      "may leave no row, or several",
    ],
    [
      "deleteMany",
      (c) => c.odd.deleteMany(),
      "count",
      "may leave no row, or several",
    ],
    ["count", (c) => c.odd.count(), "count", "may leave no row, or several"],
    [
      "no such field",
      (c) => c.odd.create({ data: { id: "a" } }),
      "nothing",
      "has no scalar field 'nothing'",
    ],
    [
      "a relation",
      (c) => c.owner.create({ data: { id: "a", email: "a" } }),
      "things",
      "has no scalar field 'things'",
    ],
    [
      "a field not selected",
      (c) => c.odd.create({ data: { id: "a" }, select: { id: true } }),
      "count",
      "does not select 'count'",
    ],
    [
      "a field omitted",
      (c) => c.odd.create({ data: { id: "a" }, omit: { count: true } }),
      "count",
      "does not select 'count'",
    ],
    [
      "a json",
      (c) => c.odd.create({ data: { id: "a" } }),
      "doc",
      "cannot pass on 'doc'",
    ],
    [
      "a float",
      (c) => c.odd.create({ data: { id: "a" } }),
      "ratio",
      "cannot pass on 'ratio'",
    ],
    [
      "a blob",
      (c) => c.odd.create({ data: { id: "a" } }),
      "body",
      "cannot pass on 'body'",
    ],
    [
      "a list",
      (c) => c.odd.create({ data: { id: "a" } }),
      "tags",
      "no text names the value of a list",
    ],
  ])("does not pass on %s", (_name, operation, field, message) => {
    expect(
      refusal({}, (_, step, client) => {
        const row = step(operation(client));
        step(client.owner.create({ data: { id: row[field], email: "e" } }));
      })
    ).toMatch(message);
  });
  test("passes on a field that has the name of what a protocol asks for", async () => {
    const other = new Database(":memory:");
    const odd = s
      .model({
        id: s.int().id(),
        then: s.string(),
        toJSON: s.string(),
      })
      .map("protocols");
    const client = createClient({
      schema: { odd },
      driver: new SQLite3Driver({ client: other }),
    });
    await syncLiveSchema(client);
    await client.odd.create({ data: { id: 1, then: "next", toJSON: "data" } });
    const copied = define(client, ({ step }) => {
      const row = step(client.odd.findUniqueOrThrow({ where: { id: 1 } }));
      return step(
        client.odd.create({
          data: { id: 2, then: row.toJSON, toJSON: row.then },
        })
      );
    });
    const copy = { id: 2, then: "data", toJSON: "next" };
    expect(await copied()).toEqual(copy);
    await client.odd.delete({ where: { id: 2 } });
    const plan = JSON.parse(JSON.stringify(copied.plan));
    expect(await run(sqliteSend(other), plan)).toEqual(copy);
  });
  test("passes on nothing its model inherits", () => {
    expect(handled((row) => row.constructor)).toMatch(
      "has no scalar field 'constructor'"
    );
  });
  test("names the first of all rows", () => {
    expect(
      refusal({}, (_, step, client) => {
        const first = step(client.owner.findFirstOrThrow());
        step(client.owner.create({ data: { id: "b", email: first.email } }));
      })
    ).toBe("accepted");
  });
  test("passes on no point and no vector", () => {
    const placed = s.model({
      id: s.int().id(),
      at: s.point(),
      near: s.vector().dimension(2),
    });
    const client = createClient({
      schema: { placed },
      driver: new PgDriver({
        databaseUrl: "postgres://none/none",
        pgvector: true,
        postgis: true,
      }),
    });
    for (const field of ["at", "near"])
      expect(
        refusal(
          {},
          (_, step, { placed: model }) =>
            step(model.findUniqueOrThrow({ where: { id: 1 } }))[field],
          client
        )
      ).toMatch(`cannot pass on '${field}'`);
  });
});

test("a required row alone, answered with nothing, is there or stops the program", async () => {
  const there = define(
    db,
    { input: { id: "string" } },
    ({ db, input, step }) => {
      step(db.account.findUniqueOrThrow({ where: input }));
    }
  );
  const first = define(
    db,
    { input: { id: "string" } },
    ({ db, input, step }) => {
      step(db.account.findFirstOrThrow({ where: input }));
    }
  );
  await db.account.deleteMany();
  await db.account.create({
    data: { id: "a", ownerId: "o", email: "a@x", balance: 1 },
  });
  for (const asserted of [there, first]) {
    expect(await asserted({ id: "a" })).toBeUndefined();
    await expect(asserted({ id: "none" })).rejects.toThrow(NotFoundError);
  }
});

describe("refused when the program is defined", () => {
  const A = { id: "a", email: "a@x" };
  test.each<[string, InputShape, Build, string]>([
    // --- what it answers with
    [
      "no step and no answer",
      {},
      () => undefined,
      "A program describes operations of a model",
    ],
    [
      "an answer that is no operation",
      {},
      (_, step, c) => {
        step(c.owner.create({ data: A }));
        return { a: 1 };
      },
      "A program describes operations of a model",
    ],
    [
      "a step that is no operation",
      {},
      (_, step) => {
        step(Promise.resolve(1));
      },
      "A program describes operations of a model",
    ],
    [
      "an operation added twice",
      {},
      (_, step, c) => {
        const op = c.owner.create({ data: A });
        step(op);
        return op;
      },
      "An operation can only be added to a program once",
    ],
    [
      "another client's step",
      {},
      (_, step) => {
        step(db.account.findMany());
      },
      "described with the client it is defined on",
    ],
    [
      "an input no step names",
      { x: "string", y: "int" },
      ({ x }, step, c) => {
        step(c.owner.create({ data: { ...A, nick: x } }));
        step(c.owner.deleteMany());
      },
      "Input 'y' is declared but never used",
    ],
    [
      "a read of many that answers nothing",
      {},
      (_, step, c) => {
        step(c.owner.findMany());
        step(c.owner.deleteMany());
      },
      "An intermediate read step must be `findUniqueOrThrow` or `findFirstOrThrow`.",
    ],
    [
      "a whole row where a value goes",
      {},
      (_, step, c) => {
        const row = step(c.owner.create({ data: A }));
        step(c.owner.create({ data: { id: row, email: "b" } }));
      },
      "Step 0 is no value at 'data.id'",
    ],

    // --- what must read first
    [
      "a connect by another key",
      { x: "string" },
      ({ x }, _, c) =>
        c.thing.create({
          data: { label: "l", owner: { connect: { email: x } } },
        }),
      "Step 0 ('thing.create') cannot compile into a program: it must read the database before writing.",
    ],
    [
      "a connectOrCreate",
      { x: "string" },
      ({ x }, _, c) =>
        c.thing.create({
          data: {
            label: "l",
            owner: {
              connectOrCreate: {
                where: { email: x },
                create: { id: "o", email: x },
              },
            },
          },
        }),
      "it must read the database before writing",
    ],
    [
      "an upsert of related rows",
      { x: "string" },
      ({ x }, _, c) =>
        c.owner.upsert({
          where: { id: x },
          create: { id: x, email: "e", things: { create: { label: "l" } } },
          update: {},
        }),
      "it must read the database before writing",
    ],
    [
      "an upsert that updates related rows",
      { x: "string" },
      ({ x }, _, c) =>
        c.owner.upsert({
          where: { id: x },
          create: { id: x, email: "e" },
          update: { things: { create: { label: "l" } } },
        }),
      "it must read the database before writing",
    ],
    [
      "an upsert of another key than it creates",
      { x: "string", y: "string" },
      ({ x, y }, _, c) =>
        c.owner.upsert({
          where: { id: x },
          create: { id: y, email: "e" },
          update: { nick: "n" },
        }),
      "it must read the database before writing",
    ],
    [
      "an update of the row it references",
      { x: "string" },
      ({ x }, _, c) =>
        c.thing.update({
          where: { id: 1 },
          data: { owner: { update: { nick: x } } },
        }),
      "it must read the database before writing",
    ],
    [
      "an upsert that writes over the key that names it",
      {},
      (_, step, c) => {
        const row = step(
          c.owner.upsert({
            where: { email: "e" },
            create: { id: "a", email: "e" },
            update: { email: "f" },
          })
        );
        step(c.owner.deleteMany({ where: { id: row.id } }));
      },
      "Step 0 ('owner.upsert') cannot be read back: it writes over the key that names its row.",
    ],
    [
      "related rows updated by a filter",
      { x: "string" },
      ({ x }, _, c) =>
        c.owner.update({
          where: { id: x },
          data: {
            things: {
              update: { where: { id: 1, label: "l" }, data: { size: 2 } },
            },
          },
        }),
      "it must read the database before writing",
    ],

    // --- what is written
    [
      "a CUID it would generate",
      { x: "string" },
      ({ x }, _, c) => c.cuids.create({ data: { label: x } }),
      "Field 'id' uses auto-generated CUID2, which is not supported in compiled programs; pass the id as an input or use uuid/uuidv7/ulid/ksuid/nanoid.",
    ],
    [
      "a default of its own function",
      { x: "int" },
      ({ x }, _, c) => c.custom.create({ data: { id: x } }),
      "Field 'label' uses a custom function default, which cannot be compiled into a program; pass it as an input.",
    ],
    [
      "an input judged by a schema of its own",
      { x: "string" },
      ({ x }, _, c) => c.odd.create({ data: { id: "a", checked: x } }),
      "'x' at 'data.checked' cannot target a field with a custom `.schema()`.",
    ],
    [
      "a reference judged by a schema of its own",
      {},
      (_, step, c) => {
        const row = step(c.odd.findUniqueOrThrow({ where: { id: "a" } }));
        step(c.odd.create({ data: { id: "b", checked: row.id } }));
      },
      "Step 0's 'id' at 'data.checked' cannot target a field with a custom `.schema()`.",
    ],
    [
      "a value that may be left out",
      { x: "string?" },
      ({ x }, _, c) => c.owner.create({ data: { ...A, nick: x } }),
      "'x' at 'data.nick' cannot be optional in write data.",
    ],
    [
      "one, of a related row",
      { x: "string?" },
      ({ x }, _, c) =>
        c.owner.create({ data: { ...A, things: { create: [{ label: x }] } } }),
      "'x' at 'data.things.create.0.label' cannot be optional in write data.",
    ],
    [
      "a null its field does not take",
      { x: "string | null" },
      ({ x }, _, c) => c.owner.create({ data: { id: x, email: "e" } }),
      "'x' at 'data.id' may be null, which its field does not take there.",
    ],
    [
      "a null to add",
      { x: "int | null" },
      ({ x }, _, c) =>
        c.odd.update({ where: { id: "a" }, data: { count: { increment: x } } }),
      "'x' at 'data.count.increment' may be null",
    ],
    [
      "a list for one value",
      { x: "string[]" },
      ({ x }, _, c) => c.owner.create({ data: { ...A, nick: x } }),
      "is a list, and its field holds one value",
    ],
    [
      "one value for a list",
      { x: "string" },
      ({ x }, _, c) => c.odd.create({ data: { id: "a", tags: x } }),
      "must be declared a list (`[]`)",
    ],
    [
      "another kind than the column's",
      { x: "int" },
      ({ x }, _, c) => c.owner.create({ data: { ...A, nick: x } }),
      "is int, and its column takes string",
    ],
    [
      "an enum value its column does not have",
      { x: { type: "enum", values: ["low", "top"] } },
      ({ x }, _, c) => c.odd.create({ data: { id: "a", level: x } }),
      "declares 'top', which its enum does not have",
    ],
    [
      "a whole payload",
      { x: "string" },
      ({ x }, _, c) => c.owner.create({ data: x }),
      "'x' at 'data' cannot stand there",
    ],
    [
      "a whole related row",
      { x: "string" },
      ({ x }, _, c) =>
        c.owner.create({ data: { ...A, things: { create: x } } }),
      "'x' at 'data.things.create' cannot stand there",
    ],
    [
      "a field its model does not have",
      {},
      (_, __, c) => c.owner.create({ data: { ...A, nothing: 1 } }),
      "nothing",
    ],

    // --- what a step passes on
    [
      "a decimal of another scale",
      {},
      (_, step, c) => {
        const row = step(c.odd.findUniqueOrThrow({ where: { id: "a" } }));
        step(c.odd.update({ where: { id: "b" }, data: { rate: row.price } }));
      },
      "Step 0's 'price' at 'data.rate' meets a decimal of another scale or a lower precision.",
    ],
    [
      "an identifier of another format",
      {},
      (_, step, c) => {
        const row = step(c.odd.findUniqueOrThrow({ where: { id: "a" } }));
        step(c.odd.update({ where: { id: "b" }, data: { code: row.token } }));
      },
      "meets an identifier of another format or storage",
    ],
    [
      "a value of another kind",
      {},
      (_, step, c) => {
        const row = step(c.odd.findUniqueOrThrow({ where: { id: "a" } }));
        step(c.owner.create({ data: { id: row.count, email: "e" } }));
      },
      "may be null, which its field does not take there",
    ],
    [
      "a null to a filter",
      {},
      (_, step, c) => {
        const row = step(c.odd.findUniqueOrThrow({ where: { id: "a" } }));
        return c.odd.findMany({ where: { count: row.count } });
      },
      "Step 0's 'count' at 'where.count' may be null, which a filter asks for apart.",
    ],
    [
      "a window",
      {},
      (_, step, c) => {
        const row = step(c.thing.findUniqueOrThrow({ where: { id: 1 } }));
        return c.thing.findMany({ take: row.size });
      },
      "Step 0's 'size' at 'take' cannot stand there",
    ],
    [
      "a key an update writes over",
      { x: "string" },
      ({ x }, step, c) => {
        const row = step(
          c.owner.update({ where: { id: x }, data: { id: "z" } })
        );
        step(c.owner.deleteMany({ where: { nick: row.email } }));
      },
      "Cannot reference step 0: an update that modifies its primary key cannot be referenced by a later step.",
    ],

    // --- what cannot be named
    [
      "the first of rows without a key",
      {},
      (_, step, c) => {
        step(c.loose.findFirstOrThrow());
        step(c.loose.deleteMany());
      },
      "Step 0 ('loose.findFirstOrThrow') cannot compile into a program: its model has no key.",
    ],
    [
      "a row of a model without a key",
      { x: "string" },
      ({ x }, _, c) => c.loose.create({ data: { code: x, size: 1 } }),
      "Step 0 ('loose.create') cannot compile into a program: its model has no key.",
    ],
    [
      "the first of distinct rows",
      {},
      (_, step, c) => {
        step(c.owner.findFirstOrThrow({ distinct: ["nick"] }));
        step(c.owner.deleteMany());
      },
      "cannot be held: `distinct` names no one row",
    ],
    [
      "no row at all",
      {},
      (_, step, c) => {
        step(c.owner.createMany({ data: [] }));
        return c.owner.findMany();
      },
      "UnsupportedOperationError: Step 0 ('owner.createMany') writes nothing: its `data` is empty.",
    ],
    [
      "rows of different fields, counted",
      { x: "string" },
      ({ x }, _, c) =>
        c.owner.createMany({
          data: [{ ...A, things: { create: { label: x } } }],
        }),
      "createMany",
    ],
  ])("%s", (_name, shape, build, message) => {
    expect(refusal(shape, build)).toContain(message);
  });

  test("a row reached through a polymorphic relation", () => {
    const post = s.model({ id: s.int().id(), title: s.string() });
    const video = s.model({ id: s.int().id(), title: s.string() });
    const remark = s.model({
      id: s.int().id(),
      about: s.toOne({ post: () => post, video: () => video }),
    });
    const { pg: driver } = drivers();
    expect(
      refusal(
        { x: "string" },
        ({ x }, _, c) =>
          c.remark.create({
            data: { id: 1, about: { post: { create: { id: 1, title: x } } } },
          }),
        createClient({ schema: { post, video, remark }, driver })
      )
    ).toMatch(
      "A program cannot write through the polymorphic relation at 'data.about': write its rows by steps of their own."
    );
  });
  test("on PostgreSQL, a row told apart by two values the database makes", () => {
    const twin = s
      .model({
        id: s.int().id().increment(),
        serial: s.int().increment(),
        kids: s.toMany(() => kid),
      })
      .unique(["id", "serial"]);
    const kid = s.model({
      id: s.int().id(),
      twinId: s.int(),
      twinSerial: s.int(),
      twin: s
        .toOne(() => twin)
        .fields("twinId", "twinSerial")
        .references("id", "serial"),
    });
    const { pg: driver } = drivers();
    expect(
      refusal(
        { id: "int" },
        ({ id }, _, c) => c.twin.create({ data: { kids: { create: { id } } } }),
        createClient({ schema: { twin, kid }, driver })
      )
    ).toMatch("it must read the database before writing");
  });
  test("on PostgreSQL, an instant for a column that keeps no zone", () => {
    const at = s.model({
      id: s.int().id(),
      zoned: s.dateTime(),
      local: s.dateTime().withoutTimezone(),
    });
    const { pg: driver } = drivers();
    expect(
      refusal(
        {},
        (_, step, c) => {
          const row = step(c.at.findUniqueOrThrow({ where: { id: 1 } }));
          step(c.at.update({ where: { id: 2 }, data: { local: row.zoned } }));
        },
        createClient({ schema: { at }, driver })
      )
    ).toMatch("meets a column of another native type");
  });
  test("on MySQL, a computed key that is read back", () => {
    expect(
      refusal(
        { by: "int" },
        ({ by }, _, c) =>
          c.thing.update({ where: { id: 1 }, data: { id: { increment: by } } }),
        oddly.mysql
      )
    ).toMatch(
      "Step 0 ('thing.update') cannot be read back: it computes its key 'id'."
    );
  });
  test("on PostgreSQL, an enum with no name to read it back by", () => {
    expect(
      refusal(
        {},
        (_, step, c) => {
          const row = step(c.odd.findUniqueOrThrow({ where: { id: "a" } }));
          step(
            c.odd.update({ where: { id: "b" }, data: { level: row.level } })
          );
        },
        oddly.pg
      )
    ).toMatch("enum");
  });
  test("on MySQL, an upsert", () => {
    expect(
      refusal(
        { x: "string" },
        ({ x }, _, c) =>
          c.owner.upsert({
            where: { id: x },
            create: { id: x, email: "e" },
            update: { nick: "n" },
          }),
        oddly.mysql
      )
    ).toMatch("it must read the database before writing");
  });
  test("dividing by a step reference does not pollute input slots", () => {
    const plan = define(db, ({ db, step }) => {
      const row = step(db.account.findUniqueOrThrow({ where: { id: "a" } }));
      step(
        db.account.update({
          where: { id: "b" },
          data: { balance: { divide: row.balance } },
        })
      );
    }).plan;
    expect(plan.inputs).toBeUndefined();
  });
});
