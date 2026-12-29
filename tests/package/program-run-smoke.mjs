/**
 * The built runner reads a plan it was not compiled with.
 *
 * The build shortens internal property names, and a plan is JSON another
 * process wrote: every key it carries must keep its name. This plan crosses
 * JSON, and with the two after it uses each key and each tuple of the format;
 * one shortened name and an answer below differs.
 */
import {
  deepStrictEqual,
  match,
  rejects,
  strictEqual,
} from "node:assert/strict";
import {
  isProgramError,
  ProgramError,
  pgSend,
  run,
  runMany,
} from "../../dist/program/run.mjs";
import { programCache, stored } from "../../dist/program/store.mjs";

const NOTHING_GIVEN = / none big null some backwards LIMIT 2$/;
const crossed = (plan) => JSON.parse(JSON.stringify(plan));

const plan = crossed({
  v: 1,
  target: "d1",
  profile: {
    arrayDocs: true,
    dec: "coefficient",
    jsonAsText: true,
    stringBool: true,
  },
  inputs: [
    { name: "owner", type: "string", id: ["uuid", "text"] },
    ["take", "int"],
    { name: "price", type: "decimal", decimal: [6, 2] },
    ["after", "datetime"],
    {
      name: "tags",
      type: "enum",
      enumValues: ["A", "B"],
      list: true,
      optional: true,
    },
    ["big", "bigint|null"],
    { name: "skip", type: "int", nonNegative: true, optional: true },
    ["by", "order?"],
  ],
  binds: [
    0,
    { i: 1, abs: true },
    2,
    { i: 3, spec: { type: "datetime", dateTime: "epochMillis" } },
    4,
    { i: 5, spec: { type: "bigint", castBigInt: true } },
    6,
    { v: { $t: "bigint", v: "9007199254740993" } },
    { i: 1, spec: { type: "int", member: true } },
  ],
  choices: [
    ["s", 1],
    ["e", 4],
    ["n", 5],
    ["a", 4, 6],
    ["o", 7],
    ["t", 0, 4],
  ],
  statements: [
    [
      "owner=",
      { p: 0 },
      " price=",
      { p: 2 },
      " after=",
      { p: 3 },
      " const=",
      { p: 7 },
      " member=",
      { p: 8 },
      {
        c: 1,
        b: {
          absent: [],
          empty: [" none"],
          nonEmpty: [" in(", { e: 4 }, ")"],
        },
      },
      { c: 2, b: { null: [" big null"], value: [" big=", { p: 5 }] } },
      { c: 3, b: { none: [], some: [" some"] } },
      { c: 5, b: { "neg,desc": [" backwards"] } },
      " LIMIT ",
      { i: 1 },
    ],
  ],
  answer: {
    as: "many",
    reversed: 0,
    shape: {
      fields: {
        id: "int",
        price: { type: "decimal", decimal: [6, 2] },
        doc: "json",
        on: "boolean",
        kind: { type: "enum", enumValues: ["A", "B"] },
        posts: {
          reversed: true,
          row: { fields: { id: "int", title: "string|null" } },
        },
      },
    },
  },
});

const inputs = {
  owner: "3F2504E0-4F89-41D3-9A0C-0305E82C3301",
  take: -2,
  price: "12.5",
  after: "1970-01-01T00:00:01Z",
  tags: ["B", "A"],
  big: 5n,
  by: "desc",
};
let sent;
const rows = [
  {
    id: 1,
    price: "1250",
    doc: '{"a":[1]}',
    on: "1",
    kind: "A",
    posts: '[[1,"x"],[2,null]]',
  },
  { id: 2, price: "-1", doc: "null", on: "0", kind: "B", posts: "[]" },
];
const answered = await run(
  async (batch) => {
    sent = batch;
    return [{ rows }];
  },
  plan,
  inputs
);
deepStrictEqual(sent, [
  {
    sql: "owner=?1 price=?2 after=?3 const=?4 member=?5 in(?6, ?7) big=?8 some backwards LIMIT 2",
    params: [
      "3f2504e0-4f89-41d3-9a0c-0305e82c3301",
      "1250",
      1000,
      9007199254740993n,
      -2,
      "B",
      "A",
      "5",
    ],
  },
]);
deepStrictEqual(
  answered.map(({ price, ...row }) => ({ ...row, price: String(price) })),
  [
    { id: 2, doc: null, on: false, kind: "B", posts: [], price: "-0.01" },
    {
      id: 1,
      doc: { a: [1] },
      on: true,
      kind: "A",
      posts: [
        { id: 2, title: null },
        { id: 1, title: "x" },
      ],
      price: "12.5",
    },
  ]
);

const nothingSent = () => {
  throw new Error("Nothing may be sent");
};
await rejects(run(nothingSent, plan, { ...inputs, skip: -1 }), {
  code: "INVALID_INPUT",
  path: "skip",
});
await run(
  async ([query]) => {
    match(query.sql, NOTHING_GIVEN);
    return [{ rows: [] }];
  },
  plan,
  { ...inputs, tags: [], big: null }
);

// A sum in two halves, a record in one JSON cell, and what no row answers.
const total = crossed({
  v: 1,
  target: "pg",
  profile: { dec: "text", decList: "text", arrayText: true },
  inputs: [["ids", "int[]"]],
  binds: [{ i: 0, pgArray: true }],
  choices: [["e", 0]],
  statements: [[{ c: 0, b: { nonEmpty: ["ids=", { p: 0 }] } }]],
  answer: {
    as: "field",
    field: "sum",
    required: { model: "order", operation: "aggregate" },
    shape: {
      fields: { sum: { type: "bigint", splitSum: "integer", widened: true } },
    },
  },
});
strictEqual(
  await run(
    async ([query]) => {
      deepStrictEqual(query, { sql: "ids=$1", params: ['{"1","2"}'] });
      return [{ rows: [{ sum: ["2147483648", "1"] }] }];
    },
    total,
    { ids: [1, 2] }
  ),
  2n ** 63n + 1n
);
await rejects(
  run(async () => [{ rows: [] }], total, { ids: [1] }),
  (error) => {
    strictEqual(isProgramError(error), true);
    strictEqual(error instanceof ProgramError, true);
    const { name, code, model, operation } = error;
    deepStrictEqual(
      { name, code, model, operation },
      {
        name: "ProgramError",
        code: "NOT_FOUND",
        model: "order",
        operation: "aggregate",
      }
    );
    return true;
  }
);
await rejects(
  run(async () => [{ rows: [{ sum: "bad" }] }], total, { ids: [1] }),
  (error) => {
    strictEqual(error.code, "INVALID_RESULT");
    deepStrictEqual(error.meta, { scalarType: "bigint", reason: "invalid" });
    return true;
  }
);

// What a server gives, what a call makes, and the relations of a row.
const row = { fields: { n: "int" } };
const governed = crossed({
  v: 1,
  target: "sqlite",
  numbered: true,
  inputs: [
    ["x", "int?"],
    { name: "of", type: "int", nonZero: true, default: 4 },
  ],
  bound: [
    { name: "actor", type: "object", keys: ["id", "a.b"], required: ["id"] },
    ["actor.id", "string"],
    {
      name: "actor.a.b",
      type: "string",
      optional: true,
      path: ["actor", "a.b"],
    },
    ["scopes.unrestricted", "boolean"],
    ["scopes.allowed", "string[]"],
  ],
  scopes: [["t.read", "t.edit", "u.read"], { "t.edit": ["t.read"] }],
  binds: [
    0,
    1,
    3,
    4,
    { g: "nanoid", prefix: "n", length: 5 },
    {
      g: "ulid",
      prefix: "u",
      spec: { type: "string", id: ["ulid", "bytes", "u"] },
    },
    { v: ["a", "b"] },
  ],
  choices: [
    ["p", 0],
    ["c", 6, { has: "t.read" }],
    ["c", 5, { equals: true }],
  ],
  statements: [
    ["first"],
    [
      { t: 1 },
      { t: 2 },
      " ",
      { o: 0, y: ["x=", { p: 0 }] },
      " ",
      { o: 0, y: ["and"], n: "or" },
      " ",
      { p: 1 },
      { p: 2 },
      { p: 2 },
      { p: 3 },
      { p: 4 },
      { p: 5 },
      " ",
      { e: 6, w: ["<", ">"] },
    ],
  ],
  guards: [
    {
      statement: 0,
      model: "t",
      operation: "update",
      kind: "forbidden",
      message: "no",
      reason: "its rule",
    },
    {
      statement: 0,
      model: "t",
      operation: "update",
      kind: "query",
      message: "one",
      relation: "up",
    },
  ],
  answer: {
    step: 1,
    as: "first",
    empty: null,
    shape: {
      fields: {
        n: "int",
        up: {
          relation: "up",
          many: true,
          recurrence: { depth: 2, cycles: "prevent", maxOccurrences: 2 },
          row,
          identity: ["int"],
        },
        about: { relation: "about", arms: { post: row } },
        all: { relation: "all", many: true, arms: { post: { row } } },
        _count: { fields: { posts: "int" }, nullable: false },
        at: { type: "datetime", dateTime: "epochMillis" },
        id: { type: "string", id: ["nanoid", "text", "n", 5] },
      },
      gates: ["g"],
      gated: { n: { gate: "g", refused: "select.n" } },
    },
  },
});
const node = (n) => ({ __rq_key: [n], __rq_row: [n] });
const carrier = {
  __rq_root: [0],
  __rq_nodes: [node(1), node(2)],
  __rq_edges: [
    { __rq_parent: [0], __rq_child: [1], __rq_depth: 1 },
    { __rq_parent: [1], __rq_child: [2], __rq_depth: 2 },
  ],
};
const related = {
  n: 3,
  up: JSON.stringify(carrier),
  about: '{"post":[7]}',
  all: '{"post":[[8],[9]]}',
  _count: "[2]",
  at: 1000,
  id: "n-abcde",
  g: 1,
};
const tree = JSON.stringify({
  __rq_root: [0],
  __rq_nodes: [1, 2, 3].map(node),
  __rq_edges: [1, 2, 3].map((child) => ({
    __rq_parent: [0],
    __rq_child: [child],
    __rq_depth: 1,
  })),
});
const actor = { id: "ann", "a.b": "org" };
const MADE = /^n-[\w-]{5}$/;
let sentParams;
const answering = (sql, found) => (batch) => {
  strictEqual(batch.length, 2);
  strictEqual(batch[1].sql, sql);
  sentParams = batch[1].params;
  return Promise.resolve([{ rows: [] }, { rows: found }]);
};
deepStrictEqual(
  await run(
    answering("10 x=?1 and ?2?3?3?4?5?6 <?7>, <?8>", [related]),
    governed,
    { x: 1 },
    { actor, scopes: ["t.edit"] }
  ),
  {
    n: 3,
    up: [{ n: 1, up: [{ n: 2 }] }],
    about: { type: "post", data: { n: 7 } },
    all: [
      { type: "post", data: { n: 8 } },
      { type: "post", data: { n: 9 } },
    ],
    _count: { posts: 2 },
    at: new Date(1000),
    id: "n-abcde",
  }
);
deepStrictEqual(sentParams.slice(0, 4), [1, 4, "ann", "org"]);
match(sentParams[4], MADE);
strictEqual(sentParams[5].length, 16);
deepStrictEqual(sentParams.slice(6), ["a", "b"]);
strictEqual(
  await run(
    answering("01 1 or ?1?2?2?3?4?5 <?6>, <?7>", []),
    governed,
    {},
    {
      actor,
    }
  ),
  null
);
const failing = (index) => () =>
  Promise.reject(new Error(`bad JSON path: '__viborm_assert__${index}'`));
for (const [send, given, server, refusal] of [
  [nothingSent, { of: 0 }, { actor }, { code: "INVALID_INPUT", path: "of" }],
  [nothingSent, {}, { actor: {} }, { path: "actor.id" }],
  [nothingSent, {}, { actor: { id: "a", b: 1 } }, { path: "actor.b" }],
  [nothingSent, {}, { actor, scopes: ["no"] }, { path: "scopes[0]" }],
  [failing(0), {}, { actor }, { code: "FORBIDDEN", message: "its rule" }],
  [failing(1), {}, { actor }, { message: "one", path: "up", model: "t" }],
  [
    () => Promise.resolve([{ rows: [] }, { rows: [{ ...related, g: 0 }] }]),
    {},
    { actor },
    { code: "FORBIDDEN", path: "select.n" },
  ],
  [
    () => Promise.resolve([{ rows: [] }, { rows: [{ ...related, up: tree }] }]),
    {},
    { actor },
    {
      code: "UNSUPPORTED_OPERATION",
      meta: { relation: "up", limit: 2 },
    },
  ],
])
  await rejects(run(send, governed, given, server), refusal);
deepStrictEqual(
  await run(
    async () => [{ rows: [], rowCount: 3 }],
    crossed({
      v: 1,
      target: "mysql",
      statements: [["x"]],
      answer: { as: "count", count: "rowCount" },
    })
  ),
  { count: 3 }
);

// v2 plan crossing JSON: composite record & tuple, cases/arms, conditional u: 1|2,
// and repeated row series (r, p, f, t, d, x, mp, mb, sc, fields, max, { r, f }, { g, row: 1 }).
const expressive = crossed({
  v: 2,
  target: "pg",
  inputs: [
    ["flag", "boolean"],
    {
      name: "rows",
      type: "rows",
      max: 10,
      fields: [["sku", "string"], { name: "qty", type: "int", default: 1 }],
    },
  ],
  binds: [
    { r: 1, f: 0 },
    { r: 1, f: 1 },
    { g: "nanoid", prefix: "r", length: 4, row: 1 },
  ],
  choices: [["c", 0, { equals: true }]],
  statements: [
    { u: 2, s: ["SETUP"] },
    { w: [[0, "t"]], u: 1, s: ["MARK"] },
    {
      w: [[0, "t"]],
      r: 1,
      p: ["INSERT VALUES "],
      f: ["(COALESCE(", { p: 2 }, ",''),", { p: 0 }, ",", { p: 1 }, ")"],
      t: ["(", { p: 2 }, ",", { p: 0 }, ",", { p: 1 }, ")"],
      d: ", ",
      x: [" RETURNING sku"],
      mp: 6,
      mb: 4096,
    },
    { u: 2, s: ["CLEANUP"] },
  ],
  answer: {
    as: "record",
    entries: [
      [
        "branch",
        {
          as: "cases",
          arms: [
            [
              [[0, "t"]],
              {
                as: "tuple",
                items: [
                  {
                    step: 1,
                    as: "first",
                    shape: { fields: { ok: "boolean" } },
                  },
                  { step: 2, as: "many", shape: { fields: { sku: "string" } } },
                ],
              },
            ],
          ],
        },
      ],
    ],
  },
});

// Inactive branch skips u: 2 setup/cleanup and sends 0 statements.
deepStrictEqual(
  await run(nothingSent, expressive, { flag: false, rows: [{ sku: "a" }] }),
  { branch: undefined }
);

// Active branch chunks 3 rows across 2 chunks (mp: 6 -> 2 rows of 3 params in chunk 0, 1 row in chunk 1),
// using `f` for row 0 of each chunk and unique per-row nanoid binds.
const v2Batches = [];
const v2Out = await run(
  async (batch) => {
    v2Batches.push(batch);
    return [
      { rows: [] },
      { rows: [{ ok: true }] },
      { rows: [{ sku: "a" }, { sku: "b" }] },
      { rows: [{ sku: "c" }] },
      { rows: [] },
    ];
  },
  expressive,
  { flag: true, rows: [{ sku: "a" }, { sku: "b", qty: 2 }, { sku: "c" }] }
);
strictEqual(v2Batches.length, 1);
strictEqual(v2Batches[0].length, 5);
strictEqual(v2Batches[0][0].sql, "SETUP");
strictEqual(v2Batches[0][1].sql, "MARK");
strictEqual(
  v2Batches[0][2].sql,
  "INSERT VALUES (COALESCE($1,''),$2,$3), ($4,$5,$6) RETURNING sku"
);
strictEqual(
  v2Batches[0][3].sql,
  "INSERT VALUES (COALESCE($1,''),$2,$3) RETURNING sku"
);
strictEqual(v2Batches[0][4].sql, "CLEANUP");
strictEqual(v2Batches[0][2].params[1], "a");
strictEqual(v2Batches[0][2].params[2], 1);
strictEqual(v2Batches[0][2].params[4], "b");
strictEqual(v2Batches[0][2].params[5], 2);
strictEqual(v2Batches[0][3].params[1], "c");
strictEqual(v2Batches[0][3].params[2], 1);
deepStrictEqual(v2Out, {
  branch: [{ ok: true }, [{ sku: "a" }, { sku: "b" }, { sku: "c" }]],
});

// `sc: 1` refuses splitting across chunks before sending anything.
const singleChunkOnly = crossed({
  ...expressive,
  statements: [
    {
      ...expressive.statements[2],
      w: undefined,
      sc: 1,
    },
  ],
  answer: { as: "count", count: "rowCount" },
});
await rejects(
  run(nothingSent, singleChunkOnly, {
    flag: true,
    rows: [{ sku: "a" }, { sku: "b" }, { sku: "c" }],
  }),
  { code: "UNSUPPORTED_OPERATION" }
);

// Wire v3: point + vector inputs, antimeridian choice, structural { g } guard,
// multi-statement runMany + preamble BatchGuard, and built-dist `stored()`.
const v3Plan = crossed({
  v: 3,
  target: "pg",
  inputs: [
    ["loc", "point"],
    { name: "vec", type: "vector", dimension: 2, vectorStorage: "vector" },
  ],
  binds: [
    { i: 0, spec: { type: "point", coord: "lon" } },
    { i: 0, spec: { type: "point", coord: "lat" } },
    1,
  ],
  choices: [["m", 0]],
  statements: [
    [
      "SELECT ",
      {
        c: 0,
        b: {
          n: ["NORM(", { p: 0 }, ",", { p: 1 }, ")"],
          a: ["ANTI(", { p: 0 }, ",", { p: 1 }, ")"],
        },
      },
      ", ",
      { p: 2 },
      " AS v, ",
      { g: 0 },
    ],
  ],
  guards: [
    {
      statement: 0,
      model: "spot",
      operation: "update",
      kind: "notFound",
      message: "spot not found",
    },
  ],
  answer: { as: "many", shape: { fields: { id: "int" } } },
});

const v3Batches = [];
const [v3Rows] = await runMany(
  async (batch) => {
    v3Batches.push(batch);
    return [{ rows: [{ __viborm_assert__: 1 }] }, { rows: [{ id: 7 }] }];
  },
  [[v3Plan, { loc: { longitude: -180, latitude: 10 }, vec: [1, -0] }]],
  { guard: { check: "1 = 1", tag: "rev" } }
);
deepStrictEqual(v3Rows, [{ id: 7 }]);
strictEqual(v3Batches[0].length, 2);
match(v3Batches[0][0].sql, /__viborm_assert__0/);
strictEqual(
  v3Batches[0][1].sql,
  "SELECT ANTI($1,$2), $3 AS v, '__viborm_assert__1'"
);
deepStrictEqual(v3Batches[0][1].params, [180, 10, "[1,0]"]);

// Built-dist `stored()` round-trip with HKDF + AES-256-GCM encryption + shared cache.
const memRows = new Map();
const memQuery = async (arg) => {
  const text = typeof arg === "string" ? arg : arg.text;
  const values = typeof arg === "string" ? [] : (arg.values ?? []);
  if (text === "BEGIN" || text === "COMMIT" || text === "ROLLBACK")
    return { rows: [], rowCount: 0 };
  if (text.startsWith("CREATE ")) return { rows: [], rowCount: 0 };
  if (text.startsWith('INSERT INTO "_viborm_programs"')) {
    memRows.set(`${values[0]}::${values[1]}`, {
      scope: values[0],
      hash: values[1],
      revision: values[2],
      content_hash: values[3],
      schema_hash: values[4],
      rules_hash: values[5],
      payload: values[6],
      updated_at: String(values[7]),
    });
    return { rows: [], rowCount: 1 };
  }
  if (text.startsWith('SELECT "hash", "payload"')) {
    const scope = values[0];
    const out = [];
    for (const row of memRows.values()) {
      if (row.scope === scope) out.push(row);
    }
    return { rows: out, rowCount: out.length };
  }
  return { rows: [{ id: 99 }], rowCount: 1 };
};
const memSend = pgSend({
  async connect() {
    return {
      query: memQuery,
      on() {
        /* noop */
      },
      off() {
        /* noop */
      },
      release() {
        /* noop */
      },
    };
  },
});
const distRunner = stored(memSend, {
  scope: "smoke",
  secret: "smoke-secret-key",
  cache: programCache(),
});
await distRunner.save("spot", v3Plan, { revision: "r1" });
deepStrictEqual(
  await distRunner.exec("spot", {
    loc: { longitude: 2, latitude: 48 },
    vec: [0.5, 0.5],
  }),
  [{ id: 99 }]
);
