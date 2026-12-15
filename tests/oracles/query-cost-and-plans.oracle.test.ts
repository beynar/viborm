import { createClient } from "@client/client";
import { PGliteDriver } from "@drivers/pglite";
import { SQLite3Driver } from "@drivers/sqlite3";
import { extension, parameters, statement, unit } from "@extensions";
import "@migrations/dialects/postgres";
import "@migrations/dialects/sqlite";
import { pushV1 as push } from "@migrations/push-v1";
import { s } from "@schema";
import { type Sql, sql } from "@sql";
import { ordering, orderingKey } from "@src/ordering";
import { permissions } from "@src/permissions";
import { softDelete } from "@src/soft-delete";
import { differs, oracleProperty, pass, violation } from "@tanstack/oracles";
import {
  formatObservedProductionError,
  isObservedProductionError,
  observeProductionError,
} from "@tests/fixtures/oracle-error-observation";
import { openTestPGlite } from "@tests/fixtures/pglite-lifecycle";
import v from "@validation/primitives/v";
import fc from "fast-check";
import { afterAll, beforeAll } from "vitest";

/**
 * Structural Performance Oracles — SQL Round-Trip Budgets & PostgreSQL Index Eligibility.
 *
 * Unlike wall-clock microbenchmarks (which are noisy on shared CI runners), every
 * assertion here is 100% deterministic and structural:
 * 1. `viborm.perf.sql-roundtrip-budget`:
 *    Counts exact physical SQL statements emitted on live PGlite & SQLite3 across
 *    varying parent/child cardinalities `N`, verifying:
 *    - 4-level nested `include` (`org -> projects -> tasks -> comments`) stays O(1)
 *      (1 SQL statement, zero N+1), both plain and under composed `softDelete` +
 *      `permissions` + `ordering`.
 *    - Concurrent `Promise.all(ids.map(id => findUnique({ where: { id } })))`
 *      batches into 1 SQL statement regardless of `N`, both plain and extended.
 *    - `createMany` respects exact `ceil(N / maxRowsPerChunk)` bind-budget chunking
 *      under both default and tight `maxBindParametersPerStatement` caps.
 *    - Bulk `updateMany` / `deleteMany` and flat nested `create` stay O(1) statements
 *      rather than scaling O(N) with row count.
 * 2. `viborm.perf.pg-index-eligibility`:
 *    Captures the exact SQL + bound parameters emitted by VibORM clients (plain,
 *    `softDelete`, `permissions`, `ordering`) and runs PostgreSQL `EXPLAIN (FORMAT JSON)`
 *    with `SET LOCAL enable_seqscan = off` on a 400-row analyzed PGlite schema to prove
 *    that generated predicates and sorts remain sargable (index scan chosen, zero
 *    `Seq Scan` on the target table).
 */

// =============================================================================
// Shared 4-level Relational Schema with Explicit Indexes
// =============================================================================

const orgModel = s.model({
  id: s.string().id(),
  tenantId: s.string(),
  name: s.string(),
  projects: s.toMany(() => projectModel),
});

const projectModel = s
  .model({
    id: s.string().id(),
    orgId: s.string(),
    tenantId: s.string(),
    name: s.string(),
    org: s
      .toOne(() => orgModel)
      .fields("orgId")
      .references("id")
      .onDelete("cascade"),
    tasks: s.toMany(() => taskModel),
  })
  .index(["orgId"], { name: "perf_project_org_idx" });

const taskModel = s
  .model({
    id: s.string().id(),
    projectId: s.string(),
    tenantId: s.string(),
    ownerId: s.string(),
    slug: s.string().unique(),
    code: s.int().unique(),
    status: s.string(),
    score: s.int(),
    rank: s.string().schema(orderingKey),
    createdAt: s.dateTime(),
    deletedAt: s.dateTime().nullable(),
    project: s
      .toOne(() => projectModel)
      .fields("projectId")
      .references("id")
      .onDelete("cascade"),
    comments: s.toMany(() => commentModel),
  })
  .index(["projectId"], { name: "perf_task_project_idx" })
  .index(["tenantId", "status", "score"], {
    name: "perf_task_tenant_status_score_idx",
  })
  .index(["createdAt", "id"], { name: "perf_task_cursor_idx" })
  .index(["tenantId", "deletedAt"], { name: "perf_task_tenant_deleted_idx" })
  .index(["tenantId", "ownerId"], { name: "perf_task_tenant_owner_idx" })
  .index(["projectId", "rank", "id"], { name: "perf_task_project_rank_idx" });

const commentModel = s
  .model({
    id: s.string().id(),
    taskId: s.string(),
    tenantId: s.string(),
    body: s.string(),
    task: s
      .toOne(() => taskModel)
      .fields("taskId")
      .references("id")
      .onDelete("cascade"),
  })
  .index(["taskId"], { name: "perf_comment_task_idx" });

const perfSchema = {
  org: orgModel,
  project: projectModel,
  task: taskModel,
  comment: commentModel,
};

const perfActorSchema = v.object({
  tenantId: v.string(),
  userId: v.string(),
});

interface PerfActor {
  readonly tenantId: string;
  readonly userId: string;
}

const perfPermissions = permissions({
  actor: perfActorSchema,
  models: {
    org: {
      actions: { read: [] },
      read: { tenantId: { actor: "tenantId" } },
    },
    project: {
      actions: { read: [] },
      read: { tenantId: { actor: "tenantId" } },
    },
    task: {
      actions: { read: [] },
      read: {
        AND: [
          { tenantId: { actor: "tenantId" } },
          { ownerId: { actor: "userId" } },
        ],
      },
    },
    comment: {
      actions: { read: [] },
      read: { tenantId: { actor: "tenantId" } },
    },
  },
});

const perfSoftDelete = softDelete({
  models: { task: { deletedAt: "deletedAt" } },
});

const perfOrdering = ordering({
  task: { key: "rank", within: ["projectId"] },
});

const TENANT_A = "tenant-a";
const TENANT_B = "tenant-b";
const OWNER_1 = "owner-1";
const OWNER_2 = "owner-2";
const ACTOR_A1: PerfActor = { tenantId: TENANT_A, userId: OWNER_1 };

// =============================================================================
// Shared Harness: One PGlite + One SQLite3 for Round-Trip Budget + One Seeded
// 400-Row PGlite Schema for EXPLAIN (FORMAT JSON) Plan Eligibility
// =============================================================================

let pgliteInstance: Awaited<ReturnType<typeof openTestPGlite>> | undefined;
let rtPgDriver: PGliteDriver;
let rtSqliteDriver: SQLite3Driver;
let rtPgTightDriver: PGliteDriver;
let rtSqliteTightDriver: SQLite3Driver;
let explainPgDriver: PGliteDriver;
let explainSqliteDriver: SQLite3Driver;

const TIGHT_BIND_BUDGET = 24;
const COMMENT_BINDS_PER_ROW = 4;
const TIGHT_CHUNK_ROWS = Math.floor(TIGHT_BIND_BUDGET / COMMENT_BINDS_PER_ROW); // 6

const EXPLAIN_TENANTS = ["t0", "t1", "t2", "t3"] as const;
const EXPLAIN_OWNERS = ["u0", "u1", "u2", "u3"] as const;
const EXPLAIN_STATUSES = ["open", "active", "review", "done"] as const;
const EXPLAIN_PROJECTS = [
  "exp-p0",
  "exp-p1",
  "exp-p2",
  "exp-p3",
  "exp-p4",
  "exp-p5",
  "exp-p6",
  "exp-p7",
] as const;
const EXPLAIN_ROW_COUNT = 400;
const EXPLAIN_BASE_TIME = Date.UTC(2025, 0, 1, 0, 0, 0);

interface SeededExplainTask {
  readonly id: string;
  readonly projectId: string;
  readonly tenantId: string;
  readonly ownerId: string;
  readonly slug: string;
  readonly status: string;
  readonly score: number;
  readonly createdAt: Date;
  readonly deletedAt: Date | null;
}

const explainTasks: SeededExplainTask[] = [];

function orderingKeyFor(n: number): string {
  const digits = String(n);
  return `${digits.length}${digits}`;
}

function createBudgetedDriver<T extends PGliteDriver | SQLite3Driver>(
  base: T,
  maxBindParametersPerStatement: number
): T {
  const wrapper = Object.create(base) as T;
  Object.defineProperty(wrapper, "maxBindParametersPerStatement", {
    value: maxBindParametersPerStatement,
    enumerable: true,
    configurable: true,
  });
  return wrapper;
}

function makeCountExt(counter: {
  statements: number;
  maxParamsPerStatement: number;
}) {
  return extension(
    "perf-statement-counter",
    unit(
      (u, next) => {
        counter.statements += 1;
        const params = parameters(u);
        if (params && params.length > counter.maxParamsPerStatement) {
          counter.maxParamsPerStatement = params.length;
        }
        return next();
      },
      ["statement"]
    )
  );
}

function makePlainRoundtripClient(
  driver: PGliteDriver | SQLite3Driver,
  findUniqueBatching = false
) {
  const counter = { statements: 0, maxParamsPerStatement: 0 };
  const base = createClient({
    schema: perfSchema,
    driver,
    ...(findUniqueBatching ? { findUniqueBatching: true } : {}),
  });
  return { client: base.$extends(makeCountExt(counter)), counter };
}

function makeExtendedRoundtripClient(
  driver: PGliteDriver | SQLite3Driver,
  findUniqueBatching = false
) {
  const counter = { statements: 0, maxParamsPerStatement: 0 };
  const base = createClient({
    schema: perfSchema,
    driver,
    ...(findUniqueBatching ? { findUniqueBatching: true } : {}),
  });
  const extended = base
    .$extends(perfSoftDelete)
    .$extends(perfPermissions)
    .$extends(perfOrdering)
    .$extends(makeCountExt(counter))
    .$as(ACTOR_A1);
  return { client: extended, counter };
}

beforeAll(async () => {
  pgliteInstance = await openTestPGlite();
  await pgliteInstance.exec(
    'CREATE SCHEMA IF NOT EXISTS "perf_rt"; CREATE SCHEMA IF NOT EXISTS "perf_explain";'
  );

  rtPgDriver = new PGliteDriver({
    client: pgliteInstance,
    namespace: "perf_rt",
  });
  rtSqliteDriver = new SQLite3Driver();
  rtPgTightDriver = createBudgetedDriver(rtPgDriver, TIGHT_BIND_BUDGET);
  rtSqliteTightDriver = createBudgetedDriver(rtSqliteDriver, TIGHT_BIND_BUDGET);

  await push(createClient({ schema: perfSchema, driver: rtPgDriver }));
  await push(createClient({ schema: perfSchema, driver: rtSqliteDriver }));

  explainPgDriver = new PGliteDriver({
    client: pgliteInstance,
    namespace: "perf_explain",
  });
  const explainClient = createClient({
    schema: perfSchema,
    driver: explainPgDriver,
  });
  await push(explainClient);

  await explainClient.org.createMany({
    data: EXPLAIN_TENANTS.map((tenantId, idx) => ({
      id: `exp-org-${idx}`,
      tenantId,
      name: `Org ${idx}`,
    })),
  });
  await explainClient.project.createMany({
    data: EXPLAIN_PROJECTS.map((id, idx) => ({
      id,
      orgId: `exp-org-${idx % EXPLAIN_TENANTS.length}`,
      tenantId: EXPLAIN_TENANTS[idx % EXPLAIN_TENANTS.length]!,
      name: `Project ${idx}`,
    })),
  });

  // Deterministic valid fractional-indexing keys in strictly ascending order.
  const seedRows: Array<{
    id: string;
    projectId: string;
    tenantId: string;
    ownerId: string;
    slug: string;
    code: number;
    status: string;
    score: number;
    rank: string;
    createdAt: Date;
    deletedAt: Date | null;
  }> = [];

  for (let i = 0; i < EXPLAIN_ROW_COUNT; i += 1) {
    const projectIdx = i % EXPLAIN_PROJECTS.length;
    const tenantIdx = projectIdx % EXPLAIN_TENANTS.length;
    const ownerIdx =
      Math.floor(i / EXPLAIN_PROJECTS.length) % EXPLAIN_OWNERS.length;
    const statusIdx = i % EXPLAIN_STATUSES.length;
    const score = (i * 17) % 100;
    const createdAt = new Date(EXPLAIN_BASE_TIME + i * 60_000);
    const deletedAt =
      i % 5 === 0 ? new Date(EXPLAIN_BASE_TIME + 999_999_000) : null;
    // Valid length-prefixed decimal ordering key (`viborm/ordering`).
    const rank = orderingKeyFor(i);
    const row = {
      id: `exp-task-${String(i).padStart(4, "0")}`,
      projectId: EXPLAIN_PROJECTS[projectIdx]!,
      tenantId: EXPLAIN_TENANTS[tenantIdx]!,
      ownerId: EXPLAIN_OWNERS[ownerIdx]!,
      slug: `slug-${String(i).padStart(4, "0")}`,
      code: i + 1,
      status: EXPLAIN_STATUSES[statusIdx]!,
      score,
      rank,
      createdAt,
      deletedAt,
    };
    seedRows.push(row);
    explainTasks.push({
      id: row.id,
      projectId: row.projectId,
      tenantId: row.tenantId,
      ownerId: row.ownerId,
      slug: row.slug,
      status: row.status,
      score: row.score,
      createdAt: row.createdAt,
      deletedAt: row.deletedAt,
    });
  }

  await explainClient.task.createMany({ data: seedRows });
  await pgliteInstance.exec('ANALYZE "perf_explain"."task";');

  explainSqliteDriver = new SQLite3Driver();
  const explainSqClient = createClient({
    schema: perfSchema,
    driver: explainSqliteDriver,
  });
  await push(explainSqClient);
  await explainSqClient.org.createMany({
    data: EXPLAIN_TENANTS.map((tenantId, idx) => ({
      id: `exp-org-${idx}`,
      tenantId,
      name: `Org ${idx}`,
    })),
  });
  await explainSqClient.project.createMany({
    data: EXPLAIN_PROJECTS.map((id, idx) => ({
      id,
      orgId: `exp-org-${idx % EXPLAIN_TENANTS.length}`,
      tenantId: EXPLAIN_TENANTS[idx % EXPLAIN_TENANTS.length]!,
      name: `Project ${idx}`,
    })),
  });
  await explainSqClient.task.createMany({ data: seedRows });
  await explainSqliteDriver._executeRaw("ANALYZE;");
}, 60_000);

afterAll(async () => {
  await rtSqliteDriver?.disconnect();
  await explainSqliteDriver?.disconnect();
});

async function resetRoundtripTables(): Promise<void> {
  const pgBase = createClient({ schema: perfSchema, driver: rtPgDriver });
  const sqBase = createClient({ schema: perfSchema, driver: rtSqliteDriver });
  for (const c of [pgBase, sqBase]) {
    await c.comment.deleteMany();
    await c.task.deleteMany();
    await c.project.deleteMany();
    await c.org.deleteMany();
  }
}

// =============================================================================
// Property 1: SQL Round-Trip & N+1 Budget Oracle (PGlite + SQLite3)
// =============================================================================

type RoundtripHistory =
  | {
      readonly kind: "deepInclude4Levels";
      readonly orgCount: number;
      readonly projectsPerOrg: number;
      readonly tasksPerProject: number;
      readonly commentsPerTask: number;
      readonly withExtensions: boolean;
    }
  | {
      readonly kind: "concurrentFindUnique";
      readonly batchSize: number;
      readonly includeMisses: boolean;
      readonly withExtensions: boolean;
    }
  | {
      readonly kind: "createManyChunkBudget";
      readonly rowCount: number;
      readonly tightBindBudget: boolean;
    }
  | {
      readonly kind: "bulkUpdateAndDelete";
      readonly rowCount: number;
    }
  | {
      readonly kind: "nestedFlatCreate";
      readonly childCount: number;
    };

interface RoundtripMeasurement {
  readonly statements: number;
  readonly maxParamsPerStatement: number;
  readonly rowCount: number;
  readonly secondaryStatements?: number;
  readonly secondaryRowCount?: number;
}

interface RoundtripExpected {
  readonly maxStatements: number;
  readonly exactStatements?: number;
  readonly maxParamsPerStatement?: number;
  readonly expectedRows: number;
  readonly maxSecondaryStatements?: number;
  readonly expectedSecondaryRows?: number;
}

const roundtripHistoryArb: fc.Arbitrary<RoundtripHistory> = fc.oneof(
  fc.record({
    kind: fc.constant("deepInclude4Levels" as const),
    orgCount: fc.integer({ min: 1, max: 6 }),
    projectsPerOrg: fc.integer({ min: 1, max: 3 }),
    tasksPerProject: fc.integer({ min: 1, max: 3 }),
    commentsPerTask: fc.integer({ min: 1, max: 2 }),
    withExtensions: fc.constant(false),
  }),
  fc.record({
    kind: fc.constant("deepInclude4Levels" as const),
    orgCount: fc.integer({ min: 1, max: 6 }),
    projectsPerOrg: fc.integer({ min: 1, max: 3 }),
    tasksPerProject: fc.integer({ min: 1, max: 3 }),
    commentsPerTask: fc.integer({ min: 1, max: 2 }),
    withExtensions: fc.constant(true),
  }),
  fc.record({
    kind: fc.constant("concurrentFindUnique" as const),
    batchSize: fc.integer({ min: 2, max: 16 }),
    includeMisses: fc.boolean(),
    withExtensions: fc.constant(false),
  }),
  fc.record({
    kind: fc.constant("concurrentFindUnique" as const),
    batchSize: fc.integer({ min: 2, max: 16 }),
    includeMisses: fc.boolean(),
    withExtensions: fc.constant(true),
  }),
  fc.record({
    kind: fc.constant("createManyChunkBudget" as const),
    rowCount: fc.integer({ min: 1, max: 25 }),
    tightBindBudget: fc.constant(false),
  }),
  fc.record({
    kind: fc.constant("createManyChunkBudget" as const),
    rowCount: fc.integer({ min: 7, max: 25 }),
    tightBindBudget: fc.constant(true),
  }),
  fc.record({
    kind: fc.constant("bulkUpdateAndDelete" as const),
    rowCount: fc.integer({ min: 2, max: 20 }),
  }),
  fc.record({
    kind: fc.constant("nestedFlatCreate" as const),
    childCount: fc.integer({ min: 2, max: 15 }),
  })
);

function expectedRoundtripBudget(h: RoundtripHistory): RoundtripExpected {
  switch (h.kind) {
    case "deepInclude4Levels": {
      // Half of tasks are soft-deleted or owned by OWNER_2 when withExtensions is true.
      const totalOrgs = h.orgCount;
      const totalProjects = totalOrgs * h.projectsPerOrg;
      const totalTasks = totalProjects * h.tasksPerProject;
      const totalComments = totalTasks * h.commentsPerTask;
      if (!h.withExtensions) {
        return {
          maxStatements: 1,
          expectedRows: totalOrgs + totalProjects + totalTasks + totalComments,
        };
      }
      // Every org/project belongs to TENANT_A; task index t (0-based per project) is
      // visible to ACTOR_A1 & live iff t === 0 (or t % 2 === 0).
      const visibleTasksPerProject = Math.ceil(h.tasksPerProject / 2);
      const visibleTasks = totalProjects * visibleTasksPerProject;
      const visibleComments = visibleTasks * h.commentsPerTask;
      return {
        maxStatements: 1,
        expectedRows:
          totalOrgs + totalProjects + visibleTasks + visibleComments,
      };
    }
    case "concurrentFindUnique": {
      const hitCount = h.includeMisses
        ? Math.ceil(h.batchSize / 2)
        : h.batchSize;
      return {
        maxStatements: 1,
        expectedRows: hitCount,
      };
    }
    case "createManyChunkBudget": {
      const expectedChunks = h.tightBindBudget
        ? Math.ceil(h.rowCount / TIGHT_CHUNK_ROWS)
        : 1;
      return {
        maxStatements: expectedChunks,
        exactStatements: expectedChunks,
        ...(h.tightBindBudget
          ? { maxParamsPerStatement: TIGHT_BIND_BUDGET }
          : {}),
        expectedRows: h.rowCount,
      };
    }
    case "bulkUpdateAndDelete":
      return {
        maxStatements: 1,
        expectedRows: h.rowCount,
        maxSecondaryStatements: 1,
        expectedSecondaryRows: h.rowCount,
      };
    case "nestedFlatCreate":
      // 1 INSERT for parent project + 1 multi-row INSERT for all N tasks (O(1), never N+1).
      return {
        maxStatements: 2,
        expectedRows: h.childCount,
      };
    default: {
      const _exhaustive: never = h;
      throw new Error(`Unexpected roundtrip history: ${String(_exhaustive)}`);
    }
  }
}

async function runRoundtripOnDialect(
  dialect: "pglite" | "sqlite3",
  h: RoundtripHistory
): Promise<RoundtripMeasurement> {
  const baseDriver = dialect === "pglite" ? rtPgDriver : rtSqliteDriver;
  const tightDriver =
    dialect === "pglite" ? rtPgTightDriver : rtSqliteTightDriver;
  const seedClient = createClient({ schema: perfSchema, driver: baseDriver });
  const now = new Date(EXPLAIN_BASE_TIME);

  if (h.kind === "deepInclude4Levels") {
    const orgRows: Array<{ id: string; tenantId: string; name: string }> = [];
    const projectRows: Array<{
      id: string;
      orgId: string;
      tenantId: string;
      name: string;
    }> = [];
    const taskRows: Array<{
      id: string;
      projectId: string;
      tenantId: string;
      ownerId: string;
      slug: string;
      code: number;
      status: string;
      score: number;
      rank: string;
      createdAt: Date;
      deletedAt: Date | null;
    }> = [];
    const commentRows: Array<{
      id: string;
      taskId: string;
      tenantId: string;
      body: string;
    }> = [];
    let taskSeq = 0;

    for (let o = 0; o < h.orgCount; o += 1) {
      const orgId = `o-${o}`;
      orgRows.push({ id: orgId, tenantId: TENANT_A, name: `Org ${o}` });
      for (let p = 0; p < h.projectsPerOrg; p += 1) {
        const projectId = `o-${o}-p-${p}`;
        projectRows.push({
          id: projectId,
          orgId,
          tenantId: TENANT_A,
          name: `Proj ${p}`,
        });
        for (let t = 0; t < h.tasksPerProject; t += 1) {
          const taskId = `o-${o}-p-${p}-t-${t}`;
          // Even tasks are live & owned by OWNER_1; odd tasks are hidden (soft-deleted or OWNER_2).
          const visible = t % 2 === 0;
          const deletedAt = !visible && t % 4 === 1 ? now : null;
          const ownerId = !visible && t % 4 === 3 ? OWNER_2 : OWNER_1;
          taskRows.push({
            id: taskId,
            projectId,
            tenantId: TENANT_A,
            ownerId,
            slug: `s-${taskSeq}`,
            code: taskSeq + 1,
            status: "open",
            score: taskSeq,
            rank: orderingKeyFor(taskSeq),
            createdAt: now,
            deletedAt,
          });
          taskSeq += 1;
          for (let c = 0; c < h.commentsPerTask; c += 1) {
            commentRows.push({
              id: `${taskId}-c-${c}`,
              taskId,
              tenantId: TENANT_A,
              body: `Comment ${c}`,
            });
          }
        }
      }
    }
    // Add one foreign-tenant org that permissions must filter out without extra queries.
    if (h.withExtensions) {
      orgRows.push({
        id: "o-foreign",
        tenantId: TENANT_B,
        name: "Foreign Org",
      });
    }
    await seedClient.org.createMany({ data: orgRows });
    await seedClient.project.createMany({ data: projectRows });
    await seedClient.task.createMany({ data: taskRows });
    await seedClient.comment.createMany({ data: commentRows });

    const includeTree = {
      projects: {
        orderBy: { id: "asc" as const },
        include: {
          tasks: {
            orderBy: { id: "asc" as const },
            include: {
              comments: {
                orderBy: { id: "asc" as const },
              },
            },
          },
        },
      },
    };
    const { counter, rows } = h.withExtensions
      ? await (async () => {
          const { client, counter: c } =
            makeExtendedRoundtripClient(baseDriver);
          const r = await client.org.findMany({
            orderBy: { id: "asc" },
            include: includeTree,
          });
          return { counter: c, rows: r };
        })()
      : await (async () => {
          const { client, counter: c } = makePlainRoundtripClient(baseDriver);
          const r = await client.org.findMany({
            orderBy: { id: "asc" },
            include: includeTree,
          });
          return { counter: c, rows: r };
        })();

    let totalNodes = 0;
    for (const o of rows as Array<{
      projects: Array<{ tasks: Array<{ comments: unknown[] }> }>;
    }>) {
      totalNodes += 1;
      for (const p of o.projects) {
        totalNodes += 1;
        for (const t of p.tasks) {
          totalNodes += 1;
          totalNodes += t.comments.length;
        }
      }
    }
    return {
      statements: counter.statements,
      maxParamsPerStatement: counter.maxParamsPerStatement,
      rowCount: totalNodes,
    };
  }

  if (h.kind === "concurrentFindUnique") {
    await seedClient.org.create({
      data: { id: "o0", tenantId: TENANT_A, name: "Org 0" },
    });
    await seedClient.project.create({
      data: { id: "p0", orgId: "o0", tenantId: TENANT_A, name: "Proj 0" },
    });
    const keysToQuery: number[] = [];
    const taskRows: Array<{
      id: string;
      projectId: string;
      tenantId: string;
      ownerId: string;
      slug: string;
      code: number;
      status: string;
      score: number;
      rank: string;
      createdAt: Date;
      deletedAt: Date | null;
    }> = [];
    for (let i = 0; i < h.batchSize; i += 1) {
      const code = i + 1;
      const isMiss = h.includeMisses && i % 2 === 1;
      keysToQuery.push(code);
      if (!isMiss) {
        taskRows.push({
          id: `t-${i}`,
          projectId: "p0",
          tenantId: TENANT_A,
          ownerId: OWNER_1,
          slug: `slug-fu-${i}`,
          code,
          status: "open",
          score: i,
          rank: orderingKeyFor(i),
          createdAt: now,
          deletedAt: null,
        });
      }
    }
    if (taskRows.length > 0) {
      await seedClient.task.createMany({ data: taskRows });
    }

    // For integer unique keys, even misses answer null from the single shared
    // batch read; for string keys without misses, all hits share 1 read too.
    const { counter, results } = h.withExtensions
      ? await (async () => {
          const { client, counter: c } = makeExtendedRoundtripClient(
            baseDriver,
            true
          );
          const r = await Promise.all(
            keysToQuery.map((code, i) =>
              h.includeMisses
                ? client.task.findUnique({
                    where: { code },
                    select: { id: true, slug: true },
                  })
                : client.task.findUnique({
                    where: { id: `t-${i}` },
                    select: { id: true, slug: true },
                  })
            )
          );
          return { counter: c, results: r };
        })()
      : await (async () => {
          const { client, counter: c } = makePlainRoundtripClient(
            baseDriver,
            true
          );
          const r = await Promise.all(
            keysToQuery.map((code, i) =>
              h.includeMisses
                ? client.task.findUnique({
                    where: { code },
                    select: { id: true, slug: true },
                  })
                : client.task.findUnique({
                    where: { id: `t-${i}` },
                    select: { id: true, slug: true },
                  })
            )
          );
          return { counter: c, results: r };
        })();
    const hitCount = results.filter((r) => r !== null).length;
    return {
      statements: counter.statements,
      maxParamsPerStatement: counter.maxParamsPerStatement,
      rowCount: hitCount,
    };
  }

  if (h.kind === "createManyChunkBudget") {
    await seedClient.org.create({
      data: { id: "o0", tenantId: TENANT_A, name: "Org 0" },
    });
    await seedClient.project.create({
      data: { id: "p0", orgId: "o0", tenantId: TENANT_A, name: "Proj 0" },
    });
    await seedClient.task.create({
      data: {
        id: "t0",
        projectId: "p0",
        tenantId: TENANT_A,
        ownerId: OWNER_1,
        slug: "slug-cm",
        code: 1,
        status: "open",
        score: 1,
        rank: orderingKeyFor(0),
        createdAt: now,
        deletedAt: null,
      },
    });

    const targetDriver = h.tightBindBudget ? tightDriver : baseDriver;
    const { client, counter } = makePlainRoundtripClient(targetDriver);
    const rows = Array.from({ length: h.rowCount }, (_, i) => ({
      id: `cm-${i}`,
      taskId: "t0",
      tenantId: TENANT_A,
      body: `body-${i}`,
    }));
    const res = await client.comment.createMany({ data: rows });
    const persisted = await seedClient.comment.count({
      where: { taskId: "t0" },
    });
    if (res.count !== persisted) {
      throw new Error(
        `createMany count (${res.count}) disagreed with persisted rows (${persisted})`
      );
    }
    return {
      statements: counter.statements,
      maxParamsPerStatement: counter.maxParamsPerStatement,
      rowCount: persisted,
    };
  }

  if (h.kind === "bulkUpdateAndDelete") {
    await seedClient.org.create({
      data: { id: "o0", tenantId: TENANT_A, name: "Org 0" },
    });
    await seedClient.project.create({
      data: { id: "p0", orgId: "o0", tenantId: TENANT_A, name: "Proj 0" },
    });
    await seedClient.task.createMany({
      data: Array.from({ length: h.rowCount }, (_, i) => ({
        id: `bulk-${i}`,
        projectId: "p0",
        tenantId: TENANT_A,
        ownerId: OWNER_1,
        slug: `slug-bulk-${i}`,
        code: i + 1,
        status: "open",
        score: i,
        rank: orderingKeyFor(i),
        createdAt: now,
        deletedAt: null,
      })),
    });

    const { client: updClient, counter: updCounter } =
      makePlainRoundtripClient(baseDriver);
    const updated = await updClient.task.updateMany({
      where: { projectId: "p0" },
      data: { status: "done" },
    });

    const { client: delClient, counter: delCounter } =
      makePlainRoundtripClient(baseDriver);
    const deleted = await delClient.task.deleteMany({
      where: { projectId: "p0" },
    });

    return {
      statements: updCounter.statements,
      maxParamsPerStatement: updCounter.maxParamsPerStatement,
      rowCount: updated.count,
      secondaryStatements: delCounter.statements,
      secondaryRowCount: deleted.count,
    };
  }

  // nestedFlatCreate: 1 parent project + N flat child tasks in a single nested create.
  await seedClient.org.create({
    data: { id: "o0", tenantId: TENANT_A, name: "Org 0" },
  });
  const { client, counter } = makePlainRoundtripClient(baseDriver);
  await client.project.create({
    data: {
      id: "p-nested",
      orgId: "o0",
      tenantId: TENANT_A,
      name: "Nested Project",
      tasks: {
        create: Array.from({ length: h.childCount }, (_, i) => ({
          id: `nt-${i}`,
          tenantId: TENANT_A,
          ownerId: OWNER_1,
          slug: `slug-nt-${i}`,
          code: i + 1,
          status: "open",
          score: i,
          rank: orderingKeyFor(i),
          createdAt: now,
          deletedAt: null,
        })),
      },
    },
  });
  const persisted = await seedClient.task.count({
    where: { projectId: "p-nested" },
  });
  return {
    statements: counter.statements,
    maxParamsPerStatement: counter.maxParamsPerStatement,
    rowCount: persisted,
  };
}

function roundtripStateOf(h: RoundtripHistory): string {
  switch (h.kind) {
    case "deepInclude4Levels":
      return h.withExtensions ? "deepIncludeExtended" : "deepIncludePlain";
    case "concurrentFindUnique":
      return h.withExtensions
        ? "concurrentFindUniqueExtended"
        : "concurrentFindUniquePlain";
    case "createManyChunkBudget":
      return h.tightBindBudget
        ? "createManyTightBindChunks"
        : "createManySingleStatement";
    case "bulkUpdateAndDelete":
      return "bulkUpdateAndDelete";
    case "nestedFlatCreate":
      return "nestedFlatCreate";
    default: {
      const _exhaustive: never = h;
      throw new Error(`Unexpected roundtrip history: ${String(_exhaustive)}`);
    }
  }
}

function roundtripLawName(h: RoundtripHistory): string {
  switch (h.kind) {
    case "deepInclude4Levels":
      return "O(1) SQL statement budget on nested include";
    case "concurrentFindUnique":
      return "single-statement batching of concurrent findUnique calls";
    case "createManyChunkBudget":
      return "ceil(N / chunkRows) bind-budget chunking";
    case "bulkUpdateAndDelete":
      return "O(1) bulk updateMany and deleteMany statements";
    case "nestedFlatCreate":
      return "O(1) multi-row insert for flat nested children";
    default: {
      const _exhaustive: never = h;
      throw new Error(`Unexpected roundtrip history: ${String(_exhaustive)}`);
    }
  }
}

function checkRoundtripTrace(
  h: RoundtripHistory,
  trace: ReadonlyArray<{
    readonly checkpoint: string;
    readonly value: unknown;
  }>,
  expected: RoundtripExpected
) {
  const law = roundtripLawName(h);
  for (const dialect of ["pglite", "sqlite3"] as const) {
    const obs = trace.find((o) => o.checkpoint === dialect);
    if (!obs) {
      return violation(dialect, `missing observation for ${dialect}`, law);
    }
    const m = obs.value as RoundtripMeasurement;
    if (m.statements > expected.maxStatements || m.statements < 1) {
      return violation(
        dialect,
        `${dialect} SQL round-trip budget exceeded: emitted ${m.statements} statements (budget <= ${expected.maxStatements})`,
        law
      );
    }
    if (
      expected.exactStatements !== undefined &&
      m.statements !== expected.exactStatements
    ) {
      return violation(
        dialect,
        `${dialect} SQL chunk count mismatch: emitted ${m.statements} statements (expected exactly ${expected.exactStatements})`,
        law
      );
    }
    if (
      expected.maxParamsPerStatement !== undefined &&
      m.maxParamsPerStatement > expected.maxParamsPerStatement
    ) {
      return violation(
        dialect,
        `${dialect} bind-parameter budget exceeded: emitted ${m.maxParamsPerStatement} params in one statement (budget <= ${expected.maxParamsPerStatement})`,
        law
      );
    }
    const rowDiff = differs(
      dialect,
      "row count parity",
      m.rowCount,
      expected.expectedRows
    );
    if (rowDiff) return rowDiff;

    if (expected.maxSecondaryStatements !== undefined) {
      if (
        m.secondaryStatements === undefined ||
        m.secondaryStatements > expected.maxSecondaryStatements ||
        m.secondaryStatements < 1
      ) {
        return violation(
          dialect,
          `${dialect} secondary SQL round-trip budget exceeded: emitted ${String(m.secondaryStatements)} statements (budget <= ${expected.maxSecondaryStatements})`,
          law
        );
      }
      const secDiff = differs(
        dialect,
        "secondary row count parity",
        m.secondaryRowCount,
        expected.expectedSecondaryRows
      );
      if (secDiff) return secDiff;
    }
  }
  return pass;
}

oracleProperty<RoundtripHistory, RoundtripExpected>({
  id: "viborm.perf.sql-roundtrip-budget",
  law: {
    statement:
      "Deep 4-level relational includes, concurrent findUnique batches, bulk mutations, and flat nested creates execute within strict O(1) or ceil(N / chunkRows) SQL statement budgets on both PGlite and SQLite3, independent of row count N and under composed extensions.",
    authority:
      "src/query-engine/AGENTS.md — single-query nested reads & findUnique batching; src/query-engine/bind-budget.ts — maximal chunking",
    limits:
      "Counts physical SQL statements via a statement unit observer on live PGlite and SQLite3. Does not measure wall-clock latency or server CPU.",
  },
  owns: [
    "src/query-engine/raptor3/shared/sql-queries.ts",
    "src/query-engine/find-unique-batch.ts",
    "src/query-engine/bind-budget.ts",
    "src/query-engine/raptor3/write/store.ts",
  ],
  histories: {
    arbitrary: roundtripHistoryArb,
    runs: 56,
    fixedSeeds: [20_261_214],
    constructed: [
      {
        name: "deep-include-plain",
        enters: ["deepIncludePlain"],
        build: () => ({
          kind: "deepInclude4Levels" as const,
          orgCount: 4,
          projectsPerOrg: 2,
          tasksPerProject: 3,
          commentsPerTask: 2,
          withExtensions: false,
        }),
      },
      {
        name: "deep-include-extended",
        enters: ["deepIncludeExtended"],
        build: () => ({
          kind: "deepInclude4Levels" as const,
          orgCount: 4,
          projectsPerOrg: 2,
          tasksPerProject: 3,
          commentsPerTask: 2,
          withExtensions: true,
        }),
      },
      {
        name: "concurrent-find-unique-plain",
        enters: ["concurrentFindUniquePlain"],
        build: () => ({
          kind: "concurrentFindUnique" as const,
          batchSize: 12,
          includeMisses: true,
          withExtensions: false,
        }),
      },
      {
        name: "concurrent-find-unique-extended",
        enters: ["concurrentFindUniqueExtended"],
        build: () => ({
          kind: "concurrentFindUnique" as const,
          batchSize: 12,
          includeMisses: true,
          withExtensions: true,
        }),
      },
      {
        name: "create-many-single-statement",
        enters: ["createManySingleStatement"],
        build: () => ({
          kind: "createManyChunkBudget" as const,
          rowCount: 15,
          tightBindBudget: false,
        }),
      },
      {
        name: "create-many-tight-bind-chunks",
        enters: ["createManyTightBindChunks"],
        build: () => ({
          kind: "createManyChunkBudget" as const,
          rowCount: 19,
          tightBindBudget: true,
        }),
      },
      {
        name: "bulk-update-and-delete",
        enters: ["bulkUpdateAndDelete"],
        build: () => ({
          kind: "bulkUpdateAndDelete" as const,
          rowCount: 12,
        }),
      },
      {
        name: "nested-flat-create",
        enters: ["nestedFlatCreate"],
        build: () => ({
          kind: "nestedFlatCreate" as const,
          childCount: 10,
        }),
      },
    ],
    states: [
      "deepIncludePlain",
      "deepIncludeExtended",
      "concurrentFindUniquePlain",
      "concurrentFindUniqueExtended",
      "createManySingleStatement",
      "createManyTightBindChunks",
      "bulkUpdateAndDelete",
      "nestedFlatCreate",
    ],
  },
  label: (h) => `${h.kind}:${roundtripStateOf(h)}`,
  model: expectedRoundtripBudget,
  driver: async (h, observe) => {
    await resetRoundtripTables();
    try {
      observe("pglite", await runRoundtripOnDialect("pglite", h));
    } catch (error) {
      observe("pglite", observeProductionError(error));
    }
    try {
      observe("sqlite3", await runRoundtripOnDialect("sqlite3", h));
    } catch (error) {
      observe("sqlite3", observeProductionError(error));
    }
  },
  check: (h, trace, expected) => {
    const law = roundtripLawName(h);
    for (const dialect of ["pglite", "sqlite3"] as const) {
      const obs = trace.find((o) => o.checkpoint === dialect);
      if (obs && isObservedProductionError(obs.value)) {
        return violation(
          dialect,
          `unexpected production error on ${dialect}: ${formatObservedProductionError(obs.value)}`,
          law
        );
      }
    }
    return checkRoundtripTrace(h, trace, expected);
  },
  reached: (h, trace) =>
    trace.some((o) => isObservedProductionError(o.value))
      ? []
      : [roundtripStateOf(h)],
  calibrations: [
    {
      name: "rejects N+1 query explosion on deep include",
      law: "O(1) SQL statement budget on nested include",
      history: { constructed: "deep-include-plain" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "pglite"
            ? {
                ...o,
                value: {
                  ...(o.value as RoundtripMeasurement),
                  statements: 5,
                },
              }
            : o
        ),
    },
    {
      name: "rejects unbatched concurrent findUnique",
      law: "single-statement batching of concurrent findUnique calls",
      history: { constructed: "concurrent-find-unique-extended" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "sqlite3"
            ? {
                ...o,
                value: {
                  ...(o.value as RoundtripMeasurement),
                  statements: 12,
                },
              }
            : o
        ),
    },
    {
      name: "rejects per-row fallback in tight-budget createMany",
      law: "ceil(N / chunkRows) bind-budget chunking",
      history: { constructed: "create-many-tight-bind-chunks" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "pglite"
            ? {
                ...o,
                value: {
                  ...(o.value as RoundtripMeasurement),
                  statements: 19,
                },
              }
            : o
        ),
    },
    {
      name: "rejects O(N) child inserts in flat nested create",
      law: "O(1) multi-row insert for flat nested children",
      history: { constructed: "nested-flat-create" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "sqlite3"
            ? {
                ...o,
                value: {
                  ...(o.value as RoundtripMeasurement),
                  statements: 11,
                },
              }
            : o
        ),
    },
  ],
});

// =============================================================================
// Property 2: PostgreSQL EXPLAIN (FORMAT JSON) Index-Eligibility Oracle
// =============================================================================

type PlanQueryKind =
  | "pkFindUnique"
  | "uniqueSlugFindUnique"
  | "fkProjectFilter"
  | "compoundRangeFilter"
  | "cursorPagination"
  | "descendingIndexedTopN"
  | "softDeleteIndexedFilter"
  | "permissionsIndexedRule"
  | "orderingIndexedSort"
  | "nestedIncludeIndexedJoin"
  | "composedExtensionsIndexedFilter";

interface PlanQueryHistory {
  readonly kind: PlanQueryKind;
  readonly seedIndex: number; // 0..399
}

interface PlanNodeSummary {
  readonly nodeType: string;
  readonly relationName: string | null;
  readonly indexName: string | null;
  readonly hasIndexCond: boolean;
}

interface PlanObservation {
  readonly statementCount: number;
  readonly returnedRows: number;
  readonly taskSeqScans: number;
  readonly taskHasSortNode: boolean;
  readonly taskIndexNames: readonly string[];
  readonly taskHasIndexCond: boolean;
}

interface PlanExpected {
  readonly expectedIndexNames: readonly string[];
  readonly requireIndexCond: boolean;
  readonly forbidSortNode?: boolean;
  readonly minRows: number;
}

const PLAN_QUERY_KINDS: readonly PlanQueryKind[] = [
  "pkFindUnique",
  "uniqueSlugFindUnique",
  "fkProjectFilter",
  "compoundRangeFilter",
  "cursorPagination",
  "descendingIndexedTopN",
  "softDeleteIndexedFilter",
  "permissionsIndexedRule",
  "orderingIndexedSort",
  "nestedIncludeIndexedJoin",
  "composedExtensionsIndexedFilter",
];

const planHistoryArb: fc.Arbitrary<PlanQueryHistory> = fc.record({
  kind: fc.constantFrom(...PLAN_QUERY_KINDS),
  seedIndex: fc.integer({ min: 0, max: EXPLAIN_ROW_COUNT - 20 }),
});

function collectPlanNodes(node: unknown, out: PlanNodeSummary[]): void {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) collectPlanNodes(item, out);
    return;
  }
  const rec = node as Record<string, unknown>;
  if (typeof rec["Node Type"] === "string") {
    out.push({
      nodeType: rec["Node Type"],
      relationName:
        typeof rec["Relation Name"] === "string" ? rec["Relation Name"] : null,
      indexName:
        typeof rec["Index Name"] === "string" ? rec["Index Name"] : null,
      hasIndexCond:
        typeof rec["Index Cond"] === "string" && rec["Index Cond"].length > 0,
    });
  }
  if (rec.Plan) collectPlanNodes(rec.Plan, out);
  if (Array.isArray(rec.Plans)) collectPlanNodes(rec.Plans, out);
  if (rec["QUERY PLAN"]) collectPlanNodes(rec["QUERY PLAN"], out);
}

const INDEX_SCAN_NODE_TYPES = new Set([
  "Index Scan",
  "Index Only Scan",
  "Bitmap Index Scan",
]);

function expectedPlanFor(h: PlanQueryHistory): PlanExpected {
  switch (h.kind) {
    case "pkFindUnique":
      return {
        expectedIndexNames: ["task_pkey"],
        requireIndexCond: true,
        minRows: 1,
      };
    case "uniqueSlugFindUnique":
      return {
        expectedIndexNames: ["task_slug_key"],
        requireIndexCond: true,
        minRows: 1,
      };
    case "fkProjectFilter":
      return {
        expectedIndexNames: [
          "perf_task_project_idx",
          "perf_task_project_rank_idx",
        ],
        requireIndexCond: true,
        minRows: 1,
      };
    case "compoundRangeFilter":
      return {
        expectedIndexNames: ["perf_task_tenant_status_score_idx"],
        requireIndexCond: true,
        minRows: 1,
      };
    case "cursorPagination":
      return {
        expectedIndexNames: ["perf_task_cursor_idx"],
        requireIndexCond: false,
        minRows: 1,
      };
    case "descendingIndexedTopN":
      return {
        expectedIndexNames: ["perf_task_cursor_idx"],
        requireIndexCond: false,
        forbidSortNode: true,
        minRows: 20,
      };
    case "softDeleteIndexedFilter":
      return {
        expectedIndexNames: ["perf_task_tenant_deleted_idx"],
        requireIndexCond: true,
        minRows: 1,
      };
    case "permissionsIndexedRule":
      return {
        expectedIndexNames: ["perf_task_tenant_owner_idx"],
        requireIndexCond: true,
        minRows: 1,
      };
    case "orderingIndexedSort":
      return {
        expectedIndexNames: ["perf_task_project_rank_idx"],
        requireIndexCond: true,
        minRows: 1,
      };
    case "nestedIncludeIndexedJoin":
      return {
        expectedIndexNames: [
          "perf_task_project_idx",
          "perf_task_project_rank_idx",
        ],
        requireIndexCond: true,
        minRows: 1,
      };
    case "composedExtensionsIndexedFilter":
      return {
        expectedIndexNames: [
          "perf_task_project_idx",
          "perf_task_project_rank_idx",
          "perf_task_tenant_owner_idx",
          "perf_task_tenant_deleted_idx",
        ],
        requireIndexCond: true,
        minRows: 1,
      };
    default: {
      const _exhaustive: never = h.kind;
      throw new Error(`Unexpected plan query kind: ${String(_exhaustive)}`);
    }
  }
}

async function executeExplainWorkload(
  driver: PGliteDriver | SQLite3Driver,
  h: PlanQueryHistory
): Promise<{
  readonly captured: readonly Sql[];
  readonly returnedRows: number;
}> {
  const sample = explainTasks[h.seedIndex]!;
  const captured: Sql[] = [];
  const captureExt = extension(
    "perf-capture-sql",
    unit(
      (u, next) => {
        const stmt = statement(u);
        captured.push(stmt);
        return next(stmt);
      },
      undefined,
      { rewrites: true }
    )
  );
  const baseClient = createClient({
    schema: perfSchema,
    driver,
  });

  let returnedRows = 0;

  switch (h.kind) {
    case "pkFindUnique": {
      const c = baseClient.$extends(captureExt);
      const row = await c.task.findUnique({
        where: { id: sample.id },
        select: { id: true, slug: true },
      });
      returnedRows = row ? 1 : 0;
      break;
    }
    case "uniqueSlugFindUnique": {
      const c = baseClient.$extends(captureExt);
      const row = await c.task.findUnique({
        where: { slug: sample.slug },
        select: { id: true, slug: true },
      });
      returnedRows = row ? 1 : 0;
      break;
    }
    case "fkProjectFilter": {
      const c = baseClient.$extends(captureExt);
      const rows = await c.task.findMany({
        where: { projectId: sample.projectId },
        select: { id: true },
      });
      returnedRows = rows.length;
      break;
    }
    case "compoundRangeFilter": {
      const c = baseClient.$extends(captureExt);
      const rows = await c.task.findMany({
        where: {
          tenantId: sample.tenantId,
          status: sample.status,
          score: { gte: 0, lte: 99 },
        },
        orderBy: [{ score: "asc" }],
        take: 10,
        select: { id: true, score: true },
      });
      returnedRows = rows.length;
      break;
    }
    case "cursorPagination": {
      const c = baseClient.$extends(captureExt);
      const rows = await c.task.findMany({
        cursor: { id: sample.id },
        skip: 1,
        take: 10,
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        select: { id: true, createdAt: true },
      });
      returnedRows = rows.length;
      break;
    }
    case "descendingIndexedTopN": {
      // Leave the PK tie-breaker IMPLICIT: with tie-break following the last
      // requested direction (`createdAt DESC, id DESC`), the planner walks
      // `(createdAt, id)` backward with zero Sort / Temp B-Tree node.
      const c = baseClient.$extends(captureExt);
      const rows = await c.task.findMany({
        orderBy: { createdAt: "desc" },
        take: 20,
        select: { id: true, createdAt: true },
      });
      returnedRows = rows.length;
      break;
    }
    case "softDeleteIndexedFilter": {
      const c = baseClient.$extends(perfSoftDelete).$extends(captureExt);
      const rows = await c.task.findMany({
        where: { tenantId: sample.tenantId },
        select: { id: true },
      });
      returnedRows = rows.length;
      break;
    }
    case "permissionsIndexedRule": {
      const c = baseClient
        .$extends(perfPermissions)
        .$extends(captureExt)
        .$as({ tenantId: sample.tenantId, userId: sample.ownerId });
      const rows = await c.task.findMany({
        select: { id: true },
      });
      returnedRows = rows.length;
      break;
    }
    case "orderingIndexedSort": {
      const c = baseClient.$extends(perfOrdering).$extends(captureExt);
      const rows = await c.task.findMany({
        where: { projectId: sample.projectId },
        take: 10,
        select: { id: true, rank: true },
      });
      returnedRows = rows.length;
      break;
    }
    case "nestedIncludeIndexedJoin": {
      const c = baseClient.$extends(captureExt);
      const row = await c.project.findUnique({
        where: { id: sample.projectId },
        select: {
          id: true,
          tasks: {
            orderBy: { rank: "asc" },
            take: 5,
            select: { id: true },
          },
        },
      });
      returnedRows = row?.tasks.length ?? 0;
      break;
    }
    case "composedExtensionsIndexedFilter": {
      const c = baseClient
        .$extends(perfSoftDelete)
        .$extends(perfPermissions)
        .$extends(perfOrdering)
        .$extends(captureExt)
        .$as({ tenantId: sample.tenantId, userId: sample.ownerId });
      const rows = await c.task.findMany({
        where: { projectId: sample.projectId },
        take: 10,
        select: { id: true, rank: true },
      });
      returnedRows = rows.length;
      break;
    }
    default: {
      const _exhaustive: never = h.kind;
      throw new Error(`Unexpected plan query kind: ${String(_exhaustive)}`);
    }
  }

  return { captured, returnedRows };
}

async function runPlanEligibilityCheck(
  h: PlanQueryHistory
): Promise<PlanObservation> {
  const { captured, returnedRows } = await executeExplainWorkload(
    explainPgDriver,
    h
  );
  const basePg = createClient({
    schema: perfSchema,
    driver: explainPgDriver,
  });

  if (captured.length !== 1) {
    return {
      statementCount: captured.length,
      returnedRows,
      taskSeqScans: 0,
      taskHasSortNode: false,
      taskIndexNames: [],
      taskHasIndexCond: false,
    };
  }

  const capturedStmt = captured[0]!;
  const planRows = await basePg.$transaction(async (tx) => {
    await tx.$executeRaw(sql`SET LOCAL enable_seqscan = off`);
    return tx.$queryRaw<Record<string, unknown>>(
      sql`EXPLAIN (FORMAT JSON) ${capturedStmt}`
    );
  });

  const nodes: PlanNodeSummary[] = [];
  collectPlanNodes(planRows, nodes);
  if (nodes.length === 0) {
    throw new Error(`Missing PostgreSQL query plan for ${h.kind}`);
  }

  const taskSeqScans = nodes.filter(
    (n) => n.nodeType === "Seq Scan" && n.relationName === "task"
  ).length;
  const taskHasSortNode = nodes.some(
    (n) => n.nodeType === "Sort" || n.nodeType === "Incremental Sort"
  );
  const taskIndexNodes = nodes.filter(
    (n) =>
      INDEX_SCAN_NODE_TYPES.has(n.nodeType) &&
      n.indexName !== null &&
      (n.relationName === "task" || n.relationName === null)
  );
  const taskIndexNames = [...new Set(taskIndexNodes.map((n) => n.indexName!))];
  const taskHasIndexCond = taskIndexNodes.some((n) => n.hasIndexCond);

  return {
    statementCount: captured.length,
    returnedRows,
    taskSeqScans,
    taskHasSortNode,
    taskIndexNames,
    taskHasIndexCond,
  };
}

oracleProperty<PlanQueryHistory, PlanExpected>({
  id: "viborm.perf.pg-index-eligibility",
  law: {
    statement:
      "PostgreSQL EXPLAIN (FORMAT JSON) chooses an eligible index scan (with zero Seq Scan on the target table) for PK, unique, FK, compound range, cursor pagination, softDelete, permissions, and ordering queries under SET LOCAL enable_seqscan = off.",
    authority:
      "src/adapters/AGENTS.md — sargable PostgreSQL predicates; src/query-engine/AGENTS.md — cursor pagination & extension lowering",
    limits:
      "Verified on live PGlite with 400 analyzed rows and enable_seqscan = off to prove sargability deterministically without table-size cost flakiness.",
  },
  owns: [
    "src/adapters/databases/postgres/postgres-adapter.ts",
    "src/query-engine/raptor3/shared/sql-queries.ts",
    "src/soft-delete/index.ts",
    "src/permissions/compile.ts",
    "src/ordering/index.ts",
  ],
  histories: {
    arbitrary: planHistoryArb,
    runs: 60,
    fixedSeeds: [20_261_215],
    constructed: PLAN_QUERY_KINDS.map((kind, idx) => ({
      name: `plan-${kind}`,
      enters: [kind],
      build: () => ({
        kind,
        seedIndex: idx * 13 + 5,
      }),
    })),
    states: [
      "pkFindUnique",
      "uniqueSlugFindUnique",
      "fkProjectFilter",
      "compoundRangeFilter",
      "cursorPagination",
      "descendingIndexedTopN",
      "softDeleteIndexedFilter",
      "permissionsIndexedRule",
      "orderingIndexedSort",
      "nestedIncludeIndexedJoin",
      "composedExtensionsIndexedFilter",
    ],
  },
  label: (h) => `${h.kind}[${h.seedIndex}]`,
  model: expectedPlanFor,
  driver: async (h, observe) => {
    try {
      const obs = await runPlanEligibilityCheck(h);
      observe("plan", obs);
    } catch (error) {
      observe("plan", observeProductionError(error));
    }
  },
  check: (h, trace, expected) => {
    const raw = trace[0]?.value;
    if (isObservedProductionError(raw)) {
      return violation(
        "plan",
        `${h.kind}: unexpected production error: ${formatObservedProductionError(raw)}`,
        "sargable index eligibility (zero Seq Scan on target table)"
      );
    }
    const obs = raw as PlanObservation | undefined;
    if (!obs)
      return violation(
        "plan",
        "missing plan observation",
        "sargable index eligibility (zero Seq Scan on target table)"
      );
    if (obs.statementCount !== 1) {
      return violation(
        "plan",
        `${h.kind}: expected 1 SQL statement, emitted ${obs.statementCount}`,
        "single-statement query emission"
      );
    }
    if (obs.returnedRows < expected.minRows) {
      return violation(
        "plan",
        `${h.kind}: expected >= ${expected.minRows} returned rows, got ${obs.returnedRows}`,
        "non-vacuous indexed result set"
      );
    }
    if (obs.taskSeqScans > 0) {
      return violation(
        "plan",
        `${h.kind}: PostgreSQL fell back to Seq Scan on "task" (indexes used: ${JSON.stringify(obs.taskIndexNames)})`,
        "sargable index eligibility (zero Seq Scan on target table)"
      );
    }
    const matchedExpectedIndex = obs.taskIndexNames.some((name) =>
      expected.expectedIndexNames.some(
        (expectedName) => name === expectedName || name.includes(expectedName)
      )
    );
    if (!matchedExpectedIndex) {
      return violation(
        "plan",
        `${h.kind}: expected one of ${JSON.stringify(expected.expectedIndexNames)}, got ${JSON.stringify(obs.taskIndexNames)}`,
        h.kind === "softDeleteIndexedFilter"
          ? "composite softDelete index eligibility"
          : "expected index selection"
      );
    }
    if (expected.requireIndexCond && !obs.taskHasIndexCond) {
      return violation(
        "plan",
        `${h.kind}: index scan on ${JSON.stringify(obs.taskIndexNames)} lacked an Index Cond (non-sargable predicate)`,
        "sargable index condition (Index Cond present)"
      );
    }
    if (expected.forbidSortNode && obs.taskHasSortNode) {
      return violation(
        "plan",
        `${h.kind}: PostgreSQL inserted a Sort / Incremental Sort node despite matching index ${JSON.stringify(obs.taskIndexNames)}`,
        "index-ordered descending top-N (zero Sort node)"
      );
    }
    return pass;
  },
  reached: (h, trace) =>
    trace.some((o) => isObservedProductionError(o.value)) ? [] : [h.kind],
  calibrations: [
    {
      name: "rejects Seq Scan fallback on indexed predicate",
      law: "sargable index eligibility (zero Seq Scan on target table)",
      history: { constructed: "plan-compoundRangeFilter" },
      corrupt: (trace) =>
        trace.map((o) => ({
          ...o,
          value: {
            ...(o.value as PlanObservation),
            taskSeqScans: 1,
            taskIndexNames: [],
          },
        })),
    },
    {
      name: "rejects wrong index scan on softDelete query",
      law: "composite softDelete index eligibility",
      history: { constructed: "plan-softDeleteIndexedFilter" },
      corrupt: (trace) =>
        trace.map((o) => ({
          ...o,
          value: {
            ...(o.value as PlanObservation),
            taskIndexNames: ["unrelated_idx"],
          },
        })),
    },
    {
      name: "rejects full index scan lacking Index Cond",
      law: "sargable index condition (Index Cond present)",
      history: { constructed: "plan-permissionsIndexedRule" },
      corrupt: (trace) =>
        trace.map((o) => ({
          ...o,
          value: {
            ...(o.value as PlanObservation),
            taskHasIndexCond: false,
          },
        })),
    },
    {
      name: "rejects Sort node on descending indexed top-N",
      law: "index-ordered descending top-N (zero Sort node)",
      history: { constructed: "plan-descendingIndexedTopN" },
      corrupt: (trace) =>
        trace.map((o) => ({
          ...o,
          value: {
            ...(o.value as PlanObservation),
            taskHasSortNode: true,
          },
        })),
    },
  ],
});

// =============================================================================
// Property 3: SQLite EXPLAIN QUERY PLAN Index-Eligibility Oracle
// =============================================================================

// SQLite EXPLAIN QUERY PLAN emits the table alias (e.g. `q0`, `task`), not always the raw table name.
const SQLITE_DERIVED_ALIAS_RE =
  /\b(?:CO-ROUTINE|MATERIALIZE)\s+([A-Za-z0-9_"]+)/i;
const SQLITE_SCAN_ALIAS_RE =
  /\bSCAN\s+(?:TABLE\s+)?(?!(?:SUBQUERY|CO-ROUTINE|CONSTANT|MATERIALIZE)\b)([A-Za-z0-9_"]+)/i;
const SQLITE_USING_INDEX_RE =
  /\bUSING\s+(?:COVERING\s+)?INDEX\s+([A-Za-z0-9_]+)/i;
const SQLITE_USING_PK_RE = /\bUSING\s+(?:INTEGER\s+)?PRIMARY\s+KEY\b/i;
const SQLITE_SEARCH_TABLE_RE =
  /\bSEARCH\s+(?:TABLE\s+)?(?!(?:SUBQUERY|CO-ROUTINE|CONSTANT|MATERIALIZE)\b)[A-Za-z0-9_"]+/i;
const SQLITE_TEMP_BTREE_ORDER_RE = /USE TEMP B-TREE FOR .*ORDER BY/i;

interface SqlitePlanObservation {
  readonly statementCount: number;
  readonly returnedRows: number;
  readonly taskFullScans: number;
  readonly hasTempBTreeSort: boolean;
  readonly taskIndexNames: readonly string[];
  readonly details: readonly string[];
}

interface SqlitePlanExpected {
  readonly expectedIndexPatterns: readonly string[];
  readonly forbidTempBTree?: boolean;
  readonly minRows: number;
}

function expectedSqlitePlanFor(h: PlanQueryHistory): SqlitePlanExpected {
  switch (h.kind) {
    case "pkFindUnique":
      return {
        expectedIndexPatterns: ["sqlite_autoindex_task_", "PRIMARY_KEY"],
        minRows: 1,
      };
    case "uniqueSlugFindUnique":
      return {
        expectedIndexPatterns: ["sqlite_autoindex_task_", "slug"],
        minRows: 1,
      };
    case "fkProjectFilter":
      return {
        expectedIndexPatterns: [
          "perf_task_project_idx",
          "perf_task_project_rank_idx",
        ],
        minRows: 1,
      };
    case "compoundRangeFilter":
      return {
        expectedIndexPatterns: ["perf_task_tenant_status_score_idx"],
        minRows: 1,
      };
    case "cursorPagination":
      return {
        expectedIndexPatterns: ["perf_task_cursor_idx"],
        minRows: 1,
      };
    case "descendingIndexedTopN":
      return {
        expectedIndexPatterns: ["perf_task_cursor_idx"],
        forbidTempBTree: true,
        minRows: 20,
      };
    case "softDeleteIndexedFilter":
      return {
        expectedIndexPatterns: ["perf_task_tenant_deleted_idx"],
        minRows: 1,
      };
    case "permissionsIndexedRule":
      return {
        expectedIndexPatterns: ["perf_task_tenant_owner_idx"],
        minRows: 1,
      };
    case "orderingIndexedSort":
      return {
        expectedIndexPatterns: ["perf_task_project_rank_idx"],
        minRows: 1,
      };
    case "nestedIncludeIndexedJoin":
      return {
        expectedIndexPatterns: [
          "perf_task_project_idx",
          "perf_task_project_rank_idx",
        ],
        minRows: 1,
      };
    case "composedExtensionsIndexedFilter":
      return {
        expectedIndexPatterns: [
          "perf_task_project_idx",
          "perf_task_project_rank_idx",
          "perf_task_tenant_owner_idx",
          "perf_task_tenant_deleted_idx",
        ],
        minRows: 1,
      };
    default: {
      const _exhaustive: never = h.kind;
      throw new Error(`Unexpected SQLite plan kind: ${String(_exhaustive)}`);
    }
  }
}

async function runSqlitePlanEligibilityCheck(
  h: PlanQueryHistory
): Promise<SqlitePlanObservation> {
  const { captured, returnedRows } = await executeExplainWorkload(
    explainSqliteDriver,
    h
  );
  if (captured.length !== 1) {
    return {
      statementCount: captured.length,
      returnedRows,
      taskFullScans: 0,
      hasTempBTreeSort: false,
      taskIndexNames: [],
      details: [],
    };
  }

  const baseSq = createClient({
    schema: perfSchema,
    driver: explainSqliteDriver,
  });
  const capturedStmt = captured[0]!;
  const rows = await baseSq.$queryRaw<{ detail?: string }>(
    sql`EXPLAIN QUERY PLAN ${capturedStmt}`
  );
  const details = rows
    .map((r) => (typeof r.detail === "string" ? r.detail : ""))
    .filter((d) => d.length > 0);
  if (details.length === 0) {
    throw new Error(`Missing SQLite EXPLAIN QUERY PLAN for ${h.kind}`);
  }

  const derivedAliases = new Set<string>();
  for (const detail of details) {
    const derived = SQLITE_DERIVED_ALIAS_RE.exec(detail);
    if (derived?.[1]) derivedAliases.add(derived[1]);
  }

  let taskFullScans = 0;
  const taskIndexNames: string[] = [];

  for (const detail of details) {
    const idxMatch = SQLITE_USING_INDEX_RE.exec(detail);
    const scanMatch = SQLITE_SCAN_ALIAS_RE.exec(detail);
    const isRealTableScan =
      scanMatch?.[1] !== undefined && !derivedAliases.has(scanMatch[1]);
    const isTableSearch = SQLITE_SEARCH_TABLE_RE.test(detail);

    if (isRealTableScan && !idxMatch && !SQLITE_USING_PK_RE.test(detail)) {
      taskFullScans += 1;
    }
    if (isTableSearch || (isRealTableScan && idxMatch)) {
      if (idxMatch?.[1]) {
        taskIndexNames.push(idxMatch[1]);
      } else if (SQLITE_USING_PK_RE.test(detail)) {
        taskIndexNames.push("PRIMARY_KEY");
      }
    }
  }

  const hasTempBTreeSort = details.some((d) =>
    SQLITE_TEMP_BTREE_ORDER_RE.test(d)
  );

  return {
    statementCount: captured.length,
    returnedRows,
    taskFullScans,
    hasTempBTreeSort,
    taskIndexNames: [...new Set(taskIndexNames)],
    details,
  };
}

oracleProperty<PlanQueryHistory, SqlitePlanExpected>({
  id: "viborm.perf.sqlite-index-eligibility",
  law: {
    statement:
      "SQLite EXPLAIN QUERY PLAN selects an indexed lookup or index scan (with zero full SCAN on task) for PK, unique, FK, compound range, cursor pagination, softDelete, permissions, ordering, nested include, and composed extension queries.",
    authority:
      "src/adapters/AGENTS.md — sargable SQLite predicates; src/query-engine/AGENTS.md — cursor pagination & extension lowering",
    limits:
      "Verified on live SQLite3 with 400 analyzed rows via EXPLAIN QUERY PLAN.",
  },
  owns: [
    "src/adapters/databases/sqlite/sqlite-adapter.ts",
    "src/query-engine/raptor3/shared/sql-queries.ts",
    "src/soft-delete/index.ts",
    "src/permissions/compile.ts",
    "src/ordering/index.ts",
  ],
  histories: {
    arbitrary: planHistoryArb,
    runs: 60,
    fixedSeeds: [20_261_218],
    constructed: PLAN_QUERY_KINDS.map((kind, idx) => ({
      name: `sqlite-plan-${kind}`,
      enters: [kind],
      build: () => ({
        kind,
        seedIndex: idx * 13 + 5,
      }),
    })),
    states: [
      "pkFindUnique",
      "uniqueSlugFindUnique",
      "fkProjectFilter",
      "compoundRangeFilter",
      "cursorPagination",
      "descendingIndexedTopN",
      "softDeleteIndexedFilter",
      "permissionsIndexedRule",
      "orderingIndexedSort",
      "nestedIncludeIndexedJoin",
      "composedExtensionsIndexedFilter",
    ],
  },
  label: (h) => `sqlite:${h.kind}[${h.seedIndex}]`,
  model: expectedSqlitePlanFor,
  driver: async (h, observe) => {
    try {
      observe("plan", await runSqlitePlanEligibilityCheck(h));
    } catch (error) {
      observe("plan", observeProductionError(error));
    }
  },
  check: (h, trace, expected) => {
    const raw = trace[0]?.value;
    if (isObservedProductionError(raw)) {
      return violation(
        "plan",
        `sqlite ${h.kind}: unexpected production error: ${formatObservedProductionError(raw)}`,
        "sargable SQLite index eligibility (zero full SCAN on task)"
      );
    }
    const obs = raw as SqlitePlanObservation | undefined;
    if (!obs) {
      return violation(
        "plan",
        "missing SQLite plan observation",
        "sargable SQLite index eligibility (zero full SCAN on task)"
      );
    }
    if (obs.statementCount !== 1) {
      return violation(
        "plan",
        `sqlite ${h.kind}: expected 1 SQL statement, emitted ${obs.statementCount}`,
        "single-statement query emission"
      );
    }
    if (obs.returnedRows < expected.minRows) {
      return violation(
        "plan",
        `sqlite ${h.kind}: expected >= ${expected.minRows} returned rows, got ${obs.returnedRows}`,
        "non-vacuous indexed result set"
      );
    }
    if (obs.taskFullScans > 0) {
      return violation(
        "plan",
        `sqlite ${h.kind}: SQLite fell back to full table SCAN on task (plan: ${JSON.stringify(obs.details)})`,
        "sargable SQLite index eligibility (zero full SCAN on task)"
      );
    }
    const matched = obs.taskIndexNames.some((name) =>
      expected.expectedIndexPatterns.some(
        (pat) => name === pat || name.includes(pat)
      )
    );
    if (!matched) {
      return violation(
        "plan",
        `sqlite ${h.kind}: expected index matching ${JSON.stringify(expected.expectedIndexPatterns)}, got ${JSON.stringify(obs.taskIndexNames)} (plan: ${JSON.stringify(obs.details)})`,
        "expected SQLite index selection"
      );
    }
    if (expected.forbidTempBTree && obs.hasTempBTreeSort) {
      return violation(
        "plan",
        `sqlite ${h.kind}: SQLite inserted USE TEMP B-TREE FOR ORDER BY (plan: ${JSON.stringify(obs.details)})`,
        "index-ordered descending top-N on SQLite (zero temp B-tree)"
      );
    }
    return pass;
  },
  reached: (h, trace) =>
    trace.some((o) => isObservedProductionError(o.value)) ? [] : [h.kind],
  calibrations: [
    {
      name: "rejects full SCAN fallback on SQLite indexed predicate",
      law: "sargable SQLite index eligibility (zero full SCAN on task)",
      history: { constructed: "sqlite-plan-compoundRangeFilter" },
      corrupt: (trace) =>
        trace.map((o) => ({
          ...o,
          value: {
            ...(o.value as SqlitePlanObservation),
            taskFullScans: 1,
            taskIndexNames: [],
          },
        })),
    },
    {
      name: "rejects unrelated SQLite index on softDelete query",
      law: "expected SQLite index selection",
      history: { constructed: "sqlite-plan-softDeleteIndexedFilter" },
      corrupt: (trace) =>
        trace.map((o) => ({
          ...o,
          value: {
            ...(o.value as SqlitePlanObservation),
            taskIndexNames: ["unrelated_idx"],
          },
        })),
    },
    {
      name: "rejects unexpected production error in SQLite plan check",
      law: "sargable SQLite index eligibility (zero full SCAN on task)",
      history: { constructed: "sqlite-plan-pkFindUnique" },
      corrupt: () => [
        {
          checkpoint: "plan",
          value: observeProductionError(new Error("simulated-sqlite-plan-err")),
        },
      ],
    },
    {
      name: "rejects temp B-tree sort on SQLite descending indexed top-N",
      law: "index-ordered descending top-N on SQLite (zero temp B-tree)",
      history: { constructed: "sqlite-plan-descendingIndexedTopN" },
      corrupt: (trace) =>
        trace.map((o) => ({
          ...o,
          value: {
            ...(o.value as SqlitePlanObservation),
            hasTempBTreeSort: true,
          },
        })),
    },
  ],
});
