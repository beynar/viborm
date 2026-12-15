import { randomBytes } from "node:crypto";
import { createClient } from "@client/client";
import { MySQL2Driver } from "@drivers/mysql2";
import { extension, statement, unit } from "@extensions";
import "@migrations/dialects/mysql";
import { pushV1 as push } from "@migrations/push-v1";
import { s } from "@schema";
import { type Sql, sql } from "@sql";
import { ordering, orderingKey } from "@src/ordering";
import { permissions } from "@src/permissions";
import { softDelete } from "@src/soft-delete";
import { oracleProperty, pass, violation } from "@tanstack/oracles";
import {
  MYSQL_DOCKER_URL,
  mysqlAdminExec,
  withMysqlDatabase,
} from "@tests/fixtures/docker-oracles";
import {
  formatObservedProductionError,
  isObservedProductionError,
  observeProductionError,
} from "@tests/fixtures/oracle-error-observation";
import v from "@validation/primitives/v";
import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * Docker Oracle Suite — MySQL 8.4 `EXPLAIN FORMAT=JSON` Index Eligibility.
 *
 * Excluded from credential-free PR CI (`tests/oracles-docker/`); runs in the
 * `oracles-docker` Vitest project and `nightly-docker-oracles`.
 *
 * Captures the exact `Sql` + bound parameters emitted by VibORM clients (plain,
 * `softDelete`, `permissions`, `ordering`, and composed) against a 400-row
 * analyzed MySQL 8.4 InnoDB schema and verifies via `EXPLAIN FORMAT=JSON` that
 * every indexed query family chooses an indexed access path (`const`, `eq_ref`,
 * `ref`, `ref_or_null`, `range`, `index`, `index_merge`) matching an expected
 * index, with zero `"ALL"` full table scans on real tables.
 */

const HAS_MYSQL = Boolean(MYSQL_DOCKER_URL);
const describeMysql = HAS_MYSQL ? describe : describe.skip;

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
  })
  .index(["projectId"], { name: "perf_task_project_idx" })
  .index(["tenantId", "status", "score"], {
    name: "perf_task_tenant_status_score_idx",
  })
  .index(["createdAt", "id"], { name: "perf_task_cursor_idx" })
  .index(["tenantId", "deletedAt"], { name: "perf_task_tenant_deleted_idx" })
  .index(["tenantId", "ownerId"], { name: "perf_task_tenant_owner_idx" })
  .index(["projectId", "rank", "id"], { name: "perf_task_project_rank_idx" });

const mysqlPerfSchema = {
  org: orgModel,
  project: projectModel,
  task: taskModel,
};

const perfActorSchema = v.object({
  tenantId: v.string(),
  userId: v.string(),
});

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
  },
});

const perfSoftDelete = softDelete({
  models: { task: { deletedAt: "deletedAt" } },
});

const perfOrdering = ordering({
  task: { key: "rank", within: ["projectId"] },
});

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

function orderingKeyFor(n: number): string {
  const digits = String(n);
  return `${digits.length}${digits}`;
}

interface SeededTask {
  readonly id: string;
  readonly projectId: string;
  readonly tenantId: string;
  readonly ownerId: string;
  readonly slug: string;
  readonly status: string;
}

type MysqlPlanQueryKind =
  | "pkFindUnique"
  | "uniqueSlugFindUnique"
  | "fkProjectFilter"
  | "compoundRangeFilter"
  | "cursorPagination"
  | "cursorPaginationDesc"
  | "descendingIndexedTopN"
  | "softDeleteIndexedFilter"
  | "permissionsIndexedRule"
  | "orderingIndexedSort"
  | "nestedIncludeIndexedJoin"
  | "composedExtensionsIndexedFilter";

const MYSQL_PLAN_QUERY_KINDS: readonly MysqlPlanQueryKind[] = [
  "pkFindUnique",
  "uniqueSlugFindUnique",
  "fkProjectFilter",
  "compoundRangeFilter",
  "cursorPagination",
  "cursorPaginationDesc",
  "descendingIndexedTopN",
  "softDeleteIndexedFilter",
  "permissionsIndexedRule",
  "orderingIndexedSort",
  "nestedIncludeIndexedJoin",
  "composedExtensionsIndexedFilter",
];

interface MysqlPlanHistory {
  readonly kind: MysqlPlanQueryKind;
  readonly seedIndex: number;
}

const mysqlPlanHistoryArb: fc.Arbitrary<MysqlPlanHistory> = fc.record({
  kind: fc.constantFrom(...MYSQL_PLAN_QUERY_KINDS),
  seedIndex: fc.integer({ min: 20, max: EXPLAIN_ROW_COUNT - 20 }),
});

interface MysqlTableAccessNode {
  readonly tableName: string;
  readonly accessType: string;
  readonly key: string | null;
}

interface MysqlPlanObservation {
  readonly statementCount: number;
  readonly returnedRows: number;
  readonly fullTableScans: number;
  readonly hasFilesort: boolean;
  readonly outerTaskAccessType: string | null;
  readonly usedKeys: readonly string[];
  readonly accessNodes: readonly MysqlTableAccessNode[];
}

interface MysqlPlanExpected {
  readonly expectedKeyPatterns: readonly string[];
  readonly requireRangeOnOuterTask?: boolean;
  readonly forbidFilesort?: boolean;
  readonly minRows: number;
}

const INDEXED_MYSQL_ACCESS_TYPES = new Set([
  "const",
  "eq_ref",
  "ref",
  "ref_or_null",
  "range",
  "index",
  "index_merge",
]);

function detectMysqlFilesort(node: unknown): boolean {
  if (!node || typeof node !== "object") return false;
  if (Array.isArray(node)) {
    return node.some((item) => detectMysqlFilesort(item));
  }
  const rec = node as Record<string, unknown>;
  if (rec.using_filesort === true) return true;
  return Object.values(rec).some(
    (value) => value && typeof value === "object" && detectMysqlFilesort(value)
  );
}

function collectMysqlTableNodes(
  node: unknown,
  out: MysqlTableAccessNode[]
): void {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) collectMysqlTableNodes(item, out);
    return;
  }
  const rec = node as Record<string, unknown>;
  // Skip derived-table materialization wrappers (`materialized_from_subquery` or
  // `<derivedN>`); we still recurse into `materialized_from_subquery` below so
  // every underlying InnoDB base table (`project`, `task`) is verified.
  if (
    typeof rec.table_name === "string" &&
    typeof rec.access_type === "string" &&
    !rec.table_name.startsWith("<") &&
    !("materialized_from_subquery" in rec)
  ) {
    out.push({
      tableName: rec.table_name,
      accessType: rec.access_type,
      key: typeof rec.key === "string" ? rec.key : null,
    });
  }
  for (const value of Object.values(rec)) {
    if (value && typeof value === "object") {
      collectMysqlTableNodes(value, out);
    }
  }
}

function expectedMysqlPlanFor(h: MysqlPlanHistory): MysqlPlanExpected {
  switch (h.kind) {
    case "pkFindUnique":
      return { expectedKeyPatterns: ["PRIMARY"], minRows: 1 };
    case "uniqueSlugFindUnique":
      return { expectedKeyPatterns: ["slug"], minRows: 1 };
    case "fkProjectFilter":
      return {
        expectedKeyPatterns: [
          "perf_task_project_idx",
          "perf_task_project_rank_idx",
        ],
        minRows: 1,
      };
    case "compoundRangeFilter":
      return {
        expectedKeyPatterns: ["perf_task_tenant_status_score_idx"],
        minRows: 1,
      };
    case "cursorPagination":
    case "cursorPaginationDesc":
      return {
        expectedKeyPatterns: ["perf_task_cursor_idx"],
        requireRangeOnOuterTask: true,
        minRows: 1,
      };
    case "descendingIndexedTopN":
      return {
        expectedKeyPatterns: ["perf_task_cursor_idx"],
        forbidFilesort: true,
        minRows: 20,
      };
    case "softDeleteIndexedFilter":
      return {
        expectedKeyPatterns: ["perf_task_tenant_deleted_idx"],
        minRows: 1,
      };
    case "permissionsIndexedRule":
      return {
        expectedKeyPatterns: ["perf_task_tenant_owner_idx"],
        minRows: 1,
      };
    case "orderingIndexedSort":
      return {
        expectedKeyPatterns: ["perf_task_project_rank_idx"],
        minRows: 1,
      };
    case "nestedIncludeIndexedJoin":
      return {
        expectedKeyPatterns: [
          "perf_task_project_idx",
          "perf_task_project_rank_idx",
        ],
        minRows: 1,
      };
    case "composedExtensionsIndexedFilter":
      return {
        expectedKeyPatterns: [
          "perf_task_project_idx",
          "perf_task_project_rank_idx",
          "perf_task_tenant_owner_idx",
          "perf_task_tenant_deleted_idx",
        ],
        minRows: 1,
      };
    default: {
      const _exhaustive: never = h.kind;
      throw new Error(`Unexpected MySQL plan kind: ${String(_exhaustive)}`);
    }
  }
}

describeMysql("Docker Oracles — MySQL 8.4 EXPLAIN FORMAT=JSON Plans", () => {
  let mysqlDbName = "";
  let mysqlDriver: MySQL2Driver;
  const seededTasks: SeededTask[] = [];

  beforeAll(async () => {
    mysqlDbName = `viborm_od_myplan_${randomBytes(4).toString("hex")}`;
    await mysqlAdminExec(
      MYSQL_DOCKER_URL,
      `CREATE DATABASE \`${mysqlDbName}\``
    );
    const databaseUrl = withMysqlDatabase(MYSQL_DOCKER_URL, mysqlDbName);
    mysqlDriver = new MySQL2Driver({
      databaseUrl,
      migrationNamespaceAttestation: "non-redirecting",
    });

    const client = createClient({
      schema: mysqlPerfSchema,
      driver: mysqlDriver,
    });
    await push(client);

    await client.org.createMany({
      data: EXPLAIN_TENANTS.map((tenantId, idx) => ({
        id: `exp-org-${idx}`,
        tenantId,
        name: `Org ${idx}`,
      })),
    });
    await client.project.createMany({
      data: EXPLAIN_PROJECTS.map((id, idx) => ({
        id,
        orgId: `exp-org-${idx % EXPLAIN_TENANTS.length}`,
        tenantId: EXPLAIN_TENANTS[idx % EXPLAIN_TENANTS.length]!,
        name: `Project ${idx}`,
      })),
    });

    const rows = Array.from({ length: EXPLAIN_ROW_COUNT }, (_, i) => {
      const projectIdx = i % EXPLAIN_PROJECTS.length;
      const tenantIdx = projectIdx % EXPLAIN_TENANTS.length;
      const ownerIdx =
        Math.floor(i / EXPLAIN_PROJECTS.length) % EXPLAIN_OWNERS.length;
      const statusIdx = i % EXPLAIN_STATUSES.length;
      const row = {
        id: `exp-task-${String(i).padStart(4, "0")}`,
        projectId: EXPLAIN_PROJECTS[projectIdx]!,
        tenantId: EXPLAIN_TENANTS[tenantIdx]!,
        ownerId: EXPLAIN_OWNERS[ownerIdx]!,
        slug: `slug-${String(i).padStart(4, "0")}`,
        code: i + 1,
        status: EXPLAIN_STATUSES[statusIdx]!,
        score: (i * 17) % 100,
        rank: orderingKeyFor(i),
        createdAt: new Date(EXPLAIN_BASE_TIME + i * 60_000),
        deletedAt:
          i % 5 === 0 ? new Date(EXPLAIN_BASE_TIME + 999_999_000) : null,
      };
      seededTasks.push({
        id: row.id,
        projectId: row.projectId,
        tenantId: row.tenantId,
        ownerId: row.ownerId,
        slug: row.slug,
        status: row.status,
      });
      return row;
    });

    await client.task.createMany({ data: rows });
    await mysqlDriver._executeRaw("ANALYZE TABLE `task`");
    await mysqlDriver._executeRaw("ANALYZE TABLE `project`");
  }, 60_000);

  afterAll(async () => {
    try {
      await mysqlDriver?.disconnect();
    } finally {
      if (mysqlDbName) {
        await mysqlAdminExec(
          MYSQL_DOCKER_URL,
          `DROP DATABASE IF EXISTS \`${mysqlDbName}\``
        );
      }
    }
  });

  async function runMysqlPlanCheck(
    h: MysqlPlanHistory,
    implicitDescCursor = false
  ): Promise<MysqlPlanObservation> {
    const sample = seededTasks[h.seedIndex]!;
    const captured: Sql[] = [];
    const captureExt = extension(
      "perf-capture-mysql",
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
      schema: mysqlPerfSchema,
      driver: mysqlDriver,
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
      case "cursorPaginationDesc": {
        const c = baseClient.$extends(captureExt);
        const rows = await c.task.findMany({
          cursor: { id: sample.id },
          skip: 1,
          take: 10,
          orderBy: implicitDescCursor
            ? { createdAt: "desc" }
            : [{ createdAt: "desc" }, { id: "desc" }],
          select: { id: true, createdAt: true },
        });
        returnedRows = rows.length;
        break;
      }
      case "descendingIndexedTopN": {
        // Leave PK tie-breaker IMPLICIT: completes as `createdAt DESC, id DESC`,
        // matching `(createdAt, id)` backward with zero filesort.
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
        throw new Error(`Unexpected MySQL plan kind: ${String(_exhaustive)}`);
      }
    }

    if (captured.length !== 1) {
      return {
        statementCount: captured.length,
        returnedRows,
        fullTableScans: 0,
        hasFilesort: false,
        outerTaskAccessType: null,
        usedKeys: [],
        accessNodes: [],
      };
    }

    const planRows = await baseClient.$queryRaw<Record<string, unknown>>(
      sql`EXPLAIN FORMAT=JSON ${captured[0]!}`
    );
    const rawExplain = planRows[0]?.EXPLAIN;
    const parsedPlan =
      typeof rawExplain === "string" ? JSON.parse(rawExplain) : rawExplain;
    const accessNodes: MysqlTableAccessNode[] = [];
    collectMysqlTableNodes(parsedPlan, accessNodes);
    if (accessNodes.length === 0) {
      throw new Error(`Missing MySQL EXPLAIN FORMAT=JSON plan for ${h.kind}`);
    }

    const fullTableScans = accessNodes.filter(
      (n) => n.accessType === "ALL"
    ).length;
    const hasFilesort = detectMysqlFilesort(parsedPlan);
    const outerTaskNode = accessNodes.find((n) => n.tableName === "q0");
    const outerTaskAccessType = outerTaskNode?.accessType ?? null;
    const usedKeys = [
      ...new Set(
        accessNodes
          .filter(
            (n) =>
              INDEXED_MYSQL_ACCESS_TYPES.has(n.accessType) && n.key !== null
          )
          .map((n) => n.key!)
      ),
    ];

    return {
      statementCount: captured.length,
      returnedRows,
      fullTableScans,
      hasFilesort,
      outerTaskAccessType,
      usedKeys,
      accessNodes,
    };
  }

  oracleProperty<MysqlPlanHistory, MysqlPlanExpected>({
    id: "viborm.docker.mysql-index-eligibility",
    law: {
      statement:
        "MySQL 8.4 EXPLAIN FORMAT=JSON selects an indexed access path (access_type in const/eq_ref/ref/ref_or_null/range/index/index_merge, never ALL) with an expected index key across PK, unique, FK, compound range, cursor pagination, softDelete, permissions, ordering, nested include, and composed extension queries.",
      authority:
        "src/adapters/AGENTS.md — sargable MySQL predicates; src/query-engine/AGENTS.md — cursor pagination & extension lowering",
      limits:
        "Requires live MySQL 8.4 via MYSQL_TEST_CONNECTION_STRING. Verified on 400 analyzed InnoDB rows.",
    },
    owns: [
      "src/adapters/databases/mysql/mysql-adapter.ts",
      "src/query-engine/raptor3/shared/sql-queries.ts",
      "src/soft-delete/index.ts",
      "src/permissions/compile.ts",
      "src/ordering/index.ts",
    ],
    histories: {
      arbitrary: mysqlPlanHistoryArb,
      runs: 40,
      fixedSeeds: [20_261_219],
      constructed: MYSQL_PLAN_QUERY_KINDS.map((kind, idx) => ({
        name: `mysql-plan-${kind}`,
        enters: [kind],
        build: () => ({
          kind,
          seedIndex: kind === "cursorPaginationDesc" ? 200 : idx * 13 + 25,
        }),
      })),
      states: [
        "pkFindUnique",
        "uniqueSlugFindUnique",
        "fkProjectFilter",
        "compoundRangeFilter",
        "cursorPagination",
        "cursorPaginationDesc",
        "descendingIndexedTopN",
        "softDeleteIndexedFilter",
        "permissionsIndexedRule",
        "orderingIndexedSort",
        "nestedIncludeIndexedJoin",
        "composedExtensionsIndexedFilter",
      ],
    },
    label: (h) => `mysql:${h.kind}[${h.seedIndex}]`,
    model: expectedMysqlPlanFor,
    driver: async (h, observe) => {
      try {
        observe("plan", await runMysqlPlanCheck(h));
      } catch (error) {
        observe("plan", observeProductionError(error));
      }
    },
    check: (h, trace, expected) => {
      const raw = trace[0]?.value;
      if (isObservedProductionError(raw)) {
        return violation(
          "plan",
          `mysql ${h.kind}: unexpected production error: ${formatObservedProductionError(raw)}`,
          "sargable MySQL index eligibility (never ALL full table scan)"
        );
      }
      const obs = raw as MysqlPlanObservation | undefined;
      if (!obs) {
        return violation(
          "plan",
          "missing MySQL plan observation",
          "sargable MySQL index eligibility (never ALL full table scan)"
        );
      }
      if (obs.statementCount !== 1) {
        return violation(
          "plan",
          `mysql ${h.kind}: expected 1 SQL statement, emitted ${obs.statementCount}`,
          "single-statement query emission"
        );
      }
      if (obs.returnedRows < expected.minRows) {
        return violation(
          "plan",
          `mysql ${h.kind}: expected >= ${expected.minRows} returned rows, got ${obs.returnedRows}`,
          "non-vacuous indexed result set"
        );
      }
      if (obs.fullTableScans > 0) {
        return violation(
          "plan",
          `mysql ${h.kind}: MySQL fell back to access_type=ALL full table scan (nodes: ${JSON.stringify(obs.accessNodes)})`,
          "sargable MySQL index eligibility (never ALL full table scan)"
        );
      }
      if (
        expected.requireRangeOnOuterTask &&
        obs.outerTaskAccessType !== "range"
      ) {
        return violation(
          "plan",
          `mysql ${h.kind}: expected outer task access_type="range" for cursor seek, got ${JSON.stringify(obs.outerTaskAccessType)} (nodes: ${JSON.stringify(obs.accessNodes)})`,
          "MySQL cursor range seek (never full index scan)"
        );
      }
      if (expected.forbidFilesort && obs.hasFilesort) {
        return violation(
          "plan",
          `mysql ${h.kind}: MySQL inserted using_filesort=true despite matching index ${JSON.stringify(obs.usedKeys)}`,
          "index-ordered descending top-N on MySQL (zero filesort)"
        );
      }
      const matched = obs.usedKeys.some((key) =>
        expected.expectedKeyPatterns.some(
          (pat) => key === pat || key.toLowerCase().includes(pat.toLowerCase())
        )
      );
      if (!matched) {
        return violation(
          "plan",
          `mysql ${h.kind}: expected key matching ${JSON.stringify(expected.expectedKeyPatterns)}, got ${JSON.stringify(obs.usedKeys)} (nodes: ${JSON.stringify(obs.accessNodes)})`,
          "expected MySQL index key selection"
        );
      }
      return pass;
    },
    reached: (h, trace) =>
      trace.some((o) => isObservedProductionError(o.value)) ? [] : [h.kind],
    calibrations: [
      {
        name: "rejects ALL full table scan on MySQL indexed predicate",
        law: "sargable MySQL index eligibility (never ALL full table scan)",
        history: { constructed: "mysql-plan-compoundRangeFilter" },
        corrupt: (trace) =>
          trace.map((o) => ({
            ...o,
            value: {
              ...(o.value as MysqlPlanObservation),
              fullTableScans: 1,
              usedKeys: [],
            },
          })),
      },
      {
        name: "rejects unrelated MySQL key on softDelete query",
        law: "expected MySQL index key selection",
        history: { constructed: "mysql-plan-softDeleteIndexedFilter" },
        corrupt: (trace) =>
          trace.map((o) => ({
            ...o,
            value: {
              ...(o.value as MysqlPlanObservation),
              usedKeys: ["unrelated_idx"],
            },
          })),
      },
      {
        name: "rejects full index scan (access_type=index) on MySQL cursor",
        law: "MySQL cursor range seek (never full index scan)",
        history: { constructed: "mysql-plan-cursorPagination" },
        corrupt: (trace) =>
          trace.map((o) => ({
            ...o,
            value: {
              ...(o.value as MysqlPlanObservation),
              outerTaskAccessType: "index",
            },
          })),
      },
      {
        name: "rejects using_filesort on MySQL descending indexed top-N",
        law: "index-ordered descending top-N on MySQL (zero filesort)",
        history: { constructed: "mysql-plan-descendingIndexedTopN" },
        corrupt: (trace) =>
          trace.map((o) => ({
            ...o,
            value: {
              ...(o.value as MysqlPlanObservation),
              hasFilesort: true,
            },
          })),
      },
      {
        name: "rejects unexpected production error in MySQL plan check",
        law: "sargable MySQL index eligibility (never ALL full table scan)",
        history: { constructed: "mysql-plan-pkFindUnique" },
        corrupt: () => [
          {
            checkpoint: "plan",
            value: observeProductionError(
              new Error("simulated-mysql-plan-err")
            ),
          },
        ],
      },
    ],
  });

  it("uses access_type=range (never index or ALL) on middle and deep ASC/DESC cursors", async () => {
    const cases: readonly {
      readonly label: string;
      readonly kind: "cursorPagination" | "cursorPaginationDesc";
      readonly seedIndex: number;
    }[] = [
      { label: "middle ASC", kind: "cursorPagination", seedIndex: 200 },
      { label: "deep ASC", kind: "cursorPagination", seedIndex: 380 },
      { label: "middle DESC", kind: "cursorPaginationDesc", seedIndex: 200 },
      { label: "deep DESC", kind: "cursorPaginationDesc", seedIndex: 20 },
    ];
    for (const c of cases) {
      const obs = await runMysqlPlanCheck({
        kind: c.kind,
        seedIndex: c.seedIndex,
      });
      expect(obs.statementCount, c.label).toBe(1);
      expect(obs.returnedRows, c.label).toBe(10);
      expect(obs.fullTableScans, c.label).toBe(0);
      expect(obs.outerTaskAccessType, c.label).toBe("range");
      expect(obs.usedKeys, c.label).toContain("perf_task_cursor_idx");
    }
  });

  it("avoids filesort on descending top-N with implicit PK tie-break", async () => {
    const obs = await runMysqlPlanCheck({
      kind: "descendingIndexedTopN",
      seedIndex: 20,
    });
    expect(obs.statementCount).toBe(1);
    expect(obs.returnedRows).toBe(20);
    expect(obs.fullTableScans).toBe(0);
    expect(obs.hasFilesort).toBe(false);
    expect(obs.usedKeys).toContain("perf_task_cursor_idx");
  });

  it("uses access_type=range and zero filesort on descending cursors with implicit PK tie-break", async () => {
    for (const [label, seedIndex] of [
      ["middle implicit DESC", 200],
      ["deep implicit DESC", 20],
    ] as const) {
      const obs = await runMysqlPlanCheck(
        { kind: "cursorPaginationDesc", seedIndex },
        true
      );
      expect(obs.statementCount, label).toBe(1);
      expect(obs.returnedRows, label).toBe(10);
      expect(obs.fullTableScans, label).toBe(0);
      expect(obs.hasFilesort, label).toBe(false);
      expect(obs.outerTaskAccessType, label).toBe("range");
      expect(obs.usedKeys, label).toContain("perf_task_cursor_idx");
    }
  });
});
