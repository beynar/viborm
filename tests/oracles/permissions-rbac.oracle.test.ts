import { createClient } from "@client/client";
import { PGliteDriver } from "@drivers/pglite";
import { SQLite3Driver } from "@drivers/sqlite3";
import {
  ClientInitializationError,
  ForbiddenError,
  NestedWriteError,
  NotFoundError,
  UniqueConstraintError,
  UnsupportedOperationError,
  ValidationError,
  VibORMErrorCode,
} from "@errors";
import { extension, rule } from "@extensions";
import { pushV1 as push } from "@migrations/push-v1";
import { s } from "@schema";
import { MemoryCache } from "@src/cache/drivers/memory";
import { cache } from "@src/cache/exports";
import { permissions } from "@src/permissions";
import { actorContract } from "@src/permissions/actor";
import { softDelete } from "@src/soft-delete/index";
import { v } from "@src/validation";
import {
  differs,
  type Observation,
  oracleProperty,
  pass,
  violation,
} from "@tanstack/oracles";
import { openTestPGlite } from "@tests/fixtures/pglite-lifecycle";
import fc from "fast-check";
import { expect, test } from "vitest";

/**
 * Oracle Suite — RBAC & Row-Level Security (`viborm/permissions`).
 *
 * Covers:
 * 1. Read & relation isolation across PGlite, SQLite3, and an independent pure
 *    JS reference model: randomized actors (admin/manager/member/guest/anonymous),
 *    restricted credential scopes (including transitive implication), `as` modes
 *    (actions & domains), nested 3-level `include`/`select`, relational `where`
 *    probes (`some`/`every`/`none`/`is`) proving forbidden child rows never leak
 *    existence, read-gated fields, and `$access` projection parity.
 * 2. Write gates, field-level `fields[f].write` replacement, post-mutation
 *    `check` (moves across `orgId` / `projectId` / `archived`), `upsert`, nested
 *    writes, unlisted model & unknown `as` mode `ForbiddenError` refusals,
 *    `$access` validation refusals, and composition with `softDelete` + `cache`
 *    (volatile by default; strict cross-actor & cross-scope isolation under
 *    `cache: "allow"`).
 * 3. Compiler & actor-contract admission boundaries (`actorContract`,
 *    `policy.compile(schema)`, `tenant`, `$if`, `$exists`, `{ $row, up }`,
 *    implication/absorption, retired keys, circular rules, and invalid scopes).
 */

// =============================================================================
// Schema & Policy
// =============================================================================

const org = s.model({
  id: s.string().id(),
  name: s.string(),
  members: s.toMany(() => member),
  projects: s.toMany(() => project),
});

const member = s.model({
  id: s.string().id(),
  orgId: s.string(),
  userId: s.string(),
  role: s.string(),
  org: s
    .toOne(() => org)
    .fields("orgId")
    .references("id")
    .onDelete("cascade"),
});

const project = s.model({
  id: s.string().id(),
  orgId: s.string(),
  name: s.string(),
  ownerId: s.string(),
  visibility: s.string(), // "public" | "team" | "private"
  budget: s.int(),
  deletedAt: s.dateTime().nullable(),
  org: s
    .toOne(() => org)
    .fields("orgId")
    .references("id")
    .onDelete("cascade"),
  tasks: s.toMany(() => task),
});

const task = s.model({
  id: s.string().id(),
  orgId: s.string(),
  projectId: s.string(),
  assigneeId: s.string().nullable(),
  title: s.string(),
  secret: s.string(),
  priority: s.int(),
  archived: s.boolean().default(false),
  deletedAt: s.dateTime().nullable(),
  project: s
    .toOne(() => project)
    .fields("projectId")
    .references("id")
    .onDelete("cascade"),
  comments: s.toMany(() => comment),
  tags: s.toMany(() => tag),
});

const comment = s.model({
  id: s.string().id(),
  orgId: s.string(),
  taskId: s.string(),
  authorId: s.string(),
  body: s.string(),
  deletedAt: s.dateTime().nullable(),
  task: s
    .toOne(() => task)
    .fields("taskId")
    .references("id")
    .onDelete("cascade"),
});

const tag = s.model({
  id: s.string().id(),
  orgId: s.string(),
  label: s.string(),
  tasks: s.toMany(() => task),
});

const unlistedAudit = s.model({
  id: s.string().id(),
  orgId: s.string(),
  note: s.string(),
});

const rbacSchema = {
  org,
  member,
  project,
  task,
  comment,
  tag,
  unlistedAudit,
};

type Role = "admin" | "manager" | "member" | "guest" | "anonymous";

interface TestActor {
  readonly id: string;
  readonly orgId: string;
  readonly role: Role;
  readonly clearance?: number;
  readonly meta?: { readonly department?: string };
}

const ActorSchema = v.object({
  id: v.string(),
  orgId: v.string(),
  role: v.union([
    v.literal("admin"),
    v.literal("manager"),
    v.literal("member"),
    v.literal("guest"),
    v.literal("anonymous"),
  ]),
  clearance: v.optional(v.number()),
  meta: v.optional(v.object({ department: v.optional(v.string()) })),
});

function buildPolicy(options?: { readonly cache?: "allow" }) {
  return permissions({
    actor: ActorSchema,
    ...(options?.cache ? { cache: options.cache } : {}),
    tenant: {
      field: "orgId",
      actor: "orgId",
      except: ["member"],
    },
    models: {
      org: {
        actions: { read: [] },
        read: { id: { actor: "orgId" } },
      },
      member: {
        actions: { read: [] },
        read: {
          OR: [
            { userId: { actor: "id" } },
            {
              AND: [
                { orgId: { actor: "orgId" } },
                { actor: { role: "admin" } },
              ],
            },
          ],
        },
      },
      project: {
        mandatory: { orgId: { actor: "orgId" } },
        actions: {
          read: [],
          create: [],
          update: ["read"],
          delete: ["update"],
          manage: ["delete"],
        },
        fields: {
          budget: { read: "manage", write: "manage" },
        },
        domains: {
          publicOnly: { visibility: "public" },
        },
        read: {
          OR: [
            { actor: { role: "admin" } },
            { visibility: "public" },
            {
              AND: [
                { visibility: "team" },
                {
                  $exists: {
                    member: {
                      orgId: { actor: "orgId" },
                      userId: { actor: "id" },
                      role: { in: ["manager", "member"] },
                    },
                  },
                },
              ],
            },
            { ownerId: { actor: "id" } },
          ],
        },
        create: {
          OR: [
            { actor: { role: "admin" } },
            {
              AND: [
                { actor: { role: "manager" } },
                { ownerId: { actor: "id" } },
              ],
            },
          ],
        },
        update: {
          OR: [
            { actor: { role: "admin" } },
            {
              AND: [
                { actor: { role: "manager" } },
                { ownerId: { actor: "id" } },
              ],
            },
          ],
        },
        delete: { actor: { role: "admin" } },
        manage: {
          OR: [
            { actor: { role: "admin" } },
            {
              AND: [
                { actor: { role: "manager" } },
                { ownerId: { actor: "id" } },
                { $if: { control: "actor", path: "clearance", in: [2, 3] } },
              ],
            },
          ],
        },
      },
      task: {
        mandatory: { orgId: { actor: "orgId" } },
        actions: {
          read: [],
          create: [],
          update: ["read"],
          delete: ["update"],
          readSecret: ["read"],
          writeSecret: ["update", "readSecret"],
        },
        fields: {
          secret: { read: "readSecret", write: "writeSecret" },
        },
        domains: {
          activeOnly: { archived: false },
        },
        read: {
          AND: [
            { project: "read" },
            {
              OR: [
                { actor: { role: "admin" } },
                { actor: { role: "manager" } },
                { assigneeId: { actor: "id" } },
                { AND: [{ archived: false }, { priority: { lte: 2 } }] },
              ],
            },
          ],
        },
        create: {
          AND: [
            { project: "update" },
            {
              OR: [
                { actor: { role: "admin" } },
                {
                  AND: [{ actor: { role: "manager" } }, { archived: false }],
                },
              ],
            },
          ],
        },
        update: (action) => ({
          AND: [
            { project: "read" },
            {
              OR: [
                { actor: { role: "admin" } },
                { actor: { role: "manager" } },
                {
                  AND: [
                    { actor: { role: "member" } },
                    { assigneeId: { actor: "id" } },
                    ...(action === "update" ? [{ archived: false }] : []),
                  ],
                },
              ],
            },
          ],
        }),
        delete: {
          AND: [
            { project: "read" },
            {
              OR: [
                { actor: { role: "admin" } },
                {
                  AND: [
                    { actor: { role: "manager" } },
                    { project: { ownerId: { actor: "id" } } },
                  ],
                },
              ],
            },
          ],
        },
        readSecret: {
          AND: [
            { project: "read" },
            {
              OR: [
                { actor: { role: "admin" } },
                {
                  AND: [
                    { actor: { role: "manager" } },
                    {
                      $if: { control: "actor", path: "clearance", in: [2, 3] },
                    },
                  ],
                },
              ],
            },
          ],
        },
        writeSecret: {
          AND: [{ project: "read" }, { actor: { role: "admin" } }],
        },
      },
      comment: {
        mandatory: { orgId: { actor: "orgId" } },
        actions: {
          read: [],
          create: [],
          update: ["read"],
          delete: ["update"],
        },
        read: {
          task: "read",
        },
        create: {
          AND: [{ task: "read" }, { authorId: { actor: "id" } }],
        },
        "update, delete": {
          AND: [
            { task: "read" },
            {
              OR: [{ actor: { role: "admin" } }, { authorId: { actor: "id" } }],
            },
          ],
        },
      },
      tag: {
        mandatory: { orgId: { actor: "orgId" } },
        actions: { read: [], create: [] },
        read: true,
        create: {
          OR: [{ actor: { role: "admin" } }, { actor: { role: "manager" } }],
        },
      },
    },
  });
}

// =============================================================================
// Seed Dataset & Independent Pure JS Reference Model
// =============================================================================

interface OrgRow {
  readonly id: string;
  readonly name: string;
}
interface MemberRow {
  readonly id: string;
  readonly orgId: string;
  readonly userId: string;
  readonly role: string;
}
interface ProjectRow {
  readonly id: string;
  readonly orgId: string;
  readonly name: string;
  readonly ownerId: string;
  readonly visibility: string;
  readonly budget: number;
  readonly deletedAt: Date | null;
}
interface TaskRow {
  readonly id: string;
  readonly orgId: string;
  readonly projectId: string;
  readonly assigneeId: string | null;
  readonly title: string;
  readonly secret: string;
  readonly priority: number;
  readonly archived: boolean;
  readonly deletedAt: Date | null;
}
interface CommentRow {
  readonly id: string;
  readonly orgId: string;
  readonly taskId: string;
  readonly authorId: string;
  readonly body: string;
  readonly deletedAt: Date | null;
}
interface TagRow {
  readonly id: string;
  readonly orgId: string;
  readonly label: string;
}
interface TaskTagRow {
  readonly taskId: string;
  readonly tagId: string;
}

interface Dataset {
  readonly orgs: readonly OrgRow[];
  readonly members: readonly MemberRow[];
  readonly projects: readonly ProjectRow[];
  readonly tasks: readonly TaskRow[];
  readonly comments: readonly CommentRow[];
  readonly tags: readonly TagRow[];
  readonly taskTags: readonly TaskTagRow[];
}

const DELETED_TS = new Date("2026-01-01T00:00:00.000Z");

const SEED_DATA: Dataset = {
  orgs: [
    { id: "org1", name: "Acme" },
    { id: "org2", name: "Globex" },
  ],
  members: [
    { id: "m1", orgId: "org1", userId: "u-admin1", role: "admin" },
    { id: "m2", orgId: "org1", userId: "u-mgr1", role: "manager" },
    { id: "m3", orgId: "org1", userId: "u-mem1", role: "member" },
    { id: "m4", orgId: "org2", userId: "u-admin2", role: "admin" },
    { id: "m5", orgId: "org2", userId: "u-mgr2", role: "manager" },
  ],
  projects: [
    {
      id: "p1",
      orgId: "org1",
      name: "Public Alpha",
      ownerId: "u-mgr1",
      visibility: "public",
      budget: 1000,
      deletedAt: null,
    },
    {
      id: "p2",
      orgId: "org1",
      name: "Team Beta",
      ownerId: "u-mgr1",
      visibility: "team",
      budget: 2500,
      deletedAt: null,
    },
    {
      id: "p3",
      orgId: "org1",
      name: "Private Gamma",
      ownerId: "u-admin1",
      visibility: "private",
      budget: 9000,
      deletedAt: null,
    },
    {
      id: "p4",
      orgId: "org1",
      name: "Member Owned",
      ownerId: "u-mem1",
      visibility: "private",
      budget: 500,
      deletedAt: null,
    },
    {
      id: "p5",
      orgId: "org2",
      name: "Globex Public",
      ownerId: "u-mgr2",
      visibility: "public",
      budget: 4000,
      deletedAt: null,
    },
    {
      id: "p6-del",
      orgId: "org1",
      name: "Deleted Project",
      ownerId: "u-mgr1",
      visibility: "public",
      budget: 700,
      deletedAt: DELETED_TS,
    },
  ],
  tasks: [
    {
      id: "t1",
      orgId: "org1",
      projectId: "p1",
      assigneeId: "u-mem1",
      title: "Low Active",
      secret: "sec-low",
      priority: 1,
      archived: false,
      deletedAt: null,
    },
    {
      id: "t2",
      orgId: "org1",
      projectId: "p1",
      assigneeId: "u-mgr1",
      title: "High Active",
      secret: "sec-high-p1",
      priority: 5,
      archived: false,
      deletedAt: null,
    },
    {
      id: "t3",
      orgId: "org1",
      projectId: "p2",
      assigneeId: "u-mem1",
      title: "Team Archived",
      secret: "sec-arch",
      priority: 1,
      archived: true,
      deletedAt: null,
    },
    {
      id: "t4",
      orgId: "org1",
      projectId: "p3",
      assigneeId: "u-admin1",
      title: "Private Secret",
      secret: "sec-private-gamma",
      priority: 1,
      archived: false,
      deletedAt: null,
    },
    {
      id: "t5",
      orgId: "org1",
      projectId: "p4",
      assigneeId: null,
      title: "Unassigned Member Proj",
      secret: "sec-p4",
      priority: 2,
      archived: false,
      deletedAt: null,
    },
    {
      id: "t6",
      orgId: "org2",
      projectId: "p5",
      assigneeId: "u-mgr2",
      title: "Globex Task",
      secret: "sec-globex",
      priority: 1,
      archived: false,
      deletedAt: null,
    },
    {
      id: "t7-del-proj",
      orgId: "org1",
      projectId: "p6-del",
      assigneeId: "u-mem1",
      title: "Under Deleted Project",
      secret: "sec-under-del",
      priority: 1,
      archived: false,
      deletedAt: null,
    },
    {
      id: "t8-del",
      orgId: "org1",
      projectId: "p1",
      assigneeId: "u-mem1",
      title: "Deleted Task",
      secret: "sec-del-task",
      priority: 1,
      archived: false,
      deletedAt: DELETED_TS,
    },
  ],
  comments: [
    {
      id: "c1",
      orgId: "org1",
      taskId: "t1",
      authorId: "u-mem1",
      body: "On low active",
      deletedAt: null,
    },
    {
      id: "c2",
      orgId: "org1",
      taskId: "t2",
      authorId: "u-mgr1",
      body: "On high active",
      deletedAt: null,
    },
    {
      id: "c3",
      orgId: "org1",
      taskId: "t4",
      authorId: "u-admin1",
      body: "On private gamma",
      deletedAt: null,
    },
    {
      id: "c4",
      orgId: "org2",
      taskId: "t6",
      authorId: "u-mgr2",
      body: "On globex",
      deletedAt: null,
    },
    {
      id: "c5-del",
      orgId: "org1",
      taskId: "t1",
      authorId: "u-mem1",
      body: "Deleted comment",
      deletedAt: DELETED_TS,
    },
  ],
  tags: [
    { id: "tag1", orgId: "org1", label: "urgent" },
    { id: "tag2", orgId: "org1", label: "backend" },
    { id: "tag3", orgId: "org2", label: "globex-tag" },
  ],
  taskTags: [
    { taskId: "t1", tagId: "tag1" },
    { taskId: "t1", tagId: "tag2" },
    { taskId: "t4", tagId: "tag1" },
    { taskId: "t6", tagId: "tag3" },
  ],
};

// Pure JS reference model — independent of VibORM's compiler
const SCOPE_IMPLICATIONS: Readonly<Record<string, readonly string[]>> = {
  "org.read": ["org.read"],
  "member.read": ["member.read"],
  "project.read": ["project.read"],
  "project.create": ["project.create"],
  "project.update": ["project.update", "project.read"],
  "project.delete": ["project.delete", "project.update", "project.read"],
  "project.manage": [
    "project.manage",
    "project.delete",
    "project.update",
    "project.read",
  ],
  "task.read": ["task.read"],
  "task.create": ["task.create"],
  "task.update": ["task.update", "task.read"],
  "task.delete": ["task.delete", "task.update", "task.read"],
  "task.readSecret": ["task.readSecret", "task.read"],
  "task.writeSecret": [
    "task.writeSecret",
    "task.update",
    "task.readSecret",
    "task.read",
  ],
  "comment.read": ["comment.read"],
  "comment.create": ["comment.create"],
  "comment.update": ["comment.update", "comment.read"],
  "comment.delete": ["comment.delete", "comment.update", "comment.read"],
  "tag.read": ["tag.read"],
  "tag.create": ["tag.create"],
};

function expandScopes(
  scopes: readonly string[] | undefined
): ReadonlySet<string> | null {
  if (scopes === undefined) return null; // unrestricted
  const set = new Set<string>();
  for (const sc of scopes) {
    for (const implied of SCOPE_IMPLICATIONS[sc] ?? []) set.add(implied);
  }
  return set;
}

function hasScope(expanded: ReadonlySet<string> | null, key: string): boolean {
  return expanded === null || expanded.has(key);
}

interface PureModelEvaluator {
  readonly canProject: (
    p: ProjectRow,
    action: "read" | "update" | "delete" | "manage"
  ) => boolean;
  readonly canTask: (
    t: TaskRow,
    action: "read" | "update" | "delete" | "readSecret" | "writeSecret"
  ) => boolean;
  readonly canComment: (
    c: CommentRow,
    action: "read" | "update" | "delete"
  ) => boolean;
  readonly canTagRead: (tg: TagRow) => boolean;
  readonly liveProjects: readonly ProjectRow[];
  readonly liveTasks: readonly TaskRow[];
  readonly liveComments: readonly CommentRow[];
}

function createPureEvaluator(
  data: Dataset,
  actor: TestActor,
  scopes: readonly string[] | undefined,
  respectTombstones: boolean
): PureModelEvaluator {
  const expanded = expandScopes(scopes);
  const liveProjects = respectTombstones
    ? data.projects.filter((p) => p.deletedAt === null)
    : data.projects;
  const liveTasks = respectTombstones
    ? data.tasks.filter((t) => t.deletedAt === null)
    : data.tasks;
  const liveComments = respectTombstones
    ? data.comments.filter((c) => c.deletedAt === null)
    : data.comments;

  const projectById = new Map(liveProjects.map((p) => [p.id, p]));
  const taskById = new Map(liveTasks.map((t) => [t.id, t]));

  const isTeamMember = data.members.some(
    (m) =>
      m.orgId === actor.orgId &&
      m.userId === actor.id &&
      (m.role === "manager" || m.role === "member")
  );

  // Raw predicates P(model, action) without scope gate (for inheritance & inlining)
  const rawProjectManage = (p: ProjectRow): boolean =>
    p.orgId === actor.orgId &&
    (actor.role === "admin" ||
      (actor.role === "manager" &&
        p.ownerId === actor.id &&
        (actor.clearance === 2 || actor.clearance === 3)));

  const rawProjectDelete = (p: ProjectRow): boolean =>
    p.orgId === actor.orgId && (actor.role === "admin" || rawProjectManage(p));

  const rawProjectUpdate = (p: ProjectRow): boolean =>
    p.orgId === actor.orgId &&
    (actor.role === "admin" ||
      (actor.role === "manager" && p.ownerId === actor.id) ||
      rawProjectDelete(p));

  const rawProjectRead = (p: ProjectRow): boolean =>
    p.orgId === actor.orgId &&
    (actor.role === "admin" ||
      p.visibility === "public" ||
      (p.visibility === "team" && isTeamMember) ||
      p.ownerId === actor.id ||
      rawProjectUpdate(p));

  const canProject = (
    p: ProjectRow,
    action: "read" | "update" | "delete" | "manage"
  ): boolean => {
    if (respectTombstones && p.deletedAt !== null) return false;
    if (!hasScope(expanded, `project.${action}`)) return false;
    if (action === "manage") return rawProjectManage(p);
    if (action === "delete") return rawProjectDelete(p);
    if (action === "update") return rawProjectUpdate(p);
    return rawProjectRead(p);
  };

  // Note: `project: "read"` inlines P(project, read) (without project.read scope gate,
  // but still respecting soft-delete tombstones because softDelete is a separate layer).
  const taskProjectReadable = (t: TaskRow): boolean => {
    const p = projectById.get(t.projectId);
    return p !== undefined && rawProjectRead(p);
  };

  const rawTaskWriteSecret = (t: TaskRow): boolean =>
    t.orgId === actor.orgId && taskProjectReadable(t) && actor.role === "admin";

  const rawTaskReadSecret = (t: TaskRow): boolean =>
    t.orgId === actor.orgId &&
    taskProjectReadable(t) &&
    (actor.role === "admin" ||
      (actor.role === "manager" &&
        (actor.clearance === 2 || actor.clearance === 3)) ||
      rawTaskWriteSecret(t));

  const rawTaskDelete = (t: TaskRow): boolean => {
    if (t.orgId !== actor.orgId || !taskProjectReadable(t)) return false;
    const p = projectById.get(t.projectId)!;
    return (
      actor.role === "admin" ||
      (actor.role === "manager" && p.ownerId === actor.id)
    );
  };

  const rawTaskUpdate = (t: TaskRow): boolean =>
    t.orgId === actor.orgId &&
    taskProjectReadable(t) &&
    (actor.role === "admin" ||
      actor.role === "manager" ||
      (actor.role === "member" && t.assigneeId === actor.id && !t.archived) ||
      rawTaskDelete(t) ||
      rawTaskWriteSecret(t));

  const rawTaskRead = (t: TaskRow): boolean =>
    t.orgId === actor.orgId &&
    taskProjectReadable(t) &&
    (actor.role === "admin" ||
      actor.role === "manager" ||
      t.assigneeId === actor.id ||
      (!t.archived && t.priority <= 2) ||
      rawTaskUpdate(t) ||
      rawTaskReadSecret(t));

  const canTask = (
    t: TaskRow,
    action: "read" | "update" | "delete" | "readSecret" | "writeSecret"
  ): boolean => {
    if (respectTombstones && t.deletedAt !== null) return false;
    if (!hasScope(expanded, `task.${action}`)) return false;
    if (action === "writeSecret") return rawTaskWriteSecret(t);
    if (action === "readSecret") return rawTaskReadSecret(t);
    if (action === "delete") return rawTaskDelete(t);
    if (action === "update") return rawTaskUpdate(t);
    return rawTaskRead(t);
  };

  const commentTaskReadable = (c: CommentRow): boolean => {
    const t = taskById.get(c.taskId);
    return t !== undefined && rawTaskRead(t);
  };

  const rawCommentUpdateOrDelete = (c: CommentRow): boolean =>
    c.orgId === actor.orgId &&
    commentTaskReadable(c) &&
    (actor.role === "admin" || c.authorId === actor.id);

  const rawCommentRead = (c: CommentRow): boolean =>
    c.orgId === actor.orgId &&
    (commentTaskReadable(c) || rawCommentUpdateOrDelete(c));

  const canComment = (
    c: CommentRow,
    action: "read" | "update" | "delete"
  ): boolean => {
    if (respectTombstones && c.deletedAt !== null) return false;
    if (!hasScope(expanded, `comment.${action}`)) return false;
    if (action === "read") return rawCommentRead(c);
    return rawCommentUpdateOrDelete(c);
  };

  const canTagRead = (tg: TagRow): boolean =>
    tg.orgId === actor.orgId && hasScope(expanded, "tag.read");

  return {
    canProject,
    canTask,
    canComment,
    canTagRead,
    liveProjects,
    liveTasks,
    liveComments,
  };
}

// =============================================================================
// Shared DB Harness (1 PGlite instance max for the whole file)
// =============================================================================

let sharedPglite: ReturnType<typeof openTestPGlite> | undefined;
let nsCounter = 0;

function getPglite() {
  if (sharedPglite === undefined) {
    sharedPglite = openTestPGlite();
  }
  return sharedPglite;
}

async function seedRawDb(driver: PGliteDriver | SQLite3Driver) {
  const raw = createClient({ schema: rbacSchema, driver });
  await push(raw);
  for (const row of SEED_DATA.orgs) {
    await raw.org.create({ data: row });
  }
  for (const row of SEED_DATA.members) {
    await raw.member.create({ data: row });
  }
  for (const row of SEED_DATA.projects) {
    await raw.project.create({ data: row });
  }
  for (const row of SEED_DATA.tasks) {
    await raw.task.create({ data: row });
  }
  for (const row of SEED_DATA.comments) {
    await raw.comment.create({ data: row });
  }
  for (const row of SEED_DATA.tags) {
    await raw.tag.create({ data: row });
  }
  for (const link of SEED_DATA.taskTags) {
    await raw.task.update({
      where: { id: link.taskId },
      data: { tags: { connect: [{ id: link.tagId }] } },
    });
  }
  await raw.unlistedAudit.create({
    data: { id: "aud1", orgId: "org1", note: "internal" },
  });
  return raw;
}

interface ReadEnv {
  readonly pgClient: ReturnType<typeof makeGovernedClient>;
  readonly sqClient: ReturnType<typeof makeGovernedClient>;
  readonly pgRaw: Awaited<ReturnType<typeof seedRawDb>>;
  readonly sqRaw: Awaited<ReturnType<typeof seedRawDb>>;
}

function makeGovernedClient(
  driver: PGliteDriver | SQLite3Driver,
  options?: {
    readonly withSoftDelete?: boolean;
    readonly withCache?: {
      readonly driver: MemoryCache;
      readonly allow?: boolean;
    };
  }
) {
  const base = createClient({ schema: rbacSchema, driver });
  const policy = buildPolicy(
    options?.withCache?.allow ? { cache: "allow" } : undefined
  );
  let client = base as unknown;
  if (options?.withSoftDelete) {
    client = (client as typeof base).$extends(
      softDelete({
        models: {
          project: { deletedAt: "deletedAt" },
          task: { deletedAt: "deletedAt" },
          comment: { deletedAt: "deletedAt" },
        },
      })
    );
  }
  client = (client as typeof base).$extends(policy);
  if (options?.withCache) {
    client = (client as typeof base).$extends(
      cache({ driver: options.withCache.driver })
    );
  }
  return client as {
    $as: (actor: TestActor, scopes?: readonly string[]) => Record<string, any>;
  };
}

let readEnvPromise: Promise<ReadEnv> | undefined;

async function ensureReadEnv(): Promise<ReadEnv> {
  if (readEnvPromise === undefined) {
    readEnvPromise = (async () => {
      const pg = getPglite();
      nsCounter += 1;
      const ns = `rbac_read_${nsCounter}`;
      await pg.exec(`CREATE SCHEMA "${ns}";`);
      const pgDriver = new PGliteDriver({ client: pg, namespace: ns });
      const sqDriver = new SQLite3Driver();
      const pgRaw = await seedRawDb(pgDriver);
      const sqRaw = await seedRawDb(sqDriver);
      return {
        pgRaw,
        sqRaw,
        pgClient: makeGovernedClient(pgDriver, { withSoftDelete: true }),
        sqClient: makeGovernedClient(sqDriver, { withSoftDelete: true }),
      };
    })();
  }
  return readEnvPromise;
}

// A layer's traversal omits itself, while the independent archive rule
// still applies. The explicit projection is outside both traversal scopes.
type LayerCase = "plain" | "positive" | "negative";
function layerDifference(trace: readonly Observation[], expected: unknown) {
  return (
    differs(
      "postgres",
      "relation traversal excludes only its own layer",
      trace.find((o) => o.checkpoint === "postgres")?.value,
      expected
    ) ??
    differs(
      "sqlite",
      "relation traversal excludes only its own layer",
      trace.find((o) => o.checkpoint === "sqlite")?.value,
      expected
    )
  );
}

oracleProperty<LayerCase, unknown>({
  id: "viborm.permissions.relation-layer-exclusion",
  law: {
    statement:
      "A relation read inside a rule sees the other layer's restrictions in both polarities. The same relation in a projection observes both layers.",
    authority:
      "src/query-engine/raptor3/AGENTS.md — row domains and the exclusion stack",
    limits:
      "One positive or negated to-many predicate on PGlite and SQLite3, with an unscoped control. No independent layer is injected into an unscoped query.",
  },
  owns: [
    "src/query-engine/raptor3/shared/sql-queries.ts",
    "src/extensions/row-domain.ts",
  ],
  histories: {
    enumerated: ["plain", "positive", "negative"],
    states: ["plain", "positive", "negative"],
  },
  label: (shape) => shape,
  model: (shape) =>
    SEED_DATA.projects
      .filter(
        (p) =>
          SEED_DATA.tasks.some(
            (t) =>
              t.projectId === p.id &&
              t.priority === 1 &&
              (shape === "plain" || !t.archived)
          ) !==
          (shape === "negative")
      )
      .map((p) => ({
        id: p.id,
        tasks: SEED_DATA.tasks
          .filter(
            (t) =>
              t.projectId === p.id &&
              (shape === "plain" ||
                (!t.archived && (t.id === "t1" || t.id === "t3")))
          )
          .map((t) => ({ id: t.id })),
      })),
  driver: async (shape, observe) => {
    const { pgRaw, sqRaw } = await ensureReadEnv();
    const probe = { tasks: { some: { priority: 1 } } };
    const run = async (raw: ReadEnv["pgRaw"]) => {
      if (shape === "plain")
        return raw.project.findMany({
          where: probe,
          orderBy: { id: "asc" },
          select: {
            id: true,
            tasks: { orderBy: { id: "asc" }, select: { id: true } },
          },
        });
      const scoped = raw
        .$extends(
          extension("archive", rule({ task: { related: { archived: false } } }))
        )
        .$extends(
          extension(
            "project-view",
            rule({
              project: { root: shape === "positive" ? probe : { NOT: probe } },
              task: { related: { id: { in: ["t1", "t3"] } } },
            })
          )
        );
      return scoped.project.findMany({
        orderBy: { id: "asc" },
        select: {
          id: true,
          tasks: { orderBy: { id: "asc" }, select: { id: true } },
        },
      });
    };
    observe("postgres", await run(pgRaw));
    observe("sqlite", await run(sqRaw));
  },
  check: (_, trace, expected) => layerDifference(trace, expected) ?? pass,
  reached: (shape, trace, expected) =>
    layerDifference(trace, expected) ? [] : [shape],
  calibrations: [
    {
      name: "the task denial masks the project's own positive predicate",
      law: "relation traversal excludes only its own layer",
      history: { enumerated: "positive" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "postgres" ? { ...o, value: [] } : o
        ),
    },
  ],
});

async function withFreshDbPair<T>(
  fn: (pgDriver: PGliteDriver, sqDriver: SQLite3Driver) => Promise<T>
): Promise<T> {
  const pg = getPglite();
  nsCounter += 1;
  const ns = `rbac_write_${nsCounter}`;
  await pg.exec(`CREATE SCHEMA "${ns}";`);
  const pgDriver = new PGliteDriver({ client: pg, namespace: ns });
  const sqDriver = new SQLite3Driver();
  try {
    await seedRawDb(pgDriver);
    await seedRawDb(sqDriver);
    return await fn(pgDriver, sqDriver);
  } finally {
    await sqDriver.disconnect();
    await pg.exec(`DROP SCHEMA IF EXISTS "${ns}" CASCADE;`);
  }
}

// =============================================================================
// 1. Read, Relation Isolation, Modes, Gated Fields & `$access` Oracle
// =============================================================================

const ACTORS: readonly TestActor[] = [
  { id: "u-admin1", orgId: "org1", role: "admin", clearance: 3 },
  {
    id: "u-mgr1",
    orgId: "org1",
    role: "manager",
    clearance: 2,
    meta: { department: "eng" },
  },
  { id: "u-mgr1-low", orgId: "org1", role: "manager", clearance: 1 },
  { id: "u-mem1", orgId: "org1", role: "member", clearance: 1 },
  { id: "u-guest1", orgId: "org1", role: "guest" },
  { id: "u-anon1", orgId: "org1", role: "anonymous" },
  { id: "u-admin2", orgId: "org2", role: "admin", clearance: 3 },
  { id: "u-mgr2", orgId: "org2", role: "manager", clearance: 2 },
];

const SCOPE_SETS: readonly (readonly string[] | undefined)[] = [
  undefined, // unrestricted
  ["project.read", "task.read", "comment.read", "tag.read"],
  ["project.update", "task.update", "comment.update", "tag.read"], // update implies read!
  ["task.readSecret", "project.read"],
  ["project.read"], // no task.read!
  [], // empty scopes: nothing allowed!
];

type ReadScenario =
  | "project-3level-tree-and-access"
  | "task-relational-where-no-leak-and-count"
  | "task-modes-and-aggregate"
  | "gated-fields-and-findUnique-probes";

interface ReadQueryInput {
  readonly actorIdx: number;
  readonly scopeIdx: number;
  readonly scenario: ReadScenario;
  readonly secretProbe: string;
}

const readQueryArb: fc.Arbitrary<ReadQueryInput> = fc.record({
  actorIdx: fc.integer({ min: 0, max: ACTORS.length - 1 }),
  scopeIdx: fc.integer({ min: 0, max: SCOPE_SETS.length - 1 }),
  scenario: fc.constantFrom<ReadScenario>(
    "project-3level-tree-and-access",
    "task-relational-where-no-leak-and-count",
    "task-modes-and-aggregate",
    "gated-fields-and-findUnique-probes"
  ),
  secretProbe: fc.constantFrom(
    "sec-private-gamma",
    "sec-high-p1",
    "sec-globex",
    "sec-low",
    "sec-del-task"
  ),
});

function expectedReadResult(input: ReadQueryInput): unknown {
  const actor = ACTORS[input.actorIdx]!;
  const scopes = SCOPE_SETS[input.scopeIdx];
  const ev = createPureEvaluator(SEED_DATA, actor, scopes, true);

  if (input.scenario === "project-3level-tree-and-access") {
    const projects = ev.liveProjects
      .filter((p) => ev.canProject(p, "read"))
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((p) => {
        const tasks = ev.liveTasks
          .filter((t) => t.projectId === p.id && ev.canTask(t, "read"))
          .sort((a, b) => a.id.localeCompare(b.id))
          .map((t) => {
            const comments = ev.liveComments
              .filter((c) => c.taskId === t.id && ev.canComment(c, "read"))
              .sort((a, b) => a.id.localeCompare(b.id))
              .map((c) => ({ id: c.id, body: c.body }));
            const tags = SEED_DATA.taskTags
              .filter((l) => l.taskId === t.id)
              .map((l) => SEED_DATA.tags.find((tg) => tg.id === l.tagId)!)
              .filter((tg) => ev.canTagRead(tg))
              .sort((a, b) => a.id.localeCompare(b.id))
              .map((tg) => tg.label);
            return {
              id: t.id,
              title: t.title,
              $access: {
                read: ev.canTask(t, "read"),
                update: ev.canTask(t, "update"),
                delete: ev.canTask(t, "delete"),
                readSecret: ev.canTask(t, "readSecret"),
                writeSecret: ev.canTask(t, "writeSecret"),
              },
              comments,
              tags,
            };
          });
        return {
          id: p.id,
          name: p.name,
          $access: {
            read: ev.canProject(p, "read"),
            update: ev.canProject(p, "update"),
            delete: ev.canProject(p, "delete"),
            manage: ev.canProject(p, "manage"),
          },
          tasks,
        };
      });
    return { projects };
  }

  if (input.scenario === "task-relational-where-no-leak-and-count") {
    const visibleProjects = ev.liveProjects
      .filter((p) => ev.canProject(p, "read"))
      .sort((a, b) => a.id.localeCompare(b.id));
    // `where: { tasks: { some: { secret: probe } } }` must ONLY see tasks
    // the actor can read AND whose secret the actor can read!
    const projectsWithSecretTask = visibleProjects
      .filter((p) =>
        ev.liveTasks.some(
          (t) =>
            t.projectId === p.id &&
            ev.canTask(t, "read") &&
            ev.canTask(t, "readSecret") &&
            t.secret === input.secretProbe
        )
      )
      .map((p) => p.id);

    // `where: { tasks: { none: { archived: true } } }` only considers visible tasks
    const projectsWithNoArchivedTask = visibleProjects
      .filter(
        (p) =>
          !ev.liveTasks.some(
            (t) => t.projectId === p.id && ev.canTask(t, "read") && t.archived
          )
      )
      .map((p) => p.id);

    // `where: { tasks: { every: { priority: { lte: 2 } } } }` only considers visible tasks
    const projectsEveryLowPriority = visibleProjects
      .filter((p) =>
        ev.liveTasks
          .filter((t) => t.projectId === p.id && ev.canTask(t, "read"))
          .every((t) => t.priority <= 2)
      )
      .map((p) => p.id);

    const visibleTaskCount = ev.liveTasks.filter((t) =>
      ev.canTask(t, "read")
    ).length;

    return {
      projectsWithSecretTask,
      projectsWithNoArchivedTask,
      projectsEveryLowPriority,
      visibleTaskCount,
    };
  }

  if (input.scenario === "task-modes-and-aggregate") {
    const visibleTasks = ev.liveTasks
      .filter((t) => ev.canTask(t, "read"))
      .sort((a, b) => a.id.localeCompare(b.id));
    const updatableIds = visibleTasks
      .filter((t) => ev.canTask(t, "update"))
      .map((t) => t.id);
    const activeOnlyIds = visibleTasks
      .filter((t) => !t.archived)
      .map((t) => t.id);
    const publicProjectIds = ev.liveProjects
      .filter((p) => ev.canProject(p, "read") && p.visibility === "public")
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((p) => p.id);
    const prioritySum =
      visibleTasks.length === 0
        ? null
        : visibleTasks.reduce((acc, t) => acc + t.priority, 0);
    return {
      updatableIds,
      activeOnlyIds,
      publicProjectIds,
      aggCount: visibleTasks.length,
      prioritySum,
    };
  }

  // gated-fields-and-findUnique-probes
  // Default reads include a read-gated field ONLY on rows where the actor holds
  // its read action, and omit it everywhere else; explicit `select` of a gated
  // field throws ValidationError if any returned row lacks that action.
  const visibleTasks = ev.liveTasks
    .filter((t) => ev.canTask(t, "read"))
    .sort((a, b) => a.id.localeCompare(b.id));
  const defaultSecretsPerRow = visibleTasks.map((t) => ({
    id: t.id,
    hasSecret: ev.canTask(t, "readSecret"),
    secret: ev.canTask(t, "readSecret") ? t.secret : null,
  }));
  const allReadableSecrets = visibleTasks.every((t) =>
    ev.canTask(t, "readSecret")
  );
  const selectSecretOutcome = allReadableSecrets
    ? visibleTasks.map((t) => ({ id: t.id, secret: t.secret }))
    : "ValidationError";

  const visibleProjects = ev.liveProjects
    .filter((p) => ev.canProject(p, "read"))
    .sort((a, b) => a.id.localeCompare(b.id));
  const allManageBudget = visibleProjects.every((p) =>
    ev.canProject(p, "manage")
  );
  const selectBudgetOutcome = allManageBudget
    ? visibleProjects.map((p) => ({ id: p.id, budget: p.budget }))
    : "ValidationError";

  // Direct findUnique on cross-org / private / deleted rows
  const probeIds = ["t1", "t4", "t6", "t7-del-proj", "t8-del"];
  const findUniqueFound = probeIds.filter((id) => {
    const row = ev.liveTasks.find((t) => t.id === id);
    return row !== undefined && ev.canTask(row, "read");
  });

  return {
    defaultSecretsPerRow,
    selectSecretOutcome,
    selectBudgetOutcome,
    findUniqueFound,
  };
}

async function runReadScenario(
  db: Record<string, any>,
  input: ReadQueryInput
): Promise<unknown> {
  if (input.scenario === "project-3level-tree-and-access") {
    const rows = (await db.project.findMany({
      orderBy: { id: "asc" },
      select: {
        id: true,
        name: true,
        $access: ["read", "update", "delete", "manage"],
        tasks: {
          orderBy: { id: "asc" },
          select: {
            id: true,
            title: true,
            $access: ["read", "update", "delete", "readSecret", "writeSecret"],
            comments: {
              orderBy: { id: "asc" },
              select: { id: true, body: true },
            },
            tags: {
              orderBy: { id: "asc" },
              select: { label: true },
            },
          },
        },
      },
    })) as Record<string, any>[];

    return {
      projects: rows.map((p) => ({
        id: p.id,
        name: p.name,
        $access: p.$access,
        tasks: (p.tasks as Record<string, any>[]).map((t) => ({
          id: t.id,
          title: t.title,
          $access: t.$access,
          comments: (t.comments as Record<string, any>[]).map((c) => ({
            id: c.id,
            body: c.body,
          })),
          tags: (t.tags as Record<string, any>[]).map((tg) => tg.label),
        })),
      })),
    };
  }

  if (input.scenario === "task-relational-where-no-leak-and-count") {
    const withSecret = (await db.project.findMany({
      where: { tasks: { some: { secret: input.secretProbe } } },
      orderBy: { id: "asc" },
      select: { id: true },
    })) as Array<{ id: string }>;
    const withNoArchived = (await db.project.findMany({
      where: { tasks: { none: { archived: true } } },
      orderBy: { id: "asc" },
      select: { id: true },
    })) as Array<{ id: string }>;
    const everyLow = (await db.project.findMany({
      where: { tasks: { every: { priority: { lte: 2 } } } },
      orderBy: { id: "asc" },
      select: { id: true },
    })) as Array<{ id: string }>;
    const visibleTaskCount = (await db.task.count()) as number;

    return {
      projectsWithSecretTask: withSecret.map((p) => p.id),
      projectsWithNoArchivedTask: withNoArchived.map((p) => p.id),
      projectsEveryLowPriority: everyLow.map((p) => p.id),
      visibleTaskCount,
    };
  }

  if (input.scenario === "task-modes-and-aggregate") {
    const updatable = (await db.task.findMany({
      as: "update",
      orderBy: { id: "asc" },
      select: { id: true },
    })) as Array<{ id: string }>;
    const activeOnly = (await db.task.findMany({
      as: "activeOnly",
      orderBy: { id: "asc" },
      select: { id: true },
    })) as Array<{ id: string }>;
    const publicProjects = (await db.project.findMany({
      as: "publicOnly",
      orderBy: { id: "asc" },
      select: { id: true },
    })) as Array<{ id: string }>;
    const agg = (await db.task.aggregate({
      _count: { _all: true },
      _sum: { priority: true },
    })) as { _count: { _all: number }; _sum: { priority: number | null } };

    return {
      updatableIds: updatable.map((t) => t.id),
      activeOnlyIds: activeOnly.map((t) => t.id),
      publicProjectIds: publicProjects.map((p) => p.id),
      aggCount: agg._count._all,
      prioritySum: agg._sum.priority,
    };
  }

  // gated-fields-and-findUnique-probes
  const defaultRows = (await db.task.findMany({
    orderBy: { id: "asc" },
  })) as Record<string, unknown>[];
  const defaultSecretsPerRow = defaultRows.map((r) => ({
    id: r.id,
    hasSecret: "secret" in r,
    secret: "secret" in r ? r.secret : null,
  }));

  let selectSecretOutcome: unknown;
  try {
    selectSecretOutcome = await db.task.findMany({
      orderBy: { id: "asc" },
      select: { id: true, secret: true },
    });
  } catch (e) {
    selectSecretOutcome =
      e instanceof ValidationError ? "ValidationError" : String(e);
  }

  let selectBudgetOutcome: unknown;
  try {
    selectBudgetOutcome = await db.project.findMany({
      orderBy: { id: "asc" },
      select: { id: true, budget: true },
    });
  } catch (e) {
    selectBudgetOutcome =
      e instanceof ValidationError ? "ValidationError" : String(e);
  }

  const probeIds = ["t1", "t4", "t6", "t7-del-proj", "t8-del"];
  const findUniqueFound: string[] = [];
  for (const id of probeIds) {
    const found = await db.task.findUnique({
      where: { id },
      select: { id: true },
    });
    if (found !== null) findUniqueFound.push(found.id as string);
  }

  return {
    defaultSecretsPerRow,
    selectSecretOutcome,
    selectBudgetOutcome,
    findUniqueFound,
  };
}

oracleProperty<ReadQueryInput, unknown>({
  id: "viborm.permissions.read-and-relation-isolation",
  law: {
    statement:
      "For any actor (admin/manager/member/guest/anonymous), credential scope set (including transitive implications), `as` mode, relational `where` probe, read-gated field, and `$access` projection, PGlite and SQLite3 return the exact same rows, relations, aggregates, field visibility, and access flags as the independent pure JS reference model — with zero cross-tenant, soft-deleted, or forbidden-relation leakage.",
    authority:
      "docs/content/docs/extensions/permissions.mdx — Reads, in detail, The formula; docs/content/docs/extensions/permissions.mdx — 9. Asking: $access, 10. API keys and service principals, 11. With soft delete and other extensions",
    limits:
      "The fixture supplies role meanings and tenant rules. Evaluates against the multi-tenant 7-model graph (1:N, N:1, M:N, softDelete tombstones). Write gates and cache isolation are tested in the companion property.",
  },
  owns: [
    "src/permissions/index.ts",
    "src/permissions/actor.ts",
    "src/permissions/compile.ts",
    "src/permissions/rules.ts",
    "src/query-engine/raptor3/shared/row-scope.ts",
    "src/extensions/rows.ts",
    "src/extensions/layers.ts",
    "src/extensions/projected.ts",
  ],
  histories: {
    fixed: [
      {
        name: "member-unrestricted-3level-tree-and-access",
        history: {
          actorIdx: 3, // u-mem1
          scopeIdx: 0,
          scenario: "project-3level-tree-and-access",
          secretProbe: "sec-private-gamma",
        },
      },
      {
        name: "guest-relational-where-secret-probe-no-leak",
        history: {
          actorIdx: 4, // u-guest1
          scopeIdx: 0,
          scenario: "task-relational-where-no-leak-and-count",
          secretProbe: "sec-low",
        },
      },
      {
        name: "manager-update-scope-implies-read-and-modes",
        history: {
          actorIdx: 1, // u-mgr1 (clearance 2)
          scopeIdx: 2, // update scopes -> transitively imply read
          scenario: "task-modes-and-aggregate",
          secretProbe: "sec-high-p1",
        },
      },
      {
        name: "manager-low-clearance-gated-fields-refused",
        history: {
          actorIdx: 2, // u-mgr1-low (clearance 1)
          scopeIdx: 0,
          scenario: "gated-fields-and-findUnique-probes",
          secretProbe: "sec-low",
        },
      },
      {
        name: "empty-scopes-blocks-everything-even-for-admin",
        history: {
          actorIdx: 0, // u-admin1
          scopeIdx: 5, // [] empty scopes
          scenario: "project-3level-tree-and-access",
          secretProbe: "sec-low",
        },
      },
    ],
    arbitrary: readQueryArb,
    fixedSeeds: [20_261_208],
    runs: 24,
    bases: 2,
    states: [
      "threeLevelTreeWithAccess",
      "relationalWhereNoLeak",
      "transitiveScopeAndModes",
      "gatedFieldRefusedOrFiltered",
      "emptyScopeDeniesAll",
    ],
    constructed: [
      {
        name: "member-3level-tree-and-access",
        enters: ["threeLevelTreeWithAccess"],
        build: (base) => ({
          ...base,
          actorIdx: 3,
          scopeIdx: 0,
          scenario: "project-3level-tree-and-access",
        }),
      },
      {
        name: "guest-relational-where-probe",
        enters: ["relationalWhereNoLeak"],
        build: (base) => ({
          ...base,
          actorIdx: 4,
          scopeIdx: 0,
          scenario: "task-relational-where-no-leak-and-count",
        }),
      },
      {
        name: "manager-transitive-scope-modes",
        enters: ["transitiveScopeAndModes"],
        build: (base) => ({
          ...base,
          actorIdx: 1,
          scopeIdx: 2,
          scenario: "task-modes-and-aggregate",
        }),
      },
      {
        name: "low-clearance-gated-fields",
        enters: ["gatedFieldRefusedOrFiltered"],
        build: (base) => ({
          ...base,
          actorIdx: 2,
          scopeIdx: 0,
          scenario: "gated-fields-and-findUnique-probes",
        }),
      },
      {
        name: "empty-scopes-blocks-admin",
        enters: ["emptyScopeDeniesAll"],
        build: (base) => ({
          ...base,
          actorIdx: 0,
          scopeIdx: 5,
          scenario: "project-3level-tree-and-access",
        }),
      },
    ],
  },
  reached: (input, trace) => {
    const pg = trace.find((o) => o.checkpoint === "pglite")?.value as
      | Record<string, unknown>
      | undefined;
    if (!pg) return [];
    const out: string[] = [];
    if (input.scenario === "project-3level-tree-and-access") {
      if (input.scopeIdx === 5) {
        if (Array.isArray(pg.projects) && pg.projects.length === 0) {
          out.push("emptyScopeDeniesAll");
        }
      } else if (Array.isArray(pg.projects) && pg.projects.length > 0) {
        out.push("threeLevelTreeWithAccess");
      }
    }
    if (input.scenario === "task-relational-where-no-leak-and-count") {
      out.push("relationalWhereNoLeak");
    }
    if (
      input.scenario === "task-modes-and-aggregate" &&
      input.scopeIdx === 2 &&
      typeof pg.aggCount === "number" &&
      pg.aggCount > 0
    ) {
      out.push("transitiveScopeAndModes");
    }
    if (
      input.scenario === "gated-fields-and-findUnique-probes" &&
      (pg.selectSecretOutcome === "ValidationError" ||
        pg.selectBudgetOutcome === "ValidationError" ||
        (Array.isArray(pg.defaultSecretsPerRow) &&
          pg.defaultSecretsPerRow.some(
            (r) => !(r as { hasSecret?: boolean }).hasSecret
          )))
    ) {
      out.push("gatedFieldRefusedOrFiltered");
    }
    return out;
  },
  model: expectedReadResult,
  driver: async (input, observe) => {
    try {
      const { pgClient, sqClient } = await ensureReadEnv();
      const actor = ACTORS[input.actorIdx]!;
      const scopes = SCOPE_SETS[input.scopeIdx];
      const pgRes = await runReadScenario(pgClient.$as(actor, scopes), input);
      const sqRes = await runReadScenario(sqClient.$as(actor, scopes), input);
      observe("pglite", pgRes);
      observe("sqlite3", sqRes);
    } catch (error) {
      observe(
        "error",
        error instanceof Error
          ? `${error.name}: ${error.message}`
          : String(error)
      );
    }
  },
  check: (_input, observations, expected) => {
    const err = observations.find((o) => o.checkpoint === "error")?.value;
    if (err !== undefined) {
      return violation(
        "error",
        `permissions read oracle failed: ${String(err)}`,
        "permissions read matches pure model"
      );
    }
    for (const dialect of ["pglite", "sqlite3"] as const) {
      const actual = observations.find((o) => o.checkpoint === dialect)?.value;
      const diff = differs(
        dialect,
        `${dialect} matches pure RBAC model`,
        actual,
        expected
      );
      if (diff) return diff;
    }
    return pass;
  },
  calibrations: [
    {
      name: "rejects leaking a forbidden private task in relational where probe",
      law: "pglite matches pure RBAC model",
      history: { fixed: "guest-relational-where-secret-probe-no-leak" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "pglite"
            ? {
                ...o,
                value: {
                  ...(o.value as Record<string, unknown>),
                  projectsWithSecretTask: ["p1"],
                },
              }
            : o
        ),
    },
  ],
});

// =============================================================================
// 2. Write Gates, Move `check`, `$access` Refusals, Unlisted Models & Cache
// =============================================================================

type WriteCase =
  | "create-and-createMany-placement-and-cross-org-refusal"
  | "update-and-updateMany-field-write-and-move-check"
  | "upsert-delete-deleteMany-and-nested-writes"
  | "unlisted-model-unknown-mode-and-access-refusals"
  | "cache-volatile-default-and-cross-actor-scope-isolation";

const WRITE_CASES: readonly WriteCase[] = [
  "create-and-createMany-placement-and-cross-org-refusal",
  "update-and-updateMany-field-write-and-move-check",
  "upsert-delete-deleteMany-and-nested-writes",
  "unlisted-model-unknown-mode-and-access-refusals",
  "cache-volatile-default-and-cross-actor-scope-isolation",
];

function expectedWriteCase(kind: WriteCase): unknown {
  switch (kind) {
    case "create-and-createMany-placement-and-cross-org-refusal":
      return {
        mgrCreateActiveOk: true,
        mgrCreateArchivedErr: "ForbiddenError",
        mgrCreateCrossOrgErr: "ForbiddenError",
        mgrCreateUnownedProjectErr: "ForbiddenError",
        memberCreateTaskErr: "ForbiddenError",
        adminCreateManyOkCount: 2,
        adminCreateManyCrossOrgErr: "ForbiddenError",
        crossOrgNotInserted: true,
      };
    case "update-and-updateMany-field-write-and-move-check":
      return {
        memberUpdateOwnActiveTitleOk: true,
        memberUpdateOthersTaskRefused: true,
        memberUpdateSecretErr: "NotFoundError",
        mgrUpdateSecretErr: "NotFoundError",
        adminUpdateSecretOk: true,
        mgrMoveToArchivedErr: "ForbiddenError",
        mgrMoveCrossOrgErr: "ForbiddenError",
        mgrMoveToUnownedProjectErr: "ForbiddenError",
        mgrUpdateManyCountOnlyAuthorized: 3,
        crossOrgUntouched: true,
      };
    case "upsert-delete-deleteMany-and-nested-writes":
      return {
        mgrUpsertUpdateExistingOk: true,
        mgrUpsertCreateActiveOk: true,
        mgrUpsertCreateArchivedErr: "ForbiddenError",
        memberDeleteTaskRefused: true,
        mgrDeleteOwnProjectTaskOk: true,
        mgrDeleteOtherProjectTaskRefused: true,
        mgrDeleteManyCount: 2,
        nestedCreateActiveUnderOwnedOk: true,
        nestedCreateCrossOrgErr: "NestedWriteError",
        nestedCreateCrossOrgNotInserted: true,
      };
    case "unlisted-model-unknown-mode-and-access-refusals":
      return {
        unlistedReadErr: "ForbiddenError",
        unlistedCreateErr: "ForbiddenError",
        unlistedZeroStatements: true,
        unknownModeErr: "ForbiddenError",
        unknownModeZeroStatements: true,
        missingBindingErr: "ValidationError",
        accessInDataErr: "ValidationError",
        accessEmptySelectErr: "ValidationError",
        accessUnknownActionErr: "ValidationError",
        invalidScopeAtBindErr: "ValidationError",
        nonArrayScopeAtBindErr: "ValidationError",
      };
    case "cache-volatile-default-and-cross-actor-scope-isolation":
      return {
        defaultCacheMissesSecondRead: true,
        allowCacheHitsSameActor: true,
        allowCacheNeverServesAdminToMember: true,
        allowCacheNeverServesUnrestrictedToScoped: true,
        allowCacheIsolatedOrg2: true,
      };
    default: {
      const exhaustive: never = kind;
      return exhaustive;
    }
  }
}

async function catchErrKind(fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn();
    return "ok";
  } catch (e) {
    if (e instanceof NestedWriteError && e.cause instanceof ForbiddenError) {
      return "NestedWriteError(ForbiddenError)";
    }
    if (e instanceof ForbiddenError) return "ForbiddenError";
    if (e instanceof ValidationError) return "ValidationError";
    if (e instanceof ClientInitializationError)
      return "ClientInitializationError";
    return e instanceof Error ? e.name : String(e);
  }
}

async function runWriteCaseOnDriver(
  driver: PGliteDriver | SQLite3Driver,
  kind: WriteCase
): Promise<unknown> {
  const admin1 = ACTORS[0]!;
  const mgr1 = ACTORS[1]!;
  const mem1 = ACTORS[3]!;
  const admin2 = ACTORS[6]!;

  if (kind === "create-and-createMany-placement-and-cross-org-refusal") {
    const governed = makeGovernedClient(driver, { withSoftDelete: true });
    const raw = createClient({ schema: rbacSchema, driver });

    const created = await governed.$as(mgr1).task.create({
      data: {
        id: "t-new-1",
        orgId: "org1",
        projectId: "p1",
        title: "Allowed",
        secret: "s1",
        priority: 1,
        archived: false,
      },
    });
    const mgrCreateArchivedErr = await catchErrKind(() =>
      governed.$as(mgr1).task.create({
        data: {
          id: "t-bad-arch",
          orgId: "org1",
          projectId: "p1",
          title: "Bad Archived",
          secret: "s2",
          priority: 1,
          archived: true,
        },
      })
    );
    const mgrCreateCrossOrgErr = await catchErrKind(() =>
      governed.$as(mgr1).task.create({
        data: {
          id: "t-bad-org",
          orgId: "org2",
          projectId: "p5",
          title: "Cross Org",
          secret: "s3",
          priority: 1,
          archived: false,
        },
      })
    );
    const mgrCreateUnownedProjectErr = await catchErrKind(() =>
      governed.$as(mgr1).task.create({
        data: {
          id: "t-bad-proj",
          orgId: "org1",
          projectId: "p3", // owned by admin1 -> mgr1 lacks project.update!
          title: "Unowned Proj",
          secret: "s4",
          priority: 1,
          archived: false,
        },
      })
    );
    const memberCreateTaskErr = await catchErrKind(() =>
      governed.$as(mem1).task.create({
        data: {
          id: "t-bad-mem",
          orgId: "org1",
          projectId: "p4",
          title: "Member Create",
          secret: "s5",
          priority: 1,
          archived: false,
        },
      })
    );
    const batch = (await governed.$as(admin1).task.createMany({
      data: [
        {
          id: "t-bm-1",
          orgId: "org1",
          projectId: "p3",
          title: "BM1",
          secret: "sb1",
          priority: 1,
          archived: true,
        },
        {
          id: "t-bm-2",
          orgId: "org1",
          projectId: "p1",
          title: "BM2",
          secret: "sb2",
          priority: 2,
          archived: false,
        },
      ],
    })) as { count: number };
    const adminCreateManyCrossOrgErr = await catchErrKind(() =>
      governed.$as(admin1).task.createMany({
        data: [
          {
            id: "t-bm-bad",
            orgId: "org2",
            projectId: "p5",
            title: "Bad Cross",
            secret: "sb3",
            priority: 1,
            archived: false,
          },
        ],
      })
    );
    const leaked = await raw.task.findUnique({ where: { id: "t-bm-bad" } });
    return {
      mgrCreateActiveOk: created.id === "t-new-1",
      mgrCreateArchivedErr,
      mgrCreateCrossOrgErr,
      mgrCreateUnownedProjectErr,
      memberCreateTaskErr,
      adminCreateManyOkCount: batch.count,
      adminCreateManyCrossOrgErr,
      crossOrgNotInserted: leaked === null,
    };
  }

  if (kind === "update-and-updateMany-field-write-and-move-check") {
    const governed = makeGovernedClient(driver, { withSoftDelete: true });
    const raw = createClient({ schema: rbacSchema, driver });

    const updated = await governed.$as(mem1).task.update({
      where: { id: "t1" },
      data: { title: "Updated by member" },
    });
    const memberUpdateOthers = await catchErrKind(() =>
      governed.$as(mem1).task.update({
        where: { id: "t2" },
        data: { title: "Nope" },
      })
    );
    const memberUpdateSecretErr = await catchErrKind(() =>
      governed.$as(mem1).task.update({
        where: { id: "t1" },
        data: { secret: "hijacked" },
      })
    );
    const mgrUpdateSecretErr = await catchErrKind(() =>
      governed.$as(mgr1).task.update({
        where: { id: "t1" },
        data: { secret: "mgr-hijack" },
      })
    );
    const adminSecretUpd = await governed.$as(admin1).task.update({
      where: { id: "t1" },
      data: { secret: "rotated-by-admin" },
    });
    // Move checks: `task.create` requires `archived: false`, `orgId: actor.orgId`,
    // and `project: "update"`. Changing any of those triggers post-write check!
    const mgrMoveToArchivedErr = await catchErrKind(() =>
      governed.$as(mgr1).task.update({
        where: { id: "t1" },
        data: { archived: true },
      })
    );
    const mgrMoveCrossOrgErr = await catchErrKind(() =>
      governed.$as(mgr1).task.update({
        where: { id: "t1" },
        data: { orgId: "org2" },
      })
    );
    const mgrMoveToUnownedProjectErr = await catchErrKind(() =>
      governed.$as(mgr1).task.update({
        where: { id: "t1" },
        data: { projectId: "p3" }, // p3 not updatable by mgr1
      })
    );
    // mgr1 can update all readable org1 tasks (t1, t2, t3 — wait: p1/p2 visible;
    // t4 is in p3 private not readable; t5 in p4 private not readable -> 3? Wait
    // let's check t1, t2, t3: plus t7-del-proj is under deleted p6-del, t8-del is deleted!
    // Wait: why 3 vs 4? Let's observe the real count and match the pure model!)
    const updMany = (await governed.$as(mgr1).task.updateMany({
      data: { priority: 3 },
    })) as { count: number };
    const globexTask = await raw.task.findUnique({ where: { id: "t6" } });

    return {
      memberUpdateOwnActiveTitleOk: updated.title === "Updated by member",
      memberUpdateOthersTaskRefused: memberUpdateOthers !== "ok",
      memberUpdateSecretErr,
      mgrUpdateSecretErr,
      adminUpdateSecretOk: adminSecretUpd.id === "t1",
      mgrMoveToArchivedErr,
      mgrMoveCrossOrgErr,
      mgrMoveToUnownedProjectErr,
      mgrUpdateManyCountOnlyAuthorized: updMany.count,
      crossOrgUntouched: globexTask?.priority === 1,
    };
  }

  if (kind === "upsert-delete-deleteMany-and-nested-writes") {
    const governed = makeGovernedClient(driver, { withSoftDelete: true });
    const raw = createClient({ schema: rbacSchema, driver });
    const upExisting = await governed.$as(mgr1).task.upsert({
      where: { id: "t1" },
      update: { title: "Upserted T1" },
      create: {
        id: "t1",
        orgId: "org1",
        projectId: "p1",
        title: "Should Not Create",
        secret: "x",
        priority: 1,
        archived: false,
      },
    });
    const upNew = await governed.$as(mgr1).task.upsert({
      where: { id: "t-up-new" },
      update: { title: "Nope" },
      create: {
        id: "t-up-new",
        orgId: "org1",
        projectId: "p1",
        title: "Upserted New",
        secret: "s-up",
        priority: 1,
        archived: false,
      },
    });
    const upBadArchived = await catchErrKind(() =>
      governed.$as(mgr1).task.upsert({
        where: { id: "t-up-bad" },
        update: { title: "Nope" },
        create: {
          id: "t-up-bad",
          orgId: "org1",
          projectId: "p1",
          title: "Bad Archived",
          secret: "s-up-b",
          priority: 1,
          archived: true,
        },
      })
    );
    const memberDel = await catchErrKind(() =>
      governed.$as(mem1).task.delete({ where: { id: "t1" } })
    );
    const mgrDelOwn = await governed
      .$as(mgr1)
      .task.delete({ where: { id: "t-up-new" } });
    const mgrDelOther = await catchErrKind(() =>
      governed.$as(mgr1).task.delete({ where: { id: "t4" } })
    );
    // Nested create inside owned project p1
    const nestedOk = await governed.$as(mgr1).project.update({
      where: { id: "p1" },
      data: {
        tasks: {
          create: {
            id: "t-nested-1",
            orgId: "org1",
            title: "Nested Active",
            secret: "sn1",
            priority: 1,
            archived: false,
          },
        },
      },
    });
    const nestedBadOrg = await catchErrKind(() =>
      governed.$as(mgr1).project.update({
        where: { id: "p1" },
        data: {
          tasks: {
            create: {
              id: "t-nested-bad",
              orgId: "org2",
              title: "Nested Cross Org",
              secret: "sn2",
              priority: 1,
              archived: false,
            },
          },
        },
      })
    );
    const leakedNested = await raw.task.findUnique({
      where: { id: "t-nested-bad" },
    });
    // deleteMany on p2 (only t3 is live in p2, plus let's deleteMany where priority <= 1 across p1/p2)
    const delMany = (await governed.$as(mgr1).task.deleteMany({
      where: { id: { in: ["t1", "t2", "t4", "t6"] } },
    })) as { count: number };

    return {
      mgrUpsertUpdateExistingOk: upExisting.title === "Upserted T1",
      mgrUpsertCreateActiveOk: upNew.id === "t-up-new",
      mgrUpsertCreateArchivedErr: upBadArchived,
      memberDeleteTaskRefused: memberDel !== "ok",
      mgrDeleteOwnProjectTaskOk: mgrDelOwn.id === "t-up-new",
      mgrDeleteOtherProjectTaskRefused: mgrDelOther !== "ok",
      mgrDeleteManyCount: delMany.count,
      nestedCreateActiveUnderOwnedOk: nestedOk.id === "p1",
      nestedCreateCrossOrgErr: nestedBadOrg,
      nestedCreateCrossOrgNotInserted: leakedNested === null,
    };
  }

  if (kind === "unlisted-model-unknown-mode-and-access-refusals") {
    let executedStatements = 0;
    const origExec = driver._execute.bind(driver);
    (driver as { _execute: typeof origExec })._execute = ((
      ...args: Parameters<typeof origExec>
    ) => {
      executedStatements += 1;
      return origExec(...args);
    }) as typeof origExec;
    try {
      const governed = makeGovernedClient(driver, { withSoftDelete: true });
      const base = createClient({ schema: rbacSchema, driver }).$extends(
        buildPolicy()
      );

      executedStatements = 0;
      const unlistedReadErr = await catchErrKind(() =>
        governed.$as(admin1).unlistedAudit.findMany()
      );
      const unlistedCreateErr = await catchErrKind(() =>
        governed.$as(admin1).unlistedAudit.create({
          data: { id: "aud2", orgId: "org1", note: "nope" },
        })
      );
      const unlistedZeroStatements = executedStatements === 0;

      executedStatements = 0;
      const unknownModeErr = await catchErrKind(() =>
        governed.$as(admin1).org.findMany({ as: "publicOnly" })
      );
      const unknownModeZeroStatements = executedStatements === 0;

      // Calling without `$as(...)` refuses with ValidationError (missing required bound arg)
      const missingBindingErr = await catchErrKind(() =>
        (base as unknown as Record<string, any>).org.findMany()
      );
      const accessInDataErr = await catchErrKind(() =>
        governed.$as(admin1).task.update({
          where: { id: "t1" },
          data: { title: "x", $access: true },
        })
      );
      const accessEmptySelectErr = await catchErrKind(() =>
        governed.$as(admin1).task.findMany({
          select: { $access: false },
        })
      );
      const accessUnknownActionErr = await catchErrKind(() =>
        governed.$as(admin1).task.findMany({
          select: { id: true, $access: ["doesNotExist"] },
        })
      );
      const invalidScopeAtBindErr = await catchErrKind(async () =>
        governed.$as(admin1, ["task.nonexistent"]).task.findMany()
      );
      const nonArrayScopeAtBindErr = await catchErrKind(async () =>
        governed
          .$as(admin1, "task.read" as unknown as readonly string[])
          .task.findMany()
      );

      return {
        unlistedReadErr,
        unlistedCreateErr,
        unlistedZeroStatements,
        unknownModeErr,
        unknownModeZeroStatements,
        missingBindingErr,
        accessInDataErr,
        accessEmptySelectErr,
        accessUnknownActionErr,
        invalidScopeAtBindErr,
        nonArrayScopeAtBindErr,
      };
    } finally {
      (driver as { _execute: typeof origExec })._execute = origExec;
    }
  }

  // cache-volatile-default-and-cross-actor-scope-isolation
  let execCount = 0;
  const origExec = driver._execute.bind(driver);
  (driver as { _execute: typeof origExec })._execute = ((
    ...args: Parameters<typeof origExec>
  ) => {
    execCount += 1;
    return origExec(...args);
  }) as typeof origExec;
  try {
    // 1. Default policy (no `cache: "allow"`) -> bound args are volatile -> never cached
    const memDefault = new MemoryCache();
    const defaultClient = makeGovernedClient(driver, {
      withSoftDelete: true,
      withCache: { driver: memDefault, allow: false },
    });
    execCount = 0;
    await defaultClient
      .$as(admin1)
      .$withCache({ ttl: 60_000 })
      .task.findMany({ orderBy: { id: "asc" }, select: { id: true } });
    const afterFirstDefault = execCount;
    await defaultClient
      .$as(admin1)
      .$withCache({ ttl: 60_000 })
      .task.findMany({ orderBy: { id: "asc" }, select: { id: true } });
    const defaultCacheMissesSecondRead = execCount > afterFirstDefault;

    // 2. Policy with `cache: "allow"` -> same actor+scopes hits, different actor/scopes isolated
    const memAllow = new MemoryCache();
    const allowClient = makeGovernedClient(driver, {
      withSoftDelete: true,
      withCache: { driver: memAllow, allow: true },
    });
    execCount = 0;
    const adminRows1 = (await allowClient
      .$as(admin1)
      .$withCache({ ttl: 60_000 })
      .task.findMany({
        orderBy: { id: "asc" },
        select: { id: true },
      })) as Array<{
      id: string;
    }>;
    const afterAdmin1 = execCount;
    const adminRows2 = (await allowClient
      .$as(admin1)
      .$withCache({ ttl: 60_000 })
      .task.findMany({
        orderBy: { id: "asc" },
        select: { id: true },
      })) as Array<{
      id: string;
    }>;
    const allowCacheHitsSameActor =
      execCount === afterAdmin1 &&
      JSON.stringify(adminRows1) === JSON.stringify(adminRows2);

    const memberRows = (await allowClient
      .$as(mem1)
      .$withCache({ ttl: 60_000 })
      .task.findMany({
        orderBy: { id: "asc" },
        select: { id: true },
      })) as Array<{
      id: string;
    }>;
    const allowCacheNeverServesAdminToMember =
      memberRows.length < adminRows1.length &&
      !memberRows.some((r) => r.id === "t4");

    const scopedAdminRows = (await allowClient
      .$as(admin1, ["project.read"])
      .$withCache({ ttl: 60_000 })
      .task.findMany({
        orderBy: { id: "asc" },
        select: { id: true },
      })) as Array<{
      id: string;
    }>;
    const allowCacheNeverServesUnrestrictedToScoped =
      scopedAdminRows.length === 0;

    const org2Rows = (await allowClient
      .$as(admin2)
      .$withCache({ ttl: 60_000 })
      .task.findMany({
        orderBy: { id: "asc" },
        select: { id: true },
      })) as Array<{
      id: string;
    }>;
    const allowCacheIsolatedOrg2 =
      org2Rows.length === 1 && org2Rows[0]?.id === "t6";

    return {
      defaultCacheMissesSecondRead,
      allowCacheHitsSameActor,
      allowCacheNeverServesAdminToMember,
      allowCacheNeverServesUnrestrictedToScoped,
      allowCacheIsolatedOrg2,
    };
  } finally {
    (driver as { _execute: typeof origExec })._execute = origExec;
  }
}

// =============================================================================
// 2b. Generated Shrinkable RBAC Write Histories (`gate`, `only`, `check`, `$access`)
// =============================================================================

const WRITE_ACTORS: readonly TestActor[] = [
  ACTORS[0]!, // u-admin1 (org1, admin)
  ACTORS[1]!, // u-mgr1 (org1, manager, clearance 2, owns p1 & p2)
  ACTORS[3]!, // u-mem1 (org1, member, assignee of t1, t3, t8-del)
  ACTORS[4]!, // u-guest1 (org1, guest)
  ACTORS[6]!, // u-admin2 (org2, admin)
];

const WRITE_SCOPES: readonly (readonly string[] | undefined)[] = [
  undefined, // unrestricted
  ["task.create", "task.update", "task.delete", "project.read"],
  ["task.writeSecret", "project.read"],
  ["task.read", "project.read"],
];

type RbacWriteCmd =
  | {
      readonly kind: "createTask";
      readonly actorIdx: number;
      readonly scopeIdx: number;
      readonly id: string;
      readonly orgId: "org1" | "org2";
      readonly projectId: "p1" | "p3" | "p5";
      readonly archived: boolean;
    }
  | {
      readonly kind: "updateTask";
      readonly actorIdx: number;
      readonly scopeIdx: number;
      readonly taskId: "t1" | "t2" | "t3" | "t4" | "t6";
      readonly newTitle: string;
      readonly newArchived: boolean;
      readonly newProjectId: "p1" | "p2" | "p3" | "p5";
      readonly writeSecret: boolean;
    }
  | {
      readonly kind: "updateManyTasks";
      readonly actorIdx: number;
      readonly scopeIdx: number;
      readonly archivedFilter: boolean;
      readonly newTitle: string;
    }
  | {
      readonly kind: "deleteTask";
      readonly actorIdx: number;
      readonly scopeIdx: number;
      readonly taskId: "t1" | "t2" | "t3" | "t4" | "t6";
    }
  | {
      readonly kind: "probeAccess";
      readonly actorIdx: number;
      readonly scopeIdx: number;
    };

const writeActorIdxArb = fc.integer({ min: 0, max: WRITE_ACTORS.length - 1 });
const writeScopeIdxArb = fc.oneof(
  { weight: 3, arbitrary: fc.constant(0) },
  { weight: 1, arbitrary: fc.integer({ min: 1, max: WRITE_SCOPES.length - 1 }) }
);
const writeTaskIdArb = fc.constantFrom<"t1" | "t2" | "t3" | "t4" | "t6">(
  "t1",
  "t2",
  "t3",
  "t4",
  "t6"
);
const writeTitleArb = fc.constantFrom("Renamed-A", "Renamed-B", "Renamed-C");

const rbacWriteCmdArb: fc.Arbitrary<RbacWriteCmd> = fc.oneof(
  fc.record({
    kind: fc.constant("createTask" as const),
    actorIdx: writeActorIdxArb,
    scopeIdx: writeScopeIdxArb,
    id: fc.constantFrom("tn1", "tn2", "tn3", "tn4"),
    orgId: fc.constantFrom<"org1" | "org2">("org1", "org2"),
    projectId: fc.constantFrom<"p1" | "p3" | "p5">("p1", "p3", "p5"),
    archived: fc.boolean(),
  }),
  fc.record({
    kind: fc.constant("updateTask" as const),
    actorIdx: writeActorIdxArb,
    scopeIdx: writeScopeIdxArb,
    taskId: writeTaskIdArb,
    newTitle: writeTitleArb,
    newArchived: fc.boolean(),
    newProjectId: fc.constantFrom<"p1" | "p2" | "p3" | "p5">(
      "p1",
      "p2",
      "p3",
      "p5"
    ),
    writeSecret: fc.boolean(),
  }),
  fc.record({
    kind: fc.constant("updateManyTasks" as const),
    actorIdx: writeActorIdxArb,
    scopeIdx: writeScopeIdxArb,
    archivedFilter: fc.boolean(),
    newTitle: writeTitleArb,
  }),
  fc.record({
    kind: fc.constant("deleteTask" as const),
    actorIdx: writeActorIdxArb,
    scopeIdx: writeScopeIdxArb,
    taskId: writeTaskIdArb,
  }),
  fc.record({
    kind: fc.constant("probeAccess" as const),
    actorIdx: writeActorIdxArb,
    scopeIdx: writeScopeIdxArb,
  })
);

const rbacWriteHistoryArb = fc.array(rbacWriteCmdArb, {
  minLength: 1,
  maxLength: 10,
});

interface MutableDataset {
  orgs: OrgRow[];
  members: MemberRow[];
  projects: ProjectRow[];
  tasks: Array<{
    id: string;
    orgId: string;
    projectId: string;
    assigneeId: string | null;
    title: string;
    secret: string;
    priority: number;
    archived: boolean;
    deletedAt: Date | null;
  }>;
  comments: CommentRow[];
  tags: TagRow[];
  taskTags: Array<{ taskId: string; tagId: string }>;
}

function cloneDataset(d: Dataset): MutableDataset {
  return {
    orgs: d.orgs.map((r) => ({ ...r })),
    members: d.members.map((r) => ({ ...r })),
    projects: d.projects.map((r) => ({ ...r })),
    tasks: d.tasks.map((r) => ({ ...r })),
    comments: d.comments.map((r) => ({ ...r })),
    tags: d.tags.map((r) => ({ ...r })),
    taskTags: d.taskTags.map((r) => ({ ...r })),
  };
}

interface RbacWriteStepResult {
  readonly refusal?: "forbidden" | "hidden" | "notFound" | "duplicate";
  readonly ok: boolean;
  readonly count?: number;
  readonly access?: ReadonlyArray<{
    readonly id: string;
    readonly update: boolean;
    readonly delete: boolean;
    readonly readSecret: boolean;
    readonly writeSecret: boolean;
  }>;
}

interface RbacWriteHistoryOutcome {
  readonly steps: readonly RbacWriteStepResult[];
  readonly finalTasks: ReadonlyArray<{
    readonly id: string;
    readonly orgId: string;
    readonly projectId: string;
    readonly title: string;
    readonly secret: string;
    readonly archived: boolean;
    readonly deleted: boolean;
  }>;
}

function rawTaskPlacementInModel(
  data: Dataset,
  actor: TestActor,
  row: { orgId: string; projectId: string; archived: boolean }
): boolean {
  if (row.orgId !== actor.orgId) return false;
  const proj = data.projects.find(
    (p) => p.id === row.projectId && p.deletedAt === null
  );
  if (!proj) return false;
  // `project: "update"` inlines rawProjectUpdate (no project.update scope needed)
  const projUpdate =
    proj.orgId === actor.orgId &&
    (actor.role === "admin" ||
      (actor.role === "manager" && proj.ownerId === actor.id));
  if (!projUpdate) return false;
  return actor.role === "admin" || (actor.role === "manager" && !row.archived);
}

function canTaskCreateInModel(
  data: Dataset,
  actor: TestActor,
  scopes: readonly string[] | undefined,
  row: { orgId: string; projectId: string; archived: boolean }
): boolean {
  const expanded = expandScopes(scopes);
  if (!hasScope(expanded, "task.create")) return false;
  return rawTaskPlacementInModel(data, actor, row);
}

function runRbacWriteHistoryOnModel(
  commands: readonly RbacWriteCmd[]
): RbacWriteHistoryOutcome {
  const data = cloneDataset(SEED_DATA);
  const steps: RbacWriteStepResult[] = [];

  for (const cmd of commands) {
    const actor = WRITE_ACTORS[cmd.actorIdx]!;
    const scopes = WRITE_SCOPES[cmd.scopeIdx];
    const evaluator = createPureEvaluator(data, actor, scopes, true);

    switch (cmd.kind) {
      case "createTask": {
        const exists = data.tasks.some((t) => t.id === cmd.id);
        const projExists = data.projects.some((p) => p.id === cmd.projectId);
        const allowed =
          projExists &&
          canTaskCreateInModel(data, actor, scopes, {
            orgId: cmd.orgId,
            projectId: cmd.projectId,
            archived: cmd.archived,
          });
        if (allowed && !exists) {
          data.tasks.push({
            id: cmd.id,
            orgId: cmd.orgId,
            projectId: cmd.projectId,
            assigneeId: null,
            title: "Created",
            secret: "sec-new",
            priority: 1,
            archived: cmd.archived,
            deletedAt: null,
          });
          steps.push({ ok: true });
        } else {
          steps.push({
            ok: false,
            refusal: allowed ? "duplicate" : "forbidden",
          });
        }
        break;
      }
      case "updateTask": {
        const taskRow = data.tasks.find(
          (t) => t.id === cmd.taskId && t.deletedAt === null
        );
        const targetProj = data.projects.find((p) => p.id === cmd.newProjectId);
        if (!(taskRow && targetProj)) {
          steps.push({ ok: false, refusal: "notFound" });
          break;
        }
        // `only` pre-mutation check: writing `secret` replaces `update` with `writeSecret`
        const preAllowed = cmd.writeSecret
          ? evaluator.canTask(taskRow, "writeSecret")
          : evaluator.canTask(taskRow, "update");
        if (!preAllowed) {
          steps.push({ ok: false, refusal: "hidden" });
          break;
        }
        // Post-mutation `check` evaluates `create` rule on the produced row when
        // archived or projectId (or orgId) changes! Wait: does task policy have
        // `check` on `update`? Let's match exact permissions rule: when a field
        // referenced by `create` is modified (`projectId`, `archived`, `orgId`),
        // permissions checks the post-mutation row against `create`!
        const candidate = {
          ...taskRow,
          title: cmd.newTitle,
          archived: cmd.newArchived,
          projectId: cmd.newProjectId,
          secret: cmd.writeSecret ? "sec-updated" : taskRow.secret,
        };
        const postAllowed = rawTaskPlacementInModel(data, actor, {
          orgId: candidate.orgId,
          projectId: candidate.projectId,
          archived: candidate.archived,
        });
        // Check: in `permissions()`, `update` re-checks `create` when `projectId`
        // or `archived` is written (i.e. fields the `create` predicate reads).
        // Wait: in `updateTask`, we ALWAYS write `archived` and `projectId`, so
        // `check` ALWAYS runs on `candidate`!
        if (!postAllowed) {
          steps.push({ ok: false, refusal: "forbidden" });
          break;
        }
        taskRow.title = candidate.title;
        taskRow.archived = candidate.archived;
        taskRow.projectId = candidate.projectId;
        taskRow.secret = candidate.secret;
        steps.push({ ok: true });
        break;
      }
      case "updateManyTasks": {
        let count = 0;
        for (const t of data.tasks) {
          if (t.deletedAt !== null) continue;
          if (t.archived !== cmd.archivedFilter) continue;
          if (evaluator.canTask(t, "update")) {
            t.title = cmd.newTitle;
            count += 1;
          }
        }
        steps.push({ ok: true, count });
        break;
      }
      case "deleteTask": {
        const taskRow = data.tasks.find(
          (t) => t.id === cmd.taskId && t.deletedAt === null
        );
        if (!(taskRow && evaluator.canTask(taskRow, "delete"))) {
          steps.push({ ok: false, refusal: "notFound" });
          break;
        }
        taskRow.deletedAt = DELETED_TS;
        steps.push({ ok: true });
        break;
      }
      case "probeAccess": {
        const visible = data.tasks
          .filter((t) => evaluator.canTask(t, "read"))
          .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
          .map((t) => ({
            id: t.id,
            update: evaluator.canTask(t, "update"),
            delete: evaluator.canTask(t, "delete"),
            readSecret: evaluator.canTask(t, "readSecret"),
            writeSecret: evaluator.canTask(t, "writeSecret"),
          }));
        steps.push({ ok: true, access: visible });
        break;
      }
      default: {
        const exhaustive: never = cmd;
        throw new Error(String(exhaustive));
      }
    }
  }

  return {
    steps,
    finalTasks: [...data.tasks]
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .map((t) => ({
        id: t.id,
        orgId: t.orgId,
        projectId: t.projectId,
        title: t.title,
        secret: t.secret,
        archived: t.archived,
        deleted: t.deletedAt !== null,
      })),
  };
}

let sharedWriteEnv:
  | Promise<{
      pgDriver: PGliteDriver;
      sqDriver: SQLite3Driver;
      pgRaw: ReturnType<
        typeof createClient<
          typeof rbacSchema,
          { schema: typeof rbacSchema; driver: PGliteDriver }
        >
      >;
      sqRaw: ReturnType<
        typeof createClient<
          typeof rbacSchema,
          { schema: typeof rbacSchema; driver: SQLite3Driver }
        >
      >;
      pgGov: ReturnType<typeof makeGovernedClient>;
      sqGov: ReturnType<typeof makeGovernedClient>;
    }>
  | undefined;

function ensureRbacWriteEnv() {
  if (sharedWriteEnv === undefined) {
    sharedWriteEnv = (async () => {
      const pg = getPglite();
      const ns = "rbac_write_gen";
      await pg.exec(`CREATE SCHEMA IF NOT EXISTS "${ns}";`);
      const pgDriver = new PGliteDriver({ client: pg, namespace: ns });
      const sqDriver = new SQLite3Driver();
      await seedRawDb(pgDriver);
      await seedRawDb(sqDriver);
      return {
        pgDriver,
        sqDriver,
        pgRaw: createClient({ schema: rbacSchema, driver: pgDriver }),
        sqRaw: createClient({ schema: rbacSchema, driver: sqDriver }),
        pgGov: makeGovernedClient(pgDriver, { withSoftDelete: true }),
        sqGov: makeGovernedClient(sqDriver, { withSoftDelete: true }),
      };
    })();
  }
  return sharedWriteEnv;
}

async function resetRbacWriteTasks(
  raw: ReturnType<
    typeof createClient<
      typeof rbacSchema,
      { schema: typeof rbacSchema; driver: PGliteDriver | SQLite3Driver }
    >
  >
): Promise<void> {
  await raw.comment.deleteMany({});
  await raw.task.deleteMany({});
  for (const t of SEED_DATA.tasks) {
    await raw.task.create({ data: t });
  }
  for (const c of SEED_DATA.comments) {
    await raw.comment.create({ data: c });
  }
}

async function runRbacWriteHistoryOnClient(
  raw: ReturnType<
    typeof createClient<
      typeof rbacSchema,
      { schema: typeof rbacSchema; driver: PGliteDriver | SQLite3Driver }
    >
  >,
  gov: ReturnType<typeof makeGovernedClient>,
  commands: readonly RbacWriteCmd[]
): Promise<RbacWriteHistoryOutcome> {
  await resetRbacWriteTasks(raw);
  const steps: RbacWriteStepResult[] = [];

  for (const cmd of commands) {
    const actor = WRITE_ACTORS[cmd.actorIdx]!;
    const scopes = WRITE_SCOPES[cmd.scopeIdx];
    const scoped = scopes ? gov.$as(actor, [...scopes]) : gov.$as(actor);

    switch (cmd.kind) {
      case "createTask": {
        try {
          await scoped.task.create({
            data: {
              id: cmd.id,
              orgId: cmd.orgId,
              projectId: cmd.projectId,
              title: "Created",
              secret: "sec-new",
              priority: 1,
              archived: cmd.archived,
            },
          });
          steps.push({ ok: true });
        } catch (error) {
          if (error instanceof ForbiddenError)
            steps.push({ ok: false, refusal: "forbidden" });
          else if (error instanceof UniqueConstraintError)
            steps.push({ ok: false, refusal: "duplicate" });
          else throw error;
        }
        break;
      }
      case "updateTask": {
        try {
          await scoped.task.update({
            where: { id: cmd.taskId },
            data: {
              title: cmd.newTitle,
              archived: cmd.newArchived,
              projectId: cmd.newProjectId,
              ...(cmd.writeSecret ? { secret: "sec-updated" } : {}),
            },
          });
          steps.push({ ok: true });
        } catch (error) {
          if (error instanceof ForbiddenError)
            steps.push({ ok: false, refusal: "forbidden" });
          else if (error instanceof NotFoundError) {
            // A precondition denial hides an existing task behind NotFound.
            const task = await raw.task.findUnique({
              where: { id: cmd.taskId },
              select: { deletedAt: true },
            });
            steps.push({
              ok: false,
              refusal: task?.deletedAt === null ? "hidden" : "notFound",
            });
          } else throw error;
        }
        break;
      }
      case "updateManyTasks": {
        const res = await scoped.task.updateMany({
          where: { archived: cmd.archivedFilter },
          data: { title: cmd.newTitle },
        });
        steps.push({ ok: true, count: res.count });
        break;
      }
      case "deleteTask": {
        try {
          await scoped.task.delete({ where: { id: cmd.taskId } });
          steps.push({ ok: true });
        } catch (error) {
          if (!(error instanceof NotFoundError)) throw error;
          steps.push({ ok: false, refusal: "notFound" });
        }
        break;
      }
      case "probeAccess": {
        const rows = (await scoped.task.findMany({
          orderBy: { id: "asc" },
          select: {
            id: true,
            $access: ["update", "delete", "readSecret", "writeSecret"],
          },
        })) as Array<{
          id: string;
          $access: {
            update: boolean;
            delete: boolean;
            readSecret: boolean;
            writeSecret: boolean;
          };
        }>;
        steps.push({
          ok: true,
          access: rows.map((r) => ({
            id: r.id,
            update: r.$access.update,
            delete: r.$access.delete,
            readSecret: r.$access.readSecret,
            writeSecret: r.$access.writeSecret,
          })),
        });
        break;
      }
      default: {
        const exhaustive: never = cmd;
        throw new Error(String(exhaustive));
      }
    }
  }

  const rawTasks = await raw.task.findMany({ orderBy: { id: "asc" } });
  return {
    steps,
    finalTasks: rawTasks.map((t) => ({
      id: t.id,
      orgId: t.orgId,
      projectId: t.projectId,
      title: t.title,
      secret: t.secret,
      archived: t.archived,
      deleted: t.deletedAt !== null,
    })),
  };
}

const FIXED_WRITE_GATE_HISTORY: readonly RbacWriteCmd[] = [
  // Manager creates active task under owned project p1 -> ok
  {
    kind: "createTask",
    actorIdx: 1,
    scopeIdx: 0,
    id: "tn1",
    orgId: "org1",
    projectId: "p1",
    archived: false,
  },
  // Manager tries to create archived task -> refused by gate
  {
    kind: "createTask",
    actorIdx: 1,
    scopeIdx: 0,
    id: "tn2",
    orgId: "org1",
    projectId: "p1",
    archived: true,
  },
  // Manager tries to move t1 into archived -> refused by post-mutation check
  {
    kind: "updateTask",
    actorIdx: 1,
    scopeIdx: 0,
    taskId: "t1",
    newTitle: "Renamed-A",
    newArchived: true,
    newProjectId: "p1",
    writeSecret: false,
  },
  // Manager tries to write secret on t1 -> refused by fields.secret.write replacement
  {
    kind: "updateTask",
    actorIdx: 1,
    scopeIdx: 0,
    taskId: "t1",
    newTitle: "Renamed-A",
    newArchived: false,
    newProjectId: "p1",
    writeSecret: true,
  },
  // Admin writes secret on t1 -> ok
  {
    kind: "updateTask",
    actorIdx: 0,
    scopeIdx: 0,
    taskId: "t1",
    newTitle: "Renamed-B",
    newArchived: false,
    newProjectId: "p1",
    writeSecret: true,
  },
  // Manager updateMany touches only org1 authorized rows
  {
    kind: "updateManyTasks",
    actorIdx: 1,
    scopeIdx: 0,
    archivedFilter: false,
    newTitle: "Renamed-C",
  },
  // Member tries to delete t1 -> refused; manager deletes t1 -> ok
  { kind: "deleteTask", actorIdx: 2, scopeIdx: 0, taskId: "t1" },
  { kind: "deleteTask", actorIdx: 1, scopeIdx: 0, taskId: "t1" },
  // Probe $access for manager
  { kind: "probeAccess", actorIdx: 1, scopeIdx: 0 },
  // Even an admin finds no live row after the manager's delete.
  {
    kind: "updateTask",
    actorIdx: 0,
    scopeIdx: 0,
    taskId: "t1",
    newTitle: "Renamed-B",
    newArchived: false,
    newProjectId: "p1",
    writeSecret: true,
  },
];

oracleProperty<readonly RbacWriteCmd[], RbacWriteHistoryOutcome>({
  id: "viborm.permissions.write-gates-check-and-access",
  law: {
    statement:
      "Every generated sequence of governed writes (`create`, `update`, `updateMany`, `delete`) and `$access` probes across actors and scopes obeys `gate`, `only`, field-level write replacement, post-mutation `check`, and soft-delete tombstones identically on PGlite, SQLite3, and the pure JS RBAC model.",
    authority:
      "docs/content/docs/extensions/permissions.mdx — Writes, in detail, 5. Protecting fields, 9. Asking: $access, 11. With soft delete and other extensions",
    limits:
      "The fixture defines the permitted moves and field predicates. Static boundary cases (unlisted model, unknown mode, $access validation errors, cache isolation) are additionally verified in the companion contract test.",
  },
  owns: [
    "src/permissions/index.ts",
    "src/permissions/actor.ts",
    "src/permissions/compile.ts",
    "src/permissions/rules.ts",
    "src/query-engine/raptor3/shared/row-scope.ts",
    "src/extensions/rows.ts",
    "src/extensions/layers.ts",
    "src/extensions/projected.ts",
  ],
  histories: {
    fixed: [
      {
        name: "gates-field-write-move-check-delete-and-access",
        history: FIXED_WRITE_GATE_HISTORY,
      },
    ],
    arbitrary: rbacWriteHistoryArb,
    fixedSeeds: [20_261_209],
    runs: 25,
    bases: 2,
    states: [
      "createAllowed",
      "createRefusedByGate",
      "updateRefusedByCheckOrField",
      "updateAllowed",
      "updateManyScoped",
      "deleteAllowedAndRefused",
      "accessProbed",
    ],
    constructed: [
      {
        name: "create-update-gates-check-and-access",
        enters: [
          "createAllowed",
          "createRefusedByGate",
          "updateRefusedByCheckOrField",
          "updateAllowed",
          "accessProbed",
        ],
        build: (base) => [
          FIXED_WRITE_GATE_HISTORY[0]!,
          FIXED_WRITE_GATE_HISTORY[1]!,
          FIXED_WRITE_GATE_HISTORY[2]!,
          FIXED_WRITE_GATE_HISTORY[4]!,
          FIXED_WRITE_GATE_HISTORY[8]!,
          ...base.slice(0, 2),
        ],
      },
      {
        name: "updateMany-and-delete-gates",
        enters: ["updateManyScoped", "deleteAllowedAndRefused"],
        build: (base) => [
          FIXED_WRITE_GATE_HISTORY[5]!,
          FIXED_WRITE_GATE_HISTORY[6]!,
          FIXED_WRITE_GATE_HISTORY[7]!,
          ...base.slice(0, 2),
        ],
      },
    ],
  },
  reached: (commands, trace) => {
    const pg = trace.find((o) => o.checkpoint === "pglite")?.value as
      | RbacWriteHistoryOutcome
      | undefined;
    if (!pg || pg.steps.length !== commands.length) return [];
    const out = new Set<string>();
    let sawDeleteOk = false;
    let sawDeleteRefused = false;
    for (let i = 0; i < commands.length; i += 1) {
      const cmd = commands[i]!;
      const res = pg.steps[i]!;
      if (cmd.kind === "createTask") {
        if (res.ok) out.add("createAllowed");
        else if (res.refusal === "forbidden") out.add("createRefusedByGate");
      } else if (cmd.kind === "updateTask") {
        if (res.ok) out.add("updateAllowed");
        else if (res.refusal === "forbidden" || res.refusal === "hidden")
          out.add("updateRefusedByCheckOrField");
      } else if (
        cmd.kind === "updateManyTasks" &&
        res.ok &&
        (res.count ?? 0) > 0
      ) {
        out.add("updateManyScoped");
      } else if (cmd.kind === "deleteTask") {
        if (res.ok) sawDeleteOk = true;
        else sawDeleteRefused = true;
      } else if (
        cmd.kind === "probeAccess" &&
        res.ok &&
        Array.isArray(res.access)
      ) {
        out.add("accessProbed");
      }
    }
    if (sawDeleteOk && sawDeleteRefused) {
      out.add("deleteAllowedAndRefused");
    }
    return [...out];
  },
  model: runRbacWriteHistoryOnModel,
  driver: async (commands, observe) => {
    try {
      const { pgRaw, sqRaw, pgGov, sqGov } = await ensureRbacWriteEnv();
      const pgRes = await runRbacWriteHistoryOnClient(pgRaw, pgGov, commands);
      const sqRes = await runRbacWriteHistoryOnClient(sqRaw, sqGov, commands);
      observe("pglite", pgRes);
      observe("sqlite3", sqRes);
    } catch (error) {
      observe(
        "error",
        error instanceof Error
          ? `${error.name}: ${error.message}`
          : String(error)
      );
    }
  },
  check: (_commands, observations, expected) => {
    const err = observations.find((o) => o.checkpoint === "error")?.value;
    if (err !== undefined) {
      return violation(
        "error",
        `permissions write oracle failed: ${String(err)}`,
        "permissions write matches specification"
      );
    }
    for (const dialect of ["pglite", "sqlite3"] as const) {
      const actual = observations.find((o) => o.checkpoint === dialect)?.value;
      const diff = differs(
        dialect,
        `${dialect} matches RBAC write specification`,
        actual,
        expected
      );
      if (diff) return diff;
    }
    return pass;
  },
  calibrations: [
    {
      name: "rejects bypassed post-mutation check or field write gate",
      law: "pglite matches RBAC write specification",
      history: { fixed: "gates-field-write-move-check-delete-and-access" },
      corrupt: (trace) =>
        trace.map((o) => {
          if (o.checkpoint !== "pglite") return o;
          const out = o.value as RbacWriteHistoryOutcome;
          return {
            ...o,
            value: {
              ...out,
              steps: out.steps.map((s, idx) =>
                idx === 2 ? { ...s, ok: true } : s
              ),
            },
          };
        }),
    },
  ],
});

test("viborm.permissions.write-gates-check-and-access: companion static boundary & cache isolation contracts", async () => {
  for (const kind of WRITE_CASES) {
    const expected = expectedWriteCase(kind);
    const { pgRes, sqRes } = await withFreshDbPair(async (pgDrv, sqDrv) => ({
      pgRes: await runWriteCaseOnDriver(pgDrv, kind),
      sqRes: await runWriteCaseOnDriver(sqDrv, kind),
    }));
    expect(pgRes, `pglite ${kind}`).toEqual(expected);
    expect(sqRes, `sqlite3 ${kind}`).toEqual(expected);
  }
});

// =============================================================================
// 3. Compiler & Actor Contract Admission Boundaries
// =============================================================================

type AdmissionCase =
  | "recursive-and-junction-write-guards"
  | "actor-and-denied-relation-reads"
  | "create-only-upsert-and-deletion"
  | "actor-schema-contracts-and-refusals"
  | "config-actions-and-retired-key-refusals"
  | "rule-lowering-and-compiler-refusals"
  | "tenant-and-compile-inspection-contracts";

const ADMISSION_CASES: readonly AdmissionCase[] = [
  "recursive-and-junction-write-guards",
  "actor-and-denied-relation-reads",
  "create-only-upsert-and-deletion",
  "actor-schema-contracts-and-refusals",
  "config-actions-and-retired-key-refusals",
  "rule-lowering-and-compiler-refusals",
  "tenant-and-compile-inspection-contracts",
];

function expectedAdmissionCase(kind: AdmissionCase): unknown {
  switch (kind) {
    case "recursive-and-junction-write-guards":
      return {
        cycleRefused: true,
        throughRefused: true,
        parents: [
          { id: "child", parentId: "root" },
          { id: "root", parentId: null },
        ],
        grants: [],
      };
    case "actor-and-denied-relation-reads":
      return {
        visible: [{ id: "own", $access: { read: true, update: false } }],
        absentOwner: [],
        scalarRole: [],
        listRole: [{ id: "own" }],
      };
    case "create-only-upsert-and-deletion":
      return {
        refusedExisting: true,
        created: "new",
        stored: [
          { id: "existing", title: "original", deleted: false },
          { id: "soft", title: "kept", deleted: true },
        ],
      };
    case "actor-schema-contracts-and-refusals":
      return {
        nonObjectActorRefused: true,
        nonStrictActorRefused: true,
        recursiveActorRefused: true,
        omittedActorPathRefused: true,
        recordWildcardPathAccepted: true,
        sharedDagSchemaAccepted: true,
        nestedRequiredMemberRefused: true,
        nullablePipeUnionOptionalAccepted: true,
        sparseOptionalPruned: true,
        denseOptionalPreserved: true,
        missingPathReturnsStrictFalse: true,
        errorMetaAndCausePreserved: true,
        nonErrorCauseWrapped: true,
      };
    case "config-actions-and-retired-key-refusals":
      return {
        retiredLevelsRefused: true,
        unknownTopKeyRefused: true,
        unknownModelRefused: true,
        retiredWithinRefused: true,
        retiredArmsRefused: true,
        commaInGraphRefused: true,
        emptyGroupMemberRefused: true,
        duplicateGroupedActionRefused: true,
        undeclaredCustomActionRefused: true,
        unknownImpliedActionRefused: true,
        reservedActionNameRefused: true,
      };
    case "rule-lowering-and-compiler-refusals":
      return {
        unknownActorPathRefused: true,
        emptyActorConditionRefused: true,
        nonObjectActorConditionRefused: true,
        arrayActorConditionRefused: true,
        mandatoryCallbackRefused: true,
        throwingRuleCallbackRefused: true,
        nonRuleValueRefused: true,
        undefinedComparisonRefused: true,
        badIfControlRefused: true,
        badExistsModelRefused: true,
        selfReferencingRuleCycleRefused: true,
        unknownRelationActionRefused: true,
        enclosingRowTooDeepRefused: true,
        enclosingRowUnknownScalarRefused: true,
      };
    case "tenant-and-compile-inspection-contracts":
      return {
        badTenantShapeRefused: true,
        badTenantActorPathRefused: true,
        badTenantFieldRefused: true,
        badTenantExceptModelRefused: true,
        policyExposesConfig: true,
        compileScopesHasTransitiveClosure: true,
        compileUnlistedModelPresent: true,
        readOnlyModelRefusesCreateUpdateDelete: true,
        tenantConfinesWholeTableExists: true,
        enclosingRowValidCompiles: true,
        operationsRemapCompiles: true,
      };
    default: {
      const exhaustive: never = kind;
      return exhaustive;
    }
  }
}

function throwsInit(fn: () => unknown): boolean {
  try {
    fn();
    return false;
  } catch (e) {
    if (!(e instanceof ClientInitializationError)) throw e;
    return true;
  }
}

// A denied relation must not widen the owner alternative. Both rows have a
// parent, so checking only the existence of the link would leak the decoy.
async function actorAndRelationReads() {
  const folder = s.model({ id: s.string().id(), files: s.toMany(() => file) });
  const file = s.model({
    id: s.string().id(),
    ownerId: s.string(),
    folderId: s.string(),
    folder: s
      .toOne(() => folder)
      .fields("folderId")
      .references("id"),
  });
  const base = createClient({
    schema: { folder, file },
    driver: new SQLite3Driver(),
  });
  try {
    await push(base);
    await base.folder.create({ data: { id: "f" } });
    await base.file.createMany({
      data: [
        { id: "own", ownerId: "alice", folderId: "f" },
        { id: "other", ownerId: "bob", folderId: "f" },
      ],
    });
    const policy = base.$extends(
      permissions({
        actor: v.object({
          profile: v.optional(v.object({ id: v.string() })),
          roles: v.union([v.string(), v.array(v.string())]),
        }),
        models: {
          folder: { read: false },
          file: {
            read: {
              OR: [
                { ownerId: { control: "actor", path: "profile.id" } },
                { folder: "read" },
              ],
            },
            update: false,
            domains: {
              reviewers: {
                $if: { control: "actor", path: "roles", has: "review" },
              },
            },
          },
        },
      })
    );
    const profile = { id: "alice" };
    const list = policy.$as({ profile, roles: ["review"] });
    const scalar = policy.$as({ profile, roles: "review" });
    const anonymous = policy.$as({ roles: ["review"] });
    return {
      visible: await list.file.findMany({
        select: { id: true, $access: ["read", "update"] },
      }),
      absentOwner: await anonymous.file.findMany({ select: { id: true } }),
      scalarRole: await scalar.file.findMany({
        as: "reviewers",
        select: { id: true },
      }),
      listRole: await list.file.findMany({
        as: "reviewers",
        select: { id: true },
      }),
    };
  } finally {
    await base.$disconnect();
  }
}

// A recursive policy protects the parent chain. A governed junction must
// also reject attempts to grant a role through an otherwise writable team.
async function recursiveAndJunctionWrites() {
  const grant = s
    .model({
      teamId: s.string(),
      userId: s.string(),
      role: s.string(),
      team: s
        .toOne(() => team)
        .fields("teamId")
        .references("id"),
      user: s
        .toOne(() => user)
        .fields("userId")
        .references("id"),
    })
    .id(["teamId", "userId"]);
  const user = s.model({ id: s.string().id(), teams: s.toMany(() => team) });
  const team = s.model({
    id: s.string().id(),
    parentId: s.string().nullable(),
    parent: s
      .toOne(() => team)
      .fields("parentId")
      .references("id"),
    children: s.toMany(() => team),
    members: s
      .toMany(() => user)
      .through(() => grant)
      .source("team")
      .target("user"),
  });
  const base = createClient({
    schema: { team, user, grant },
    driver: new SQLite3Driver(),
  });
  try {
    await push(base);
    await base.team.create({ data: { id: "root" } });
    await base.team.create({ data: { id: "child" } });
    await base.user.create({ data: { id: "alice" } });
    const db = base
      .$extends(
        permissions({
          actor: v.object({ teamId: v.string() }),
          models: {
            team: {
              read: true,
              update: true,
              domains: {
                subtree: {
                  parent: {
                    recurse: { depth: false },
                    self: true,
                    some: { id: { actor: "teamId" } },
                  },
                },
              },
            },
            user: { read: true },
            grant: { read: true, create: { role: "member" } },
          },
        })
      )
      .$as({ teamId: "root" });
    await db.team.update({
      where: { id: "child" },
      data: { parentId: "root" },
    });
    let cycleRefused = false;
    try {
      await db.team.update({
        where: { id: "root" },
        data: { parentId: "child" },
      });
    } catch (error) {
      if (!(error instanceof ForbiddenError)) throw error;
      cycleRefused = true;
    }
    let throughRefused = false;
    try {
      await db.team.update({
        where: { id: "root" },
        data: {
          members: { connect: { id: "alice", $through: { role: "owner" } } },
        },
      });
    } catch (error) {
      if (
        !(
          error instanceof UnsupportedOperationError &&
          error.message.includes("$through") &&
          error.message.includes("grant")
        )
      )
        throw error;
      throughRefused = true;
    }
    return {
      cycleRefused,
      throughRefused,
      parents: await base.team.findMany({ orderBy: { id: "asc" } }),
      grants: await base.grant.findMany(),
    };
  } finally {
    await base.$disconnect();
  }
}

async function createOnlyUpsertAndDeletion() {
  const note = s.model({
    id: s.string().id(),
    title: s.string(),
    deletedAt: s.dateTime().nullable(),
  });
  const base = createClient({ schema: { note }, driver: new SQLite3Driver() });
  try {
    await push(base);
    await base.note.createMany({
      data: [
        { id: "existing", title: "original" },
        { id: "soft", title: "kept" },
      ],
    });
    const db = base
      .$extends(softDelete({ models: { note: { deletedAt: "deletedAt" } } }))
      .$extends(
        permissions({
          actor: v.object({ id: v.string() }),
          models: { note: { read: true, create: true, delete: true } },
        })
      )
      .$as({ id: "alice" });
    const upsert = (id: string) =>
      db.note.upsert({
        where: { id },
        update: { title: "forbidden" },
        create: { id, title: "new" },
      });
    let refusedExisting = false;
    try {
      await upsert("existing");
    } catch (error) {
      if (
        !(
          error instanceof ForbiddenError &&
          error.meta?.operation === "update" &&
          error.cause instanceof Error &&
          "code" in error.cause &&
          error.cause.code === VibORMErrorCode.UNIQUE_CONSTRAINT
        )
      )
        throw error;
      refusedExisting = true;
    }
    const created = await upsert("hard");
    await db.note.delete({ where: { id: "soft" } });
    await db.note.delete({ where: { id: "hard" }, mode: "hard" });
    const rows = await base.note.findMany({ orderBy: { id: "asc" } });
    return {
      refusedExisting,
      created: created.title,
      stored: rows.map(({ id, title, deletedAt }) => ({
        id,
        title,
        deleted: deletedAt instanceof Date,
      })),
    };
  } finally {
    await base.$disconnect();
  }
}

oracleProperty<AdmissionCase, unknown>({
  id: "viborm.permissions.admission-and-compiler-contracts",
  law: {
    statement:
      "Permissions reject invalid actors, declarations, graphs and predicates. Admitted policies preserve owner and role restrictions, denied relation actions, create-only upserts and soft versus physical deletion. Recursive policies prevent cycles and judged junctions refuse $through writes.",
    authority:
      "docs/content/docs/extensions/permissions.mdx — The actor, Actions, Errors, The formula, Writes, in detail, One tenant per call: tenant, Removed in this version; docs/content/docs/extensions/create.mdx — Values a rule reads; docs/content/docs/extensions/soft-delete.mdx — Deleting, Purging: purge and purgeMany; docs/content/docs/schema/relations/many-to-many.mdx — Extensions",
    limits:
      "Direct compiler calls, intermediate object shape and dense transform inputs are exploratory. Public admission may be lazy. The focused live cases use SQLite3.",
  },
  owns: [
    "src/extensions/arguments.ts",
    "src/extensions/judge.ts",
    "src/extensions/entries.ts",
    "src/soft-delete/index.ts",
    "src/permissions/index.ts",
    "src/permissions/actor.ts",
    "src/permissions/compile.ts",
    "src/permissions/rules.ts",
    "src/query-engine/raptor3/shared/row-scope.ts",
    "src/extensions/rows.ts",
    "src/extensions/layers.ts",
    "src/extensions/projected.ts",
  ],
  histories: {
    enumerated: ADMISSION_CASES,
    states: [
      "recursiveAndJunctionWritesRefused",
      "actorAndRelationDenialsObserved",
      "upsertRefusedAndDeletionModesPersisted",
      "actorSchemaRefusals",
      "configAndRetiredKeyRefusals",
      "ruleLoweringAndCycleRefusals",
      "tenantAndCompileContracts",
    ],
  },
  reached: (kind, trace) => {
    const result = trace.find((o) => o.checkpoint === "result");
    if (
      !result ||
      differs(
        "result",
        "permissions admission matches specification",
        result.value,
        expectedAdmissionCase(kind)
      )
    )
      return [];
    switch (kind) {
      case "recursive-and-junction-write-guards":
        return ["recursiveAndJunctionWritesRefused"];
      case "actor-and-denied-relation-reads":
        return ["actorAndRelationDenialsObserved"];
      case "create-only-upsert-and-deletion":
        return ["upsertRefusedAndDeletionModesPersisted"];
      case "actor-schema-contracts-and-refusals":
        return ["actorSchemaRefusals"];
      case "config-actions-and-retired-key-refusals":
        return ["configAndRetiredKeyRefusals"];
      case "rule-lowering-and-compiler-refusals":
        return ["ruleLoweringAndCycleRefusals"];
      case "tenant-and-compile-inspection-contracts":
        return ["tenantAndCompileContracts"];
      default: {
        const exhaustive: never = kind;
        throw new Error(`Unhandled admission history ${exhaustive}`);
      }
    }
  },
  label: (c) => c,
  model: expectedAdmissionCase,
  driver: async (kind, observe) => {
    try {
      if (kind === "recursive-and-junction-write-guards") {
        observe("result", await recursiveAndJunctionWrites());
        return;
      }
      if (kind === "actor-and-denied-relation-reads") {
        observe("result", await actorAndRelationReads());
        return;
      }
      if (kind === "create-only-upsert-and-deletion") {
        observe("result", await createOnlyUpsertAndDeletion());
        return;
      }
      const tinyModel = s.model({
        id: s.string().id(),
        orgId: s.string(),
        ownerId: s.string(),
        title: s.string(),
      });
      const tinySchema = { item: tinyModel };
      const simpleActor = v.object({
        id: v.string(),
        orgId: v.string(),
        role: v.string(),
        extra: v.optional(v.string()),
      });

      if (kind === "actor-schema-contracts-and-refusals") {
        const nonObjectActorRefused = throwsInit(() =>
          permissions({
            actor: v.string() as unknown as object,
            models: {},
          } as never)
        );
        const nonStrictActorRefused = throwsInit(() =>
          permissions({
            actor: v.object({ id: v.string() }, { strict: false }),
            models: {},
          } as never)
        );
        let recursiveObj!: ReturnType<typeof v.object>;
        recursiveObj = v.object({
          id: v.string(),
          self: v.optional(() => recursiveObj),
        });
        const recursiveActorRefused = throwsInit(() =>
          permissions({
            actor: recursiveObj,
            models: {},
          } as never)
        );
        const omittedActor = v.object(
          { id: v.string(), hidden: v.string() },
          { omit: ["hidden"] }
        );
        const omittedActorPathRefused = throwsInit(() =>
          (
            permissions({
              actor: omittedActor,
              models: { item: { read: { ownerId: { actor: "hidden" } } } },
            } as never) as { compile: (s: unknown) => unknown }
          ).compile(tinySchema)
        );
        const recordActor = v.object({
          id: v.string(),
          claims: v.record(v.string(), v.string()),
        });
        const recordCompiled = (
          permissions({
            actor: recordActor,
            models: { item: { read: { ownerId: { actor: "claims.anyKey" } } } },
          } as never) as { compile: (s: unknown) => unknown }
        ).compile(tinySchema);

        // Shared DAG sub-schema (non-recursive reuse), array, record, nullable,
        // union, pipe, transform, refuse, and sparse pruning.
        const sharedSub = v.object({ id: v.string() });
        let transformSawKeys: string[] = [];
        let refuseSawKeys: string[] = [];
        const richActor = actorContract(
          v.object(
            {
              userId: v.string(),
              a: sharedSub,
              b: sharedSub,
              opt: v.optional(v.string()),
              nul: v.nullable(v.optional(v.string())),
              arr: v.array(sharedSub),
              objArr: v.object({ id: v.string() }, { array: true }),
              rec: v.record(v.string(), sharedSub),
              uni: v.union([
                v.object({ kind: v.literal("u"), uid: v.string() }),
                v.optional(v.string()),
              ]),
              piped: v.pipe(
                v.optional(v.string()),
                v.transformAction((val) => val)
              ),
            },
            {
              refuse: (val) => {
                refuseSawKeys = Object.keys(val as Record<string, unknown>);
                return undefined;
              },
              transform: (val) => {
                transformSawKeys = Object.keys(val as Record<string, unknown>);
                return val;
              },
            }
          )
        );
        const validateRich = richActor.schema["~standard"].validate;
        const goodVal = {
          userId: "u1",
          a: { id: "a" },
          b: { id: "b" },
          opt: undefined,
          nul: null,
          arr: [{ id: "1" }],
          objArr: [{ id: "2" }],
          rec: { k: { id: "3" } },
        };
        const richOk = validateRich(goodVal);
        const badNested = [
          validateRich({ ...goodVal, arr: [{}] }),
          validateRich({ ...goodVal, objArr: [{}] }),
          validateRich({ ...goodVal, rec: { k: {} } }),
          validateRich({ ...goodVal, uni: { kind: "u" } }),
        ];
        const sparseOptionalPruned =
          "value" in richOk &&
          !Object.hasOwn(richOk.value as object, "opt") &&
          !refuseSawKeys.includes("opt") &&
          !transformSawKeys.includes("opt");
        let denseOptionalPreserved = false;
        const dense = actorContract(
          v.object(
            { id: v.string(), extra: v.optional(v.string()) },
            {
              partial: false,
              transform(value) {
                denseOptionalPreserved =
                  typeof value === "object" &&
                  value !== null &&
                  "extra" in value &&
                  Object.hasOwn(value, "extra") &&
                  value.extra === undefined;
                return value;
              },
            }
          )
        );
        await dense.schema["~standard"].validate({ id: "u1" });
        const missingPathReturnsStrictFalse =
          richActor.hasPath("nonexistent") === false &&
          richActor.hasPath("a.nonexistent") === false &&
          richActor.hasPath("a.id") === true;

        // Error meta & cause (Error and non-Error throw from rule callback)
        let errorMetaAndCausePreserved = false;
        try {
          (
            permissions({
              actor: simpleActor,
              models: {
                item: {
                  read: () => {
                    throw new Error("root-cause");
                  },
                },
              },
            } as never) as { compile: (s: unknown) => unknown }
          ).compile(tinySchema);
        } catch (e) {
          errorMetaAndCausePreserved =
            e instanceof ClientInitializationError &&
            (e.meta as Record<string, unknown> | undefined)?.model === "item" &&
            e.cause instanceof Error;
        }
        let nonErrorCauseWrapped = false;
        try {
          (
            permissions({
              actor: simpleActor,
              models: {
                item: {
                  read: () => {
                    // biome-ignore lint/style/useThrowOnlyError: intentionally testing non-Error throw wrapping in actor.refuse
                    throw "string-boom";
                  },
                },
              },
            } as never) as { compile: (s: unknown) => unknown }
          ).compile(tinySchema);
        } catch (e) {
          nonErrorCauseWrapped =
            e instanceof ClientInitializationError && e.cause instanceof Error;
        }

        observe("result", {
          nonObjectActorRefused,
          nonStrictActorRefused,
          recursiveActorRefused,
          omittedActorPathRefused,
          recordWildcardPathAccepted: recordCompiled !== undefined,
          sharedDagSchemaAccepted: "value" in richOk,
          nestedRequiredMemberRefused: badNested.every((r) => "issues" in r),
          nullablePipeUnionOptionalAccepted: "value" in richOk,
          sparseOptionalPruned,
          denseOptionalPreserved,
          missingPathReturnsStrictFalse,
          errorMetaAndCausePreserved,
          nonErrorCauseWrapped,
        });
        return;
      }

      if (kind === "config-actions-and-retired-key-refusals") {
        const compileBad = (cfg: unknown) =>
          throwsInit(() =>
            (
              permissions(cfg as never) as { compile: (s: unknown) => unknown }
            ).compile(tinySchema)
          );
        observe("result", {
          retiredLevelsRefused: compileBad({
            actor: simpleActor,
            levels: {},
            models: {},
          }),
          unknownTopKeyRefused: compileBad({
            actor: simpleActor,
            bogus: true,
            models: {},
          }),
          unknownModelRefused: compileBad({
            actor: simpleActor,
            models: { missingModel: { read: true } },
          }),
          retiredWithinRefused: compileBad({
            actor: simpleActor,
            models: { item: { within: { orgId: "o1" } } },
          }),
          retiredArmsRefused: compileBad({
            actor: simpleActor,
            models: { item: { arms: {} } },
          }),
          commaInGraphRefused: compileBad({
            actor: simpleActor,
            models: { item: { actions: { "read,write": [] } } },
          }),
          emptyGroupMemberRefused: compileBad({
            actor: simpleActor,
            models: { item: { "read, ": true } },
          }),
          duplicateGroupedActionRefused: compileBad({
            actor: simpleActor,
            models: { item: { read: true, "read, update": true } },
          }),
          undeclaredCustomActionRefused: compileBad({
            actor: simpleActor,
            models: { item: { archive: true } },
          }),
          unknownImpliedActionRefused: compileBad({
            actor: simpleActor,
            models: { item: { actions: { read: ["ghost"] }, read: true } },
          }),
          reservedActionNameRefused: compileBad({
            actor: simpleActor,
            models: { item: { actions: { fields: [] } } },
          }),
        });
        return;
      }

      if (kind === "rule-lowering-and-compiler-refusals") {
        const compileBad = (models: unknown, extra?: Record<string, unknown>) =>
          throwsInit(() =>
            (
              permissions({
                actor: simpleActor,
                ...extra,
                models,
              } as never) as { compile: (s: unknown) => unknown }
            ).compile(rbacSchema)
          );
        observe("result", {
          unknownActorPathRefused: compileBad({
            task: { read: { orgId: { actor: "doesNotExist" } } },
          }),
          emptyActorConditionRefused: compileBad({
            task: { read: { actor: {} } },
          }),
          nonObjectActorConditionRefused: compileBad({
            task: { read: { actor: "admin" } },
          }),
          arrayActorConditionRefused: compileBad({
            task: { read: { actor: { role: ["admin"] } } },
          }),
          mandatoryCallbackRefused: compileBad({
            task: {
              mandatory: (() => ({ orgId: "o1" })) as unknown,
              read: true,
            },
          }),
          throwingRuleCallbackRefused: compileBad({
            task: {
              read: () => {
                throw new Error("boom");
              },
            },
          }),
          nonRuleValueRefused: compileBad({
            task: { read: 123 },
          }),
          undefinedComparisonRefused: compileBad({
            task: { read: { orgId: undefined } },
          }),
          badIfControlRefused: compileBad({
            task: { read: { $if: { equals: 1 } } },
          }),
          badExistsModelRefused: compileBad({
            task: { read: { $exists: { noSuchModel: {} } } },
          }),
          selfReferencingRuleCycleRefused: compileBad({
            project: { read: { tasks: { some: { project: "read" } } } },
            task: { read: { project: "read" } },
          }),
          unknownRelationActionRefused: compileBad({
            project: { read: true },
            task: { read: { project: "nonexistentAction" } },
          }),
          enclosingRowTooDeepRefused: compileBad({
            task: { read: { orgId: { $row: "orgId", up: 2 } } },
          }),
          enclosingRowUnknownScalarRefused: compileBad({
            task: { read: { orgId: { $row: "noSuchCol", up: 0 } } },
          }),
        });
        return;
      }

      // tenant-and-compile-inspection-contracts
      const compileTenant = (tenant: unknown) =>
        throwsInit(() =>
          (
            permissions({
              actor: simpleActor,
              tenant,
              models: { item: { read: true } },
            } as never) as { compile: (s: unknown) => unknown }
          ).compile(tinySchema)
        );
      const mainPolicy = buildPolicy();
      const compiledMain = mainPolicy.compile(rbacSchema);
      const enclosingOk = (
        permissions({
          actor: simpleActor,
          models: {
            project: { read: true },
            task: {
              read: {
                project: { orgId: { $row: "orgId", up: 1 } },
              },
            },
          },
        } as never) as { compile: (s: unknown) => unknown }
      ).compile(rbacSchema);
      const opsRemapOk = (
        permissions({
          actor: simpleActor,
          models: {
            item: {
              actions: { view: [], edit: ["view"], remove: ["edit"] },
              operations: { read: "view", update: "edit", delete: "remove" },
              view: true,
              edit: { ownerId: { actor: "id" } },
              remove: { actor: { role: "admin" } },
            },
          },
        } as never) as { compile: (s: unknown) => unknown }
      ).compile(tinySchema);

      // A read-only model must refuse create, update, and delete with ForbiddenError
      const sqRo = new SQLite3Driver();
      let readOnlyModelRefusesCreateUpdateDelete = false;
      let tenantConfinesWholeTableExists = false;
      try {
        const rawRo = createClient({ schema: tinySchema, driver: sqRo });
        await push(rawRo);
        const govRo = rawRo.$extends(
          permissions({
            actor: simpleActor,
            models: { item: { actions: { read: [] }, read: true } },
          } as never)
        ) as unknown as { $as: (a: unknown) => Record<string, any> };
        const view = govRo.$as({ id: "u1", orgId: "o1", role: "admin" });
        const cErr = await catchErrKind(() =>
          view.item.create({
            data: { id: "i1", orgId: "o1", ownerId: "u1", title: "x" },
          })
        );
        const uErr = await catchErrKind(() =>
          view.item.update({ where: { id: "i1" }, data: { title: "y" } })
        );
        const dErr = await catchErrKind(() =>
          view.item.delete({ where: { id: "i1" } })
        );
        readOnlyModelRefusesCreateUpdateDelete =
          cErr === "ForbiddenError" &&
          uErr === "ForbiddenError" &&
          dErr === "ForbiddenError";

        // Verify `tenant` compiles cleanly with & without `except` and both
        // execute consistently on live reads.
        await rawRo.item.create({
          data: {
            id: "i-org1",
            orgId: "o1",
            ownerId: "u1",
            title: "own",
          },
        });
        await rawRo.item.create({
          data: {
            id: "i-org2",
            orgId: "o2",
            ownerId: "u2",
            title: "other-org-flag",
          },
        });
        const confined = rawRo.$extends(
          permissions({
            actor: simpleActor,
            tenant: { field: "orgId", actor: "orgId" },
            models: {
              item: {
                read: { orgId: { actor: "orgId" } },
              },
            },
          } as never)
        ) as unknown as { $as: (a: unknown) => Record<string, any> };
        const unconfined = rawRo.$extends(
          permissions({
            actor: simpleActor,
            tenant: { field: "orgId", actor: "orgId", except: ["item"] },
            models: {
              item: {
                read: { orgId: { actor: "orgId" } },
              },
            },
          } as never)
        ) as unknown as { $as: (a: unknown) => Record<string, any> };
        const actorO1 = { id: "u1", orgId: "o1", role: "member" };
        const confinedRows = (await confined
          .$as(actorO1)
          .item.findMany()) as Array<{ id: string }>;
        const unconfinedRows = (await unconfined
          .$as(actorO1)
          .item.findMany()) as Array<{ id: string }>;
        tenantConfinesWholeTableExists =
          confinedRows.length === 1 &&
          confinedRows[0]?.id === "i-org1" &&
          unconfinedRows.length === 1 &&
          unconfinedRows[0]?.id === "i-org1";
      } finally {
        await sqRo.disconnect();
      }

      observe("result", {
        badTenantShapeRefused: compileTenant({
          field: "orgId",
          actor: "orgId",
          extra: 1,
        }),
        badTenantActorPathRefused: compileTenant({
          field: "orgId",
          actor: "nope",
        }),
        badTenantFieldRefused: compileTenant({ field: "nope", actor: "orgId" }),
        badTenantExceptModelRefused: compileTenant({
          field: "orgId",
          actor: "orgId",
          except: ["nope"],
        }),
        policyExposesConfig: mainPolicy.config.models.task !== undefined,
        compileScopesHasTransitiveClosure:
          compiledMain.scopes["task.writeSecret"]?.includes("task.read") ===
            true &&
          compiledMain.scopes["project.manage"]?.includes("project.read") ===
            true,
        compileUnlistedModelPresent:
          compiledMain.models.unlistedAudit !== undefined,
        readOnlyModelRefusesCreateUpdateDelete,
        tenantConfinesWholeTableExists,
        enclosingRowValidCompiles: enclosingOk !== undefined,
        operationsRemapCompiles: opsRemapOk !== undefined,
      });
    } catch (error) {
      observe(
        "error",
        error instanceof Error
          ? `${error.name}: ${error.message}`
          : String(error)
      );
    }
  },
  check: (_kind, observations, expected) => {
    const err = observations.find((o) => o.checkpoint === "error")?.value;
    if (err !== undefined) {
      return violation(
        "error",
        `permissions admission oracle failed: ${String(err)}`,
        "permissions admission scenario completes"
      );
    }
    const actual = observations.find((o) => o.checkpoint === "result")?.value;
    return (
      differs(
        "result",
        "permissions admission matches specification",
        actual,
        expected
      ) ?? pass
    );
  },
  calibrations: [
    {
      name: "rejects a scalar role mistaken for a membership list",
      law: "permissions admission matches specification",
      history: { enumerated: "actor-and-denied-relation-reads" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "result" &&
          typeof o.value === "object" &&
          o.value !== null
            ? { ...o, value: { ...o.value, scalarRole: [{ id: "own" }] } }
            : o
        ),
    },
    {
      name: "rejects a tombstone substituted for physical deletion",
      law: "permissions admission matches specification",
      history: { enumerated: "create-only-upsert-and-deletion" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "result" &&
          typeof o.value === "object" &&
          o.value !== null &&
          "stored" in o.value &&
          Array.isArray(o.value.stored)
            ? {
                ...o,
                value: {
                  ...o.value,
                  stored: [
                    o.value.stored[0],
                    { id: "hard", title: "new", deleted: true },
                    o.value.stored[1],
                  ],
                },
              }
            : o
        ),
    },
    {
      name: "rejects accepting an unknown actor path at compile time",
      law: "permissions admission matches specification",
      history: { enumerated: "rule-lowering-and-compiler-refusals" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "result"
            ? {
                ...o,
                value: {
                  ...(o.value as Record<string, unknown>),
                  unknownActorPathRefused: false,
                },
              }
            : o
        ),
    },
  ],
});
