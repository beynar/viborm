import { setImmediate } from "node:timers/promises";
import { MemoryCache } from "@cache/drivers/memory";
import { cache } from "@cache/extension";
import { createClient } from "@client/client";
import { defaultOmit } from "@client/default-omit-extension";
import { PGliteDriver } from "@drivers/pglite";
import { SQLite3Driver } from "@drivers/sqlite3";
import {
  ClientInitializationError,
  ForbiddenError,
  ForeignKeyError,
  NotFoundError,
  QueryError,
  UniqueConstraintError,
  ValidationError,
  VibORMErrorCode,
} from "@errors";
import { accepts, args, bound } from "@extensions/args";
import { around, call } from "@extensions/call";
import { defaults, omitted } from "@extensions/defaults";
import { extension } from "@extensions/extension";
import { fields } from "@extensions/fields";
import { methods, modelMethods } from "@extensions/methods-part";
import { reads, target } from "@extensions/on";
import { unit } from "@extensions/unit";
import {
  note,
  notes,
  parameters,
  run as runInTransaction,
  statement,
  statements,
  text,
} from "@extensions/unit-words";
import "@migrations/dialects/postgres";
import "@migrations/dialects/sqlite";
import { pushV1 as push } from "@migrations/push-v1";
import { s } from "@schema";
import { sql } from "@sql";
import { on } from "@src/on";
import { ordering, orderingKey } from "@src/ordering";
import { permissions } from "@src/permissions";
import { softDelete } from "@src/soft-delete";
import { differs, oracleProperty, pass, violation } from "@tanstack/oracles";
import {
  missingCombinations,
  type Witness,
} from "@tests/fixtures/oracle-matrix";
import {
  closeTestPGlite,
  openTestPGlite,
} from "@tests/fixtures/pglite-lifecycle";
import { createBatchOnlySQLite3Driver } from "@tests/providers/local/sqlite3-fixtures";
import { v } from "@validation";
import Database from "better-sqlite3";
import fc from "fast-check";
import { afterAll, expect, test } from "vitest";

/**
 * Oracle Suite — Composed Official Extensions:
 * `permissions` + `softDelete` + `defaultOmit` + `ordering` + `cache` + `on`
 * + multi-actor `findUnique` batching (`Promise.all`), ported from
 * `tests/manual-dst/extensions.ts` into shrinkable `@tanstack/oracles`
 * histories across PGlite and SQLite3.
 *
 * Zero imports from `src/query-engine`.
 *
 * Laws:
 * 1. Cached === uncached per actor & scope (and both match the pure JS model).
 * 2. Reads hide tombstones and default omissions. Hooks receive permitted
 *    scalars and soft-delete updates, strictly on durable commits
 *    (never on rollbacks or refused writes).
 * 3. Concurrent multi-actor batched `findUnique` (`Promise.all`) === sequential
 *    unbatched `findUnique` === pure JS model.
 * 4. Soft-delete tombstones never break `ordering` (`append` on create and
 *    `between` on `move`), keeping all visible ranks strictly ordered.
 */

// =============================================================================
// Schema & Policy (ported from tests/manual-dst/extensions.ts + orderingKey)
// =============================================================================

const organization = s.model({
  deletedAt: s.dateTime().nullable(),
  id: s.string().id(),
  posts: s.toMany(() => post),
});

const post = s.model({
  id: s.string().id(),
  tenantId: s.string(),
  organization: s
    .toOne(() => organization)
    .fields("tenantId")
    .references("id")
    .onDelete("restrict"),
  ownerId: s.string(),
  published: s.boolean(),
  score: s.int(),
  secret: s.string(),
  editorRole: s.string(),
  rank: s.string().schema(orderingKey),
  deletedAt: s.dateTime().nullable(),
});

const member = s.model({
  id: s.string().id(),
  tenantId: s.string(),
  userId: s.string(),
  role: s.string(),
});

const composedSchema = { organization, post, member };

type SettlementCase = "transaction-refusal-before-body" | "missing-text-key";

function expectedSettlement(kind: SettlementCase) {
  return kind === "transaction-refusal-before-body"
    ? {
        outcome: "refused",
        opened: [{ id: "attempt" }],
        entered: false,
        transactionOpen: false,
        rows: [{ id: "control" }],
      }
    : {
        outcome: "settled",
        members: ["control", null, "control"],
        sends: [["control", "missing"], ["missing"]],
      };
}

/**
 * The warm, private SQLite handle has no async I/O. After the control
 * commit, a batch flush (nextTick), the synchronous statements and their
 * promise continuations all drain before the next check phase. Look at
 * what actually finished there, independently of elapsed time. Inspect
 * the handle directly so an open transaction cannot queue our own check.
 */
async function localSettlement(kind: SettlementCase) {
  const client = new Database(":memory:");
  try {
    client.exec(
      "PRAGMA foreign_keys = ON; CREATE TABLE item (id TEXT PRIMARY KEY)"
    );
    const base = createClient({
      schema: { item: s.model({ id: s.string().id() }) },
      driver: new SQLite3Driver({ client }),
      findUniqueBatching: true,
    });
    await base.$transaction(async (tx) => {
      await tx.item.create({ data: { id: "control" } });
    });
    if (kind === "transaction-refusal-before-body") {
      let entered = false;
      let opened: unknown;
      const refusal = new Error("refuse after insert");
      const db = base.$extends(
        extension(
          "refuse-after-insert",
          unit(
            async (u) => {
              opened = await runInTransaction(
                u,
                sql`INSERT INTO item (id) VALUES ('attempt') RETURNING id`
              );
              throw refusal;
            },
            ["transaction"]
          )
        )
      );
      const attempt = db
        .$transaction(async () => {
          entered = true;
        })
        .then(
          () => "committed",
          (error: unknown) => {
            if (error !== refusal) throw error;
            return "refused";
          }
        );
      const outcome = await Promise.race([attempt, setImmediate("pending")]);
      return {
        outcome,
        opened,
        entered,
        transactionOpen: client.inTransaction,
        rows: client.prepare("SELECT id FROM item ORDER BY id").all(),
      };
    }

    const sends: string[][] = [];
    const db = base.$extends(
      extension(
        "read-sends",
        unit(
          (u, next) => {
            const params = parameters(u);
            sends.push(
              ["control", "missing"].filter((id) => params?.includes(id))
            );
            return next();
          },
          ["statement"]
        )
      )
    );
    const members: (string | null)[] = ["pending", "pending", "pending"];
    const batch = Promise.all(
      ["control", "missing", "control"].map(async (id, index) => {
        const row = await db.item.findUnique({ where: { id } });
        members[index] = row === null ? null : row.id;
      })
    ).then(() => "settled");
    const outcome = await Promise.race([batch, setImmediate("pending")]);
    return { outcome, members, sends };
  } finally {
    // The test owns this handle even if a failed gate never released it.
    client.close();
  }
}

oracleProperty<SettlementCase, unknown>({
  id: "viborm.extensions.local-settlement",
  law: {
    statement:
      "A transaction unit refusing after its insert rejects with the original error, rolls back and never enters the body. Batched text lookups settle each caller, retrying a missing key individually.",
    authority:
      "docs/content/docs/extensions/create.mdx (transaction units), docs/content/docs/internals/performance.mdx (findUnique), AGENTS.md Rule 6",
    limits:
      "One warmed synchronous in-memory SQLite connection with only nextTick and promise continuations. The checkpoint makes no timing claim about asynchronous providers.",
  },
  owns: [
    "src/extensions/observation.ts",
    "src/query-engine/find-unique-batch.ts",
  ],
  histories: {
    enumerated: ["transaction-refusal-before-body", "missing-text-key"],
    states: ["insertRolledBack", "missRetried"],
  },
  reached: (kind, trace) =>
    trace.some(
      (o) =>
        o.checkpoint === "sqlite3" &&
        !differs(
          "sqlite3",
          "local settlement",
          o.value,
          expectedSettlement(kind)
        )
    )
      ? [kind === "missing-text-key" ? "missRetried" : "insertRolledBack"]
      : [],
  label: (kind) => kind,
  model: expectedSettlement,
  driver: async (kind, observe) => {
    observe("sqlite3", await localSettlement(kind));
  },
  check: (_kind, trace, expected) =>
    differs(
      "sqlite3",
      "local settlement",
      trace.find((o) => o.checkpoint === "sqlite3")?.value,
      expected
    ) ?? pass,
  calibrations: [
    {
      name: "the inserted row must be gone and the transaction closed",
      law: "local settlement",
      history: { enumerated: "transaction-refusal-before-body" },
      corrupt: (trace) =>
        trace.map((o) => ({
          ...o,
          value: {
            ...expectedSettlement("transaction-refusal-before-body"),
            transactionOpen: true,
          },
        })),
    },
    {
      name: "both hits cannot stand in for the missing member",
      law: "local settlement",
      history: { enumerated: "missing-text-key" },
      corrupt: (trace) =>
        trace.map((o) => ({
          ...o,
          value: {
            ...expectedSettlement("missing-text-key"),
            members: ["control", "pending", "control"],
          },
        })),
    },
  ],
});

interface Actor {
  readonly tenantId: "a" | "b";
  readonly userId?: "alice" | "bob";
  readonly admin: boolean;
}

const ActorSchema = v.object({
  tenantId: v.string(),
  userId: v.optional(v.string()),
  admin: v.boolean(),
});

const ACTORS: readonly Actor[] = [
  { tenantId: "a", userId: "alice", admin: false }, // 0: editor in tenant a
  { tenantId: "a", userId: "bob", admin: false }, // 1: viewer in tenant a
  { tenantId: "a", admin: true }, // 2: admin in tenant a
  { tenantId: "b", userId: "alice", admin: false }, // 3: viewer in tenant b
  { tenantId: "b", userId: "bob", admin: true }, // 4: admin + editor in tenant b
];

type Scope =
  | "post.read"
  | "post.create"
  | "post.update"
  | "post.delete"
  | "organization.read";

const SCOPE_SETS: readonly (readonly Scope[] | undefined)[] = [
  undefined, // 0: unrestricted
  ["post.read", "organization.read"], // 1: read-only
  ["post.update", "organization.read"], // 2: update implies read
  ["post.create", "post.update", "post.delete", "organization.read"], // 3: full write
];

const MEMBERS = [
  { id: "m1", tenantId: "a", userId: "alice", role: "editor" },
  { id: "m2", tenantId: "a", userId: "bob", role: "viewer" },
  { id: "m3", tenantId: "b", userId: "alice", role: "viewer" },
  { id: "m4", tenantId: "b", userId: "bob", role: "editor" },
] as const;

function memberOf(actor: Actor, tenantId: string, role: string): boolean {
  return (
    actor.userId !== undefined &&
    MEMBERS.some(
      (m) =>
        m.tenantId === tenantId && m.userId === actor.userId && m.role === role
    )
  );
}

// =============================================================================
// Independent Pure JS Reference Model
// =============================================================================

interface ModelPost {
  id: string;
  tenantId: "a" | "b";
  ownerId: "alice" | "bob";
  published: boolean;
  score: number;
  secret: string;
  editorRole: "editor" | "viewer" | "none";
  deleted: boolean;
}

type Action = "create" | "read" | "update" | "delete";

function allows(
  row: Pick<ModelPost, "tenantId" | "ownerId" | "published" | "editorRole">,
  actor: Actor,
  scopes: readonly Scope[] | undefined,
  action: Action
): boolean {
  const scoped =
    scopes === undefined ||
    scopes.includes(`post.${action}`) ||
    (action === "read" &&
      (scopes.includes("post.update") || scopes.includes("post.delete")));
  const owned = actor.userId !== undefined && row.ownerId === actor.userId;
  const edits = owned || memberOf(actor, row.tenantId, row.editorRole);
  const grant =
    action === "create"
      ? owned || actor.admin
      : action === "update"
        ? edits || actor.admin
        : action === "delete"
          ? actor.admin
          : row.published ||
            edits ||
            actor.admin ||
            memberOf(actor, actor.tenantId, "viewer");
  return row.tenantId === actor.tenantId && scoped && grant;
}

function initialPosts(): Map<string, ModelPost> {
  const rows: ModelPost[] = [
    {
      id: "p0",
      tenantId: "a",
      ownerId: "alice",
      published: true,
      score: 10,
      secret: "sec-0",
      editorRole: "editor",
      deleted: false,
    },
    {
      id: "p1",
      tenantId: "a",
      ownerId: "bob",
      published: false,
      score: 20,
      secret: "sec-1",
      editorRole: "none",
      deleted: false,
    },
    {
      id: "p2",
      tenantId: "a",
      ownerId: "alice",
      published: true,
      score: 30,
      secret: "sec-2",
      editorRole: "editor",
      deleted: true, // Tombstone sitting between p1 and p3!
    },
    {
      id: "p3",
      tenantId: "a",
      ownerId: "alice",
      published: false,
      score: 40,
      secret: "sec-3",
      editorRole: "editor",
      deleted: false,
    },
    {
      id: "p4",
      tenantId: "b",
      ownerId: "bob",
      published: true,
      score: 50,
      secret: "sec-4",
      editorRole: "editor",
      deleted: false,
    },
    {
      id: "p5",
      tenantId: "b",
      ownerId: "alice",
      published: false,
      score: 60,
      secret: "sec-5",
      editorRole: "none",
      deleted: false,
    },
    {
      id: "p6",
      tenantId: "b",
      ownerId: "bob",
      published: true,
      score: 70,
      secret: "sec-6",
      editorRole: "editor",
      deleted: true, // Tombstone at the tail of tenant b!
    },
  ];
  return new Map(rows.map((r) => [r.id, r]));
}

// =============================================================================
// Policy & Composed Client Factory
// =============================================================================

function buildComposedPermissions() {
  const known = {
    $if: { control: "actor", path: "userId", exists: true },
  } as const;
  const owned = { AND: [known, { ownerId: { actor: "userId" } }] } as const;
  const edits = {
    OR: [
      owned,
      {
        AND: [
          known,
          {
            $exists: {
              member: {
                tenantId: { $row: "tenantId", up: 1 },
                userId: { actor: "userId" },
                role: { $row: "editorRole", up: 1 },
              },
            },
          },
        ],
      },
    ],
  } as const;
  const viewer = {
    AND: [
      known,
      {
        $exists: {
          member: {
            tenantId: { actor: "tenantId" },
            userId: { actor: "userId" },
            role: "viewer",
          },
        },
      },
    ],
  } as const;

  return permissions({
    actor: ActorSchema,
    cache: "allow",
    tenant: { field: "tenantId", actor: "tenantId" },
    models: {
      organization: {
        actions: { read: [] },
        read: { id: { actor: "tenantId" } },
      },
      member: {
        actions: { read: [] },
        read: false,
      },
      post: {
        mandatory: { tenantId: { actor: "tenantId" } },
        actions: {
          read: [],
          create: [],
          update: ["read"],
          delete: ["read"],
          readSecret: [],
        },
        fields: { secret: { read: "readSecret" } },
        readSecret: { actor: { admin: true } },
        read: {
          OR: [{ published: true }, edits, { actor: { admin: true } }, viewer],
        },
        create: { OR: [owned, { actor: { admin: true } }] },
        update: { OR: [edits, { actor: { admin: true } }] },
        delete: { actor: { admin: true } },
      },
    },
  });
}

// =============================================================================
// Commands & Shrinkable Arbitraries
// =============================================================================

type ComposedCmd =
  | {
      readonly kind: "createPost";
      readonly actorIdx: number;
      readonly scopeIdx: number;
      readonly id: string;
      readonly tenantId: "a" | "b";
      readonly ownerId: "alice" | "bob";
      readonly published: boolean;
      readonly score: number;
    }
  | {
      readonly kind: "updatePost";
      readonly actorIdx: number;
      readonly scopeIdx: number;
      readonly id: string;
      readonly score: number;
      readonly published: boolean;
    }
  | {
      readonly kind: "softDeletePost";
      readonly actorIdx: number;
      readonly scopeIdx: number;
      readonly id: string;
    }
  | {
      readonly kind: "movePost";
      readonly actorIdx: number;
      readonly id: string;
      readonly position: "first" | "last" | "after";
      readonly anchorId: string;
    }
  | {
      readonly kind: "rollbackTx";
      readonly actorIdx: number;
      readonly id: string;
      readonly score: number;
    }
  | {
      readonly kind: "readAndBatchProbe";
      readonly actorA: number;
      readonly scopeA: number;
      readonly actorB: number;
      readonly scopeB: number;
      readonly probeIds: readonly string[];
    };

const actorIdxArb = fc.integer({ min: 0, max: ACTORS.length - 1 });
const scopeIdxArb = fc.oneof(
  { weight: 3, arbitrary: fc.constant(0) },
  { weight: 1, arbitrary: fc.integer({ min: 1, max: SCOPE_SETS.length - 1 }) }
);
const existingPostIdArb = fc.constantFrom(
  "p0",
  "p1",
  "p2",
  "p3",
  "p4",
  "p5",
  "p6"
);
const newPostIdArb = fc.oneof(
  { weight: 4, arbitrary: fc.constantFrom("p7", "p8", "p9", "p10") },
  { weight: 1, arbitrary: fc.constantFrom("p0", "p1") }
);
const allPostIdArb = fc.constantFrom(
  "p0",
  "p1",
  "p2",
  "p3",
  "p4",
  "p5",
  "p6",
  "p7",
  "p8",
  "p-missing"
);

const composedCmdArb: fc.Arbitrary<ComposedCmd> = fc.oneof(
  fc.record({
    kind: fc.constant("createPost" as const),
    actorIdx: actorIdxArb,
    scopeIdx: scopeIdxArb,
    id: newPostIdArb,
    tenantId: fc.constantFrom<"a" | "b">("a", "b"),
    ownerId: fc.constantFrom<"alice" | "bob">("alice", "bob"),
    published: fc.boolean(),
    score: fc.integer({ min: 1, max: 99 }),
  }),
  fc.record({
    kind: fc.constant("updatePost" as const),
    actorIdx: actorIdxArb,
    scopeIdx: scopeIdxArb,
    id: existingPostIdArb,
    score: fc.integer({ min: 1, max: 99 }),
    published: fc.boolean(),
  }),
  fc.record({
    kind: fc.constant("softDeletePost" as const),
    actorIdx: fc.oneof(
      { weight: 3, arbitrary: fc.constantFrom(2, 4) },
      { weight: 1, arbitrary: fc.constantFrom(0, 1, 3) }
    ),
    scopeIdx: scopeIdxArb,
    id: existingPostIdArb,
  }),
  fc.record({
    kind: fc.constant("movePost" as const),
    actorIdx: fc.constantFrom(0, 2, 4),
    id: fc.constantFrom("p0", "p1", "p3", "p4", "p5"),
    position: fc.constantFrom<"first" | "last" | "after">(
      "first",
      "last",
      "after"
    ),
    anchorId: fc.constantFrom("p0", "p1", "p3", "p4", "p5"),
  }),
  fc.record({
    kind: fc.constant("rollbackTx" as const),
    actorIdx: fc.constantFrom(2, 4),
    id: fc.constantFrom("p0", "p4"),
    score: fc.integer({ min: 500, max: 599 }),
  }),
  fc.record({
    kind: fc.constant("readAndBatchProbe" as const),
    actorA: actorIdxArb,
    scopeA: scopeIdxArb,
    actorB: actorIdxArb,
    scopeB: scopeIdxArb,
    probeIds: fc.array(allPostIdArb, { minLength: 2, maxLength: 5 }),
  })
);

const composedHistoryArb = fc.array(composedCmdArb, {
  minLength: 1,
  maxLength: 8,
});

// =============================================================================
// Shared PGlite + SQLite3 Environments (1 PGlite per file, rotated cleanly)
// =============================================================================

let sharedPg: ReturnType<typeof openTestPGlite> | undefined;
let pgHistoryCount = 0;

interface SharedComposedEnv {
  readonly pgBase: ReturnType<
    typeof createClient<
      typeof composedSchema,
      { schema: typeof composedSchema; driver: PGliteDriver }
    >
  >;
  readonly sqBase: ReturnType<
    typeof createClient<
      typeof composedSchema,
      { schema: typeof composedSchema; driver: SQLite3Driver }
    >
  >;
  readonly cleanup: () => Promise<void>;
}

let sharedEnv: Promise<SharedComposedEnv> | undefined;

async function rotatePgIfNeeded(): Promise<void> {
  pgHistoryCount += 1;
  if (pgHistoryCount < 150) return;
  pgHistoryCount = 0;
  if (sharedEnv !== undefined) {
    await (await sharedEnv).cleanup();
    sharedEnv = undefined;
  }
  if (sharedPg !== undefined) {
    const old = sharedPg;
    sharedPg = undefined;
    await closeTestPGlite(old);
  }
}

function ensureComposedEnv(): Promise<SharedComposedEnv> {
  if (sharedEnv === undefined) {
    sharedEnv = (async () => {
      if (sharedPg === undefined) {
        sharedPg = openTestPGlite();
      }
      const pg = sharedPg;
      const ns = "ext_comp_oracle";
      await pg.exec(`CREATE SCHEMA IF NOT EXISTS "${ns}"`);
      const pgDriver = new PGliteDriver({ client: pg, namespace: ns });
      const pgBase = createClient({
        schema: composedSchema,
        driver: pgDriver,
        findUniqueBatching: true,
      });
      await push(pgBase);

      const sqDriver = new SQLite3Driver();
      const sqBase = createClient({
        schema: composedSchema,
        driver: sqDriver,
        findUniqueBatching: true,
      });
      await push(sqBase);

      return {
        pgBase,
        sqBase,
        cleanup: async () => {
          await sqBase.$disconnect();
          await pgBase.$disconnect();
          await pg.exec(`DROP SCHEMA IF EXISTS "${ns}" CASCADE`);
        },
      };
    })();
  }
  return sharedEnv;
}

afterAll(async () => {
  if (sharedEnv !== undefined) {
    await (await sharedEnv).cleanup();
    sharedEnv = undefined;
  }
});

const DELETED_DATE = new Date("2025-01-01T00:00:00.000Z");

async function resetAndSeedBase(
  base: SharedComposedEnv["pgBase"] | SharedComposedEnv["sqBase"]
): Promise<void> {
  await base.post.deleteMany({});
  await base.member.deleteMany({});
  await base.organization.deleteMany({});

  await base.organization.createMany({ data: [{ id: "a" }, { id: "b" }] });
  await base.member.createMany({ data: [...MEMBERS] });

  // Seed posts using `ordering` extension so ranks are genuine valid ordering keys!
  const seeded = initialPosts();
  const withOrd = base.$extends(
    ordering({ post: { key: "rank", within: ["tenantId"] } })
  );
  for (const r of seeded.values()) {
    await withOrd.post.create({
      data: {
        id: r.id,
        tenantId: r.tenantId,
        ownerId: r.ownerId,
        published: r.published,
        score: r.score,
        secret: r.secret,
        editorRole: r.editorRole,
        deletedAt: r.deleted ? DELETED_DATE : null,
      },
    });
  }
}

// =============================================================================
// Live Execution & Full 4-Law Verification per History
// =============================================================================

interface HookRecord {
  readonly event: "create" | "update" | "delete";
  readonly rows: readonly {
    id: string;
    secret?: string;
    deletedAt: Date | null;
  }[];
}

interface ComposedDialectReport {
  readonly failure: string | null;
  readonly stepOutcomes: readonly boolean[];
  readonly totalHooksFired: number;
  readonly denied?: readonly number[];
  readonly crossedTombstone?: readonly number[];
  readonly wroteAndRolledBackSteps?: readonly number[];
}

async function runComposedHistory(
  base: SharedComposedEnv["pgBase"] | SharedComposedEnv["sqBase"],
  dialect: "postgres" | "sqlite",
  commands: readonly ComposedCmd[]
): Promise<ComposedDialectReport> {
  await resetAndSeedBase(base);

  const hooks: HookRecord[] = [];
  const memoryCache = new MemoryCache();

  const buildBaseExtended = () =>
    base
      .$extends(softDelete({ models: { post: { deletedAt: "deletedAt" } } }))
      .$extends(defaultOmit({ post: { secret: true } }))
      .$extends(ordering({ post: { key: "rank", within: ["tenantId"] } }))
      .$extends(buildComposedPermissions());

  // `cached` owns writes + cache + `on()` hooks; `uncached` is the ground-truth live reader
  const cached: unknown = buildBaseExtended()
    .$extends(cache({ driver: memoryCache }))
    .$extends(
      on({
        post: {
          create: (rows) => {
            hooks.push({ event: "create", rows });
          },
          update: (rows) => {
            hooks.push({ event: "update", rows });
          },
          delete: (rows) => {
            hooks.push({ event: "delete", rows });
          },
        },
      })
    );
  const uncached: unknown = buildBaseExtended();

  const model = initialPosts();
  // Follow the seed insertion order and authored placements, independent of rank.
  const order: Record<ModelPost["tenantId"], string[]> = { a: [], b: [] };
  for (const row of model.values()) order[row.tenantId].push(row.id);
  const denied: number[] = [];
  const crossedTombstone: number[] = [];
  const stepOutcomes: boolean[] = [];
  const wroteAndRolledBackSteps: number[] = [];

  const asActor = (client: unknown, actorIdx: number, scopeIdx: number) => {
    const actor = ACTORS[actorIdx]!;
    const scopes = SCOPE_SETS[scopeIdx];
    const scoped = scopes
      ? (
          client as unknown as {
            $as: (a: Actor, s?: readonly Scope[]) => unknown;
          }
        ).$as(actor, [...scopes])
      : (client as unknown as { $as: (a: Actor) => unknown }).$as(actor);
    return scoped as unknown as {
      post: {
        create: (args: object) => Promise<Record<string, unknown>>;
        update: (args: object) => Promise<Record<string, unknown>>;
        delete: (args: object) => Promise<Record<string, unknown>>;
        move: (args: object) => Promise<Record<string, unknown>>;
        findMany: (args?: object) => Promise<Record<string, unknown>[]>;
        findUnique: (args: object) => Promise<Record<string, unknown> | null>;
      };
      $transaction: <T>(
        fn: (tx: {
          post: { update: (args: object) => Promise<Record<string, unknown>> };
        }) => Promise<T>
      ) => Promise<T>;
      $withCache?: (opts: { ttl: number }) => {
        post: {
          findMany: (args?: object) => Promise<Record<string, unknown>[]>;
          findUnique: (args: object) => Promise<Record<string, unknown> | null>;
        };
      };
    };
  };

  const checkVisibleRanksAndOmit = async (
    stepLabel: string
  ): Promise<string | null> => {
    // Check both tenants via admin actors (2 = admin a, 4 = admin b)
    for (const adminIdx of [2, 4] as const) {
      const actor = ACTORS[adminIdx]!;
      const uncachedRows = await asActor(uncached, adminIdx, 0).post.findMany({
        orderBy: { rank: "asc" },
      });
      const cachedRead1 = await asActor(cached, adminIdx, 0).$withCache!({
        ttl: 60_000,
      }).post.findMany({ orderBy: { rank: "asc" } });
      const cachedRead2 = await asActor(cached, adminIdx, 0).$withCache!({
        ttl: 60_000,
      }).post.findMany({ orderBy: { rank: "asc" } });

      // Law 1: cached === uncached (both miss and hit)
      if (
        differs("c1", "cached === uncached", cachedRead1, uncachedRows) !==
          undefined ||
        differs("c2", "cached === uncached", cachedRead2, uncachedRows) !==
          undefined
      ) {
        return `${dialect} ${stepLabel}: cached !== uncached for tenant ${actor.tenantId}`;
      }

      // Law 2: defaultOmit `secret` never present, no deleted/cross-tenant row
      for (const r of uncachedRows) {
        if ("secret" in r) {
          return `${dialect} ${stepLabel}: defaultOmit leaked 'secret' on ${String(r.id)}`;
        }
        if (r.tenantId !== actor.tenantId) {
          return `${dialect} ${stepLabel}: cross-tenant row ${String(r.id)} leaked to tenant ${actor.tenantId}`;
        }
        if (r.deletedAt !== null) {
          return `${dialect} ${stepLabel}: soft-deleted row ${String(r.id)} leaked`;
        }
      }

      // Law 4: strict lexicographic rank order among all visible rows in tenant
      for (let k = 1; k < uncachedRows.length; k++) {
        const prevRank = String(uncachedRows[k - 1]!.rank);
        const curRank = String(uncachedRows[k]!.rank);
        if (!(prevRank < curRank)) {
          return `${dialect} ${stepLabel}: non-strict rank ordering (${prevRank} >= ${curRank}) in tenant ${actor.tenantId}`;
        }
      }

      const expectedIds = order[actor.tenantId].filter(
        (id) => !model.get(id)!.deleted
      );
      const actualIds = uncachedRows.map((r) => String(r.id));
      if (JSON.stringify(actualIds) !== JSON.stringify(expectedIds)) {
        return `${dialect} ${stepLabel}: visible IDs mismatch for tenant ${actor.tenantId} (expected=${JSON.stringify(expectedIds)}, got=${JSON.stringify(actualIds)})`;
      }
    }
    return null;
  };

  for (let i = 0; i < commands.length; i++) {
    const cmd = commands[i]!;
    const hooksBefore = hooks.length;
    let expectedHooks = 0;

    switch (cmd.kind) {
      case "createPost": {
        const actor = ACTORS[cmd.actorIdx]!;
        const scopes = SCOPE_SETS[cmd.scopeIdx];
        const expectedOk =
          !model.has(cmd.id) &&
          allows(
            {
              tenantId: cmd.tenantId,
              ownerId: cmd.ownerId,
              published: cmd.published,
              editorRole: "editor",
            },
            actor,
            scopes,
            "create"
          );
        let liveOk = false;
        let createdRow: Record<string, unknown> | undefined;
        try {
          createdRow = await asActor(
            cached,
            cmd.actorIdx,
            cmd.scopeIdx
          ).post.create({
            data: {
              id: cmd.id,
              tenantId: cmd.tenantId,
              ownerId: cmd.ownerId,
              published: cmd.published,
              score: cmd.score,
              secret: `sec-${cmd.id}`,
              editorRole: "editor",
            },
          });
          liveOk = true;
        } catch (error) {
          if (
            !(
              error instanceof ForbiddenError ||
              (model.has(cmd.id) && error instanceof UniqueConstraintError)
            )
          )
            throw error;
          if (error instanceof ForbiddenError) denied.push(i);
        }
        stepOutcomes.push(liveOk);
        if (liveOk !== expectedOk) {
          return {
            failure: `${dialect} step ${i} (createPost): expected ok=${String(expectedOk)}, got ${String(liveOk)}`,
            stepOutcomes,
            totalHooksFired: hooks.length,
          };
        }
        if (liveOk) {
          if (createdRow && "secret" in createdRow) {
            return {
              failure: `${dialect} step ${i} (createPost): defaultOmit leaked 'secret' in returned row`,
              stepOutcomes,
              totalHooksFired: hooks.length,
            };
          }
          model.set(cmd.id, {
            id: cmd.id,
            tenantId: cmd.tenantId,
            ownerId: cmd.ownerId,
            published: cmd.published,
            score: cmd.score,
            secret: `sec-${cmd.id}`,
            editorRole: "editor",
            deleted: false,
          });
          expectedHooks = 1;
          order[cmd.tenantId].push(cmd.id);
        }
        break;
      }

      case "updatePost": {
        const actor = ACTORS[cmd.actorIdx]!;
        const scopes = SCOPE_SETS[cmd.scopeIdx];
        const existing = model.get(cmd.id);
        const expectedOk =
          existing !== undefined &&
          !existing.deleted &&
          allows(existing, actor, scopes, "update");
        let liveOk = false;
        let updatedRow: Record<string, unknown> | undefined;
        try {
          updatedRow = await asActor(
            cached,
            cmd.actorIdx,
            cmd.scopeIdx
          ).post.update({
            where: { id: cmd.id },
            data: { score: cmd.score, published: cmd.published },
          });
          liveOk = true;
        } catch (error) {
          if (
            !(
              error instanceof ForbiddenError ||
              (error instanceof NotFoundError &&
                error.meta.model === "post" &&
                error.meta.operation === "update")
            )
          )
            throw error;
        }
        stepOutcomes.push(liveOk);
        if (liveOk !== expectedOk) {
          return {
            failure: `${dialect} step ${i} (updatePost ${cmd.id}): expected ok=${String(expectedOk)}, got ${String(liveOk)}`,
            stepOutcomes,
            totalHooksFired: hooks.length,
          };
        }
        if (!liveOk && existing && !existing.deleted) denied.push(i);
        if (liveOk && existing) {
          if (updatedRow && "secret" in updatedRow) {
            return {
              failure: `${dialect} step ${i} (updatePost): defaultOmit leaked 'secret'`,
              stepOutcomes,
              totalHooksFired: hooks.length,
            };
          }
          expectedHooks = 1;
          existing.score = cmd.score;
          existing.published = cmd.published;
        }
        break;
      }

      case "softDeletePost": {
        const actor = ACTORS[cmd.actorIdx]!;
        const scopes = SCOPE_SETS[cmd.scopeIdx];
        const existing = model.get(cmd.id);
        const expectedOk =
          existing !== undefined &&
          !existing.deleted &&
          allows(existing, actor, scopes, "delete");
        let liveOk = false;
        try {
          await asActor(cached, cmd.actorIdx, cmd.scopeIdx).post.delete({
            where: { id: cmd.id },
          });
          liveOk = true;
        } catch (error) {
          if (
            !(
              error instanceof ForbiddenError ||
              (error instanceof NotFoundError &&
                error.meta.model === "post" &&
                error.meta.operation === "delete")
            )
          )
            throw error;
        }
        stepOutcomes.push(liveOk);
        if (liveOk !== expectedOk) {
          return {
            failure: `${dialect} step ${i} (softDeletePost ${cmd.id}): expected ok=${String(expectedOk)}, got ${String(liveOk)}`,
            stepOutcomes,
            totalHooksFired: hooks.length,
          };
        }
        if (!liveOk && existing && !existing.deleted) denied.push(i);
        if (liveOk && existing) {
          expectedHooks = 1;
          existing.deleted = true;
        }
        break;
      }

      case "movePost": {
        const actor = ACTORS[cmd.actorIdx]!;
        const target = model.get(cmd.id);
        const anchor = model.get(cmd.anchorId);
        const targetEditable =
          target !== undefined &&
          !target.deleted &&
          allows(target, actor, undefined, "update");
        const anchorVisible =
          anchor !== undefined &&
          !anchor.deleted &&
          anchor.tenantId === target?.tenantId &&
          anchor.id !== target?.id &&
          allows(anchor, actor, undefined, "read");
        const expectedOk =
          targetEditable && (cmd.position !== "after" || anchorVisible);

        const moveArg =
          cmd.position === "first"
            ? { where: { id: cmd.id }, first: true }
            : cmd.position === "last"
              ? { where: { id: cmd.id }, last: true }
              : { where: { id: cmd.id }, after: { id: cmd.anchorId } };

        let liveOk = false;
        try {
          await asActor(cached, cmd.actorIdx, 0).post.move(moveArg);
          liveOk = true;
        } catch (error) {
          // A hidden anchor is missing even when its ID equals the target's.
          if (
            cmd.position === "after" &&
            cmd.id === cmd.anchorId &&
            anchor &&
            !anchor.deleted &&
            allows(anchor, actor, undefined, "read")
          ) {
            if (
              !(error instanceof ValidationError) ||
              error.code !== VibORMErrorCode.VALIDATION_FAILED ||
              !error.message.includes("a row cannot be placed next to itself")
            )
              throw error;
          } else if (
            !(error instanceof NotFoundError) ||
            error.meta.model !== "post" ||
            (error.meta.operation !== "move" &&
              error.meta.operation !== "move anchor")
          ) {
            throw error;
          }
        }
        stepOutcomes.push(liveOk);
        if (liveOk !== expectedOk) {
          return {
            failure: `${dialect} step ${i} (movePost ${cmd.id} ${cmd.position} ${cmd.anchorId}): expected ok=${String(expectedOk)}, got ${String(liveOk)}`,
            stepOutcomes,
            totalHooksFired: hooks.length,
          };
        }
        if (expectedOk && target) {
          const ids = order[target.tenantId];
          const from = ids.indexOf(cmd.id);
          ids.splice(from, 1);
          const to =
            cmd.position === "first"
              ? 0
              : cmd.position === "last"
                ? ids.length
                : ids.indexOf(cmd.anchorId) + 1;
          const passed = ids.slice(Math.min(from, to), Math.max(from, to));
          // A row already in place in the actor's view is read without a write.
          const moved = passed.some((id) => {
            const row = model.get(id)!;
            return !row.deleted && allows(row, actor, undefined, "read");
          });
          if (moved) {
            expectedHooks = 1;
            if (passed.some((id) => model.get(id)!.deleted))
              crossedTombstone.push(i);
          }
          ids.splice(moved ? to : from, 0, cmd.id);
        }
        break;
      }

      case "rollbackTx": {
        const actor = ACTORS[cmd.actorIdx]!;
        const target = model.get(cmd.id);
        const canEdit =
          target !== undefined &&
          !target.deleted &&
          allows(target, actor, undefined, "update");
        const rollback = new Error("deliberate-composed-rollback");
        let updatedInsideTx = false;
        try {
          await asActor(cached, cmd.actorIdx, 0).$transaction(async (tx) => {
            if (canEdit) {
              const written = await tx.post.update({
                where: { id: cmd.id },
                data: { score: cmd.score },
              });
              if (written.score !== cmd.score)
                throw new Error("rollback write missed");
              updatedInsideTx = target.score !== written.score;
            }
            throw rollback;
          });
          throw new Error("transaction swallowed the rollback");
        } catch (error) {
          if (error !== rollback) throw error;
          if (
            canEdit &&
            (await base.post.findUnique({ where: { id: cmd.id } }))?.score !==
              target.score
          )
            throw new Error("score survived rollback");
        }
        if (updatedInsideTx) {
          wroteAndRolledBackSteps.push(i);
        }
        stepOutcomes.push(true);
        break;
      }

      case "readAndBatchProbe": {
        const probes: Array<{
          actorIdx: number;
          scopeIdx: number;
          id: string;
        }> = [];
        for (const id of cmd.probeIds) {
          probes.push({ actorIdx: cmd.actorA, scopeIdx: cmd.scopeA, id });
          probes.push({ actorIdx: cmd.actorB, scopeIdx: cmd.scopeB, id });
        }

        // Law 3: Concurrent multi-actor batched `findUnique` (`Promise.all`)
        const batched = await Promise.all(
          probes.map((p) =>
            asActor(uncached, p.actorIdx, p.scopeIdx).post.findUnique({
              where: { id: p.id },
            })
          )
        );
        // Sequential unbatched `findUnique`
        const unbatched: (Record<string, unknown> | null)[] = [];
        for (const p of probes) {
          unbatched.push(
            await asActor(uncached, p.actorIdx, p.scopeIdx).post.findUnique({
              where: { id: p.id },
            })
          );
        }
        // Cached multi-actor `findUnique`
        const cachedBatch = await Promise.all(
          probes.map((p) =>
            asActor(cached, p.actorIdx, p.scopeIdx).$withCache!({
              ttl: 60_000,
            }).post.findUnique({ where: { id: p.id } })
          )
        );

        if (
          differs(
            "batch-vs-seq",
            "batched === unbatched",
            batched,
            unbatched
          ) !== undefined
        ) {
          return {
            failure: `${dialect} step ${i} (readAndBatchProbe): batched findUnique !== sequential findUnique`,
            stepOutcomes,
            totalHooksFired: hooks.length,
          };
        }
        if (
          differs(
            "cached-batch",
            "cached === uncached",
            cachedBatch,
            unbatched
          ) !== undefined
        ) {
          return {
            failure: `${dialect} step ${i} (readAndBatchProbe): cached batched findUnique !== uncached`,
            stepOutcomes,
            totalHooksFired: hooks.length,
          };
        }

        // Check every probe against pure JS model & defaultOmit
        for (let pIdx = 0; pIdx < probes.length; pIdx++) {
          const p = probes[pIdx]!;
          const row = batched[pIdx]!;
          const actor = ACTORS[p.actorIdx]!;
          const scopes = SCOPE_SETS[p.scopeIdx];
          const modelRow = model.get(p.id);
          const shouldSee =
            modelRow !== undefined &&
            !modelRow.deleted &&
            allows(modelRow, actor, scopes, "read");
          if (shouldSee && row === null) {
            return {
              failure: `${dialect} step ${i}: actor ${p.actorIdx} missed readable post ${p.id}`,
              stepOutcomes,
              totalHooksFired: hooks.length,
            };
          }
          if (!shouldSee && row !== null) {
            return {
              failure: `${dialect} step ${i}: actor ${p.actorIdx} saw hidden/deleted post ${p.id}!`,
              stepOutcomes,
              totalHooksFired: hooks.length,
            };
          }
          if (row !== null && "secret" in row) {
            return {
              failure: `${dialect} step ${i}: defaultOmit leaked 'secret' in findUnique(${p.id})`,
              stepOutcomes,
              totalHooksFired: hooks.length,
            };
          }
        }
        stepOutcomes.push(true);
        break;
      }

      default: {
        const exhaustive: never = cmd;
        throw new Error(String(exhaustive));
      }
    }

    if (hooks.length - hooksBefore !== expectedHooks) {
      return {
        failure: `${dialect} step ${i} (${cmd.kind}): expected ${expectedHooks} on() hooks, got ${hooks.length - hooksBefore}`,
        stepOutcomes,
        totalHooksFired: hooks.length,
      };
    }
    for (const hook of hooks.slice(hooksBefore)) {
      const [row] = hook.rows;
      const mayReadSecret =
        "actorIdx" in cmd &&
        ACTORS[cmd.actorIdx]!.admin &&
        (!("scopeIdx" in cmd) || cmd.scopeIdx === 0);
      if (
        !("id" in cmd) ||
        hook.event !== (cmd.kind === "createPost" ? "create" : "update") ||
        hook.rows.length !== 1 ||
        !row ||
        row.id !== cmd.id ||
        (cmd.kind === "softDeletePost"
          ? !(row.deletedAt instanceof Date)
          : row.deletedAt !== null) ||
        "secret" in row !== mayReadSecret ||
        (mayReadSecret && row.secret !== model.get(cmd.id)?.secret)
      ) {
        return {
          failure: `${dialect} step ${i} (${cmd.kind}): unexpected hook payload ${JSON.stringify(hook)}`,
          stepOutcomes,
          totalHooksFired: hooks.length,
        };
      }
    }

    // Verify all 4 laws after every step
    const invariantErr = await checkVisibleRanksAndOmit(
      `step ${i} (${cmd.kind})`
    );
    if (invariantErr !== null) {
      return {
        failure: invariantErr,
        stepOutcomes,
        totalHooksFired: hooks.length,
      };
    }
  }

  return {
    failure: null,
    stepOutcomes,
    totalHooksFired: hooks.length,
    denied,
    wroteAndRolledBackSteps,
    crossedTombstone,
  };
}

// =============================================================================
// Fixed History & Oracle Property
// =============================================================================

const COMPOSED_FULL_STACK_HISTORY: readonly ComposedCmd[] = [
  // Multi-actor concurrent findUnique batching across tenants & tombstones
  {
    kind: "readAndBatchProbe",
    actorA: 0,
    scopeA: 0,
    actorB: 4,
    scopeB: 0,
    probeIds: ["p0", "p1", "p2", "p4", "p6"],
  },
  // Append new post in tenant b (where tombstone p6 sits at the tail!)
  {
    kind: "createPost",
    actorIdx: 4,
    scopeIdx: 0,
    id: "p7",
    tenantId: "b",
    ownerId: "bob",
    published: true,
    score: 77,
  },
  // Move visible post p3 before first in tenant a (crossing tombstone p2!)
  {
    kind: "movePost",
    actorIdx: 2,
    id: "p3",
    position: "first",
    anchorId: "p0",
  },
  // Move visible post p0 after p1 in tenant a (with tombstone p2 right after p1!)
  {
    kind: "movePost",
    actorIdx: 0,
    id: "p0",
    position: "after",
    anchorId: "p1",
  },
  // Soft-delete p1 as admin a, then verify cached & batched reads hide it immediately
  {
    kind: "softDeletePost",
    actorIdx: 2,
    scopeIdx: 0,
    id: "p1",
  },
  // Rolled-back transaction must NOT fire on() hook or poison cache
  {
    kind: "rollbackTx",
    actorIdx: 2,
    id: "p0",
    score: 555,
  },
  // Re-probe cached vs uncached & multi-actor batching after mutations
  {
    kind: "readAndBatchProbe",
    actorA: 1,
    scopeA: 1,
    actorB: 3,
    scopeB: 0,
    probeIds: ["p0", "p1", "p3", "p4", "p7"],
  },
];

interface DualComposedResult {
  readonly pg: ComposedDialectReport;
  readonly sq: ComposedDialectReport;
}

oracleProperty<readonly ComposedCmd[], null>({
  id: "viborm.extensions.composed-stack-invariants",
  law: {
    statement:
      "On PGlite and SQLite3, cached and concurrent multi-actor findUnique reads match sequential reads under the composed extensions. Default projections hide secrets and tombstones. Committed writes produce the expected hooks with permitted secrets and tombstone updates, while rolled-back writes produce none. Visible ranks remain ordered across appends, moves and soft deletes.",
    authority:
      "docs/content/docs/extensions/on.mdx — The rows a hook receives, When a hook runs, Which hook a write calls; docs/content/docs/extensions/ordering.mdx — Applying it with other extensions; src/cache/AGENTS.md — Key identity and scope; docs/content/docs/internals/performance.mdx — findUnique",
    limits:
      "Ambiguous commits can also notify hooks and are outside this history. Uses MemoryCache and deterministic single-process execution.",
  },
  owns: [
    "src/permissions/index.ts",
    "src/soft-delete/index.ts",
    "src/ordering/between.ts",
    "src/ordering/append.ts",
    "src/cache/extension.ts",
    "src/on/index.ts",
    "src/query-engine/find-unique-batch.ts",
    "src/query-engine/raptor3/shared/insert-value.ts",
    "src/query-engine/raptor3/shared/rows-of.ts",
    "src/extensions/chain.ts",
    "src/extensions/extension.ts",
    "src/extensions/arguments.ts",
    "src/extensions/args.ts",
    "src/extensions/call.ts",
    "src/extensions/defaults.ts",
    "src/extensions/kept.ts",
    "src/extensions/order.ts",
    "src/extensions/rule.ts",
    "src/extensions/judge.ts",
    "src/extensions/produced.ts",
    "src/extensions/admission.ts",
    "src/extensions/entries.ts",
  ],
  histories: {
    fixed: [
      {
        name: "full-stack-tombstones-ordering-cache-on-and-batching",
        history: COMPOSED_FULL_STACK_HISTORY,
      },
    ],
    arbitrary: composedHistoryArb,
    fixedSeeds: [20_260_907],
    runs: 25,
    bases: 2,
    states: [
      "concurrentMultiActorBatchIsolated",
      "appendPastTailTombstone",
      "orderingMoveAcrossTombstone",
      "softDeleteInvalidatesCacheAndHooks",
      "rolledBackTxSilentOnHooksAndCache",
    ],
    measured: ["permissionDeniedWrite"],
    constructed: [
      {
        name: "batch-append-and-move-across-tombstones-on-base",
        enters: [
          "concurrentMultiActorBatchIsolated",
          "appendPastTailTombstone",
          "orderingMoveAcrossTombstone",
        ],
        build: (base) => [
          {
            kind: "readAndBatchProbe",
            actorA: 0,
            scopeA: 0,
            actorB: 4,
            scopeB: 0,
            probeIds: ["p0", "p1", "p2", "p4", "p6"],
          },
          {
            kind: "createPost",
            actorIdx: 4,
            scopeIdx: 0,
            id: "p7",
            tenantId: "b",
            ownerId: "bob",
            published: true,
            score: 77,
          },
          {
            kind: "movePost",
            actorIdx: 2,
            id: "p3",
            position: "first",
            anchorId: "p0",
          },
          ...base.slice(0, 5),
        ],
      },
      {
        name: "soft-delete-and-rollback-tx-on-base",
        enters: [
          "softDeleteInvalidatesCacheAndHooks",
          "rolledBackTxSilentOnHooksAndCache",
        ],
        build: (base) => [
          {
            kind: "softDeletePost",
            actorIdx: 2,
            scopeIdx: 0,
            id: "p1",
          },
          {
            kind: "rollbackTx",
            actorIdx: 2,
            id: "p0",
            score: 555,
          },
          ...base.slice(0, 6),
        ],
      },
    ],
  },
  model: () => null,
  driver: async (commands, observe) => {
    await rotatePgIfNeeded();
    const { pgBase, sqBase } = await ensureComposedEnv();
    const pg = await runComposedHistory(pgBase, "postgres", commands);
    const sq = await runComposedHistory(sqBase, "sqlite", commands);
    for (let i = 0; i < commands.length; i++) {
      const cmd = commands[i]!;
      if (pg.failure || sq.failure || pg.stepOutcomes[i] !== sq.stepOutcomes[i])
        continue;
      if (!pg.stepOutcomes[i]) {
        if (pg.denied?.includes(i) && sq.denied?.includes(i))
          observe("reach", "permissionDeniedWrite");
        continue;
      }
      if (cmd.kind === "readAndBatchProbe") {
        observe("reach", "concurrentMultiActorBatchIsolated");
      } else if (cmd.kind === "createPost" && cmd.tenantId === "b") {
        observe("reach", "appendPastTailTombstone");
      } else if (
        cmd.kind === "movePost" &&
        pg.crossedTombstone?.includes(i) &&
        sq.crossedTombstone?.includes(i)
      ) {
        observe("reach", "orderingMoveAcrossTombstone");
      } else if (cmd.kind === "softDeletePost") {
        observe("reach", "softDeleteInvalidatesCacheAndHooks");
      } else if (
        cmd.kind === "rollbackTx" &&
        pg.wroteAndRolledBackSteps?.includes(i) &&
        sq.wroteAndRolledBackSteps?.includes(i)
      ) {
        observe("reach", "rolledBackTxSilentOnHooksAndCache");
      }
    }
    observe("composed", { pg, sq } satisfies DualComposedResult);
  },
  check: (_commands, observations) => {
    const out = observations.find((o) => o.checkpoint === "composed")?.value as
      | DualComposedResult
      | undefined;
    if (!out) {
      return violation(
        "composed",
        "missing composed-extension observation",
        "all 4 composed-extension laws hold"
      );
    }
    if (out.pg.failure !== null) {
      return violation(
        "postgres",
        out.pg.failure,
        "all 4 composed-extension laws hold"
      );
    }
    if (out.sq.failure !== null) {
      return violation(
        "sqlite",
        out.sq.failure,
        "all 4 composed-extension laws hold"
      );
    }
    const parity = differs(
      "pg-vs-sq-outcomes",
      "all 4 composed-extension laws hold",
      { steps: out.sq.stepOutcomes, hooks: out.sq.totalHooksFired },
      { steps: out.pg.stepOutcomes, hooks: out.pg.totalHooksFired }
    );
    if (parity) return parity;
    return pass;
  },
  calibrations: [
    {
      name: "rejects cross-actor cache leakage or leaked hidden row",
      law: "all 4 composed-extension laws hold",
      history: {
        fixed: "full-stack-tombstones-ordering-cache-on-and-batching",
      },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "composed"
            ? {
                ...o,
                value: {
                  ...(o.value as DualComposedResult),
                  pg: {
                    ...(o.value as DualComposedResult).pg,
                    failure:
                      "postgres step 0: cached !== uncached for tenant a",
                  },
                },
              }
            : o
        ),
    },
    {
      name: "rejects ordering rank collision caused by tombstone",
      law: "all 4 composed-extension laws hold",
      history: {
        fixed: "full-stack-tombstones-ordering-cache-on-and-batching",
      },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "composed"
            ? {
                ...o,
                value: {
                  ...(o.value as DualComposedResult),
                  sq: {
                    ...(o.value as DualComposedResult).sq,
                    failure:
                      "sqlite step 3: non-strict rank ordering after tombstone",
                  },
                },
              }
            : o
        ),
    },
  ],
});

// =============================================================================
// Coverage Health Check: >= 20% success rate for every command kind
// =============================================================================

test("viborm.extensions.composed-stack-invariants: every command kind succeeds in >= 20% of generated attempts", async () => {
  const { sqBase } = await ensureComposedEnv();
  const samples = fc.sample(composedHistoryArb, {
    seed: 20_260_907,
    numRuns: 40,
  });
  const attempted = new Map<string, number>();
  const succeeded = new Map<string, number>();

  for (const history of samples) {
    const rep = await runComposedHistory(sqBase, "sqlite", history);
    expect(rep.failure).toBeNull();
    for (let i = 0; i < history.length; i++) {
      const kind = history[i]!.kind;
      attempted.set(kind, (attempted.get(kind) ?? 0) + 1);
      if (rep.stepOutcomes[i]) {
        succeeded.set(kind, (succeeded.get(kind) ?? 0) + 1);
      }
    }
  }

  for (const kind of [
    "createPost",
    "updatePost",
    "softDeletePost",
    "movePost",
    "rollbackTx",
    "readAndBatchProbe",
  ]) {
    const total = attempted.get(kind) ?? 0;
    const ok = succeeded.get(kind) ?? 0;
    expect(total, `kind=${kind} never generated`).toBeGreaterThan(0);
    expect(
      ok / total,
      `kind=${kind} success rate ${ok}/${total} < 20%`
    ).toBeGreaterThanOrEqual(0.2);
  }
});

// =============================================================================
// Extension Primitives & Chain Contracts Oracle
// =============================================================================

type ExtensionPrimitiveCase =
  | "soft-delete-restricts-live-children"
  | "transaction-refusal-before-body"
  | "fields-computed-needs-and-projection"
  | "unit-observation-and-statement-rewrite"
  | "methods-modelMethods-and-bound-args"
  | "around-inner-nesting-and-call-patch-refusals"
  | "chain-duplicate-and-unknown-model-refusals";

const EXTENSION_PRIMITIVE_CASES: readonly ExtensionPrimitiveCase[] = [
  "soft-delete-restricts-live-children",
  "transaction-refusal-before-body",
  "fields-computed-needs-and-projection",
  "unit-observation-and-statement-rewrite",
  "methods-modelMethods-and-bound-args",
  "around-inner-nesting-and-call-patch-refusals",
  "chain-duplicate-and-unknown-model-refusals",
];

function expectedExtensionPrimitive(kind: ExtensionPrimitiveCase): unknown {
  switch (kind) {
    case "soft-delete-restricts-live-children":
      return {
        refusals: ["delete", "deleteMany"],
        liveAfterRefusal: ["a", "free"],
        liveAfterDelete: ["free"],
        retained: true,
      };
    case "transaction-refusal-before-body":
      return { refused: true, entered: false, ran: [{ one: 1 }] };
    case "fields-computed-needs-and-projection":
      return {
        nested: {
          posts: [{ id: "ep1", summary: "Hello[sec-1]", leaked: false }],
        },
        reads: 2,
        concurrent: [
          { summary: "Hello[sec-1]" },
          null,
          { summary: "Hello[sec-1]" },
        ],
        defaultSummary: "Hello[sec-1]",
        defaultHasSecret: false,
        selectOnlySummary: { id: "ep1", summary: "Hello[sec-1]" },
        selectHasNoLeakedNeeds: true,
      };
    case "unit-observation-and-statement-rewrite":
      return {
        noted: [true, true, false],
        facts: ["start", "findUnique"],
        sawOperationUnit: true,
        sawStatementUnit: true,
        sawRewrittenMarker: true,
        sawParamSnapshot: true,
        returnedTitle: "Rewritten",
      };
    case "methods-modelMethods-and-bound-args":
      return {
        clientMethodOk: "pong",
        modelMethodCount: 1,
        boundViaMethodOk: "bound-tag",
        directBoundArgRefused: true,
      };
    case "around-inner-nesting-and-call-patch-refusals":
      return {
        order: ["outer:before", "inner:before", "inner:after", "outer:after"],
        patchedTitle: "Patched!",
        shapeKeyPatchRefused: true,
        argKeyPatchRefused: true,
      };
    case "chain-duplicate-and-unknown-model-refusals":
      return {
        invalidMarkerRefused: true,
        invalidDeclarationRefused: true,
        callableRefused: true,
        duplicateExtNameRefused: true,
        duplicateArgNameRefused: true,
        unknownModelDefaultsRefused: true,
      };
    default: {
      const exhaustive: never = kind;
      return exhaustive;
    }
  }
}

oracleProperty<ExtensionPrimitiveCase, unknown>({
  id: "viborm.extensions.primitives-and-chain-contracts",
  law: {
    statement:
      "Soft deletion refuses live restricting children atomically and allows tombstoned children. Transaction units can refuse after running SQL and before entering the body. Core extension primitives (`fields` in root, concurrent and nested reads, ordered notes, `unit` observation & `{ rewrites: true }`, `methods`/`modelMethods`, `bound` args via `$bind`, `around` `{ inner: true }` ordering, `call` `c.set` shape/arg refusals, and chain/defaults admission refusals) behave identically on PGlite and SQLite3.",
    authority:
      "AGENTS.md Rule 6, docs/content/docs/extensions/create.mdx (unit and notes), docs/content/docs/extensions/soft-delete.mdx (marker and restrict), docs/content/docs/internals/performance.mdx (findUnique)",
    limits:
      "Covers credential-free PGlite and SQLite3 clients over the shared composed-extensions schema.",
  },
  owns: [
    "src/soft-delete/index.ts",
    "src/extensions/kept.ts",
    "src/extensions/args.ts",
    "src/extensions/extension.ts",
    "src/query-engine/find-unique-batch.ts",
    "src/extensions/fields.ts",
    "src/extensions/result.ts",
    "src/extensions/observation.ts",
    "src/extensions/statement.ts",
    "src/extensions/unit.ts",
    "src/extensions/unit-words.ts",
    "src/extensions/methods.ts",
    "src/extensions/methods-part.ts",
    "src/extensions/chain.ts",
    "src/extensions/arguments.ts",
    "src/extensions/call.ts",
  ],
  histories: {
    enumerated: EXTENSION_PRIMITIVE_CASES,
    states: [
      "restrictHonorsLiveChildren",
      "transactionBodyPrevented",
      "computedFieldsProjectedCleanly",
      "unitObservedAndRewritten",
      "methodsAndBoundArgsEnforced",
      "aroundInnerOrderedAndPatchGuarded",
      "chainAdmissionRefusalsEnforced",
    ],
  },
  reached: (kind, trace) => {
    const pg = trace.find((o) => o.checkpoint === "pglite")?.value as
      | Record<string, unknown>
      | undefined;
    if (!pg) return [];
    if (
      kind === "soft-delete-restricts-live-children" &&
      pg.retained === true &&
      Array.isArray(pg.refusals) &&
      pg.refusals.length === 2
    )
      return ["restrictHonorsLiveChildren"];
    if (
      kind === "transaction-refusal-before-body" &&
      pg.refused === true &&
      pg.entered === false
    )
      return ["transactionBodyPrevented"];
    if (
      kind === "fields-computed-needs-and-projection" &&
      pg.defaultSummary === "Hello[sec-1]" &&
      pg.selectHasNoLeakedNeeds === true
    ) {
      return ["computedFieldsProjectedCleanly"];
    }
    if (
      kind === "unit-observation-and-statement-rewrite" &&
      pg.sawOperationUnit === true &&
      pg.sawRewrittenMarker === true
    ) {
      return ["unitObservedAndRewritten"];
    }
    if (
      kind === "methods-modelMethods-and-bound-args" &&
      pg.boundViaMethodOk === "bound-tag" &&
      pg.directBoundArgRefused === true
    ) {
      return ["methodsAndBoundArgsEnforced"];
    }
    if (
      kind === "around-inner-nesting-and-call-patch-refusals" &&
      pg.shapeKeyPatchRefused === true &&
      pg.argKeyPatchRefused === true
    ) {
      return ["aroundInnerOrderedAndPatchGuarded"];
    }
    if (
      kind === "chain-duplicate-and-unknown-model-refusals" &&
      pg.duplicateExtNameRefused === true &&
      pg.duplicateArgNameRefused === true &&
      pg.invalidMarkerRefused === true &&
      pg.invalidDeclarationRefused === true &&
      pg.callableRefused === true
    ) {
      return ["chainAdmissionRefusalsEnforced"];
    }
    return [];
  },
  label: (c) => c,
  model: expectedExtensionPrimitive,
  driver: async (kind, observe) => {
    try {
      // Start the same protocol on an isolated synchronous connection.
      // A stalled call on the shared PGlite handle would also stall cleanup.
      if (
        kind === "transaction-refusal-before-body" ||
        kind === "fields-computed-needs-and-projection"
      ) {
        const probe = await localSettlement(
          kind === "transaction-refusal-before-body" ? kind : "missing-text-key"
        );
        if (probe.outcome === "pending") {
          observe("pending", probe);
          return;
        }
      }
      const { pgBase, sqBase } = await ensureComposedEnv();
      for (const [label, base] of [
        ["pglite", pgBase],
        ["sqlite3", sqBase],
      ] as const) {
        await base.post.deleteMany();
        await base.organization.upsert({
          where: { id: "a" },
          create: { id: "a" },
          update: {},
        });
        if (kind === "transaction-refusal-before-body") {
          const refusal = new Error("stop after opening");
          let entered = false;
          let refused = false;
          let ran: unknown;
          const guarded = base.$extends(
            extension(
              "transaction-gate",
              unit(
                async (u) => {
                  ran = await runInTransaction(u, sql`SELECT 1 AS one`);
                  throw refusal;
                },
                ["transaction"]
              )
            )
          );
          try {
            await guarded.$transaction(async () => {
              entered = true;
            });
          } catch (error) {
            if (error !== refusal) throw error;
            refused = true;
          }
          observe(label, { refused, entered, ran });
          continue;
        }
        if (kind === "soft-delete-restricts-live-children") {
          await base.organization.deleteMany();
          await base.organization.createMany({
            data: [{ id: "a" }, { id: "free" }],
          });
          await base.post.create({
            data: {
              id: "live",
              tenantId: "a",
              ownerId: "alice",
              published: true,
              score: 1,
              secret: "s",
              editorRole: "editor",
              rank: "11",
            },
          });
          const parentOnly = base.$extends(
            softDelete({ models: { organization: { deletedAt: "deletedAt" } } })
          );
          const both = base.$extends(
            softDelete({
              models: {
                organization: { deletedAt: "deletedAt" },
                post: { deletedAt: "deletedAt" },
              },
            })
          );
          const refusals: string[] = [];
          for (const operation of ["delete", "deleteMany"]) {
            try {
              if (operation === "delete")
                await parentOnly.organization.delete({ where: { id: "a" } });
              else await both.organization.deleteMany({});
            } catch (error) {
              if (
                !(
                  error instanceof ForeignKeyError &&
                  error.code === VibORMErrorCode.FOREIGN_KEY_CONSTRAINT &&
                  error.meta.model === "organization" &&
                  error.meta.operation === operation
                )
              )
                throw error;
              refusals.push(operation);
            }
          }
          const live = async () =>
            (await both.organization.findMany({ orderBy: { id: "asc" } })).map(
              (row) => row.id
            );
          const liveAfterRefusal = await live();
          if (refusals.length !== 2) {
            observe(label, { refusals, liveAfterRefusal });
            continue;
          }
          await both.post.delete({ where: { id: "live" } });
          await both.organization.delete({ where: { id: "a" } });
          const retained = await base.organization.findUnique({
            where: { id: "a" },
            include: { posts: true },
          });
          observe(label, {
            refusals,
            liveAfterRefusal,
            liveAfterDelete: await live(),
            retained:
              retained?.deletedAt instanceof Date &&
              retained.posts.length === 1 &&
              retained.posts[0]?.deletedAt instanceof Date,
          });
          continue;
        }
        if (kind === "fields-computed-needs-and-projection") {
          const ext = base.$extends(
            extension(
              "ext-fields-omit",
              defaults({ post: { fields: { secret: omitted } } }),
              fields({
                post: {
                  summary: {
                    needs: { ownerId: true, secret: true },
                    compute: (r) => `${r.ownerId}[${r.secret}]`,
                  },
                },
              })
            )
          );
          await base.post.create({
            data: {
              id: "ep1",
              tenantId: "a",
              ownerId: "Hello",
              published: true,
              score: 10,
              secret: "sec-1",
              editorRole: "editor",
              rank: "11",
              deletedAt: null,
            },
          });
          const full = (await ext.post.findUnique({
            where: { id: "ep1" },
          })) as unknown as Record<string, unknown>;
          const narrow = (await ext.post.findUnique({
            where: { id: "ep1" },
            select: { id: true, summary: true },
          })) as unknown as Record<string, unknown>;
          const nested = await ext.organization.findUnique({
            where: { id: "a" },
            select: { posts: true },
          });
          let statementCount = 0;
          const counted = ext.$extends(
            extension(
              "read-counter",
              unit(
                (_u, next) => {
                  statementCount++;
                  return next();
                },
                ["statement"]
              )
            )
          );
          const concurrent = await Promise.all(
            ["ep1", "missing", "ep1"].map((id) =>
              counted.post.findUnique({
                where: { id },
                select: { summary: true },
              })
            )
          );
          observe(label, {
            nested: {
              posts: nested?.posts.map((row) => ({
                id: row.id,
                summary: "summary" in row ? row.summary : undefined,
                leaked: "secret" in row,
              })),
            },
            concurrent: concurrent.map((row) =>
              row === null ? null : { ...row }
            ),
            reads: statementCount,
            defaultSummary: full.summary,
            defaultHasSecret: "secret" in full,
            selectOnlySummary: { id: narrow.id, summary: narrow.summary },
            selectHasNoLeakedNeeds: !(
              "ownerId" in narrow || "secret" in narrow
            ),
          });
          continue;
        }

        if (kind === "unit-observation-and-statement-rewrite") {
          const noted: boolean[] = [];
          let facts: readonly unknown[] = [];
          let sawOperationUnit = false;
          let sawStatementUnit = false;
          let sawRewrittenMarker = false;
          let sawParamSnapshot = false;
          const ext = base
            .$extends(
              extension(
                "ext-rw",
                unit(
                  (u, next) => next(sql`${statement(u)} /* oracle-rw */`),
                  undefined,
                  { rewrites: true }
                )
              )
            )
            .$extends(
              extension(
                "ext-obs",
                unit(
                  async (u, next) => {
                    if (u.kind === "operation") {
                      sawOperationUnit = true;
                      noted.push(note(u, "start"), note(u, u.operation));
                      const end = await next();
                      noted.push(note(u, "late"));
                      facts = [...notes(u)];
                      return end;
                    }
                    if (u.kind === "statement") {
                      sawStatementUnit = true;
                      const sqlText = text(u) ?? "";
                      if (sqlText.includes("/* oracle-rw */")) {
                        sawRewrittenMarker = true;
                      }
                      const params = parameters(u);
                      if (Array.isArray(params) && params.includes("ep2")) {
                        sawParamSnapshot = true;
                      }
                    }
                    return next();
                  },
                  ["operation", "statement"]
                )
              )
            );
          await base.post.create({
            data: {
              id: "ep2",
              tenantId: "a",
              ownerId: "Rewritten",
              published: true,
              score: 20,
              secret: "s",
              editorRole: "editor",
              rank: "11",
              deletedAt: null,
            },
          });
          const row = await ext.post.findUnique({ where: { id: "ep2" } });
          observe(label, {
            noted,
            facts,
            sawOperationUnit,
            sawStatementUnit,
            sawRewrittenMarker,
            sawParamSnapshot,
            returnedTitle: row?.ownerId ?? null,
          });
          continue;
        }

        if (kind === "methods-modelMethods-and-bound-args") {
          let capturedTag: unknown = null;
          const ext = base.$extends(
            extension(
              "ext-methods-bound",
              args({ tag: bound(v.string()) }),
              call((c) => {
                if (c.values.tag !== undefined) capturedTag = c.values.tag;
              }, target(reads)),
              methods((scope) => ({
                $ping: () => "pong",
                $withTag: (t: string) => scope.$bind({ tag: t }),
              })),
              modelMethods((scope) => ({
                post: {
                  async countMine() {
                    const rows = await scope.post.findMany();
                    return rows.length;
                  },
                },
              }))
            )
          );
          await base.post.create({
            data: {
              id: "ep3",
              tenantId: "a",
              ownerId: "Bound",
              published: true,
              score: 30,
              secret: "s",
              editorRole: "editor",
              rank: "11",
              deletedAt: null,
            },
          });
          const clientMethodOk = ext.$ping();
          const boundClient = ext.$withTag("bound-tag") as typeof ext;
          const modelMethodCount = await boundClient.post.countMine();
          let directBoundArgRefused = false;
          try {
            await (
              ext.post.findMany as unknown as (a: unknown) => Promise<unknown>
            )({ tag: "forged" });
          } catch (error) {
            if (
              !(
                error instanceof ValidationError &&
                error.code === VibORMErrorCode.VALIDATION_FAILED &&
                error.issues.some((issue) => issue.path === "tag")
              )
            )
              throw error;
            directBoundArgRefused = true;
          }
          observe(label, {
            clientMethodOk,
            modelMethodCount,
            boundViaMethodOk: capturedTag,
            directBoundArgRefused,
          });
          continue;
        }

        if (kind === "around-inner-nesting-and-call-patch-refusals") {
          const order: string[] = [];
          const ext = base
            .$extends(
              extension(
                "ext-inner-first",
                around(
                  () => async (run) => {
                    order.push("inner:before");
                    const res = await run();
                    order.push("inner:after");
                    return res;
                  },
                  target(reads),
                  { inner: true }
                )
              )
            )
            .$extends(
              extension(
                "ext-outer-second",
                around(
                  () => async (run) => {
                    order.push("outer:before");
                    const res = await run();
                    order.push("outer:after");
                    return res;
                  },
                  target(reads)
                )
              )
            )
            .$extends(
              extension(
                "ext-patch",
                args({ marker: accepts(v.string()) }),
                call((c) => {
                  if (c.operation === "create") {
                    c.set({
                      data: {
                        ...(c.args.data as Record<string, unknown>),
                        ownerId: "Patched!",
                      },
                    });
                  }
                })
              )
            );
          const created = await ext.post.create({
            data: {
              id: "ep4",
              tenantId: "a",
              ownerId: "Raw",
              published: true,
              score: 40,
              secret: "s",
              editorRole: "editor",
              rank: "11",
              deletedAt: null,
            },
          });
          await ext.post.findUnique({ where: { id: "ep4" } });

          let shapeKeyPatchRefused = false;
          try {
            const badShape = base.$extends(
              extension(
                "ext-bad-shape",
                call((c) => {
                  c.set({ select: { id: true } } as never);
                }, target(reads))
              )
            );
            await badShape.post.findMany();
          } catch (error) {
            if (
              !(
                error instanceof QueryError &&
                error.code === VibORMErrorCode.QUERY_FAILED &&
                error.message.includes('set "select"')
              )
            )
              throw error;
            shapeKeyPatchRefused = true;
          }

          let argKeyPatchRefused = false;
          try {
            const badArg = base.$extends(
              extension(
                "ext-bad-arg",
                args({ tag: accepts(v.string()) }),
                call((c) => {
                  c.set({ tag: "hijack" });
                }, target(reads))
              )
            );
            await badArg.post.findMany();
          } catch (error) {
            if (
              !(
                error instanceof QueryError &&
                error.code === VibORMErrorCode.QUERY_FAILED &&
                error.message.includes('set argument "tag"')
              )
            )
              throw error;
            argKeyPatchRefused = true;
          }

          observe(label, {
            order,
            patchedTitle: created.ownerId,
            shapeKeyPatchRefused,
            argKeyPatchRefused,
          });
          continue;
        }

        // chain-duplicate-and-unknown-model-refusals
        let invalidMarkerRefused = false;
        try {
          Reflect.apply(base.$extends, base, [
            Reflect.apply(softDelete, undefined, [
              { models: { post: { deletedAt: "secret" } } },
            ]),
          ]);
        } catch (error) {
          if (
            !(
              error instanceof ClientInitializationError &&
              error.code === VibORMErrorCode.CLIENT_INITIALIZATION
            )
          )
            throw error;
          invalidMarkerRefused = error.message.includes(
            "post.secret must be a nullable DateTime field"
          );
        }
        let invalidDeclarationRefused = false;
        try {
          Reflect.apply(args, undefined, [{ tenant: null }]);
        } catch (error) {
          if (
            !(
              error instanceof TypeError &&
              error.message.includes('Argument "tenant" is declared with oneOf')
            )
          )
            throw error;
          invalidDeclarationRefused = true;
        }
        let callableRefused = false;
        try {
          const callable = Object.setPrototypeOf(
            () => undefined,
            extension("callable")
          );
          Reflect.apply(base.$extends, base, [callable]);
        } catch (error) {
          if (
            !(
              error instanceof ClientInitializationError &&
              error.code === VibORMErrorCode.CLIENT_INITIALIZATION &&
              error.message === "$extends requires an extension."
            )
          )
            throw error;
          callableRefused = true;
        }
        let duplicateExtNameRefused = false;
        try {
          base
            .$extends(
              extension(
                "dup-name",
                call(() => undefined)
              )
            )
            .$extends(
              extension(
                "dup-name",
                call(() => undefined)
              )
            );
        } catch (error) {
          if (
            !(
              error instanceof ClientInitializationError &&
              error.message.includes('"dup-name" is already present')
            )
          )
            throw error;
          duplicateExtNameRefused = true;
        }

        let duplicateArgNameRefused = false;
        try {
          base
            .$extends(extension("a1", args({ shared: accepts(v.string()) })))
            .$extends(extension("a2", args({ shared: accepts(v.string()) })));
        } catch (error) {
          if (
            !(
              error instanceof ClientInitializationError &&
              error.message.includes('declares argument "shared"')
            )
          )
            throw error;
          duplicateArgNameRefused = true;
        }

        let unknownModelDefaultsRefused = false;
        try {
          base.$extends(
            extension(
              "bad-model",
              defaults({
                nope: { fields: { x: omitted } },
              } as never)
            )
          );
        } catch (error) {
          if (
            !(
              error instanceof ClientInitializationError &&
              error.message.includes('unknown model "nope"')
            )
          )
            throw error;
          unknownModelDefaultsRefused = true;
        }

        observe(label, {
          invalidMarkerRefused,
          invalidDeclarationRefused,
          callableRefused,
          duplicateExtNameRefused,
          duplicateArgNameRefused,
          unknownModelDefaultsRefused,
        });
      }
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
    const pending = observations.find((o) => o.checkpoint === "pending");
    if (pending) {
      return violation(
        "pending",
        `unfinished local operation ${JSON.stringify(pending.value)}`,
        "extension primitives match contract"
      );
    }
    const err = observations.find((o) => o.checkpoint === "error")?.value;
    if (err !== undefined) {
      return violation(
        "error",
        `extension primitives oracle failed: ${String(err)}`,
        "extension primitives match contract"
      );
    }
    for (const label of ["pglite", "sqlite3"] as const) {
      const actual = observations.find((o) => o.checkpoint === label)?.value;
      const diff = differs(
        label,
        `${label} extension primitives match contract`,
        actual,
        expected
      );
      if (diff) return diff;
    }
    return pass;
  },
  calibrations: [
    {
      name: "a restricted bulk delete must keep the unreferenced sibling live",
      law: "pglite extension primitives match contract",
      history: { enumerated: "soft-delete-restricts-live-children" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "pglite"
            ? {
                ...o,
                value: {
                  ...(typeof o.value === "object" ? o.value : {}),
                  liveAfterRefusal: ["a"],
                },
              }
            : o
        ),
    },
    {
      name: "rejects wrong around { inner: true } execution order",
      law: "pglite extension primitives match contract",
      history: { enumerated: "around-inner-nesting-and-call-patch-refusals" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "pglite"
            ? {
                ...o,
                value: {
                  ...(o.value as Record<string, unknown>),
                  order: [
                    "inner:before",
                    "outer:before",
                    "outer:after",
                    "inner:after",
                  ],
                },
              }
            : o
        ),
    },
  ],
});

oracleProperty<"forward" | "refuse", unknown>({
  id: "viborm.extensions.native-batch-attribution",
  law: {
    statement:
      "A native batch presents each member's model and operation in order. A rewrite that skips next() names the responsible extension and prevents every send.",
    authority:
      "AGENTS.md Rule 6, The life of a call. docs/content/docs/extensions/create.mdx, unit and statements.",
    limits:
      "Two logical operations on a batch-only SQLite3 fixture. No remote transport or ambiguous commit.",
  },
  owns: [
    "src/extensions/observation.ts",
    "src/extensions/statement.ts",
    "src/extensions/unit-words.ts",
  ],
  histories: {
    enumerated: ["forward", "refuse"],
    states: ["membersAttributed", "rewriteRefused"],
  },
  reached: (kind, trace) =>
    trace.some(
      (o) =>
        o.checkpoint === "batch" &&
        !differs(
          "batch",
          "native batch attribution",
          o.value,
          batchExpected(kind)
        )
    )
      ? [kind === "forward" ? "membersAttributed" : "rewriteRefused"]
      : [],
  label: (kind) => kind,
  model: batchExpected,
  driver: async (kind, observe) => {
    const item = s.model({ id: s.int().id() });
    const base = createClient({
      schema: { item },
      driver: createBatchOnlySQLite3Driver(),
    });
    try {
      await push(base);
      const sends: unknown[] = [];
      const db = base.$extends(
        extension(
          "batch-guard",
          unit(
            (u, next) =>
              kind === "refuse" && u.operation === "count"
                ? undefined
                : next(statement(u)),
            ["statement"],
            { rewrites: true }
          ),
          unit(
            (u, next) => {
              sends.push(
                statements(u)?.map((member) => [member.model, member.operation])
              );
              return next();
            },
            ["statement"]
          )
        )
      );
      let refusal: string | null = null;
      try {
        await db.$transaction([
          db.item.create({ data: { id: 1 } }),
          db.item.count(),
        ]);
      } catch (error) {
        if (
          !(
            error instanceof QueryError &&
            error.code === VibORMErrorCode.QUERY_FAILED
          )
        )
          throw error;
        refusal = error.message;
      }
      observe("batch", { sends, refusal, rows: await base.item.count() });
    } finally {
      await base.$disconnect();
    }
  },
  check: (_kind, trace, expected) =>
    differs(
      "batch",
      "native batch attribution",
      trace.find((o) => o.checkpoint === "batch")?.value,
      expected
    ) ?? pass,
  calibrations: [
    {
      name: "the refusing rewrite must be named",
      law: "native batch attribution",
      history: { enumerated: "refuse" },
      corrupt: (trace) =>
        trace.map((o) => ({
          ...o,
          value: {
            ...(typeof o.value === "object" ? o.value : {}),
            refusal: "wrong extension",
          },
        })),
    },
  ],
});

function batchExpected(kind: "forward" | "refuse") {
  return kind === "forward"
    ? {
        sends: [
          [
            ["item", "create"],
            ["item", "count"],
          ],
        ],
        refusal: null,
        rows: 1,
      }
    : {
        sends: [],
        refusal:
          'Extension "batch-guard" unit() for statement settled without calling next().',
        rows: 0,
      };
}

// Both targets have the same key. Swapping the discriminator or reusing the
// previous actor's cache entry changes one visible arm and one hidden arm.
const visibleToAlice = [
  { id: "a", subject: { type: "author", data: { id: "same" } } },
  { id: "p", subject: null },
];
const visibleToBob = [
  { id: "a", subject: null },
  { id: "p", subject: { type: "post", data: { id: "same" } } },
];

function variantMismatch(
  actor: string,
  tombstoned: boolean,
  onlyDeleted: boolean,
  rows: unknown
) {
  const visible = actor === "alice" ? visibleToAlice : visibleToBob;
  return differs(
    "notes",
    "note visibility and variant identity",
    rows,
    tombstoned === onlyDeleted ? visible : []
  );
}

test("variant oracle rejects excess access, another actor's hit, a swapped arm and a stale live result", () => {
  expect(
    variantMismatch("alice", false, false, visibleToAlice)
  ).toBeUndefined();
  for (const fault of [
    // Keep every granted row and disclose the other owner's subject too.
    variantMismatch("alice", false, false, [
      visibleToAlice[0],
      visibleToBob[1],
    ]),
    variantMismatch("alice", false, false, visibleToBob),
    variantMismatch("alice", false, false, [
      { id: "a", subject: visibleToBob[1]!.subject },
      { id: "p", subject: null },
    ]),
    variantMismatch("alice", true, false, visibleToAlice),
  ])
    expect(fault).toBeDefined();
});

test.each([
  "sqlite",
  "pg",
])("%s preserves actor-specific variants across cached soft-delete transactions", async (dialect) => {
  const author = s.model({ id: s.string().id(), owner: s.string() });
  const article = s.model({ id: s.string().id(), owner: s.string() });
  const note = s.model({
    id: s.string().id(),
    deletedAt: s.dateTime().nullable(),
    subject: s.toOne({ author: () => author, post: () => article }),
  });
  const schema = { author, post: article, note };
  const pg = dialect === "pg" ? (sharedPg ??= openTestPGlite()) : undefined;
  const namespace = "variant_matrix";
  await pg?.exec(`CREATE SCHEMA "${namespace}"`);
  const driver = pg
    ? new PGliteDriver({ client: pg, namespace })
    : new SQLite3Driver();
  const base = createClient({ schema, driver });
  const memory = new MemoryCache();
  try {
    await push(base);
    await base.note.create({
      data: {
        id: "a",
        subject: {
          create: { type: "author", data: { id: "same", owner: "alice" } },
        },
      },
    });
    await base.note.create({
      data: {
        id: "p",
        subject: {
          create: { type: "post", data: { id: "same", owner: "bob" } },
        },
      },
    });
    let statements = 0;
    const db = base
      .$extends(softDelete({ models: { note: { deletedAt: "deletedAt" } } }))
      .$extends(
        permissions({
          actor: v.object({ user: v.string() }),
          cache: "allow",
          models: {
            note: { read: true, delete: true },
            author: { read: { owner: { actor: "user" } } },
            post: { read: { owner: { actor: "user" } } },
          },
        })
      )
      .$extends(
        extension(
          "meter",
          unit(
            async (_u, next) => {
              statements += 1;
              return next();
            },
            ["statement"]
          )
        )
      )
      .$extends(cache({ driver: memory }));
    const shape = {
      orderBy: { id: "asc" },
      select: {
        id: true,
        subject: {
          author: { select: { id: true } },
          post: { select: { id: true } },
        },
      },
    } as const;
    const ttl = 60_000;
    const actors = ["alice", "bob"];
    const variants: Witness[] = [];
    const transactions: Witness[] = [];
    const probe = async (phase: "warm" | "commit" | "rollback") => {
      for (const user of actors) {
        const reader = db.$as({ user });
        for (const view of ["live", "only"]) {
          const args =
            view === "only" ? { ...shape, deleted: "only" as const } : shape;
          // Rollback preserves the warm entry. A commit must evict it.
          for (const path of [
            "direct",
            phase === "rollback" ? "hit" : "miss",
            "hit",
          ]) {
            const before = statements;
            const rows =
              path === "direct"
                ? await reader.note.findMany(args)
                : await reader.$withCache({ ttl }).note.findMany(args);
            const label = [phase, user, view, path].join("/");
            expect(
              variantMismatch(user, phase === "commit", view === "only", rows),
              label
            ).toBeUndefined();
            expect(statements === before, label).toBe(path === "hit");
            if (phase === "warm") continue;
            if (path !== "miss") transactions.push([phase, view, path]);
            if (path === "direct" || path === "hit") {
              for (const row of rows) variants.push([user, row.id, path]);
            }
          }
        }
      }
    };
    await probe("warm");
    for (const outcome of ["rollback", "commit"] as const) {
      const rollback = new Error("rollback after checking tombstones");
      let aborted = false;
      try {
        await db.$as({ user: "alice" }).$transaction(async (tx) => {
          expect(await tx.note.deleteMany({})).toEqual({ count: 2 });
          const before = statements;
          const rows = await tx.note.findMany({ ...shape, deleted: "only" });
          expect(variantMismatch("alice", true, true, rows)).toBeUndefined();
          expect(statements).toBeGreaterThan(before);
          if (outcome === "rollback") throw rollback;
        });
      } catch (error) {
        if (error !== rollback) throw error;
        aborted = true;
      }
      expect(aborted).toBe(outcome === "rollback");
      expect(
        await base.note.findMany({
          orderBy: { id: "asc" },
          select: { id: true, deletedAt: true },
        })
      ).toEqual(
        ["a", "p"].map((id) => ({
          id,
          deletedAt: aborted ? null : expect.any(Date),
        }))
      );
      await probe(outcome);
      expect(
        missingCombinations([actors, ["a", "p"], ["direct", "hit"]], variants, [
          ["alice", "p", "hit"],
          ["bob", "a", "hit"],
        ])
      ).toEqual([]);
      variants.length = 0;
    }
    expect(
      missingCombinations(
        [
          ["rollback", "commit"],
          ["live", "only"],
          ["direct", "hit"],
        ],
        transactions,
        [
          ["rollback", "only", "hit"],
          ["commit", "live", "hit"],
        ]
      )
    ).toEqual([]);
  } finally {
    await memory.disconnect();
    await base.$disconnect();
    await pg?.exec(`DROP SCHEMA "${namespace}" CASCADE`);
  }
});
