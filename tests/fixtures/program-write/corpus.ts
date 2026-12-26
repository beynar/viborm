/**
 * Writes made three ways that must answer alike and leave the same rows: by
 * the client, in a transaction where they are several, by the program, and by
 * its plan where there is no VibORM. Each case starts from the same rows.
 */
import { createClient } from "@client/client";
import type { AnyDriver } from "@drivers/exports";
import { NestedWriteError, NotFoundError } from "@errors";
import { s } from "@schema";
import {
  type CompiledPlan,
  define,
  type InputShape,
  input,
  isProgramError,
  type ProgramInput,
  type ProgramStep,
} from "@src/program";
import { run, type Send } from "@src/program/run-entry";
import { portable } from "@tests/fixtures/program-read/portable.mjs";
import { refusalOf } from "./refusal.mjs";

const PRICE = { precision: 10, scale: 2 };

const account = s
  .model({
    id: s.string().id(),
    ownerId: s.string(),
    email: s.string().unique(),
    balance: s.int(),
    touchedAt: s.dateTime().updatedAt(),
  })
  .map("write_accounts");

const transfer = s
  .model({
    id: s.string().id().ulid(),
    amount: s.int(),
    actorId: s.string(),
    left: s.int().nullable(),
    origin: s.string().uuid().nullable(),
    madeAt: s.dateTime().now(),
  })
  .map("write_transfers");

const policy = s
  .model({
    id: s.int().id(),
    name: s.string(),
    open: s.boolean(),
    words: s.string().array().nullable(),
    hours: s.int().array().nullable(),
  })
  .map("write_policies");

const note = s
  .model({
    id: s.int().id().increment(),
    text: s.string(),
    pinned: s.boolean().default(false),
    parentId: s.int().nullable(),
    parent: s
      .toOne(() => note)
      .fields("parentId")
      .references("id")
      .name("thread")
      .onDelete("setNull"),
    replies: s.toMany(() => note).name("thread"),
    comments: s.toMany(() => comment),
    tags: s.toMany(() => tag).through(() => noteTag),
  })
  .map("write_notes");

const comment = s
  .model({
    id: s.int().id().increment(),
    body: s.string(),
    noteId: s.int(),
    seenAt: s.dateTime().updatedAt(),
    note: s
      .toOne(() => note)
      .fields("noteId")
      .references("id")
      .onDelete("cascade"),
  })
  .map("write_comments");

const tag = s
  .model({
    id: s.int().id(),
    word: s.string().unique(),
    notes: s.toMany(() => note),
  })
  .map("write_tags");
const noteTag = s
  .model({
    noteId: s.int(),
    tagId: s.int(),
    weight: s.int().default(1),
    addedAt: s.dateTime().now(),
    movedAt: s.dateTime().updatedAt(),
    note: s
      .toOne(() => note)
      .fields("noteId")
      .references("id")
      .onDelete("cascade"),
    tag: s
      .toOne(() => tag)
      .fields("tagId")
      .references("id")
      .onDelete("cascade"),
  })
  .id(["noteId", "tagId"])
  .map("write_note_tags");

/** One column for each generated kind, and one that keeps another's value. */
const ticket = s
  .model({
    id: s.string().id().uuidv7(),
    random: s.string().uuid({ generate: true }),
    sorted: s.string().ksuid({ generate: true }),
    short: s.string().nanoid({ length: 12, generate: true }),
    tagged: s.string().ulid({ prefix: "tkt", generate: true }),
    label: s.string(),
    from: s.string().ulid().nullable(),
    openedAt: s.dateTime().now(),
    touchedAt: s.dateTime().updatedAt(),
  })
  .map("write_tickets");

/** Every type one step passes on to the next, in a row of a compound key. */
const fact = s
  .model({
    region: s.string(),
    slug: s.string(),
    code: s.string().unique(),
    word: s.string(),
    whole: s.int(),
    big: s.bigInt(),
    price: s.decimal(PRICE),
    at: s.dateTime(),
    day: s.date(),
    hour: s.time(),
    open: s.boolean(),
    level: s.enum(["low", "high"]).name("write_level"),
    ref: s.string().uuid(),
    maybe: s.string().nullable(),
  })
  .id(["region", "slug"])
  .map("write_facts");

export const programWriteClient = (driver: AnyDriver) =>
  createClient({
    schema: {
      account,
      transfer,
      policy,
      note,
      comment,
      tag,
      noteTag,
      ticket,
      fact,
    },
    driver,
  });
export type ProgramWriteClient = ReturnType<typeof programWriteClient>;

/** The tables, the ones that reference another first. */
const WRITE_TABLES = [
  "write_note_tags",
  "write_tags",
  "write_comments",
  "write_notes",
  "write_policies",
  "write_transfers",
  "write_accounts",
  "write_tickets",
  "write_facts",
];

/** Empties the tables, and starts their generated keys over. */
export const RESETS = {
  postgresql: [
    `TRUNCATE TABLE ${WRITE_TABLES.join(", ")} RESTART IDENTITY CASCADE`,
  ],
  sqlite: [
    ...WRITE_TABLES.map((table) => `DELETE FROM ${table}`),
    "DELETE FROM sqlite_sequence",
  ],
  mysql: [
    ...WRITE_TABLES.map((table) => `DELETE FROM ${table}`),
    "ALTER TABLE write_notes AUTO_INCREMENT = 1",
    "ALTER TABLE write_comments AUTO_INCREMENT = 1",
  ],
};

const ACCOUNTS = [
  { id: "a", ownerId: "ada", email: "a@x", balance: 100 },
  { id: "b", ownerId: "bob", email: "b@x", balance: 5 },
];
const TAGS = [
  { id: 1, word: "red" },
  { id: 2, word: "blue" },
];
const FACT = {
  region: "eu",
  slug: "one",
  code: "c-1",
  word: "Été 'x'",
  whole: -7,
  big: 9_007_199_254_740_993n,
  price: "12345678.90",
  at: new Date("2024-02-29T23:59:59.123Z"),
  day: "2024-02-29",
  hour: "23:59:59.123",
  open: true,
  level: "high" as const,
  ref: "0f8fad5b-d9cb-469f-a165-70867728950e",
  maybe: null,
};

export async function seedWrites(db: ProgramWriteClient): Promise<void> {
  for (const program of seedPrograms(db)) await program();
}
/** The rows every case starts from, as one program of its own. */
export const seedPrograms = (db: ProgramWriteClient) => [
  define(db, {}, (_, step) => {
    step(db.account.createMany({ data: ACCOUNTS }));
    step(db.policy.createMany({ data: [{ id: 1, name: "p", open: true }] }));
    step(db.note.createMany({ data: [{ text: "first" }, { text: "second" }] }));
    step(db.tag.createMany({ data: TAGS }));
    step(db.comment.create({ data: { body: "old", noteId: 2 } }));
    step(db.noteTag.create({ data: { noteId: 2, tagId: 1, weight: 5 } }));
    step(db.fact.create({ data: FACT }));
  }),
];

/** Every row of every table, in one order. */
export const tablesOf = (db: ProgramWriteClient) => [
  define(db, {}, () => db.account.findMany({ orderBy: { id: "asc" } })),
  define(db, {}, () => db.transfer.findMany({ orderBy: { amount: "asc" } })),
  define(db, {}, () => db.policy.findMany({ orderBy: { id: "asc" } })),
  define(db, {}, () => db.note.findMany({ orderBy: { id: "asc" } })),
  define(db, {}, () => db.comment.findMany({ orderBy: { id: "asc" } })),
  define(db, {}, () =>
    db.noteTag.findMany({ orderBy: [{ noteId: "asc" }, { tagId: "asc" }] })
  ),
  define(db, {}, () => db.ticket.findMany({ orderBy: { label: "asc" } })),
  define(db, {}, () => db.fact.findMany({ orderBy: { slug: "asc" } })),
];

/** The unit a case is made in by the client: several operations, or one. */
type Client = Pick<
  ProgramWriteClient,
  | "account"
  | "transfer"
  | "policy"
  | "note"
  | "comment"
  | "tag"
  | "noteTag"
  | "ticket"
  | "fact"
>;

export interface WriteCase {
  readonly name: string;
  readonly inputs: Record<string, unknown>;
  readonly plan: CompiledPlan;
  /** Whether it is refused, and so leaves what was there. */
  readonly refused: boolean;
  direct(tx: Client): Promise<unknown>;
  program(): Promise<unknown>;
}

export interface WriteOutcome {
  value?: unknown;
  error?: unknown;
  state?: unknown;
}

const ULID = /^(tkt-)?[0-9A-HJKMNP-TV-Z]{26}$/i;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[47][0-9a-f]{3}-[0-9a-f-]{17}$/;
const KSUID = /^[0-9A-Za-z]{27}$/;
const NANOID = /^[\w-]{12}$/;
const RECENT = 60_000;

/**
 * `outcome` with what a call generated put aside: each identifier is its kind
 * and its place among them, so the same one named twice still is.
 */
export function comparable(outcome: WriteOutcome): unknown {
  const seen = new Map<string, string>();
  const kinds = Object.entries({ ULID, UUID, KSUID, NANOID });
  const walk = (value: unknown): unknown => {
    if (typeof value === "string" && value !== FACT.ref) {
      const [kind] = kinds.find(([, form]) => form.test(value)) ?? [];
      if (!kind) return value;
      if (!seen.has(value)) seen.set(value, `<${kind} ${seen.size}>`);
      return seen.get(value);
    }
    if (Array.isArray(value)) return value.map(walk);
    if (value === null || typeof value !== "object") return value;
    const { $, v } = value as { $?: string; v?: string };
    if ($ === "date" && Date.now() - Date.parse(v!) < RECENT) return "<now>";
    return Object.fromEntries(
      Object.entries(value).map(([key, member]) => [key, walk(member)])
    );
  };
  return walk(outcome);
}

export async function settleWrite(
  work: () => Promise<unknown>
): Promise<WriteOutcome> {
  try {
    return { value: portable(await work()) };
  } catch (error) {
    if (isProgramError(error)) return { error: refusalOf(error) };
    if (error instanceof NotFoundError) {
      const { model, operation } = error.meta;
      return { error: { code: "NOT_FOUND", model, operation } };
    }
    if (error instanceof NestedWriteError) {
      const { message, meta } = error;
      const { relation } = meta;
      return { error: { code: "ASSERTION_FAILED", message, relation } };
    }
    return { error: String(error) };
  }
}

export const stateOf = async (db: ProgramWriteClient): Promise<unknown[]> => {
  const state: unknown[] = [];
  for (const table of tablesOf(db)) state.push(portable(await table()));
  return state;
};

const crossed = <T>(plan: T): T => JSON.parse(JSON.stringify(plan));

/** A database the cases are made on, and how it is emptied. */
export interface WriteDatabase {
  readonly db: ProgramWriteClient;
  readonly reset: readonly string[];
  /** The raw client's, where the plan is run beside the program. */
  readonly send?: Send;
}

/** What each case answers and leaves: by the client, its program and its plan. */
export async function settleWrites({ db, reset, send }: WriteDatabase) {
  const direct: unknown[] = [];
  const program: unknown[] = [];
  const plan: unknown[] = [];
  const cases = programWrites(db);
  const from = async (work: () => Promise<unknown>) => {
    for (const sql of reset) await db.$executeRawUnsafe(sql);
    await seedWrites(db);
    const outcome = await settleWrite(work);
    return comparable({ ...outcome, state: await stateOf(db) });
  };
  for (const each of cases) {
    const { name, inputs, refused } = each;
    // Where the client holds no transaction, only what it refuses is undone by
    // none: the rows are then the ones it started from.
    const { supportsTransactions } = db.$driver;
    const made = await from(() =>
      supportsTransactions
        ? db.$transaction((tx) => each.direct(tx as unknown as Client))
        : each.direct(db)
    );
    const outcome = made as { state: unknown };
    if (refused && !supportsTransactions)
      outcome.state = (
        (await from(async () => undefined)) as { state: unknown }
      ).state;
    direct.push({ name, ...outcome });
    program.push({ name, ...((await from(each.program)) as object) });
    if (send) {
      const text = crossed(each.plan);
      plan.push({
        name,
        ...((await from(() => run(send, text, inputs))) as object),
      });
    }
  }
  return { cases, direct, program, plan };
}

export const transferProgram = (db: ProgramWriteClient) =>
  define(
    db,
    { from: input.string(), to: input.string(), amount: input.int() },
    ({ from, to, amount }, step) => {
      const debit = step(
        db.account.update({
          where: { id: from, balance: { gte: amount } },
          data: { balance: { decrement: amount } },
        })
      );
      step(
        db.account.update({
          where: { id: to },
          data: { balance: { increment: amount } },
        })
      );
      return step(
        db.transfer.create({
          data: { amount, actorId: debit.ownerId, left: debit.balance },
        })
      );
    }
  );

/** A transfer of 30 a policy allows, which three guards refuse. */
export const spendProgram = (db: ProgramWriteClient) =>
  define(
    db,
    { policy: input.int(), from: input.string(), to: input.string() },
    ({ policy: policyId, from, to }, step) => {
      const debit = { balance: { decrement: 30 } };
      step(db.account.update({ where: { id: from }, data: debit }));
      const { name } = step(
        db.policy.findUniqueOrThrow({ where: { id: policyId } })
      );
      return db.account.update({
        where: { id: to },
        data: { balance: { increment: 30 }, ownerId: name },
      });
    }
  );

/** The cases of `db`: what its database cannot say in one unit is left out. */
export function programWrites(db: ProgramWriteClient): WriteCase[] {
  const cases: WriteCase[] = [];
  const write = <const TShape extends InputShape, TResult>(
    name: string,
    shape: TShape,
    build: (args: ProgramInput<TShape>, step: ProgramStep) => TResult,
    calls: readonly ProgramInput<TShape>[],
    direct: (tx: Client, args: ProgramInput<TShape>) => Promise<unknown>,
    refused = false
  ) => {
    const program = define(db, shape, build as never);
    add(name, program as never, calls as never, direct as never, refused);
  };
  const add = (
    name: string,
    program: { compile(): CompiledPlan } & ((
      inputs: Record<string, unknown>
    ) => Promise<unknown>),
    calls: readonly Record<string, unknown>[],
    direct: (tx: Client, args: Record<string, unknown>) => Promise<unknown>,
    refused = false
  ) => {
    for (const [index, inputs] of calls.entries())
      cases.push({
        name: `${name} #${index}`,
        inputs: { ...inputs },
        plan: program.compile(),
        refused,
        direct: (tx) => direct(tx, inputs),
        program: () => program(inputs),
      });
  };

  // --- the transfer ----------------------------------------------------------
  const transferred = async (
    tx: Client,
    { from, to, amount }: Record<string, unknown>
  ) => {
    const [source, target, sum] = [
      from as string,
      to as string,
      amount as number,
    ];
    const debit = await tx.account.update({
      where: { id: source, balance: { gte: sum } },
      data: { balance: { decrement: sum } },
    });
    await tx.account.update({
      where: { id: target },
      data: { balance: { increment: sum } },
    });
    return tx.transfer.create({
      data: { amount: sum, actorId: debit.ownerId, left: debit.balance },
    });
  };
  const transferAll = transferProgram(db);
  add(
    "transfer, down to nothing",
    transferAll as never,
    [
      { from: "a", to: "b", amount: 30 },
      { from: "a", to: "b", amount: 100 },
    ],
    transferred
  );
  add(
    "transfer, refused by the balance or by the recipient",
    transferAll as never,
    [
      { from: "a", to: "b", amount: 101 },
      { from: "a", to: "nobody", amount: 10 },
    ],
    transferred,
    true
  );

  // --- guards ----------------------------------------------------------------
  const guarded = [
    { policyId: input.int(), id: input.string(), noteId: input.int() },
  ] as const;
  const guardedDirect = async (
    tx: Client,
    { policyId, id, noteId }: { policyId: number; id: string; noteId: number }
  ) => {
    const rule = await tx.policy.findUniqueOrThrow({ where: { id: policyId } });
    await tx.account.update({
      where: { email: id },
      data: { ownerId: rule.name },
    });
    return tx.note.delete({ where: { id: noteId } });
  };
  const guards = define(db, guarded[0], ({ policyId, id, noteId }, step) => {
    const rule = step(db.policy.findUniqueOrThrow({ where: { id: policyId } }));
    step(
      db.account.update({
        where: { email: id },
        data: { ownerId: rule.name },
      })
    );
    return db.note.delete({ where: { id: noteId } });
  });
  add(
    "three guards, all held",
    guards as never,
    [{ policyId: 1, id: "a@x", noteId: 2 }],
    guardedDirect as never
  );
  add(
    "three guards, each in turn",
    guards as never,
    [
      { policyId: 9, id: "a@x", noteId: 2 },
      { policyId: 1, id: "z@x", noteId: 2 },
      { policyId: 1, id: "a@x", noteId: 9 },
    ],
    guardedDirect as never,
    true
  );

  // --- one operation each ----------------------------------------------------
  write(
    "create",
    { text: input.string() },
    ({ text }) => db.note.create({ data: { text } }),
    [{ text: "one" }],
    (tx, { text }) => tx.note.create({ data: { text } })
  );
  write(
    "create, with an answer of its relations",
    { text: input.string(), body: input.string() },
    ({ text, body }) =>
      db.note.create({
        data: { text, comments: { create: [{ body }, { body: "fixed" }] } },
        include: { comments: { orderBy: { id: "asc" } } },
      }),
    [{ text: "one", body: "two" }],
    (tx, { text, body }) =>
      tx.note.create({
        data: { text, comments: { create: [{ body }, { body: "fixed" }] } },
        include: { comments: { orderBy: { id: "asc" } } },
      })
  );
  write(
    "create, under the row it references",
    { text: input.string(), body: input.string() },
    ({ text, body }) =>
      db.comment.create({
        data: { body, note: { create: { text } } },
        include: { note: true },
      }),
    [{ text: "one", body: "two" }],
    (tx, { text, body }) =>
      tx.comment.create({
        data: { body, note: { create: { text } } },
        include: { note: true },
      })
  );
  write(
    "create, connected by a key",
    { id: input.int(), body: input.string() },
    ({ id, body }) =>
      db.comment.create({ data: { body, note: { connect: { id } } } }),
    [{ id: 1, body: "x" }],
    (tx, { id, body }) =>
      tx.comment.create({ data: { body, note: { connect: { id } } } })
  );
  write(
    "createMany",
    { a: input.string(), b: input.string() },
    ({ a, b }) =>
      db.note.createMany({ data: [{ text: a }, { text: b }, { text: "c" }] }),
    [{ a: "x", b: "y" }],
    (tx, { a, b }) =>
      tx.note.createMany({ data: [{ text: a }, { text: b }, { text: "c" }] })
  );
  write(
    "update",
    { id: input.int(), pinned: input.boolean() },
    ({ id, pinned }) =>
      db.note.update({
        where: { id },
        data: { pinned },
        include: { comments: true },
      }),
    [{ id: 2, pinned: true }],
    (tx, { id, pinned }) =>
      tx.note.update({
        where: { id },
        data: { pinned },
        include: { comments: true },
      })
  );
  write(
    "update, of no such row",
    { id: input.int() },
    ({ id }) => db.note.update({ where: { id }, data: { text: "x" } }),
    [{ id: 99 }],
    (tx, { id }) => tx.note.update({ where: { id }, data: { text: "x" } }),
    true
  );
  write(
    "update, of its key",
    { id: input.string(), next: input.string() },
    ({ id, next }) => db.account.update({ where: { id }, data: { id: next } }),
    [{ id: "a", next: "z" }],
    (tx, { id, next }) =>
      tx.account.update({ where: { id }, data: { id: next } })
  );
  write(
    "update, of the key it is named by",
    { email: input.string(), next: input.string() },
    ({ email, next }, step) => {
      const moved = step(
        db.account.update({ where: { email }, data: { email: next } })
      );
      step(db.transfer.create({ data: { amount: 1, actorId: moved.email } }));
      return moved;
    },
    [{ email: "a@x", next: "n@x" }],
    async (tx, { email, next }) => {
      const moved = await tx.account.update({
        where: { email },
        data: { email: next },
      });
      await tx.transfer.create({ data: { amount: 1, actorId: moved.email } });
      return moved;
    }
  );
  write(
    "update, of its related rows",
    { id: input.int(), body: input.string() },
    ({ id, body }) =>
      db.note.update({
        where: { id },
        data: { text: "said", comments: { create: { body } } },
        include: { comments: true },
      }),
    [{ id: 1, body: "x" }],
    (tx, { id, body }) =>
      tx.note.update({
        where: { id },
        data: { text: "said", comments: { create: { body } } },
        include: { comments: true },
      })
  );
  write(
    "update, of the rows it is linked to",
    { id: input.int(), comment: input.int(), tag: input.int() },
    ({ id, comment, tag }) =>
      db.note.update({
        where: { id },
        data: {
          comments: { connect: { id: comment } },
          tags: { connect: { id: tag, $through: { weight: 3 } } },
        },
        include: { comments: true, tags: true },
      }),
    [{ id: 1, comment: 1, tag: 2 }],
    (tx, { id, comment, tag }) =>
      tx.note.update({
        where: { id },
        data: {
          comments: { connect: { id: comment } },
          tags: { connect: { id: tag, $through: { weight: 3 } } },
        },
        include: { comments: true, tags: true },
      })
  );
  write(
    "update, moved under another row",
    { id: input.int(), note: input.int() },
    ({ id, note }) =>
      db.comment.update({
        where: { id },
        data: { note: { connect: { id: note } } },
      }),
    [{ id: 1, note: 1 }],
    (tx, { id, note }) =>
      tx.comment.update({
        where: { id },
        data: { note: { connect: { id: note } } },
      })
  );
  write(
    "update, of one of its rows",
    { id: input.int(), comment: input.int(), body: input.string() },
    ({ id, comment, body }) =>
      db.note.update({
        where: { id },
        data: {
          comments: { update: { where: { id: comment }, data: { body } } },
        },
        include: { comments: true },
      }),
    [{ id: 2, comment: 1, body: "said" }],
    (tx, { id, comment, body }) =>
      tx.note.update({
        where: { id },
        data: {
          comments: { update: { where: { id: comment }, data: { body } } },
        },
        include: { comments: true },
      })
  );
  write(
    "update, without one of its rows",
    { id: input.int(), comment: input.int(), tag: input.int() },
    ({ id, comment, tag }) =>
      db.note.update({
        where: { id },
        data: {
          comments: { delete: { id: comment } },
          tags: { disconnect: { id: tag } },
        },
        include: { comments: true, tags: true },
      }),
    [{ id: 2, comment: 1, tag: 1 }],
    (tx, { id, comment, tag }) =>
      tx.note.update({
        where: { id },
        data: {
          comments: { delete: { id: comment } },
          tags: { disconnect: { id: tag } },
        },
        include: { comments: true, tags: true },
      })
  );
  write(
    "create, linked to rows by the key it generates",
    { text: input.string(), tag: input.int(), word: input.string() },
    ({ text, tag, word }) =>
      db.note.create({
        data: {
          text,
          comments: { createMany: { data: [{ body: "a" }, { body: word }] } },
          tags: { connect: { id: tag }, create: { id: 3, word } },
        },
        include: {
          comments: { orderBy: { id: "asc" } },
          tags: { orderBy: { id: "asc" } },
        },
      }),
    [{ text: "one", tag: 2, word: "green" }],
    (tx, { text, tag, word }) =>
      tx.note.create({
        data: {
          text,
          comments: { createMany: { data: [{ body: "a" }, { body: word }] } },
          tags: { connect: { id: tag }, create: { id: 3, word } },
        },
        include: {
          comments: { orderBy: { id: "asc" } },
          tags: { orderBy: { id: "asc" } },
        },
      })
  );
  write(
    "update, of a row that is not under it",
    { id: input.int(), comment: input.int() },
    ({ id, comment }) =>
      db.note.update({
        where: { id },
        data: { comments: { connect: { id: comment } } },
      }),
    [{ id: 1, comment: 9 }],
    (tx, { id, comment }) =>
      tx.note.update({
        where: { id },
        data: { comments: { connect: { id: comment } } },
      }),
    true
  );
  write(
    "create, answered through a recursion",
    { text: input.string(), under: input.int() },
    ({ text, under }) =>
      db.note.create({
        data: { text, parent: { connect: { id: under } } },
        select: {
          text: true,
          parent: { select: { text: true }, recurse: { depth: 3 } },
        },
      }),
    [{ text: "one", under: 1 }],
    (tx, { text, under }) =>
      tx.note.create({
        data: { text, parent: { connect: { id: under } } },
        select: {
          text: true,
          parent: { select: { text: true }, recurse: { depth: 3 } },
        },
      })
  );
  const thread = {
    replies: { recurse: { depth: 2 }, none: { text: "no" } },
  } as const;
  const BESIDE = {
    comments: { where: { note: thread } },
    tags: { where: { notes: { some: thread } } },
  } as const;
  write(
    "update, passed on and answered beside rows a recursion finds",
    { id: input.int(), text: input.string() },
    ({ id, text }, step) => {
      const seen = step(
        db.note.update({
          where: { id },
          data: { text },
          include: BESIDE,
        })
      );
      step(db.comment.create({ data: { body: seen.text, noteId: 1 } }));
      return seen;
    },
    [{ id: 2, text: "seen" }],
    async (tx, { id, text }) => {
      const seen = await tx.note.update({
        where: { id },
        data: { text },
        include: BESIDE,
      });
      await tx.comment.create({ data: { body: seen.text, noteId: 1 } });
      return seen;
    }
  );
  write(
    "update, that says nothing",
    { id: input.int() },
    ({ id }) => db.note.update({ where: { id }, data: {} }),
    [{ id: 2 }],
    (tx, { id }) => tx.note.update({ where: { id }, data: {} })
  );
  write(
    "update, of its related rows alone",
    { id: input.int(), body: input.string() },
    ({ id, body }) =>
      db.note.update({
        where: { id },
        data: { comments: { create: { body } } },
        include: { comments: true },
      }),
    [{ id: 1, body: "x" }],
    (tx, { id, body }) =>
      tx.note.update({
        where: { id },
        data: { comments: { create: { body } } },
        include: { comments: true },
      })
  );
  write(
    "update, of the unique value that names a compound key",
    { code: input.string(), next: input.string() },
    ({ code, next }, step) => {
      const one = step(
        db.fact.update({ where: { code }, data: { code: next } })
      );
      step(db.transfer.create({ data: { amount: 1, actorId: one.code } }));
      return one;
    },
    [{ code: "c-1", next: "c-9" }],
    async (tx, { code, next }) => {
      const one = await tx.fact.update({
        where: { code },
        data: { code: next },
      });
      await tx.transfer.create({ data: { amount: 1, actorId: one.code } });
      return one;
    }
  );
  write(
    "the first of rows whose keys are stored as bytes",
    { label: input.string() },
    ({ label }, step) => {
      step(db.ticket.create({ data: { label } }));
      const first = step(db.ticket.findFirstOrThrow({ where: { label } }));
      return db.ticket.update({
        where: { id: first.id },
        data: { label: "seen" },
      });
    },
    [{ label: "a" }],
    async (tx, { label }) => {
      await tx.ticket.create({ data: { label } });
      const first = await tx.ticket.findFirstOrThrow({ where: { label } });
      return tx.ticket.update({
        where: { id: first.id },
        data: { label: "seen" },
      });
    }
  );
  write(
    "update, of lists set whole and added to",
    {
      words: input.string().list(),
      hours: input.int().list(),
      more: input.int().list(),
    },
    ({ words, hours, more }, step) => {
      step(db.policy.update({ where: { id: 1 }, data: { words, hours } }));
      return db.policy.update({
        where: { id: 1 },
        data: { hours: { push: more } },
      });
    },
    [
      { words: ["a", 'b,"c"'], hours: [1, 2], more: [3, 4] },
      { words: [], hours: [], more: [5] },
    ],
    async (tx, { words, hours, more }) => {
      await tx.policy.update({ where: { id: 1 }, data: { words, hours } });
      return tx.policy.update({
        where: { id: 1 },
        data: { hours: { push: more } },
      });
    }
  );
  write(
    "updateMany",
    { at: input.int(), by: input.int() },
    ({ at, by }) =>
      db.account.updateMany({
        where: { balance: { gte: at } },
        data: { balance: { multiply: by } },
      }),
    [
      { at: 0, by: 3 },
      { at: 50, by: 2 },
    ],
    (tx, { at, by }) =>
      tx.account.updateMany({
        where: { balance: { gte: at } },
        data: { balance: { multiply: by } },
      })
  );
  write(
    "updateMany, where a filter is left out",
    { least: input.int().optional() },
    ({ least }) =>
      db.account.updateMany({
        where: { balance: { gte: least }, id: { not: "z" } },
        data: { ownerId: "all" },
      }),
    [{}, { least: 50 }],
    (tx, { least }) =>
      tx.account.updateMany({
        where: {
          ...(least !== undefined && { balance: { gte: least } }),
          id: { not: "z" },
        },
        data: { ownerId: "all" },
      })
  );
  write(
    "delete",
    { id: input.int() },
    ({ id }) => db.note.delete({ where: { id }, include: { comments: true } }),
    [{ id: 1 }],
    (tx, { id }) =>
      tx.note.delete({ where: { id }, include: { comments: true } })
  );
  write(
    "deleteMany",
    { texts: input.string().list() },
    ({ texts }) => db.note.deleteMany({ where: { text: { in: texts } } }),
    [{ texts: ["first", "second"] }, { texts: ["second"] }, { texts: [] }],
    (tx, { texts }) => tx.note.deleteMany({ where: { text: { in: texts } } })
  );
  write(
    "nothing answered",
    { id: input.int() },
    ({ id }, step) => {
      step(db.note.deleteMany({ where: { id } }));
    },
    [{ id: 1 }],
    async (tx, { id }) => {
      await tx.note.deleteMany({ where: { id } });
    }
  );

  // --- what one step leaves for the next -------------------------------------
  write(
    "a generated key, passed on",
    { text: input.string() },
    ({ text }, step) => {
      const parent = step(db.note.create({ data: { text } }));
      step(db.comment.create({ data: { body: "1", noteId: parent.id } }));
      step(
        db.comment.createMany({
          data: [{ body: "2", noteId: parent.id }],
        })
      );
      step(
        db.note.update({
          where: { id: parent.id },
          data: { text: { set: "seen" } },
        })
      );
      return parent;
    },
    [{ text: "one" }],
    async (tx, { text }) => {
      const parent = await tx.note.create({ data: { text } });
      await tx.comment.create({ data: { body: "1", noteId: parent.id } });
      await tx.comment.createMany({ data: [{ body: "2", noteId: parent.id }] });
      await tx.note.update({
        where: { id: parent.id },
        data: { text: "seen" },
      });
      return parent;
    }
  );
  write(
    "the first of several, held by its key",
    { least: input.int(), open: input.boolean() },
    ({ least, open }, step) => {
      const first = step(
        db.account.findFirstOrThrow({
          where: { balance: { gte: least } },
          orderBy: { balance: "asc" },
        })
      );
      step(
        db.account.update({
          where: { id: first.id },
          data: { balance: { increment: first.balance } },
        })
      );
      step(db.policy.updateMany({ data: { open } }));
      return first;
    },
    [
      { least: 1, open: false },
      { least: 50, open: true },
    ],
    async (tx, { least, open }) => {
      const first = await tx.account.findFirstOrThrow({
        where: { balance: { gte: least } },
        orderBy: { balance: "asc" },
      });
      await tx.account.update({
        where: { id: first.id },
        data: { balance: { increment: first.balance } },
      });
      await tx.policy.updateMany({ data: { open } });
      return first;
    }
  );
  write(
    "a deleted row, put elsewhere",
    { id: input.string() },
    ({ id }, step) => {
      const gone = step(db.account.delete({ where: { id } }));
      step(
        db.account.create({
          data: {
            id: "new",
            ownerId: gone.ownerId,
            email: gone.email,
            balance: gone.balance,
          },
        })
      );
      return gone;
    },
    [{ id: "a" }],
    async (tx, { id }) => {
      const gone = await tx.account.delete({ where: { id } });
      const { ownerId, email, balance } = gone;
      await tx.account.create({
        data: { id: "new", ownerId, email, balance },
      });
      return gone;
    }
  );
  write(
    "a value of every type, passed on",
    { code: input.string() },
    ({ code }, step) => {
      const one = step(db.fact.findUniqueOrThrow({ where: { code: "c-1" } }));
      return db.fact.create({
        data: {
          region: one.region,
          slug: "two",
          code,
          word: one.word,
          whole: one.whole,
          big: one.big,
          price: one.price,
          at: one.at,
          day: one.day,
          hour: one.hour,
          open: one.open,
          level: one.level,
          ref: one.ref,
          maybe: one.maybe,
        },
      });
    },
    [{ code: "c-2" }],
    async (tx, { code }) => {
      const one = await tx.fact.findUniqueOrThrow({ where: { code: "c-1" } });
      return tx.fact.create({ data: { ...one, slug: "two", code } });
    }
  );
  write(
    "a value of every type, compared",
    { word: input.string() },
    ({ word }, step) => {
      const one = step(
        db.fact.update({ where: { code: "c-1" }, data: { word } })
      );
      return db.fact.findMany({
        where: {
          region: one.region,
          word: one.word,
          whole: { gte: one.whole },
          big: one.big,
          price: { lte: one.price },
          at: one.at,
          day: one.day,
          hour: one.hour,
          open: one.open,
          level: one.level,
          ref: one.ref,
        },
      });
    },
    [{ word: "same" }],
    async (tx, { word }) => {
      await tx.fact.update({ where: { code: "c-1" }, data: { word } });
      return tx.fact.findMany();
    }
  );
  write(
    "a compound key, updated and read back",
    { region: input.string(), slug: input.string(), by: input.decimal() },
    ({ region, slug, by }, step) => {
      const one = step(
        db.fact.update({
          where: { region_slug: { region, slug } },
          data: { price: { decrement: by }, maybe: "said" },
        })
      );
      step(
        db.transfer.create({
          data: { amount: one.whole, actorId: one.slug },
        })
      );
      return one;
    },
    [{ region: "eu", slug: "one", by: "0.90" }],
    async (tx, { region, slug, by }) => {
      const one = await tx.fact.update({
        where: { region_slug: { region, slug } },
        data: { price: { decrement: by }, maybe: "said" },
      });
      await tx.transfer.create({
        data: { amount: one.whole, actorId: one.slug },
      });
      return one;
    }
  );
  write(
    "what the call generates, passed on",
    { label: input.string() },
    ({ label }, step) => {
      const first = step(db.ticket.create({ data: { label } }));
      const sent = step(
        db.transfer.create({
          data: { amount: 1, actorId: "x", origin: first.random },
        })
      );
      step(db.ticket.create({ data: { label: "z", from: sent.id } }));
      return first;
    },
    [{ label: "a" }],
    async (tx, { label }) => {
      const first = await tx.ticket.create({ data: { label } });
      const sent = await tx.transfer.create({
        data: { amount: 1, actorId: "x", origin: first.random },
      });
      await tx.ticket.create({ data: { label: "z", from: sent.id } });
      return first;
    }
  );

  // MySQL says neither which row an INSERT kept nor what a statement wrote.
  if (db.$driver.dialect === "mysql") return cases;
  write(
    "createMany and updateMany, with what they wrote",
    { text: input.string() },
    ({ text }, step) => {
      step(db.note.createMany({ data: [{ text }], select: { id: true } }));
      return db.note.updateMany({
        where: { text },
        data: { pinned: true },
        select: { text: true, pinned: true },
      });
    },
    [{ text: "one" }, { text: "first" }],
    async (tx, { text }) => {
      await tx.note.createMany({ data: [{ text }], select: { id: true } });
      return tx.note.updateMany({
        where: { text },
        data: { pinned: true },
        select: { text: true, pinned: true },
      });
    }
  );
  write(
    "upsert, passed on",
    { id: input.string(), sum: input.int() },
    ({ id, sum }, step) => {
      const kept = step(
        db.account.upsert({
          where: { id },
          create: { id, ownerId: "new", email: "n@x", balance: sum },
          update: { balance: sum },
        })
      );
      step(
        db.transfer.create({
          data: { amount: kept.balance, actorId: kept.ownerId },
        })
      );
      return kept;
    },
    [
      { id: "a", sum: 7 },
      { id: "n", sum: 8 },
    ],
    async (tx, { id, sum }) => {
      const kept = await tx.account.upsert({
        where: { id },
        create: { id, ownerId: "new", email: "n@x", balance: sum },
        update: { balance: sum },
      });
      await tx.transfer.create({
        data: { amount: kept.balance, actorId: kept.ownerId },
      });
      return kept;
    }
  );
  return cases;
}
