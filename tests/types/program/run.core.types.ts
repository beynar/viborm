/**
 * What a caller writes: `run(send, plan, inputs)` with nothing annotated, over
 * the clients their libraries declare.
 */
import type { D1Database } from "@cloudflare/workers-types";
import type { PGlite } from "@electric-sql/pglite";
import { neon, types } from "@neondatabase/serverless";
import {
  type CompiledPlan,
  d1Send,
  type InputSlot,
  mysqlSend,
  neonHttpSend,
  type PlanAnswer,
  type PlanConditionalStatement,
  type PlanLeafAnswer,
  type PlanRepeatedStatement,
  pgSend,
  run,
  runMany,
  sqliteSend,
} from "@src/program/run-entry";
import type Database from "better-sqlite3";
import type { Connection, Pool as MySQLPool } from "mysql2/promise";
import type { Client, Pool, PoolClient } from "pg";

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
    ? true
    : false;

declare const db: {
  readonly d1: D1Database;
  readonly pool: Pool;
  readonly client: Client;
  readonly lent: PoolClient;
  readonly pglite: PGlite;
  readonly sqlite: Database.Database;
  readonly mysqlPool: MySQLPool;
  readonly mysql: Connection;
};
declare const feed: CompiledPlan<
  { ownerId: string; take?: number },
  { id: string; at: Date }[]
>;
declare const all: CompiledPlan<{ take?: number }, { id: string }[]>;
declare const none: CompiledPlan<Record<string, never>, number>;

export const senders = () => [
  d1Send(db.d1),
  d1Send(db.d1.withSession()),
  pgSend(db.pool),
  pgSend(db.client),
  pgSend(db.lent),
  pgSend(db.pglite),
  neonHttpSend(neon("postgresql://"), types),
  sqliteSend(db.sqlite),
  mysqlSend(db.mysqlPool),
  mysqlSend(db.mysql),
];

/** A plan of whatever a store holds takes what its caller says it does. */
export async function aPlanThatIsNotKnown(stored: string) {
  const send = pgSend(db.pool);
  const actor = { userId: "u" };
  const inputs = { ownerId: "a" };
  const plan: CompiledPlan = JSON.parse(stored);
  await run(send, plan);
  await run(send, plan, inputs);
  await run(send, plan, {}, { actor });
  await run(send, plan, inputs, { actor });
  await run(send, JSON.parse(stored));
  await run(send, JSON.parse(stored), inputs);
  await run(send, JSON.parse(stored), {}, { actor });
  // @ts-expect-error inputs that are none
  await run(send, plan, null);
}

export async function answers() {
  const rows = await run(pgSend(db.pool), feed, { ownerId: "a" });
  const exact: Equal<typeof rows, { id: string; at: Date }[]> = true;
  const opt = await run(pgSend(db.pool), all);
  const exactOpt: Equal<typeof opt, { id: string }[]> = true;
  const zero = await run(pgSend(db.pool), none);
  const exactZero: Equal<typeof zero, number> = true;
  // @ts-expect-error `ownerId` is required
  await run(pgSend(db.pool), feed);
  // @ts-expect-error `ownerId` is required
  await run(pgSend(db.pool), feed, { take: 1 });
  // @ts-expect-error `take` is a number
  await run(pgSend(db.pool), feed, { ownerId: "a", take: "1" });
  // @ts-expect-error `skip` is no input of this program
  await run(pgSend(db.pool), feed, { ownerId: "a", skip: 1 });
  return [exact, exactOpt, exactZero];
}

interface Post {
  readonly id: string;
  readonly status: "draft" | "live";
}
interface Actor {
  readonly actor: { readonly userId: string };
}
declare const feedPlan: CompiledPlan<
  { take: number; status?: "draft" | "live" },
  Post[],
  Actor
>;
declare const countPlan: CompiledPlan<Record<never, never>, number, Actor>;
declare const uniquePlan: CompiledPlan<
  { id: string },
  Post | null,
  Record<never, never>
>;

export async function groups(stored: string, plans: (typeof none)[]) {
  const send = pgSend(db.pool);
  const actor = { userId: "u" };
  const three = await runMany(send, [
    [feedPlan, { take: 20, status: "live" }, { actor }],
    [countPlan, {}, { actor }],
    [uniquePlan, { id: "missing" }],
  ]);
  const exact: Equal<typeof three, [Post[], number, Post | null]> = true;
  const [feedRows, total, one] = three;
  const each: Equal<
    [typeof feedRows, typeof total, typeof one],
    [Post[], number, Post | null]
  > = true;
  const empty = await runMany(send, []);
  const exactEmpty: Equal<typeof empty, []> = true;
  const single = await runMany(send, [[none]]);
  const exactSingle: Equal<typeof single, [number]> = true;
  const plan: CompiledPlan = JSON.parse(stored);
  const untyped = await runMany(send, [
    [plan],
    [plan, { ownerId: "a" }],
    [plan, {}, { actor }],
    [all, { take: 1 }],
  ]);
  const exactUntyped: Equal<
    typeof untyped,
    [unknown, unknown, unknown, { id: string }[]]
  > = true;
  const parsed = await runMany(send, [
    [JSON.parse(stored), { ownerId: "a" }],
    [none],
  ]);
  const exactParsed: Equal<typeof parsed, [unknown, number]> = true;
  // As many as there are: a list and no tuple.
  const listed = await runMany(
    send,
    plans.map((counted) => [counted] as const)
  );
  const exactListed: Equal<typeof listed, number[]> = true;
  return [
    exact,
    each,
    exactEmpty,
    exactSingle,
    exactUntyped,
    exactParsed,
    exactListed,
  ];
}

export async function groupsRefused() {
  const send = pgSend(db.pool);
  const server = { actor: { userId: "u" } };
  await runMany(send, [
    [none],
    // @ts-expect-error `id` is a string
    [uniquePlan, { id: 1 }],
  ]);
  await runMany(send, [
    [none],
    // @ts-expect-error `id` is required
    [uniquePlan],
  ]);
  await runMany(send, [
    [none],
    // @ts-expect-error `skip` is no input of this program
    [uniquePlan, { id: "a", skip: 1 }],
  ]);
  await runMany(send, [
    [none],
    // @ts-expect-error `server` is required
    [feedPlan, { take: 1 }],
  ]);
  await runMany(send, [
    [none],
    // @ts-expect-error `actor` is required
    [feedPlan, { take: 1 }, {}],
  ]);
  await runMany(send, [
    // @ts-expect-error an actor is the server's to give, never its caller's
    [countPlan, { actor: server.actor }, server],
  ]);
  await runMany(send, [
    [none],
    // @ts-expect-error `status` is one of its enum
    [feedPlan, { take: 1, status: "gone" }, server],
  ]);
  // @ts-expect-error an entry is a tuple, its plan first
  await runMany(send, [none]);
  await runMany(send, [
    // @ts-expect-error excess key on an optional input object
    [all, { take: 1, skip: 1 }],
  ]);
}

export async function unionPlansAndDynamicHeterogeneousGroups(
  maybe: typeof none | typeof feedPlan,
  bothZero: typeof none | typeof all,
  mixed: readonly (
    | readonly [
        typeof feedPlan,
        { take: number; status?: "draft" | "live" },
        Actor,
      ]
    | readonly [typeof uniquePlan, { id: string }]
    | readonly [typeof all, { take?: number }?]
  )[],
  badMixed: readonly (
    | readonly [typeof feedPlan, { take: number }]
    | readonly [typeof uniquePlan, { id: string }]
  )[]
) {
  const send = pgSend(db.pool);
  const server = { actor: { userId: "u" } };

  // Union of plans with incompatible requirements is refused in both `run` and `runMany`.
  // @ts-expect-error `feedPlan` requires inputs and server
  await run(send, maybe);
  // @ts-expect-error `feedPlan` requires inputs and server
  await runMany(send, [[maybe]]);
  // @ts-expect-error `none` takes neither `take` nor `server`
  await runMany(send, [[maybe, { take: 1 }, server]]);

  // Union of plans that share a valid zero-arg call still works.
  const shared = await run(send, bothZero);
  const exactShared: Equal<typeof shared, number | { id: string }[]> = true;
  const sharedMany = await runMany(send, [[bothZero]]);
  const exactSharedMany: Equal<typeof sharedMany, [number | { id: string }[]]> =
    true;

  // Dynamic array of heterogeneous paired entries is accepted and preserves the union result.
  const out = await runMany(send, mixed);
  const exactOut: Equal<
    typeof out,
    (Post[] | Post | null | { id: string }[])[]
  > = true;

  // Dynamic array with a mismatched entry is refused.
  // @ts-expect-error `feedPlan` entry is missing its required server
  await runMany(send, badMixed);

  return [exactShared, exactSharedMany, exactOut];
}

export async function unionPlansWithDisjointKeysAreRefused(
  disjointInput:
    | CompiledPlan<{ a: string }, number, Record<never, never>>
    | CompiledPlan<{ b: number }, number, Record<never, never>>,
  disjointServer:
    | CompiledPlan<Record<never, never>, number, { a: string }>
    | CompiledPlan<Record<never, never>, number, { b: number }>,
  overlapping:
    | CompiledPlan<{ a: string; b?: number }, number, Record<never, never>>
    | CompiledPlan<{ a: string }, number, Record<never, never>>
) {
  const send = pgSend(db.pool);
  // Neither branch accepts the other's key at runtime.
  // @ts-expect-error both members refuse the other's input key
  await run(send, disjointInput, { a: "Ada", b: 1 });
  // @ts-expect-error both members refuse the other's input key
  await runMany(send, [[disjointInput, { a: "Ada", b: 1 }]]);
  // @ts-expect-error both members refuse the other's server key
  await run(send, disjointServer, {}, { a: "Ada", b: 1 });
  // @ts-expect-error both members refuse the other's server key
  await runMany(send, [[disjointServer, {}, { a: "Ada", b: 1 }]]);

  // Overlapping closed key `a` is valid for both, while `b` is refused by the second branch.
  const ok = await run(send, overlapping, { a: "Ada" });
  const exactOk: Equal<typeof ok, number> = true;
  await runMany(send, [[overlapping, { a: "Ada" }]]);
  // @ts-expect-error second member refuses `b`
  await run(send, overlapping, { a: "Ada", b: 1 });
  // @ts-expect-error second member refuses `b`
  await runMany(send, [[overlapping, { a: "Ada", b: 1 }]]);
  return exactOk;
}

export async function strippedPlanAndSlotTags() {
  const send = pgSend(db.pool);
  const { id, schemaHash, rulesHash, tables, ...body } = feedPlan;
  const rows = await run(send, body, { take: 5 }, { actor: { userId: "u" } });
  const exactRows: Equal<typeof rows, Post[]> = true;
  const [groupRows] = await runMany(send, [
    [body, { take: 5 }, { actor: { userId: "u" } }],
  ]);
  const exactGroup: Equal<typeof groupRows, Post[]> = true;
  const validTag: InputSlot = ["after", "datetime|null?"];
  // @ts-expect-error wire tags use lowercase `datetime`, not `dateTime`
  const invalidTag: InputSlot = ["after", "dateTime"];
  return [
    id,
    schemaHash,
    rulesHash,
    tables,
    exactRows,
    exactGroup,
    validTag,
    invalidTag,
  ];
}

type CountResult = { count: number };

export async function v2ExpressivenessPlansAndRowUnions(
  rowsPlanA: CompiledPlan<
    { rows: { sku: string; qty?: number }[] },
    CountResult,
    Record<never, never>
  >,
  rowsPlanB: CompiledPlan<
    { rows: { sku: string }[] },
    CountResult,
    Record<never, never>
  >,
  rowsUnion:
    | CompiledPlan<
        { rows: { sku: string; qty?: number }[] },
        CountResult,
        Record<never, never>
      >
    | CompiledPlan<
        { rows: { sku: string }[] },
        CountResult,
        Record<never, never>
      >
) {
  const send = pgSend(db.pool);
  const a = await run(send, rowsPlanA, { rows: [{ sku: "A", qty: 2 }] });
  const b = await run(send, rowsPlanB, { rows: [{ sku: "B" }] });
  // Union of plans with compatible `rows` shapes accepts shared row elements.
  // Note: `IntersectStrict` applies at the top-level input keys only (not inside
  // `rows` element shapes), so excess row keys on a union of row-bearing plans
  // are still caught by runtime `admitSlot` validation before dispatch.
  const u = await run(send, rowsUnion, { rows: [{ sku: "U" }] });
  const uExact: Equal<typeof u, CountResult> = true;

  // Smoke check v2 wire types exported from `viborm/program/run`
  const condStmt: PlanConditionalStatement = {
    w: [[0, "true"]],
    u: 1,
    s: ["SELECT 1"],
  };
  const repStmt: PlanRepeatedStatement = {
    r: 0,
    p: ["INSERT INTO t VALUES "],
    t: ["(", { p: 0 }, ")"],
    d: ", ",
    x: [""],
    mp: 100,
    mb: 100_000,
    sc: 1,
  };
  const leaf: PlanLeafAnswer = { as: "count", count: "rowCount" };
  const composite: PlanAnswer = {
    as: "record",
    entries: [
      ["a", leaf],
      ["b", { as: "cases", arms: [[[[0, "true"]], { as: "void" }]] }],
    ],
  };

  return [a, b, uExact, condStmt, repStmt, composite];
}
