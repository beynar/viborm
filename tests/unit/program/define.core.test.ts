import vm from "node:vm";
import { createClient } from "@client/client";
import { BunSQLDriver } from "@drivers/bun-sql";
import { ClickHouseDriver } from "@drivers/clickhouse";
import { D1Driver } from "@drivers/d1";
import { createDurableObjectDriver } from "@drivers/durable-object";
import {
  type AnyDriver,
  type DriverResultParser,
  sqliteResultParser,
} from "@drivers/exports";
import { MySQL2Driver } from "@drivers/mysql2";
import { PgDriver } from "@drivers/pg";
import { SQLite3Driver } from "@drivers/sqlite3";
import {
  NotFoundError,
  QueryError,
  UnsupportedOperationError,
  ValidationError,
} from "@errors";
import { createFailureError } from "@query-engine/batch-error-attribution";
import { s } from "@schema";
import { sql } from "@sql";
import { permissions } from "@src/permissions";
import {
  type CompiledPlan,
  define,
  type InputObject,
  type InputShape,
  type InputSpec,
  type InputString,
  type ProgramParams,
  type ServerObject,
  type ServerShape,
  type ServerSpec,
  type ServerString,
} from "@src/program";
import { asLibraryError } from "@src/program/define";
import { driverSend } from "@src/program/driver-send";
import {
  ProgramError,
  type ProgramErrorCode,
  type ProgramErrorFacts,
} from "@src/program/error";
import { parseInputSpec } from "@src/program/input";
import {
  d1Send,
  neonHttpSend,
  pgSend,
  run,
  runMany,
  sqliteSend,
} from "@src/program/run-entry";
import {
  type ProgramReadClient,
  programReadClient,
  programReadCorpus,
  programReads,
  settleReads,
} from "@tests/fixtures/program-read/corpus";
import { syncLiveSchema } from "@tests/fixtures/sync-schema";
import { Decimal } from "@validation/primitives/decimal-value";
import { v } from "@validation/primitives/v";
import Database from "better-sqlite3";
import { beforeAll, describe, expect, test } from "vitest";
import { plan as handWritten, recorder } from "./plans";

const raw = new Database(":memory:");
const db = programReadClient(new SQLite3Driver({ client: raw }));
const crossed = <T>(plan: T): T => JSON.parse(JSON.stringify(plan));

let answered: Awaited<ReturnType<typeof settleReads>>;
beforeAll(async () => {
  await syncLiveSchema(db);
  answered = await settleReads(programReads, db, sqliteSend(raw));
});

test("every read of the corpus answers alike by the client, the program and its plan", () => {
  const { direct, program, plan } = answered;
  expect(direct.filter((read) => read.error)).toEqual([
    { name: "findUniqueOrThrow #1", error: "NOT_FOUND" },
    { name: "findFirstOrThrow #1", error: "NOT_FOUND" },
  ]);
  expect(program).toEqual(direct);
  expect(plan).toEqual(direct);
});

test("ten optional filters are ten choices, not 1024 statements", async () => {
  const shape = {
    name: "string?",
    nick: "string | null?",
    age: "int?",
    score: "number?",
    active: "boolean?",
    big: "bigint?",
    price: "decimal?",
    bornOn: "date?",
    since: "dateTime?",
    role: { type: "enum", values: ["admin", "editor"], optional: true },
  } as const;
  const filtered = define(
    db,
    { input: shape },
    ({ db, input: { since, ...equal } }) =>
      db.author.findMany({
        where: { ...equal, createdAt: { gte: since } },
        orderBy: { id: "asc" },
      })
  );
  const plan = filtered.plan;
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
      input: {
        id: "string",
        ksuid: "string",
        cuid: "string",
        nano: "string",
        short: "string",
        prefixed: "string",
        units: "decimal",
      },
    },
    ({ db, input }) => db.tag.findMany({ where: input })
  );
  expect(await found({ ...ids, units })).toEqual([row]);
  expect(await found({ ...ids, units: "1" })).toEqual([]);
});

test("a plan is frozen JSON data, one object however often it is asked for", () => {
  const program = define(db, ({ db }) => db.author.findMany());
  const plan = program.plan;
  expect(plan).toBe(program.plan);
  expect(crossed(plan)).toEqual(plan);
  expect(Object.isFrozen(plan.statements[0]!)).toBe(true);
  expect(Object.keys(program)).toContain("plan");
});

describe("an input is declared", () => {
  const compiled = (spec: InputSpec) =>
    define(db, { input: { x: spec } }, ({ db, input }) =>
      db.author.findMany({ where: { name: { in: input.x as string[] } } })
    ).plan;

  test.each<[InputString, InputObject]>([
    ["string[]", { type: "string", list: true }],
    ["string[]?", { type: "string", list: true, optional: true }],
  ])("as %s or as an object, alike", (text, object) => {
    const [one, other] = [compiled(text), compiled(object)];
    expect(one.inputs).toEqual([["x", text]]);
    expect(other.id).toBe(one.id);
    expect(other).toEqual(one);
  });
  test("under `server`, apart from what a caller gives", () => {
    const given = (spec: ServerSpec) =>
      define(db, { server: { x: spec } }, ({ db, server }) =>
        db.author.findMany({ where: { name: { in: server.x as string[] } } })
      ).plan;
    const text: ServerString = "string[]";
    const object: ServerObject = { type: "string", list: true };
    expect(given(text).inputs).toBeUndefined();
    expect(given(text).bound).toEqual([["x", "string[]"]]);
    expect(given(object)).toEqual(given(text));
  });

  const MODIFIED = [
    ["", {}],
    ["?", { optional: true }],
    ["[]", { list: true }],
    ["[]?", { list: true, optional: true }],
    [" | null", { nullable: true }],
    [" | null?", { nullable: true, optional: true }],
    ["[] | null", { list: true, nullable: true }],
    ["[] | null?", { list: true, nullable: true, optional: true }],
  ] as const;
  test.each([
    ["string", "string"],
    ["int", "int"],
    ["number", "number"],
    ["boolean", "boolean"],
    ["bigint", "bigint"],
    ["decimal", "decimal"],
    ["dateTime", "datetime"],
    ["date", "date"],
    ["time", "time"],
    ["blob", "blob"],
    ["json", "json"],
  ] as const)("%s, with each modifier", (type, kind) => {
    for (const [marks, facts] of MODIFIED)
      for (const bound of [false, true]) {
        const said = { type: kind, ...facts, ...(bound && { bound }) };
        for (const spec of [`${type}${marks}`, { type, ...facts }])
          expect(parseInputSpec("x", spec, bound)).toEqual(said);
      }
  });
  test("an order, and an enum of its values", () => {
    expect(parseInputSpec("x", "order")).toEqual({ type: "order" });
    const maybe = { type: "order", optional: true };
    expect(parseInputSpec("x", "order?")).toEqual(maybe);
    const object = { type: "order", optional: true };
    expect(parseInputSpec("x", object)).toEqual(maybe);

    const values = ["draft", "live"];
    const status = { type: "enum", enumValues: ["draft", "live"] };
    const facts = parseInputSpec("x", { type: "enum", values });
    expect(facts).toEqual(status);
    // Its own copy, which who declared it cannot change.
    values.push("gone");
    expect(facts).toEqual(status);
    const mine = { list: true, optional: true, nullable: true };
    expect(
      parseInputSpec("x", { type: "enum", values: ["a"], ...mine }, true)
    ).toEqual({ type: "enum", enumValues: ["a"], ...mine, bound: true });
  });
  test("by `true` alone: `false` and `undefined` say nothing", () => {
    const facts = parseInputSpec("x", {
      type: "int",
      optional: false,
      nullable: false,
      list: undefined,
    });
    expect(facts).toStrictEqual({ type: "int" });
    const bare = Object.assign(Object.create(null), { type: "int" });
    expect(parseInputSpec("x", bare)).toEqual({ type: "int" });
  });

  test.each([
    "",
    "str",
    "datetime",
    "object",
    "toString",
    "String",
    "string|null",
    "string??",
    "string?[]",
    "string[][]",
    "string | null[]",
    " string",
    "string\n",
    "bound:",
    "bound:string",
    "bound:order",
    "string:bound",
  ])("never as the text '%s'", (spec) => {
    expect(refused(spec)).toMatch(
      `UnsupportedOperationError: Input 'x' ('${spec}') has no known type: write one of string, int`
    );
  });
  test.each<[string, unknown, string]>([
    ["a list of orders", "order[]", "('order[]') takes no 'list'"],
    ["an order or null", "order | null", "takes no 'nullable'"],
    ["what is bound", { type: "string", bound: true }, "takes no 'bound'"],
    ["what is not", { type: "string", bound: false }, "takes no 'bound'"],
    [
      "a bare list of values",
      ["draft", "live"],
      `Input 'x' is a list: write an enum as { type: "enum", values: ["a", "b"] }.`,
    ],
    ["a bare list of none", [], "Input 'x' is a list"],
    ["an order object's list", { type: "order", list: false }, "no 'list'"],
    ["an enum by its name", "enum", "('enum') must list the values"],
    [
      "an enum of nothing",
      { type: "enum", values: [] },
      "must list the values of its enum",
    ],
    ["an enum of numbers", { type: "enum", values: ["a", 1] }, "each a string"],
    [
      "an enum with a hole",
      // biome-ignore lint/suspicious/noSparseArray: a hole is no value.
      { type: "enum", values: ["a", , "b"] },
      "each a string",
    ],
    ["an enum object without values", { type: "enum" }, "must list the values"],
    [
      "an enum object of one text",
      { type: "enum", values: "draft" },
      "must list the values",
    ],
    [
      "values of what is no enum",
      { type: "string", values: ["a"] },
      "takes no 'values'",
    ],
    [
      "a key no input has",
      { type: "string", minLength: 1 },
      "Input 'x' takes no 'minLength'.",
    ],
    [
      "a modifier in text",
      { type: "string", optional: "true" },
      "must say 'optional' with a boolean",
    ],
    [
      "a modifier that is null",
      { type: "string", nullable: null },
      "must say 'nullable' with a boolean",
    ],
    [
      "a modifier in a number",
      { type: "string", list: 1 },
      "must say 'list' with a boolean",
    ],
    ["an unknown type", { type: "datetime" }, "has no known type"],
    ["a text for a type", { type: "string?" }, "has no known type"],
    ["no type", {}, "has no known type"],
    ["null", null, "has no known type"],
    ["undefined", undefined, "has no known type"],
    ["a number", 1, "has no known type"],
    ["a function", () => "string", "has no known type"],
    [
      "a class",
      new (class {
        type = "string";
      })(),
      "has no known type",
    ],
    ["an inherited type", Object.create({ type: "string" }), "no known type"],
  ])("never as %s", (_name, spec, message) => {
    expect(refused(spec)).toMatch(message);
    expect(refused(spec)).toMatch("UnsupportedOperationError: Input 'x'");
  });
  const refused = (spec: unknown) =>
    refusal({ x: spec } as InputShape, (_, client) => client.author.count());

  test.each<[string, unknown]>([
    ["a list", ["string"]],
    ["null", null],
    ["a text", "string"],
    ["a function", () => db.author.count()],
    ["a map", new Map([["x", "string"]])],
  ])("in a plain object, not %s", (_name, shape) => {
    expect(
      refusal(shape as InputShape, (_, client) => client.author.count())
    ).toMatch(
      "UnsupportedOperationError: A program names what it takes under 'input' in a plain object"
    );
  });

  describe("by the server", () => {
    const given = (spec: unknown) => () =>
      define(db, { server: { x: spec as ServerSpec } }, ({ db }) =>
        db.author.count()
      );
    test.each([
      "order",
      "order?",
      { type: "order" },
    ])("never as an order: %o", (spec) => {
      expect(given(spec)).toThrow(
        "Server input 'x' cannot be 'order': declare sort directions under 'input'."
      );
    });
    test("in the words an input has, and named as the server's", () => {
      expect(given("bound:string")).toThrow(
        "Server input 'x' ('bound:string') has no known type"
      );
      // Nor is it told to write what is refused of it.
      expect(given("strng")).toThrow("json, point, vector, enum, rows, as in");
      expect(given(["a"])).toThrow("Server input 'x' is a list");
      expect(given({ type: "int", bound: true })).toThrow(
        "Server input 'x' takes no 'bound'"
      );
    });
  });
});

describe("the parameters of a program", () => {
  const count = () => db.author.count();
  const defined = (params: unknown) => () =>
    define(db, params as ProgramParams, count);
  test.each<[string, unknown]>([
    ["a list", []],
    ["null", null],
    ["undefined", undefined],
    ["a text", "string"],
    ["a function", count],
    ["a map", new Map()],
  ])("are a plain object, not %s", (_name, params) => {
    expect(defined(params)).toThrow(
      "A program declares its parameters in a plain object"
    );
  });
  test.each<[string, unknown, string]>([
    ["an input at the top", { id: "string" }, "id"],
    ["a section misspelt", { inputs: { id: "string" } }, "inputs"],
    ["a key more", { input: { id: "string" }, extra: {} }, "extra"],
    ["a symbol", { [Symbol("s")]: {} }, "Symbol(s)"],
  ])("have two sections, and refuse %s", (_name, params, key) => {
    expect(defined(params)).toThrow(
      `A program declares parameters under \`input\` and \`server\`, not '${key}'.`
    );
  });
  test("may leave out either section, or both", async () => {
    const { id } = define(db, ({ db }) => db.author.count()).plan;
    for (const params of [
      {},
      { input: undefined, server: undefined },
      { input: {}, server: {} },
    ]) {
      const program = define(db, params, count);
      expect(program.plan.id).toBe(id);
      expect(await program()).toBe(await db.author.count());
    }
  });
  test("are two sets of names: one may be in both", async () => {
    const program = define(
      db,
      { input: { id: "string" }, server: { id: "string" } },
      ({ db, input, server }) =>
        db.author.findMany({
          where: { name: input.id, NOT: { name: server.id } },
          select: { name: true },
        })
    );
    const { inputs, bound } = program.plan;
    expect([inputs, bound]).toEqual([[["id", "string"]], [["id", "string"]]]);
    const plan = crossed(program.plan);
    for (const [mine, theirs, rows] of [
      ["Ada", "none", [{ name: "Ada" }]],
      ["Ada", "Ada", []],
    ] as const) {
      const given = [{ id: mine }, { id: theirs }] as const;
      expect(await program(...given)).toEqual(rows);
      expect(await run(sqliteSend(raw), plan, ...given)).toEqual(rows);
    }
  });
  test("are given frozen, and no context takes another key", () => {
    define(
      db,
      { input: { id: "string" }, server: { org: "string" } },
      (context) => {
        const { db: mine, input, server } = context;
        expect(mine).toBe(db);
        expect(Object.keys(context)).toEqual([
          "db",
          "input",
          "server",
          "step",
          "when",
          "match",
          "each",
        ]);
        for (const each of [context, input, server])
          expect(Object.isFrozen(each)).toBe(true);
        return db.author.count({ where: { id: input.id, nick: server.org } });
      }
    );
  });
  test("are each used, and said to be the server's where they are", () => {
    expect(defined({ input: { x: "int" } })).toThrow(
      "Input 'x' is declared but never used in the operation."
    );
    expect(defined({ server: { x: "int" } })).toThrow(
      "Server input 'x' is declared but never used in the operation."
    );
  });
});

describe("the server's values, fixed once", () => {
  const governed = db.$extends(
    permissions({
      actor: v.object({ name: v.string() }),
      models: { author: { read: { name: { actor: "name" } } } },
    })
  );
  const ada = { actor: { name: "Ada" } };
  const none = null as never;

  test("of a client with an actor, called with nothing", async () => {
    const counted = define(governed, ({ db }) => db.author.count());
    const asAda = counted.with(ada);
    expect(await asAda()).toBe(await db.author.count({ where: ada.actor }));
    expect(await asAda({})).toBe(await asAda());
    for (const given of [null, 123, []])
      await expect(asAda(given as never)).rejects.toThrow(ValidationError);
    await expect(counted.with(none)()).rejects.toThrow(ValidationError);
    await expect(counted.with(undefined as never)()).rejects.toThrow("actor");
  });
  test("beside what each call passes", async () => {
    const searched = define(
      db,
      { input: { search: "string" }, server: { name: "string" } },
      ({ db, input, server }) =>
        db.author.count({
          where: {
            name: server.name,
            AND: { name: { contains: input.search } },
          },
        })
    );
    const scoped = searched.with({ name: "Ada" });
    for (const search of ["Ad", "zz"])
      expect(await scoped({ search })).toBe(
        await searched({ search }, { name: "Ada" })
      );
    expect(await scoped({ search: "Ad" })).toBeGreaterThan(0);
    await expect(scoped(none)).rejects.toThrow(ValidationError);
    await expect(searched.with(none)({ search: "Ad" })).rejects.toThrow(
      ValidationError
    );
    // What the server fixed is no caller's to give.
    await expect(
      scoped({ search: "Ad", name: "Bob" } as never)
    ).rejects.toThrow(ValidationError);
  });
  test("snapshots bound values so later mutation cannot change calls", async () => {
    const row = await db.author.findFirstOrThrow({
      where: { avatar: { not: null } },
    });
    const actor = { name: row.name };
    const names = [row.name];
    const counted = define(
      governed,
      { server: { names: "string[]", at: "dateTime", avatar: "blob" } },
      ({ db, server }) =>
        db.author.count({
          where: {
            name: { in: server.names },
            createdAt: { lte: server.at },
            avatar: server.avatar,
          },
        })
    );
    const at = new Date(row.createdAt.getTime());
    const avatar = new Uint8Array(row.avatar!);
    const bound = counted.with({ actor, names, at, avatar });
    expect(await bound()).toBe(1);
    // Mutating the original references after `.with(...)` does not affect calls.
    actor.name = "Nobody";
    names[0] = "Nobody";
    at.setUTCFullYear(1990);
    avatar[0] = (avatar[0]! + 1) % 256;
    expect(await bound()).toBe(1);
    // Non-plain and cyclic server inputs do not crash `.with(...)` and are refused at call time.
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    await expect(counted.with(cyclic as never)()).rejects.toThrow(
      ValidationError
    );
    const boxed = { actor: new Map(), names, at, avatar };
    await expect(counted.with(boxed as never)()).rejects.toThrow(
      ValidationError
    );

    // Class-instance and foreign-realm actors are snapshotted once; mutating
    // them afterwards does not change the fixed binding, and class instances
    // are still refused as JSON documents.
    class Actor {
      name: string;
      constructor(name: string) {
        this.name = name;
      }
    }
    const instanceActor = new Actor("ada");
    const foreignActor = vm.runInNewContext('({ name: "ada" })') as {
      name: string;
    };
    const byInstance = counted.with({
      actor: instanceActor,
      names: ["ada"],
      at: new Date(row.createdAt.getTime()),
      avatar: new Uint8Array(row.avatar!),
    });
    const byForeign = counted.with({
      actor: foreignActor,
      names: ["ada"],
      at: new Date(row.createdAt.getTime()),
      avatar: new Uint8Array(row.avatar!),
    });
    instanceActor.name = "Nobody";
    foreignActor.name = "Nobody";
    expect(await byInstance()).toBe(1);
    expect(await byForeign()).toBe(1);

    // Non-enumerable own properties on a class instance are preserved by `.with()`.
    class HiddenField {
      constructor(value: string) {
        Object.defineProperty(this, "name", {
          value,
          enumerable: false,
          writable: true,
        });
      }
    }
    const byOptionalName = define(
      db,
      { server: { name: "string?" } },
      ({ db, server }) => db.author.count({ where: { name: server.name } })
    );
    const hiddenInstance = new HiddenField("ada") as unknown as {
      name: string;
    };
    const directCount = await byOptionalName({}, hiddenInstance);
    const boundHidden = byOptionalName.with(hiddenInstance);
    hiddenInstance.name = "Nobody";
    expect(await boundHidden()).toBe(directCount);
    expect(directCount).toBe(1);

    const byJson = define(
      db,
      { server: { doc: "json", price: "decimal?" } },
      ({ db, server }) =>
        db.author.count({
          where: { meta: { equals: server.doc }, price: server.price },
        })
    );
    expect(
      await byJson.with({
        doc: { level: 1, tags: ["x", 1] },
        price: new Decimal(row.price),
      })()
    ).toBe(1);
    await expect(
      byJson.with({ doc: new Actor("ada") as never })()
    ).rejects.toThrow(ValidationError);
  });
  test("each once, wherever it stands: one list or object given twice", async () => {
    const actor = { name: "ada" };
    const names = ["ada", "Bob"];
    const doc = { level: 1, tags: ["x", 1] };
    const counted = define(
      governed,
      {
        server: {
          names: "string[]",
          others: "string[]",
          doc: "json",
          same: "json",
        },
      },
      ({ db, server }) =>
        db.author.count({
          where: {
            AND: [
              { name: { in: server.names } },
              { name: { in: server.others } },
              { meta: { equals: server.doc } },
              { meta: { equals: server.same } },
            ],
          },
        })
    );
    const bound = counted.with({
      actor,
      names,
      others: names,
      doc,
      same: doc,
    });
    expect(await bound()).toBe(1);
    names.splice(0, 2, "Nobody");
    actor.name = "Nobody";
    doc.level = 9;
    doc.tags.length = 0;
    expect(await bound()).toBe(1);
  });
  test("a hole in a list and a value that is none are refused by each call", async () => {
    const counted = define(
      db,
      { server: { names: "string[]" } },
      ({ db, server }) =>
        db.author.count({ where: { name: { in: server.names } } })
    );
    // biome-ignore lint/suspicious/noSparseArray: a hole is no value.
    const holed = counted.with({ names: ["Ada", , "Bob"] as string[] });
    await expect(holed()).rejects.toThrow("Input 'names[1]'");
    const trailing = counted.with({ names: new Array(2) });
    await expect(trailing()).rejects.toThrow("Input 'names[0]'");
    // Own enumerable `__proto__` cannot hijack a sparse array snapshot.
    const hijacked: string[] = new Array(1);
    Object.defineProperty(hijacked, "__proto__", {
      value: ["ada"],
      enumerable: true,
    });
    await expect(counted.with({ names: hijacked })()).rejects.toThrow(
      "Input 'names[0]'"
    );
    // Non-enumerable numeric elements are still copied like the direct call sees them.
    const hiddenElem: string[] = [];
    Object.defineProperty(hiddenElem, "0", {
      value: "ada",
      enumerable: false,
    });
    expect(await counted.with({ names: hiddenElem })()).toBe(
      await counted({}, { names: hiddenElem })
    );
  });
  test("of a program that takes any, and no other", async () => {
    const counted = define(db, ({ db }) => db.author.count());
    expect("with" in counted).toBe(false);
    // @ts-expect-error -- its server gives nothing
    expect(counted.with).toBeUndefined();
    const named = define(db, { input: { name: "string" } }, ({ db, input }) =>
      db.author.count({ where: input })
    );
    expect("with" in named).toBe(false);
    // A dynamic `server` section keeps `with` even when empty at runtime.
    const dynamicServer: ServerShape = {};
    const open = define(db, { server: dynamicServer }, ({ db }) =>
      db.author.count()
    );
    expect(await open.with({})()).toBe(await db.author.count());
  });
});

describe("a default stands for what a call leaves out", () => {
  const document = { $t: "bigint", v: "1", deep: [{ $t: "bytes" }, null] };
  const bytes = new Uint8Array([1, 255]);
  /** Each kind, by a field it is compared with, and how the plan holds it. */
  const KINDS: [string, InputObject, string, unknown][] = [
    ["a text", { type: "string", default: "Ada" }, "name", "Ada"],
    ["an empty text", { type: "string", default: "" }, "name", ""],
    ["an int", { type: "int", default: 20 }, "age", 20],
    ["zero", { type: "int", default: 0 }, "age", 0],
    ["a number", { type: "number", default: 1.5 }, "score", 1.5],
    ["false", { type: "boolean", default: false }, "active", false],
    [
      "a bigint",
      { type: "bigint", default: 9_007_199_254_740_994n },
      "big",
      { $t: "bigint", v: "9007199254740994" },
    ],
    ["a decimal", { type: "decimal", default: "10.250" }, "price", "10.25"],
    [
      "an instant",
      { type: "dateTime", default: new Date(Date.UTC(2024, 0, 2)) },
      "createdAt",
      "2024-01-02T00:00:00.000Z",
    ],
    [
      "a date",
      { type: "date", default: new Date(Date.UTC(1991, 1, 2)) },
      "bornOn",
      "1991-02-02",
    ],
    ["a time", { type: "time", default: "07:30:00" }, "wakes", "07:30:00.000"],
    [
      "bytes",
      { type: "blob", default: bytes },
      "avatar",
      { $t: "bytes", v: "01ff" },
    ],
    [
      "an enum's value",
      { type: "enum", values: ["admin", "editor"], default: "editor" },
      "role",
      "editor",
    ],
    [
      "an identifier",
      { type: "string", default: "0190B6A0-0000-7000-8000-000000000101" },
      "external",
      "0190b6a0-0000-7000-8000-000000000101",
    ],
    ["null", { type: "string", nullable: true, default: null }, "nick", null],
  ];
  test.each(
    KINDS
  )("%s, as a caller's and as the server's", async (_name, spec, field, held) => {
    const where = ({ input, server }: Anything) =>
      db.author.findMany({
        where: { [field]: input.x ?? server.x },
        orderBy: { id: "asc" },
      });
    const given = (spec as { default: unknown }).default;
    const expected = await db.author.findMany({
      where: { [field]: given },
      orderBy: { id: "asc" },
    });
    const asked = define(db, { input: { x: spec } }, where);
    const served = define(db, { server: { x: spec as ServerSpec } }, where);
    const [slot] = asked.plan.inputs!;
    expect(slot).toMatchObject({ name: "x", default: held });
    expect(served.plan.bound).toEqual([slot]);
    expect(crossed(asked.plan)).toEqual(asked.plan);
    const send = sqliteSend(raw);
    for (const answer of [
      asked(),
      asked({}),
      asked({ x: undefined }),
      asked({ x: given } as never),
      run(send, crossed(asked.plan)),
      served({}, {}),
      served.with({})(),
      run(send, crossed(served.plan), {}, {}),
    ])
      expect(await answer).toEqual(expected);
  });
  test("a list, each member as its kind", async () => {
    const program = define(
      db,
      {
        input: {
          bigs: { type: "bigint", list: true, default: [1n, 2n] },
          files: { type: "blob", list: true, default: [bytes] },
          names: { type: "string", list: true, default: [] },
        },
      },
      ({ db, input }) =>
        db.author.count({
          where: {
            OR: [
              { big: { in: input.bigs } },
              { avatar: { in: input.files } },
              { name: { in: input.names } },
            ],
          },
        })
    );
    expect(
      program.plan.inputs!.map((slot) => "default" in slot && slot.default)
    ).toEqual([
      [
        { $t: "bigint", v: "1" },
        { $t: "bigint", v: "2" },
      ],
      [{ $t: "bytes", v: "01ff" }],
      [],
    ]);
    expect(await program()).toBe(1);
    expect(await program({ files: [], names: ["Ada", "Bob"] })).toBe(2);
  });
  test("a document as its text, whatever its keys, and a new one each call", async () => {
    const page = s.model({
      id: s.int().id(),
      doc: s.json(),
      more: s.json().nullable(),
    });
    const pages = createClient({
      driver: new SQLite3Driver({ client: new Database(":memory:") }),
      schema: { page },
    });
    await syncLiveSchema(pages);
    const list = [document, "text", 1];
    const saved = define(
      pages,
      {
        input: {
          id: "int",
          doc: { type: "json", default: document },
          more: { type: "json", nullable: true, default: list },
        },
      },
      ({ db, input }) => db.page.create({ data: input as never })
    );
    expect(saved.plan.inputs![0]).toEqual({
      name: "doc",
      type: "json",
      default: { $t: "json", v: JSON.stringify(document) },
    });
    expect(await saved({ id: 1 })).toEqual({
      id: 1,
      doc: document,
      more: list,
    });
    const given = { id: 2, doc: "x", more: null };
    expect(await saved(given)).toEqual(given);
    const cleared = define(
      pages,
      { input: { more: { type: "json", nullable: true, default: null } } },
      ({ db, input }) =>
        db.page.updateMany({ where: { id: 1 }, data: input as never })
    );
    expect(cleared.plan.inputs![0]).toMatchObject({ default: null });
    await cleared();
    expect(await pages.page.findUnique({ where: { id: 1 } })).toEqual({
      id: 1,
      doc: document,
      more: null,
    });
  });
  test("a direction and a window", async () => {
    const program = define(
      db,
      {
        input: {
          by: { type: "order", default: "desc" },
          take: { type: "int", default: 2 },
        },
      },
      ({ db, input }) =>
        db.author.findMany({
          select: { id: true },
          orderBy: { id: input.by },
          take: input.take,
        })
    );
    const direct = (by: "asc" | "desc", take: number) =>
      db.author.findMany({ select: { id: true }, orderBy: { id: by }, take });
    expect(await program()).toEqual(await direct("desc", 2));
    expect(await program({ by: "asc" })).toEqual(await direct("asc", 2));
    expect(await program({ take: -1 })).toEqual(await direct("desc", -1));
  });
  test("with no choice of the SQL: it is there at every call", async () => {
    const feed = (tenant: InputObject) =>
      define(
        db,
        { input: { tenant, age: { type: "int", default: 30 } } },
        ({ db, input }) =>
          db.author.findMany({
            select: { id: true },
            where: { name: input.tenant as string, age: { gte: input.age } },
          })
      );
    const program = feed({ type: "string", default: "ada" });
    expect(program.plan.choices).toBeUndefined();
    expect(program.plan.statements).toEqual(
      feed({ type: "string" }).plan.statements
    );
    expect(feed({ type: "string", optional: true }).plan.choices).toHaveLength(
      1
    );
    expect(await program()).toHaveLength(1);
    expect(await program({ tenant: "Ada" })).toHaveLength(0);
  });
  test("as it was when the program was defined, and in its hash", () => {
    const defined = (value: string[]) =>
      define(
        db,
        { input: { x: { type: "string", list: true, default: value } } },
        ({ db, input }) => db.author.count({ where: { name: { in: input.x } } })
      );
    const names = ["Ada"];
    const program = defined(names);
    names.push("Bob");
    expect(program.plan.inputs![0]).toMatchObject({ default: ["Ada"] });
    expect(program.plan.id).toBe(defined(["Ada"]).plan.id);
    expect(program.plan.id).not.toBe(defined(names).plan.id);
    expect(program.plan.rulesHash).toBe(defined(names).plan.rulesHash);
  });
  test("beside what an extension binds", async () => {
    const governed = db.$extends(
      permissions({
        actor: v.object({ name: v.string() }),
        models: { author: { read: { name: { actor: "name" } } } },
      })
    );
    const counted = define(
      governed,
      {
        input: { age: { type: "int", default: 20 } },
        server: { role: { type: "string", default: "Ada" }, nick: "string?" },
      },
      ({ db, input, server }) =>
        db.author.count({
          where: { age: input.age, name: server.role, nick: server.nick },
        })
    );
    const actor = { name: "Ada" };
    expect(await counted({}, { actor })).toBe(1);
    expect(await counted.with({ actor })({ age: 30 })).toBe(0);
    expect(await counted({}, { actor, role: "Bob" })).toBe(0);
  });

  test.each<[string, unknown, string]>([
    [
      "undefined",
      { type: "string", default: undefined },
      "Input 'x' cannot declare default `undefined`; use `optional: true` instead.",
    ],
    [
      "one of what may be left out",
      { type: "string", optional: true, default: "a" },
      "Input 'x' cannot declare both 'optional' and 'default'.",
    ],
    [
      "one of a direction that may be left out",
      { type: "order", default: "asc", optional: true },
      "cannot declare both 'optional' and 'default'",
    ],
    ["another kind", { type: "string", default: 1 }, "expects a string"],
    ["a null", { type: "string", default: null }, "cannot be null"],
    [
      "one value for a list",
      { type: "string", list: true, default: "a" },
      "expects an array",
    ],
    [
      "a null in a list",
      { type: "string", list: true, default: ["a", null] },
      "Input 'x[1]' cannot be null",
    ],
    [
      "a list for one value",
      { type: "string", default: ["a"] },
      "expects a string",
    ],
    [
      "none of its enum",
      { type: "enum", values: ["admin", "editor"], default: "viewer" },
      "expects one of admin, editor",
    ],
    ["no direction", { type: "order", default: "up" }, "one of asc, desc"],
    ["an instant of none", { type: "dateTime", default: "soon" }, "is refused"],
    [
      "no document",
      { type: "json", default: { at: () => 1 } },
      "Input 'x' is refused",
    ],
  ])("never %s", (_name, spec, message) => {
    const { type, list } = spec as Record<string, unknown>;
    const refused = refusal({ x: spec } as InputShape, ({ x }, client) => {
      if (type === "order")
        return client.author.findMany({ orderBy: { id: x } });
      if (type === "json")
        return client.author.count({ where: { meta: { equals: x } } });
      const field = type === "dateTime" ? "createdAt" : "name";
      return client.author.count({
        where: { [type === "enum" ? "role" : field]: list ? { in: x } : x },
      });
    });
    expect(refused).toMatch("UnsupportedOperationError: ");
    expect(refused).toMatch(message);
  });
  test.each<[string, InputObject, (x: Anything) => object, string]>([
    [
      "an identifier of another format",
      { type: "string", default: "a" },
      (x) => ({ where: { external: x } }),
      "expects",
    ],
    [
      "a decimal past its column's",
      { type: "decimal", default: "1.234" },
      (x) => ({ where: { price: x } }),
      "expects a Decimal or its text, of precision 10 and scale 2",
    ],
    [
      "a negative skip",
      { type: "int", default: -1 },
      (x) => ({ skip: x }),
      "expects a non-negative integer",
    ],
    [
      "a bigint past 64 bits",
      { type: "bigint", default: 2n ** 64n },
      (x) => ({ where: { big: x } }),
      "expects a signed 64-bit integer",
    ],
  ])("nor %s, as the place it stands in asks", (_name, spec, args, message) => {
    const refused = refusal({ x: spec }, ({ x }, client) =>
      client.author.findMany(args(x))
    );
    expect(refused).toMatch(
      "UnsupportedOperationError: The default of 'x' is none a call could pass: Input 'x' "
    );
    expect(refused).toMatch(message);
  });
});

describe("the names of the inputs", () => {
  const count = () => db.author.count();
  test("are those JSON would hold: what is hidden or a symbol declares nothing", () => {
    const hidden = (value: object, key: string, said: unknown) =>
      Object.defineProperty(value, key, { value: said });
    const { plan } = define(db, count);
    for (const shape of [hidden({}, "x", "int"), { [Symbol("x")]: "int" }])
      for (const params of [
        { input: shape },
        { server: shape },
        hidden({}, "server", { x: "int" }),
      ])
        expect(define(db, params as ProgramParams, count).plan).toEqual(plan);
    const spec = hidden({ type: "int", [Symbol("s")]: 1 }, "optional", true);
    expect(parseInputSpec("x", spec)).toStrictEqual({ type: "int" });
  });
  test("make one plan in whatever order they are written", () => {
    const named = (params: ProgramParams) =>
      define(db, params, ({ db, input, server }: Anything) =>
        db.author.findMany({
          where: {
            name: input.title,
            age: input.id,
            nick: server.org,
            createdAt: server.at,
          },
        })
      ).plan;
    const one = named({
      input: { title: "string", id: "int" },
      server: { org: "string", at: "dateTime" },
    });
    const other = named({
      server: { at: "dateTime", org: "string" },
      input: { id: "int", title: "string" },
    });
    expect(other).toEqual(one);
    expect(other.id).toBe(one.id);
  });
});

describe("what describes a program", () => {
  /** What is refused of `define`, and the rows it leaves of how many. */
  const attempted = async (define: () => unknown) => {
    const before = await db.post.count();
    let refused: unknown;
    try {
      define();
    } catch (error) {
      refused = (error as Error).message;
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
    return { refused, left: await db.post.count(), before };
  };
  test("is synchronous, and never runs what it describes", async () => {
    const refused = "A program builder must be synchronous, not async.";
    const emptied = async () => db.post.deleteMany({});
    for (const described of [[emptied], [{}, emptied]]) {
      const { before, ...after } = await attempted(() =>
        define(db, ...(described as [never]))
      );
      expect(before).toBeGreaterThan(0);
      expect(after).toEqual({ refused, left: before });
    }
  });
  test("leaves no operation out", async () => {
    const { before, ...after } = await attempted(() =>
      define(
        db,
        { input: { id: "string", age: "int" } },
        ({ db, input, step }) => {
          step(
            db.author.updateMany({
              where: { id: input.id },
              data: { age: input.age },
            })
          );
          db.post.deleteMany({});
        }
      )
    );
    expect(after).toEqual({
      refused:
        "'post.deleteMany' is created and left out of the program: pass it to `step`, or return it.",
      left: before,
    });
    expect(() =>
      define(db, ({ db }) => {
        db.author.findFirstOrThrow();
        return db.author.count();
      })
    ).toThrow("'author.findFirstOrThrow' is created and left out");
  });
  test("may define another, and ask another client something else", async () => {
    const other = programReadClient(new SQLite3Driver({ client: raw }));
    let inner: (() => Promise<number>) | undefined;
    const outer = define(db, ({ db, step }) => {
      step(db.author.findFirstOrThrow());
      inner = define(db, ({ db }) => db.post.count());
      other.author.findMany();
      return db.author.count();
    });
    expect(await outer()).toBe(await db.author.count());
    expect(await inner!()).toBe(await db.post.count());
    // What an inner one forgets is said of it, and the outer still listens.
    expect(() =>
      define(db, ({ db }) => {
        define(db, ({ db }) => db.post.count());
        db.post.findMany();
        return db.author.count();
      })
    ).toThrow("'post.findMany' is created and left out");
  });
  test("names what its own function is given alone", () => {
    const why =
      "An input or a step of another program has no value in this one";
    let foreign: Anything;
    let handle: Anything;
    define(db, { input: { a: "int", id: "string" } }, ({ db, input, step }) => {
      foreign = input;
      handle = step(db.author.findUniqueOrThrow({ where: { id: input.id } }));
      return db.author.count({ where: { age: input.a } });
    });
    const other = (build: (step: any) => unknown) => () =>
      define(
        db,
        { input: { x: "string", y: "int" } },
        ({ db, input, step }) => {
          step(
            db.author.findFirstOrThrow({ where: { id: input.x, age: input.y } })
          );
          return build(step) as never;
        }
      );
    expect(other(() => handle)).toThrow(why);
    const where = { id: handle!.id };
    expect(other(() => db.author.findMany({ where }))).toThrow(why);
    expect(
      other((step) => step(db.author.updateMany({ where, data: { age: 1 } })))
    ).toThrow(why);
    expect(
      other(() => db.author.findMany({ where: { AND: [{ id: foreign!.id }] } }))
    ).toThrow(why);
    expect(other(() => db.author.count())).not.toThrow();
  });
});

describe("a program without inputs is described alone", () => {
  test("as one operation", async () => {
    const counted = define(db, ({ db }) => db.author.count());
    expect(await counted()).toBe(await db.author.count());
    expect(await counted({})).toBe(await db.author.count());
    for (const given of [123, null, "a", []])
      await expect(counted(given as never)).rejects.toThrow(ValidationError);
    expect(counted.plan).toEqual(
      define(db, {}, ({ db }) => db.author.count()).plan
    );
  });
  test("as several steps", async () => {
    const raised = define(db, ({ db, step }) => {
      const first = step(
        db.author.findFirstOrThrow({ orderBy: { id: "asc" } })
      );
      return step(db.author.findMany({ where: { id: first.id } }));
    });
    expect(await raised()).toEqual([
      await db.author.findFirst({ orderBy: { id: "asc" } }),
    ]);
  });
  test("on a client whose actor its server gives", async () => {
    const governed = db.$extends(
      permissions({
        actor: v.object({ name: v.string() }),
        models: { author: { read: { name: { actor: "name" } } } },
      })
    );
    const mine = define(governed, () => governed.author.count());
    expect(await mine({}, { actor: { name: "Ada" } })).toBe(
      await db.author.count({ where: { name: "Ada" } })
    );
    // @ts-expect-error -- its actor is the server's to give
    await expect(mine({})).rejects.toThrow("actor");
  });
});

const same = (error: any) => error;

describe("a call raises what the operation raises", () => {
  test("for a row that is not there", async () => {
    const one = define(db, { input: { name: "string" } }, ({ db, input }) =>
      db.author.findFirstOrThrow({ where: { name: input.name } })
    );
    await expect(one({ name: "none" })).rejects.toThrow(NotFoundError);
  });
  test("for an input its column does not take", async () => {
    const one = define(db, { input: { id: "string" } }, ({ db, input }) =>
      db.author.findUnique({ where: { id: input.id } })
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
    const all = define(client, () => client.t.findMany());
    await expect(all()).rejects.toThrow(QueryError);
  });
  test("for what its database raises", async () => {
    const client = programReadClient(
      new SQLite3Driver({ client: new Database(":memory:") })
    );
    const all = define(client, () => client.author.findMany());
    const error = await client.author.findMany().then(
      () => undefined,
      (raised: unknown) => raised
    );
    const context = { model: "author", operation: "findMany" };
    const correlationId = expect.any(String);
    expect(error).toMatchObject({ meta: { ...context, correlationId } });
    const raised = [await all().catch(same), await all().catch(same)];
    for (const each of raised) {
      expect(each).toMatchObject({
        name: (error as Error).name,
        message: (error as Error).message,
        meta: { ...context, correlationId },
      });
    }
    // Each call is an operation of its own.
    expect(raised[0].meta.correlationId).not.toBe(raised[1].meta.correlationId);
  });
  test.each([
    ["NOT_FOUND", NotFoundError],
    ["INVALID_INPUT", ValidationError],
    ["INVALID_RESULT", QueryError],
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

test("a guard's refusal is the library's, of the model it names", () => {
  const asked = {
    model: "author",
    verb: "update",
    operation: "update",
    args: {},
  } as const;
  const of = (code: ProgramErrorCode, facts: ProgramErrorFacts) =>
    asLibraryError(new ProgramError(code, "why", facts), asked);
  const guard = { model: "post", operation: "connect" };

  const missing = of("NOT_FOUND", guard);
  const expectedMissing = new NotFoundError("post", "connect");
  expect(missing).toBeInstanceOf(NotFoundError);
  expect(missing.message).toBe(expectedMissing.message);
  expect(missing).toMatchObject({
    code: expectedMissing.code,
    meta: expectedMissing.meta,
  });
  for (const kind of ["nestedWrite", "query"] as const) {
    const error = of("ASSERTION_FAILED", {
      ...guard,
      path: "posts",
      meta: { kind },
    });
    const expected = createFailureError(
      { kind, message: "why", relation: "posts", raceable: false },
      "post",
      "connect"
    );
    expect(error).toBeInstanceOf(expected.constructor);
    expect(error.message).toBe(expected.message);
    expect(error).toMatchObject({
      code: (expected as { code?: unknown }).code,
    });
  }
});

/** Any operation over any input: what a program refuses, whatever its types say. */
type Anything = Record<string, any>;
const refusal = (
  shape: InputShape,
  build: (inputs: Anything, client: Anything) => unknown,
  client: ProgramReadClient = db
) => {
  try {
    define(
      client,
      { input: shape },
      ({ input }) => build(input, client) as never
    );
  } catch (error) {
    return `${(error as Error).name}: ${(error as Error).message}`;
  }
  return "accepted";
};
const id = "01HV0000000000000000000100";

const CUSTOM_PARSER =
  "UnsupportedOperationError: A program cannot run on a driver with a custom result parser.";
const custom = (driver: AnyDriver) =>
  refusal(
    {},
    (_, client) => client.author.findMany(),
    programReadClient(driver)
  );

describe("refused when the program is defined", () => {
  test.each<[string, InputShape, (inputs: Anything) => unknown, string]>([
    [
      "a member of a list",
      { x: "string", y: "string" },
      ({ x, y }) => ({ where: { name: { in: [x, y] } } }),
      "'x' at 'where.name.in.0' cannot stand there",
    ],
    [
      "a selected field",
      { x: "boolean" },
      ({ x }) => ({ select: { id: x } }),
      "'x' at 'select.id' cannot stand there",
    ],
    [
      "an included relation",
      { x: "boolean" },
      ({ x }) => ({ include: { posts: x } }),
      "'x' at 'include.posts' cannot stand there",
    ],
    [
      "an omitted field",
      { x: "boolean" },
      ({ x }) => ({ omit: { id: x } }),
      "'x' at 'omit.id' cannot stand there",
    ],
    [
      "a distinct",
      { x: "string" },
      ({ x }) => ({ distinct: [x] }),
      "'x' at 'distinct.0' cannot stand there",
    ],
    [
      "a depth of recursion",
      { x: "int" },
      ({ x }) => ({
        select: { id: true, reports: { recurse: { depth: x } } },
      }),
      "'x' at 'select.reports.recurse.depth' cannot stand there",
    ],
    [
      "an order its schema refuses in a sentence",
      { x: "order" },
      ({ x }) => ({
        include: { posts: { orderBy: { _rank: { by: [{ title: x }] } } } },
      }),
      "is only supported on top-level findMany and findFirst queries.",
    ],
    [
      "a whole where",
      { x: "string" },
      ({ x }) => ({ where: x }),
      "'x' at 'where' cannot stand there",
    ],
    [
      "a JSON path",
      { x: "string" },
      ({ x }) => ({ where: { meta: { path: [x], equals: 1 } } }),
      "'x' at 'where.meta.path.0' cannot stand there",
    ],
    [
      "a list compared insensitively",
      { x: "string[]" },
      ({ x }) => ({ where: { name: { in: x, mode: "insensitive" } } }),
      "cannot be a list compared insensitively",
    ],
    [
      "one, under a not",
      { x: "string[]" },
      ({ x }) => ({
        where: { name: { mode: "insensitive", not: { notIn: x } } },
      }),
      "cannot be a list compared insensitively",
    ],
    [
      "one value for a list operator",
      { x: "string" },
      ({ x }) => ({ where: { name: { in: x } } }),
      "must be declared a list (`[]`)",
    ],
    [
      "a list for one value",
      { x: "string[]" },
      ({ x }) => ({ where: { name: x } }),
      "cannot be sent to this database there",
    ],
    [
      "a variable order beside a cursor",
      { x: "order" },
      ({ x }) => ({ orderBy: { age: x }, cursor: { id } }),
      "cannot vary beside a cursor or a distinct",
    ],
    [
      "a variable order beside a distinct",
      { x: "order" },
      ({ x }) => ({ orderBy: { age: x }, distinct: ["age"] }),
      "cannot vary beside a cursor or a distinct",
    ],
    [
      "a variable take beside a cursor",
      { x: "int" },
      ({ x }) => ({ take: x, cursor: { id } }),
      "cannot vary beside a cursor or a distinct",
    ],
    [
      "a variable take beside a distinct",
      { x: "int" },
      ({ x }) => ({ take: x, distinct: ["age"] }),
      "cannot vary beside a cursor or a distinct",
    ],
    [
      "an order that may be left out of a relation's term",
      { x: "order?" },
      ({ x }) => ({ orderBy: { posts: { _count: x } } }),
      "cannot be optional inside a term of an order",
    ],
    [
      "more orders of one list than are written",
      Object.fromEntries([..."abcdefg"].map((name) => [name, "order"])),
      (inputs) => ({
        orderBy: ["age", "name", "nick", "score", "big", "price", "rate"].map(
          (field, index) => ({ [field]: inputs["abcdefg"[index]!] })
        ),
      }),
      "makes more than 64 orders",
    ],
    [
      "a direction that is no order",
      { x: "string" },
      ({ x }) => ({ orderBy: { age: x } }),
      'must be declared "order"',
    ],
    [
      "a take that is no int",
      { x: "number" },
      ({ x }) => ({ take: x }),
      'must be declared "int"',
    ],
    [
      "a null take",
      { x: "int | null" },
      ({ x }) => ({ take: x }),
      "cannot be nullable",
    ],
    [
      "another kind than the column's",
      { x: "string" },
      ({ x }) => ({ where: { age: x } }),
      "is string, and its column takes int",
    ],
    [
      "enum values the column does not have",
      { x: { type: "enum", values: ["admin", "god"] } },
      ({ x }) => ({ where: { role: x } }),
      "declares 'god', which its enum does not have",
    ],
    [
      "one decimal for two scales",
      { x: "decimal" },
      ({ x }) => ({ where: { price: x, rate: x } }),
      "different domains (decimal)",
    ],
    [
      "one identifier of two formats",
      { x: "string" },
      ({ x }) => ({ where: { id: x, external: x } }),
      "different domains (id)",
    ],
    [
      "one text for an identifier and a plain column",
      { x: "string" },
      ({ x }) => ({ where: { id: x, name: x } }),
      "different domains (id)",
    ],
    ...["lt", "lte", "gt", "gte", "contains", "startsWith", "endsWith"].map(
      (
        operator
      ): [string, InputShape, (inputs: Anything) => unknown, string] => [
        `a null for ${operator}`,
        { x: "string | null" },
        ({ x }) => ({ where: { nick: { [operator]: x } } }),
        "cannot be nullable",
      ]
    ),
    [
      "a null for a required column",
      { x: "string | null" },
      ({ x }) => ({ where: { name: x } }),
      "cannot be nullable",
    ],
    [
      "a computed number",
      { x: "int" },
      ({ x }) => ({ take: x + 1 }),
      "TypeError: Input 'x' has no value while a program is defined",
    ],
    [
      "a composed text",
      { x: "string" },
      ({ x }) => ({ where: { name: `%${x}` } }),
      "TypeError: Input 'x' has no value while a program is defined",
    ],
    [
      "a text made JSON",
      { x: "string" },
      ({ x }) => ({ where: { name: JSON.stringify({ x }) } }),
      "TypeError: Input 'x' has no value while a program is defined",
    ],
    [
      "a filtered field",
      { x: "string" },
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
      { x: "string" },
      ({ x }, client) => client.author.groupBy({ by: [x] }),
      "'x' at 'by.0' cannot stand there",
    ],
    [
      "a unique row that may be unnamed",
      { x: "string?" },
      ({ x }, client) => client.author.findUnique({ where: { id: x } }),
      "cannot be optional",
    ],
    [
      "a take of one row",
      { x: "int" },
      ({ x }, client) => client.author.findFirst({ take: x }),
      "'x' at 'take' cannot stand there",
    ],
    [
      "a raw query",
      {},
      (_, client) => client.$queryRaw`SELECT 1`,
      "A program describes operations of a model",
    ],
    [
      "an answer that is no operation",
      {},
      () => Promise.resolve([]),
      "A program describes operations of a model",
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

  test("an input no place names", () => {
    expect(
      refusal({ name: "string", price: "decimal" }, ({ name }, client) =>
        client.author.count({ where: { name } })
      )
    ).toBe(
      "UnsupportedOperationError: Input 'price' is declared but never used in the operation."
    );
  });
  test("a client inside a transaction", async () => {
    await db.$transaction(async (tx) => {
      expect(refusal({}, () => tx.author.findMany(), tx as never)).toBe(
        "UnsupportedOperationError: A program is defined on the root client, not inside $transaction."
      );
    });
  });
  test.each<[string, DriverResultParser]>([
    [
      "another parser",
      { parseField: (value, type, next) => next(value, type) },
    ],
    ["a copy of its own", { ...sqliteResultParser }],
  ])("a driver whose rows are read by %s", (_name, result) => {
    class Parsed extends SQLite3Driver {
      override readonly result = result;
    }
    expect(custom(new Parsed({ client: raw }))).toBe(CUSTOM_PARSER);
  });
  test.each<[string, Partial<DriverResultParser>]>([
    ["parseField", { parseField: (value, type, next) => next(value, type) }],
    ["parseRelation", { parseRelation: (value, next) => next(value) }],
    [
      "parseResult",
      { parseResult: (value, operation, next) => next(value, operation) },
    ],
  ])("a driver whose own parser was given another %s", (_name, hooks) => {
    const stock = { ...sqliteResultParser };
    try {
      Object.assign(sqliteResultParser, hooks);
      expect(custom(new SQLite3Driver({ client: raw }))).toBe(CUSTOM_PARSER);
    } finally {
      for (const hook of Object.keys(hooks))
        Reflect.deleteProperty(sqliteResultParser, hook);
      Object.assign(sqliteResultParser, stock);
    }
  });
  test("another client's operation", () => {
    const other = programReadClient(new SQLite3Driver({ client: raw }));
    expect(refusal({}, () => other.author.findMany())).toMatch(
      "described with the client it is defined on"
    );
  });
  test("a database no runner speaks to", () => {
    const t = s.model({ id: s.int().id() }).map("t");
    const client = createClient({
      schema: { t },
      driver: new ClickHouseDriver({ url: "http://none" }),
    });
    expect(() => define(client, () => client.t.findMany())).toThrow(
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
        { x: "string" },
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
        { input: { names: "string[]", take: "int?", skip: "int?" } },
        ({ input }) =>
          client.author.findMany({
            select: { id: true },
            where: { name: { in: input.names } },
            take: input.take,
            skip: input.skip,
          })
      ).plan.statements
    );
  test("PostgreSQL one array, and parameters for a window", () => {
    const written = windowed(pg);
    expect(written).toContain(`= ANY(",{"p":2},")"`);
    expect(written).toContain(`" LIMIT ",{"o":1,"y":[{"p":0}],"n":"NULL"}`);
  });
  test("MySQL a parameter a member, and a window written in the statement", () => {
    const written = windowed(mysql);
    expect(written).toContain(`IN (",{"e":2},")`);
    expect(written).toContain(`" LIMIT ",{"o":1,"y":[{"i":0}],"n":"1844`);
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
    at: { _distance: { to: [0, 1], metric: "l2" as const, ...more } },
  });
  test.each<[string, InputShape, (inputs: Anything) => unknown, string]>([
    [
      "a fused order",
      { x: "int" },
      ({ x }) => ({ take: 2, skip: x, orderBy: { _rank: { by: [titled] } } }),
      "'x' at 'skip' cannot vary beside `orderBy._rank`.",
    ],
    [
      "the depth of a fused order",
      { x: "int" },
      ({ x }) => ({ orderBy: { _rank: { by: [titled], candidates: x } } }),
      "'x' at 'orderBy._rank.candidates' cannot stand there",
    ],
    [
      "the count of an approximate search",
      { x: "int" },
      ({ x }) => ({ take: x, orderBy: near({ approximate: true }) }),
      "'x' at 'take' cannot vary an approximate vector search.",
    ],
    [
      "a searched text",
      { x: "string" },
      ({ x }) => ({ where: { title: { search: { query: x } } } }),
      "'x' at 'where.title.search.query' cannot stand there",
    ],
    [
      "a searched vector given as number[]",
      { x: "number[]" },
      ({ x }) => ({ orderBy: near({ to: x }) }),
      "Input 'x' at 'orderBy.at._distance.to' is number, and its column takes vector.",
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
    const { statements } = define(
      client,
      { input: { x: "order?" } },
      ({ input }) =>
        client.loose.findMany({
          select: { code: true },
          orderBy: { title: input.x },
        })
    ).plan;
    expect(JSON.stringify(statements)).toContain(`"absent":["(SELECT NULL)"]`);
  });
  const searched = (more: object = {}) =>
    ({
      select: { code: true },
      orderBy: near({ approximate: true }),
      ...more,
    }) as const;
  const textIn = ({ plan }: { readonly plan: CompiledPlan }) =>
    plan.statements
      .flat()
      .map((part) => (typeof part === "string" ? part : "?"))
      .join("");
  const TUNES =
    "SELECT set_config('hnsw.ef_search', $1, true), set_config('hnsw.iterative_scan', $2, true)";

  test("a skip that varies makes the order exact, as the client's is", () => {
    // No index serves a read that skips, so no window tunes one.
    const varied = define(client, { input: { x: "int" } }, ({ input }) =>
      client.doc.findMany(searched({ take: 100, skip: input.x }))
    );
    const fixed = define(client, () =>
      client.doc.findMany(searched({ take: 100, skip: 1 }))
    );
    expect(varied.plan.statements).toHaveLength(1);
    expect(textIn(varied)).toBe(textIn(fixed));
    expect(textIn(varied)).toContain("::vector) + 0 ASC");
  });

  test.each<[string, object, string, string]>([
    ["a deep window", { take: 100 }, "100", "strict_order"],
    ["a filter", { take: 5, where: { title: "a" } }, "40", "strict_order"],
    [
      "a fused order",
      { take: 3, orderBy: { _rank: { by: [near({ approximate: true })] } } },
      "60",
      "relaxed_order",
    ],
  ])("an approximate search with %s is tuned before it is read", async (_, more, depth, scan) => {
    const { plan } = define(client, () => client.doc.findMany(searched(more)));
    expect(plan.statements).toHaveLength(2);
    expect(plan.answer).toMatchObject({ as: "many", step: 1 });
    const { send, batches } = recorder([{ code: "a" }]);
    expect(await run(send, crossed(plan))).toEqual([{ code: "a" }]);
    expect(batches[0]![0]).toEqual({ sql: TUNES, params: [depth, scan] });
    expect(batches[0]![1]!.sql).toContain('"at" <-> $');
    const manyRec = recorder([{ code: "a" }]);
    expect(await runMany(manyRec.send, [[plan]])).toEqual([[{ code: "a" }]]);
    expect(manyRec.batches[0]).toHaveLength(2);
  });

  test("a shallow approximate search needs no tuning", () => {
    const { plan } = define(client, () =>
      client.doc.findMany(searched({ take: 5 }))
    );
    expect(plan.statements).toHaveLength(1);
    expect(plan.answer).not.toHaveProperty("step");
  });

  test("a tuned search is one transaction, however it is sent", async () => {
    const log: string[] = [];
    const query = async (asked: string | { text: string }) => {
      const text = typeof asked === "string" ? asked : asked.text;
      log.push(text.split(" ", 2).join(" "));
      return { rows: [{ code: "a" }], rowCount: 1, command: text };
    };
    const connection = {
      query,
      getTypeParser: () => String,
      on: () => undefined,
      off: () => undefined,
      release: () => log.push("release"),
    };
    const { release: _, ...events } = connection;
    const pool = { ...events, connect: async () => connection };
    const pooled = createClient({
      schema: { doc },
      driver: new PgDriver({ pool: pool as never, pgvector: true }),
    });
    const search = define(pooled, ({ db }) =>
      db.doc.findMany(searched({ take: 100 }))
    );
    const tuned = [
      "BEGIN",
      "SELECT set_config('hnsw.ef_search',",
      'SELECT "q0"."code"',
      "COMMIT",
      "release",
    ];
    expect(await search()).toEqual([{ code: "a" }]);
    expect(log.splice(0)).toEqual(tuned);
    const lender = { connect: pool.connect };
    expect(await run(pgSend(lender), search.plan)).toEqual([{ code: "a" }]);
    expect(log.splice(0)).toEqual(tuned);

    const transactions: string[][] = [];
    const neon = neonHttpSend(
      {
        query: (text: string) => text,
        transaction: async (texts: string[]) => {
          transactions.push(texts);
          return texts.map(() => ({ rows: [{ code: "a" }], rowCount: 1 }));
        },
      },
      connection
    );
    expect(await run(neon, search.plan)).toEqual([{ code: "a" }]);
    expect(transactions).toEqual([[TUNES, expect.stringContaining("<->")]]);
  });

  test("a row chosen by an approximate search is tuned for it alone", async () => {
    const { plan } = define(client, ({ db, step }) => {
      const nearest = step(
        db.doc.findFirstOrThrow({
          where: { title: "a" },
          orderBy: near({ approximate: true }),
        })
      );
      return db.doc.findMany({
        select: { code: true },
        where: { title: nearest.title },
      });
    });
    const { send, batches } = recorder();
    await run(send, crossed(plan));
    const sent = batches[0]!;
    const captured = sent.findIndex(({ sql }) => sql.includes("<->"));
    expect(sent[captured]!.sql).toContain('INSERT INTO "__viborm_batch_refs"');
    // An index may serve this order: nothing is computed over the distance.
    expect(sent[captured]!.sql).toContain('ORDER BY "q0"."at" <-> ');
    expect(sent[captured - 1]).toEqual({
      sql: TUNES,
      params: ["40", "strict_order"],
    });
    expect(sent[captured + 1]).toEqual({ sql: TUNES, params: ["40", "off"] });
    expect(sent.filter(({ sql }) => sql === TUNES)).toHaveLength(2);
  });

  test("a row chosen by a fused order is of a fixed window too", () => {
    expect(() =>
      define(client, { input: { x: "int" } }, ({ db, input, step }) => {
        step(
          db.doc.findFirstOrThrow({
            skip: input.x,
            orderBy: { _rank: { by: [near({ approximate: true })] } },
          })
        );
      })
    ).toThrow("'x' at 'skip' cannot vary beside `orderBy._rank`.");
  });

  test("a driver that runs one statement at a time cannot tune a search", () => {
    class Single extends PgDriver {
      override readonly supportsTransactions = false;
      override readonly supportsBatch = false;
    }
    const single = createClient({
      schema: { doc },
      driver: new Single({
        databaseUrl: "postgres://none/none",
        pgvector: true,
      }),
    });
    const search = (take: number) =>
      define(single, ({ db }) => db.doc.findMany(searched({ take })));
    expect(() => search(100)).toThrow(
      "Vector search tuning requires a driver with transactions or batches."
    );
    expect(search(5).plan.statements).toHaveLength(1);
  });

  test("a nullable list of an enum is cleared by the program that sets it", async () => {
    const kept = s
      .model({
        id: s.int().id(),
        levels: s.enum(["low", "high"]).name("kept_level").array().nullable(),
      })
      .map("kept");
    const params: unknown[] = [];
    const query = async (asked: string | { values: unknown[] }) => {
      if (typeof asked !== "string") params.push(asked.values[0]);
      return { rows: [], rowCount: 1, command: "UPDATE" };
    };
    const connection = { query, on: () => undefined, off: () => undefined };
    const pool = { ...connection, connect: async () => connection };
    const set = define(
      createClient({
        schema: { kept },
        driver: new PgDriver({ pool: pool as never }),
      }),
      {
        input: {
          levels: {
            type: "enum",
            values: ["low", "high"],
            list: true,
            nullable: true,
          },
        },
      },
      ({ db, input }) => db.kept.updateMany({ data: { levels: input.levels } })
    );
    const { send, batches } = recorder();
    const calls = [{ levels: ["high", "low"] as const }, { levels: null }];
    for (const inputs of calls) {
      await set(inputs as never);
      await run(send, crossed(set.plan), inputs as never);
    }
    const written = ['{"high","low"}', null];
    expect(params).toEqual(written);
    expect(batches.map(([one]) => one!.params[0])).toEqual(written);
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
    const { binds } = define(db, ({ db }) =>
      db.author.findMany({
        where: {
          age: {
            equals: sql`f(${null}, ${true}, ${"a"}, ${1.5}, ${2n}, ${new Date(0)}, ${new Uint8Array([1])}, ${[1, "b"]})`,
          },
        },
      })
    ).plan;
    expect(binds).toEqual([
      { v: null },
      { v: 1 },
      { v: "a" },
      { v: 1.5 },
      { v: { $t: "bigint", v: "2" } },
      { v: { $t: "date", v: "1970-01-01T00:00:00.000Z" } },
      { v: { $t: "bytes", v: "01" } },
      { v: [1, "b"] },
    ]);
  });
  test("are the digits of a bigint where a client binds none", () => {
    const { binds } = define(d1, () =>
      d1.author.findMany({ where: { big: { equals: sql`${2n}` } } })
    ).plan;
    expect(binds).toEqual([{ v: "2" }]);
  });
  test("are no input, and nothing JSON cannot hold", () => {
    expect(filtered(undefined, { x: "int" })).toMatch(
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
        { x: "string?" },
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
        { x: "string" },
        ({ x }, client) =>
          client.author.findMany({
            where: { OR: Array.from({ length: 3000 }, () => ({ nick: x })) },
          }),
        d1
      )
    ).toMatch("may exceed the 100000 bytes D1 takes");
  });
  test("more members than it binds are refused by name", async () => {
    const some = define(d1, { input: { ages: "int[]" } }, ({ input }) =>
      d1.author.findMany({ where: { age: { in: input.ages } } })
    );
    await expect(some({ ages: [1, 2] })).resolves.toEqual([]);
    await expect(
      some({ ages: Array.from({ length: 101 }, (_, index) => index) })
    ).rejects.toThrow("needs 101 bind params");
  });
});

describe("a statement of more places than its client binds", () => {
  const sixty = Array.from({ length: 60 }, (_, index) => index);
  const twice = <TClient extends ProgramReadClient>(client: TClient) =>
    define(client, { input: { list: "int[]" } }, ({ input }) =>
      client.author.findMany({
        where: {
          OR: [
            { age: { in: input.list } },
            { NOT: { age: { in: input.list } } },
          ],
        },
      })
    );
  test("binds each value of a repeated list once on D1", async () => {
    const bound: unknown[][] = [];
    const recorded = {
      bind: (...params: unknown[]) => {
        bound.push(params);
        return recorded;
      },
      run: async () => NOTHING_WRITTEN,
      all: async () => NOTHING_WRITTEN,
    };
    const database = { prepare: () => recorded } as never;
    const program = twice(programReadClient(new D1Driver({ database })));
    // Its target says how it binds.
    expect(program.plan.numbered).toBeUndefined();
    expect(await program({ list: sixty })).toEqual([]);
    expect(
      await run(d1Send(database), crossed(program.plan), { list: sixty })
    ).toEqual([]);
    expect(bound).toEqual([sixty, sixty]);
  });
  test("binds one value once in a Durable Object, as its client does", async () => {
    const sent: [sql: string, params: unknown[]][] = [];
    const storage = {
      sql: {
        exec: (sql: string, ...params: unknown[]) => {
          sent.push([sql, params]);
          return { toArray: () => [], columnNames: ["id"] };
        },
      },
    } as never;
    const client = programReadClient(createDurableObjectDriver(storage));
    const everywhere = ({ name }: { name: string }) =>
      client.author.findMany({
        where: { OR: Array.from({ length: 101 }, () => ({ nick: name })) },
      });
    const program = define(client, { input: { name: "string" } }, ({ input }) =>
      everywhere(input)
    );
    await program({ name: "a" });
    await everywhere({ name: "a" });
    const [[sql, params], [, direct]] = sent as [
      (typeof sent)[0],
      (typeof sent)[0],
    ];
    expect(params).toEqual(["a"]);
    // The client makes one list of the values it was given.
    expect(direct).toHaveLength(1);
    expect(sql.match(/\?1\b/g)).toHaveLength(101);
  });
  test("stays positional where its client reads a number as a name", async () => {
    const program = twice(db);
    expect(program.plan).not.toHaveProperty("numbered");
    expect(await program({ list: sixty })).toHaveLength(6);
  });
});

test("a list Bun decodes as an Int32Array is one alike by the client and the program", async () => {
  const rows = Object.assign(
    [
      { id: 1, ints: new Int32Array([1, 2]) },
      { id: 2, ints: null },
    ],
    { count: 2 }
  );
  const kit = s.model({ id: s.int().id(), ints: s.int().array().nullable() });
  const client = createClient({
    schema: { kit },
    driver: new BunSQLDriver({ client: { unsafe: async () => rows } as never }),
  });
  const lists = [
    { id: 1, ints: [1, 2] },
    { id: 2, ints: null },
  ];
  expect(await client.kit.findMany()).toEqual(lists);
  const program = define(client, () => client.kit.findMany());
  expect(await program()).toEqual(lists);
  const [verbatim] = await client.$queryRawUnsafe<{ ints: unknown }>("SELECT");
  expect(verbatim!.ints).toBeInstanceOf(Int32Array);
  // Its rows are the client's own, which nothing changed.
  expect(rows[0]!.ints).toBeInstanceOf(Int32Array);
});

describe("driverSend", () => {
  const asked = { model: "kept", verb: "findMany" } as const;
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
    const send = driverSend(new SQLite3Driver({ client }), asked);
    await expect(send(statements)).rejects.toThrow();
    expect(client.prepare("SELECT * FROM kept").all()).toEqual([]);
    const [written, read] = await send([
      statements[0]!,
      { sql: "SELECT id FROM kept", params: [] },
    ]);
    expect(written!.rowCount).toBe(1);
    expect(read!.rows).toEqual([{ id: 1n }]);
  });
  test("a guard's number is read through what the driver raises", async () => {
    const d1 = new D1Driver({
      database: {
        prepare: () => ({ bind: () => ({}) }),
        batch: () =>
          Promise.reject(
            new Error(
              "D1_ERROR: bad JSON path: '__viborm_assert__0': SQLITE_ERROR"
            )
          ),
      } as never,
    });
    const guard = {
      statement: 1,
      model: "kept",
      operation: "update",
      kind: "notFound",
      message: "",
    } as const;
    const plan = handWritten({
      target: "sqlite",
      statements: [
        ["INSERT INTO kept VALUES (1)"],
        [
          `SELECT json_extract('{}', '__viborm_assert__0') AS "__viborm_assert__"`,
        ],
      ],
      guards: [guard],
      answer: { as: "void" },
    });
    for (const driver of [new SQLite3Driver({ client: kept() }), d1])
      await expect(run(driverSend(driver, asked), plan)).rejects.toMatchObject({
        name: "ProgramError",
        message: "update found no kept.",
      });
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
      }),
      asked
    );
    await send(statements);
    expect(batches).toEqual([statements]);
  });
});
