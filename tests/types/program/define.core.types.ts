/**
 * What a caller writes: `define(db, inputs, build)` with nothing annotated,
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
  input,
  type PlanFingerprint,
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
    ownerId: input.string(),
    roles: input.enum(["admin", "editor"]).list(),
    nick: input.string().nullable().optional(),
    since: input.dateTime().optional(),
    by: input.order(),
    take: input.int().optional(),
  },
  ({ ownerId, roles, nick, since, by, take }) =>
    db.post.findMany({
      where: {
        authorId: ownerId,
        author: { nick, role: { in: roles }, at: { gte: since } },
      },
      select: { id: true, author: { select: { name: true, price: true } } },
      orderBy: { title: by },
      take,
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
type FeedRow = { id: number; author: { name: string; price: Decimal } };

export async function answersWhatTheOperationAnswers() {
  const takes: Equal<Parameters<typeof feed>, [inputs: FeedInput]> = true;
  const rows = await feed({ ownerId: "a", roles: ["admin"], by: "asc" });
  const exact: Equal<typeof rows, FeedRow[]> = true;

  const plan = feed.compile();
  const typed: Equal<typeof plan, CompiledPlan<FeedInput, FeedRow[]>> = true;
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
  const one = define(db, { id: input.string() }, ({ id }) =>
    db.user.findUnique({ where: { id }, select: { nick: true } })
  );
  const found = await one({ id: "a" });
  const nullable: Equal<typeof found, { nick: string | null } | null> = true;

  const sure = define(db, { id: input.string() }, ({ id }) =>
    db.user.findUniqueOrThrow({ where: { id }, select: { nick: true } })
  );
  const there = await sure({ id: "a" });
  const present: Equal<typeof there, { nick: string | null }> = true;

  const counted = await define(db, {}, () => db.user.count())();
  const number: Equal<typeof counted, number> = true;

  const known = await define(db, { name: input.string() }, (where) =>
    db.user.exist({ where })
  )({ name: "a" });
  const flag: Equal<typeof known, boolean> = true;
  return [nullable, present, number, flag];
}

const every = define(
  db,
  {
    string: input.string(),
    int: input.int(),
    number: input.number(),
    boolean: input.boolean(),
    bigint: input.bigint(),
    decimal: input.decimal(),
    dateTime: input.dateTime(),
    date: input.date(),
    time: input.time(),
    blob: input.blob(),
    json: input.json(),
    enum: input.enum(["a", "b"]),
    order: input.order(),
    ints: input.int().list(),
    maybe: input.int().list().nullable().optional(),
  },
  () => db.user.count()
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
  define(db, { x: input.string() }, ({ x }) =>
    // @ts-expect-error a text where the column holds a number
    db.user.findMany({ where: { age: x } })
  ),
  define(db, { x: input.string() }, (inputs) =>
    // @ts-expect-error an input it does not declare
    db.user.findMany({ where: { name: inputs.y } })
  ),
  // @ts-expect-error an answer that is no operation
  define(db, {}, () => Promise.resolve([])),
  // @ts-expect-error an answer that is no operation
  define(db, {}, () => ({ a: 1 })),
  define(db, {}, (_, step) => {
    // @ts-expect-error a step that is no operation
    step(Promise.resolve([]));
  }),
  define(db, {}, (_, step) => {
    const found = step(db.user.findUnique({ where: { id: "a" } }));
    // @ts-expect-error a row that may not be there
    step(db.post.deleteMany({ where: { authorId: found.id } }));
  }),
  define(db, {}, (_, step) => {
    const made = step(db.user.findFirstOrThrow({ select: { id: true } }));
    // @ts-expect-error a field that is not selected
    step(db.post.deleteMany({ where: { title: made.name } }));
  }),
  define(db, {}, (_, step) => {
    const made = step(db.user.findFirstOrThrow());
    // @ts-expect-error a text where the column holds a number
    step(db.user.updateMany({ data: { age: made.name } }));
  }),
  define(db, {}, (_, step) => {
    const several = step(db.user.findMany());
    // @ts-expect-error rows, none of which it names
    step(db.post.deleteMany({ where: { authorId: several.id } }));
  }),
  define(db, {}, (_, step) => {
    const many = step(db.user.count());
    // @ts-expect-error a number, which is no row
    step(db.user.updateMany({ data: { age: many } }));
    const known = step(db.user.exist());
    const nothing: Equal<keyof typeof known, keyof StepTag<boolean>> = true;
    // @ts-expect-error a boolean, which is no row
    step(db.user.updateMany({ data: { name: nothing ? known : known } }));
  }),
  define(db, {}, (_, step) => {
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
export const passedOn = define(db, {}, (_, step) => {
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
  { from: input.string(), to: input.string(), amount: input.int() },
  ({ from, to, amount }, step) => {
    const debit = step(
      bank.account.update({
        where: { id: from, balance: { gte: amount } },
        data: { balance: { decrement: amount } },
      })
    );
    const owner: Equal<typeof debit.ownerId, string> = true;
    const left: Equal<typeof debit.balance, number> = true;
    step(
      bank.account.update({
        where: { id: owner && left ? to : to },
        data: { balance: { increment: amount } },
      })
    );
    return step(
      bank.transfer.create({ data: { amount, actorId: debit.ownerId } })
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
  const plan = transfer.compile();
  const typed: Equal<typeof plan, CompiledPlan<TransferInput, Transfer>> = true;

  type Account = { id: string; ownerId: string; balance: number };
  const earlier = define(bank, { id: input.string() }, ({ id }, step) => {
    const gone = step(bank.account.delete({ where: { id } }));
    step(bank.transfer.deleteMany({ where: { actorId: gone.ownerId } }));
    return gone;
  });
  const first: Equal<Awaited<ReturnType<typeof earlier>>, Account> = true;

  const trailing = define(bank, { id: input.string() }, ({ id }, step) => {
    const gone = step(bank.account.delete({ where: { id } }));
    return bank.transfer.findMany({ where: { actorId: gone.ownerId } });
  });
  const last: Equal<Awaited<ReturnType<typeof trailing>>, Transfer[]> = true;

  const nothing = define(bank, { id: input.string() }, ({ id }, step) => {
    step(bank.account.delete({ where: { id } }));
  });
  const silent: Equal<Awaited<ReturnType<typeof nothing>>, void> = true;

  const maybe = define(bank, { id: input.string() }, ({ id }, step) =>
    step(bank.account.findUnique({ where: { id } }))
  );
  const nullable: Equal<
    Awaited<ReturnType<typeof maybe>>,
    Account | null
  > = true;

  const counted = define(bank, {}, (_, step) =>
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
    { id: input.string(), name: input.string() },
    ({ id, name }) => governed.project.update({ where: { id }, data: { name } })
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
  const away = await run(pgSend(pool), renamed.compile(), inputs, { actor });
  const same: Equal<typeof row, typeof away> = true;
  const name: Equal<typeof row.name, string> = true;

  // @ts-expect-error -- its actor is the server's to give
  await renamed(inputs);
  // @ts-expect-error -- and as much where there is no VibORM
  await run(pgSend(pool), renamed.compile(), inputs);
  // @ts-expect-error -- an actor is no input
  await renamed({ ...inputs, actor }, { actor });
  // @ts-expect-error -- an actor's role is one of its own
  await renamed(inputs, { actor: { userId: "u", role: "root" } });
  // @ts-expect-error -- a scope names an action of a model
  await renamed(inputs, { actor, scopes: ["project.erase"] });
  await run(pgSend(pool), renamed.compile(), inputs, {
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
  const listed = define(mine, {}, () => mine.project.count());
  interface Server {
    // `v.object` asks for no member unless it is told to.
    readonly who: { id?: string | undefined };
    readonly tag?: string | undefined;
    readonly team?: string | undefined;
  }
  type Given = NonNullable<Parameters<typeof listed>[1]>;
  const takes: Equal<Given, Server> = true;
  const plan = listed.compile();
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
  const counted = define(lone, {}, () => lone.project.count());
  await counted();
  await counted({}, { tag: "x" });
  const both = define(lone, { ownerId: input.string().bound() }, (where) =>
    lone.project.count({ where })
  );
  await both({}, { ownerId: "o" });
  await both({}, { ownerId: "o", tag: "x" });
  return [takes];
}

export async function aBoundInputIsTheServers() {
  const owned = define(
    plain,
    {
      name: input.string(),
      ownerId: input.string().bound(),
      ids: input.string().list().optional().bound(),
      seen: input.dateTime().nullable().bound(),
    },
    ({ name, ownerId, ids, seen }) =>
      plain.project.findMany({
        where: { name, ownerId, id: { in: ids }, deletedAt: seen },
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
  const plan = owned.compile();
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
  const both = define(governed, { ownerId: input.string().bound() }, (where) =>
    governed.project.findMany({ where })
  );
  type Both = NonNullable<Parameters<typeof both>[1]>;
  const keys: Equal<keyof Both, "actor" | "scopes" | "ownerId"> = true;
  const none: Equal<Parameters<typeof both>[0], Record<never, never>> = true;

  // Where nothing of it is required, a call says nothing of it.
  const lone = define(
    plain,
    { ownerId: input.string().optional().bound() },
    (where) => plain.project.count({ where })
  );
  await lone();
  await lone({}, { ownerId: "o" });
  return [takes, typed, keys, none];
}

export async function aSoftDeletedModelKeepsItsOwnVerbs() {
  const kept = define(soft, { id: input.string() }, ({ id }) =>
    soft.project.findMany({ where: { id }, deleted: "with" })
  );
  const takes: Equal<Parameters<typeof kept>, [inputs: { id: string }]> = true;
  const rows = await kept({ id: "p" });
  const listed: Equal<(typeof rows)[number]["name"], string> = true;

  const back = define(soft, { id: input.string() }, (where) =>
    soft.project.restore({ where })
  );
  const row = await back({ id: "p" });
  const restored: Equal<typeof row.id, string> = true;

  const gone = define(soft, { id: input.string() }, (where) =>
    soft.project.purgeMany({ where })
  );
  const purged = await gone({ id: "p" });
  const counted: Equal<typeof purged, { count: number }> = true;

  define(soft, {}, () =>
    // @ts-expect-error -- a delete hides rows `with` the others, or `only`
    soft.project.findMany({ deleted: "all" })
  );
  return [takes, listed, restored, counted];
}

/** Programs of one client, whatever each takes, answers and is given. */
export function aCatalogIsCheckedAsItIsWritten(
  stored: Record<string, PlanFingerprint>
) {
  const catalog = {
    listed: (on: typeof governed) =>
      define(on, { names: input.string().list().optional() }, ({ names }) =>
        on.project.findMany({ where: { name: { in: names } } })
      ),
    owned: (on: typeof governed) =>
      define(on, { ownerId: input.string().bound() }, (where) =>
        on.project.count({ where })
      ),
    renamed: (on: typeof governed) =>
      define(
        on,
        { id: input.string(), name: input.string() },
        ({ id, name }, step) => {
          step(on.project.update({ where: { id }, data: { name } }));
        }
      ),
  };
  const report = checkPrograms(governed, catalog, stored);
  checkPrograms(governed, catalog);
  // Each is over the client it is given, whose type none of these says.
  checkPrograms(plain, {
    named: (on) =>
      define(on, { name: input.string() }, (where) =>
        on.project.findMany({ where })
      ),
    all: (on) => define(on, {}, () => on.project.findMany()),
  });
  // A plan that is stored is one its next check is told of.
  checkPrograms(governed, catalog, {
    listed: catalog.listed(governed).compile(),
  });

  // @ts-expect-error -- a program of a client with an actor
  checkPrograms(plain, catalog);
  // @ts-expect-error -- a program that is compiled already
  checkPrograms(governed, { listed: catalog.listed(governed).compile() });

  const ok: Equal<typeof report.ok, boolean> = true;
  return [
    ok,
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
