/** What a plan says it touches, its fingerprints, and what a check reads in them. */
import { createClient } from "@client/client";
import { defaultOmit } from "@client/default-omit-extension";
import { D1Driver } from "@drivers/d1";
import type { AnyDriver } from "@drivers/exports";
import { MySQL2Driver } from "@drivers/mysql2";
import { PgDriver } from "@drivers/pg";
import { SQLite3Driver } from "@drivers/sqlite3";
import { UnsupportedOperationError } from "@errors";
import { arg, args, bound, defaults, extension, rule } from "@extensions";
import { computed, stored } from "@extensions/values";
import { s } from "@schema";
import { DbNull } from "@schema/json-null";
import { PG } from "@schema/scalars/native-types";
import { sql } from "@sql";
import { ordering } from "@src/ordering";
import { permissions } from "@src/permissions";
import { checkPrograms, define } from "@src/program";
import { asData, hashOf } from "@src/program/fingerprint";
import { softDelete } from "@src/soft-delete";
import { v } from "@validation/primitives/v";
import Database from "better-sqlite3";
import { describe, expect, test } from "vitest";

const HASH = /^[0-9a-f]{64}$/;
const Actor = v.object({ userId: v.string() });
const mine = { id: { actor: "userId" } } as const;

const DRIVERS = {
  sqlite: () => new SQLite3Driver({ client: new Database(":memory:") }),
  // Neither is connected to: a program is compiled without its database.
  d1: () => new D1Driver({ database: {} as never }),
  pg: () => new PgDriver({ databaseUrl: "postgresql://127.0.0.1:1/none" }),
};

/** What an edit may put in place of a scalar, a relation or a view. */
const PIECES = {
  email: () => s.string().unique(),
  nick: () => s.string(),
  price: () => s.decimal({ precision: 10, scale: 2 }),
  role: () => s.enum(["admin", "editor"]),
  code: () => s.string().default(() => "x"),
  key: () => s.string(),
  onDelete: () => "restrict" as "restrict" | "cascade",
  sees: () => ({ role: "admin" as "admin" | "editor" }),
  // Of a model the programs below do not all touch.
  body: () => s.string().default(() => "x"),
};
type Edit = { readonly [K in keyof typeof PIECES]?: () => unknown };

function worldOf(edit: Edit = {}, driver: AnyDriver = DRIVERS.sqlite()) {
  const pieces = { ...PIECES, ...(edit as Partial<typeof PIECES>) };
  const user = s
    .model({
      id: s.string().id(),
      email: pieces.email(),
      nick: pieces.nick(),
      price: pieces.price(),
      role: pieces.role(),
      code: pieces.code(),
      orgKey: s.string(),
      deletedAt: s.dateTime().nullable(),
      deletedBy: s.string().nullable(),
      posts: s.toMany(() => post),
      teams: s.toMany(() => team),
    })
    .map("users");
  const post = s
    .model({
      id: s.int().id().increment(),
      title: pieces.key(),
      userId: s.string(),
      user: s
        .toOne(() => user)
        .fields("userId")
        .references("id")
        .onDelete(pieces.onDelete()),
    })
    .map("posts");
  const team = s
    .model({
      id: s.string().id(),
      name: s.string(),
      users: s.toMany(() => user),
    })
    .map("teams");
  const seat = s
    .model({ row: s.int(), place: s.int(), taken: s.boolean() })
    .id(["row", "place"])
    .map("seats");
  const note = s
    .model({ id: s.string().id(), body: pieces.body(), hidden: s.string() })
    .map("notes");
  const staff = s
    .view(() => user, {
      where: pieces.sees(),
      select: { id: true, email: true },
    })
    .map("staff");
  return createClient({
    driver,
    schema: { user, post, team, seat, note, staff },
  });
}
type World = ReturnType<typeof worldOf>;
/** What a user is created with, beside its key. */
const person = {
  email: "e",
  nick: "n",
  code: "c",
  price: "1",
  role: "admin",
  orgKey: "o",
} as const;
const hide = { user: { deletedAt: "deletedAt" } } as const;

describe.each([
  "sqlite",
  "d1",
  "pg",
] as const)("the tables of a plan, on %s", (name) => {
  const db = worldOf({}, DRIVERS[name]());
  const governed = db.$extends(
    permissions({
      actor: Actor,
      models: {
        post: { read: { $exists: { team: { name: { actor: "userId" } } } } },
      },
    })
  );
  const soft = db.$extends(softDelete({ models: hide }));
  const id = { id: "string" } as const;

  test.each([
    [
      "one table",
      define(db, { input: id }, ({ db, input }) =>
        db.user.findUnique({ where: input })
      ),
      ["users"],
      [],
    ],
    [
      "a relation",
      define(db, { input: id }, ({ db, input }) =>
        db.user.findUnique({ where: input, include: { posts: true } })
      ),
      ["posts", "users"],
      [],
    ],
    [
      "a relation filtered by",
      define(db, { input: { nick: "string" } }, ({ db, input }) =>
        db.post.findMany({ where: { user: input } })
      ),
      ["posts", "users"],
      [],
    ],
    [
      "a junction",
      define(db, { input: { name: "string" } }, ({ db, input }) =>
        db.user.findMany({ where: { teams: { some: input } } })
      ),
      ["team_user", "teams", "users"],
      [],
    ],
    [
      "a view",
      define(db, { input: id }, ({ db, input }) =>
        db.staff.findMany({ where: input })
      ),
      ["staff"],
      [],
    ],
    [
      "a table a rule asks",
      define(governed, { input: { title: "string" } }, ({ input }) =>
        governed.post.findMany({ where: input })
      ),
      ["posts", "teams"],
      [],
    ],
    // What reads the row a step need not answer is no statement of it.
    [
      "an unread create",
      define(db, { input: id }, ({ db, input, step }) => {
        step(db.team.create({ data: { id: input.id, name: "a" } }));
      }),
      [],
      ["teams"],
    ],
    [
      "an update",
      define(db, { input: id }, ({ db, input }) =>
        db.user.update({ where: input, data: { nick: "a" } })
      ),
      ["users"],
      ["users"],
    ],
    [
      "an update of nothing",
      define(db, { input: id }, ({ db, input, step }) => {
        step(db.user.update({ where: { id: input.id }, data: {} }));
      }),
      ["users"],
      [],
    ],
    [
      "a delete",
      define(db, { input: id }, ({ db, input }) =>
        db.team.delete({ where: input })
      ),
      ["teams"],
      ["teams"],
    ],
    [
      "a delete that hides",
      define(soft, { input: id }, ({ input }) =>
        soft.user.delete({ where: input })
      ),
      ["posts", "users"],
      ["users"],
    ],
    [
      "an upsert",
      define(db, { input: id }, ({ db, input }) =>
        db.team.upsert({
          where: { id: input.id },
          create: { id: input.id, name: "a" },
          update: { name: "b" },
        })
      ),
      ["teams"],
      ["teams"],
    ],
    [
      "a nested create",
      define(db, { input: id }, ({ db, input, step }) => {
        step(
          db.user.create({
            data: {
              ...person,
              id: input.id,
              posts: { create: [{ title: "t" }] },
            },
          })
        );
      }),
      [],
      ["posts", "users"],
    ],
    [
      "a connect",
      define(db, { input: id }, ({ db, input, step }) => {
        step(
          db.user.update({
            where: { id: input.id },
            data: { teams: { connect: { id: "t" } } },
          })
        );
      }),
      ["teams", "users"],
      ["team_user"],
    ],
    [
      "a disconnect",
      define(db, { input: id }, ({ db, input, step }) => {
        step(
          db.user.update({
            where: { id: input.id },
            data: { teams: { disconnect: { id: "t" } } },
          })
        );
      }),
      ["team_user", "teams", "users"],
      ["team_user"],
    ],
    [
      "several steps",
      define(db, { input: id }, ({ db, input, step }) => {
        const { nick } = step(
          db.user.update({ where: { id: input.id }, data: { nick: "a" } })
        );
        step(db.post.deleteMany({ where: { title: nick } }));
        step(db.team.create({ data: { id: "t", name: nick } }));
      }),
      ["posts", "users"],
      ["posts", "teams", "users"],
    ],
  ])("%s", (_, program, read, write) => {
    expect(program.plan.tables).toEqual({ read, write });
  });
});

test("what reads back a row that nobody asks for is no table read", () => {
  // MySQL answers no row it writes, so the engine would ask for it again.
  const driver = new MySQL2Driver({ databaseUrl: "mysql://127.0.0.1:1/none" });
  const db = worldOf({}, driver);
  const team = { create: { id: "t", name: "a" } };
  const { tables } = define(
    db,
    { input: { id: "string" } },
    ({ db, input, step }) => {
      step(db.user.create({ data: { ...person, id: input.id, teams: team } }));
    }
  ).plan;
  expect(tables).toEqual({ read: [], write: ["team_user", "teams", "users"] });
});

/** Programs of one table, of a relation, of a view, and of another model. */
const people = (db: World) =>
  define(db, { input: { nick: "string" } }, ({ db, input }) =>
    db.user.findMany({ where: input })
  );
const posts = (db: World) =>
  define(db, { input: { title: "string" } }, ({ db, input }) =>
    db.post.findMany({ where: input, include: { user: true } })
  );
const staff = (db: World) =>
  define(db, { input: { email: "string" } }, ({ db, input }) =>
    db.staff.findMany({ where: input })
  );
const notes = (db: World) =>
  define(db, { input: { body: "string" } }, ({ db, input }) =>
    db.note.findMany({ where: input })
  );
const seats = (db: World) =>
  define(db, { input: { row: "int" } }, ({ db, input }) =>
    db.seat.findMany({ where: input })
  );
const catalog = { people, posts, staff, notes, seats };
type Name = keyof typeof catalog;
const NAMES = Object.keys(catalog) as Name[];

const plansOf = (db: World) =>
  checkPrograms(db, catalog).entries.map((entry) => {
    if (entry.status === "broken") throw entry.error;
    return entry.plan;
  });

/** The programs whose `hash` is not the same over both clients. */
const differing = (
  before: World,
  after: World,
  hash: "schemaHash" | "rulesHash"
) => {
  const edited = plansOf(after);
  return plansOf(before).flatMap((plan, index) =>
    plan[hash] === edited[index]![hash] ? [] : [NAMES[index]]
  );
};

/** A client whose operations say what `config` does where their caller does not. */
const says = (config: object) => (db: World) =>
  db.$extends(extension("house", defaults(config))) as unknown as World;

describe("the fingerprints of a plan", () => {
  test("are hashes, the same each time it is compiled", () => {
    const [first, again] = [plansOf(worldOf()), plansOf(worldOf())];
    expect(again).toEqual(first);
    for (const { id, schemaHash, rulesHash } of first)
      for (const hash of [id, schemaHash, rulesHash])
        expect(hash).toMatch(HASH);
    expect(new Set(first.map(({ id }) => id)).size).toBe(NAMES.length);
  });

  test.each<[string, Edit, Name[]]>([
    ["nothing", {}, []],
    [
      "the name of a column",
      { nick: () => s.string().map("nickname") },
      ["people", "posts"],
    ],
    [
      "whether it is nullable",
      { nick: () => s.string().nullable() },
      ["people", "posts"],
    ],
    [
      "its native type",
      { nick: () => s.string(PG.STRING.VARCHAR(9)) },
      ["people", "posts"],
    ],
    [
      "its precision",
      { price: () => s.decimal({ precision: 12, scale: 2 }) },
      ["people", "posts"],
    ],
    [
      "the values of an enum",
      { role: () => s.enum(["admin", "editor", "guest"]) },
      ["people", "posts"],
    ],
    [
      "a default that is a function",
      { code: () => s.string().default(() => "y") },
      ["people", "posts"],
    ],
    ["a generator", { code: () => s.string().ulid() }, ["people", "posts"]],
    ["a relation", { onDelete: () => "cascade" }, ["people", "posts", "staff"]],
    ["the rows of a view", { sees: () => ({ role: "editor" }) }, ["staff"]],
    ["another model", { body: () => s.string().default(() => "y") }, ["notes"]],
  ])("of the schema, by %s", (_, edit, expected) => {
    expect(differing(worldOf(), worldOf(edit), "schemaHash")).toEqual(expected);
    expect(differing(worldOf(), worldOf(edit), "rulesHash")).toEqual([]);
  });

  // A policy each row of the table below writes its own way.
  const ruled = permissions as unknown as (
    config: object
  ) => ReturnType<typeof defaultOmit>;
  const reads =
    (
      user: object,
      note: object = {},
      fields?: object,
      edit: object = { nick: "boss" }
    ) =>
    (db: World) =>
      db.$extends(
        ruled({
          actor: Actor,
          models: {
            user: {
              actions: { read: [], edit: ["read"] },
              operations: { update: "edit" },
              read: user,
              edit,
              fields,
            },
            note: { read: note },
            post: { read: {} },
            staff: { read: {} },
            seat: { read: {} },
          },
        })
      ) as unknown as World;
  const hides = (models: object) => (db: World) =>
    db.$extends(softDelete({ models, actorId: "sys" })) as unknown as World;
  const omits = (config: object) => (db: World) =>
    db.$extends(defaultOmit(config)) as unknown as World;
  const none = (db: World) => db;
  const ones = () => ["1"];
  const twos = () => ["2"];
  const keeps = { code: stored() };
  const orders = (post: object) => (db: World) =>
    db.$extends(ordering({ post } as never) as never) as unknown as World;
  /** A client whose users are read by the role its server gives. */
  const reading = (who: unknown) => (db: World) =>
    db.$extends(
      extension(
        "house",
        args({ who: bound(who as never).required() }),
        rule({
          user: { read: { where: { nick: arg("who", "role" as never) } } },
        } as never)
      )
    ) as unknown as World;

  test.each<[string, (db: World) => World, (db: World) => World, Name[]]>([
    ["no rule", none, none, []],
    ["the same policy", reads(mine), reads(mine), []],
    [
      "a policy",
      reads(mine),
      reads({ email: { actor: "userId" } }),
      ["people", "posts"],
    ],
    [
      "what a policy asks of another table",
      reads({ $exists: { team: { name: { actor: "userId" } } } }),
      reads({ $exists: { team: { id: { actor: "userId" } } } }),
      ["people", "posts"],
    ],
    [
      "a constant of a policy",
      reads({ OR: [mine, { price: { gt: "1.00" } }] }),
      reads({ OR: [mine, { price: { gt: "2.00" } }] }),
      ["people", "posts"],
    ],
    [
      "who may read a field",
      reads(mine, {}, { price: { read: "edit" } }),
      reads(mine, {}, { nick: { read: "edit" } }),
      ["people", "posts"],
    ],
    [
      "who may write, which no program of these does",
      reads(mine, {}, undefined, mine),
      reads(mine, {}, undefined, { nick: "a" }),
      ["people", "posts"],
    ],
    [
      "the policy of another model",
      reads(mine),
      reads(mine, { hidden: "no" }),
      ["notes"],
    ],
    [
      "a delete that hides",
      hides(hide),
      hides({ user: { deletedAt: "deletedAt", deletedBy: "deletedBy" } }),
      ["people", "posts"],
    ],
    [
      "a field left out",
      omits({ user: { price: true } }),
      omits({ user: { price: true, code: true } }),
      ["people", "posts"],
    ],
    [
      "a field of another model left out",
      omits({ user: { price: true } }),
      omits({ user: { price: true }, note: { hidden: true } }),
      ["notes"],
    ],
    [
      "an order",
      says({ user: { orderBy: [{ nick: "asc" }] } }),
      says({ user: { orderBy: [{ nick: "desc" }] } }),
      ["people", "posts"],
    ],
    [
      "what a create says",
      says({ user: { create: { code: "a" } } }),
      says({ user: { create: { code: "b" } } }),
      ["people", "posts"],
    ],
    // It is of the client, which every program is of.
    ["an extension more", none, omits({}), NAMES],
    [
      "the same instances",
      says({ user: { create: { code: computed(ones) }, update: keeps } }),
      says({ user: { create: { code: computed(ones) }, update: keeps } }),
      [],
    ],
    [
      "what computes a value",
      says({ user: { create: { code: computed(ones) } } }),
      says({ user: { create: { code: computed(twos) } } }),
      ["people", "posts"],
    ],
    [
      "a value kept as stored",
      says({ user: { update: keeps } }),
      says({ user: { update: { code: "x" } } }),
      ["people", "posts"],
    ],
    [
      "what a list is ordered in",
      orders({ key: "title" }),
      orders({ key: "title", within: ["userId"] }),
      ["posts"],
    ],
    // What its server gives is judged whole by every program.
    [
      "the values the server's enum has",
      reading(v.object({ role: v.enum(["a", "b"]) })),
      reading(v.object({ role: v.enum(["a", "b", "c"]) })),
      NAMES,
    ],
    [
      "whether the server gives it each time",
      reading(v.object({ role: v.string() }, { partial: false })),
      reading(v.object({ role: v.string() })),
      NAMES,
    ],
    [
      "whether it may give a null",
      reading(v.object({ role: v.string() })),
      reading(v.object({ role: v.nullable(v.string()) })),
      NAMES,
    ],
  ])("of the rules, by %s", (_, before, after, expected) => {
    const [first, second] = [before(worldOf()), after(worldOf())];
    expect(differing(first, second, "rulesHash")).toEqual(expected);
    expect(differing(first, second, "schemaHash")).toEqual([]);
  });
});

describe("what a fingerprint takes in", () => {
  test("tells apart all it is given", () => {
    class Kept {}
    class Held {
      readonly value: unknown;
      constructor(value: unknown) {
        this.value = value;
      }
    }
    const at = new Date(0);
    const all = [
      {},
      new Kept(),
      new Held(1),
      new Held(new Kept()),
      { value: 1 },
      new Map([["a", 1]]),
      new Map([["a", 2]]),
      new Set(["a"]),
      new Set(["b"]),
      ["a"],
      () => 1,
      () => 2,
      at,
      at.toISOString(),
      new Uint8Array([1]),
      null,
      1n,
      sql`SELECT 1`,
      // A document may look like one.
      { strings: ["SELECT 1"], values: [] },
      DbNull,
      { kind: "DbNull" },
    ].map((each) => hashOf(asData([each])));
    expect(new Set(all).size).toBe(all.length);
  });

  test("a view is taken with the relations its columns keep", () => {
    const user = s
      .model({
        id: s.string().id(),
        nick: s.string(),
        role: s.string(),
        posts: s.toMany(() => post),
      })
      .map("users");
    const post = s
      .model({
        id: s.string().id(),
        title: s.string(),
        userId: s.string(),
        user: s
          .toOne(() => user)
          .fields("userId")
          .references("id"),
      })
      .map("posts");
    const client = () => {
      const schema = {
        user,
        post,
        whole: s.view(() => post, {}).map("wholes"),
        untied: s
          .view(() => post, { select: { id: true, title: true } })
          .map("untied"),
        unkeyed: s.view(() => user, { select: { nick: true } }).map("unkeyed"),
        perUser: s
          .view(() => post, { by: ["userId"], _count: true })
          .map("per_user"),
        perRole: s
          .view(() => user, { by: ["role"], _count: true })
          .map("per_role"),
      };
      return createClient({ schema, driver: DRIVERS.sqlite() });
    };
    const plansOver = (db: ReturnType<typeof client>) =>
      [
        define(db, ({ db }) => db.whole.findMany({ include: { user: true } })),
        define(db, ({ db }) => db.untied.findMany()),
        define(db, ({ db }) => db.unkeyed.findMany()),
        define(db, ({ db }) => db.perUser.findMany()),
        define(db, ({ db }) => db.perRole.findMany()),
      ].map((program) => program.plan);
    const plans = plansOver(client());
    expect(plans.map(({ tables }) => tables.read)).toEqual([
      ["users", "wholes"],
      ["untied"],
      ["unkeyed"],
      ["per_user"],
      ["per_role"],
    ]);
    expect(new Set(plans.map(({ schemaHash }) => schemaHash)).size).toBe(5);
    expect(plansOver(client())).toEqual(plans);
  });

  test("a program's own server input is no rule of its client", () => {
    const db = says({ user: { create: { code: "a" } } })(worldOf());
    const one = define(db, { server: { nick: "string" } }, ({ db, server }) =>
      db.user.findMany({ where: server })
    ).plan;
    const other = define(
      db,
      { server: { nick: { type: "enum", values: ["a"] } } },
      ({ db, server }) => db.user.findMany({ where: server })
    ).plan;
    expect(other.id).not.toBe(one.id);
    expect(other.rulesHash).toBe(one.rulesHash);
  });

  test("a plan is made once, and frozen", () => {
    const program = people(worldOf());
    const compiled = program.plan;
    expect(program.plan).toBe(compiled);
    expect(Object.isFrozen(compiled.tables.read)).toBe(true);
    const { id, schemaHash, rulesHash, tables, ...body } = compiled;
    expect(id).toBe(hashOf(body));
    expect([schemaHash, rulesHash]).toEqual([
      expect.stringMatching(HASH),
      expect.stringMatching(HASH),
    ]);
    expect(tables).toEqual({ read: ["users"], write: [] });
  });
});

describe("a check", () => {
  /** Of a field an edit gives another type. */
  const mailed = (db: World) =>
    define(db, { input: { email: "string" } }, ({ db, input }) =>
      db.user.findMany({ where: input })
    );
  const numbered: Edit = { email: () => s.int().unique() };

  test("with nothing before, says what compiles", () => {
    expect(checkPrograms(worldOf(), { people }).compiles).toBe(true);
    const report = checkPrograms(worldOf(numbered), { people, mailed, notes });
    expect(report.entries.map(({ name, status }) => [name, status])).toEqual([
      ["people", "new"],
      ["mailed", "broken"],
      ["notes", "new"],
    ]);
    const error = expect.any(UnsupportedOperationError);
    expect(report).toMatchObject({
      compiles: false,
      changed: [],
      broken: [{ name: "mailed", status: "broken", error }],
      added: [{ name: "people" }, { name: "notes" }],
      removed: [],
    });
  });

  const house = { user: { create: { code: "a" } } };
  const renamed: Edit = { nick: () => s.string().map("nickname") };
  const previous = JSON.parse(
    JSON.stringify(
      Object.fromEntries(
        plansOf(says(house)(worldOf())).map((plan, index) => [
          NAMES[index],
          plan,
        ])
      )
    )
  );

  test.each<[string, object, Edit, Record<string, unknown>]>([
    ["nothing", house, {}, {}],
    [
      "a default no read says",
      house,
      { code: () => s.string().default(() => "y") },
      { people: ["schema"], posts: ["schema"] },
    ],
    [
      "the name of a column",
      house,
      renamed,
      { people: ["schema", "plan"], posts: ["schema", "plan"] },
    ],
    [
      "what a create says",
      { user: { create: { code: "b" } } },
      {},
      { people: ["rules"], posts: ["rules"] },
    ],
    [
      "an order, and the name of a column",
      { user: { ...house.user, orderBy: [{ nick: "desc" }] } },
      renamed,
      {
        people: ["schema", "rules", "plan"],
        posts: ["schema", "rules", "plan"],
      },
    ],
  ])("says which are not what they were, by %s", (_, rules, edit, expected) => {
    const { compiles, entries, changed, added, removed } = checkPrograms(
      says(rules)(worldOf(edit)),
      catalog,
      previous
    );
    expect(compiles).toBe(true);
    expect([added, removed]).toEqual([[], []]);
    expect(
      Object.fromEntries(changed.map(({ name, reasons }) => [name, reasons]))
    ).toEqual(expected);
    expect(
      entries.flatMap(({ name, status }) =>
        status === "unchanged" ? [name] : []
      )
    ).toEqual(NAMES.filter((name) => !(name in expected)));
  });

  test("tells a program that is new, and one that broke, from what was there", () => {
    const { people: before, notes: kept } = previous;
    const { compiles, entries, added, removed } = checkPrograms(
      says(house)(worldOf(numbered)),
      { people, mailed, notes, seats },
      { people: before, mailed: before, notes: kept, gone: before }
    );
    expect(compiles).toBe(false);
    expect(added.map(({ name }) => name)).toEqual(["seats"]);
    expect(removed).toEqual(["gone"]);
    expect(
      entries.map((entry) => [
        entry.name,
        entry.status,
        entry.status === "changed" && entry.reasons,
      ])
    ).toEqual([
      ["people", "changed", ["schema", "plan"]],
      ["mailed", "broken", false],
      ["notes", "unchanged", false],
      ["seats", "new", false],
    ]);
  });

  test("marks catalog entries without a compiled plan as broken", () => {
    const legacy = {
      old: () => ({ compile: () => previous.people }),
      missing: () => undefined,
    } as unknown as Record<
      string,
      (db: World) => { plan: typeof previous.people }
    >;
    const first = checkPrograms(says(house)(worldOf()), legacy);
    expect(first.compiles).toBe(false);
    expect(first.added).toEqual([]);
    expect(first.broken.map(({ name }) => name)).toEqual(["old", "missing"]);
    const again = checkPrograms(says(house)(worldOf()), legacy, {
      old: previous.people,
      missing: previous.people,
    });
    expect(again.compiles).toBe(false);
    expect(again.broken.map(({ name }) => name)).toEqual(["old", "missing"]);
  });
});
