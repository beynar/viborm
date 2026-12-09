# VibORM Oracle & Production-Hardening Plan (Rev 2 — Post Opus 5.5 Adversarial Review)

- **Date:** 2026-12-08
- **Baseline:** VibORM `1.19.0` (post upstream audit `F-01`–`F-37`, PR #236)
- **Harness:** `@tanstack/oracles@0.0.1` (`oracleProperty`, `oracle-gaps`) + `fast-check@4.11.0` + Vitest (`vitest.oracles.config.ts`)
- **Review Record:** Adversarial architectural review by Claude Opus 5.5 (integrated below).
- **Goal:** Build a mutation-verified, zero-runtime-overhead oracle suite that complements (never duplicates) VibORM's existing Raptor 3 G4 / Permissions / Contract test estates, delivered as small, single-concern, independently mergeable PRs.

---

## 0. Pilot Baseline & Review Corrections (Live on VibORM `1.19.0`)

A 3-oracle pilot was verified on branch `oracles/pilot` with `vitest.oracles.config.ts` (`include: ["tests/oracles/**/*.oracle.test.ts"]`) and zero changes to `src/`:

| Pilot File | Registered Oracle ID | Actual Pilot Scope | Measured Result | Key Gaps Identified in Review |
|---|---|---|---|---|
| `tests/oracles/query-differential.oracle.test.ts` | `viborm.query.differential-pg-sqlite` | `runs: 200` on fixed 5-author / 7-post dataset, depth-1 boolean filters, PGlite + SQLite3 vs JS model | `11/11 passed` in `2.28s` | Needs unique-coverage boundary vs Raptor 3 G4; depth ≥ 2 booleans; generated rows with ties/NULLs/literal `%`/`_`/`\`; cross-tenant `author.is`; composed `softDelete`+`permissions`; codec types; `states`/`constructed`; documented `law.authority` (flag 2-valued `NOT { is }` to maintainer instead of adopting prod output silently). |
| `tests/oracles/migrations-stateful.oracle.test.ts` | `viborm.migrations.stateful-convergence` | `runs: 35` (max 5 steps) on empty tables, PGlite + SQLite3, asserting `push` + `diff === 0` | `8/8 passed` in `17.6s` | Creates 1 new PGlite Wasm instance per history (RSS hazard!); tables are empty (cannot distinguish `rename` vs `drop+add`); `model` is a no-op; `diff === 0` uses the same differ (needs independent fresh-DB `push` fingerprint); silent no-ops uncounted; destructive consent/rename refusal untested. |
| `tests/oracles/cache-tx-consistency.oracle.test.ts` | `viborm.cache.tx-consistency` | `runs: 80` on 1 model (`int`/`string`), SQLite3 + `MemoryCache`, `flushCache()` after every step | `8/8 passed` in `204ms` | No hit/miss or DB query count observation; `flushCache()` hides race windows; single model; no tx reads (`run.mode !== "direct"`), no `autoInvalidate: false` / tags / versions / `$invalidate` / `swr` / shared cache / codec decoding equivalence. |
| `oracle-gaps` pilot | `--source src/cache/extension.ts --sample 12 --seed 20261208` | Baseline + 12-mutant run via `--config vitest.oracles.config.ts --pool forks` | `37s` total (`27/27` baseline, `0` nondeterministic; `12` mutants in `1.0s`, `2` killed, `10` gaps) | Immediately exposed `L242` (`run.mode !== "direct"`), `L244` (`id === undefined`), `L267` (`$invalidate`), `L226` (`commitCertainty`), `L182` (driver error path). |

### Critical Repo Integration Facts (Mandatory for Every PR)
1. **Manifest & PR-gate inclusion:** `scripts/credential-free-test-manifest.mjs` sweeps `tests/**/*.test.ts` outside `.core`. By default, `tests/oracles/*.oracle.test.ts` land in `EXTENDED_LOCAL_TESTS` (`test:all --ci-local --shard=N/8`). Therefore:
   - Either explicitly exclude `tests/oracles/**` via `extendedLocalExclusions` and give them a dedicated project/lane, **or** keep them in the lane with deterministic fixed-seed execution in PRs (never unseeded random runs in PR gates, and never double-run in a second CI job).
2. **PGlite Wasm RSS safety:** `OWN_INSTANCE` in `scripts/credential-free-test-manifest.mjs` currently matches only zero-arg `new XPGliteDriver()`, so `new PGliteDriver({ dataDir: "memory://" })` was misclassified into `EXTENDED_LOCAL_IMPORTED_PGLITE_SHARDS` (17 files packed into one 1536 MiB worker).
   - **Rule:** Maximum **1 PGlite instance per test file** (reset via schema-per-history / `DROP SCHEMA ... CASCADE`, or `usePGliteSchemaFamily` where applicable), and verify the exact manifest stage via `node scripts/credential-free-test-manifest.mjs` + `run-credential-free-tests.mjs --only <file>` (never raw `vitest` alone).
3. **Repo censuses & hygiene:** Every PR must pass `pnpm dlx ultracite check` (0 errors on touched files), `pnpm test:types`, `node scripts/closure-final-inventory.mjs`, `gate-inventory-census`, `credential-free-ci.test.mjs`, `test:coverage:policy`, and `node scripts/extension-bytes.mjs` (**0 byte delta** on `pg-representative`).
4. **Lockfile discipline:** Exact-pin `@tanstack/oracles` (`0.0.1`) and `fast-check` (`4.11.0`); revert any unrelated lockfile drift (e.g., `@noble/hashes`).
5. **No percentage kill-rate exits (ORC rule):** Never use "≥90% kill rate". Every surviving mutant from `oracle-gaps --source <owned-file>` is classified as **(a) reach gap**, **(b) observation/check gap**, **(c) real defect** (fixed oracle-first with a failing `fixed` history before the fix), **(d) dead/equivalent code** (simplified/removed), or **(e) explicitly documented in `limits`**.
6. **Authority & non-redundancy (ORC-001/002):**
   - Every `law.authority` must cite an actual doc + section or a dated maintainer decision. Production output is **never** authority: any undocumented behavior surfaced by an oracle must be flagged to the maintainer rather than silently encoded as law.
   - Before adding any query/permission oracle, explicitly document its **unique coverage** relative to Raptor 3 G4 (`tests/raptor3/g4/generation/`), `permissions-app-oracle-checks.ts`, RQ06 graph oracle, and `tests/contracts/engine/*`. Where coverage overlaps, extend the existing estate instead of creating a parallel guard.

---

## 1. Near-Term Execution Plan (4 Sequential, Mergeable PRs)

Each PR is independently green, reviewable, and mergeable. **Never bundle multiple pillars in one PR.**

### PR 0 — Foundation, Hygiene & Manifest Alignment
**Scope:** Bring the pilot branch into full VibORM repo compliance with zero production (`src/`) changes and zero CI workflow changes.
- Fix all 9 Biome/Ultracite issues in `tests/oracles/**` (`useDefaultSwitchClause`, `useNumericSeparators`, `organizeImports`, formatting).
- Revert unrelated `@noble/hashes` drift in `pnpm-lock.yaml`; exact-pin `@tanstack/oracles: "0.0.1"` and `fast-check: "4.11.0"`.
- Make the lane & PGlite classification explicit and verified:
  - Refactor `migrations-stateful.oracle.test.ts` to reuse **one PGlite instance per file** (unique schema per history + `DROP SCHEMA ... CASCADE`).
  - Refactor `query-differential.oracle.test.ts` to share a single PGlite instance (or `usePGliteSchemaFamily`).
  - Ensure `credential-free-test-manifest.mjs` places oracle files in the intended stage (and keep unseeded random runs out of PR gates).
- Align oracle IDs and verify every `owns` path actually exists in `src/`.
- Add `package.json` scripts (`test:oracles`, `test:oracles:gaps`) without modifying `.github/workflows/ci.yml` (`RELEASE_CI_JOBS` stays untouched).
- **Exit gate:** `ultracite check`, `pnpm test:types`, `closure-final-inventory.mjs`, `credential-free-ci.test.mjs`, `gate-inventory-census`, `test:coverage:policy`, `run-credential-free-tests.mjs --only <each oracle>` (RSS under stage ceiling), `extension-bytes.mjs` (0 B delta).

### PR 1 — Pillar 3a: Cache & Transaction Oracle v2 (`viborm.cache.tx-consistency`)
**Why first:** Highest ROI per line — `src/cache/extension.ts` is only ~271 lines and can be driven to **zero unclassified `oracle-gaps` survivors** in a single focused PR.
- **Owned sources (`owns`):** `src/cache/extension.ts`, `src/cache/drivers/memory.ts` (verify exact paths).
- **Laws & coverage:**
  1. **Consistency & durability:** Interleaved cached reads, writes, committed txs, rolled-back txs (asserting expected rollback error, never `.catch(() => undefined)`), failed array `$transaction([...])`, and `settled` post-commit ordering.
  2. **Observation & efficiency law:** Record actual driver statement count (hit vs miss); two identical cached reads with no intervening invalidating write MUST issue exactly 1 DB query.
  3. **Cache API surface:** `autoInvalidate: false` + explicit keys, tags, version scopes, `$invalidate`, `swr`, cached reads *inside* transactions (`run.mode !== "direct"`), multi-model nested writes invalidating both parent & child, two clients sharing one `MemoryCache`.
  4. **Un-flushed concurrency / race variant:** Remove forced `flushCache()` in a scheduled variant using `scheduleFrom` to exercise late populate, SWR background refresh, and set-after-invalidate races.
  5. **Codec hit/miss decoding equivalence:** Verify cached hits decode identically to cold misses across `BigInt`, `Decimal`, `Date`, `Bytes`, `JSON`, and `GeoPoint`.
  6. **Explicit `limits`:** Document exact contract boundary for raw SQL (`$executeRaw`) and driver errors.
- **Proof gate:** Plausible wrong-answer calibrations per law + full `oracle-gaps --config vitest.oracles.config.ts --source src/cache/extension.ts` run with **0 unclassified survivors** and `0 nondeterministic`.

### PR 2 — Pillar 2a: Stateful Migration Oracle v2 (`viborm.migrations.stateful-convergence`)
**Scope:** Turn the empty-table migration pilot into a real data-preserving, independently verified stateful oracle.
- **Owned sources (`owns`):** `src/migrations/utils.ts`, `src/migrations/differ.ts`, `src/migrations/resolver.ts` (verify exact paths; expand to `src/migrations/drivers/{postgres,sqlite}/index.ts` as follow-up).
- **Laws & coverage:**
  1. **Seeded data preservation:** Seed representative rows before each evolution; track expected row values in an independent JS table model; assert surviving rows match after `push` (directly distinguishing `rename` from `drop+add`, and verifying SQLite table rebuilds copy rows intact).
  2. **Independent convergence check (ORC-011):** Never rely solely on `diff === 0` from the same differ that planned the migration — also `push` the final schema onto a fresh schema/DB and assert structural fingerprint / raw introspection equivalence!
  3. **Expanded evolution grammar (5–12 effective steps):** Measure and assert non-degenerate effective transitions (no silent no-op inflation); add `nullable ↔ required` (with/without existing NULLs), default changes, type narrowing/widening, `toggleUnique` on duplicate rows (expecting refusal!), destructive `consent`/rename rejection paths, multi-table FKs & composite keys.
  4. **Artifact lifecycle (separate test file or second oracle):** `generate` → `apply` on fresh DB equals `push` fingerprint; atomic control-table bootstrap (`F-23`); unmanaged `CHECK`/`EXCLUDE` refusal before generated-column `DROP COLUMN` (`F-04`). (Verify actual rollback API before promising rollback coverage.)
- **Proof gate:** Single PGlite instance per file under RSS ceiling; plausible calibrations; `oracle-gaps` run on owned migration files with every survivor closed or documented in `limits`.

### PR 3 — Pillar 1a: Query, Codec & Extension Differential Oracle v2 (`viborm.query.differential-pg-sqlite`)
**Mandatory Pre-Step:** Audit overlap against Raptor 3 G4 (`tests/raptor3/g4/generation/campaign.ts`), `permissions-app-oracle-checks.ts`, RQ06 graph oracle, and `tests/contracts/engine/*`. Document the **exact unique coverage** in the PR description (if an area belongs in G4, extend G4 instead).
- **Owned sources (`owns`):** List the actual modules judged (e.g., `src/permissions/compile.ts`, `src/soft-delete/index.ts`, `src/extensions/layers.ts`, targeted query-engine modules — never dump a 5,469-line file into `owns` without scoped expectations).
- **Laws & coverage:**
  1. **Generated datasets:** Generate rows dynamically (not fixed 5/7) including NULL categories, tied `orderBy` keys (`nulls: "first" | "last"`), and literal `%`, `_`, `\` inside titles/strings to test *positive* escaped LIKE matches.
  2. **Depth ≥ 2 boolean algebra:** Nested `NOT { OR: [null-leaf, false] }`, `AND`/`OR` trees over nullable columns and empty `IN`/`NOT IN`/`AND`/`OR`.
  3. **Permission side-channel & extension composition:** Cross-tenant edges (`t1` post pointing to `t2` author) tested via `author.is`, composed `softDelete` + `permissions` + `defaultOmit`, plus field-level `create`/`update` write gates, `$access` projection, and `upsert` on forbidden existing rows.
  4. **Codec & physical-type differential:** `Decimal`, `BigInt` (SQLite `safeIntegers`), `timetz` (UTC filter equivalence vs `findUnique` physical equality), boundary dates, `Bytes`, `JSON`, `GeoPoint`. Dialect-parameterize ASCII vs Unicode case-folding per maintainer policy.
  5. **Explicit `states`/`constructed` + verified `law.authority`:** Cite real doc sections or dated decisions; explicitly surface any undocumented semantic (such as 2-valued `EXISTS` for `NOT { author: { is: ... } }`) as a maintainer question rather than silently pinning prod output.

---

## 2. High-Value Follow-Up Oracles (PR 4+, One Oracle = One PR)

Ordered by production impact (Pyxel / Neki / Hyperdrive / D1 / DO):
1. **Nested Savepoints, Array Batches & Concurrency (`tx-savepoints`, `tx-concurrency`):** Arbitrary nested `$transaction` depth 1–4, `$transaction([...])` native/fallback batches (SQLite3, LibSQL, D1/DO), `scheduleFrom` conflict races, `on` hooks (after-commit/nested), `ordering` fractional-key extension.
2. **PgBouncer (`transaction` mode) Hostile Pooler Suite:** Live PG 17 + PgBouncer (`pool_mode = transaction`, `max_prepared_statements = 0`) reproducing Hyperdrive/Neki — named statements, transactions, migration session pinning, 256-relation stress.
3. **Pull Roundtrip (`migrations-pull-roundtrip`):** `push` → `introspect` → TS codegen → `tsc --noEmit` → `push` to fresh DB → `diff === 0` (using actual `src/migrations/introspect/` paths).
4. **Polymorphic / `through` / Recursive / `groupBy` Time-Step / Views & Neki Staged Migration Checkpoint Recovery.**
5. **Wave-2 Upstream Audit Fixes (1 bug class = 1 PR):** Invalid `CONCURRENTLY` index detection (`indisvalid = false`), uniform `\0`/surrogate/numeric/date boundary guards across drivers, `40001`/`40P01` structured classification.

---

## 3. Explicitly Deferred / Cut (Requires Maintainer Sign-Off)

Do **not** include these in autonomous `/goal` runs without explicit written approval from Arnaud:
- **Cut:** ProxySQL (no target user/runtime).
- **Deferred (maintainer-gated):**
  - Adding/changing jobs in `.github/workflows/ci.yml` (`RELEASE_CI_JOBS` lock) or adding nightly workflows.
  - Toxiproxy Docker fault-injection matrix (requires infra & CI budget sign-off).
  - Vendoring 10–15 OSS schemas (`THIRD_PARTY_NOTICES.md`, repo size, sparse-checkout exclusions).
  - 500-model `tsc` stress benchmark (would breach the 1536 MiB RSS ceiling — no new allowlisted departures without maintainer approval).
  - Hybrid RRF search oracle & centralized `configureOracles` registry until PR 0–3 stabilize.
  - SurrealDB / Snowflake / SQL Server oracle lanes (declare in `limits` until scheduled).
