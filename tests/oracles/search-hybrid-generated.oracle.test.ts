import {
  createClient,
  type VibORMClient,
  type VibORMConfig,
} from "@client/client";
import { PGliteDriver } from "@drivers/pglite";
import { SQLite3Driver } from "@drivers/sqlite3";
import { vector } from "@electric-sql/pglite-pgvector";
import { MigrationError, ValidationError, VibORMErrorCode } from "@errors";
import { accepts, arg, args, extension, gate, rule } from "@extensions";
import "@migrations/dialects/postgres";
import "@migrations/dialects/sqlite";
import { pushV1 as push } from "@migrations/push-v1";
import type { ResolveCallback } from "@migrations/types";
import { s } from "@schema";
import { differs, oracleProperty, pass, violation } from "@tanstack/oracles";
import {
  formatObservedProductionError,
  hasErrorIdentity,
  isObservedProductionError,
  observeProductionError,
  runObserved,
} from "@tests/fixtures/oracle-error-observation";
import { openTestPGlite } from "@tests/fixtures/pglite-lifecycle";
import v from "@validation/primitives/v";
import fc from "fast-check";
import { beforeAll } from "vitest";

/**
 * Oracle Suite — 1.18 Features Differential
 * PGlite and SQLite3 compared with independent JavaScript expectations.
 *
 * 1. Full-Text Search (`where.<col>.search` in `plain`, `phrase`, `websearch`)
 *    + SQLite FTS5 trigger synchronization across randomized `create`/`update`/`delete`
 *    + hostile input handling and tenant filtering.
 * 2. Weighted RRF (`orderBy._rank`) with vector distance and priority on
 *    PGlite and two scalar orders on SQLite3. Each compares paginated IDs
 *    and rounded scores. PGlite also exercises file deduplication and
 *    zero-vector exclusion from cosine ranking.
 * 3. Database-Generated Columns (`.generated(..., { stored: true })`):
 *    push idempotency (`dryRun` plans 0 operations), exact value agreement
 *    across mutations, filtering/sorting on generated columns, and strict
 *    refusal of an explicit generated total on create.
 */

// =============================================================================
// Shared PGlite Instance (1 PGlite Wasm instance max per file)
// =============================================================================

let sharedPglite: ReturnType<typeof openTestPGlite> | undefined;
let pgVectorReady: Promise<void> | undefined;
let nsSeq = 0;

async function getPgliteWithVector() {
  if (sharedPglite === undefined) {
    sharedPglite = openTestPGlite({ extensions: { vector } });
  }
  if (pgVectorReady === undefined) {
    pgVectorReady = sharedPglite
      .exec("CREATE EXTENSION IF NOT EXISTS vector;")
      .then(() => undefined);
  }
  await pgVectorReady;
  return sharedPglite;
}

// Keep Wasm and extension startup out of the measured histories. Otherwise
// a slow cold start can be attributed to an unrelated SQLite mutation.
beforeAll(async () => {
  await getPgliteWithVector();
});

const nextNs = (prefix: string): string => {
  nsSeq += 1;
  return `${prefix}_${nsSeq}`;
};

// =============================================================================
// 1. Full-Text Search & FTS5 Sync Differential Oracle
// =============================================================================

const VOCAB = [
  "alpha",
  "beta",
  "gamma",
  "delta",
  "budget",
  "tomato",
  "sauce",
  "basil",
] as const;

const ftsArticle = s
  .model({
    id: s.string().id(),
    tenant: s.string(),
    title: s.string(),
    body: s.string(),
    secret: s.string(),
  })
  .index(["body"], { type: "fulltext", language: "simple" })
  .index(["title", "body"], { type: "fulltext", language: "simple" })
  .map("o18_fts_articles");

const ftsSchema = { article: ftsArticle };

type SearchMigration = "sqliteRebuild" | "postgresRename" | "selfReference";

async function migratedSearch(
  kind: Exclude<SearchMigration, "selfReference">,
  driver: SQLite3Driver | PGliteDriver
) {
  const article = (next: boolean) =>
    s
      .model({
        id: s.int().id().increment(),
        body: s.string(),
        priority:
          next && kind === "sqliteRebuild" ? s.int().nullable() : s.int(),
      })
      .index(["body"], { type: "fulltext", language: "simple" })
      .map(next && kind === "postgresRename" ? "stories" : "articles");
  const before = createClient({ schema: { article: article(false) }, driver });
  await push(before);
  await before.article.create({ data: { body: "alpha", priority: 1 } });
  const after = createClient({ schema: { article: article(true) }, driver });
  const resolve: ResolveCallback = (decision) =>
    decision.type === "ambiguous" ? decision.rename() : undefined;
  const judged = await runObserved(async () => {
    const plan = await push(after, { dryRun: true, resolve });
    const change = await push(
      after,
      plan.consent ? { consent: plan.consent } : { resolve }
    );
    const matches = async (term: string) =>
      (
        await after.article.findMany({
          where: { body: { search: term } },
          select: { id: true },
          orderBy: { id: "asc" },
        })
      ).map((row) => row.id);
    const preserved = await matches("alpha");
    await after.article.update({ where: { id: 1 }, data: { body: "beta" } });
    await after.article.create({ data: { body: "alpha", priority: 2 } });
    const preview = await push(after, { dryRun: true });
    return {
      migration: change.outcome,
      preserved,
      alpha: await matches("alpha"),
      beta: await matches("beta"),
      drift: preview.operations.length,
    };
  });
  if (!judged.ok) {
    if (
      kind === "postgresRename" &&
      hasErrorIdentity(judged.raw, {
        name: "MigrationError",
        code: VibORMErrorCode.MIGRATION_DRIFT,
      })
    ) {
      return { migration: "drift", code: VibORMErrorCode.MIGRATION_DRIFT };
    }
    return judged.error;
  }
  return judged.value;
}

oracleProperty<SearchMigration, unknown>({
  id: "viborm.search.migration-continuity",
  law: {
    statement:
      "A full-text index retains existing hits across a SQLite table rebuild or a PostgreSQL table rename, reflects later writes with distinct generated keys, and converges on the next push. A generated column referring to itself is refused with its field identified.",
    authority:
      "docs/content/docs/client/search.mdx — Full-text search. docs/content/docs/migration/push.mdx — Ambiguous changes. docs/content/docs/schema/scalars/index.mdx — Generated columns. docs/content/docs/schema/scalars/number.mdx — Auto-increment.",
    limits:
      "SQLite3 widens nullability, PGlite renames a table. Only simple ASCII terms are compared. The self-reference case checks migration admission on SQLite3.",
  },
  owns: [
    "src/migrations/drivers/postgres/index.ts",
    "src/migrations/drivers/sqlite/index.ts",
    "src/migrations/generated-column.ts",
  ],
  histories: {
    enumerated: ["sqliteRebuild", "postgresRename", "selfReference"],
    states: ["sqliteRebuild", "postgresRename", "selfReference"],
  },
  label: (kind) => kind,
  model: (kind) =>
    kind === "selfReference"
      ? { field: "total", code: VibORMErrorCode.INVALID_INPUT }
      : {
          migration: "applied",
          preserved: [1],
          alpha: [2],
          beta: [1],
          drift: 0,
        },
  driver: async (kind, observe) => {
    if (kind === "postgresRename") {
      const pg = await getPgliteWithVector();
      const ns = nextNs("fts_change");
      await pg.exec(`CREATE SCHEMA "${ns}"`);
      try {
        observe(
          "result",
          await migratedSearch(
            kind,
            new PGliteDriver({ client: pg, namespace: ns })
          )
        );
      } finally {
        await pg.exec(`DROP SCHEMA "${ns}" CASCADE`);
      }
      return;
    }
    const driver = new SQLite3Driver();
    try {
      if (kind === "sqliteRebuild") {
        observe("result", await migratedSearch(kind, driver));
        return;
      }
      const invoice = s.model({
        id: s.int().id(),
        total: s.int().generated("{total} + 1", { stored: true }),
      });
      const client = createClient({ schema: { invoice }, driver });
      try {
        await push(client, { dryRun: true });
        observe("result", "accepted");
      } catch (error) {
        if (
          !(error instanceof MigrationError) ||
          error.code !== VibORMErrorCode.INVALID_INPUT
        ) {
          observe("result", observeProductionError(error));
          return;
        }
        observe("result", { field: error.meta.field, code: error.code });
      }
    } finally {
      await driver.disconnect();
    }
  },
  reached: (kind, trace) =>
    trace.some(
      (o) =>
        o.checkpoint === "result" &&
        !isObservedProductionError(o.value) &&
        typeof o.value === "object" &&
        o.value !== null &&
        (kind === "selfReference"
          ? "field" in o.value && o.value.field === "total"
          : "migration" in o.value && o.value.migration === "applied")
    )
      ? [kind]
      : [],
  check: (_kind, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint === "result")?.value;
    if (isObservedProductionError(actual)) {
      return violation(
        "result",
        formatObservedProductionError(actual),
        "search migration continuity"
      );
    }
    return (
      differs("result", "search migration continuity", actual, expected) ?? pass
    );
  },
  calibrations: [
    {
      name: "rejects unexpected migration error during search continuity",
      law: "search migration continuity",
      history: { enumerated: "sqliteRebuild" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "result"
            ? {
                ...o,
                value: {
                  kind: "unexpected-error",
                  name: "MigrationError",
                  code: VibORMErrorCode.MIGRATION_FAILED,
                  statementIndex: null,
                },
              }
            : o
        ),
    },
    {
      name: "rejects stale pre-update hits after rebuilding the table",
      law: "search migration continuity",
      history: { enumerated: "sqliteRebuild" },
      corrupt: (trace) =>
        trace.map((o) =>
          typeof o.value === "object" && o.value !== null
            ? { ...o, value: { ...o.value, alpha: [1, 2] } }
            : o
        ),
    },
    {
      name: "rejects a refusal attributed to another field",
      law: "search migration continuity",
      history: { enumerated: "selfReference" },
      corrupt: (trace) =>
        trace.map((o) => ({
          ...o,
          value: { field: "id", code: VibORMErrorCode.INVALID_INPUT },
        })),
    },
  ],
});

const tenantReadExt = extension(
  "o18.fts.rbac",
  args({
    tenant: accepts(v.string()),
    canReadSecret: accepts(v.boolean()).default(false),
  }),
  rule({
    article: {
      read: {
        where: { tenant: arg("tenant") },
        fields: {
          secret: gate({ tenant: arg("tenant") }),
        },
      },
    },
  })
);

interface FtsRow {
  readonly id: string;
  readonly tenant: "t1" | "t2";
  readonly title: string;
  readonly body: string;
  readonly secret: string;
}

type FtsSearchOp =
  | { readonly kind: "plain"; readonly query: string }
  | { readonly kind: "phrase"; readonly query: string }
  | { readonly kind: "websearch"; readonly query: string }
  | { readonly kind: "hostile"; readonly query: string };

type FtsCommand =
  | { readonly kind: "create"; readonly row: FtsRow }
  | {
      readonly kind: "update";
      readonly id: string;
      readonly body: string;
      readonly tenant: "t1" | "t2";
    }
  | { readonly kind: "delete"; readonly id: string }
  | { readonly kind: "search"; readonly op: FtsSearchOp }
  | {
      readonly kind: "searchScoped";
      readonly tenant: "t1" | "t2";
      readonly word: string;
    };

const NON_ALNUM_RE = /[^a-z0-9]+/;
const WEBSEARCH_PART_RE = /-?"[^"]*"|\S+/g;

function tokenizeSimple(text: string): string[] {
  return text.toLowerCase().split(NON_ALNUM_RE).filter(Boolean);
}

function matchesPhrase(
  tokens: readonly string[],
  phrase: readonly string[]
): boolean {
  if (phrase.length === 0) return false;
  for (let i = 0; i <= tokens.length - phrase.length; i++) {
    let ok = true;
    for (let j = 0; j < phrase.length; j++) {
      if (tokens[i + j] !== phrase[j]) {
        ok = false;
        break;
      }
    }
    if (ok) return true;
  }
  return false;
}

function matchesFtsModel(body: string, op: FtsSearchOp): boolean {
  const tokens = tokenizeSimple(body);
  const tokenSet = new Set(tokens);
  if (op.kind === "hostile") {
    // Hostile/empty queries on our clean vocab either match nothing or are checked only for non-throwing parity
    return false;
  }
  if (op.kind === "plain") {
    const terms = tokenizeSimple(op.query);
    if (terms.length === 0) return false;
    return terms.every((t) => tokenSet.has(t));
  }
  if (op.kind === "phrase") {
    const terms = tokenizeSimple(op.query);
    return matchesPhrase(tokens, terms);
  }
  // Controlled websearch grammar: "w1 OR w2", "w1 -w2", '"w1 w2" -w3', "w1 w2"
  const trimmed = op.query.trim();
  if (trimmed.length === 0) return false;
  const parts = trimmed.match(WEBSEARCH_PART_RE) ?? [];
  const orGroups: string[][][] = [];
  const excluded: string[][] = [];
  let pendingOr = false;
  for (const part of parts) {
    if (part === "OR") {
      if (orGroups.length > 0) pendingOr = true;
      continue;
    }
    if (part.startsWith("-") && part.length > 1) {
      const inner = part.slice(1).replaceAll('"', "");
      const terms = tokenizeSimple(inner);
      if (terms.length > 0) excluded.push(terms);
      pendingOr = false;
      continue;
    }
    const inner = part.replaceAll('"', "");
    const terms = tokenizeSimple(inner);
    if (terms.length === 0) continue;
    if (pendingOr && orGroups.length > 0) {
      orGroups.at(-1)!.push(terms);
      pendingOr = false;
    } else {
      orGroups.push([terms]);
    }
  }
  if (orGroups.length === 0) return false;
  const posMatch = orGroups.every((group) =>
    group.some((phrase) => matchesPhrase(tokens, phrase))
  );
  if (!posMatch) return false;
  return excluded.every((phrase) => !matchesPhrase(tokens, phrase));
}

function runFtsModel(commands: readonly FtsCommand[]): unknown[] {
  const store = new Map<string, FtsRow>();
  const results: unknown[] = [];
  for (const cmd of commands) {
    if (cmd.kind === "create") {
      if (!store.has(cmd.row.id)) store.set(cmd.row.id, cmd.row);
      results.push({ ok: true });
    } else if (cmd.kind === "update") {
      const existing = store.get(cmd.id);
      if (existing) {
        store.set(cmd.id, { ...existing, body: cmd.body, tenant: cmd.tenant });
      }
      results.push({ ok: true });
    } else if (cmd.kind === "delete") {
      store.delete(cmd.id);
      results.push({ ok: true });
    } else if (cmd.kind === "search") {
      if (cmd.op.kind === "hostile") {
        results.push({ nonThrowing: true });
      } else {
        const ids = [...store.values()]
          .filter((r) => matchesFtsModel(r.body, cmd.op))
          .map((r) => r.id)
          .sort();
        results.push({ ids });
      }
    } else {
      const ids = [...store.values()]
        .filter(
          (r) =>
            r.tenant === cmd.tenant &&
            matchesFtsModel(r.body, { kind: "plain", query: cmd.word })
        )
        .map((r) => r.id)
        .sort();
      results.push({ ids });
    }
  }
  return results;
}

type VocabWord = (typeof VOCAB)[number];
const wordArb = fc.constantFrom<VocabWord>(...VOCAB);
const bodyArb: fc.Arbitrary<string> = fc
  .array(wordArb, { minLength: 1, maxLength: 6 })
  .map(
    (words) => words.join(" "),
    (value): VocabWord[] => {
      if (typeof value !== "string") throw new Error("expected string");
      return value.split(" ") as VocabWord[];
    }
  );
const titleArb = fc.constantFrom("doc", ...VOCAB);
const secretArb = fc.constantFrom("s1", "s2", ...VOCAB);
const tenantArb = fc.constantFrom("t1" as const, "t2" as const);
const idArb = fc.constantFrom("a1", "a2", "a3", "a4", "a5", "a6");

const ftsSearchOpArb: fc.Arbitrary<FtsSearchOp> = fc.oneof(
  fc.record({
    kind: fc.constant("plain" as const),
    query: fc.array(wordArb, { minLength: 1, maxLength: 2 }).map(
      (w) => w.join(" "),
      (v): VocabWord[] => {
        if (typeof v !== "string") throw new Error("expected string");
        return v.split(" ") as VocabWord[];
      }
    ),
  }),
  fc.record({
    kind: fc.constant("phrase" as const),
    query: fc.tuple(wordArb, wordArb).map(
      ([a, b]) => `${a} ${b}`,
      (v): [VocabWord, VocabWord] => {
        if (typeof v !== "string") throw new Error("expected string");
        const parts = v.split(" ");
        if (parts.length !== 2) throw new Error("expected 2 words");
        return [parts[0] as VocabWord, parts[1] as VocabWord];
      }
    ),
  }),
  fc.record({
    kind: fc.constant("websearch" as const),
    query: fc.constantFrom(
      "tomato OR basil",
      "tomato -budget",
      '"tomato sauce" -budget',
      'tomato -"sauce basil"',
      "alpha OR beta",
      "gamma -alpha",
      '"alpha beta" -gamma',
      "sauce OR garlic"
    ),
  }),
  fc.record({
    kind: fc.constant("hostile" as const),
    query: fc.constantFrom(
      "   ",
      '""',
      'a:b*c (d) "e"',
      "a:b*c (d) ^f",
      'foo "unclosed',
      "-onlyneg"
    ),
  })
);

const ftsHistoryArb: fc.Arbitrary<FtsCommand[]> = fc.array(
  fc.oneof(
    fc.record({
      kind: fc.constant("create" as const),
      row: fc.record({
        id: idArb,
        tenant: tenantArb,
        title: titleArb,
        body: bodyArb,
        secret: secretArb,
      }),
    }),
    fc.record({
      kind: fc.constant("update" as const),
      id: idArb,
      body: bodyArb,
      tenant: tenantArb,
    }),
    fc.record({ kind: fc.constant("delete" as const), id: idArb }),
    fc.record({ kind: fc.constant("search" as const), op: ftsSearchOpArb }),
    fc.record({
      kind: fc.constant("searchScoped" as const),
      tenant: tenantArb,
      word: wordArb,
    })
  ),
  { minLength: 1, maxLength: 12 }
);

type FtsClient = VibORMClient<VibORMConfig<typeof ftsSchema>>;
let ftsEnvPromise:
  | Promise<{
      pgClient: FtsClient;
      sqClient: FtsClient;
      pgIdempotent: boolean;
      sqIdempotent: boolean;
    }>
  | undefined;

async function ensureFtsEnv() {
  if (ftsEnvPromise === undefined) {
    ftsEnvPromise = (async () => {
      const pg = await getPgliteWithVector();
      const ns = nextNs("o18_fts");
      await pg.exec(`CREATE SCHEMA "${ns}";`);
      const pgClient = createClient({
        schema: ftsSchema,
        driver: new PGliteDriver({ client: pg, namespace: ns }),
      });
      const sqClient = createClient({
        schema: ftsSchema,
        driver: new SQLite3Driver(),
      });
      await push(pgClient);
      await push(sqClient);
      const pgSecond = await push(pgClient);
      const sqSecond = await push(sqClient);
      return {
        pgClient,
        sqClient,
        pgIdempotent: pgSecond.operations.length === 0,
        sqIdempotent: sqSecond.operations.length === 0,
      };
    })();
  }
  return ftsEnvPromise;
}

async function execFtsCommands(
  client: FtsClient,
  commands: readonly FtsCommand[]
): Promise<unknown[]> {
  await client.article.deleteMany({});
  const scoped = client.$extends(tenantReadExt);
  const existingIds = new Set<string>();
  const results: unknown[] = [];
  for (const cmd of commands) {
    if (cmd.kind === "create") {
      if (!existingIds.has(cmd.row.id)) {
        await client.article.create({ data: cmd.row });
        existingIds.add(cmd.row.id);
      }
      results.push({ ok: true });
    } else if (cmd.kind === "update") {
      if (existingIds.has(cmd.id)) {
        await client.article.update({
          where: { id: cmd.id },
          data: { body: cmd.body, tenant: cmd.tenant },
        });
      }
      results.push({ ok: true });
    } else if (cmd.kind === "delete") {
      if (existingIds.has(cmd.id)) {
        await client.article.delete({ where: { id: cmd.id } });
        existingIds.delete(cmd.id);
      }
      results.push({ ok: true });
    } else if (cmd.kind === "search") {
      if (cmd.op.kind === "hostile") {
        await client.article.findMany({
          where: {
            body: { search: { query: cmd.op.query, mode: "websearch" } },
          },
          select: { id: true },
        });
        results.push({ nonThrowing: true });
      } else {
        const rows = await client.article.findMany({
          where: {
            body: { search: { query: cmd.op.query, mode: cmd.op.kind } },
          },
          orderBy: { id: "asc" },
          select: { id: true },
        });
        results.push({ ids: rows.map((r) => r.id) });
      }
    } else {
      const rows = await scoped.article.findMany({
        tenant: cmd.tenant,
        where: { body: { search: cmd.word } },
        orderBy: { id: "asc" },
        select: { id: true },
      });
      results.push({ ids: rows.map((r) => r.id) });
    }
  }
  return results;
}

oracleProperty<FtsCommand[], unknown[]>({
  id: "viborm.search.fts-differential",
  law: {
    statement:
      "After creates, updates and deletes, PGlite and SQLite3 return the reference model's ordered IDs for plain, phrase, websearch and tenant-scoped searches. Hostile websearch inputs execute without throwing. A second full-text index push plans zero operations.",
    authority:
      "docs/content/docs/client/search.mdx — Full-Text Search, Permissions & Non-Oracle Guarantees; docs/content/docs/extensions/create.mdx — Where rules apply; docs/content/docs/migration/push.mdx — Defaults on existing rows",
    limits:
      "Tokenizer agreement is exploratory on the selected ASCII vocabulary. Hostile inputs have no expected ID set. Tenant filtering uses an extension row rule.",
  },
  owns: [
    "src/adapters/databases/sqlite/storage/fts5.ts",
    "src/adapters/databases/postgres/fulltext/tsvector.ts",
    "src/query-engine/raptor3/shared/sql-queries.ts",
  ],
  histories: {
    fixed: [
      {
        name: "create-update-delete-fts-sync-and-rbac",
        history: [
          {
            kind: "create",
            row: {
              id: "a1",
              tenant: "t1",
              title: "doc",
              body: "tomato sauce basil",
              secret: "s1",
            },
          },
          {
            kind: "create",
            row: {
              id: "a2",
              tenant: "t2",
              title: "doc",
              body: "tomato budget alpha",
              secret: "s2",
            },
          },
          {
            kind: "search",
            op: { kind: "phrase", query: "tomato sauce" },
          },
          {
            kind: "search",
            op: { kind: "websearch", query: "tomato -budget" },
          },
          { kind: "searchScoped", tenant: "t1", word: "tomato" },
          {
            kind: "update",
            id: "a1",
            body: "alpha beta gamma",
            tenant: "t1",
          },
          {
            kind: "search",
            op: { kind: "phrase", query: "tomato sauce" },
          },
          { kind: "delete", id: "a2" },
          { kind: "search", op: { kind: "plain", query: "tomato" } },
          { kind: "search", op: { kind: "hostile", query: 'a:b*c (d) "e"' } },
        ],
      },
    ],
    arbitrary: ftsHistoryArb,
    fixedSeeds: [20_261_801],
    runs: 20,
    bases: 2,
    states: [
      "phraseAndWebsearchMatch",
      "hostilePunctuationSafe",
      "tenantScopedRbacSearch",
      "updateAndDeleteFtsSync",
    ],
    constructed: [
      {
        name: "phrase-websearch-hostile-rbac-update-delete",
        enters: [
          "phraseAndWebsearchMatch",
          "hostilePunctuationSafe",
          "tenantScopedRbacSearch",
          "updateAndDeleteFtsSync",
        ],
        build: () => [
          {
            kind: "create",
            row: {
              id: "a1",
              tenant: "t1",
              title: "doc",
              body: "tomato sauce basil",
              secret: "s1",
            },
          },
          {
            kind: "create",
            row: {
              id: "a2",
              tenant: "t2",
              title: "doc",
              body: "tomato budget alpha",
              secret: "s2",
            },
          },
          { kind: "search", op: { kind: "phrase", query: "tomato sauce" } },
          {
            kind: "search",
            op: { kind: "websearch", query: "tomato -budget" },
          },
          { kind: "searchScoped", tenant: "t1", word: "tomato" },
          { kind: "update", id: "a1", body: "alpha beta gamma", tenant: "t1" },
          { kind: "delete", id: "a2" },
          { kind: "search", op: { kind: "hostile", query: 'a:b*c (d) "e"' } },
        ],
      },
    ],
  },
  model: runFtsModel,
  driver: async (commands, observe) => {
    try {
      const { pgClient, sqClient, pgIdempotent, sqIdempotent } =
        await ensureFtsEnv();
      observe("idempotent", { pgIdempotent, sqIdempotent });
      const pgRes = await execFtsCommands(pgClient, commands);
      const sqRes = await execFtsCommands(sqClient, commands);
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
        `FTS oracle failed: ${String(err)}`,
        "FTS search matches JS reference model"
      );
    }
    const idem = observations.find((o) => o.checkpoint === "idempotent")
      ?.value as { pgIdempotent: boolean; sqIdempotent: boolean } | undefined;
    if (!(idem?.pgIdempotent && idem?.sqIdempotent)) {
      return violation(
        "idempotent",
        `Full-text index push not idempotent: ${JSON.stringify(idem)}`,
        "full-text index push is idempotent"
      );
    }
    for (const dialect of ["pglite", "sqlite3"] as const) {
      const actual = observations.find((o) => o.checkpoint === dialect)?.value;
      const diff = differs(
        dialect,
        `${dialect} matches pure FTS reference model`,
        actual,
        expected
      );
      if (diff) return diff;
    }
    return pass;
  },
  reached: (commands, obs) => {
    if (
      obs.some((o) => o.checkpoint === "error") ||
      !obs.some((o) => o.checkpoint === "pglite") ||
      !obs.some((o) => o.checkpoint === "sqlite3")
    ) {
      return [];
    }
    const hit: string[] = [];
    if (
      commands.some((c) => c.kind === "search" && c.op.kind === "phrase") &&
      commands.some((c) => c.kind === "search" && c.op.kind === "websearch")
    ) {
      hit.push("phraseAndWebsearchMatch");
    }
    if (commands.some((c) => c.kind === "search" && c.op.kind === "hostile")) {
      hit.push("hostilePunctuationSafe");
    }
    if (commands.some((c) => c.kind === "searchScoped")) {
      hit.push("tenantScopedRbacSearch");
    }
    if (
      commands.some((c) => c.kind === "update") &&
      commands.some((c) => c.kind === "delete")
    ) {
      hit.push("updateAndDeleteFtsSync");
    }
    return hit;
  },
  calibrations: [
    {
      name: "rejects stale FTS5 index after row update",
      law: "sqlite3 matches pure FTS reference model",
      history: { fixed: "create-update-delete-fts-sync-and-rbac" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "sqlite3"
            ? {
                ...o,
                value: (o.value as unknown[]).map((step, i) =>
                  i === 6 ? { ids: ["a1"] } : step
                ),
              }
            : o
        ),
    },
  ],
});

// =============================================================================
// 2. Hybrid RRF (`orderBy._rank`) Differential Oracle (PGlite + SQLite3 vs JS RRF)
// =============================================================================

const rrfChunk = s
  .model({
    tenantId: s.string(),
    chunkNo: s.int(),
    fileId: s.string(),
    content: s.string(),
    priority: s.int(),
    embedding: s.vector().dimension(3).omit("default"),
  })
  .id(["tenantId", "chunkNo"])
  .index(["content"], { type: "fulltext", language: "simple" })
  .map("o18_rrf_chunks");

const rrfPgSchema = { chunk: rrfChunk };

const rrfSqChunk = s
  .model({
    id: s.string().id(),
    content: s.string(),
    priority: s.int(),
  })
  .index(["content"], { type: "fulltext" })
  .map("o18_rrf_sq_chunks");

const rrfSqSchema = { chunk: rrfSqChunk };

interface RrfSeedRow {
  readonly tenantId: string;
  readonly chunkNo: number;
  readonly fileId: string;
  readonly content: string;
  readonly priority: number;
  readonly embedding: readonly [number, number, number];
}

interface RrfScenario {
  readonly rows: readonly RrfSeedRow[];
  readonly queryVec: readonly [number, number, number];
  readonly metric: "cosine" | "l2" | "ip";
  readonly k: number;
  readonly weights: readonly [number, number];
  readonly candidates: number;
  readonly skip: number;
  readonly take: number;
  readonly distinctFile: boolean;
}

function vectorDistance(
  a: readonly [number, number, number],
  b: readonly [number, number, number],
  metric: "cosine" | "l2" | "ip"
): number | undefined {
  if (metric === "l2") {
    const dx = a[0] - b[0];
    const dy = a[1] - b[1];
    const dz = a[2] - b[2];
    return Math.sqrt(dx * dx + dy * dy + dz * dz);
  }
  const dot = a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  if (metric === "ip") {
    return -dot;
  }
  const na = Math.sqrt(a[0] * a[0] + a[1] * a[1] + a[2] * a[2]);
  const nb = Math.sqrt(b[0] * b[0] + b[1] * b[1] + b[2] * b[2]);
  if (na === 0 || nb === 0) return undefined;
  return 1 - dot / (na * nb);
}

interface RrfExpectedResult {
  readonly pgKeys: readonly string[];
  readonly pgScores: readonly number[];
  readonly sqIds: readonly string[];
  readonly sqScores: readonly number[];
}

function roundScore(v: number): number {
  return Math.round(v * 1e7) / 1e7;
}

function normalizeRrfRows(rows: readonly RrfSeedRow[]): RrfSeedRow[] {
  const seen = new Set<string>();
  const out: RrfSeedRow[] = [];
  let hasZero = false;
  for (const r of rows) {
    const key = `${r.tenantId}:${r.chunkNo}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const [e0, e1, e2] = r.embedding;
    const isZero = e0 === 0 && e1 === 0 && e2 === 0;
    const keepZero = isZero && !hasZero;
    if (keepZero) hasZero = true;
    const idx = out.length;
    out.push({
      ...r,
      // Perturb non-zero (and extra zero) vectors & priorities slightly by
      // index with distinct offsets so raw arm LIMIT cutoffs never depend on
      // arbitrary SQL tie order (at most one exact [0, 0, 0] row is retained
      // for cosine zero-vector exclusion).
      priority: r.priority * 10 + idx,
      embedding: keepZero
        ? [0, 0, 0]
        : [
            e0 + (idx + 1) * 0.037,
            e1 + (idx + 1) * (idx + 1) * 0.013,
            e2 + (idx + 1) * 0.011 + 0.07,
          ],
    });
  }
  return out;
}

function expectedRrf(scenario: RrfScenario): RrfExpectedResult {
  const rows = normalizeRrfRows(scenario.rows);
  const { queryVec, metric, k, weights, candidates, skip, take, distinctFile } =
    scenario;
  const effectiveCandidates = Math.max(candidates, skip + take);
  const keyOf = (r: RrfSeedRow) => `${r.tenantId}:${r.chunkNo}`;

  // Arm 0 (PG): vector distance ASC (excluding NaN under cosine)
  const arm0 = rows
    .map((r) => ({
      row: r,
      dist: vectorDistance(r.embedding, queryVec, metric),
    }))
    .filter((e): e is { row: RrfSeedRow; dist: number } => e.dist !== undefined)
    .sort((a, b) => {
      if (Math.abs(a.dist - b.dist) > 1e-6) return a.dist - b.dist;
      return a.row.tenantId !== b.row.tenantId
        ? a.row.tenantId.localeCompare(b.row.tenantId)
        : a.row.chunkNo - b.row.chunkNo;
    })
    .slice(0, effectiveCandidates);

  // Arm 1 (PG): deterministic priority DESC (avoids stemmer/length-norm ambiguity while testing exact 2-arm RRF math)
  const arm1 = [...rows]
    .sort((a, b) => {
      if (a.priority !== b.priority) return b.priority - a.priority;
      return a.tenantId !== b.tenantId
        ? a.tenantId.localeCompare(b.tenantId)
        : a.chunkNo - b.chunkNo;
    })
    .slice(0, effectiveCandidates);

  const scoreMap = new Map<string, { row: RrfSeedRow; score: number }>();
  arm0.forEach(({ row }, idx) => {
    const key = keyOf(row);
    const cur = scoreMap.get(key) ?? { row, score: 0 };
    cur.score += weights[0] / (k + idx + 1);
    scoreMap.set(key, cur);
  });
  arm1.forEach((row, idx) => {
    const key = keyOf(row);
    const cur = scoreMap.get(key) ?? { row, score: 0 };
    cur.score += weights[1] / (k + idx + 1);
    scoreMap.set(key, cur);
  });

  let fused = [...scoreMap.values()].sort((a, b) => {
    if (Math.abs(b.score - a.score) > 1e-9) return b.score - a.score;
    return a.row.tenantId !== b.row.tenantId
      ? a.row.tenantId.localeCompare(b.row.tenantId)
      : a.row.chunkNo - b.row.chunkNo;
  });

  if (distinctFile) {
    const seenFiles = new Set<string>();
    fused = fused.filter(({ row }) => {
      if (seenFiles.has(row.fileId)) return false;
      seenFiles.add(row.fileId);
      return true;
    });
  }

  const paged = fused.slice(skip, skip + take);

  // SQLite ranks by priority DESC and by ID ASC.
  const sqRows = rows.map((r) => ({
    id: keyOf(r),
    content: r.content,
    priority: r.priority,
  }));
  const sqArm0 = [...sqRows]
    .sort((a, b) => b.priority - a.priority || a.id.localeCompare(b.id))
    .slice(0, effectiveCandidates);
  const sqArm1 = [...sqRows]
    .sort((a, b) => a.id.localeCompare(b.id))
    .slice(0, effectiveCandidates);
  const sqScores = new Map<string, number>();
  sqArm0.forEach((r, idx) => {
    sqScores.set(r.id, (sqScores.get(r.id) ?? 0) + weights[0] / (k + idx + 1));
  });
  sqArm1.forEach((r, idx) => {
    sqScores.set(r.id, (sqScores.get(r.id) ?? 0) + weights[1] / (k + idx + 1));
  });
  const sqFused = [...sqScores.entries()]
    .sort((a, b) =>
      Math.abs(b[1] - a[1]) > 1e-9 ? b[1] - a[1] : a[0].localeCompare(b[0])
    )
    .slice(skip, skip + take);

  return {
    pgKeys: paged.map((e) => keyOf(e.row)),
    pgScores: paged.map((e) => roundScore(e.score)),
    sqIds: sqFused.map(([id]) => id),
    sqScores: sqFused.map(([, score]) => roundScore(score)),
  };
}

const coordArb = fc.constantFrom(0, 0.5, 0.6, 0.7, 0.8, 1);
const rrfRowArb: fc.Arbitrary<RrfSeedRow> = fc.record({
  tenantId: fc.constant("t1"),
  chunkNo: fc.integer({ min: 1, max: 8 }),
  fileId: fc.constantFrom("f1", "f2", "f3", "f4"),
  content: fc.constantFrom("alpha budget", "beta", "gamma", "delta"),
  priority: fc.integer({ min: 1, max: 100 }),
  embedding: fc.oneof(
    { weight: 4, arbitrary: fc.tuple(coordArb, coordArb, coordArb) },
    {
      weight: 1,
      arbitrary: fc.tuple(fc.constant(0), fc.constant(0), fc.constant(0)),
    }
  ),
});

const rrfScenarioArb: fc.Arbitrary<RrfScenario> = fc.record({
  rows: fc.array(rrfRowArb, { minLength: 2, maxLength: 6 }),
  queryVec: fc.tuple(
    fc.constantFrom(0.6, 1),
    fc.constantFrom(0, 0.8),
    fc.constantFrom(0, 1)
  ),
  metric: fc.constantFrom("cosine" as const, "l2" as const, "ip" as const),
  k: fc.constantFrom(10, 60),
  weights: fc.tuple(fc.constantFrom(1, 2), fc.constantFrom(1, 3)),
  candidates: fc.constantFrom(2, 3, 4, 6),
  skip: fc.constantFrom(0, 1),
  take: fc.constantFrom(2, 4),
  distinctFile: fc.boolean(),
});

type RrfPgClient = VibORMClient<VibORMConfig<typeof rrfPgSchema>>;
type RrfSqClient = VibORMClient<VibORMConfig<typeof rrfSqSchema>>;
let rrfEnvPromise:
  | Promise<{
      pgClient: RrfPgClient;
      sqClient: RrfSqClient;
    }>
  | undefined;

async function ensureRrfEnv() {
  if (rrfEnvPromise === undefined) {
    rrfEnvPromise = (async () => {
      const pg = await getPgliteWithVector();
      const ns = nextNs("o18_rrf");
      await pg.exec(`CREATE SCHEMA "${ns}";`);
      const pgClient = createClient({
        schema: rrfPgSchema,
        driver: new PGliteDriver({ client: pg, namespace: ns, pgvector: true }),
      });
      const sqClient = createClient({
        schema: rrfSqSchema,
        driver: new SQLite3Driver(),
      });
      await push(pgClient);
      await push(sqClient);
      return { pgClient, sqClient };
    })();
  }
  return rrfEnvPromise;
}

oracleProperty<RrfScenario, RrfExpectedResult>({
  id: "viborm.search.hybrid-rrf-pgvector",
  law: {
    statement:
      "Weighted reciprocal rank fusion matches the reference page of IDs and scores rounded to seven decimal places. PGlite combines vector distance and priority with compound keys, cosine zero-vector exclusion from the distance arm and optional file deduplication. SQLite3 combines descending priority and ascending ID.",
    authority:
      "docs/content/docs/client/search.mdx — Hybrid RRF Ranking (orderBy._rank); docs/architecture/search-and-hybrid-ranking-plan.md — 3. Hard SQL & Raptor 3 Invariants (Hybrid RRF + Permissions)",
    limits:
      "Each provider has its own expected ranking. Neither ranking query uses a full-text signal.",
  },
  owns: [
    "src/query-engine/raptor3/shared/sql-queries.ts",
    "src/query-engine/raptor3/shared/query.ts",
  ],
  histories: {
    fixed: [
      {
        name: "cosine-zero-vector-distinct-weighted",
        history: {
          rows: [
            {
              tenantId: "t1",
              chunkNo: 1,
              fileId: "f1",
              content: "alpha budget",
              priority: 50,
              embedding: [1, 0, 0],
            },
            {
              tenantId: "t1",
              chunkNo: 2,
              fileId: "f1",
              content: "beta",
              priority: 90,
              embedding: [0, 0, 0],
            },
            {
              tenantId: "t1",
              chunkNo: 3,
              fileId: "f2",
              content: "gamma",
              priority: 30,
              embedding: [0.8, 0.6, 0],
            },
            {
              tenantId: "t1",
              chunkNo: 4,
              fileId: "f3",
              content: "delta",
              priority: 10,
              embedding: [0, 1, 0],
            },
          ],
          queryVec: [1, 0, 0],
          metric: "cosine",
          k: 60,
          weights: [2, 1],
          candidates: 3,
          skip: 0,
          take: 4,
          distinctFile: true,
        },
      },
    ],
    arbitrary: rrfScenarioArb,
    fixedSeeds: [20_261_802],
    runs: 18,
    bases: 2,
    states: [
      "cosineZeroVectorExcluded",
      "distinctFileDeduplication",
      "weightedMultiTermRank",
      "paginatedSkipTake",
    ],
    constructed: [
      {
        name: "cosine-zero-vector-distinct-weighted-and-paged",
        enters: [
          "cosineZeroVectorExcluded",
          "distinctFileDeduplication",
          "weightedMultiTermRank",
          "paginatedSkipTake",
        ],
        build: () => ({
          rows: [
            {
              tenantId: "t1",
              chunkNo: 1,
              fileId: "f1",
              content: "alpha budget",
              priority: 50,
              embedding: [1, 0, 0],
            },
            {
              tenantId: "t1",
              chunkNo: 2,
              fileId: "f1",
              content: "beta",
              priority: 90,
              embedding: [0, 0, 0],
            },
            {
              tenantId: "t1",
              chunkNo: 3,
              fileId: "f2",
              content: "gamma",
              priority: 30,
              embedding: [0.8, 0.6, 0],
            },
            {
              tenantId: "t1",
              chunkNo: 4,
              fileId: "f3",
              content: "delta",
              priority: 10,
              embedding: [0, 1, 0],
            },
          ],
          queryVec: [1, 0, 0],
          metric: "cosine",
          k: 60,
          weights: [2, 1],
          candidates: 3,
          skip: 1,
          take: 2,
          distinctFile: true,
        }),
      },
    ],
  },
  model: expectedRrf,
  driver: async (scenario, observe) => {
    try {
      const { pgClient, sqClient } = await ensureRrfEnv();
      const rows = normalizeRrfRows(scenario.rows);
      await pgClient.chunk.deleteMany({});
      await sqClient.chunk.deleteMany({});
      await pgClient.chunk.createMany({
        data: rows.map((r) => ({
          tenantId: r.tenantId,
          chunkNo: r.chunkNo,
          fileId: r.fileId,
          content: r.content,
          priority: r.priority,
          embedding: [...r.embedding],
        })),
      });
      await sqClient.chunk.createMany({
        data: rows.map((r) => ({
          id: `${r.tenantId}:${r.chunkNo}`,
          content: r.content,
          priority: r.priority,
        })),
      });

      const pgHits = await pgClient.chunk.findMany({
        orderBy: {
          _rank: {
            by: [
              {
                embedding: {
                  _distance: {
                    to: [...scenario.queryVec],
                    metric: scenario.metric,
                  },
                },
              },
              { priority: "desc" },
            ],
            k: scenario.k,
            weights: [...scenario.weights],
            candidates: scenario.candidates,
          },
        },
        ...(scenario.distinctFile ? { distinct: ["fileId"] as const } : {}),
        skip: scenario.skip,
        take: scenario.take,
        select: {
          tenantId: true,
          chunkNo: true,
          _score: true,
        },
      });

      const sqHits = await sqClient.chunk.findMany({
        orderBy: {
          _rank: {
            by: [{ priority: "desc" }, { id: "asc" }],
            k: scenario.k,
            weights: [...scenario.weights],
            candidates: scenario.candidates,
          },
        },
        skip: scenario.skip,
        take: scenario.take,
        select: { id: true, _score: true },
      });

      observe("result", {
        pgKeys: pgHits.map((r) => `${r.tenantId}:${r.chunkNo}`),
        pgScores: pgHits.map((r) => roundScore(r._score)),
        sqIds: sqHits.map((r) => r.id),
        sqScores: sqHits.map((r) => roundScore(r._score)),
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
  check: (_scenario, observations, expected) => {
    const err = observations.find((o) => o.checkpoint === "error")?.value;
    if (err !== undefined) {
      return violation(
        "error",
        `RRF oracle failed: ${String(err)}`,
        "RRF scores and ordering match JS model"
      );
    }
    const actual = observations.find((o) => o.checkpoint === "result")?.value;
    const diff = differs(
      "result",
      "RRF scores and ordering match JS model",
      actual,
      expected
    );
    return diff ?? pass;
  },
  reached: (scenario, obs) => {
    const res = obs.find((o) => o.checkpoint === "result")?.value as
      | RrfExpectedResult
      | undefined;
    if (!res || obs.some((o) => o.checkpoint === "error")) return [];
    const hit: string[] = [];
    const hasZeroVec = scenario.rows.some(
      (r) =>
        r.embedding[0] === 0 && r.embedding[1] === 0 && r.embedding[2] === 0
    );
    if (scenario.metric === "cosine" && hasZeroVec) {
      hit.push("cosineZeroVectorExcluded");
    }
    if (scenario.distinctFile) {
      hit.push("distinctFileDeduplication");
    }
    if (scenario.weights[0] !== scenario.weights[1]) {
      hit.push("weightedMultiTermRank");
    }
    if (scenario.skip > 0 && res.pgKeys.length > 0) {
      hit.push("paginatedSkipTake");
    }
    return hit;
  },
  calibrations: [
    {
      name: "rejects integer-truncated RRF score",
      law: "RRF scores and ordering match JS model",
      history: { fixed: "cosine-zero-vector-distinct-weighted" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "result"
            ? {
                ...o,
                value: {
                  ...(o.value as RrfExpectedResult),
                  pgScores: (o.value as RrfExpectedResult).pgScores.map(
                    () => 0
                  ),
                },
              }
            : o
        ),
    },
  ],
});

// =============================================================================
// 3. Database-Generated Columns (`.generated()`) Differential Oracle
// =============================================================================

const genInvoice = s
  .model({
    id: s.string().id(),
    price: s.int().map("unit_price"),
    qty: s.int(),
    label: s.string(),
    total: s.int().generated("{price} * {qty}", { stored: true }),
    tag: s
      .string()
      .generated(
        { pg: "lower({label})", sqlite: "lower({label})" },
        { stored: true }
      ),
  })
  .map("o18_gen_invoices");

const genSchema = { invoice: genInvoice };

type GenCmd =
  | {
      readonly kind: "create";
      readonly id: string;
      readonly price: number;
      readonly qty: number;
      readonly label: string;
    }
  | {
      readonly kind: "update";
      readonly id: string;
      readonly price: number;
      readonly qty: number;
      readonly label: string;
    }
  | { readonly kind: "delete"; readonly id: string }
  | { readonly kind: "queryMinTotal"; readonly minTotal: number }
  | { readonly kind: "refuseDirectWrite"; readonly id: string };

interface GenRow {
  readonly id: string;
  readonly price: number;
  readonly qty: number;
  readonly label: string;
  readonly total: number;
  readonly tag: string;
}

function runGenModel(commands: readonly GenCmd[]): unknown[] {
  const rows = new Map<string, GenRow>();
  const out: unknown[] = [];
  for (const cmd of commands) {
    if (cmd.kind === "create") {
      if (!rows.has(cmd.id)) {
        rows.set(cmd.id, {
          id: cmd.id,
          price: cmd.price,
          qty: cmd.qty,
          label: cmd.label,
          total: cmd.price * cmd.qty || 0,
          tag: cmd.label.toLowerCase(),
        });
      }
      out.push({ ok: true });
    } else if (cmd.kind === "update") {
      if (rows.has(cmd.id)) {
        rows.set(cmd.id, {
          id: cmd.id,
          price: cmd.price,
          qty: cmd.qty,
          label: cmd.label,
          total: cmd.price * cmd.qty || 0,
          tag: cmd.label.toLowerCase(),
        });
      }
      out.push({ ok: true });
    } else if (cmd.kind === "delete") {
      rows.delete(cmd.id);
      out.push({ ok: true });
    } else if (cmd.kind === "queryMinTotal") {
      const matched = [...rows.values()]
        .filter((r) => r.total >= cmd.minTotal)
        .sort((a, b) => b.total - a.total || a.id.localeCompare(b.id));
      out.push(matched);
    } else {
      out.push({ refused: true });
    }
  }
  return out;
}

const genIdArb = fc.constantFrom("inv1", "inv2", "inv3", "inv4");
const genLabelArb = fc.constantFrom("Alpha", "BETA", "MiXeD", "Zero");

const genHistoryArb: fc.Arbitrary<GenCmd[]> = fc.array(
  fc.oneof(
    fc.record({
      kind: fc.constant("create" as const),
      id: genIdArb,
      price: fc.integer({ min: -50, max: 200 }),
      qty: fc.integer({ min: 0, max: 20 }),
      label: genLabelArb,
    }),
    fc.record({
      kind: fc.constant("update" as const),
      id: genIdArb,
      price: fc.integer({ min: -50, max: 200 }),
      qty: fc.integer({ min: 0, max: 20 }),
      label: genLabelArb,
    }),
    fc.record({ kind: fc.constant("delete" as const), id: genIdArb }),
    fc.record({
      kind: fc.constant("queryMinTotal" as const),
      minTotal: fc.integer({ min: -100, max: 500 }),
    }),
    fc.record({
      kind: fc.constant("refuseDirectWrite" as const),
      id: genIdArb,
    })
  ),
  { minLength: 1, maxLength: 12 }
);

type GenClient = VibORMClient<VibORMConfig<typeof genSchema>>;
let genEnvPromise:
  | Promise<{
      pgClient: GenClient;
      sqClient: GenClient;
      pgIdempotent: boolean;
      sqIdempotent: boolean;
    }>
  | undefined;

async function ensureGenEnv() {
  if (genEnvPromise === undefined) {
    genEnvPromise = (async () => {
      const pg = await getPgliteWithVector();
      const ns = nextNs("o18_gen");
      await pg.exec(`CREATE SCHEMA "${ns}";`);
      const pgClient = createClient({
        schema: genSchema,
        driver: new PGliteDriver({ client: pg, namespace: ns }),
      });
      const sqClient = createClient({
        schema: genSchema,
        driver: new SQLite3Driver(),
      });
      await push(pgClient);
      await push(sqClient);
      const pgDry = await push(pgClient, { dryRun: true });
      const sqDry = await push(sqClient, { dryRun: true });
      return {
        pgClient,
        sqClient,
        pgIdempotent: pgDry.operations.length === 0,
        sqIdempotent: sqDry.operations.length === 0,
      };
    })();
  }
  return genEnvPromise;
}

async function execGenCommands(
  client: GenClient,
  commands: readonly GenCmd[]
): Promise<unknown[]> {
  await client.invoice.deleteMany({});
  const existing = new Set<string>();
  const out: unknown[] = [];
  for (const cmd of commands) {
    if (cmd.kind === "create") {
      if (!existing.has(cmd.id)) {
        await client.invoice.create({
          data: {
            id: cmd.id,
            price: cmd.price,
            qty: cmd.qty,
            label: cmd.label,
          },
        });
        existing.add(cmd.id);
      }
      out.push({ ok: true });
    } else if (cmd.kind === "update") {
      if (existing.has(cmd.id)) {
        await client.invoice.update({
          where: { id: cmd.id },
          data: { price: cmd.price, qty: cmd.qty, label: cmd.label },
        });
      }
      out.push({ ok: true });
    } else if (cmd.kind === "delete") {
      if (existing.has(cmd.id)) {
        await client.invoice.delete({ where: { id: cmd.id } });
        existing.delete(cmd.id);
      }
      out.push({ ok: true });
    } else if (cmd.kind === "queryMinTotal") {
      const matched = await client.invoice.findMany({
        where: { total: { gte: cmd.minTotal } },
        orderBy: [{ total: "desc" }, { id: "asc" }],
      });
      out.push(matched);
    } else {
      let refused = false;
      try {
        await client.invoice.create({
          data: {
            id: "bad_gen_write",
            price: 1,
            qty: 1,
            label: "X",
            total: 999,
          } as unknown as {
            id: string;
            price: number;
            qty: number;
            label: string;
          },
        });
      } catch (err) {
        refused = err instanceof ValidationError;
      }
      out.push({ refused });
    }
  }
  return out;
}

oracleProperty<GenCmd[], unknown[]>({
  id: "viborm.generated.columns-differential",
  law: {
    statement:
      "On PGlite and SQLite3, a dry run after the initial push plans zero operations for stored generated columns. Queries filtering and ordering by total match the reference rows across invoice mutations, and create refuses an explicit generated total with ValidationError.",
    authority:
      "docs/content/docs/schema/scalars/index.mdx — Generated Columns; docs/content/docs/migration/push.mdx — Defaults on existing rows; docs/content/docs/client/errors.mdx — The code table",
    limits:
      "Tested with deterministic integer arithmetic and ASCII `LOWER(...)` expressions stored across PostgreSQL and SQLite.",
  },
  owns: [
    "src/migrations/generated-column.ts",
    "src/migrations/serializer.ts",
    "src/migrations/drivers/postgres/index.ts",
    "src/migrations/drivers/sqlite/index.ts",
  ],
  histories: {
    fixed: [
      {
        name: "create-update-query-refuse-generated",
        history: [
          { kind: "create", id: "inv1", price: 25, qty: 4, label: "Alpha" },
          { kind: "create", id: "inv2", price: -10, qty: 3, label: "BETA" },
          { kind: "queryMinTotal", minTotal: 0 },
          { kind: "update", id: "inv1", price: 5, qty: 2, label: "MiXeD" },
          { kind: "queryMinTotal", minTotal: -50 },
          { kind: "refuseDirectWrite", id: "inv1" },
          { kind: "delete", id: "inv2" },
          { kind: "queryMinTotal", minTotal: -100 },
        ],
      },
    ],
    arbitrary: genHistoryArb,
    fixedSeeds: [20_261_803],
    runs: 20,
    bases: 2,
    states: [
      "createAndFilterComputed",
      "updateRecomputesStored",
      "directWriteRefused",
      "deleteAfterComputedQuery",
    ],
    constructed: [
      {
        name: "create-filter-update-refuse-delete-generated",
        enters: [
          "createAndFilterComputed",
          "updateRecomputesStored",
          "directWriteRefused",
          "deleteAfterComputedQuery",
        ],
        build: () => [
          { kind: "create", id: "inv1", price: 25, qty: 4, label: "Alpha" },
          { kind: "create", id: "inv2", price: -10, qty: 3, label: "BETA" },
          { kind: "queryMinTotal", minTotal: 0 },
          { kind: "update", id: "inv1", price: 5, qty: 2, label: "MiXeD" },
          { kind: "refuseDirectWrite", id: "inv1" },
          { kind: "delete", id: "inv2" },
          { kind: "queryMinTotal", minTotal: -100 },
        ],
      },
    ],
  },
  model: runGenModel,
  driver: async (commands, observe) => {
    try {
      const { pgClient, sqClient, pgIdempotent, sqIdempotent } =
        await ensureGenEnv();
      observe("idempotent", { pgIdempotent, sqIdempotent });
      observe("pglite", await execGenCommands(pgClient, commands));
      observe("sqlite3", await execGenCommands(sqClient, commands));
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
        `Generated column oracle failed: ${String(err)}`,
        "generated columns match JS reference model"
      );
    }
    const idem = observations.find((o) => o.checkpoint === "idempotent")
      ?.value as { pgIdempotent: boolean; sqIdempotent: boolean } | undefined;
    if (!(idem?.pgIdempotent && idem?.sqIdempotent)) {
      return violation(
        "idempotent",
        `Generated column push not idempotent: ${JSON.stringify(idem)}`,
        "generated column push is idempotent"
      );
    }
    for (const dialect of ["pglite", "sqlite3"] as const) {
      const actual = observations.find((o) => o.checkpoint === dialect)?.value;
      const diff = differs(
        dialect,
        `${dialect} matches pure generated column model`,
        actual,
        expected
      );
      if (diff) return diff;
    }
    return pass;
  },
  reached: (commands, obs) => {
    if (
      obs.some((o) => o.checkpoint === "error") ||
      !obs.some((o) => o.checkpoint === "pglite") ||
      !obs.some((o) => o.checkpoint === "sqlite3")
    ) {
      return [];
    }
    const hit: string[] = [];
    if (
      commands.some((c) => c.kind === "create") &&
      commands.some((c) => c.kind === "queryMinTotal")
    ) {
      hit.push("createAndFilterComputed");
    }
    if (commands.some((c) => c.kind === "update")) {
      hit.push("updateRecomputesStored");
    }
    if (commands.some((c) => c.kind === "refuseDirectWrite")) {
      hit.push("directWriteRefused");
    }
    if (commands.some((c) => c.kind === "delete")) {
      hit.push("deleteAfterComputedQuery");
    }
    return hit;
  },
  calibrations: [
    {
      name: "rejects wrong generated total computation",
      law: "pglite matches pure generated column model",
      history: { fixed: "create-update-query-refuse-generated" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "pglite"
            ? {
                ...o,
                value: (o.value as unknown[]).map((step, i) =>
                  i === 2
                    ? (step as GenRow[]).map((r) => ({ ...r, total: -999 }))
                    : step
                ),
              }
            : o
        ),
    },
  ],
});
