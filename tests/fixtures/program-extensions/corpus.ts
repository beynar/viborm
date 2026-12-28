/**
 * Operations of clients with extensions, made three ways that must answer
 * alike and leave the same rows: by the client bound with `$as`, by the
 * program told what `$as` binds at each call, and by its plan where there is
 * no VibORM. The rows are put and read back by the client without extensions.
 */
import { createClient } from "@client/client";
import { defaultOmit } from "@client/default-omit-extension";
import type { AnyDriver } from "@drivers/exports";
import { arg, defaults, extension } from "@extensions";
import { s } from "@schema";
import { permissions } from "@src/permissions";
import { define, type Program } from "@src/program";
import type { Send } from "@src/program/run-entry";
import { softDelete } from "@src/soft-delete";
import { portable } from "@tests/fixtures/program-read/portable.mjs";
import {
  type Case,
  comparableTo,
  type Outcome,
  settleCases,
} from "@tests/fixtures/program-write/settle";
import { v } from "@validation/primitives/v";

const team = s
  .model({
    id: s.string().id(),
    name: s.string(),
    projects: s.toMany(() => project),
    members: s.toMany(() => member),
  })
  .map("ext_teams");

const member = s
  .model({
    teamId: s.string(),
    userId: s.string(),
    team: s
      .toOne(() => team)
      .fields("teamId")
      .references("id"),
  })
  .id(["teamId", "userId"])
  .map("ext_members");

const project = s
  .model({
    id: s.string().id(),
    orgId: s.string(),
    ownerId: s.string(),
    name: s.string(),
    open: s.boolean().default(false),
    budget: s.int().nullable(),
    price: s.decimal({ precision: 10, scale: 2 }).nullable(),
    teamId: s.string().nullable(),
    team: s
      .toOne(() => team)
      .fields("teamId")
      .references("id"),
    parentId: s.string().nullable(),
    parent: s
      .toOne(() => project)
      .fields("parentId")
      .references("id")
      .name("tree"),
    children: s.toMany(() => project).name("tree"),
    tasks: s.toMany(() => task),
    editedBy: s.string().nullable(),
    deletedAt: s.dateTime().nullable(),
    deletedBy: s.string().nullable(),
  })
  .map("ext_projects");

const task = s
  .model({
    id: s.int().id().increment(),
    title: s.string(),
    rank: s.int().default(0),
    projectId: s.string(),
    project: s
      .toOne(() => project)
      .fields("projectId")
      .references("id")
      .onDelete("restrict"),
    deletedAt: s.dateTime().nullable(),
  })
  .map("ext_tasks");

const notice = s
  .model({
    id: s.int().id(),
    orgId: s.string().nullable(),
    open: s.boolean(),
    text: s.string(),
  })
  .map("ext_notices");

const schema = { team, member, project, task, notice };

/** The tables, the ones that reference another first. */
export const EXTENSION_TABLES = [
  "ext_tasks",
  "ext_projects",
  "ext_members",
  "ext_teams",
  "ext_notices",
];

/** Empties the tables, and starts their generated keys over. */
const RESETS = {
  postgresql: [
    `TRUNCATE TABLE ${EXTENSION_TABLES.join(", ")} RESTART IDENTITY CASCADE`,
  ],
  sqlite: [
    // A row of a tree goes before the one it hangs from.
    "UPDATE ext_projects SET parentId = NULL",
    ...EXTENSION_TABLES.map((table) => `DELETE FROM ${table}`),
    "DELETE FROM sqlite_sequence",
  ],
  mysql: [
    "UPDATE ext_projects SET parentId = NULL",
    ...EXTENSION_TABLES.map((table) => `DELETE FROM ${table}`),
    "ALTER TABLE ext_tasks AUTO_INCREMENT = 1",
  ],
};

const Actor = v.object({
  userId: v.string(),
  orgId: v.optional(v.string()),
  role: v.enum(["admin", "member"]),
  teamIds: v.array(v.string()),
});

const mine = { ownerId: { actor: "userId" } } as const;
const admin = { actor: { role: "admin" } } as const;
const ofOrg = { orgId: { actor: "orgId" } } as const;

const policy = permissions({
  actor: Actor,
  models: {
    project: {
      actions: { read: [], update: ["read"], full: ["update"], create: [] },
      operations: { delete: "full" },
      read: {
        OR: [
          { open: true },
          { teamId: { in: { actor: "teamIds" } } },
          { parent: { recurse: { depth: false }, self: true, some: mine } },
        ],
      },
      update: mine,
      full: admin,
      create: { OR: [mine, admin] },
      fields: { ownerId: { write: "full" }, budget: { read: "full" } },
    },
    task: {
      read: { project: "read" },
      create: { project: "update" },
      update: { project: "update" },
      delete: { project: "update" },
      // Whether it is read is asked of another table.
      fields: { rank: { read: "update" } },
    },
    notice: {
      actions: { read: [], role: ["read"], other: ["read"], same: ["read"] },
      operations: { update: "read", delete: "read" },
      read: { OR: [{ open: true }, ofOrg] },
      role: { OR: [admin, ofOrg] },
      other: { NOT: ofOrg },
      // Asked of the table an update of a notice writes.
      same: { $exists: { notice: { AND: [ofOrg, { open: false }] } } },
      fields: { text: { read: "same" } },
    },
    team: { read: { members: { some: { userId: { actor: "userId" } } } } },
  },
});

const hidden = {
  project: { deletedAt: "deletedAt", deletedBy: "deletedBy" },
  task: { deletedAt: "deletedAt" },
} as const;

const house = extension(
  "house",
  defaults({
    task: { orderBy: [{ rank: "desc" }], create: { rank: 5 } },
    project: {
      orderBy: [{ name: "desc" }],
      create: { editedBy: arg("actor", "userId") },
      update: { editedBy: arg("actor", "userId") },
    },
  })
);

/** The clients of one database: one without extensions, and three with. */
export const extendedClients = (driver: AnyDriver) => {
  const base = createClient({ schema, driver });
  return {
    base,
    governed: base.$extends(policy),
    soft: base.$extends(softDelete({ models: hidden, actorId: "sys" })),
    whole: base
      .$extends(softDelete({ models: hidden }))
      .$extends(policy)
      .$extends(defaultOmit({ project: { price: true } }))
      .$extends(house),
    $disconnect: () => base.$disconnect(),
  };
};
export type ExtendedClients = ReturnType<typeof extendedClients>;

const GONE = new Date("2024-02-29T23:59:59.123Z");

const SEEDS = (db: ExtendedClients["base"]) =>
  define(db, ({ db, step }) => {
    step(
      db.team.createMany({
        data: [
          { id: "t1", name: "one" },
          { id: "t2", name: "two" },
        ],
      })
    );
    step(db.member.createMany({ data: [{ teamId: "t1", userId: "ann" }] }));
    const row = { orgId: "o1", ownerId: "ann", budget: 10, price: "1.50" };
    const none = { open: false, teamId: null, deletedAt: null };
    step(
      db.project.createMany({
        data: [
          { ...row, ...none, id: "p1", name: "alpha" },
          {
            ...row,
            ...none,
            id: "p2",
            name: "beta",
            ownerId: "bob",
            open: true,
          },
          {
            ...row,
            ...none,
            id: "p3",
            name: "gamma",
            ownerId: "bob",
            teamId: "t2",
          },
          {
            ...row,
            ...none,
            id: "p4",
            name: "delta",
            ownerId: "cat",
            orgId: "o2",
          },
          { ...row, ...none, id: "p5", name: "gone", deletedAt: GONE },
          { ...row, ...none, id: "p6", name: "bare" },
        ],
      })
    );
    step(
      db.project.create({
        data: {
          ...row,
          id: "p7",
          name: "leaf",
          ownerId: "bob",
          parentId: "p1",
        },
      })
    );
    step(
      db.task.createMany({
        data: [
          { title: "a", projectId: "p1", rank: 1, deletedAt: null },
          { title: "b", projectId: "p1", rank: 2, deletedAt: null },
          { title: "c", projectId: "p2", rank: 1, deletedAt: null },
          { title: "d", projectId: "p3", rank: 1, deletedAt: null },
          { title: "e", projectId: "p6", rank: 1, deletedAt: GONE },
        ],
      })
    );
    step(
      db.notice.createMany({
        data: [
          { id: 1, orgId: "o1", open: false, text: "ours" },
          { id: 2, orgId: "o2", open: false, text: "theirs" },
          { id: 3, orgId: null, open: true, text: "all" },
        ],
      })
    );
  });

/** Every row of the tables a case may write, in one order. */
const tablesOf = (db: ExtendedClients["base"]) => [
  define(db, ({ db }) => db.project.findMany({ orderBy: { id: "asc" } })),
  define(db, ({ db }) => db.task.findMany({ orderBy: { id: "asc" } })),
  define(db, ({ db }) => db.notice.findMany({ orderBy: { id: "asc" } })),
];

type Actor = Parameters<ExtendedClients["governed"]["$as"]>[0];

const ann: Actor = {
  userId: "ann",
  orgId: "o1",
  role: "member",
  teamIds: ["t2"],
};
const root: Actor = { ...ann, userId: "root", role: "admin", teamIds: [] };
const guest: Actor = { userId: "guest", role: "member", teamIds: [] };

/** One program called one way, beside what the client answers. */
function made<TInput, TResult, TBound>(
  name: string,
  program: Program<TInput, TResult, TBound>,
  inputs: TInput,
  server: TBound,
  direct: () => Promise<TResult>,
  refused = false
): Case {
  return {
    name,
    inputs: inputs as Record<string, unknown>,
    server: server as Record<string, unknown>,
    plan: program.plan as Case["plan"],
    refused,
    direct,
    program: () =>
      (program as unknown as (...given: unknown[]) => Promise<TResult>)(
        inputs,
        server
      ),
  };
}

const REFUSED = true;

export function extensionCases(clients: ExtendedClients): Case[] {
  const { governed, soft, whole } = clients;
  const cases: Case[] = [];

  // --- permissions: what an actor reads ---
  const listed = define(governed, { input: { text: "string" } }, ({ input }) =>
    governed.project.findMany({
      where: { name: { contains: input.text } },
      orderBy: { id: "asc" },
      include: {
        $access: true,
        team: true,
        parent: true,
        tasks: { orderBy: { id: "asc" } },
      },
    })
  );
  for (const [who, server] of Object.entries({
    ann: { actor: ann },
    root: { actor: root },
    guest: { actor: guest },
    "a key that reads": { actor: ann, scopes: ["project.read"] as const },
    "a key that edits": {
      actor: ann,
      scopes: ["project.update", "task.read"] as const,
    },
    "a key of nothing": { actor: ann, scopes: [] },
  }))
    cases.push(
      made(`projects of ${who}`, listed, { text: "a" }, server, () =>
        governed
          .$as(server.actor, "scopes" in server ? server.scopes : undefined)
          .project.findMany({
            where: { name: { contains: "a" } },
            orderBy: { id: "asc" },
            include: {
              $access: true,
              team: true,
              parent: true,
              tasks: { orderBy: { id: "asc" } },
            },
          })
      )
    );
  // --- an actor without what a rule reads (R6) ---
  const forms = [
    ["an alternative", undefined],
    ["an alternative beside a test", "role"],
    ["a negation", "other"],
  ] as const;
  for (const [form, as] of forms) {
    const program = define(governed, () =>
      governed.notice.findMany({ ...(as && { as }), orderBy: { id: "asc" } })
    );
    for (const [who, actor] of Object.entries({
      ann,
      guest,
      "an admin of no organization": { ...guest, role: "admin" as const },
    }))
      cases.push(
        made(`${form} for ${who}`, program, {}, { actor }, () =>
          governed.$as(actor).notice.findMany({
            ...(as && { as }),
            orderBy: { id: "asc" },
          })
        )
      );
  }
  // --- a field its actor may not read ---
  const selected = define(governed, { input: { id: "string" } }, ({ input }) =>
    governed.project.findUnique({
      where: input,
      select: { id: true, budget: true, $access: ["full"] },
    })
  );
  for (const [who, actor] of Object.entries({ ann, root }))
    cases.push(
      made(
        `a gated field ${who} selects`,
        selected,
        { id: "p2" },
        { actor },
        () =>
          governed.$as(actor).project.findUnique({
            where: { id: "p2" },
            select: { id: true, budget: true, $access: ["full"] },
          }),
        actor === ann
      )
    );
  const compared = define(governed, { input: { least: "int" } }, ({ input }) =>
    governed.project.aggregate({
      where: { OR: [{ budget: { gte: input.least } }, { name: "alpha" }] },
      _count: true,
      _sum: { budget: true },
    })
  );
  for (const [who, actor] of Object.entries({ ann, root }))
    cases.push(
      made(
        `a gated field ${who} filters by`,
        compared,
        { least: 5 },
        { actor },
        () =>
          governed.$as(actor).project.aggregate({
            where: { OR: [{ budget: { gte: 5 } }, { name: "alpha" }] },
            _count: true,
            _sum: { budget: true },
          })
      )
    );

  const ranked = define(governed, { input: { least: "int" } }, ({ input }) =>
    governed.task.findMany({
      where: { rank: { gte: input.least } },
      orderBy: [{ rank: "desc" }, { id: "asc" }],
    })
  );
  for (const [who, actor] of Object.entries({ ann, root }))
    cases.push(
      made(`tasks ${who} ranks`, ranked, { least: 1 }, { actor }, () =>
        governed.$as(actor).task.findMany({
          where: { rank: { gte: 1 } },
          orderBy: [{ rank: "desc" }, { id: "asc" }],
        })
      )
    );

  // --- permissions: what an actor writes ---
  const opened = define(
    governed,
    { input: { id: "string", name: "string", ownerId: "string" } },
    ({ input }) =>
      governed.project.create({ data: { ...input, orgId: "o1", budget: 3 } })
  );
  for (const [name, actor, ownerId, refused] of [
    ["a project of one's own", ann, "ann", false],
    ["a project of another", ann, "bob", REFUSED],
    ["a project of another, by an admin", root, "bob", false],
  ] as const) {
    const inputs = { id: "n1", name: "new", ownerId };
    cases.push(
      made(
        name,
        opened,
        inputs,
        { actor },
        () =>
          governed
            .$as(actor)
            .project.create({ data: { ...inputs, orgId: "o1", budget: 3 } }),
        refused
      )
    );
  }
  const renamed = define(
    governed,
    { input: { id: "string", name: "string" } },
    ({ input }) =>
      governed.project.update({
        where: { id: input.id },
        data: { name: input.name },
      })
  );
  for (const [name, of, server, refused] of [
    ["renames its own", "p1", { actor: ann }, false],
    ["renames another's", "p2", { actor: ann }, REFUSED],
    [
      "renames its own by a key that edits",
      "p1",
      { actor: ann, scopes: ["project.update"] },
      false,
    ],
    [
      "renames its own by a key that reads",
      "p1",
      { actor: ann, scopes: ["project.read"] },
      REFUSED,
    ],
  ] as const)
    cases.push(
      made(
        name,
        renamed,
        { id: of, name: "z" },
        server,
        () =>
          governed
            .$as(server.actor, "scopes" in server ? server.scopes : undefined)
            .project.update({ where: { id: of }, data: { name: "z" } }),
        refused
      )
    );
  const given = define(
    governed,
    { input: { id: "string", ownerId: "string" } },
    ({ input }) =>
      governed.project.update({
        where: { id: input.id },
        data: { ownerId: input.ownerId },
        select: { id: true, ownerId: true },
      })
  );
  for (const [who, actor, refused] of [
    ["its owner", ann, REFUSED],
    ["an admin", root, false],
  ] as const)
    cases.push(
      made(
        `a project given away by ${who}`,
        given,
        { id: "p1", ownerId: "bob" },
        { actor },
        () =>
          governed.$as(actor).project.update({
            where: { id: "p1" },
            data: { ownerId: "bob" },
            select: { id: true, ownerId: true },
          }),
        refused
      )
    );
  const moved = define(
    governed,
    { input: { id: "string", parentId: "string" } },
    ({ input }) =>
      governed.project.update({
        where: { id: input.id },
        data: { parentId: input.parentId },
      })
  );
  for (const [name, of, parentId, refused] of [
    ["under one it edits", "p6", "p1", false],
    ["under one it cannot see", "p6", "p4", REFUSED],
    ["under itself", "p1", "p1", REFUSED],
    ["under one below it", "p1", "p7", REFUSED],
  ] as const)
    cases.push(
      made(
        `a project moved ${name}`,
        moved,
        { id: of, parentId },
        { actor: ann },
        () =>
          governed.$as(ann).project.update({
            where: { id: of },
            data: { parentId },
          }),
        refused
      )
    );
  const tasked = define(
    governed,
    { input: { projectId: "string" } },
    ({ input }) =>
      governed.task.create({
        data: { title: "new", projectId: input.projectId },
        include: { project: true },
      })
  );
  for (const [name, projectId, refused] of [
    ["its own project", "p1", false],
    ["a project it only reads", "p2", REFUSED],
    ["a project it cannot see", "p4", REFUSED],
  ] as const)
    cases.push(
      made(
        `a task in ${name}`,
        tasked,
        { projectId },
        { actor: ann },
        () =>
          governed.$as(ann).task.create({
            data: { title: "new", projectId },
            include: { project: true },
          }),
        refused
      )
    );
  const all = define(governed, { input: { name: "string" } }, ({ input }) =>
    governed.project.updateMany({ where: {}, data: { name: input.name } })
  );
  for (const [who, actor] of Object.entries({ ann, root, guest }))
    cases.push(
      made(`every project ${who} renames`, all, { name: "z" }, { actor }, () =>
        governed
          .$as(actor)
          .project.updateMany({ where: {}, data: { name: "z" } })
      )
    );
  const told = define(governed, { input: { open: "boolean" } }, ({ input }) =>
    governed.notice.update({ where: { id: 1 }, data: { open: input.open } })
  );
  for (const open of [true, false])
    cases.push(
      made(
        `a notice ${open ? "opened" : "left closed"}`,
        told,
        { open },
        { actor: ann },
        () =>
          governed.$as(ann).notice.update({ where: { id: 1 }, data: { open } })
      )
    );
  const held = define(governed, { input: { title: "string" } }, ({ input }) =>
    governed.project.updateMany({
      where: { tasks: { some: { title: input.title } } },
      data: { name: "held" },
    })
  );
  for (const [who, server] of Object.entries({
    ann: { actor: ann },
    root: { actor: root },
    "a key that reads": { actor: ann, scopes: ["project.read"] as const },
    "a key that edits": {
      actor: root,
      scopes: ["project.full", "task.read"] as const,
    },
    "a key of nothing": { actor: root, scopes: [] },
  }))
    cases.push(
      made(
        `projects of a task ${who} renames`,
        held,
        { title: "a" },
        server,
        () =>
          governed
            .$as(server.actor, "scopes" in server ? server.scopes : undefined)
            .project.updateMany({
              where: { tasks: { some: { title: "a" } } },
              data: { name: "held" },
            })
      )
    );
  const removed = define(
    governed,
    { input: { title: "string" } },
    ({ input }) => governed.task.deleteMany({ where: { title: input.title } })
  );
  for (const title of ["a", "c"])
    cases.push(
      made(`tasks '${title}' removed`, removed, { title }, { actor: ann }, () =>
        governed.$as(ann).task.deleteMany({ where: { title } })
      )
    );
  // --- several steps, all of them or none ---
  const planned = define(
    governed,
    { input: { id: "string", title: "string" }, server: { ownerId: "string" } },
    ({ input, server, step }) => {
      const owned = step(
        governed.project.findFirstOrThrow({
          where: { id: input.id, ownerId: server.ownerId },
        })
      );
      step(
        governed.task.create({
          data: { title: input.title, projectId: owned.id },
        })
      );
      return step(
        governed.project.update({
          where: { id: owned.id },
          data: { name: input.title },
          include: { tasks: { orderBy: { id: "asc" } } },
        })
      );
    }
  );
  for (const [name, of, actor, refused] of [
    ["its own", "p1", ann, false],
    ["another's", "p2", ann, REFUSED],
    ["its own, without the right to", "p1", { ...ann, userId: "bob" }, REFUSED],
  ] as const)
    cases.push(
      made(
        `a task planned in ${name}`,
        planned,
        { id: of, title: "t" },
        { actor, ownerId: "ann" },
        () =>
          inUnit(governed.$as(actor), async (tx) => {
            const owned = await tx.project.findFirstOrThrow({
              where: { id: of, ownerId: "ann" },
            });
            await tx.task.create({ data: { title: "t", projectId: owned.id } });
            return tx.project.update({
              where: { id: owned.id },
              data: { name: "t" },
              include: { tasks: { orderBy: { id: "asc" } } },
            });
          }),
        refused
      )
    );

  // --- soft delete ---
  const NOTHING = {} as Record<never, never>;
  const kept = {
    "live rows": undefined,
    "every row": "with",
    "deleted rows": "only",
  } as const;
  for (const [name, deleted] of Object.entries(kept)) {
    const query = {
      ...(deleted && { deleted }),
      orderBy: { id: "asc" },
      include: { tasks: { orderBy: { id: "asc" } }, parent: true },
    } as const;
    cases.push(
      made(
        `projects, ${name}`,
        define(soft, { input: { org: "string" } }, ({ input }) =>
          soft.project.findMany({ ...query, where: { orgId: input.org } })
        ),
        { org: "o1" },
        NOTHING,
        () => soft.project.findMany({ ...query, where: { orgId: "o1" } })
      ),
      made(
        `how many, ${name}`,
        define(soft, () => soft.task.count({ ...(deleted && { deleted }) })),
        NOTHING,
        NOTHING,
        () => soft.task.count({ ...(deleted && { deleted }) })
      )
    );
  }
  const dropped = define(soft, { input: { id: "string" } }, ({ input }) =>
    soft.project.delete({ where: input })
  );
  for (const [name, of, refused] of [
    ["a project of no task", "p4", false],
    ["a project of a deleted task", "p6", false],
    ["a project of a live task", "p2", REFUSED],
    ["a project another hangs from", "p1", REFUSED],
    ["a project already deleted", "p5", REFUSED],
    ["a project that is not there", "none", REFUSED],
  ] as const)
    cases.push(
      made(
        `deletes ${name}`,
        dropped,
        { id: of },
        NOTHING,
        () => soft.project.delete({ where: { id: of } }),
        refused
      )
    );
  const swept = define(soft, { input: { title: "string" } }, ({ input }) =>
    soft.task.deleteMany({ where: { title: { gte: input.title } } })
  );
  const sweptProjects = define(
    soft,
    { input: { ids: "string[]" } },
    ({ input }) => soft.project.deleteMany({ where: { id: { in: input.ids } } })
  );
  cases.push(
    made("sweeps tasks", swept, { title: "b" }, NOTHING, () =>
      soft.task.deleteMany({ where: { title: { gte: "b" } } })
    ),
    made(
      "sweeps projects no task holds",
      sweptProjects,
      { ids: ["p4", "p5", "p6"] },
      NOTHING,
      () =>
        soft.project.deleteMany({ where: { id: { in: ["p4", "p5", "p6"] } } })
    ),
    made(
      "sweeps projects a task holds",
      sweptProjects,
      { ids: ["p4", "p3"] },
      NOTHING,
      () => soft.project.deleteMany({ where: { id: { in: ["p4", "p3"] } } }),
      REFUSED
    )
  );
  const back = define(soft, { input: { id: "string" } }, ({ input }) =>
    soft.project.restore({ where: input })
  );
  const purged = define(soft, { input: { id: "string" } }, ({ input }) =>
    soft.project.purge({ where: input, select: { id: true, name: true } })
  );
  const hard = define(soft, { input: { id: "string" } }, ({ input }) =>
    soft.project.delete({ where: input, mode: "hard" })
  );
  for (const [of, refused] of [
    ["p5", false],
    ["p6", REFUSED],
  ] as const)
    cases.push(
      made(
        `restores ${of}`,
        back,
        { id: of },
        NOTHING,
        () => soft.project.restore({ where: { id: of } }),
        refused
      ),
      made(
        `purges ${of}`,
        purged,
        { id: of },
        NOTHING,
        () =>
          soft.project.purge({
            where: { id: of },
            select: { id: true, name: true },
          }),
        refused
      )
    );
  const backAll = define(soft, { input: { since: "dateTime" } }, ({ input }) =>
    soft.task.restoreMany({ where: { deletedAt: { gte: input.since } } })
  );
  const purgedAll = define(soft, { input: { title: "string" } }, ({ input }) =>
    soft.task.purgeMany({ where: { title: { gte: input.title } } })
  );
  cases.push(
    made("removes a project for good", hard, { id: "p4" }, NOTHING, () =>
      soft.project.delete({ where: { id: "p4" }, mode: "hard" })
    ),
    made("restores every task", backAll, { since: GONE }, NOTHING, () =>
      soft.task.restoreMany({ where: { deletedAt: { gte: GONE } } })
    ),
    made("purges every task", purgedAll, { title: "a" }, NOTHING, () =>
      soft.task.purgeMany({ where: { title: { gte: "a" } } })
    )
  );

  // --- all of them ---
  const page = define(whole, { input: { take: "int" } }, ({ input }) =>
    whole.project.findMany({
      take: input.take,
      include: { tasks: true, $access: ["update"] },
    })
  );
  const removal = define(whole, { input: { id: "string" } }, ({ input }) =>
    whole.project.delete({ where: input })
  );
  const entry = define(
    whole,
    { input: { id: "string", name: "string" } },
    ({ input }) =>
      whole.project.create({ data: { ...input, orgId: "o1", ownerId: "ann" } })
  );
  const edit = define(
    whole,
    { input: { id: "string", name: "string" } },
    ({ input }) =>
      whole.project.update({
        where: { id: input.id },
        data: { name: input.name },
      })
  );
  for (const [who, actor] of Object.entries({ ann, root }))
    cases.push(
      made(`a page of ${who}`, page, { take: 2 }, { actor }, () =>
        whole.$as(actor).project.findMany({
          take: 2,
          include: { tasks: true, $access: ["update"] },
        })
      ),
      made(
        `a project ${who} deletes`,
        removal,
        { id: "p6" },
        { actor },
        () => whole.$as(actor).project.delete({ where: { id: "p6" } }),
        actor === ann
      ),
      made(
        `a project ${who} opens`,
        entry,
        { id: "n1", name: "n" },
        { actor },
        () =>
          whole.$as(actor).project.create({
            data: { id: "n1", name: "n", orgId: "o1", ownerId: "ann" },
          })
      ),
      made(
        `a project ${who} edits`,
        edit,
        { id: "p1", name: "n" },
        { actor },
        () =>
          whole
            .$as(actor)
            .project.update({ where: { id: "p1" }, data: { name: "n" } })
      )
    );
  const work = define(whole, { input: { projectId: "string" } }, ({ input }) =>
    whole.task.create({ data: { title: "n", projectId: input.projectId } })
  );
  cases.push(
    made(
      "a task takes its rank",
      work,
      { projectId: "p1" },
      { actor: ann },
      () =>
        whole.$as(ann).task.create({ data: { title: "n", projectId: "p1" } })
    ),
    made(
      "a task in a deleted project",
      work,
      { projectId: "p5" },
      { actor: ann },
      () =>
        whole.$as(ann).task.create({ data: { title: "n", projectId: "p5" } }),
      REFUSED
    )
  );
  return cases;
}

/** `work` in a transaction, where the database holds one. */
function inUnit<TClient extends { readonly $driver: AnyDriver }, TResult>(
  client: TClient,
  work: (tx: TClient) => Promise<TResult>
): Promise<TResult> {
  const { $transaction } = client as unknown as {
    $transaction(body: (tx: unknown) => Promise<TResult>): Promise<TResult>;
  };
  return client.$driver.supportsTransactions
    ? $transaction((tx) => work(tx as TClient))
    : work(client);
}

const comparable = (outcome: Outcome) => comparableTo(outcome);

export const EXTENSIONS = {
  resets: RESETS,
  client: extendedClients,
  base: ({ base }: ExtendedClients) => base,
  seeds: ({ base }: ExtendedClients) => [SEEDS(base)],
  tables: ({ base }: ExtendedClients) => tablesOf(base),
  comparable,
  settle: async ({
    db,
    reset,
    send,
  }: {
    readonly db: ExtendedClients;
    readonly reset: readonly string[];
    readonly send?: Send;
  }) => {
    const { base } = db;
    const cases = extensionCases(db);
    const seed = SEEDS(base);
    const tables = tablesOf(base);
    const outcomes = await settleCases(cases, {
      start: async () => {
        for (const sql of reset) await base.$executeRawUnsafe(sql);
        await seed();
      },
      state: async () => {
        const state: unknown[] = [];
        for (const table of tables) state.push(portable(await table()));
        return state;
      },
      comparable,
      undone: base.$driver.supportsTransactions,
      ...(send && { send }),
    });
    return { cases, ...outcomes };
  },
};
