/** Programs of a client with extensions: what they hold, and what they refuse. */
import { MemoryCache } from "@cache/drivers/memory";
import { cache } from "@cache/extension";
import { createClient } from "@client/client";
import { defaultOmit } from "@client/default-omit-extension";
import { SQLite3Driver } from "@drivers/sqlite3";
import { ForbiddenError, ValidationError } from "@errors";
import {
  accepts,
  arg,
  args,
  around,
  bound,
  call,
  defaults,
  disclosure,
  exists,
  extension,
  fields,
  keep,
  methods,
  now,
  oneOf,
  provided,
  rule,
  unit,
  unless,
  when,
} from "@extensions";
import { instrumentation } from "@instrumentation/extension";
import { s } from "@schema";
import { on } from "@src/on";
import { permissions } from "@src/permissions";
import {
  type CompiledPlan,
  define,
  type InputShape,
  type ServerShape,
} from "@src/program";
import { run, sqliteSend } from "@src/program/run-entry";
import {
  EXTENSIONS,
  extendedClients,
} from "@tests/fixtures/program-extensions/corpus";
import { syncLiveSchema } from "@tests/fixtures/sync-schema";
import { v } from "@validation/primitives/v";
import Database from "better-sqlite3";
import { beforeAll, beforeEach, describe, expect, test, vi } from "vitest";

const crossed = <T>(plan: T): T => JSON.parse(JSON.stringify(plan));

describe("the corpus, on SQLite", () => {
  const raw = new Database(":memory:");
  const clients = extendedClients(new SQLite3Driver({ client: raw }));
  let answered: Awaited<ReturnType<typeof EXTENSIONS.settle>>;
  beforeAll(async () => {
    await syncLiveSchema(clients.base);
    answered = await EXTENSIONS.settle({
      db: clients,
      reset: EXTENSIONS.resets.sqlite,
      send: sqliteSend(raw),
    });
  });
  test("the client refuses the cases that are to be, and no other", () => {
    expect(
      answered.direct.flatMap((each) => {
        const { name, error } = each as { name: string; error?: unknown };
        return error ? [name] : [];
      })
    ).toEqual(
      answered.cases.flatMap(({ name, refused }) => (refused ? [name] : []))
    );
  });
  test("a program answers what the client does, and leaves the same rows", () => {
    expect(answered.program).toEqual(answered.direct);
  });
  test("so does its plan", () => {
    expect(answered.plan).toEqual(answered.direct);
  });

  test("each call that deletes says its own instant, and who", async () => {
    const [seed] = EXTENSIONS.seeds(clients);
    for (const sql of EXTENSIONS.resets.sqlite) raw.exec(sql);
    await seed!();
    const gone = define(
      clients.soft,
      { input: { id: "string" } },
      ({ input }) =>
        clients.soft.project.delete({
          where: input,
          select: { deletedAt: true, deletedBy: true },
        })
    );
    const before = Date.now();
    const first = await gone({ id: "p4" });
    await new Promise((resolve) => setTimeout(resolve, 5));
    const second = await gone({ id: "p6" });
    expect(first.deletedAt!.getTime()).toBeGreaterThanOrEqual(before);
    expect(second.deletedAt!.getTime()).toBeGreaterThan(
      first.deletedAt!.getTime()
    );
    expect([first.deletedBy, second.deletedBy]).toEqual(["sys", "sys"]);
  });

  describe("what a call is told", () => {
    const { governed } = clients;
    const listed = define(
      governed,
      { input: { least: "int" }, server: { org: "string" } },
      ({ input, server }) =>
        governed.project.findMany({
          where: {
            orgId: server.org,
            tasks: { some: { rank: { gte: input.least } } },
          },
        })
    );
    const actor = { userId: "ann", role: "member", teamIds: [] } as const;
    test("of an actor, whatever a caller's own input is named", async () => {
      const named = define(
        governed,
        { input: { actor: "string" } },
        ({ db, input }) =>
          db.project.findMany({
            where: { id: input.actor },
            select: { id: true },
          })
      );
      const { inputs, bound } = named.plan;
      expect(inputs).toEqual([{ name: "actor", kind: "string" }]);
      expect(bound!.map(({ name }) => name)).toContain("actor");
      const asAnn = named.with({ actor });
      for (const id of ["p1", "p2"])
        expect(await asAnn({ actor: id })).toEqual(
          await governed
            .$as(actor)
            .project.findMany({ where: { id }, select: { id: true } })
        );
      expect(() =>
        define(governed, { server: { actor: "string" } }, ({ db, server }) =>
          db.project.count({ where: { id: server.actor } })
        )
      ).toThrow(
        "Server input 'actor' has the name of what extension 'viborm.permissions' binds: rename it."
      );
    });
    const inputs = { least: 0 };
    const sent = vi.fn();
    const plan = crossed(listed.plan);
    test.each<[string, object, object | undefined, string]>([
      ["no server", inputs, undefined, "'org' is required"],
      ["no actor", inputs, { org: "o1" }, "'actor' is required"],
      [
        "an actor of no role",
        inputs,
        { org: "o1", actor: { userId: "ann", teamIds: [] } },
        "'actor.role' is required",
      ],
      [
        "an actor that is no object",
        inputs,
        { org: "o1", actor: "ann" },
        "'actor' expects an object",
      ],
      [
        "an actor of a role there is not",
        inputs,
        { org: "o1", actor: { ...actor, role: "owner" } },
        "'actor.role' expects one of",
      ],
      [
        "an actor whose list is none",
        inputs,
        { org: "o1", actor: { ...actor, teamIds: "t1" } },
        "'actor.teamIds' expects an array",
      ],
      [
        "an actor among the inputs",
        { ...inputs, actor },
        { org: "o1", actor },
        "'actor' is not an input of this program",
      ],
      [
        "scopes among the inputs",
        { ...inputs, scopes: ["project.full"] },
        { org: "o1", actor },
        "'scopes' is not an input of this program",
      ],
      [
        "what the server gives among the inputs",
        { ...inputs, org: "o2" },
        { org: "o1", actor },
        "'org' is not an input of this program",
      ],
      [
        "an input among what the server gives",
        inputs,
        { org: "o1", actor, least: 1 },
        "'least' is nothing this program takes from its server",
      ],
      [
        "a scope there is not",
        inputs,
        { org: "o1", actor, scopes: ["project.read", "project.own"] },
        "'scopes[1]' names no scope of this program",
      ],
      [
        "a scope that is no name",
        inputs,
        { org: "o1", actor, scopes: [1] },
        "'scopes[0]' names no scope of this program",
      ],
      [
        "scopes that are no list",
        inputs,
        { org: "o1", actor, scopes: "project.read" },
        "'scopes' expects an array",
      ],
    ])("%s is refused before anything is sent", async (_, given, server, why) => {
      const each = [given, server] as unknown as Parameters<typeof listed>;
      const byProgram = await listed(...each).catch((error) => error);
      expect(byProgram).toBeInstanceOf(ValidationError);
      const byPlan = await run(sent, plan, ...each).catch((error) => error);
      expect(byPlan).toMatchObject({ code: "INVALID_INPUT" });
      expect(byPlan.message).toContain(why);
      expect(byProgram.issues).toEqual([
        { path: byPlan.path, message: byPlan.message },
      ]);
      expect(sent).not.toHaveBeenCalled();
    });
    test("a list the server gives is held as the call found it", async () => {
      const server = { org: "o1", actor: { ...actor, teamIds: [] } };
      expect(await listed(inputs, server)).toEqual(
        await run(sqliteSend(raw), plan, inputs, server)
      );
    });
    test("the whole actor is asked of its server, whatever its rules read", () => {
      const { bound: asked } = define(governed, () =>
        governed.notice.findMany({ where: { open: true } })
      ).plan;
      expect(asked!.slice(0, 5)).toEqual([
        {
          name: "actor",
          kind: "object",
          keys: ["userId", "orgId", "role", "teamIds"],
        },
        { name: "actor.userId", kind: "string", path: ["actor", "userId"] },
        {
          name: "actor.orgId",
          kind: "string",
          optional: true,
          path: ["actor", "orgId"],
        },
        {
          name: "actor.role",
          kind: "enum",
          enumValues: ["admin", "member"],
          path: ["actor", "role"],
        },
        {
          name: "actor.teamIds",
          kind: "string",
          list: true,
          path: ["actor", "teamIds"],
        },
      ]);
    });
  });
});

const note = s
  .model({
    id: s.string().id(),
    text: s.string(),
    rank: s.int().default(0),
    owner: s.string().nullable(),
    price: s.decimal({ precision: 10, scale: 2 }).nullable(),
    at: s.dateTime().nullable(),
    tags: s.string().array().nullable(),
    goneAt: s.dateTime().nullable(),
  })
  .map("notes");
const raw = new Database(":memory:");
const base = createClient({
  schema: { note },
  driver: new SQLite3Driver({ client: raw }),
});
beforeAll(async () => {
  await syncLiveSchema(base);
});

type Anything = any;
type Values = Record<string, unknown>;
/** What defining over `extended` is refused with; `one` is what it defines. */
const refusal = (
  extended: unknown,
  one: (db: Anything, inputs: Anything, server: Anything) => unknown = (db) =>
    db.note.findMany(),
  input: InputShape = {},
  server: ServerShape = {}
) => {
  try {
    define(
      extended as never,
      { input, server },
      ({ input, server }) => one(extended, input, server) as never
    );
  } catch (error) {
    return `${(error as Error).name}: ${(error as Error).message}`;
  }
  return "accepted";
};
const RUNS = "runs code of its own at each call, which a program cannot";

describe("what runs at each call is refused, with who brings it", () => {
  const quiet = () => undefined;
  test.each<[string, unknown, string]>([
    [
      "cache()",
      base.$extends(cache({ driver: new MemoryCache(), version: "1" })),
      `Extension 'viborm.cache' ${RUNS}`,
    ],
    ["on()", base.$extends(on({ note: { create: quiet } })), RUNS],
    [
      "instrumentation()",
      base.$extends(instrumentation({ tracing: true })),
      RUNS,
    ],
    ["call()", base.$extends(extension("mine", call(quiet))), `'mine' ${RUNS}`],
    [
      "around()",
      base.$extends(
        extension(
          "mine",
          around(() => (next) => next())
        )
      ),
      `'mine' ${RUNS}`,
    ],
    [
      "unit()",
      base.$extends(
        extension(
          "mine",
          unit((_unit, next) => next())
        )
      ),
      `'mine' ${RUNS}`,
    ],
    [
      "unit() that rewrites",
      base.$extends(
        extension(
          "mine",
          unit((_unit, next) => next(), ["statement"], { rewrites: true })
        )
      ),
      `'mine' ${RUNS}`,
    ],
    [
      "fields()",
      base.$extends(
        extension(
          "mine",
          fields({
            note: { loud: { needs: { text: true }, compute: () => "!" } },
          })
        )
      ),
      "The computed field 'note.loud' runs code of its own",
    ],
    [
      "disclosure()",
      base.$extends(extension("mine", disclosure({ sql: true }))),
      "A disclosure says what the errors of a client carry",
    ],
  ])("%s", (_, extended, message) => {
    expect(refusal(extended)).toContain(message);
  });

  test("a client already bound", () => {
    const { governed } = extendedClients(new SQLite3Driver({ client: raw }));
    const mine = governed.$as({ userId: "ann", role: "member", teamIds: [] });
    expect(refusal(mine, (db) => db.project.findMany())).toContain(
      "Define a program on the unbound client and pass server-bound values at each call."
    );
  });

  test("an operation of a bound view of the client", () => {
    const { governed } = extendedClients(new SQLite3Driver({ client: raw }));
    const actor = { userId: "ann", role: "member", teamIds: [] } as const;
    const why =
      "Define a program on the unbound client and pass server-bound values at each call.";
    expect(() =>
      define(governed, () => governed.$as(actor, []).project.findMany())
    ).toThrow(why);
    expect(() =>
      define(governed, () =>
        governed.$as(actor, ["project.read"]).project.deleteMany()
      )
    ).toThrow(why);
    // Nor one that forgets who it is of.
    const mine = governed.$as(actor, []);
    expect(() => define(mine, () => governed.project.findMany())).toThrow(why);
  });

  test("an extension whose handlers are for another operation still is", () => {
    const watched = base.$extends(
      extension(
        "mine",
        call(quiet, { model: "note", operation: "create" } as never)
      )
    );
    expect(refusal(watched)).toContain(RUNS);
  });
});

describe("what a chain takes from its client is refused where no plan says it", () => {
  /** A client whose rule of `note` reads `who`, admitted by `schema`. */
  const reading = (schema: unknown, path?: string, field = "owner") =>
    base.$extends(
      extension(
        "mine",
        args({ who: bound(schema as never).required() }),
        rule({
          note: { read: { where: { [field]: arg("who", path as never) } } },
        } as never)
      )
    );
  const CODE = "runs code of its own, which a program cannot";
  const UNREAD = "its rules may read scalars, lists of them";
  test.each<[string, unknown, string]>([
    [
      "a transform",
      reading(v.object({ id: v.string({ transform: (id) => id }) }), "id"),
      `The schema of 'who.id' ${CODE}`,
    ],
    [
      "a transform of the whole",
      reading(v.object({ id: v.string() }, { transform: (who) => who }), "id"),
      `The schema of 'who' ${CODE}`,
    ],
    [
      "a refusal",
      reading(
        v.object({ id: v.string() }, { refuse: () => undefined } as never),
        "id"
      ),
      `The schema of 'who' ${CODE}`,
    ],
    [
      "a default",
      reading(v.object({ id: v.optional(v.string(), "me") }), "id"),
      `The schema of 'who.id' ${CODE}`,
    ],
    [
      "a pipe",
      reading(
        v.pipe(
          v.string(),
          v.transformAction((id) => id)
        )
      ),
      `The schema of 'who' ${CODE}`,
    ],
    [
      "a schema of its member, none of which a rule reads",
      reading(
        v.object({
          id: v.string(),
          roles: v.array(v.string({ transform: (r) => r })),
        }),
        "id"
      ),
      `The schema of 'who.roles' ${CODE}`,
    ],
    ["a record", reading(v.record(v.string(), v.string()), "id"), UNREAD],
    [
      "a record none of its rules reads",
      reading(
        v.object({ id: v.string(), any: v.record(v.string(), v.string()) }),
        "id"
      ),
      `A program cannot take 'who.any' from its server: ${UNREAD}`,
    ],
    [
      "one key of several",
      reading(
        v.object(
          { id: v.string(), other: v.string() },
          { requiresOneOf: [["id", "other"]] }
        ),
        "id"
      ),
      "The schema of 'who' judges its keys together, which a program cannot",
    ],
    [
      "one set of keys of several",
      reading(
        v.object({ id: v.string() }, { requiresOneOfKeySets: [[["id"]]] }),
        "id"
      ),
      "The schema of 'who' judges its keys together",
    ],
    [
      "any key at all",
      reading(v.object({ id: v.string() }, { nonEmpty: true }), "id"),
      "The schema of 'who' judges its keys together",
    ],
    [
      "a list of lists",
      reading(v.object({ all: v.array(v.array(v.string())) }), "all"),
      UNREAD,
    ],
    [
      "a list of identifiers, whose spelling a plan does not settle",
      reading(
        v.object({
          all: v.array(v.string({ idDomain: { format: "uuid" } } as never)),
        }),
        "all"
      ),
      UNREAD,
    ],
    [
      "an object where a column is compared",
      reading(v.object({ id: v.string() })),
      "is an object where its rule compares a column",
    ],
    [
      "a list where a column is compared",
      reading(v.object({ all: v.array(v.string()) }), "all"),
      "cannot be sent to this database there",
    ],
  ])("%s", (_, extended, message) => {
    expect(refusal(extended)).toContain(message);
  });

  test("a default of the argument itself", () => {
    const extended = base.$extends(
      extension(
        "mine",
        args({ who: (bound(v.string()) as Anything).default("me") } as never),
        rule({ note: { read: { where: { owner: arg("who") } } } } as never)
      )
    );
    expect(refusal(extended)).toContain(`The schema of 'who' ${CODE}`);
  });
  test("a server input of the name an extension binds", async () => {
    const extended = reading(v.string());
    expect(
      refusal(
        extended,
        (db, _, { who }) => db.note.findMany({ where: { owner: who } }),
        {},
        { who: "string" }
      )
    ).toContain(
      "Server input 'who' has the name of what extension 'mine' binds: rename it."
    );
    // What a caller passes is apart, and may have it.
    expect(
      refusal(
        extended,
        (db, { who }) => db.note.findMany({ where: { owner: who } }),
        { who: "string" }
      )
    ).toBe("accepted");
  });
  test("an actor's own code", () => {
    const actor = (options: object) =>
      base.$extends(
        permissions({
          actor: v.object({ id: v.string() }, options),
          models: { note: { read: { owner: { actor: "id" } } } },
        } as never)
      );
    expect(refusal(actor({}))).toBe("accepted");
    expect(refusal(actor({ transform: (who: unknown) => who }))).toContain(
      `The schema of 'actor' ${CODE}`
    );
    expect(refusal(actor({ refuse: () => undefined }))).toContain(
      `The schema of 'actor' ${CODE}`
    );
  });
  test("an input that is the argument of an extension", () => {
    const { soft } = extendedClients(new SQLite3Driver({ client: raw }));
    expect(
      refusal(
        soft,
        (db, { which }) => db.project.findMany({ deleted: which }),
        { which: "string" }
      )
    ).toContain(
      "Input 'which' at 'deleted' cannot be the argument 'deleted' of extension 'viborm.softDelete', which decides the operation"
    );
  });
  test("deletes kept by what the client binds", () => {
    const extended = base.$extends(
      extension(
        "mine",
        args({ hard: bound(v.boolean()) }),
        rule({
          note: {
            delete: {
              instead: keep(unless(arg("hard"), true, { goneAt: now })),
            },
          },
        } as never)
      )
    );
    expect(refusal(extended)).toContain(
      "Extension 'mine' keeps deleted rows by what its client binds"
    );
  });
});

describe("a rule answers what the client does, whatever its call has and lacks", () => {
  const AT = new Date("2024-02-29T12:00:00.000Z");
  const LATER = new Date("2999-01-01T00:00:00.000Z");
  beforeAll(async () => {
    const row = { text: "t", at: AT, price: "2.50" };
    await base.note.createMany({
      data: [
        {
          ...row,
          id: "1",
          owner: "ann",
          rank: 1,
          tags: ["a", "x"],
          goneAt: LATER,
        },
        { ...row, id: "2", owner: "bob", rank: 2, price: "9.00" },
        { ...row, id: "3", owner: null, rank: 3, at: LATER },
        { ...row, id: "4", owner: "cat", rank: 4, goneAt: AT },
      ],
    });
  });
  const Who = v.object({
    id: v.string({ optional: true }),
    kind: v.optional(v.literal("root")),
    ranks: v.optional(v.nullable(v.array(v.integer()))),
    roles: v.enum(["a", "b"], { array: true, optional: true }),
    since: v.date({ optional: true }),
    least: v.decimal({ optional: true }),
    label: v.string({ optional: true, nullable: true }),
    org: v.object({ id: v.string() }, { optional: true, nullable: true }),
    marks: v.optional(v.array(v.literal("a"))),
  });
  /** `base` under `where`, what it reads of `who` optional or not. */
  const under = (where: unknown, required = false) => {
    const who = bound(Who);
    return base.$extends(
      extension(
        "mine",
        args({ who: required ? who.required() : who }),
        rule({ note: { read: { where } } } as never),
        methods((scope) => ({
          $who: (value: unknown) => scope.$bind({ who: value } as never),
        }))
      )
    ) as Anything;
  };
  const who = (path?: string) => arg("who", path as never);
  const mine = { owner: who("id") };
  const ranked = { rank: { in: who("ranks") } };
  const VALUES = [
    undefined,
    {},
    { id: "ann" },
    { id: "ann", ranks: [2, 3] },
    { ranks: [] },
    { ranks: null, kind: "root" },
    { id: "bob", kind: "root" },
    { id: "bob", roles: ["a"], ranks: [4] },
    { roles: ["b"], since: AT, least: "3.00" },
    { id: "cat", roles: ["a", "b"], since: LATER, least: "1.00" },
    { marks: ["a"] },
    { label: null, org: null },
    { label: "x", org: { id: "ann" } },
    { org: {} },
  ];
  test.each<[string, unknown]>([
    ["a value", mine],
    ["a list", ranked],
    ["a list it is not in", { rank: { notIn: who("ranks") } }],
    ["two values", { AND: [mine, ranked] }],
    ["one value or another", { OR: [mine, ranked, { rank: 1 }] }],
    ["the contrary of a value", { NOT: mine }],
    ["a value that may be null", { tags: { has: who("label") } }],
    ["a member of an object", { owner: who("org.id") }],
    ["any of a list", { tags: { hasSome: who("roles") } }],
    ["any of a list of one text", { tags: { hasSome: who("marks") } }],
    ["a date", { at: { gte: who("since") } }],
    ["a decimal", { price: { gte: who("least") } }],
    ["the call's instant", { OR: [{ goneAt: null }, { goneAt: { gt: now } }] }],
    ["what a test lets through", when(who("kind"), "root", { rank: 2 })],
    ["what a test keeps out", unless(who("kind"), { exists: true }, mine)],
    [
      "a test beside a value",
      { OR: [provided(who("kind"), "root"), mine, { rank: 4 }] },
    ],
    [
      "tests that let a value be read",
      {
        OR: [
          provided(who("id"), { exists: true }, mine),
          provided(who("roles"), { has: "a" }, ranked),
        ],
      },
    ],
    [
      "a test and its contrary",
      { NOT: provided(who("roles"), { hasSome: ["a"] }, mine) },
    ],
    ["another row", exists({ note: { owner: who("id"), rank: { gt: 1 } } })],
    ["tests alone", provided(who("kind"), "root")],
  ])("%s", async (_, where) => {
    for (const required of [false, true]) {
      const db = under(where, required);
      const listed = define(db, ({ db }) =>
        db.note.findMany({ select: { id: true }, orderBy: { id: "asc" } })
      ) as Anything;
      const plan: CompiledPlan<Values, unknown, Values> = crossed(listed.plan);
      for (const value of required ? VALUES.slice(1) : VALUES) {
        const direct = await (value ? db.$who(value) : db).note.findMany({
          select: { id: true },
          orderBy: { id: "asc" },
        });
        const said = JSON.stringify(value);
        expect([said, await listed({}, { who: value })]).toEqual([
          said,
          direct,
        ]);
        expect([
          said,
          await run(sqliteSend(raw), plan, {}, { who: value }),
        ]).toEqual([said, direct]);
      }
    }
  });

  test("a program refuses what the client refuses to bind", async () => {
    const Strict = v.object(
      {
        id: v.string({ optional: true }),
        role: v.enum(["user", "admin"]),
        suspended: v.boolean({ optional: true }),
        maybe: v.nullable(v.string()),
        either: v.nullable(v.optional(v.string())),
        team: v.optional(
          v.object(
            {
              id: v.string(),
              kind: v.enum(["a", "b"]),
              note: v.string({ optional: true }),
              hint: v.optional(v.string()),
              hush: v.nullable(v.optional(v.string())),
              gone: v.nullable(v.string()),
            },
            { partial: false }
          )
        ),
        org: v.object({ id: v.string() }, { nullable: true, atLeast: ["id"] }),
        loose: v.optional(v.object({ id: v.string() }, { strict: false })),
        less: v.optional(
          v.object({ id: v.string(), hidden: v.string() }, { omit: ["hidden"] })
        ),
      },
      { partial: false }
    );
    const schema = bound(Strict);
    const governed = (required: boolean) =>
      base.$extends(
        extension(
          "mine",
          args({ who: required ? schema.required() : schema }),
          // Unless something is said of it, its reader sees every row.
          rule({ note: { read: { where: mine } } } as never),
          methods((scope) => ({
            $who: (value: unknown) => scope.$bind({ who: value } as never),
          }))
        )
      ) as Anything;
    const user = {
      role: "user",
      maybe: null,
      either: null,
      org: { id: "o" },
    };
    const team = { id: "t", kind: "a", gone: null, hush: null };
    const FINE = [
      user,
      { ...user, id: "ann", suspended: false },
      { ...user, org: null },
      { ...user, team },
      { ...user, loose: { id: "x", other: 1 } },
      { ...user, less: { id: "x" } },
    ];
    const REFUSED: [string, unknown][] = [
      ["'who' expects an object", "ann"],
      ["'who.isSuspended' is unknown", { ...user, isSuspended: true }],
      ["'who.role' expects one of", { ...user, role: "root" }],
      ["'who.role' is required", { ...user, role: undefined }],
      ["'who.role' cannot be null", { ...user, role: null }],
      ["'who.suspended' expects a boolean", { ...user, suspended: "no" }],
      ["'who.maybe' is required", { ...user, maybe: undefined }],
      // Its wrapper says nothing of the key, which the object then asks for.
      ["'who.either' is required", { ...user, either: undefined }],
      ["'who.org' is required", { ...user, org: undefined }],
      ["'who.org.id' is required", { ...user, org: {} }],
      ["'who.org.id' cannot be null", { ...user, org: { id: null } }],
      ["'who.org.name' is unknown", { ...user, org: { id: "o", name: "n" } }],
      ["'who.team' expects an object", { ...user, team: [] }],
      ["'who.team.id' is required", { ...user, team: { kind: "a" } }],
      [
        "'who.team.gone' is required",
        { ...user, team: { id: "t", kind: "a", hush: null } },
      ],
      [
        "'who.team.kind' expects one of",
        { ...user, team: { ...team, kind: 1 } },
      ],
      ["'who.team.root' is unknown", { ...user, team: { ...team, root: 1 } }],
      ["'who.less.hidden' is unknown", { ...user, less: { hidden: "h" } }],
    ];
    for (const required of [true, false]) {
      const db = governed(required);
      const listed = define(db, ({ db }) => db.note.count()) as Anything;
      const plan: CompiledPlan = crossed(listed.plan);
      for (const who of FINE) {
        const direct = await db.$who(who).note.count();
        expect([who, await listed({}, { who })]).toEqual([who, direct]);
        expect([who, await run(sqliteSend(raw), plan, {}, { who })]).toEqual([
          who,
          direct,
        ]);
      }
      const sent = vi.fn();
      for (const [why, who] of REFUSED) {
        expect(() => db.$who(who)).toThrow(ValidationError);
        await expect(listed({}, { who })).rejects.toThrow(ValidationError);
        const refused = run(sent, plan, {}, { who });
        await expect(refused).rejects.toMatchObject({ code: "INVALID_INPUT" });
        await expect(refused).rejects.toThrow(why);
      }
      expect(sent).not.toHaveBeenCalled();
    }
  });

  test("a policy is given its whole actor, or refuses the call", async () => {
    const governed = base.$extends(
      permissions({
        actor: v.object({
          userId: v.string(),
          role: v.enum(["user", "admin"]),
          suspended: v.optional(v.boolean()),
          org: v.object({ id: v.string() }),
        }),
        models: { note: { read: { owner: { actor: "userId" } } } },
      })
    );
    const counted = define(governed, () => governed.note.count());
    const plan: CompiledPlan = crossed(counted.plan);
    const actor = { userId: "ann", role: "user", org: { id: "o" } } as const;
    expect(await counted({}, { actor })).toBe(1);
    expect(await run(sqliteSend(raw), plan, {}, { actor })).toBe(1);
    for (const wrong of [
      { ...actor, isSuspended: true },
      { ...actor, role: "root" },
      { userId: "ann", org: { id: "o" } },
      { ...actor, org: {} },
      { ...actor, org: { id: "o", name: "n" } },
      { ...actor, suspended: "yes" },
    ]) {
      expect(() => governed.$as(wrong as never)).toThrow(ValidationError);
      await expect(counted({}, { actor: wrong as never })).rejects.toThrow(
        ValidationError
      );
      await expect(
        run(sqliteSend(raw), plan, {}, { actor: wrong })
      ).rejects.toMatchObject({ code: "INVALID_INPUT" });
    }
  });

  test("a member of an object that is none is refused", async () => {
    const db = under({ owner: who("org.id") });
    const listed = define(db, ({ db }) => db.note.findMany()) as Anything;
    await expect(listed({}, { who: { org: "ann" } })).rejects.toThrow(
      "Input 'who.org' expects an object"
    );
  });

  test.each<[string, unknown, string]>([
    [
      "five tests beside a value that may be missing",
      {
        OR: [
          mine,
          ...["a", "b"].map((has) => provided(who("roles"), { has })),
          provided(who("kind"), "root"),
          provided(who("kind"), { exists: true }),
          provided(who("ranks"), { exists: true }),
        ],
      },
      "A rule of 'note' makes more than 4 tests beside a value its call may not have",
    ],
    [
      "one value where a list is read",
      { owner: { in: who("id") } },
      "is one value where its rule takes a list",
    ],
    [
      "a list compared insensitively",
      { owner: { in: who("roles"), mode: "insensitive" } },
      "cannot be a list compared insensitively",
    ],
    [
      "a test of a date",
      when(who("since"), AT as never, { rank: 1 }),
      "is datetime, which a rule of a program tests for presence only",
    ],
    [
      "a test of a decimal",
      when(who("least"), "1.00", { rank: 1 }),
      "is decimal, which a rule of a program tests for presence only",
    ],
  ])("%s is refused", (_, where, message) => {
    expect(refusal(under(where))).toContain(message);
  });
});

describe("an extension that binds nothing", () => {
  const send = sqliteSend(raw);
  /** What `one` answers by the client and by its plan. */
  const both = async (
    db: Anything,
    one: (db: Anything) => PromiseLike<unknown>
  ) => [
    await one(db),
    await run(
      send,
      crossed(define(db, ({ db }) => one(db) as never).plan) as Anything
    ),
  ];
  beforeEach(async () => {
    await base.note.deleteMany();
    await base.note.createMany({
      data: [
        { id: "1", text: "a", owner: "ann", tags: ["x"] },
        { id: "2", text: "b", owner: null, tags: null },
      ],
    });
  });
  test("defaultOmit()", async () => {
    const db = base.$extends(defaultOmit({ note: { text: true } }));
    const [direct, planned] = await both(db, ({ note: notes }) =>
      notes.findUnique({ where: { id: "1" } })
    );
    expect(planned).toEqual(direct);
    expect(planned).not.toHaveProperty("text");
  });
  test("defaults()", async () => {
    const db = base.$extends(
      extension(
        "mine",
        defaults({
          note: {
            orderBy: [{ id: "desc" }],
            create: { rank: 7, at: now },
            update: { goneAt: now, rank: { increment: 1 } },
          },
        })
      )
    );
    const [direct, planned] = await both(db, ({ note: notes }) =>
      notes.findMany()
    );
    expect(planned).toEqual(direct);
    const before = Date.now();
    const made = await run(
      send,
      define(db, ({ db }) => db.note.create({ data: { id: "3", text: "c" } }))
        .plan
    );
    expect(made.rank).toBe(7);
    expect(made.at!.getTime()).toBeGreaterThanOrEqual(before);
    const kept = await run(
      send,
      define(db, ({ db }) =>
        db.note.update({ where: { id: "3" }, data: { goneAt: null } })
      ).plan
    );
    expect(kept).toMatchObject({ rank: 8, goneAt: null });
    const moved = await run(
      send,
      define(db, ({ db }) =>
        db.note.update({ where: { id: "3" }, data: { text: "d" } })
      ).plan
    );
    expect(moved.rank).toBe(9);
    expect(moved.goneAt!.getTime()).toBeGreaterThanOrEqual(before);
  });
  test("deletes that keep a row, whoever asks", async () => {
    const db = base.$extends(
      extension(
        "mine",
        args({ who: bound(v.string()) }),
        rule({ note: { delete: { instead: keep({ goneAt: now }) } } })
      )
    );
    const gone = await run(
      send,
      define(db, ({ db }) => db.note.delete({ where: { id: "1" } })).plan
    );
    expect(gone.goneAt).toBeInstanceOf(Date);
    expect(await base.note.count()).toBe(2);
  });
  test("what a model it names requires is required of its server", async () => {
    const db = base.$extends(
      extension(
        "mine",
        args({ who: bound(v.string()).required(["note"]) }),
        rule({ note: { read: { where: { owner: arg("who") } } } } as never)
      )
    );
    const listed = define(db, ({ db }) => db.note.count());
    expect(await listed({}, { who: "ann" })).toBe(1);
    await expect(listed({}, {})).rejects.toThrow("Input 'who' is required");
  });
  test("an argument each call states", async () => {
    const db = base.$extends(
      extension(
        "mine",
        args({ of: accepts(v.string()), among: accepts(v.string()) }),
        rule({
          note: {
            read: {
              where: {
                AND: [
                  { owner: arg("of") },
                  when(arg("of"), "ann", { rank: 0 }),
                ],
              },
            },
            root: { text: { in: arg("among") } },
          },
        } as never)
      )
    );
    for (const said of [
      {},
      { of: "ann" },
      { of: "bob" },
      { among: "a" },
      { of: "ann", among: "a" },
    ]) {
      const [direct, planned] = await both(db, ({ note: notes }) =>
        notes.findMany({ ...said, orderBy: { id: "asc" } })
      );
      expect([said, planned]).toEqual([said, direct]);
    }
  });
});

describe("what a written row shows its actor", () => {
  const governed = base.$extends(
    permissions({
      actor: v.object({ id: v.optional(v.string()), admin: v.boolean() }),
      models: {
        note: {
          actions: { read: [], update: ["read"], count: [], peek: [] },
          read: true,
          update: true,
          count: { actor: { admin: true } },
          // Asked of the rows as the write leaves them.
          peek: { $exists: { note: { owner: { actor: "id" }, rank: 0 } } },
          fields: { price: { read: "count" }, at: { read: "peek" } },
        },
      },
    })
  );
  test.each([
    // A right the call alone decides is said by the write itself.
    [{ select: { id: true, $access: ["count"] } }, 1],
    [{ select: { id: true, $access: ["count", "peek"] } }, 3],
    [{ omit: { text: true } }, 3],
  ] as const)("%j", async (shown, statements) => {
    const asked = { data: { rank: 1 }, ...shown } as Anything;
    const ranked = define(governed, { input: { id: "string" } }, ({ input }) =>
      governed.note.update({ ...asked, where: input })
    ) as Anything;
    const plan: CompiledPlan<Values, unknown, Values> = crossed(ranked.plan);
    expect(plan.statements).toHaveLength(statements);
    const from = async (work: () => PromiseLike<unknown>) => {
      await base.note.deleteMany();
      await base.note.createMany({
        data: [
          { id: "1", text: "a", owner: "ann", price: "1.00" },
          { id: "2", text: "b", owner: "bob" },
        ],
      });
      return work();
    };
    const where = { id: "1" };
    for (const actor of [
      { admin: true },
      { admin: false },
      { admin: false, id: "ann" },
      { admin: true, id: "ann" },
      { admin: false, id: "bob" },
    ]) {
      const direct = await from(() =>
        governed.$as(actor).note.update({ ...asked, where })
      );
      expect(await from(() => ranked(where, { actor }))).toEqual(direct);
      expect(
        await from(() => run(sqliteSend(raw), plan, where, { actor }))
      ).toEqual(direct);
    }
  });
});

describe("a policy that lets no call through is refused when it is defined", () => {
  const governed = base.$extends(
    permissions({
      actor: v.object({ id: v.string() }),
      models: {
        note: { read: { owner: { actor: "id" } }, create: false },
      },
    })
  );
  const forbidden = (one: (db: typeof governed) => unknown) => {
    try {
      define(governed, () => one(governed) as never);
    } catch (error) {
      return error;
    }
    return undefined;
  };
  test("an unlisted verb", () => {
    expect(
      forbidden((db) => db.note.delete({ where: { id: "1" } }))
    ).toBeInstanceOf(ForbiddenError);
  });
  test("a verb said to be false, as the client does: at each call", async () => {
    const made = define(governed, () =>
      governed.note.create({ data: { id: "1", text: "" } })
    );
    const actor = { id: "ann" };
    const data = { id: "1", text: "" };
    await expect(governed.$as(actor).note.create({ data })).rejects.toThrow(
      ForbiddenError
    );
    await expect(made({}, { actor })).rejects.toThrow(ForbiddenError);
  });
  test("a model it does not list", () => {
    const closed = extendedClients(new SQLite3Driver({ client: raw })).governed;
    expect(refusal(closed, (db) => db.member.findMany())).toContain(
      "ForbiddenError"
    );
  });
  test("a way of reading there is not", () => {
    expect(
      forbidden((db) => db.note.findMany({ as: "none" } as never))
    ).toBeInstanceOf(ValidationError);
  });
});

describe("a static handler decides once, on what no call varies", () => {
  /** What a handler reads of its call. */
  interface Seen {
    readonly model?: string;
    readonly operation: string;
    readonly args: Anything;
    readonly values: Anything;
    set(patch: unknown): void;
  }
  const deny = (denied: unknown): void => {
    if (denied) throw new ForbiddenError("note", "findMany");
  };
  const under = (handler: (c: Seen) => void) =>
    base.$extends(
      extension(
        "mine",
        args({
          who: bound(v.object({ role: v.string() })),
          mode: oneOf("open", "shut"),
        }),
        call(handler as never, undefined, { static: true })
      )
    ) as Anything;
  const listed = (db: Anything, { id, take }: Anything) =>
    db.note.findMany({ where: { AND: [{ id }] }, take, skip: 1, mode: "open" });
  const shape = { id: "string", take: "int" } as const;

  test.each<[string, (c: Seen) => void, string]>([
    [
      "the value",
      (c) => deny(c.values.who.role === "guest"),
      "read bound argument 'who'",
    ],
    ["whether it is there", (c) => deny("who" in c.values), "argument 'who'"],
    [
      "whether it is its own",
      (c) => deny(Object.hasOwn(c.values, "who")),
      "argument 'who'",
    ],
    ["all there is", (c) => deny({ ...c.values }.who), "argument 'who'"],
  ])("of a bound argument, not %s", (_, handler, message) => {
    const said = refusal(under(handler));
    expect(said).toContain("Static handler of extension 'mine'");
    expect(said).toContain(message);
  });

  test.each<[string, (c: Seen) => void, string]>([
    ["an argument", (c) => deny(c.args.take > 2), "Input 'take' at 'take'"],
    [
      "a member of one",
      (c) => deny(c.args.where.AND[0].id === "x"),
      "Input 'id' at 'where.AND.0.id'",
    ],
    ["all of them", (c) => deny(JSON.stringify(c.args) === "{}"), "Input 'id'"],
  ])("of the inputs, not %s", (_, handler, message) => {
    const said = refusal(under(handler), listed, shape);
    expect(said).toContain(message);
    expect(said).toContain(
      "was read by a static handler of extension 'mine': it varies per call"
    );
  });

  test("it sets nothing, for a client or a program", async () => {
    const db = under((c) => c.set({ take: 1 }));
    const why = "cannot set arguments in a static call";
    await expect(db.note.findMany()).rejects.toThrow(why);
    expect(refusal(db)).toContain(why);
  });

  test("it lists its arguments where none of them is bound", () => {
    const seen = vi.fn();
    const db = base.$extends(
      extension(
        "mine",
        args({ mode: oneOf("open", "shut") }),
        call((c) => seen({ ...c.values }), undefined, { static: true })
      )
    );
    const open = (on: Anything) => on.note.findMany({ mode: "open" });
    expect(refusal(db, open)).toBe("accepted");
    expect(seen).toHaveBeenCalledWith({ mode: "open" });
  });

  test("it is asked once, of a program written twice over", () => {
    // The insert reaches the table the first step read, which it then holds.
    const parent = s
      .model({ id: s.int().id(), children: s.toMany(() => child) })
      .map("parents");
    const child = s
      .model({
        id: s.int().id(),
        parentId: s.int().nullable(),
        parent: s
          .toOne(() => parent)
          .fields("parentId")
          .references("id"),
      })
      .map("children");
    const seen: string[] = [];
    const db = createClient({
      schema: { parent, child },
      driver: new SQLite3Driver({ client: raw }),
    }).$extends(
      extension(
        "mine",
        call(
          (c) => {
            seen.push(c.operation);
          },
          undefined,
          { static: true }
        )
      )
    );
    define(db, ({ db, step }) => {
      step(db.parent.findUniqueOrThrow({ where: { id: 1 } }));
      step(db.child.create({ data: { id: 1, parent: { create: { id: 2 } } } }));
    });
    expect(seen).toEqual(["findUniqueOrThrow", "create"]);
  });

  test("it reads what is closed", async () => {
    const seen = vi.fn();
    const db = under((c) => {
      const { skip, where } = c.args;
      seen(c.model, c.operation, c.values.mode, skip, where.AND.length);
      deny(c.values.mode === "shut" || "none" in c.values);
      deny(!Object.hasOwn(c.values, "mode"));
    });
    expect(refusal(db, listed, shape)).toBe("accepted");
    expect(seen.mock.calls).toEqual([["note", "findMany", "open", 1, 1]]);
    expect(
      refusal(db, (on) =>
        on.note.findMany({ where: { AND: [] }, mode: "shut" })
      )
    ).toContain("ForbiddenError");
    // The client asks it as much, with what each call says.
    await expect(
      db.note.findMany({ where: { AND: [] }, mode: "shut" })
    ).rejects.toThrow(ForbiddenError);
  });
});

describe("a decimal the server gives that no column is compared with", () => {
  const limited = base.$extends(
    extension(
      "mine",
      args({
        actor: bound(v.object({ limit: v.decimal({ optional: true }) })),
      }),
      rule({
        note: {
          read: {
            where: provided(arg("actor", "limit"), { exists: true }),
          },
        },
      }),
      methods((scope) => ({
        $for: (actor: unknown) => scope.$bind({ actor } as never),
      }))
    )
  ) as Anything;
  const counted = define(limited, () => limited.note.count()) as Anything;
  const plan: CompiledPlan<Values, unknown, Values> = crossed(counted.plan);
  const ways = (actor: unknown): (() => Promise<number>)[] => [
    () => limited.$for(actor).note.count(),
    () => counted({}, { actor }),
    () => run(sqliteSend(raw), plan, {}, { actor }) as Promise<number>,
  ];
  beforeAll(async () => {
    await base.note.deleteMany();
    await base.note.create({ data: { id: "1", text: "a" } });
  });
  test.each<[unknown, number]>([
    [{ limit: "123456789012345678901234567890.123456789" }, 1],
    [{ limit: undefined }, 0],
    [{}, 0],
  ])("%j", async (actor, count) => {
    for (const way of ways(actor)) expect(await way()).toBe(count);
  });
  test("one that is none is refused", async () => {
    for (const way of ways({ limit: "much" }))
      await expect((async () => way())()).rejects.toThrow();
    await expect(counted({}, { actor: { limit: "much" } })).rejects.toThrow(
      "Input 'actor.limit' expects a Decimal or its text"
    );
  });
});

describe("a step cannot pass on a read-gated field", () => {
  const governed = base.$extends(
    permissions({
      actor: v.object({ admin: v.boolean() }),
      models: {
        note: {
          actions: { read: [], create: [], update: ["read"], full: ["read"] },
          read: true,
          create: true,
          update: true,
          full: { actor: { admin: true } },
          fields: { owner: { read: "full" } },
        },
      },
    })
  );
  test.each<[string, (db: typeof governed) => unknown]>([
    [
      "from findUniqueOrThrow",
      (db) =>
        define(db, { input: { id: "string" } }, ({ db, input, step }) => {
          const row = step(
            db.note.findUniqueOrThrow({ where: { id: input.id } })
          );
          return step(
            db.note.create({
              data: { id: "copy", text: row.text, owner: row.owner },
            })
          );
        }),
    ],
    [
      "from findUniqueOrThrow with explicit select",
      (db) =>
        define(db, { input: { id: "string" } }, ({ db, input, step }) => {
          const row = step(
            db.note.findUniqueOrThrow({
              where: { id: input.id },
              select: { id: true, owner: true },
            })
          );
          return step(
            db.note.create({
              data: { id: "copy", text: "x", owner: row.owner },
            })
          );
        }),
    ],
    [
      "from update",
      (db) =>
        define(db, { input: { id: "string" } }, ({ db, input, step }) => {
          const row = step(
            db.note.update({ where: { id: input.id }, data: { rank: 2 } })
          );
          return step(
            db.note.update({ where: { id: "2" }, data: { owner: row.owner } })
          );
        }),
    ],
  ])("%s is refused when defined", (_, make) => {
    expect(() => make(governed)).toThrow(
      "cannot pass on 'owner': a rule gates reading it."
    );
  });

  test("an ungated field of the same model still passes on", async () => {
    await base.note.deleteMany();
    await base.note.create({
      data: { id: "1", text: "public", owner: "secret" },
    });
    const copy = define(
      governed,
      { input: { id: "string" } },
      ({ input, step }) => {
        const row = step(
          governed.note.findUniqueOrThrow({ where: { id: input.id } })
        );
        return step(
          governed.note.create({
            data: { id: "2", text: row.text },
            select: { id: true, text: true },
          })
        );
      }
    );
    const actor = { admin: false };
    expect(await copy({ id: "1" }, { actor })).toEqual({
      id: "2",
      text: "public",
    });
    await base.note.delete({ where: { id: "2" } });
    expect(
      await run(sqliteSend(raw), crossed(copy.plan), { id: "1" }, { actor })
    ).toEqual({ id: "2", text: "public" });
  });
});
