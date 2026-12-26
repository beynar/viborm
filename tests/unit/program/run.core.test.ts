/**
 * The runner: what it refuses before it sends, the statements it writes, and
 * the answer it reads back. Every plan here has crossed JSON.
 */
import { Decimal } from "@src/index";
import {
  type CompiledPlan,
  type InputSlot,
  isProgramError,
  type PlanBind,
  type PlanChoice,
  type ProgramError,
  run,
  type WireDialect,
  type WireScalarSpec,
} from "@src/program/run-entry";
import { describe, expect, test } from "vitest";
import { leaf, plan, recorder } from "./plans";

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
  const money = { precision: 6, scale: 2 };
  const uuid = {
    domain: { format: "uuid" as const },
    representation: "uuid" as const,
  };
  const single = (slot: Omit<InputSlot, "name">, more = {}) => ({
    inputs: [{ name: "x", ...slot }],
    binds: [{ k: "in" as const, i: 0 }],
    statements: [{ parts: ["SELECT ", { p: 0 }] }],
    ...more,
  });
  const sent = async (
    slot: Omit<InputSlot, "name">,
    value: unknown,
    more: Partial<CompiledPlan> = {}
  ) => (await written(single(slot, more), { x: value }))[0]!.params[0];

  test.each<[string, Omit<InputSlot, "name">, unknown, unknown]>([
    ["string", { kind: "string" }, "a", "a"],
    ["int", { kind: "int" }, -3, -3],
    ["int at zero", { kind: "int", nonNegative: true }, 0, 0],
    ["number", { kind: "number" }, 1.5, 1.5],
    ["boolean", { kind: "boolean" }, false, false],
    ["bigint", { kind: "bigint" }, 2n ** 70n, 2n ** 70n],
    ["decimal text", { kind: "decimal", decimal: money }, "1.50", "1.5"],
    [
      "Decimal",
      { kind: "decimal", decimal: money },
      new Decimal("1234.56"),
      "1234.56",
    ],
    [
      "Date as a datetime",
      { kind: "datetime" },
      new Date("2024-01-02T03:04:05.678Z"),
      "2024-01-02T03:04:05.678Z",
    ],
    [
      "offset datetime",
      { kind: "datetime" },
      "2024-01-02T03:04:05+02:00",
      "2024-01-02T01:04:05.000Z",
    ],
    [
      "Date as a date",
      { kind: "date" },
      new Date("2024-02-29T23:00:00Z"),
      "2024-02-29",
    ],
    ["date", { kind: "date" }, "0000-02-29", "0001-02-29 BC"],
    ["time", { kind: "time" }, "10:30:00", "10:30:00.000"],
    ["blob", { kind: "blob" }, Uint8Array.of(1, 2), Uint8Array.of(1, 2)],
    [
      "json",
      { kind: "json" },
      { a: [1, null], b: undefined },
      '{"a":[1,null]}',
    ],
    ["enum", { kind: "enum", enumValues: ["A", "B"] }, "B", "B"],
    [
      "identifier in another spelling",
      { kind: "string", id: uuid },
      "3F2504E0-4F89-41D3-9A0C-0305E82C3301",
      "3f2504e0-4f89-41d3-9a0c-0305e82c3301",
    ],
    ["null", { kind: "string", nullable: true }, null, null],
    ["list", { kind: "int", list: true }, [1, 2], [1, 2]],
  ])("is sent as the column takes it: %s", async (_, slot, value, param) => {
    expect(await sent(slot, value)).toEqual(param);
  });

  test("is sent as SQLite and D1 hold it", async () => {
    const sqlite = { dialect: "sqlite" as const };
    expect(await sent({ kind: "boolean" }, true, sqlite)).toBe(1);
    expect(await sent({ kind: "bigint" }, 5n, sqlite)).toBe(5n);
    expect(await sent({ kind: "decimal", decimal: money }, "1.5", sqlite)).toBe(
      "150"
    );
  });

  test.each<
    [string, InputSlot["kind"], WireScalarSpec, unknown, WireDialect, unknown]
  >([
    [
      "a time with a zone",
      "time",
      { type: "time", timeWithZone: true },
      "10:30:00.5",
      "postgresql",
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
  ])("is sent as its bind says: %s", async (_, kind, spec, value, dialect, param) => {
    expect(
      await sent({ kind }, value, { dialect, binds: [{ k: "in", i: 0, spec }] })
    ).toBe(param);
  });

  const cycle: Record<string, unknown> = {};
  cycle.self = cycle;
  const holed = new Array<number>(2);
  holed[1] = 1;

  test.each<[string, Omit<InputSlot, "name">, unknown, string?]>([
    ["string", { kind: "string" }, 1],
    ["identifier", { kind: "string", id: uuid }, "nope"],
    ["fractional int", { kind: "int" }, 1.5],
    ["unsafe int", { kind: "int" }, 2 ** 53],
    ["negative skip", { kind: "int", nonNegative: true }, -1],
    ["number", { kind: "number" }, Number.NaN],
    ["boolean", { kind: "boolean" }, 1],
    ["bigint", { kind: "bigint" }, 1],
    ["decimal as a double", { kind: "decimal", decimal: money }, 1.5],
    ["decimal past its scale", { kind: "decimal", decimal: money }, "1.005"],
    [
      "decimal past its precision",
      { kind: "decimal", decimal: money },
      "12345",
    ],
    ["datetime without a zone", { kind: "datetime" }, "2024-01-02T03:04:05"],
    ["invalid Date", { kind: "datetime" }, new Date(Number.NaN)],
    ["day that is not", { kind: "date" }, "2023-02-29"],
    ["hour that is not", { kind: "time" }, "24:00:00"],
    ["blob", { kind: "blob" }, [1, 2]],
    ["cyclic json", { kind: "json" }, cycle],
    ["bigint in json", { kind: "json" }, { a: 1n }],
    ["function in json", { kind: "json" }, [() => 1]],
    ["non-finite json", { kind: "json" }, { a: Number.POSITIVE_INFINITY }],
    ["enum", { kind: "enum", enumValues: ["A"] }, "C"],
    ["order", { kind: "order" }, "ASC; DROP TABLE t"],
    ["null", { kind: "string" }, null],
    ["undefined", { kind: "string" }, undefined],
    ["scalar for a list", { kind: "int", list: true }, 1],
    ["list member", { kind: "int", list: true }, [1, "2"], "x[1]"],
    ["hole in a list", { kind: "int", list: true }, holed, "x[0]"],
    ["null in a list", { kind: "json", list: true }, [null], "x[0]"],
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

  test("past int64 is refused on SQLite, which would round it", async () => {
    const error = await refusalOf(
      sent({ kind: "bigint" }, 2n ** 63n, { dialect: "sqlite" })
    );
    expect(error).toMatchObject({ code: "INVALID_INPUT", path: "x" });
  });

  test("the program does not declare is refused by name", async () => {
    const { send, batches } = recorder();
    const optional = plan(single({ kind: "string", optional: true }));
    expect(
      await refusalOf(run(send, optional, { x: "a", X: "b" }))
    ).toMatchObject({ code: "INVALID_INPUT", path: "X" });
    expect(batches).toEqual([]);
  });

  test("named as a member of Object.prototype is absent unless given", async () => {
    const error = await refusalOf(
      run(
        recorder().send,
        plan({ inputs: [{ name: "constructor", kind: "string" }] }),
        {}
      )
    );
    expect(error.message).toBe("Input 'constructor' is required.");
  });
});

test("a plan of another version is refused", async () => {
  const { send, batches } = recorder();
  const later = { ...plan({}), v: 2 } as unknown as CompiledPlan;
  expect(await refusalOf(run(send, later, {}))).toMatchObject({
    code: "UNSUPPORTED_VERSION",
  });
  expect(batches).toEqual([]);
});

describe("a statement", () => {
  test("numbers each place of a parameter on PostgreSQL", async () => {
    const [query] = await written(
      {
        inputs: [{ name: "a", kind: "int" }],
        binds: [
          { k: "in", i: 0 },
          { k: "const", v: "k" },
        ],
        statements: [
          { parts: ["a=", { p: 0 }, " b=", { p: 1 }, " c=", { p: 0 }] },
        ],
      },
      { a: 7 }
    );
    expect(query).toEqual({ sql: "a=$1 b=$2 c=$3", params: [7, "k", 7] });
  });

  test("binds a value once on D1, and positionally on local SQLite", async () => {
    const shared = {
      dialect: "sqlite" as const,
      inputs: [
        { name: "a", kind: "int" as const },
        { name: "ids", kind: "string" as const, list: true as const },
      ],
      binds: [
        { k: "in" as const, i: 0 },
        { k: "in" as const, i: 1 },
      ],
      statements: [
        { parts: [{ p: 0 }, " IN (", { e: 1 }, ") ", { p: 0 }] },
        { parts: [{ p: 0 }] },
      ],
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
        dialect: "sqlite",
        target: "sqlite",
        numbered: true,
        inputs: [{ name: "ids", kind: "int", list: true }],
        binds: [
          { k: "in", i: 0 },
          ...constants.map((v) => ({ k: "const" as const, v })),
          { k: "const", v: { $t: "date", v: at } },
        ],
        statements: [
          { parts: [...places(1), { e: 0 }, " ", { p: 5 }, " ", { p: 7 }] },
        ],
      },
      { ids: [2, 1, 2] }
    );
    const bytes = Uint8Array.of(1);
    // Two byte arrays are two values, and one bind's own is one.
    expect(query).toEqual({
      sql: "?1 ?2 ?3 ?4 ?5 ?6 ?7, ?1, ?7 ?5 ?4",
      params: [1, "1", null, new Date(at), bytes, bytes, 2],
    });
  });

  test("omits the third argument when a plan has no required inputs", async () => {
    const emptyPlan = plan({
      answer: {
        step: 0,
        as: "field",
        field: "n",
        shape: { kind: "object", fields: { n: leaf("int") } },
      },
    });
    expect(await run(async () => [{ rows: [{ n: 3 }] }], emptyPlan)).toBe(3);
  });

  const limited: Partial<CompiledPlan> = {
    dialect: "mysql",
    target: "mysql",
    inputs: [
      { name: "take", kind: "int" },
      { name: "at", kind: "datetime", list: true },
    ],
    binds: [
      { k: "in", i: 0, abs: true },
      { k: "in", i: 1 },
      { k: "in", i: 0 },
    ],
    statements: [
      {
        parts: ["d IN (", { e: 1 }, ") AND x=", { p: 0 }, " LIMIT ", { i: 0 }],
      },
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
    const statements = [{ parts: ["LIMIT ", { i: 2 }] }];
    expect(
      await refusalOf(written({ ...limited, statements }, { take: -5, at: [] }))
    ).toMatchObject({ code: "INVALID_INPUT" });
  });

  test("states a list the plan holds member by member too", async () => {
    const [query] = await written({
      dialect: "mysql",
      binds: [{ k: "const", v: ["a", { $t: "bigint", v: "2" }] }],
      statements: [{ parts: ["x IN (", { e: 0 }, ")"] }],
    });
    expect(query).toEqual({ sql: "x IN (?, ?)", params: ["a", 2n] });
  });

  test("sends a PostgreSQL list as its array text", async () => {
    const [query] = await written(
      {
        inputs: [
          {
            name: "at",
            kind: "decimal",
            list: true,
            decimal: { precision: 5, scale: 1 },
          },
        ],
        binds: [{ k: "in", i: 0, pgArray: true }],
        statements: [{ parts: ["= ANY(", { p: 0 }, "::numeric[])"] }],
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
      { k: "const", v: { $t: "bigint", v: "9007199254740993" } },
      { k: "const", v: { $t: "bytes", v: "00ff" } },
      { k: "const", v: { $t: "date", v: "2024-01-02T03:04:05.000Z" } },
      { k: "const", v: { $t: "json", v: '{"a":1}' } },
      { k: "const", v: ["a", null, { $t: "bigint", v: "1" }] },
      { k: "const", v: null },
    ];
    const [query] = await written({
      binds: constants,
      statements: [{ parts: constants.map((_, p) => ({ p })) }],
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

describe("a choice", () => {
  const optional = { name: "x", optional: true, nullable: true } as const;
  /** The branch `choice` takes; each branch writes its own name. */
  const branch = async (
    choice: PlanChoice,
    answers: string[],
    inputs: Record<string, unknown>,
    slot: InputSlot = { ...optional, kind: "int" }
  ) => {
    const [query] = await written(
      {
        inputs: [slot, { name: "y", kind: "string", optional: true }],
        choices: [choice],
        statements: [
          {
            parts: [
              "<",
              { c: 0, b: Object.fromEntries(answers.map((a) => [a, [a]])) },
              ">",
            ],
          },
        ],
      },
      inputs
    );
    return query!.sql;
  };
  const list: InputSlot = { ...optional, kind: "int", list: true };
  const order: InputSlot = { ...optional, kind: "order" };

  test.each<[PlanChoice, unknown, string, InputSlot?]>([
    [{ k: "presence", i: 0 }, undefined, "absent"],
    [{ k: "presence", i: 0 }, null, "present"],
    [{ k: "null", i: 0 }, null, "null"],
    [{ k: "null", i: 0 }, 0, "value"],
    [{ k: "null", i: 0 }, undefined, "absent"],
    [{ k: "empty", i: 0 }, [], "empty", list],
    [{ k: "empty", i: 0 }, [1], "nonEmpty", list],
    [{ k: "empty", i: 0 }, undefined, "absent", list],
    [{ k: "sign", i: 0 }, undefined, "absent"],
    [{ k: "sign", i: 0 }, -1, "neg"],
    [{ k: "sign", i: 0 }, 0, "pos"],
    [{ k: "order", i: 0 }, undefined, "absent", order],
    [{ k: "order", i: 0 }, "desc", "desc", order],
    [{ k: "any", of: [0, 1] }, undefined, "none"],
    [{ k: "any", of: [0, 1] }, 1, "some"],
  ])("%o of %o answers %s", async (choice, x, answer, slot) => {
    expect(await branch(choice, [answer], { x }, slot)).toBe(`<${answer}>`);
  });

  test("of a tuple joins the earlier ones, and a branch binds what it holds", async () => {
    const compiled: Partial<CompiledPlan> = {
      inputs: [
        { name: "x", kind: "int", optional: true },
        { name: "o", kind: "order", optional: true },
      ],
      binds: [
        { k: "in", i: 0 },
        { k: "const", v: "z" },
      ],
      choices: [
        { k: "presence", i: 0 },
        { k: "order", i: 1 },
        { k: "tuple", of: [0, 1] },
      ],
      statements: [
        {
          parts: [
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
        },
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
  const shape = { kind: "object" as const, fields: { n: leaf("int") } };
  const answered = (
    answer: Partial<CompiledPlan["answer"]>,
    rows: Record<string, unknown>[],
    more: Partial<CompiledPlan> = {},
    inputs: Record<string, unknown> = {}
  ) =>
    run(
      recorder(rows).send,
      plan({ ...more, answer: { step: 0, as: "first", shape, ...answer } }),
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
      inputs: [{ name: "take", kind: "int" }],
      choices: [{ k: "sign", i: 0 }],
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
      answer: { step: 0, as: "first", shape, empty: {} },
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
      dialect: "sqlite",
      profile: { jsonAsText: true, dec: "coefficient" },
      statements: [{ parts: ["A"] }, { parts: ["B"] }],
      answer: {
        step: 1,
        as: "first",
        shape: {
          kind: "object",
          fields: {
            doc: leaf("json"),
            price: leaf("decimal", { decimal: { precision: 5, scale: 2 } }),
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
        kind: "object" as const,
        fields: {
          children: {
            kind: "recursive" as const,
            relation: "children",
            many: true,
            optional: false,
            recurrence: { depth: false, cycles: "reject", ...recurrence },
            row: shape,
            identity: [leaf("int")],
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
          tree(recurrence) as unknown as Partial<CompiledPlan["answer"]>,
          rows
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
        kind: "object",
        fields: {
          subject: {
            kind: "variants",
            relation: "subject",
            many: false,
            arms: { post: shape },
          },
        },
      },
    };
    expect(
      await refusalOf(answered(slot, [{ subject: { post: {} } }]))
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
      answered({ shape: { kind: "collection", row: shape } }, [
        "{" as unknown as Record<string, unknown>,
      ])
    ).rejects.toBeInstanceOf(SyntaxError);
  });
});
