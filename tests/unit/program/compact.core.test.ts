/** The short forms of a plan: what each stands for, once it has crossed JSON. */
import { createClient } from "@client/client";
import type { AnyDriver } from "@drivers/exports";
import { MySQL2Driver } from "@drivers/mysql2";
import { PgDriver } from "@drivers/pg";
import { SQLite3Driver } from "@drivers/sqlite3";
import { s } from "@schema";
import { permissions } from "@src/permissions";
import { type CompiledPlan, define } from "@src/program";
import { planShape, planSlot, planSpec } from "@src/program/compact";
import { type ProgramError, run, sqliteSend } from "@src/program/run-entry";
import { widest } from "@src/program/statement";
import type { Slot } from "@src/program/types";
import { syncLiveSchema } from "@tests/fixtures/sync-schema";
import { Decimal } from "@validation/primitives/decimal-value";
import { v } from "@validation/primitives/v";
import Database from "better-sqlite3";
import { beforeAll, describe, expect, test } from "vitest";
import { plan, recorder } from "./plans";

const crossed = <T>(value: T): T => JSON.parse(JSON.stringify(value));

type Answer = Extract<CompiledPlan["answer"], { readonly shape: unknown }>;

/** What `row` is read as by `shape`, on `target`. */
const readAs = (
  shape: Answer["shape"],
  row: Record<string, unknown>,
  more: Partial<CompiledPlan> = {}
) =>
  run(
    recorder([row]).send,
    plan({ profile: {}, ...more, answer: { as: "first", shape } })
  );

/** The one statement `more` sends for `inputs`. */
const sent = async (
  more: Partial<CompiledPlan>,
  inputs: Record<string, unknown> = {}
) => {
  const { send, batches } = recorder();
  await run(send, plan(more), inputs);
  return batches[0]![0]!;
};

describe("a slot", () => {
  const facts = [
    [{}, "int"],
    [{ optional: true }, "int?"],
    [{ nullable: true }, "int|null"],
    [{ nullable: true, optional: true }, "int|null?"],
    [{ list: true }, "int[]"],
    [{ list: true, nullable: true, optional: true }, "int[]|null?"],
  ] as const;
  test.each(
    facts
  )("of a type and marks alone is a pair: %j", async (marks, tag) => {
    const slot = { name: "x", type: "int", ...marks } as const;
    expect(crossed(planSlot(slot))).toEqual(["x", tag]);
    const each = [undefined, null, 1, "1", [1], [null], ["1"]];
    for (const value of each) {
      const [pair, object] = await Promise.all(
        [planSlot(slot), slot].map((input) =>
          sent(
            { inputs: [input], binds: [0], statements: [[{ p: 0 }]] },
            { x: value }
          ).then(
            ({ params }) => params,
            ({ message }: ProgramError) => message
          )
        )
      );
      expect(pair).toEqual(object);
    }
  });

  test("says its domain in tuples", () => {
    const id = (
      domain: NonNullable<Slot["id"]>["domain"],
      representation: "text" | "uuid" | "bytes" = "text"
    ) =>
      crossed(
        planSlot({ name: "x", type: "string", id: { domain, representation } })
      );
    const said = (...tuple: unknown[]) => ({
      name: "x",
      type: "string",
      id: tuple,
    });
    expect(id({ format: "nanoid", length: 9 })).toEqual(
      said("nanoid", "text", "", 9)
    );
    expect(id({ format: "nanoid", prefix: "n", length: 9 })).toEqual(
      said("nanoid", "text", "n", 9)
    );
    expect(id({ format: "ulid", prefix: "usr" }, "bytes")).toEqual(
      said("ulid", "bytes", "usr")
    );
    expect(id({ format: "uuid" }, "uuid")).toEqual(said("uuid", "uuid"));
    expect(
      planSlot({
        name: "x",
        type: "decimal",
        decimal: { precision: 6, scale: 2 },
      })
    ).toMatchObject({ decimal: [6, 2] });
  });
});

describe("a decimal's precision and scale", () => {
  test("judge an input, spell a parameter, and read a result", async () => {
    const found: Partial<CompiledPlan> = {
      target: "sqlite",
      inputs: [{ name: "x", type: "decimal", decimal: [5, 2] }],
      binds: [0, { i: 0, spec: { type: "decimal", decimal: [6, 3] } }],
      statements: [[{ p: 0 }, " ", { p: 1 }]],
    };
    expect((await sent(found, { x: "1.5" })).params).toEqual(["150", "1500"]);
    await expect(sent(found, { x: "1.234" })).rejects.toMatchObject({
      code: "INVALID_INPUT",
      message: expect.stringContaining("of precision 5 and scale 2"),
    });
    expect(
      await readAs(
        { fields: { x: { type: "decimal", decimal: [5, 2] } } },
        { x: "150" },
        { profile: undefined, target: "sqlite" }
      )
    ).toEqual({ x: new Decimal("1.5") });
  });
});

describe("an identifier's column", () => {
  const nano = "V1StGXR8_Z5jdHi6B-myT";
  test.each([
    [["nanoid", "text", "", 5], ["ab_-1"], ["ab_-12", "ab_ 1"]],
    [["nanoid", "text", "usr", 5], ["usr-ab_-1"], ["ab_-1", "usr-ab_-12"]],
    [["nanoid", "text", "usr"], [`usr-${nano}`], [nano, "usr-ab"]],
    [
      ["uuid", "text", "org"],
      ["org-3f2504e0-4f89-41d3-9a0c-0305e82c3301"],
      ["3f2504e0-4f89-41d3-9a0c-0305e82c3301"],
    ],
    [
      ["ulid", "text", "usr"],
      ["usr-01ARZ3NDEKTSV4RRFFQ69G5FAV"],
      ["01ARZ3NDEKTSV4RRFFQ69G5FAV"],
    ],
  ] as const)("%j admits its own and reads it", async (id, admitted, refused) => {
    const found: Partial<CompiledPlan> = {
      inputs: [{ name: "x", type: "string", id }],
      binds: [0],
      statements: [[{ p: 0 }]],
    };
    const shape = { fields: { x: { type: "string", id } } };
    for (const x of admitted) {
      expect((await sent(found, { x })).params).toEqual([x]);
      expect(await readAs(shape, { x })).toEqual({ x });
    }
    for (const x of refused) {
      await expect(sent(found, { x })).rejects.toMatchObject({
        code: "INVALID_INPUT",
      });
      await expect(readAs(shape, { x })).rejects.toMatchObject({
        code: "INVALID_RESULT",
      });
    }
  });
});

test("a parameter's timestamp is text where its column says no other", () => {
  expect(crossed(planSpec({ type: "datetime", dateTime: "text" }))).toEqual({
    type: "datetime",
  });
  expect(
    crossed(planSpec({ type: "datetime", dateTime: "epochMillis" }))
  ).toEqual({
    type: "datetime",
    dateTime: "epochMillis",
  });
});

describe("a fragment of one choice", () => {
  const given = { inputs: [["x", "string[]?"]], binds: [0] } as const;
  const truths = [
    ["pg", "TRUE", "FALSE", "$1"],
    ["mysql", "TRUE", "FALSE", "?"],
    ["sqlite", "1", "0", "?"],
    ["d1", "1", "0", "?1"],
  ] as const;
  test.each(
    truths
  )("writes the truth of %s", async (target, yes, no, place) => {
    const tested: Partial<CompiledPlan> = {
      ...given,
      target,
      choices: [["c", 0, { has: "a" }]],
      statements: [["is ", { t: 0 }]],
    };
    expect((await sent(tested, { x: ["a"] })).sql).toBe(`is ${yes}`);
    expect((await sent(tested, { x: ["b"] })).sql).toBe(`is ${no}`);
    expect((await sent(tested)).sql).toBe(`is ${no}`);

    const either = (n?: string): Partial<CompiledPlan> => ({
      target,
      inputs: [["x", "int?"]],
      binds: [0],
      choices: [["p", 0]],
      statements: [["<", { o: 0, y: ["x = ", { p: 0 }], n }, ">"]],
    });
    expect(await sent(either(), { x: 3 })).toEqual({
      sql: `<x = ${place}>`,
      params: [3],
    });
    expect(await sent(either())).toEqual({ sql: `<${yes}>`, params: [] });
    for (const n of ["", "0", "NULL"])
      expect(await sent(either(n))).toEqual({ sql: `<${n}>`, params: [] });
  });

  test("counts as the longest it writes", () => {
    expect(widest([{ t: 0 }])).toBe(5);
    expect(widest([{ o: 0, y: [] }])).toBe(5);
    expect(widest([{ o: 0, y: [], n: "" }])).toBe(0);
    expect(widest([{ o: 0, y: ["é", { p: 0 }], n: "NULL" }])).toBe(6);
    expect(widest(["a", { o: 0, y: [{ t: 0 }, "bb"], n: "0" }])).toBe(8);
  });

  test("decides presence and null on JSON and blob inputs without numeric coercion", async () => {
    const doc = JSON.parse('{"toString":1,"valueOf":2}');
    const presence: Partial<CompiledPlan> = {
      inputs: [["x", "json?"]],
      binds: [0],
      choices: [["p", 0]],
      statements: [[{ o: 0, y: ["x = ", { p: 0 }] }]],
    };
    expect(await sent(presence, { x: doc })).toEqual({
      sql: "x = $1",
      params: ['{"toString":1,"valueOf":2}'],
    });
    const nullable: Partial<CompiledPlan> = {
      inputs: [["x", "blob|null?"]],
      binds: [0],
      choices: [["n", 0]],
      statements: [
        [
          {
            c: 0,
            b: { absent: ["1"], null: ["NULL"], value: ["x = ", { p: 0 }] },
          },
        ],
      ],
    };
    const bytes = Uint8Array.of(1, 2, 3);
    Object.defineProperty(bytes, "toString", {
      value: () => {
        throw new Error("toString must not be called");
      },
    });
    expect(await sent(nullable, { x: bytes })).toEqual({
      sql: "x = $1",
      params: [bytes],
    });
  });
});

describe("a shape", () => {
  const counted = (nullable?: boolean): Answer["shape"] => ({
    fields: {
      _count: {
        fields: { posts: "int" },
        ...(nullable !== undefined && { nullable }),
      },
    },
  });
  test("keeps whether a null document is one, or no row", async () => {
    const shape = {
      kind: "object",
      fields: { n: { kind: "scalar", type: "int", nullable: false } },
    } as const;
    for (const nullable of [undefined, true, false]) {
      const said = nullable === undefined ? {} : { nullable };
      expect(crossed(planShape({ ...shape, ...said }))).toEqual({
        fields: { n: "int" },
        ...said,
      });
    }
    for (const nullable of [undefined, true])
      expect(await readAs(counted(nullable), { _count: null })).toEqual({
        _count: null,
      });
    await expect(
      readAs(counted(false), { _count: null })
    ).rejects.toMatchObject({
      code: "INVALID_RESULT",
      message: "Invalid row result: null document.",
    });
    expect(await readAs(counted(false), { _count: { posts: 2 } })).toEqual({
      _count: { posts: 2 },
    });
  });

  test("of a relation says `many` and `optional` where they hold", async () => {
    const row = {
      kind: "object",
      fields: { n: { kind: "scalar", type: "int", nullable: false } },
    } as const;
    const recursive = {
      kind: "recursive",
      relation: "up",
      recurrence: { depth: false, cycles: "reject" },
      row,
      identity: [row.fields.n],
    } as const;
    const facts = {
      relation: "up",
      recurrence: recursive.recurrence,
      row: { fields: { n: "int" } },
      identity: ["int"],
    };
    expect(
      crossed(planShape({ ...recursive, many: false, optional: false }))
    ).toEqual(facts);
    expect(
      crossed(planShape({ ...recursive, many: true, optional: true }))
    ).toEqual({
      ...facts,
      many: true,
      optional: true,
    });
    const variants = {
      kind: "variants",
      relation: "about",
      arms: { post: row },
    } as const;
    const arms = { post: { fields: { n: "int" } } };
    expect(crossed(planShape({ ...variants, many: false }))).toEqual({
      relation: "about",
      arms,
    });
    const collection = { kind: "collection", row } as const;
    expect(
      crossed(
        planShape({ ...variants, many: true, arms: { post: collection } })
      )
    ).toEqual({
      relation: "about",
      many: true,
      arms: { post: { row: arms.post } },
    });
    expect(crossed(planShape({ ...collection, reversed: false }))).toEqual({
      row: arms.post,
    });
    expect(crossed(planShape({ ...collection, reversed: 0 as never }))).toEqual(
      {
        row: arms.post,
        reversed: 0,
      }
    );

    const carrier = {
      up: {
        __rq_root: [0],
        __rq_nodes: [{ __rq_key: [1], __rq_row: { n: 1 } }],
        __rq_edges: [{ __rq_parent: [0], __rq_child: [1] }],
      },
    };
    const asked = (more: object) =>
      ({ fields: { up: { ...facts, ...more } } }) as Answer["shape"];
    expect(await readAs(asked({}), carrier)).toEqual({
      up: { n: 1, up: null },
    });
    expect(await readAs(asked({ many: true }), carrier)).toEqual({
      up: [{ n: 1, up: [] }],
    });
    expect(
      await readAs(
        { fields: { about: { relation: "about", arms } } },
        { about: { post: { n: 1 } } }
      )
    ).toEqual({ about: { type: "post", data: { n: 1 } } });
    expect(
      await readAs(
        {
          fields: {
            about: {
              relation: "about",
              many: true,
              arms: { post: { row: arms.post } },
            },
          },
        },
        { about: { post: [{ n: 1 }] } }
      )
    ).toEqual({ about: [{ type: "post", data: { n: 1 } }] });
  });

  test("of a field named as a member of Object.prototype is of its own", async () => {
    const shape = JSON.parse(
      '{"fields":{"__proto__":"int","constructor":"int"}}'
    );
    const row = JSON.parse('{"__proto__":1,"constructor":2}');
    const read = (await readAs(shape, row)) as object;
    expect(Object.entries(read)).toEqual([
      ["__proto__", 1],
      ["constructor", 2],
    ]);
    expect(Object.getPrototypeOf(read)).toBe(Object.prototype);
  });
});

describe("a compiled plan", () => {
  const raw = new Database(":memory:");
  const node = s
    .model({
      type: s.string().id(),
      fields: s.int(),
      row: s.int().nullable(),
      arms: s.string(),
      recurrence: s.boolean(),
      kind: s.string(),
      parent: s.string().nullable(),
      up: s
        .toOne(() => node)
        .fields("parent")
        .references("type"),
      down: s.toMany(() => node),
    })
    .map("nodes");
  const other = s.model({ id: s.string().id(), text: s.string() });
  const schema = { node, other };
  const db = createClient({
    schema,
    driver: new SQLite3Driver({ client: raw }),
  });
  const rows = [
    {
      type: "a",
      fields: 1,
      row: null,
      arms: "x",
      recurrence: true,
      kind: "k",
      parent: null,
    },
    {
      type: "b",
      fields: 2,
      row: 3,
      arms: "y",
      recurrence: false,
      kind: "k",
      parent: "a",
    },
  ];
  beforeAll(async () => {
    await syncLiveSchema(db);
    await db.node.createMany({ data: rows });
  });
  const send = sqliteSend(raw);

  test("reads columns named as the keys of a shape", async () => {
    const found = define(
      db,
      { input: { recurrence: "boolean?" } },
      ({ db, input }) =>
        db.node.findMany({
          where: { recurrence: input.recurrence },
          orderBy: { type: "asc" },
          include: { up: true, down: true },
        })
    );
    const [a, b] = rows;
    const expected = [
      { ...a, up: null, down: [b] },
      { ...b, up: a, down: [] },
    ];
    expect(await found()).toEqual(expected);
    expect(await run(send, crossed(found.plan))).toEqual(expected);
    expect(await run(send, crossed(found.plan), { recurrence: true })).toEqual([
      expected[0],
    ]);
  });

  test("leaves out what its target says, and what it has none of", () => {
    const read = (driver: AnyDriver) =>
      define(
        createClient({ schema, driver } as never) as unknown as typeof db,
        ({ db }) => db.node.findMany({ select: { type: true } })
      ).plan;
    const all = {
      sqlite: read(new SQLite3Driver({ client: raw })),
      pg: read(new PgDriver({ databaseUrl: "postgres://none/none" })),
      mysql: read(new MySQL2Driver({ databaseUrl: "mysql://none/none" })),
    };
    for (const [target, said] of Object.entries(all)) {
      expect(Object.keys(said).sort()).toEqual(
        [
          "answer",
          "id",
          "rulesHash",
          "schemaHash",
          "statements",
          "tables",
          "target",
          "v",
        ].sort()
      );
      expect(said).toMatchObject({
        target,
        answer: { as: "many", shape: { fields: { type: "string" } } },
      });
      expect(Object.keys(said.answer)).not.toContain("step");
    }
  });

  test("reads each target's rows as its drivers spell them, or as its plan says", async () => {
    const list = { type: "decimal", list: true, decimal: [5, 2] } as const;
    const doc = {
      on: "boolean",
      doc: "json",
      at: { fields: { n: "int" } },
      prices: list,
      tags: "string[]",
    } as const;
    const expected = {
      on: true,
      doc: { a: 1 },
      at: { n: 1 },
      prices: [new Decimal("1.5")],
      tags: ["u", "w"],
    };
    const shape = { fields: doc };
    const lists = { prices: '["150"]', tags: '["u","w"]' };
    const sqlite = { on: 1, doc: '{"a":1}', at: "[1]", ...lists };
    const native = { doc: { a: 1 }, at: [1] };
    const spelled = {
      pg: { ...native, on: true, prices: ["1.50"], tags: "{u,w}" },
      mysql: { ...native, on: "1", ...lists },
      sqlite,
      d1: sqlite,
    };
    for (const [target, row] of Object.entries(spelled))
      expect(
        await readAs(shape, row, {
          target: target as CompiledPlan["target"],
          profile: undefined,
        })
      ).toEqual(expected);
    // One of its own is taken whole: nothing of the usual one is left.
    const texts = { ...spelled.pg, at: { n: 1 }, tags: lists.tags };
    expect(
      await readAs(shape, texts, { profile: { decList: "text" } })
    ).toEqual(expected);
  });

  test("finds a value of the server's by its key, dots and all", async () => {
    const named = define(
      db,
      { server: { "a.b": "string" } },
      ({ db, server }) =>
        db.node.findMany({
          where: { type: server["a.b"] },
          select: { type: true },
        })
    );
    expect(named.plan.bound).toEqual([
      { name: "a.b", type: "string", path: ["a.b"] },
    ]);
    const server = { "a.b": "b" };
    expect(await named({}, server)).toEqual([{ type: "b" }]);
    expect(await run(send, crossed(named.plan), {}, server)).toEqual([
      { type: "b" },
    ]);
    await expect(
      run(send, crossed(named.plan), {}, { a: { b: "b" } } as never)
    ).rejects.toMatchObject({ code: "INVALID_INPUT", path: "a" });
  });

  /** A policy of two models; what a scope of `other` allows is given. */
  const governed = (implied: readonly "read"[]) =>
    db.$extends(
      permissions({
        actor: v.object({ name: v.string(), "org.id": v.string() }),
        models: {
          node: {
            actions: { read: [], edit: ["read"], drop: ["edit"] },
            operations: { delete: "drop" },
            read: { kind: { actor: "name" } },
            edit: { kind: { actor: "name" } },
            drop: { kind: { actor: "name" } },
          },
          other: {
            actions: { read: [], edit: implied },
            read: { text: { actor: "name" } },
            edit: { text: { actor: "name" } },
          },
        },
      } as never)
    );
  const listed = (implied: readonly "read"[]) =>
    define(governed(implied), ({ db }) =>
      db.node.findMany({ select: { type: true }, orderBy: { type: "asc" } })
    );

  test("finds a member of what an extension binds by its key, dots and all", async () => {
    const { plan: said } = listed([]);
    expect(said.bound!.slice(1, 3)).toEqual([
      ["actor.name", "string"],
      { name: "actor.org.id", type: "string", path: ["actor", "org.id"] },
    ]);
    const program = listed([]);
    const refused = { actor: { name: "k", "org.id": 1 } } as never;
    const why = "Input 'actor.org.id' expects a string.";
    await expect(program({}, refused)).rejects.toThrow(why);
    await expect(run(send, crossed(said), {}, refused)).rejects.toThrow(why);
    const actor = { name: "k", "org.id": "o" };
    const both = [{ type: "a" }, { type: "b" }];
    expect(await program({}, { actor } as never)).toEqual(both);
    expect(await run(send, crossed(said), {}, { actor } as never)).toEqual(
      both
    );
  });

  test("knows every scope, and what those of its rules allow", async () => {
    const { plan: said } = listed(["read"]);
    const [known, implies] = said.scopes!;
    expect([...known].sort()).toEqual([
      "node.drop",
      "node.edit",
      "node.read",
      "other.edit",
      "other.read",
    ]);
    // Beside itself, and no scope that nothing here asks for.
    expect(implies).toEqual({
      "node.edit": ["node.read"],
      "node.drop": ["node.read"],
    });
    const given = (scopes?: readonly unknown[]) =>
      run(send, crossed(said), {}, {
        actor: { name: "k", "org.id": "o" },
        scopes,
      } as never);
    const both = [{ type: "a" }, { type: "b" }];
    for (const scopes of [
      undefined,
      ["node.read"],
      ["node.edit"],
      ["other.read", "node.drop"],
    ])
      expect(await given(scopes)).toEqual(both);
    for (const scopes of [[], ["other.edit"], ["other.read"]])
      expect(await given(scopes)).toEqual([]);
    // A hole is no scope either.
    const holed = ["node.read"];
    holed.length = 2;
    for (const scopes of [["node.read", "nope"], ["node.read", 1], holed])
      await expect(given(scopes)).rejects.toMatchObject({
        code: "INVALID_INPUT",
        path: "scopes[1]",
      });
    await expect(given(["constructor"])).rejects.toMatchObject({
      path: "scopes[0]",
    });
    // A custom iterator cannot smuggle scopes past a fixed-length own read.
    const smuggled: string[] = [];
    Object.defineProperty(smuggled, Symbol.iterator, {
      *value() {
        yield "node.edit";
      },
    });
    expect(await given(smuggled)).toEqual([]);
  });

  test("is of other rules where a scope it does not test allows another", () => {
    const [one, other] = [listed([]).plan, listed(["read"]).plan];
    expect(one.scopes).toEqual(other.scopes);
    expect(one.id).toBe(other.id);
    expect(one.rulesHash).not.toBe(other.rulesHash);
  });
});
