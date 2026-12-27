/**
 * Reads asked three ways that must answer alike: by the client, by the program
 * compiled from the same operation, and by its plan where there is no VibORM.
 * Each read is written once, over its inputs: called with values it is the
 * operation, called with holes it is the program.
 */
import { createClient } from "@client/client";
import type { AnyDriver } from "@drivers/exports";
import { NotFoundError } from "@errors";
import type { PendingOperation } from "@query-engine/pending-operation";
import { PG, SQLITE, s } from "@schema";
import { DbNull } from "@schema/json-null";
import {
  type CompiledPlan,
  define,
  type InputShape,
  type ProgramValues,
} from "@src/program";
import { isProgramError, run, type Send } from "@src/program/run-entry";
import { portable } from "./portable.mjs";

const PRICE = { precision: 10, scale: 2 };

const author = s
  .model({
    id: s.string().id().ulid(),
    name: s.string(),
    nick: s.string().nullable(),
    age: s.int(),
    score: s.number(),
    active: s.boolean(),
    big: s.bigInt(),
    price: s.decimal(PRICE),
    rate: s.decimal({ precision: 6, scale: 4 }).nullable(),
    bornOn: s.date(),
    wakes: s.time(),
    createdAt: s.dateTime(),
    avatar: s.blob().nullable(),
    meta: s.json().nullable(),
    role: s.enum(["admin", "editor", "viewer"]),
    external: s.string().uuid().unique(),
    tags: s.string().array(),
    managerId: s.string().ulid().nullable(),
    manager: s
      .toOne(() => author)
      .fields("managerId")
      .references("id")
      .name("reports"),
    reports: s.toMany(() => author).name("reports"),
    posts: s.toMany(() => post),
  })
  .map("program_authors");

const post = s
  .model({
    id: s.int().id(),
    title: s.string(),
    body: s.string().nullable(),
    views: s.int(),
    authorId: s.string().ulid(),
    author: s
      .toOne(() => author)
      .fields("authorId")
      .references("id"),
    comments: s.toMany(() => comment),
    notes: s.toMany(() => note).name("subject"),
  })
  .unique(["authorId", "title"])
  .map("program_posts");

const shelf = s
  .model({
    id: s.int().id(),
    items: s.toMany({ post: () => post, video: () => video }).name("shelved"),
  })
  .map("program_shelves");

/** One column for each identifier format, and a decimal with no fraction. */
const tag = s
  .model({
    id: s.string().id().uuidv7(),
    ksuid: s.string().ksuid(),
    cuid: s.string().cuid(),
    nano: s.string().nanoid(),
    short: s.string().nanoid(10),
    prefixed: s.string().ulid("tag"),
    units: s.decimal({ precision: 12, scale: 0 }),
  })
  .map("program_tags");

/** The lists and the temporals a database stores otherwise than as declared. */
const kit = s
  .model({
    id: s.int().id(),
    ints: s.int().array(),
    bigs: s.bigInt().array(),
    prices: s.decimal(PRICE).array(),
    roles: s.enum(["admin", "editor"]).array(),
    instants: s.dateTime().array(),
    refs: s.string().uuid().array(),
    flags: s.boolean().array(),
    epoch: s.dateTime({ sqlite: SQLITE.DATETIME.INTEGER }),
    julian: s.dateTime({
      sqlite: SQLITE.DATETIME.REAL,
      pg: PG.DATETIME.TIMESTAMP(3),
    }),
    zoned: s.time({ pg: PG.DATETIME.TIMETZ(3) }),
  })
  .map("program_kits");

const comment = s
  .model({
    id: s.int().id(),
    text: s.string(),
    postId: s.int(),
    post: s
      .toOne(() => post)
      .fields("postId")
      .references("id"),
  })
  .map("program_comments");

const video = s
  .model({
    id: s.int().id(),
    title: s.string(),
    notes: s.toMany(() => note).name("subject"),
  })
  .map("program_videos");

const note = s
  .model({
    id: s.int().id(),
    text: s.string(),
    subject: s
      .toOne({ post: () => post, video: () => video })
      .name("subject")
      .optional(),
  })
  .map("program_notes");

export const programReadSchema = {
  author,
  post,
  comment,
  video,
  note,
  kit,
  shelf,
  tag,
};

export const programReadClient = (driver: AnyDriver) =>
  createClient({ schema: programReadSchema, driver });
export type ProgramReadClient = ReturnType<typeof programReadClient>;

const ulid = (index: number) => `01HV0000000000000000000${100 + index}`;
const uuid = (index: number) =>
  `0190b6a0-0000-7000-8000-000000000${100 + index}`;

const instant = (index: number) =>
  new Date(Date.UTC(2024, 5, index, 1, 2, 3, 250));

export async function seedProgramReads(db: ProgramReadClient): Promise<void> {
  const names = ["Ada", "ada", "Bob", "100%_\\*", "Zoé", "Eve"];
  const roles = ["admin", "editor", "viewer"] as const;
  await db.author.createMany({
    data: names.map((name, index) => ({
      id: ulid(index),
      name,
      nick: index % 2 ? `n${index}` : null,
      age: 20 + (index % 3) * 10,
      score: index + 0.5,
      active: index % 2 === 0,
      big: 9_007_199_254_740_993n + BigInt(index),
      price: `${index * 10}.25`,
      rate: index % 3 ? `${index}.1234` : null,
      bornOn: new Date(Date.UTC(1990 + index, index, 1 + index)),
      wakes: `0${6 + (index % 3)}:30:00`,
      createdAt: new Date(Date.UTC(2024, 0, 1 + index, 3, 4, 5, 60 + index)),
      avatar: index % 2 ? new Uint8Array([index, 255]) : null,
      meta: index % 2 ? { level: index, tags: ["x", index] } : DbNull,
      role: roles[index % 3]!,
      external: uuid(index),
      tags: index % 2 ? ["red", `t${index}`] : [],
      managerId: index ? ulid(Math.floor((index - 1) / 2)) : null,
    })),
  });
  await db.post.createMany({
    data: Array.from({ length: 12 }, (_, index) => ({
      id: index + 1,
      title: `Post ${index + 1}`,
      body: index % 3 ? `Body ${index}` : null,
      views: (index * 7) % 5,
      authorId: ulid(index % 4),
    })),
  });
  await db.comment.createMany({
    data: Array.from({ length: 18 }, (_, index) => ({
      id: index + 1,
      text: `Comment ${index % 4}`,
      postId: (index % 9) + 1,
    })),
  });
  await db.video.createMany({
    data: [
      { id: 1, title: "Video 1" },
      { id: 2, title: "Video 2" },
    ],
  });
  await db.kit.createMany({
    data: [1, 2, 3].map((id) => ({
      id,
      ints: [id, 7],
      bigs: [BigInt(id), 9_007_199_254_740_993n],
      prices: [`${id}.50`, "7.25"],
      roles: id % 2 ? (["admin"] as const) : (["editor", "admin"] as const),
      instants: [instant(id)],
      refs: [uuid(id)],
      flags: [id === 2],
      epoch: instant(id),
      julian: instant(id),
      zoned: `0${id}:15:00`,
    })),
  });
  await db.tag.create({
    data: {
      ksuid: "1srOrx2ZWZBpBUvZwXKQmoEYga2",
      cuid: "cjld2cjxh0000qzrmn831i7r",
      nano: "V1StGXR8_Z5jdHi6B-myT",
      short: "IRFa-VaY2b",
      prefixed: `tag-${ulid(1)}`,
      units: "123456789012",
    },
  });
  await db.shelf.create({
    data: {
      id: 1,
      items: {
        connect: [
          { type: "post", where: { id: 1 } },
          { type: "post", where: { id: 2 } },
          { type: "post", where: { id: 3 } },
          { type: "video", where: { id: 1 } },
          { type: "video", where: { id: 2 } },
        ],
      },
    },
  });
  for (let id = 1; id <= 4; id++)
    await db.note.create({
      data: {
        id,
        text: `Note ${id}`,
        subject: {
          connect:
            id % 2
              ? { type: "post", where: { id } }
              : { type: "video", where: { id: id / 2 } },
        },
      },
    });
}

/** One program, one way it is called, and what the client answers for it. */
export interface ReadCase {
  readonly name: string;
  readonly inputs: Record<string, unknown>;
  readonly plan: CompiledPlan;
  direct(): PromiseLike<unknown>;
  program(): Promise<unknown>;
}

/** What one read answered: its value as text that keeps every type and the order of keys, or why there is none. */
export interface SettledRead {
  readonly name: string;
  readonly value?: string;
  readonly error?: string;
}

export async function settleRead(
  name: string,
  read: () => PromiseLike<unknown>
): Promise<SettledRead> {
  try {
    return { name, value: JSON.stringify(portable(await read())) };
  } catch (error) {
    if (error instanceof NotFoundError) return { name, error: "NOT_FOUND" };
    return { name, error: isProgramError(error) ? error.code : String(error) };
  }
}

/**
 * Each of `reads` answered on `db`: by the client, by its program and, over
 * the raw client's `send`, by its plan as JSON text.
 */
export async function settleReads<TClient>(
  { seed, corpus }: ProgramReads<TClient>,
  db: TClient,
  send?: Send
) {
  await seed(db);
  const direct: SettledRead[] = [];
  const program: SettledRead[] = [];
  const plan: SettledRead[] = [];
  for (const read of corpus(db)) {
    direct.push(await settleRead(read.name, read.direct));
    program.push(await settleRead(read.name, read.program));
    if (send) {
      const crossed = JSON.parse(JSON.stringify(read.plan));
      plan.push(
        await settleRead(read.name, () => run(send, crossed, read.inputs))
      );
    }
  }
  return { direct, program, plan };
}

/** Schema, rows and reads of one kind, asked of any database that has it. */
export interface ProgramReads<TClient> {
  client(driver: AnyDriver): TClient;
  seed(db: TClient): Promise<void>;
  corpus(db: TClient): ReadCase[];
}

/** The cases of `db`, and `read`, which adds one read's. */
export function readsOf(db: { readonly $driver: AnyDriver }) {
  const cases: ReadCase[] = [];
  /** `build` over `inputs`, once per call; `direct` where the client is asked otherwise. */
  const read = <const TShape extends InputShape, TResult>(
    name: string,
    shape: TShape,
    build: (args: ProgramValues<TShape>) => PendingOperation<TResult>,
    calls: readonly ProgramValues<TShape>[],
    direct: (args: ProgramValues<TShape>) => PromiseLike<TResult> = build
  ) => {
    const program = define(db, { input: shape }, ({ input }) =>
      build(input as never)
    );
    // What a call takes is not known of a shape that is not.
    const call = program as unknown as (
      inputs: ProgramValues<TShape>
    ) => Promise<TResult>;
    for (const [index, inputs] of calls.entries())
      cases.push({
        name: `${name} #${index}`,
        inputs: { ...inputs },
        plan: program.plan as CompiledPlan,
        direct: () => direct(inputs),
        program: () => call(inputs),
      });
  };
  return { cases, read };
}

export const programReads: ProgramReads<ProgramReadClient> = {
  client: programReadClient,
  seed: seedProgramReads,
  corpus: programReadCorpus,
};

export function programReadCorpus(db: ProgramReadClient): ReadCase[] {
  const { cases, read } = readsOf(db);
  const select = { id: true, name: true } as const;
  const byId = { id: "asc" } as const;

  read("no input", {}, () => db.author.findMany({ orderBy: byId }), [{}]);

  read(
    "omit",
    {
      role: { type: "enum", values: ["admin", "editor", "viewer"] },
      title: "string",
    },
    ({ role, title }) =>
      db.author.findMany({
        omit: { avatar: true, meta: true, big: true },
        include: {
          posts: {
            omit: { body: true, authorId: true },
            where: { title: { contains: title } },
            orderBy: byId,
          },
        },
        where: { role },
        orderBy: byId,
      }),
    [
      { role: "admin", title: "Post" },
      { role: "editor", title: "2" },
    ]
  );
  read(
    "omit of one row",
    { id: "string" },
    ({ id }) =>
      db.author.findUnique({ where: { id }, omit: { name: true, tags: true } }),
    [{ id: ulid(1) }, { id: ulid(9) }]
  );

  // More places than D1 and a Durable Object bind, and fewer values.
  const sixty = Array.from({ length: 60 }, (_, index) => index);
  read(
    "a list that stands twice",
    { ages: "int[]" },
    ({ ages }) =>
      db.author.findMany({
        select,
        where: {
          OR: [
            { age: { in: ages } },
            { NOT: { age: { in: ages } }, name: "Zoé" },
          ],
        },
        orderBy: byId,
      }),
    [{ ages: sixty }, { ages: sixty.slice(30) }]
  );
  read(
    "a value that stands a hundred times",
    { name: "string" },
    ({ name }) =>
      db.author.findMany({
        select,
        where: {
          AND: Array.from({ length: 4 }, () => ({
            OR: Array.from({ length: 26 }, () => ({ name })),
          })),
        },
        orderBy: byId,
      }),
    [{ name: "Ada" }, { name: "none" }]
  );

  // Each scalar, compared as it is stored.
  const at = new Date(Date.UTC(2024, 0, 3, 3, 4, 5, 62));
  read(
    "string operators",
    {
      equals: "string?",
      not: "string?",
      gt: "string?",
      lte: "string?",
    },
    ({ equals, not, gt, lte }) =>
      db.author.findMany({
        select,
        where: {
          AND: [{ name: equals }, { name: { not } }, { name: { gt, lte } }],
        },
        orderBy: byId,
      }),
    [{}, { equals: "Ada" }, { not: "ada" }, { gt: "Ada", lte: "Eve" }],
    ({ equals, not, gt, lte }) =>
      db.author.findMany({
        select,
        where: {
          AND: [
            { name: equals },
            not === undefined ? {} : { name: { not } },
            gt === undefined && lte === undefined ? {} : { name: { gt, lte } },
          ],
        },
        orderBy: byId,
      })
  );
  read(
    "int",
    { min: "int", max: "int" },
    ({ min, max }) =>
      db.author.findMany({
        where: { age: { gte: min, lt: max } },
        orderBy: byId,
      }),
    [
      { min: 20, max: 40 },
      { min: 40, max: 10 },
    ]
  );
  read(
    "number",
    { score: "number" },
    ({ score }) =>
      db.author.findMany({
        select,
        where: { OR: [{ score }, { score: { gt: 4 } }] },
        orderBy: byId,
      }),
    [{ score: 1.5 }, { score: 2 }]
  );
  read(
    "an int read as a number",
    { floor: "int" },
    ({ floor }) =>
      db.author.findMany({
        select,
        where: { score: { gt: floor }, age: { gt: floor } },
        orderBy: byId,
      }),
    [{ floor: 3 }, { floor: 25 }]
  );
  read(
    "boolean",
    { active: "boolean" },
    ({ active }) =>
      db.author.findMany({ select, where: { active }, orderBy: byId }),
    [{ active: true }, { active: false }]
  );
  read(
    "bigint",
    { big: "bigint", some: "bigint[]" },
    ({ big, some }) =>
      db.author.findMany({
        select: { ...select, big: true },
        where: { OR: [{ big }, { big: { in: some } }] },
        orderBy: byId,
      }),
    [
      { big: 9_007_199_254_740_994n, some: [] },
      { big: 1n, some: [9_007_199_254_740_993n, 9_007_199_254_740_995n] },
    ]
  );
  read(
    "decimal",
    {
      price: "decimal",
      prices: "decimal[]?",
      rate: "decimal | null",
    },
    ({ price, prices, rate }) =>
      db.author.findMany({
        where: {
          price: { gte: price, in: prices },
          OR: [{ rate }, { rate: { not: rate } }],
        },
        orderBy: byId,
      }),
    [
      { price: "0", rate: null },
      { price: "10.25", rate: "1.1234", prices: ["10.25", "50.25", "0.1"] },
      { price: "10.25", rate: "1.1234", prices: [] },
    ]
  );
  read(
    "temporals",
    {
      since: "dateTime",
      born: "date",
      wakes: "time",
      ats: "dateTime[]",
      days: "date[]",
      times: "time[]",
    },
    ({ since, born, wakes, ats, days, times }) =>
      db.author.findMany({
        where: {
          OR: [
            { createdAt: { gt: since }, bornOn: { lte: born } },
            { wakes, createdAt: { in: ats } },
            { bornOn: { in: days }, wakes: { in: times } },
          ],
        },
        orderBy: byId,
      }),
    [
      {
        since: at,
        born: new Date(Date.UTC(1993, 3, 4)),
        wakes: "06:30:00",
        ats: [],
        days: [],
        times: [],
      },
      {
        since: "2030-01-01T00:00:00.000Z",
        born: "1990-01-01",
        wakes: "08:30:00",
        ats: [at],
        days: ["1991-02-02", new Date(Date.UTC(1994, 4, 5))],
        times: ["07:30:00"],
      },
    ]
  );
  read(
    "blob",
    { avatar: "blob | null", some: "blob[]" },
    ({ avatar, some }) =>
      db.author.findMany({
        select: { id: true, avatar: true },
        where: { OR: [{ avatar }, { avatar: { in: some } }] },
        orderBy: byId,
      }),
    [
      { avatar: null, some: [new Uint8Array([1, 255])] },
      { avatar: new Uint8Array([3, 255]), some: [] },
    ]
  );
  read(
    "json",
    { meta: "json" },
    ({ meta }) =>
      db.author.findMany({
        select: { id: true, meta: true },
        where: { meta: { equals: meta } },
        orderBy: byId,
      }),
    [{ meta: { tags: ["x", 3], level: 3 } }, { meta: "none" }, { meta: 4 }]
  );
  read(
    "enum",
    {
      role: { type: "enum", values: ["admin", "viewer"] },
      roles: { type: "enum", values: ["editor", "viewer"], list: true },
      outside: {
        type: "enum",
        values: ["admin", "editor", "viewer"],
        list: true,
      },
    },
    ({ role, roles, outside }) =>
      db.author.findMany({
        select: { id: true, role: true },
        where: {
          OR: [{ role }, { role: { in: roles } }],
          NOT: { role: { in: outside } },
        },
        orderBy: byId,
      }),
    [
      { role: "admin", roles: ["viewer"], outside: [] },
      { role: "viewer", roles: [], outside: ["admin"] },
    ]
  );
  // What a call leaves out is what its default says, of every kind.
  const ada = {
    name: "ada",
    nick: "n1",
    age: 30,
    score: 1.5,
    active: false,
    big: 9_007_199_254_740_994n,
    price: "10.25",
    bornOn: "1991-02-02",
    wakes: "07:30:00",
    createdAt: new Date(Date.UTC(2024, 0, 2, 3, 4, 5, 61)),
    avatar: new Uint8Array([1, 255]),
    meta: { tags: ["x", 1], level: 1 },
    role: "editor",
    external: uuid(1),
  } as const;
  read(
    "a default of each kind",
    {
      name: { type: "string", default: ada.name },
      nick: { type: "string", default: ada.nick, nullable: true },
      age: { type: "int", default: ada.age },
      score: { type: "number", default: ada.score },
      active: { type: "boolean", default: ada.active },
      big: { type: "bigint", default: ada.big },
      price: { type: "decimal", default: ada.price },
      bornOn: { type: "date", default: ada.bornOn },
      wakes: { type: "time", default: ada.wakes },
      createdAt: { type: "dateTime", default: ada.createdAt },
      avatar: { type: "blob", default: ada.avatar },
      meta: { type: "json", default: ada.meta },
      role: {
        type: "enum",
        values: ["admin", "editor", "viewer"],
        default: ada.role,
      },
      external: { type: "string", default: ada.external.toUpperCase() },
    },
    ({ meta, ...equal }) =>
      db.author.findMany({
        where: { ...equal, meta: { equals: meta } },
        orderBy: byId,
      }),
    [{}, { name: "Ada" }, { ...ada }],
    (given) => {
      const { meta, ...equal } = { ...ada, ...given };
      return db.author.findMany({
        where: { ...equal, meta: { equals: meta } },
        orderBy: byId,
      });
    }
  );
  const lists = {
    names: ["Ada", "Bob"],
    ages: [20, 30, 40],
    bigs: [1, 2, 3].map((index) => 9_007_199_254_740_993n + BigInt(index)),
    prices: ["10.25", "20.25"],
    days: ["1991-02-02", "1992-03-03"],
    roles: ["editor", "viewer"],
  } as const;
  const listed = ({
    names,
    ages,
    bigs,
    prices,
    days,
    roles,
    nick,
    by,
    take,
    skip,
  }: {
    readonly [K in keyof typeof lists]?: (typeof lists)[K][number][];
  } & {
    nick?: string | null;
    by?: "asc" | "desc";
    take?: number;
    skip?: number;
  }) =>
    db.author.findMany({
      select,
      where: {
        OR: [
          { name: { in: names }, nick },
          {
            age: { in: ages },
            big: { in: bigs },
            price: { in: prices },
            bornOn: { in: days },
            role: { in: roles },
          },
        ],
      },
      orderBy: { id: by },
      take,
      skip,
    });
  read(
    "a default list, null, direction and window",
    {
      names: { type: "string", list: true, default: lists.names },
      ages: { type: "int", list: true, default: lists.ages },
      bigs: { type: "bigint", list: true, default: lists.bigs },
      prices: { type: "decimal", list: true, default: lists.prices },
      days: { type: "date", list: true, default: lists.days },
      roles: {
        type: "enum",
        values: ["admin", "editor", "viewer"],
        list: true,
        default: lists.roles,
      },
      nick: { type: "string", nullable: true, default: null },
      by: { type: "order", default: "desc" },
      take: { type: "int", default: 3 },
      skip: { type: "int", default: 0 },
    },
    listed as never,
    [{}, { names: [] }, { nick: "n1", by: "asc", take: -1 }, { skip: 1 }],
    (given) =>
      listed({
        names: [...lists.names],
        ages: [...lists.ages],
        bigs: [...lists.bigs],
        prices: [...lists.prices],
        days: [...lists.days],
        roles: [...lists.roles],
        nick: null,
        by: "desc",
        take: 3,
        skip: 0,
        ...(given as object),
      }) as never
  );
  read(
    "identifiers",
    {
      id: "string",
      ids: "string[]",
      external: "string",
      externals: "string[]",
    },
    ({ id, ids, external, externals }) =>
      db.author.findMany({
        select: { id: true, external: true },
        where: {
          OR: [
            { id },
            { id: { in: ids } },
            { external },
            { external: { in: externals } },
            { managerId: id },
          ],
        },
        orderBy: byId,
      }),
    [
      {
        id: ulid(0).toLowerCase(),
        ids: [],
        external: uuid(3),
        externals: [],
      },
      {
        id: ulid(9),
        ids: [ulid(1), ulid(2)],
        external: uuid(9),
        externals: [uuid(4).toUpperCase()],
      },
    ]
  );
  read(
    "list columns",
    {
      tag: "string",
      every: "string[]",
      some: "string[]?",
      whole: "string[]",
    },
    ({ tag, every, some, whole }) =>
      db.author.findMany({
        select: { id: true, tags: true },
        where: {
          OR: [
            { tags: { has: tag } },
            { tags: { hasEvery: every, hasSome: some } },
            { tags: { equals: whole } },
          ],
        },
        orderBy: byId,
      }),
    [
      { tag: "t1", every: ["red", "t3"], whole: [] },
      { tag: "none", every: [], some: ["t5"], whole: ["red", "t1"] },
      { tag: "none", every: ["red"], some: [], whole: ["none"] },
    ]
  );

  read(
    "equalities of one column under OR",
    { one: "string", other: "string", age: "int" },
    ({ one, other, age }) =>
      db.author.findMany({
        select,
        where: {
          OR: [{ name: one }, { name: other }, { name: "Zoé" }],
          NOT: { OR: [{ age }, { age: 50 }] },
        },
        orderBy: byId,
      }),
    [
      { one: "Ada", other: "ada", age: 50 },
      { one: "Eve", other: "none", age: 30 },
    ]
  );

  const has = <const TShape extends InputShape>(
    name: string,
    shape: TShape,
    where: (
      args: ProgramValues<TShape>
    ) => NonNullable<NonNullable<Parameters<typeof db.kit.count>[0]>["where"]>,
    calls: readonly ProgramValues<TShape>[]
  ) =>
    read(
      `lists of ${name}`,
      shape,
      (args) => db.kit.findMany({ where: where(args), orderBy: { id: "asc" } }),
      calls
    );
  has(
    "ints",
    { one: "int", some: "int[]", whole: "int[]" },
    ({ one, some, whole }) => ({
      OR: [
        { ints: { has: one } },
        { ints: { hasSome: some } },
        { ints: { equals: whole } },
      ],
    }),
    [
      { one: 1, some: [], whole: [3, 7] },
      { one: 0, some: [2, 3], whole: [] },
    ]
  );
  has(
    "bigints",
    { one: "bigint", every: "bigint[]" },
    ({ one, every }) => ({
      bigs: { has: one, hasEvery: every },
    }),
    [
      { one: 9_007_199_254_740_993n, every: [2n] },
      { one: 1n, every: [] },
      { one: 9_007_199_254_740_992n, every: [] },
    ]
  );
  has(
    "decimals",
    { one: "decimal", some: "decimal[]" },
    ({ one, some }) => ({ prices: { has: one, hasSome: some } }),
    [
      { one: "7.25", some: ["1.5", "2.50"] },
      { one: "1.5", some: ["9"] },
    ]
  );
  has(
    "enums",
    {
      one: { type: "enum", values: ["editor"] },
      whole: { type: "enum", values: ["admin", "editor"], list: true },
    },
    ({ one, whole }) => ({
      OR: [{ roles: { has: one } }, { roles: { equals: whole } }],
    }),
    [
      { one: "editor", whole: [] },
      { one: "editor", whole: ["admin"] },
    ]
  );
  has(
    "instants, identifiers and booleans",
    {
      at: "dateTime",
      refs: "string[]",
      flag: "boolean",
    },
    ({ at, refs, flag }) => ({
      OR: [
        { instants: { has: at } },
        { refs: { hasSome: refs } },
        { flags: { has: flag } },
      ],
    }),
    [
      { at: instant(1), refs: [], flag: true },
      { at: "2020-01-01T00:00:00.000Z", refs: [uuid(3)], flag: true },
    ]
  );
  read(
    "one instant, stored several ways",
    {
      at: "dateTime",
      ats: "dateTime[]",
      time: "time",
    },
    ({ at, ats, time }) =>
      db.kit.findMany({
        where: {
          OR: [
            { epoch: { gt: at }, julian: { gte: at } },
            { epoch: { in: ats } },
            { julian: { in: ats }, zoned: time },
          ],
        },
        orderBy: { id: "asc" },
      }),
    [
      { at: instant(2), ats: [], time: "01:15:00" },
      { at: instant(9), ats: [instant(1), instant(2)], time: "02:15:00" },
    ]
  );
  read(
    "a document",
    { level: "json", whole: "json" },
    ({ level, whole }) =>
      db.author.findMany({
        select: { id: true, meta: true },
        where: {
          OR: [
            { meta: { path: ["level"], equals: level } },
            { meta: { not: { equals: whole } } },
          ],
        },
        orderBy: byId,
      }),
    [
      { level: 3, whole: { level: 1, tags: ["x", 1] } },
      { level: "3", whole: [] },
    ]
  );
  read(
    "quantifiers over one relation",
    {
      views: "int?",
      title: "string?",
      body: "string | null",
    },
    ({ views, title, body }) =>
      db.author.findMany({
        select,
        where: {
          OR: [{ posts: { some: { views } } }, { posts: { some: { title } } }],
          AND: [{ posts: { none: { body } } }, { posts: { none: { title } } }],
        },
        orderBy: byId,
      }),
    [
      { body: "none" },
      { body: "none", views: 2, title: "Post 2" },
      { body: null, title: "Post 1" },
      { body: "Body 1", title: "Post 9", views: 0 },
    ]
  );

  read(
    "beside constants",
    { age: "int", big: "bigint" },
    ({ age, big }) =>
      db.author.findMany({
        select,
        where: {
          age: { gte: age, not: 40 },
          OR: [
            { big: { gt: big, lt: 9_007_199_254_740_996n } },
            { active: true, createdAt: { lt: at } },
            { avatar: new Uint8Array([3, 255]), bornOn: { gt: "1990-01-01" } },
            { meta: { equals: { level: 1, tags: ["x", 1] } } },
            { price: { in: ["10.25", "50.25"] }, name: { in: ["ada", "x"] } },
            { external: { in: [uuid(5)] }, wakes: "08:30:00" },
          ],
        },
        orderBy: byId,
      }),
    [
      { age: 20, big: 9_007_199_254_740_994n },
      { age: 30, big: 9_007_199_254_740_999n },
    ]
  );

  // Text, whose patterns are no pattern to the caller.
  read(
    "text operators",
    { has: "string", start: "string", end: "string" },
    ({ has, start, end }) =>
      db.author.findMany({
        select,
        where: {
          OR: [
            { name: { contains: has } },
            { name: { startsWith: start } },
            { name: { endsWith: end } },
          ],
        },
        orderBy: byId,
      }),
    [
      { has: "%", start: "a", end: "b" },
      { has: "_\\", start: "100%", end: "é" },
      { has: "a", start: "A%", end: "*" },
      { has: "zz", start: "", end: "zz" },
    ]
  );
  read(
    "insensitive text",
    {
      has: "string?",
      start: "string?",
      end: "string?",
      equals: "string?",
    },
    ({ has, start, end, equals }) =>
      db.author.findMany({
        select,
        where: {
          AND: [
            { name: { contains: has, mode: "insensitive" } },
            { name: { startsWith: start, mode: "insensitive" } },
            { name: { endsWith: end, mode: "insensitive" } },
            { name: { equals, mode: "insensitive" } },
          ],
        },
        orderBy: byId,
      }),
    [{}, { has: "D", start: "a" }, { end: "A" }, { equals: "ADA" }],
    ({ has, start, end, equals }) =>
      db.author.findMany({
        select,
        where: {
          AND: [
            has === undefined
              ? {}
              : { name: { contains: has, mode: "insensitive" } },
            start === undefined
              ? {}
              : { name: { startsWith: start, mode: "insensitive" } },
            end === undefined
              ? {}
              : { name: { endsWith: end, mode: "insensitive" } },
            equals === undefined
              ? {}
              : { name: { equals, mode: "insensitive" } },
          ],
        },
        orderBy: byId,
      })
  );

  // Lists, empty and not.
  read(
    "in and notIn",
    {
      names: "string[]?",
      ages: "int[]",
      not: "int[]",
    },
    ({ names, ages, not }) =>
      db.author.findMany({
        select,
        where: {
          name: names && { in: names },
          OR: [{ age: { in: ages } }, { age: { notIn: not } }],
        },
        orderBy: byId,
      }),
    [
      { ages: [20], not: [20, 30, 40] },
      { ages: [], not: [] },
      { names: [], ages: [20], not: [] },
      { names: ["Ada", "Bob"], ages: [40], not: [40] },
    ]
  );

  // Null, absent, and what a filter that says nothing means where it stands.
  read(
    "nullable",
    {
      nick: "string | null",
      not: "string | null?",
    },
    ({ nick, not }) =>
      db.author.findMany({
        select: { id: true, nick: true },
        where: { OR: [{ nick }, { nick: { not } }] },
        orderBy: byId,
      }),
    [
      { nick: null },
      { nick: "n1" },
      { nick: "n1", not: null },
      { nick: null, not: "n3" },
    ],
    ({ nick, not }) =>
      db.author.findMany({
        select: { id: true, nick: true },
        where: {
          OR: [{ nick }, not === undefined ? {} : { nick: { not } }],
        },
        orderBy: byId,
      })
  );
  const maybe = {
    name: "string?",
    age: "int?",
  } as const;
  const some = [
    {},
    { name: "Ada" },
    { age: 20 },
    { name: "Bob", age: 40 },
    { name: "Bob", age: 20 },
  ];
  read(
    "optional under OR",
    maybe,
    ({ name, age }) =>
      db.author.findMany({
        select,
        where: { OR: [{ name }, { age }] },
        orderBy: byId,
      }),
    some
  );
  read(
    "optional under OR beside a constant",
    maybe,
    ({ name, age }) =>
      db.author.findMany({
        select,
        where: { OR: [{ name, age }, { score: 4.5 }, {}] },
        orderBy: byId,
      }),
    some
  );
  read(
    "optional under NOT",
    maybe,
    ({ name, age }) =>
      db.author.findMany({
        select,
        where: { NOT: [{ name }, { age }] },
        orderBy: byId,
      }),
    some
  );
  read(
    "optional under one NOT",
    maybe,
    ({ name, age }) =>
      db.author.findMany({
        select,
        where: { NOT: { name, OR: [{ age }, { NOT: { age } }] } },
        orderBy: byId,
      }),
    some
  );
  read(
    "optional under AND under OR",
    maybe,
    ({ name, age }) =>
      db.author.findMany({
        select,
        where: {
          OR: [{ AND: [{ name }, { NOT: { age } }] }, { NOT: { name } }],
        },
        orderBy: byId,
      }),
    some
  );
  const views = { views: "int?" } as const;
  const viewed = [{}, { views: 1 }, { views: 99 }];
  const named = { name: "string?" } as const;
  const managed = [{}, { name: "Ada" }, { name: "none" }];
  read(
    "optional in some",
    views,
    ({ views }) =>
      db.author.findMany({
        select,
        where: { posts: { some: { views } } },
        orderBy: byId,
      }),
    viewed
  );
  read(
    "optional in every",
    views,
    ({ views }) =>
      db.author.findMany({
        select,
        where: { posts: { every: { views } } },
        orderBy: byId,
      }),
    viewed
  );
  read(
    "optional in none",
    views,
    ({ views }) =>
      db.author.findMany({
        select,
        where: { posts: { none: { views } } },
        orderBy: byId,
      }),
    viewed
  );
  read(
    "optional in is",
    named,
    ({ name }) =>
      db.author.findMany({
        select,
        where: { manager: { is: { name } } },
        orderBy: byId,
      }),
    managed
  );
  read(
    "optional in isNot",
    named,
    ({ name }) =>
      db.author.findMany({
        select,
        where: { manager: { isNot: { name } } },
        orderBy: byId,
      }),
    managed
  );

  read(
    "relations joined by an optional",
    { name: "string?", views: "int?" },
    ({ name, views }) =>
      db.author.findMany({
        select,
        where: {
          OR: [
            { manager: { is: { name } }, age: 20 },
            { NOT: { posts: { some: { views } } } },
            { posts: { some: { author: { name }, views: { gt: views } } } },
          ],
        },
        orderBy: byId,
      }),
    [{ views: 0 }, { name: "Ada", views: 2 }]
  );

  // Order and window.
  read(
    "variable order",
    { age: "order", name: "order?" },
    ({ age, name }) =>
      db.author.findMany({ select, orderBy: [{ age }, { name }] }),
    [
      { age: "asc" },
      { age: "desc" },
      { age: "asc", name: "desc" },
      { age: "desc", name: "asc" },
    ]
  );
  read(
    "one direction for two fields",
    { order: "order" },
    ({ order }) =>
      db.author.findMany({
        select,
        orderBy: [{ age: order }, { name: order }],
      }),
    [{ order: "asc" }, { order: "desc" }]
  );
  read(
    "order by nulls and by relations",
    {
      nick: "order",
      manager: "order",
      posts: "order",
    },
    ({ nick, manager, posts }) =>
      db.author.findMany({
        select,
        orderBy: [
          { posts: { _count: posts } },
          { manager: { score: manager } },
          { nick: { sort: nick, nulls: "last" } },
        ],
      }),
    [
      { nick: "desc", manager: "asc", posts: "asc" },
      { nick: "asc", manager: "desc", posts: "desc" },
    ]
  );
  read(
    "take and skip",
    { take: "int?", skip: "int?" },
    ({ take, skip }) =>
      db.author.findMany({
        select,
        where: { age: { lte: 40 } },
        orderBy: { age: "desc" },
        take,
        skip,
      }),
    [
      {},
      { take: 0 },
      { take: 2 },
      { take: -2 },
      { skip: 4 },
      { take: 2, skip: 1 },
      { take: -3, skip: 2 },
      { take: 99 },
    ]
  );
  read(
    "take turning a variable order",
    { take: "int", age: "order?" },
    ({ take, age }) => db.author.findMany({ select, orderBy: { age }, take }),
    [
      { take: 3 },
      { take: -3 },
      { take: 3, age: "desc" },
      { take: -3, age: "desc" },
    ]
  );
  read(
    "skip alone, beside a distinct",
    { skip: "int" },
    ({ skip }) =>
      db.author.findMany({
        select: { age: true },
        distinct: ["age"],
        orderBy: { age: "asc" },
        skip,
      }),
    [{ skip: 0 }, { skip: 2 }]
  );
  read(
    "cursor",
    { after: "string", name: "string?" },
    ({ after, name }) =>
      db.author.findMany({
        select,
        where: { name },
        cursor: { id: after },
        orderBy: [{ age: "asc" }, { id: "desc" }],
        take: 3,
        skip: 1,
      }),
    [{ after: ulid(1) }, { after: ulid(8) }, { after: ulid(0), name: "Bob" }]
  );
  read(
    "a cursor's own skip",
    { external: "string", skip: "int" },
    ({ external, skip }) =>
      db.author.findMany({ select, cursor: { external }, skip, take: -2 }),
    [
      { external: uuid(4), skip: 0 },
      { external: uuid(4), skip: 1 },
    ]
  );

  // Relations read beside their rows.
  read(
    "relations",
    {
      title: "string?",
      posts: "int?",
      from: "int?",
      comments: "int",
      order: "order?",
    },
    ({ title, posts, from, comments, order }) =>
      db.author.findMany({
        select: {
          id: true,
          manager: { select: { name: true } },
          posts: {
            where: { title: { contains: title } },
            orderBy: { views: order },
            take: posts,
            skip: from,
            include: {
              comments: { take: comments, orderBy: { text: "asc" } },
            },
          },
        },
        orderBy: byId,
      }),
    [
      { comments: 1 },
      { comments: -1, posts: 2 },
      { comments: 5, posts: -2, order: "desc" },
      { comments: 0, posts: -1, from: 1, title: "1" },
    ],
    ({ title, posts, from, comments, order }) =>
      db.author.findMany({
        select: {
          id: true,
          manager: { select: { name: true } },
          posts: {
            where: title === undefined ? {} : { title: { contains: title } },
            orderBy: { views: order },
            take: posts,
            skip: from,
            include: {
              comments: { take: comments, orderBy: { text: "asc" } },
            },
          },
        },
        orderBy: byId,
      })
  );
  read(
    "counted relations",
    { views: "int?" },
    ({ views }) =>
      db.author.findMany({
        select: {
          id: true,
          _count: { select: { posts: { where: { views } }, reports: true } },
        },
        orderBy: byId,
      }),
    viewed
  );
  read(
    "polymorphic",
    { title: "string?", notes: "int" },
    ({ title, notes }) =>
      db.note.findMany({
        where: { subject: { type: "post", is: { title } } },
        include: { subject: true },
        orderBy: byId,
        take: notes,
      }),
    [{ notes: 5 }, { notes: -1 }, { notes: 5, title: "Post 3" }]
  );
  read(
    "polymorphic, from its target",
    { text: "string", take: "int" },
    ({ text, take }) =>
      db.post.findMany({
        select: { id: true, notes: { where: { text }, take } },
        where: { id: { lte: 3 } },
        orderBy: byId,
      }),
    [
      { text: "Note 1", take: 1 },
      { text: "Note 3", take: -1 },
    ]
  );
  read(
    "polymorphic, several",
    { posts: "int", videos: "int?" },
    ({ posts, videos }) =>
      db.shelf.findMany({
        include: {
          items: {
            variants: {
              post: { take: posts, select: { title: true } },
              video: { skip: videos },
            },
          },
        },
      }),
    [{ posts: 2 }, { posts: -2, videos: 1 }]
  );
  read(
    "recursive",
    { name: "string", below: "string?" },
    ({ name, below }) =>
      db.author.findMany({
        select: { id: true, reports: { select, recurse: true } },
        where: {
          name,
          reports: { recurse: { depth: 5 }, some: { name: below } },
        },
        orderBy: byId,
      }),
    [{ name: "Ada" }, { name: "Ada", below: "Eve" }, { name: "Eve" }]
  );

  // One row.
  const id = { id: "string" } as const;
  const known = [{ id: ulid(2) }, { id: ulid(9) }];
  read(
    "findUnique",
    id,
    ({ id }) => db.author.findUnique({ where: { id } }),
    known
  );
  read(
    "findUniqueOrThrow",
    id,
    ({ id }) => db.author.findUniqueOrThrow({ where: { id }, select }),
    known
  );
  read(
    "findUnique by a compound key",
    {
      authorId: "string",
      title: "string",
      views: "int?",
    },
    ({ authorId, title, views }) =>
      db.post.findUnique({
        where: { authorId_title: { authorId, title }, views },
      }),
    [
      { authorId: ulid(0), title: "Post 1" },
      { authorId: ulid(0), title: "Post 1", views: 3 },
      { authorId: ulid(0), title: "Post 2" },
    ]
  );
  read(
    "findFirst",
    { age: "int", order: "order", skip: "int?" },
    ({ age, order, skip }) =>
      db.author.findFirst({
        select,
        where: { age },
        orderBy: { score: order },
        skip,
      }),
    [
      { age: 20, order: "asc" },
      { age: 20, order: "desc" },
      { age: 20, order: "asc", skip: 1 },
      { age: 99, order: "asc" },
    ]
  );
  read(
    "findFirstOrThrow",
    { age: "int" },
    ({ age }) => db.author.findFirstOrThrow({ select, where: { age } }),
    [{ age: 30 }, { age: 99 }]
  );

  // What is computed over rows.
  read(
    "count",
    {
      age: "int?",
      take: "int?",
      skip: "int?",
    },
    ({ age, take, skip }) => db.author.count({ where: { age }, take, skip }),
    [{}, { age: 20 }, { take: 2 }, { skip: 5 }, { age: 99 }]
  );
  read(
    "count of fields",
    { age: "int?" },
    ({ age }) =>
      db.author.count({ where: { age }, select: { _all: true, nick: true } }),
    [{}, { age: 20 }, { age: 99 }]
  );
  read(
    "exist",
    { name: "string?" },
    ({ name }) => db.author.exist({ where: { name } }),
    [{}, { name: "Ada" }, { name: "none" }]
  );
  read(
    "aggregate",
    {
      age: "int?",
      take: "int?",
      order: "order",
    },
    ({ age, take, order }) =>
      db.author.aggregate({
        where: { age },
        orderBy: { score: order },
        take,
        _count: true,
        _sum: { age: true, score: true, big: true, price: true },
        _avg: { age: true, price: true },
        _min: { createdAt: true, name: true, bornOn: true },
        _max: { rate: true, big: true, id: true },
      }),
    [
      { order: "asc" },
      { order: "asc", take: 2 },
      { order: "desc", take: 2 },
      { order: "desc", take: -2 },
      { order: "asc", age: 99 },
    ]
  );
  read(
    "groupBy",
    {
      name: "string?",
      count: "int?",
      total: "decimal?",
      mean: "number?",
      least: "string",
      order: "order?",
      most: "order",
      take: "int?",
      skip: "int?",
    },
    ({ name, count, total, mean, least, order, most, take, skip }) =>
      db.author.groupBy({
        by: ["age"],
        where: { name: { not: name } },
        having: {
          age: { _count: { gte: count }, _avg: { lt: mean } },
          price: { _sum: { gt: total } },
          name: { _min: { gt: least } },
        },
        orderBy: [{ _sum: { score: most } }, { age: order }],
        take,
        skip,
        _count: true,
        _sum: { price: true },
      }),
    [
      { most: "asc", least: "" },
      { most: "desc", least: "", name: "Ada", count: 2 },
      { most: "asc", least: "", total: "50.5" },
      { most: "asc", mean: 35.5, least: "Aa" },
      { most: "desc", least: "", take: 1, skip: 1, order: "desc" },
    ],
    ({ name, count, total, mean, least, order, most, take, skip }) =>
      db.author.groupBy({
        by: ["age"],
        where: name === undefined ? {} : { name: { not: name } },
        having: {
          AND: [
            count === undefined ? {} : { age: { _count: { gte: count } } },
            mean === undefined ? {} : { age: { _avg: { lt: mean } } },
            total === undefined ? {} : { price: { _sum: { gt: total } } },
            { name: { _min: { gt: least } } },
          ],
        },
        orderBy: [{ _sum: { score: most } }, { age: order }],
        take,
        skip,
        _count: true,
        _sum: { price: true },
      })
  );
  read(
    "groupBy, in a fixed order",
    { mean: "decimal" },
    ({ mean }) =>
      db.author.groupBy({
        by: ["role"],
        having: { price: { _avg: { gte: mean } }, role: { not: "viewer" } },
        orderBy: { role: "asc" },
        _avg: { price: true },
      }),
    [{ mean: "0" }, { mean: "20.25" }]
  );
  return cases;
}
