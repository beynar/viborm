import { MemoryCache } from "@cache/drivers/memory";
import { cache } from "@cache/extension";
import { createClient } from "@client/client";
import { defaultOmit } from "@client/default-omit-extension";
import { PGliteDriver } from "@drivers/pglite";
import { SQLite3Driver } from "@drivers/sqlite3";
import { accepts, args, bound } from "@extensions/args";
import { around, call } from "@extensions/call";
import { defaults, omitted } from "@extensions/defaults";
import { extension } from "@extensions/extension";
import { fields } from "@extensions/fields";
import { methods, modelMethods } from "@extensions/methods-part";
import { reads, target } from "@extensions/on";
import { unit } from "@extensions/unit";
import { parameters, statement, text } from "@extensions/unit-words";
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
  closeTestPGlite,
  openTestPGlite,
} from "@tests/fixtures/pglite-lifecycle";
import { v } from "@validation";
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
  id: s.string().id(),
  posts: s.toMany(() => post),
});

const post = s.model({
  id: s.string().id(),
  tenantId: s.string(),
  organization: s
    .toOne(() => organization)
    .fields("tenantId")
    .references("id"),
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
  /** Visible order sequence within tenant (independent of internal rank string). */
  orderPos: number;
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
      orderPos: 0,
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
      orderPos: 1,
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
      orderPos: 2,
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
      orderPos: 3,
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
      orderPos: 0,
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
      orderPos: 1,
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
      orderPos: 2,
    },
  ];
  return new Map(rows.map((r) => [r.id, r]));
}

function clonePosts(m: Map<string, ModelPost>): Map<string, ModelPost> {
  return new Map([...m.entries()].map(([k, v]) => [k, { ...v }]));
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

  const model = clonePosts(initialPosts());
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

      // Model parity on visible IDs & scores
      const expectedIds = [...model.values()]
        .filter((p) => !p.deleted && p.tenantId === actor.tenantId)
        .map((p) => p.id)
        .sort();
      const actualIds = uncachedRows.map((r) => String(r.id)).sort();
      if (JSON.stringify(actualIds) !== JSON.stringify(expectedIds)) {
        return `${dialect} ${stepLabel}: visible IDs mismatch for tenant ${actor.tenantId} (expected=${JSON.stringify(expectedIds)}, got=${JSON.stringify(actualIds)})`;
      }
    }
    return null;
  };

  for (let i = 0; i < commands.length; i++) {
    const cmd = commands[i]!;
    const hooksBefore = hooks.length;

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
        } catch {
          liveOk = false;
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
            orderPos: model.size,
          });
          // Hook must have fired exactly once with this ID
          if (hooks.length !== hooksBefore + 1) {
            return {
              failure: `${dialect} step ${i} (createPost): expected 1 on() hook, got ${hooks.length - hooksBefore}`,
              stepOutcomes,
              totalHooksFired: hooks.length,
            };
          }
        } else if (hooks.length !== hooksBefore) {
          return {
            failure: `${dialect} step ${i} (createPost): on() hook fired on refused create!`,
            stepOutcomes,
            totalHooksFired: hooks.length,
          };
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
        } catch {
          liveOk = false;
        }
        stepOutcomes.push(liveOk);
        if (liveOk !== expectedOk) {
          return {
            failure: `${dialect} step ${i} (updatePost ${cmd.id}): expected ok=${String(expectedOk)}, got ${String(liveOk)}`,
            stepOutcomes,
            totalHooksFired: hooks.length,
          };
        }
        if (liveOk && existing) {
          if (updatedRow && "secret" in updatedRow) {
            return {
              failure: `${dialect} step ${i} (updatePost): defaultOmit leaked 'secret'`,
              stepOutcomes,
              totalHooksFired: hooks.length,
            };
          }
          existing.score = cmd.score;
          existing.published = cmd.published;
          if (hooks.length !== hooksBefore + 1) {
            return {
              failure: `${dialect} step ${i} (updatePost): expected 1 on() hook, got ${hooks.length - hooksBefore}`,
              stepOutcomes,
              totalHooksFired: hooks.length,
            };
          }
        } else if (hooks.length !== hooksBefore) {
          return {
            failure: `${dialect} step ${i} (updatePost): on() hook fired on refused update!`,
            stepOutcomes,
            totalHooksFired: hooks.length,
          };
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
        } catch {
          liveOk = false;
        }
        stepOutcomes.push(liveOk);
        if (liveOk !== expectedOk) {
          return {
            failure: `${dialect} step ${i} (softDeletePost ${cmd.id}): expected ok=${String(expectedOk)}, got ${String(liveOk)}`,
            stepOutcomes,
            totalHooksFired: hooks.length,
          };
        }
        if (liveOk && existing) {
          existing.deleted = true;
          if (hooks.length !== hooksBefore + 1) {
            return {
              failure: `${dialect} step ${i} (softDeletePost): expected 1 on() hook, got ${hooks.length - hooksBefore}`,
              stepOutcomes,
              totalHooksFired: hooks.length,
            };
          }
        } else if (hooks.length !== hooksBefore) {
          return {
            failure: `${dialect} step ${i} (softDeletePost): on() hook fired on refused delete!`,
            stepOutcomes,
            totalHooksFired: hooks.length,
          };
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
        } catch {
          liveOk = false;
        }
        stepOutcomes.push(liveOk);
        if (liveOk !== expectedOk) {
          return {
            failure: `${dialect} step ${i} (movePost ${cmd.id} ${cmd.position} ${cmd.anchorId}): expected ok=${String(expectedOk)}, got ${String(liveOk)}`,
            stepOutcomes,
            totalHooksFired: hooks.length,
          };
        }
        if (!liveOk && hooks.length !== hooksBefore) {
          return {
            failure: `${dialect} step ${i} (movePost): on() hook fired on refused move!`,
            stepOutcomes,
            totalHooksFired: hooks.length,
          };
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
        let rolledBack = false;
        let updatedInsideTx = false;
        try {
          await asActor(cached, cmd.actorIdx, 0).$transaction(async (tx) => {
            if (canEdit) {
              await tx.post.update({
                where: { id: cmd.id },
                data: { score: cmd.score },
              });
              updatedInsideTx = true;
            }
            throw new Error("deliberate-composed-rollback");
          });
        } catch {
          rolledBack = true;
        }
        if (rolledBack && updatedInsideTx) {
          wroteAndRolledBackSteps.push(i);
        }
        stepOutcomes.push(rolledBack);
        // Law 2: rolled-back transaction MUST NOT fire any `on()` hook!
        if (hooks.length !== hooksBefore) {
          return {
            failure: `${dialect} step ${i} (rollbackTx): on() hook leaked after transaction rollback!`,
            stepOutcomes,
            totalHooksFired: hooks.length,
            wroteAndRolledBackSteps,
          };
        }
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
    wroteAndRolledBackSteps,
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
      "Under the composed stack (`permissions` + `softDelete` + `defaultOmit` + `ordering` + `cache` + `on` + multi-actor `findUnique` batching) on PGlite and SQLite3: cached === uncached per actor; caller results omit secrets and tombstones, hooks include only permitted secrets and report soft deletes as tombstone updates; hooks fire strictly on durable commits; batched `findUnique` === unbatched; and soft-delete tombstones never break `ordering` (`append` / `move`).",
    authority:
      "src/permissions/, src/soft-delete/, src/ordering/, src/cache/, src/on/ & src/query-engine/find-unique-batch.ts",
    limits: "Uses MemoryCache and deterministic single-process execution.",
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
      const ok = pg.stepOutcomes[i] === true;
      if (!ok) {
        observe("reach", "permissionDeniedWrite");
        continue;
      }
      if (cmd.kind === "readAndBatchProbe") {
        observe("reach", "concurrentMultiActorBatchIsolated");
      } else if (cmd.kind === "createPost" && cmd.tenantId === "b") {
        observe("reach", "appendPastTailTombstone");
      } else if (cmd.kind === "movePost") {
        observe("reach", "orderingMoveAcrossTombstone");
      } else if (cmd.kind === "softDeletePost") {
        observe("reach", "softDeleteInvalidatesCacheAndHooks");
      } else if (
        cmd.kind === "rollbackTx" &&
        pg.wroteAndRolledBackSteps?.includes(i)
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
  | "fields-computed-needs-and-projection"
  | "unit-observation-and-statement-rewrite"
  | "methods-modelMethods-and-bound-args"
  | "around-inner-nesting-and-call-patch-refusals"
  | "chain-duplicate-and-unknown-model-refusals";

const EXTENSION_PRIMITIVE_CASES: readonly ExtensionPrimitiveCase[] = [
  "fields-computed-needs-and-projection",
  "unit-observation-and-statement-rewrite",
  "methods-modelMethods-and-bound-args",
  "around-inner-nesting-and-call-patch-refusals",
  "chain-duplicate-and-unknown-model-refusals",
];

function expectedExtensionPrimitive(kind: ExtensionPrimitiveCase): unknown {
  switch (kind) {
    case "fields-computed-needs-and-projection":
      return {
        defaultSummary: "Hello[sec-1]",
        defaultHasSecret: false,
        selectOnlySummary: { id: "ep1", summary: "Hello[sec-1]" },
        selectHasNoLeakedNeeds: true,
      };
    case "unit-observation-and-statement-rewrite":
      return {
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
      "Core extension primitives (`fields`, `unit` observation & `{ rewrites: true }`, `methods`/`modelMethods`, `bound` args via `$bind`, `around` `{ inner: true }` ordering, `call` `c.set` shape/arg refusals, and chain/defaults admission refusals) behave identically on PGlite and SQLite3.",
    authority:
      "AGENTS.md Rule 6 — extension chain, parts, fields, units, statement rewrites, methods, and argument admission",
    limits:
      "Covers credential-free PGlite and SQLite3 clients over the shared composed-extensions schema.",
  },
  owns: [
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
      pg.duplicateArgNameRefused === true
    ) {
      return ["chainAdmissionRefusalsEnforced"];
    }
    return [];
  },
  label: (c) => c,
  model: expectedExtensionPrimitive,
  driver: async (kind, observe) => {
    try {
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
          observe(label, {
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
                    if (u.kind === "operation") sawOperationUnit = true;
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
          } catch {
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
          } catch {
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
          } catch {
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
        } catch {
          duplicateExtNameRefused = true;
        }

        let duplicateArgNameRefused = false;
        try {
          base
            .$extends(extension("a1", args({ shared: accepts(v.string()) })))
            .$extends(extension("a2", args({ shared: accepts(v.string()) })));
        } catch {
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
        } catch {
          unknownModelDefaultsRefused = true;
        }

        observe(label, {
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
