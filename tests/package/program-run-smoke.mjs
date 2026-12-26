/**
 * The built runner reads a plan it was not compiled with.
 *
 * The build shortens internal property names, and a plan is JSON another
 * process wrote: every key it carries must keep its name. This plan crosses
 * JSON and uses each group of keys (inputs, binds, choices, fragments, profile,
 * shape, answer); one shortened name and an answer below differs.
 */
import {
  deepStrictEqual,
  match,
  rejects,
  strictEqual,
} from "node:assert/strict";
import { isProgramError, ProgramError, run } from "../../dist/program/run.mjs";

const scalar = (type, more) => ({
  kind: "scalar",
  type,
  nullable: false,
  ...more,
});
const NOTHING_GIVEN = / none big null some backwards LIMIT 2$/;
const crossed = (plan) => JSON.parse(JSON.stringify(plan));

const plan = crossed({
  v: 1,
  dialect: "sqlite",
  target: "d1",
  profile: {
    arrayDocs: true,
    dec: "coefficient",
    jsonAsText: true,
    stringBool: true,
  },
  inputs: [
    {
      name: "owner",
      kind: "string",
      id: { domain: { format: "uuid" }, representation: "text" },
    },
    { name: "take", kind: "int" },
    { name: "price", kind: "decimal", decimal: { precision: 6, scale: 2 } },
    { name: "after", kind: "datetime" },
    {
      name: "tags",
      kind: "enum",
      enumValues: ["A", "B"],
      list: true,
      optional: true,
    },
    { name: "big", kind: "bigint", nullable: true },
    { name: "skip", kind: "int", nonNegative: true, optional: true },
    { name: "by", kind: "order", optional: true },
  ],
  binds: [
    { k: "in", i: 0 },
    { k: "in", i: 1, abs: true },
    { k: "in", i: 2 },
    { k: "in", i: 3, spec: { type: "datetime", dateTime: "epochMillis" } },
    { k: "in", i: 4 },
    { k: "in", i: 5, spec: { type: "bigint", castBigInt: true } },
    { k: "in", i: 6 },
    { k: "const", v: { $t: "bigint", v: "9007199254740993" } },
    { k: "in", i: 1, spec: { type: "int", member: true } },
  ],
  choices: [
    { k: "sign", i: 1 },
    { k: "empty", i: 4 },
    { k: "null", i: 5 },
    { k: "any", of: [4, 6] },
    { k: "order", i: 7 },
    { k: "tuple", of: [0, 4] },
  ],
  statements: [
    {
      parts: [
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
    },
  ],
  answer: {
    step: 0,
    as: "many",
    reversed: 0,
    shape: {
      kind: "object",
      fields: {
        id: scalar("int"),
        price: scalar("decimal", { decimal: { precision: 6, scale: 2 } }),
        doc: scalar("json"),
        on: scalar("boolean"),
        kind: scalar("enum", { enumValues: ["A", "B"] }),
        posts: {
          kind: "collection",
          reversed: true,
          row: {
            kind: "object",
            fields: {
              id: scalar("int"),
              title: scalar("string", { nullable: true }),
            },
          },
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
  dialect: "postgresql",
  target: "pg",
  profile: { dec: "text", decList: "text", arrayText: true },
  inputs: [{ name: "ids", kind: "int", list: true }],
  binds: [{ k: "in", i: 0, pgArray: true }],
  choices: [{ k: "empty", i: 0 }],
  statements: [{ parts: [{ c: 0, b: { nonEmpty: ["ids=", { p: 0 }] } }] }],
  answer: {
    step: 0,
    as: "field",
    field: "sum",
    required: { model: "order", operation: "aggregate" },
    shape: {
      kind: "object",
      fields: { sum: scalar("bigint", { splitSum: "integer", widened: true }) },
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
