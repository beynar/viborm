import {
  createClient,
  type VibORMClient,
  type VibORMConfig,
} from "@client/client";
import { defaultOmit } from "@client/default-omit-extension";
import { PGliteDriver } from "@drivers/pglite";
import { SQLite3Driver } from "@drivers/sqlite3";
import { postgis } from "@electric-sql/pglite-postgis";
import {
  ClientInitializationError,
  ForbiddenError,
  NotFoundError,
  UniqueConstraintError,
} from "@errors";
import { defaults, extension } from "@extensions";
import { pushV1 as push } from "@migrations/push-v1";
import { s } from "@schema";
import { PG } from "@schema/scalars/native-types";
import { sql } from "@sql";
import { permissions } from "@src/permissions";
import { softDelete } from "@src/soft-delete";
import { differs, oracleProperty, pass, violation } from "@tanstack/oracles";
import {
  adversarialBytes,
  adversarialDocument,
} from "@tests/fixtures/adversarial-values";
import { openTestPGlite } from "@tests/fixtures/pglite-lifecycle";
import {
  createModelRegistry,
  TestQueryEngine,
} from "@tests/fixtures/query-engine";
import { createSchemaRegistry } from "@validation";
import { decodeProviderTimestamp } from "@validation/primitives/datetime-physical-codec";
import v from "@validation/primitives/v";
import fc from "fast-check";
import { afterAll, beforeAll } from "vitest";

/**
 * Oracle Suite — Cross-Dialect Differential Query, Composed Extensions & Codecs.
 *
 * ============================================================================
 * NON-REDUNDANCY AUDIT vs EXISTING VIBORM ORACLE / CONTRACT ESTATES:
 * ============================================================================
 * 1. Raptor 3 G4 (`tests/raptor3/g4/generation/campaign.ts`, `recipe.ts`):
 *    G4 tests plain (un-extended) Raptor 3 reads with flat depth-1 predicates
 *    (`and-count-status`, `or-label-count`, `not-status`) and fixed ASCII
 *    dictionary words (`alpha..omega`) without LIKE wildcard characters.
 * 2. Permissions acceptance checks (`tests/contracts/public-client/permissions-app-oracle-checks.ts`):
 *    Verifies a fixed 14-model seed + hand-authored witness table (`W-R1..W-A6`)
 *    for standalone `permissions` without property-based shrinking or
 *    simultaneous composition with `softDelete` + `defaultOmit`.
 * 3. RQ06 & `tests/contracts/engine/*`:
 *    Targeted contract fixtures without randomized shrinking over dynamic rows
 *    and depth >= 2 boolean trees across live PGlite + SQLite3 simultaneously.
 *
 * UNIQUE COVERAGE OWNED BY THIS FILE:
 * - Simultaneous 3-extension composition (`softDelete` + `permissions` +
 *   `defaultOmit`) under property-based shrinking on live PGlite & SQLite3.
 * - Depth >= 2 SQL 3-valued boolean algebra (`NOT { OR: [null-leaf, false] }`,
 *   nested `AND`/`OR`/`NOT`, empty `IN`/`NOT IN`/`AND`/`OR`) over dynamically
 *   generated rows with NULL categories, NULL scores, and tied `orderBy` keys
 *   (`nulls: "first" | "last"`).
 * - Adversarial LIKE escaping (both positive & negative matches on literal
 *   `%`, `_`, `\`) and dialect-parameterized Unicode case folding (PG `ILIKE`
 *   vs SQLite ASCII `LOWER`).
 * - Cross-tenant relation side-channel prevention (`t1` post -> `t2` author)
 *   and soft-deleted author of live post under `author.is` + `include`.
 * - Live PGlite + SQLite3 differential on field-level `permissions` write
 *   gates, forbidden `upsert` on existing rows, `$access` projection, and
 *   `softDelete` (`deleted: "only" | "include"`, `restore`, `purge`).
 * - Live PGlite (with PostGIS) vs SQLite3 physical-codec differential across
 *   `Decimal`, `BigInt` (> MAX_SAFE_INTEGER), boundary `DateTime` (`0001-01-01`,
 *   `9999-12-31`), `TIMETZ`, `Blob`, `JSON`, and `GeoPoint`.
 *
 * OPEN MAINTAINER AUTHORITY QUESTION (ORC-001 / ORC-002):
 * - Relation `is` lowers to 2-valued SQL `EXISTS(...)`, so
 *   `NOT { author: { is: { tier: 2 } } }` evaluates to `true` even when the
 *   post's author has `tier = null` (or is hidden by tenant/softDelete rules).
 *   Flagged explicitly for maintainer confirmation rather than silently
 *   treating production output as authority.
 */

// =============================================================================
// Shared live schemas & single PGlite (PostGIS) + SQLite3 harness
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
  category: s.string().nullable(),
  score: s.int().nullable(),
  published: s.boolean(),
  tenantId: s.string(),
  authorId: s.int(),
  lockedTag: s.string(),
  secretNote: s.string(),
  deletedAt: s.dateTime().nullable(),
  deletedBy: s.string().nullable(),
  author: s
    .toOne(() => authorModel)
    .fields("authorId")
    .references("id"),
});

const codecModel = s.model({
  id: s.string().id(),
  amount: s.decimal({ precision: 12, scale: 2 }),
  big: s.bigInt(),
  at: s.dateTime(),
  raw: s.blob(),
  meta: s.json(),
  loc: s.point(),
});

const timetzModel = s.model({
  id: s.string().id(),
  atTime: s.time(PG.DATETIME.TIMETZ(3)),
});

const tieGroupModel = s.model({
  id: s.int().id(),
  title: s.string(),
  items: s.toMany(() => tieItemModel),
});

const tieItemModel = s.model({
  id: s.int().id(),
  code: s.string().unique(),
  groupId: s.int(),
  sortOrder: s.int(),
  rank: s.int().nullable(),
  bucket: s.string().nullable(),
  secretRank: s.int().nullable(),
  group: s
    .toOne(() => tieGroupModel)
    .fields("groupId")
    .references("id"),
});

const tieCompoundModel = s
  .model({
    tenant: s.string(),
    seq: s.int(),
    priority: s.int().nullable(),
    label: s.string(),
  })
  .id(["tenant", "seq"]);

const mainSchema = { author: authorModel, post: postModel };
const codecSchema = { codecRow: codecModel };
const timetzSchema = { timetzRow: timetzModel };
const tieBreakSchema = {
  tieGroup: tieGroupModel,
  tieItem: tieItemModel,
  tieCompound: tieCompoundModel,
};

const tieBreakPermissions = permissions({
  actor: v.object({ allowSecret: v.boolean() }),
  models: {
    tieGroup: {
      actions: { read: [] },
      read: true,
    },
    tieItem: {
      actions: { read: [], readSecret: [] },
      read: true,
      readSecret: {
        OR: [{ actor: { allowSecret: true } }, { bucket: "open" }],
      },
      fields: {
        secretRank: {
          read: "readSecret",
        },
      },
    },
    tieCompound: {
      actions: { read: [] },
      read: true,
    },
  },
});

const actorSchema = v.object({
  tenantId: v.string(),
  admin: v.boolean(),
});

function buildPermissionsPolicy() {
  return permissions({
    actor: actorSchema,
    models: {
      author: {
        actions: {
          read: [],
          create: [],
          update: [],
          delete: [],
          admin: ["read", "create", "update", "delete"],
        },
        read: { tenantId: { actor: "tenantId" } },
        create: { tenantId: { actor: "tenantId" } },
        update: { tenantId: { actor: "tenantId" } },
        delete: { tenantId: { actor: "tenantId" } },
        admin: { actor: { admin: true } },
      },
      post: {
        actions: {
          read: [],
          create: [],
          update: [],
          delete: [],
          admin: ["read", "create", "update", "delete"],
        },
        read: { tenantId: { actor: "tenantId" } },
        create: { tenantId: { actor: "tenantId" } },
        update: {
          AND: [{ tenantId: { actor: "tenantId" } }, { published: false }],
        },
        delete: { tenantId: { actor: "tenantId" } },
        admin: { actor: { admin: true } },
        fields: {
          lockedTag: { write: "admin" },
        },
      },
    },
  });
}

function buildSoftDeleteExt() {
  return softDelete({
    models: {
      author: { deletedAt: "deletedAt" },
      post: { deletedAt: "deletedAt" },
    },
  });
}

type Dialect = "pglite" | "sqlite3";
type QueryMode = "plain" | "softDelete" | "permissions_t1" | "composed_t1";

type MainClient = VibORMClient<VibORMConfig<typeof mainSchema>>;
type CodecClient = VibORMClient<VibORMConfig<typeof codecSchema>>;
type TimetzClient = VibORMClient<VibORMConfig<typeof timetzSchema>>;
type TieBreakClient = VibORMClient<VibORMConfig<typeof tieBreakSchema>>;

interface SuiteClients {
  readonly plain: MainClient;
}

let pgDriver: PGliteDriver;
let sqliteDriver: SQLite3Driver;
let suites: Record<Dialect, SuiteClients>;
let codecClients: Record<Dialect, CodecClient>;
let codecEngine: TestQueryEngine;
let pgTimetzClient: TimetzClient;
let tieBreakClients: Record<Dialect, TieBreakClient>;

beforeAll(async () => {
  const pglite = openTestPGlite({ extensions: { postgis } });
  await pglite.exec("CREATE EXTENSION IF NOT EXISTS postgis");
  pgDriver = new PGliteDriver({ client: pglite, postgis: true });
  sqliteDriver = new SQLite3Driver();

  const makeSuite = async (driver: PGliteDriver | SQLite3Driver) => {
    const plain = createClient({ schema: mainSchema, driver });
    await push(plain);
    return { plain };
  };

  suites = {
    pglite: await makeSuite(pgDriver),
    sqlite3: await makeSuite(sqliteDriver),
  };

  const pgCodecDriver = new PGliteDriver({
    client: pglite,
    namespace: "codec_oracle",
    postgis: true,
  });
  await pglite.query('CREATE SCHEMA IF NOT EXISTS "codec_oracle"');
  const pgCodec = createClient({ schema: codecSchema, driver: pgCodecDriver });
  const sqliteCodec = createClient({
    schema: codecSchema,
    driver: new SQLite3Driver(),
  });
  await push(pgCodec);
  await push(sqliteCodec);
  codecEngine = new TestQueryEngine(
    pgCodecDriver,
    createModelRegistry(codecSchema, createSchemaRegistry(codecSchema))
  );
  await pgCodec.$executeRaw(
    sql`CREATE INDEX oracle_loc_gist ON "codec_oracle"."codecRow" USING gist ("loc")`
  );
  codecClients = { pglite: pgCodec, sqlite3: sqliteCodec };

  const pgTzDriver = new PGliteDriver({
    client: pglite,
    namespace: "timetz_oracle",
  });
  await pglite.query('CREATE SCHEMA IF NOT EXISTS "timetz_oracle"');
  pgTimetzClient = createClient({ schema: timetzSchema, driver: pgTzDriver });
  await push(pgTimetzClient);

  const pgTieDriver = new PGliteDriver({
    client: pglite,
    namespace: "tiebreak_oracle",
  });
  await pglite.query('CREATE SCHEMA IF NOT EXISTS "tiebreak_oracle"');
  const pgTie = createClient({ schema: tieBreakSchema, driver: pgTieDriver });
  const sqliteTie = createClient({
    schema: tieBreakSchema,
    driver: new SQLite3Driver(),
  });
  await push(pgTie);
  await push(sqliteTie);
  tieBreakClients = { pglite: pgTie, sqlite3: sqliteTie };
});

afterAll(async () => {
  await tieBreakClients?.sqlite3.$disconnect();
  await codecClients?.sqlite3.$disconnect();
  await pgDriver?.disconnect();
  await sqliteDriver?.disconnect();
});

// =============================================================================
// 1. Dynamic-Row, Depth >= 2 Boolean & Composed-Extension Differential Oracle
// =============================================================================

interface GeneratedAuthor {
  readonly id: number;
  readonly name: string;
  readonly tier: number | null;
  readonly tenantId: "t1" | "t2";
  readonly deleted: boolean;
}

interface GeneratedPost {
  readonly id: number;
  readonly title: string;
  readonly category: string | null;
  readonly score: number | null;
  readonly published: boolean;
  readonly tenantId: "t1" | "t2";
  readonly authorIndex: number;
  readonly deleted: boolean;
}

type ScoreFilter =
  | { readonly op: "eq"; readonly value: number | null }
  | { readonly op: "not"; readonly value: number | null }
  | { readonly op: "gt"; readonly value: number }
  | { readonly op: "lte"; readonly value: number }
  | { readonly op: "in"; readonly values: readonly number[] }
  | { readonly op: "notIn"; readonly values: readonly number[] };

type TitleFilter = {
  readonly op: "contains" | "startsWith" | "endsWith";
  readonly value: string;
  readonly insensitive: boolean;
};

type CategoryFilter =
  | { readonly op: "eq"; readonly value: string | null }
  | { readonly op: "in"; readonly values: readonly string[] }
  | { readonly op: "notIn"; readonly values: readonly string[] };

type PostLeaf =
  | { readonly kind: "score"; readonly filter: ScoreFilter }
  | { readonly kind: "title"; readonly filter: TitleFilter }
  | { readonly kind: "category"; readonly filter: CategoryFilter }
  | { readonly kind: "published"; readonly value: boolean }
  | { readonly kind: "authorTierEq"; readonly value: number | null };

// Depth-2 boolean algebra: `NOT { OR: [null-leaf, false] }`, nested AND/OR/NOT.
type PostWhereDepth1 =
  | PostLeaf
  | { readonly kind: "AND"; readonly items: readonly PostLeaf[] }
  | { readonly kind: "OR"; readonly items: readonly PostLeaf[] }
  | { readonly kind: "NOT"; readonly item: PostLeaf };

type PostWhere =
  | PostWhereDepth1
  | { readonly kind: "AND2"; readonly items: readonly PostWhereDepth1[] }
  | { readonly kind: "OR2"; readonly items: readonly PostWhereDepth1[] }
  | { readonly kind: "NOT2"; readonly item: PostWhereDepth1 };

interface QueryHistory {
  readonly mode: QueryMode;
  readonly authors: readonly GeneratedAuthor[];
  readonly posts: readonly GeneratedPost[];
  readonly where: PostWhere | null;
  readonly orderBy: "id" | "score" | "category";
  readonly orderDir: "asc" | "desc";
  readonly nulls: "first" | "last";
  readonly distinct: "none" | "category" | "published";
  readonly skip: number;
  readonly take: number | null;
  readonly includeAuthor: boolean;
}

type Tri = true | false | null;
/**
 * Empty logical combinators (`AND: []`, `NOT: { AND: [] }`) state no predicate
 * (`"unstated"`), matching `tests/raptor3/g4/unit01/repair2.test.ts` (Q-W01)
 * and `src/query-engine/raptor3/shared/query.ts` (`combine`).
 */
type EvalTri = Tri | "unstated";

const triAnd = (a: Tri, b: Tri): Tri =>
  a === false || b === false ? false : a === true && b === true ? true : null;

const triOr = (a: Tri, b: Tri): Tri =>
  a === true || b === true ? true : a === false && b === false ? false : null;

const triNot = (a: Tri): Tri => (a === null ? null : !a);

/**
 * Dialect-aware case folding: PostgreSQL `ILIKE` folds Unicode letters
 * (`É` <-> `é`), whereas SQLite `LOWER()` folds ASCII only (`A-Z` <-> `a-z`).
 */
function foldCase(text: string, dialect: Dialect): string {
  if (dialect === "pglite") return text.toLowerCase();
  return text.replace(/[A-Z]/g, (ch) => ch.toLowerCase());
}

interface ResolvedPostRow {
  readonly id: number;
  readonly title: string;
  readonly category: string | null;
  readonly score: number | null;
  readonly published: boolean;
  readonly tenantId: "t1" | "t2";
  readonly authorId: number;
  readonly deleted: boolean;
}

function visibleAuthors(
  mode: QueryMode,
  authors: readonly GeneratedAuthor[]
): readonly GeneratedAuthor[] {
  return authors.filter((a) => {
    if ((mode === "softDelete" || mode === "composed_t1") && a.deleted) {
      return false;
    }
    if (
      (mode === "permissions_t1" || mode === "composed_t1") &&
      a.tenantId !== "t1"
    ) {
      return false;
    }
    return true;
  });
}

function visiblePosts(
  mode: QueryMode,
  posts: readonly ResolvedPostRow[]
): readonly ResolvedPostRow[] {
  return posts.filter((p) => {
    if ((mode === "softDelete" || mode === "composed_t1") && p.deleted) {
      return false;
    }
    if (
      (mode === "permissions_t1" || mode === "composed_t1") &&
      p.tenantId !== "t1"
    ) {
      return false;
    }
    return true;
  });
}

function evalLeaf(
  post: ResolvedPostRow,
  leaf: PostLeaf,
  authors: ReadonlyMap<number, GeneratedAuthor>,
  dialect: Dialect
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
        ? foldCase(post.title, dialect)
        : post.title;
      const needle = leaf.filter.insensitive
        ? foldCase(leaf.filter.value, dialect)
        : leaf.filter.value;
      if (leaf.filter.op === "contains") return tVal.includes(needle);
      if (leaf.filter.op === "startsWith") return tVal.startsWith(needle);
      return tVal.endsWith(needle);
    }
    case "category": {
      const cVal = post.category;
      const f = leaf.filter;
      if (f.op === "eq") {
        if (f.value === null) return cVal === null;
        return cVal === null ? null : cVal === f.value;
      }
      if (f.op === "in") {
        if (f.values.length === 0) return false;
        return cVal === null ? null : f.values.includes(cVal);
      }
      if (f.op === "notIn") {
        if (f.values.length === 0) return true;
        return cVal === null ? null : !f.values.includes(cVal);
      }
      return false;
    }
    case "published":
      return post.published === leaf.value;
    case "authorTierEq": {
      const author = authors.get(post.authorId);
      if (!author) return false;
      // Relation `is` lowers to 2-valued SQL EXISTS(...) (open maintainer confirmation).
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

function evalDepth1(
  post: ResolvedPostRow,
  node: PostWhereDepth1,
  authors: ReadonlyMap<number, GeneratedAuthor>,
  dialect: Dialect
): EvalTri {
  if (node.kind === "AND") {
    const stated: Tri[] = [];
    for (const item of node.items) {
      stated.push(evalLeaf(post, item, authors, dialect));
    }
    if (stated.length === 0) return "unstated";
    let acc: Tri = true;
    for (const v of stated) acc = triAnd(acc, v);
    return acc;
  }
  if (node.kind === "OR") {
    if (node.items.length === 0) return false;
    let acc: Tri = false;
    for (const item of node.items) {
      acc = triOr(acc, evalLeaf(post, item, authors, dialect));
    }
    return acc;
  }
  if (node.kind === "NOT") {
    return triNot(evalLeaf(post, node.item, authors, dialect));
  }
  return evalLeaf(post, node, authors, dialect);
}

function evalWhere(
  post: ResolvedPostRow,
  where: PostWhere | null,
  authors: ReadonlyMap<number, GeneratedAuthor>,
  dialect: Dialect
): boolean {
  if (!where) return true;
  if (where.kind === "AND2") {
    const stated: Tri[] = [];
    for (const item of where.items) {
      const res = evalDepth1(post, item, authors, dialect);
      if (res !== "unstated") stated.push(res);
    }
    if (stated.length === 0) return true;
    let acc: Tri = true;
    for (const v of stated) acc = triAnd(acc, v);
    return acc === true;
  }
  if (where.kind === "OR2") {
    const stated: Tri[] = [];
    for (const item of where.items) {
      const res = evalDepth1(post, item, authors, dialect);
      if (res !== "unstated") stated.push(res);
    }
    if (stated.length === 0) return false;
    let acc: Tri = false;
    for (const v of stated) acc = triOr(acc, v);
    return acc === true;
  }
  if (where.kind === "NOT2") {
    const inner = evalDepth1(post, where.item, authors, dialect);
    if (inner === "unstated") return true;
    return triNot(inner) === true;
  }
  const res = evalDepth1(post, where, authors, dialect);
  return res === "unstated" || res === true;
}

function compareNullable(
  a: number | string | null,
  b: number | string | null,
  dir: "asc" | "desc",
  nulls: "first" | "last"
): number {
  if (a === null && b === null) return 0;
  if (a === null) return nulls === "first" ? -1 : 1;
  if (b === null) return nulls === "first" ? 1 : -1;
  const cmp =
    typeof a === "number" && typeof b === "number"
      ? a - b
      : String(a) < String(b)
        ? -1
        : String(a) > String(b)
          ? 1
          : 0;
  return dir === "asc" ? cmp : -cmp;
}

interface ObservedPostRow {
  readonly id: number;
  readonly category: string | null;
  readonly score: number | null;
  readonly published: boolean;
  readonly hasSecretNote: boolean;
  readonly author?: { readonly id: number; readonly name: string } | null;
}

function resolveRows(history: QueryHistory): {
  readonly authors: readonly GeneratedAuthor[];
  readonly posts: readonly ResolvedPostRow[];
} {
  const authors = history.authors.map((a, idx) => ({ ...a, id: idx + 1 }));
  const posts = history.posts.map((p, idx) => ({
    id: idx + 10,
    title: p.title,
    category: p.category,
    score: p.score,
    published: p.published,
    tenantId: p.tenantId,
    authorId: authors[p.authorIndex % authors.length]!.id,
    deleted: p.deleted,
  }));
  return { authors, posts };
}

function runReferenceQuery(
  history: QueryHistory,
  dialect: Dialect
): readonly ObservedPostRow[] {
  const { authors: allAuthors, posts: allPosts } = resolveRows(history);
  const visAuthors = new Map(
    visibleAuthors(history.mode, allAuthors).map((a) => [a.id, a])
  );
  let rows = visiblePosts(history.mode, allPosts).filter((p) =>
    evalWhere(p, history.where, visAuthors, dialect)
  );
  rows = [...rows].sort((a, b) => {
    if (history.orderBy === "score") {
      const c = compareNullable(
        a.score,
        b.score,
        history.orderDir,
        history.nulls
      );
      if (c !== 0) return c;
    } else if (history.orderBy === "category") {
      const c = compareNullable(
        a.category,
        b.category,
        history.orderDir,
        history.nulls
      );
      if (c !== 0) return c;
    }
    return history.orderDir === "asc" ? a.id - b.id : b.id - a.id;
  });

  if (history.distinct !== "none") {
    const field = history.distinct;
    const seen = new Set<string>();
    const deduped: ResolvedPostRow[] = [];
    for (const row of rows) {
      const key = `${typeof row[field]}:${String(row[field])}`;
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

  const expectSecretNote = history.mode !== "composed_t1";
  return sliced.map((row) => {
    const base: ObservedPostRow = {
      id: row.id,
      category: row.category,
      score: row.score,
      published: row.published,
      hasSecretNote: expectSecretNote,
    };
    if (!history.includeAuthor) return base;
    const author = visAuthors.get(row.authorId);
    return {
      ...base,
      author: author ? { id: author.id, name: author.name } : null,
    };
  });
}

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

function toVibormDepth1(node: PostWhereDepth1): Record<string, unknown> {
  if (node.kind === "AND") return { AND: node.items.map(toVibormLeaf) };
  if (node.kind === "OR") return { OR: node.items.map(toVibormLeaf) };
  if (node.kind === "NOT") return { NOT: toVibormLeaf(node.item) };
  return toVibormLeaf(node);
}

function toVibormWhere(
  where: PostWhere | null
): Record<string, unknown> | undefined {
  if (!where) return undefined;
  if (where.kind === "AND2") return { AND: where.items.map(toVibormDepth1) };
  if (where.kind === "OR2") return { OR: where.items.map(toVibormDepth1) };
  if (where.kind === "NOT2") return { NOT: toVibormDepth1(where.item) };
  return toVibormDepth1(where);
}

// Generators (all primitives / records so `canShrinkWithoutContext` holds!)
const authorArb: fc.Arbitrary<GeneratedAuthor> = fc.record({
  id: fc.constant(0),
  name: fc.constantFrom("Alice", "Bob", "Charlie", "Dana"),
  tier: fc.constantFrom<number | null>(null, 1, 2),
  tenantId: fc.constantFrom<"t1" | "t2">("t1", "t2"),
  deleted: fc.boolean(),
});

const postArb: fc.Arbitrary<GeneratedPost> = fc.record({
  id: fc.constant(0),
  title: fc.constantFrom(
    "alpha",
    "100% real",
    "a_b_c",
    "path\\dir",
    "Café",
    "café",
    ""
  ),
  category: fc.constantFrom<string | null>(null, "news", "tech", "ops"),
  score: fc.constantFrom<number | null>(null, -5, 0, 10, 10),
  published: fc.boolean(),
  tenantId: fc.constantFrom<"t1" | "t2">("t1", "t2"),
  authorIndex: fc.integer({ min: 0, max: 3 }),
  deleted: fc.boolean(),
});

const scoreFilterArb: fc.Arbitrary<ScoreFilter> = fc.oneof(
  fc.record({
    op: fc.constant("eq" as const),
    value: fc.constantFrom<number | null>(null, -5, 0, 10),
  }),
  fc.record({
    op: fc.constant("not" as const),
    value: fc.constantFrom<number | null>(null, 0, 10),
  }),
  fc.record({ op: fc.constant("gt" as const), value: fc.constantFrom(-10, 0) }),
  fc.record({ op: fc.constant("lte" as const), value: fc.constantFrom(0, 10) }),
  fc.record({
    op: fc.constant("in" as const),
    values: fc.subarray([-5, 0, 10]),
  }),
  fc.record({
    op: fc.constant("notIn" as const),
    values: fc.subarray([-5, 0, 10]),
  })
);

const titleFilterArb: fc.Arbitrary<TitleFilter> = fc.record({
  op: fc.constantFrom<"contains" | "startsWith" | "endsWith">(
    "contains",
    "startsWith",
    "endsWith"
  ),
  value: fc.constantFrom(
    "",
    "a",
    "A",
    "%",
    "_",
    "\\",
    "100%",
    "a_b",
    "CAFÉ",
    "café"
  ),
  insensitive: fc.boolean(),
});

const categoryFilterArb: fc.Arbitrary<CategoryFilter> = fc.oneof(
  fc.record({
    op: fc.constant("eq" as const),
    value: fc.constantFrom<string | null>(null, "news", "tech"),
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
    value: fc.constantFrom<number | null>(null, 1, 2),
  })
);

const depth1Arb: fc.Arbitrary<PostWhereDepth1> = fc.oneof(
  leafArb,
  fc.record({
    kind: fc.constant("AND" as const),
    items: fc.array(leafArb, { minLength: 0, maxLength: 2 }),
  }),
  fc.record({
    kind: fc.constant("OR" as const),
    items: fc.array(leafArb, { minLength: 0, maxLength: 2 }),
  }),
  fc.record({ kind: fc.constant("NOT" as const), item: leafArb })
);

const whereArb: fc.Arbitrary<PostWhere | null> = fc.oneof(
  fc.constant(null),
  depth1Arb,
  fc.record({
    kind: fc.constant("AND2" as const),
    items: fc.array(depth1Arb, { minLength: 0, maxLength: 2 }),
  }),
  fc.record({
    kind: fc.constant("OR2" as const),
    items: fc.array(depth1Arb, { minLength: 0, maxLength: 2 }),
  }),
  fc.record({ kind: fc.constant("NOT2" as const), item: depth1Arb })
);

const queryHistoryArb: fc.Arbitrary<QueryHistory> = fc.record({
  mode: fc.constantFrom<QueryMode>(
    "plain",
    "softDelete",
    "permissions_t1",
    "composed_t1"
  ),
  authors: fc.array(authorArb, { minLength: 2, maxLength: 4 }),
  posts: fc.array(postArb, { minLength: 3, maxLength: 6 }),
  where: whereArb,
  orderBy: fc.constantFrom<"id" | "score" | "category">(
    "id",
    "score",
    "category"
  ),
  orderDir: fc.constantFrom<"asc" | "desc">("asc", "desc"),
  nulls: fc.constantFrom<"first" | "last">("first", "last"),
  distinct: fc.constantFrom<"none" | "category" | "published">(
    "none",
    "category",
    "published"
  ),
  skip: fc.integer({ min: 0, max: 2 }),
  take: fc.constantFrom<number | null>(null, 0, 2, 5),
  includeAuthor: fc.boolean(),
});

interface DifferentialExpected {
  readonly pglite: readonly ObservedPostRow[];
  readonly sqlite3: readonly ObservedPostRow[];
}

oracleProperty<QueryHistory, DifferentialExpected>({
  id: "viborm.query.differential-pg-sqlite",
  law: {
    statement:
      "For any dynamically generated author/post dataset and depth <= 2 boolean query tree (with NULL filters, escaped LIKE wildcards, orderBy ties with nulls first/last, distinct, pagination, include, and composed softDelete + permissions + defaultOmit), live PGlite and SQLite3 match the dialect-aware relational reference model with zero cross-tenant or soft-delete leakage.",
    authority:
      "docs/content/docs/extensions/permissions.mdx (§1, §11), docs/content/docs/extensions/soft-delete.mdx (With other extensions), docs/content/docs/extensions/omit.mdx (Results and overrides), tests/raptor3/g4/unit01/repair2.test.ts (Q-W01 empty logical arm)",
    limits:
      "PGlite & SQLite3 on 2-model schema. Unicode case-folding is dialect-parameterized (PG ILIKE vs SQLite ASCII LOWER). Open maintainer confirmation: 2-valued EXISTS semantics of NOT { author: { is: ... } } on NULL/hidden authors.",
  },
  owns: ["src/permissions/compile.ts", "src/soft-delete/index.ts"],
  histories: {
    arbitrary: queryHistoryArb,
    runs: 50,
    fixedSeeds: [20_261_208],
    states: [
      "depth2NotOrNull",
      "escapedWildcardPositiveMatch",
      "crossTenantAuthorSideChannel",
      "composedSoftDeletePermissionsOmit",
      "orderByTiesAndNullsFirstLast",
      "emptyInAndEmptyOr",
      "softDeletedAuthorOfLivePost",
      "unicodeCaseFoldingDialectAware",
    ],
    constructed: [
      {
        name: "depth2-not-or-null-and-ties-nulls-first",
        enters: ["depth2NotOrNull", "orderByTiesAndNullsFirstLast"],
        build: () => ({
          mode: "plain",
          authors: [
            { id: 0, name: "Alice", tier: 1, tenantId: "t1", deleted: false },
            { id: 0, name: "Bob", tier: null, tenantId: "t1", deleted: false },
          ],
          posts: [
            {
              id: 0,
              title: "alpha",
              category: null,
              score: null,
              published: false,
              tenantId: "t1",
              authorIndex: 0,
              deleted: false,
            },
            {
              id: 0,
              title: "alpha",
              category: "news",
              score: 10,
              published: false,
              tenantId: "t1",
              authorIndex: 0,
              deleted: false,
            },
            {
              id: 0,
              title: "alpha",
              category: "tech",
              score: 10,
              published: true,
              tenantId: "t1",
              authorIndex: 1,
              deleted: false,
            },
          ],
          where: {
            kind: "NOT2",
            item: {
              kind: "OR",
              items: [
                { kind: "score", filter: { op: "eq", value: 10 } },
                { kind: "published", value: true },
              ],
            },
          },
          orderBy: "score",
          orderDir: "asc",
          nulls: "first",
          distinct: "none",
          skip: 0,
          take: null,
          includeAuthor: false,
        }),
      },
      {
        name: "escaped-wildcard-positive-and-unicode-folding",
        enters: [
          "escapedWildcardPositiveMatch",
          "unicodeCaseFoldingDialectAware",
        ],
        build: () => ({
          mode: "plain",
          authors: [
            { id: 0, name: "Alice", tier: 1, tenantId: "t1", deleted: false },
            { id: 0, name: "Bob", tier: 2, tenantId: "t1", deleted: false },
          ],
          posts: [
            {
              id: 0,
              title: "100% real",
              category: "news",
              score: 0,
              published: true,
              tenantId: "t1",
              authorIndex: 0,
              deleted: false,
            },
            {
              id: 0,
              title: "a_b_c",
              category: "news",
              score: 10,
              published: true,
              tenantId: "t1",
              authorIndex: 0,
              deleted: false,
            },
            {
              id: 0,
              title: "path\\dir",
              category: "tech",
              score: -5,
              published: true,
              tenantId: "t1",
              authorIndex: 1,
              deleted: false,
            },
            {
              id: 0,
              title: "Café",
              category: "ops",
              score: 0,
              published: true,
              tenantId: "t1",
              authorIndex: 1,
              deleted: false,
            },
          ],
          where: {
            kind: "OR",
            items: [
              {
                kind: "title",
                filter: { op: "contains", value: "100%", insensitive: false },
              },
              {
                kind: "title",
                filter: { op: "contains", value: "CAFÉ", insensitive: true },
              },
            ],
          },
          orderBy: "id",
          orderDir: "asc",
          nulls: "last",
          distinct: "none",
          skip: 0,
          take: null,
          includeAuthor: false,
        }),
      },
      {
        name: "cross-tenant-side-channel-and-composed-extensions",
        enters: [
          "crossTenantAuthorSideChannel",
          "composedSoftDeletePermissionsOmit",
          "softDeletedAuthorOfLivePost",
        ],
        build: () => ({
          mode: "composed_t1",
          authors: [
            { id: 0, name: "Alice", tier: 1, tenantId: "t1", deleted: false },
            // Soft-deleted t1 author referenced by live t1 post:
            { id: 0, name: "Bob", tier: 2, tenantId: "t1", deleted: true },
            // Forbidden t2 author referenced by live t1 post (cross-tenant side channel!):
            { id: 0, name: "Dana", tier: 2, tenantId: "t2", deleted: false },
          ],
          posts: [
            {
              id: 0,
              title: "alpha",
              category: "news",
              score: 10,
              published: true,
              tenantId: "t1",
              authorIndex: 0,
              deleted: false,
            },
            {
              id: 0,
              title: "alpha",
              category: "tech",
              score: 0,
              published: true,
              tenantId: "t1",
              authorIndex: 1,
              deleted: false,
            },
            {
              id: 0,
              title: "alpha",
              category: "ops",
              score: -5,
              published: true,
              tenantId: "t1",
              authorIndex: 2,
              deleted: false,
            },
            {
              id: 0,
              title: "alpha",
              category: "news",
              score: 10,
              published: true,
              tenantId: "t1",
              authorIndex: 0,
              deleted: true,
            },
          ],
          where: {
            kind: "NOT",
            item: { kind: "authorTierEq", value: 2 },
          },
          orderBy: "category",
          orderDir: "asc",
          nulls: "last",
          distinct: "none",
          skip: 0,
          take: null,
          includeAuthor: true,
        }),
      },
      {
        name: "empty-in-and-empty-or",
        enters: ["emptyInAndEmptyOr"],
        build: () => ({
          mode: "plain",
          authors: [
            { id: 0, name: "Alice", tier: 1, tenantId: "t1", deleted: false },
            { id: 0, name: "Bob", tier: 2, tenantId: "t1", deleted: false },
          ],
          posts: [
            {
              id: 0,
              title: "alpha",
              category: "news",
              score: 10,
              published: true,
              tenantId: "t1",
              authorIndex: 0,
              deleted: false,
            },
            {
              id: 0,
              title: "alpha",
              category: null,
              score: null,
              published: false,
              tenantId: "t1",
              authorIndex: 1,
              deleted: false,
            },
            {
              id: 0,
              title: "alpha",
              category: "ops",
              score: 0,
              published: true,
              tenantId: "t1",
              authorIndex: 0,
              deleted: false,
            },
          ],
          where: {
            kind: "OR2",
            items: [
              { kind: "OR", items: [] },
              { kind: "score", filter: { op: "in", values: [] } },
            ],
          },
          orderBy: "id",
          orderDir: "desc",
          nulls: "first",
          distinct: "none",
          skip: 0,
          take: null,
          includeAuthor: false,
        }),
      },
    ],
    fixed: [
      {
        name: "composed-default-omit-hides-secretNote",
        history: {
          mode: "composed_t1",
          authors: [
            { id: 0, name: "Alice", tier: 1, tenantId: "t1", deleted: false },
            { id: 0, name: "Dana", tier: 2, tenantId: "t2", deleted: false },
          ],
          posts: [
            {
              id: 0,
              title: "a_b_c",
              category: "news",
              score: 10,
              published: true,
              tenantId: "t1",
              authorIndex: 0,
              deleted: false,
            },
            {
              id: 0,
              title: "100% real",
              category: "tech",
              score: 0,
              published: true,
              tenantId: "t1",
              authorIndex: 1,
              deleted: false,
            },
            {
              id: 0,
              title: "path\\dir",
              category: null,
              score: null,
              published: false,
              tenantId: "t2",
              authorIndex: 1,
              deleted: false,
            },
          ],
          where: {
            kind: "title",
            filter: { op: "contains", value: "_", insensitive: false },
          },
          orderBy: "id",
          orderDir: "asc",
          nulls: "last",
          distinct: "none",
          skip: 0,
          take: 5,
          includeAuthor: true,
        },
      },
      {
        name: "or-of-empty-and-is-vacuous-false-q-w01",
        history: {
          mode: "plain",
          authors: [
            {
              id: 0,
              name: "Alice",
              tier: null,
              tenantId: "t1",
              deleted: false,
            },
            { id: 0, name: "Bob", tier: 1, tenantId: "t1", deleted: false },
          ],
          posts: [
            {
              id: 0,
              title: "alpha",
              category: null,
              score: null,
              published: false,
              tenantId: "t1",
              authorIndex: 0,
              deleted: false,
            },
            {
              id: 0,
              title: "alpha",
              category: "news",
              score: 10,
              published: true,
              tenantId: "t1",
              authorIndex: 1,
              deleted: false,
            },
            {
              id: 0,
              title: "alpha",
              category: "ops",
              score: 0,
              published: false,
              tenantId: "t1",
              authorIndex: 0,
              deleted: false,
            },
          ],
          where: { kind: "OR2", items: [{ kind: "AND", items: [] }] },
          orderBy: "id",
          orderDir: "asc",
          nulls: "first",
          distinct: "none",
          skip: 0,
          take: null,
          includeAuthor: false,
        },
      },
    ],
  },
  model: (history) => ({
    pglite: runReferenceQuery(history, "pglite"),
    sqlite3: runReferenceQuery(history, "sqlite3"),
  }),
  driver: async (history, observe) => {
    const { authors, posts } = resolveRows(history);

    // Record reach states cleanly from history shape.
    if (history.where?.kind === "NOT2" && history.where.item.kind === "OR") {
      observe("reach", "depth2NotOrNull");
    }
    if (
      posts.some(
        (p) =>
          p.title.includes("%") ||
          p.title.includes("_") ||
          p.title.includes("\\")
      ) &&
      JSON.stringify(history.where).includes("%")
    ) {
      observe("reach", "escapedWildcardPositiveMatch");
    }
    if (
      posts.some((p) => p.title.includes("é")) &&
      JSON.stringify(history.where).includes("É")
    ) {
      observe("reach", "unicodeCaseFoldingDialectAware");
    }
    if (
      (history.mode === "permissions_t1" || history.mode === "composed_t1") &&
      posts.some((p) => {
        const a = authors.find((x) => x.id === p.authorId);
        return p.tenantId === "t1" && a?.tenantId === "t2";
      })
    ) {
      observe("reach", "crossTenantAuthorSideChannel");
    }
    if (history.mode === "composed_t1") {
      observe("reach", "composedSoftDeletePermissionsOmit");
    }
    if (
      (history.mode === "softDelete" || history.mode === "composed_t1") &&
      posts.some((p) => {
        const a = authors.find((x) => x.id === p.authorId);
        return !p.deleted && a?.deleted === true;
      })
    ) {
      observe("reach", "softDeletedAuthorOfLivePost");
    }
    if (history.orderBy !== "id") {
      observe("reach", "orderByTiesAndNullsFirstLast");
    }
    if (
      history.where?.kind === "OR2" &&
      history.where.items.some((i) => i.kind === "OR" && i.items.length === 0)
    ) {
      observe("reach", "emptyInAndEmptyOr");
    }

    const runOnDialect = async (
      dialect: Dialect
    ): Promise<ObservedPostRow[]> => {
      const suite = suites[dialect];
      await suite.plain.post.deleteMany();
      await suite.plain.author.deleteMany();
      for (const a of authors) {
        await suite.plain.author.create({
          data: {
            id: a.id,
            name: a.name,
            tier: a.tier,
            tenantId: a.tenantId,
            deletedAt: a.deleted ? new Date("2026-01-01T00:00:00.000Z") : null,
          },
        });
      }
      for (const p of posts) {
        await suite.plain.post.create({
          data: {
            id: p.id,
            title: p.title,
            category: p.category,
            score: p.score,
            published: p.published,
            tenantId: p.tenantId,
            authorId: p.authorId,
            lockedTag: "initial",
            secretNote: `secret-${p.id}`,
            deletedAt: p.deleted ? new Date("2026-02-01T00:00:00.000Z") : null,
            deletedBy: null,
          },
        });
      }

      const client =
        history.mode === "plain"
          ? suite.plain
          : history.mode === "softDelete"
            ? suite.plain.$extends(buildSoftDeleteExt())
            : history.mode === "permissions_t1"
              ? (
                  suite.plain.$extends(buildPermissionsPolicy()) as unknown as {
                    $as: (a: { tenantId: string; admin: boolean }) => unknown;
                  }
                ).$as({ tenantId: "t1", admin: false })
              : (
                  suite.plain
                    .$extends(buildSoftDeleteExt())
                    .$extends(buildPermissionsPolicy())
                    .$extends(
                      defaultOmit({ post: { secretNote: true } })
                    ) as unknown as {
                    $as: (a: { tenantId: string; admin: boolean }) => unknown;
                  }
                ).$as({ tenantId: "t1", admin: false });

      const orderBy =
        history.orderBy === "id"
          ? { id: history.orderDir }
          : [
              {
                [history.orderBy]: {
                  sort: history.orderDir,
                  nulls: history.nulls,
                },
              },
              { id: history.orderDir },
            ];

      const args: Record<string, unknown> = {
        where: toVibormWhere(history.where),
        orderBy,
        ...(history.distinct !== "none"
          ? { distinct: [history.distinct] }
          : {}),
        ...(history.skip > 0 ? { skip: history.skip } : {}),
        ...(history.take !== null ? { take: history.take } : {}),
        ...(history.includeAuthor
          ? { include: { author: { select: { id: true, name: true } } } }
          : {}),
      };

      const rows = (await (
        client as {
          post: {
            findMany: (a: Record<string, unknown>) => Promise<
              Array<{
                id: number;
                category: string | null;
                score: number | null;
                published: boolean;
                secretNote?: string;
                author?: { id: number; name: string } | null;
              }>
            >;
          };
        }
      ).post.findMany(args)) as Array<{
        id: number;
        category: string | null;
        score: number | null;
        published: boolean;
        secretNote?: string;
        author?: { id: number; name: string } | null;
      }>;

      return rows.map((row) => ({
        id: row.id,
        category: row.category,
        score: row.score,
        published: row.published,
        hasSecretNote: "secretNote" in row && row.secretNote !== undefined,
        ...(history.includeAuthor
          ? {
              author: row.author
                ? { id: row.author.id, name: row.author.name }
                : null,
            }
          : {}),
      }));
    };

    try {
      const pgRows = await runOnDialect("pglite");
      const sqliteRows = await runOnDialect("sqlite3");
      observe("pglite", pgRows);
      observe("sqlite3", sqliteRows);
    } catch (error) {
      observe(
        "error",
        error instanceof Error
          ? `${error.name}: ${error.message}`
          : String(error)
      );
    }
  },
  check: (_history, observations, expected) => {
    const err = observations.find((o) => o.checkpoint === "error")?.value;
    if (err !== undefined) {
      return violation(
        "error",
        `unexpected error during differential query: ${String(err)}`,
        "pglite matches reference model"
      );
    }
    const pgObs = observations.find((o) => o.checkpoint === "pglite")?.value;
    const sqliteObs = observations.find(
      (o) => o.checkpoint === "sqlite3"
    )?.value;
    return (
      differs(
        "pglite",
        "pglite matches reference model",
        pgObs,
        expected.pglite,
        "PGlite output diverged from reference model"
      ) ??
      differs(
        "sqlite3",
        "sqlite3 matches reference model",
        sqliteObs,
        expected.sqlite3,
        "SQLite3 output diverged from reference model"
      ) ??
      pass
    );
  },
  calibrations: [
    {
      name: "rejects defaultOmit leak of secretNote in composed mode",
      law: "pglite matches reference model",
      history: { fixed: "composed-default-omit-hides-secretNote" },
      corrupt: (trace) => {
        const entry = trace.find(
          (o) =>
            o.checkpoint === "pglite" &&
            Array.isArray(o.value) &&
            o.value.length > 0
        );
        if (!entry) return undefined;
        const rows = [...(entry.value as ObservedPostRow[])];
        rows[0] = { ...rows[0]!, hasSecretNote: true };
        return trace.map((o) => (o === entry ? { ...o, value: rows } : o));
      },
    },
    {
      name: "rejects cross-tenant author leak on sqlite3 include",
      law: "sqlite3 matches reference model",
      history: {
        constructed: "cross-tenant-side-channel-and-composed-extensions",
      },
      corrupt: (trace) => {
        const entry = trace.find(
          (o) =>
            o.checkpoint === "sqlite3" &&
            Array.isArray(o.value) &&
            o.value.length > 0
        );
        if (!entry) return undefined;
        const rows = [...(entry.value as ObservedPostRow[])];
        const idx = rows.findIndex((r) => r.author === null);
        if (idx === -1) return undefined;
        rows[idx] = { ...rows[idx]!, author: { id: 3, name: "Dana" } };
        return trace.map((o) => (o === entry ? { ...o, value: rows } : o));
      },
    },
  ],
});

// =============================================================================
// 2. Permissions Write Gates, Field Gates, $access & SoftDelete Lifecycle Oracle
// =============================================================================

type ExtensionWriteCase =
  | "create-allowed-vs-forbidden-tenant"
  | "field-write-gate-refuses-non-admin-allows-admin"
  | "upsert-existing-row-forbidden-by-update-gate"
  | "access-projection-root-and-nested-include"
  | "softdelete-tombstone-deleted-modes-restore-and-purge"
  | "softdelete-config-guards-actorId-deletedBy-and-hard-mode";

const EXTENSION_WRITE_CASES: readonly ExtensionWriteCase[] = [
  "create-allowed-vs-forbidden-tenant",
  "field-write-gate-refuses-non-admin-allows-admin",
  "upsert-existing-row-forbidden-by-update-gate",
  "access-projection-root-and-nested-include",
  "softdelete-tombstone-deleted-modes-restore-and-purge",
  "softdelete-config-guards-actorId-deletedBy-and-hard-mode",
];

function expectedExtensionWriteOutcome(kind: ExtensionWriteCase): unknown {
  switch (kind) {
    case "create-allowed-vs-forbidden-tenant":
      return { allowedCreated: true, forbiddenRefused: true };
    case "field-write-gate-refuses-non-admin-allows-admin":
      return {
        nonAdminNormalFieldOk: true,
        nonAdminLockedFieldRefused: true,
        adminLockedFieldOk: true,
        finalLockedTag: "admin-set",
      };
    case "upsert-existing-row-forbidden-by-update-gate":
      return {
        upsertRefused: true,
        titleUnchanged: "published-post",
      };
    case "access-projection-root-and-nested-include":
      return {
        memberRows: [
          {
            id: 10,
            access: { read: true, update: true, delete: true, admin: false },
            authorAccess: {
              read: true,
              update: true,
              delete: true,
              admin: false,
            },
          },
          {
            id: 11,
            access: { read: true, update: false, delete: true, admin: false },
            authorAccess: {
              read: true,
              update: true,
              delete: true,
              admin: false,
            },
          },
        ],
        adminCanUpdatePublished: true,
      };
    case "softdelete-tombstone-deleted-modes-restore-and-purge":
      return {
        liveAfterDelete: 0,
        onlyDeletedAfterDelete: 1,
        includeDeletedAfterDelete: 1,
        liveAfterRestore: 1,
        liveAfterRestoreMany: 1,
        includeDeletedAfterPurge: 0,
        includeDeletedAfterPurgeMany: 0,
        secretOmittedInComposed: true,
      };
    case "softdelete-config-guards-actorId-deletedBy-and-hard-mode":
      return {
        unknownModelRefused: true,
        unknownFieldRefused: true,
        nonDatetimeFieldRefused: true,
        nonNullableDatetimeRefused: true,
        arrayDatetimeRefused: true,
        bothActorAndActorIdRefused: true,
        unlistedModelStillHardDeleted: true,
        deletedByStamped: "actor-42",
        deletedByClearedOnRestore: true,
        hardDeleteRemovedRow: true,
      };
    default: {
      const exhaustive: never = kind;
      return exhaustive;
    }
  }
}

oracleProperty<
  ExtensionWriteCase,
  { readonly pglite: unknown; readonly sqlite3: unknown }
>({
  id: "viborm.permissions.write-gates-and-access",
  law: {
    statement:
      "On both live PGlite and SQLite3, permissions enforce create/update/field-write gates and refuse upsert over existing rows failing the update gate, $access reports exact per-row action booleans on roots and nested includes, and softDelete tombstones/restores/purges accurately while composed with permissions and defaultOmit.",
    authority:
      "docs/content/docs/extensions/permissions.mdx (§1, §9 Asking $access, field write gates), docs/content/docs/extensions/soft-delete.mdx (restore, purge, deleted: only/include)",
    limits:
      "Covers PGlite & SQLite3 on 2-model author/post schema. Raw SQL ($queryRaw/$executeRaw) is unfiltered by design (permissions.mdx Boundaries). soft-delete/index.ts surviving mutants (5/76): L177/L217 `meta: { extension: NAME }` (4 equivalent mutants stripped by default error metadata sanitization) and L221 `.models(managed)` refusal of `mode` on unmanaged models. Out-of-scope permissions/compile.ts branches owned by unit/permissions and permissions-app suites: tenant shorthand (`tenant`/`except`), `now` rule operand, retired `arms` key error, `operations` remapping, `create: false` static denial, and cross-relation policy clauses.",
  },
  owns: ["src/permissions/compile.ts", "src/soft-delete/index.ts"],
  histories: {
    enumerated: EXTENSION_WRITE_CASES,
    states: [
      "createGate",
      "fieldWriteGate",
      "upsertUpdateGate",
      "accessProjection",
      "softDeleteLifecycle",
    ],
  },
  label: (c) => c,
  model: (c) => {
    const exp = expectedExtensionWriteOutcome(c);
    return { pglite: exp, sqlite3: exp };
  },
  driver: async (kind, observe) => {
    const runDialect = async (dialect: Dialect): Promise<unknown> => {
      const suite = suites[dialect];
      await suite.plain.post.deleteMany();
      await suite.plain.author.deleteMany();
      await suite.plain.author.create({
        data: {
          id: 1,
          name: "Alice",
          tier: 1,
          tenantId: "t1",
          deletedAt: null,
        },
      });
      await suite.plain.author.create({
        data: { id: 2, name: "Dana", tier: 2, tenantId: "t2", deletedAt: null },
      });

      const freshPermBase = suite.plain.$extends(buildPermissionsPolicy());
      const freshComposedBase = suite.plain
        .$extends(buildSoftDeleteExt())
        .$extends(buildPermissionsPolicy())
        .$extends(defaultOmit({ post: { secretNote: true } }));

      const asT1Member = (
        freshPermBase as unknown as {
          $as: (a: { tenantId: string; admin: boolean }) => any;
        }
      ).$as({ tenantId: "t1", admin: false });
      const asT1Admin = (
        freshPermBase as unknown as {
          $as: (a: { tenantId: string; admin: boolean }) => any;
        }
      ).$as({ tenantId: "t1", admin: true });
      const composedT1 = (
        freshComposedBase as unknown as {
          $as: (a: { tenantId: string; admin: boolean }) => any;
        }
      ).$as({ tenantId: "t1", admin: false });

      switch (kind) {
        case "create-allowed-vs-forbidden-tenant": {
          await asT1Member.post.create({
            data: {
              id: 10,
              title: "mine",
              category: "news",
              score: 1,
              published: false,
              tenantId: "t1",
              authorId: 1,
              lockedTag: "init",
              secretNote: "s1",
              deletedAt: null,
            },
          });
          let forbiddenRefused = false;
          try {
            await asT1Member.post.create({
              data: {
                id: 11,
                title: "other",
                category: "news",
                score: 1,
                published: false,
                tenantId: "t2",
                authorId: 2,
                lockedTag: "init",
                secretNote: "s2",
                deletedAt: null,
              },
            });
          } catch (error) {
            forbiddenRefused = error instanceof ForbiddenError;
          }
          return { allowedCreated: true, forbiddenRefused };
        }
        case "field-write-gate-refuses-non-admin-allows-admin": {
          await suite.plain.post.create({
            data: {
              id: 10,
              title: "draft",
              category: "news",
              score: 1,
              published: false,
              tenantId: "t1",
              authorId: 1,
              lockedTag: "initial",
              secretNote: "s1",
              deletedAt: null,
            },
          });
          await asT1Member.post.update({
            where: { id: 10 },
            data: { title: "edited" },
          });
          let nonAdminLockedFieldRefused = false;
          try {
            await asT1Member.post.update({
              where: { id: 10 },
              data: { lockedTag: "hacked" },
            });
          } catch (error) {
            nonAdminLockedFieldRefused = error instanceof NotFoundError;
          }
          await asT1Admin.post.update({
            where: { id: 10 },
            data: { lockedTag: "admin-set" },
          });
          const finalRow = await suite.plain.post.findUnique({
            where: { id: 10 },
          });
          return {
            nonAdminNormalFieldOk: true,
            nonAdminLockedFieldRefused,
            adminLockedFieldOk: true,
            finalLockedTag: finalRow?.lockedTag,
          };
        }
        case "upsert-existing-row-forbidden-by-update-gate": {
          // Row 10 is published=true in t1: readable by t1 member, but `update`
          // requires `published: false` -> upsert on existing row MUST refuse!
          await suite.plain.post.create({
            data: {
              id: 10,
              title: "published-post",
              category: "news",
              score: 1,
              published: true,
              tenantId: "t1",
              authorId: 1,
              lockedTag: "initial",
              secretNote: "s1",
              deletedAt: null,
            },
          });
          let upsertRefused = false;
          try {
            await asT1Member.post.upsert({
              where: { id: 10 },
              create: {
                id: 10,
                title: "should-not-create",
                category: "news",
                score: 2,
                published: false,
                tenantId: "t1",
                authorId: 1,
                lockedTag: "initial",
                secretNote: "s1",
                deletedAt: null,
              },
              update: { title: "should-not-update" },
            });
          } catch (error) {
            // Documented in permissions.mdx L1563: when `update` fails on an
            // existing row and the create arm attempts the same unique key,
            // it refuses with UniqueConstraintError without mutating the row.
            upsertRefused =
              error instanceof UniqueConstraintError ||
              error instanceof ForbiddenError;
          }
          const unchanged = await suite.plain.post.findUnique({
            where: { id: 10 },
          });
          return {
            upsertRefused,
            titleUnchanged: unchanged?.title,
          };
        }
        case "access-projection-root-and-nested-include": {
          await suite.plain.post.create({
            data: {
              id: 10,
              title: "draft",
              category: "news",
              score: 1,
              published: false,
              tenantId: "t1",
              authorId: 1,
              lockedTag: "initial",
              secretNote: "s1",
              deletedAt: null,
            },
          });
          await suite.plain.post.create({
            data: {
              id: 11,
              title: "live",
              category: "news",
              score: 2,
              published: true,
              tenantId: "t1",
              authorId: 1,
              lockedTag: "initial",
              secretNote: "s2",
              deletedAt: null,
            },
          });
          const memberRows = await asT1Member.post.findMany({
            orderBy: { id: "asc" },
            select: {
              id: true,
              $access: ["read", "update", "delete", "admin"],
              author: {
                select: {
                  $access: ["read", "update", "delete", "admin"],
                },
              },
            },
          });
          const adminRow = await asT1Admin.post.findUnique({
            where: { id: 11 },
            select: { $access: ["update"] },
          });
          return {
            memberRows: memberRows.map(
              (r: {
                id: number;
                $access: Record<string, boolean>;
                author: { $access: Record<string, boolean> } | null;
              }) => ({
                id: r.id,
                access: r.$access,
                authorAccess: r.author?.$access ?? null,
              })
            ),
            adminCanUpdatePublished: adminRow?.$access.update === true,
          };
        }
        case "softdelete-tombstone-deleted-modes-restore-and-purge": {
          await suite.plain.post.create({
            data: {
              id: 10,
              title: "draft",
              category: "news",
              score: 1,
              published: false,
              tenantId: "t1",
              authorId: 1,
              lockedTag: "initial",
              secretNote: "top-secret",
              deletedAt: null,
            },
          });
          await composedT1.post.delete({ where: { id: 10 } });
          const liveAfterDelete = (await composedT1.post.findMany()).length;
          const onlyDeleted = await composedT1.post.findMany({
            deleted: "only",
          });
          const includeDeleted = await composedT1.post.findMany({
            deleted: "with",
          });
          const secretOmittedInComposed =
            onlyDeleted.length === 1 && !("secretNote" in onlyDeleted[0]);
          await composedT1.post.restore({ where: { id: 10 } });
          const liveAfterRestore = (await composedT1.post.findMany()).length;
          await composedT1.post.deleteMany({ where: { id: 10 } });
          await composedT1.post.restoreMany({ where: { id: 10 } });
          const liveAfterRestoreMany = (await composedT1.post.findMany())
            .length;
          await composedT1.post.delete({ where: { id: 10 } });
          await composedT1.post.purge({ where: { id: 10 } });
          const includeDeletedAfterPurge = (
            await composedT1.post.findMany({ deleted: "with" })
          ).length;
          await suite.plain.post.create({
            data: {
              id: 12,
              title: "draft-2",
              category: "news",
              score: 1,
              published: false,
              tenantId: "t1",
              authorId: 1,
              lockedTag: "initial",
              secretNote: "s2",
              deletedAt: null,
              deletedBy: null,
            },
          });
          await composedT1.post.deleteMany({ where: { id: 12 } });
          await composedT1.post.purgeMany({ where: { id: 12 } });
          const includeDeletedAfterPurgeMany = (
            await composedT1.post.findMany({ deleted: "with" })
          ).length;
          return {
            liveAfterDelete,
            onlyDeletedAfterDelete: onlyDeleted.length,
            includeDeletedAfterDelete: includeDeleted.length,
            liveAfterRestore,
            liveAfterRestoreMany,
            includeDeletedAfterPurge,
            includeDeletedAfterPurgeMany,
            secretOmittedInComposed,
          };
        }
        case "softdelete-config-guards-actorId-deletedBy-and-hard-mode": {
          const refusesInit = (
            fn: () => unknown,
            messagePart?: string
          ): boolean => {
            try {
              fn();
              return false;
            } catch (error) {
              return (
                error instanceof ClientInitializationError &&
                (messagePart === undefined ||
                  error.message.includes(messagePart))
              );
            }
          };
          const badDriver = new SQLite3Driver();
          let nonNullableDatetimeRefused = false;
          let arrayDatetimeRefused = false;
          try {
            const badSchemaClient = createClient({
              schema: {
                bad: s.model({
                  id: s.int().id(),
                  nonNullDt: s.dateTime(),
                  arrayDt: s.dateTime().array().nullable(),
                }),
              },
              driver: badDriver,
            });
            nonNullableDatetimeRefused = refusesInit(
              () =>
                badSchemaClient.$extends(
                  softDelete({
                    models: { bad: { deletedAt: "nonNullDt" } } as never,
                  })
                ),
              "must be a nullable DateTime field"
            );
            arrayDatetimeRefused = refusesInit(
              () =>
                badSchemaClient.$extends(
                  softDelete({
                    models: { bad: { deletedAt: "arrayDt" } } as never,
                  })
                ),
              "must be a nullable DateTime field"
            );
          } finally {
            await badDriver.disconnect();
          }
          const unknownModelRefused = refusesInit(() =>
            suite.plain.$extends(
              softDelete({
                models: { ghost: { deletedAt: "deletedAt" } } as never,
              })
            )
          );
          const unknownFieldRefused = refusesInit(() =>
            suite.plain.$extends(
              softDelete({
                models: { post: { deletedAt: "missingField" } } as never,
              })
            )
          );
          const nonDatetimeFieldRefused = refusesInit(
            () =>
              suite.plain.$extends(
                softDelete({
                  models: { post: { deletedAt: "title" } } as never,
                })
              ),
            "must be a nullable DateTime field"
          );
          const bothActorAndActorIdRefused = refusesInit(
            () =>
              softDelete({
                models: { post: { deletedAt: "deletedAt" } },
                actorId: "a",
                actor: "b",
              }),
            "not both actorId and actor"
          );

          const sdPostOnly = suite.plain.$extends(
            softDelete({
              models: {
                post: { deletedAt: "deletedAt", deletedBy: "deletedBy" },
              },
              actorId: "actor-42",
            })
          );
          await suite.plain.author.create({
            data: {
              id: 99,
              name: "Temp",
              tier: 1,
              tenantId: "t1",
              deletedAt: null,
            },
          });
          await sdPostOnly.author.delete({ where: { id: 99 } });
          const unlistedModelStillHardDeleted =
            (await suite.plain.author.findUnique({ where: { id: 99 } })) ===
            null;
          await suite.plain.post.create({
            data: {
              id: 10,
              title: "actor-test",
              category: "news",
              score: 1,
              published: false,
              tenantId: "t1",
              authorId: 1,
              lockedTag: "initial",
              secretNote: "s1",
              deletedAt: null,
              deletedBy: null,
            },
          });
          await sdPostOnly.post.delete({ where: { id: 10 } });
          const afterSoftDel = await suite.plain.post.findUnique({
            where: { id: 10 },
          });
          await sdPostOnly.post.restore({ where: { id: 10 } });
          const afterRestore = await suite.plain.post.findUnique({
            where: { id: 10 },
          });
          await sdPostOnly.post.delete({ where: { id: 10 }, mode: "hard" });
          const afterHardDel = await suite.plain.post.findUnique({
            where: { id: 10 },
          });

          return {
            unknownModelRefused,
            unknownFieldRefused,
            nonDatetimeFieldRefused,
            nonNullableDatetimeRefused,
            arrayDatetimeRefused,
            bothActorAndActorIdRefused,
            unlistedModelStillHardDeleted,
            deletedByStamped: afterSoftDel?.deletedBy,
            deletedByClearedOnRestore:
              afterRestore !== null && afterRestore.deletedBy === null,
            hardDeleteRemovedRow: afterHardDel === null,
          };
        }
        default: {
          const exhaustive: never = kind;
          return exhaustive;
        }
      }
    };

    try {
      observe("pglite", await runDialect("pglite"));
      observe("sqlite3", await runDialect("sqlite3"));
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
        `unexpected error during permissions/softDelete check: ${String(err)}`,
        "permission scenarios complete on both providers"
      );
    }
    const pgObs = observations.find((o) => o.checkpoint === "pglite")?.value;
    const sqliteObs = observations.find(
      (o) => o.checkpoint === "sqlite3"
    )?.value;
    return (
      differs(
        "pglite",
        "pglite extension write gate matches contract",
        pgObs,
        expected.pglite
      ) ??
      differs(
        "sqlite3",
        "sqlite3 extension write gate matches contract",
        sqliteObs,
        expected.sqlite3
      ) ??
      pass
    );
  },
  reached: (kind, obs) => {
    const hasBoth =
      obs.some((o) => o.checkpoint === "pglite") &&
      obs.some((o) => o.checkpoint === "sqlite3") &&
      !obs.some((o) => o.checkpoint === "error");
    if (!hasBoth) return [];
    switch (kind) {
      case "create-allowed-vs-forbidden-tenant":
        return ["createGate"];
      case "field-write-gate-refuses-non-admin-allows-admin":
        return ["fieldWriteGate"];
      case "upsert-existing-row-forbidden-by-update-gate":
        return ["upsertUpdateGate"];
      case "access-projection-root-and-nested-include":
        return ["accessProjection"];
      case "softdelete-tombstone-deleted-modes-restore-and-purge":
      case "softdelete-config-guards-actorId-deletedBy-and-hard-mode":
        return ["softDeleteLifecycle"];
      default: {
        const exhaustive: never = kind;
        return exhaustive;
      }
    }
  },
  calibrations: [
    {
      name: "rejects forbidden upsert that silently succeeded on pglite",
      law: "pglite extension write gate matches contract",
      history: { enumerated: "upsert-existing-row-forbidden-by-update-gate" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "pglite"
            ? {
                ...o,
                value: {
                  upsertRefused: false,
                  titleUnchanged: "should-not-update",
                },
              }
            : o
        ),
    },
  ],
});

// =============================================================================
// 3. Physical-Codec Differential Oracle (PGlite PostGIS vs SQLite3 + TIMETZ)
// =============================================================================

oracleProperty<"ordinary" | "dateline", boolean>({
  id: "viborm.query.postgis-bounds-plan",
  law: {
    statement:
      "A PostgreSQL viewport away from the poles and dateline admits a spatial index condition. An antimeridian crossing uses the exact coordinate arms alone.",
    authority:
      "docs/content/docs/schema/scalars/point.mdx — Bounds, src/adapters/AGENTS.md — GeoPoint index prefilters",
    limits:
      "PGlite with PostGIS and one GiST index. Disabling sequential scans establishes plan eligibility independently of table statistics. The codec oracle checks returned rows.",
  },
  owns: [
    "src/adapters/databases/postgres/postgres-adapter.ts",
    "src/adapters/shared/geo-point.ts",
  ],
  histories: {
    enumerated: ["ordinary", "dateline"],
    states: ["indexedViewport", "exactDateline"],
  },
  label: (shape) => shape,
  model: (shape) => shape === "ordinary",
  driver: async (shape, observe) => {
    const bounds =
      shape === "ordinary"
        ? { west: 2, east: 3, south: 48, north: 49 }
        : { west: 170, east: -170, south: 48, north: 49 };
    const statement = codecEngine.build(codecModel, "findMany", {
      where: { loc: { within: { bounds } } },
      select: { id: true },
    });
    const plan = await codecClients.pglite.$transaction(async (tx) => {
      await tx.$executeRaw(sql`SET LOCAL enable_seqscan = off`);
      return tx.$queryRaw<Record<string, unknown>>(
        sql`EXPLAIN (FORMAT JSON) ${statement}`
      );
    });
    const details = JSON.stringify(plan);
    if (!details.includes("Node Type"))
      throw new Error("Missing PostGIS query plan");
    observe(
      "plan",
      details.includes("oracle_loc_gist") && details.includes("Index Cond")
    );
  },
  check: (_, trace, expected) =>
    differs("plan", "spatial index eligibility", trace[0]?.value, expected) ??
    pass,
  reached: (shape, trace) =>
    trace[0]?.value !== (shape === "ordinary")
      ? []
      : shape === "ordinary"
        ? ["indexedViewport"]
        : ["exactDateline"],
  calibrations: [
    {
      name: "drops the ordinary viewport prefilter",
      law: "spatial index eligibility",
      history: { enumerated: "ordinary" },
      corrupt: (trace) => trace.map((o) => ({ ...o, value: false })),
    },
  ],
});

const offsets = {
  "+05:30": "2024-02-29T18:45:00.000Z",
  "-0330": "2024-03-01T03:45:00.000Z",
  "+05:3": null,
  "-03:": null,
  "+05:60": null,
};
oracleProperty<keyof typeof offsets, string | null>({
  id: "viborm.codecs.provider-timestamp-offset",
  law: {
    statement:
      "Complete numeric offsets are subtracted from local time. Truncated and out-of-range minutes are rejected.",
    authority: "src/validation/AGENTS.md — physical DateTime decoding",
    limits:
      "Provider text at the codec boundary. No database or host time zone involved.",
  },
  owns: ["src/validation/primitives/datetime-physical-codec.ts"],
  histories: {
    enumerated: ["+05:30", "-0330", "+05:3", "-03:", "+05:60"],
    states: ["crossDateOffset", "invalidOffsetRefused"],
  },
  label: (offset) => offset,
  model: (offset) => offsets[offset],
  driver: (offset, observe) => {
    const date = decodeProviderTimestamp(`2024-03-01 00:15:00${offset}`);
    observe("utc", date?.toISOString() ?? null);
  },
  check: (_, trace, expected) =>
    differs("utc", "provider offset", trace[0]?.value, expected) ?? pass,
  reached: (offset, trace) =>
    trace[0]?.value !== offsets[offset]
      ? []
      : offset === "+05:30"
        ? ["crossDateOffset"]
        : offsets[offset] === null
          ? ["invalidOffsetRefused"]
          : [],
  calibrations: [
    {
      name: "ignores the offset",
      law: "provider offset",
      history: { enumerated: "+05:30" },
      corrupt: (trace) =>
        trace.map((o) => ({ ...o, value: "2024-03-01T00:15:00.000Z" })),
    },
  ],
});

type CodecCase =
  | "decimal-numeric-order-not-lexicographic"
  | "bigint-above-max-safe-integer"
  | "datetime-boundary-0001-to-9999"
  | "datetime-eastern-tz-9999-boundary"
  | "blob-json-geopoint-roundtrip"
  | "postgres-timetz-utc-filter-equivalence";

const CODEC_CASES: readonly CodecCase[] = [
  "decimal-numeric-order-not-lexicographic",
  "bigint-above-max-safe-integer",
  "datetime-boundary-0001-to-9999",
  "datetime-eastern-tz-9999-boundary",
  "blob-json-geopoint-roundtrip",
  "postgres-timetz-utc-filter-equivalence",
];

function expectedCodecOutcome(kind: CodecCase): unknown {
  switch (kind) {
    case "decimal-numeric-order-not-lexicographic":
      return {
        orderedIds: ["neg", "tenth", "nine", "ten"],
        gtNineIds: ["ten"],
      };
    case "bigint-above-max-safe-integer":
      return {
        ids: ["b1", "b2"],
        bigStrings: ["9007199254740992", "9007199254740993"],
        allBigInt: true,
      };
    case "datetime-boundary-0001-to-9999":
      return {
        isos: [
          "0001-01-01T12:00:00.000Z",
          "2026-06-15T12:30:45.123Z",
          "9999-12-31T10:00:00.000Z",
        ],
      };
    case "datetime-eastern-tz-9999-boundary":
      return {
        paris: ["9999-12-31T23:59:59.000Z", "9999-12-31T23:59:59.999Z"],
        tokyo: ["9999-12-31T23:59:59.000Z", "9999-12-31T23:59:59.999Z"],
      };
    case "blob-json-geopoint-roundtrip":
      return {
        bytes: [0, 1, 127, 255],
        inside: ["r1"],
        outside: [],
        meta: adversarialDocument(),
        loc: { longitude: 2.3522, latitude: 48.8566 },
      };
    case "postgres-timetz-utc-filter-equivalence":
      return {
        matchedByUtcEquals: ["tz_plus2"],
      };
    default: {
      const exhaustive: never = kind;
      return exhaustive;
    }
  }
}

oracleProperty<
  CodecCase,
  { readonly pglite: unknown; readonly sqlite3: unknown }
>({
  id: "viborm.codecs.differential-pg-sqlite",
  law: {
    statement:
      "Physical scalar codecs (Decimal numeric ordering, BigInt > MAX_SAFE_INTEGER, boundary DateTime 0001..9999, Blob, JSON, PostGIS/SQLite GeoPoint, and UTC dates) retain their values on PGlite and SQLite3. PGlite also supports TIMETZ UTC equality and session timezone changes.",
    authority:
      "src/schema/scalars/AGENTS.md — Decimal, GeoPoint, DateTime & BigInt contracts",
    limits:
      "TIMETZ non-zero offset storage and session SET TIME ZONE are PostgreSQL-specific (verified on PGlite); SQLite3 has no native TIMETZ type or session timezone.",
  },
  owns: [
    "src/adapters/databases/postgres/postgres-adapter.ts",
    "src/validation/primitives/datetime-physical-codec.ts",
    "src/query-engine/raptor3/shared/query.ts",
  ],
  histories: {
    enumerated: CODEC_CASES,
    states: [
      "decimalNumericOrder",
      "bigIntAboveSafe",
      "dateTimeBoundaries",
      "binaryJsonGeoRoundtrip",
      "postgresTimetzUtc",
    ],
  },
  label: (c) => c,
  model: (c) => {
    const exp = expectedCodecOutcome(c);
    const sqlite3 =
      c === "postgres-timetz-utc-filter-equivalence"
        ? undefined
        : c === "datetime-eastern-tz-9999-boundary"
          ? ["9999-12-31T23:59:59.000Z", "9999-12-31T23:59:59.999Z"]
          : exp;
    return { pglite: exp, sqlite3 };
  },
  driver: async (kind, observe) => {
    const seedBase = async (c: CodecClient) => {
      await c.codecRow.deleteMany();
    };

    const runOnCodecClient = async (dialect: Dialect): Promise<unknown> => {
      if (kind === "postgres-timetz-utc-filter-equivalence") {
        await pgTimetzClient.timetzRow.deleteMany();
        // Legacy PG TIMETZ column holding non-zero offset (+02:00) == 08:00:00 UTC.
        await pgTimetzClient.$executeRawUnsafe(
          'INSERT INTO "timetz_oracle"."timetzRow" ("id", "atTime") VALUES ($1, $2), ($3, $4)',
          "tz_plus2",
          "10:00:00.000+02:00",
          "tz_other",
          "11:00:00.000+00:00"
        );
        const found = await pgTimetzClient.timetzRow.findMany({
          where: { atTime: { equals: "08:00:00" } },
          orderBy: { id: "asc" },
        });
        return { matchedByUtcEquals: found.map((r) => r.id) };
      }

      const client = codecClients[dialect];
      await seedBase(client);
      const baseLoc = { longitude: 2.3522, latitude: 48.8566 };
      const baseRaw = adversarialBytes();
      const baseMeta = adversarialDocument();
      const baseAt = new Date("2026-06-15T12:30:45.123Z");

      if (kind === "decimal-numeric-order-not-lexicographic") {
        for (const [id, amount] of [
          ["ten", "10"],
          ["nine", "9"],
          ["neg", "-2.5"],
          ["tenth", "0.1"],
        ] as const) {
          await client.codecRow.create({
            data: {
              id,
              amount,
              big: 1n,
              at: baseAt,
              raw: baseRaw,
              meta: baseMeta,
              loc: baseLoc,
            },
          });
        }
        const ordered = await client.codecRow.findMany({
          orderBy: { amount: "asc" },
        });
        const gtNine = await client.codecRow.findMany({
          where: { amount: { gt: "9" } },
          orderBy: { amount: "asc" },
        });
        return {
          orderedIds: ordered.map((r) => r.id),
          gtNineIds: gtNine.map((r) => r.id),
        };
      }

      if (kind === "bigint-above-max-safe-integer") {
        await client.codecRow.create({
          data: {
            id: "b2",
            amount: "1",
            big: 9_007_199_254_740_993n,
            at: baseAt,
            raw: baseRaw,
            meta: baseMeta,
            loc: baseLoc,
          },
        });
        await client.codecRow.create({
          data: {
            id: "b1",
            amount: "1",
            big: 9_007_199_254_740_992n,
            at: baseAt,
            raw: baseRaw,
            meta: baseMeta,
            loc: baseLoc,
          },
        });
        const rows = await client.codecRow.findMany({
          where: { big: { gte: 9_007_199_254_740_992n } },
          orderBy: { big: "asc" },
        });
        return {
          ids: rows.map((r) => r.id),
          bigStrings: rows.map((r) => r.big.toString()),
          allBigInt: rows.every((r) => typeof r.big === "bigint"),
        };
      }

      if (kind === "datetime-boundary-0001-to-9999") {
        for (const [id, iso] of [
          ["max", "9999-12-31T10:00:00.000Z"],
          ["min", "0001-01-01T12:00:00.000Z"],
          ["mid", "2026-06-15T12:30:45.123Z"],
        ] as const) {
          await client.codecRow.create({
            data: {
              id,
              amount: "1",
              big: 1n,
              at: new Date(iso),
              raw: baseRaw,
              meta: baseMeta,
              loc: baseLoc,
            },
          });
        }
        const rows = await client.codecRow.findMany({
          orderBy: { at: "asc" },
        });
        return {
          isos: rows.map((r) => r.at.toISOString()),
        };
      }

      if (kind === "datetime-eastern-tz-9999-boundary") {
        for (const [id, iso] of [
          ["sec", "9999-12-31T23:59:59.000Z"],
          ["ms", "9999-12-31T23:59:59.999Z"],
        ] as const) {
          await client.codecRow.create({
            data: {
              id,
              amount: "1",
              big: 1n,
              at: new Date(iso),
              raw: baseRaw,
              meta: baseMeta,
              loc: baseLoc,
            },
          });
        }
        if (dialect === "sqlite3") {
          const rows = await client.codecRow.findMany({
            orderBy: { at: "asc" },
          });
          const isos = rows.map((r) => r.at.toISOString());
          return isos;
        }
        try {
          await client.$executeRawUnsafe("SET TIME ZONE 'Europe/Paris'");
          const parisRows = await client.codecRow.findMany({
            orderBy: { at: "asc" },
          });
          await client.$executeRawUnsafe("SET TIME ZONE 'Asia/Tokyo'");
          const tokyoRows = await client.codecRow.findMany({
            orderBy: { at: "asc" },
          });
          return {
            paris: parisRows.map((r) => r.at.toISOString()),
            tokyo: tokyoRows.map((r) => r.at.toISOString()),
          };
        } finally {
          await client.$executeRawUnsafe("SET TIME ZONE 'UTC'");
        }
      }

      await client.codecRow.create({
        data: {
          id: "r1",
          amount: "1",
          big: 1n,
          at: baseAt,
          raw: baseRaw,
          meta: baseMeta,
          loc: baseLoc,
        },
      });
      const row = await client.codecRow.findUnique({ where: { id: "r1" } });
      const inside = async (west: number, east: number) =>
        (
          await client.codecRow.findMany({
            where: {
              loc: { within: { bounds: { west, east, south: 48, north: 49 } } },
            },
            select: { id: true },
          })
        ).map((r) => r.id);
      return {
        inside: await inside(2, 3),
        outside: await inside(-3, -2),
        bytes: row ? [...row.raw] : [],
        meta: row?.meta,
        loc: row
          ? {
              longitude: Number(row.loc.longitude.toFixed(4)),
              latitude: Number(row.loc.latitude.toFixed(4)),
            }
          : null,
      };
    };

    try {
      observe("pglite", await runOnCodecClient("pglite"));
      if (kind !== "postgres-timetz-utc-filter-equivalence")
        observe("sqlite3", await runOnCodecClient("sqlite3"));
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
        `unexpected error during codec differential: ${String(err)}`,
        "pglite codec matches contract"
      );
    }
    const pgObs = observations.find((o) => o.checkpoint === "pglite")?.value;
    const sqliteObs = observations.find(
      (o) => o.checkpoint === "sqlite3"
    )?.value;
    return (
      differs(
        "pglite",
        "pglite codec matches contract",
        pgObs,
        expected.pglite
      ) ??
      differs(
        "sqlite3",
        "sqlite3 codec matches contract",
        sqliteObs,
        expected.sqlite3
      ) ??
      pass
    );
  },
  reached: (kind, obs) => {
    const observed =
      obs.some((o) => o.checkpoint === "pglite") &&
      (kind === "postgres-timetz-utc-filter-equivalence" ||
        obs.some((o) => o.checkpoint === "sqlite3")) &&
      !obs.some((o) => o.checkpoint === "error");
    if (!observed) return [];
    switch (kind) {
      case "decimal-numeric-order-not-lexicographic":
        return ["decimalNumericOrder"];
      case "bigint-above-max-safe-integer":
        return ["bigIntAboveSafe"];
      case "datetime-boundary-0001-to-9999":
      case "datetime-eastern-tz-9999-boundary":
        return ["dateTimeBoundaries"];
      case "blob-json-geopoint-roundtrip":
        return ["binaryJsonGeoRoundtrip"];
      case "postgres-timetz-utc-filter-equivalence":
        return ["postgresTimetzUtc"];
      default: {
        const exhaustive: never = kind;
        return exhaustive;
      }
    }
  },
  calibrations: [
    {
      name: "rejects a blob view widened to its backing buffer",
      law: "sqlite3 codec matches contract",
      history: { enumerated: "blob-json-geopoint-roundtrip" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "sqlite3" && o.value && typeof o.value === "object"
            ? {
                ...o,
                value: {
                  ...o.value,
                  bytes: [...new Uint8Array(adversarialBytes().buffer)],
                },
              }
            : o
        ),
    },
    {
      name: "rejects lexicographic decimal ordering (10 before 9)",
      law: "sqlite3 codec matches contract",
      history: { enumerated: "decimal-numeric-order-not-lexicographic" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "sqlite3"
            ? {
                ...o,
                value: {
                  orderedIds: ["neg", "tenth", "ten", "nine"],
                  gtNineIds: ["ten"],
                },
              }
            : o
        ),
    },
  ],
});

// =============================================================================
// 6. Implicit PK Tie-Breaker Direction Differential Oracle (PG + SQLite)
// =============================================================================

type TieOrderKind =
  | "none"
  | "rank_asc"
  | "rank_desc"
  | "rank_desc_nulls_last"
  | "non_null_desc"
  | "default_desc"
  | "mixed_desc_asc"
  | "mixed_asc_desc"
  | "gated_desc";

type TieQueryKind =
  | "paged_root"
  | "distinct_root"
  | "nested_include"
  | "compound_pk";

interface TieSeedItem {
  readonly id: number;
  readonly groupIndex: number;
  readonly rank: number | null;
  readonly bucket: string | null;
  readonly secretRank: number | null;
}

interface TieSeedCompound {
  readonly tenant: "a" | "b";
  readonly seq: number;
  readonly priority: number | null;
}

interface ImplicitTieBreakHistory {
  readonly queryKind: TieQueryKind;
  readonly orderKind: TieOrderKind;
  readonly items: readonly TieSeedItem[];
  readonly compounds: readonly TieSeedCompound[];
  readonly cursorIndex: number;
  readonly skip: number;
  readonly take: number;
  readonly backward: boolean;
}

interface TieObservedResult {
  readonly primary: readonly string[];
  readonly forwardConcat?: readonly string[];
  readonly backwardConcat?: readonly string[];
  readonly limitedDeleteRemaining?: readonly string[];
}

function cmpNullable(
  a: string | number | null,
  b: string | number | null,
  dir: "asc" | "desc",
  nulls: "first" | "last"
): number {
  if (a === null && b === null) return 0;
  if (a === null) return nulls === "first" ? -1 : 1;
  if (b === null) return nulls === "first" ? 1 : -1;
  if (a === b) return 0;
  const raw = a < b ? -1 : 1;
  return dir === "desc" ? -raw : raw;
}

function tieDirectionFor(orderKind: TieOrderKind): "asc" | "desc" {
  switch (orderKind) {
    case "none":
    case "rank_asc":
    case "mixed_desc_asc":
      return "asc";
    case "rank_desc":
    case "rank_desc_nulls_last":
    case "non_null_desc":
    case "default_desc":
    case "mixed_asc_desc":
    case "gated_desc":
      return "desc";
    default: {
      const exhaustive: never = orderKind;
      return exhaustive;
    }
  }
}

function compareTieItems(
  a: TieSeedItem,
  b: TieSeedItem,
  orderKind: TieOrderKind
): number {
  let c = 0;
  switch (orderKind) {
    case "none":
      break;
    case "rank_asc":
      c = cmpNullable(a.rank, b.rank, "asc", "last");
      break;
    case "rank_desc":
      c = cmpNullable(a.rank, b.rank, "desc", "first");
      break;
    case "rank_desc_nulls_last":
      c = cmpNullable(a.rank, b.rank, "desc", "last");
      break;
    case "non_null_desc":
    case "default_desc":
      c = cmpNullable(a.rank ?? 0, b.rank ?? 0, "desc", "first");
      break;
    case "mixed_desc_asc":
      c =
        cmpNullable(a.rank, b.rank, "desc", "first") ||
        cmpNullable(a.bucket, b.bucket, "asc", "last");
      break;
    case "mixed_asc_desc":
      c =
        cmpNullable(a.bucket, b.bucket, "asc", "last") ||
        cmpNullable(a.rank, b.rank, "desc", "first");
      break;
    case "gated_desc": {
      const aSec = a.bucket === "open" ? a.secretRank : null;
      const bSec = b.bucket === "open" ? b.secretRank : null;
      c = cmpNullable(aSec, bSec, "desc", "first");
      break;
    }
    default: {
      const exhaustive: never = orderKind;
      return exhaustive;
    }
  }
  if (c !== 0) return c;
  const tieDir = tieDirectionFor(orderKind);
  return tieDir === "desc" ? b.id - a.id : a.id - b.id;
}

function buildItemOrderBy(orderKind: TieOrderKind): unknown {
  switch (orderKind) {
    case "none":
      return undefined;
    case "rank_asc":
      return { rank: "asc" };
    case "rank_desc":
      return { rank: "desc" };
    case "rank_desc_nulls_last":
      return { rank: { sort: "desc", nulls: "last" } };
    case "non_null_desc":
      return { sortOrder: "desc" };
    case "default_desc":
      return undefined;
    case "mixed_desc_asc":
      return [{ rank: "desc" }, { bucket: "asc" }];
    case "mixed_asc_desc":
      return [{ bucket: "asc" }, { rank: "desc" }];
    case "gated_desc":
      return { secretRank: "desc" };
    default: {
      const exhaustive: never = orderKind;
      return exhaustive;
    }
  }
}

function sliceWindow<T>(
  ordered: readonly T[],
  cursorIdx: number | null,
  skip: number,
  signedTake: number
): T[] {
  const count = Math.abs(signedTake);
  if (cursorIdx === null) {
    if (signedTake >= 0) return ordered.slice(skip, skip + count);
    const end = Math.max(0, ordered.length - skip);
    const start = Math.max(0, end - count);
    return ordered.slice(start, end);
  }
  if (signedTake >= 0) {
    return ordered.slice(cursorIdx + skip, cursorIdx + skip + count);
  }
  const end = Math.max(0, cursorIdx - skip + 1);
  const start = Math.max(0, end - count);
  return ordered.slice(start, end);
}

function normalizeTieItems(items: readonly TieSeedItem[]): TieSeedItem[] {
  return items.map((item, idx) => ({
    ...item,
    id: idx + 1,
    groupIndex: item.groupIndex % 2,
  }));
}

function normalizeTieCompounds(
  compounds: readonly TieSeedCompound[]
): TieSeedCompound[] {
  const seen = new Set<string>();
  const out: TieSeedCompound[] = [];
  for (let i = 0; i < compounds.length; i++) {
    const c = compounds[i]!;
    const tenant: "a" | "b" =
      i % 2 === 0 ? c.tenant : c.tenant === "a" ? "b" : "a";
    const seq = (c.seq % 4) + 1;
    const key = `${tenant}:${seq}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ tenant, seq, priority: c.priority });
  }
  if (out.length < 2) {
    for (const fallback of [
      { tenant: "a" as const, seq: 1, priority: 10 },
      { tenant: "a" as const, seq: 2, priority: 10 },
      { tenant: "b" as const, seq: 1, priority: null },
    ]) {
      const key = `${fallback.tenant}:${fallback.seq}`;
      if (!seen.has(key)) {
        seen.add(key);
        out.push(fallback);
      }
    }
  }
  return out;
}

function expectedImplicitTieBreak(
  history: ImplicitTieBreakHistory
): TieObservedResult {
  const items = normalizeTieItems(history.items);
  const signedTake = history.backward ? -history.take : history.take;

  if (history.queryKind === "paged_root") {
    const sorted = [...items].sort((a, b) =>
      compareTieItems(a, b, history.orderKind)
    );
    const cursorIdx = history.cursorIndex % sorted.length;
    const page = sliceWindow(sorted, cursorIdx, history.skip, signedTake);
    const fullIds = sorted.map((r) => String(r.id));
    return {
      primary: page.map((r) => String(r.id)),
      forwardConcat: fullIds,
      backwardConcat: fullIds,
      ...(history.orderKind === "default_desc"
        ? {
            limitedDeleteRemaining: items
              .filter((r) => r.id !== 1)
              .map((r) => String(r.id)),
          }
        : {}),
    };
  }

  if (history.queryKind === "distinct_root") {
    const sorted = [...items].sort((a, b) =>
      compareTieItems(a, b, history.orderKind)
    );
    const useCursor = history.cursorIndex % 2 === 1;
    const candidate = useCursor
      ? (() => {
          const cursorIdx = history.cursorIndex % sorted.length;
          return history.backward
            ? sorted.slice(0, cursorIdx + 1)
            : sorted.slice(cursorIdx);
        })()
      : sorted;
    const seenBuckets = new Set<string | null>();
    const distinctRows: TieSeedItem[] = [];
    for (const row of candidate) {
      if (seenBuckets.has(row.bucket)) continue;
      seenBuckets.add(row.bucket);
      distinctRows.push(row);
    }
    const page = sliceWindow(distinctRows, null, history.skip, signedTake);
    return { primary: page.map((r) => String(r.id)) };
  }

  if (history.queryKind === "nested_include") {
    // Groups have tied titles ("same") so `orderBy: { title: "desc" }` also
    // tests implicit descending PK tie-break at the parent level: group 2 then 1.
    const groupOrder = [2, 1];
    const out: string[] = [];
    for (const gid of groupOrder) {
      const children = items
        .filter((r) => r.groupIndex + 1 === gid)
        .sort((a, b) => compareTieItems(a, b, history.orderKind));
      const paged = sliceWindow(children, null, history.skip, signedTake);
      out.push(`g${gid}:[${paged.map((r) => r.id).join(",")}]`);
    }
    return { primary: out };
  }

  // compound_pk
  const compounds = normalizeTieCompounds(history.compounds);
  const dir = tieDirectionFor(history.orderKind);
  const sorted = [...compounds].sort((a, b) => {
    const p = cmpNullable(
      a.priority,
      b.priority,
      dir,
      dir === "desc" ? "first" : "last"
    );
    if (p !== 0) return p;
    const t = a.tenant < b.tenant ? -1 : a.tenant > b.tenant ? 1 : 0;
    if (t !== 0) return dir === "desc" ? -t : t;
    return dir === "desc" ? b.seq - a.seq : a.seq - b.seq;
  });
  const cursorIdx = history.cursorIndex % sorted.length;
  const page = sliceWindow(sorted, cursorIdx, history.skip, signedTake);
  return {
    primary: page.map((r) => `${r.tenant}:${r.seq}`),
  };
}

const tieItemArb: fc.Arbitrary<TieSeedItem> = fc.record({
  id: fc.constant(0),
  groupIndex: fc.integer({ min: 0, max: 1 }),
  rank: fc.constantFrom<number | null>(null, 1, 2, 2),
  bucket: fc.constantFrom<string | null>(null, "open", "closed", "open"),
  secretRank: fc.constantFrom<number | null>(null, 5, 5, 9),
});

const tieCompoundArb: fc.Arbitrary<TieSeedCompound> = fc.record({
  tenant: fc.constantFrom<"a" | "b">("a", "b"),
  seq: fc.integer({ min: 0, max: 3 }),
  priority: fc.constantFrom<number | null>(null, 10, 10, 20),
});

const implicitTieBreakHistoryArb: fc.Arbitrary<ImplicitTieBreakHistory> =
  fc.record({
    queryKind: fc.constantFrom<TieQueryKind>(
      "paged_root",
      "paged_root",
      "distinct_root",
      "distinct_root",
      "nested_include",
      "compound_pk"
    ),
    orderKind: fc.constantFrom<TieOrderKind>(
      "none",
      "rank_asc",
      "rank_desc",
      "rank_desc_nulls_last",
      "non_null_desc",
      "non_null_desc",
      "default_desc",
      "default_desc",
      "mixed_desc_asc",
      "mixed_asc_desc",
      "gated_desc",
      "gated_desc"
    ),
    items: fc.array(tieItemArb, { minLength: 5, maxLength: 8 }),
    compounds: fc.array(tieCompoundArb, { minLength: 4, maxLength: 7 }),
    cursorIndex: fc.integer({ min: 0, max: 7 }),
    skip: fc.integer({ min: 0, max: 1 }),
    take: fc.integer({ min: 1, max: 3 }),
    backward: fc.boolean(),
  });

oracleProperty<ImplicitTieBreakHistory, TieObservedResult>({
  id: "viborm.query.implicit-tiebreak-differential",
  law: {
    statement:
      "When PK tie-breaker columns are omitted from orderBy, live PGlite and SQLite3 append them in the direction of the last requested orderBy term (or ASC when unordered) across forward/backward cursors, offset pagination, page concatenation, distinct, nested include, compound PKs, duplicate/NULL sort keys, and read-gated sort fields.",
    authority:
      "src/query-engine/raptor3/AGENTS.md (Canonical total order), docs/content/docs/client/sorting.mdx, docs/content/docs/client/pagination.mdx",
    limits:
      "PGlite & SQLite3 on 3-model schema (single PK, parent/child relation, compound PK) with row-dependent permissions field gate.",
  },
  owns: ["src/query-engine/raptor3/shared/sql-queries.ts"],
  histories: {
    arbitrary: implicitTieBreakHistoryArb,
    runs: 85,
    fixedSeeds: [20_261_215],
    states: [
      "implicitDescTieBreak",
      "nonNullRowValueDescCursor",
      "alternateUniqueCursorDesc",
      "defaultOrderDescAndLimitedWrite",
      "implicitMixedLastAsc",
      "implicitMixedLastDesc",
      "cursorForwardAndConcat",
      "cursorBackwardNegativeTake",
      "distinctWithImplicitTie",
      "distinctWithCursorImplicitTie",
      "nestedIncludeImplicitTie",
      "compoundPkImplicitDesc",
      "readGatedCursorImplicitDesc",
      "duplicateAndNullSortKeys",
    ],
    constructed: [
      {
        name: "non-null-row-value-desc-alternate-cursor",
        enters: [
          "nonNullRowValueDescCursor",
          "alternateUniqueCursorDesc",
          "cursorForwardAndConcat",
        ],
        build: () => ({
          queryKind: "paged_root",
          orderKind: "non_null_desc",
          items: [
            { id: 0, groupIndex: 0, rank: 2, bucket: "open", secretRank: 5 },
            { id: 0, groupIndex: 0, rank: 2, bucket: "closed", secretRank: 5 },
            { id: 0, groupIndex: 1, rank: 1, bucket: "open", secretRank: 9 },
            { id: 0, groupIndex: 1, rank: 1, bucket: "open", secretRank: 9 },
            {
              id: 0,
              groupIndex: 0,
              rank: null,
              bucket: null,
              secretRank: null,
            },
          ],
          compounds: [
            { tenant: "a", seq: 0, priority: 10 },
            { tenant: "a", seq: 1, priority: 10 },
            { tenant: "b", seq: 0, priority: 10 },
            { tenant: "b", seq: 1, priority: null },
          ],
          cursorIndex: 1,
          skip: 0,
          take: 2,
          backward: false,
        }),
      },
      {
        name: "default-order-desc-and-limited-write",
        enters: ["defaultOrderDescAndLimitedWrite"],
        build: () => ({
          queryKind: "paged_root",
          orderKind: "default_desc",
          items: [
            { id: 0, groupIndex: 0, rank: 2, bucket: "open", secretRank: 5 },
            { id: 0, groupIndex: 0, rank: 2, bucket: "closed", secretRank: 5 },
            { id: 0, groupIndex: 1, rank: 1, bucket: "open", secretRank: 9 },
            { id: 0, groupIndex: 1, rank: 1, bucket: "open", secretRank: 9 },
            {
              id: 0,
              groupIndex: 0,
              rank: null,
              bucket: null,
              secretRank: null,
            },
          ],
          compounds: [
            { tenant: "a", seq: 0, priority: 10 },
            { tenant: "a", seq: 1, priority: 10 },
            { tenant: "b", seq: 0, priority: 10 },
            { tenant: "b", seq: 1, priority: null },
          ],
          cursorIndex: 1,
          skip: 0,
          take: 2,
          backward: false,
        }),
      },
      {
        name: "distinct-with-cursor-and-implicit-desc-tie",
        enters: ["distinctWithCursorImplicitTie"],
        build: () => ({
          queryKind: "distinct_root",
          orderKind: "rank_desc",
          items: [
            { id: 0, groupIndex: 0, rank: 2, bucket: "open", secretRank: 5 },
            { id: 0, groupIndex: 0, rank: 2, bucket: "open", secretRank: 9 },
            { id: 0, groupIndex: 1, rank: 2, bucket: "closed", secretRank: 5 },
            {
              id: 0,
              groupIndex: 1,
              rank: null,
              bucket: null,
              secretRank: null,
            },
            { id: 0, groupIndex: 0, rank: 1, bucket: "closed", secretRank: 5 },
          ],
          compounds: [
            { tenant: "a", seq: 0, priority: 10 },
            { tenant: "a", seq: 1, priority: 10 },
            { tenant: "b", seq: 0, priority: 10 },
            { tenant: "b", seq: 1, priority: null },
          ],
          cursorIndex: 1,
          skip: 0,
          take: 2,
          backward: false,
        }),
      },
      {
        name: "desc-paged-backward-with-dups-and-nulls",
        enters: [
          "implicitDescTieBreak",
          "cursorBackwardNegativeTake",
          "duplicateAndNullSortKeys",
        ],
        build: () => ({
          queryKind: "paged_root",
          orderKind: "rank_desc",
          items: [
            { id: 0, groupIndex: 0, rank: null, bucket: "open", secretRank: 5 },
            {
              id: 0,
              groupIndex: 0,
              rank: null,
              bucket: "closed",
              secretRank: 5,
            },
            { id: 0, groupIndex: 1, rank: 2, bucket: "open", secretRank: 9 },
            { id: 0, groupIndex: 1, rank: 2, bucket: "open", secretRank: 9 },
            { id: 0, groupIndex: 0, rank: 1, bucket: null, secretRank: null },
          ],
          compounds: [
            { tenant: "a", seq: 0, priority: 10 },
            { tenant: "a", seq: 1, priority: 10 },
            { tenant: "b", seq: 0, priority: 10 },
            { tenant: "b", seq: 1, priority: null },
          ],
          cursorIndex: 3,
          skip: 0,
          take: 2,
          backward: true,
        }),
      },
      {
        name: "gated-desc-forward-cursor-concat",
        enters: ["cursorForwardAndConcat", "readGatedCursorImplicitDesc"],
        build: () => ({
          queryKind: "paged_root",
          orderKind: "gated_desc",
          items: [
            { id: 0, groupIndex: 0, rank: 1, bucket: "open", secretRank: 9 },
            { id: 0, groupIndex: 0, rank: 1, bucket: "open", secretRank: 9 },
            { id: 0, groupIndex: 1, rank: 2, bucket: "closed", secretRank: 9 },
            { id: 0, groupIndex: 1, rank: 2, bucket: "closed", secretRank: 5 },
            { id: 0, groupIndex: 0, rank: null, bucket: null, secretRank: 9 },
          ],
          compounds: [
            { tenant: "a", seq: 0, priority: 10 },
            { tenant: "a", seq: 1, priority: 10 },
            { tenant: "b", seq: 0, priority: 10 },
            { tenant: "b", seq: 1, priority: null },
          ],
          cursorIndex: 1,
          skip: 0,
          take: 2,
          backward: false,
        }),
      },
      {
        name: "distinct-mixed-last-asc",
        enters: ["implicitMixedLastAsc", "distinctWithImplicitTie"],
        build: () => ({
          queryKind: "distinct_root",
          orderKind: "mixed_desc_asc",
          items: [
            { id: 0, groupIndex: 0, rank: 2, bucket: "open", secretRank: 5 },
            { id: 0, groupIndex: 0, rank: 2, bucket: "open", secretRank: 9 },
            { id: 0, groupIndex: 1, rank: 2, bucket: "closed", secretRank: 5 },
            {
              id: 0,
              groupIndex: 1,
              rank: null,
              bucket: null,
              secretRank: null,
            },
            { id: 0, groupIndex: 0, rank: 1, bucket: "closed", secretRank: 5 },
          ],
          compounds: [
            { tenant: "a", seq: 0, priority: 10 },
            { tenant: "a", seq: 1, priority: 10 },
            { tenant: "b", seq: 0, priority: 10 },
            { tenant: "b", seq: 1, priority: null },
          ],
          cursorIndex: 0,
          skip: 0,
          take: 3,
          backward: false,
        }),
      },
      {
        name: "nested-include-mixed-last-desc",
        enters: ["implicitMixedLastDesc", "nestedIncludeImplicitTie"],
        build: () => ({
          queryKind: "nested_include",
          orderKind: "mixed_asc_desc",
          items: [
            { id: 0, groupIndex: 0, rank: 2, bucket: "open", secretRank: 5 },
            { id: 0, groupIndex: 0, rank: 2, bucket: "open", secretRank: 9 },
            { id: 0, groupIndex: 1, rank: 2, bucket: "open", secretRank: 5 },
            { id: 0, groupIndex: 1, rank: 2, bucket: "open", secretRank: 9 },
            {
              id: 0,
              groupIndex: 0,
              rank: null,
              bucket: null,
              secretRank: null,
            },
          ],
          compounds: [
            { tenant: "a", seq: 0, priority: 10 },
            { tenant: "a", seq: 1, priority: 10 },
            { tenant: "b", seq: 0, priority: 10 },
            { tenant: "b", seq: 1, priority: null },
          ],
          cursorIndex: 0,
          skip: 0,
          take: 2,
          backward: true,
        }),
      },
      {
        name: "compound-pk-desc-ties",
        enters: ["compoundPkImplicitDesc"],
        build: () => ({
          queryKind: "compound_pk",
          orderKind: "rank_desc",
          items: [
            { id: 0, groupIndex: 0, rank: 1, bucket: "open", secretRank: 5 },
            { id: 0, groupIndex: 1, rank: 2, bucket: "closed", secretRank: 9 },
            { id: 0, groupIndex: 0, rank: 2, bucket: "open", secretRank: 5 },
            {
              id: 0,
              groupIndex: 1,
              rank: null,
              bucket: null,
              secretRank: null,
            },
            { id: 0, groupIndex: 0, rank: 1, bucket: "open", secretRank: 5 },
          ],
          compounds: [
            { tenant: "a", seq: 0, priority: 10 },
            { tenant: "a", seq: 1, priority: 10 },
            { tenant: "b", seq: 0, priority: 10 },
            { tenant: "b", seq: 1, priority: null },
          ],
          cursorIndex: 1,
          skip: 0,
          take: 2,
          backward: false,
        }),
      },
    ],
    fixed: [
      {
        name: "desc-ties-cursor-backward-and-concat",
        history: {
          queryKind: "paged_root",
          orderKind: "rank_desc",
          items: [
            { id: 0, groupIndex: 0, rank: null, bucket: "open", secretRank: 5 },
            {
              id: 0,
              groupIndex: 0,
              rank: null,
              bucket: "closed",
              secretRank: 5,
            },
            { id: 0, groupIndex: 1, rank: 2, bucket: "open", secretRank: 9 },
            { id: 0, groupIndex: 1, rank: 2, bucket: "open", secretRank: 9 },
            { id: 0, groupIndex: 0, rank: 1, bucket: null, secretRank: null },
          ],
          compounds: [
            { tenant: "a", seq: 0, priority: 10 },
            { tenant: "a", seq: 1, priority: 10 },
            { tenant: "b", seq: 0, priority: null },
            { tenant: "b", seq: 1, priority: 10 },
          ],
          cursorIndex: 3,
          skip: 0,
          take: 2,
          backward: true,
        },
      },
      {
        name: "gated-desc-cursor-with-hidden-and-visible-ties",
        history: {
          queryKind: "paged_root",
          orderKind: "gated_desc",
          items: [
            { id: 0, groupIndex: 0, rank: 1, bucket: "open", secretRank: 9 },
            { id: 0, groupIndex: 0, rank: 1, bucket: "open", secretRank: 9 },
            { id: 0, groupIndex: 1, rank: 2, bucket: "closed", secretRank: 9 },
            { id: 0, groupIndex: 1, rank: 2, bucket: "closed", secretRank: 5 },
            { id: 0, groupIndex: 0, rank: null, bucket: null, secretRank: 9 },
          ],
          compounds: [
            { tenant: "a", seq: 0, priority: 10 },
            { tenant: "a", seq: 1, priority: 10 },
            { tenant: "b", seq: 0, priority: 10 },
            { tenant: "b", seq: 1, priority: null },
          ],
          cursorIndex: 2,
          skip: 0,
          take: 2,
          backward: false,
        },
      },
    ],
  },
  model: (history) => expectedImplicitTieBreak(history),
  driver: async (history, observe) => {
    const items = normalizeTieItems(history.items);
    const compounds = normalizeTieCompounds(history.compounds);
    const orderBy = buildItemOrderBy(history.orderKind);
    const signedTake = history.backward ? -history.take : history.take;

    const runOnDialect = async (
      dialect: Dialect
    ): Promise<TieObservedResult> => {
      const plain = tieBreakClients[dialect];
      await plain.tieItem.deleteMany({});
      await plain.tieGroup.deleteMany({});
      await plain.tieCompound.deleteMany({});

      await plain.tieGroup.createMany({
        data: [
          { id: 1, title: "same" },
          { id: 2, title: "same" },
        ],
      });
      await plain.tieItem.createMany({
        data: items.map((item) => ({
          id: item.id,
          code: `code-${item.id}`,
          groupId: item.groupIndex + 1,
          sortOrder: item.rank ?? 0,
          rank: item.rank,
          bucket: item.bucket,
          secretRank: item.secretRank,
        })),
      });
      await plain.tieCompound.createMany({
        data: compounds.map((c) => ({
          tenant: c.tenant,
          seq: c.seq,
          priority: c.priority,
          label: `${c.tenant}-${c.seq}`,
        })),
      });

      const reader = (history.orderKind === "gated_desc"
        ? (
            plain.$extends(tieBreakPermissions) as unknown as {
              $as: (actor: { allowSecret: boolean }) => TieBreakClient;
            }
          ).$as({ allowSecret: false })
        : history.orderKind === "default_desc"
          ? plain.$extends(
              extension(
                "tie-default-desc",
                defaults({ tieItem: { orderBy: { sortOrder: "desc" } } })
              )
            )
          : plain) as unknown as {
        tieItem: {
          findMany: (
            a: Record<string, unknown>
          ) => Promise<Array<{ id: number }>>;
          deleteMany: (a: Record<string, unknown>) => Promise<unknown>;
        };
        tieGroup: {
          findMany: (
            a: Record<string, unknown>
          ) => Promise<Array<{ id: number; items: Array<{ id: number }> }>>;
        };
        tieCompound: {
          findMany: (
            a: Record<string, unknown>
          ) => Promise<Array<{ tenant: string; seq: number }>>;
        };
      };

      if (history.queryKind === "paged_root") {
        const sortedRef = [...items].sort((a, b) =>
          compareTieItems(a, b, history.orderKind)
        );
        const cursorRow = sortedRef[history.cursorIndex % sortedRef.length]!;
        const baseOrder = orderBy === undefined ? {} : { orderBy };
        const makeCursor = (id: number) =>
          history.orderKind === "non_null_desc"
            ? { code: `code-${id}` }
            : { id };

        const page = await reader.tieItem.findMany({
          select: { id: true },
          ...baseOrder,
          cursor: makeCursor(cursorRow.id),
          ...(history.skip > 0 ? { skip: history.skip } : {}),
          take: signedTake,
        });

        // Step forward across the entire dataset with cursor pagination
        const forwardConcat: string[] = [];
        let nextCursor: number | undefined;
        for (let guard = 0; guard <= items.length + 2; guard++) {
          const chunk = await reader.tieItem.findMany({
            select: { id: true },
            ...baseOrder,
            ...(nextCursor === undefined
              ? {}
              : { cursor: makeCursor(nextCursor), skip: 1 }),
            take: 2,
          });
          for (const row of chunk) forwardConcat.push(String(row.id));
          if (chunk.length < 2) break;
          nextCursor = chunk.at(-1)!.id;
        }

        // Step backward across the entire dataset with negative take
        const backwardChunks: string[][] = [];
        let prevCursor: number | undefined;
        for (let guard = 0; guard <= items.length + 2; guard++) {
          const chunk = await reader.tieItem.findMany({
            select: { id: true },
            ...baseOrder,
            ...(prevCursor === undefined
              ? {}
              : { cursor: makeCursor(prevCursor), skip: 1 }),
            take: -2,
          });
          if (chunk.length === 0) break;
          backwardChunks.unshift(chunk.map((row) => String(row.id)));
          if (chunk.length < 2) break;
          prevCursor = chunk[0]!.id;
        }

        let limitedDeleteRemaining: string[] | undefined;
        if (history.orderKind === "default_desc") {
          await reader.tieItem.deleteMany({ limit: 1 });
          const left = await plain.tieItem.findMany({
            select: { id: true },
            orderBy: { id: "asc" },
          });
          limitedDeleteRemaining = left.map((r) => String(r.id));
        }

        return {
          primary: page.map((r) => String(r.id)),
          forwardConcat,
          backwardConcat: backwardChunks.flat(),
          ...(limitedDeleteRemaining === undefined
            ? {}
            : { limitedDeleteRemaining }),
        };
      }

      if (history.queryKind === "distinct_root") {
        const useCursor = history.cursorIndex % 2 === 1;
        const sortedRef = [...items].sort((a, b) =>
          compareTieItems(a, b, history.orderKind)
        );
        const cursorRow = sortedRef[history.cursorIndex % sortedRef.length]!;
        const rows = await reader.tieItem.findMany({
          select: { id: true },
          ...(orderBy === undefined ? {} : { orderBy }),
          distinct: ["bucket"],
          ...(useCursor ? { cursor: { id: cursorRow.id } } : {}),
          ...(history.skip > 0 ? { skip: history.skip } : {}),
          take: signedTake,
        });
        return { primary: rows.map((r) => String(r.id)) };
      }

      if (history.queryKind === "nested_include") {
        const groups = await reader.tieGroup.findMany({
          select: {
            id: true,
            items: {
              select: { id: true },
              ...(orderBy === undefined ? {} : { orderBy }),
              ...(history.skip > 0 ? { skip: history.skip } : {}),
              take: signedTake,
            },
          },
          orderBy: { title: "desc" },
        });
        return {
          primary: groups.map(
            (g) => `g${g.id}:[${g.items.map((r) => r.id).join(",")}]`
          ),
        };
      }

      const dir = tieDirectionFor(history.orderKind);
      const sortedRef = [...compounds].sort((a, b) => {
        const p = cmpNullable(
          a.priority,
          b.priority,
          dir,
          dir === "desc" ? "first" : "last"
        );
        if (p !== 0) return p;
        const t = a.tenant < b.tenant ? -1 : a.tenant > b.tenant ? 1 : 0;
        if (t !== 0) return dir === "desc" ? -t : t;
        return dir === "desc" ? b.seq - a.seq : a.seq - b.seq;
      });
      const cursorRow = sortedRef[history.cursorIndex % sortedRef.length]!;
      const rows = await reader.tieCompound.findMany({
        select: { tenant: true, seq: true },
        orderBy: { priority: dir },
        cursor: {
          tenant_seq: { tenant: cursorRow.tenant, seq: cursorRow.seq },
        },
        ...(history.skip > 0 ? { skip: history.skip } : {}),
        take: signedTake,
      });
      return { primary: rows.map((r) => `${r.tenant}:${r.seq}`) };
    };

    try {
      const pgResult = await runOnDialect("pglite");
      const sqliteResult = await runOnDialect("sqlite3");
      observe("pglite", pgResult);
      observe("sqlite3", sqliteResult);
    } catch (error) {
      observe(
        "error",
        error instanceof Error
          ? `${error.name}: ${error.message}`
          : String(error)
      );
    }
  },
  check: (_history, observations, expected) => {
    const err = observations.find((o) => o.checkpoint === "error")?.value;
    if (err !== undefined) {
      return violation(
        "error",
        `unexpected error during implicit tie-break query: ${String(err)}`,
        "pglite matches implicit tie-break model"
      );
    }
    const pgObs = observations.find((o) => o.checkpoint === "pglite")?.value;
    const sqliteObs = observations.find(
      (o) => o.checkpoint === "sqlite3"
    )?.value;
    return (
      differs(
        "pglite",
        "pglite matches implicit tie-break model",
        pgObs,
        expected
      ) ??
      differs(
        "sqlite3",
        "sqlite3 matches implicit tie-break model",
        sqliteObs,
        expected
      ) ??
      pass
    );
  },
  reached: (history, obs) => {
    if (obs.some((o) => o.checkpoint === "error")) return [];
    const hit: string[] = [];
    const items = normalizeTieItems(history.items);
    const ranks = items.map((i) => i.rank);
    const hasNullRank = ranks.includes(null);
    const hasDupRank =
      new Set(ranks.filter((r) => r !== null)).size <
      ranks.filter((r) => r !== null).length;
    if (hasNullRank && hasDupRank) hit.push("duplicateAndNullSortKeys");

    if (
      history.orderKind === "rank_desc" ||
      history.orderKind === "rank_desc_nulls_last"
    ) {
      hit.push("implicitDescTieBreak");
    }
    if (history.orderKind === "mixed_desc_asc") {
      hit.push("implicitMixedLastAsc");
    }
    if (history.orderKind === "mixed_asc_desc") {
      hit.push("implicitMixedLastDesc");
    }
    if (history.queryKind === "paged_root") {
      if (!history.backward) hit.push("cursorForwardAndConcat");
      if (history.backward) hit.push("cursorBackwardNegativeTake");
      if (history.orderKind === "non_null_desc") {
        hit.push("nonNullRowValueDescCursor", "alternateUniqueCursorDesc");
      }
      if (history.orderKind === "default_desc") {
        hit.push("defaultOrderDescAndLimitedWrite");
      }
      if (history.orderKind === "gated_desc") {
        hit.push("readGatedCursorImplicitDesc");
      }
    }
    if (history.queryKind === "distinct_root") {
      hit.push("distinctWithImplicitTie");
      if (history.cursorIndex % 2 === 1) {
        hit.push("distinctWithCursorImplicitTie");
      }
    }
    if (history.queryKind === "nested_include") {
      hit.push("nestedIncludeImplicitTie");
    }
    if (
      history.queryKind === "compound_pk" &&
      tieDirectionFor(history.orderKind) === "desc"
    ) {
      hit.push("compoundPkImplicitDesc");
    }
    return hit;
  },
  calibrations: [
    {
      name: "rejects ascending PK tie-break on descending sort in pglite",
      law: "pglite matches implicit tie-break model",
      history: { fixed: "desc-ties-cursor-backward-and-concat" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "pglite" && o.value && typeof o.value === "object"
            ? {
                ...o,
                value: {
                  ...o.value,
                  forwardConcat: ["1", "2", "3", "4", "5"],
                },
              }
            : o
        ),
    },
    {
      name: "rejects wrong read-gated descending cursor page on sqlite3",
      law: "sqlite3 matches implicit tie-break model",
      history: { fixed: "gated-desc-cursor-with-hidden-and-visible-ties" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "sqlite3" && o.value && typeof o.value === "object"
            ? {
                ...o,
                value: {
                  ...o.value,
                  primary: ["1", "2"],
                },
              }
            : o
        ),
    },
  ],
});
