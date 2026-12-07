# Vector, Full-Text & Hybrid (RRF) Search — Architecture & Implementation Plan

**Status:** Approved design (post dual adversarial review: Opus 5.5 + Neon).  
**Anchor:** `main` (`ccb6fc40e`, Raptor 3, `viborm/permissions`, migrations v1).  
**Replaces / relates to:**
- Supersedes [vector-similarity-plan.md](vector-similarity-plan.md) (whose Phases 0–3 — `capabilities.supportsVector`, `orderBy._distance` with `approximate`, `select._distance`, and `approximateOrder()` — are already shipped on `main`).
- Absorbs [GitHub Issue #204](https://github.com/beynar/viborm/issues/204) (PG full-text `search` / `_relevance`, BM25 engines, extension-aware `.rawIndex()`, extension preflight/install, and `.generated()` columns).
- Distinct from the unimplemented derived-table/faceting proposal in [search-feature-design.md](search-feature-design.md): this plan delivers **first-class, `findMany`-composable vector, full-text, and hybrid RRF search**, directly governed by `viborm/permissions` (`upTree` inheritance, field read-gates, `$access`), with parent deduplication (`distinct`), in a single database round trip.

---

## 1. Baseline on `main` (`ccb6fc40e`)

The implementation builds directly on what is already live — do not duplicate or re-invent these seams:

- **Vector scalar & distance ordering/projection:** `s.vector().dimension(N)` (`src/schema/scalars/vector/scalar.ts`), `vectorDistanceOrderSchema` with `approximate` (`src/validation/model/core/orderby.ts:37-50`), `select._distance` (`src/validation/model/core/select.ts:243-254`, `src/client/result-types.ts:1094-1130`), `approximateOrder()` (`src/query-engine/raptor3/shared/query.ts:1255-1278`), `PG_VECTOR` servable/exact order keys (`src/adapters/databases/postgres/postgres-adapter.ts:562-577`), SurrealDB HNSW (`src/drivers/surrealdb/read-backend.ts`).
- **Omission layers:** `src/validation/model/core/projection.ts:1-25` defines Layer 1 (hard model `.omit()`, excluded from `ProjectableScalarKeys`), Layer 2 (soft default omit via `defaultOmit()`), and Layer 3 (per-query `omit`).
- **Permissions & CTE hoisting:** `RowDomain`, `Projection`, `guarded()`, `$access` (`src/query-engine/raptor3/shared/row-scope.ts`, `src/extensions/projection.ts`), `SharedBodies` & `relationsPerStatement` (`src/query-engine/raptor3/shared/sql-queries.ts:574-753`), `#distinctOrder` (`sql-queries.ts:3044-3080`), `wrapBase` (`sql-queries.ts:3315-3335`).
- **Migrations & extension preflight:** `pgvector`/`postgis` preflight via `pg_extension` + `pg_depend` + `pg_type_is_visible` (`src/migrations/drivers/postgres/runtime.ts:303-426`), `vector`/`halfvec`/`sparsevec` catalog recognition (`src/migrations/drivers/postgres/introspect.ts:92`), `PG.STRING.TSVECTOR` (`src/schema/scalars/native-types.ts:171`), `.rawIndex()` with `COMMENT ON INDEX` marker (`src/migrations/raw-index.ts`), `refresh: "auto"` view/trigger lifecycle (`src/migrations/view.ts`).

---

## 2. Locked Design Decisions

### D1. Explicit omission modes (`"always" | "default"`) on `model.omit()` and `ScalarChain.omit()`
Naming a soft default omit `.omit()` while `model.omit({ passwordHash: true })` is a hard Layer 1 security exclusion would create a dangerous ambiguity on the same verb (`passwordHash: s.string().omit()` silently leakable via `select`).

**Resolution:** Replace the ambiguous boolean mental model with an explicit two-mode vocabulary shared by both `model.omit()` and `ScalarChain.omit()`:

```ts
export type OmitMode = "always" | "default";

// Scalar-level (explicit argument REQUIRED — bare `.omit()` is a type error):
const fileChunk = s.model({
  id: s.string().id(),
  embedding: s.vector(PG.VECTOR.HALFVEC).dimension(1536).omit("default"), // Layer 2: omitted by default, selectable via select / omit: { embedding: false }
  passwordHash: s.string().omit("always"),                                // Layer 1: hard exclusion, never leaves the DB
});

// Model-level (100% backwards-compatible: `true` remains an alias for `"always"`):
const user = s.model({ ... }).omit({
  passwordHash: "always", // or `true` (legacy alias for `"always"`)
  avatarBlob: "default",  // Layer 2 soft default
});
```

- **Layer 1 (`"always"` / legacy `true`):** hard schema truth — excluded from `ProjectableScalarKeys<M>`, `select`, `omit`, `aggregate`, and search indexes (`projection.ts:8-13`).
- **Layer 2 (`"default"`):** soft schema default — remains in `ProjectableScalarKeys<M>` (so `select: { embedding: true }`, `select: { embedding: { _distance: ... } }`, and `omit: { embedding: false }` remain valid), excluded from default projections (`findMany()` without `select`) and `InferDatabase<S>[M]["Row"]`. Seeds the existing Layer 2 default-omit mechanism beneath client `defaultOmit()` and per-query `omit` without changing what `select` or `omit` schemas accept.
- **View & hook traps covered:** `s.view` without explicit `select` and `viborm/on` hook rows must document/preserve explicit projection behavior so `"default"` omission does not silently drop columns expected by a view definition.

### D2. Query Surface — `where.<col>.search`, `orderBy._distance`, `orderBy._relevance`, and `orderBy._rank` (RRF)

No redundant `near` keyword and no separate top-level `rank` clause that duplicates `field`/`fields`/`_distance`. Hybrid RRF lives in **`orderBy._rank`**, composing existing `orderBy` terms directly:

```ts
const hits = await db.fileChunk.findMany({
  where: {
    file: { isDeleted: false }, // + viborm/permissions (upTree) injected automatically
  },
  orderBy: {
    _rank: {
      k: 60,
      candidates: 100, // default scales with (skip + take) and higher factor when `distinct` is present
      by: [
        { embedding: { _distance: { to: queryVector, metric: "cosine", approximate: true } } },
        { _relevance: { fields: ["snippet"], search: userQuery, mode: "plain" } },
      ],
      weights: [1, 1],
    },
  },
  distinct: ["fileId"],
  select: {
    id: true,
    fileId: true,
    snippet: true,
    _score: true,      // fused RRF score (number)
    _distance: true,   // reuses the single vector arm's distance (no duplicate 1536-float payload!)
    $access: { file: ["read", "write"] },
    file: { select: { id: true, name: true } },
  },
  take: 20,
});
```

**Surface rules & boundaries:**
1. **`where.<col>.search` (no `mode` collision with `StringFilter.mode`):**
   `StringFilterBase` (`src/validation/scalars/string.ts:39-46`) already owns `mode: "default" | "insensitive"`. Therefore `search` takes a string or nested object:
   ```ts
   where: {
     snippet: {
       search: "budget q4" | { query: "budget q4", mode?: "plain" | "websearch" | "phrase", language?: string }
     }
   }
   ```
   Excluded from compact ID scalars (`.uuid()`, `.ulid()`, `.ksuid()`).
2. **`orderBy.<vecCol>._distance`:**
   Extends existing `_distance` with `metric: "ip"` (pgvector `<#>`, negative inner product so `ASC` remains nearest-first; exact form `+ 0` like `l2`; sign semantics explicitly documented) and storage `halfvec` (`PG.VECTOR.HALFVEC`, cast `::halfvec`, float16 finite bound `|v| <= 65504`). Storage `halfvec` only — no expression-index `(embedding::halfvec)` coupling.
3. **`orderBy._relevance`:**
   `{ _relevance: { fields: (StringScalarKeys<M>)[], search: string, mode?: "plain" | "websearch" | "phrase", language?: string, sort?: "desc" | "asc" } }`.
   - No physical DB `index` name leaked into the portable query API (auto-resolved from declared `.index(..., { type: "fulltext" })` metadata; optional disambiguation only if multiple full-text indexes exist on the same column).
   - Cross-engine invariants: `_relevance` is always **higher-is-better** (`DESC` by default; engines with negative BM25 like Lakebase `<@>` negate/flip in L7), and non-matching rows score `0` or `NULL`.
4. **Scoped projections (`_score`, `_relevance`, `_distance`):**
   - `_score` and `_relevance` are reserved in F010 (`src/schema/model/helper.ts`) and scoped **strictly** to `findMany` and `findFirst` (never `create`, `update`, `findUnique`, `count`, `aggregate`, `groupBy`, or nested `include`).
   - Cross-clause admission: `select._score: true` requires `orderBy._rank`; `select._relevance: true` requires `orderBy._relevance` (or a single `_relevance` arm in `_rank`); `select._distance: true` (shorthand) requires a single `_distance` term in `orderBy` / `orderBy._rank` (for RRF rows that entered only via the full-text arm, outer `SELECT` computes `COALESCE(__rk_0._d, <exact distance>)`). Explicit `select: { embedding: { _distance: { to, metric } } }` stays supported and can coexist with `_score`.
   - Refusals on `orderBy._rank`: `cursor`, negative `take`, keyless models/views (`KeylessView`), empty `by`, non-positive `k`/`candidates`/`weights`, mismatched `weights.length !== by.length`, nested `include`, and mixing `_rank` with other top-level `orderBy` keys in v1.
   - Type-system guard: keep `Args extends { orderBy: { _rank: object } }` shallow and benchmark against the 50-model type fixture (no TS2589 regression).

### D3. Public Generated Columns (`.generated()`) in Phase 2
Expression GIN indexes accelerate `@@` matching only; they do **not** store `tsvector` lexemes/positions, forcing PostgreSQL to re-detoast and re-parse `to_tsvector(...)` for every matching row during `ts_rank_cd` and making weighted multi-column expressions (`setweight(title, 'A') || setweight(body, 'B')`) brittle. Today, `postgres/introspect.ts:861-876` and `sqlite/introspect.ts:597` refuse any table containing a generated column.

**Resolution:** Ship declarative generated columns on `ScalarChain` in **Phase 2** (closing Issue #204 Gap 4 alongside `tsvectorFulltext()`):

```ts
const fileChunk = s.model({
  id: s.string().id(),
  title: s.string(),
  snippet: s.string(),
  searchVec: s
    .string(PG.STRING.TSVECTOR)
    .generated(
      "setweight(to_tsvector('french', coalesce({title}, '')), 'A') || setweight(to_tsvector('french', coalesce({snippet}, '')), 'B')",
      { stored: true }
    )
    .omit("default"),
}).index(["searchVec"], { type: "gin" });
```

- **Grammar:** Uses `.rawIndex()`'s `{field}` template grammar so column renames follow automatically; accepts `string | { pg?: string; mysql?: string; sqlite?: string }`.
- **Type & validation:** Read-only scalar — excluded from `create`, `update`, and `upsert` inputs at both type and runtime parse boundaries; never counts as `hasDefault` for nested-write mechanics.
- **Storage & safety:** `stored: true` is default on PG (PG < 18 only supports `STORED`, and PG 18 `VIRTUAL` columns cannot be indexed). Adding a `STORED` generated column on an existing table takes an `ACCESS EXCLUSIVE` lock / table rewrite — migrations **must** classify it as a table rewrite (explicit rewrite warning; incompatible with zero-downtime stepwise Neki transitions without an explicit online strategy). Expression changes use `ALTER COLUMN ... SET EXPRESSION AS (...)` on PG 17+ (rewrite-flagged) and `DROP COLUMN` + `ADD COLUMN` on PG < 17 (zero user-data loss since derived).
- **Introspection recognition:** `COMMENT ON COLUMN` marker carrying the normalized template hash (consistent with `RAW_INDEX_MARKER_PREFIX`), plus `pg_get_expr(ad.adbin, ad.adrelid)` / `a.attgenerated <> ''`. Hand-made unmanaged generated columns remain refused cleanly.
- **Note on accent folding:** `unaccent` is not `IMMUTABLE` in PostgreSQL; out of scope for built-in expressions (documented).

### D4. Field Read-Gates (`viborm/permissions`) — Folded Gate + `AND <gateHolds>` (Max Performance)
Wrapping a searched/ranked column in `projection.guarded()`'s `CASE WHEN <gate> THEN col END` destroys HNSW, GIN, and TIN indexes and is syntactically invalid in MySQL `MATCH(...)` and SQLite FTS5. Omitting the gate would create a ranking-oracle data leak.

**Resolution (performance-first, zero oracle leak):**
- **Ungated columns (common case):** zero overhead — bare column expression, pure index scan.
- **Static / folded gates (e.g. role check):**
  - Gate folds to `always-true` → zero predicate, pure index scan.
  - Gate folds to `always-false` → arm short-circuits (`WHERE FALSE`, zero index scan, instant empty set).
- **Per-row gates (e.g. `ownerId = $userId`):** inject `AND <gateHolds>` directly into that arm's `WHERE` clause while keeping the column expression bare (`embedding <=> $vec`, `snippet ==> $q`). Preserves full index eligibility, shares any overlapping relation walks with `rule.read` via `SharedBodies`, and guarantees gated-out rows can never match or influence ranks/scores.
- **Mandatory security test:** prove a gated field's text/vector produces zero rank/score signal for unauthorized callers (both per-row and static gates).

### D5. Pluggable, Tree-Shakeable `PostgresFulltextEngine` — Priority PlanetScale TIN
No monolithic `switch (engine)` inside `postgres-adapter.ts` (Rule 6 bundle weight). The configured engine object is the **single authority** for both query lowering (L7) and `.index(..., { type: "fulltext" })` DDL/introspection (L12), matching how `postgres/introspect.ts:103-108` already reads the bound execution driver's adapter:

```ts
export interface PostgresFulltextEngine {
  readonly id: string;
  readonly requiredExtensions: readonly { name: string; minVersion?: string }[];
  readonly requiresBaseTableCtid?: boolean;
  match(ctx: FulltextMatchContext): Sql;
  score(ctx: FulltextScoreContext): { expr: Sql; direction: "asc" | "desc" };
  migration: PostgresFulltextMigrationAdapter;
}
```

Driver configuration (tree-shakeable entrypoints — 0 bytes when unused):
- **`tinFulltext()` (Priority #1 — PlanetScale Postgres TIN + open-source `planetscale/lead` for local/CI):**
  - Extension: `tin` (`USING tin ("<col>")`, `==>`, `tin.score("t0"."ctid") DESC, <pk> ASC`).
  - Strict TINQL escaping for `mode: "plain"`, safe phrasing for `"phrase"`, safe translation for `"websearch"`.
  - Refuses `s.view` (no physical `ctid`).
  - **Pre-implementation empirical gate on `planetscale/lead`:** verify via `EXPLAIN` (1) exact operator spelling (`==>`), (2) whether multi-column `colA ==> $q OR colB ==> $q` plans a `BitmapOr` that breaks `tin.score(t0.ctid)` (if so, multi-column TIN requires a single combined `.generated()` column), and (3) behavior of `tin.score(t0.ctid)` when a selective permission `WHERE` causes a B-tree scan instead of a TIN index scan.
- **`tsvectorFulltext()` (Default PG — zero extensions):**
  - Works seamlessly with both `.generated()` `STORED` `tsvector` columns (fast `ts_rank_cd`, weighted multi-column) and expression GIN indexes.
- **`lakebaseFulltext()` (Neon `lakebase_text`, Issue #204):**
  - `USING lakebase_bm25 ((to_tsvector('<cfg>', "<col>")))`, `<@> to_bm25query(..., '<ns>."<idx>"'::regclass)` (negated/flipped so `_relevance` is higher-is-better, paired with `@@` / `< 0` match guard so non-matches don't flood results).
- **Phase 4 presets:** `pgTextSearchFulltext()` (Timescale `pg_textsearch`) and `paradeDbFulltext()` (ParadeDB `pg_search`), plus any user-supplied custom `PostgresFulltextEngine`.

### D6. Extensions & `.rawIndex()` in Migrations
- **Phase 0 — Extended preflight (default, fail-closed):** Extend the existing preflight in `src/migrations/drivers/postgres/runtime.ts:303-426` (`pg_extension` + `pg_depend` + `pg_type_is_visible`) to also check `pg_extension.extversion` (e.g. `vector >= 0.8.0` for `iterative_scan`) and `pg_am` (for `USING <am>` in `.rawIndex()`). Missing extension or access method refuses **before any DDL effect**, naming the model/index and required extension.
- **Phase 0 — Conditional `.rawIndex({ requires })`:** For non-query-coupled raw indexes only (`pg: [{ requires: "tin", text: "..." }, { text: "..." }]`). `push` selects the first satisfied alternative and hashes the chosen alternative into `COMMENT ON INDEX`. Offline `generate()` requires an explicit extension profile or refuses conditional alternatives (deterministic snapshots). Query-coupled full-text indexes use the single authority on the driver (`fulltext: ...`), never DB-sniffed alternatives.
- **Phase 4 — Opt-in `installExtensions`:** Emits `CREATE EXTENSION IF NOT EXISTS "<ext>" SCHEMA "<targetSchema>";` (explicit target schema aligned with app `search_path`, never dropping extensions, respecting Neki `NK316` commit boundaries and refusing missing privileges / `shared_preload_libraries` before effects).

---

## 3. Hard SQL & Raptor 3 Invariants (Hybrid RRF + Permissions)

Every item below is a non-negotiable invariant caught during adversarial review:

1. **Single top-level `WITH [RECURSIVE]` integrated with `#sharingBodies`:**
   RRF CTEs must be appended to `#sharingBodies`'s unified CTE list (`sql-queries.ts:611-753`) — **never** emit a nested `WITH` that produces `WITH RECURSIVE ... WITH ...`. Let `#sharingBodies` own hoisting decisions and verify `relations(query) <= 256` (Neki/PlanetScale budget) on Pyxel's 2-arm + `$access` + `include` query.
2. **Materialized inner arms + explicit `ROW_NUMBER() OVER (ORDER BY ...)`:**
   - Each arm lowers via the existing root-candidate path (`candidatesFor`, `sql-queries.ts:335`) with full `this.#within(model, given, "root")` domain (covering `rule.read`, `as` mode, `mandatory`, `tenant`, and folded field read-gates).
   - Inner raw CTE `__rk_N_raw` uses `AS MATERIALIZED` on PG (via a new `adapter.cte.materialized` primitive — MySQL 8 omits `MATERIALIZED` and uses a derived-table fence if needed) so PG 12+ does not inline `ROW_NUMBER()` into the HNSW or TIN base-table scan.
   - `__rk_N_raw` projects the model's full primary key `this.#ks(model)` (`k0, k1, ...`) **and** the raw distance/score (`_d` / `_s`). Vector arms use bare `ORDER BY embedding <=> $vec ASC LIMIT $candidates` (`order = "servable"`, no trailing PK in the inner `ORDER BY` that could add an Incremental Sort or break HNSW).
   - `__rk_N` computes `ROW_NUMBER() OVER (ORDER BY _d ASC, k0 ASC, ...)` via a new `adapter.window.rowNumber(...)` primitive (Rule 1 — never `ROW_NUMBER() OVER ()` without `ORDER BY`, which is undefined under `relaxed_order` and MySQL derived-table merge).
3. **Zero-vector `NaN` guard:**
   In `"servable"` cosine mode (`postgres-adapter.ts:575`), zero vectors produce `'NaN'::float8` while passing `IS NOT NULL`. Filter `WHERE _d = _d` (or `NOT isnan(_d)`) in `__rk_0` so zero vectors never receive a spurious RRF score.
4. **Float8 RRF arithmetic (no integer division):**
   Cast `weight` and `k` as `float8` / `double precision` via the adapter so `SUM(weight / (k + _rn))` never truncates to `0` on PostgreSQL or SQLite.
5. **Compound PKs & single-join `distinct` deduplication:**
   Key all CTEs on `this.#ks(model)`. Reuse Raptor 3's existing `#distinctOrder` (`sql-queries.ts:3044-3080`) for `distinct` (PG `DISTINCT ON`, MySQL/SQLite `ROW_NUMBER() OVER (PARTITION BY ...)`), avoiding double joins to `t0`.
6. **Starvation prevention (`ef_search` + `iterative_scan` + `candidates` scaling):**
   - No per-query `iterativeScan` knob: when an `approximate: true` vector search runs under a non-empty filter or `RowDomain`, the engine automatically engages `hnsw.ef_search = max(default, candidates)` and `hnsw.iterative_scan` (`relaxed_order` inside RRF arms since `__rk_0` re-ranks by `_d`; `strict_order` at root). Driver tuning lives under `pgvector: { efSearch?, maxScanTuples?, iterativeScan? }`.
   - Default `candidates` scales with `skip + take` (e.g. `Math.max(60, ((skip ?? 0) + (take ?? 20)) * (distinct ? 10 : 4))`). If explicit `candidates < (skip ?? 0) + (take ?? 0)`, validate/warn or enforce `candidates >= skip + take`.
   - **Read preamble/epilogue seam (Phase 3):** Do not break Raptor 3's single-`Sql` `PreparedRead` contract ad-hoc. Add an explicit, minimal execution preamble/epilogue seam so:
     - Inside a caller `$transaction`, `current_setting('hnsw.iterative_scan', true)` and `current_setting('hnsw.ef_search', true)` are saved and restored (zero leakage to subsequent queries in the user's transaction).
     - On `NeonHTTPDriver` (`supportsTransactions === false`), statements execute via `executeBatch([set_config, select])`.
     - Outside a transaction on `pg`/`postgres`, execute in a pipelined/transactional scope without leaking session GUCs to PgBouncer.
7. **`$access` & `include` stay on the outer final `take` rows:**
   Evaluated via `wrapBase` only on the winning `take` rows after RRF fusion and `distinct` deduplication — never on discarded candidates.
8. **Bundle weight discipline (Rule 6):**
   Keep `SqlQueries` additions minimal (compose existing `candidatesFor` + `#distinctOrder`); keep every PG full-text dialect inside its own tree-shakeable `PostgresFulltextEngine` module; enforce `pnpm size` and `node scripts/extension-bytes.mjs` at every phase.

---

## 4. Phased Implementation Roadmap & Acceptance Gates

| Phase | Scope | Layers | Mandatory Acceptance Gates |
|---|---|---|---|
| **Phase 0 — Extension Preflight & Conditional Raw Indexes** | Extend `runtime.ts` preflight (`pg_extension` + `extversion` + `pg_am` + `pg_type_is_visible`, refuse before any effect); add `.rawIndex({ pg: [{ requires, text }, ...] })` for non-query-coupled raw indexes (offline `generate()` deterministic refusal/profile). | L4, L12 | Missing extension / version / AM refused pre-DDL naming model + index + extension; `push` idempotent on DB with and without extension; removing extension plans fallback swap. |
| **Phase 1 — Unified `omit` Modes & Vector Completion** | Explicit `OmitMode` (`"always" \| "default"`) on `ScalarChain.omit()` & `model.omit()` (`true` alias kept); `PG.VECTOR.HALFVEC` in `native-types.ts`, `::halfvec` cast + float16 finite check; `metric: "ip"` (`<#>`, exact form `+ 0`, sign documented) across adapter interface; typed `.index(["embedding"], { type: "vector", method, metric, m, efConstruction })` with full `introspect.ts` + `catalog-digest.ts` round-trip; folded read-gate (`AND <gateHolds>`) on `_distance`. | L1, L2, L6, L7, L8, L9, L12 | `omit("default")` excluded from default projection + `InferDatabase`, restored by `select` / `omit: { f: false }`, `_distance` still works; `omit("always")` matches Layer 1 hard refusal; `halfvec` + `ip` + HNSW index round-trip on PG 18; gated `_distance` non-oracle test passes. |
| **Phase 2 — Generated Columns, Full-Text Query Surface & `PostgresFulltextEngine`** | `.generated(expr, { stored })` on `ScalarChain` (read-only create/update, `{field}` rename tracking, `COMMENT ON COLUMN` marker, PG/MySQL/SQLite DDL + introspection, `STORED` add flagged as rewrite); `where.<col>.search` (`string \| { query, mode, language }`, excluded from CompactId); `orderBy._relevance` + `select._relevance: true`; tree-shakeable **`tinFulltext()`** (priority #1), **`tsvectorFulltext()`**, and **`lakebaseFulltext()`**; typed `.index(..., { type: "fulltext", language })` on PG & MySQL `FULLTEXT`; folded read-gate on `search`/`_relevance`. | L1, L2, L3, L6, L7, L8, L9, L12 | **Empirical `planetscale/lead` CI suite** (single-col + `EXPLAIN` check on multi-col `OR` & selective `WHERE` + TINQL escaping); `tsvector` + `.generated({ stored: true })` uses GIN (`EXPLAIN` index scan); Lakebase `<@>` flipped to higher-is-better; MySQL `FULLTEXT` committed-read tests; gated-field non-oracle tests. |
| **Phase 3 — Hybrid RRF (`orderBy._rank`) + `viborm/permissions` + `distinct` + `iterativeScan`** | `orderBy._rank` + `select: { _score: true, _distance?: true }`; single-`WITH` integration with `#sharingBodies`; `adapter.cte.materialized` + `adapter.window.rowNumber`; float8 RRF; zero-vector `NaN` guard; compound PKs; `distinct` via `#distinctOrder`; `skip` + `candidates` scaling; Read preamble/epilogue seam for automatic `ef_search` + `iterative_scan` (with `$transaction` save/restore and `NeonHTTPDriver` `executeBatch`). | L1, L3, L6, L7, L8, L9 | **Selective permissions test:** user sees ~1% of chunks, `take: 25` → 25 authorized rows returned (catches HNSW starvation); **Order stability test:** exact rank order under `relaxed_order` and MySQL; **Fractional `_score` test** (catches integer division); **Zero-vector `NaN` test**; **Gated-field non-oracle test**; **Relation budget test:** Pyxel `upTree` + 2 arms + `$access` + `include` stays `≤ 256` relations; **Tx isolation test:** `iterative_scan` does not leak across `$transaction` queries. |
| **Phase 4 — SQLite FTS5, SurrealDB, Extra BM25 Engines & `installExtensions`** | SQLite FTS5 (reusing `view.ts` marker/trigger/rebuild lifecycle, integer surrogate key per `search-feature-design.md §3.1`, filtering 5 shadow tables in `sqlite/introspect.ts`, refusing `WITHOUT ROWID`); SurrealDB `ReadBackend` (BM25 + HNSW); `pgTextSearchFulltext()` (Timescale) & `paradeDbFulltext()` (ParadeDB); opt-in `installExtensions` (explicit target schema / `search_path` + Neki `NK316` safety); full integration matrix + `pnpm size` + `extension-bytes.mjs` + 50-model type-perf gate. | L7, L8, L12, tests | SQLite FTS5 create/update/delete/rebuild/resync round-trip without dropping shadow tables; SurrealDB hybrid parity; `pg-representative` and `D1 Worker` stay within `size-limit` budgets. |
