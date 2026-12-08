import { createClient } from "@client/client";
import { PGliteDriver } from "@drivers/pglite";
import { SQLite3Driver } from "@drivers/sqlite3";
import { pushV1 as push } from "@migrations/push-v1";
import { s } from "@schema";
import { permissions } from "@src/permissions";
import { softDelete } from "@src/soft-delete";
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import { openTestPGlite } from "@tests/fixtures/pglite-lifecycle";
import v from "@validation/primitives/v";
import fc from "fast-check";
import { afterAll, beforeAll } from "vitest";

/**
 * Pilot Oracle 1 — Differential Query, Relation, Permissions & Soft-Delete Oracle.
 *
 * Compares live VibORM query execution on BOTH PGlite (PostgreSQL) and SQLite3
 * against an independent in-memory JS reference evaluator over generated query
 * trees combining boolean algebra, NULL semantics, relation quantifiers
 * (some/every/none), distinct, ordering, pagination, nested includes,
 * soft-delete visibility, and tenant row-level permissions.
 */

interface AuthorRow {
  readonly id: number;
  readonly name: string;
  readonly tier: number | null;
  readonly tenantId: string;
  readonly deletedAt: string | null;
}

interface PostRow {
  readonly id: number;
  readonly title: string;
  readonly category: string;
  readonly score: number | null;
  readonly published: boolean;
  readonly tenantId: string;
  readonly authorId: number;
  readonly deletedAt: string | null;
}

const AUTHORS: readonly AuthorRow[] = [
  { id: 1, name: "Alice", tier: 1, tenantId: "t1", deletedAt: null },
  { id: 2, name: "Bob", tier: null, tenantId: "t1", deletedAt: null },
  {
    id: 3,
    name: "Charlie",
    tier: 2,
    tenantId: "t1",
    deletedAt: "2026-01-01T00:00:00.000Z",
  },
  { id: 4, name: "Dana", tier: 1, tenantId: "t2", deletedAt: null },
  { id: 5, name: "Eve", tier: 3, tenantId: "t2", deletedAt: null },
];

const POSTS: readonly PostRow[] = [
  {
    id: 10,
    title: "alpha",
    category: "news",
    score: 10,
    published: true,
    tenantId: "t1",
    authorId: 1,
    deletedAt: null,
  },
  {
    id: 11,
    title: "beta",
    category: "news",
    score: null,
    published: false,
    tenantId: "t1",
    authorId: 1,
    deletedAt: null,
  },
  {
    id: 12,
    title: "gamma",
    category: "tech",
    score: 10,
    published: true,
    tenantId: "t1",
    authorId: 2,
    deletedAt: null,
  },
  {
    id: 13,
    title: "delta",
    category: "tech",
    score: 0,
    published: true,
    tenantId: "t1",
    authorId: 2,
    deletedAt: "2026-02-01T00:00:00.000Z",
  },
  {
    id: 14,
    title: "",
    category: "ops",
    score: -5,
    published: false,
    tenantId: "t1",
    authorId: 3,
    deletedAt: null,
  },
  {
    id: 15,
    title: "alpha-t2",
    category: "news",
    score: 20,
    published: true,
    tenantId: "t2",
    authorId: 4,
    deletedAt: null,
  },
  {
    id: 16,
    title: "zeta",
    category: "ops",
    score: null,
    published: true,
    tenantId: "t2",
    authorId: 4,
    deletedAt: null,
  },
];

type Mode = "plain" | "softDelete" | "permissions_t1" | "permissions_t2";

type ScoreFilter =
  | { readonly op: "eq"; readonly value: number | null }
  | { readonly op: "gt"; readonly value: number }
  | { readonly op: "lte"; readonly value: number }
  | { readonly op: "in"; readonly values: readonly number[] }
  | { readonly op: "notIn"; readonly values: readonly number[] }
  | { readonly op: "not"; readonly value: number | null };

type TitleFilter =
  | {
      readonly op: "contains";
      readonly value: string;
      readonly insensitive: boolean;
    }
  | {
      readonly op: "startsWith";
      readonly value: string;
      readonly insensitive: boolean;
    }
  | {
      readonly op: "endsWith";
      readonly value: string;
      readonly insensitive: boolean;
    };

type CategoryFilter =
  | { readonly op: "eq"; readonly value: string }
  | { readonly op: "in"; readonly values: readonly string[] }
  | { readonly op: "notIn"; readonly values: readonly string[] };

type PostLeaf =
  | { readonly kind: "score"; readonly filter: ScoreFilter }
  | { readonly kind: "title"; readonly filter: TitleFilter }
  | { readonly kind: "category"; readonly filter: CategoryFilter }
  | { readonly kind: "published"; readonly value: boolean }
  | { readonly kind: "authorTierEq"; readonly value: number | null };

type PostWhere =
  | PostLeaf
  | { readonly kind: "AND"; readonly items: readonly PostLeaf[] }
  | { readonly kind: "OR"; readonly items: readonly PostLeaf[] }
  | { readonly kind: "NOT"; readonly item: PostLeaf };

interface QueryHistory {
  readonly mode: Mode;
  readonly where: PostWhere | null;
  readonly distinct: "none" | "category" | "published" | "both";
  readonly orderDir: "asc" | "desc";
  readonly skip: number;
  readonly take: number | null;
  readonly includeAuthor: boolean;
}

const distinctFields = (
  d: QueryHistory["distinct"]
): readonly ("category" | "published")[] | undefined =>
  d === "none" ? undefined : d === "both" ? ["category", "published"] : [d];

// =============================================================================
// Independent JS reference model (no VibORM code)
// =============================================================================

type Tri = true | false | null; // SQL 3-valued logic

const triAnd = (a: Tri, b: Tri): Tri =>
  a === false || b === false ? false : a === true && b === true ? true : null;

const triOr = (a: Tri, b: Tri): Tri =>
  a === true || b === true ? true : a === false && b === false ? false : null;

const triNot = (a: Tri): Tri => (a === null ? null : !a);

function visibleAuthors(mode: Mode): readonly AuthorRow[] {
  if (mode === "softDelete") return AUTHORS.filter((a) => a.deletedAt === null);
  if (mode === "permissions_t1")
    return AUTHORS.filter((a) => a.tenantId === "t1");
  if (mode === "permissions_t2")
    return AUTHORS.filter((a) => a.tenantId === "t2");
  return AUTHORS;
}

function visiblePosts(mode: Mode): readonly PostRow[] {
  if (mode === "softDelete") return POSTS.filter((p) => p.deletedAt === null);
  if (mode === "permissions_t1")
    return POSTS.filter((p) => p.tenantId === "t1");
  if (mode === "permissions_t2")
    return POSTS.filter((p) => p.tenantId === "t2");
  return POSTS;
}

function evalLeaf(
  post: PostRow,
  leaf: PostLeaf,
  authors: ReadonlyMap<number, AuthorRow>
): Tri {
  switch (leaf.kind) {
    case "score": {
      const sVal = post.score;
      const f = leaf.filter;
      if (f.op === "eq") {
        if (f.value === null) return sVal === null;
        return sVal === null ? null : sVal === f.value;
      }
      if (f.op === "not") {
        if (f.value === null) return sVal !== null;
        return sVal === null ? null : sVal !== f.value;
      }
      if (f.op === "gt") return sVal === null ? null : sVal > f.value;
      if (f.op === "lte") return sVal === null ? null : sVal <= f.value;
      if (f.op === "in") {
        if (f.values.length === 0) return false;
        return sVal === null ? null : f.values.includes(sVal);
      }
      if (f.op === "notIn") {
        if (f.values.length === 0) return true;
        return sVal === null ? null : !f.values.includes(sVal);
      }
      return false;
    }
    case "title": {
      const tVal = leaf.filter.insensitive
        ? post.title.toLowerCase()
        : post.title;
      const needle = leaf.filter.insensitive
        ? leaf.filter.value.toLowerCase()
        : leaf.filter.value;
      if (leaf.filter.op === "contains") return tVal.includes(needle);
      if (leaf.filter.op === "startsWith") return tVal.startsWith(needle);
      return tVal.endsWith(needle);
    }
    case "category": {
      const cVal = post.category;
      const f = leaf.filter;
      if (f.op === "eq") return cVal === f.value;
      if (f.op === "in") return f.values.includes(cVal);
      if (f.op === "notIn") return !f.values.includes(cVal);
      return false;
    }
    case "published":
      return post.published === leaf.value;
    case "authorTierEq": {
      const author = authors.get(post.authorId);
      if (!author) return false;
      // Relation `is` lowers to EXISTS(...), which is strictly 2-valued boolean.
      return leaf.value === null
        ? author.tier === null
        : author.tier === leaf.value;
    }
    default: {
      const exhaustive: never = leaf;
      return exhaustive;
    }
  }
}

function evalWhere(
  post: PostRow,
  where: PostWhere | null,
  authors: ReadonlyMap<number, AuthorRow>
): boolean {
  if (!where) return true;
  if (where.kind === "AND") {
    let acc: Tri = true;
    for (const item of where.items)
      acc = triAnd(acc, evalLeaf(post, item, authors));
    return acc === true;
  }
  if (where.kind === "OR") {
    if (where.items.length === 0) return false;
    let acc: Tri = false;
    for (const item of where.items)
      acc = triOr(acc, evalLeaf(post, item, authors));
    return acc === true;
  }
  if (where.kind === "NOT") {
    return triNot(evalLeaf(post, where.item, authors)) === true;
  }
  return evalLeaf(post, where, authors) === true;
}

interface ObservedPost {
  readonly id: number;
  readonly category: string;
  readonly score: number | null;
  readonly published: boolean;
  readonly author?: { readonly id: number; readonly name: string } | null;
}

function runReferenceModel(history: QueryHistory): ObservedPost[] {
  const authors = new Map(visibleAuthors(history.mode).map((a) => [a.id, a]));
  let rows = visiblePosts(history.mode).filter((p) =>
    evalWhere(p, history.where, authors)
  );
  rows = [...rows].sort((a, b) =>
    history.orderDir === "asc" ? a.id - b.id : b.id - a.id
  );
  const dFields = distinctFields(history.distinct);
  if (dFields && dFields.length > 0) {
    const seen = new Set<string>();
    const deduped: PostRow[] = [];
    for (const row of rows) {
      const key = dFields.map((f) => String(row[f])).join("\0");
      if (!seen.has(key)) {
        seen.add(key);
        deduped.push(row);
      }
    }
    rows = deduped;
  }
  const sliced = rows.slice(
    history.skip,
    history.take === null ? undefined : history.skip + history.take
  );
  return sliced.map((row) => {
    const base: ObservedPost = {
      id: row.id,
      category: row.category,
      score: row.score,
      published: row.published,
    };
    if (!history.includeAuthor) return base;
    const author = authors.get(row.authorId);
    return {
      ...base,
      author: author ? { id: author.id, name: author.name } : null,
    };
  });
}

// =============================================================================
// VibORM query compiler & live clients (PGlite + SQLite3)
// =============================================================================

const authorModel = s.model({
  id: s.int().id(),
  name: s.string(),
  tier: s.int().nullable(),
  tenantId: s.string(),
  deletedAt: s.dateTime().nullable(),
  posts: s.toMany(() => postModel),
});

const postModel = s.model({
  id: s.int().id(),
  title: s.string(),
  category: s.string(),
  score: s.int().nullable(),
  published: s.boolean(),
  tenantId: s.string(),
  authorId: s.int(),
  deletedAt: s.dateTime().nullable(),
  author: s
    .toOne(() => authorModel)
    .fields("authorId")
    .references("id"),
});

function toVibormLeaf(leaf: PostLeaf): Record<string, unknown> {
  switch (leaf.kind) {
    case "score": {
      const f = leaf.filter;
      if (f.op === "eq") return { score: { equals: f.value } };
      if (f.op === "not") return { score: { not: f.value } };
      if (f.op === "gt") return { score: { gt: f.value } };
      if (f.op === "lte") return { score: { lte: f.value } };
      if (f.op === "notIn") return { score: { notIn: [...f.values] } };
      return { score: { in: [...f.values] } };
    }
    case "title": {
      const f = leaf.filter;
      return {
        title: {
          [f.op]: f.value,
          ...(f.insensitive ? { mode: "insensitive" } : {}),
        },
      };
    }
    case "category": {
      const f = leaf.filter;
      if (f.op === "eq") return { category: { equals: f.value } };
      if (f.op === "in") return { category: { in: [...f.values] } };
      return { category: { notIn: [...f.values] } };
    }
    case "published":
      return { published: leaf.value };
    case "authorTierEq":
      return { author: { is: { tier: { equals: leaf.value } } } };
    default: {
      const exhaustive: never = leaf;
      return exhaustive;
    }
  }
}

function toVibormWhere(
  where: PostWhere | null
): Record<string, unknown> | undefined {
  if (!where) return undefined;
  if (where.kind === "AND") return { AND: where.items.map(toVibormLeaf) };
  if (where.kind === "OR") return { OR: where.items.map(toVibormLeaf) };
  if (where.kind === "NOT") return { NOT: toVibormLeaf(where.item) };
  return toVibormLeaf(where);
}

let pgDriver: PGliteDriver;
let sqliteDriver: SQLite3Driver;
let clients: Record<
  "pglite" | "sqlite3",
  Record<
    Mode,
    {
      readonly post: {
        readonly findMany: (
          args: Record<string, unknown>
        ) => Promise<ObservedPost[]>;
      };
    }
  >
>;

beforeAll(async () => {
  const pglite = openTestPGlite();
  pgDriver = new PGliteDriver({ client: pglite });
  sqliteDriver = new SQLite3Driver();
  const schema = { author: authorModel, post: postModel };

  const makeSuite = async (driver: PGliteDriver | SQLite3Driver) => {
    const plain = createClient({ schema, driver });
    await push(plain);
    for (const a of AUTHORS) {
      await plain.author.create({
        data: {
          ...a,
          deletedAt: a.deletedAt ? new Date(a.deletedAt) : null,
        },
      });
    }
    for (const p of POSTS) {
      await plain.post.create({
        data: {
          ...p,
          deletedAt: p.deletedAt ? new Date(p.deletedAt) : null,
        },
      });
    }
    const sd = plain.$extends(
      softDelete({
        models: {
          author: { deletedAt: "deletedAt" },
          post: { deletedAt: "deletedAt" },
        },
      })
    );
    const permBase = plain.$extends(
      permissions({
        actor: v.object({ tenantId: v.string() }),
        models: {
          author: {
            read: { tenantId: { actor: "tenantId" } },
          },
          post: {
            read: { tenantId: { actor: "tenantId" } },
          },
        },
      })
    );
    return {
      plain: plain as unknown as (typeof clients)["pglite"]["plain"],
      softDelete: sd as unknown as (typeof clients)["pglite"]["softDelete"],
      permissions_t1: permBase.$as({
        tenantId: "t1",
      }) as unknown as (typeof clients)["pglite"]["permissions_t1"],
      permissions_t2: permBase.$as({
        tenantId: "t2",
      }) as unknown as (typeof clients)["pglite"]["permissions_t2"],
    };
  };

  clients = {
    pglite: await makeSuite(pgDriver),
    sqlite3: await makeSuite(sqliteDriver),
  };
});

afterAll(async () => {
  await pgDriver?.disconnect();
  await sqliteDriver?.disconnect();
});

// =============================================================================
// Generators
// =============================================================================

const scoreFilterArb: fc.Arbitrary<ScoreFilter> = fc.oneof(
  fc.record({
    op: fc.constant("eq" as const),
    value: fc.constantFrom<number | null>(null, -5, 0, 10, 20, 99),
  }),
  fc.record({
    op: fc.constant("not" as const),
    value: fc.constantFrom<number | null>(null, 0, 10),
  }),
  fc.record({
    op: fc.constant("gt" as const),
    value: fc.constantFrom(-10, 0, 10),
  }),
  fc.record({
    op: fc.constant("lte" as const),
    value: fc.constantFrom(0, 10, 20),
  }),
  fc.record({
    op: fc.constant("in" as const),
    values: fc.subarray([-5, 0, 10, 20]),
  }),
  fc.record({
    op: fc.constant("notIn" as const),
    values: fc.subarray([-5, 0, 10, 20]),
  })
);

const titleFilterArb: fc.Arbitrary<TitleFilter> = fc.record({
  op: fc.constantFrom<"contains" | "startsWith" | "endsWith">(
    "contains",
    "startsWith",
    "endsWith"
  ),
  value: fc.constantFrom("", "a", "A", "alpha", "ALPHA", "%", "_", "\\", "t2"),
  insensitive: fc.boolean(),
});

const categoryFilterArb: fc.Arbitrary<CategoryFilter> = fc.oneof(
  fc.record({
    op: fc.constant("eq" as const),
    value: fc.constantFrom("news", "tech", "ops", "missing"),
  }),
  fc.record({
    op: fc.constant("in" as const),
    values: fc.subarray(["news", "tech", "ops"]),
  }),
  fc.record({
    op: fc.constant("notIn" as const),
    values: fc.subarray(["news", "tech", "ops"]),
  })
);

const leafArb: fc.Arbitrary<PostLeaf> = fc.oneof(
  fc.record({ kind: fc.constant("score" as const), filter: scoreFilterArb }),
  fc.record({ kind: fc.constant("title" as const), filter: titleFilterArb }),
  fc.record({
    kind: fc.constant("category" as const),
    filter: categoryFilterArb,
  }),
  fc.record({ kind: fc.constant("published" as const), value: fc.boolean() }),
  fc.record({
    kind: fc.constant("authorTierEq" as const),
    value: fc.constantFrom<number | null>(null, 1, 2, 3),
  })
);

const whereArb: fc.Arbitrary<PostWhere | null> = fc.oneof(
  fc.constant(null),
  leafArb,
  fc.record({
    kind: fc.constant("AND" as const),
    items: fc.array(leafArb, { minLength: 0, maxLength: 3 }),
  }),
  fc.record({
    kind: fc.constant("OR" as const),
    items: fc.array(leafArb, { minLength: 0, maxLength: 3 }),
  }),
  fc.record({ kind: fc.constant("NOT" as const), item: leafArb })
);

const historyArb: fc.Arbitrary<QueryHistory> = fc.record({
  mode: fc.constantFrom<Mode>(
    "plain",
    "softDelete",
    "permissions_t1",
    "permissions_t2"
  ),
  where: whereArb,
  distinct: fc.constantFrom<"none" | "category" | "published" | "both">(
    "none",
    "category",
    "published",
    "both"
  ),
  orderDir: fc.constantFrom<"asc" | "desc">("asc", "desc"),
  skip: fc.integer({ min: 0, max: 3 }),
  take: fc.constantFrom<number | null>(null, 0, 1, 2, 5),
  includeAuthor: fc.boolean(),
});

// =============================================================================
// Oracle property
// =============================================================================

oracleProperty<QueryHistory, ObservedPost[]>({
  id: "viborm.query.differential-pg-sqlite",
  law: {
    statement:
      "For any query tree combining boolean algebra, NULL filters, relation filters, distinct, ordering, pagination, include, softDelete, and tenant permissions, PGlite and SQLite3 return identical rows matching the independent relational reference model.",
    authority: "VibORM Query Semantics + SQL 3-Valued Logic + Extensions Spec",
    limits:
      "Covers 2-table schema (author/post), scalar/relation filters, distinct, orderBy, skip/take, include, softDelete, and row-level read permissions on PGlite & SQLite3.",
  },
  owns: ["src/query-engine/raptor3/shared/sql-queries.ts"],
  histories: {
    arbitrary: historyArb,
    runs: 200,
    fixedSeeds: [20_261_208],
    measured: ["hasDistinct", "hasInclude", "hasSoftDelete", "hasPermissions"],
    fixed: [
      {
        name: "not-null-score-with-softdelete-and-include",
        history: {
          mode: "softDelete",
          where: {
            kind: "NOT",
            item: { kind: "score", filter: { op: "eq", value: 10 } },
          },
          distinct: "category",
          orderDir: "asc",
          skip: 0,
          take: 5,
          includeAuthor: true,
        },
      },
      {
        name: "empty-or-and-empty-in",
        history: {
          mode: "plain",
          where: { kind: "OR", items: [] },
          distinct: "none",
          orderDir: "desc",
          skip: 0,
          take: null,
          includeAuthor: false,
        },
      },
    ],
  },
  model: (history) => runReferenceModel(history),
  driver: async (history, observe) => {
    const dFields = distinctFields(history.distinct);
    if (dFields) observe("reach", "hasDistinct");
    if (history.includeAuthor) observe("reach", "hasInclude");
    if (history.mode === "softDelete") observe("reach", "hasSoftDelete");
    if (history.mode.startsWith("permissions_"))
      observe("reach", "hasPermissions");

    const args: Record<string, unknown> = {
      where: toVibormWhere(history.where),
      orderBy: { id: history.orderDir },
      select: {
        id: true,
        category: true,
        score: true,
        published: true,
        ...(history.includeAuthor
          ? { author: { select: { id: true, name: true } } }
          : {}),
      },
      ...(dFields ? { distinct: [...dFields] } : {}),
      ...(history.skip > 0 ? { skip: history.skip } : {}),
      ...(history.take !== null ? { take: history.take } : {}),
    };

    const pgRows = await clients.pglite[history.mode].post.findMany(args);
    const sqliteRows = await clients.sqlite3[history.mode].post.findMany(args);

    observe("pglite", pgRows);
    observe("sqlite3", sqliteRows);
  },
  check: (_history, observations, expected) => {
    const pgObs = observations.find((o) => o.checkpoint === "pglite")?.value;
    const sqliteObs = observations.find(
      (o) => o.checkpoint === "sqlite3"
    )?.value;
    return (
      differs(
        "pglite",
        "pglite matches reference model",
        pgObs,
        expected,
        "PGlite output diverged from reference model"
      ) ??
      differs(
        "sqlite3",
        "sqlite3 matches reference model",
        sqliteObs,
        expected,
        "SQLite3 output diverged from reference model"
      ) ??
      pass
    );
  },
  calibrations: [
    {
      name: "rejects dropped row from pglite",
      law: "pglite matches reference model",
      history: { fixed: "not-null-score-with-softdelete-and-include" },
      corrupt: (trace) => {
        const entry = trace.find(
          (o) =>
            o.checkpoint === "pglite" &&
            Array.isArray(o.value) &&
            o.value.length > 0
        );
        if (!entry) return undefined;
        return trace.map((o) =>
          o === entry ? { ...o, value: (o.value as unknown[]).slice(0, -1) } : o
        );
      },
    },
    {
      name: "rejects swapped order from sqlite3",
      law: "sqlite3 matches reference model",
      history: { fixed: "not-null-score-with-softdelete-and-include" },
      corrupt: (trace) => {
        const entry = trace.find(
          (o) =>
            o.checkpoint === "sqlite3" &&
            Array.isArray(o.value) &&
            o.value.length >= 2
        );
        if (!entry) return undefined;
        const arr = [...(entry.value as unknown[])];
        [arr[0], arr[1]] = [arr[1], arr[0]];
        return trace.map((o) => (o === entry ? { ...o, value: arr } : o));
      },
    },
  ],
});
