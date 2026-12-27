import { readdirSync } from "node:fs";
import { relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CLIENT_COVERAGE_TEST_GROUPS,
  CLIENT_COVERAGE_TESTS,
} from "./client-test-manifest.mjs";
import {
  DRIVER_COVERAGE_TEST_GROUPS,
  DRIVER_COVERAGE_TESTS,
} from "./driver-test-manifest.mjs";
import {
  EXTENSION_COVERAGE_TEST_GROUPS,
  EXTENSION_COVERAGE_TESTS,
} from "./extension-test-manifest.mjs";
import {
  MIGRATION_COVERAGE_TEST_GROUPS,
  MIGRATION_COVERAGE_TESTS,
} from "./migration-test-manifest.mjs";

export const COVERAGE_PROJECT_ROOT = resolve(
  fileURLToPath(new URL("..", import.meta.url))
);
const publicFiles = new Set([
  "src/clock.ts",
  "src/config.ts",
  "src/index.ts",
  "src/standard-schema-spec.d.ts",
  "src/version.ts",
]);
export const migrationCoverageTests = MIGRATION_COVERAGE_TESTS;
export const cacheCoverageTests = Object.freeze([
  ...readdirSync(resolve(COVERAGE_PROJECT_ROOT, "tests/unit/cache"))
    .filter((file) => file.endsWith(".core.test.ts"))
    .sort()
    .map((file) => `tests/unit/cache/${file}`),
  "tests/contracts/public-client/official-cache-extension.core.test.ts",
  "tests/contracts/public-client/official-cache-instrumentation.core.test.ts",
  "tests/contracts/public-client/official-cache-swr.core.test.ts",
  "tests/contracts/public-client/protected-cache-observers.core.test.ts",
]);
export const driverCoverageTests = DRIVER_COVERAGE_TESTS;
export const extensionCoverageTests = EXTENSION_COVERAGE_TESTS;
const definitions = [
  {
    id: "public",
    label: "public",
    target: 100,
    files: publicFiles,
    projects: ["coverage-public"],
  },
  {
    id: "schema",
    label: "schema",
    target: 100,
    root: "src/schema/",
    projects: [
      "layer-scalars",
      "layer-relations",
      "layer-schema-validation",
      "coverage-schema",
    ],
  },
  {
    id: "validation",
    label: "validation",
    target: 100,
    root: "src/validation/",
    projects: [
      "layer-validation",
      "layer-scalars",
      "layer-operation-schemas",
      "layer-relations",
    ],
  },
  {
    id: "sql",
    label: "sql",
    target: 100,
    root: "src/sql/",
    projects: ["layer-adapters"],
  },
  {
    id: "instrumentation",
    label: "instrumentation",
    target: 100,
    root: "src/instrumentation/",
    projects: ["layer-instrumentation", "coverage-provider-diagnostics"],
  },
  {
    id: "extensions",
    label: "extensions",
    target: 100,
    // One arm is left to the SurrealDB lane (Arnaud, 2026-11-15, the waiver
    // `surrealdb-judged-key` below): measured 2026-11-15 on the tree of the
    // extension rewrite, statements 100, branches 99.96, functions 100,
    // lines 100. The branch floor is that number rounded down to 0.05: any
    // second uncovered arm fails the lane.
    metricTargets: { branches: 99.95 },
    // The official soft-delete, permissions, `on` and ordering extensions: definitions
    // over the capabilities this subsystem owns, measured by the same lane.
    // They own their directories, so a file an entry gains is measured at 100%
    // from its first line instead of failing the ownership audit unowned.
    roots: [
      "src/extensions/",
      "src/guards/",
      "src/on/",
      "src/ordering/",
      "src/permissions/",
      "src/soft-delete/",
    ],
    projects: ["coverage-extensions"],
    tests: extensionCoverageTests,
    // The contracts in two bounded processes, each Permissions oracle sweep
    // in its own; the parts merge under the unchanged 100% gate.
    testGroups: EXTENSION_COVERAGE_TEST_GROUPS,
  },
  {
    id: "errors",
    label: "errors",
    target: 100,
    // Branches re-measured under Vitest 4 (Arnaud, 2026-11-09; updated
    // 2026-12-09 after F-31 diagnostics): V8 remapping counts five implicit
    // `if` arms with no source position (`undefined:NaN`), so 100% statements,
    // functions, and lines measure 98.77% branches. Floor rounded down to the
    // half-point; the other three metrics hold 100.
    metricTargets: { branches: 98.5 },
    root: "src/errors/",
    files: new Set(["src/errors.ts"]),
    projects: ["coverage-errors"],
  },
  {
    id: "adapters",
    label: "adapters",
    target: 100,
    root: "src/adapters/",
    projects: ["layer-adapters", "coverage-adapter-storage"],
  },
  {
    id: "studio",
    label: "studio",
    target: 100,
    // @viborm/studio: its own package, measured as every source this
    // repository ships is.
    root: "packages/studio/src/",
    projects: ["coverage-studio"],
  },
  {
    id: "better-auth",
    label: "better-auth",
    target: 100,
    root: "src/better-auth/",
    projects: ["layer-better-auth"],
  },
  {
    id: "program",
    label: "program",
    target: 100,
    root: "src/program/",
    projects: ["layer-program"],
  },
  {
    id: "cli",
    label: "CLI",
    target: 100,
    root: "src/cli/",
    projects: ["coverage-cli"],
    tests: [
      "tests/contracts/public-client/cli/check.test.ts",
      "tests/contracts/public-client/cli/index.test.ts",
      "tests/contracts/public-client/cli/migrate.test.ts",
      "tests/contracts/public-client/cli/pull.test.ts",
      "tests/contracts/public-client/cli/push.test.ts",
      "tests/contracts/public-client/cli/utils.test.ts",
    ],
  },
  {
    id: "query-engine-core",
    label: "query-engine core",
    // ONE engine, ONE subsystem. The `write-engine` subsystem that used to sit
    // beside this one owned `src/query-engine/write-engine/`, which follow-ups
    // F-2 and F-6 emptied and deleted; its `exceptRoot` here went with it, and
    // its three coverage projects are now parts of this one so that nothing it
    // measured stops being measured.
    //
    // FLOORS RE-MEASURED (follow-up F-3, receipts under
    // `docs/architecture/raptor3-evidence/g4/release/followups/receipts/`).
    // The previous numbers were measured over estates that no longer exist:
    // the 97.9 branch exception named `result-count-parser.ts` and
    // `result-row-parser.ts`, deleted by D-15, and the write floors named 18
    // `write-engine/` files, of which zero remain. Since C-01 the whole
    // `raptor3/` route is in this scope, and its own deterministic test tree
    // (`coverage-raptor3` and `coverage-raptor3-rest`, two halves of one list
    // Measured 2026-12-09 under Vitest 4 across the seven deterministic parts
    // (adding `coverage-query-engine-features` for findUnique batching, views,
    // raw rows, TypeScript result-shape rendering, aggregate plans, and SQLite
    // FTS5/hybrid search): statements 91.48, branches 86.25, functions 93.51,
    // lines 92.72. Statements (+4pp), functions (+3pp), and lines (+5.5pp)
    // ratchet upward while branches reflects Vitest 4's AST-accurate branch
    // counting over PG/MySQL-specific dialect arms in `sql-queries.ts` (those
    // arms run in the provider and PGlite lanes). Floors rounded down to the
    // half-point.
    target: 98,
    metricTargets: {
      statements: 91,
      branches: 86,
      functions: 93,
      lines: 92.5,
    },
    root: "src/query-engine/",
    projects: [
      "layer-query-engine",
      "coverage-write-engine-core",
      "coverage-write-engine",
      "coverage-raptor3",
      "coverage-raptor3-rest",
      "coverage-query-engine-extensions",
      "coverage-query-engine-features",
    ],
  },
  {
    id: "drivers",
    label: "drivers",
    // Measured ceiling (re-measured 2026-12-09): every provider-agnostic path
    // plus local SQLite3/LibSQL runs here; live Docker drivers (including
    // `src/drivers/surrealdb/`'s 5,600-line read/write backend), Cloudflare
    // Workers bindings, Bun drivers, hosted providers (Neon, PlanetScale,
    // Snowflake), and PGlite (exceeds 1536 MiB V8 ceiling) remain in the
    // denominator and run in their dedicated provider lanes. ClickHouse and BigQuery run
    // against scripted REST responses in the driver lane with no waiver.
    target: 98,
    metricTargets: {
      statements: 62.5,
      branches: 53,
      functions: 63.5,
      lines: 63.5,
    },
    roots: ["src/drivers/", "src/postgres/"],
    projects: ["coverage-drivers"],
    tests: driverCoverageTests,
    testGroups: DRIVER_COVERAGE_TEST_GROUPS,
  },
  {
    id: "client",
    label: "client",
    // Capped by unreachable defensive code rather than by missing tests: the
    // residual is dominated by `default:` arms over closed unions and by seven
    // functions with no public caller (client.ts's `get clientId()` among them,
    // since the VibORM class is not exported from src/index.ts). Each was
    // verified against its upstream invariant.
    target: 98,
    metricTargets: {
      statements: 96,
      branches: 94,
      functions: 96,
      lines: 96,
    },
    root: "src/client/",
    projects: ["coverage-client"],
    tests: CLIENT_COVERAGE_TESTS,
    testGroups: CLIENT_COVERAGE_TEST_GROUPS,
  },
  {
    id: "cache",
    label: "cache",
    target: 98,
    // Branches re-measured under Vitest 4 (Arnaud, 2026-11-09): 97.61 with the
    // same tests (Vitest 3 counted fewer arms); floor rounded down to the
    // half-point. Statements 98.52, functions 100, lines 99.31 hold 98.
    metricTargets: { branches: 97.5 },
    root: "src/cache/",
    projects: ["coverage-cache"],
    tests: cacheCoverageTests,
  },
  {
    id: "migrations",
    label: "migrations",
    // Re-measured 2026-12-09 under Vitest 4 across all 140 source files
    // (including `drivers/surrealql/`, `drivers/snowflake/`, `introspect/`,
    // and `apply-v1.ts` Neki split/resume paths): statements 90.90, branches
    // 84.31, functions 91.60, lines 91.96. Live SurrealDB migration/view paths
    // run in Docker (`surrealdb-*.test.ts`), PostgreSQL Neki commit boundaries
    // and live PG/MySQL introspection run in PGlite/Docker/hosted lanes (a
    // coverage process is capped at 1536 MiB and a live PGlite database needs
    // more). Floors rounded down to the half-point.
    target: 98,
    metricTargets: {
      statements: 90.5,
      branches: 84,
      functions: 91.5,
      lines: 91.5,
    },
    root: "src/migrations/",
    projects: ["coverage-migrations"],
    tests: migrationCoverageTests,
    testGroups: MIGRATION_COVERAGE_TEST_GROUPS,
  },
];

export const coverageWaivers = Object.freeze([
  {
    id: "bun-runtime",
    sources: [
      "src/drivers/bun-sql/index.ts",
      "src/drivers/bun-sqlite/index.ts",
    ],
    reason: "These provider branches execute only under the Bun runtime.",
  },
  {
    id: "cloudflare-runtime",
    sources: ["src/drivers/d1/index.ts", "src/drivers/durable-object/index.ts"],
    reason:
      "The D1 binding and Durable Object storage execute only inside the Cloudflare Workers runtime.",
  },
  {
    id: "hosted-provider",
    sources: [
      "src/drivers/neon-http/index.ts",
      "src/drivers/planetscale/index.ts",
      "src/drivers/planetscale/response-contract.ts",
      "src/drivers/snowflake/auth.ts",
      "src/drivers/snowflake/index.ts",
      "src/drivers/snowflake/queries.ts",
      "src/drivers/snowflake/transport.ts",
      "src/drivers/snowflake/values.ts",
    ],
    reason: "Hosted provider transport branches require service credentials.",
  },
  {
    id: "surrealdb-judged-key",
    sources: ["src/extensions/judge.ts"],
    reason:
      "The arm that keys a judged update whose driver does not say which fields it assigns is reached only by SurrealDB (an update that changes a record's id under a judged rule); the SurrealDB provider lane of the CI runs it.",
  },
  {
    id: "docker-provider",
    sources: [
      "src/drivers/mysql2/index.ts",
      "src/drivers/pg/index.ts",
      "src/drivers/postgres/index.ts",
      "src/drivers/surrealdb/facts.ts",
      "src/drivers/surrealdb/index.ts",
      "src/drivers/surrealdb/quantized.ts",
      "src/drivers/surrealdb/queries.ts",
      "src/drivers/surrealdb/read-backend.ts",
      "src/drivers/surrealdb/transaction.ts",
      "src/drivers/surrealdb/writer.ts",
    ],
    reason: "Live provider branches require the corresponding Docker service.",
  },
]);

function normalizedPath(path) {
  return path.split(sep).join("/");
}

function readTypeScriptFiles(directory) {
  const files = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) files.push(...readTypeScriptFiles(path));
    else if (entry.isFile() && entry.name.endsWith(".ts")) {
      files.push(normalizedPath(relative(COVERAGE_PROJECT_ROOT, path)));
    }
  }
  return files;
}

/** Every source the repository ships: `viborm`'s, and @viborm/studio's. */
export function sourceFiles() {
  return ["src", "packages/studio/src"]
    .flatMap((root) =>
      readTypeScriptFiles(resolve(COVERAGE_PROJECT_ROOT, root))
    )
    .sort();
}

function owns(definition, source) {
  if (definition.files?.has(source)) return true;
  const roots = definition.roots ?? [definition.root];
  return roots.some(
    (root) =>
      root &&
      source.startsWith(root) &&
      !(definition.exceptRoot && source.startsWith(definition.exceptRoot))
  );
}

export function auditCoverageOwnership(files = sourceFiles()) {
  const errors = [];
  for (const source of files) {
    const owners = definitions.filter((definition) => owns(definition, source));
    if (owners.length !== 1) {
      errors.push(
        `${source} has ${owners.length} coverage owners${owners.length ? ` (${owners.map(({ id }) => id).join(", ")})` : ""}.`
      );
    }
  }
  for (const waiver of coverageWaivers) {
    if (!waiver.reason.trim())
      errors.push(`Coverage waiver ${waiver.id} has no reason.`);
    for (const source of waiver.sources) {
      if (!files.includes(source))
        errors.push(
          `Coverage waiver ${waiver.id} names missing source ${source}.`
        );
    }
  }
  return errors;
}

const ownershipErrors = auditCoverageOwnership();
if (ownershipErrors.length) {
  throw new Error(
    `Invalid coverage ownership manifest:\n${ownershipErrors.join("\n")}`
  );
}

/**
 * Per-metric floors are APPROVED EXCEPTIONS, not a redefinition of the target.
 *
 * Arnaud approved each one on 2026-09-01 against the measured evidence recorded
 * beside it below, after an independent branch review raised that a nominal
 * `target: 98` sitting next to a floor of 80.5 was misleading. Two things make
 * them honest rather than a waiver:
 *
 *   - mergeSubsystemCoverageRuns and mergeCoverageShards both PRINT the resolved
 *     floor next to every measured value, so the enforced number is always
 *     visible rather than inferred from `target`.
 *   - every floor is a ratchet. A real regression in any metric still fails.
 *
 * None of them hides untested behaviour: the suites excluded from the
 * query-engine and drivers lanes are live-provider suites that all execute, and
 * pass, in `pnpm test:all`. Raising a floor is the goal; lowering one needs the
 * same evidence and the same approval.
 *
 * Follow-up F-3 (Arnaud, 2026-09-18) re-measured the query-engine floors on the
 * tree that deleted `write-engine/` and set them to the measured values rounded
 * down to the half-point. That LOWERED four numbers, under the rule above: the
 * evidence is the receipt named beside the subsystem, and the approval is the
 * ruling. What it lowered was never measured behaviour — the previous numbers
 * were measured over estates D-15 deleted — so the ratchet now starts from
 * what the lane covers instead of from what an older estate covered.
 */
export const coverageSubsystems = Object.freeze(
  definitions.map((definition) =>
    Object.freeze({
      id: definition.id,
      label: definition.label,
      projects: Object.freeze([...definition.projects]),
      tests: definition.tests
        ? Object.freeze([...definition.tests])
        : undefined,
      testGroups: definition.testGroups
        ? Object.freeze(
            definition.testGroups.map((group) => Object.freeze([...group]))
          )
        : undefined,
      chunkSize: definition.chunkSize,
      heapLimitMb: definition.heapLimitMb,
      sources: Object.freeze(
        sourceFiles().filter(
          (source) => owns(definition, source) && !source.endsWith(".d.ts")
        )
      ),
      target: definition.target,
      metricTargets: Object.freeze({
        statements: definition.metricTargets?.statements ?? definition.target,
        branches: definition.metricTargets?.branches ?? definition.target,
        functions: definition.metricTargets?.functions ?? definition.target,
        lines: definition.metricTargets?.lines ?? definition.target,
      }),
    })
  )
);

export function coverageSubsystem(id) {
  const subsystem = coverageSubsystems.find((candidate) => candidate.id === id);
  if (!subsystem) throw new Error(`Unknown coverage subsystem: ${id}`);
  return subsystem;
}

export function waiversForSubsystem(id) {
  const sources = new Set(coverageSubsystem(id).sources);
  return coverageWaivers.filter((waiver) =>
    waiver.sources.some((source) => sources.has(source))
  );
}

function coverageReporters(mode) {
  return mode === "shard" || mode === "part"
    ? ["json"]
    : ["text", "json", "json-summary", "lcov", "html"];
}

export function coverageOptionsForSubsystem(
  id,
  { mode = "focused", reportsDirectory } = {}
) {
  const subsystem = coverageSubsystem(id);
  const thresholds =
    subsystem.target === 100
      ? { 100: true }
      : {
          statements: subsystem.target,
          branches: subsystem.target,
          functions: subsystem.target,
          lines: subsystem.target,
        };
  return {
    provider: "v8",
    include: [...subsystem.sources],
    processingConcurrency: 1,
    reporter: coverageReporters(mode),
    reportsDirectory: reportsDirectory ?? `coverage/${id}`,
    thresholds: mode === "focused" ? thresholds : undefined,
  };
}

export function coverageOptionsForAll() {
  return {
    provider: "v8",
    include: coverageSubsystems.flatMap(({ sources }) => sources),
    processingConcurrency: 1,
    reporter: ["text", "json", "json-summary", "lcov", "html"],
  };
}
