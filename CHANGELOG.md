# Changelog

All notable changes to VibORM are recorded here. Releases follow Semantic
Versioning.

## Unreleased

## 1.22.0 — 2026-12-29

Minor release expanding VibORM Programs with composite answers, declarative branching (`when` / `match`), bulk row series (`rows` / `each`), singular `point` / `vector` and parameterized JSON path filter inputs (wire `v: 3`), multi-statement and guarded `runMany`, `_viborm_programs` migration isolation, and the zero-ORM-dependency `viborm/program/store` database program store (#286, #287).

### Added

- **VibORM Programs v2 expressiveness (`viborm/program` & `viborm/program/run`) (#286).**
  - **Composite answers:** Programs can return a plain record (`{ a, b }`) or tuple (`[a, b]`) of steps, bare operations, and branch results, compiled into a single transaction and decoded in order with exact `ProgramError.step` attribution.
  - **Declarative branching (`when` & `match`):** Compile conditional steps and branches over required booleans, optional/nullable inputs (with narrowed present placeholders), required enums, and `"order"` inputs, skipping inactive statements and scratch setup at runtime while preserving `checkPrograms()` drift detection across every branch arm.
  - **Bulk row series (`type: "rows"` & `each()`):** Compile variable-length `createMany` steps with per-row defaults, per-row generators, dynamic bind/byte chunking across PostgreSQL, SQLite, D1, and MySQL, and full `permissions()` / `softDelete()` integration (including single-statement PostgreSQL `COALESCE` / `LEFT JOIN` GEQO-safe guards and atomic multi-chunk rollback).
- **Singular `point` / `vector` inputs & parameterized JSON path filters (wire `v: 3`) (#287).**
  - Added singular `point` and `vector` program inputs (`input`, `server`, `rows.fields`), antimeridian `±180°` selection, `where.distance`, `select._distance`, `orderBy._distance` (exact, approximate, `_rank`, variable `sort`/`take`), SQLite NULL-preserving binary64 `%!.17g` `geoPoint` construction, strict vector dimension / `halfvec` / `float32` validation, and declaration-aware `.with()` snapshotting.
  - Added parameterized JSON path filter inputs: `string_contains`, `string_starts_with`, `string_ends_with` (including `mode: "insensitive"`), `lt`/`lte`/`gt`/`gte`, `array_contains`, `array_starts_with`, and `array_ends_with`.
- **Multi-statement & guarded `runMany` (#287).**
  - Enabled multi-statement and guarded plans inside `runMany`, structural `{ g }` guard refs, conditional PostgreSQL vector tuning restoration, lowering-site rollback safety, private per-dispatch guard attribution isolating `COMMIT`-phase failures, and preamble `guards` (`{ check }` declarative checks and `{ sql, isFailure }`).
- **Database program store (`viborm/program/store`) & `_viborm_programs` migration isolation (#287).**
  - Added zero-ORM-dependency leaf entry `viborm/program/store` (`stored`, `programCache`, `PROGRAM_STORE_TABLE`) with Web Crypto HKDF-SHA-256 + AES-256-GCM AAD envelope encryption, database-isolated LRU + generation-fenced singleflight cache, cross-revision invalidation, `verifyActive` freshness checks (with single automatic reload on stale guard or pre-dispatch input change), and `onMiss` lazy compilation.
  - Added client-bound `store(client, options?)` (with bound `store.define` and `store.send`) exported from `viborm/program`.
  - Reserved `_viborm_programs` across Migration V1 dialects (tables, views, PostgreSQL catalog digest, introspection skip, and drop + auto-rebootstrap on full `reset`).

### Changed

- **VibORM Programs (`viborm/program`) argument snapshotting (#286).** `define()` now deep-clones operation arguments when each operation is added, refusing arbitrary class instances (outside declared unbound extension arguments), symbol or non-enumerable keys, and circular references (including circular `Sql` fragments).
- **Program runner bundle budgets (#287).** Raised `viborm/program/run` gzip ceilings (`15 kB` -> `16 kB`, all-sends `16 kB` -> `18.5 kB`) and added `viborm/program/store` (`28.5 kB`) while keeping `viborm/pg` (`172.93 kB`) and `every public entry` (`484.07 kB`) unchanged.

## 1.21.0 — 2026-12-28

Minor release introducing ahead-of-time compiled VibORM Programs (`viborm/program` and `viborm/program/run`), the official `viborm/guards` extension (`guards` and `slowQueries`), PostgreSQL cursor streaming (`viborm/postgres/stream`), a bundled agent skill shipped in the npm package, and updated native-type and `namedStatements` guidance (#283, #284).

### Added

- **VibORM Programs (`viborm/program` & `viborm/program/run`) (#284).**
  Compile single queries and dependent multi-step transactions ahead of time
  into compact, self-contained JSON plans with `{ id, schemaHash, rulesHash, tables }`
  fingerprints, then execute them either through the defining client or
  standalone with zero schema, query engine, adapter, or VibORM driver in the
  bundle (`<= 15 kB` gzipped for `viborm/program/run`). Includes `define(db, { input?, server? }, ...)`
  with `program.with(server)` and `program.plan`, `checkPrograms()` for CI/deploy
  drift detection, `run()` and single-round-trip `runMany()`, five thin raw
  client transports (`d1Send`, `pgSend`, `neonHttpSend`, `sqliteSend`,
  `mysqlSend`), `ProgramError` / `isProgramError`, extension compilation
  (`permissions`, `softDelete`, `defaultOmit`, `rule`, `defaults`, static
  `call`), PostgreSQL HNSW vector-search tuning preservation, and shared pure-data
  row decoding and wire encoding with Raptor 3.
- **Official `viborm/guards` extension (`guards` & `slowQueries`) (#283).**
  Added tree-shakeable, worker-safe, public-only safety and timing extensions:
  `guards({ requireTake, maxTake, requireWhere })` enforces root and
  schema-aware nested read bounds (to-many, polymorphic variants, and recursive
  `maxOccurrences`) plus a four-valued `requireWhere` truth lattice matching
  Raptor 3 across boolean combinators, relations, recursive `self: true`,
  polymorphic `is`/`isNot`, `$through`, empty lists (`in`/`notIn`/`hasSome` and
  required-list `hasEvery`), DTO instances, and O(1) typed-array bypass;
  `slowQueries({ over, report, onError })` reports slow statements in
  fire-and-forget mode without holding or failing queries.
- **PostgreSQL cursor streaming (`viborm/postgres/stream`) (#283).**
  Added standalone `stream(op, opts)` and `streamBatches(op, opts)` using native
  PostgreSQL `DECLARE NO SCROLL CURSOR` / `FETCH FORWARD` / `CLOSE` over
  `TransactionOperationOwner` (zero bytes on `PendingOperation.prototype` when
  unimported), with `AbortSignal` support including immediate rejection while
  waiting on an exhausted connection pool, standalone or inside `$transaction`,
  verified live across `pg`, `postgres.js`, and `PGlite`.
- **Bundled agent skill (`skills/viborm/`) & CI checker (#283).**
  Shipped `skills/viborm/SKILL.md` and six reference guides inside the npm
  tarball (zero runtime bytes), verified automatically in `pnpm test:coverage:policy`
  by `scripts/skill-check.mjs` against `package.json` exports,
  `public-surface-golden.mjs`, relative links, and TypeScript compilation.

### Changed

- **Native types, `namedStatements` docs & PostgreSQL prepared benchmark (#283).**
  Clarified native types vs `.schema()` vs read-side objects, documented
  `namedStatements` across PgBouncer and Cloudflare Hyperdrive, added
  `benchmarks/pg-prepared-compare.mjs`, and removed obsolete
  `features-docs/prepared-statements.md`.
- **Release package budget (`scripts/release-package-contract.json`).**
  Raised `maximumCompressedBytes` (`3,300,000` -> `3,500,000`),
  `maximumUnpackedBytes` (`11,800,000` -> `12,500,000`), and
  `maximumFileCount` (`480` -> `530`) to accommodate the new `viborm/program`,
  `viborm/program/run`, `viborm/guards`, `viborm/postgres/stream`, and
  bundled skill files.

## 1.20.1 — 2026-12-23

Patch release fixing filesystem migration estate writes on Windows (#279).

### Fixed

- **Migration files can be written on Windows (#279).** The filesystem estate
  writer compared paths with `/` only, so on Windows it refused every write with
  "Estate path escapes the storage root" (`V11012`), and it then asked for a
  directory fsync, which Windows refuses with `EPERM`. It now compares with the
  platform's separator and skips that one fsync on Windows. Other platforms are
  unchanged.

## 1.20.0 — 2026-12-23

Minor release adding `.readOnly()` keyless models and external-view
introspection, read-only BigQuery and ClickHouse drivers with zero-SDK
HTTP/WebCrypto transports and schema introspection, and shared read-only
warehouse hardening and simplification (#270, #271, #272, #273, #274, #275,
#276, #277, #280).

### Added

- **Read-only keyless models & external view introspection (#270).** Added
  immutable `.readOnly()` on `s.model(...)` for scalar-only keyless models with
  typed read-only client delegates, cached reads, canonical and light JSON
  schema round-trips, runtime write and nested-mutation refusal, migration
  refusal, and schema introspection of keyless Snowflake tables and external
  views without altering PostgreSQL, MySQL, or SQLite defaults.
- **BigQuery read-only driver, adapter, and introspection (#271, #273, #275, #276).**
  Added `viborm/bigquery` and `viborm/migrations/bigquery` backed by pure
  `fetch` and WebCrypto RS256 JWT OAuth2 (Node, Bun, Cloudflare Workers, and
  Durable Objects; zero native SDK), with non-correlated windowed `LEFT JOIN`
  relation reads carrying native `STRUCT`/`RECORD` values, reversible output
  aliases within BigQuery's identifier limits, distinct civil `DATETIME` vs
  `TIMESTAMP` handling, exact half-even fixed-decimal `AVG` and widened `SUM`,
  explicit pre-dispatch refusals for unsupported `JSON`/`ARRAY`/`FLOAT64`
  grouping/distinct operands, bounded OAuth token refresh recovery, and
  workerd-safe redirect refusal.
- **ClickHouse read-only driver, adapter, and introspection (#272, #274, #275, #276).**
  Added `viborm/clickhouse` and `viborm/migrations/clickhouse` over the
  ClickHouse HTTP interface (Node, Bun, Cloudflare Workers, and Durable
  Objects; zero native SDK) with Docker-backed CI coverage, flat read support
  and explicit pre-HTTP relation refusal, exact IEEE-754 float parameter
  encoding for typed queries alongside decimal encoding for `$queryRawUnsafe`,
  exact integer `SUM`/`AVG`, `UUID` text filter handling, range-guarded
  `Date`/`DateTime` filters, table-scoped introspection, and workerd-safe
  redirect refusal.

### Changed

- **Shared read-only warehouse plumbing & release package budget (#275, #277).**
  Extracted shared WebCrypto JWT signing, read-only driver/migration admission,
  windowed relation query planning, and bounded HTTP response helpers across
  Snowflake, BigQuery, and ClickHouse, added Snowflake `workerd` smoke
  coverage, and raised `maximumFileCount` in `scripts/release-package-contract.json`
  from 430 to 460 for the new BigQuery and ClickHouse public entrypoints.

### Security

- **Dependency audit updates (#280).** Updated `mysql2` (`3.27.0`,
  `GHSA-f763-mv98-7rv9`) and `es-toolkit` (`1.54.0`, `GHSA-mc5p-3gj7-h877`)
  workspace overrides and recorded docs-site-only `domutils` advisories
  (`GHSA-42h4-gpjh-8xhf`, `GHSA-67qx-9g9r-35qr`) in `auditConfig.ignoreGhsas`.

## 1.19.4 — 2026-12-17

Patch release shipping cold-startup and SQL query-plan performance
improvements, Raptor 3 nested write-store fixes, SurrealDB ordering fixes,
and expanded behavioral, concurrency, performance, and migration oracle
coverage (#256, #257, #258, #259, #261, #262, #263, #264, #265, #268).

### Performance

- **28.8% faster cold startup & smaller runtime bundles (#268).** Replaced
  redundant validation work during extension `where` admission with a
  single-pass authoritative admission path sharing `admitConditionNode` and L1
  scalar/logical validators, eliminated throw-on-init overhead in Date default
  parsing, and split migration-only native type catalogs out of runtime scalar
  bundles.
- **MySQL multi-term row-value cursor seek (#264).** Added the `boundsCursor`
  adapter capability (enabled on MySQL) so multi-term row-value cursors pair
  with an explicit leading-key range bound, enabling MySQL 8.4 to use an index
  `range` seek instead of a full `index` scan.

### Changed

- **Primary-key tie-breaker follows the last `orderBy` direction (#265).** When
  completing `orderBy` with the model's primary key for deterministic ordering
  and pagination (Raptor 3 SQL, Snowflake, and SurrealDB), appended key fields
  now inherit the direction (`asc`/`desc`) of the last requested `orderBy` term
  (remaining `asc` when no `orderBy` is given, and keeping `FOR UPDATE` lock
  order and limited writes ascending). Only tied rows in descending reads change
  relative order; descending reads such as `orderBy: { createdAt: "desc" }, take: 20`
  now walk a single `(createdAt, id)` index backward without a filesort / temp
  B-tree / `Sort` node (and on SurrealDB, walk a single-column non-unique
  `(createdAt)` index backward directly without a cutoff pre-query). Applications relying on a
  raw mixed-direction index such as `(createdAt DESC, id ASC)` can either
  switch to a uniform `(createdAt, id)` index or pass
  `orderBy: [{ createdAt: "desc" }, { id: "asc" }]` explicitly.

### Fixed

- **Raptor 3 nested write `Store` sequential & replay semantics (#257, #259).**
  Fixed post-flush updates on newly created rows, retained created-row fold
  decisions across multiple late-read replays without firing spurious updates,
  preserved pre-rename child foreign keys and per-statement `Pending`
  resolutions during deferred cascading parent key renames and mixed updates,
  snapshotted nested bulk membership keys before cascade renames, scoped
  non-`RETURNING` `insertId` requirements to demanded generated columns, and
  included deferred `#missed`/`#presumed` lookups in `RETURNING` dependency
  discovery.
- **SurrealDB direct primary-key lookup with descending `orderBy` (#265).**
  `findFirst` with a primary-key equality and a descending sort on an indexed
  column no longer applies a table-wide descending range cutoff (`#pageBound`),
  which could return `null` even when the named record matched.
- **SurrealDB limited writes under descending `defaults` order (#265).**
  `updateMany` and `deleteMany` with `limit` now always target rows in
  ascending primary-key order regardless of a model's default read `orderBy`,
  matching Raptor 3 SQL.
- **Security dependency override (#268).** Pinned `vite` 8.3.x overrides to
  `8.3.7` in `pnpm-workspace.yaml` to address `GHSA-p4f5-76q4-ffq7`.

### Testing

- **Deeper behavioral, nested-write, concurrency, performance, and migration oracles (#256, #257, #258, #259, #261, #262, #263).**
  Eliminated crashed oracle mutants and random-only kills with shaped
  generators, added a 4-level single-call nested write graph fuzzer,
  deterministic concurrency interleaving oracles plus PostgreSQL/PgBouncer and
  MySQL Docker soak suites with latency telemetry, cross-dialect SQL
  round-trip budget and `EXPLAIN` index-eligibility plan oracles (PostgreSQL,
  SQLite, MySQL 8.4), live migration lifecycle operator oracles, and advanced
  exact decimal seam coverage.

## 1.19.3 — 2026-12-14

Patch release shipping adversarial review fixes across Raptor 3 write
identities, MySQL native numeric bounds & delegated DDL, SQLite named-path
batch assertions, conservative `$transaction([...])` attribution, and expanded
behavioral oracle and migration test coverage (#252, #254).

### Fixed

- **Canonical write identities & `keyPart` for `Sql`, `FieldRef`, JSON, and `Uint8Array` (#252).**
  Unified structural keying across `Queries.text`, `Store`, and `Verbs` so
  distinct `Sql` fragments, circular `toJSON()` bind objects (keyed by
  per-operation reference without recursion), `FieldRef` operands, JSON keys
  (respecting dialect `jsonTextKeys` order), and `Uint8Array` instances with
  custom `join()` properties never collide or fail during nested write planning.
- **MySQL native integer bounds & non-strict overflow guards (#252).** Guarded
  atomic MySQL integer arithmetic (`increment`, `decrement`, `multiply`,
  `divide`) against silent non-strict clamping across all native integer widths
  (`TINYINT`–`BIGINT`, `INT1`–`INT8`, `SERIAL`, `UNSIGNED`/`ZEROFILL`), `YEAR`,
  `BIT(M)`, `DECIMAL`/`NUMERIC`/`FIXED`, and precision-limited
  `FLOAT[48]?`/`DOUBLE`/`DOUBLE PRECISION`/`REAL(M, D)` columns, while keeping
  a conservative 32/64-bit fallback for unrecognized custom types.
- **MySQL delegated migration driver compatibility (#252).** Removed JS `#`
  private members from `MySQLMigrationDriver` so `Object.create()`-delegated
  planning and command drivers work without `TypeError`, and normalized MySQL 8
  integer/YEAR display widths in column finalization.
- **SQLite named-path batch assertions & conservative `$transaction([...])` attribution (#252).**
  Switched SQLite batch assertions to `json_extract('{}', '__viborm_assert__')`
  so malformed JSON in views, triggers, or raw queries cannot impersonate a
  write guard; kept `$transaction([...])` post-rollback error attribution
  conservative when guards disagree while preserving standalone batch-only
  attribution.
- **Single-read schema snapshots & blob validation (#252).** Snapshotted
  compound keys, raw indexes, and materialized view options once at schema
  definition time, and hardened `blob` / `find` validation boundaries.

### Testing

- **Expanded behavioral oracle, Docker, migration, and driver coverage (#254).**
  Added 293/293 verified semantic oracle states (270 credential-free + 23
  PostgreSQL 16 / MySQL 8.4 Docker states), including FIFO sibling savepoint
  serialization, exact `TTL + SWR` cache expiration, PostgreSQL prepared
  statement reuse (`generic_plans + custom_plans`), dual-layer permission
  projections, complete UUID aggregate operand checks, and migration/driver
  unit contracts.

## 1.19.2 — 2026-12-11

Patch release shipping five production fixes surfaced while expanding the
property-based oracle, mutation-auditing (`oracle-gaps`), and coverage suites
across SQLite, PGlite, PostgreSQL 16, and MySQL 8.4 (#239–#250).

### Fixed

- **Injective composite-key identity in Raptor 3 nested writes (#240).**
  Replaced delimiter-joined key names in `Store.#name` with structural encoding
  so composite primary keys containing `"|"`, `Pending` generated-ID
  placeholders, `BigInt`, or array components never collide or throw during
  nested write planning.
- **SQLite atomic numeric write guards (#240).** Guarded SQLite atomic
  numeric operations (`increment`, `decrement`, `multiply`, `divide`) —
  including native `upsert` conflict updates — against overflow and division
  by zero, and prevented JSON batch-assertion collisions.
- **PostgreSQL native integer arithmetic & quoted domains (#240).** Unified
  native integer arithmetic across `SMALLINT`, `INTEGER`, and `BIGINT` columns
  through safe-integer-guarded `BIGINT` expressions and preserved quoted
  PostgreSQL domain names.
- **Post-write batch error attribution (#246).** Fixed batch error attribution
  in `batch-error-attribution` so post-write assertion failures map back to
  their originating batch operation accurately.
- **Studio fallback tracer & schema guards (#239).** Read unit failures from
  the unit context in `@viborm/studio`'s fallback tracer, and restored empty
  compound-ID and missing scalar-domain validation guards.

## 1.19.1 — 2026-12-09

Patch release fixing four edge-case bugs uncovered by the new property-based
and cross-database differential oracle suite (PostgreSQL 16, MySQL 8.4,
SQLite, and PgBouncer).

### Fixed

- **PostgreSQL eastern-timezone year-10000 timestamp carryover.** Accepted
  valid wall-clock year `10000` carryover in `datetime-physical-codec` when
  formatting near-upper-bound UTC instants (`9999-12-31T23:59:59Z`) in
  positive-offset PostgreSQL timezones.
- **`viborm/ordering` moves involving `NULL` `within` groups.** Fixed SQL
  three-valued membership comparisons so moving a row between a `NULL`
  `within` list and a non-`NULL` target list (and vice versa) resolves list
  membership accurately instead of dropping the predicate under `col != NULL`.
- **SQLite introspected index ordering stability.** Ordered introspected
  SQLite indexes deterministically by name rather than `pragma_index_list`'s
  LIFO `seq` order, eliminating alternating index-order drift across repeated
  `pull -> push -> pull` roundtrips.
- **Composite-PK generated M:N junction introspection.** Recognized
  VibORM-generated many-to-many junction tables referencing models with
  composite primary keys (`${token}_1 .. ${token}_n`) in
  `introspect/translate`, preventing false `push refuses this table` drift on
  PostgreSQL while preserving fallback handling for custom legacy junction
  tables.

## 1.19.0 — 2026-12-08

Minor hardening release resolving 37 cross-ORM reliability, security, migration,
driver, query-engine, codec, and packaging issues identified by an upstream ORM
audit (`F-01`–`F-37`), plus release pipeline improvements (#234, #235, #236).

### Added

- **PostgreSQL connection liveness validation (`validateConnection`) (#236).**
  Added opt-in `validateConnection: true | { timeoutMs }` on `PgDriver` to
  probe pooled connections with a bounded `SELECT 1` check (attaching a
  checked-out client error listener before probing so socket resets never crash
  Node), automatically discarding stale or hung sockets and retrying checkout.
- **PostgreSQL extended-year and BC timestamp serialization (#236).**
  Added full support for years `>= 10000` and BC eras in the `postgres.js`
  timestamp serializer and unambiguous `German`/`Postgres` `DateStyle` decoding
  in `decodeProviderTimestamp` (while refusing ambiguous `MDY`/`DMY` inputs).

### Fixed

- **Migrations & DDL ordering (#236).**
  - Lifted forward-referencing foreign keys out of `CREATE TABLE` when an
    existing parent table gains the referenced column, index, or unique
    constraint in the same diff (`F-01`).
  - Hardened `sortOperations` and `resolveAmbiguousChanges` for simultaneous
    renames (`B -> C` before `A -> B`), pre-existing destination index drops
    (including rewriting MySQL `DROP INDEX ... ON <source>` before
    `RENAME TABLE`), and post-rename derived index drops (`F-02`).
  - Coalesced MySQL 8 `AUTO_INCREMENT` primary-key additions, promotions,
    replacements, and drops into atomic `ALTER TABLE` statements so neither
    `ER_WRONG_AUTO_KEY` (`1075`) nor `sql_require_primary_key=ON` rejects valid
    key transitions, with temporary bridge keys where required (`F-03`).
  - Rebuilt dependent PostgreSQL generated columns (plus their represented
    unique constraints and indexes) safely on referenced-column type changes
    using identifier-boundary matching, replaying prior index/unique drops in
    `schemaAtOperation`, and refusing before `DROP COLUMN` if any unmanaged
    `CHECK` or `EXCLUDE` constraint depends on a rebuilt generated column
    (`F-04`).
  - Filtered PostgreSQL `EXCLUDE` backing indexes out of user-index diffs and
    reported both `EXCLUDE` constraints and `INCLUDE` key columns in
    `pgAdoptionHazards` (`F-05`, `F-22`).
  - Distinguished unowned `nextval(shared_seq)` defaults from `SERIAL` /
    `IDENTITY` columns (`F-12`), canonicalized `ARRAY[]::type[]` empty array
    defaults (`F-21`), kept initial `applyV1` control-table bootstrap inside
    the locked migration transaction (`F-23`), refused MySQL
    `NO_BACKSLASH_ESCAPES` sessions during preflight (`F-19`), and prevented
    multi-literal SQL expressions like `'a'::text || 'b'` from being misread as
    plain string defaults in `pull` (`F-33`).
- **Query engine, codecs & adapters (#236).**
  - Wrapped base deduplication (`DISTINCT ON` / window emulation) before
    `include` lateral/subquery joins across PostgreSQL, MySQL, and SQLite while
    keeping `ctid`-based TIN `_relevance` scoring on physical base tables
    (`F-07`).
  - Fixed PostgreSQL `TIMETZ` and `TIMETZ[]` encoding/decoding across non-UTC
    sessions: appended `+00` on writes (including array literals and `has`/
    `push` elements), converted offsets to UTC on reads, normalized `TIMETZ`
    filter comparisons via `AT TIME ZONE 'UTC'`, and preserved physical
    equality for unique-key `findUnique` lookups (`F-09`).
  - Rejected `Object.prototype` / `__proto__` compound key names, ignored
    inherited properties in `v.object`, and used null-prototype maps in Studio
    plan catalogs and enum-removal handling (`F-11`).
  - Chunked SQLite `json_object` (>50 pairs) and `json_array` (>100 items)
    below `SQLITE_MAX_FUNCTION_ARG` (`F-13`), fixed PostgreSQL array literal
    parsing for escaped `NULL` and unquoted escaped commas (`F-15`), and
    normalized safe integer raw reads on `LibSQLDriver` to match `SQLite3Driver`
    and `BunSQLiteDriver` (`F-27`).
- **Driver error sanitization, NUL guards & transaction safety (#236).**
  - Redacted provider PII from driver error messages (preserving structured
    schema metadata and error codes across PostgreSQL, MySQL, SQLite,
    Snowflake, and SurrealDB) (`F-31`), refused NUL bytes on `LibSQLDriver`
    with `QueryError(INVALID_INPUT)` (`F-32`), expanded SQLite/MySQL constraint
    code mapping, and hardened MySQL/PG transaction lifecycle handling.
- **Release & CI reliability (#234, #235).** Eliminated npm CDN propagation
  flakiness, double-approval pauses, and build RSS flakes in the release
  workflow, and scoped audit ignores to docs-only transitive advisories.

## 1.18.0 — 2026-12-07

Minor release adding typed full-text search, vector index DDL and `halfvec`
storage, database-generated columns, hybrid Reciprocal Rank Fusion (`_rank`),
tree-shakeable PostgreSQL full-text engines, managed SQLite FTS5, SurrealDB
BM25/HNSW hybrid ranking, and PostgreSQL extension preflight with opt-in
installation (#232, closes #204).

### Added

- **Full-text search and relevance ranking (#232).** Added `where.search`
  (`{ query, mode, fields, language }` with `plain`, `phrase`, `web`, and
  `boolean` modes), `orderBy._search` relevance sorting, and `select._search`
  relevance score projection across PostgreSQL, MySQL (`FULLTEXT`), SQLite
  (FTS5), and SurrealDB (`SEARCH ANALYZER` / BM25), including
  `minScore`/`maxScore` thresholds and multi-signal search scoring.
- **Hybrid Reciprocal Rank Fusion (`orderBy._rank`) (#232).** Added typed
  hybrid ranking combining `search` and `vector` signals in a single query
  with configurable `k`, per-signal `weight`, `candidateLimit`, and `select._rank`
  fused score projection across PostgreSQL, SQLite, and SurrealDB.
- **Tree-shakeable PostgreSQL full-text engines (#232).** Added dedicated
  subpath exports for PostgreSQL full-text engines: `viborm/postgres/tsvector`
  (built-in default), `viborm/postgres/tin`, `viborm/postgres/lakebase`,
  `viborm/postgres/pg-textsearch` (TigerData BM25), and
  `viborm/postgres/paradedb` (ParadeDB `pg_search`), passed via driver
  `fullText` configuration without bloating the default PostgreSQL bundle.
- **Vector index DDL, `halfvec`, and inner-product metric (#232).** Added
  `s.vector(dim)` index options (`hnsw`, `ivfflat`, `diskann`, `mtree`),
  `halfvec` 16-bit storage (`storage: "halfvec"`), `innerProduct` (`<#>`)
  distance metric, pgvector/VectorChord/pgvectorscale DDL generation and
  introspection, plus MySQL and SurrealDB vector index support.
- **Generated columns (`.generated()`) (#232).** Added stored and virtual
  generated scalar columns (`s.string().generated("...")` /
  `{ expression, stored }`) with DDL, introspection, diffing, and write-schema
  exclusion across PostgreSQL, MySQL, and SQLite.
- **Managed SQLite FTS5 indexes (#232).** Added `s.fullTextIndex(...)`
  compilation to external-content SQLite FTS5 virtual tables with automatic
  `INSERT`/`UPDATE`/`DELETE` sync triggers, `tokenizer` support, catalog
  introspection, and schema diffing.
- **PostgreSQL extension preflight, conditional `.rawIndex()`, and opt-in
  `installExtensions` (#232).** Added `rawIndex(..., { ifExtension })` for
  extension-gated raw indexes, migration preflight checking required PostgreSQL
  extensions before applying DDL, and opt-in `installExtensions: true` on
  `push()` / `viborm push --install-extensions` to create missing extensions
  explicitly.
- **Unified `.omit("always" | "default")` (#232).** Extended scalar `.omit()`
  to accept `"always"` (excluded from default selection and cannot be opted
  back in via `select`) alongside `"default"` (omitted unless explicitly
  selected), with full validation and client type support.

### Fixed

- **Full-text index `language` retention (#232).** Preserved the declared
  `language` on `s.fullTextIndex()` through migration introspection, catalog
  digests, and PostgreSQL `GIN` expression rendering instead of silently
  falling back to `'simple'`. *Upgrade note:* existing PostgreSQL full-text
  indexes that declared a non-default language previously rendered with
  `'simple'` and will be rebuilt with the declared language on the next `push`.

### Documentation

- **Search & Hybrid Ranking guide and reference updates (#232).** Added the
  Search & Hybrid Ranking guide (`/docs/client/search`) and updated schema,
  vector, sorting, filtering, omit, driver, package entry point, and `push`
  documentation.

## 1.17.2 — 2026-12-06

Patch release fixing 32 correctness, security, and edge-case bugs identified
across two rounds of adversarial audits covering migrations, query execution,
validation, adapters, drivers, extensions, ordering, caching, and Better Auth.

### Fixed

- **PostgreSQL migrations (#229).** Recognized `attidentity` (`GENERATED ALWAYS`
  / `BY DEFAULT AS IDENTITY`) consistently in both introspection and
  `catalog-digest.ts`; used native `ADD GENERATED BY DEFAULT AS IDENTITY` with
  explicit `pg_depend` (`deptype = 'i'`) sequence seeding for non-null
  `.increment()` additions (preserving table-only writer permissions and
  delegated table ownership); handled `IDENTITY` → `.nullable().increment()`
  and direct nullable `.increment()` transitions under `ACCESS EXCLUSIVE` lock
  with owner-matched, collision-free sequences and table-aliased PL/pgSQL
  queries while keeping existing `SERIAL` sequences and grants intact; dropped
  `IDENTITY` and `DEFAULT` before type/nullability alterations; excluded
  dropped tables/columns and tracked renames in `withEnumDependentChecks`.
- **SQLite, LibSQL, and MySQL migrations (#229).** Preserved `sqlite_sequence`
  high-water marks across table recreations; resolved unmanaged shorthand FK
  parent primary keys during scoped SQLite introspection; recognized
  table-level `PRIMARY KEY (col AUTOINCREMENT)`; fixed LibSQL default-value
  table rebuilds; rejected unsupported MySQL expression, prefix (`SUB_PART` on
  non-spatial indexes), and descending indexes on managed tables while
  exempting `SPATIAL`/`RTREE` indexes.
- **Query engine, validation, and adapters (#229).** Grouped required composite
  FK columns by covering to-one relation sets in `create` validation to avoid
  exponential runtime and TypeScript type-checking blowup; treated `null` as a
  literal in Raptor 3 `Verbs.#once` so disconnecting optional/variant relations
  sharing nullable columns does not falsely conflict; aligned JSON path
  whole-number array-only indexing and `array_ends_with` semantics across
  PostgreSQL, MySQL, SQLite, and SurrealDB; fixed MySQL `ordering` `rekey`/
  `move` collation handling.
- **SurrealDB, Snowflake, D1, Durable Object, and Savepoints (#229).** Fixed
  SurrealDB savepoint rollback over partial writes and withheld `readyToCommit`
  when a refused commit cancels replay; replaced exponential recursive JSON
  path lowering with linear block-scoped `LET $j0..$jN` bindings compatible
  with SurrealDB 4.0.0; hardened savepoint queue error handling, cache driver
  keying, `viborm/on` and written-row read-gate projection identity, and
  Snowflake/D1/Durable Object edge cases.
- **Better Auth adapter (#229).** Mapped `null` on required (non-nullable) JSON
  columns to `JsonNull` in `customTransformInput` so `eq`/`ne` `null` filters
  and writes match stored `JsonNull` values consistently, and wrapped literal
  `{ set }` JSON objects safely across writes.

## 1.17.1 — 2026-12-06

Patch release optimizing positional row decoding, DateTime physical parsing,
SQL template projection, and `pg` temporal OID checks, and adding an end-to-end
PostgreSQL 18 performance comparison table to the documentation homepage.

### Performance

- **Faster positional row decoding and scalar fast paths (#225).** Inlined
  scalar fast paths (`string`, `boolean`, `int`, `num`) directly in
  `#compileScalar`, pre-allocated output arrays in `decodeProjection` and
  `#compileCollection`, and added a 4×-unrolled CSP/Edge-safe tuple builder
  preserving prototype-pollution guards and Rule 5 ownership/copy semantics.
- **Faster DateTime physical codec (#225).** Replaced `digitsAt` loops and
  `Date.UTC` calls with `twoDigitsAt`, a PostgreSQL `+00` UTC suffix shortcut,
  and a shared `civilDateTimeToDate` helper in `datetime-values.ts` using
  Howard Hinnant's integer `daysFromCivil` calculation with a `day <= 28`
  calendar shortcut.
- **Lower per-query `Sql` projection and `pg` OID-check allocations (#225).**
  Hoisted `Sql.projectWalk`, fast-pathed `toStatement` for short templates
  (`<= 8` parts), and replaced per-column array allocation in `pg`'s
  `utcSafeTypes` OID checks with direct comparisons.

### Documentation

- **Homepage end-to-end performance comparison (#226).** Added a semantic
  PostgreSQL 18 end-to-end benchmark table comparing VibORM (default and
  `namedStatements: true`), Drizzle 0.45, Prisma 7.9, and Raw `pg` across six
  workloads.

## 1.17.0 — 2026-12-05

Minor release introducing lightweight runtime-only migration entrypoints
(>= 3.5x smaller worker bundles), major migration introspection and stepwise
latency reductions across PostgreSQL, SQLite, and PlanetScale Neki, client
startup optimizations, and a fix for `viborm/better-auth` `fieldName` property
mangling in the published build.

### Added

- **Lightweight runtime-only migration entrypoints.** New subpath exports
  `viborm/migrations/runtime`, `viborm/migrations/postgres/runtime`,
  `viborm/migrations/sqlite/runtime`, and `viborm/migrations/mysql/runtime`
  ship only live migration execution (`apply`, `status`, `verify`, `log`),
  omitting DDL compilers, schema diffing, and authoring code. A Cloudflare
  Worker bundle using `viborm/migrations/postgres/runtime` drops from ~359 kB
  minified (~108 kB gzip) to ~102 kB minified (~30 kB gzip).

### Performance

- **Direct `pg_catalog` introspection and materialized digest CTEs.** Replaced
  `information_schema` joins with direct `pg_catalog` queries, bundled the
  introspection catalog reads into a single round-trip (`BUNDLED_CATALOG_QUERY`),
  materialized hot CTEs in `catalog-digest.ts`, and skipped computing the
  catalog digest during pre-lock `provenNoop` when `stateId !== target`.
- **Constant-query SQLite introspection.** Batched `pragma_table_info`,
  `pragma_index_list`, `pragma_index_xinfo`, and `pragma_foreign_key_list`
  table-valued PRAGMA calls over `sqlite_master`, reducing introspection query
  count by ~10.9x on 50-table schemas while staying within Cloudflare D1
  parameter limits.
- **PlanetScale Neki stepwise RTT cuts.** Skipped redundant pre-DDL catalog
  probes on a proven origin and fused post-checks with ledger writes in
  stepwise PostgreSQL applies.
- **Faster `createClient`, adapter instantiation, and extension setup (#217).**
  Reused immutable schema preparation artifacts and adapter groups across
  clients while preserving per-client isolation.

### Fixed

- **`viborm/better-auth`: preserve `fieldName` and Better Auth boundary
  properties in built `dist` (#220, #222).** Protected transitive
  `@better-auth/*` dependency property names and `src/better-auth/` boundary
  property reads during `tsdown` property mangling so Better Auth's custom
  `fieldName` mappings (and nested foreign-key references) work identically in
  published builds as in source. Verified with Better Auth's official test
  suites (`334/334`) running directly against built `dist/better-auth.mjs`.
- **SQLite literal `sqlite_` prefix filtering.** Used `NOT GLOB 'sqlite_*'`
  instead of `NOT LIKE 'sqlite_%'` in SQLite catalog introspection and
  force-reset table inventory, and collected all non-auto index definitions
  unconditionally, so user tables/indexes such as `sqliteX_active` or
  `sqliteX_legacy` keep their partial-index predicates and reset cleanly while
  real internal `sqlite_*` tables remain excluded.

## 1.16.1 — 2026-12-05

Patch release fixing stepwise migration recovery after a lost connection on
PlanetScale Neki (PostgreSQL 18.7), multi-row sharded `EXPLAIN` parsing for
the large-table preflight guard, and a 1.16.0 regression on paged governed
reads with shared-set `CROSS JOIN`s.

### Fixed

- **Stepwise `apply()` resumes after a lost connection.** When a transport drop
  (such as `08006` broken pipe on PlanetScale Neki) interrupts a stepwise
  migration after a DDL statement commits and before its post-check or ledger
  confirmation lands, the next `apply()` now resumes the open attempt by
  probing catalog state instead of blocking permanently on `V11016` (including
  open attempts written by earlier `1.12.x` ledgers). Added catalog probes for
  `addForeignKey`, `dropForeignKey`, `createTable` foreign keys, `createEnum`,
  `dropEnum`, and `alterEnum` (`ADD VALUE`). Retrying a stepwise attempt that
  failed before any step ran (`completed === 0`, such as a failed origin check)
  re-runs origin checks before executing any statement.
- **Multi-row sharded `EXPLAIN` parsing for `largeTableRows` preflight.**
  PostgreSQL's large-table preflight now reads the shallowest plan node's
  trailing `(cost=... rows=N width=...)` tuple across all `EXPLAIN` rows
  (summing top-level shard estimates on PlanetScale Neki instead of reading
  only row 0's `Shard ...` header, and ignoring `rows=` substrings inside
  quoted table names).
- **Paged governed reads keep shared `CROSS JOIN` aliases in scope.** In 1.16.0,
  `take`/`skip` reads that isolated the base page in a derived table kept
  shared-set joins (`CROSS JOIN "__shared_N" AS "qM"`) only inside the inner
  page, causing PostgreSQL `42P01` when outer relation subqueries, lateral
  joins, `$access`, or gated `ORDER BY` terms referenced `"qM"`. Shared-set
  joins are now attached to both inner and outer page scopes as needed.

## 1.16.0 — 2026-12-04

Database views can be declared in the schema with `s.view()`: ordinary views,
inherited relations, materialized views with `$refresh()`, aggregated views
over `groupBy`, and trigger-maintained views via `.materialized({ refresh: "auto" })`.

To-many relations now support `_aggregate` in `select`/`include` and ordering
by `_sum`, `_avg`, `_min` or `_max`. An official Better Auth adapter ships at
`viborm/better-auth`, and model-omitted fields are excluded from `aggregate`,
`groupBy` and relation `_aggregate` projections.

Gzipped bundles shrink by roughly 10 % (`pg` application 177.7 → 162.3 kB),
validation startup is deferred lazily per field and relation, `viborm/pglite`
and `viborm/postgres` read positional rows, hot codecs avoid throwaway
allocations, and PostgreSQL query plans improve for nested many-to-many
`EXISTS` filters and paged relation reads.

### Added

- **Official Better Auth adapter (`viborm/better-auth`).** `vibormAdapter(db)`
  connects any VibORM SQL client (PostgreSQL, MySQL, SQLite, D1, libSQL,
  Durable Objects, Neon HTTP, PlanetScale, `$extends()` clients) to Better
  Auth with native joins, atomic `consumeOne`/`incrementOne` primitives,
  hot-path `named` statement support, and `@better-auth/cli generate` schema
  generation (`createSchema`). Ships in its own entry point with `better-auth`
  as an optional peer dependency and zero Node built-in imports, so it runs on
  Cloudflare Workers, Node.js and Bun and adds zero bytes to applications that
  do not import it. See [Better Auth](https://viborm.dev/docs/better-auth).

- **Views kept current by triggers: `.materialized({ refresh: "auto" })`.**
  The view's rows are stored in a table, and triggers on its source compute
  again the row or the group each insert, update or delete touched, in the
  same transaction, on PostgreSQL (14+), MySQL (row-level views) and the
  SQLite family (SQLite, D1, libSQL, Durable Objects). On SurrealDB it is the
  view it already is. For a view of one table's own fields: a relation, an
  order, a window, a `distinct`, a `having`, a time step, a view as source, a
  view of rows without its source's key and a nullable `by` field are refused
  (`W005`); on MySQL, aggregated auto views are refused (`W005`), a trigger
  on each parent does native cascades itself, and a self-referencing cascade
  or an `onUpdate` that changes a column the view reads is refused. A
  migration creates the table, its triggers and its rows in one operation,
  writes to the source waiting meanwhile; it replaces the view when its query
  changes or a table its triggers name changes, and when a trigger was
  dropped or disabled by hand. `$refresh()` atomically recomputes the rows
  from the query inside a transaction (locking the source in `SHARE` mode on
  PostgreSQL). `viborm check` warns (`W006`) when no index of the source
  begins with the `by` fields. See
  [Kept current by triggers](https://viborm.dev/docs/schema/views#kept-current-by-triggers).

- **Database views declared in the schema: `s.view(() => model, query)`.** A
  view is what `findMany(query)` reads on a model, or on another view. `push`
  and `migrate` create it, replace it and drop it; the client reads it like a
  model that cannot be written (`findMany`, `findFirst`, `count`,
  `aggregate`, `groupBy`, `exist`, and `findUnique` and cursors when the view
  projects a key of its source). On PostgreSQL, MySQL, the SQLite family
  (SQLite, D1, libSQL, Durable Objects) and SurrealDB. Prisma reads views it does not
  create; Drizzle creates views written in its query builder or in SQL. See
  [Views](https://viborm.dev/docs/schema/views).
  - **Columns.** Each selected scalar is a column stored as the table stores
    it. Each selected relation, `_count` or `_aggregate` is one JSON column,
    which the client decodes like the read that carries it; it takes `select`
    and `omit`, and no filter or order.
  - **Migrations.** A view is replaced by a drop and a create when its query
    changes, or when the same migration changes a table it reads in a way it
    does not survive (on PostgreSQL and MySQL: a rename, a drop, a column's
    type, a primary key; on SQLite: anything but an index). The SQL is not compared: an
    upgrade that writes the same read differently replaces no view. A
    replacement loses what was attached to the view by hand, a `GRANT` on
    PostgreSQL among them.
  - **What a view's query may not say** at its root: `cursor`, a negative
    `take`, `orderBy` or `skip` without `take`, an SQL fragment as an
    operand, a recursive or polymorphic relation, a distance. `viborm
    check` reports it (`W005`).
  - **Relations.** A view inherits each relation of its source whose key
    columns it keeps (a to-one's `.fields()`, the columns a to-many or a
    many-to-many references), with nothing to declare, and reads it as its
    source does: relation filters, an order by a relation, `include`, a nested
    `select`, `_count`, joined from the live tables when the view is read. A
    relation whose key columns it does not keep is absent from its type and
    refused with the missing column named; a JSON column takes the name of
    the relation it selects. A view is not written through its relations, and
    no model holds a relation to a view.
  - **Extensions** act when a view is read, on the view as its own model: a
    view over a soft-deleted model shows deleted rows unless its query filters
    them, and a permissions policy that does not list the view refuses it.
  - **Materialized views: `.materialized()`, `.index()` and `$refresh()`.**
    On PostgreSQL the view's rows are stored (`CREATE MATERIALIZED VIEW`),
    each key the view derives gets a unique index, `.index()` on its scalar
    columns creates real indexes, and `db.view.$refresh()` recomputes it
    (`{ concurrently: true }` does not block readers and needs a view with a
    key). An index added or removed keeps the stored rows; a changed query,
    or a view that becomes or stops being materialized, replaces the view,
    which runs its whole query. On MySQL and the SQLite family a materialized
    view is an ordinary view: `.index()` creates nothing and `$refresh()`
    sends nothing, so one schema and one code path run everywhere.
  - **SurrealDB.** A view is a table the database computes and keeps current
    (`DEFINE TABLE … AS SELECT`). Its query holds scalars of the source and a
    filter on the source's own fields; a relation, `_count`, `_aggregate`, an
    order or a window is refused with the view named, because SurrealDB does
    not keep those current. A view inherits its source's relations there
    too.
  - **Aggregated views: a view over a `groupBy`.**
    `s.view(() => order, { by: [{ createdAt: "day" }, "currency"], _sum: { amount: true }, _count: true })`
    is a view with one row per group and flat, typed columns: `createdAt`,
    `currency`, `sumAmount`, `count`. Each column holds what `groupBy` answers
    for the same selection (the sum of a `bigInt` is a `bigint`, of a
    `decimal` an exact `Decimal`), so a total is filtered, ordered, aggregated
    and, on a materialized view, indexed like any column. The `by` list is
    the view's key when none of its fields is nullable: `findUnique` and
    cursors follow, and a materialized one has its unique index, so
    `$refresh({ concurrently: true })` works. It inherits a to-one of
    its source whose fields are all in its `by` (`by: ["authorId"]` reads
    `author`), and no other relation. Time steps are PostgreSQL's, as in
    `groupBy`. On SurrealDB an aggregated view is a grouped table the
    database keeps current; a sum or an average of doubles, a minimum or a
    maximum of text and a `having` are refused there, since SurrealDB would
    not keep them equal to `groupBy`.
  - Snowflake refuses a schema that holds a view.
  - **`viborm/schema/json`** documents state a view in a `views` section, and
    Studio lists views as read-only.
- **Aggregates of a relation's rows: `_aggregate`, and an `orderBy` by
  `_sum`, `_avg`, `_min` or `_max` of a to-many relation.** `select` and
  `include` take `_aggregate: { orders: { where, _count, _sum, _avg, _min,
  _max } }`: per to-many relation, what `aggregate` takes on its model,
  without the page, and the same answer, typed the same way (the sum of a
  `bigInt` is a `bigint`, of a `decimal` an exact `Decimal`). A relation with
  no row answers `_count: 0` and `null` for every other aggregate. A to-many
  `orderBy` term takes `_count` as before, or one aggregate of one field,
  `{ orders: { _max: { placedAt: "desc" } } }`, whose direction also takes
  `{ sort, nulls }`: an aggregate over no row is `NULL`, placed as PostgreSQL
  places it on every database unless `nulls` is spelled. Drizzle 1.0.0-rc.5
  orders by `min`, `max`, `count`, `avg` and `first` of a relation's field
  (`"desc(max)"`) and selects none; Prisma aggregates a relation by `_count`
  only.
  - **One subquery per relation.** All the aggregates of one `_aggregate`
    entry are computed in one correlated subquery per row, whatever their
    number; on PlanetScale Neki an entry adds one relation to the statement's
    256 (two through a junction). Each aggregate sort key is a correlated
    subquery of its own, apart from the projection's, as an order by `_count`
    is; MySQL reads a nullable one twice (once to place `NULL`), and SQLite and
    D1 order a sum of integers by its two exact parts, so twice as well.
  - **The rows the caller reads.** A row a permission's `read` or a
    soft delete hides is not aggregated, and a read-gated field reads `NULL`
    on a row that withholds it, so `_sum` and `_count` of it skip that row,
    as `aggregate` does.
  - **Refused.** A to-one relation (its aggregate is the field itself), a
    polymorphic slot (its members share no column; `_count` stays), an entry
    that selects no aggregate, an `_aggregate` that names no relation, a
    field the aggregate does not admit (`_sum` and `_avg` take numeric fields;
    `_min` and `_max` no list and no GeoPoint, and in an order no JSON,
    vector or blob field), more than one aggregate in one order term (use an
    array), and a `cursor` after an order by an aggregate. SurrealDB and
    Snowflake refuse `_aggregate` and an order by an aggregate with an
    `UnsupportedOperationError` before anything is sent.
  - **`groupBy` too.** Its `orderBy` by `_min` or `_max` of a JSON, vector or
    blob field is now refused at validation: PostgreSQL has no `MAX` of
    `jsonb`, and the call failed there in the database.
  - **Reserved name.** `_aggregate` joins `_count` and `_distance` as a member
    name a model cannot declare (`F010`); a column of that name is kept with
    `.map("_aggregate")`.
  - **Bundle.** The pg application grows 880 B gzip (173.72 → 174.60 kB) and
    the D1 Worker 840 B (170.97 → 171.81 kB); fourteen size limits are raised
    under OD-17.

### Changed

- **`viborm/postgres` supports `postgres.js` v4 alongside v3.**
  `peerDependencies.postgres` widens to `"^3.4.0 || ^4.0.0"` with full type
  and runtime compatibility for `postgres@4.2.0` (including `ReservedSql`
  pinned sessions, array `host`/`hostname` pooler checks, and skipping
  recovery probes on dial refusals) while preserving `postgres@3` support and
  preventing `npm` `ERESOLVE` conflicts with `better-auth` / `drizzle-orm`.
- **Validation startup and bundle size (−10 % gzipped).** Operation validation
  builds field and relation entries lazily on first use, walks partial objects
  in a single pass, and dispatches union domains directly. Build output applies
  safe internal property mangling (preserving public class names, `view.hash`
  and JSON boundaries) and tightens internal diagnostic prose while keeping
  every error class and `VibORMErrorCode` unchanged. Across the published
  worker and application targets, gzipped bundles drop by 10.0 % to 10.3 %
  (`pg` application to 450.2 kB minified / 162.3 kB gzip).
- **Positional row reads on `viborm/pglite` and `viborm/postgres`.**
  `PGliteDriver` (`rowMode: "array"`) and `PostgresDriver` (`.values()`) now
  transport collection rows as positional arrays decoded by column index,
  matching `PgDriver`'s eligibility guards (falling back to keyed rows whenever
  a custom parser, `transform.row`, or execution override is present).
- **Faster row decoding and hot-path codecs.** Row decoders skip passthrough
  wrappers and inline safe integer/finite checks; timestamp decoding scans
  PostgreSQL `timestamptz`/`timestamp`, MySQL `datetime` and ISO-8601 strings
  without regex or intermediate `Date` objects; JSON decoding uses a reentrant
  local stack with hardened prototype safety; bulk inserts hoist field
  encoders; binary decoding, `ExactDecimal` canonical text reuse, SHA-256 and
  cache keys avoid intermediate allocations.
- **PostgreSQL query plans for nested many-to-many filters and paged relation
  reads.** Nested many-to-many `EXISTS` predicates (`depth > 1`) join their
  junction table directly on PostgreSQL instead of nesting correlated `IN`
  probes, avoiding repeated buffer scans on deep filters while keeping depth-1
  probes fast. Paged (`take`/`skip`) reads isolate their base page in a derived
  table before projecting target-list relation subqueries and nested `LEFT JOIN
  LATERAL` joins, so skipped rows no longer evaluate relation subqueries and
  nested to-one lateral joins can `Memoize` across sibling rows.

### Fixed

- **Aggregates exclude model-omitted fields.** A field declared in a model's
  `.omit()` is no longer admitted in `_min`, `_max`, `_sum`, `_avg` or `by` of
  `aggregate`, `groupBy` and relation `_aggregate`, at type level and at
  runtime. `_count`, `where`, `having` and `orderBy` keep the field, since
  none of them returns its value.

## 1.15.0 — 2026-11-17

PostgreSQL statements can be sent as named, prepared statements: an opt-in on
`viborm/pg` and `viborm/postgres`, with `named` to choose them call by call.
`groupBy` groups a date by day, week, month, quarter or year.

A read spends 26 % to 50 % less CPU in VibORM, and a read with relations
allocates 16 % to 19 % less memory. The CLI ends once its command is done, and
a first SurrealDB connection that does not open fails after 10 s.

### Added

- **`namedStatements`, an opt-in on `viborm/pg` and `viborm/postgres`, and
  `named`, its per-call option.** Statements are sent as named, server-side
  prepared statements: each connection parses and plans one once, then only
  binds it. Measured on a local PostgreSQL 18 against the same release without
  the option, two passes: a `findUnique` takes 21 % to 22 % less time on pg and
  42 % to 44 % less on postgres.js, 50 `findUnique` at once 24 % to 27 % and
  25 % to 37 % less, a `create` or an `update` 10 % to 14 % and 14 % to 22 %
  less; a read of 1,000 rows gains 0 % to 13 %. On postgres.js a statement also
  stops paying a second round trip to describe its parameters: a transaction of
  eight inserts takes 10 round trips instead of 18.
  - **Which statements.** With `namedStatements: true` (`{ max: 100, auto:
    true }`), a statement with values is named the second time it is sent.
    Every operation also takes `named`: `named: true` names each statement of
    the call at its first sending, nested writes included, and `named: false`
    never names them. With `namedStatements: "explicit"` (`{ max: 100, auto:
    false }`), only the calls that pass `named: true` are named, so every place
    goes to what you chose rather than to the first shapes seen twice. In
    `$transaction([...])` each operation carries its own option; in an
    interactive transaction, each call. The name is always derived from the
    text, never chosen by the caller: a call writes several texts as its
    arguments vary, and a name stands for one text.
  - **The bound.** A connection holds at most `max` named statements, those of
    `named: true` included. A `named: true` call that finds every place taken
    is sent unnamed, and VibORM writes a `console.warn` once per statement
    text, so you know `max` is too low for what you name.
  - **Portable.** Every client accepts `named`, on every database; where there
    are no named statements (PGlite, SQLite, MySQL, D1, Neon HTTP, SurrealDB,
    and Bun SQL, which prepares by itself) it does nothing. It changes neither
    the SQL, nor the key of a `$withCache` read, nor the arguments an extension
    sees, and an extension may not declare an argument called `named`. Without
    `namedStatements`, every statement is sent exactly as before, `named` or
    not.
  - **Why per call.** On Cloudflare Workers a client lives for one request, so
    the automatic mode never sees a statement twice and names nothing;
    `named: true` is the only way to name there. Hyperdrive passes VibORM's
    names through and keeps them on its connections to the database from one
    session to the next (measured 2026-11-16: 5 parses for 80 executions), and
    since the name is derived from the text, every isolate gives a statement
    the same name. On a small read the gain is database CPU (0.06 to 0.13 ms per
    call), not latency. On heavy reads it is both: on PlanetScale Neki, reads of
    141 to 251 relations took 25 to 70 ms less named (20 % to 30 %), through
    Hyperdrive with a new `pg` client per request as directly (`teams.list`
    310 → 240 ms, `documents.get` 127 → 99 ms; 0 errors in 1,016 named
    executions). Neki never switches to a generic plan; plain PostgreSQL may,
    and a prefix `LIKE` measured 26 % slower named there, hence
    `named: false`. Memory is the cost: a heavy named read holds 1.3 to 4.2 MB
    per connection on plain PostgreSQL, and behind Hyperdrive the names stay
    on connections the whole fleet shares. Name the heavy reads that repeat,
    and keep `max` as the bound. On Workers, prefer `viborm/pg`: postgres.js
    sends an unprepared statement with values in two round trips. Drizzle
    1.0.0-rc.5's `.prepare()` without a name is the same contract (a name
    hashed from the text, per query), with no bound, eviction, replay or
    automatic mode.
  - **What stays.** Raw SQL is never named. On pg, a name the server lost
    (`DEALLOCATE`, `DISCARD ALL`), a plan whose result type changed and a
    parameter type a migration replaced are sent again once unnamed outside a
    transaction; in one, the server's failure is the answer. On postgres.js,
    which retries the first two itself, a statement whose parameter type a
    migration replaced is sent again once unprepared and is not prepared again
    by that client; `options: { prepare: true }` still needs a reconnect after
    such a migration, and `named: false` overrides it for its call. Off by
    default. Behind PgBouncer in transaction mode, set `max_prepared_statements`
    to at least `max` first. Bun SQL prepares every statement with values by
    default, and the docs now say so.
- **`groupBy` by a time step.** A `date` or `dateTime` column groups by
  `day`, `week`, `month`, `quarter` or `year`: `by: ["statut", { date:
  "month" }]`, in the one statement. The column comes back as the period's
  first day, a `YYYY-MM-DD` string (Monday for a week), and orders as a
  grouped column. `timeZone` (an IANA name, checked before sending, UTC when
  absent) decides where an instant's periods begin; the session's zone never
  does. PostgreSQL on every driver; the other databases refuse it before any
  statement. `timeZone` does not change `where`. See the `groupBy` page.

### Changed

- **Included rows are no longer sorted when you ask for no order
  (behaviour change).** A relation read in an `include` or a `select`, at any
  depth, with no `orderBy`, `take`, `skip`, `cursor` or `distinct` of its own
  now comes back in the order the database gives, like a SQL query without
  `ORDER BY`; it was sorted by the related model's key. The rows are the same.
  The sort was about 10 % of a nested read's server time on PostgreSQL 18
  (20 users with their posts 0.45 → 0.41 ms, 100 users with their posts and
  comments 10.5 → 9.4 ms, the same SQL replayed with and without it). Give
  an `orderBy` where the order matters. A page (`take`, `skip`, `cursor`), a
  `distinct`, and an `ordering` or `defaults` extension's order still read in
  a stable order, as does a root `findMany`. On every database.
- **`viborm/pg` reads a `findMany` as positional rows.** node-postgres hands
  each row over as the array it parsed (`rowMode: "array"`) instead of an
  object keyed by every column name, and VibORM decodes it by position, as it
  already did on D1 and better-sqlite3. The answers are the same. Measured on
  a local PostgreSQL 18, three alternated runs: the client's CPU per call is
  18 % to 20 % lower for 1,000 rows and 10 % to 13 % lower for 20 rows with
  their relation; the memory allocated is the same, and the latency of a small
  read does not change measurably. A driver whose execution or parsers a
  caller replaced, and a supplied pool that ignores `rowMode`, keep keyed rows.
- **PostgreSQL reads join their to-one relations laterally, and a
  `findUnique` states no order.** A to-one relation is a `LEFT JOIN LATERAL`
  instead of a subquery in the select list, so PostgreSQL can cache the
  related row per key where many rows share it. A read bounded by `take` or
  `skip` is paged first and joined after, which also makes it faster when it
  is sorted on an unindexed column (300,000 posts, 20 by title with their
  author: 54 → 28 ms). A bounded related page, a read ordered through a
  relation and bounded, a locking or `distinct` read, and a statement under
  `relationsPerStatement` keep subqueries. A `findUnique` no longer states an
  `ORDER BY` for its one row, on every database. The answers are the same,
  key order included. Measured on a local PostgreSQL 18 through pg: ten posts
  with their author and the author's posts 14 % faster (best of eight
  alternated runs), a `findUnique` 9 % (isolated A/B).
- **A read spends 26 % to 50 % less CPU in VibORM.** The work VibORM itself
  does per call, outside the database and the driver, was profiled against
  Drizzle 1.0's relational API and cut where it bought nothing. The SQL a read
  sends and its answers are the same. Measured through a pool that replays
  recorded PostgreSQL results, so only VibORM's own work counts, CPU per call
  against 1.14.1: a `findUnique` 7.1 → 3.5 µs, 20 rows filtered and ordered
  8.1 → 5.6 µs, 20 users with their posts 23.7 → 17.5 µs, a user with two
  filtered posts 14.8 → 8.9 µs, ten posts with their author and the author's
  posts 25.3 → 17.9 µs. What changed:
  - a statement that repeats no relation body is no longer read again to find
    the bodies it shares (every PostgreSQL driver and D1 share them);
  - a `findUnique` no longer prepares the paging and the order it then left
    out, and a read's SELECT is one fragment, not one per clause;
  - the client's model proxy no longer wraps another proxy, a read's rows are
    decoded by the engine object that prepared it, and an operation allocates
    no frozen record of its own;
  - a quoted identifier is computed once, a plain column is projected without
    its text being read back, and the columns a paged read lists are noted as
    its SQL is built;
  - a decoded document reads a member directly when its name is none of
    `Object.prototype`'s (a document of another prototype is still read by own
    keys).
- **A read with relations spends another 8 % to 14 % less CPU in VibORM.**
  Each relation level of a read cost VibORM about as much as the level before
  it; two parts of that cost are cut. The SQL a read sends and its answers are
  the same. Measured as above, CPU per call against the entry before this one:
  2 users with their posts 9.5 → 8.7 µs, 20 users with their posts 17.3 →
  14.9 µs, a user with two filtered posts 9.0 → 8.3 µs, ten posts with their
  author and the author's posts 17.9 → 15.8 µs; a read without relations is
  unchanged. What changed:
  - a relation read at its default selection (`posts: true`, or a node that
    only adds an `include`) is prepared once per model and no longer at every
    call, and admitting a relation node no longer runs the options it leaves
    out;
  - a nested document is decoded by walking its own keys while they come in
    the selection's order, as PostgreSQL and SQLite answer them; MySQL, which
    sorts a document's keys, is read as before.
- **A read filtered through a relation spends about 14 % less CPU in
  VibORM.** On a database whose statements share their relation bodies (every
  PostgreSQL driver, D1), a relation filter (`posts: { some: … }`) built the
  shared form of its body, and a key to compare it with the others, even where
  the statement holds no other: nearly every read. They are now built when a
  second body of the same table appears. The SQL a read sends and its answers
  are the same. Measured as above, 20 users filtered by a related post:
  9.9 → 8.5 µs of CPU per call.
- **Related rows travel as arrays, not objects, on PostgreSQL, MySQL and
  SQLite (the SQL of a read with relations changes).** A related row inside a
  read, and a `_count`, an aggregate or a `$through` row, was a JSON object:
  one key per column, each key sent as a parameter and written again in every
  row of the answer. It is now the JSON array of its values
  (`json_build_array`, `JSON_ARRAY`, `json_array`), read back by position. The
  answers are the same, and a read without relations sends the same SQL.
  Measured end to end on a local PostgreSQL 18 through pg, median of 500
  alternated batches:
  - three reads of two relation levels with a filter at each take 513 → 475
    µs, 425 → 406 µs and 731 → 683 µs (4 % to 7 % less), where Drizzle 1.0's
    relational API takes 477, 394 and 671 µs on the same rows;
  - 500 users with their posts and each post's author take 7.8 → 6.4 ms (17 %
    less) and the answer is 48 % smaller (320 → 166 kB); 1,000 posts with
    their author take 7 % less;
  - a `findUnique` with its posts takes 5 % less, and nothing measured takes
    more.
  The same three reads take 5 % to 6 % less on MySQL 8.4 and 10 % to 15 %
  less on SQLite. What you may have to change: code that reads the SQL text
  of a read with relations (a statement transform, a pinned statement in a
  test) sees the new spelling, and a driver double that hands back related
  rows must hand each as an array of its values, in the selection's order: a
  keyed one is refused as a malformed row (`QUERY_RESULT_INVALID`). SurrealDB
  and Snowflake are unchanged.
- **A read with relations allocates 16 % to 19 % less memory in VibORM.**
  Building a read's SQL allocated the same objects at every call, whatever
  the rows it then read. The SQL a read sends and its answers are the same,
  and its time is unchanged. Measured on a local PostgreSQL 18 through pg, JS
  heap allocated per call by VibORM itself (what the driver allocates to
  replay the same statement is left out): three reads of two relation levels
  with a filter at each go 74.3 → 62.0 kB, 67.7 → 54.8 kB and 74.5 → 62.5 kB;
  20 rows without a relation 26.3 → 24.6 kB, a `findUnique` 21.2 → 19.6 kB.
  What changed:
  - a qualified column, and a table with its alias, are one kept fragment
    each, no longer a string and a fragment per reference (at most 4,096 kept
    per client);
  - a relation read with no `orderBy`, `take`, `skip`, `cursor` or `distinct`
    no longer builds the order it then left out;
  - a related row's document is built from its values alone, a SELECT's
    clauses no longer outgrow the list they start in, and on PostgreSQL the
    document's separators are shared by every document of the same width;
  - `viborm/pg` no longer lists its own parts at every read to check that
    none was replaced.

### Fixed

- **The CLI ends once its command is done.** `viborm push`, `migrate`,
  `check` and `pull` exit after printing their outcome and closing the
  config's client, whatever a driver left open: against SurrealDB Cloud, which
  never answers a WebSocket's closing handshake, `push` printed `Push applied.`
  (or `No schema changes.`) and then never returned, holding up any script or
  CI step that ran it.
- **SurrealDB: a first connection that does not open fails after 10 s.** A
  driver given a `url` connected through the SDK, which retries a connection
  that never opens for as long as it stays shut: an address nothing answers at
  (a typo, a stopped server) left a command or a request waiting for good,
  without a word. It now fails with `V1001`, `SurrealDB did not connect within
  10 s.`. Once connected, the SDK still reconnects without a limit. A client
  you connected yourself is yours to bound.

## 1.14.2 — 2026-11-16

A push of a whole schema to SurrealDB Cloud completes, and a push that stopped part-way resumes.

### Fixed

- **SurrealDB: a push of a whole schema to SurrealDB Cloud completes.** In
  1.14.1 it still stopped at the first table holding a foreign key on a
  column other than the target's id (`oauthClientResource` in a 54-table
  schema), refused with `V5001` at each of its 16 commits, and every push
  after it stopped at the same table. Cloud refuses, at every commit, a
  transaction that defines an event reading a table after an index on that
  table, however often it is sent: such a foreign key is held by events,
  defined after the indexes of the table they read. A table's events now come
  before its indexes.
- **SurrealDB: a push that resumes a stopped one commits one operation per
  request again.** A reference that waits for a table created after its own
  is an operation of its own; where a push stopped between the two, the next
  one held its whole program in one transaction, which Cloud refused.
- **SurrealDB: a push waits for its index builds as long as they progress.**
  Cloud builds a new table's indexes one after another, about five seconds
  each even in an empty table (139 indexes: ten to twelve minutes), and the
  push failed with `V11023` five minutes after its program committed. It now
  fails only after five minutes with none more ready, and renews the lock's
  lease while it waits.
- **SurrealDB: between two attempts of a commit refused by another writer,
  the wait doubles,** from at most 20 ms to at most 1 s: about 5 s in all over
  16 attempts, where it was about 0.6 s.

## 1.14.1 — 2026-11-16

A push of a whole schema to SurrealDB Cloud no longer fails.

### Fixed

- **SurrealDB: a push that creates a whole schema no longer fails with
  `V5001` on SurrealDB Cloud.** It sent each statement in its own round trip
  inside one transaction (a schema of 54 tables: 937 statements, about three
  minutes on Cloud), which Cloud refused at its commit the more often the
  longer it ran. The rerun after that refusal could then never succeed: the
  push's own proof read the number the server gives each table, which the
  rerun's tables get anew. A push that only creates tables, and references
  between them, now sends each operation (a table with its fields and
  indexes, a reference) as one request, `BEGIN; …; COMMIT;`, sent again when
  refused at its commit, and proves the result once the last one committed. A
  failure leaves the tables before it created, and the next push creates the
  rest. Any other push keeps its one transaction, and its rerun after a
  refused commit now succeeds.

## 1.14.0 — 2026-11-15

VibORM now runs on a Durable Object's own SQLite storage, takes over tables it
did not create, and reads an existing database into a schema document. Indexes
of a new SurrealDB table no longer hold a push for minutes.

The write half of the engine is rewritten, for SQL and for SurrealDB, and
extensions have a new contract: one function, `extension(name, ...parts)`,
whose parts and words each bring only their own code. An application without
extensions is smaller, an application with one is much smaller, a nested
write sends fewer statements, and a many-row write on a batch-only driver is
all-or-nothing when it fits one batch.

VibORM reads Snowflake.

### Extensions: what changes for users of the official extensions (breaking)

- **Every official extension is applied in one step,
  `client.$extends(official(config))`.** `softDelete(config).rows` and
  `.methods` are gone, and so is applying an official extension as a function
  of the client (`softDelete(config)(base)`, `ordering(config)(base)`): write
  successive `$extends()` calls. `defaultOmit<typeof schema>()(config)` is
  `defaultOmit(config)`. It is the extension `viborm.defaultOmit`, so a chain
  applies it once: a second is refused as any extension applied twice
  (`Extension "viborm.defaultOmit" is already present on this client.`);
  merge the two configs. Other extensions' omissions, written with
  `defaults`, add up per model. See
  [Migrating an extension](https://viborm.dev/docs/extensions/migrating#users-of-the-official-extensions).
- **`viborm/permissions` loses five forms of its policy language**: the
  automatic guards for optional actor values (write `$if`), a key taken from
  the parent, `can` and `assert` (read `$access`), a custom action outside a
  model's `actions` graph, and the global `levels`. `levels` and an action
  without a graph are refused when the policy is applied, with a message that
  says what to write. See
  [Permissions](https://viborm.dev/docs/extensions/permissions#removed-in-this-version).
- **`viborm/permissions` refuses earlier.**
  - A call on a model the policy does not list, or whose action its model
    does not grant (an `upsert` excepted), is refused with `ForbiddenError`
    before its arguments are validated: a malformed call there is a
    `ForbiddenError`, not a `ValidationError`.
  - A `create` or `createMany` on a model without a `create` rule is refused
    before any statement. Code that catches that `ForbiddenError` inside
    `$transaction(async (tx) => …)` now commits the transaction's other
    writes; before, the refusal left the transaction rollback-only and
    nothing was written.
  - In `$transaction([...])`, each member is judged when it is reached. The
    reported error can change between `NotFoundError` and `ForbiddenError`,
    and the statements of earlier members run inside the transaction that is
    then rolled back. A failing array emits no `operation` span and no error
    log for the members that never ran.
- **`$access`** (a key a `facts` declares, `viborm/permissions`' answer) is
  admitted by the operation's own validation: `select: { $access: false }`
  alone is an empty `select`, refused with `ValidationError`; the key comes
  back where the `select` wrote it, not last; no `data` accepts it.
- **The SQL a call sends is not byte for byte the same** as before for some
  calls with the same result: the `$access` column is placed after the
  scalar columns, and a call that a refusal now stops first sends no
  statement. Tests that pin exact SQL need new expectations.
- **The cache keys a read by the statement it sends**, inside a namespace of
  its storage revision, the database and `version`:
  - with `permissions({ cache: "allow" })`, two actors whose governed reads
    send the same statement share an entry;
  - a read that carries a `.volatile()` argument runs uncached instead of
    being refused, and `$withCache()` on a governed view (`viborm/permissions`
    without `cache: "allow"`) runs the read without serving or storing it,
    where it raised a `ValidationError`;
  - it stores the rows the driver returned and decodes a hit through the
    driver's result parser and the engine's decoder, as a miss is. A custom
    driver result parser is called on hits, with restored values (a
    `Uint8Array` where the driver gave a `Buffer`); a row value the cache
    cannot store makes the read answer uncached, with a `cache-set-failed`
    outcome. Its private storage revision is `r6` (was `r4`): entries written
    by an earlier version are ignored and expire on their own;
  - `tx.$withCache()` and `tx.$invalidate()` exist in an interactive
    transaction; a backend that fails during `$invalidate()` is a
    `CacheConfigurationError`;
  - stale-while-revalidate is a value the cache is configured with:
    `cache({ driver, swr: staleWhileRevalidate })`, imported from
    `viborm/cache`. A view's `swr` option on a cache configured without it is
    a `CacheConfigurationError`, so an application that never serves stale
    entries carries none of the revalidation code.
- **A cache driver's unscoped storage is reached through functions**:
  `driver._get(key)`, `_set`, `_delete`, `_clear`, `_invalidate`,
  `_markRevalidating` and `_clearRevalidating` are `getEntry(driver, key)`,
  `setEntry(driver, key, value, options)`, `deleteEntry`, `clearEntries`,
  `invalidateEntries(driver, model, options?)`, `markRevalidating` and
  `clearRevalidating`, from `viborm/cache`, with the same refusals. A
  method is in every application's bundle whether it calls it or not; a
  function only where it is called. Writing a backend (`get`, `set`,
  `delete`, `clear`) is unchanged.
- **`instrumentation()` no longer takes a `logging.warning` level**: nothing
  produced warnings.
- **Error texts changed throughout the extension host.** Match errors on their
  class and code. An argument's refusals name it an argument
  (`Argument "tenant" is required`, `references undeclared argument "x"`)
  where they said `Control`.

### Extensions: what changes for extension authors (breaking)

- **The earlier contract is gone**: `defineExtension`, `defineHooks`,
  `enableExtensions`, an object literal passed to `$extends()` and a function
  of the client passed to it. An extension is `extension(name, ...parts)`,
  applied with `client.$extends(extension(…))`. Each earlier member has its
  part: `request` → `call`, `query` → `around`, `onWriteOutcome` and
  `written` → `settled` and `watch` on `target(writes)`, `retry` → `again`,
  `route` → `via`, `transaction` → a `unit` with `run`, `statement` → a
  `unit` declared `{ rewrites: true }`, `observe` and `observes` → `unit` and
  its words, `controls` → `args`, `rows` → `args` and `rule` (`rows.confine` →
  `confine: within(where)`), `deletion` → `keep`, `data` and `order` →
  `defaults`, `result` → `fields`, `client` → `methods`, `model` →
  `modelMethods`. The full mapping, member by member, is in
  [Migrating an extension](https://viborm.dev/docs/extensions/migrating).
- **Meanings that change:**
  - A key a `rule` entry leaves out restricts nothing (an omitted verb used
    to take no row): write `only(nothing)` to refuse an action.
  - An updated row is judged again only where `update.check` says so.
  - A unit handler is awaited and what it throws fails the call; a child's
    failure stands and no error is aggregated.
  - `settled` is also told of a write that may have committed
    (`certainty: "may-have-committed"`). In a part whose target is not a set
    of writes, `watch` and `settled` are refused with a `TypeError`, never
    ignored; an `around` with no target may register a raw query's
    `settled`, told after the outermost commit like any other.
- **An argument is placed by its own declaration only**: it is accepted where
  its `.on(…)` and `.models([…])` say, on every operation of every model
  without them. Nothing is deduced from the rest of the extension:
  - an argument a `keep` reads (a `controls` entry a `deletion` removed on,
    which was placed on the managed models' deletes whatever its `on`) writes
    `.on(["delete", "deleteMany"]).models([…])` to be accepted only there;
  - a bare `.required()` asks for the argument on every model that accepts
    it (a `required` control was asked for only on the models the
    extension's `rows`, `data` and `deletion` named): write
    `.required([…models])` for those models only.
- **One spelling per argument** (supersedes the contract specification's
  §12.9, which kept a bare schema): an argument is declared with
  `oneOf(...)`, `accepts(schema)` or `bound(schema)`. A bare Standard Schema
  in `args({ … })` is refused when the extension is written, with a
  `TypeError` that says to write `accepts(schema)`; each word brings the code
  that admits its values, so an extension of `oneOf` arguments carries no
  schema admission. `scope.$bind` binds `bound(schema)` arguments only, as
  the documentation said: binding a `oneOf` or `accepts` argument is a
  `ClientInitializationError`.
- **Client methods and model methods are two parts**: `methods((scope) =>
  ({ $name }))` adds `$` client methods only, and `modelMethods((scope) =>
  ({ post: { restore } }))` adds model methods (an entry is still an object
  of methods or a function of the delegate and the scope). A factory that
  returned both is written as one part of each; a model's name returned by
  `methods`, or anything but a model returned by `modelMethods`, is refused
  when the extension is applied. Each brings only its own code: the cache
  (client methods) carries nothing of model methods, soft delete and
  ordering (model methods) nothing of client methods.
- **Two parts of one kind in one extension both run**, composed as two
  extensions would be: two `unit` parts each see every unit, two `methods`
  parts each add their methods, filters conjoin and a default set later wins.
  One part value named twice in one extension is in it once.
- **Every `settled` of an extension runs**, each after the commit, whatever
  an earlier one did: the first failure is still the one the call rejects
  with. A failing `settled` used to stop the extension's later ones.
- **A `methods` factory that throws fails with its own error**: it is no
  longer wrapped in a `ClientInitializationError` naming the extension.
- **Public types renamed**: `PlacedControl` is `PlacedArgument` (what an
  exported extended client's declaration names for each argument) and
  `NoControls` is `NoArguments` (`viborm`, `viborm/client`). The types
  that carry an extended client's state speak the parts' names: the members
  of `ClientExtensionState` and of `Facts` that were `rows`, `data` and
  `result` are `filtered` (the models a rule filters), `defaults` (the
  fields a `defaults` part writes on a create) and `fields` (the computed
  fields), and `Facts`'s `verbs` is `projected` (what a rule's `facts` and
  `gate` add). `ExtensionContributionState` is `AddedExtensionState`,
  `AccumulatedExtensionState` is `ChainedExtensionState`,
  `ProjectedContribution` is `AddedProjectedState` and `GenericCallContext`
  is `AnyCallContext`. Only code that names these types or their members
  changes.
- **The cache types its methods as any extension does**: `$withCache` and
  `$invalidate` are the cache's client methods (`CacheMethods`, typed
  through `this` from the client they are called on), not members the
  client types itself. `ExtensionCacheState` is removed, and with it the
  `cache` member and type parameter of `Facts` and of
  `ClientExtensionState` (the parameters after it move up one place). The
  view `$withCache()` returns (`CachedView`, `viborm/cache`) now types the
  chain's client methods it carries at runtime. A second extension that
  adds a client method under a name the client has is refused by the types
  too, whoever wrote it.
- **Public types removed**, with the definition they typed: from `viborm`,
  `ClientExtension`, `MergeExtensionState`, `ObservationCompletion`,
  `ObservationFacts`, `ObservationNeed`, `ObservationUnit`, `ObservedFacts`,
  `ObserveHandler`, `ObservesDeclaration`, `RetryHandler`, `RouteHandler`,
  `StatementContext`, `StatementHandler`, `TransactionHandler`, `UnitCall`,
  `WrittenCall`, `WrittenHandler` and `WrittenWatch`; from `viborm/client`,
  `defineExtension`, those of these types it exported, `DefinitionControls`
  and `RowsVerbs`; `ModelAnswers` from `viborm/permissions`; `OnExtension`
  from `viborm/on`.

### Extensions: what is new

- **The vocabulary.** The parts are built by functions exported from
  `viborm`: `call` (a function on each call, before validation), `around`
  (the same, wrapping the prepared call), `unit` (around each unit of real
  work), `args` (arguments a call may pass), `rule` (what binds every caller:
  rows read, rows a write may take, the row a write leaves, gated fields,
  kept rows), `defaults` (default order, default data, default omission),
  `methods` and `modelMethods` (client and model methods), `fields`
  (computed fields) and `disclosure` (what a thrown error
  may carry). Words carry the rest: `target(…)` with `reads`, `writes`,
  `deletes`, `selecting`, `models`; `watch`, `settled`, `again`, `via`,
  `key`, `codec`, `database`; `arg`, `now`, `row`, `exists`, `when`,
  `unless`, `provided`, `nothing`, `only`, `check`, `gate`, `facts`, `keep`,
  `lazy`, `within`, `omitted`; `oneOf`, `accepts`, `bound` with `.on`, `.models`,
  `.required`, `.default`, `.volatile`; and `text`, `parameters`, `driver`,
  `failure`, `statement`, `statements`, `run`, `work`, `note`, `notes` and
  the other unit words. Each part and each word brings into a bundle only
  the code that runs it. See
  [Create an extension](https://viborm.dev/docs/extensions/create).
- **Names for what an extension written apart needs**:
  `database(x).driverName` beside its `dialect` and `namespace`; `work(scope,
  …)`, a unit of an extension's own kind emitted from a method's scope;
  `VIBORM_VERSION`, the package's version; `DelegateConfig`, what a model
  method written apart from any client reads its model from (as
  `viborm/ordering`'s `move` and `rekey` do); `InstrumentationNote`
  (`viborm/instrumentation`); `ClientOmitConfig` and `ExactClientOmitConfig`
  (`viborm/client`), the config `defaultOmit()` takes.
- **The instrumentation presents any extension's units**, from what was noted
  on them (`note`, `work`'s `note`): a span, its attributes, a log event.
  It knows no extension's units by name; the cache presents its own this way.
  A note may not set a statement attribute (`db.query.*`, whatever
  `includeSql` and `includeParams` say), the span names of a call's own units
  (`viborm.operation`, `viborm.execute`, `viborm.transaction`,
  `viborm.connect`, `viborm.disconnect`), a call's `query` or `error` log, or
  a span's status: what it may not set is dropped, never refused. See
  [Present your own units](https://viborm.dev/docs/extensions/instrumentation#present-your-own-units).
- **`disclosed(error, { sql?, parameters? })`: a failure as a log or a span
  may show it.** A `unit` part that logs or traces presents `failure(u)`
  through it: a new `Error` with what VibORM recorded of an error it made
  (class, message, code, known `meta`), the provider's words only where the
  application's `disclosure` allowed `providerDetails`, statement text and
  parameter values only where both that `disclosure` and `sql` / `parameters`
  allow them, no stack; any other value gives `Error details redacted`. It
  never throws, and a getter on the error's own properties never runs. The
  official instrumentation presents its failures through it, and imports
  only public names, as the six other official extensions do.
  `parameters(u)` reads a parameter once however many extensions read it.
  See
  [Present a failure](https://viborm.dev/docs/extensions/create#present-a-failure-disclosed).
- **Several `on()` on one client.** Each `on()` is an extension of its own
  name (the first `on()` a program calls is `viborm.on`, the next
  `viborm.on.2`, …) and runs its own hooks, in the order they were applied. A
  second `on()` was refused before.
- **No official extension's name is reserved.** `on()`, `cache()`,
  `instrumentation()` and the others are ordinary extensions built from the
  public parts; a name is only unique in a chain.

### Extensions: fixed

- **`viborm/permissions`: a `mandatory` restriction that negates another
  model's rule no longer lets an actor through.** In 1.13.0 and 1.14.0, when
  that rule read an optional actor value
  (`mandatory: { NOT: { organization: "update" } }` with an `update` rule on
  `userId`), an actor without the value saw every row: the automatic guard
  folded the negated rule false, and its negation held everywhere. The guard
  is gone; the rule now keeps such an actor out.
- **A `gate` no longer hides a field a unique index holds.** A field of an
  index declared `unique` (`.index(["code"], { unique: true })`, whole,
  partial or compound) could be gated, in a `rule` or by
  `viborm/permissions`' `fields: { code: { read } }`: a caller who writes a
  guessed value to a row it may update is answered by the constraint exactly
  when a hidden row holds that value. It is now refused as a `.unique()`
  field always was, with the same `ClientInitializationError`
  (`read.fields.code names a key, a unique or a foreign key field`): where
  the extension is applied, or, for `viborm/permissions`, at the first call
  that needs the model. An index that is not unique changes nothing.

### Extensions: what they weigh

- **What each extension adds to a PostgreSQL application, minified**
  (measured with `node scripts/extension-bytes.mjs`; before → now):
  default omission 45,233 → 5,692 bytes; `on` 47,016 → 9,667;
  instrumentation 56,422 → 14,784; soft delete 80,013 → 20,563; ordering
  100,547 → 26,879; cache 71,844 → 26,849; permissions 114,651 → 63,311;
  `on`, ordering, permissions and soft delete together 142,213 → 99,091.
  An application that applies no extension: 519,322 → 508,070 bytes, of
  which 646 bytes are extension code.
- **What one extension of an application costs the type checker**: an
  extension of the user's own on a 50-model schema, 1,345,449 → 649,244
  instantiations; on a 100-model schema, 2,422,856 → 899,335.

### Added

- **`viborm/durable-object`, a driver for `ctx.storage.sql`.** Transactions are
  `storage.transaction()` at every depth, which nests natively. Defaults suit
  the platform: no deep expressions, 100 bound values, one driver per SQL
  handle. A raw transaction-control statement (`BEGIN`, `SAVEPOINT`,
  `ROLLBACK`, `RELEASE`, `COMMIT`, `END`, `PRAGMA busy_timeout`) is refused
  with a pointer to `$transaction`, and a raw statement past 100 bound values
  fails with `UnsupportedOperationError`. Migrations hold their lock through
  the platform's own transaction. See the
  [Durable Object](https://viborm.dev/docs/drivers/sqlite/durable-object)
  page.
- **Adopting existing tables:** `generate({ adopt: [...] })` and
  `viborm migrate generate --adopt <table...>` take over tables already in the
  database without DDL. `apply` proves that each live table equals its
  declaration (SQLite `WITHOUT ROWID` and real key nullability included), and
  refuses before effects (`V11014`, naming the table and the feature) a table
  carrying what the declaration does not state: a trigger, SQLite
  `ON CONFLICT` or `STRICT`, a PostgreSQL rule, row-level security, `UNLOGGED`
  storage or a `DEFERRABLE` key, a MySQL engine other than InnoDB, a CHECK, a
  collation other than the declared one. A client's `tables` list may now
  name more tables than the history holds, and the history commands never
  touch a table that is not adopted yet.
- **`introspectSchema({ url })` and `viborm pull --json`**
  (`viborm/schema/introspect`) read an existing PostgreSQL, MySQL or SQLite
  database into a `viborm/schema/json` document that `parseSchema` turns into
  a client. What the document cannot say goes into `skipped`, what it says
  more weakly than the database into an `approximated` warning, and every
  operation a `push` of it would plan into a `drift` warning: a result with
  no drift warning pushes as a no-op. A pure join table becomes a
  many-to-many on both ends. What a table carries beyond the document (a
  column collation, SQLite `STRICT` or `ON CONFLICT`, a trigger, a PostgreSQL
  rule, row-level security, `UNLOGGED` storage or a `DEFERRABLE` key, a MySQL
  engine other than InnoDB) is an `unstated` warning naming the table and the
  column: the database keeps it, a push that recreates the table cannot. A
  SQLite key that admits NULL (`id TEXT PRIMARY KEY`) is declared NOT NULL
  with an `approximated` warning; pushing that document rebuilds the table.
  SurrealDB is refused by name for now. See the
  [introspection](https://viborm.dev/docs/schema/introspect) page.
- **A light introspected document:** `introspectSchema({ url, light: true })`
  and `viborm pull --json --light` write only what a client reads: models,
  fields with their type, nullability, list-ness, native type, defaults and
  generators, keys and uniques, relations and names. Every index is left out,
  since only migrations read one. The document carries `"light": true`, and
  every migration path refuses its models (`V11009`) before planning, since a
  push of it would drop every index. `skipped` and `warnings` keep only what a
  client sees.
- **`.withoutRowid()`** declares a SQLite `WITHOUT ROWID` table. Changing it
  rebuilds the table. It is refused with `.increment()` and on a model without
  an id. Snapshots without it keep their bytes and hashes.
- **Permissions: a key taken from a readable row.** When a `create` rule
  equates every field of a foreign key, through `$row`, with the same key of a
  related row, the created row may name that target without reading it: the
  key is accepted when the related row passes its own read rule. A missing
  target and a hidden one still fail alike. Without such an equality the SQL
  is unchanged.
- **`tx.<model>.$rows(alias)`**, a governed raw read: the rows that model's
  `findMany` may see under the handle's permissions and bounds, as a derived
  table inside a tagged `$queryRaw`. Every table it reads is pinned to its
  schema, so a caller's CTE cannot stand in for one. It is refused in
  `$executeRaw`, the `Unsafe` forms and prebuilt fragments, and for
  read-gated models. On SQLite the rowid is carried, for FTS5 joins.
- **`TransactionClient` and `TransactionClientOf<Client>`** are exported, and
  `viborm/ordering/keys` gives the fractional key functions without a client
  (about 3 kB).

- **`computed()`, `stored()` and `joined()`: values a write computes.** A value
  computed when the statement is written, a field kept as stored, and an
  `updateMany` value each row reads from a joined table. `viborm/ordering` used
  private forms of them; they are now exported from `viborm` for any caller.
- **`db.<model>.$sql`.** The model's table, columns and bound values as the
  client's statements spell them, and `visible()`, the rows a call may see as a
  condition, for a fragment you write by hand.
- **`getRowKey(model)`.** A model's primary key fields in constraint order,
  and the compound key's name. `viborm/client` also exports the type
  `NoExtraOperationKeys`.
- **`viborm/snowflake`, a read-only driver for Snowflake's SQL API v2.** It
  sends `fetch` requests and signs its key-pair JWT with WebCrypto (an OAuth or
  programmatic access token works too), so it runs in Node, Bun, Workers and
  Durable Objects without `snowflake-sdk`. It polls a statement that answers
  202, reads every result partition, sends a failed request again with the
  same `requestId`, and stops a statement past its `timeout`: half an hour by
  default, held by the driver alone so a shorter account, user or warehouse
  limit still applies, and `timeout: false` for none of the driver's
  (Snowflake's own timeout, and a cancel once Snowflake has answered its
  handle). `findMany`,
  `findFirst`, `findUnique`, `count`, `exist`, `aggregate`, `groupBy` and
  `$queryRaw` run, with nested `include`/`select`: Snowflake refuses a
  correlated `LIMIT`, so a relation is read from an uncorrelated page numbered
  per key, and only its `ARRAY_AGG` is correlated. Values cross exactly:
  `bigint` and `Decimal` as text, timestamps to the nanosecond in a UTC
  session. Every write, `$executeRaw` and `$transaction` fails before anything
  is sent, and `createMigrationClient` refuses a Snowflake client (`V8001`):
  Snowflake enforces no key, has no savepoint and no `RETURNING`. A recursive
  filter and a root `cursor` not ordered by the model's single-field key are
  refused too, as Snowflake refuses the SQL they need. Only `QUERY_TAG`,
  `USE_CACHED_RESULT` and `CLIENT_RESULT_CHUNK_SIZE` pass as session
  parameters, and an `account` that would send the token to another host, or
  a `host` that is not `https://`, is refused. `s.time()` reads a `TIME` to the
  millisecond, flat and nested, and refuses a finer one. A `5xx` is sent again
  (same `requestId`, `retry=true`) and, still answered, is a `ConnectionError`;
  a statement whose status reads fail is cancelled. A `NaN` or `Infinity`
  inside a `VARIANT` reads as the string `STRICT_JSON_OUTPUT` prints, whatever
  the account sets, and a raw result naming one column twice is refused.
  `s.vector()` reads `VECTOR(FLOAT, n)` (`l2` and `cosine` distances) and
  `s.point()` reads `GEOGRAPHY` (equality, bounds, polygons, distance in the
  same metres as every provider; a point exactly on a polygon hole's edge reads
  as outside there). See the
  [Snowflake](https://viborm.dev/docs/drivers/snowflake) page.
- **`introspectSchema({ driver })` reads a Snowflake schema**, its declared
  (unenforced) foreign keys as relations (a key into another schema or
  database is listed in `skipped`), with
  `viborm/migrations/snowflake` registering only the Snowflake migration
  driver, which reads and writes no DDL.

### Changed

- **A nullable member of a compound id is refused when the schema is
  validated (`F006`).** `generate` used to publish a state that `apply` and
  `push` could never satisfy (`V11014` at the final proof).
- **SurrealDB: a new table's indexes build `CONCURRENTLY`.** A push that
  creates a table defines its uniques, indexes and generated junction indexes
  with `CONCURRENTLY` (no row can be in the table yet), then waits, with the
  lock still held, until each is `ready` (up to 5 minutes). A build that fails
  is refused by name (`V11023`), the migration being committed. An index added
  to an existing table, a renamed table, a key change and `.rawIndex()` keep
  the plain `DEFINE INDEX`, refused at once on a duplicate. A first push of
  about 130 indexes on SurrealDB Cloud took 30 minutes to 2 hours.
- **D1 refuses a raw statement past 100 bound values** with
  `UnsupportedOperationError`, alone or inside an array `$transaction`, before
  the platform does.
- **Size budgets (owner-approved, OD-17):** pg application +0.98 kB and D1
  Worker +1.02 kB gzip, mostly for `$rows`.

- **`viborm/ordering` on SurrealDB brings its own SurrealQL.** The driver no
  longer holds code for it: it writes a `joined()` value from the list the
  extension gives it.
- **Nested writes send fewer statements.** A write reads what it needs
  together, then sends its writes as one unit. No call that succeeds sends more
  statements or more round trips than before. The SQL of a write may differ.
- **Many-row writes with relations on batch-only drivers (D1, neon-http) are
  all-or-nothing** when the call fits one atomic batch. They ran one batch per
  row before, and a failure could leave earlier rows written. A call past the
  batch limits still runs in several batches and reports its progress
  (`RecordSeriesProgress`).
- **A row found and then changed by another session makes the call run
  again** where it used to fail with `NestedWriteError` ("replaced by another
  transaction"). On a driver with transactions the call runs again once, in a
  new transaction. On a batch-only driver it plans again up to three times,
  then fails with `NotFoundError`.
- **SurrealDB: a write that needs no answer between its statements is one
  request**, a transaction of its own. Only `create` was sent so before. A
  request of several statements that fails runs again, one statement per
  request, so that the error is the failing statement's own. `logging.query`
  reports such a request once, under the call's model; a `statement` hook still
  sees each statement.
- **SurrealDB: changing a record's key reads the rows first**, under the
  call's own filters and permissions, then moves them.
- **A refused produced row on a batch-only driver reports its own error**
  (`ForbiddenError`) where it reported the generic batch failure.
- **`$transaction([...])` on a batch-only driver accepts more calls**: a write
  whose answer reads a relation now fits the batch. A member that would need a
  read between two statements is still refused with `TransactionError`.
- **Two of the three to-one compositions the documentation listed as refused
  run** (`delete` then `connect`, with or without `update`, where the child
  holds the key). `delete` then `connect` where the parent holds the key is
  still refused.
- **A call costs less processor time and less memory.** Measured on in-memory
  SQLite against 1.14.0: `create`, `update`, `upsert` and `delete` take 3 % to
  7 % less time, `findUnique` 8 % less, and a `create` allocates 13 % fewer
  bytes. `createMany` of ten rows takes 5 % more time and allocates 14 % fewer
  bytes. A call sent to a database over a network spends its time there: the
  gain shows on SQLite, Durable Objects and other in-process databases.
- **A `default()` function is called once per written row, before any read.**
  A nested `updateMany` called it once more than it wrote rows.
- **Every statement of a call is attributed to the operation the caller
  asked for** and to the model the statement touches. A nested create under
  `post.createMany` was attributed to `create`.
- **Changing a key that a row with a restricting `onUpdate` references fails
  with the database's own foreign-key error.** Nothing is written in either
  case; the error used to be a `NestedWriteError` raised before the write.
- **Two `deleteMany` on the same junction relation in one call run in order**
  where they were refused.

### Fixed

- **SurrealDB: a migration that changes a table's key** no longer fails with
  `Transaction write conflict` on a loaded server. The rewrite of the rows
  runs again after a refused commit (a refused commit applied nothing), within
  the same bound as a transaction's replay. Only that statement does: a raw
  statement of yours is still sent once.
- **PostgreSQL: a server goodbye during `$disconnect()`** (a shutdown, a
  `pg_terminate_backend`, a `DROP DATABASE … WITH (FORCE)`) no longer crashes
  the process with an uncaught `57P01`. The driver's own pool keeps its error
  listener after closing.
- **Durable Objects and `nodejs_compat` Workers:** four engine paths (a
  `createMany` split by the bind budget, the `V8003` and `V5001` refusals, a
  pinned session's failure) no longer report an unhandled rejection that was
  handled a microtask later.

### Upgrade notes

- **Extension authors: rewrite each definition as `extension(name, ...parts)`**,
  member by member, with
  [Migrating an extension](https://viborm.dev/docs/extensions/migrating).
  Users of official extensions: apply each in one `$extends()`.
- **Tests that count statements or assert exact SQL of a write** need new
  expectations. Assert the rows a call returns and the rows it leaves.
- **Code that caught `NestedWriteError` for a concurrent change** now sees the
  call succeed after it planned again, or `NotFoundError` when it kept losing
  the race.
- **On D1 and neon-http, do not rely on partial progress** of a many-row write
  with relations that fits one batch: nothing is left when it fails.

## 1.13.0 — 2026-11-08

SurrealDB 4 joins the databases VibORM writes for, in its own language. An index
the declaration cannot say (an HNSW, an expression) can now be declared in each
database's own words, and a vector order can ask a nearest-neighbour index to
answer it.

### Added

- **SurrealDB, through SurrealQL** (`viborm/surrealdb`, with the `surrealdb`
  package as an optional peer). A record's key is its id, a relation is a record
  link (`REFERENCE`), a many-to-many is a graph edge, and a filter on a relation
  walks the graph. Queries, nested writes, interactive transactions and the
  official extensions (permissions, soft delete, ordering, `on` hooks) work as on
  the other databases. Migrations (`viborm/migrations/surrealdb`): `push`,
  `generate`, `apply`, `verify`, `down` and `reset`, with SurrealQL in the
  generated files. What differs is on the
  [SurrealDB](https://viborm.dev/docs/drivers/surrealdb) and
  [SurrealDB migration driver](https://viborm.dev/docs/migration/drivers/surrealdb)
  pages:
  - transactions read a snapshot, and `Serializable` is refused;
  - there are no row locks;
  - with no savepoint, a nested `$transaction` and a commit conflict replay their
    statements. `rerunsOnConflict` retries a callback;
  - renaming a table or a field, or changing a key, copies the rows, so it is not
    atomic;
  - a concurrent delete and insert can leave an orphan.
- **Raw indexes:**
  `.rawIndex(name, { pg?, mysql?, sqlite?, surrealdb? })` declares an index in
  each database's own language: pgvector's or SurrealDB's HNSW, an expression, a
  prefix, a key order. Each text is a template:
  - `{name}`, `{table}` (qualified by the bound namespace) and `{field}` become
    escaped identifiers, so one declaration serves every tenant namespace and
    follows renames;
  - migrations create it, recognize it by a marker kept beside it, re-create it
    when its text changes, and drop it when the declaration goes;
  - it is never a key and never covers a foreign key;
  - a JSON schema document cannot carry one (`J009`).
- **`approximate: true` on a vector `orderBy._distance`.** The read may be
  answered by a nearest-neighbour index: approximate, and possibly short of
  `take`.
  - It applies to a root `findMany` or `findFirst` whose first order term is the
    distance, nearest first, with `take` and no cursor, skip or distinct.
    Elsewhere the read stays exact.
  - On PostgreSQL the order becomes the bare `<=>`/`<->` an HNSW or IVFFlat index
    serves. pgvector's `hnsw.ef_search` (40 by default) caps the rows, and
    filters apply after the index.
  - On SurrealDB it is a `<|k,ef|>` search, when the model declares one HNSW
    raw index on that field with the same metric and dimension. If that search
    answers nothing, the exact read answers instead.
- **A driver may supply its own query backend** (`driver.backend`): the engine
  states no SQL word, and the `MigrationDriver` contract holds no SQL.

### Changed

- **PostgreSQL l2 orders without `approximate` stay exact even beside an HNSW
  index:** the order key is now `(col <-> v) + 0`, which no index serves. A table
  that has a pgvector index made outside VibORM's migrations used to have its l2
  orders served by it, silently approximate; pass `approximate: true` to keep
  that.
- **SurrealDB refuses indexes it did not define:** an index VibORM did not
  define in a managed table (another kind, or someone else's comment) refuses
  synchronization before effects (`V8001`), as PostgreSQL and SQLite do. Before,
  the next `push` dropped it.
- **Types a TypeScript consumer may meet at compile time:**
  - `Dialect` (from `viborm/driver`) and the migration target's `dialect` gain
    `"surrealql"`, so an exhaustive `switch` or a `Record<Dialect, …>` needs the
    new member;
  - `Driver.adapter`, and so `client.$driver.adapter`, is typed `EngineFacts`,
    the facts every driver states. A SQL caller that read SQL-adapter members
    through it (`identifiers`, `operators`, …) needs a cast.

  Nothing changes at run time.
- **Snapshots may hold `junction` and `raw` keys.** Snapshots without them keep
  their bytes and hashes. A history holding one cannot be read by 1.12.x.
- **`viborm/migrations` registers the SurrealDB migration driver too,**
  measured +8.8 kB gzip on the every-entry bundle. It never loads the
  `surrealdb` package. A Worker that migrates one database should import its
  dialect's entry (`viborm/migrations/postgres`, `/sqlite`, `/mysql`,
  `/surrealdb`). The pg and D1 application bundles do not carry it.
- **Size budgets (owner-approved, OD-17):** pg application +0.31 kB and D1
  Worker +0.26 kB gzip, for `.rawIndex()` and the approximate order; pg +
  migrations Worker +2.6 kB, for raw-index migrations. The release contract's
  tarball limits rise for the SurrealDB driver.

## 1.12.1 — 2026-11-04

Two fixes for large permission reads on Neki.

- A statement still past `relationsPerStatement` in its most compact form now
  takes one more form, on PostgreSQL drivers only: one row, computed once and
  joined at the root read, holds the key sets that read tests and its `$exists`
  answers, a stored body joining such answers once too. Before, Neki refused
  such a read with 54000. A real policy's two largest reads go from 394 and 474
  relations to 238 and 245. A statement that fit its bound before keeps its form,
  and without a bound nothing changes. This is still not a bound for every
  policy: a larger one can stay past 256.
- A walk from a node of a recursive selection can now share its reaching set when
  its hop reads more than the key, as a compound declared junction's does. In
  1.12.0 such a walk stayed in place, once per row read, and the statement counted
  more relations than with a generated junction. Answers were right.

## 1.12.0 — 2026-11-04

A model as a many-to-many's junction, with its link row readable, filterable
and writable through `$through`. Studio's schema diagram lays itself out by what
joins what.

### Added

- **A declared model as a many-to-many's junction:**
  `s.toMany(() => team).through(() => teamParent).source("child").target("parent")`.
  The model keeps its delegate, table, columns and constraints, and VibORM
  generates no junction for it. Reads, filters, `recurse`, `selective`,
  `fewRows` and counts work as on any many-to-many. Its side to-ones need no
  inverse. Refused at schema check: `JT004`–`JT010`, each with a repair. Moving a
  generated junction to a model of the same table keeps the table and its rows.
- **`$through`, the link row.** Read in a nested `select` or `include` (`true`, or
  `{ select }` of its scalars); filter beside the target's conditions in `some`,
  `none`, `every` and a nested `where`, both holding on one link and its target;
  write on `connect`, `create`, `connectOrCreate` and `set`. `include:
  { parents: true }` still returns target rows only. A link that exists takes
  the stated columns and keeps the others. Refused on a string `.through()`, on a
  `recurse` walk, and for relations inside it. A required column with no default
  makes `$through` required on those verbs.
- **A governed walk reads its tenant's links.** With `permissions({ tenant })`, a
  junction model whose two foreign keys both hold the tenant's field is bound at
  each hop of a positive test. A tenant column outside those keys is not bound: a
  link may disagree with the rows it joins, and a bound would change a rule's
  answer. Measured on PGlite, 40 organizations of 30 teams: 109,070 → 94 link rows
  read, same answers. That is rows read, not time.

### Changed

- **Applying `softDelete` (or any `deletion`) to a junction model is refused** when
  it is applied: a tombstoned link hops still follow would be wrong.
- `$through` is refused where an extension would hide or judge what it reads or
  writes (`rows`, a read gate on a named field, verbs, a stamp, a write hook).
  `defaultOmit` is honoured on `$through: true`.
- **Studio: the schema diagram lays itself out by what joins what.** Models
  that join each other stand together as a group, with more room between
  groups than inside one, and the groups joined most sit side by side, on a
  sheet about as wide as a screen. A model many others point to (a `user`, an
  `organization`) no longer pulls the whole schema into one group or one tall
  column, and lines run level where they can. On a 58-model schema the sheet
  goes from 2,280 × 13,332 px to 6,480 × 4,883 px and the mean line from 4,281
  to 1,376 px. A project that already has a kept layout keeps it until **Reset
  layout**.

### Fixed

- **Studio: a line between two cards one above the other** brackets them on
  their right, rather than crossing the card it leaves.
- **Studio: the diagram opens on its cards.** A kept layout far from the
  computed one opened on an empty canvas until **Fit the schema**; the view now
  follows the cards when the kept layout is read and on **Reset layout**.

## 1.11.0 — 2026-11-03

Fixes from a review of every change since 1.4.2, two API names made
single, and code nothing used removed.

### Breaking

- **`rows.confine` replaces `rows.bound`** in an extension's `rows`.
  `bound` named two things: a control set once per client
  (`controls.<name>.bound`) and the `where` every row of a layer's
  whole-table sets holds. The second is now `confine`. A definition still
  writing `rows.bound` fails at `$extends`, naming `rows.confine`, rather
  than losing its confinement. `permissions({ tenant })` is unchanged.
- **`ordering(config).keys` and `.methods` are removed.** They were the
  1.7 form, superseded in 1.8 by applying `ordering(config)` once, in any
  order with the other extensions.

### Fixed

- **An extension's update stamp writes its own fields only.** With a
  `data` stamp on updates (an `updatedBy`, say), the stamp's admission
  generated `updatedAt()` again: a `move` or `rekey` refreshed the
  timestamp ordering keeps as stored (1.9.1), and an `update` that gave
  `updatedAt` a value had it replaced by the current time. Given none, an
  update still generates it.
- **A client built with `$extends` can be exported from a file compiled
  with `declaration: true`.** With `ordering`, `softDelete`, `permissions`
  or `on` applied, its declaration failed (TS4023, TS2742, or TS7056 for a
  type too long to write), or spelled every delegate out: 1.2 MB for one
  ordered model, 4.3 MB with soft delete. It now names
  `VibORMClient<…>`: 8 KB ordered, 10 KB with soft delete, 51 KB with
  all four. The package exports the type names those declarations use.
- **`move`, `restore` and `purge` type a selected `$access`.** They
  returned it but typed their result without it; they now type it as the
  operation they delegate to does, nested selections included.
- **`move` refuses misspelled keys beside real ones in TypeScript**, in
  `where`, `after`/`before`, `data` and `to`, as the runtime already did.
- **`ordering()` refuses a misspelled `key` or `within` field in
  TypeScript**, as it refused a misspelled model.
- **`viborm/ordering`'s published declaration compiles with
  `skipLibCheck: false`.** It failed with TS2536; 1.10.0's failed twice.

### Removed

- The adapters' `like`, `notLike`, `ilike` and `notIlike` operators, which
  nothing called. Text filters use `containsText`, `startsWithText`,
  `endsWithText` and `insensitiveText`.

## 1.10.0 — 2026-11-03

Recursive lists stop scanning their table once per row, and two documented
opt-ins let an application state what only its data knows: that a walk is
short (`fewRows`, in a select) or selective (`selective`, in a filter or a
policy rule).

### Performance

- **A list's `recurse` select no longer scans its table once per row to
  order its edges.** Reading a recursive relation (`parent: { recurse: {
  depth: false }, select: { … } }`: each document's folder chain), each
  listed row joined the rows its walk reached back to their table only to
  order them; PostgreSQL, which guesses ten rows a level of a recursive
  walk, could scan the whole table for every listed row to do it. An
  order of key columns alone (the default) is now read from the walk
  itself. PostgreSQL 18: 1,040 rows of a 5,000-row tree with their
  ancestors 255 → 133 ms, a governed 100-row page of a 10,000-row tree
  11.8 → 6.8 ms, 5,000 rows with large ancestor documents 1.27 s → 680 ms;
  PGlite pages about 2× faster. A caller's own sibling order (`orderBy` on
  a non-key field, a relation, a count) reads as before. The values are
  unchanged.

### Added

- **`recurse: { selective: true }`: a walk you state is few is computed once
  per statement.** Inside a policy's repeated rules, a recursive walk such as
  "the teams the actor belongs to, through their subteams" (`children: {
  recurse: { depth: false, selective: true }, some: { members: { some: {
  userId: { actor: "userId" } } } } }`) was walked again for every grant row
  each rule read. Stated `selective`, it is read back once from the actor's
  rows wherever every body reading it is already computed over its whole
  table. Measured on a 40-model production policy at 500 organizations
  (PostgreSQL 18): opening a page 2.0 → 0.8 ms with `tenant` (1.4 s → 89 ms
  without). Anywhere else (a body read by one row's key, a unique read, a
  keyed write, SQLite's keyed reads) the walk stays in place. Nothing is
  guessed: without the option every statement is the one 1.9.1 sent.
- **`recurse: { fewRows: true }`: a recursive select whose walks are short
  reads its rows by key on PostgreSQL.** State it on a `recurse` in
  `select`/`include` when each row's walk reaches few rows of its table (a
  document's folder chain, a category's ancestors). On every PostgreSQL
  driver each reached row is then read by its primary key instead of
  joining the table to the walk, which may scan the whole table for every
  listed row. PostgreSQL 18: 1,040 rows of a
  5,000-row tree with their ancestors 129 → 13 ms, all 5,000 558 → 68 ms,
  a governed 100-row page of a 10,000-row tree 6.3 → 1.7 ms; PGlite lists
  4–20× faster. On a walk that reaches most of its table it is slower (the
  9,999 descendants of one root 1.21×), so it is never guessed. SQLite, D1
  and MySQL accept it and ignore it. The values are the same either way;
  unstated, the statement is unchanged. `where` filters do not take it.

## 1.9.1 — 2026-11-02

### Fixed

- **An upsert is one `INSERT … ON CONFLICT` again under `ordering()`.**
  A client with any extension writing values (a `data` stamp, the
  ordering key's append) took the emulated upsert on **every** model, the
  ones the extension never writes too: a locating read, then the INSERT or
  the UPDATE, then a read (3–5 statements, in a transaction). An upsert now
  folds into one statement wherever it did without the extension, and on
  an ordered model too: its appended key is computed in the INSERT, as a
  create's is. A model whose extension writes a value the call admits (a
  stamped constant, an update stamp) keeps the emulated path, so that
  value is still admitted only by the arm that writes it. MySQL, which
  has no `RETURNING`, never folds and is unchanged.
- **Ordering's own writes leave `updatedAt()` as stored.** A `move`
  refreshed the moved row's `updatedAt()` fields, and a respace (`rekey`,
  or a move whose gap was used up) every row of the list, rows nobody
  edited included: a row placed elsewhere is not a row changed. `move`,
  `rekey` and respacing now leave such fields out of their UPDATE, unless
  a move's `data` writes one (a field `data` gives `undefined` is left
  out, as in any update), and a model's `verbs` do not judge them as
  written. An app that kept the date
  by locking and reading the row before `move` can drop that read.
- **An anchor's other fields work on every move path.** `after: { id,
  groupId }` was accepted where the move is one statement, but a move that
  reads first (MySQL, a used-up gap, a row already in place) passed the
  whole anchor as a `cursor` and failed (`V4001 cursor.groupId: Unknown
  key`). That path now reads the anchor by all it states (`NotFoundError`
  where it no longer holds them), then its neighbours from the anchor's own
  key; an anchor that changes list between the two reads is read again, not
  replaced by the row after it. On that path the condition holds when the
  anchor is read, not inside the UPDATE.
- **A move next to an anchor named by a nullable field lands next to it.**
  The one-statement move told the anchor and the moved row apart from the
  other members by the fields their selectors name; a member holding `NULL`
  in one of them dropped out of the neighbours, and the row could land past
  them (an anchor `{ due, columnId }` among rows without `due`).
- **Tied keys in a model of one list (or a `first` / `last` move) never
  write a `NULL` key.** The one-statement move's guard lost its parentheses
  (`AND` over `OR`): where its key could not be computed between two tied
  keys, it wrote `NULL` (`NotNullConstraintError`) instead of respacing.
  Since 1.7.0.
- **A model with a column named `k`, `nk`, `i0` or `w0` can be respaced.**
  Respacing's joined table named its columns so; under a write hook (its
  `RETURNING`) PostgreSQL refused the column as ambiguous. They are now
  named as no schema identifier can be.

### Changed

Three names that said less than they meant, from an audit of the API added
since 1.6.0. Each former spelling still works; the docs and the type
comments use the new one.

- **`softDelete({ actorId })`**, formerly `actor`: the value a delete writes
  into `deletedBy`, fixed per client. `actor` is what `permissions` calls
  the request's actor schema, a different thing. Giving both is refused.
- **`ordering({ models: { card: { key, within } } })`**, as `softDelete`
  and `permissions` take their models. `ordering({ card: … })` still works.
- **`isKeyFormat(value)`**, formerly `isKey`: whether a value is written as
  a key, as every key a list holds is. `orderingKey` also refuses a write
  setting a key of 10^8 or more, so a value `isKeyFormat` accepts may still
  be refused as written data.

## 1.9.0 — 2026-11-02

A policy declares the tenant its calls stay in, and its cost stops growing
with every other tenant of the database.

### Added

- **`permissions({ tenant: { field, actor, except? } })`.** Inside the
  policy's own rules, on every model with the scalar `field` (but the ones
  `except` names), a set computed over a whole table holds only the rows
  whose `field` is the actor's `actor` path, where a positive test reads
  it: a body the statement repeats, and, on a driver that bounds relations
  per statement (Neki), a walk computed as a set. Without it, those sets
  read every tenant's rows: "the teams the actor belongs to", "the grants
  that name them", "the documents they may read". Measured on a 40-model
  production policy at 500 organizations of 60 members (PostgreSQL 18):
  the sidebar's read 1,152 → 11 ms, a document list 7.8 s → 200 ms, a team
  list 8.4 s → 124 ms, opening a page 1,013 → 5 ms; at 5 organizations,
  unchanged. Nothing else reads differently: relations a call reads, a
  field's read gate, other extensions' predicates. Where every row of such a model a rule reads is
  the actor's tenant's, the policy answers what it answered; where one is
  not, `tenant` only takes access away: what a negative test (`none`,
  `every`, `isNot`, `NOT`) reads, or ranges over, is never bounded.
  Checked when the policy is applied: `actor` a path of the actor schema
  (also in its type), `field` a scalar of some model, each `except` a
  model holding it.
- **`move({ where, after | before | first | last | key | to, data })`**:
  `data` writes other fields in the same UPDATE as the key, judged as an
  update writing them. With one order for the whole table (no `within`), a
  Kanban grouped by any field changes a card's column and its place in one
  statement. `data` writes the model's own fields: never the key, a `within`
  field nor a relation.
- **`rows.bound`**, the capability `tenant` is built on: per model, a
  `where` of its own columns every row of a set an extension's own
  predicates compute over a whole table holds, where a positive test reads
  it. Any extension may
  state one; without it, nothing changes.

### Fixed

- **A key with `.default("")` and `orderingKey`**, the documented adoption
  path: a create through `ordering` that left the key out was refused, its
  default `""` validated before the append replaced it. A field an
  extension's stamp writes, and the caller leaves out, now takes neither
  its default nor its validator: the stamp's value is the one written.

### Changed

- **A default its field's own validator (`.schema()`) refuses is no longer
  refused when the schema is checked (`F004`) or pushed (its DDL)**, as long
  as it has the field's type: it is validated where a create takes it, and
  refused there, as before. One of the wrong type is still `F004`.

## 1.8.0 — 2026-11-02

Soft delete and ordering are one `$extends` each, applied in any order with
permissions, `on`, the cache, `defaultOmit` and your own extensions. Soft
delete gains `purge` and `purgeMany`; `move` no longer reveals a hidden
anchor; a MySQL soft delete takes one statement fewer.

### Changed

- **The chain no longer refuses `rows` or `defaultOmit` after an extension
  with methods or model-mapped `query` handlers.** Every method already runs
  through the whole chain of the client it is called on; the rule only ever
  protected types, so it is now TypeScript's alone: `rows` or `defaultOmit`
  after a client or model factory that takes a typed argument types as
  `never`. A factory that takes its delegate as `never` (or `unknown`, or no
  argument) reads nothing typed at its step and may be followed by anything.
  The two `ClientInitializationError`s ("declares rows, which cannot
  follow…", "The default omit extension cannot follow…") are gone.
- **`softDelete(config)`** is one definition: `db.$extends(softDelete(c))`
  composes with `permissions` in either order, and `defaultOmit` may follow
  it. `restore` (and `purge`) type their result from the client they are
  called on, so a later `rows` step types a to-one relation it can hide as
  `| null` and a later `defaultOmit` drops its fields. `softDelete(c).rows`
  and `.methods` still work, for chains written before.
- **`ordering(config)`** is one definition too; `move`'s result is typed from
  the client it is called on. `ordering(c).keys` and `.methods` still work.
- **`rekey` (and a move's respacing) is an `updateMany` through the client**,
  no longer a raw UPDATE: rows, permissions, write hooks, `updatedAt` and the
  cache apply as to any update, whichever order the extensions came in. It
  writes only the members the caller may update, each with a short key
  between the keys of the other members around it, so whoever sees the
  whole list reads it in the order it had (1.7.0 rewrote whole lists,
  hidden members included). With `orderBy`, the caller's members are
  re-sorted among the places they held. A member moved meanwhile keeps the
  key its writer gave it. It is one statement on every database (1.7.0
  read the lists first, and MySQL wrote a `CASE` arm per member): the
  UPDATE ranks the members in a derived table it joins.
- A soft delete behind `restrict` children on MySQL sends 4 statements, not
  5: the lock before the live-child check is the capture of the rows' keys,
  and the write no longer locks them again. PostgreSQL keeps its 3 (lock,
  check, `UPDATE … RETURNING`), in the same order; a PostgreSQL delete whose
  result RETURNING cannot carry (a relation `include`) also goes from 5 to 4.

### Added

- **`purge` and `purgeMany`** on soft-deleted models: tombstones only,
  deleted physically. A live row is never purged (`purge` of one is
  `NotFoundError`). `mode: "hard"` keeps working.
- **`DelegateOperationResult<Self, Operation, Args>`**: a model method
  declared with a `this` parameter types its result from the delegate it is
  called on, after every extension applied later (computed `result` fields
  included; `unknown` when called off its delegate).

### Fixed

- **Ordering: `move` was an existence oracle under `rows`.** Its one UPDATE
  read the anchor and neighbours from the table, so `move({ after: { id } })`
  succeeded for a hidden row and failed for a missing one, and the key it
  wrote showed whether a list held hidden members. Its subqueries now take
  the caller's row filters, as every read of the engine does (a `RowsOf`
  node the operation settles): still one statement, a hidden anchor is a
  `NotFoundError` as a missing one is, and the key depends on visible rows
  alone.
- **Soft delete checks its marker when applied.** A `deletedAt` that is not
  a nullable `DateTime` is a `ClientInitializationError` naming the field; a
  string marker was accepted and failed at the first delete, a required one
  was refused with an unclear message.

### Documentation

- Soft delete: indexes for the marker (partial indexes over live rows on
  PostgreSQL and SQLite, the marker in composite indexes on MySQL).

## 1.7.0 — 2026-11-01

`viborm/ordering`: the members of a list (cards in kanban columns) in the
order you choose, read back in that order, appended by their INSERT and
moved by one UPDATE that computes the new key. On MySQL, an `update` takes
one statement fewer.

### Added

- **`viborm/ordering`**: user-defined order for the members of a list
  (cards in kanban columns), `ordering({ card: { key: "rank", within:
  ["columnId"] } })(client)`.
  - Keys are decimal fractional keys: digit strings, so they sort the same
    under every collation that orders digits as digits (letters do not:
    Czech `ch`, Danish `aa`; measured on 89 ICU locales). No column
    collation, no migration.
  - Reads of an ordered model without `orderBy` come back in list order, at
    the root and in to-many relation reads at any depth.
  - A row created without its key goes last of its list, on every create
    path (nested creates, `createMany` in array order, `upsert`,
    `connectOrCreate`). The INSERT computes the key from the list's last
    key: no read first, on PostgreSQL, SQLite, libSQL, PGlite and D1. On
    MySQL, where that statement deadlocks under concurrent appends, a
    plain read of the last key comes first.
  - `move({ where, after | before | first | last | to })` is one `update`
    through the client (permissions, soft delete, `updatedAt`, write hooks
    apply), the new key computed by the UPDATE from the keys around the
    row's place: one statement within a list, two into another, on
    PostgreSQL, SQLite, libSQL and D1 (MySQL reads the neighbours first).
    The key alone is written where the row stays in its list. It respaces a
    list by itself when a gap is used up or neighbours tie.
    `move({ where, key, to? })` writes a key the caller computed with
    `keyBetween`, reading nothing: one `update`.
  - `rekey({ where, orderBy })` respaces whole lists, hidden members
    included, in one statement (more where the driver bounds a statement's
    values), the lists named through the caller's view. It is how an
    existing table adopts the extension: the key field may default to a
    literal (`s.string().default("")`).
  - `orderingKey`, a validator for the key field (keys below 10^8, so an
    append always fits); `isKey` tells whether a value is a key.
- **The `order` extension capability**: `order: { models: { card: [{ rank:
  "asc" }] } }` gives a model the order its reads take when the caller gives
  no `orderBy`: root `findMany`/`findFirst`, to-many relation reads at any
  depth, and paged `count`/`aggregate` windows. An explicit `orderBy`
  replaces it; cached reads are keyed on it.
- On MySQL, an `update` reads its result back with the read that confirms
  its write: 3 statements instead of 4 (lock, write, read).
- A model method factory receives the client scope after its delegate:
  `model: { post(delegate, scope) { … } }`, the same scope a client factory
  receives.

## 1.6.0 — 2026-10-30

VibORM Studio: the schema as a diagram, and the rows to browse and edit
through your own client, in a new package, `@viborm/studio`. And `viborm/on`:
hooks that run after a write commits, root and nested writes alike.

### Added

- **`npx @viborm/studio`**, at this release's version (it requires `viborm`
  `~1.6.0`). It finds the project's config by itself: `viborm.config.*` in
  the working directory or a parent up to the repository root, else a file
  below that imports `defineConfig` from `"viborm/config"`. It serves a local
  app on `127.0.0.1:5577`:
  - the schema as an ERD: columns with their types, nullability, primary and
    unique keys; one-to-one, one-to-many, many-to-many and polymorphic
    relations in crow's foot notation; a clicked model or relation lights up
    what it reaches; find a model; export as PNG or SVG; cards kept where you
    move them; an icon for each model, guessed from its name (some 1,300
    words for 171 icons, compound and generic words read as such) or its
    shape, measured on 2,384 names from open-source schemas;
  - each model's rows: paging, search, filters of nested AND/OR/NOT groups (through relations,
    values picked by type), sorting, columns hidden, moved, resized and
    pinned, related rows opened under their row (polymorphic relations
    included), CSV and JSON export of what a filter reaches;
  - saved views: a table's filter, search, order, page size and columns,
    named, given an icon and listed in the sidebar, kept with the diagram's layout by the
    studio per project (`~/.viborm/studio`);
  - editing through the client: cells in place with an editor of their type
    (switch, calendar, time, select), a row drawer, a foreign-key picker,
    related rows linked and unlinked through nested writes, polymorphic
    relations included;
  - changes stacked, not written as you edit: reviewed, dropped, or saved
    together in one transaction of the client, all or none, a refused one
    named with the client's own message;
  - an "Aa" toggle that ignores case in search and text conditions;
  - a query page: a read built with pickers (conditions, order, page,
    columns, related rows; counts, sums, averages and extremes, per group),
    run through the client as it is built, with its rows (related rows open
    under their row), the SQL it ran, its trace (the instrumentation's spans
    on a waterfall, database time against VibORM time) and the call to write
    in the application;
  - a banner when the database differs from the schema: what `viborm push`
    would change (a dry run) and its SQL, red when it would lose data;
  - ⌘K to go to a model, a view or a row by its key; ⌘S saves, ⌘Z undoes.

  It watches the config and every project file it imports: a saved schema
  reloads the page, a broken one keeps the previous schema and says why.
  `--readonly` refuses every write. The server answers only `127.0.0.1` and
  its own page. `viborm` carries none of the studio: it adds no runtime
  entry, bundle or dependency to `viborm`.

- **`viborm/on`: hooks that run after a write commits.** Name a model and what
  happened to its rows (`create`, `update`, `delete`), and VibORM calls your
  function after the commit, with the rows as the write left them (as they
  were before, for a delete):

  ```ts
  import { on } from "viborm/on";

  const db = base.$extends(on({
    user: { update: (rows, { certainty }) => syncToMyOtherDatabase(rows) },
  }));
  ```

  - Every write calls them: `create`, `createMany`, `update`, `updateMany`,
    `upsert` (its arm decides `create` or `update`), `delete`, `deleteMany`,
    and every nested write of the same kinds, with the nested model's rows
    (a nested `connect` or `disconnect` is an `update` of the row whose
    foreign key moved). A soft delete is an `update` of the marker.
  - Inside a transaction, hooks wait for the outermost commit and are dropped
    on rollback, savepoints included; `$transaction([...])` runs them after the
    commit, member by member. Each hook receives `certainty`
    (`"committed"` or `"may-have-committed"`).
  - VibORM awaits what a hook returns before the write resolves: return the
    promise to wait for it, or pass it to `ctx.waitUntil()` yourself. A
    failing hook never fails its write: the write committed and resolves, and
    the failure goes to `on(hooks, { onError })` as a `QueryError` whose
    `meta.commitCertainty` says it committed and whose `cause` is the hook's
    error (to `console.error` without `onError`). A retry never writes twice
    because of a hook.
  - A write no hook concerns runs exactly as before. One a hook concerns
    returns whole rows through its own `RETURNING` (an upsert stays one
    atomic `INSERT … ON CONFLICT`, which reports its arm through `xmax = 0`
    on PostgreSQL and a probe of its key in the same unit on SQLite); on
    MySQL, a `createMany`, `updateMany` or `deleteMany` it concerns reads its
    rows in the same transaction (see the docs' cost table).
  - Many-to-many links, database cascades and raw SQL call no hook.

### Fixed

- **`createMany({ skipDuplicates: true, select })` without `RETURNING`
  (MySQL)** inserted each row without skipping duplicates, so a duplicate
  failed with a unique-constraint error instead of being skipped. It now skips
  it, counts only the rows inserted and returns only those.
- **PostgreSQL `push` removing an enum value no longer fails on a CHECK
  constraint of its column (#85).** A CHECK you added by hand that compares
  the column to a value (`CHECK ("kind" <> 'a' OR "note" IS NOT NULL)`) made
  the type replacement fail with SQLSTATE 42883. Push now reads the CHECK
  constraints on the columns it converts, drops them before the conversion
  and adds them back, under the same name and definition (`NOT VALID` kept),
  once the column is the enum again, in the same transaction; the preview
  shows both statements and its consent covers them. A CHECK naming the value
  being removed is refused while planning, naming the constraint. `generate`
  cannot see CHECKs (it reads no database), so a generated migration does not
  carry them: drop such a constraint around it by hand.

### Changed

- **MySQL: fewer statements for writes that return rows without `RETURNING`.**
  `createMany({ select })` whose rows all carry their keys inserts them in one
  statement and reads them back in one (it was one INSERT per row);
  `delete` and `deleteMany({ select })` with a scalar `select` naming the key
  lock and read their rows in one `SELECT … FOR UPDATE` (it was a key capture
  then a read).
- **`mode: "insensitive"` ignores letter case the way the database does.** It
  used to fold `A`-`Z` only, identically everywhere, with a `TRANSLATE` on
  PostgreSQL and 26 nested `REPLACE` calls on MySQL. It now uses each
  database's own case folding:
  - PostgreSQL: `ILIKE` for `contains`/`startsWith`/`endsWith`, on the bare
    column so a trigram index serves it, and `LOWER(column) = LOWER(value)`
    for equality, `in`, `not` and ranges;
  - MySQL: `LOWER` on both sides, compared as bytes;
  - SQLite, libSQL, D1: `lower`, as before.

  **Results can differ between databases for non-ASCII letters.** `"école"`
  now matches `"École"` on MySQL and on PostgreSQL with a libc or ICU locale
  (the `initdb` default). It still doesn't on SQLite (whose `lower()` folds
  `A`-`Z` only) or on a `C`-locale PostgreSQL such as PGlite. Accents are
  never folded: `"ecole"` matches `"École"` nowhere. JSON-path string filters
  and field references follow the same rule.
- **PostgreSQL binds a plain search string as one escaped pattern.**
  `contains`, `startsWith` and `endsWith` with a string escape `%`, `_` and
  `\` before binding (`"title" LIKE $1`, `$1 = '%50\%%'`) instead of
  escaping it in SQL with three nested `REPLACE` calls. A column or JSON-path
  operand is still escaped by the server.

## 1.5.1 — 2026-10-26

A `reset()` on a PlanetScale Postgres (Neki) production branch failed every
time, as a bare, redacted `V2001 { driver, operation: "transaction" }`; this
release fixes it, and the four gaps that hid its cause.

### Fixed

- **Migrations run on every PlanetScale Neki router.** Some Neki routers
  (`checkTaint`) refuse to plan any statement against any relation once its
  transaction changed the schema: `NK013`, "[817] Planning against relation
  public._viborm_migration_log is unavailable: earlier DDL in this
  transaction is not reflected in the router's schema view". `reset()` ran
  its drops, then wrote its ledger row in the same transaction, and failed
  there; `apply()`, `down()`, `resolve({ outcome: "retry" })` and `push()`
  wrote their ledger rows and marker after their schema changes the same
  way. Another branch of the same database, whose router does not refuse,
  passed. Every migration command on Neki now runs stepwise: no
  transaction, each statement committed alone, each step's ledger record and
  the marker move in statements of their own. A command stopped part way
  leaves its attempt open, and the next `apply()` (or `reset()`, from its
  stored plan) resumes it from what did not commit. A created table's index
  statement is now proven against its own index rather than one whose name
  it extends (`by_email` for `by_email_b`), which a stepwise run would
  otherwise have skipped (states generated before 1.5.1 keep the probe they
  were generated with; a wrongly skipped index fails the state's destination
  proof before the marker moves).
- **Migration commands honour their client's `diagnostics`.** A client
  extended with `instrumentation({ diagnostics })` disclosed provider text and
  SQL for its own operations, but `createMigrationClient(client)` runs its
  statements through `$driver`, which carried none of it: a migration failure
  stayed redacted, a `lock_timeout` in `reset()` included. Every statement of
  a migration's session now discloses as its client's `diagnostics` allow
  (only those: the client's observers and statement transforms do not reach
  migration SQL), a `MigrationError` keeps the disclosure of the failure it
  wraps, and with `includeSql` a refused statement is in its `meta.query`.
  Drivers that run migrations without a session (Neon HTTP) are unchanged.
  Direct `$driver` calls are unchanged too: the driver API has no client.
- **A provider's own SQLSTATE class is kept.** `meta.providerCode` kept a
  five-character code only when its class was one of the SQL standard's, so
  Neki's `NK013` or `NK316` (and any `RAISE … USING ERRCODE`) became a bare
  `V2001` with no code. Any `[0-9A-Z]{5}` code is now kept as `providerCode`
  (`providerSqlState` still admits only standard classes), and a migration
  statement Neki refuses is the located `MigrationError` V11001 a refusal is,
  rather than an unexplained transport failure.
- **A PostgreSQL connection dropped under a statement is a `ConnectionError`.**
  node-postgres reports it ("Connection terminated unexpectedly", then "Client
  has encountered a connection error and is not queryable") without a code, so
  it read as a refused query (`V2001`). It is now a retryable
  `ConnectionError` V1001 (`CONNECTION_FAILED`), like `ECONNRESET`, so a
  caller can tell "retry" from "the database refused".
- **Migration failures say where they happened.** A failure inside `reset()`
  carried only `{ driver, operation }`. Every dispatched statement's failure
  now names its `step` (`apply`, `down`, `resolve`, `reset-clear`,
  `reset-replay`), `stateId`, `statementIndex`, `strategy` (its boundary),
  `operationId` and `dispatchId`: reset's replay names its edge, and reset's
  clear statements are located (and, refused, are a `MigrationError` V11001
  like any dispatch). A failure outside any statement (a commit, a lock wait)
  keeps its class and code and names its `step`, and inside an `apply` or
  `reset` transaction its `strategy` and `stateId`.

## 1.5.0 — 2026-10-25

### Changed

- **Snapshot deltas address named collections by name, so inserting a table,
  column or enum value mid-list stores one change.** The incremental snapshots
  of 1.4.0 paired array elements by position: inserting a table in the middle
  of a schema rewrote every table after it, field by field. A one-table
  migration of a 59-table schema stored a 68,588-byte delta (795 changes, 78%
  of the full snapshot); the same migration now stores 1,802 bytes, one
  `insert`. Tables, columns, indexes, foreign keys, unique constraints, enums,
  enum values and column lists are matched by name; the elements that keep
  their order are edited in place, the others removed and inserted where they
  land. Generation writes the new `snapshot-delta-2` format, with an `insert`
  change and removals at any array index, and keeps whichever of the keyed and
  the positional encoding is smaller, so no delta grows. Existing deltas are
  never rewritten: their bytes are their address and their states' ids.

### Upgrade order

- **Upgrade every reader of an estate before generating with 1.5.0.** VibORM
  1.5.0 reads the `snapshot-delta-1` artifacts of 1.4.x, but 1.4.x refuses a
  `snapshot-delta-2` one, with `MIGRATION_INVALID_ESTATE` ("snapshot delta
  format or changes is invalid") from `check()`, `apply()` and the other
  commands that load the estate; it never misreads a schema. Every machine
  that loads the estate (CI, deploys, Durable Objects that apply tenant
  schemas) needs 1.5.0 before a state is generated with it. A later format
  is refused by name, as written by a newer VibORM.

## 1.4.3 — 2026-10-25

### Fixed

- **`reset()` works on a database whose marker this estate does not hold.**
  After an estate was replaced by a fresh history (a new root, no shared
  states), a database still carrying the old marker (`status().markerState`
  `"unknown"`, or `"ahead"`) could not be reset: `reset({ dryRun: true })`
  returned a plan, but `reset()` refused with `MigrationError` V11022, "A
  selected state is missing its authenticated snapshot"
  (`MIGRATION_CORRUPTION`), though nothing was corrupt. It asked the estate
  for the marker's own snapshot, for checks that run on the replay's states;
  a marker the estate does not hold now contributes none, as in the dry run,
  and the clear drops the live inventory as planned. A reset of such a marker
  that was interrupted also resumes: its plan's source (the marker's own
  revision and snapshot hash) is proved against the live marker, not looked
  up in the estate.

## 1.4.2 — 2026-10-25

Two D1 and Neon HTTP bugs older than 1.4.0, left open by its adversarial
review.

### Fixed

- **On D1 and Neon HTTP, a `connect` sees the earlier writes of its own
  call.** A nested write's lookups read outside the batch its writes are
  queued in, and a `connect` whose target sits behind a junction or holds the
  key itself was never ordered behind them: one by a unique an earlier nested
  `update` rewrote linked the row that held it before (`items: { update: …
  code: "x" … }, liked: { connect: { code: "x" } }` linked the old row), and
  one of a row an earlier nested `delete` removed failed on the foreign key
  instead of as a missing target. Such a lookup now reads behind those
  writes, as it does on every other driver; the order a collection checks its
  targets in before its clears is unchanged.
- **On D1, `deleteMany` counts the rows it deleted, and a `delete` that
  answers a relation succeeds.** D1's affected-row count also counts the rows
  a foreign key's cascade changed, so `deleteMany` over rows with
  many-to-many links returned their links in its `count` (2 posts with 2 tags
  each: 6), and a `delete` with an `include` failed with `TransactionError`
  ("selected-row cardinality changed") after deleting the row. Those
  statements now count their own rows (`RETURNING 1`); `SQLiteAdapter` takes
  `countsCascadedChanges` for a transport that counts like D1.

## 1.4.1 — 2026-10-24

Fixes found by two rounds of adversarial review of 1.4.0, and the 1.4.0
behaviour changes its notes left out.

### Changed

- **`findUnique` batching is opt-in: `createClient({ findUniqueBatching: true
  })`.** In 1.4.0 the `findUnique` calls of one tick always shared one read,
  and that read ran in the async context of the first call of the tick, on
  any client. A driver that picks its database or session from
  `AsyncLocalStorage` (a per-request tenant router) answered every call of
  the batch from the first request's tenant, and the statement was traced
  under the first request's span. With the option on, a batch's read now runs
  in its own first call's context (never another client's), but calls of
  different requests on one client still share it: turn it on where nothing
  below the client reads the caller's async context. A failed shared read
  that every call recovers from by running alone no longer logs an error.

### Fixed

- **A unique `where` holding `null` no longer writes every row it matches.**
  A unique index admits any number of NULLs, so `delete({ where: { code: null
  } })` on a nullable `.unique()` field, or an `update` by a compound selector
  with a `null` member, deleted or updated every row holding that NULL (since
  1.0; 1.4.0 added the nested-write `update` to the calls that did). A unique
  selector member is now never `null`, as in Prisma: the types refuse it, and
  validation refuses it with a `ValidationError` before any statement, in
  `findUnique`, `update`, `delete`, `upsert`, cursors, every nested target and
  the permissions extension's `can`/`assert`, also beside another selector
  (`{ id: 1, code: null }`). Address rows by a NULL with `findFirst`,
  `updateMany` or `deleteMany`.
- **A `findUnique` on the originating client inside its own callback
  transaction no longer hangs the client.** On drivers that run a callback
  transaction on their single connection (SQLite3, PGlite, local libSQL, Bun
  SQLite), that call is refused with a `TransactionError`, as it was in
  1.3.3; in 1.4.0, joined to a `findUnique` issued outside the transaction in
  the same tick, its shared read waited behind the transaction that waited for
  it, and every later call on the client waited too.
- **A large to-many `connect` or `set` is no longer quadratic in its
  targets.** 1.4.0 matched the rows of the shared target read to each target
  by scanning them all; 8,000 targets took 8.6 s (24 s where the targets hold
  the key), against 5.0 s and 11.8 s in 1.3.3. They are now matched through an
  index: 4.9 s either way.
- **On D1 and Neon HTTP, a to-many `connect` or `set` sends a few
  statements, not two per target.** 1.4.0 read a nested write's lookups
  ahead in one batch, one statement each, and the targets read that way
  were never grouped: 260 targets sent 261 SELECTs and 260 INSERTs (D1
  counts every statement of a batch). Lookups of one model that pin a unique
  key now share one statement per bind budget, and their junction links one
  INSERT per bind budget: the same call sends 14 statements. Round trips are
  unchanged.
- **A statement queued on a single-connection driver runs in its own call's
  async context.** SQLite3, PGlite, local libSQL and Bun SQLite run one
  statement at a time, and the statements of concurrent calls wait behind
  each other. The queue ran each waiting statement in the async context of
  the call that drained it (since 1.0), so a driver that picks its database
  from `AsyncLocalStorage` could answer one request from another's, and a
  statement's span could land in another request's trace.
- **A created row's `now()` and `updatedAt()` fields hold the same instant.**
  Each generator read the clock on its own, so `createdAt` and `updatedAt`
  could differ by a millisecond. Every generator of one call's admission now
  reads one instant.
- **A libSQL client opened on `databaseUrl: ":memory:"` serializes its
  transactions** like `file::memory:`: a call on the originating client
  inside a callback transaction is refused with `TransactionError` instead of
  reaching another connection that has no tables.
- **Without async context (a browser, Workers without `nodejs_compat`), a
  batched `findUnique` no longer joins a batch while a transaction holds the
  connection**, which made a misused call wait out the queue bound twice.
- **`ExtensionContributionState` takes six type arguments again.** 1.4.0
  added a seventh (`Result`) without a default; it now defaults to no result
  fields.

### 1.4.0 changes its notes did not list

- **A nested write's returned row does not show what a trigger changed.** A
  `create` or `update` with nested relation writes and no relation in its
  result returns the row its own INSERT or UPDATE answered; a trigger that
  later changes that row (a counter a child's INSERT bumps) is in the
  database but not in the returned object. Add an `include` or re-read the row
  where a trigger maintains it.
- **`findUnique` waits one tick before it runs**, to share a read with the
  other `findUnique` calls of the same tick. A write issued after it in the
  same tick (`Promise.all([findUnique, update])`) can run first; await the read
  where the order matters.
- **The `undefined` bulk-where refusal (V4001) does not cover a to-one
  relation filter.** `deleteMany({ where: { author: { is: { id: undefined } }
  } })` asks that an author exists, which on a required relation is every row,
  and is not refused (as the compatibility page states).
- **An estate regenerated on 1.4.0 gets new state ids.** A state lost from a
  1.3.3 history and generated again on 1.4.0 is stored as a delta, so its id
  differs from the lost one; regenerate lost states with the version that
  wrote them.

## 1.4.0 — 2026-10-24

Fewer round trips, permission reads D1 can run, faster `distinct` and
junction filters, `$extends({ result })` computed fields, bulk writes that
refuse a `where` emptied by `undefined`, and incremental migration snapshots.
Measurements are in `benchmarks/perf-1.4.0.md`.

### Changed

- **A to-many `connect` or `set` whose targets hold the foreign key rewrites
  them in one UPDATE.** Connecting or setting a user's `posts` sent one
  `UPDATE … WHERE id = ?` per post; the posts of one call now share one
  `UPDATE` naming them all (`= ANY(…)` on PostgreSQL, `IN (…)` elsewhere; one
  per bind budget), on PostgreSQL, MySQL, SQLite and libSQL. A row policy
  judging the rows it produces judges each in that statement, and refuses the
  write as before. D1 and Neon HTTP already sent these UPDATEs in one batch.
- **On D1 and Neon HTTP, a nested write's planning reads go in one batch.** The
  reads that decide the plan (the root row, a `connect` or `set` target, an
  `upsert` probe) were sent one at a time before the write's batch; the ones
  that answer alike wherever they run now share one native batch of reads. An
  `update` with a to-many `connect`, `set` or `upsert` goes from 3 round trips
  to 2; over the 72-call census, D1 goes from 166 to 148 and Neon HTTP from 164
  to 146, every result unchanged. A read that waits for a write of the same
  call, a series member's read and a branch's read are still sent alone.

- **`updateMany` and `deleteMany` refuse a `where` that `undefined`
  emptied.** `deleteMany({ where: { tenantId: undefined } })` deleted every
  row, because an `undefined` member is an absent one. A bulk write, root or
  nested in a relation write, whose `where` matches every row only because
  members spelled `undefined` were dropped now throws `ValidationError`
  (V4001) naming them. `where: {}`, `{ AND: [] }` and no `where` still mean
  every row. Prisma runs these on every row unless `strictUndefinedChecks`
  is on.
- **A write that returns relations answers in one statement.** `create`,
  `update`, `upsert` and `delete` with `include`, a relation `select` or
  `_count` no longer locate the row, write it and read it again in a
  transaction: PostgreSQL writes in a `WITH` and reads the projection over
  it, SQLite, libSQL and D1 read it in the write's `RETURNING`. Update +
  include goes from 5 round trips to 1 on PostgreSQL and SQLite, and from
  2 to 1 on D1 and Neon HTTP. The old route is kept where the answer could
  differ (a projection reading the written table, an update of a referenced
  key, a decoding refusal, a SQLite delete). MySQL is unchanged.
- **Nested writes no longer read the row back at the end.** A `create` or
  `update` with nested relation writes and no relation in its result returns
  the row its own INSERT or UPDATE answered, one round trip fewer on
  PostgreSQL, SQLite and libSQL (create with a nested create: 5 to 4). The
  read is kept where a later nested write can change the row: one writing
  the same model, or one deleting or re-keying a row it references.
- **A nested `update` no longer reads and locks its row before updating
  it.** On PostgreSQL, SQLite and libSQL the UPDATE finds the row itself,
  takes the same lock and fails with the same `NotFoundError` when the row
  is missing: one round trip fewer (update with a nested create: 6 to 4
  with the change above). The read stays where something must run between
  it and the UPDATE: a `connect` of a relation the row holds the key of, a
  nested target's lookup, or a change of a relation key.
- **`upsert` and `connectOrCreate` read their row once on PostgreSQL.** The
  lookup that decides between update and create now locks the row it finds
  (a miss locks nothing there), so the second, locking read of the same row
  is gone: one round trip fewer. MySQL keeps the unlocked lookup, because a
  locking miss there takes a gap lock that deadlocks two concurrent creates;
  SQLite keeps both reads, having no row lock. A to-many nested `upsert`
  still confirms that the row it found belongs to the parent.
- **A to-many `connect` or `set` reads its targets in one statement and
  links them in one INSERT.** `tags: { connect: [a, b, c] }` went from a
  locking read and a junction INSERT per target to one of each: a `create`
  connecting three tags is 10 to 5 round trips on PostgreSQL and SQLite with
  the changes above, and 4 to 2 on D1 and Neon HTTP. Where a target is
  missing, each is read again on its own and the call fails as before. MySQL
  reads the targets together and keeps one INSERT per link.
- **`findUnique` calls issued in the same tick share one statement**, as in
  Prisma: same model, unique key and projection, outside transactions, a
  `where` that is the key alone (string, int or bigint members). 50
  concurrent lookups: 50 statements to 1. Extensions, permissions and
  tracing still see one operation per call; a row is only handed to the
  call whose key it exactly matches, and anything a batch cannot decide runs
  alone.
- **D1 runs the large permission reads it refused with `SQLITE_NOMEM`.** On
  SQLite, a shared body that reads another one, and every `$exists` body, is
  written `AS MATERIALIZED`, so the compiled program holds it once: the four
  refused reads compile to 3–5× fewer opcodes and run, and a large
  better-sqlite3 read went from 357 ms to 12.6 ms. Single-row checks compute
  those bodies in full: a `can` over 14,000 grants went from 0.67 ms to
  4.5 ms.
- **PlanetScale Neki runs the large permission reads it refused.** Neki
  refuses a statement referencing more than 256 relations (54000) and counts
  every `FROM` item. The PostgreSQL drivers take a `relationsPerStatement`
  option (a positive integer); a stated one always wins. Without it,
  `viborm/pg` (on a pool it makes) and `viborm/postgres` read the
  `server_version` Neki sends when a connection opens: a statement built
  after it, a transaction's included, takes 256 on Neki and no bound on plain
  PostgreSQL, and one built before the first connection takes 256 (on
  plain PostgreSQL that changes only the plan, never the rows, of a first
  statement past 256 relations). Nothing waits or connects for it. `viborm/bun-sql` and a supplied pool keep no
  such message: Neki's first refusal teaches them 256 (that statement fails,
  the next ones fit), so set the option there. Past
  the bound, a statement changes form only as far as it needs: first each
  recursive filter walk it repeats becomes one `WITH RECURSIVE` member, the
  keys of the rows it holds for, read backwards from the rows its predicate
  holds of (hidden rows, cycles, depth and `self` as before); if still over,
  a row tested against the same shared key sets several times reads them
  once, as arrays computed once per statement (`ARRAY(…)`, `= ANY`). With 256
  the nine acceptance `$access` reads count 95–253 relations (96–683 before)
  and all run on Neki with unchanged rows; `page`, `page` with its group and
  `document` stay in place, `accessGrant` (278 in place) states one walk as a
  set and the roots three levels deep (393) four, and the four largest
  (462–634) state eight and join 23–42 sets. On PGlite at 10× the fixture
  the escalated reads run 1.6× to 35× faster than in place (`document` with
  every relation 4.8 s → 0.14 s; pages three levels deep through groups and
  grants 1.3 s → 0.78 s), and every read within the bound as fast or
  faster.
  D1 takes 256 by default: on better-sqlite3 no read is slower with it, and
  pages three levels deep through groups and grants run in 260 ms at 10× the
  fixture instead of 385 ms. On D1 256 is a target, not a guarantee: SQLite
  joins no set at a nested level, and two reads end at 259 and 266. Where a
  driver shares relation bodies, with or without the option, a recursive
  filter's walk also carries the columns its next hop reads instead of
  joining each row again: one relation fewer per walk, text within −1% to
  +4%, and no slower. MySQL and in-process SQLite SQL are unchanged.
- **`distinct` uses one window function** instead of two: about 2× faster at
  200k rows on SQLite and PostgreSQL.
- **Many-to-many relation filters join the junction table on SQLite,
  libSQL, Bun and D1**: a filtered count went from 1,240 ms to 61 ms. On
  PostgreSQL they do so in counts, aggregates, writes and `findMany` without
  `take` (a filtered count on PostgreSQL 18, 479 ms to 7 ms); unique, first,
  existence and `take` reads keep the old form, which plans about 0.2 ms
  faster.
- **Shared-body keys are about 20% cheaper to build**, and MySQL statements
  can share bodies (no MySQL driver turns it on yet).

### Added

- **`$extends({ result })` computed fields**, Prisma-compatible: `needs`,
  `compute`, `select`/`omit` by name, composition across extensions,
  `$allModels`, on reads, returned writes, nested and recursive rows,
  transactions and cached reads. Fields are lazy getters computed on first read,
  as in Prisma. `compute` is typed to its `needs`. Not yet:
  polymorphic variant rows, and types for a nested `select`/`omit` naming a
  computed field.
- **Incremental migration snapshots.** Generation stores the first schema in
  full and each later state as a delta against a parent artifact when that is
  smaller, with a full checkpoint at most 32 deltas apart; a data-only
  migration reuses its parent's artifact. A state's `snapshotHash` still names
  the complete schema, and the delta's own address is `snapshotArtifactHash`.
  Existing full snapshots stay valid and nothing needs converting, but **an
  engine older than 1.4.0 cannot read a delta**: upgrade every reader of an
  estate before generating with 1.4.0. `check` validates every artifact,
  `prune` keeps the bases retained states need, and custom storage needs no new
  method. Keep the whole estate when copying or bundling migrations.

## 1.3.3 — 2026-10-19

Faster SQL plans on PostgreSQL and SQLite, shorter SQL, faster result
decoding and a cheaper permissions client per request. Measurements are in
`benchmarks/perf-1.3.3.md`.

### Fixed

- **Shared relation bodies are no longer slow on large PostgreSQL tables.**
  PostgreSQL 12+ materializes a `WITH` member read twice and scans it,
  without an index, once per outer row. A relation body, read per row
  through its key, is now written `NOT MATERIALIZED` where it reads no other
  shared body; a body that reads another one, and every `$exists` body, keep
  the materialized form, which a large policy needs. A nested include under
  a `posts some` policy went from 19.7 ms to 1.5 ms at 100k posts (4.8 ms to
  1.2 ms at 20k); a 40-model policy's `can` over every row is unchanged
  (inlining every body made it 11× slower).
- **An `upsert` that finds a row its policy may not update** now fails with
  `ForbiddenError` (the update is not permitted), with the unique-constraint
  error as its cause, instead of a bare `UniqueConstraintError`. A missing
  row is still created, and `update: {}` still returns the existing row.
- **A refused nested to-one `delete`** names its real cause: the row it
  would leave, judged again because it writes the foreign key.
- **The permissions guide** says what `distinct` and `groupBy` do on a field
  the actor cannot read (it reads as `NULL`, so rows merge), lists updates
  over a unique key among the existence leaks, and no longer claims the
  extension uses only public capabilities.

### Changed

- **Ordering by a to-one relation field** joins the relation once (`LEFT
  JOIN`, its domain filters in `ON`) instead of a subquery per row: 414 ms to
  79 ms on PGlite and 38 ms to 11 ms on SQLite at 100k posts; two hops
  941 ms to 221 ms.
- **Cursor pagination with mixed directions** adds a range bound on a
  non-nullable leading key, so an index serves deep pages: 143 ms to 1.1 ms
  (PGlite) and 90 ms to 0.24 ms (SQLite) at row 75k.
- **A nested `some`/`is` filter that reads an enclosing row (`{ $row, up }`)**
  joins into its parent's `EXISTS`: a policy count on 200k documents went
  from 864 ms to 87 ms on PGlite.
- **`some A OR some B` on one relation is `some (A OR B)`** (and `is`;
  `none`/`isNot` under `AND`): the permissions acceptance policy's SQL is
  8–12% shorter, with a third fewer recursive walks.
- **Shared bodies in row-locating lookups.** The `SELECT … FOR UPDATE` an
  `upsert` or nested `update` runs under a policy shares its repeated bodies
  as reads and writes do: 45.3 KB to 35.3 KB and 230 to 122 bound values.
- **Shorter projections.** SQLite builds relation JSON with one
  `json_group_array(json_object(…))` (a 9.4 MB nested include: 181 ms to
  109 ms); PostgreSQL and MySQL leave out `AS "c"` after `"t"."c"`; no
  doubled `COALESCE` around relation JSON, none around relation counts, and
  no `WHERE TRUE` in recursive walks. Plain reads are about 11% shorter on
  PostgreSQL and MySQL.
- **Faster decoding.** JSON values are no longer copied key by key after
  parsing, and canonical stored timestamps skip the regex: a 100-row read
  allocates 28% less.
- **Cheaper permissions client per request.** `$extends` checks a policy's
  action names once per declaration revision: `$extends(policy).$as(actor)`
  plus `findUnique` went from 358 µs to 121 µs. A query interceptor's
  `input` is copied when it is first read, not on every call.
- **Smaller bundles.** Schema validation rules are no longer kept in client
  bundles: about 1.65 kB gzip less on every application bundle.

## 1.3.2 — 2026-10-19

A permissions policy now compiles each model the first time a call needs
it, and rules can state checks that do not depend on the row. This release
also fixes a rule spelling that granted every row.

### Security

- **A field reference or an empty object in an actor condition no longer
  reads as true.** `{ actor: { userId: <field reference> } }` and
  `{ actor: { path: {} } }` lowered to no condition, so the rule granted
  every row its `mandatory` allowed. Both are refused now, as is a field
  reference used as a whole rule or as a relation filter. A field reference
  in a value position compares two columns of the row, as in a caller's
  `where` (it was refused before).
- **`undefined` in a rule no longer reads as "no filter".** `{ ownerId:
  undefined }` (often a rule function's value that was not there) and
  `{ relation: undefined }` held for every row; both are refused now. A rule
  function that throws refuses its own model, with what it threw as the
  cause.

### Changed

- **Per-model compilation.** `$extends` checks what the declaration names
  (keys, levels, models, actions, operations, fields, domains, the `as`
  names) and compiles nothing else. A model's rules compile, and core admits
  them, the first time a call needs the model or a model its predicates read
  through a relation; every client of the schema shares the result. On a
  40-model production policy, a cold isolate whose first query reads a small
  model is 2–5× faster to its first answer; one whose first query reads the
  model at the centre of the policy is unchanged. Warm requests are unchanged.
- **A rule's own mistakes surface at its model's first call**, every time,
  while other models keep working: an unknown actor path, a relation read at
  an undeclared action, a rule that reads itself (also refused by
  `policy.compile(schema)`), and what core refuses when it admits the compiled
  model (an unknown field, `recurse: true`, a read-protected key). Run
  `policy.compile(schema)` in a test, and call each governed model once, to
  catch them before deploying. Rule functions now run at that first call;
  keep them pure.
- The rules compile from a copy of the declaration taken at `$extends`:
  editing the declaration afterwards changes only later `$extends`.
- **Writes share repeated bodies too.** On drivers that share them
  (PostgreSQL drivers, D1), an `UPDATE` or `DELETE` now states each repeated
  relation body and `$exists` once, in a `WITH` ahead of the statement, as a
  read does. A production policy's governed `accessGrant.deleteMany` went
  from 97.4 KB and 776 table references to 29.9 KB and 252 (25.1 KB and 238
  with its membership checks as `$exists`).
- A cached governed read (`cache: "allow"`) keys on a SHA-256 digest of the
  policy, computed once per isolate, instead of serialising every predicate
  on each read. The first cached read compiles the whole policy; when a model
  it does not need is refused, the read runs uncached.

### Added

- **`$exists` in row predicates and permission rules:**
  `{ $exists: { member: { userId: { actor: "userId" } } } }` holds where some
  row of the named model matches. It reads no row of the statement, so a
  driver sharing repeated bodies (PostgreSQL drivers, D1) writes it once per
  statement, reads and writes alike. A tenant boundary written as `organizationId` plus one `$exists`
  membership check, instead of a walk through each row's organization, made
  that production policy's governed reads 15–28 % shorter and 25–35 % faster
  (permissions guide, "Keeping policies small").
- **`{ $row: "<field>", up: <n> }`**: the column of the row `n` relation
  bodies above, in row predicates and permission rules (`up: 0`, the same
  row). A write changing a column read this way is judged on its new row.
- **Lazy `rows.verbs` entries** for extension authors: a model's entry, and
  its `acyclic` list, may be a function, resolved when first needed (Create an
  extension).

### Fixed

- An enum compared with a string column through a reference is compared as
  text on PostgreSQL.

## 1.3.1 — 2026-10-19

Applying a permissions policy is much cheaper. On the large acceptance policy,
`permissions(config)` plus the first `$extends` drops from about 548 ms to
about 68 ms in a fresh process, and reapplying the same policy to the same
schema takes about 0.3 ms. The compiled predicates are byte-for-byte
identical, compilation stays eager, and an invalid policy still fails at
`$extends`, before the first query. No API changes.

### Changed

- **Reapplying a permissions policy reuses its compiled predicates.** One
  `permissions(config)` instance keeps a private rows definition for each
  unchanged schema object, so `base.$extends(policy)` on a fresh client (for
  drivers that need one per request) skips compilation and admission. The
  declaration and schema are checked before reuse; any change rebuilds the
  definition. Only ordinary data is cached: accessors, opaque values such as
  `Date`, nonstandard arrays and uncloneable compiled values take the
  uncached path. No client, driver, actor, scope binding, transaction,
  authorization result or query result is cached. `policy.compile(schema)`
  stays a fresh, independent inspection. Rule functions must stay pure, as
  already documented.
- **Core admission reuses deeply immutable rows predicates** within the same
  schema registry. Custom scalar validators still run normal admission, and
  each chain still validates its own controls.
- **Cold policy compilation is faster.** Each compilation keys values
  structurally once and builds each read guard once. Admission parses and
  walks each shared sub-predicate (a relation's target predicate inlined
  wherever it is read) once per `where` schema. All of it is local to one
  compilation or admission, and nothing persists over caller-owned values.
  Measurements and reproduction steps:
  [benchmarks/permissions-application.md](benchmarks/permissions-application.md).
- The Permissions guide now explains where to create the policy (once per
  isolate) and what reuse covers.

### Contributors

- `pnpm test:dst` runs an opt-in deterministic simulation campaign over the
  extension stack (permissions, soft delete, default omit, cache) and the
  public migration APIs, with an independent permission model, exact replay
  and per-seed reproduction (`tests/manual-dst/README.md`). It is not part of
  CI.

## 1.3.0 — 2026-10-18

Adds database-enforced authorization through `viborm/permissions`, applied with
`db.$extends(permissions(config))`. Policies combine CRUD permissions, actor
attributes, related-row rules and credential scopes in the statement that
reads or writes. Missing permissions deny access; optional actor values keep
independent positive `OR` alternatives available automatically.

For adopters, the [Permissions guide](docs/content/docs/extensions/permissions.mdx)
covers actor binding, action inheritance, mandatory restrictions, service keys,
field permissions and the four documented wide/deep D1 query limits.

The authorization extension is named `permissions`, imported from
`viborm/permissions`. This replaces the pre-release `rbac` name; no alias is
shipped. Its rules and authorization behavior are unchanged by the rename.

Before release, actor admission and optional actor rules were made explicit:
`$as` rejects missing required actor fields; a missing optional dependency
disables its positive `OR` alternative (or its declared grant outside `OR`)
while independent alternatives and grants remain available. Optional actor
guards are inferred automatically; ordinary `OR` rules need no explicit `$if`.
`mandatory` still denies access when its dependencies are absent, and negation
cannot turn a missing dependency into a grant. Polymorphic variants now support
`$access` and enforce explicit field selections like ordinary relations.

The extension capabilities the Permissions extension is built on (`rows`
predicates that traverse relations, values a call supplies as plan
parameters, verbs that judge the rows a write takes and the rows it
produces, per-row evidence, controls bound to a client, extensions that
compose by order), and `viborm/permissions` itself, built from them alone. Core
names no role, grant or action.

### Added

- **`rows` predicates may go through relations.** A predicate is any
  `where` of its model, `some`/`every`/`none`/`is` and `recurse` included,
  admitted once at `$extends` through that model's `where` schema. Inside a
  predicate's own relation reads, every other extension's filters apply at
  their default mode and its own extension's do not, so a cycle of filters
  terminates and no per-call mode widens what a filter reads. A `recurse`
  in a predicate must write its `depth` (`false` for the whole closure); the
  16-level nesting bound on a caller's `where` does not apply to them.
- **Values a call supplies, by marker.** In a `rows` predicate,
  `{ control, path }` reads a field of an object control, `{ now: true }` is
  the call's one instant (the one a tombstone writes), and
  `{ $if: { control, path?, exists | equals | in | has | hasSome } }` tests a
  call value without a column: a false test removes its arm. `data` stamps
  take `{ control, path }` and `{ now: true }` too.
- **Controls bound to a client.** A control can be declared `bound: true`:
  no call's arguments are read for it, and only a binding supplies it. A
  client factory's scope has `$bind(values)`, which admits the calling
  extension's own controls once and returns the receiving client with them
  bound; interactive transactions and their savepoints, array-transaction
  members, a client `$extends` derives and cached-read keys keep the values.
- **References to an earlier extension's controls.** A `rows` predicate or a
  `data` stamp may name a control an extension applied before it declares
  (an audit stamp can take another extension's actor).
- **`softDelete(config).rows` and `.methods`**, its two steps apart, so a
  chain can apply every `rows` step before any methods step. The type of the
  whole factory (`softDelete(config)(base)`, `base.$extends(tombstones)`) is
  the type of its two steps applied in turn, and the guide's chain
  `base.$extends(tombstones.rows).$extends(policy).$extends(tombstones.methods)`
  type-checks at 60 models, as soft delete alone does. Both are budgeted
  at 60 models on TypeScript 5.9, 6 and 7
  (`tests/package/type-composition-budgets.json`).
- **Equal values bind once over a driver's bind budget.** A statement over
  its driver's budget is sent with numbered placeholders (`?NNN`, `$n`), each
  distinct value bound once, so D1 runs statements of up to 100 distinct
  values: a plain `include` read on D1 that bound 125-131 values was refused,
  and runs. MySQL and better-sqlite3 (`viborm/sqlite3`), whose transports do
  not number placeholders, keep refusing such a statement whole.
- **`rows` verbs: what a call may do to the rows it sees, per model.** A
  `rows` member may declare `verbs: { [model]: { predicates, read, update,
  delete, writes } }`. Each named predicate is admitted once; `read`
  narrows every mode, and a mode's `root` or `related` may name a predicate.
  A delete (tombstones included) takes `delete`'s predicate; an update
  takes, for each field its data writes, that field's `writes` entry, else
  `update`'s. A verb a model's entry leaves out matches nothing. A key of a
  model's entry other than these and `place`, `moves`, `acyclic`,
  `evidence` and `reads` (below) is refused at `$extends` with a
  `ClientInitializationError` naming the model and the key (a misspelt
  `writes` would judge its fields at `update`). A nested `delete` takes its
  target at the target's `delete` predicate: a to-one `delete: true` on a
  target the call sees and may not delete is a `NestedWriteError` that never
  tells it from a hidden one.
- **A write is judged by the statement it emits.** On a model with verbs,
  `data: {}`, or a parent a nested write bumps, is judged at `update`;
  stamps and generated values (`updatedAt`) never change the verb. A row
  only addressed to reach its children is read.
- **A link's change is a write of the row whose key or join row changes.**
  On a model with verbs, a `connect`, `set` or `disconnect` judges that row,
  at both ends of a join; `set: []` refuses, with `NestedWriteError`, a
  visible link the call may not write.
- **`rows` verbs judge the row a write produces.** A model's entry may name
  `place` (the predicate every created row holds), `moves: { [field]: name }`
  (the predicate the new row of an update writing that field holds) and
  `acyclic: [relation]` (a to-one relation of the model to itself whose new
  target must lie outside the row's own subtree). An updated row is also
  judged at the predicates that judged its old row. The produced row is
  judged as a value, against the rows as they stand before the write, inside
  the statement that writes it (`INSERT … SELECT … WHERE`, `UPDATE … WHERE`
  over the produced rows), on every create and update site: `create`,
  `createMany`, `upsert`'s two arms, nested `create`, `connectOrCreate`,
  `update`, `updateMany` and a foreign key's `connect` or unlink. A refused
  row is written by no statement, before any constraint is checked:
  `ForbiddenError` at the root, `NestedWriteError` nested. A missing key
  target and a hidden one give the same error. A model naming no `place` is
  not judged on create; a row of database defaults only, on a model with a
  `place`, is refused before any statement, as is a list `push`/`unshift` or
  an exact decimal's `multiply`/`divide` on a field the judgement reads.
  A judged `createMany` is split by its driver's bind budget alone, as the
  same call without a judgement: the rows it produces are one `VALUES` list
  on SQLite and PostgreSQL (MySQL reads one `UNION ALL SELECT` per row), so
  neither SQLite's 500-term compound limit nor PostgreSQL's parser depth
  bounds it. On D1 a refused row in a call of several statements is a
  `ForbiddenError`. Adapters: `setOperations.typedRows`.
- **Adapters: `assertions.holds(condition, from?)`**, the expression a
  judged statement carries: 1, or the statement fails on its own sentinel
  before it writes. Only that sentinel is a refusal: a caller's division by
  zero or invalid JSON in the same statement is the provider's `QueryError`.
- **Shared relation bodies, a driver fact.** A driver whose transport bounds
  a statement declares `sharesRelationBodies`: each relation filter body a
  statement repeats is stated once, in a `WITH`, as the key set its
  repeats test (`EXISTS (SELECT 1 FROM set WHERE set.k = parent.fk)`). D1
  and every PostgreSQL driver declare it by default; `sharedRelationBodies:
  false` keeps the bodies inline, as 1.2.4 spelled them (a server that bounds
  the relations of one statement, Neki's 256, needs the shared form). The
  answers are the same; SQLite3, libSQL, Bun SQLite and MySQL SQL is
  unchanged. `createClient` on each PostgreSQL driver takes
  `sharedRelationBodies` as its driver does. Two bodies share a key set only
  when they are the same body: the aliases the engine minted are renumbered
  when bodies are compared, and alias-shaped text in a caller's `sql` operand
  (`'_q1_'`) is not.
- **`uncacheable` controls.** A control declared `uncacheable: true` keeps
  every read holding its value out of the cache: `$withCache` on such a read
  is a `ValidationError` at the control, before any statement.
- **`rows` verbs report and gate per row.** A model's entry may declare
  `evidence: { as, names, ordered? }`, a projection key (`$` and an
  identifier) a `select` or `include` may name at any depth, on reads and on
  the rows a write returns: per row, whether each named predicate holds
  there, or with `ordered` the last one that holds (`null` where the row's
  `read` does not). `reads: { [field]: name }` gates a scalar field: a row
  carries it only where the predicate holds, an explicit `select` of it on a
  row without it is a `ValidationError` at `select.<field>`, and every
  operand a call writes over it (`where`, unique lookups, cursors,
  `connect`, `orderBy`, `distinct`, aggregates, `groupBy`, relation filters)
  reads it as absent there. Keys and foreign keys cannot be gated. The
  client's types admit the key and make gated fields optional by default.
- **`viborm/permissions` defaults:** `update` and `delete` imply `read`; `create`
  judges a proposed row and implies nothing (declare `actions: { create:
  ["read"] }` to say otherwise). An inherited branch another branch provably
  contains is dropped from a predicate: the same rows, a smaller statement.
- **`viborm/permissions`, authorization judged in the statement**
  ([guide](docs/content/docs/extensions/permissions.mdx)).
  `permissions({ actor, levels, mandatory, models, cache })` declares, per model, a
  rule under each action it grants (`"read, update"` gives several actions
  one rule), a `mandatory` predicate every action conjoins (also global),
  `actions` with what each implies, `operations`, `fields` and `domains`.
  Actions are `create`, `read`, `update`, `delete` and any custom name. A
  rule is a `where` of its model, `{ group: "update" }` (that action's
  predicate inlined), a literal `false` (an explicit deny, even where another
  action implies it), or a `Rule` function `(action, model)` evaluated once
  at its declared action; there are no rule helpers.
  `base.$extends(permissions(config))` (or `permissions(config)(base)`) compiles it
  against `base`'s schema into one predicate per model and action and
  applies it to every model, as a rows step then a methods step, also
  offered apart as `.rows` and `.methods` so other `rows` steps (soft
  delete, tenancy) go first. `db.$as(actor, scopes?)` returns a view with
  the actor bound: validated once against the `viborm/validation` actor
  schema, no chain rebuilt, kept by transactions and by clients `$extends`
  derives.
  Every read takes only the rows the actor views, at every depth; an update
  or delete is judged at the actions of the fields it writes; a created or
  updated row is judged inside the statement that writes it (placement,
  written keys' targets visible, no parent cycle), with `ForbiddenError`.
  `can`/`assert` answer from the same predicates through `$access`, for the
  one row a unique selector names, for one action or a list (`can([...])`
  returns a record, one statement, one per asked level on a model whose
  actions are the `levels`; `assert`'s `ForbiddenError` never tells a hidden
  row from a missing action),
  `include: { $access: true }` reads one boolean per declared action per
  row at any depth, a field with a `read` action is omitted where the actor
  lacks it, `scopes` (exact `model.action` strings, closed under the model's
  implications; `[]` grants nothing) narrow an API key on every predicate of
  the model, and `as` narrows a call to an action or a named domain, never
  wider. Refused before any statement: a
  call without an actor or passing `actor` in its arguments
  (`ValidationError`), a model the policy does not list, a verb or an `as`
  mode the model does not declare (`ForbiddenError`, OD-7). Refused when
  applied, with `ClientInitializationError`: unknown models, fields, actions
  and actor paths, unknown keys of the policy, of a model that lists its
  `actions` and of a `fields` entry, a key spelled like a declaration key or
  a level, a declared ceiling the model does not declare, rules that read themselves, a read-gated key or unique
  field, an actor schema that is not a finite strict object, an action or
  domain named `default`. A stored ceiling row allows its action and every
  action it implies. An update that writes a tombstone's marker by hand, or a
  restore, is judged at the delete action too. A `Date`, `Decimal` or
  bytes constant in a policy reaches its predicate as a value (it was
  walked as a clause and lost). A cached read on a governed view is refused with
  `ValidationError` before any statement, unless the policy declares
  `cache: "allow"` (OD-10). Raw SQL and statement transforms are not
  filtered.

### Changed

- **Custom adapter subclasses:** stock adapters supply the new
  `subqueries.isolated`, `assertions.holds`, and `setOperations.typedRows`
  operations. **Upgrade:** if a subclass replaces an entire operation group
  with an object literal, preserve the stock group members or implement the
  new operations. Subclasses inheriting those groups need no changes.
- **A `rows` predicate is admitted at `$extends`.** A misspelt key anywhere
  inside it is a `ClientInitializationError` naming the extension, the
  model, the mode, the purpose and the path. **Upgrade:** a definition that
  carried a misspelt nested key used to fail at the first query that read
  it; it now fails where it is applied.
- **A `rows` value is always a value.** An object control value is no longer
  read as filter operators (a tenant of `{ not: "acme" }` matched every
  other tenant's rows); read a field of it with `path`.
- **A `null` control value is a missing value in a `rows` predicate:** it
  never compares as `IS NULL` (an actor with `userId: null` matched every
  orphaned row). A required control's missing value makes the
  extension's whole predicate for that model match nothing (`WHERE 0`),
  not only the arm that reads it; a `$if` testing the value guards the
  read. An optional control's missing value drops its filter, as before. **Upgrade:** to filter on
  `IS NULL`, write the literal `null` in the predicate.
- **Each `rows` predicate is prepared once for every call.** The 256-entry
  memo of prepared modes and values is gone: no tenant, version or actor
  takes room or pushes another out.
- **A control name declared twice in a chain is refused at `$extends`**
  with a `ClientInitializationError` naming both extensions, a second
  extension's, a reused `rows.control` and a `rows.control` repeating the
  definition's own controls alike. **Upgrade:** such a chain used to be
  accepted and refused every call that passed either value.
- **A reference to a control no earlier extension declares is refused at
  `$extends`**, by the chain; a definition read on its own no longer checks
  its references.
- **Views other than the client `$extends` returns run method factories
  lazily**: an interactive transaction's `tx` and a client `$bind` returns
  run a model's factories when that model is first read, client factories
  when a client method is. **Upgrade:** a factory that throws now fails at
  that first read inside the transaction, not at `$transaction`.
- **A read allocates no more per call than in 1.2.4**, with or without a
  `rows` extension (Node 24, a 50-model schema: `findUnique` 54,760 →
  54,352 B, `findMany` with two includes 106,744 → 106,616 B, a relation
  filter 62,184 → 61,824 B); a client retains about 300 B more. A `create`
  without extensions allocates about 1.9% more than in 1.2.4 (two models on
  SQLite3: 60,312 → 61,440 B).

### Fixed

- Permission-rule simplification preserves missing actor facts and whole-list
  validation, including conditional rules and alternatives that fold to true.
  Safe inherited branches still collapse to keep D1 statements compact.
- Negative relation rules (`none` and `isNot`) use reverse containment when
  simplifying permissions, including models with operator-like field names.
- All five PostgreSQL `createClient` factories forward `sharedRelationBodies`,
  so `false` disables sharing as it does on direct driver construction.
- Fast layer typechecks use the native compiler already used by the complete
  typecheck, avoiding the Permissions layer's JavaScript-compiler out-of-memory failure
  without increasing its time or process-memory limits or removing type probes.

- **An update with nothing to assign no longer fails.** On a model with no
  `updatedAt` and no stamp, `update({ data: {} })` and
  `updateMany({ data: {} })` sent `UPDATE … SET` with an empty list and threw
  `QueryError` on every provider (1.2.4 included). `update` now reads and
  returns the row it addresses (`NotFoundError` when there is none), and
  `updateMany` returns the count of rows it addresses.
- **D1 runs relation filters nested deeper than its expression limit.** D1
  compiles with an expression depth of 100, and SQLite counts nested
  relation filters about quadratically, so a statement six `some`/`is`
  levels deep was refused ("Expression tree is too large"). On D1 each
  relation filter now reads its rows from a derived table, which SQLite
  flattens back to the same plan, and a long conjunction nests as a balanced
  tree; every other driver's SQL is unchanged.
  Under a `rows` predicate, a level whose filter goes on below it tests the
  predicate on its related rows in a derived table of its own, so its depth is
  paid once and not at every level: on D1 a `parent` chain at the 15 levels
  a filter admits runs under a three-arm read rule (depth about 5 per level
  plus the rule's own height). Adapters: `subqueries.isolated`.
- **`deleted: "with"` and `scope: "all"` no longer widen a `rows`
  predicate's relation reads.** A predicate that reached its rows through a
  relation counted a tombstoned row, or another tenant's, when the call
  passed the wider mode.
- **A `rows` predicate whose relations form a cycle** (a model's filter
  through a relation back to itself, or two extensions' filters through each
  other) threw a `RangeError` at the first read; it now terminates.
- **A `rows` predicate object that contains itself** overflowed the stack at
  `$extends`; it is refused there with a `ClientInitializationError` naming
  its path. One that shares a sub-object is admitted.

## 1.2.4 — 2026-10-13

Fixes from a third-party review of 1.2.2 and 1.2.3: an ambiguous retry no
longer lets `resolve` close its attempt as rolled back, `down()` on Neki
survives a slow `resolve` callback, and a held relation filter whose `is` or
`recurse` can only be `undefined` is type-checked in the form the runtime
reads.

### Fixed

- **Neki: a `RESET` that is never answered no longer holds the migration
  lock forever.** The reset `down()` runs before asking its resolver on Neki
  is bounded like every cleanup statement, each `RESET` on its own: one
  unanswered past `CLEANUP_BOUND_MS` (5 s) loses and discards the session, so
  its lock is freed, instead of waiting forever while other migration
  commands block on the lock. Slow but answered resets still reach the
  resolver. The command-end reset bounds each statement the same way.
- **`resolve({ outcome: "rolled-back" })` after a resumed retry that lost its
  reply.** A stepwise step the server refused whole is resumed by `apply()`
  under its original attempt (1.2.3). If that retry's reply was lost, it may
  have committed, but `resolve('rolled-back')` ignored every announcement of
  a dispatch that had any recorded refusal, so it could close an attempt
  whose manual step committed, and the next `apply()` would run it again.
  Each announcement is now answered only by its own refusal, the count
  `apply()` already used to resume: the retry's open announcement refuses
  `resolve('rolled-back')` with `V11020` (`effectState:
  "may-have-committed"`).
- **Neki: `down()` with a slow `resolve` callback.** On Neki the command holds
  the session lock, with `idle_session_timeout` set to `idleTimeout`, for the
  whole command, and `down()`'s loss-approval callback ran under both: a
  callback longer than `idleTimeout` (30 s by default) ended the session, and
  `down()` failed with `V1001` after the approval. Before the callback the
  command now resets its session limits and releases the lock; before the
  rollback it takes both again (within `lockWait`) and re-reads the marker,
  refusing with `V11015` if another command moved it, as on PostgreSQL.
  Standard PostgreSQL, which runs the callback outside its locked
  transactions, is unchanged.
- **A held relation filter whose `is` or `recurse` can only be `undefined`.**
  `where: { writer?: { is?: undefined; email: string; emial: string } }`
  compiled: the misspelled-key check read the `is` key as the explicit
  `{ is, isNot }` filter and never looked at `emial`, and a `recurse?:
  undefined` was read as the recursive filter. The runtime treats such a
  selector as absent (the shorthand filter, or the ordinary one), and so does
  the check now: the typo is a type error, and `recurse` / `self` spelled
  `undefined` beside a field still compile. Type-checking cost on the
  recursive-where fixture: +582 instantiations on TypeScript 7 (1,816,860).

### Release tooling

- `scripts/release-ci.mjs` reads the CI run's jobs through
  `/actions/runs/{id}/jobs?filter=all` and proves each required job by its
  record from the latest attempt that ran it, so a run finished by "re-run
  failed jobs" is accepted on the push and pull-request paths alike without
  depending on whether a later attempt's listing repeats the jobs it did not
  re-run. Each record must belong to the run, its attempts and the SHA.

### Upgrading from 1.2.3

`npm install viborm@1.2.4`. No code change is needed. An attempt that
`resolve({ outcome: "rolled-back" })` closed under 1.2.3 is not reopened; if a
resumed manual step of it lost its reply, check its effect by hand before
running `apply()` again.

## 1.2.3 — 2026-10-13

Migrations on PlanetScale's Postgres (Neki) hold one session lock for the
whole command, so stepwise and transactional states apply together there, and
every PostgreSQL command resets its session limits by name. Measured on a Neki
branch (PostgreSQL 18.6).

### Fixed

- **Neki: a stepwise state, or a `CONCURRENTLY` step, after a transactional
  one.** Each migration transaction took `pg_try_advisory_xact_lock`, and
  stepwise work then took `pg_try_advisory_lock` inside it. Neki refuses to
  mix the two (`NK013 not implemented: [61] Mixing session and transaction
  advisory locks is unavailable`), so `apply()` failed with `V11005` ("the
  lock statement itself failed"). On Neki (`version()` names it, asked once
  per command) the command now takes the session lock once, in autocommit,
  before its first read, and never the transaction lock; it waits within
  `lockWait` with the same backoff, releases at the end and on every failure,
  and every group still re-reads the marker under it. The pre-lock no-op
  read of `apply()` is not asked on Neki: its proof takes the transaction
  lock. Standard PostgreSQL and PGlite keep the transaction lock per group.
- **Neki: the session limits.** Under the session lock the limits were set by
  a `DO` block that called `set_config(name, …)` over `pg_settings` rows;
  Neki refuses a computed setting name in a routine body (`42501`). The
  optional settings the server has are now read first, and the block names
  each setting by a constant.
- **Neki: the limits reset.** The command reset them with
  `SELECT count(set_config(name, reset_val, false)) FROM pg_settings …`,
  which Neki refuses (`NK013 [101]`). It now sends one `RESET` per setting
  it set. A refused reset fails the command with `V11005` (beside the
  command's own failure, if any) and the connection is closed, never handed
  back to the pool carrying the migration's timeouts.
- **The error names what the server refused.** A refused limits statement
  surfaced as `V11001 PostgreSQL catalog query "control catalog" failed`,
  the read it preceded; it is now its own `V11005`. `V11005` and the
  migration errors that wrap a provider refusal (a refused unlock, the
  schema preflight, an unreadable control table, a MySQL partial program)
  carry `meta.providerSqlState` and `meta.providerCode`, as `V11001` did.
  The provider's message stays in the cause, disclosed as the driver's
  diagnostics allow.

- **A stepwise state resumes after a statement the server refused whole.**
  A stepwise state (`execution: "stepwise"`) whose statement PostgreSQL
  refused whole (V11001 with `effectState: "none"`, for example a timeout or a
  constraint violation in a backfill) no longer blocks every later `apply()`
  with V11016 until `resolve` runs. Once the cause is fixed, `apply()` resumes
  the attempt: it re-runs the refused statement and the ones after it, never
  a statement already confirmed, under the same marker and attempt checks as a
  resumed Neki state, then runs the destination checks and moves the marker.
  A statement refused again leaves the attempt resumable. On Neki, a manual
  `execution: "transactional"` state that mixes schema and data changes is
  split at commit boundaries and resumed like a generated one.

### Changed

- **`limits.idleTimeout` defaults to 30 s (was 1 s).** It sets
  `idle_in_transaction_session_timeout` in every migration transaction and
  `idle_session_timeout` while a session holds the session lock, so it also
  bounds the client's own pauses between two statements: at 1 s a loaded
  client's pause between two parts of a split state ended the session
  (`08006` on the next `BEGIN`). 30 s still frees a dead client's migration
  lock within half a minute.
- **On Neki a command holds the session lock from its start.** Another
  command waiting for it sees `pg_try_advisory_lock` held rather than the
  transaction lock, and the session carries the command's limits until its
  last `RESET`.

- An unfinished stepwise attempt left by 1.2.x after a statement the server
  refused whole is now resumed by the next `apply()` instead of refused.
  `down()` likewise resumes a rollback stopped at such a statement. A stepwise
  stop whose outcome is not known (lost connection, `DO`/`CALL`/`EXECUTE`/
  `CONCURRENTLY`, V11020) still blocks with V11016 and still needs `resolve`.

### Upgrading from 1.2.2

`npm install viborm@1.2.3`. No code change is needed. A client that relied on the
1 s idle limit to end a stalled migration quickly passes
`limits: { idleTimeout: 1000 }`. On Neki, an `apply()` that 1.2.2 refused
with `V11005` (`NK013`) for a stepwise state applies now; a split state 1.2.2
left unfinished resumes as before. If an unfinished stepwise attempt's
refused statement must not run again, run `resolve` before deploying 1.2.3:
its next `apply()` resumes it.

## 1.2.2 — 2026-10-13

Restores the misspelled-key type errors 1.2.1 gave up, at 1.2.1's
type-checking cost, and applies migration states that mix schema and data
changes on PlanetScale's Postgres (Neki).

### Fixed

- **A misspelled key below an optional key is a type error again.** 1.2.1
  checked only the keys a value's type requires, so these compiled; each is
  refused again, and runtime validation refused them all along:
  - below an optional key of a held `where` value, at the root and in a
    nested `select`/`include` `where`: with
    `filter: { writer?: { email: string; emial: string } }`,
    `findMany({ where: filter })` and
    `select: { books: { where: filter } }` (1.1.0 caught the root case, 1.2.0
    both);
  - inside a conditional spread in a `where` literal, at the root and in a
    nested `where`:
    `{ title, ...(ok ? { writer: { email, emial } } : {}) }` (same history);
  - the keys of a nested `select`/`include`, in a held relation node
    (`books: { select?: { title?: true; ttitle?: true } }`, or the same with
    `include`) or in a conditional spread
    (`books: { select: { title: true, ...(ok ? { ttitle: true } : {}) } }`)
    (1.2.0 caught these; 1.1.0 did not check nested `select`/`include`
    keys);
  - the `where` of a held relation node, when that `where` is optional in the
    node's type (`books: { where?: { writer?: { emial: string } } }`), or a
    conditional spread in it. No earlier release checked this.

  The check now walks every key of a held or spread `where` object, and stops
  at any `where` object whose type names every key of its model's `where`:
  the client's own payload, however it is spelled (`Parameters<…>`,
  `ModelCoreInput<…, "where">`, `InferDatabase`'s `Where`, an `AND` element).
  Following the optional keys of that type is what produced 1.2.0's TS2589.
  A nested `select`/`include` refuses every unknown key it names, typed
  `?: undefined`, so the relation's own name, which a held node's recursive
  arm carries as an optional `undefined` member, is still accepted. On the
  50-model package fixture, which now includes held filters with payloads
  under optional keys, instantiations for 1.2.1 / 1.2.2: TypeScript 5.9.3
  1,268,876 / 1,268,196; TypeScript 6.0.3 1,442,440 / 1,441,760; TypeScript
  7.0.2 (single-threaded) 1,813,234 / 1,816,278. Without the stop at the
  payload, the same fixture reaches 27.5M on TypeScript 7 with five TS2589.
- **TS2589 on an `any` value inside a `where`.** The misspelled-key check
  unwrapped an `any` filter into itself until the checker gave up: on 1.2.1
  under a required relation key (`writer: value`), a to-one `is` / `isNot`, a
  `some` / `every` / `none`, an `AND` / `OR` / `NOT` group and a nested
  `select`/`include` `where: value`. An `any` value states no key and is no
  longer walked, so these compile, as do the optional-key spellings the check
  now reaches (`...(ok ? { writer: value } : {})`, `{ OR?: any[] }`).
- **Neki: a pending path that mixes schema and data states applies.** 1.2.1
  refused any `apply()` whose statements ran a data statement after a schema
  change, across every state the run applied (`V11021`, before effects), so
  an estate already applied elsewhere could not be deployed to Neki at all.
  Neki plans a statement against the schema committed before its
  transaction (measured on Neki's PostgreSQL 18.6), so on Neki `apply()` now
  commits exactly where that matters, and nowhere on PostgreSQL:
  - consecutive states share a transaction until a state's statements or
    checks would read a change an earlier one made; that state starts a new
    transaction, after the earlier states committed and the marker moved;
  - a state whose own statements need a commit inside it (an `ALTER TABLE …
    ADD COLUMN` then an `UPDATE` of that column) runs as successive committed
    parts: the first runs its origin checks and opens its ledger attempt,
    each records its steps in the transaction they ran in, the last runs its
    destination checks, proves the state and moves the marker. A failure in
    a later part leaves the marker on the previous state and the attempt open
    (`status()` reports `unfinished: true`); the next `apply()` resumes it,
    running only the parts that did not commit. A failure in the first part
    leaves nothing, as before;
  - a change Neki's planner does not need committed — defaults, NOT NULL,
    CHECK and foreign keys, a validated constraint, a comment — commits
    nothing. A created or dropped table, index or constraint does: a literal
    naming it (`to_regclass('…')`, `'…'::regclass`) is resolved against the
    committed schema there and silently answers for the old one.
  It is still refused before effects (`V11021`, naming both statements)
  where no commit can be placed: two statements of one dispatch (one `sql`
  fragment holding `ALTER …; UPDATE …`) that need one between them.
- **Neki: a column change of a table created or renamed in the same
  transaction** (`ALTER COLUMN … TYPE`, `RENAME COLUMN`, `DROP COLUMN`,
  `SET SCHEMA`) failed mid-transaction there (`NK316`); `apply()` commits
  before it, and the other commands refuse it before effects (`V11021`).

### Changed

- **Neki: `apply()` resumes an open attempt it left.** Only the attempt of a
  state split at Neki's commit boundaries is resumed, from its confirmed
  steps; any other unfinished attempt still blocks `apply()`
  (`V11016`). Such a state's ledger now holds `started` and `step-confirmed`
  events, which a transactional state never wrote before; on PostgreSQL the
  groups, statements and ledger events are unchanged.
  `apply({ dryRun: true })` previews only the statements left to run of
  such an attempt.
- **Neki: what `down()`, `reset()`, `resolve({ outcome: "retry" })` and
  `push()` refuse.** They run their program in one transaction and refuse a
  program that would need a commit on Neki (`V11021`), now by the same
  measured rule: a data statement after a change Neki's planner sees (a
  default, NOT NULL, a CHECK or foreign key) is no longer refused, and a
  column change of a table created in the same transaction is. Whether the
  server is Neki is asked only of a program that would need a commit there;
  `apply()` reads its states' checks with their statements, the other
  commands their statements.
- A relation filter typed by a type parameter under an optional key, such as
  `<W extends UserWhere>(author: W, ok: boolean) => post.findMany({ where: {
  ...(ok ? { author } : {}) } })` or a held `{ author?: W }`, is refused, as
  1.2.0 refused it and as every release refuses it under a required key: its
  keys cannot be checked. Type the value as the payload (`author: UserWhere`)
  or write the filter out. Generic scalar values and generic `select` maps
  still compile.

### Not checked

- A misspelled key below an optional key of a `where` object that also
  spreads a value typed as the full `where` payload
  (`{ ...filter, ...(ok ? { writer: { emial } } : {}) }`). That object names
  every key of its model's `where`, so the check treats it as the payload.

### Upgrading from 1.2.1

- No schema or database change is required. A query that compiled on 1.2.1
  can now report a misspelled key below an optional key, which runtime
  validation already refused, or refuse a relation filter typed by a type
  parameter under an optional key (see Changed).
- On Neki, re-run `apply()` on the path 1.2.1 refused: no estate change is
  needed. A state it splits commits its schema part first; plan for that
  intermediate schema to be visible to the application while its data part
  runs.

## 1.2.1 — 2026-10-13

Fixes two type-checking regressions of 1.2.0: on queries whose nested
`select`/`include` `where` is typed by a held `where` type, and on a relation
node typed as the client's own payload and passed back.

### Fixed

- **TS2589 and `any` results on a nested `where` typed by a held `where`
  type.** 1.2.0's misspelled-key check on a nested `select`/`include` `where`
  (and, as in 1.1.0, on a root relation filter) followed every optional
  relation key of a value typed as the client's own `where` payload, such as a
  helper's `{ where: GrantWhere, select }` with `GrantWhere` read through
  `Parameters<…>`, and enumerated the paths through the model graph. On
  hub-shaped schemas the checker gave up with `TS2589: Type instantiation is
  excessively deep and possibly infinite`, the affected results became `any`
  (an exported query emitted `Promise<any>`), and wrong-type errors followed.
  The check now descends only the keys a value's type requires. On a 50-model
  schema with two hub models, recursive relation filters, helper-built queries
  and a client union, instantiations for 1.1.0 / 1.2.0 / 1.2.1:
  - TypeScript 5.9.3: 6.36M / 16.88M / 1.17M;
  - TypeScript 6.0.3: 6.54M / 17.05M / 1.34M;
  - TypeScript 7.0.2 (single-threaded): 9.05M / 17.45M / 1.71M;
  - `bun check` (Bun 1.4.3) wall time: 2.2 s / 3.3 s / 0.5 s.

  1.2.0 reported three TS2589 on each TypeScript (plus 22 follow-on errors on
  5.9 and 6) and nine under `bun check`, with `any` results; 1.2.1 reports
  none and infers every result. The TS2589 1.1.0 already had there, on a
  payload-typed `where` spread into a root relation filter, is gone too. The
  package tests now type-check that schema on all four checkers, the three
  TypeScripts within instantiation budgets.
- **TS2322 on a relation node typed as the client's own payload.** A nested
  node read through `Parameters<…>` and passed back, such as
  `select: { id: true, grants: grantNode }` with `grantNode` typed
  `Exclude<NonNullable<TeamSelect["grants"]>, boolean>`, or a held `include`
  node, was refused with `Property 'grants' is missing … but required in type
  'Record<"grants", never>'`. A to-many node's payload type is the union of
  the ordinary and the recursive node, and the recursive node's projection
  carries the relation's own name as an optional member that refuses it.
  1.2.0's misspelled-key check on a nested `select`/`include` counted that
  member as a key the caller wrote and refused it as unknown. The check now
  reads only the keys a value's type requires, as the `where` check does.
  1.1.0 compiled these queries, and 1.2.1 infers the same results.

### Changed

- A misspelled key below a key that is OPTIONAL in a `where` value's type is
  no longer a type error, at the root or in a nested `select`/`include`
  `where`. That covers a held value (with
  `filter: { writer?: { email: string; emial: string } }`,
  `findMany({ where: filter })` compiles) and a conditional spread inside a
  literal, which makes its keys optional the same way
  (`{ title, ...(ok ? { writer: { email, emial } } : {}) }`). 1.1.0 reported
  both at the root and 1.2.0 in nested `where`s too. A key the value's type
  requires, which includes every key written out in a literal, is checked as
  before, and runtime validation still refuses the unknown key.
- The same holds one level up, for the keys of a nested `select` or
  `include`: a misspelled key that is OPTIONAL in the value's type is no
  longer a type error (`books: { select: { title: true, ...(ok ? { ttitle:
  true } : {}) } }`, or a held `{ select?: { title?: true; ttitle?: true } }`
  node). 1.1.0 did not check nested `select`/`include` keys at all. Keys
  written out in a literal are checked as in 1.2.0, and runtime validation
  still refuses the unknown key.

### Upgrading from 1.2.0

- No source, schema or database change is required. Workarounds for 1.2.0's
  TS2589, such as typing a held filter `{}` or casting it, can be removed. To
  keep a type error on a misspelling inside a held `where` value, give the
  value a type that requires its keys, or write the filter inline without a
  conditional spread.

## 1.2.0 — 2026-10-12

Makes migrations safe to run unattended, from a deploy step or from a tenant's
Durable Object: bounded sessions, honest outcomes, recovery commands, consent at
`generate`, and SQLite rebuilds that cannot lose data. Also closes the round-2
review's client leftovers.

### Added

- **Tenant migrator.** `createTenantMigrator({ client, history, tables, limits })`
  from `viborm/migrations/tenant` changes one tenant's schema from its Durable
  Object. It is a helper over `createMigrationClient`.
  - `change(schema, { decisions, signal, beforeDestructive })` never throws. It
    returns `{ kind: "applied" | "noop" | "refused" | "failed" | "ambiguous",
    error?, marker? }`. `refused` means nothing changed.
  - Calls queue one at a time per migrator. `apply` is retried up to 4 times on
    transient failures and on a held lock (V11005), never after an ambiguous
    one. `beforeDestructive` is awaited before a destructive change publishes;
    if it throws, nothing is published.
  - `status`, `log`, `resolve`, `down`, `reanchor` and `prune` are exposed for
    RPC.
- **Decisions as data.** `createPredefinedResolver(decisions)` and the type
  `MigrationDecision` (from `viborm/migrations`) build a resolver from plain
  JSON: column and table renames, enum value mappings, and destructive
  approvals by `{ operation, table, column }`. A change no decision names is
  refused (V11010); an invalid entry, or one that answers no change of the
  plan, is refused with V4002 before anything is published.
- **`reanchor()`** (`migrations.reanchor()`, the tenant migrator's `reanchor()`,
  `viborm migrate reanchor [--to <state>]`). After a restore leaves the history
  older than the database (`status().markerState` is `"ahead"` or
  `"unknown"`), it moves the marker, under the lock, onto the one state whose
  snapshot the live schema matches exactly, writes a `reanchored` ledger event
  and runs no migration SQL. It refuses when no state matches (V11014), when
  several match, when the route holds a manual, opaque or data-only transition,
  when the marker's own path passed through the state, when an attempt is
  unfinished, or when the history holds the marker (V11009). `{ to }` adopts the
  named state as the new baseline.
- **Authored checkpoints bound a history.** `generate({ from: null })` (CLI
  `--from empty`) on a history whose schema equals its single leaf publishes a
  checkpoint. `migrations.prune({ checkpoint, into })` copies the checkpoint
  and the states after it into a fresh storage, never changes the source and
  touches no database (API only). `reanchor()` then moves each database onto the
  checkpoint, and every command loads only the checkpoint onwards.
- **Migration history storage for Workers.**
  `createDurableObjectStorageWriter(ctx.storage, { prefix })` from
  `viborm/migrations/storage/durable-object` and
  `createR2StorageWriter(bucket, { prefix })` from
  `viborm/migrations/storage/r2`. Both publish with an atomic conditional
  create and load without `nodejs_compat`. A prefix may hold any character,
  one outside the Basic Multilingual Plane (an emoji) included.
- **Per-dialect migration entries.** `viborm/migrations/postgres`,
  `viborm/migrations/sqlite` and `viborm/migrations/mysql` have the API of
  `viborm/migrations` but register only their own dialect's migration driver,
  so a PostgreSQL Worker no longer bundles the MySQL, SQLite and libSQL
  migration code, and the SQLite and MySQL entries carry no PostgreSQL catalog
  code.
- **Recoverable PostgreSQL index builds and foreign keys.**
  `generate({ lowLock: true })` (CLI `viborm migrate generate --low-lock`)
  publishes indexes on existing tables as `CREATE [UNIQUE] INDEX CONCURRENTLY`
  steps and foreign keys as `NOT VALID` plus a separate `VALIDATE CONSTRAINT`.
  No step blocks writes, the large-table refusal applies to none of them, and an
  interrupted build leaves one attempt that `resolve` settles. Apply such states
  over a direct, unpooled connection.
- **Migration limits.** `createMigrationClient(client, { limits })` takes a
  `MigrationLimits`: `lockTimeout`, `statementTimeout`, `idleTimeout`,
  `lockWait`, `connectionWait` (milliseconds) and `largeTableRows` (rows,
  PostgreSQL only). It is accepted without `storage` or `tables`.
- `auditStorage(client)` from `viborm/migrations`: the SQLite storage audit
  behind `viborm check --db`, for runtime and Durable Object callers.
- `parse(schema, value, { allIssues: true })` in `viborm/validation` reports
  every issue of a payload. Client operations still report the first one.
- `recurse: { maxOccurrences: n }` on a recursive projection sets its output
  budget (default 10,000 occurrences per outer row).
- `viborm/bun-sqlite` accepts `options.timeout`, the busy timeout in
  milliseconds (default 5000), applied as `PRAGMA busy_timeout`.
- Driver hook `beforeForeignKeysOff()`, run on the migration connection before
  `PRAGMA foreign_keys=OFF` (a Durable Object driver calls
  `ctx.storage.sync()` there).
- Exported types: `MigrationApproval`, `InvalidIndex`, `DownPreviewEdge` and
  `StorageColumnAudit` from `viborm/migrations`; `SQLITE_MIGRATION_CAPABILITY`
  and `SqliteMigrationCapability` from `viborm/driver`.
- Docs: a guide, "Per-tenant schemas from Durable Objects"
  (/docs/migration/per-tenant-schemas-durable-objects), and "Bounded History
  with Checkpoints" in the migrate guide.

### Changed

#### Migrations: safety

- **`generate` asks before destructive changes.** Drops, type changes, a
  tightened NOT NULL, a narrower decimal and a required column without a
  default go to the `resolve` callback before anything is published, as in
  `push`. Without a resolver `generate` refuses with V11017
  (`MIGRATION_CONSENT_REQUIRED`); a rejected change refuses with V11010. The
  approvals are saved in the state and shown by `show()` and `reviewSql`.
  `viborm migrate generate` asks on a terminal, accepts `--accept-data-loss`, or
  uses `migrations.resolve` from `viborm.config.ts`; piped input or `--json`
  without either refuses.
- **`down` and `resolve` refuse what they cannot do safely.** `down` asks
  before a generated destructive rollback touches a table that holds rows
  (V11017 without a resolver, V11010 when rejected) and takes `expectRevision`
  (V11015 when the marker moved). `viborm migrate down` gains
  `--accept-data-loss` and `--expect-revision <n>` and asks on a terminal.
  `resolve({ outcome: "rolled-back" })` refuses while a manual opaque step
  committed (V11019) or may have committed (V11020).
- **`down({ dryRun: true })`** returns `edges` (each edge's rollback SQL) and
  `refusal` (what `down` would raise, or `null`); `DownResult` is a union on
  `preview`. `viborm migrate down --dry-run` prints both and exits non-zero
  where `down` would refuse.
- **PostgreSQL migrations run under limits.** `lock_timeout = 4s` and
  `statement_timeout = 10min` on every migration transaction, idle timeouts of
  1 s, and a 10 s wait for the migration connection on every dialect. A
  statement stopped by a limit fails with V11001 whose `cause` is the V5006 or
  V2002. Only `CREATE`/`DROP INDEX CONCURRENTLY`, `REINDEX … CONCURRENTLY`
  and `ALTER TABLE … DETACH PARTITION … CONCURRENTLY`, read from the
  statement's own words, run without the limits.
- **PostgreSQL refuses a large-table rewrite** (`apply`, `down`, `push`, and
  `push({ dryRun: true })`), before any statement: a type change, `SET NOT
  NULL`, a volatile default, or a `FOREIGN KEY`/`CHECK` without `NOT VALID` on a
  table the planner estimates above `limits.largeTableRows` (1,000,000) is
  V11009, also when the same path renames the table first.
- **`generate` refuses a manual `CONCURRENTLY` statement declared
  `execution: "transactional"`** (V11012); 1.1.0 published it and `apply`
  failed with V2001. It reads PostgreSQL's executable words, as the session
  does: `ALTER TABLE … DETACH PARTITION … CONCURRENTLY` counts, and a comment
  or string literal that mentions `CONCURRENTLY`, or SQLite or MySQL SQL, does
  not.
- **Hyperdrive and Neon `-pooler` are refused for migrations.** Effectful
  commands (`apply`, `down`, `reset`, `baseline`, `resolve`, `verify`, `push`)
  refuse a `*.hyperdrive.local` or `ep-…-pooler.…` host with V8002 before
  connecting, unless the driver is given `migrationSessionAttestation:
  "dedicated-session"`.
- **SQLite admission is positive.** Migrations run only on a SQLite driver that
  declares `sqliteMigrationCapability` (the stock `sqlite3` and `bun-sqlite`
  do). An undeclared custom SQLite driver is refused (V8002) by every migration
  command, `generate` and `check` included.
- **SQLite stepwise transitions are refused.** `generate` refuses a manual
  transition or rollback declared `execution: "stepwise"` with V11021
  (`meta.feature: "stepwise execution"`) before publishing it. `apply`, `down`
  and `reset` refuse one that 1.1.0 published, with the same error, before any
  of the path runs; `resolve` still settles an attempt 1.1.0 left unfinished.
- **SQLite rebuilds refuse to lose data.**
  - A rebuild that would drop a trigger or break a view, including one written
    after a leading SQL comment, is refused with V11009 naming each dependent.
  - A type change into INTEGER, REAL or TEXT storage converts each value
    exactly or aborts with nothing changed (V2005).
  - The foreign-key lift is proven: `PRAGMA foreign_keys` must read `0`
    (V11021), and each `DROP TABLE` must keep every referencing table's rows
    and keys (V11001, rolled back).
  - A rebuild on a driver without transactions is refused (V11021).
  - Dropping a `decimal(p,s)` domain converts the stored coefficient (`5.00`
    becomes `5`, not `500`); a fractional value aborts; decimal to TEXT, REAL
    or a list is refused (V8001).
- **SQLite zone-less DateTime text is read as UTC.** `YYYY-MM-DD HH:MM:SS[.fff]`
  (as `datetime('now')` writes it) is accepted by the storage audit and by
  rebuilds. After every program that runs manual SQL, VibORM rewrites the
  destination's DateTime and Time text into canonical storage in the same
  transaction; a value it cannot rewrite aborts with V11014 and the marker does
  not move. Typed-client input still needs `T` and a zone.
- **SQLite migrations hold the write lock.** Every effectful command reads the
  marker inside `BEGIN IMMEDIATE`, waiting up to `limits.lockWait` (10 s). A
  concurrent runner gets `noop` or V11015 instead of its first colliding
  statement's error.
- **A reorder-only document is a `noop`.** `generate` publishes nothing for a
  schema that only reorders models or fields.
- **`push` refuses to orphan polymorphic rows**: a stored discriminator the
  schema no longer declares refuses with V11010, as `generate` already did.
- `resolve({ outcome: "retry" })`, `reset()` and `reset({ dryRun: true })`
  refuse, before any effect, what `apply` refuses about the program they run:
  a SQLite rebuild that would drop a manual trigger or break a view (V11009), a
  PostgreSQL rewrite of a table above `largeTableRows`, and on PlanetScale Neki
  a data statement after a schema change (V11021).
- PlanetScale Neki: `apply`, `down` and `push` refuse, before any effect and
  with V11021 naming both statements, a transaction that runs a data statement
  after a schema change (Neki plans each statement against the schema committed
  before its transaction).
- PostgreSQL: renaming a column or a table also renames the names derived from
  it: a per-column enum type (`<table>_<column>_enum`, by `ALTER TYPE …
  RENAME`), and an index, unique constraint or foreign key named after its
  table and columns (`_idx`, `_key`, `_fkey`). Such a rename was refused with
  V8001 (a unique index), asked as a destructive drop or type change (an enum
  without `name`), or rebuilt its index. A table rename also moves an index, unique or foreign
  key whose name takes the derived shape `<table>_…_idx` (`_key`, `_fkey`)
  whatever follows the table's name: a compound unique over `.map()`ped
  columns, a named compound unique, an index over a mapped field. A name you
  set yourself in that shape moves with the table; any other custom name stays
  as it is.
- MySQL: renaming a table, or a column, with a derived unique, index or
  foreign key is no longer refused with V8001. The rename carries `RENAME
  INDEX`; a foreign key is dropped and added under its new name in the same
  `ALTER TABLE`, which MySQL runs as a table copy.

#### Migrations: outcomes and recovery

- A statement a migration dispatches that the database refuses fails with
  `MigrationError` V11001 (`meta.providerCode`/`providerSqlState`, provider
  error as `cause`) instead of the driver's `QueryError`/`ConstraintError`. A
  refused PostgreSQL catalog read is V11001 naming the read and its SQLSTATE.
- A failed transactional `apply` leaves a durable `failed` event, shown by
  `status().lastFailure`; a failed first apply keeps the two control tables.
- A lost COMMIT reply is decided by re-reading the marker: `applied`, or V11020
  (`MIGRATION_AMBIGUOUS_COMMIT`). A failure to end the session after a commit is
  an `applied` with `warnings`.
- A lost migration connection fails with retryable V1001 and nothing more is
  sent on it (node-postgres, postgres.js and Bun SQL). postgres.js
  `CONNECTION_DESTROYED`, `CONNECTION_ENDED` and `EPIPE` map to `ConnectionError`
  (V1001) instead of `QueryError`.
- An INVALID index left by an interrupted concurrent build no longer breaks
  every command: `status()` lists it in `invalidIndexes`, schema-comparing
  commands refuse with V11023 (`MIGRATION_INVALID_INDEX`), and `resolve` drops
  or rebuilds it.
- A marker the history does not hold: `status()` returns
  `markerState: "ahead" | "unknown"` instead of throwing V11002, `verify()`
  returns `{ ok: false, markerState }`, and `apply({ ifAhead: "noop" })`
  boots without touching the database.
- `apply` starts again when no marker exists and every attempt is closed;
  `baseline` accepts the same histories.
- A transactional group writes one `applied` event per state instead of
  `started` and `step-confirmed` events, and a step that fails inside it reports
  V11001 or V11014 instead of V11009/`MIGRATION_PARTIAL_EFFECT`. Every command
  except `log()` reads only the open attempts and the latest failure.
- An edge that validates a constraint commits alone.
- `baseline`, `down`, `resolve({ outcome: "retry" })` and `reset` prove the
  live schema with the catalog digest; a digest defect is `INTERNAL_ERROR`
  instead of `MIGRATION_DRIFT`.
- The ledger has a new event kind, `reanchored`, written only by `reanchor()`.
- PostgreSQL stores each partial-index predicate in the marker row
  (`predicates`) when `apply()` reaches a state.
- `generate({ from: null })` on a populated history publishes a checkpoint when
  the schema equals the single leaf, and otherwise refuses with V11012.
- A push consent is no longer tied to the client that previewed it;
  `PushTargetIdentity` loses `bindingId`.
- SQLite: a force-reset plan whose tables hold foreign keys lists `PRAGMA
  defer_foreign_keys = ON` (it had no statement there, and crashed), which
  changes `push({ forceReset: true })` plan hashes and reset clear-dispatch
  identities for those schemas.
- The tenant migrator applies a tenant's first `change()` when given
  `beforeDestructive` (1.1.0 refused it with V11012).
- Tenant migrator: a transport `apply` refuses (a Neon `-pooler` host or
  Hyperdrive without the attestation) is `refused` with V8002 before `generate`
  publishes anything; it was `failed`, with a published state left behind.
- Tenant migrator: `error` carries `causeCode`, the code of its cause, and
  `providerSqlState`, the server's SQLSTATE, when there is one.
- `down({ resolve })`: the resolver is asked with no transaction open, and the
  lock is let go while it answers. It was asked inside the locked transaction,
  so on PostgreSQL a resolver slower than `idleTimeout` (1 s by default; an
  interactive prompt) had the server end the session (25P03) and `down` failed
  with V1001; on SQLite every other writer got `SQLITE_BUSY` while it waited.
  The rollback then takes the lock again and re-reads the marker and the open
  attempts: if another command moved the marker, or left an attempt open,
  meanwhile, `down` refuses with V11015 and runs nothing.
- A manual stepwise statement the database refused whole (one statement, such
  as a unique-key violation or `lock_timeout`) committed nothing: it fails with
  V11001 (`MIGRATION_FAILED`, `meta.effectState: "none"`, `meta.partial:
  true`) instead of V11020, its refusal is recorded in the ledger, and
  `resolve({ outcome: "rolled-back" })` closes its attempt once the origin
  checks hold. The attempt stays open until then, so the tenant migrator
  reports it as `ambiguous` and does not retry it. A `CALL`, `DO`, `EXECUTE` or
  `CONCURRENTLY` statement, which can commit part of its work before failing,
  still reports V11020.
- Migration errors keep their metadata and keep a thrown non-Error as `cause`;
  `MIGRATION_PATH_REQUIRED` (V11013) and the `createMigrationClient` options
  refusal (V4002) have new messages.

#### Migrations: transports and packaging

- **PostgreSQL migrations take a transaction-scoped lock** in each migration
  transaction, so every command runs through PgBouncer in transaction mode.
  Only stepwise work takes a session lock. A later group re-reads the marker
  and refuses with V11015 if it moved.
- PostgreSQL: a command waiting for the migration lock waits outside any
  transaction, instead of one statement looping on the server. Each locked
  transaction sets its limits and tries the lock in one statement; a refused
  try rolls back, then the command tries again with one autocommit statement
  after each pause (50 ms, doubling to 250 ms, jittered) until the lock is
  free or `lockWait` is spent (V11005). The wait holds no snapshot, so another
  command's `CREATE INDEX CONCURRENTLY` (a `lowLock` step) is no longer held
  up until the waiter gives up, and the seed-2 tenant battle sends about 33
  statements per change instead of 62. Neon HTTP keeps the one-statement wait,
  since one request cannot loop across requests.
- PostgreSQL: `apply`, `baseline` and `reset` create the migration control
  tables in a transaction of their own, committed before the first marker; the
  lock is taken again and the marker re-read before work continues. A
  `baseline` refused by its live proof now leaves the empty control tables
  behind, as a failed first `apply` already did.
- PostgreSQL: partial-index predicates are deparsed through regular scratch
  views in the estate's schema (created, read and dropped in one transaction,
  under a random name) instead of temporary views. The deparsed text is
  unchanged.
- **Neon HTTP runs `apply()`**, one HTTP request per transactional group.
  Stepwise transitions and destinations the one-statement digest cannot prove
  (a partial index) are refused with V11021. The other commands still refuse
  (V8002). A request refused for the lock or a moved marker records no
  `failed` event: the group never ran.
- **`createFsStorageWriter` is exported only from
  `viborm/migrations/storage/fs`.** `viborm/migrations` loads no Node builtin
  and runs on Workers without `nodejs_compat`.
- `viborm/migrations/tenant` registers no migration driver; the dialect entry
  you import does.
- `sideEffects` in `package.json` lists the four migrations entries instead of
  `false`.
- `createStorageConformanceSuite()` runs nine cases instead of four.

#### Schema and drivers

- **PostgreSQL: only a generated uuid gets `DEFAULT gen_random_uuid()`.** A
  caller-supplied uuid (`.uuid()` off the key, `.id({ generate: false })`, or one
  with its own `.default(...)`) gets none, so the next `generate` or `push`
  emits one `ALTER COLUMN … DROP DEFAULT` per affected column.
- **Connection URL and options combine key by key.** On `viborm/pg`,
  `viborm/postgres` and `viborm/mysql2`, the URL supplies only the keys it
  carries and every key set in `options` wins. `viborm/pg`'s
  `options.connectionString` wins over `databaseUrl`. On `viborm/pg` and
  `viborm/postgres`, an undefined or empty `databaseUrl` with no host, pool or
  client throws V1004.
- Every driver's `createClient` refuses a configuration key it does not read
  (V1004), for example `databaseUrl` on `viborm/sqlite3`.
- `viborm/sqlite3` keeps the `options.timeout` you pass instead of 5000 ms.
- `viborm/mysql2` refuses TLS URL settings it cannot honour with its own
  messages.
- `sslrootcert=system` in a PostgreSQL URL is read by `viborm/pg` and
  `viborm/postgres` as `sslmode=verify-full`.
- `@cloudflare/workers-types` peer range is `^4 || ^5`.

#### Client

- **To-many nested writes accept any verb order.** `{ connect, disconnect }`
  and other adding-before-clearing spellings no longer fail with V4001; they
  run in the fixed clear-first order (`disconnect, delete, set, updateMany,
  deleteMany, update, upsert, connectOrCreate, connect, create, createMany`).
- **JSON `{ set: value }` is the write envelope on create too**: `create`,
  `createMany`, both `upsert` arms and nested creates store `value`, as update
  did.
- **Caller-input mistakes are `ValidationError` (V4001)** with the key in the
  issue path: an empty `groupBy` `by` (was V2001); an `orderBy` or `having`
  field outside `by` (was V9001); a `select` that names nothing at any depth,
  `select: { _count: true }` on a model with no to-many relation included (was
  V9001; `createMany` now refuses before writing); a JSON null sentinel under
  `path` or used as a filter.
- A recursive projection over its output budget is `UnsupportedOperationError`
  (V8003, `meta.feature: "recursive output budget"`) instead of V4001.
- A `ValidationError` names its model (`Validation failed for user.create: …`),
  and a union refusal reports the failing member's own issue.
- A BigInt field accepts an integer string (`"-42"` reads as `-42n`).
  `toJsonSchema` describes BigInt as an integer string and exports decimal
  precision and identifier formats as patterns.
- A `_sum` that leaves its type's range no longer fails the call: a `number`
  sum returns `±Infinity`, a `bigint`/`decimal` sum is exact on SQLite, an
  `int` sum past 2^53 returns the nearest double. `having` and `orderBy` on a
  `_sum` use the same total.
- `in`/`notIn` lists bind as one parameter on PostgreSQL (`= ANY($1)`) and,
  past 25 members, on the SQLite family (`json_each(?)`). Shorter SQLite lists
  keep a parameter per member, so a key list beside another indexed column
  still seeks the primary key without `ANALYZE`. A `bytes` list past 25
  members needs SQLite 3.41 (`unhex`). An `OR` of equalities on one column is
  sent as `in`, and other long `OR`s are balanced trees.
- Nested one-to-many `create` lists send one multi-row INSERT per child table,
  and a counter `upsert` on one unique key is one `INSERT … ON CONFLICT DO
  UPDATE` on PostgreSQL and SQLite.
- The client types reject a misspelled key beside a correct one in nested write
  data, a nested `select`/`include`/`where`, a root `where` operator object and
  a `groupBy` `orderBy` outside `by`.
- Editor hovers over `RelationLinks<S>` and `$schema` relation targets print an
  equivalent but differently shaped type; inferred results and emitted
  declarations are unchanged.

### Fixed

- Works on PlanetScale Neki: two-term recursive CTEs; no whole-row reference in
  introspection; introspection errors name their query.
- Works on PlanetScale Neki: `apply`, `baseline`, `verify`, `status`, `down`
  and `reset`, partial indexes included. Stepwise transitions (and `lowLock`
  steps) do not run on Neki yet.
- SQLite `push`: rebuilding a table with an expression default, such as
  `s.dateTime().now()`, no longer fails with V2001, and the rebuild no longer
  copies a `sqlite_autoindex_*` name into its UNIQUE constraint. Present in
  1.1.0.
- PostgreSQL: a partial-index predicate combining `BETWEEN` with `AND` no longer
  fails its first `apply` with false drift (V11014).
- PostgreSQL: float defaults at or above 1e21 no longer fail `push` with V11014.
- `viborm/pglite` accepts a PGlite instance from another copy of
  `@electric-sql/pglite` (1.1.0 failed every transaction with V5001).
- R2 history storage: losing a publish race with R2 error 10058 returns
  `identical` or V11022 when the winner is readable.
- Workers with `nodejs_compat`: a refusal raised before any I/O no longer
  surfaces as an unhandled rejection.
- A PostgreSQL `apply` no longer reports the large-table preflight as "NaN
  rows" when `EXPLAIN` gives no estimate; it names the plan line.
- Migration commands: a lost connection, a lock wait that ran out, or another
  retryable failure while reading the control tables is reported as itself
  (V1001, V1002, V11005, …), no longer as V11009 "Migration control tables
  cannot be authenticated". A PostgreSQL command reopens its lock on the read
  that follows one of its own commits (a stepwise or `lowLock` step), so under
  contention the tenant migrator refused such a change instead of retrying it.
- `migrations.reset()` and `reset({ dryRun: true })` on SQLite no longer fail
  with an uncoded `Error` ("Cannot drop foreign key") on any schema with a
  relation, and `push({ forceReset: true })` no longer fails the same way. The
  SQLite clear defers foreign keys to COMMIT, so tables whose keys form a cycle
  or reference themselves are cleared too.
- SQLite `reset()` replays a table recreation with foreign keys lifted and
  checked, as `apply` does. `ON DELETE CASCADE` / `SET NULL` deleted or nulled
  the child rows a replayed manual migration wrote, and verify still passed.
- `viborm/pg`: a password callback in `options` beside `databaseUrl` or
  `options.connectionString` is refused at construction with
  `ClientInitializationError` (V1004). node-postgres replaced it with the URL's
  password, or none, and every connection failed to authenticate.

### Performance

- PostgreSQL: an `apply()` with nothing to do sends 2 statements instead of
  about 30, estates with partial indexes (soft delete) included. Every command
  reads the control plane in 3 statements instead of 5.
- PostgreSQL: a two-operation transactional change sends 3 control statements
  while holding the table lock instead of 17.
- Migration commands cache parsed artifacts per process: a 200-state history
  loads in about 11 ms warm instead of 190 ms.
- A nested `create` of 25 posts sends 5 statements instead of 29 on SQLite and
  4 instead of 28 on PGlite.
- SQLite: a page of 100 posts with their tags (many-to-many) went from about
  7.8 ms to 0.8 ms.
- Type-checking a 100-model schema (TypeScript 5.9): a three-level include
  1.66M instantiations to 311k, a nested create with include 1.66M to 347k, a
  filtered select 1.53M to 311k (2.1 s to 0.65 s).

### Upgrading from 1.1.0

- **Upgrade every machine and CI job together** that runs migration commands
  or reads the history. 1.1.0 refuses three things 1.2.0 writes:
  - a destructive state's `approvals`: keep 1.2.0 for any history that holds
    one;
  - the PostgreSQL marker's `predicates` key (V11012). To run 1.1.0 against the
    database again, first run
    `UPDATE "<schema>"."_viborm_migration_state" SET payload = (payload::jsonb - 'predicates')::text WHERE singleton = 1;`
  - a `reanchored` event (V11012). To run 1.1.0 again, run
    `DELETE FROM "<schema>"."_viborm_migration_log" WHERE kind = 'reanchored';`
    (on MySQL and SQLite drop the `"<schema>".` qualifier; MySQL keeps it, with
    backticks, when the client sets a namespace).
- **PostgreSQL migration role:** commands that compare partial indexes
  (`apply`, `baseline`, `verify`, `down`, `reset`, `push`) need `CREATE` on the
  estate's schema instead of `TEMP` on the database. A role that changes the
  schema already has it; grant it to a role that only applies data-only
  transitions.
- **PlanetScale Neki:** put a data change that depends on a schema change in a
  state of its own, then run `apply({ to: <schema state> })` and `apply()`.
- **Destructive changes:** pass `resolve` to `generate` and `down`, for example
  `resolve: (c) => (c.type === "destructive" ? c.proceed() : undefined)` or
  `lenientResolver`. CI jobs running `viborm migrate generate` or `migrate down`
  on such changes pass `--accept-data-loss` or set `migrations.resolve`. A
  relative `down({ steps })` should pass `expectRevision`. When
  `resolve --rolled-back` refuses with V11019/V11020, finish by hand and run
  `resolve --complete`. Scripts that check only the exit code of
  `migrate down --dry-run` now fail where `down` would; narrow `DownResult` on
  `preview`.
- **Limits:** a migration that waits over 4 s for a lock or runs over 10 min
  now fails; re-run it, or raise `limits` (`0` turns a server limit off). A
  V11009 large-table refusal runs from a job with
  `limits: { largeTableRows: 0, statementTimeout: 0 }`, or use
  `generate({ lowLock: true })` for indexes and foreign keys. A manual
  `CONCURRENTLY` transition must declare `execution: "stepwise"`.
- **Hyperdrive and Neon:** migrate through the direct endpoint (drop `-pooler`;
  use the origin URL instead of Hyperdrive). Pass
  `migrationSessionAttestation: "dedicated-session"` only after verifying the
  endpoint keeps one server session per connection. PgBouncer in transaction
  mode now works without it. `apply()` over Neon HTTP migrates instead of
  throwing V8002: remove a fallback that relied on it, and keep a session client
  for the other commands, stepwise and partial-index changes.
- **Custom SQLite drivers** that run migrations add
  `readonly sqliteMigrationCapability = SQLITE_MIGRATION_CAPABILITY;` after
  confirming its claims, need transactions for rebuilds, and on Durable Objects
  implement `beforeForeignKeysOff()`.
- **SQLite stepwise transitions:** declare SQLite manual work, rollbacks
  included, `execution: "transactional"`. Apply, roll back or reset across a
  stepwise state 1.1.0 published with 1.1.0 while a database still needs it;
  regenerate an unapplied one as `execution: "transactional"`.
- **SQLite rebuilds:** drop the triggers or views a V11009 names before the
  change and recreate them after; clean values that do not convert exactly
  before a type change; a decimal column retyped to `int`/`bigint` under 1.1.x
  holds coefficients (divide by `10^scale`); regenerate unapplied 1.1.x
  transitions to get the checked copies.
- **SQLite DateTime:** remove manual `replace(col, ' ', 'T') || 'Z'` repair
  steps, and run `viborm check --db` before a manual migration on an existing
  database.
- **Reorder-only documents:** treat `outcome: "noop"` (`stateId: null`) as
  nothing to apply.
- **`generate({ from: null })`** on a populated history: omit `from` to keep
  generating ordinary states.
- **Error codes:** catch V11001 (read `error.cause` or
  `meta.providerSqlState`) where you caught `QueryError`, `ConstraintError`,
  V2xxx, V5006 or V2002 from migration commands, or V11009 from a refused
  catalog read; treat V1001, V1002 and V11020 as retryable; read `apply()`'s
  `warnings` instead of alerting on V11005 after success; handle V11001 and
  V11014 where you matched V11009 or `MIGRATION_PARTIAL_EFFECT` from a
  transactional apply; handle `INTERNAL_ERROR` beside `MIGRATION_DRIFT` from
  `baseline`, `down`, `resolve` and `reset`; match V11023 instead of V8001 for an
  invalid index, and `status().markerState` instead of V11002/V11022 for version
  skew. Wherever you match V11020 after a stepwise `apply` or `down`, also match
  V11001 with `meta.partial === true`, and settle its attempt with
  `resolve({ outcome: "rolled-back" })`. Match migration errors on `code`, not
  message text.
- **Ledger and status readers:** expect one `applied` event per state from a
  transactional apply; check `marker`, not the presence of the control tables;
  handle `"reanchored"` in a switch over `LedgerEventV1["kind"]`. Push consents
  saved by 1.1.0 are stale (V11018): preview again, and stop reading
  `bindingId`. On SQLite, so is a force-reset consent for a schema with
  foreign keys taken before the upgrade: take a fresh
  `push({ forceReset: true, dryRun: true })` preview.
- **Imports:** `import { createFsStorageWriter } from
  "viborm/migrations/storage/fs"`. Next to `viborm/migrations/tenant`, import a
  dialect entry such as `import "viborm/migrations/postgres";`. Custom storage
  writers must pass the nine conformance cases.
- **PostgreSQL uuid defaults:** run `migrate generate` once per history and
  apply the `DROP DEFAULT` everywhere (`push` shows the same diff); raw SQL that
  relied on the database inventing those uuids must supply them.
- **Driver configuration:** remove keys a driver does not document (on
  `viborm/sqlite3`, `dataDir` replaces `databaseUrl`); remove from `options` any
  value you relied on the URL to override; set or omit a `databaseUrl` that may
  be undefined; on `viborm/sqlite3`, remove `options.timeout` to keep 5000 ms. A
  URL combining `sslrootcert=system` with a weaker `sslmode` now verifies TLS.
  PlanetScale users stay on `@planetscale/database` 1.x. On `viborm/pg`, pass
  a password callback with `host`, `user` and `database` in `options` and no
  URL.
- **Nested writes:** a payload naming one target in a clearing and an adding
  verb meets the clearing verb first; split it if the removal must win.
- **JSON:** to store a document whose only key is `set` through a create, write
  `{ set: { set: value } }`.
- **Validation:** catch `ValidationError` (`V4001`) and read
  `error.issues[0].path` for the mistakes listed above; catch the recursion
  budget as `UnsupportedOperationError`; match `error.meta.model` instead of
  message text; check types before VibORM if a BigInt field must refuse
  strings; regenerate published JSON Schemas.
- **Aggregates:** test `Number.isFinite(result._sum.field)` for a `number`
  sum and `Number.isSafeInteger` for an `int` sum, or declare `s.bigInt()`;
  grouped `orderBy` on an overflowing sum may reorder rows.
- **Logged SQL:** `in` lists appear as one parameter (on SQLite past 25
  members, which for a `bytes` list needs SQLite 3.41), nested `create` lists as
  one multi-row INSERT, counter upserts as one `INSERT … ON CONFLICT`, and
  many-to-many pages join the junction first: update statement counters, log
  filters and fingerprints. Manual chunking of large `in` lists can go.
- **Types:** fix the misspelled keys `tsc` reports; write out whole nested
  write objects, root operator objects or nested `where`s instead of passing a
  type parameter, and narrow a `groupBy` `orderBy` type to the grouped fields.
- **Migration lock (PostgreSQL):** each locked transaction opens with
  `BEGIN` and one `SELECT set_config(…), …, pg_try_advisory_xact_lock(…) AS
  acquired`; while a command waits, logs show `ROLLBACK`, then
  `SELECT pg_try_advisory_xact_lock(…) AS acquired` every 50 to 250 ms,
  instead of one `WITH RECURSIVE lock_attempt` statement: update statement
  counters and log filters.
- **`down({ resolve })` (PostgreSQL):** a `down` that asks its resolver can
  now fail with V11015 when another command moved the marker while the
  resolver answered; run it again.
- **Renames (PostgreSQL, MySQL):** a rename refused before can be generated
  now; its SQL carries the derived names' `RENAME` statements. States published
  earlier keep their SQL. A name you set yourself is not renamed, unless it
  takes the derived shape `<table>_…_idx` (`_key`, `_fkey`): to keep such a
  name across a table rename, give it a name that does not start with
  `<table>_`, or expect `generate` to drop and recreate it under the declared
  name.
- **Tenant migrator:** handle V8002 as `refused` (use the direct endpoint), and
  read `error.causeCode` and `error.providerSqlState` to diagnose a failure
  received over RPC.

## 1.1.0 — 2026-10-10

Adds recursive relation filters, fixes the regressions found in the round-2
review of 1.0.0, and removes per-operation work that protected nothing.

### Added

- **Recursive relation filters.** A `where` filter on an ordinary self relation
  accepts `recurse` and quantifies over the relation's transitive closure. This
  covers a foreign key such as `parent`/`children`, or a junction such as
  `team.parents`/`team.children`.
  - Example: `{ parent: { recurse: true, self: true, some: { grants: { some: {
    userId } } } } }` matches a document when it, or any ancestor, carries the
    grant.
  - `recurse` takes the same options as in `select`/`include`: `true` follows
    100 levels, `{ depth: n }` follows 1–1000 levels, `{ depth: false }` is
    exhaustive.
  - `self: true` includes the row itself. `some`/`every`/`none` take the related
    model's full `where`; with `recurse`, a to-one relation accepts them too.
  - Cycles and diamonds terminate, and each reached row counts once. Rows
    hidden by `softDelete` or a `rows` extension stop the walk.
  - It compiles to one correlated `WITH RECURSIVE` inside `EXISTS`. It works in
    every read, `count`, aggregates, `updateMany`/`deleteMany`, and nested
    inside other relation filters.
- **`viborm check --db`** audits SQLite-family storage: non-canonical
  DateTime/Time text, decimal columns without VibORM's scaled-integer storage,
  and audited columns missing from the database. It exits 1 when any exists,
  prints the repair route and adds a `storage` report to `--json`.

### Fixed

- **SQLite, libSQL, bun:sqlite and D1: typed queries no longer inspect physical
  storage.** In 1.0.0, every statement on a model with a DateTime, Time or
  Decimal column was surrounded by a catalog read, `BEGIN IMMEDIATE`, a storage
  assertion and `COMMIT`; DateTime and Time columns also scanned the whole table
  twice. A primary-key lookup on a `createdAt` + `updatedAt` model took 82 ms at
  1k rows and 7.7 s at 100k. D1 refused every query on a model with a text
  DateTime column (statement too long, or pattern too complex). One
  non-canonical timestamp row made the whole model fail with V8003. A typed
  statement now sends only its own SQL: one statement per `findUnique`, about
  0.05 ms at 100k rows, and no write lock for reads.
- **libSQL: a `SQLITE_BUSY` while opening a transaction no longer loses later
  writes.** The SDK reused a connection left inside the failed `BEGIN`, so later
  writes were acknowledged and never committed. The client is now quarantined
  (V1003) as it already was for a busy statement.
- **`where: { field: 0 }` on an int or bigint column no longer throws** "Explicit
  zero is not portable for an auto-increment field" when an `.increment()` id
  was built first. The zero refusal applies to the auto-increment id on create
  only.
- **Push never renames a table without a named pair.** `lenientResolver` and the
  documented resolver could rename another application's table into a new
  model, labelled non-destructive. `lenientResolver` now renames columns only
  and leaves table pairs undecided, in push and in `migrate generate` alike:
  name each table pair in a resolver. Every table rename is destructive and
  needs consent.
- **PostgreSQL: adding enum values uses `ALTER TYPE … ADD VALUE [BEFORE …]`
  again.** 1.0.0 recreated the type for an append, rewriting every table using
  it, and failed when a view, rule or CHECK depended on the column. The type is
  replaced only for removals, reorders, and when the same migration may use a
  new value (a default naming it, a column converted to the enum, or a new
  partial-index predicate naming the enum or one of its columns); any such
  replacement still fails on a dependent view, rule or CHECK (#85).
  `apply`, `down` and `reset` commit after a migration that adds enum values.
- **postgres.js: a `BEGIN` that cannot connect leaves the client usable.** It
  rejects with the retryable V1001 instead of quarantining the client with V5001
  until `$disconnect()`.
- **`s.enum()` accepts a readonly tuple**, so the documented
  `const STATUS = [...] as const` recipe compiles and keeps its literal union.
- **libSQL: BigInt keys read from a many-to-many junction are exact** with a
  supplied client in `intMode: "number"`.
- **MySQL: `updateMany`/`deleteMany` filtered through a relation now match the
  rows that matched before the statement.** MySQL evaluates such a filter row
  by row while the statement, and the cascades it fires, change the rows the
  filter reads, so a self relation or a cascading delete could change or remove
  the wrong rows. The filter now reads the matching keys first, in the same
  statement, as PostgreSQL and SQLite already answered.

### Performance

- `exist()` and unpaged `count()`/`aggregate()` read the filtered table
  directly instead of a subquery ordered by primary key: `count()` on 200k rows
  went from about 1.8 ms to about 30 µs on SQLite and from about 35 ms to 10 ms
  on PGlite.
- A supplied libSQL client no longer sends a setup statement before its first
  query: one Turso round trip less per client.
- Nested writes on D1, Neon HTTP and MySQL batch routes no longer send a
  `DELETE` that could never match.
- bun:sqlite reuses compiled statements through its own `query()` cache.

### Changed

- **TypeScript 5.9 is the minimum supported version (was 5.8).** On 5.8 a
  three-level include over a 100-model schema fails with TS2589. The package
  gate type-checks that schema as an installed consumer on 5.9.
- libSQL: a supplied client may use intMode `"number"` or `"bigint"` (1.0.0
  refused `"number"` with V1004); `"string"` mode is not supported for typed
  reads.
- Documentation: the homepage states the V1 status; the configuration and
  Cloudflare KV examples run as written; the Raw SQL page warns about compact
  ids stored as bytes, and the vector page about hand-made HNSW indexes. The
  postgres.js page documents its two round trips per query, the
  `options.prepare` opt-in, and `viborm/pg` as the one-round-trip driver.
- On a to-one relation filter, the key `recurse` now always selects the
  recursive filter. Filter a target field literally named `recurse` through
  `is`: `{ parent: { is: { recurse: … } } }`.

### Upgrading from 1.0.0

- **SQLite databases written by another tool or by an RC.** Typed queries no
  longer check stored values. Timestamps stored as non-canonical text are
  missed or misordered by filters until repaired. A foreign `DECIMAL(p,s)`
  column that VibORM never pushed or migrated reads whole numbers as scaled
  coefficients (3 reads as 0.03). Run `viborm check --db`, and adopt foreign
  tables through push, migrate or a baseline; see the SQLite migration guide.
- **PostgreSQL migrations generated by 1.1.0 that add enum values** must be
  applied, rolled back and reset by 1.1.0 or later.

## 1.0.0 — 2026-10-09

- Repair the confirmed transaction, driver lifecycle, SQLite storage, scalar,
  nested-write, cache, type and migration defects from the October 8 adversarial
  review. Provider qualification and remaining product gaps are recorded in the
  remediation report.
- Support Neon serverless 1.2 and libSQL 0.18; require a fixed SQLite library floor.
  Raw SQL remains physical, while typed DateTime, Decimal, ID and vector values
  have explicit admission and decoding contracts.
- Refuse unsafe schema/index adoption before effects; preserve migration atomicity,
  canonical temporal defaults and JSON null distinctions.
- Load TypeScript config and project environment files in the CLI; correct the
  installation and persistence recipes. Ship third-party license notices.
- Preserve exact cyclic relation types when applications export inferred clients
  or client factories and emit declarations. No getter annotations or codegen
  are required. Rebuilding a client from separately emitted raw cyclic models
  retains its documented limitation.
- Keep PostgreSQL migration rename planning, generated constraint names and
  rollback consistent. Apply accepted table and column renames before enum
  changes that use their new names, retaining enum array and default metadata.

- **Fixed: an unlimited soft delete no longer reads every candidate key to
  lock them.** Before tombstoning a model that a restricting relation
  references, a `deleteMany` without `limit` locked its candidates by reading
  all their keys into memory. PostgreSQL and MySQL now take the same locks
  with one counted row back; SQLite, which has no row locks, skips the read.
  A `deleteMany` with `select` still reads one key per row it returns.
- **Fixed: a limited soft delete checks every value its statements bind.** A
  soft `deleteMany` with `limit` chose its window of locked keys by counting
  the keys alone, so a long `in` list or a selected result re-read by key
  without `RETURNING` (MySQL) could still fail with "needs N bound values,
  above the verified limit". The keys are still capped at half the bind
  budget, and the compiled statements, with everything they bind, are now
  checked too; past either, the window is the key range. In an array
  transaction the window is SQL beside the caller's filter, which is then
  bound twice; past the budget it is refused before anything is written.
- **Fixed: a mutable control value no longer keys shared state.** A control
  value holding a `Date` or bytes, or a frozen object whose getter changes its
  answer, could key a row filter or a cached read whose value then changed
  under it. Such a value, and one holding a getter or a non-enumerable
  property, now binds its row filters for its call alone and its read is not
  cached.
- **Fixed: a dropped `pg` connection no longer ends the process.** While a
  `$transaction` (or a migration's reserved session) held a pooled client,
  nothing listened to that client's `error` event: a server restart, failover
  or terminated backend crashed Node with an unhandled `error`, and code that
  contained it could commit and return the broken client to the pool. The
  transaction now rejects with that failure, never commits after it, and
  releases the client so the pool destroys it.

## 1.0.0-rc.5 — Release candidate

- **Performance: a client created per request.** Clients built over the same
  schema object share the schema's validation, registries and prepared
  queries, so a client created per request (a Worker, a serverless handler)
  no longer rebuilds them; better-sqlite3 reuses its prepared statements per
  SQL text; SQLite and D1 collection reads decode positional rows; first-use
  code stays out of the cold path, and the result cache loads with
  `viborm/cache`, not with the client. The shipped bundle is about 36 KiB
  smaller.
- **Added: `viborm check`**, a CLI command that runs the full schema
  validation, and `createClient({ skipSchemaValidation: true })` for an
  application that already ran it: the client then resolves relations only.
- **Behaviour change: `v.array` reports a hostile array** (a revoked proxy, a
  throwing read) as a validation issue instead of throwing.
- **Behaviour change: malformed binary data from a driver is refused**
  instead of decoded leniently. Every shipped driver returns well-formed
  values.
- **Behaviour change: `isRetryable()`** on an error carrying an unregistered
  code answers "not retryable" instead of throwing.
- **Fixed: cache keys accept a value reached twice.** A cached read whose
  arguments reused one array or object (`{ id: { in: ids }, parentId: { in:
  ids } }`) failed with "Circular reference in cache key args"; only a real
  cycle is refused now.
- **Fixed: `push` reads the database catalog one statement at a time.** It
  read every catalog query at once on its one session, which node-postgres
  queues and warns, on every `push`, that pg@9 will refuse.
- **Added: `viborm/soft-delete`, the official soft-delete extension.**
  `softDelete({ models, actor })(client)` turns deletes of the named models
  into tombstones (the call's time in a nullable `DateTime` field, and
  optionally the actor), hides tombstones from every query that selects rows,
  and adds `restore`/`restoreMany`. `deleted: "without" | "with" | "only"`
  chooses the rows of one call; `mode: "hard"` deletes physically (a purge
  also says `deleted: "only"`, see the guide's warning). The extension is
  one file of about 100 lines, built only from the public capabilities below,
  in its own entry point: the root entry never imports it.
- **Added: three extension capabilities, `controls`, `rows` and `deletion`.**
  `controls` declares call arguments (a closed list or a Standard Schema,
  placed on reads, writes or named
  operations; a schema may be an object or a function carrying
  `~standard`, such as an ArkType type), checked once before request
  handlers and visible only to the declaring extension's handlers
  (`context.controls`). `rows` declares row filters per model, one
  set per mode, chosen per call by a control; core applies them at every
  place a query selects rows (root reads and writes, aggregates, cursors,
  every relation, quantifiers, counts, ordering, recursion, nested write
  targets). A to-one relation whose target is filtered out reads `null` and,
  on a client with `rows`, is typed `| null`
  when its target model has an entry (or the same field and relation names as
  one); a reference to a missing row is still an error. `deletion` turns a delete of the named
  models into an update with the call's one time and constant data, refused
  while a visible row still references it through a restricting foreign key
  (on PostgreSQL and MySQL it locks its candidates before that check, so a
  concurrent `connect` cannot leave a live row referencing a tombstone),
  unless the call's controls match `removeWhen`. A cached read that receives
  a control is keyed on its value and, on a client with `rows`, on the `rows`
  declarations; a read that receives none keeps today's key. Definitions are
  trusted: VibORM does not check a declaration at runtime.
- **Added: `data`, an extension capability that writes fields.** For the
  models it names, an extension writes fields on every create (`create`) and
  every update (`update`) of them: root and nested, one row or many, both
  arms of an `upsert`, and the update a soft delete makes. A value is a
  constant, `{ control: "<name>" }` for the value the call passed, or, on an
  update, one of the field's update operators such as `{ increment: 1 }`. A
  `connect` or `set` that only moves a foreign key, and a delete that stays
  physical, write nothing. When two extensions write the same field, the one
  applied later wins. An extension now has ten capabilities. A field the
  schema requires may be left out of a create when an extension writes it
  on that call, a required foreign key such as `tenantId` included. When
  TypeScript knows the models the `data` entry names (written inline, or
  passed to a recipe as a written list), the client's types agree: those
  fields are optional in its create data, nested creates included, and keep
  their own types.
- **Added: an extension fills a field only when the caller left it out.** A
  call that writes a field an extension writes keeps its own value, at any
  depth, on a create and on an update, and wins over every extension that
  writes it. Writing it through the relation whose foreign key it is
  (`tenant: { connect: ... }` for `tenantId`) counts as writing it: the
  relation decides the key. A field written as `undefined` counts as left
  out. A value the extension would have written there is not checked either,
  so a field's own schema never sees or refuses it. Under tenancy, reads stay with the call's tenant but writes are not
  enforced: a caller who writes `tenantId`, or connects a tenant, by hand
  writes into that tenant.
- **Added: a `rows` filter can use a value the call passes.** Write
  `{ control: "<name>" }` where a filter takes a value, at any depth (inside
  `in`, `AND`, `OR` and `NOT` too), and each call sees the rows that match the
  value it passed: one client serves every tenant. A call that does not pass
  an optional control drops the filters that name it; one that does not pass
  a control `required` on a model matches none of that model's rows, even
  when it reaches them through a relation of a model the control is not
  required on. Each mode and value is
  prepared once and reused; a client keeps 256 of them, and past that the
  oldest is prepared again when it comes back. Cached reads are keyed on the
  value, so two tenants never share an entry.
- **Added: `required: true` on a control.** A call that leaves out a
  required control is refused with a `ValidationError` at the control's path,
  on every operation the control is placed on (without `on`, every operation
  of every model).
- **Docs: extension recipes.** A new guide page gives tenancy, audit stamping
  and optimistic locking, each one declaration built from the capabilities
  in this release, to copy into your code. They are recipes, not package
  entries. Each keeps the model names you pass it, with no `as const`, so
  your editor lets a required `tenantId` be left out of a create of those
  models.
- **Added: `ExtensionState` and `ExtendedOperationResult`** are exported from
  `viborm`, for plugins generic over the client they receive.
  `ExtendedOperationResult` and a model-mapped query handler's `proceed()`
  read the client's `rows`; `OperationResult`, `InferDatabase` and
  `renderOperationResultType` stay schema-only. `Client`'s
  optional third type parameter is now the chain's controls (see "Changed
  (types)" below), and `$withCache()` accepts the chain's controls.
- **Behaviour change: a limited `deleteMany` or `updateMany` takes the first
  rows by id.** `limit: n` now takes the first `n` matching rows ordered by
  primary key, ascending (a compound key field by field, in the order the
  model declares them), as `findMany` with `take` and no `orderBy` does. Before,
  it took whichever rows the database reached first, which differed between
  databases and could differ between the hard and the soft delete of the same
  rows. Now every path picks the same rows: a hard delete, a soft delete with
  or without a restricting child (skipping rows deleted already), a scalar
  update, an update whose `data` carries a relation, inside
  `$transaction([...])`, and with or without `RETURNING`. The SQL gains an
  `ORDER BY` on the primary key: inside the key subquery on PostgreSQL and
  SQLite, and on the statement itself on MySQL. On a compound key whose
  `.id([...])` lists the fields in another order than the model declares
  them, an update whose `data` carries a relation now runs its rows in that
  declaration order too.
- **Changed (types): extension typing for plugins generic over their client.**
  Inside a function generic over `VibORMClient<C, X>`, index a model with
  `M[K & keyof M]`: `VibORMClient<C, X>["post"]` is now a TypeScript error
  there. A definition written against one client and applied to another now
  compiles, with its method types following the first client; build each
  definition from the client it is applied to. Replacing an earlier
  extension's model method is refused when the extension is applied, and is
  no longer flagged in your editor. `Client`'s third type parameter used to
  say whether the cache extension was applied; it is now the controls the
  client's extensions declare, and the cache's `cache` option is one of them.
  `Client<C, D, true>` no longer compiles: take the type from the client you
  built (`typeof client`) instead.
- **Breaking: a mutation's `cache` option is the cache extension's declared
  control.** VibORM now takes `cache` out of a mutation's arguments and checks
  it once, before any request handler runs, the way it handles every argument
  an extension declares. Five things change for code that touched it:
  - A request handler can no longer add or replace `cache`: a patch that
    names it is refused with a `QueryError` ("named control \"cache\""),
    whichever order the two extensions were applied in.
  - Request handlers no longer see `cache` in their input (query handlers
    already did not).
  - A `cache` value whose getter throws is a `QueryError`, no longer a
    `CacheConfigurationError`. A malformed value is still a
    `CacheConfigurationError`.
  - `cache` is checked before request handlers run, so an invalid `cache`
    fails before them, and a request handler that throws no longer stops
    `cache` from being read.
  - A mutation whose arguments are not an object (a string, a number) fails
    with the `ValidationError` ("Expected object") a client without the cache
    gives, no longer a `CacheConfigurationError`.
  - Added: the value `cache()` returns has a `controls` member, which declares
    `cache` on writes.
  - Added: request and query handler contexts of a model operation have an
    optional `controls`: the values of the controls the handler's own
    extension declares, and only those.
  - Unchanged: the message of a `cache` value the cache refuses still reads
    "Invalid mutation cache options: …". (The third type parameter of the
    public `Client` type does change: see "Changed (types)" above.)

## 1.0.0-rc.4 — 2026-09-29

- **Breaking: instrumentation presentation moves into the `instrumentation()`
  extension.** Core no longer builds span names, span attributes, log events
  or per-channel SQL/parameter disclosure, and it has no runtime import of the
  extension: it asks the fixed-name extension what it wants and hands it
  neutral facts, so a client without the extension no longer carries that
  code. Spans, log events and thrown-error diagnostics of an installed
  extension are unchanged. These public members and exports are removed or
  changed:
  - `Driver.getBaseAttributes()` and `Driver.getContextAttributes()` are
    removed. Span attributes, including `db.namespace`, are built by the
    extension from the driver's `dialect`, `driverName` and
    `adapter.namespace`.
  - The protected `Driver` members `getInstrumentation()`,
    `isTracingEnabled()`, `getLogger()`, `getLoggingDisclosure()` and
    `getTracingDisclosure()` are removed, so a subclass can no longer steer
    what a log or span discloses by overriding a hook: the extension reads
    each channel's disclosure from its own configuration.
    `canDiscloseParameters()` and `getErrorDisclosure()` remain protected and
    overridable; their default bodies now read the extension installed on the
    executing client's chain.
  - The protected `observeTrustedDriverLifecycle()` takes a lifecycle boundary
    (`"connect"`, `"disconnect"`, `"transaction"`, `"savepoint"`) in place of a
    span name, and the statement and lifecycle execution gates hand the
    extension a dispatch record instead of span options.
  - The statement gate's `execute()` no longer normalizes a statement failure.
    Each caller passes an executor that already normalizes, so a subclass
    that calls `observeTrustedStatement()` and relies on the gate to normalize
    must wrap its executor in `executeNormalizedStatement()`.
  - `CacheDriver.getBaseAttributes()` is removed. Cache spans and cache log
    events are built by the extension; the backend's name still comes from
    `CacheDriver.driverName`.
  - The `segment` lifecycle unit is removed from `ObservationUnit`: nothing
    produced it. `viborm/instrumentation` no
    longer exports `SPAN_RECORD_SERIES_SEGMENT` or the seven
    `ATTR_VIBORM_WRITE_*` attribute names (`ATTR_VIBORM_WRITE_ATOMICITY`,
    `ATTR_VIBORM_WRITE_COMMIT_OUTCOME`, `ATTR_VIBORM_WRITE_COMMITTED_SEGMENTS`,
    `ATTR_VIBORM_WRITE_COMMITTED_WRITE_MEMBERS`,
    `ATTR_VIBORM_WRITE_COMPLETED_MEMBERS`, `ATTR_VIBORM_WRITE_MEMBER_PATH`,
    `ATTR_VIBORM_WRITE_STATEMENT_COUNT`), which no span carried.
  - Added: `instrumentation({ tracing: { tracer } })` takes the tracer the
    runtime or application already holds: Cloudflare Workers' `tracing` from
    `cloudflare:workers`, or any OpenTelemetry `Tracer`. Spans start through
    its two-argument `startActiveSpan(name, fn)` and nest under the caller's
    active span, and the library never imports `@opentelemetry/api` itself.
    With a handed tracer, `root` spans (cache revalidation) nest under the
    active span, and status is set only where the span supports `setStatus`.
    Without `tracer`, the API is auto-detected as before.
  - Fixed: a custom adapter whose `namespace` getter throws no longer loses an
    operation's error log or fails `$withCache` (its spans are presented
    without `db.*` attributes), and a native-batch member's failure is logged
    to the client that member belongs to, with that client's disclosure, not
    to the client whose chain observes the batch.
- **Fixed: layer type programs fit their shard heap again.** The `updatedAt`
  arm of scalar update admission related every field's update schema to
  `VibSchema` structurally, which raised every type program that includes
  `src` by about half (0.91M to 1.38M types) and pushed the instrumentation
  layer's program out of its 1280 MB heap. The arm now reads the schema's
  input and output from its `[inferred]` brand and yields the same record,
  pinned by `tests/types/operation-schemas/updated-at.core.types.ts`. No
  public type changes.

Published to npm (`next`) only: the release workflow verified the published
bytes before the registry served them and stopped, so rc.4 has no GitHub
release or `v1.0.0-rc.4` tag.

## 1.0.0-rc.3 — 2026-09-29

- Add the type-only `InferDatabase<Schema>` export from `viborm/client`.
  Each model exposes `Row`, `Create`, `Update`, `Where`, and `FindMany`, derived
  from the existing public inference types. No query runtime behavior changes.
- Document application type helpers, operation validation, JSON Schema export,
  and runtime TypeScript descriptions in the
  [Types and JSON Schema guide](docs/content/docs/client/types-and-json-schema.mdx).

This release candidate targets npm `next`, not `latest`. Publication requires
the protected workflow in [RELEASING.md](RELEASING.md).

## 1.0.0-rc.2 — 2026-09-28

- Reduce temporary engine allocations by sharing stateless operation methods,
  lowering only the projection columns needed, and removing intermediate
  filter, selection, and decoder collections. Operation admission and cache
  codecs remain instance-local; public results and failure ordering are unchanged.
- Preserve the release automation repair that resumes a GitHub draft by its
  returned identity instead of requiring immediate visibility in the release list.

Saved SQLite measurements support the allocation work; they are not timings of
the integrated RC2 package or a performance guarantee for every provider. See
the [performance review](docs/architecture/rc2-performance-review.md) for the
measured source identities, limits, and qualification evidence. Publication
still requires the protected release workflow in [RELEASING.md](RELEASING.md).

## 1.0.0-rc.1 — 2026-09-28

This candidate brings the changes below together for V1 qualification. It is
not a stable release. Read the [V1 upgrade guide](docs/content/docs/getting-started/upgrading-to-v1.mdx)
before upgrading from `0.1.0` or a development checkout. Provider and migration
limits remain part of the contract; see the [driver guide](docs/content/docs/drivers/index.mdx).
This candidate was published through the workflow described in
[RELEASING.md](RELEASING.md); stable V1 promotion remains separate.

- **Fix: omitted `.updatedAt()` fields refresh on update** (#54). Non-array
  DateTime, Date and Time fields now receive the application's current UTC
  value at update admission, including explicit empty update payloads, bulk
  updates, upsert update arms and nested updates. Explicit values still win;
  create defaults, `.now()` restrictions and ordinary temporal fields are
  unchanged. A create-default override does not replace the update clock.
  Each admitted occurrence evaluates once; reusing admitted input does not
  regenerate it during retry. Temporal arrays keep their prior explicit-value
  behavior and do not gain an automatic list default. Validation failures from
  omitted-field defaults now propagate with their field path rather than being
  silently discarded by the object validator.
- **Breaking: `.now()` creation timestamps are insert-only** (#47). A
  `s.dateTime().now()`, `s.date().now()` or `s.time().now()` field was
  documented as a creation timestamp that is "set once", yet an ordinary
  `update` accepted it and overwrote the stored creation time. It is now
  refused by every update surface — `update`, `updateMany`, the `update` arm of
  `upsert`, and nested `update` / `updateMany` / `upsert.update` at any depth —
  in TypeScript (the key is typed `?: never`, so a payload held in a variable
  is refused too) and at runtime, where the call fails with `Unknown key:
  <field>` before the forbidden assignment executes, whether the value is spelled directly,
  inside `{ set }`, or as `undefined`. An explicit `<field>: undefined` is the
  one spelling TypeScript cannot refuse, because an optional key always admits
  `undefined`: it compiles and is refused at runtime. Create, `createMany`, nested create,
  `upsert.create` and `connectOrCreate.create` still accept an explicit value,
  and an omitted one is still generated. Filtering, ordering and reading the
  field are unchanged. The generator declared last decides:
  `.now().updatedAt()` stays updatable, `.updatedAt().now()` does not, and
  `.now().default(value)` / `.nullable().now()` keep the restriction.
  This insert-only rule does not apply to `.updatedAt()` or ordinary temporal
  fields; automatic `.updatedAt()` refresh is described above. The schema
  registry exported by `viborm/validation` shows the same rule: for such a
  field, `createSchemaRegistry(...).proxy.<model>.scalars.<field>.update` is
  now `undefined` (and typed `undefined`), while its `base`, `create` and
  `filter` are unchanged. To change a
  creation timestamp deliberately, use raw SQL — the restriction covers what
  the typed client writes, not the column.
- **Fix: table removal follows foreign keys, not table names** (#42). A push or
  generated migration that removed a populated parent and child on SQLite
  failed with `Foreign key constraint violation` whenever the parent's name
  sorted first, and succeeded with the names swapped. Drops are now ordered
  child-first from the foreign keys the database holds; unrelated drops keep
  their order, and the preview, consent and executed program agree. On SQLite
  a generated rollback recreates referenced tables first. PostgreSQL and MySQL
  keep their forward order: they drop the keys before the tables. Their
  generated rollback of such a removal now recreates every table before it
  restores the keys, once each; it used to restore a child's key before the
  parent existed and then a second time, so it failed. Tables that reference
  each other are dropped in an order their `onDelete` actions allow, when one
  exists: a `setNull` or `cascade` key can let one of them go first. **Newly
  refused on SQLite:** removing tables that no order can drop, such as a cycle
  of `restrict`/`noAction` keys, a cycle whose `cascade` reaches rows a
  `restrict` key still guards, or a table whose `restrict` key references
  itself, is refused before any statement runs (`V11009`, naming each blocked
  table and the key that refuses it). The refusal is decided from the schema
  alone, because no order safe for every row set can be established from it.
  Such a plan used to run in catalog order: it failed and rolled back unless
  the rows happened to satisfy that order, and it succeeded on empty tables,
  which are now refused too. Remove one relation, or change its action to
  `setNull`, in a separate change first.
- **One native type per dialect** (#45). Every scalar factory that takes a
  native type — `s.string`, `s.int`, `s.number`, `s.bigInt`, `s.boolean`,
  `s.dateTime`, `s.date`, `s.time`, `s.json`, `s.blob`, `s.vector`, and the
  second argument of `s.enum` — also takes a map by dialect:
  `s.string({ pg: PG.STRING.CITEXT, mysql: MYSQL.STRING.LONGTEXT, sqlite:
  SQLITE.STRING.TEXT })`. Each migration, adapter and identifier-storage
  decision uses its own dialect's entry, or the automatic column when the map
  omits it, so a DDL change to one entry is a migration on that dialect only.
  The map's keys are exact in TypeScript (beside a real key, and in a map held
  in a variable) and at runtime; an object with no dialect key must be a whole
  `{ db, type }` value; each entry must be its key's dialect and, at runtime, a
  value the `PG` / `MYSQL` / `SQLITE` constants produce; `{}` and an object that
  is both a `{ db, type }` constant and a map are refused. A union of two maps
  that share no dialect key needs a `NativeTypeMap` annotation. The factory
  stores a frozen copy. Parameterized constants (`PG.STRING.VARCHAR(n)` and
  the rest) now return their dialect in their type (`DialectNativeType<"pg">`,
  still a `NativeType`). Schema documents carry a map as the new optional
  `nativeByDialect` field, mutually exclusive with `native`, with the same
  catalog check (`J011`); `NativeTypeMap` is exported from `viborm/schema`.
  The single `{ db, type }` argument is unchanged in TypeScript, including
  custom spellings outside the catalog. At runtime (untyped callers only) it
  must now name `pg`, `mysql` or `sqlite` as `db` and carry a string `type`;
  before, an unknown `db` was silently ignored on every dialect, and a
  `db: "pg"` value with a missing, misspelled or non-string `type` crashed
  `serializeModels` with a `TypeError`. Before, a map was accepted at runtime,
  silently ignored on every dialect, and crashed `serializeSchema` with a
  `TypeError`.
- **A many-to-many junction's two foreign keys can have different actions
  (#46).** `.onDelete()` and `.onUpdate()` on a model-target `s.toMany` now
  also take `{ source, target }`: `source` is the junction's key to the model
  that declares the configuration, `target` its key to the target model (not
  the column order). `s.toMany(() => topic).onDelete({ source: "cascade",
  target: "noAction" })` removes a post's memberships when the post is deleted
  and refuses to delete a topic that is still assigned (a nested `delete`
  through a post first removes that post's own membership). Both sides are
  required; an extra key or `setNull` on either side is refused where it is
  written, at runtime and in TypeScript. A bare action keeps meaning "both
  keys", and existing declarations produce the same DDL. The one-owner rule
  (R011) is unchanged: moving the configuration to the other endpoint means
  swapping the sides, and that migrates to nothing. Schema JSON adds
  `junction.onDeleteSides` / `junction.onUpdateSides`, each exclusive with the
  symmetric key (`J004`); the serializer writes them only for unequal sides.
  Internal state: `relation["~"].state.junction.onDelete` / `onUpdate` now
  always hold the `{ source, target }` pair, and a resolved junction edge
  carries its actions on `topology.source` / `topology.target` instead of
  beside the topology.
- **Breaking: `_count` is a reserved member name.** A schema whose model
  declares a scalar, a relation or a polymorphic slot named `_count` is now
  refused where the schema is validated — client construction, migrations and
  `validateSchema` — with `[F010] Model '<model>' declares a member named
  '_count'; '_count' is reserved for relation counts. Rename it, and use
  .map("_count") on a renamed scalar to keep its column name.` Before, such a
  schema was accepted and `_count` had no single meaning: admission and the
  type renderer read `select._count` / `include._count` as relation counts,
  while the runtime published the member (even when `omit`, or the model's own
  `.omit()`, had excluded it) and the static result type intersected the member
  with the counts. `_count` in `select` and `include` is now relation counts
  everywhere. To keep the column, rename the member and map it:
  `tally: s.int().map("_count")`. A `groupBy` can no longer group by a field
  named `_count`, since none exists; the grouped-field collision refusal for
  `_avg`, `_sum`, `_min` and `_max` is unchanged. In TypeScript the key is
  refused at compile time too: `s.model({ _count: ... })` and
  `.extends({ _count: ... })` no longer type-check, and the diagnostic names
  the reason: ``not assignable to type '"`_count` is reserved for relation
  counts (F010)"'``.
- **Breaking: `_distance` is a reserved member name**, by the same rule as
  `_count`. A schema whose model declares a scalar, a relation or a
  polymorphic slot named `_distance` is refused where the schema is validated
  — client construction, migrations and `validateSchema` — with `[F010] Model
  '<model>' declares a member named '_distance'; '_distance' is reserved for
  distance results. Rename it, and use .map("_distance") on a renamed scalar to
  keep its column name.` Before, such a schema was accepted and the key had two
  producers: selecting a point's distance beside a scalar or relation of that
  name, in either order, or a recursive relation of that name whose node
  selected a distance, was refused per query with `A distance result cannot be
  selected together with a model field named '_distance'.`; that sentence no
  longer exists, and `_distance` in a result is always the selected distance.
  To keep the column, rename the member and map it:
  `rank: s.int().map("_distance")`, which can be selected, filtered and
  ordered beside a distance. In TypeScript the key is refused at compile time
  too: `s.model({ _distance: ... })` and `.extends({ _distance: ... })` no
  longer type-check, and the diagnostic names the reason:
  ``not assignable to type '"`_distance` is reserved for distance results
  (F010)"'``.
- **A singular polymorphic slot reads every arm.** A `select` that named only
  some arms of a required or optional to-one variant slot used to return
  `null` for a row whose target belongs to an unnamed arm; the documented
  contract and the inferred type always said an unnamed arm keeps its default
  projection, and the runtime now agrees. `subject: {}` reads every arm at its
  default projection too. A missing row behind an unnamed arm is now the
  slot's integrity refusal (`Polymorphic relation '<slot>' references a
  missing '<arm>' record.`) where it used to read as `null`. Selections that
  name every arm are unchanged. The TypeScript renderer's empty-`select`
  refusal now names the model instead of `'undefined'`.
- **Error-surface change: a malformed polymorphic slot is a malformed
  result.** A driver (or its `parseResult` middleware) that hands back a NULL
  or non-object value where a polymorphic to-one or to-many slot's document
  belongs used to escape as a raw `TypeError` (NULL) or be refused at its
  first variant arm, in that arm's sentence (any other non-object). It now
  fails at the slot, with the ordinary malformed-result `QueryEngineError`
  every other provider document raises:
  `Driver "<driver>" returned a malformed polymorphic slot scalar for
  operation "<operation>": the slot is not an object.` (`meta.scalarType` is
  `"polymorphic slot"`). The same holds for a polymorphic to-many slot's
  orphan-integrity entry: when it is present but is not an object (NULL, an
  array, a number or a string), the read fails with `...: the integrity entry
  is not an object.` It used to be ignored (NULL, number, string) or have its
  array entries read as orphan counts. An absent entry still means no
  orphaned membership. The statements VibORM issues always build these
  documents, so only a driver or middleware that rewrites results can observe
  the change; well-formed results are unchanged.
- **PGlite runs the full GeoPoint tier with PostGIS.** The optional
  `@electric-sql/pglite` peer now admits 0.4 and 0.5 besides 0.3
  (`^0.3.2 || ^0.4.0 || ^0.5.0`), and VibORM is tested on 0.5.8 (PostgreSQL
  18.3). With `@electric-sql/pglite-postgis` 0.2.8 (PostGIS 3.6, which requires
  PGlite 0.5.8 exactly) loaded through PGlite's own `extensions` option,
  `CREATE EXTENSION postgis` run by the caller, and `postgis: true`, the PGlite
  driver passes the same GeoPoint contracts as `pg` and postgres.js — bounds,
  polygons, distance, `_distance`, the generated migration estate and GiST
  index planning — in process, with no server. The driver gains no option:
  the extension is PGlite's to load and the caller's to install, and
  `postgis: true` stays an assertion that migrations prove. On PGlite 0.5,
  pgvector is its own package, `@electric-sql/pglite-pgvector`, where 0.3 and
  0.4 exported `@electric-sql/pglite/vector`; and 0.5.8 starts with
  `enable_seqscan` on, where 0.3 started with it off. A persistent `dataDir`
  does not cross a PostgreSQL major: moving one from PGlite 0.3 to 0.5 is a
  dump and restore.
- **Behaviour change on batch-only drivers: `createMany` with `skipDuplicates`
  warns and runs instead of refusing.** Where no savepoint can isolate one
  member — D1 Workers bindings, Neon HTTP, a native array batch, and a member of
  an array `$transaction([...])` — a `createMany` with `skipDuplicates` that is
  relation-bearing, or nested under another `create`/`update` (many-to-many
  included), used to throw `TransactionError` (`V5001`) before any write. It
  now runs **without** `skipDuplicates` and warns once per client and model —
  on the `warning` log channel when logging routes warnings (the sentence in
  `meta.notice`), with `console.warn` otherwise: `createMany skipDuplicates
  cannot skip rows involving nested writes on driver "d1" (no savepoint
  available) in post.createMany; running without skipDuplicates — a duplicate
  will fail with a unique-constraint error.` A duplicate then fails with the
  ordinary `UniqueConstraintError`, and rows an earlier batch committed stay
  committed, exactly as for the same call without `skipDuplicates`. A root
  scalar `createMany` with `skipDuplicates` is unchanged (it skips in SQL),
  except on MySQL inside an array `$transaction([...])`, whose per-row skip
  needs a savepoint: it too now runs without the flag and warns instead of
  refusing. Interactive drivers keep skipping inside a savepoint.
- **Recursive relation projections.** A self-relation's node — `parent`,
  `children`, a proven one-to-one inverse or a paired junction graph — takes
  `recurse` in `select` and `include`: `true`/`{}` follow the relation to depth
  100, `{ depth: n }` to `n` levels (1–1000), `{ depth: false }` exhaustively;
  a junction graph prunes cycles path-locally by default and may unfold them
  with `{ preventCycles: false }` under a bounded depth, while a foreign-key
  cycle inside the traversed window is an error. The node's own projection
  repeats at every level, filters prune every hop, each level keeps its
  `orderBy`, and the repeated key is absent at a numeric cutoff and present
  (`[]` or `null`) where the data ends. One provider statement serves any
  depth; the result composes with the cache, `omit`, extensions, arrays and
  callback transactions like any other relation projection, and
  `renderOperationResultType` renders a recursive result as named declarations.
  Output grows with paths, not rows: a graph can return exponentially more
  occurrences than it stores, even with cycle prevention, so depth 100 is not a
  size bound. Executed locally on SQLite, PGlite, native PostgreSQL 16 and
  native MySQL 8.4 (the placement matrix and the hierarchy and graph worlds on
  all four; the composition matrix on SQLite; 300 generated cases each on
  SQLite, native PostgreSQL and native MySQL); hosted providers are not yet
  qualified. Where the provider spells `LATERAL` the carrier's recursive CTE
  lives in a lateral derived table, because MySQL materializes a correlated
  CTE that is read twice once per statement. Providers cap exhaustive
  traversals with their own limits: MySQL's `cte_max_recursion_depth` surfaces
  as the provider's error (errno 3636), never as a truncated result. A
  recursive node may select a point's distance, returned as the node's
  `_distance`; no relation can take that name (see "`_distance` is a reserved
  member name" above).
- **A connection must be representable.** An explicit `connect`, and the found
  and the create arm of `connectOrCreate`, establish a relation by writing the
  value the target holds for the referenced field. Every component that
  connection needs must be present and non-NULL. A target whose
  referenced field reads NULL cannot establish the requested relation, so the
  write is refused — `NestedWriteError`, naming the relation and the field —
  instead of writing that NULL and silently disconnecting the holder from
  whatever it pointed at. One requirement covers both directions (a parent-held
  edge and a child-held one), found and produced values, and single and compound
  references; it is checked before the connection is consumed, so nothing is
  written and then discovered. Ordinary nullable scalar writes, an explicit
  `disconnect`, and a NULL field that is not part of the consumed reference are
  unaffected, and a model declaring a nullable referenced unique is not itself
  refused.
- **A selected bulk mutation carries its selector to the
  effect.** An `updateMany` or `deleteMany` that captures an identity set and
  then consumes it sends BOTH the complete captured identity set and that
  statement's original prepared selector in the consuming statement. A row that
  stopped matching the selector between the capture and the effect is therefore
  not mutated, on the batch route as on the interactive one, and the existing
  `selected-row cardinality changed` error is the answer when fewer rows are
  affected than were captured. Failure and commit stay separate facts: on an
  operation-owned interactive transaction its owner rolls back; on an already
  acknowledged atomic batch the acknowledged effects and the result-phase
  failure are both reported truthfully — a check after dispatch cannot undo that
  batch and does not claim to. Compound and mapped keys, `limit` and the
  zero-result answer are unchanged.
  A nested captured series is BOUNDED in the same spirit: the initial filter
  selects the worklist ONCE, and a qualifying row that joins after that boundary
  is not adopted into it. The filter is not re-evaluated before every member —
  an earlier member may legally change the facts a later one was selected by —
  but the actual identity, parent and relation-membership requirements are still
  enforced where they always were, so a member that loses or changes its
  membership is still not consumed. `FOR UPDATE` locks rows; it does not exclude
  phantoms, and nothing here claims otherwise.
- **Native MySQL is part of local release qualification.**
  The `mysql2` driver is qualified against a local MySQL 8.4 — schema push and
  re-push, the migration and namespace boundaries, the read and nested-write
  inventory, and concurrency — rather than inheriting its status from shared
  transport code. A database-selected deadlock victim is a FAILED transaction:
  it is reported as the provider failure it is, with no committed victim
  effects, and it is never treated as an eligible unique-key race or silently
  replayed. The recoverable unique-key race that `upsert` and `connectOrCreate`
  already converge under is unchanged. Hosted MySQL (PlanetScale) qualification
  remains deferred.

- Prepare the V1 release and publication system.
- **The query engine is replaced.** Raptor 3 (the name that appears in some
  engine error messages) is now the only engine behind the public client API,
  which is unchanged: every operation, filter, nested
  write, transaction form and result shape is the same, and the differences
  the cutover surfaced were repaired to the old engine's answers or ruled and
  documented one by one. What changed at the adapter and driver contracts is
  listed below. Every refusal the engine raises is a documented sentence, and
  the sentences fall into three kinds that are easy to confuse:

    - **An invalid request.** The operation asked for something the data cannot
      represent — a connection whose reference value is NULL, a `_distance`
      selection beside a field of that name. Nothing is written; correcting the
      request is the whole remedy.
    - **An operational database failure.** The provider refused the work or
      aborted the transaction — a deadlock victim, a constraint violation, a
      driver that answered a malformed or missing result. The driver normalizes
      it; it is a fact about that run, not a limit of the ORM, and the same
      request can succeed on the next one.
    - **A capability refusal.** The engine will not do this here — building a
      write to one SQL statement, a generated non-increment key on a transport
      with no interactive transaction. This one names a boundary that will not
      move by retrying.

  A failed internal invariant is none of the three: it is thrown as an
  `EngineInvariantError`, carries no `V####` code, and is a defect to report.
  Counting sentences does not measure any of this. The three kinds above are
  this changelog's own reading of what a failure means to a caller; the census
  (`scripts/raptor3-refusal-census.mjs`) separates a different three by
  construction — invariants, private-fit internals and refusals — and reports
  23 distinct candidate sentences this engine spells that the previous one did
  not: a count of SENTENCES, not of operations you can no longer perform, and
  not a coverage figure. What the engine does and does not support is the
  behavioural inventory's fact, one row per admitted fact.
- `DatabaseAdapter["expressions"]["integerDivide"](left, right)` is a
  **required** adapter member: the portable integer quotient the engine uses when it has to state in SQL
  the value an integer or bigint column will hold after a `{ divide }` (PostgreSQL integer
  division, `TRUNCATE(a / b, 0)` on MySQL, `a / CAST(b AS INTEGER)` on SQLite).
  A third-party adapter must add it; this is a compile-time change for adapter
  authors and invisible to client code.
- `PendingOperation.buildStatement()` (and the engine's internal
  `QueryEngine.build()`, which backs it) answers the one SQL statement a
  **read** compiles to, taken from the prepared read the execution itself
  runs. Every write now answers the `does not compile to one SQL statement`
  refusal — including a write the previous engine could fold into a single
  statement, such as a scalar `delete` on a driver with `RETURNING`. Run the
  operation instead of building it.
- A nested write that must observe its own earlier writes — a member that
  reads a row an earlier member wrote, a series of dependent members — now
  runs on a **batch-only** transport that keeps no session between requests
  (Neon HTTP, D1) as a succession of atomic batches, each committing as it
  completes. A key the database generated in one batch is read back at the
  end of that batch and carried into the next as a literal, so such a write
  no longer fails with a bare provider error once its first batch has
  committed. This is verified on a batch-only fixture that keeps no session
  between requests; the live Neon suite is credential-gated on
  `NEON_TEST_DATABASE_URL` and was not run for this release, and the D1 driver
  is exercised on the Workers runtime's own local D1 and on no hosted
  Cloudflare D1. A failure in a later batch leaves the earlier batches committed,
  and the error says so (`atomicity: "segment"`, `committedSegments`). Nothing
  changes on a transport with an interactive transaction, where the whole
  write is one transaction.
- The transport facts each driver guarantees for a nested write — how it runs,
  what a mid-way failure leaves behind and how it is reported, the bind
  capacity per statement, and which of these are verified live — are stated
  per driver in the [drivers overview](/docs/drivers)
  under "Nested writes and failures per driver".
- The SQLite drivers (`sqlite3`, `bun-sqlite`, `d1`, `libsql`) no longer
  normalize `count`/`exist` results in their driver-level `parseResult`
  middleware. The query engine's decoder owns the meaning of a count and an
  exists answer — it asks for its own `_count` alias and reads it back — so
  those answers are unchanged on every SQLite driver. The
  `DriverResultParser.parseResult` contract itself is untouched: a consumer
  that wrapped `driver.result.parseResult` is still asked once per operation
  with the provider's raw result, and is unaffected in outcome. The shipped
  `parseResult` function itself no longer exists on those drivers: a wrapper
  that captured it before installing its own must check for its absence
  before calling it.
- The MySQL adapter no longer normalizes `count`/`exist` results in its
  adapter-level `parseResult`. The query engine's decoder owns the meaning of a
  count and an exists answer — it asks for its own `_count` alias and reads it
  back, and a count carried under any other column was refused before this
  deletion exactly as it is after it — so those answers are unchanged, on the
  live route and inside `$transaction([…])`.
- The PostgreSQL adapter no longer converts a bigint in its adapter-level
  `parseResult`. That leg was offered the operation's row array rather than a
  value, and an integer's width is owned by the query engine's own scalar
  codec, which turns a bigint or an integer text into a number and refuses one
  outside the safe integer range. Count answers are unchanged on both the `pg`
  and the `postgres.js` transport.
- `DatabaseAdapter["result"]["parseResult"]` is untouched: it remains a
  required member, still asked once per operation with the provider's raw
  result, and on all three shipped adapters it is now the pass-through the
  SQLite adapter has always installed.
- A nested write under a parent with a generated increment key now runs on a
  PostgreSQL-family transport that has no callback transaction (Neon HTTP, a
  batch-only PGlite) as one native batch: the parent's INSERT is a
  data-modifying CTE whose own RETURNING stores the key in the batch
  reference table, and every later statement of the same batch reads it back. Such writes were
  refused before ("Raptor 3 G1 atomic output requires exact identity scratch
  or segmented RETURNING"). A generated key that is not an increment key on
  such a transport keeps that refusal.
- The batch reference contract (`@internal` `BatchReferenceSqlAdapter`) gains
  an optional `storeReturning(batchId, key, insert, column)`, present on the
  PostgreSQL adapter; the PostgreSQL batch reference table is no longer
  declared `ON COMMIT DROP`, so the table survives the batch that created it;
  each dispatched batch makes its own reference rows and drops them at its own
  end. The logical `CastType` gains `"bigint"` (`BIGINT` on
  PostgreSQL, the 64-bit integer cast the other dialects already had), so a
  `bigint` increment key is read back at its own width.

### Decimal (breaking)

A decimal field admits `Decimal | string`. A JavaScript `number` is a double
rather than an exact decimal, so it is refused at every decimal position —
create and update values, `increment`/`decrement`/`multiply`/`divide`,
`push`/`unshift`, every filter operand, `having` operands, cursors and unique
lookups — with one issue: `Expected an exact decimal: a Decimal or a string
like '-12.345' (sign, digits, at most one dot, no exponent); a JavaScript
number is a double and is not accepted`. The keys, the nullable arms and the
operand forms (literal, field reference, SQL fragment, callback) do not move;
only the literal narrows, and the input types drop `number`. Write
`{ total: "0.3" }`, not `{ total: 0.3 }`.

- `new Decimal(value)` takes a `Decimal`, a string, or a whole `bigint`
  (`new Decimal(5n)` is `5`); a number throws `TypeError`. The arithmetic and
  comparison methods take the same arguments, so `total.plus("1")` rather than
  `total.plus(1)`.
- The `String(number)` rule and the documented `0.1 + 0.2` case are gone with
  it: there is no double to spell.
- The input JSON Schema of a decimal is the string alone
  (`{ type: "string", pattern }`, with the domain in `description`); the
  `{ type: "number" }` arm is gone, so a document generated from it no longer
  describes values the validator refuses.
- A schema document's decimal default written as a JSON number (`"default":
  1.5`, or a number member of a list default) is refused with `J008`; write
  the string `"1.5"`. An invalid `precision`/`scale` in a document reports the
  per-key sentence below under `J010`.
- `s.decimal({ precision, scale })` reads its argument as the developer's own
  code. Each bad bound has one sentence at its key —
  `'precision' must be an integer between 1 and the maximum safe integer` at
  `descriptor.precision`, `'scale' must be an integer between 0 and precision`
  at `descriptor.scale` — replacing the five earlier messages. A missing or
  non-object argument (untyped JavaScript) now reports the `precision`
  sentence at `descriptor.precision` instead of
  `A decimal must declare { precision, scale }` at `descriptor`. Extra,
  inherited, symbol and non-enumerable keys are ignored at runtime (the types
  still refuse extra keys), and a throwing getter or a revoked proxy throws its
  own error instead of a `ValidationError`.
- `.default(x)` checks the default against the field's own schema and reports
  one sentence, `The decimal default did not satisfy its field schema`, in
  place of the list-specific messages (`must be an array`, `dense array with
  no shadow properties`, `Could not snapshot`). Extra properties on a list
  default are dropped rather than refused. A custom `.schema()` that throws, or
  that returns a non-object result such as `null`, lets that error (a
  `TypeError` for `null`) escape `.default()` instead of `The decimal field
  schema failed while validating its default`. The check is still eager, at
  `.default()`, `.array()` and `.schema()`.

### Geo: a geographic value is validated as the record VibORM returns (breaking for refusal wording and polygon admission)

A `GeoPoint`, `GeoBounds` or `GeoArea` argument is now read by the same record
walker as every other object operand, not by a bespoke reader. For points and
bounds the accepted values are unchanged for ordinary input; what changes is
the posture toward unusual objects and the wording of refusals. Polygons are
checked for their shape first and their geometry second; the geometry refused
is what the databases were measured to answer wrongly or differently.

- Refusals name the key: `{ longitude, latitude, latitdue }` fails with
  `Unknown key: latitdue` at path `latitdue` (was `Expected GeoPoint with
  exactly longitude and latitude`), a missing coordinate fails with
  `Missing required field: latitude`, a non-object with `Expected object`
  (was `Expected GeoPoint object`), and a non-finite coordinate with
  `Expected finite number` (was `Expected finite longitude`). Range messages
  are unchanged. Unknown-key and missing-key refusals now point at the key:
  `data.location.extra` and `data.location.longitude` where the path was
  `data.location`; an object without the coordinates, such as a `Date` or a
  `Map`, also fails at `data.location.longitude`.
- Bounds and areas follow the same rule: `{ bounds: { …, nort: 49 } }` fails
  with `Unknown key: nort` at `bounds.nort` (was `Expected GeoBounds with
  exactly south and west and north and east`), `{ bounds, extra }` with
  `Unknown key: extra`, and a bounds coordinate out of range with
  `Latitude must be between -90 and 90` or `Longitude must be between -180 and
  180` (was `south must be between -90 and 90`, and so on; paths unchanged).
  `GeoBounds south must be less than or equal to north` and `Expected GeoArea
  with exactly one of bounds or polygon` are kept word for word, but an area
  carrying both variants where one is itself invalid now reports that
  variant's refusal (for example the `south`/`north` message at
  `bounds.south`) instead of the exactly-one message.
- An area spelled `{ bounds: undefined, polygon }` is now the polygon area: an
  explicit `undefined` is an absent key, as everywhere else.
- Newly accepted: an inherited enumerable coordinate, a class instance, and an
  object carrying extra symbol or non-enumerable keys; the walker reads
  enumerable string keys only, as it does for every other argument.
- A getter or proxy trap that throws while a point is read surfaces as a
  validation issue carrying the thrown cause (through `parse` and every
  operation boundary) instead of the former `Could not read …` message; in an
  operation it is reported at `root` as `Schema validation failed
  unexpectedly` where the path named the coordinate. A direct call of a geo
  validator, and `v.point()["~standard"].validate`, now let the throw
  propagate, as every other `v.object` schema already did, and so does `s.point().default(…)`, whose value is the
  developer's own declaration: a throwing getter there is that raw error at
  declaration time instead of a `ValidationError`.
- A `GeoPolygon` is checked for its shape first: exactly `outer` and optional
  `holes`, finite in-range vertices, at least three vertices per ring
  (`A GeoPolygon ring needs at least 3 vertices`, kept), all reported by the
  record walker. Its geometry is checked second, on the great-circle reading:
  a polygon is refused when it has no single meaning there, or when it falls
  outside one of three stated domain choices (next entry); a valid polygon a
  database computes differently is admitted (below). Measured with
  VibORM's own predicates on PostGIS 3.6.2 and MySQL 8, PostGIS raises only
  for an edge between antipodal endpoints and answers every other malformed
  polygon silently: a hole reaching outside the outer ring adds its own area,
  a point inside two holes matches, a bowtie matches both lobes, and MySQL
  answers a pole vertex with the equator and the opposite pole. Those polygons
  are refused at admission, the same on every dialect, with the pre-D2
  messages word for word: `A
  GeoPolygon ring cannot self-intersect` (a crossing or touching ring,
  including one that repeats a vertex further on or goes past a whole turn
  over itself), `A GeoPolygon ring must have non-zero area`, `A GeoPolygon
  ring cannot contain a pole` (a vertex on a pole), `A GeoPolygon cannot
  contain a pole` (a ring winding around one, or running over both), `A
  GeoPolygon hole must be strictly inside its outer ring` and `GeoPolygon
  holes cannot touch or overlap`. Each is reported at its ring (`outer` or
  `holes.<i>`), except the vertex and edge refusals (`ring cannot contain a
  pole`, `cannot join vertices within 0.01 degrees of antipodal`), reported
  at the offending vertex (`outer.<j>` or `holes.<i>.<j>`, the vertex ending
  the edge).
- Three of those refusals are VibORM's own domain choices, each for its
  stated reason, not properties every valid polygon lacks: the resolution,
  1e-9 degrees (about 0.1 mm), a fixed margin for floating-point rounding
  within which a point is on what it touches, so closer rings touch and a
  shorter edge is a repeated vertex; near-antipodal edges, refused within
  0.01 degrees of opposite points, where one float64 step of a written
  coordinate turns the edge's great circle by more than a third of that
  resolution; and the poles, where a vertex within the resolution of a pole
  has no longitude, and a ring winding around a pole or running over both
  has no side away from both, while an edge of exactly 180 degrees of
  longitude runs over the pole and is admitted. The entries below give
  each one's figures.
- A vertex on a pole has no longitude and is refused with `A GeoPolygon ring
  cannot contain a pole`, at the vertex, as before D2; a vertex within 1e-9
  degrees of a pole, VibORM's resolution, counts as on it. A vertex any
  further off is admitted, however near (the databases' reading of such
  rings is below). A ring winding around a pole, or running over both poles,
  has no side away from both and is refused with `A GeoPolygon cannot
  contain a pole`.
- The geometry reads each edge as PostgreSQL does, as the great-circle arc
  between its vertices on the sphere, not as a straight line of longitude and
  latitude. MySQL reads the edge on the ellipsoid instead: the largest
  departure from the arc observed over 30 random edges per length (measured
  by bisection) is 0.0007 degrees (about 79 m) on a 10-degree edge, 0.007 at
  30, 0.029 at 60, 0.075 at 90, 0.17 at 120 and 0.46 at 150, none along the
  equator or a meridian, so
  points within that band beside an edge can be answered differently by the two
  databases (stated, not refused: below); a long edge split into shorter ones
  narrows the band with the square of the length.
  Around every vertex, whatever the edge length, MySQL also answers points
  within about 1e-6 degrees (about 11 cm) unlike PostgreSQL and the sphere:
  about 13% of such points in random pentagons with edges of 0.001 to 5
  degrees (1,240 to 1,332 of about 9,600 per size), none from 1.8e-6 out,
  PostGIS none; there MySQL's SPATIAL index and table scans can also
  answer differently (152 points in the review's run, all within 7e-7 of a
  vertex). In the 0.001-degree square from (10, 40), MySQL matched
  (10.0009994, 39.9999994), outside, and missed (10.0000006, 40.0009994),
  inside.
  In the box from (0, 40) to (10, 50) both databases put (5, 40.05) outside and
  (5, 50.05) inside, because the south edge bows north to about latitude
  40.105 and the north edge to about 50.10. So a hole drawn touching or just
  inside a straight parallel edge crosses the edge's arc and is refused
  (PostGIS matched points in the hole beside it), a hole between the straight
  line and the arc on the inner side is accepted, and three vertices in a
  straight line of longitude and latitude off the equator form a thin
  triangle, not a zero-area ring. A touch is refused even where it is exact,
  as before D2: it is where the two databases' edges (sphere, ellipsoid) and
  tolerances part. A differential run of 4,800 random holes and
  quadrilaterals against PostGIS geography agreed on every verdict.
- Newly accepted, because both databases answer them correctly: a closing
  vertex repeated at the end, or any vertex repeated consecutively (it is sent
  as written and closed once more), a ring that goes past a whole turn of
  longitude beside itself. SQLite-family providers still refuse polygon
  filtering, now after admission.
- Admitted, the database's reading stated instead of refused (owner decision,
  2026-09-24: VibORM refuses a polygon with no single meaning, or outside
  its stated domain choices, never a valid one because a database computes
  it differently; `point.mdx`, "How each
  database reads a polygon", has the figures and the advice):
  - Rings reaching across the equator, the 0/180 meridian and the 90/-90
    meridian at once, every ring of half the globe or more among them.
    PostGIS then has no reference point outside the polygon's box and falls
    back to one it derives from the first edge sent or from its internal
    circle tree over the edges, so its answer depends on vertex order and
    query path: table scans went wrong on 42 of 44 random ring rotations
    where either fallback point fell inside the ring and on none of 436 where
    both fell outside; 23 of 372 random such rings were misread, one of them
    27% of half the globe, and none of 494 reaching across two planes or
    fewer. Rerun on the admitted witnesses (400 random points each, table and
    index scans): the tropics band from -170 to 170 at ±30 (11.18 steradians
    on the great-circle reading) 38 points wrong on PostGIS, a band with two
    175-degree edges on each side 398 of 398, a random ring across all three
    planes 347 of 397, the Pacific from 115 to -75 degrees none; MySQL none
    on any. Splitting such an area into polygons joined with `OR`, each on
    one side of one of those planes, avoids it. `A GeoPolygon cannot reach
    across the equator and the 0/180 and 90/-90 meridians at once` and
    `A GeoPolygon must cover less than half the globe` are gone.
  - Edges of any length short of the antipodal bound below. MySQL's
    ellipsoid edge was observed to leave the great-circle arc by as much as
    0.46 degrees on 150-degree edges, 1.6 at 170, 2.7 at 174, 8.4 at 178 and
    16 at 179 (the largest over 30 random edges per length), and
    in every run of 30 random triangles with an edge up to 2 degrees short
    of antipodal it answered some points far from the edge unlike PostGIS and
    the sphere. `A GeoPolygon edge must be shorter than 150 degrees` is gone.
  - Rings of any size above VibORM's resolution. MySQL answers points within
    about 1e-6 degrees of a vertex unlike the sphere, so it misplaced points
    a tenth of the ring from every edge in rings a few 1e-6 degrees across
    (0.4% at 5e-6, 9% at 2e-6, 16 to 32% at 1e-6, 34 to 56% below) and none
    of 16,000 in rings 1.4e-5 across; PostGIS answered all of them. `A
    GeoPolygon ring must be at least 2e-5 degrees across` is gone.
  - Vertices near a pole. With two consecutive vertices a few 1e-6 degrees
    from a pole, MySQL (from about 3e-6 degrees down) and PostGIS (from about
    6e-7 down) answered points 70 degrees from the ring wrongly: in the ring
    from (-60, -89.9999999) east to (120, -89.9999999) and back along latitude
    -60, MySQL matched (30, 70) and missed (30, -70), and PostGIS's answer
    changed with its query plan on another. None of about 1,500 such rings
    from 5.6e-6 degrees out was answered wrongly. `A GeoPolygon vertex must
    be at least 1e-4 degrees from a pole` is gone.
  - An edge 180 degrees of longitude long between vertices that are not
    antipodal, such as (0, 10) to (180, 20): it lies on one great circle and
    runs over the pole on its vertices' side, the pole on the ring. Both
    databases read it so away from the edge (8 named and 140 random such
    rings, about 118,000 points at least 0.01 degrees from every edge: none
    wrong on PostGIS, one on MySQL, inside its ellipsoid band beside another
    edge); on the edge itself they part: PostGIS matched (0, 50), (180, 60)
    and the pole on the edge from (0, 10) to (180, 20), MySQL did not, and
    for (0, 10) to (180, 10) they answered (0, 80) differently. `A
    GeoPolygon edge cannot span exactly 180 degrees` is gone.
- An edge whose end lies within 0.01 degrees of its start's antipode is
  refused with `A GeoPolygon edge cannot join vertices within 0.01 degrees of
  antipodal`, at the vertex ending it: two antipodal points lie on every great
  circle through them, and near the antipode a one-step float64 move of a
  written coordinate turns the edge's circle by up to about 3e-12 / d degrees
  at d degrees from antipodal (3.1e-9 at 0.001, 3.0e-10 at 0.01, over 2,000
  random edges per distance), so nearer than 0.01 the written coordinates do
  not fix the edge to VibORM's 1e-9-degree resolution. An edge between
  exactly antipodal endpoints, such as (0, 0) to (180, 0), which PostGIS
  raises for, is refused by it.
- Points within 1e-9 degrees, about 0.1 mm, of an edge count as on it, and an
  edge shorter than that is a repeated vertex. That is VibORM's resolution at
  every ring size: against 60-digit geometry on 9,000 random rings 1e-9 to
  1e-4 degrees across, every ring whose edges and clearances exceed twice it
  was judged exactly (4,048 simple rings admitted with the right winding,
  2,135 crossing ones refused), and so was every one of 6,190 polygons with
  vertices 3.5e-9 to 3.6e-4 degrees from a pole, over it or with holes by
  it. A ring whose vertices all lie within it of
  one another, one distinct vertex included, is refused with `A GeoPolygon
  ring must have non-zero area`. Cross products are taken from vertex
  differences, so a 1e-7-degree bowtie inside a larger ring is refused at any
  latitude (the plain product admitted it at latitude 45).
- A polygon without `outer` fails with `Missing required field: outer` (was
  `Expected GeoPolygon with outer and optional holes`), and a ring that is not
  an array with `Expected array` (was `Expected outer ring array`). A ring is
  read by index like every array operand: an empty slot in a sparse ring fails
  as `Expected object` at its index, and an inherited index is read.
- Unchanged: longitude `-180` still becomes `180`, `-0` still becomes `0`,
  `holes: []` is still the same argument as no `holes`, and an accepted
  polygon is still sent with its outer ring counterclockwise and its holes
  clockwise.

### Identifiers are generated by VibORM (breaking for the dependency graph)

`@paralleldrive/cuid2`, `nanoid` and `ulidx` leave the runtime dependency graph
and nothing joins it: SHA3-512, the one hash CUID2 needs, is VibORM's own
Keccak-f[1600] and adds no dependency at all. Every format is built here, from
`crypto.getRandomValues` and nothing else — a runtime that cannot provide secure
randomness is refused rather than served a weaker identifier. CUID2 output is
byte-identical to the package it replaces, proven by a differential test against
the pinned upstream, and the digest is byte-identical to `@noble/hashes` over
the NIST known-answer vectors and 10,000 random messages, proven by a second
differential test that keeps that package installed for development only.

- Added `s.string().uuidv7()` and `s.string().ksuid()`, with the matching
  `generate` kinds in the JSON schema document.
- `s.string().id()` now sets `hasDefault`, so a generated primary key is
  optional in the create type as it already was at runtime. `.id()` no longer
  overrides a generator declared before it, and `.id(prefix)` after a generator
  is refused (`.id("")` names no prefix, so it stays a plain key declaration).
- A nanoid length outside the range a nanoid can have — not a whole number, or
  outside 1 to 65536, the entropy source's own per-call quota — is refused at
  declaration instead of silently producing empty identifiers or throwing a
  platform error on every row.

### Identifier storage (breaking for new schemas)

Naming a format is now a promise about every value of the field, and VibORM both
holds you to it and takes advantage of it. `.uuid()`, `.uuidv7()`, `.ulid()`,
`.ksuid()`, `.nanoid()` and `.cuid()` declare a **domain**; a bare `.id()` still
declares a **key** and is unchanged in every respect — its values are whatever a
string column holds, and it is still stored as text.

- **Values are validated.** A declared or derived domain admits only its own
  values, everywhere one can appear: `create`, `update`, `where`, unique
  selectors, cursors, and every `connect` / `connectOrCreate` / `upsert` key. A
  prefix is matched whole, and aliases normalize once — an uppercase UUID and a
  lowercase ULID address the same row their canonical spelling does. Previously
  `s.string().uuid()` refused nothing.
- **Storage changes for new schemas.** `uuid`/`uuidv7` become `uuid` on
  PostgreSQL and `BINARY(16)`/`BLOB` elsewhere; `ulid` becomes
  `bytea`/`BINARY(16)`/`BLOB`; `ksuid` becomes `bytea`(20)/`BINARY(20)`/`BLOB`.
  A declared prefix is no longer stored — it is identical in every row and is
  re-applied on read. `nanoid` and `cuid` keep text storage.
- **Foreign keys derive.** A column that references a key is admitted,
  normalized and stored exactly as that key is, with no declaration of its own —
  through self-relations, compound members, one-to-one chains, junction columns
  and polymorphic carrier columns alike. Declaring a DIFFERENT domain on a
  foreign key than its target has, or reaching one column through references
  whose keys disagree, is a schema error (FK012).
- **Four operators are gone from the compact formats.** `contains`,
  `startsWith`, `endsWith` and `mode` are removed from the filter TYPE of a
  `uuid`/`uuidv7`/`ulid`/`ksuid` field and refused by the engine: sixteen bytes
  are not the text you wrote them as. `equals`, `not`, `in`, `notIn`, `lt`,
  `lte`, `gt`, `gte`, `orderBy`, cursor pagination, `_min`/`_max`, `_count` and
  `groupBy` are exact and unchanged — the byte order of all four formats IS
  their canonical text order. The loss goes by the FORMAT, not by the storage:
  a compact format that takes the text-family override below still loses them,
  because the validation schema is built before any adapter exists and one
  filter type per field rather than one per deployment is what keeps the type
  and the runtime saying the same thing. A DERIVED domain narrows at run time
  only: a foreign key has no declaration of its own to compute a type from.
- **A field reference across storage is refused.** `where: { id: { equals: (ctx)
  => ctx.fields.someString } }` compiled and matched nothing when `id` was
  compactly stored and `someString` was not — it compared payload bytes with
  public text. Both directions now raise before any I/O, naming what each column
  holds. Two TEXT columns are untouched whatever their domains: a `nanoid`
  stores exactly the string it shows, so comparing it with an ordinary string
  column asks the question it appears to ask.
- **`_min`/`_max` aggregate the transported spelling.** PostgreSQL has neither
  `min(uuid)` nor `max(bytea)`, and the answer is the same either way.
- **`DEFAULT gen_random_uuid()`** is emitted only for an unprefixed `.uuid()`
  field, and only where the column can hold one: `uuidv7` needs PostgreSQL 18,
  and no database can produce a prefixed value or a `bytea` payload.

### Existing databases

A column that already holds text has two routes, and neither is silent.

- **Keep the column.** A text-family native type
  (`s.string(PG.STRING.VARCHAR(40)).uuid()`, `TEXT`, `citext`, MySQL `CHAR(n)`,
  …) opts out of compact storage while keeping the domain validated. PostgreSQL's
  `char(n)` is not among them — `character(n)` blank-pads to its full width, so
  no value of the domain would ever be returned. A native type the domain cannot
  live in is refused where it is declared (F013), with a message naming the
  spellings that format does accept.
- **Convert the rows.** The generated `alterColumn` into a binary column is now
  **refused** rather than run: nothing can re-read stored text as bytes, and the
  refusal names the manual route. PostgreSQL's `text` → `uuid` leg still runs —
  `col::uuid` is a real per-value conversion — and is now preceded by a guard
  that says how many rows would fail it and what the two routes are, instead of
  naming one offending value.
- `identifierConversionChecks` (new, from `viborm/migrations`, alongside the
  `MigrationCheckInput` type) renders the questions a conversion has to answer
  first — every row in the domain, no two rows folding together under the
  uuid/ulid alias, every referencing foreign key still finding its parent after
  that fold — as `trusted-read` checks you can run or pass to `generate()`. The
  fold question is asked of the key and of any referencing column that is a
  complete key of its own model, never of a plain many-side foreign key. On
  MySQL every identity comparison is rendered as `CAST(… AS BINARY)`: the 8.0
  default collation folds case in `=`, which admitted a foreign key that the
  `BINARY(n)` column would then leave without a parent.
  The per-dialect recipes are in the new
  [Converting identifier columns](https://viborm.dev/docs/migration/identifiers)
  guide; every statement on that page was executed against PostgreSQL 16,
  MySQL 8 and SQLite.

### Decimal API change (breaking)

The exact decimal value type is now VibORM's own `Decimal` instead of
decimal.js, and it brings no dependency with it: an immutable signed `BigInt`
coefficient and a scale, where decimal.js was 32 KB minified.
`Decimal` is still exported from `viborm`, still constructed once per selected
leaf, and still satisfies `instanceof Decimal`. Nothing VibORM owns changed:
`s.decimal({ precision, scale })`, the frozen descriptor, exact admission,
canonical identity, provider representations, DDL, filters, updates, aggregates
and migrations all behave exactly as before, and the accepted input grammar
(`"+1.5"`, `".5"`, `"1."` accepted; `"1e3"` refused) is unchanged.

What changes for application code that does arithmetic on returned values:

- **18 prototype members instead of ~130**, every one of them distinct.
  Kept: `abs`, `cmp`, `div`, `eq`, `gt`, `gte`, `lt`, `lte`, `minus`, `neg`,
  `plus`, `times`, `toFixed`, `toJSON`, `toNumber`, `toString`, `valueOf`,
  and the constructor.
- **No aliases.** decimal.js spelled three operations twice; only `plus`,
  `minus` and `times` exist here.
- **Gone:** `pow`, `sqrt`, `mod`, `prec`, `round`, `toExponential`,
  `toPrecision`, `isZero`, `isNeg`, `isNaN`, `isFinite`, `floor`, `ceil`,
  `trunc`, `toDP`, `toSD`, `dp`, `sd`, `ln`, `log`, `exp`, the trigonometric
  methods, `toFraction`, `toNearest`, `clamp`, and the radix conversions.
  `x.isZero()` becomes `x.eq("0")`; `x.isNeg()` becomes `x.lt("0")` (a JavaScript number is refused; write the string or a bigint); rounding to a
  fixed number of places is `x.toFixed(n)`.
- **No NaN and no Infinity.** `new Decimal("abc")`, `new Decimal(NaN)` and
  `new Decimal(Infinity)` throw `TypeError` where decimal.js produced a NaN
  value, and `div(0)` throws `RangeError("Division by zero")`.
- **No configuration at all.** `Decimal.set({...})` is gone and nothing
  replaces it: the class has no static properties, so nothing an application
  sets can move a value in either direction. `div` takes its decimal places and
  its rounding as arguments — `div(other, fractionDigits = 20, rounding =
  "half-up")`, where `rounding` is `"half-up"` (ties away from zero, the
  default and what decimal.js's default produced) or `"half-even"` (ties to the
  even neighbour, what the SQL engines do). `toFixed` rounds half away from
  zero.
- **`toString()` never emits exponent notation.** There is no `toExpNeg` /
  `toExpPos` equivalent and no threshold: the canonical text of a value is
  every digit it has, which is also the text VibORM stores, compares and keys
  cache entries on.
- **`structuredClone` of a `Decimal` returns an empty object** rather than
  throwing, because the value lives in private fields. It was already not
  cloneable; it is now quietly not cloneable. Post `row.total.toString()`
  across a worker or a `structuredClone`-based cache boundary and rebuild the
  value on the other side. VibORM's own cache stores the canonical text, so
  nothing internal is affected.
- **No `@types/*` package.** The declarations are VibORM's own and ship with
  it, so `dependencies` carries no type-only package.

There is no compatibility shim, and a decimal.js instance is not accepted as
input. Convert one at the boundary:

```ts
import { Decimal } from "viborm";

const converted = new Decimal(oldDecimalJsValue.toFixed());
```

Use `toFixed()` with no argument rather than `toString()`: it is decimal.js's
complete value in plain notation, so it cannot hand the new constructor an
exponent form shaped by the old constructor's `toExpNeg`/`toExpPos`, which the
accepted grammar refuses.

## 0.1.0 - 2026-01-24

- Published the initial development package.
