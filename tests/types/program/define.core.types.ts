/**
 * What a caller writes: `define(db, params, build)` with nothing annotated,
 * and the exact inputs and answer the program then has.
 */
import { createClient } from "@client/client";
import type { AnyDriver } from "@drivers/exports";
import { accepts, args, bound, extension } from "@extensions";
import { s } from "@schema";
import type { Decimal, InputJsonValue } from "@src/index";
import { permissions } from "@src/permissions";
import {
  type CompiledPlan,
  checkPrograms,
  define,
  type InputObject,
  type InputShape,
  type InputSpec,
  type InputString,
  type PlanFingerprint,
  type Program,
  type ProgramContext,
  type ProgramParams,
  type ProgramStep,
  type ProgramValues,
  type ServerShape,
  type ServerSpec,
  type ServerString,
} from "@src/program";
import { pgSend, run } from "@src/program/run-entry";
import type { StepTag } from "@src/program/step";
import { softDelete } from "@src/soft-delete";
import { v } from "@validation/primitives/v";
import type { Pool } from "pg";

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
    ? true
    : false;

const user = s.model({
  id: s.string().id().ulid(),
  name: s.string(),
  nick: s.string().nullable(),
  age: s.int(),
  price: s.decimal({ precision: 10, scale: 2 }),
  at: s.dateTime(),
  meta: s.json().nullable(),
  tags: s.string().array(),
  body: s.blob(),
  role: s.enum(["admin", "editor"]),
  posts: s.toMany(() => post),
});
const post = s.model({
  id: s.int().id(),
  title: s.string(),
  authorId: s.string().ulid(),
  author: s
    .toOne(() => user)
    .fields("authorId")
    .references("id"),
});

declare const driver: AnyDriver;
declare const pool: Pool;
const db = createClient({ driver, schema: { user, post } });

const feed = define(
  db,
  {
    input: {
      ownerId: "string",
      roles: { type: "enum", values: ["admin", "editor"], list: true },
      nick: "string | null?",
      since: "dateTime?",
      by: "order",
      take: "int?",
    },
  },
  ({ db, input }) =>
    db.post.findMany({
      where: {
        authorId: input.ownerId,
        author: {
          nick: input.nick,
          role: { in: input.roles },
          at: { gte: input.since },
        },
      },
      select: { id: true, author: { select: { name: true, price: true } } },
      orderBy: { title: input.by },
      take: input.take,
    })
);

interface FeedInput {
  ownerId: string;
  roles: ("admin" | "editor")[];
  by: "asc" | "desc";
  nick?: string | null | undefined;
  since?: Date | string | undefined;
  take?: number | undefined;
}
type Nothing = Record<never, never>;
type FeedRow = { id: number; author: { name: string; price: Decimal } };

export async function answersWhatTheOperationAnswers() {
  const takes: Equal<Parameters<typeof feed>, [inputs: FeedInput]> = true;
  const rows = await feed({ ownerId: "a", roles: ["admin"], by: "asc" });
  const exact: Equal<typeof rows, FeedRow[]> = true;

  const plan = feed.plan;
  const typed: Equal<
    typeof plan,
    CompiledPlan<FeedInput, FeedRow[], Nothing>
  > = true;
  const away = await run(pgSend(pool), plan, {
    ownerId: "a",
    roles: [],
    by: "desc",
    take: -3,
  });
  const same: Equal<typeof away, FeedRow[]> = true;
  return [takes, exact, typed, same];
}

export async function everyVerbKeepsItsAnswer() {
  const one = define(db, { input: { id: "string" } }, ({ db, input }) =>
    db.user.findUnique({ where: { id: input.id }, select: { nick: true } })
  );
  const found = await one({ id: "a" });
  const nullable: Equal<typeof found, { nick: string | null } | null> = true;

  const sure = define(db, { input: { id: "string" } }, ({ db, input }) =>
    db.user.findUniqueOrThrow({
      where: { id: input.id },
      select: { nick: true },
    })
  );
  const there = await sure({ id: "a" });
  const present: Equal<typeof there, { nick: string | null }> = true;

  const counted = await define(db, ({ db }) => db.user.count())();
  const number: Equal<typeof counted, number> = true;

  const known = await define(
    db,
    { input: { name: "string" } },
    ({ db, input }) => db.user.exist({ where: input })
  )({ name: "a" });
  const flag: Equal<typeof known, boolean> = true;
  return [nullable, present, number, flag];
}

const every = define(
  db,
  {
    input: {
      string: "string",
      int: "int",
      number: "number",
      boolean: "boolean",
      bigint: "bigint",
      decimal: "decimal",
      dateTime: "dateTime",
      date: "date",
      time: "time",
      blob: "blob",
      json: "json",
      enum: { type: "enum", values: ["a", "b"] },
      order: "order",
      ints: "int[]",
      maybe: "int[] | null?",
    },
  },
  ({ db }) => db.user.count()
);
type Every = Parameters<typeof every>[0];

export const kinds: Equal<
  Every,
  {
    string: string;
    int: number;
    number: number;
    boolean: boolean;
    bigint: bigint;
    decimal: Decimal | string;
    dateTime: Date | string;
    date: Date | string;
    time: Date | string;
    blob: Uint8Array;
    json: InputJsonValue;
    enum: "a" | "b";
    order: "asc" | "desc";
    ints: number[];
    maybe?: number[] | null | undefined;
  }
> = true;

export const refused = () => [
  // @ts-expect-error a required input is missing
  feed({ roles: [], by: "asc" }),
  // @ts-expect-error an input of another type
  feed({ ownerId: 1, roles: [], by: "asc" }),
  // @ts-expect-error an enum value the input does not declare
  feed({ ownerId: "a", roles: ["owner"], by: "asc" }),
  // @ts-expect-error a null where the input is not nullable
  feed({ ownerId: "a", roles: [], by: "asc", take: null }),
  // @ts-expect-error an input it does not declare
  feed({ ownerId: "a", roles: [], by: "asc", skip: 1 }),
  // @ts-expect-error no input at all
  feed(),
  define(db, { input: { x: "string" } }, ({ db, input }) =>
    // @ts-expect-error a text where the column holds a number
    db.user.findMany({ where: { age: input.x } })
  ),
  define(db, { input: { x: "string" } }, ({ db, input }) =>
    // @ts-expect-error an input it does not declare
    db.user.findMany({ where: { name: input.y } })
  ),
  // @ts-expect-error an answer that is no operation
  define(db, () => Promise.resolve([])),
  // @ts-expect-error an answer that is no operation
  define(db, () => ({ a: 1 })),
  define(db, ({ step }) => {
    // @ts-expect-error a step that is no operation
    step(Promise.resolve([]));
  }),
  define(db, ({ db, step }) => {
    const found = step(db.user.findUnique({ where: { id: "a" } }));
    // @ts-expect-error a row that may not be there
    step(db.post.deleteMany({ where: { authorId: found.id } }));
  }),
  define(db, ({ db, step }) => {
    const made = step(db.user.findFirstOrThrow({ select: { id: true } }));
    // @ts-expect-error a field that is not selected
    step(db.post.deleteMany({ where: { title: made.name } }));
  }),
  define(db, ({ db, step }) => {
    const made = step(db.user.findFirstOrThrow());
    // @ts-expect-error a text where the column holds a number
    step(db.user.updateMany({ data: { age: made.name } }));
  }),
  define(db, ({ db, step }) => {
    const several = step(db.user.findMany());
    // @ts-expect-error rows, none of which it names
    step(db.post.deleteMany({ where: { authorId: several.id } }));
  }),
  define(db, ({ db, step }) => {
    const many = step(db.user.count());
    // @ts-expect-error a number, which is no row
    step(db.user.updateMany({ data: { age: many } }));
    const known = step(db.user.exist());
    const nothing: Equal<keyof typeof known, keyof StepTag<boolean>> = true;
    // @ts-expect-error a boolean, which is no row
    step(db.user.updateMany({ data: { name: nothing ? known : known } }));
  }),
  define(db, ({ db, step }) => {
    const made = step(db.user.findFirstOrThrow({ include: { posts: true } }));
    // @ts-expect-error a relation
    made.posts;
    // @ts-expect-error a list
    made.tags;
    // @ts-expect-error a json
    made.meta;
    // @ts-expect-error bytes
    made.body;
    const written = step(
      db.post.findFirstOrThrow({ include: { author: true } })
    );
    // @ts-expect-error a related row
    written.author;
  }),
];

/** Every scalar whose value a step can pass on, with its own type. */
export const passedOn = define(db, ({ db, step }) => {
  const row = step(db.user.findFirstOrThrow({ include: { posts: true } }));
  const names: Equal<
    keyof Omit<typeof row, keyof StepTag<unknown>>,
    "id" | "name" | "nick" | "age" | "price" | "at" | "role"
  > = true;
  const nick: Equal<typeof row.nick, string | null> = true;
  const price: Equal<typeof row.price, Decimal> = true;
  const at: Equal<typeof row.at, Date> = true;
  const role: Equal<typeof row.role, "admin" | "editor"> = true;
  step(
    db.user.updateMany({
      where: { id: row.id, name: names && nick ? row.name : row.name },
      data: { nick: row.nick, price: row.price, at: row.at, role: row.role },
    })
  );
  return db.user.count({ where: { age: price && at && role ? row.age : 0 } });
});

const account = s.model({
  id: s.string().id().ulid(),
  ownerId: s.string(),
  balance: s.int(),
});
const transfers = s.model({
  id: s.string().id().ulid(),
  amount: s.int(),
  actorId: s.string(),
  madeAt: s.dateTime().now(),
});
const bank = createClient({
  driver,
  schema: { account, transfer: transfers },
});

export const transfer = define(
  bank,
  { input: { from: "string", to: "string", amount: "int" } },
  ({ input, step }) => {
    const debit = step(
      bank.account.update({
        where: { id: input.from, balance: { gte: input.amount } },
        data: { balance: { decrement: input.amount } },
      })
    );
    const owner: Equal<typeof debit.ownerId, string> = true;
    const left: Equal<typeof debit.balance, number> = true;
    step(
      bank.account.update({
        where: { id: owner && left ? input.to : input.to },
        data: { balance: { increment: input.amount } },
      })
    );
    return step(
      bank.transfer.create({
        data: { amount: input.amount, actorId: debit.ownerId },
      })
    );
  }
);
interface TransferInput {
  from: string;
  to: string;
  amount: number;
}
type Transfer = { id: string; amount: number; actorId: string; madeAt: Date };

export function aProgramAnswersWithWhatItReturns() {
  const takes: Equal<
    Parameters<typeof transfer>,
    [inputs: TransferInput]
  > = true;
  const answers: Equal<Awaited<ReturnType<typeof transfer>>, Transfer> = true;
  const plan = transfer.plan;
  const typed: Equal<
    typeof plan,
    CompiledPlan<TransferInput, Transfer, Nothing>
  > = true;

  type Account = { id: string; ownerId: string; balance: number };
  const earlier = define(
    bank,
    { input: { id: "string" } },
    ({ input, step }) => {
      const gone = step(bank.account.delete({ where: { id: input.id } }));
      step(bank.transfer.deleteMany({ where: { actorId: gone.ownerId } }));
      return gone;
    }
  );
  const first: Equal<Awaited<ReturnType<typeof earlier>>, Account> = true;

  const trailing = define(
    bank,
    { input: { id: "string" } },
    ({ input, step }) => {
      const gone = step(bank.account.delete({ where: { id: input.id } }));
      return bank.transfer.findMany({ where: { actorId: gone.ownerId } });
    }
  );
  const last: Equal<Awaited<ReturnType<typeof trailing>>, Transfer[]> = true;

  const nothing = define(
    bank,
    { input: { id: "string" } },
    ({ input, step }) => {
      step(bank.account.delete({ where: { id: input.id } }));
    }
  );
  const silent: Equal<Awaited<ReturnType<typeof nothing>>, void> = true;

  const maybe = define(bank, { input: { id: "string" } }, ({ input, step }) =>
    step(bank.account.findUnique({ where: { id: input.id } }))
  );
  const nullable: Equal<
    Awaited<ReturnType<typeof maybe>>,
    Account | null
  > = true;

  const counted = define(bank, ({ step }) =>
    step(bank.account.updateMany({ data: { balance: 0 } }))
  );
  const count: Equal<
    Awaited<ReturnType<typeof counted>>,
    { count: number }
  > = true;
  return [takes, answers, typed, first, last, silent, nullable, count];
}

const project = s.model({
  id: s.string().id(),
  ownerId: s.string(),
  name: s.string(),
  deletedAt: s.dateTime().nullable(),
});
const plain = createClient({ driver, schema: { project } });
const governed = plain.$extends(
  permissions({
    actor: v.object({
      userId: v.string(),
      role: v.enum(["admin", "member"]),
      orgId: v.optional(v.string()),
    }),
    models: {
      project: {
        actions: { read: [], edit: ["read"] },
        operations: { update: "edit" },
        read: {},
        edit: { ownerId: { actor: "userId" } },
      },
    },
  })
);
const soft = plain.$extends(
  softDelete({ models: { project: { deletedAt: "deletedAt" } }, actorId: "a" })
);

/** What `$as` binds is what each call is given. */
type Bound = Parameters<typeof governed.$as>;
interface Governed {
  readonly actor: Bound[0];
  readonly scopes?: readonly ("project.read" | "project.edit")[];
}

export async function aGovernedProgramTakesItsActorFromTheServer() {
  const renamed = define(
    governed,
    { input: { id: "string", name: "string" } },
    ({ input }) =>
      governed.project.update({
        where: { id: input.id },
        data: { name: input.name },
      })
  );
  type Inputs = { id: string; name: string };
  const takes: Equal<
    Parameters<typeof renamed>,
    [inputs: Inputs, server: Governed]
  > = true;
  const role: Equal<Bound[0]["role"], "admin" | "member"> = true;

  const inputs = { id: "p", name: "n" };
  const actor = { userId: "u", role: "admin" } as const;
  const row = await renamed(inputs, { actor, scopes: ["project.edit"] });
  const away = await run(pgSend(pool), renamed.plan, inputs, { actor });
  const same: Equal<typeof row, typeof away> = true;
  const name: Equal<typeof row.name, string> = true;

  // @ts-expect-error -- its actor is the server's to give
  await renamed(inputs);
  // @ts-expect-error -- and as much where there is no VibORM
  await run(pgSend(pool), renamed.plan, inputs);
  // @ts-expect-error -- an actor is no input
  await renamed({ ...inputs, actor }, { actor });
  // @ts-expect-error -- an actor's role is one of its own
  await renamed(inputs, { actor: { userId: "u", role: "root" } });
  // @ts-expect-error -- a scope names an action of a model
  await renamed(inputs, { actor, scopes: ["project.erase"] });
  await run(pgSend(pool), renamed.plan, inputs, {
    actor,
    // @ts-expect-error -- there too
    scopes: ["project.erase"],
  });
  return [takes, role, same, name];
}

export async function whatAnExtensionBindsIsTheServers() {
  const mine = plain.$extends(
    extension(
      "mine",
      args({
        who: bound(v.object({ id: v.string() })).required(),
        tag: bound(v.string()),
        team: bound(v.string()).required(["project"]).volatile(),
        note: accepts(v.string()).required(),
      })
    )
  );
  const listed = define(mine, () => mine.project.count());
  interface Server {
    // `v.object` asks for no member unless it is told to.
    readonly who: { id?: string | undefined };
    readonly tag?: string | undefined;
    readonly team?: string | undefined;
  }
  type Given = NonNullable<Parameters<typeof listed>[1]>;
  const takes: Equal<Given, Server> = true;
  const plan = listed.plan;
  await listed({}, { who: { id: "a" } });
  await listed({}, { who: { id: "a" }, tag: "x", team: "t" });
  await run(pgSend(pool), plan, {}, { who: { id: "a" } });
  // @ts-expect-error -- its server gives who asks
  await listed({});
  // @ts-expect-error -- there too
  await run(pgSend(pool), plan, {});
  // @ts-expect-error -- and leaves nothing required out
  await listed({}, { tag: "x" });
  // @ts-expect-error -- each as its schema takes it
  await listed({}, { who: { id: 1 } });
  // @ts-expect-error -- the optional ones as well
  await listed({}, { who: { id: "a" }, tag: 1 });
  // @ts-expect-error -- an argument each call states is none of them
  await listed({}, { who: { id: "a" }, note: "n" });

  // Beside a program's own, and optional where all is.
  const lone = plain.$extends(
    extension("lone", args({ tag: bound(v.string()) }))
  );
  const counted = define(lone, () => lone.project.count());
  await counted();
  await counted({}, { tag: "x" });
  const both = define(lone, { server: { ownerId: "string" } }, ({ server }) =>
    lone.project.count({ where: server })
  );
  await both({}, { ownerId: "o" });
  await both({}, { ownerId: "o", tag: "x" });
  return [takes];
}

export async function aBoundInputIsTheServers() {
  const owned = define(
    plain,
    {
      input: { name: "string" },
      server: { ownerId: "string", ids: "string[]?", seen: "dateTime | null" },
    },
    ({ input, server }) =>
      plain.project.findMany({
        where: {
          name: input.name,
          ownerId: server.ownerId,
          id: { in: server.ids },
          deletedAt: server.seen,
        },
        select: { id: true },
      })
  );
  interface Server {
    ownerId: string;
    seen: Date | string | null;
    ids?: string[] | undefined;
  }
  const takes: Equal<
    Parameters<typeof owned>,
    [inputs: { name: string }, server: Server]
  > = true;
  const plan = owned.plan;
  const typed: Equal<
    typeof plan,
    CompiledPlan<{ name: string }, { id: string }[], Server>
  > = true;
  const server = { ownerId: "o", seen: null };
  await owned({ name: "n" }, server);
  await run(pgSend(pool), plan, { name: "n" }, server);
  // @ts-expect-error -- what the server gives is no input
  await owned({ name: "n", ownerId: "o" }, server);
  // @ts-expect-error -- nor is it one where there is no VibORM
  await run(pgSend(pool), plan, { name: "n", ownerId: "o" }, server);
  // @ts-expect-error -- and its server gives it
  await owned({ name: "n" });
  // @ts-expect-error -- there too
  await run(pgSend(pool), plan, { name: "n" });

  // Both, where the client has an actor and the program a bound input.
  const both = define(
    governed,
    { server: { ownerId: "string" } },
    ({ server }) => governed.project.findMany({ where: server })
  );
  type Both = NonNullable<Parameters<typeof both>[1]>;
  const keys: Equal<keyof Both, "actor" | "scopes" | "ownerId"> = true;
  const none: Equal<Parameters<typeof both>[0], Record<string, never>> = true;

  // Where nothing of it is required, a call says nothing of it.
  const lone = define(plain, { server: { ownerId: "string?" } }, ({ server }) =>
    plain.project.count({ where: server })
  );
  await lone();
  await lone({}, { ownerId: "o" });
  return [takes, typed, keys, none];
}

export async function aSoftDeletedModelKeepsItsOwnVerbs() {
  const kept = define(soft, { input: { id: "string" } }, ({ input }) =>
    soft.project.findMany({ where: { id: input.id }, deleted: "with" })
  );
  const takes: Equal<Parameters<typeof kept>, [inputs: { id: string }]> = true;
  const rows = await kept({ id: "p" });
  const listed: Equal<(typeof rows)[number]["name"], string> = true;

  const back = define(soft, { input: { id: "string" } }, ({ input }) =>
    soft.project.restore({ where: input })
  );
  const row = await back({ id: "p" });
  const restored: Equal<typeof row.id, string> = true;

  const gone = define(soft, { input: { id: "string" } }, ({ input }) =>
    soft.project.purgeMany({ where: input })
  );
  const purged = await gone({ id: "p" });
  const counted: Equal<typeof purged, { count: number }> = true;

  define(soft, () =>
    // @ts-expect-error -- a delete hides rows `with` the others, or `only`
    soft.project.findMany({ deleted: "all" })
  );
  return [takes, listed, restored, counted];
}

const count = () => db.user.count();
type InputsOf<TProgram extends (...given: never) => unknown> = NonNullable<
  Parameters<TProgram>[0]
>;
type ServerOf<TProgram extends (...given: never) => unknown> = NonNullable<
  Parameters<TProgram>[1]
>;

/** Each modifier of a text, alone and beside the others. */
export function aTextSaysItsModifiers() {
  const texts = define(
    db,
    {
      input: {
        maybe: "string?",
        list: "string[]",
        lists: "string[]?",
        nullable: "string | null",
        either: "string | null?",
        listed: "string[] | null",
        all: "string[] | null?",
        at: "dateTime?",
        by: "order",
        last: "order?",
        status: { type: "enum", values: ["draft", "live"] },
      },
      server: {
        org: "string",
        orgs: "string[]",
        team: "string | null",
        seat: "string | null?",
        rows: "int[] | null?",
        who: "string?",
      },
    },
    count
  );
  const inputs: Equal<
    InputsOf<typeof texts>,
    {
      list: string[];
      nullable: string | null;
      listed: string[] | null;
      by: "asc" | "desc";
      status: "draft" | "live";
      maybe?: string | undefined;
      lists?: string[] | undefined;
      either?: string | null | undefined;
      all?: string[] | null | undefined;
      at?: Date | string | undefined;
      last?: "asc" | "desc" | undefined;
    }
  > = true;
  const server: Equal<
    ServerOf<typeof texts>,
    {
      org: string;
      orgs: string[];
      team: string | null;
      seat?: string | null | undefined;
      rows?: number[] | null | undefined;
      who?: string | undefined;
    }
  > = true;
  return [inputs, server];
}

/** An object says the same, by the literal `true` alone. */
export function anObjectSaysTheSame() {
  const objects = define(
    db,
    {
      input: {
        id: { type: "string" },
        off: { type: "string", optional: false, nullable: false, list: false },
        status: {
          type: "enum",
          values: ["draft", "live"],
          optional: true,
          list: true,
        },
        by: { type: "order", optional: true },
        price: { type: "decimal", nullable: true },
      },
      server: {
        org: { type: "enum", values: ["a", "b"], nullable: true },
        at: { type: "dateTime", optional: true },
      },
    },
    count
  );
  const inputs: Equal<
    InputsOf<typeof objects>,
    {
      id: string;
      off: string;
      price: Decimal | string | null;
      status?: ("draft" | "live")[] | undefined;
      by?: "asc" | "desc" | undefined;
    }
  > = true;
  const server: Equal<
    ServerOf<typeof objects>,
    { org: "a" | "b" | null; at?: Date | string | undefined }
  > = true;

  const declared = {
    ids: "int[]",
    status: { type: "enum", values: ["draft", "live"] },
    name: { type: "string", optional: true },
  } as const;
  const shared = define(db, { input: declared }, count);
  const kept: Equal<
    InputsOf<typeof shared>,
    { ids: number[]; status: "draft" | "live"; name?: string | undefined }
  > = true;
  return [inputs, server, kept];
}

/** A default leaves nothing out of a program, and may be left out of a call. */
export async function aDefaultIsLeftOutOfACall() {
  const listed = define(
    plain,
    {
      input: {
        search: "string",
        tenant: { type: "string", default: "public" },
        ids: { type: "string", list: true, default: ["a"] },
        seen: { type: "dateTime", nullable: true, default: null },
        by: { type: "order", default: "desc" },
        take: { type: "int", default: 20 },
        skip: { type: "int", optional: true },
        unsaid: { type: "string", default: undefined },
        said: { type: "string" },
      },
      server: {
        org: { type: "enum", values: ["a", "b"], default: "a" },
        seat: "string?",
      },
    },
    ({ db, input, server }) => {
      const places: Equal<
        typeof input,
        Readonly<{
          search: string;
          tenant: string;
          ids: string[];
          seen: Date | string | null;
          by: "asc" | "desc";
          take: number;
          unsaid: string;
          said: string;
          skip?: number | undefined;
        }>
      > = true;
      const given: Equal<
        typeof server,
        Readonly<{ org: "a" | "b"; seat?: string | undefined }>
      > = true;
      return db.project.findMany({
        where: {
          name: places && given ? input.tenant : input.search,
          id: { in: input.ids },
          deletedAt: input.seen,
        },
        orderBy: { id: input.by },
        take: input.take,
        select: { id: true },
      });
    }
  );
  interface Call {
    search: string;
    unsaid: string;
    said: string;
    tenant?: string | undefined;
    ids?: string[] | undefined;
    seen?: Date | string | null | undefined;
    by?: "asc" | "desc" | undefined;
    take?: number | undefined;
    skip?: number | undefined;
  }
  interface Server {
    org?: "a" | "b" | undefined;
    seat?: string | undefined;
  }
  const takes: Equal<
    Parameters<typeof listed>,
    [inputs: Call, server?: Server]
  > = true;
  const { plan } = listed;
  const typed: Equal<
    typeof plan,
    CompiledPlan<Call, { id: string }[], Server>
  > = true;
  const least = { search: "s", said: "s", unsaid: "s" };
  await listed(least);
  await run(pgSend(pool), plan, { ...least, take: 1 }, { org: "b" });
  // @ts-expect-error -- what has no default is still each call's to give
  await listed({ search: "s", said: "s" });
  // @ts-expect-error -- a default is of its input's type, and so is a value
  await listed({ ...least, take: "20" });

  const fixed = listed.with({});
  const calls: Equal<Parameters<typeof fixed>, [inputs: Call]> = true;

  // Where nothing else is taken, a call says nothing.
  const lone = define(
    db,
    { input: { name: { type: "string", default: "public" } } },
    ({ db, input }) => db.user.count({ where: { name: input.name } })
  );
  const alone: Equal<
    Parameters<typeof lone>,
    [inputs?: { name?: string | undefined }]
  > = true;
  await lone();
  await lone({});
  await lone({ name: "acme" });
  await run(pgSend(pool), lone.plan);
  await run(pgSend(pool), lone.plan, {});
  // @ts-expect-error -- and nothing it does not declare
  await lone({ nme: "acme" });

  // The values a table of its own names, kept as they are typed.
  const roles = ["admin", "editor"] as const;
  define(
    db,
    {
      input: {
        roles: { type: "enum", values: roles, list: true, default: roles },
        ids: { type: "string", list: true, default: ["a"] as const },
        price: { type: "decimal", default: "1.5" },
        big: { type: "bigint", default: 1n },
        on: { type: "boolean", default: false },
        body: { type: "blob", default: new Uint8Array(1) },
        meta: { type: "json", default: { a: [1, null] } },
        at: { type: "dateTime", default: new Date(0) },
        born: { type: "date", default: "2020-01-01" },
        wakes: { type: "time", default: "07:30:00" },
        score: { type: "number", default: 1.5 },
      },
    },
    count
  );
  return [takes, typed, calls, alone];
}

/** A default of another type than its input's. */
export const refusedDefaults = () => [
  // @ts-expect-error a text for an int
  define(db, { input: { x: { type: "int", default: "nope" } } }, count),
  // @ts-expect-error a number for a text
  define(db, { input: { x: { type: "string", default: 123 } } }, count),
  // @ts-expect-error there too, of the server
  define(db, { server: { x: { type: "string", default: 123 } } }, count),
  // @ts-expect-error a number for a bigint
  define(db, { input: { x: { type: "bigint", default: 1 } } }, count),
  // @ts-expect-error a text for a boolean
  define(db, { input: { x: { type: "boolean", default: "true" } } }, count),
  // @ts-expect-error a number for an instant
  define(db, { input: { x: { type: "dateTime", default: 1 } } }, count),
  // @ts-expect-error a text for bytes
  define(db, { input: { x: { type: "blob", default: "a" } } }, count),
  // @ts-expect-error a function for a document
  define(db, { input: { x: { type: "json", default: () => 1 } } }, count),
  // @ts-expect-error a member of another type
  define(db, { input: { x: { type: "int", default: [1, "b"] } } }, count),
  define(
    db,
    // @ts-expect-error a number for an enum's value
    { input: { x: { type: "enum", values: ["a"], default: 1 } } },
    count
  ),
  // @ts-expect-error no direction
  define(db, { input: { x: { type: "order", default: "up" } } }, count),
  // @ts-expect-error a direction that is null
  define(db, { input: { x: { type: "order", default: null } } }, count),
  // @ts-expect-error a direction the server gives
  define(db, { server: { x: { type: "order", default: "asc" } } }, count),
];

/** A shape made from data: any name, of any input, in either section. */
export async function aShapeThatIsNotKnown(
  specs: Record<string, InputSpec>,
  objects: Record<string, InputObject>,
  shape: InputShape,
  server: Record<string, ServerSpec>,
  params: ProgramParams
) {
  const program = define(db, { input: specs }, count);
  await program({ id: "a", ids: [1, 2], none: null });
  // @ts-expect-error -- it takes nothing of its server
  await program({ id: "a" }, { orgId: "o" });
  const given = define(db, { input: specs, server }, count);
  await given({ id: "a" }, { orgId: "o", ids: [1], none: null });
  await given.with({ orgId: "o" })({ id: "a" });
  // @ts-expect-error -- no value of a server is a function
  await given({}, { orgId: () => 1 });
  // Whatever it takes, where not even its sections are known.
  await define(db, params, count)({ id: "a" }, { orgId: "o" });
  await define(db, { input: objects }, count)({ id: "a", at: new Date() });
  const any = define(db, { input: shape }, count);
  const answer: Equal<Awaited<ReturnType<typeof any>>, number> = true;
  const open: Equal<
    string extends keyof InputsOf<typeof any> ? 1 : 0,
    1
  > = true;
  // @ts-expect-error -- no input takes a function
  await any({ id: () => 1 });
  return [answer, open];
}

/** A modifier that is a flag says either; the literal ones stay exact. */
export async function aFlagThatIsNotKnown(flag: boolean) {
  const flagged = define(
    db,
    {
      input: {
        list: { type: "int", list: flag },
        nullable: { type: "int", nullable: flag },
        optional: { type: "int", optional: flag },
        both: { type: "enum", values: ["a", "b"], list: flag, nullable: flag },
        on: { type: "int", optional: true, nullable: true, list: true },
        off: { type: "int", optional: false, nullable: false, list: false },
        none: { type: "int" },
        unsaid: { type: "int", optional: undefined },
        text: "int",
      },
    },
    count
  );
  const given = define(
    db,
    {
      server: {
        list: { type: "int", list: flag },
        nullable: { type: "int", nullable: flag },
        optional: { type: "int", optional: flag },
      },
    },
    count
  );
  const server: Equal<
    ServerOf<typeof given>,
    {
      list: number | number[];
      nullable: number | null;
      optional?: number | undefined;
    }
  > = true;
  const inputs: Equal<
    InputsOf<typeof flagged>,
    {
      list: number | number[];
      nullable: number | null;
      both: "a" | "b" | ("a" | "b")[] | null;
      off: number;
      none: number;
      unsaid: number;
      text: number;
      optional?: number | undefined;
      on?: number[] | null | undefined;
    }
  > = true;
  return [inputs, server];
}

/** Objects of any name, as dynamic as {@link aShapeThatIsNotKnown}'s specs. */
export async function objectsThatAreNotKnown(
  objects: Record<string, InputObject>
) {
  const program = define(db, { input: objects }, count);
  await program({ x: 1 });
  await program({ x: [1, 2], y: null, z: new Date() });
}

/** A function over any shape needs no cast, and keeps what it is given. */
export async function aShapeThatIsAParameter() {
  function wrapped<const P extends ProgramParams>(params: P) {
    return define(db, params, ({ db }) => db.post.count());
  }
  const program = wrapped({
    input: { ids: "int[]", name: "string?" },
    server: { org: "int" },
  });
  const takes: Equal<
    Parameters<typeof program>,
    [
      inputs: { ids: number[]; name?: string | undefined },
      server: { org: number },
    ]
  > = true;
  const answer: Equal<Awaited<ReturnType<typeof program>>, number> = true;
  // @ts-expect-error -- each input is of its own type
  await program({ ids: ["a"] }, { org: 1 });
  await program.with({ org: 1 })({ ids: [1] });
  // @ts-expect-error a type that is misspelt
  wrapped({ input: { x: "strng" } });
  // @ts-expect-error a direction the server gives
  wrapped({ server: { x: "order" } });

  const alone = wrapped({ input: { id: "string" } });
  const lone: Equal<
    typeof alone,
    Program<{ id: string }, number, Record<never, never>>
  > = true;
  // One section of a shape that is a parameter.
  function of<const T extends InputShape, const U extends ServerShape>(
    input: T,
    server: U
  ) {
    return define(db, { input, server }, count);
  }
  const both = of({ id: "string" }, { id: "int?" });
  const apart: Equal<
    Parameters<typeof both>,
    [inputs: { id: string }, server?: { id?: number | undefined }]
  > = true;
  return [takes, answer, lone, apart];
}

/** A scalar named as a protocol is one: a step is awaited by no one. */
export const passesOnProtocolNames = () => {
  const odd = s.model({
    id: s.int().id(),
    then: s.string(),
    toJSON: s.string(),
  });
  const odds = createClient({ driver, schema: { odd } });
  return define(odds, ({ step }) => {
    const row = step(odds.odd.findUniqueOrThrow({ where: { id: 1 } }));
    const next: Equal<typeof row.then, string> = true;
    const data: Equal<typeof row.toJSON, string> = true;
    return odds.odd.count({
      where: { then: next && data ? row.then : "", toJSON: row.toJSON },
    });
  });
};

export const everyText: InputString[] = [
  "string",
  "blob[] | null?",
  "order?",
  // @ts-expect-error -- what the server gives is declared under `server`
  "bound:string",
  // @ts-expect-error -- the marks have one order
  "string?[]",
  // @ts-expect-error -- as the scalar of `s` is named
  "datetime",
];

export const everyServerText: ServerString[] = [
  "string",
  "blob[] | null?",
  // @ts-expect-error -- a direction is its caller's to choose
  "order",
];

declare const named: unique symbol;
/** A program declares its parameters in two sections, and in no other way. */
export const refusedParams = () => [
  // @ts-expect-error the inputs alone, without their section
  define(db, { id: "string" }, count),
  // @ts-expect-error a section that is misspelt
  define(db, { inputs: { id: "string" } }, count),
  // @ts-expect-error a key that is no section
  define(db, { input: { id: "string" }, extra: {} }, count),
  // @ts-expect-error there too, beside both
  define(db, { input: {}, server: {}, extra: 1 }, count),
  // @ts-expect-error a key that is a symbol
  define(db, { [named]: { id: "string" } }, count),
  // @ts-expect-error a section that is no object of names
  define(db, { input: "string" }, count),
];

export const refusedInputs = () => [
  // @ts-expect-error a bare list of values
  define(db, { input: { x: ["a", "b"] } }, count),
  // @ts-expect-error there too
  define(db, { server: { x: ["a", "b"] } }, count),
  // @ts-expect-error what the server gives, in its caller's section
  define(db, { input: { x: "bound:string" } }, count),
  // @ts-expect-error nor is it said so in its own
  define(db, { server: { x: "bound:string" } }, count),
  // @ts-expect-error there too, as an object
  define(db, { input: { x: { type: "string", bound: true } } }, count),
  // @ts-expect-error nor in its own
  define(db, { server: { x: { type: "string", bound: true } } }, count),
  // @ts-expect-error a direction the server gives, as an object
  define(db, { server: { x: { type: "order" } } }, count),
  // @ts-expect-error a name of the server's that is a symbol
  define(db, { server: { [named]: "int" } }, count),
  // @ts-expect-error a type that is misspelt
  define(db, { input: { x: "strng" } }, count),
  // @ts-expect-error a list of directions
  define(db, { input: { x: "order[]" } }, count),
  // @ts-expect-error a direction the server gives
  define(db, { server: { x: "order" } }, count),
  // @ts-expect-error an enum of nothing
  define(db, { input: { x: { type: "enum", values: [] } } }, count),
  // @ts-expect-error an enum value that is no text
  define(db, { input: { x: { type: "enum", values: ["a", 1] } } }, count),
  // @ts-expect-error a type no object has
  define(db, { input: { x: { type: "strng" } } }, count),
  // @ts-expect-error a name that is a symbol
  define(db, { input: { [named]: "int" } }, count),
  // @ts-expect-error a modifier a direction does not take
  define(db, { input: { x: { type: "order", list: true } } }, count),
  // @ts-expect-error a modifier that is no boolean
  define(db, { input: { x: { type: "string", optional: "true" } } }, count),
  // @ts-expect-error an enum without its values
  define(db, { input: { x: { type: "enum" } } }, count),
  // @ts-expect-error the values of what is no enum
  define(db, { input: { x: { type: "string", values: ["a"] } } }, count),
];

/** `define(db, build)`, where there is nothing to take. */
export async function aProgramThatTakesNothing() {
  const counted = define(db, ({ db }) => db.post.count());
  const number: Equal<Awaited<ReturnType<typeof counted>>, number> = true;
  const same = define(db, {}, ({ db }) => db.post.count());
  const alike: Equal<
    Parameters<typeof counted>,
    Parameters<typeof same>
  > = true;
  const whole: Equal<typeof counted, typeof same> = true;
  const left = define(db, { input: undefined, server: {} }, count);
  const none: Equal<typeof left, typeof same> = true;
  await counted();
  await counted({});
  // @ts-expect-error -- it takes nothing
  await counted(123);
  // @ts-expect-error -- it takes nothing
  await counted(null);
  // @ts-expect-error -- it takes nothing
  await counted({ typo: 1 });

  const several = define(db, ({ db, step }) => {
    const row = step(db.user.findFirstOrThrow({ select: { id: true } }));
    return step(db.post.deleteMany({ where: { authorId: row.id } }));
  });
  const last: Equal<
    Awaited<ReturnType<typeof several>>,
    { count: number }
  > = true;
  const silent = define(db, ({ db, step }) => {
    step(db.post.deleteMany({}));
  });
  const nothing: Equal<Awaited<ReturnType<typeof silent>>, void> = true;

  const ruled = define(governed, () => governed.project.count());
  const given: Equal<
    Parameters<typeof ruled>,
    [inputs: Record<string, never>, server: Governed]
  > = true;
  await ruled({}, { actor: { userId: "u", role: "admin" } });
  // @ts-expect-error -- its actor is the server's to give
  await ruled();
  // @ts-expect-error -- there too
  await ruled({});
  // @ts-expect-error -- an answer that is no operation
  define(db, () => Promise.resolve([]));
  return [number, alike, whole, none, last, nothing, given];
}

/** What a builder is given, as a function written apart names it. */
export function aContextIsWrittenApart() {
  const listed = ({
    db,
    input,
    server,
    step,
  }: ProgramContext<
    typeof plain,
    ProgramValues<{ name: "string" }>,
    ProgramValues<{ ownerId: "string" }>
  >) => {
    const adds: Equal<typeof step, ProgramStep> = true;
    return db.project.findMany({
      where: { name: input.name, ownerId: adds ? server.ownerId : "" },
      select: { id: true },
    });
  };
  const program = define(
    plain,
    { input: { name: "string" }, server: { ownerId: "string" } },
    listed
  );
  const exact: Equal<
    typeof program,
    Program<{ name: string }, { id: string }[], { ownerId: string }>
  > = true;
  define(plain, ({ input, server }) => {
    const empty: Equal<typeof input, typeof server> = true;
    // @ts-expect-error -- a program that declares nothing is given nothing
    input.name;
    return plain.project.count({ where: { name: empty ? "a" : "b" } });
  });
  return exact;
}

/** `with` fixes what the server gives, where a program takes any of it. */
export async function whatTheServerGivesIsFixedOnce() {
  const counted = define(governed, ({ db }) => db.project.count());
  const actor = { userId: "u", role: "admin" } as const;
  const asUser = counted.with({ actor, scopes: ["project.read"] });
  const none: Equal<
    Parameters<typeof asUser>,
    [inputs?: Record<string, never>]
  > = true;
  const total = await asUser();
  const number: Equal<typeof total, number> = true;

  const searched = define(
    governed,
    { input: { search: "string" }, server: { ownerId: "string" } },
    ({ db, input, server }) =>
      db.project.findMany({
        where: { name: { contains: input.search }, ownerId: server.ownerId },
        select: { id: true },
      })
  );
  const scoped = searched.with({ actor, ownerId: "o" });
  const takes: Equal<
    Parameters<typeof scoped>,
    [inputs: { search: string }]
  > = true;
  const rows = await scoped({ search: "a" });
  const listed: Equal<typeof rows, { id: string }[]> = true;
  // @ts-expect-error -- its caller's inputs are still each call's
  await scoped();
  // @ts-expect-error -- the server's are fixed
  await scoped({ search: "a", ownerId: "o" });
  // @ts-expect-error -- and given no other time
  await scoped({ search: "a" }, { actor, ownerId: "o" });
  // @ts-expect-error -- all of what is required
  searched.with({ actor });
  // @ts-expect-error -- no object
  searched.with(null);
  // @ts-expect-error -- a program that takes nothing of its server has none
  feed.with({});
  // @ts-expect-error -- nor has one that takes nothing at all
  define(db, count).with({});
  return [none, number, takes, listed];
}

/** Widened, union, interface, server-only and readonly builder invariants. */
export async function parameterSoundnessAndImmutability(
  wideParams: ProgramParams,
  either: { input: { id: "string" } } | { server: { name: "string" } }
) {
  // 1. Widened `ProgramParams` on an unbound client does not promise `.with`.
  const widened = define(db, wideParams, ({ db }) => db.user.count());
  // @ts-expect-error -- `wideParams.server` may be absent at runtime
  widened.with({});
  await widened.with?.({})?.();

  // 2. Union parameter shapes do not collapse to a zero-arg program.
  const branched = define(db, either, ({ db }) => db.user.count());
  // @ts-expect-error -- one branch requires input and the other requires server
  await branched();
  // @ts-expect-error -- `.with` is not present on both branches
  branched.with({});

  // 3. Server-only programs reject non-empty or non-object caller inputs.
  const serverOnly = define(
    db,
    { server: { id: "string" } },
    ({ db, server }) => db.user.findUnique({ where: { id: server.id } })
  );
  await serverOnly({}, { id: "a" });
  // @ts-expect-error -- caller input cannot be a primitive
  await serverOnly(123, { id: "a" });
  // @ts-expect-error -- caller input takes no keys
  await serverOnly({ id: "b" }, { id: "a" });

  // 4. Named interfaces without an index signature are accepted.
  interface Conf {
    input: { id: "string" };
  }
  const conf: Conf = { input: { id: "string" } };
  const fromInterface = define(db, conf, ({ db, input }) =>
    db.user.findUnique({ where: { id: input.id } })
  );
  await fromInterface({ id: "a" });

  // 4b. Constrained generic wrappers keep known section fields inside `build`.
  function withId<const P extends { input: { id: "string" } }>(p: P) {
    return define(db, p, ({ db, input }) =>
      db.user.findUnique({ where: { id: input.id } })
    );
  }
  await withId({ input: { id: "string" } })({ id: "a" });

  // 5. Builder `input` and `server` objects are readonly at compile time.
  define(
    db,
    { input: { id: "string" }, server: { name: "string" } },
    ({ db, input, server }) => {
      // @ts-expect-error -- builder `input` is frozen
      input.id = "other";
      // @ts-expect-error -- builder `server` is frozen
      server.name = "other";
      return db.user.count({ where: { id: input.id, name: server.name } });
    }
  );

  // 6. Optional `default?: T` does not make a required input optional.
  const maybeDefaultSpec: { readonly type: "int"; readonly default?: number } =
    { type: "int" };
  const needsTake = define(
    db,
    { input: { take: maybeDefaultSpec } },
    ({ db, input }) => db.user.findMany({ take: input.take })
  );
  // @ts-expect-error -- `take` may have no default at runtime
  await needsTake();
  // @ts-expect-error -- `take` is required when `default` is optional
  await needsTake({});
  await needsTake({ take: 5 });

  // 7. Invalid default combinations are refused at compile time.
  define(
    db,
    // @ts-expect-error -- scalar default on a list input
    { input: { ids: { type: "int", list: true, default: 1 } } },
    () => db.user.count()
  );
  define(
    db,
    // @ts-expect-error -- list default on a scalar input
    { input: { take: { type: "int", default: [1] } } },
    () => db.user.count()
  );
  define(
    db,
    // @ts-expect-error -- null default without nullable: true
    { input: { name: { type: "string", default: null } } },
    () => db.user.count()
  );
  define(
    db,
    // @ts-expect-error -- optional: true alongside default
    { input: { name: { type: "string", optional: true, default: "a" } } },
    () => db.user.count()
  );
}

/** Programs of one client, whatever each takes, answers and is given. */
export function aCatalogIsCheckedAsItIsWritten(
  stored: Record<string, PlanFingerprint>
) {
  const catalog = {
    listed: (on: typeof governed) =>
      define(on, { input: { names: "string[]?" } }, ({ input }) =>
        on.project.findMany({ where: { name: { in: input.names } } })
      ),
    owned: (on: typeof governed) =>
      define(on, { server: { ownerId: "string" } }, ({ server }) =>
        on.project.count({ where: server })
      ),
    renamed: (on: typeof governed) =>
      define(
        on,
        { input: { id: "string", name: "string" } },
        ({ input, step }) => {
          step(
            on.project.update({
              where: { id: input.id },
              data: { name: input.name },
            })
          );
        }
      ),
  };
  const report = checkPrograms(governed, catalog, stored);
  checkPrograms(governed, catalog);
  // Each is over the client it is given, whose type none of these says.
  checkPrograms(plain, {
    named: (on) =>
      define(on, { input: { name: "string" } }, ({ input }) =>
        on.project.findMany({ where: input })
      ),
    all: (on) => define(on, () => on.project.findMany()),
  });
  // A plan that is stored is one its next check is told of.
  checkPrograms(governed, catalog, {
    listed: catalog.listed(governed).plan,
  });

  // @ts-expect-error -- a program of a client with an actor
  checkPrograms(plain, catalog);
  // @ts-expect-error -- a plan, which is no program of a client
  checkPrograms(governed, { listed: catalog.listed(governed).plan });

  const compiles: Equal<typeof report.compiles, boolean> = true;
  const removed: Equal<typeof report.removed, readonly string[]> = true;
  return [
    compiles,
    removed,
    ...report.added.map(({ status, plan }) => {
      const added: Equal<typeof status, "new"> = true;
      return [added, plan.id];
    }),
    ...report.changed.flatMap(({ name, plan, reasons }) => {
      const why: Equal<
        typeof reasons,
        readonly ("plan" | "schema" | "rules")[]
      > = true;
      return [name, plan.id, why];
    }),
    ...report.entries.map((entry) => {
      if (entry.status === "broken") return entry.error;
      // @ts-expect-error -- a program that compiles has no error
      return entry.plan.tables.write.concat(entry.error);
    }),
  ];
}

/** Phase 1–3 expressiveness: composite answers, `when`, `match`, and `type: "rows"` + `each()`. */
export async function compositeBranchesAndBulkRows() {
  // Phase 1: record & tuple composite answers
  const compositeRecord = define(
    db,
    { input: { id: "string" } },
    ({ db, input, step }) => {
      const found = step(
        db.user.findUniqueOrThrow({
          where: { id: input.id },
          select: { id: true, name: true },
        })
      );
      const posts = step(
        db.post.findMany({
          where: { authorId: found.id },
          select: { id: true, title: true },
        })
      );
      return { user: found, posts, total: db.post.count() };
    }
  );
  const recOut = await compositeRecord({ id: "u1" });
  const recExact: Equal<
    typeof recOut,
    {
      user: { id: string; name: string };
      posts: { id: number; title: string }[];
      total: number;
    }
  > = true;

  const compositeTuple = define(
    db,
    { input: { id: "string" } },
    ({ db, input, step }) => {
      const found = step(
        db.user.findUniqueOrThrow({
          where: { id: input.id },
          select: { id: true },
        })
      );
      return [found, db.post.count()] as const;
    }
  );
  const tupOut = await compositeTuple({ id: "u1" });
  const tupExact: Equal<typeof tupOut, [{ id: string }, number]> = true;

  // Phase 2: `when` (boolean, optional, nullable, 2-arg, 3-arg) and `match` (enum, order)
  const branched = define(
    db,
    {
      input: {
        flag: "boolean",
        opt: "string?",
        nullable: "string | null",
        optNull: "string | null?",
        role: { type: "enum", values: ["admin", "editor"] },
        by: "order",
      },
    },
    ({ db, input, when, match }) => {
      const a = when(input.flag, () => db.user.count());
      const b = when(
        input.flag,
        () => db.user.count(),
        () => db.user.exist()
      );
      const c = when(input.opt, (val) => {
        const narrowed: Equal<typeof val, string> = true;
        return db.user.count({ where: { name: narrowed ? val : val } });
      });
      const d = when(input.nullable, (val) => {
        const narrowed: Equal<typeof val, string> = true;
        return db.user.count({ where: { nick: narrowed ? val : val } });
      });
      const e = when(
        input.optNull,
        (val) => {
          const narrowed: Equal<typeof val, string> = true;
          return db.user.count({ where: { nick: narrowed ? val : val } });
        },
        () => db.user.exist()
      );
      const f = match(input.role, {
        admin: () => db.user.count(),
        editor: () => db.user.exist(),
      });
      const g = match(input.by, {
        asc: () => db.user.count(),
        desc: () => db.post.count(),
      });
      return { a, b, c, d, e, f, g };
    }
  );
  const brOut = await branched({
    flag: true,
    nullable: null,
    role: "admin",
    by: "asc",
  });
  const brExact: Equal<
    typeof brOut,
    {
      a: number | undefined;
      b: number | boolean;
      c: number | undefined;
      d: number | undefined;
      e: number | boolean;
      f: number | boolean;
      g: number;
    }
  > = true;

  // Phase 3: `type: "rows"` + `each()` (required, optional via `when`, default field, server rows)
  const bulk = define(
    db,
    {
      input: {
        authorId: "string",
        items: {
          type: "rows",
          max: 500,
          fields: {
            id: "int",
            title: "string",
            tag: { type: "string", default: "general" },
          },
        },
        extra: {
          type: "rows",
          optional: true,
          fields: {
            id: "int",
            title: "string",
          },
        },
      },
      server: {
        audit: {
          type: "rows",
          fields: { id: "int", title: "string" },
        },
      },
    },
    ({ db, input, server, step, when, each }) => {
      const inserted = step(
        db.post.createMany({
          data: each(input.items, (row) => {
            const tagRequired: Equal<typeof row.tag, string> = true;
            return {
              id: row.id,
              title: tagRequired ? row.title : row.tag,
              authorId: input.authorId,
            };
          }),
          select: { id: true, title: true },
        })
      );
      const maybeExtra = when(input.extra, (rows) =>
        db.post.createMany({
          data: each(rows, (row) => ({
            id: row.id,
            title: row.title,
            authorId: input.authorId,
          })),
        })
      );
      const audited = db.post.createMany({
        data: each(server.audit, (row) => ({
          id: row.id,
          title: row.title,
          authorId: input.authorId,
        })),
      });
      return { inserted, maybeExtra, audited };
    }
  );
  const bulkOut = await bulk(
    {
      authorId: "u1",
      items: [
        { id: 1, title: "a" },
        { id: 2, title: "b", tag: "custom" },
      ],
    },
    { audit: [{ id: 3, title: "c" }] }
  );
  const bulkExact: Equal<
    typeof bulkOut,
    {
      inserted: { id: number; title: string }[];
      maybeExtra: { count: number } | undefined;
      audited: { count: number };
    }
  > = true;

  return [recExact, tupExact, brExact, bulkExact];
}

export function expressivenessRefusals() {
  // Composite refusals
  // @ts-expect-error empty object answer
  define(db, () => ({}));
  // @ts-expect-error empty tuple answer
  define(db, () => []);
  // @ts-expect-error nested composite record
  define(db, ({ db }) => ({ nested: { c: db.user.count() } }));
  // @ts-expect-error non-operation leaf inside composite
  define(db, ({ db }) => ({ c: db.user.count(), bad: 42 }));

  // `when` & `match` refusals
  define(
    db,
    {
      input: {
        req: "string",
        role: { type: "enum", values: ["admin", "editor"] },
        optRole: { type: "enum", values: ["admin", "editor"], optional: true },
      },
    },
    ({ db, input, when, match }) => {
      // @ts-expect-error required non-boolean input in `when`
      when(input.req, () => db.user.count());
      // @ts-expect-error missing enum arm in `match`
      match(input.role, { admin: () => db.user.count() });
      match(input.role, {
        admin: () => db.user.count(),
        editor: () => db.user.count(),
        // @ts-expect-error unknown enum arm in `match`
        ghost: () => db.user.count(),
      });
      // @ts-expect-error optional enum must be narrowed with `when` before `match`
      match(input.optRole, {
        admin: () => db.user.count(),
        editor: () => db.user.count(),
      });
      // @ts-expect-error plain string is not a closed domain for `match`
      match(input.req, { a: () => db.user.count() });
      return db.user.count();
    }
  );

  // `rows` & `each()` refusals
  define(
    db,
    {
      input: {
        title: "string",
        rows: { type: "rows", fields: { id: "int", title: "string" } },
        optRows: {
          type: "rows",
          optional: true,
          fields: { id: "int", title: "string" },
        },
      },
    },
    ({ db, input, each }) => {
      // @ts-expect-error cannot pass raw `RowInput` directly to `createMany.data` without `each`
      db.post.createMany({ data: input.rows });
      // @ts-expect-error optional `rows` must be narrowed with `when` before `each`
      each(input.optRows, (r) => ({ id: r.id, title: r.title, authorId: "u" }));
      // @ts-expect-error non-rows input cannot be passed to `each`
      each(input.title, () => ({ id: 1, title: "a", authorId: "u" }));
      return db.user.count();
    }
  );
  define(
    db,
    {
      input: {
        badOpt: {
          type: "rows",
          // @ts-expect-error optional row field is forbidden inside `rows.fields`
          fields: { title: "string?" },
        },
      },
    },
    () => db.user.count()
  );
  define(
    db,
    {
      input: {
        badOrder: {
          type: "rows",
          // @ts-expect-error `"order"` is forbidden inside `rows.fields`
          fields: { by: "order" },
        },
      },
    },
    () => db.user.count()
  );
  define(
    db,
    {
      input: {
        nestedRows: {
          type: "rows",
          fields: {
            // @ts-expect-error nested `rows` is forbidden inside `rows.fields`
            inner: { type: "rows", fields: { id: "int" } },
          },
        },
      },
    },
    () => db.user.count()
  );
}
