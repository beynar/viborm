/**
 * The runner: what it refuses before it sends, the statements it writes, and
 * the answer it reads back. Every plan here has crossed JSON.
 */
import { Decimal } from "@src/index";
import {
  type CompiledPlan,
  type GenKind,
  type InputSlot,
  isProgramError,
  type PlanBind,
  type PlanChoice,
  type PlanGuard,
  ProgramError,
  type ProgramTarget,
  run,
  runMany,
  type Send,
} from "@src/program/run-entry";
import type { PlanWireSpec } from "@src/program/types";
import { afterEach, describe, expect, test, vi } from "vitest";
import { plan, recorder } from "./plans";

/** What a slot says of its column. */
type SlotFacts = Omit<Exclude<InputSlot, readonly unknown[]>, "name">;
type PlanRows = Extract<CompiledPlan["answer"], { readonly shape: unknown }>;

const refusalOf = async (work: Promise<unknown>): Promise<ProgramError> => {
  const error = await work.then(
    () => undefined,
    (raised: unknown) => raised
  );
  if (!isProgramError(error)) throw new Error(`Not a refusal: ${error}`);
  return error;
};

/** The statements `inputs` make of `more`. */
const written = async (
  more: Partial<CompiledPlan>,
  inputs: Record<string, unknown> = {}
) => {
  const { send, batches } = recorder();
  await run(send, plan(more), inputs);
  return batches[0]!;
};

describe("an input", () => {
  const money = [6, 2] as const;
  const uuid = ["uuid", "uuid"] as const;
  const single = (slot: SlotFacts, more = {}) => ({
    inputs: [{ name: "x", ...slot }],
    binds: [0],
    statements: [["SELECT ", { p: 0 }]],
    ...more,
  });
  const sent = async (
    slot: SlotFacts,
    value: unknown,
    more: Partial<CompiledPlan> = {}
  ) => (await written(single(slot, more), { x: value }))[0]!.params[0];

  test.each<[string, SlotFacts, unknown, unknown]>([
    ["string", { type: "string" }, "a", "a"],
    ["int", { type: "int" }, -3, -3],
    ["int at zero", { type: "int", nonNegative: true }, 0, 0],
    ["number", { type: "number" }, 1.5, 1.5],
    ["boolean", { type: "boolean" }, false, false],
    ["bigint", { type: "bigint" }, 2n ** 70n, 2n ** 70n],
    ["decimal text", { type: "decimal", decimal: money }, "1.50", "1.5"],
    [
      "Decimal",
      { type: "decimal", decimal: money },
      new Decimal("1234.56"),
      "1234.56",
    ],
    [
      "Date as a datetime",
      { type: "datetime" },
      new Date("2024-01-02T03:04:05.678Z"),
      "2024-01-02T03:04:05.678Z",
    ],
    [
      "offset datetime",
      { type: "datetime" },
      "2024-01-02T03:04:05+02:00",
      "2024-01-02T01:04:05.000Z",
    ],
    [
      "Date as a date",
      { type: "date" },
      new Date("2024-02-29T23:00:00Z"),
      "2024-02-29",
    ],
    ["date", { type: "date" }, "0000-02-29", "0001-02-29 BC"],
    ["time", { type: "time" }, "10:30:00", "10:30:00.000"],
    ["blob", { type: "blob" }, Uint8Array.of(1, 2), Uint8Array.of(1, 2)],
    [
      "json",
      { type: "json" },
      { a: [1, null], b: undefined },
      '{"a":[1,null]}',
    ],
    ["enum", { type: "enum", enumValues: ["A", "B"] }, "B", "B"],
    [
      "identifier in another spelling",
      { type: "string", id: uuid },
      "3F2504E0-4F89-41D3-9A0C-0305E82C3301",
      "3f2504e0-4f89-41d3-9a0c-0305e82c3301",
    ],
    ["null", { type: "string", nullable: true }, null, null],
    ["list", { type: "int", list: true }, [1, 2], [1, 2]],
  ])("is sent as the column takes it: %s", async (_, slot, value, param) => {
    expect(await sent(slot, value)).toEqual(param);
  });

  test("is sent as SQLite and D1 hold it", async () => {
    const sqlite = { target: "sqlite" as const };
    expect(await sent({ type: "boolean" }, true, sqlite)).toBe(1);
    expect(await sent({ type: "bigint" }, 5n, sqlite)).toBe(5n);
    expect(await sent({ type: "decimal", decimal: money }, "1.5", sqlite)).toBe(
      "150"
    );
  });

  test.each<
    [string, SlotFacts["type"], PlanWireSpec, unknown, ProgramTarget, unknown]
  >([
    [
      "a time with a zone",
      "time",
      { type: "time", timeWithZone: true },
      "10:30:00.5",
      "pg",
      "10:30:00.500+00",
    ],
    [
      "a bigint its client does not bind",
      "bigint",
      { type: "bigint", castBigInt: true },
      5n,
      "sqlite",
      "5",
    ],
    [
      "a datetime stored as milliseconds",
      "datetime",
      { type: "datetime", dateTime: "epochMillis" },
      "1970-01-01T00:00:01Z",
      "sqlite",
      1000,
    ],
    [
      "a member of a stored list",
      "boolean",
      { type: "boolean", member: true },
      true,
      "sqlite",
      true,
    ],
  ])("is sent as its bind says: %s", async (_, type, spec, value, target, param) => {
    expect(
      await sent({ type }, value, { target, binds: [{ i: 0, spec }] })
    ).toBe(param);
  });

  const cycle: Record<string, unknown> = {};
  cycle.self = cycle;
  const holed = new Array<number>(2);
  holed[1] = 1;

  test.each<[string, SlotFacts, unknown, string?]>([
    ["string", { type: "string" }, 1],
    ["identifier", { type: "string", id: uuid }, "nope"],
    ["fractional int", { type: "int" }, 1.5],
    ["unsafe int", { type: "int" }, 2 ** 53],
    ["negative skip", { type: "int", nonNegative: true }, -1],
    ["number", { type: "number" }, Number.NaN],
    ["boolean", { type: "boolean" }, 1],
    ["bigint", { type: "bigint" }, 1],
    ["decimal as a double", { type: "decimal", decimal: money }, 1.5],
    ["decimal past its scale", { type: "decimal", decimal: money }, "1.005"],
    [
      "decimal past its precision",
      { type: "decimal", decimal: money },
      "12345",
    ],
    ["datetime without a zone", { type: "datetime" }, "2024-01-02T03:04:05"],
    ["invalid Date", { type: "datetime" }, new Date(Number.NaN)],
    ["day that is not", { type: "date" }, "2023-02-29"],
    ["hour that is not", { type: "time" }, "24:00:00"],
    ["blob", { type: "blob" }, [1, 2]],
    ["cyclic json", { type: "json" }, cycle],
    ["bigint in json", { type: "json" }, { a: 1n }],
    ["function in json", { type: "json" }, [() => 1]],
    ["non-finite json", { type: "json" }, { a: Number.POSITIVE_INFINITY }],
    ["enum", { type: "enum", enumValues: ["A"] }, "C"],
    ["order", { type: "order" }, "ASC; DROP TABLE t"],
    ["null", { type: "string" }, null],
    ["undefined", { type: "string" }, undefined],
    ["scalar for a list", { type: "int", list: true }, 1],
    ["list member", { type: "int", list: true }, [1, "2"], "x[1]"],
    ["hole in a list", { type: "int", list: true }, holed, "x[0]"],
    ["null in a list", { type: "json", list: true }, [null], "x[0]"],
  ])("is refused before anything is sent: %s", async (_, slot, value, path) => {
    const { send, batches } = recorder();
    const error = await refusalOf(run(send, plan(single(slot)), { x: value }));
    expect(error).toMatchObject({
      name: "ProgramError",
      code: "INVALID_INPUT",
      path: path ?? "x",
    });
    expect(batches).toEqual([]);
  });

  test.each<[SlotFacts["type"], unknown, unknown]>([
    ["int", 0, 2],
    ["int", -0, -2],
    ["number", 0, 0.5],
    ["bigint", 0n, 1n],
    ["decimal", "0.00", "0.01"],
  ])("that divides cannot be zero: %s", async (type, zero, divisor) => {
    const slot = { type, nonZero: true, decimal: money } as const;
    expect(await refusalOf(sent(slot, zero))).toMatchObject({
      code: "INVALID_INPUT",
      message: "Input 'x' cannot be zero.",
      path: "x",
    });
    expect(await sent(slot, divisor)).toBe(divisor);
    expect(await sent({ type, decimal: money }, zero)).toBeDefined();
  });

  test("past int64 is refused on SQLite, which would round it", async () => {
    const error = await refusalOf(
      sent({ type: "bigint" }, 2n ** 63n, { target: "sqlite" })
    );
    expect(error).toMatchObject({ code: "INVALID_INPUT", path: "x" });
  });

  test("the program does not declare is refused by name", async () => {
    const { send, batches } = recorder();
    const optional = plan(single({ type: "string", optional: true }));
    expect(
      await refusalOf(run(send, optional, { x: "a", X: "b" }))
    ).toMatchObject({ code: "INVALID_INPUT", path: "X" });
    expect(batches).toEqual([]);
  });

  test("named as a member of Object.prototype is absent unless given", async () => {
    const error = await refusalOf(
      run(
        recorder().send,
        plan({ inputs: [{ name: "constructor", type: "string" }] }),
        {}
      )
    );
    expect(error.message).toBe("Input 'constructor' is required.");
  });
});

test.each([
  { given: null },
  { given: 123 },
  { given: "a" },
  { given: [] },
])("inputs or a server of $given are refused", async ({ given }) => {
  const { send, batches } = recorder();
  const refused = { code: "INVALID_INPUT", message: expect.any(String) };
  expect(await refusalOf(run(send, plan({}), given as never))).toMatchObject({
    ...refused,
    message: "Input 'inputs' expects an object.",
  });
  expect(
    await refusalOf(run(send, plan({}), {}, given as never))
  ).toMatchObject({ ...refused, message: "Input 'server' expects an object." });
  expect(batches).toEqual([]);
});

test("a plan of another version is refused", async () => {
  const { send, batches } = recorder();
  const later = { ...plan({}), v: 4 } as unknown as CompiledPlan;
  expect(await refusalOf(run(send, later, {}))).toMatchObject({
    code: "UNSUPPORTED_VERSION",
  });
  expect(batches).toEqual([]);
});

describe("a statement", () => {
  test("numbers each place of a parameter on PostgreSQL", async () => {
    const [query] = await written(
      {
        inputs: [{ name: "a", type: "int" }],
        binds: [0, { v: "k" }],
        statements: [["a=", { p: 0 }, " b=", { p: 1 }, " c=", { p: 0 }]],
      },
      { a: 7 }
    );
    expect(query).toEqual({ sql: "a=$1 b=$2 c=$3", params: [7, "k", 7] });
  });

  test("binds a value once on D1, and positionally on local SQLite", async () => {
    const shared = {
      target: "sqlite" as const,
      inputs: [
        { name: "a", type: "int" as const },
        { name: "ids", type: "string" as const, list: true as const },
      ],
      binds: [0, 1],
      statements: [[{ p: 0 }, " IN (", { e: 1 }, ") ", { p: 0 }], [{ p: 0 }]],
    };
    const [first, second] = await written(
      { ...shared, target: "d1" },
      { a: 7, ids: ["x", "y"] }
    );
    expect(first).toEqual({ sql: "?1 IN (?2, ?3) ?1", params: [7, "x", "y"] });
    expect(second).toEqual({ sql: "?1", params: [7] });

    const [localFirst, localSecond] = await written(
      { ...shared, target: "sqlite" },
      { a: 7, ids: ["x", "y"] }
    );
    expect(localFirst).toEqual({
      sql: "? IN (?, ?) ?",
      params: [7, "x", "y", 7],
    });
    expect(localSecond).toEqual({ sql: "?", params: [7] });
  });

  test("numbers a SQLite statement whose plan says so, equal values once", async () => {
    const at = "2024-01-02T03:04:05.000Z";
    const doc = { $t: "bytes" as const, v: "01" };
    const constants = [1, "1", null, { $t: "date" as const, v: at }, doc, doc];
    const places = (from: number) =>
      constants.flatMap((_, index) => [{ p: from + index }, " "]);
    const [query] = await written(
      {
        target: "sqlite",
        numbered: true,
        inputs: [{ name: "ids", type: "int", list: true }],
        binds: [
          0,
          ...constants.map((v) => ({ v })),
          { v: { $t: "date", v: at } },
        ],
        statements: [[...places(1), { e: 0 }, " ", { p: 5 }, " ", { p: 7 }]],
      },
      { ids: [2, 1, 2] }
    );
    const bytes = Uint8Array.of(1);
    // Two objects are two values, however alike, and one bind's own is one.
    expect(query).toEqual({
      sql: "?1 ?2 ?3 ?4 ?5 ?6 ?7, ?1, ?7 ?5 ?8",
      params: [1, "1", null, new Date(at), bytes, bytes, 2, new Date(at)],
    });
  });

  test("omits the third argument when a plan has no required inputs", async () => {
    const emptyPlan = plan({
      answer: {
        as: "field",
        field: "n",
        shape: { fields: { n: "int" } },
      },
    });
    expect(await run(async () => [{ rows: [{ n: 3 }] }], emptyPlan)).toBe(3);
  });

  const limited: Partial<CompiledPlan> = {
    target: "mysql",
    inputs: [
      { name: "take", type: "int" },
      { name: "at", type: "datetime", list: true },
    ],
    binds: [{ i: 0, abs: true }, 1, 0],
    statements: [
      ["d IN (", { e: 1 }, ") AND x=", { p: 0 }, " LIMIT ", { i: 0 }],
    ],
  };

  test("states MySQL's lists member by member and its limit in digits", async () => {
    const [query] = await written(limited, {
      take: -5,
      at: ["2024-01-02T03:04:05Z", "2024-01-03T00:00:00Z"],
    });
    expect(query).toEqual({
      sql: "d IN (?, ?) AND x=? LIMIT 5",
      params: ["2024-01-02 03:04:05.000", "2024-01-03 00:00:00.000", 5],
    });
  });

  test("writes nothing but a non-negative integer into its SQL", async () => {
    const statements = [["LIMIT ", { i: 2 }]];
    expect(
      await refusalOf(written({ ...limited, statements }, { take: -5, at: [] }))
    ).toMatchObject({ code: "INVALID_INPUT" });
  });

  test("states a list the plan holds member by member too", async () => {
    const [query] = await written({
      target: "mysql",
      binds: [{ v: ["a", { $t: "bigint", v: "2" }] }],
      statements: [["x IN (", { e: 0 }, ")"]],
    });
    expect(query).toEqual({ sql: "x IN (?, ?)", params: ["a", 2n] });
  });

  test("sends a PostgreSQL list as its array text", async () => {
    const [query] = await written(
      {
        inputs: [
          {
            name: "at",
            type: "decimal",
            list: true,
            decimal: [5, 1],
          },
        ],
        binds: [{ i: 0, pgArray: true }],
        statements: [["= ANY(", { p: 0 }, "::numeric[])"]],
      },
      { at: ["1.0", "-2.5"] }
    );
    expect(query).toEqual({
      sql: "= ANY($1::numeric[])",
      params: ['{"1","-2.5"}'],
    });
  });

  test("restores the constants JSON has no value for", async () => {
    const constants: PlanBind[] = [
      { v: { $t: "bigint", v: "9007199254740993" } },
      { v: { $t: "bytes", v: "00ff" } },
      { v: { $t: "date", v: "2024-01-02T03:04:05.000Z" } },
      { v: { $t: "json", v: '{"a":1}' } },
      { v: ["a", null, { $t: "bigint", v: "1" }] },
      { v: null },
    ];
    const [query] = await written({
      binds: constants,
      statements: [constants.map((_, p) => ({ p }))],
    });
    expect(query!.params).toEqual([
      9007199254740993n,
      Uint8Array.of(0, 255),
      new Date("2024-01-02T03:04:05.000Z"),
      '{"a":1}',
      ["a", null, 1n],
      null,
    ]);
  });
});

const IDENTIFIERS: [GenKind, RegExp][] = [
  [
    "uuid",
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  ],
  [
    "uuidv7",
    /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  ],
  ["ulid", /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/],
  ["ksuid", /^[0-9A-Za-z]{27}$/],
  ["nanoid", /^[\w-]{21}$/],
];

describe("a value made at the call", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });
  const INSTANT = "2026-02-03T04:05:06.789Z";
  const made = async (
    binds: Extract<PlanBind, { readonly g: GenKind }>[],
    more: Partial<CompiledPlan> = {}
  ) => {
    const [statement] = await written({
      binds: binds.map((bind) => ({ ...bind })),
      statements: [binds.map((_, p) => ({ p }))],
      ...more,
    });
    return statement!.params;
  };

  test("is one instant for all the call dates by it", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(INSTANT);
    const now = vi.spyOn(Date.prototype, "toISOString");
    const clocks = [
      { g: "now" },
      { g: "date" },
      { g: "time" },
      { g: "now" },
    ] as const;
    expect(await made([...clocks])).toEqual([
      INSTANT,
      "2026-02-03",
      "04:05:06",
      INSTANT,
    ]);
    expect(now).toHaveBeenCalledOnce();
    vi.setSystemTime("2027-01-01T00:00:00.000Z");
    expect(await made([{ g: "date" }])).toEqual(["2027-01-01"]);
  });

  test("is written as its column stores it", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(INSTANT);
    const sqlite = { target: "sqlite" } as const;
    expect(
      await made(
        [
          { g: "now", spec: { type: "datetime", dateTime: "epochMillis" } },
          { g: "time", spec: { type: "time" } },
        ],
        sqlite
      )
    ).toEqual([Date.parse(INSTANT), "04:05:06"]);
    const [bytes] = await made([
      {
        g: "ulid",
        prefix: "usr",
        spec: {
          type: "string",
          id: ["ulid", "bytes", "usr"],
        },
      },
    ]);
    expect(bytes).toBeInstanceOf(Uint8Array);
    expect(bytes).toHaveLength(16);
  });

  test.each(
    IDENTIFIERS
  )("is an identifier of its format: %s", async (g, format) => {
    const [bare, prefixed] = await made([{ g }, { g, prefix: "usr" }]);
    expect(bare).toMatch(format);
    expect((prefixed as string).slice(0, 4)).toBe("usr-");
    expect((prefixed as string).slice(4)).toMatch(format);
    expect(await made([{ g }])).not.toEqual([bare]);
  });

  test("carries the instant it was made at, where its format has one", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(INSTANT);
    const [uuid] = await made([{ g: "uuidv7" }]);
    expect(
      Number.parseInt((uuid as string).replace("-", "").slice(0, 12), 16)
    ).toBe(Date.parse(INSTANT));
  });

  test("is as long a nanoid as is asked for", async () => {
    expect((await made([{ g: "nanoid", length: 7 }]))[0]).toHaveLength(7);
  });

  /** A process's ULIDs hold its clock, so these are of a module loaded while it stands. */
  const ulids = async () => {
    vi.useFakeTimers();
    vi.setSystemTime(INSTANT);
    vi.resetModules();
    const fresh = await import("@src/program/run");
    const one = plan({
      binds: [{ g: "ulid" }],
      statements: [[{ p: 0 }]],
    });
    return async () => {
      const { send, batches } = recorder();
      await fresh.run(send, one, {});
      return batches[0]![0]!.params[0] as string;
    };
  };

  test("is a ULID after the one before it, whatever the clock does", async () => {
    const next = await ulids();
    const first = await next();
    const second = await next();
    expect(second.slice(0, 10)).toBe(first.slice(0, 10));
    expect(second > first).toBe(true);
    vi.setSystemTime(Date.parse(INSTANT) - 1000);
    expect((await next()) > second).toBe(true);
    vi.setSystemTime(Date.parse(INSTANT) + 1000);
    expect((await next()).slice(0, 10) > first.slice(0, 10)).toBe(true);
  });

  test("is refused where a millisecond has no ULID left", async () => {
    vi.spyOn(crypto, "getRandomValues").mockImplementation((bytes) => {
      (bytes as Uint8Array).fill(0xff);
      return bytes;
    });
    const next = await ulids();
    expect((await next()).slice(10)).toBe("Z".repeat(16));
    await expect(next()).rejects.toThrow("ULID exhausted");
  });

  test("is one value wherever its call reads it, and another at the next", async () => {
    const more: Partial<CompiledPlan> = {
      inputs: [{ name: "x", type: "int" }],
      binds: [{ g: "uuid" }, { g: "uuid" }, 0],
      statements: [
        [{ p: 0 }, { p: 2 }, { p: 1 }],
        [{ p: 0 }, { p: 0 }],
      ],
    };
    const { send, batches } = recorder();
    const compiled = plan(more);
    await run(send, compiled, { x: 5 });
    await run(send, compiled, { x: 5 });
    const [[a, b], [c]] = batches as [
      (typeof batches)[number],
      (typeof batches)[number],
    ];
    expect(b!.params).toEqual([a!.params[0], a!.params[0]]);
    expect(a!.params[1]).toBe(5);
    expect(a!.params[2]).not.toBe(a!.params[0]);
    expect(c!.params[0]).not.toBe(a!.params[0]);
  });
});

describe("a choice", () => {
  const optional = { name: "x", optional: true, nullable: true } as const;
  /** The branch `choice` takes; each branch writes its own name. */
  const branch = async (
    choice: PlanChoice,
    answers: string[],
    inputs: Record<string, unknown>,
    slot: InputSlot = { ...optional, type: "int" }
  ) => {
    const [query] = await written(
      {
        inputs: [slot, { name: "y", type: "string", optional: true }],
        choices: [choice],
        statements: [
          [
            "<",
            { c: 0, b: Object.fromEntries(answers.map((a) => [a, [a]])) },
            ">",
          ],
        ],
      },
      inputs
    );
    return query!.sql;
  };
  const list: InputSlot = { ...optional, type: "int", list: true };
  const order: InputSlot = { ...optional, type: "order" };

  test.each<[PlanChoice, unknown, string, InputSlot?]>([
    [["p", 0], undefined, "absent"],
    [["p", 0], null, "present"],
    [["n", 0], null, "null"],
    [["n", 0], 0, "value"],
    [["n", 0], undefined, "absent"],
    [["e", 0], [], "empty", list],
    [["e", 0], [1], "nonEmpty", list],
    [["e", 0], undefined, "absent", list],
    [["s", 0], undefined, "absent"],
    [["s", 0], -1, "neg"],
    [["s", 0], 0, "pos"],
    [["o", 0], undefined, "absent", order],
    [["o", 0], "desc", "desc", order],
    [["a", 0, 1], undefined, "none"],
    [["a", 0, 1], 1, "some"],
  ])("%o of %o answers %s", async (choice, x, answer, slot) => {
    expect(await branch(choice, [answer], { x }, slot)).toBe(`<${answer}>`);
  });

  test("of a tuple joins the earlier ones, and a branch binds what it holds", async () => {
    const compiled: Partial<CompiledPlan> = {
      inputs: [
        { name: "x", type: "int", optional: true },
        { name: "o", type: "order", optional: true },
      ],
      binds: [0, { v: "z" }],
      choices: [
        ["p", 0],
        ["o", 1],
        ["t", 0, 1],
      ],
      statements: [
        [
          "A",
          { c: 0, b: { absent: [], present: [" x=", { p: 0 }] } },
          {
            c: 2,
            b: {
              "absent,absent": [" none"],
              "present,desc": [" both ", { c: 1, b: { desc: ["DESC"] } }],
            },
          },
          " z=",
          { p: 1 },
        ],
      ],
    };
    expect(await written(compiled)).toEqual([
      { sql: "A none z=$1", params: ["z"] },
    ]);
    expect(await written(compiled, { x: 3, o: "desc" })).toEqual([
      { sql: "A x=$1 both DESC z=$2", params: [3, "z"] },
    ]);
  });
});

describe("the answer", () => {
  const shape = { fields: { n: "int" } };
  const answered = (
    answer: Partial<PlanRows>,
    rows: Record<string, unknown>[],
    more: Partial<CompiledPlan> = {},
    inputs: Record<string, unknown> = {}
  ) =>
    run(
      recorder(rows).send,
      plan({ ...more, answer: { as: "first", shape, ...answer } }),
      inputs
    );

  test("is every row, forwards or backwards", async () => {
    const rows = [{ n: 1 }, { n: "2" }];
    const backwards = [{ n: 2 }, { n: 1 }];
    expect(await answered({ as: "many" }, rows)).toEqual([{ n: 1 }, { n: 2 }]);
    expect(await answered({ as: "many", reversed: true }, rows)).toEqual(
      backwards
    );
    const bySign: Partial<CompiledPlan> = {
      inputs: [{ name: "take", type: "int" }],
      choices: [["s", 0]],
    };
    const signed = (take: number) =>
      answered({ as: "many", reversed: 0 }, rows, bySign, { take });
    expect(await signed(-2)).toEqual(backwards);
    expect(await signed(2)).toEqual([{ n: 1 }, { n: 2 }]);
  });

  test("is the first row, one of its fields, or what no row answers", async () => {
    expect(await answered({}, [{ n: 1 }, { n: 2 }])).toEqual({ n: 1 });
    expect(await answered({ as: "field", field: "n" }, [{ n: 4 }])).toBe(4);
    for (const empty of [null, 0, false] as const)
      expect(await answered({ as: "field", field: "n", empty }, [])).toBe(
        empty
      );
  });

  test("is a record of its own where no row answers an empty one", async () => {
    const compiled = plan({
      answer: { as: "first", shape, empty: {} },
    });
    const { send } = recorder();
    const first = await run(send, compiled, {});
    (first as Record<string, unknown>).kept = 1;
    expect(await run(send, compiled, {})).toEqual({});
  });

  test("is NOT_FOUND where a required row is missing", async () => {
    const required = { model: "user", operation: "findUniqueOrThrow" };
    expect(await refusalOf(answered({ required }, []))).toMatchObject({
      code: "NOT_FOUND",
      message: "findUniqueOrThrow found no user.",
      ...required,
    });
    expect(await answered({ required }, [{ n: 1 }])).toEqual({ n: 1 });
  });

  test("is read from the statement it names, as its profile spells it", async () => {
    const compiled = plan({
      target: "sqlite",
      profile: { jsonAsText: true, dec: "coefficient" },
      statements: [["A"], ["B"]],
      answer: {
        step: 1,
        as: "first",
        shape: {
          fields: {
            doc: "json",
            price: { type: "decimal", decimal: [5, 2] },
          },
        },
      },
    });
    const send = async () => [
      { rows: [] },
      { rows: [{ doc: '{"a":1}', price: "150" }] },
    ];
    expect(await run(send, compiled, {})).toEqual({
      doc: { a: 1 },
      price: new Decimal("1.5"),
    });
  });

  test("that is not of its kind is an INVALID_RESULT", async () => {
    expect(await refusalOf(answered({}, [{ n: "x" }]))).toMatchObject({
      code: "INVALID_RESULT",
      step: 0,
      meta: { scalarType: "int" },
    });
  });

  test("a relation cannot hold is refused as the relation it is", async () => {
    const tree = (recurrence: object) => ({
      shape: {
        fields: {
          children: {
            relation: "children",
            many: true,
            optional: false,
            recurrence: { depth: false, cycles: "reject", ...recurrence },
            row: shape,
            identity: ["int"],
          },
        },
      },
    });
    const node = (n: number) => ({ __rq_key: [n], __rq_row: { n } });
    const edge = (parent: number, child: number) => ({
      __rq_parent: [parent],
      __rq_child: [child],
    });
    const carried = (nodes: number[], edges: [number, number][]) => [
      {
        children: {
          __rq_root: [0],
          __rq_nodes: nodes.map(node),
          __rq_edges: edges.map(([from, to]) => edge(from, to)),
        },
      },
    ];
    const answerOf = (recurrence: object, rows: Record<string, unknown>[]) =>
      refusalOf(
        answered(
          tree(recurrence) as unknown as Partial<PlanRows>,
          rows,
          // Documents of names, where the library's drivers read arrays.
          { profile: {} }
        )
      );
    expect(
      await answerOf(
        { maxOccurrences: 1 },
        carried(
          [1, 2],
          [
            [0, 1],
            [0, 2],
          ]
        )
      )
    ).toMatchObject({
      code: "UNSUPPORTED_OPERATION",
      meta: { relation: "children", limit: 1 },
    });
    expect(
      await answerOf(
        {},
        carried(
          [1],
          [
            [0, 1],
            [1, 1],
          ]
        )
      )
    ).toMatchObject({
      code: "UNSUPPORTED_OPERATION",
      message: "Recursive 'children' has a cycle.",
      meta: { relation: "children" },
    });
    const slot: Partial<CompiledPlan["answer"]> = {
      shape: {
        fields: {
          subject: {
            relation: "subject",
            many: false,
            arms: { post: shape },
          },
        },
      },
    };
    expect(
      await refusalOf(
        answered(slot, [{ subject: { post: {} } }], { profile: {} })
      )
    ).toMatchObject({
      code: "INVALID_RESULT",
      message: "Polymorphic 'subject' missing 'post' record.",
      step: 0,
    });
  });

  test("an error of `send`, or of a document no parser reads, comes as it is", async () => {
    const lost = new Error("connection lost");
    await expect(run(() => Promise.reject(lost), plan({}), {})).rejects.toBe(
      lost
    );
    await expect(
      answered({ shape: { row: shape } }, [
        "{" as unknown as Record<string, unknown>,
      ])
    ).rejects.toBeInstanceOf(SyntaxError);
  });

  test("is how many rows a statement answered, or changed", async () => {
    const results = [
      { rows: [{}, {}] },
      { rows: [], rowCount: 4 },
      { rows: [], rowCount: null },
    ];
    const counted = (step: number, count: "rows" | "rowCount") =>
      run(
        async () => results,
        plan({
          statements: [["SELECT 1"], ["SELECT 2"], ["SELECT 3"]],
          answer: { as: "count", step, count },
        }),
        {}
      );
    expect(await counted(0, "rows")).toEqual({ count: 2 });
    expect(await counted(1, "rowCount")).toEqual({ count: 4 });
    expect(await counted(0, "rowCount")).toEqual({ count: 0 });
    expect(await counted(2, "rowCount")).toEqual({ count: 0 });
  });

  test("is nothing where the plan answers nothing", async () => {
    const { send, batches } = recorder([{ n: 1 }]);
    expect(
      await run(send, plan({ answer: { as: "void" } }), {})
    ).toBeUndefined();
    expect(batches).toHaveLength(1);
  });

  test("refuses a send that returns fewer, more, sparse, or non-array results", async () => {
    const voidPlan = plan({ answer: { as: "void" } });
    expect(await refusalOf(run(async () => [], plan({})))).toMatchObject({
      code: "INVALID_RESULT",
      message: "Expected 1 results.",
    });
    expect(await refusalOf(run(async () => [], voidPlan))).toMatchObject({
      code: "INVALID_RESULT",
      message: "Expected 1 results.",
    });
    expect(
      await refusalOf(run(async () => [{ rows: [] }, { rows: [] }], plan({})))
    ).toMatchObject({
      code: "INVALID_RESULT",
      message: "Expected 1 results.",
    });
    expect(
      await refusalOf(
        runMany(async () => [{ rows: [] }], [[plan({})], [voidPlan]])
      )
    ).toMatchObject({
      code: "INVALID_RESULT",
      message: "Expected 2 results.",
    });
    // Sparse array of holes, array-like object, or non-object member.
    expect(
      await refusalOf(run(async () => new Array(1), voidPlan))
    ).toMatchObject({
      code: "INVALID_RESULT",
      message: "Expected 1 results.",
    });
    expect(
      await refusalOf(run(async () => new Array(1), plan({})))
    ).toMatchObject({
      code: "INVALID_RESULT",
      message: "Expected 1 results.",
    });
    expect(
      await refusalOf(run(async () => ({ length: 1 }) as never, voidPlan))
    ).toMatchObject({
      code: "INVALID_RESULT",
      message: "Expected 1 results.",
    });
    expect(
      await refusalOf(run(async () => [null] as never, plan({})))
    ).toMatchObject({
      code: "INVALID_RESULT",
      message: "Expected 1 results.",
    });
    expect(
      await refusalOf(run(async () => [{}] as never, voidPlan))
    ).toMatchObject({
      code: "INVALID_RESULT",
      message: "Expected 1 results.",
    });
    expect(
      await refusalOf(run(async () => [{ rows: null }] as never, plan({})))
    ).toMatchObject({
      code: "INVALID_RESULT",
      message: "Expected 1 results.",
    });
  });
});

describe("a guard", () => {
  const guard = (
    statement: number,
    more: Partial<PlanGuard> = {}
  ): PlanGuard => ({
    statement,
    model: "user",
    operation: "update",
    kind: "nestedWrite",
    message: `guard of ${statement}`,
    ...more,
  });
  const guards = [guard(0), guard(2, { relation: "posts" }), guard(3)];
  /** What a caller meets where `raised` is what the database answers. */
  const met = (raised: unknown, held: readonly PlanGuard[] = guards) =>
    run(() => Promise.reject(raised), plan({ guards: held }), {}).then(
      () => "answered",
      (error: unknown) => error
    );
  const POSTGRES =
    'invalid input syntax for type integer: "__viborm_assert__1"';
  const SQLITE = "bad JSON path: '__viborm_assert__1'";
  const MYSQL =
    "Incorrect string value: '__viborm_assert__1' for function uuid_to_bin";

  test.each([
    ["PostgreSQL", new Error(POSTGRES)],
    [
      "PostgreSQL in French",
      new Error(
        "syntaxe en entrée invalide pour le type integer : « __viborm_assert__1 »"
      ),
    ],
    ["MySQL", Object.assign(new Error(MYSQL), { errno: 1411 })],
    ["SQLite", new Error(SQLITE)],
    ["an older SQLite", new Error("JSON path error near '__viborm_assert__1'")],
    ["D1", new Error(`D1_ERROR: ${SQLITE}: SQLITE_ERROR`)],
    ["a driver", new Error("query failed", { cause: new Error(SQLITE) })],
  ])("is told by its number on %s", async (_, raised) => {
    const error = await met(raised);
    expect(isProgramError(error)).toBe(true);
    expect(error).toMatchObject({
      code: "ASSERTION_FAILED",
      message: "guard of 2",
      model: "user",
      operation: "update",
      path: "posts",
      meta: { kind: "nestedWrite" },
    });
    expect((error as Error).cause).toBe(raised);
  });

  test.each<[Partial<PlanGuard>, Partial<ProgramError>]>([
    [
      { kind: "notFound" },
      { code: "NOT_FOUND", message: "update found no user." },
    ],
    [
      { kind: "query" },
      {
        code: "ASSERTION_FAILED",
        message: "guard of 0",
        meta: { kind: "query" },
      },
    ],
  ])("raises what it stands for: %o", async (more, refusal) => {
    expect(
      await met(new Error("bad JSON path: '__viborm_assert__0'"), [
        guard(0, more),
      ])
    ).toMatchObject({ model: "user", operation: "update", ...refusal });
  });

  test("leaves every other failure as it came", async () => {
    for (const raised of [
      new Error("connection lost"),
      Object.assign(new Error("duplicate key"), { errno: 1062 }),
      // A value of the caller's own that says what a guard's failure does.
      new Error(
        "Duplicate entry '__viborm_assert__0' for key 'account.PRIMARY'"
      ),
      new Error("bad JSON path: '__viborm_assert__9'"),
      new Error("bad JSON path: '__viborm_assert__'"),
      // The statement itself, by a client that repeats it.
      new Error(
        `timed out: SELECT CASE WHEN EXISTS (SELECT 1) THEN 1 ELSE json_extract('{}', '__viborm_assert__0') END AS "__viborm_assert__"`
      ),
      "a text",
      undefined,
    ])
      expect(await met(raised)).toBe(raised);
    const unguarded = new Error(POSTGRES);
    expect(await met(unguarded, [])).toBe(unguarded);
    const lost: Send = () => Promise.reject(unguarded);
    await expect(run(lost, plan({}), {})).rejects.toBe(unguarded);
  });
});

describe("plans of one group", () => {
  const shape = { fields: { n: "int" } };
  const first = (more: Partial<PlanRows> = {}) => ({
    answer: { as: "first" as const, shape, empty: null, ...more },
  });
  const byX: Partial<CompiledPlan> = {
    inputs: [{ name: "x", type: "int", default: 7 }],
    binds: [0],
    statements: [["X ", { p: 0 }]],
  };
  /** Answers each statement with the rows given at its place, counting its calls. */
  const answering = (...rows: Record<string, unknown>[][]) =>
    vi.fn<Send>(async (batch) => batch.map((_, at) => ({ rows: rows[at]! })));

  test("of none are answered by none, and nothing is sent", async () => {
    const send = answering();
    expect(await runMany(send, [])).toEqual([]);
    expect(send).not.toHaveBeenCalled();
  });

  test("are one batch, each answered at its place", async () => {
    const send = answering([{ n: 1 }, { n: 2 }], [], [{ n: 3 }], [{}, {}]);
    const answers = await runMany(send, [
      [plan(byX)],
      [plan({ ...byX, ...first() }), { x: 1 }],
      [
        plan({
          ...first({ as: "field", field: "n" }),
          bound: [{ name: "own", type: "string" }],
          binds: [0],
          statements: [["S ", { p: 0 }]],
        }),
        {},
        { own: "me" },
      ],
      [plan({ answer: { as: "count", step: 0, count: "rows" } })],
    ]);
    expect(answers).toEqual([[{ n: 1 }, { n: 2 }], null, 3, { count: 2 }]);
    expect(send.mock.calls).toEqual([
      [
        [
          { sql: "X $1", params: [7] },
          { sql: "X $1", params: [1] },
          { sql: "S $1", params: ["me"] },
          { sql: "SELECT 1", params: [] },
        ],
      ],
    ]);
    expect(await runMany(answering([{ n: 4 }]), [[plan({})]])).toEqual([
      [{ n: 4 }],
    ]);
  });

  test.each<[string, Partial<CompiledPlan>, Partial<ProgramError>]>([
    [
      "an input of another kind",
      byX,
      {
        code: "INVALID_INPUT",
        path: "x",
        message: "Plan 1: Input 'x' expects a safe integer.",
      },
    ],
    [
      "a legacy v1 guard at offset > 0",
      {
        guards: [
          {
            statement: 0,
            model: "user",
            operation: "update",
            kind: "query",
            message: "guard",
          },
        ],
      },
      {
        code: "UNSUPPORTED_OPERATION",
        message:
          "Plan 1: Recompile guarded plan to wire v3 for multi-guard composition.",
      },
    ],
    ["another dialect", { target: "mysql" }, { code: "UNSUPPORTED_OPERATION" }],
    [
      "another version, whose members may be others",
      { v: 4, statements: undefined } as never,
      {
        code: "UNSUPPORTED_VERSION",
        message: "Plan 1: Plan version 4 is not supported.",
      },
    ],
  ])("are refused by the place of one with %s, before anything is sent", async (_, more, refusal) => {
    const send = answering();
    const firstPlan =
      more.guards !== undefined
        ? plan({
            v: 3,
            guards: [
              {
                statement: 0,
                model: "user",
                operation: "update",
                kind: "query",
                message: "g0",
              },
            ],
          })
        : plan({});
    const error = await refusalOf(
      runMany(send, [[firstPlan], [plan(more), more === byX ? { x: "1" } : {}]])
    );
    expect(error).toMatchObject({ ...refusal, step: 1, meta: { plan: 1 } });
    expect(send).not.toHaveBeenCalled();
  });

  test("of a local SQLite and of D1 are of one dialect", async () => {
    const sqlite = plan({ target: "sqlite" });
    const d1 = plan({ target: "d1" });
    expect(await runMany(answering([], []), [[sqlite], [d1]])).toEqual([
      [],
      [],
    ]);
  });

  test("name the one whose answer is refused, with what it says of itself", async () => {
    const required = { model: "user", operation: "findUniqueOrThrow" };
    const missing = await refusalOf(
      runMany(answering([], []), [[plan({})], [plan(first({ required }))]])
    );
    expect(missing).toMatchObject({
      ...required,
      code: "NOT_FOUND",
      message: "Plan 1: findUniqueOrThrow found no user.",
      step: 1,
      meta: { plan: 1 },
    });
    const gated = plan(
      first({
        shape: {
          fields: { n: "int" },
          gates: ["g"],
          gated: { n: { gate: "g", refused: "user.n" } },
        },
      })
    );
    expect(
      await refusalOf(
        runMany(answering([], [], [{ n: 1, g: false }]), [
          [plan({})],
          [plan({})],
          [gated],
        ])
      )
    ).toMatchObject({
      code: "FORBIDDEN",
      path: "user.n",
      step: 2,
      meta: { gatedField: true, plan: 2 },
    });
    expect(
      await refusalOf(runMany(answering([{ n: "x" }]), [[plan({})]]))
    ).toMatchObject({
      code: "INVALID_RESULT",
      step: 0,
      meta: { scalarType: "int", plan: 0 },
    });
  });

  test("fail together with what the database raises, as it came", async () => {
    const lost = new Error("connection lost");
    const send = vi.fn<Send>(() => Promise.reject(lost));
    await expect(runMany(send, [[plan({})], [plan({})]])).rejects.toBe(lost);
    expect(send).toHaveBeenCalledOnce();
    // Unguarded failures do not touch `attributed()`, even with a Symbol `message`.
    const weird = { message: Symbol("bad") };
    await expect(
      runMany(() => Promise.reject(weird), [[plan({})]])
    ).rejects.toBe(weird);
    await expect(run(() => Promise.reject(weird), plan({}))).rejects.toBe(
      weird
    );
  });

  test("leave alone what a caller's own value raises", async () => {
    const own = new Error("not loaded");
    const send = answering();
    const inputs = {
      get x() {
        throw own;
      },
    };
    await expect(runMany(send, [[plan(byX), inputs]])).rejects.toBe(own);
    expect(send).not.toHaveBeenCalled();
  });

  test("go through a `send` that asks something of its own first", async () => {
    const proof = { sql: "SELECT revision", params: [3] };
    const inner = answering([{ held: true }], [{ n: 1 }], [{ n: 2 }]);
    const proven: Send = async (batch) => {
      const [held, ...results] = await inner([proof, ...batch]);
      if (!held!.rows[0]) throw new Error("another revision");
      return results;
    };
    expect(await runMany(proven, [[plan({})], [plan(first())]])).toEqual([
      [{ n: 1 }],
      { n: 2 },
    ]);
    expect(inner).toHaveBeenCalledOnce();
    expect(inner.mock.calls[0]![0][0]).toBe(proof);
  });

  test("refuse sparse batches before sending anything", async () => {
    const send = answering([{ n: 1 }], [{ n: 2 }]);
    // biome-ignore lint/suspicious/noSparseArray: intentional hole in batch.
    const middleHole = [[plan({})], , [plan({})]] as unknown as readonly [
      readonly [ReturnType<typeof plan>],
    ];
    expect(await refusalOf(runMany(send, middleHole))).toMatchObject({
      code: "UNSUPPORTED_VERSION",
      message: "Plan 1: Plan version undefined is not supported.",
      step: 1,
      meta: { plan: 1 },
    });
    // biome-ignore lint/suspicious/noSparseArray: intentional leading hole.
    const leadingHole = [, [plan({})]] as unknown as readonly [
      readonly [ReturnType<typeof plan>],
    ];
    expect(await refusalOf(runMany(send, leadingHole))).toMatchObject({
      code: "UNSUPPORTED_VERSION",
      message: "Plan 0: Plan version undefined is not supported.",
      step: 0,
      meta: { plan: 0 },
    });
    // Sparse batch with a custom iterator that skips holes is still rejected.
    // biome-ignore lint/suspicious/noSparseArray: intentional sparse array with custom iterator.
    const sneaky = [[plan({})], , [plan({})]];
    Object.defineProperty(sneaky, Symbol.iterator, {
      value() {
        return [sneaky[0], sneaky[2]].values();
      },
    });
    expect(
      await refusalOf(
        runMany(
          send,
          sneaky as unknown as readonly [readonly [ReturnType<typeof plan>]]
        )
      )
    ).toMatchObject({
      code: "UNSUPPORTED_VERSION",
      step: 1,
      meta: { plan: 1 },
    });
    // Sparse batch with an inherited numeric entry is still rejected.
    const inherited = Object.create({ 1: [plan({})] }) as unknown[];
    inherited.length = 2;
    inherited[0] = [plan({})];
    expect(
      await refusalOf(
        runMany(
          send,
          inherited as unknown as readonly [readonly [ReturnType<typeof plan>]]
        )
      )
    ).toMatchObject({
      code: "UNSUPPORTED_VERSION",
      step: 1,
      meta: { plan: 1 },
    });
    // An input getter shrinking `entries.length` cannot hide a trailing hole.
    // biome-ignore lint/suspicious/noSparseArray: intentional sparse array mutated by getter.
    const shrinking: unknown[] = [
      [
        plan(byX),
        {
          get x() {
            shrinking.length = 1;
            return 1;
          },
        },
      ],
      ,
      [plan({})],
    ];
    expect(
      await refusalOf(
        runMany(
          send,
          shrinking as unknown as readonly [readonly [ReturnType<typeof plan>]]
        )
      )
    ).toMatchObject({
      code: "UNSUPPORTED_VERSION",
      step: 1,
      meta: { plan: 1 },
    });
    expect(send).not.toHaveBeenCalled();
  });

  test("do not mutate a caught ProgramError across plans, when frozen, or with enumerable message", async () => {
    const rootCause = new Error("root");
    const shared = Object.freeze(
      new ProgramError("INVALID_INPUT", "custom", {
        path: "x",
        cause: rootCause,
      })
    );
    const send = answering();
    const throwing = {
      get x() {
        throw shared;
      },
    };
    const firstErr = await refusalOf(runMany(send, [[plan(byX), throwing]]));
    const secondErr = await refusalOf(
      runMany(send, [[plan({})], [plan(byX), throwing]])
    );
    expect(firstErr).not.toBe(shared);
    expect(firstErr).toMatchObject({
      code: "INVALID_INPUT",
      message: "Plan 0: custom",
      path: "x",
      step: 0,
      meta: { plan: 0 },
      cause: rootCause,
    });
    expect(secondErr).toMatchObject({
      code: "INVALID_INPUT",
      message: "Plan 1: custom",
      path: "x",
      step: 1,
      meta: { plan: 1 },
      cause: rootCause,
    });
    expect(shared.message).toBe("custom");
    expect(shared.step).toBeUndefined();
    expect(shared.meta).toBeUndefined();

    // A subclass with an own enumerable `message` still gets attributed cleanly.
    class EnumerableIssue extends ProgramError {
      override message = "original";
    }
    const subclassThrowing = {
      get x() {
        throw new EnumerableIssue("INVALID_INPUT", "original", { path: "x" });
      },
    };
    const subErr = await refusalOf(
      runMany(send, [[plan({})], [plan(byX), subclassThrowing]])
    );
    expect(subErr).toMatchObject({
      code: "INVALID_INPUT",
      message: "Plan 1: original",
      path: "x",
      step: 1,
      meta: { plan: 1 },
    });
    expect(Object.keys(subErr)).not.toContain("message");
    expect(send).not.toHaveBeenCalled();

    // Inner tuple reads own indices, ignoring custom iterators and inherited entries.
    const byXPlan = plan(byX);
    const iterEntry = [byXPlan, { x: 1 }] as const;
    Object.defineProperty(iterEntry, Symbol.iterator, {
      *value() {
        yield byXPlan;
        yield { x: 2 };
      },
    });
    const { send: record, batches } = recorder([{ n: 1 }]);
    await runMany(record, [iterEntry]);
    expect(batches[0]![0]!.params).toEqual([1]);

    const inherited = Object.setPrototypeOf([], [byXPlan, { x: 3 }]);
    const inheritedErr = await refusalOf(runMany(send, [inherited]));
    expect(inheritedErr).toMatchObject({
      code: "UNSUPPORTED_VERSION",
      step: 0,
      meta: { plan: 0 },
    });
    const nonArrayErr = await refusalOf(
      runMany(send, [{ 0: byXPlan } as never])
    );
    expect(nonArrayErr).toMatchObject({
      code: "UNSUPPORTED_VERSION",
      step: 0,
      meta: { plan: 0 },
    });

    // An outer entry getter throwing `ProgramError` keeps its plan attribution.
    const entries: unknown[] = [[plan({})], undefined];
    Object.defineProperty(entries, 1, {
      enumerable: true,
      get() {
        throw new ProgramError("INVALID_INPUT", "outer");
      },
    });
    const outerErr = await refusalOf(runMany(send, entries as never));
    expect(outerErr).toMatchObject({
      code: "INVALID_INPUT",
      message: "Plan 1: outer",
      step: 1,
      meta: { plan: 1 },
    });
    expect(send).not.toHaveBeenCalled();
  });
});

test("a refusal says only what it knows, its cause unenumerated", async () => {
  const error = await refusalOf(run(recorder().send, plan({}), null as never));
  expect(Object.keys(error).sort()).toEqual(["code", "name", "path"]);
  expect("cause" in error).toBe(false);
});

test("blob inputs are snapshotted at admission and detached buffers are refused", async () => {
  const blobPlan = plan({
    inputs: [["b", "blob"]],
    binds: [0],
    statements: [["UPDATE t SET b = ", { p: 0 }]],
    answer: { as: "void" },
  });
  let observed: Uint8Array | undefined;
  const deferred = async (batch: readonly { params: readonly unknown[] }[]) => {
    await Promise.resolve();
    observed = batch[0]!.params[0] as Uint8Array;
    return [{ rows: [] }];
  };
  const bytes = Uint8Array.of(1, 2);
  const pending = run(deferred, blobPlan, { b: bytes });
  bytes[0] = 99;
  await pending;
  expect(observed).toEqual(Uint8Array.of(1, 2));

  const buffer = new ArrayBuffer(2);
  const detached = new Uint8Array(buffer);
  structuredClone(buffer, { transfer: [buffer] });
  const error = await refusalOf(run(deferred, blobPlan, { b: detached }));
  expect(error).toMatchObject({
    code: "INVALID_INPUT",
    path: "b",
  });
});
