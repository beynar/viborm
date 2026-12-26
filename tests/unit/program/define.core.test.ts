import { createClient } from "@client/client";
import { ClickHouseDriver } from "@drivers/clickhouse";
import { D1Driver } from "@drivers/d1";
import type { AnyDriver } from "@drivers/exports";
import { MySQL2Driver } from "@drivers/mysql2";
import { PgDriver } from "@drivers/pg";
import { SQLite3Driver } from "@drivers/sqlite3";
import {
  ForbiddenError,
  NestedWriteError,
  NotFoundError,
  QueryError,
  UnsupportedOperationError,
  ValidationError,
} from "@errors";
import { s } from "@schema";
import { sql } from "@sql";
import {
  define,
  type InputShape,
  input,
  ProgramError,
  type ProgramErrorCode,
} from "@src/program";
import { asLibraryError } from "@src/program/define";
import { driverSend } from "@src/program/driver-send";
import { run, sqliteSend } from "@src/program/run-entry";
import { softDelete } from "@src/soft-delete";
import {
  type ProgramReadClient,
  programReadClient,
  programReadCorpus,
  type SettledRead,
  seedProgramReads,
  settleRead,
} from "@tests/fixtures/program-read/corpus";
import { syncLiveSchema } from "@tests/fixtures/sync-schema";
import Database from "better-sqlite3";
import { beforeAll, describe, expect, test } from "vitest";

const raw = new Database(":memory:");
const db = programReadClient(new SQLite3Driver({ client: raw }));
const crossed = <T>(plan: T): T => JSON.parse(JSON.stringify(plan));

beforeAll(async () => {
  await syncLiveSchema(db);
  await seedProgramReads(db);
});

test("every read of the corpus answers alike by the client, the program and its plan", async () => {
  const send = sqliteSend(raw);
  const direct: SettledRead[] = [];
  const program: SettledRead[] = [];
  const plan: SettledRead[] = [];
  for (const read of programReadCorpus(db)) {
    direct.push(await settleRead(read.name, read.direct));
    program.push(await settleRead(read.name, read.program));
    plan.push(
      await settleRead(read.name, () =>
        run(send, crossed(read.plan), read.inputs)
      )
    );
  }
  expect(direct.filter((read) => read.error)).toEqual([
    { name: "findUniqueOrThrow #1", error: "NOT_FOUND" },
    { name: "findFirstOrThrow #1", error: "NOT_FOUND" },
  ]);
  expect(program).toEqual(direct);
  expect(plan).toEqual(direct);
});

test("ten optional filters are ten choices, not 1024 statements", async () => {
  const shape = {
    name: input.string().optional(),
    nick: input.string().nullable().optional(),
    age: input.int().optional(),
    score: input.number().optional(),
    active: input.boolean().optional(),
    big: input.bigint().optional(),
    price: input.decimal().optional(),
    bornOn: input.date().optional(),
    since: input.dateTime().optional(),
    role: input.enum(["admin", "editor"]).optional(),
  };
  const filtered = define(db, shape, ({ since, ...equal }) =>
    db.author.findMany({
      where: { ...equal, createdAt: { gte: since } },
      orderBy: { id: "asc" },
    })
  );
  const plan = filtered.compile();
  expect(plan.choices).toHaveLength(10);
  expect(JSON.stringify(plan).length).toBeLessThan(10_000);
  const since = new Date(Date.UTC(2024, 0, 2));
  for (const given of [
    {},
    { name: "Ada" },
    { nick: null, active: true },
    { age: 30, role: "editor" as const, since },
    { price: "10.25", bornOn: "1991-02-02", score: 1.5 },
    { big: 9_007_199_254_740_994n, nick: "n1", name: "ada" },
  ]) {
    const { since: from, ...equal } = { since: undefined, ...given };
    expect(await filtered(given)).toEqual(
      await db.author.findMany({
        where: { ...equal, ...(from && { createdAt: { gte: from } }) },
        orderBy: { id: "asc" },
      })
    );
  }
});

test("an identifier of any format is found as its column stores it", async () => {
  const row = await db.tag.findFirstOrThrow();
  const { units, ...ids } = row;
  const found = define(
    db,
    {
      id: input.string(),
      ksuid: input.string(),
      cuid: input.string(),
      nano: input.string(),
      short: input.string(),
      prefixed: input.string(),
      units: input.decimal(),
    },
    (where) => db.tag.findMany({ where })
  );
  expect(await found({ ...ids, units })).toEqual([row]);
  expect(await found({ ...ids, units: "1" })).toEqual([]);
});

test("a plan is frozen JSON data, one object however often it is asked for", () => {
  const program = define(db, {}, () => db.author.findMany());
  const plan = program.compile();
  expect(plan).toBe(program.compile());
  expect(crossed(plan)).toEqual(plan);
  expect(Object.isFrozen(plan.statements[0]!.parts)).toBe(true);
});

test("an input no place names is still checked at each call", async () => {
  const counted = define(db, { price: input.decimal() }, () =>
    db.author.count()
  );
  expect(counted.compile().binds).toEqual([]);
  expect(await counted({ price: "1.5" })).toBe(6);
  await expect(counted({ price: "much" })).rejects.toThrow(ValidationError);
});

test("a definition never changes under who shares it", () => {
  const name = input.string();
  expect(name.optional()["~"]).toEqual({ kind: "string", optional: true });
  expect(name["~"]).toEqual({ kind: "string" });
  expect(Object.isFrozen(name)).toBe(true);
});

describe("a call raises what the operation raises", () => {
  test("for a row that is not there", async () => {
    const one = define(db, { name: input.string() }, ({ name }) =>
      db.author.findFirstOrThrow({ where: { name } })
    );
    await expect(one({ name: "none" })).rejects.toThrow(NotFoundError);
  });
  test("for an input its column does not take", async () => {
    const one = define(db, { id: input.string() }, ({ id }) =>
      db.author.findUnique({ where: { id } })
    );
    const refused = one({ id: "no ulid" });
    await expect(refused).rejects.toThrow(ValidationError);
    await expect(refused).rejects.toMatchObject({
      issues: [{ path: "id" }],
    });
  });
  test("for a value its column cannot hold", async () => {
    const plain = new Database(":memory:");
    const t = s.model({ id: s.int().id(), at: s.dateTime() }).map("t");
    const client = createClient({
      schema: { t },
      driver: new SQLite3Driver({ client: plain }),
    });
    plain.exec("CREATE TABLE t (id INTEGER, at TEXT)");
    plain.exec("INSERT INTO t VALUES (1, 'yesterday')");
    const all = define(client, {}, () => client.t.findMany());
    await expect(all()).rejects.toThrow(QueryError);
  });
  test("for what its database raises", async () => {
    const client = programReadClient(
      new SQLite3Driver({ client: new Database(":memory:") })
    );
    const all = define(client, {}, () => client.author.findMany());
    const error = await client.author.findMany().then(
      () => undefined,
      (raised: unknown) => raised
    );
    await expect(all()).rejects.toThrow((error as Error).message);
  });
  test.each([
    ["NOT_FOUND", NotFoundError],
    ["INVALID_INPUT", ValidationError],
    ["INVALID_RESULT", QueryError],
    ["FORBIDDEN", ForbiddenError],
    ["ASSERTION_FAILED", NestedWriteError],
    ["UNSUPPORTED_OPERATION", UnsupportedOperationError],
  ] as const)("for %s", (code: ProgramErrorCode, raised) => {
    const asked = {
      model: "author",
      verb: "findFirst",
      operation: "findFirstOrThrow",
      args: {},
    } as const;
    expect(asLibraryError(new ProgramError(code, "why"), asked)).toBeInstanceOf(
      raised
    );
  });
});

/** Any operation over any input: what a program refuses, whatever its types say. */
type Anything = Record<string, any>;
const refusal = (
  shape: InputShape,
  build: (inputs: Anything, client: Anything) => unknown,
  client: ProgramReadClient = db
) => {
  try {
    define(client, shape, (inputs) => build(inputs, client) as never);
  } catch (error) {
    return `${(error as Error).name}: ${(error as Error).message}`;
  }
  return "accepted";
};
const id = "01HV0000000000000000000100";
const [text, int, order] = [input.string(), input.int(), input.order()];

describe("refused when the program is defined", () => {
  test.each<[string, InputShape, (inputs: Anything) => unknown, string]>([
    [
      "a selected field",
      { x: input.boolean() },
      ({ x }) => ({ select: { id: x } }),
      "'x' at 'select.id' cannot stand there",
    ],
    [
      "an included relation",
      { x: input.boolean() },
      ({ x }) => ({ include: { posts: x } }),
      "'x' at 'include.posts' cannot stand there",
    ],
    [
      "an omitted field",
      { x: input.boolean() },
      ({ x }) => ({ omit: { id: x } }),
      "'x' at 'omit.id' cannot stand there",
    ],
    [
      "a distinct",
      { x: text },
      ({ x }) => ({ distinct: [x] }),
      "'x' at 'distinct.0' cannot stand there",
    ],
    [
      "a depth of recursion",
      { x: int },
      ({ x }) => ({
        select: { id: true, reports: { recurse: { depth: x } } },
      }),
      "'x' at 'select.reports.recurse.depth' cannot stand there",
    ],
    [
      "an order its schema refuses in a sentence",
      { x: order },
      ({ x }) => ({
        include: { posts: { orderBy: { _rank: { by: [{ title: x }] } } } },
      }),
      "is only supported on top-level findMany and findFirst queries.",
    ],
    [
      "a whole where",
      { x: text },
      ({ x }) => ({ where: x }),
      "'x' at 'where' cannot stand there",
    ],
    [
      "a JSON path",
      { x: text },
      ({ x }) => ({ where: { meta: { path: [x], equals: 1 } } }),
      "'x' at 'where.meta.path.0' cannot stand there",
    ],
    [
      "a list compared insensitively",
      { x: text.list() },
      ({ x }) => ({ where: { name: { in: x, mode: "insensitive" } } }),
      "cannot be a list compared insensitively",
    ],
    [
      "one, under a not",
      { x: text.list() },
      ({ x }) => ({
        where: { name: { mode: "insensitive", not: { notIn: x } } },
      }),
      "cannot be a list compared insensitively",
    ],
    [
      "one value for a list operator",
      { x: text },
      ({ x }) => ({ where: { name: { in: x } } }),
      "must be declared a `.list()`",
    ],
    [
      "a list for one value",
      { x: text.list() },
      ({ x }) => ({ where: { name: x } }),
      "cannot be sent to this database there",
    ],
    [
      "a variable order beside a cursor",
      { x: order },
      ({ x }) => ({ orderBy: { age: x }, cursor: { id } }),
      "cannot vary beside a cursor or a distinct",
    ],
    [
      "a variable order beside a distinct",
      { x: order },
      ({ x }) => ({ orderBy: { age: x }, distinct: ["age"] }),
      "cannot vary beside a cursor or a distinct",
    ],
    [
      "a variable take beside a cursor",
      { x: int },
      ({ x }) => ({ take: x, cursor: { id } }),
      "cannot vary beside a cursor or a distinct",
    ],
    [
      "a variable take beside a distinct",
      { x: int },
      ({ x }) => ({ take: x, distinct: ["age"] }),
      "cannot vary beside a cursor or a distinct",
    ],
    [
      "an order that may be left out of a relation's term",
      { x: order.optional() },
      ({ x }) => ({ orderBy: { posts: { _count: x } } }),
      "cannot be optional inside a term of an order",
    ],
    [
      "more orders of one list than are written",
      Object.fromEntries([..."abcdefg"].map((name) => [name, order])),
      (inputs) => ({
        orderBy: ["age", "name", "nick", "score", "big", "price", "rate"].map(
          (field, index) => ({ [field]: inputs["abcdefg"[index]!] })
        ),
      }),
      "makes more than 64 orders",
    ],
    [
      "a direction that is no order",
      { x: text },
      ({ x }) => ({ orderBy: { age: x } }),
      "must be declared `input.order()`",
    ],
    [
      "a take that is no int",
      { x: input.number() },
      ({ x }) => ({ take: x }),
      "must be declared `input.int()`",
    ],
    [
      "a null take",
      { x: int.nullable() },
      ({ x }) => ({ take: x }),
      "cannot be nullable",
    ],
    [
      "another kind than the column's",
      { x: text },
      ({ x }) => ({ where: { age: x } }),
      "is string, and its column takes int",
    ],
    [
      "enum values the column does not have",
      { x: input.enum(["admin", "god"]) },
      ({ x }) => ({ where: { role: x } }),
      "declares 'god', which its enum does not have",
    ],
    [
      "one decimal for two scales",
      { x: input.decimal() },
      ({ x }) => ({ where: { price: x, rate: x } }),
      "different domains (decimal)",
    ],
    [
      "one identifier of two formats",
      { x: text },
      ({ x }) => ({ where: { id: x, external: x } }),
      "different domains (id)",
    ],
    [
      "one text for an identifier and a plain column",
      { x: text },
      ({ x }) => ({ where: { id: x, name: x } }),
      "different domains (id)",
    ],
    ...["lt", "lte", "gt", "gte", "contains", "startsWith", "endsWith"].map(
      (
        operator
      ): [string, InputShape, (inputs: Anything) => unknown, string] => [
        `a null for ${operator}`,
        { x: text.nullable() },
        ({ x }) => ({ where: { nick: { [operator]: x } } }),
        "cannot be nullable",
      ]
    ),
    [
      "a null for a required column",
      { x: text.nullable() },
      ({ x }) => ({ where: { name: x } }),
      "cannot be nullable",
    ],
    [
      "a computed number",
      { x: int },
      ({ x }) => ({ take: x + 1 }),
      "TypeError: Input 'x' has no value while a program is defined",
    ],
    [
      "a composed text",
      { x: text },
      ({ x }) => ({ where: { name: `%${x}` } }),
      "TypeError: Input 'x' has no value while a program is defined",
    ],
    [
      "a text made JSON",
      { x: text },
      ({ x }) => ({ where: { name: JSON.stringify({ x }) } }),
      "TypeError: Input 'x' has no value while a program is defined",
    ],
    [
      "a filtered field",
      { x: text },
      ({ x }) => ({ where: { [x]: 1 } }),
      "TypeError: Input 'x' has no value while a program is defined",
    ],
  ])("%s", (_name, shape, args, message) => {
    expect(
      refusal(shape, (inputs, client) => client.author.findMany(args(inputs)))
    ).toMatch(message);
  });

  test.each<
    [
      string,
      InputShape,
      (inputs: Anything, client: Anything) => unknown,
      string,
    ]
  >([
    [
      "a grouped field",
      { x: text },
      ({ x }, client) => client.author.groupBy({ by: [x] }),
      "'x' at 'by.0' cannot stand there",
    ],
    [
      "a unique row that may be unnamed",
      { x: text.optional() },
      ({ x }, client) => client.author.findUnique({ where: { id: x } }),
      "cannot be optional",
    ],
    [
      "a take of one row",
      { x: int },
      ({ x }, client) => client.author.findFirst({ take: x }),
      "'x' at 'take' cannot stand there",
    ],
    [
      "a write",
      { x: text },
      ({ x }, client) =>
        client.comment.create({ data: { id: 99, text: x, postId: 1 } }),
      "A program cannot create yet",
    ],
    [
      "a raw query",
      {},
      (_, client) => client.$queryRaw`SELECT 1`,
      "one operation of a model",
    ],
    [
      "an answer that is no operation",
      {},
      () => Promise.resolve([]),
      "one operation of a model",
    ],
    [
      "an operation the client itself refuses",
      {},
      (_, client) => client.author.findMany({ where: { nothing: 1 } }),
      "nothing",
    ],
  ])("%s", (_name, shape, build, message) => {
    expect(refusal(shape, build)).toMatch(message);
  });

  test("another client's operation", () => {
    const other = programReadClient(new SQLite3Driver({ client: raw }));
    expect(refusal({}, () => other.author.findMany())).toMatch(
      "described with the client it is defined on"
    );
  });
  test("an extended client", () => {
    const extended = db.$extends(softDelete({ models: {} }));
    expect(
      refusal({}, () => extended.author.findMany(), extended as never)
    ).toMatch("cannot run on an extended client");
  });
  test("a database no runner speaks to", () => {
    const t = s.model({ id: s.int().id() }).map("t");
    const client = createClient({
      schema: { t },
      driver: new ClickHouseDriver({ url: "http://none" }),
    });
    expect(() => define(client, {}, () => client.t.findMany())).toThrow(
      "Programs do not run on clickhouse."
    );
  });
  test("an operation its model does not have", () => {
    const post = s.model({ id: s.int().id(), title: s.string() }).map("post");
    const titles = s.view(() => post, { select: { title: true } }).map("t");
    const client = createClient({
      schema: { post, titles },
      driver: new SQLite3Driver({ client: raw }),
    });
    expect(
      refusal(
        { x: text },
        ({ x }, { titles }) => titles.findUnique({ where: { title: x } }),
        client as never
      )
    ).toMatch("View 'titles' has no key for findUnique.");
  });
});

/** Clients that compile and never connect. */
const compiling = (driver: AnyDriver) => programReadClient(driver);
const pg = compiling(new PgDriver({ databaseUrl: "postgres://none/none" }));
const mysql = compiling(new MySQL2Driver({ databaseUrl: "mysql://none/none" }));

/** What a D1 binding answers of a statement that touched no row. */
const NOTHING_WRITTEN = {
  success: true,
  results: [],
  meta: { changes: 0, last_row_id: 0 },
};
const statement = {
  bind: () => statement,
  run: async () => NOTHING_WRITTEN,
};
const d1 = compiling(
  new D1Driver({ database: { prepare: () => statement } as never })
);

describe("each database is sent its own form", () => {
  test.each([
    ["PostgreSQL", pg, "pg"],
    ["MySQL", mysql, "mysql"],
    ["D1", d1, "d1"],
  ])("%s, for every read of the corpus", (_name, client, target) => {
    for (const { plan } of programReadCorpus(client)) {
      expect(plan.target).toBe(target);
      expect(crossed(plan)).toEqual(plan);
    }
  });
  const windowed = (client: ProgramReadClient) =>
    JSON.stringify(
      define(
        client,
        {
          names: input.string().list(),
          take: int.optional(),
          skip: int.optional(),
        },
        ({ names, take, skip }) =>
          client.author.findMany({
            select: { id: true },
            where: { name: { in: names } },
            take,
            skip,
          })
      ).compile().statements
    );
  test("PostgreSQL one array, and parameters for a window", () => {
    const written = windowed(pg);
    expect(written).toContain(`= ANY(",{"p":2},")"`);
    expect(written).toContain(`" LIMIT ",{"c":1,"b":{"absent":["NULL"]`);
    expect(written).toContain(`"present":[{"p":0}]`);
  });
  test("MySQL a parameter a member, and a window written in the statement", () => {
    const written = windowed(mysql);
    expect(written).toContain(`IN (",{"e":2},")`);
    expect(written).toContain(`"present":[{"i":0}]`);
  });
});

describe("PostgreSQL alone", () => {
  const doc = s
    .model({
      code: s.string().id(),
      title: s.string(),
      at: s.vector().dimension(2),
    })
    .index(["title"], { type: "fulltext", language: "english" })
    .map("doc");
  const loose = s.model({ code: s.string().unique(), title: s.string() });
  const client = createClient({
    schema: { doc, loose },
    driver: new PgDriver({
      databaseUrl: "postgres://none/none",
      pgvector: true,
    }),
  });
  const titled = { _relevance: { fields: ["title"], search: "a" } };
  const near = (more: object) => ({
    at: { _distance: { to: [0, 1], metric: "l2", ...more } },
  });
  test.each<[string, InputShape, (inputs: Anything) => unknown, string]>([
    [
      "a fused order",
      { x: int },
      ({ x }) => ({ take: 2, skip: x, orderBy: { _rank: { by: [titled] } } }),
      "'x' at 'skip' cannot vary beside `orderBy._rank`.",
    ],
    [
      "the depth of a fused order",
      { x: int },
      ({ x }) => ({ orderBy: { _rank: { by: [titled], candidates: x } } }),
      "'x' at 'orderBy._rank.candidates' cannot stand there",
    ],
    [
      "the count of an approximate search",
      { x: int },
      ({ x }) => ({ take: x, orderBy: near({ approximate: true }) }),
      "'x' at 'take' cannot vary an approximate vector search.",
    ],
    [
      "a searched text",
      { x: text },
      ({ x }) => ({ where: { title: { search: { query: x } } } }),
      "'x' at 'where.title.search.query' cannot stand there",
    ],
    [
      "a searched vector",
      { x: input.number().list() },
      ({ x }) => ({ orderBy: near({ to: x }) }),
      "'x' at 'orderBy.at._distance.to' cannot stand there",
    ],
  ])("refuses %s", (_name, shape, args, message) => {
    expect(
      refusal(
        shape,
        (inputs) => client.doc.findMany(args(inputs) as never),
        client as never
      )
    ).toMatch(message);
  });
  test("a list nothing else orders is unordered without its order", () => {
    const { statements } = define(client, { x: order.optional() }, ({ x }) =>
      client.loose.findMany({ select: { code: true }, orderBy: { title: x } })
    ).compile();
    expect(JSON.stringify(statements)).toContain(`"absent":["(SELECT NULL)"]`);
  });
  test("skip may vary on an approximate vector search when take and order are fixed", () => {
    const plan = define(client, { x: int }, ({ x }) =>
      client.doc.findMany({
        select: { code: true },
        take: 5,
        skip: x,
        orderBy: {
          at: { _distance: { to: [0, 1], metric: "l2", approximate: true } },
        },
      })
    ).compile();
    expect(plan.inputs).toEqual([
      { name: "x", kind: "int", nonNegative: true },
    ]);
  });
});

describe("the parameters of an SQL fragment", () => {
  const filtered = (value: unknown, shape: InputShape = {}) =>
    refusal(shape, (inputs, client) =>
      client.author.findMany({
        where: { age: { equals: sql`${inputs.x ?? value}` } },
      })
    );
  test("are written as JSON data, each as its client is given it", () => {
    const { binds } = define(db, {}, () =>
      db.author.findMany({
        where: {
          age: {
            equals: sql`f(${null}, ${true}, ${"a"}, ${1.5}, ${2n}, ${new Date(0)}, ${new Uint8Array([1])}, ${[1, "b"]})`,
          },
        },
      })
    ).compile();
    expect(binds.map((bind) => bind.k === "const" && bind.v)).toEqual([
      null,
      1,
      "a",
      1.5,
      { $t: "bigint", v: "2" },
      { $t: "date", v: "1970-01-01T00:00:00.000Z" },
      { $t: "bytes", v: "01" },
      [1, "b"],
    ]);
  });
  test("are the digits of a bigint where a client binds none", () => {
    const { binds } = define(d1, {}, () =>
      d1.author.findMany({ where: { big: { equals: sql`${2n}` } } })
    ).compile();
    expect(binds).toEqual([{ k: "const", v: "2" }]);
  });
  test("are no input, and nothing JSON cannot hold", () => {
    expect(filtered(undefined, { x: int })).toMatch(
      "Input 'x' cannot stand inside an SQL fragment"
    );
    expect(filtered({ a: 1 })).toMatch("a parameter that JSON cannot hold");
    expect(filtered(Number.NaN)).toMatch("a parameter that JSON cannot hold");
  });
});

describe("Cloudflare D1", () => {
  test("a statement that references more relations than it reads is refused when the program is defined", () => {
    expect(
      refusal(
        { x: text.optional() },
        ({ x }, client) =>
          client.author.findMany({
            where: {
              AND: Array.from({ length: 257 }, () => ({
                posts: { some: { title: x } },
              })),
            },
          }),
        d1
      )
    ).toMatch("references more than 256 relations");
  });
  test("a statement that may outgrow it is refused when the program is defined", () => {
    expect(
      refusal(
        { x: text },
        ({ x }, client) =>
          client.author.findMany({
            where: { OR: Array.from({ length: 3000 }, () => ({ nick: x })) },
          }),
        d1
      )
    ).toMatch("may exceed the 100000 bytes D1 takes");
  });
  test("more members than it binds are refused by name", async () => {
    const some = define(d1, { ages: int.list() }, ({ ages }) =>
      d1.author.findMany({ where: { age: { in: ages } } })
    );
    await expect(some({ ages: [1, 2] })).resolves.toEqual([]);
    await expect(
      some({ ages: Array.from({ length: 101 }, (_, index) => index) })
    ).rejects.toThrow("needs 101 bind params");
  });
});

describe("driverSend", () => {
  const statements = [
    { sql: "INSERT INTO kept VALUES (?)", params: [1] },
    { sql: "INSERT INTO kept VALUES (?)", params: [1] },
  ];
  const kept = () => {
    const client = new Database(":memory:");
    client.exec("CREATE TABLE kept (id INTEGER PRIMARY KEY)");
    return client;
  };
  test("several statements stand or fall together", async () => {
    const client = kept();
    const send = driverSend(new SQLite3Driver({ client }));
    await expect(send(statements)).rejects.toThrow();
    expect(client.prepare("SELECT * FROM kept").all()).toEqual([]);
    const [written, read] = await send([
      statements[0]!,
      { sql: "SELECT id FROM kept", params: [] },
    ]);
    expect(written!.rowCount).toBe(1);
    expect(read!.rows).toEqual([{ id: 1n }]);
  });
  test("a driver with no transaction is sent one batch", async () => {
    const batches: unknown[] = [];
    const send = driverSend(
      new D1Driver({
        database: {
          prepare: (sql: string) => ({
            bind: (...params: unknown[]) => ({ sql, params }),
          }),
          batch: async (batch: unknown[]) => {
            batches.push(batch);
            return batch.map(() => NOTHING_WRITTEN);
          },
        } as never,
      })
    );
    await send(statements);
    expect(batches).toEqual([statements]);
  });
});
