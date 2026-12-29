import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import test from "node:test";
import { CLIENT_COVERAGE_TESTS } from "./client-test-manifest.mjs";
import {
  auditCoverageOwnership,
  COVERAGE_PROJECT_ROOT,
  cacheCoverageTests,
  coverageOptionsForSubsystem,
  coverageSubsystems,
  coverageWaivers,
  migrationCoverageTests,
  sourceFiles,
} from "./coverage-policy.mjs";
import {
  DRIVER_CORE_TESTS,
  DRIVER_COVERAGE_TEST_GROUPS,
  DRIVER_COVERAGE_TESTS,
} from "./driver-test-manifest.mjs";
import {
  QUERY_ENGINE_CORE_TESTS,
  WRITE_ENGINE_CORE_TESTS,
  WRITE_ENGINE_COVERAGE_TEST_GROUPS,
  WRITE_ENGINE_COVERAGE_TESTS,
  WRITE_ENGINE_EXTENDED_COVERAGE_TESTS,
} from "./query-engine-test-manifest.mjs";

const IMPORT_SPECIFIER_PATTERN =
  /(?:\bfrom\s+|\bimport\s*\(\s*)["']([^"']+)["']/g;
const PGLITE_RESOURCE_PATTERN = /@drivers\/pglite|@electric-sql\/pglite/;
const PROVIDER_RESOURCE_SPECIFIERS = new Set([
  "@electric-sql/pglite",
  "@drivers/libsql",
  "@drivers/mysql2",
  "@drivers/pglite",
  "@drivers/pg",
  "@drivers/sqlite3",
  "@tests/fixtures/drivers/pglite",
  "@tests/fixtures/pglite-lifecycle",
  "@tests/fixtures/sync-schema",
  "better-sqlite3",
  "@libsql/client",
  "mysql2",
  "pg",
]);

/**
 * The migration core contracts allowed to reach a provider resource, and the
 * exact reason each one may.
 *
 * `layer-migrations` selects every `.core.test.ts` under
 * `tests/unit/migrations`, so a core file that opens a database runs in the
 * core lane. Doctrine keeps that lane free of live provider processes, and
 * this map is the whole recorded exception to it. Two shapes exist and each
 * carries its own narrowness assertion below:
 *
 * - `in-memory-sqlite`: the contract observes live database state that a
 *   recording driver cannot produce - the authenticated control table, marker
 *   arrival, read-only control presence, consent staleness, and a refusal
 *   that leaves a populated database untouched. It may
 *   open an in-process `better-sqlite3` database and nothing else. No other
 *   engine, no file-backed database, no filesystem, network, or subprocess.
 * - `no-database`: the contract names a provider module to read a declared
 *   capability or refusal and never constructs a database at all.
 *
 * Anything reaching a provider resource under neither reason fails: use a
 * recording driver from `tests/unit/migrations/_estate.ts`, or move the
 * contract to the extended or provider estate.
 */
const MIGRATION_CORE_PROVIDER_EXCEPTIONS = new Map([
  ["tests/unit/migrations/control-bootstrap.core.test.ts", "in-memory-sqlite"],
  [
    "tests/unit/migrations/control-ledger-read.core.test.ts",
    "in-memory-sqlite",
  ],
  ["tests/unit/migrations/marker-predicates.core.test.ts", "in-memory-sqlite"],
  ["tests/unit/migrations/read-only-tracking.core.test.ts", "in-memory-sqlite"],
  ["tests/unit/migrations/v1-apply.core.test.ts", "in-memory-sqlite"],
  ["tests/unit/migrations/v1-operators.core.test.ts", "in-memory-sqlite"],
  ["tests/unit/migrations/v1-push.core.test.ts", "in-memory-sqlite"],
  ["tests/unit/migrations/v1-reanchor.core.test.ts", "in-memory-sqlite"],
  ["tests/unit/migrations/v1-checkpoint.core.test.ts", "in-memory-sqlite"],
  [
    "tests/unit/migrations/generate-destructive-approval.core.test.ts",
    "in-memory-sqlite",
  ],
  ["tests/unit/migrations/tenant-intent.core.test.ts", "in-memory-sqlite"],
  [
    "tests/unit/migrations/sqlite-rebuild-refusals.core.test.ts",
    "in-memory-sqlite",
  ],
  [
    "tests/unit/migrations/sqlite-migration-capability.core.test.ts",
    "in-memory-sqlite",
  ],
  ["tests/unit/migrations/sqlite-fts5.core.test.ts", "in-memory-sqlite"],
  [
    "tests/unit/migrations/program-store-isolation.core.test.ts",
    "in-memory-sqlite",
  ],
  [
    "tests/unit/migrations/push-polymorphic-stored-values.core.test.ts",
    "in-memory-sqlite",
  ],
  ["tests/unit/migrations/reset-program.core.test.ts", "in-memory-sqlite"],
  // The Durable Object storage stand-in runs the binding's SQL on an
  // in-memory better-sqlite3 database.
  [
    "tests/unit/migrations/runtime-migration-client.core.test.ts",
    "in-memory-sqlite",
  ],
  [
    "tests/unit/migrations/v1-cloudflare-storage.core.test.ts",
    "in-memory-sqlite",
  ],
  ["tests/unit/migrations/decimal-provider-limits.core.test.ts", "no-database"],
  ["tests/unit/migrations/v1-provider-admission.core.test.ts", "no-database"],
  // Driver construction only: pg, postgres.js and Bun SQL pools connect
  // lazily, and admission reads their configured hosts before any I/O.
  [
    "tests/unit/migrations/postgres-pooler-hosts-drivers.core.test.ts",
    "no-database",
  ],
  // Lazy client/driver construction only (no live DB I/O).
  [
    "tests/unit/migrations/search-review-regressions.core.test.ts",
    "no-database",
  ],
  // The libSQL driver connects lazily; binding and admission run before it.
  ["tests/unit/migrations/sqlite-libsql-binding.core.test.ts", "no-database"],
]);

/** Engines the in-memory SQLite exception does not extend to. */
const NON_SQLITE_PROVIDER_SPECIFIERS = [
  "@drivers/d1",
  "@drivers/libsql",
  "@drivers/mysql2",
  "@drivers/neon-http",
  "@drivers/pg",
  "@drivers/pglite",
  "@drivers/planetscale",
  "@drivers/postgres",
  "@electric-sql/pglite",
  "@libsql/client",
  "@tests/fixtures/drivers/pglite",
  "@tests/fixtures/pglite-lifecycle",
  "mysql2",
  "pg",
];

/** Host resources the in-memory SQLite exception does not extend to. */
const HOST_RESOURCE_SPECIFIERS = [
  "node:child_process",
  "node:dgram",
  "node:dns",
  "node:fs",
  "node:http",
  "node:https",
  "node:net",
  "node:tls",
];

const DATA_DIR_VALUE_PATTERN = /\bdataDir\s*:\s*([^,\n}]+)/g;
const DATABASE_CONSTRUCTION_PATTERN =
  /\bdataDir\b|createInMemorySQLite3Driver|createSQLite3UserPostClient|usePGliteSchemaFamily|\bnew\s+(?:PGlite|Database)\s*\(/;

function coreTests(directory) {
  return readdirSync(directory)
    .filter((file) => file.endsWith(".core.test.ts"))
    .map((file) => `${directory}/${file}`);
}

function typeScriptFiles(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const file = `${directory}/${entry.name}`;
    if (entry.isDirectory()) return typeScriptFiles(file);
    return entry.isFile() && entry.name.endsWith(".ts") ? [file] : [];
  });
}

function localDependency(specifier, importer) {
  let base;
  if (specifier.startsWith("@tests/")) {
    base = resolve(COVERAGE_PROJECT_ROOT, "tests", specifier.slice(7));
  } else if (specifier.startsWith(".")) {
    base = resolve(COVERAGE_PROJECT_ROOT, dirname(importer), specifier);
  } else {
    return undefined;
  }
  for (const candidate of [base, `${base}.ts`, resolve(base, "index.ts")]) {
    if (existsSync(candidate) && statSync(candidate).isFile()) {
      return relative(COVERAGE_PROJECT_ROOT, candidate);
    }
  }
  return undefined;
}

function importsProviderResource(file, visited = new Set()) {
  if (visited.has(file)) return false;
  visited.add(file);
  const source = readFileSync(file, "utf8");
  for (const match of source.matchAll(IMPORT_SPECIFIER_PATTERN)) {
    const specifier = match[1];
    if (PROVIDER_RESOURCE_SPECIFIERS.has(specifier)) return true;
    const dependency = localDependency(specifier, file);
    if (dependency && importsProviderResource(dependency, visited)) return true;
  }
  return false;
}

function resourceImportPattern(specifier) {
  const escaped = specifier.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const quoted = `["']${escaped}(?:/[^"']*)?["']`;
  return new RegExp(
    `(?:\\bfrom\\s+|\\bimport\\s*\\(\\s*|\\bimport\\s+|\\brequire\\s*\\(\\s*)${quoted}`
  );
}

test("every TypeScript source has exactly one coverage owner", () => {
  assert.deepEqual(auditCoverageOwnership(), []);
  assert.deepEqual(
    coverageSubsystems.flatMap(({ sources }) => sources).sort(),
    sourceFiles().filter((source) => !source.endsWith(".d.ts"))
  );
});

test("the extensions lane owns every file of the official permissions and soft-delete entries, present and future", () => {
  const extensions = coverageSubsystems.find(({ id }) => id === "extensions");
  const official = sourceFiles().filter(
    (source) =>
      source.startsWith("src/permissions/") ||
      source.startsWith("src/soft-delete/")
  );
  assert.ok(official.length > 1);
  for (const source of official)
    assert.ok(extensions.sources.includes(source), `${source} is not measured`);
  // A file either entry gains has its one owner, at 100%, from its first line.
  assert.deepEqual(
    auditCoverageOwnership([
      ...sourceFiles(),
      "src/permissions/added.ts",
      "src/soft-delete/added.ts",
    ]),
    []
  );
  // The tests that hold `src/permissions` at 100% are admitted, each once.
  assert.equal(new Set(extensions.tests).size, extensions.tests.length);
  assert.deepEqual(
    extensions.testGroups.flat().sort(),
    [...extensions.tests].sort()
  );
  for (const file of [
    "tests/unit/permissions/compile.core.test.ts",
    "tests/providers/local/sqlite3-permissions-compiled-policy.test.ts",
    "tests/providers/local/sqlite3-permissions-entry.test.ts",
    "tests/providers/local/sqlite3-permissions-extends.test.ts",
  ]) {
    assert.ok(extensions.tests.includes(file), `${file} is not admitted`);
    assert.ok(existsSync(file), `${file} does not exist`);
  }
});

test("every test a lane names exists", () => {
  // Vitest runs the files a filter matches and ignores one that matches
  // nothing: a deleted test would leave its lane measuring less, silently.
  for (const { id, tests = [] } of coverageSubsystems)
    for (const file of tests)
      assert.ok(existsSync(file), `${id} names missing test ${file}`);
});

test("subsystem configs derive includes and thresholds from the manifest", () => {
  for (const subsystem of coverageSubsystems) {
    const options = coverageOptionsForSubsystem(subsystem.id);
    assert.deepEqual(options.include, subsystem.sources);
    assert.deepEqual(
      options.thresholds,
      subsystem.target === 100
        ? { 100: true }
        : {
            statements: subsystem.target,
            branches: subsystem.target,
            functions: subsystem.target,
            lines: subsystem.target,
          }
    );
  }
});

test("waived sources remain owned and included", () => {
  const included = new Set(
    coverageSubsystems.flatMap(({ sources }) => sources)
  );
  for (const waiver of coverageWaivers) {
    assert.ok(waiver.reason.length > 0);
    for (const source of waiver.sources) assert.ok(included.has(source));
  }
});

test("test fixtures use the workspace alias instead of root-absolute imports", () => {
  for (const file of typeScriptFiles("tests")) {
    assert.ok(
      !readFileSync(file, "utf8").includes('from "/fixtures/'),
      `${file} imports a fixture from the filesystem root`
    );
  }
});

test("migration coverage admits every credential-free local contract", () => {
  const directory = "tests/unit/migrations";
  const resourceOwningImports = [
    "@electric-sql/pglite",
    "@drivers/pglite",
    "@tests/fixtures/drivers/pglite",
    "@tests/fixtures/pglite-lifecycle",
  ];
  const expected = readdirSync(directory)
    .filter(
      (file) =>
        (file.endsWith(".core.test.ts") || file.endsWith(".test.ts")) &&
        file !== "v1-cli-input.core.test.ts" &&
        !file.endsWith("-docker.test.ts")
    )
    .map((file) => `${directory}/${file}`)
    .filter((file) => {
      if (file.endsWith(".core.test.ts")) return true;
      const source = readFileSync(file, "utf8");
      return resourceOwningImports.every(
        (specifier) => !resourceImportPattern(specifier).test(source)
      );
    });

  assert.equal(
    new Set(migrationCoverageTests).size,
    migrationCoverageTests.length
  );
  assert.deepEqual([...migrationCoverageTests].sort(), expected.sort());
  assert.deepEqual(
    coverageSubsystems
      .find(({ id }) => id === "migrations")
      ?.testGroups.flat()
      .sort(),
    [...migrationCoverageTests].sort()
  );
});

test("migration core contracts open no database outside the named in-memory SQLite exception", () => {
  const directory = "tests/unit/migrations";
  const reaching = readdirSync(directory)
    .filter((file) => file.endsWith(".core.test.ts"))
    .sort()
    .map((file) => `${directory}/${file}`)
    .filter((file) => importsProviderResource(file));

  assert.deepEqual(
    reaching,
    [...MIGRATION_CORE_PROVIDER_EXCEPTIONS.keys()].sort(),
    "a migration core contract reaches a provider resource without a recorded exception, or a recorded exception no longer reaches one"
  );

  for (const [file, reason] of MIGRATION_CORE_PROVIDER_EXCEPTIONS) {
    const source = readFileSync(file, "utf8");
    if (reason === "no-database") {
      assert.ok(
        !DATABASE_CONSTRUCTION_PATTERN.test(source),
        `${file} is recorded as constructing no database but constructs one`
      );
      continue;
    }
    for (const specifier of [
      ...NON_SQLITE_PROVIDER_SPECIFIERS,
      ...HOST_RESOURCE_SPECIFIERS,
    ]) {
      assert.ok(
        !resourceImportPattern(specifier).test(source),
        `${file} widens the in-memory SQLite exception with ${specifier}`
      );
    }
    for (const [, value] of source.matchAll(DATA_DIR_VALUE_PATTERN)) {
      assert.equal(
        value.trim(),
        '":memory:"',
        `${file} opens a file-backed database`
      );
    }
  }
});

test("client coverage admits the core and audited deterministic contracts", () => {
  const expected = [
    ...coreTests("tests/contracts/public-client"),
    "tests/contracts/public-client/geopoint-provider-limit.test.ts",
    "tests/contracts/public-client/omit-builder-types.test.ts",
    // In-memory SQLite suites, each in a process of its own.
    "tests/providers/local/sqlite3-auto-views.test.ts",
    "tests/providers/local/sqlite3-raw-rows.test.ts",
    "tests/providers/local/sqlite3-through-model-governed.test.ts",
  ];

  assert.equal(
    new Set(CLIENT_COVERAGE_TESTS).size,
    CLIENT_COVERAGE_TESTS.length
  );
  assert.deepEqual([...CLIENT_COVERAGE_TESTS].sort(), expected.sort());
});

test("driver coverage isolates provider resources and admits only audited local providers", () => {
  const core = coreTests("tests/contracts/drivers");
  const providerContracts = [
    "tests/contracts/drivers/sqlite-binary-values.provider.test.ts",
    "tests/contracts/drivers/sqlite-integer-safety.provider.test.ts",
    "tests/contracts/drivers/sqlite-native-datetime.provider.test.ts",
    "tests/contracts/drivers/sqlite-statement-execution.provider.test.ts",
  ];
  const localProviders = [
    // Derived, not listed: these estates were split into pieces, and a
    // hardcoded pair silently dropped every piece from the drivers coverage
    // lane (branches 92.53% -> 92.24%) while the tests still ran elsewhere.
    ...["libsql", "sqlite3"].flatMap((prefix) =>
      readdirSync(resolve(COVERAGE_PROJECT_ROOT, "tests/providers/local"))
        .filter(
          (file) =>
            file.endsWith(".test.ts") &&
            (file === `${prefix}.test.ts` || file.startsWith(`${prefix}-`))
        )
        .sort()
        .map((file) => `tests/providers/local/${file}`)
    ),
  ];
  const expectedCoverage = [...core, ...providerContracts, ...localProviders];

  assert.deepEqual([...DRIVER_CORE_TESTS].sort(), core.sort());
  assert.equal(new Set(DRIVER_CORE_TESTS).size, DRIVER_CORE_TESTS.length);
  assert.deepEqual([...DRIVER_COVERAGE_TESTS].sort(), expectedCoverage.sort());
  assert.equal(
    new Set(DRIVER_COVERAGE_TESTS).size,
    DRIVER_COVERAGE_TESTS.length
  );
  const providerHeavyCore = new Set([
    "tests/contracts/drivers/bind-parameter-capacity.core.test.ts",
    "tests/contracts/drivers/client-acquisition-override.core.test.ts",
    "tests/contracts/drivers/driver-export-surface.core.test.ts",
    "tests/contracts/drivers/namespace-options.core.test.ts",
    "tests/contracts/drivers/pglite-controlled-transport-coverage.core.test.ts",
    "tests/contracts/drivers/postgres-server-facts.core.test.ts",
    "tests/contracts/drivers/postgres-stream.core.test.ts",
    "tests/contracts/drivers/postgres-url-options.core.test.ts",
    "tests/contracts/drivers/provider-result-contracts.core.test.ts",
    "tests/contracts/drivers/sqlite-binary-values.core.test.ts",
    "tests/contracts/drivers/sqlite-positional-effects.core.test.ts",
    "tests/contracts/drivers/sqlite-positional-transport.core.test.ts",
    "tests/contracts/drivers/sqlite-statement-cache.core.test.ts",
    "tests/contracts/drivers/sqlite-temporary-objects.core.test.ts",
    "tests/contracts/drivers/supplied-pool-ownership.core.test.ts",
    "tests/contracts/drivers/transaction-lifecycle.core.test.ts",
    "tests/contracts/drivers/transaction-options-behavior.core.test.ts",
    "tests/contracts/drivers/transaction-portability.core.test.ts",
    "tests/contracts/drivers/upstream-audit-drivers.core.test.ts",
    "tests/contracts/drivers/v1-transport-remediation.core.test.ts",
  ]);
  const expectedCoreGroups = [];
  let providerFreeGroup = [];
  const flushProviderFreeGroup = () => {
    if (providerFreeGroup.length === 0) return;
    expectedCoreGroups.push(providerFreeGroup);
    providerFreeGroup = [];
  };
  for (const file of [...core].sort()) {
    if (providerHeavyCore.has(file)) {
      flushProviderFreeGroup();
      expectedCoreGroups.push([file]);
      continue;
    }
    providerFreeGroup.push(file);
    if (providerFreeGroup.length === 8) flushProviderFreeGroup();
  }
  flushProviderFreeGroup();
  const chunkedLocalProviders = [];
  for (let i = 0; i < localProviders.length; i += 8) {
    chunkedLocalProviders.push(localProviders.slice(i, i + 8));
  }
  const isolatedProviderTests = [...providerContracts.sort()];
  assert.deepEqual(DRIVER_COVERAGE_TEST_GROUPS, [
    ...expectedCoreGroups,
    ...isolatedProviderTests.map((file) => [file]),
    ...chunkedLocalProviders,
  ]);
  assert.deepEqual(DRIVER_COVERAGE_TEST_GROUPS.flat(), DRIVER_COVERAGE_TESTS);
  assert.deepEqual(
    coverageSubsystems.find(({ id }) => id === "drivers")?.testGroups,
    DRIVER_COVERAGE_TEST_GROUPS
  );
  for (const file of DRIVER_CORE_TESTS) {
    if (importsProviderResource(file)) {
      assert.ok(
        providerHeavyCore.has(file),
        `${file} imports a provider resource but is not isolated`
      );
    }
  }
  for (const group of expectedCoreGroups) {
    assert.ok(group.length <= 8);
    if (group.some((file) => providerHeavyCore.has(file))) {
      assert.equal(group.length, 1);
    }
  }
  for (const file of isolatedProviderTests) {
    assert.ok(
      importsProviderResource(file),
      `${file} must own a provider resource to require singleton isolation`
    );
  }
  const pgliteCoverageExclusions = [
    "tests/contracts/drivers/error-mapping.provider.test.ts",
    "tests/contracts/drivers/transaction-options-behavior.provider.test.ts",
    "tests/contracts/drivers/transaction-scope-scheduler.provider.test.ts",
    "tests/providers/local/pglite-postgis-owned.test.ts",
    "tests/providers/local/pglite-postgis.test.ts",
    "tests/providers/local/pglite-stream.test.ts",
    "tests/providers/local/pglite-vector.test.ts",
    "tests/providers/local/pglite.test.ts",
  ];
  // The condemned-pinned-session suite is one file per test now, so it is
  // matched by prefix rather than named: naming a split file is exactly how
  // this list went stale before.
  const pgliteExclusionsOnDisk = [
    ...pgliteCoverageExclusions,
    ...readdirSync(resolve(COVERAGE_PROJECT_ROOT, "tests/contracts/drivers"))
      .filter((file) => file.startsWith("pinned-session-condemned-"))
      .filter((file) => file.endsWith(".provider.test.ts"))
      .sort()
      .map((file) => `tests/contracts/drivers/${file}`),
  ];
  for (const file of pgliteExclusionsOnDisk) {
    assert.ok(!DRIVER_COVERAGE_TESTS.includes(file));
    assert.match(readFileSync(file, "utf8"), PGLITE_RESOURCE_PATTERN);
  }
  for (const file of DRIVER_COVERAGE_TESTS) {
    assert.ok(!file.includes("/docker/"));
    assert.ok(!file.includes("/hosted/"));
    assert.ok(!file.includes("bun-runtime"));
    assert.ok(!file.includes("d1-worker"));
  }
});

test("query coverage admits every core contract exactly once", () => {
  const assignments = [...QUERY_ENGINE_CORE_TESTS, ...WRITE_ENGINE_CORE_TESTS];
  const expected = [
    ...coreTests("tests/contracts/architecture"),
    ...coreTests("tests/contracts/engine/query"),
    ...coreTests("tests/contracts/engine/write"),
  ];

  assert.equal(new Set(assignments).size, assignments.length);
  assert.deepEqual([...assignments].sort(), expected.sort());

  const resourceOwningImports = [
    "@electric-sql/pglite",
    "@tests/fixtures/drivers/pglite",
    "@tests/fixtures/sync-schema",
    "@drivers/pglite",
    "better-sqlite3",
    "@libsql/client",
  ];
  for (const file of assignments) {
    const source = readFileSync(file, "utf8");
    for (const imported of resourceOwningImports) {
      assert.ok(
        !resourceImportPattern(imported).test(source),
        `${file} imports resource-owning ${imported}`
      );
    }
  }
});

test("write coverage admits the core and audited high-signal local contracts", () => {
  const expectedExtended = [
    "tests/contracts/engine/write/neon-committed-segments-capability.test.ts",
  ];
  const expected = [...WRITE_ENGINE_CORE_TESTS, ...expectedExtended];

  assert.equal(
    new Set(WRITE_ENGINE_COVERAGE_TESTS).size,
    WRITE_ENGINE_COVERAGE_TESTS.length
  );
  assert.deepEqual([...WRITE_ENGINE_EXTENDED_COVERAGE_TESTS], expectedExtended);
  assert.deepEqual([...WRITE_ENGINE_COVERAGE_TESTS], expected);
  assert.deepEqual(WRITE_ENGINE_COVERAGE_TEST_GROUPS.flat(), expected);
  assert.ok(
    WRITE_ENGINE_COVERAGE_TEST_GROUPS.every(
      (group) => group.length > 0 && group.length <= 8
    )
  );
  assert.deepEqual(WRITE_ENGINE_COVERAGE_TEST_GROUPS.at(-1), expectedExtended);
  for (const file of expectedExtended) {
    assert.ok(readFileSync(file, "utf8"));
    assert.ok(
      !importsProviderResource(file),
      `${file} transitively imports a provider resource`
    );
  }

  const admitted = new Set(WRITE_ENGINE_COVERAGE_TESTS);
  const omitted = readdirSync("tests/contracts/engine/write")
    .filter((file) => file.endsWith(".test.ts"))
    .map((file) => `tests/contracts/engine/write/${file}`)
    .filter((file) => !admitted.has(file));
  for (const file of omitted) {
    assert.ok(
      file.endsWith("-docker.test.ts") || importsProviderResource(file),
      `${file} is omitted without a Docker or transitive provider-resource dependency`
    );
  }
  // Follow-up F-3 merged the `write-engine` coverage subsystem into
  // `query-engine-core` when F-2/F-6 deleted the directory it owned. Its two
  // vitest projects are parts of that subsystem now, so the registration this
  // test guards is that BOTH still measure the engine — a lane dropped here
  // would silently stop measuring the write half.
  const queryEngine = coverageSubsystems.find(
    ({ id }) => id === "query-engine-core"
  );
  assert.equal(
    coverageSubsystems.some(({ id }) => id === "write-engine"),
    false
  );
  assert.deepEqual(queryEngine?.projects, [
    "layer-query-engine",
    "coverage-write-engine-core",
    "coverage-write-engine",
    "coverage-raptor3",
    "coverage-raptor3-rest",
    "coverage-query-engine-extensions",
    "coverage-query-engine-features",
  ]);
});

test("cache coverage admits every deterministic cache contract exactly once", () => {
  const expected = [
    ...coreTests("tests/unit/cache"),
    "tests/contracts/public-client/official-cache-extension.core.test.ts",
    "tests/contracts/public-client/official-cache-instrumentation.core.test.ts",
    "tests/contracts/public-client/official-cache-swr.core.test.ts",
    "tests/contracts/public-client/protected-cache-observers.core.test.ts",
  ];

  assert.equal(new Set(cacheCoverageTests).size, cacheCoverageTests.length);
  assert.deepEqual([...cacheCoverageTests].sort(), expected.sort());

  const resourceOwningImports = [
    "@electric-sql/pglite",
    "@tests/fixtures/drivers/pglite",
    "@tests/fixtures/sync-schema",
    "@drivers/pglite",
    "better-sqlite3",
    "@libsql/client",
  ];
  for (const file of cacheCoverageTests) {
    const source = readFileSync(file, "utf8");
    for (const imported of resourceOwningImports) {
      assert.ok(
        !resourceImportPattern(imported).test(source),
        `${file} imports resource-owning ${imported}`
      );
    }
  }
});
