import { defineConfig, type TestProjectConfiguration } from "vitest/config";
import { CLIENT_COVERAGE_TESTS } from "./scripts/client-test-manifest.mjs";
import {
  EXTENDED_LOCAL_TESTS,
  ORACLE_TESTS,
} from "./scripts/credential-free-test-manifest.mjs";
import {
  DRIVER_CORE_TESTS,
  DRIVER_COVERAGE_TESTS,
} from "./scripts/driver-test-manifest.mjs";
import { EXTENSION_COVERAGE_TESTS } from "./scripts/extension-test-manifest.mjs";
import { MIGRATION_COVERAGE_TESTS } from "./scripts/migration-test-manifest.mjs";
import {
  QUERY_ENGINE_CORE_TESTS,
  WRITE_ENGINE_CORE_TESTS,
  WRITE_ENGINE_COVERAGE_TESTS,
} from "./scripts/query-engine-test-manifest.mjs";
import {
  RAPTOR3_DETERMINISTIC_TESTS,
  RAPTOR3_LIVE_PROVIDER_TESTS,
  RAPTOR3_PROJECT_TESTS,
  RAPTOR3_PROVIDER_TESTS,
} from "./scripts/raptor3-manifest.mjs";
import baseConfig from "./vitest.config";

const layerProject = (
  name: string,
  include: string[],
  exclude: string[] = []
) => ({
  extends: "./vitest.config.ts",
  test: {
    name: `layer-${name}`,
    include,
    ...(exclude.length === 0 ? {} : { exclude }),
  },
});

const providerProject = (
  name: string,
  include: string[],
  env?: Record<string, string>
) => ({
  extends: "./vitest.config.ts",
  test: {
    name: `provider-${name}`,
    include,
    fileParallelism: false,
    ...(env === undefined ? {} : { env }),
  },
});

const coverageProject = (name: string, include: string[]) => ({
  extends: "./vitest.config.ts",
  test: {
    name: `coverage-${name}`,
    include,
  },
});

const RAPTOR3_COVERAGE_SPLIT = Math.ceil(
  RAPTOR3_DETERMINISTIC_TESTS.length / 2
);

/**
 * Every project, in declaration order. Vitest 4 removed workspace files and
 * the `--workspace` flag: this file is now the root configuration that holds
 * them (`--config vitest.workspace.ts`), and the list stays a named export so
 * the census reads it without loading Vitest's Node API.
 */
export const projects: TestProjectConfiguration[] = [
  // The engine measured by its own deterministic estate: the query-engine
  // coverage subsystem runs these two projects beside the contract layers.
  // Two halves of one list, each its own process: instrumented whole, the
  // tree peaked at 1,543-1,552 MiB against the 1,536 MiB process ceiling
  // (Permissions M2 exit, 2026-10-15).
  {
    extends: "./vitest.config.ts",
    test: {
      name: "coverage-raptor3",
      include: RAPTOR3_DETERMINISTIC_TESTS.slice(0, RAPTOR3_COVERAGE_SPLIT),
    },
  },
  {
    extends: "./vitest.config.ts",
    test: {
      name: "coverage-raptor3-rest",
      include: RAPTOR3_DETERMINISTIC_TESTS.slice(RAPTOR3_COVERAGE_SPLIT),
    },
  },
  {
    extends: "./vitest.config.ts",
    test: {
      name: "raptor3",
      include: [...RAPTOR3_PROJECT_TESTS],
    },
  },
  {
    extends: "./vitest.config.ts",
    test: {
      name: "raptor3-provider",
      include: [...RAPTOR3_PROVIDER_TESTS],
    },
  },
  {
    extends: "./vitest.config.ts",
    test: {
      name: "raptor3-live-provider",
      include: [...RAPTOR3_LIVE_PROVIDER_TESTS],
    },
  },
  layerProject("validation", ["tests/unit/validation/**/*.core.test.ts"]),
  layerProject("scalars", ["tests/unit/scalars/**/*.core.test.ts"]),
  layerProject("operation-schemas", [
    "tests/unit/operation-schemas/**/*.core.test.ts",
  ]),
  layerProject("relations", ["tests/unit/relations/**/*.core.test.ts"]),
  layerProject("schema-validation", [
    "tests/unit/schema-validation/**/*.core.test.ts",
  ]),
  layerProject("schema-json", ["tests/unit/schema-json/**/*.core.test.ts"]),
  layerProject("query-engine", [...QUERY_ENGINE_CORE_TESTS]),
  // The write core is its own layer rather than more files inside
  // layer-query-engine, which is already the widest layer in the estate.
  // `pnpm test:core` selects `layer-*`, so a new layer name is admitted for
  // free, and each engine half then owns a whole 30 second layer budget instead
  // of the two sharing one. Until this project existed, `coverage-write-engine-core`
  // was the only selection that read these files, so the entire write estate
  // was absent from `pnpm test` and `pnpm test:all`.
  layerProject("write-engine", [...WRITE_ENGINE_CORE_TESTS]),
  layerProject("adapters", ["tests/contracts/adapters/**/*.core.test.ts"]),
  layerProject("drivers", [...DRIVER_CORE_TESTS]),
  // One recursive glob, not a per-subdirectory list: the enumerated form silently
  // dropped `extensions/array-admission.core.test.ts` when that directory was
  // added, and `extended-local` excludes every `.core.test.ts`, so the contract
  // executed in no runnable lane at all.
  layerProject("client", [
    "tests/contracts/public-client/**/*.core.test.ts",
    "tests/contracts/extensions/**/*.core.test.ts",
    "tests/unit/guards/**/*.core.test.ts",
  ]),
  layerProject("cache", ["tests/unit/cache/**/*.core.test.ts"]),
  layerProject("instrumentation", [
    "tests/unit/instrumentation/**/*.core.test.ts",
  ]),
  layerProject("migrations", ["tests/unit/migrations/**/*.core.test.ts"]),
  layerProject("permissions", ["tests/unit/permissions/**/*.core.test.ts"]),
  layerProject("better-auth", ["tests/unit/better-auth/**/*.core.test.ts"]),
  layerProject("program", ["tests/unit/program/**/*.core.test.ts"]),
  // @viborm/studio's own tests; its package lives outside tests/.
  layerProject("studio", ["packages/studio/test/**/*.core.test.ts"]),
  {
    extends: "./vitest.config.ts",
    test: {
      name: "coverage-schema",
      include: [
        "tests/unit/scalars/field-ref.core.test.ts",
        "tests/unit/scalars/shared-scalar.core.test.ts",
        // `hydration.ts` is inside this gate's 100% glob, and the write-once
        // schema key it refuses is that file's own invariant — its witnesses
        // live in the schema-validation layer, so the gate must read them here.
        "tests/unit/schema-validation/model-registration-identity.core.test.ts",
        // `src/schema/json/**` is inside this gate's globs; its whole suite
        // lives here so the 100% report reads the tests that own it.
        "tests/unit/schema-json/**/*.core.test.ts",
        // `src/schema/identifier.ts` joined this gate's globs with the database
        // namespace grammar; its owner suite lives in the schema-validation
        // layer, so the 100% report must read it here.
        "tests/unit/schema-validation/namespace-identifier.core.test.ts",
        // The `checked` hydration branch and `resolveCheckedSchemaOrThrow`
        // (createClient({ skipSchemaValidation })) are owned by this contract.
        "tests/contracts/public-client/skip-schema-validation.core.test.ts",
        // Views, auto-views, generated columns, search/vector indexes, and decimal provider limits.
        "tests/contracts/public-client/schema-views.core.test.ts",
        "tests/unit/migrations/auto-views.core.test.ts",
        "tests/unit/migrations/generated-columns.core.test.ts",
        "tests/unit/migrations/search-review-regressions.core.test.ts",
        "tests/unit/migrations/decimal-provider-limits.core.test.ts",
      ],
    },
  },
  {
    extends: "./vitest.config.ts",
    test: {
      name: "coverage-public",
      include: [
        "tests/contracts/architecture/system-clock.core.test.ts",
        "tests/contracts/public-client/config-subpath.core.test.ts",
        "tests/contracts/public-client/public-runtime-surface.core.test.ts",
        "tests/unit/instrumentation/version.core.test.ts",
      ],
    },
  },
  {
    extends: "./vitest.config.ts",
    test: {
      name: "coverage-extensions",
      include: [...EXTENSION_COVERAGE_TESTS],
    },
  },
  {
    extends: "./vitest.config.ts",
    test: {
      name: "coverage-errors",
      include: ["tests/contracts/public-client/errors/**/*.test.ts"],
    },
  },
  {
    extends: "./vitest.config.ts",
    test: {
      name: "coverage-cli",
      include: ["tests/contracts/public-client/cli/**/*.test.ts"],
    },
  },
  {
    extends: "./vitest.config.ts",
    test: {
      name: "coverage-studio",
      include: ["packages/studio/test/**/*.core.test.ts"],
    },
  },
  coverageProject("cache", [
    "tests/unit/cache/**/*.core.test.ts",
    "tests/contracts/public-client/official-cache-extension.core.test.ts",
    "tests/contracts/public-client/official-cache-instrumentation.core.test.ts",
    "tests/contracts/public-client/official-cache-swr.core.test.ts",
    "tests/contracts/public-client/protected-cache-observers.core.test.ts",
  ]),
  coverageProject("provider-diagnostics", [
    "tests/contracts/public-client/errors/provider-details-callsite.core.test.ts",
  ]),
  // Physical codecs serve both runtime admission and migration introspection.
  // Keep their existing consumer proofs in the adapter owner's denominator.
  coverageProject("adapter-storage", [
    "tests/unit/migrations/sqlite-driver-boundaries.core.test.ts",
    "tests/unit/migrations/sqlite-definition-parser-remaining.core.test.ts",
    "tests/unit/migrations/sqlite-datetime-recreation.test.ts",
    "tests/unit/migrations/sqlite-manual-storage-canonicalization.test.ts",
    "tests/unit/migrations/decimal-sqlite-integrity.test.ts",
    "tests/unit/migrations/decimal-descriptor-carriers.core.test.ts",
    "tests/unit/migrations/decimal-descriptor-ddl.core.test.ts",
    "tests/unit/migrations/decimal-list-defaults.core.test.ts",
    "tests/unit/migrations/native-type-map-ddl.core.test.ts",
    "tests/unit/migrations/geopoint-ddl.core.test.ts",
    "tests/unit/migrations/geopoint-sqlite-convergence.test.ts",
    "tests/unit/migrations/v1-push.core.test.ts",
    "tests/providers/local/sqlite3-foreign-storage.test.ts",
    "tests/providers/local/sqlite3-adapter-adversarial.test.ts",
  ]),
  coverageProject("client", [...CLIENT_COVERAGE_TESTS]),
  coverageProject("drivers", [...DRIVER_COVERAGE_TESTS]),
  coverageProject("migrations", [...MIGRATION_COVERAGE_TESTS]),
  coverageProject("write-engine-core", [...WRITE_ENGINE_CORE_TESTS]),
  // The engine's K4/K5 and shared-body branches are reached through the
  // extension language; these contracts are a part of query-engine-core.
  coverageProject("query-engine-extensions", [
    "tests/contracts/public-client/extension-produced.core.test.ts",
    "tests/contracts/public-client/extension-evidence.core.test.ts",
    "tests/contracts/public-client/extension-shared-bodies.core.test.ts",
    "tests/contracts/public-client/extension-batch-atomicity.core.test.ts",
    "tests/contracts/public-client/extension-verbs.core.test.ts",
    "tests/contracts/public-client/extension-controls.core.test.ts",
  ]),
  // Deterministic SQLite3 and contract suites for engine features added since
  // the original Raptor 3 baseline: findUnique batching, database/auto views,
  // raw rows, aggregate plans, and SQLite FTS5 / hybrid _rank.
  coverageProject("query-engine-features", [
    "tests/contracts/public-client/schema-views.core.test.ts",
    "tests/contracts/public-client/schema-introspection.core.test.ts",
    "tests/contracts/public-client/typescript-renderer-boundaries.core.test.ts",
    "tests/contracts/public-client/typescript-renderer-closure.core.test.ts",
    "tests/contracts/public-client/typescript-renderer-groupby-period.core.test.ts",
    "tests/contracts/public-client/typescript-renderer-nullability.core.test.ts",
    "tests/contracts/public-client/typescript-renderer-views.core.test.ts",
    "tests/contracts/public-client/ordering-dialects.core.test.ts",
    "tests/contracts/public-client/extension-dialect-edges.core.test.ts",
    "tests/unit/migrations/auto-views.core.test.ts",
    "tests/unit/migrations/sqlite-fts5.core.test.ts",
    "tests/unit/migrations/search-review-regressions.core.test.ts",
    "tests/providers/local/sqlite3-find-unique-batching.test.ts",
    "tests/providers/local/sqlite3-auto-views.test.ts",
    "tests/providers/local/sqlite3-raw-rows.test.ts",
    "tests/providers/local/sqlite3-views.test.ts",
    "tests/providers/local/sqlite3-schema-views.test.ts",
    "tests/providers/local/sqlite3-aggregate-plan.test.ts",
    "tests/providers/local/sqlite3-aggregate-sum-overflow.test.ts",
    "tests/providers/local/sqlite3-result-fields.test.ts",
    "tests/providers/local/sqlite3-projection-trims.test.ts",
  ]),
  {
    extends: "./vitest.config.ts",
    test: {
      name: "coverage-write-engine",
      include: [...WRITE_ENGINE_COVERAGE_TESTS],
      // One thread, not isolated: Vitest 3's `singleThread`, as the base
      // configuration's `maxWorkers: 1, isolate: false` already spells it.
      pool: "threads",
    },
  },
  {
    extends: "./vitest.config.ts",
    test: {
      name: "extended-local",
      include: [...EXTENDED_LOCAL_TESTS],
    },
  },
  {
    extends: "./vitest.config.ts",
    test: {
      name: "oracles",
      include: [...ORACLE_TESTS],
      testTimeout: 60_000,
    },
  },
  {
    extends: "./vitest.config.ts",
    test: {
      name: "oracles-docker",
      include: ["tests/oracles-docker/*.oracle.test.ts"],
      testTimeout: 120_000,
    },
  },
  {
    extends: "./vitest.config.ts",
    test: {
      name: "soak-pg",
      include: ["tests/soak/pg-concurrency.soak.test.ts"],
      testTimeout: 600_000,
    },
  },
  {
    extends: "./vitest.config.ts",
    test: {
      name: "soak-mysql",
      include: ["tests/soak/mysql-concurrency.soak.test.ts"],
      testTimeout: 600_000,
    },
  },
  // Every provider project globs its own prefix. Exact paths silently dropped
  // the pieces when the heavy suites were split for the 1280 MB shard heap.
  providerProject("pglite", ["tests/providers/local/pglite*.test.ts"]),
  providerProject("clickhouse", ["tests/providers/docker/clickhouse*.test.ts"]),
  providerProject("surrealdb", ["tests/providers/docker/surrealdb*.test.ts"]),
  // A real Snowflake account, when SNOWFLAKE_TEST_CREDENTIALS names one.
  providerProject("snowflake", ["tests/providers/snowflake/*.test.ts"]),
  providerProject("sqlite3", ["tests/providers/local/sqlite3*.test.ts"]),
  providerProject("libsql", ["tests/providers/local/libsql*.test.ts"]),
  // `pg*` cannot catch postgres*: that name starts "po".
  // Two of the migration suites also hold a MySQL half; it runs here when
  // MYSQL_TEST_CONNECTION_STRING is set, as it is in the Docker job.
  providerProject("pg", [
    "tests/providers/docker/pg*.test.ts",
    "tests/unit/migrations/pinned-session-docker.test.ts",
    "tests/unit/migrations/postgres-adoption-docker.test.ts",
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
  ]),
  // Push, generate and apply again, through a transaction-mode PgBouncer. Only
  // PGBOUNCER_TEST_CONNECTION_STRING is read: unset, the project skips rather
  // than reach the server directly. pinned-session-docker is left out: it pins
  // one backend across a commit, which a transaction pooler never promises.
  providerProject(
    "pgbouncer",
    [
      "tests/providers/docker/pg-enum-evolution.test.ts",
      "tests/unit/migrations/postgres-namespace-docker.test.ts",
      "tests/unit/migrations/shared-pool-estates-docker.test.ts",
    ],
    {
      PG_TEST_CONNECTION_STRING:
        process.env.PGBOUNCER_TEST_CONNECTION_STRING ?? "",
      MYSQL_TEST_CONNECTION_STRING: "",
    }
  ),
  providerProject("postgres", ["tests/providers/docker/postgres*.test.ts"]),
  providerProject("mysql2", [
    "tests/providers/docker/mysql2*.test.ts",
    "tests/contracts/engine/query/decimal-wide-arithmetic-docker.test.ts",
    "tests/unit/migrations/mysql-adoption-docker.test.ts",
    "tests/unit/migrations/mysql-strict-mode-docker.test.ts",
    "tests/unit/migrations/decimal-list-defaults-mysql-docker.test.ts",
    "tests/unit/migrations/mysql-defaults-docker.test.ts",
    "tests/unit/migrations/table-rename-derived-names-mysql-docker.test.ts",
    "tests/unit/migrations/introspect-schema-mysql-docker.test.ts",
  ]),
  providerProject("transaction-options", [
    "tests/providers/docker/transaction-options-live.test.ts",
  ]),
  providerProject("neon-http", ["tests/providers/hosted/neon-http*.test.ts"]),
  providerProject("planetscale", [
    "tests/providers/hosted/planetscale.test.ts",
  ]),
  // A Neki development branch: NEKI_DEV_CONNECTION_STRING unset, it skips.
  providerProject("neki", ["tests/providers/hosted/neki*.test.ts"]),
  providerProject("bun", ["tests/providers/platform/*.test.ts"]),
  {
    // Compose directly: Vite would concatenate inherited setupFiles with [],
    // retaining source-only registration in this isolated consumer harness.
    ...baseConfig,
    test: {
      ...baseConfig.test,
      setupFiles: [],
      name: "package",
      // Isolate each package test file in its own fork so better-auth-dist's
      // worker exits and releases memory before package.test.ts spawns tsc.
      isolate: true,
      // A failed smoke can leave compiler descendants alive until the bounded
      // launcher closes its group. Never start a successor in that group.
      bail: 1,
      include: ["tests/package/**/*.test.ts"],
    },
  },
  "./vitest.d1.config.ts",
  "./vitest.tenant-do.config.ts",
  "./vitest.durable-object.config.ts",
];

/** The project a file entry of {@link projects} names. */
const FILE_PROJECT_NAMES: Record<string, string> = {
  "./vitest.d1.config.ts": "provider-d1",
  "./vitest.tenant-do.config.ts": "provider-tenant-do",
  "./vitest.durable-object.config.ts": "provider-durable-object",
};
const projectName = (project: TestProjectConfiguration) =>
  typeof project === "string"
    ? FILE_PROJECT_NAMES[project]
    : (project as { test?: { name?: unknown } }).test?.name;

/** This run's `--project` filters (`--project x`, `--project=x`). */
const requestedProjects = process.argv.flatMap((argument, index, argv) => {
  if (argument === "--project") return argv[index + 1] ?? [];
  return argument.startsWith("--project=")
    ? argument.slice("--project=".length)
    : [];
});
const REGEX_SPECIAL = /[.+?^${}()|[\]\\]/g;
const matches = (pattern: string, name: string) =>
  new RegExp(
    `^${pattern.replace(REGEX_SPECIAL, "\\$&").replaceAll("*", ".*")}$`
  ).test(name);

/**
 * Vitest 4 resolves every project of the root, the Workers plugin's
 * included, even when `--project` selects one: about 175 MiB of the ordinary
 * 1536 MiB ceiling. A run that names its projects resolves only those (a
 * negated or unmatched filter keeps them all); Vitest still applies its own.
 */
const named = projects.filter((project) => {
  const name = projectName(project);
  return (
    typeof name !== "string" ||
    requestedProjects.some((pattern) => matches(pattern, name))
  );
});
// No match keeps them all, so Vitest's refusal lists the names it knows.
const selectedProjects =
  requestedProjects.length === 0 ||
  requestedProjects.some((pattern) => pattern.startsWith("!")) ||
  named.length === 0
    ? projects
    : named;

/**
 * Run-wide options. Vitest reads coverage only from the root, and the pool
 * honours the root's worker count across projects: one worker, no file
 * parallelism, so projects run one after another as they did when
 * `vitest.config.ts` was the root of the workspace.
 */
export default defineConfig({
  test: {
    coverage: baseConfig.test?.coverage,
    fileParallelism: false,
    maxWorkers: 1,
    projects: selectedProjects,
  },
});
