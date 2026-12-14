import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CS01_EXTENSION_A_TESTS,
  CS01_EXTENSION_B_TESTS,
  CS01_EXTENSION_COMPOSITION_TESTS,
  CS01_STRUCTURAL_REFERENCE_TESTS,
  CS02_REPEATED_OCCURRENCE_TESTS,
  CS02_STRUCTURE_MEASUREMENT_TESTS,
  CS03_EXTENSION_CAMPAIGN_TESTS,
  CS03_EXTENSION_SUPPORT_TESTS,
  CS03_MEMBER_SCOPE_TESTS,
  D50_PROVIDER_TESTS,
  D53_PROVIDER_TESTS,
  G1_BASELINE_TESTS,
  G1_CAMPAIGN_TESTS,
  G1_COMPARISON_TESTS,
  G1_CONTRACT_TESTS,
  G1_GENERATED_TESTS,
  G1_PROVIDER_BASELINE_TESTS,
  G1_PROVIDER_TESTS,
  G1_TRANSPORT_CAMPAIGN_TESTS,
  G1_TRANSPORT_TESTS,
  G2_BASELINE_TESTS,
  G2_CAMPAIGN_TESTS,
  G2_CONTRACT_TESTS,
  G2_DIAGNOSTIC_TESTS,
  G2_GENERATED_TESTS,
  G2_PG_BASELINE_TESTS,
  G2_PG_CONTRACT_TESTS,
  G2_TRANSPORT_TESTS,
  G3_AUTHOR_EXECUTION_REGRESSION_TESTS,
  G3_BULK_RESULT_BOUNDARY_TESTS,
  G3_BULK_SERIES_TESTS,
  G3_DEPTH_RECURRENCE_TESTS,
  G3_EXECUTION_REVIEW_TESTS,
  G3_GENERATED_CAMPAIGN_TESTS,
  G3_GENERATED_SMOKE_TESTS,
  G3_GENERATED_TRANSPORT_CAMPAIGN_TESTS,
  G3_GENERATED_TRANSPORT_SMOKE_TESTS,
  G3_SCOPE_COMPOSITION_PG_TESTS,
  G3_SCOPE_FAILURE_TESTS,
  G3_SUPPRESSION_RETRY_TESTS,
  G3_TRANSACTION_ARRAY_TESTS,
  G3P02_CONTRACT_TESTS,
  G3P02_PG_CONTRACT_TESTS,
  G3P03_CONTRACT_TESTS,
  G3P03_PG_CONTRACT_TESTS,
  G3P04_CONTRACT_TESTS,
  G3P04_PG_CONTRACT_TESTS,
  G3P04_REVIEW_CONTRACT_TESTS,
  G3P05_CONTRACT_TESTS,
  G4_GENERATED_CAMPAIGN_TESTS,
  G4_GENERATED_TRANSPORT_CAMPAIGN_TESTS,
  G4_GENERATION_SELFTEST_TESTS,
  G4_NATIVE_MYSQL_TESTS,
  G4_NATIVE_PG_TESTS,
  G4_PARITY_TESTS,
  G4_READ_TESTS,
  G4_UNIT01_AUTHOR_TESTS,
  G4_UNIT02_AUTHOR_TESTS,
  G4_UNIT02_MYSQL_TESTS,
  G4_UNIT02_PG_TESTS,
  G4_WRITE_CAMPAIGN_TESTS,
  G4_WRITE_TRANSPORT_CAMPAIGN_TESTS,
  G25_CONTRACT_TESTS,
  G25_PG_CONTRACT_TESTS,
  G27_CONTRACT_TESTS,
  G27_PG_CONTRACT_TESTS,
  G29_DEPENDENCY_BOUNDARY_TESTS,
  G29_DEPENDENCY_CHOICE_TESTS,
  G29_MEMBER_DEPENDENCY_MYSQL_TESTS,
  G29_MEMBER_DEPENDENCY_PG_TESTS,
  G29_MEMBER_DEPENDENCY_TESTS,
  G29_RESULT_PROGRESS_TESTS,
  POST_G3_CLEARABILITY_CONTRACT_TESTS,
  POST_G3_CLEARABILITY_MYSQL_CONTRACT_TESTS,
  POST_G3_CLEARABILITY_PG_CONTRACT_TESTS,
  POST_G3_DELETION_SITE_TESTS,
  POST_G3_HISTORY_ANALYSIS_TESTS,
  POST_G3_PROJECTION_PREPARATION_TESTS,
  POST_G3_ROW_SCOPE_TESTS,
  POST_G3_SCHEMA_VIEW_TESTS,
  POST_G3_SELECTOR_PREPARATION_TESTS,
  RAPTOR3_DETERMINISTIC_TESTS,
  RAPTOR3_TESTS,
  RESULT_DECODER_TESTS,
  RQ01_PGLITE_TESTS,
  RQ01_SQLITE_TESTS,
  RQ05_CACHE_TESTS,
  RQ06_CARRIER_BOUNDARY_TESTS,
  RQ06_COMPOSITION_TESTS,
  RQ06_GRAPH_ORACLE_TESTS,
  RQ07_FOLLOWUP_TESTS,
} from "./raptor3-manifest.mjs";

const projectRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const testsRoot = resolve(projectRoot, "tests");

const extendedLocalExclusions = new Set([
  ...RAPTOR3_TESTS,
  ...G4_PARITY_TESTS,
  ...G1_COMPARISON_TESTS,
  ...G1_BASELINE_TESTS,
  ...G1_CONTRACT_TESTS,
  ...G2_BASELINE_TESTS,
  ...G2_CONTRACT_TESTS,
  ...G25_CONTRACT_TESTS,
  ...G25_PG_CONTRACT_TESTS,
  ...G27_CONTRACT_TESTS,
  ...G27_PG_CONTRACT_TESTS,
  ...G3P02_CONTRACT_TESTS,
  ...G3P02_PG_CONTRACT_TESTS,
  ...G3P03_CONTRACT_TESTS,
  ...G3P03_PG_CONTRACT_TESTS,
  ...G3P04_CONTRACT_TESTS,
  ...G3P04_PG_CONTRACT_TESTS,
  ...G3P04_REVIEW_CONTRACT_TESTS,
  ...G3P05_CONTRACT_TESTS,
  ...G3_BULK_SERIES_TESTS,
  ...G3_SUPPRESSION_RETRY_TESTS,
  ...G3_TRANSACTION_ARRAY_TESTS,
  ...G3_DEPTH_RECURRENCE_TESTS,
  ...G3_SCOPE_COMPOSITION_PG_TESTS,
  ...G3_GENERATED_SMOKE_TESTS,
  ...G3_GENERATED_TRANSPORT_SMOKE_TESTS,
  ...G3_GENERATED_CAMPAIGN_TESTS,
  ...G3_GENERATED_TRANSPORT_CAMPAIGN_TESTS,
  // G4 suites are deliberately red against the frozen candidate and are
  // reached only through their registered Raptor modes. They join the
  // credential-free fixed stage when they go green, not because a file walk
  // can see them.
  ...G4_READ_TESTS,
  ...G4_GENERATION_SELFTEST_TESTS,
  ...G4_GENERATED_CAMPAIGN_TESTS,
  ...G4_GENERATED_TRANSPORT_CAMPAIGN_TESTS,
  ...G4_WRITE_CAMPAIGN_TESTS,
  ...G4_WRITE_TRANSPORT_CAMPAIGN_TESTS,
  // The G4-01 author's own checks, landed from that unit's worktree. The
  // reviewer probes beside them live under `tests/raptor3/g4/review/`, which
  // the walk already skips; only this directory needs naming.
  ...G4_UNIT01_AUTHOR_TESTS,
  // The G4-02 author's checks, registered at the freeze as `g4-unit02-author`
  // plus two native arms (the runner refuses skipped cells, so the
  // provider-gated files are their own modes).
  ...G4_UNIT02_AUTHOR_TESTS,
  ...G4_UNIT02_MYSQL_TESTS,
  ...G4_UNIT02_PG_TESTS,
  ...G4_NATIVE_PG_TESTS,
  ...G4_NATIVE_MYSQL_TESTS,
  ...G3_EXECUTION_REVIEW_TESTS,
  ...G3_AUTHOR_EXECUTION_REGRESSION_TESTS,
  ...G3_SCOPE_FAILURE_TESTS,
  ...G3_BULK_RESULT_BOUNDARY_TESTS,
  ...POST_G3_CLEARABILITY_CONTRACT_TESTS,
  ...POST_G3_CLEARABILITY_MYSQL_CONTRACT_TESTS,
  ...POST_G3_CLEARABILITY_PG_CONTRACT_TESTS,
  ...POST_G3_SCHEMA_VIEW_TESTS,
  ...POST_G3_PROJECTION_PREPARATION_TESTS,
  ...POST_G3_SELECTOR_PREPARATION_TESTS,
  ...POST_G3_DELETION_SITE_TESTS,
  ...POST_G3_ROW_SCOPE_TESTS,
  ...POST_G3_HISTORY_ANALYSIS_TESTS,
  ...G29_MEMBER_DEPENDENCY_TESTS,
  ...G29_DEPENDENCY_BOUNDARY_TESTS,
  ...G29_DEPENDENCY_CHOICE_TESTS,
  ...G29_RESULT_PROGRESS_TESTS,
  ...CS01_STRUCTURAL_REFERENCE_TESTS,
  ...CS01_EXTENSION_A_TESTS,
  ...CS01_EXTENSION_B_TESTS,
  ...CS01_EXTENSION_COMPOSITION_TESTS,
  ...CS03_MEMBER_SCOPE_TESTS,
  ...CS03_EXTENSION_CAMPAIGN_TESTS,
  ...CS03_EXTENSION_SUPPORT_TESTS,
  ...CS02_REPEATED_OCCURRENCE_TESTS,
  // Runner-only by the list that owns that fact
  // (`raptor3-manifest.mjs` `RAPTOR3_RUNNER_ONLY_TESTS`): the CS-02 structural
  // matrix is reachable only under the reference instrumentation its mode
  // applies, exactly as its CS-03 campaign sibling is. The walk must not adopt
  // it, and — like every other runner-only list — it stays out of
  // `RAPTOR3_FIXED_LOCAL_TESTS`, which patches nothing either.
  ...CS02_STRUCTURE_MEASUREMENT_TESTS,
  ...G29_MEMBER_DEPENDENCY_MYSQL_TESTS,
  ...G29_MEMBER_DEPENDENCY_PG_TESTS,
  ...G2_DIAGNOSTIC_TESTS,
  ...G2_PG_BASELINE_TESTS,
  ...G2_PG_CONTRACT_TESTS,
  ...G2_CAMPAIGN_TESTS,
  ...G2_TRANSPORT_TESTS,
  ...G2_GENERATED_TESTS,
  ...G1_GENERATED_TESTS,
  ...G1_CAMPAIGN_TESTS,
  ...G1_TRANSPORT_TESTS,
  ...G1_TRANSPORT_CAMPAIGN_TESTS,
  ...G1_PROVIDER_TESTS,
  ...G1_PROVIDER_BASELINE_TESTS,
  ...D50_PROVIDER_TESTS,
  ...D53_PROVIDER_TESTS,
  "tests/contracts/engine/query/decimal-wide-arithmetic-docker.test.ts",
  "tests/unit/migrations/decimal-list-defaults-mysql-docker.test.ts",
  "tests/unit/migrations/mysql-strict-mode-docker.test.ts",
  "tests/unit/migrations/mysql-defaults-docker.test.ts",
  "tests/unit/migrations/pinned-session-docker.test.ts",
  "tests/unit/migrations/postgres-catalog-digest-docker.test.ts",
  "tests/unit/migrations/postgres-namespace-docker.test.ts",
  "tests/unit/migrations/postgres-neki-boundaries-docker.test.ts",
  "tests/unit/migrations/postgres-recoverable-steps-docker.test.ts",
  "tests/unit/migrations/postgres-failure-facts-docker.test.ts",
  "tests/unit/migrations/postgres-session-limits-docker.test.ts",
  "tests/unit/migrations/postgres-transaction-pooler-docker.test.ts",
  "tests/unit/migrations/neon-http-batch-apply-docker.test.ts",
  "tests/unit/migrations/shared-pool-estates-docker.test.ts",
  "tests/unit/migrations/introspect-schema-docker.test.ts",
  "tests/unit/migrations/introspect-schema-mysql-docker.test.ts",
  ...RQ01_PGLITE_TESTS,
  ...RQ01_SQLITE_TESTS,
  ...RQ06_GRAPH_ORACLE_TESTS,
  ...RQ06_CARRIER_BOUNDARY_TESTS,
  ...RQ05_CACHE_TESTS,
  ...RQ06_COMPOSITION_TESTS,
  ...RQ07_FOLLOWUP_TESTS,
  ...RESULT_DECODER_TESTS,
]);

export const RAPTOR3_FIXED_LOCAL_TESTS = Object.freeze([
  ...RAPTOR3_TESTS,
  ...G4_PARITY_TESTS,
  ...G1_COMPARISON_TESTS,
  ...G1_CONTRACT_TESTS,
  ...G2_CONTRACT_TESTS,
  ...G25_CONTRACT_TESTS,
  ...G27_CONTRACT_TESTS,
  ...G3P03_CONTRACT_TESTS,
  ...G3P04_CONTRACT_TESTS,
  ...G3P04_REVIEW_CONTRACT_TESTS,
  ...G3P05_CONTRACT_TESTS,
  ...G3_BULK_SERIES_TESTS,
  ...G3_SUPPRESSION_RETRY_TESTS,
  ...G3_TRANSACTION_ARRAY_TESTS,
  ...G3_DEPTH_RECURRENCE_TESTS,
  ...G3_GENERATED_SMOKE_TESTS,
  ...G3_GENERATED_TRANSPORT_SMOKE_TESTS,
  ...G3_EXECUTION_REVIEW_TESTS,
  ...G3_AUTHOR_EXECUTION_REGRESSION_TESTS,
  ...G3_SCOPE_FAILURE_TESTS,
  ...G3_BULK_RESULT_BOUNDARY_TESTS,
  ...POST_G3_CLEARABILITY_CONTRACT_TESTS,
  ...POST_G3_SCHEMA_VIEW_TESTS,
  ...POST_G3_PROJECTION_PREPARATION_TESTS,
  ...POST_G3_SELECTOR_PREPARATION_TESTS,
  ...POST_G3_DELETION_SITE_TESTS,
  ...POST_G3_ROW_SCOPE_TESTS,
  ...POST_G3_HISTORY_ANALYSIS_TESTS,
  ...G29_MEMBER_DEPENDENCY_TESTS,
  ...G29_DEPENDENCY_BOUNDARY_TESTS,
  ...G29_DEPENDENCY_CHOICE_TESTS,
  ...G29_RESULT_PROGRESS_TESTS,
  ...CS01_STRUCTURAL_REFERENCE_TESTS,
  ...CS01_EXTENSION_A_TESTS,
  ...CS01_EXTENSION_B_TESTS,
  ...CS01_EXTENSION_COMPOSITION_TESTS,
  ...CS03_MEMBER_SCOPE_TESTS,
  ...CS03_EXTENSION_SUPPORT_TESTS,
  ...CS02_REPEATED_OCCURRENCE_TESTS,
  ...G1_GENERATED_TESTS,
  ...G1_TRANSPORT_TESTS,
  ...RQ06_GRAPH_ORACLE_TESTS,
  ...RQ06_CARRIER_BOUNDARY_TESTS,
  ...RQ01_SQLITE_TESTS,
  ...RQ05_CACHE_TESTS,
  ...RQ06_COMPOSITION_TESTS,
  ...RQ07_FOLLOWUP_TESTS,
  ...RESULT_DECODER_TESTS,
]);

function testFiles(directory) {
  const files = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...testFiles(path));
    } else if (entry.isFile() && entry.name.endsWith(".test.ts")) {
      files.push(relative(projectRoot, path).replaceAll("\\", "/"));
    }
  }
  return files;
}

export const EXTENDED_LOCAL_TESTS = Object.freeze(
  testFiles(testsRoot)
    .filter(
      (file) =>
        !(
          file.endsWith(".core.test.ts") ||
          file.startsWith("tests/oracles/") ||
          file.startsWith("tests/oracles-docker/") ||
          file.startsWith("tests/soak/") ||
          file.startsWith("tests/package/") ||
          file.startsWith("tests/providers/") ||
          // Review- and unit-owned scratch suites under a milestone's
          // evidence tree. They belong to no lane and to no registered Raptor
          // mode; a file walk must not adopt them into the credential-free
          // estate. `tests/raptor3/g4/unit01/` is NOT here: it was landed from
          // its author's worktree, is registered as `g4-unit01-author`, and is
          // therefore named in `extendedLocalExclusions` like every other
          // registered G4 suite, and so is `tests/raptor3/g4/unit02/` since
          // its registration at the G4 freeze.
          file.startsWith("tests/raptor3/g4/review/") ||
          extendedLocalExclusions.has(file)
        )
    )
    .sort()
);

/**
 * Property-based oracle suites (`@tanstack/oracles`). Kept in their own
 * `oracles` project rather than `extended-local` so PGlite-backed oracles
 * never pack into imported-PGlite shards and PR runs pin `ORACLE_SEED` for
 * determinism while local `pnpm test:oracles` remains free to explore random
 * seeds.
 */
export const ORACLE_TESTS = Object.freeze(
  testFiles(testsRoot)
    .filter(
      (file) =>
        file.startsWith("tests/oracles/") && file.endsWith(".oracle.test.ts")
    )
    .sort()
);

/**
 * The deterministic Raptor 3 tree (`coverage-raptor3`) that neither the fixed
 * stage nor the extended-local walk runs. Pull-request CI used to execute these
 * files only inside the instrumented `Coverage gates` job; coverage now runs
 * after merge, so this uninstrumented stage keeps every one of them in the
 * pull-request gate. Derived, never enumerated: a file added to the
 * deterministic tree joins this stage unless another stage already owns it.
 */
export const RAPTOR3_DETERMINISTIC_REMAINDER_TESTS = Object.freeze(
  [...new Set(RAPTOR3_DETERMINISTIC_TESTS)].filter(
    (file) =>
      !(
        RAPTOR3_FIXED_LOCAL_TESTS.includes(file) ||
        EXTENDED_LOCAL_TESTS.includes(file)
      )
  )
);

/**
 * The extended estate splits in two, because only one half may use the raised
 * ceiling.
 *
 * A single live PGlite instance costs a measured 1294 MiB floor and the
 * heaviest file measured 1747 MiB, so 62% of these files exceed the ordinary
 * 1536 MiB ceiling on their own. The allowlisted 2560 MiB exception exists for
 * exactly that, but it is conditioned on ISOLATION: one process must not be
 * able to accumulate several databases. Packing three PGlite files into one
 * process is precisely the accumulation the condition forbids.
 *
 * So a file that boots PGlite runs ALONE, and only those stages may select the
 * raised ceiling. Everything else keeps the ordinary 1536 MiB and the existing
 * three-file packing, which is what its measured footprint supports.
 */
// Deliberately broad and case-insensitive. A token list missed
// `import { createClient as PGliteCreateClient } from "@drivers/pglite"`,
// and 24 PGlite-touching files stayed packed - one of them put a supposedly
// ordinary shard 3.2 MiB over the ceiling. Over-matching costs only isolation,
// a file running alone that need not; under-matching breaks the run.
const PGLITE_SOURCE = /pglite/i;
/@electric-sql\/pglite|PGliteDriver|usePGliteSchemaFamily|openTestPGlite|openBorrowedPGlite/;

const LOCAL_IMPORT = /from\s+"((?:\.\.?\/|@tests\/)[^"]+)"/g;

function resolveLocalImport(specifier, importer) {
  const base = specifier.startsWith("@tests/")
    ? resolve(projectRoot, "tests", specifier.slice("@tests/".length))
    : resolve(projectRoot, dirname(importer), specifier);
  for (const candidate of [base, `${base}.ts`, resolve(base, "index.ts")]) {
    if (existsSync(candidate) && statSync(candidate).isFile()) {
      return relative(projectRoot, candidate).replaceAll("\\", "/");
    }
  }
  return undefined;
}

/**
 * Does this file reach a live PGlite database, DIRECTLY OR THROUGH ITS OWN
 * LOCAL IMPORTS?
 *
 * Following the import graph is the point. Splitting the heavy suites moved
 * their database setup into sibling `*-fixtures.ts` modules, so a piece like
 * relation-key-update-legality-occupied-to-many.test.ts contains no mention of
 * PGlite at all while importing a module that opens one - and it measured
 * 1582 MiB alone. A content match on the test file alone cannot see that.
 */
function bootsLivePGlite(file, seen = new Set()) {
  if (seen.has(file)) return false;
  seen.add(file);
  let source;
  try {
    source = readFileSync(resolve(projectRoot, file), "utf8");
  } catch {
    return false;
  }
  if (PGLITE_SOURCE.test(source)) return true;
  for (const match of source.matchAll(LOCAL_IMPORT)) {
    const dependency = resolveLocalImport(match[1], file);
    if (dependency && bootsLivePGlite(dependency, seen)) return true;
  }
  return false;
}

/**
 * A suite that uses `usePGliteSchemaFamily` shares the worker's ONE database and
 * takes only a private schema, so such suites pack: six of them measured
 * 1554 MiB against 1494 for a single one. They are grouped, not isolated.
 *
 * A suite that builds its own `new PGlite()` still costs a full ~1.3 GiB
 * instance and keeps running alone.
 */
const SHARED_FAMILY = /usePGliteSchemaFamily/;

/**
 * Walks local imports. A suite need not name the fixture itself: the six
 * nested-write-conformance files declare nothing and take their family from
 * their shared harness.
 */
function usesSharedFamily(file, seen = new Set()) {
  if (seen.has(file)) return false;
  seen.add(file);
  let source;
  try {
    source = readFileSync(resolve(projectRoot, file), "utf8");
  } catch {
    return false;
  }
  if (SHARED_FAMILY.test(source)) return true;
  for (const match of source.matchAll(LOCAL_IMPORT)) {
    const dependency = resolveLocalImport(match[1], file);
    if (dependency && usesSharedFamily(dependency, seen)) return true;
  }
  return false;
}

export const EXTENDED_LOCAL_SHARED_FAMILY_TESTS = Object.freeze(
  EXTENDED_LOCAL_TESTS.filter(
    (file) => bootsLivePGlite(file) && usesSharedFamily(file)
  )
);

const SHARED_FAMILY_SHARD_SIZE = 15;

const shardCount = Math.ceil(
  EXTENDED_LOCAL_SHARED_FAMILY_TESTS.length / SHARED_FAMILY_SHARD_SIZE
);

export const EXTENDED_LOCAL_SHARED_FAMILY_SHARDS = Object.freeze(
  Array.from(
    { length: shardCount },
    // Round-robin, not contiguous slices. The list is sorted by path, so a
    // contiguous tail shard collected every cache suite at once and peaked
    // 2596 MiB against the 2560 ceiling with only 10 suites in it. Dealing the
    // files out spreads the heavy ones across every shard.
    (_unused, index) =>
      Object.freeze(
        EXTENDED_LOCAL_SHARED_FAMILY_TESTS.filter(
          (_file, position) => position % shardCount === index
        )
      )
  )
);

/**
 * Only a file that CONSTRUCTS an instance pays for one. `bootsLivePGlite` walks
 * imports, so it also flags files that merely reach a module capable of building
 * one - the docker legs skipped locally, and suites whose behavior module opens
 * at most a couple of databases between them. Measured: all 49 such files in ONE
 * process peak at 2182 MiB, against the 1536 an isolated one is given. They pack.
 */
// `new PGliteDriver({ client })` borrows a database - it builds nothing. Only a
// driver constructed with NO client creates an instance of its own.
const OWN_INSTANCE =
  /new PGlite\(|open(?:Borrowed|Test)PGlite|new \w*PGliteDriver\(\s*(?:\)|\{\s*dataDir\b)/;

// The shared fixture builds the worker's ONE instance. Reaching it is what makes
// a suite cheap, so it must not count as building an instance of one's own.
const SHARED_FIXTURE = "tests/fixtures/drivers/pglite.ts";

/**
 * Walks local imports, exactly as `bootsLivePGlite` does. Reading only the test
 * file is not enough: an oracle or behavior module builds the instances on the
 * suite's behalf. `located-parent-ref-oracle-create.test.ts` constructs nothing
 * itself and still costs 2397 MiB through its helper.
 */
function buildsOwnInstance(file, seen = new Set()) {
  if (seen.has(file) || file.endsWith(SHARED_FIXTURE)) return false;
  seen.add(file);
  let source;
  try {
    source = readFileSync(resolve(projectRoot, file), "utf8");
  } catch {
    // Unreadable: assume the expensive shape and isolate it.
    return true;
  }
  if (OWN_INSTANCE.test(source)) return true;
  for (const match of source.matchAll(LOCAL_IMPORT)) {
    const dependency = resolveLocalImport(match[1], file);
    if (dependency && buildsOwnInstance(dependency, seen)) return true;
  }
  return false;
}

export const EXTENDED_LOCAL_PGLITE_TESTS = Object.freeze(
  EXTENDED_LOCAL_TESTS.filter(
    (file) =>
      bootsLivePGlite(file) &&
      !usesSharedFamily(file) &&
      buildsOwnInstance(file)
  )
);

const EXTENDED_LOCAL_IMPORTED_PGLITE_TESTS = EXTENDED_LOCAL_TESTS.filter(
  (file) =>
    bootsLivePGlite(file) && !usesSharedFamily(file) && !buildsOwnInstance(file)
);

const IMPORTED_PGLITE_SHARD_SIZE = 17;

export const EXTENDED_LOCAL_IMPORTED_PGLITE_SHARDS = Object.freeze(
  Array.from(
    {
      length: Math.ceil(
        EXTENDED_LOCAL_IMPORTED_PGLITE_TESTS.length / IMPORTED_PGLITE_SHARD_SIZE
      ),
    },
    (_unused, index) =>
      Object.freeze(
        EXTENDED_LOCAL_IMPORTED_PGLITE_TESTS.slice(
          index * IMPORTED_PGLITE_SHARD_SIZE,
          (index + 1) * IMPORTED_PGLITE_SHARD_SIZE
        )
      )
  )
);

/**
 * Ordinary files that run ALONE, under the same 1536 MiB ceiling: their
 * process group holds more than one Node process running the ORM, so the
 * footprint does not support packing. `sqlite-exactly-once` races two child
 * processes against one database; packed with two other files it peaked at
 * 1271 MiB on Linux under Vitest 3 and 1440-1565 MiB under Vitest 4, and alone
 * 1543-1572 MiB. That peak was its first race: both children transpiling the
 * sources on a cold jiti cache at once, each about twice its warm footprint.
 * One child now warms the cache first (1010 -> 757 MiB on macOS).
 */
const EXTENDED_LOCAL_SOLO_TESTS = Object.freeze([
  "tests/unit/migrations/sqlite-exactly-once.test.ts",
]);

const EXTENDED_LOCAL_ORDINARY_TESTS = EXTENDED_LOCAL_TESTS.filter(
  (file) => !bootsLivePGlite(file)
);

const EXTENDED_LOCAL_PACKED_TESTS = EXTENDED_LOCAL_ORDINARY_TESTS.filter(
  (file) => !EXTENDED_LOCAL_SOLO_TESTS.includes(file)
);

const EXTENDED_LOCAL_SHARD_SIZE = 3;

export const EXTENDED_LOCAL_TEST_SHARDS = Object.freeze([
  ...Array.from(
    {
      length: Math.ceil(
        EXTENDED_LOCAL_PACKED_TESTS.length / EXTENDED_LOCAL_SHARD_SIZE
      ),
    },
    (_, index) =>
      Object.freeze(
        EXTENDED_LOCAL_PACKED_TESTS.slice(
          index * EXTENDED_LOCAL_SHARD_SIZE,
          (index + 1) * EXTENDED_LOCAL_SHARD_SIZE
        )
      )
  ),
  ...EXTENDED_LOCAL_SOLO_TESTS.filter((file) =>
    EXTENDED_LOCAL_ORDINARY_TESTS.includes(file)
  ).map((file) => Object.freeze([file])),
]);

/**
 * Provider suites are enumerated FROM DISK, by filename prefix.
 *
 * They used to be hardcoded lists. When the six heaviest suites were split so
 * each piece could typecheck under the 1280 MB shard heap, every hardcoded list
 * silently kept naming only the original file, so the new pieces would have run
 * nowhere - a worse failure than the one the split fixed, because it is quiet.
 * Deriving them means a new piece is picked up the moment it exists.
 */
function providerTestFiles(directory, prefix) {
  const relative = `tests/providers/${directory}`;
  return Object.freeze(
    readdirSync(resolve(projectRoot, relative))
      .filter(
        (file) =>
          file.endsWith(".test.ts") &&
          (file === `${prefix}.test.ts` || file.startsWith(`${prefix}-`))
      )
      .sort()
      .map((file) => `${relative}/${file}`)
  );
}

export const PGLITE_PROVIDER_TESTS = providerTestFiles("local", "pglite");
export const SQLITE3_PROVIDER_TESTS = providerTestFiles("local", "sqlite3");
export const LIBSQL_PROVIDER_TESTS = providerTestFiles("local", "libsql");

export const ORACLE_PGLITE_TESTS = Object.freeze(
  ORACLE_TESTS.filter((file) => bootsLivePGlite(file))
);
export const ORACLE_ORDINARY_TESTS = Object.freeze(
  ORACLE_TESTS.filter((file) => !bootsLivePGlite(file))
);

export const CI_LOCAL_SERIAL_STAGE_LABEL =
  "Raptor 3 fixed contracts, harness falsifiers and candidate comparison";

/**
 * Only sharded CI excludes the serial-owned Raptor stage. The exhaustive plans
 * keep it; CI runs it once, as its own Local providers matrix leg. Every
 * remaining whole stage retains its original order and execution bounds within
 * its shard.
 */
export function shardCredentialFreeCIStages(stages, index, count) {
  const parallelStages = stages.filter(
    (stage) => stage.label !== CI_LOCAL_SERIAL_STAGE_LABEL
  );
  if (
    !(Number.isSafeInteger(index) && Number.isSafeInteger(count)) ||
    index < 1 ||
    count < 1 ||
    index > count ||
    count > parallelStages.length
  ) {
    throw new Error(
      "--shard needs N/M with 1 <= N <= M <= the parallel CI-local stage count"
    );
  }
  return parallelStages.filter(
    (_stage, position) => position % count === index - 1
  );
}
