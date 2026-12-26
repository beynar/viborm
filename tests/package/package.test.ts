import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { REPOSITORY_ROOT } from "@tests/fixtures/repo-paths";
import { afterAll, beforeAll, describe, it } from "vitest";
import {
  assertBuiltPublicDistMatchesArchive,
  packedArchive,
} from "./packed-consumer.mjs";
import { PACKAGE_STAGE_PREFIX } from "./stage-progress.mjs";

const execute = promisify(execFile);

const scripts = [
  [
    "offers schema-aware Permissions editor completions",
    "./permissions-autocomplete-smoke.mjs",
  ],
  [
    "shares only genuine built operation identity with benchmark harnesses",
    "./benchmark-operation-smoke.mjs",
  ],
  [
    "imports every runtime export and resolves every type entry",
    "./exports-smoke.mjs",
  ],
  [
    "carries its published types on its own runtime dependencies",
    "./dependency-types-smoke.mjs",
  ],
  ["publishes exactly one Decimal constructor", "./decimal-identity-smoke.mjs"],
  [
    "matches the reviewed packed public surface golden",
    "./public-surface-golden-smoke.mjs",
  ],
  [
    "reads BigQuery in Node and workerd without compatibility flags",
    "./bigquery-consumer-smoke.mjs",
  ],
  [
    "reads ClickHouse in Node and workerd without compatibility flags",
    "./clickhouse-consumer-smoke.mjs",
  ],
  [
    "reads Snowflake in Node and workerd without compatibility flags",
    "./snowflake-consumer-smoke.mjs",
  ],
  ["preserves packaged error names", "./error-names-smoke.mjs"],
  ["works without the optional OpenTelemetry peer", "./otel-absent-smoke.mjs"],
  [
    "runs a program's plan, its keys unshortened, from the built runner",
    "./program-run-smoke.mjs",
  ],
  [
    "compiles a program the built runner reads, as its client answers it",
    "./program-define-smoke.mjs",
  ],
  [
    "loads viborm/migrations in workerd without compatibility flags",
    "./workerd-migrations-smoke.mjs",
  ],
  [
    "bundles only the dialect a migrations dialect entry registers",
    "./migration-dialect-entries-smoke.mjs",
  ],
  [
    "preserves Better Auth renamed fieldName columns in the built bundle",
    "./better-auth-consumer-smoke.mjs",
  ],
  [
    "lets a third party build soft delete from public exports alone",
    "./soft-delete-consumer-smoke.mjs",
  ],
  [
    "lets a third party build the guide's extension recipes from public exports alone",
    "./extension-recipes-consumer-smoke.mjs",
  ],
  [
    "runs the Permissions acceptance policy and the blog from the packed package alone",
    "./permissions-consumer-smoke.mjs",
  ],
  [
    "runs the probe corpus against the packed package",
    "./probe-corpus-smoke.mjs",
  ],
  ["enforces the release artifact contract", "./release-contract-smoke.mjs"],
  ["requires exact-main CI before release", "./release-ci-smoke.mjs"],
  [
    "keeps root/schema declarations independent of optional provider peers",
    "./optional-peer-declarations-smoke.mjs",
  ],
  [
    "resolves its peer ranges as npm does (workers-types 5 installs)",
    "./peer-resolution-smoke.mjs",
  ],
  [
    "supports genuine CommonJS runtime and typed consumers",
    "./commonjs-consumer-smoke.mjs",
  ],
  [
    "types and executes the documented provider setup contracts",
    "./driver-setup-consumer-smoke.mjs",
  ],
  [
    "type-checks a Neon WebSocket Pool on viborm/pg with the newest @types/pg",
    "./neon-pool-types-smoke.mjs",
  ],
  [
    "loads installed CLI TypeScript configuration and environment files",
    "./cli-config-consumer-smoke.mjs",
  ],
  [
    "runs the quick start from npm init -y as written",
    "./quick-start-consumer-smoke.mjs",
  ],
  [
    "preserves dependency security regressions",
    "./security-dependencies-smoke.mjs",
  ],
  [
    "resumes and verifies GitHub release publication",
    "./github-release-smoke.mjs",
  ],
  [
    "preserves the published consumer type floor",
    "../../scripts/consumer-type-floor.mjs",
  ],
  ...(["50", "100"] as const).flatMap((models) =>
    (["base", "deep", "filter", "create", "extended"] as const).map(
      (entry) =>
        [
          `type-checks the ${models}-model ${entry} entry within its TypeScript 5.9 budget`,
          "./type-floor-scale-smoke.mjs",
          {
            VIBORM_TYPE_SCALE_MODELS: models,
            VIBORM_TYPE_BUDGET_ENTRY: entry,
          },
        ] as const
    )
  ),
  ...(["tsc5", "tsc6", "tsc7"] as const).map(
    (checker) =>
      [
        `type-checks held nested where types at 50 models with ${checker} within budget`,
        "./type-recursive-where-smoke.mjs",
        { VIBORM_RECURSIVE_WHERE_CHECKERS: checker },
      ] as const
  ),
  ...(["tsc5", "tsc6", "tsc7"] as const).map(
    (checker) =>
      [
        `type-checks the permissions acceptance policy with ${checker} within budget`,
        "./type-permissions-smoke.mjs",
        { VIBORM_PERMISSIONS_CHECKERS: checker },
      ] as const
  ),
  [
    "type-checks soft delete and the permissions guide's composition at 60 models with tsc5, tsc6 and tsc7 within budget",
    "./type-composition-smoke.mjs",
    { VIBORM_COMPOSITION_CHECKERS: "tsc5,tsc6,tsc7" },
  ] as const,
  [
    "retains public declarations for clients each official extension extends",
    "./extended-client-declarations-smoke.mjs",
  ],
  [
    "retains TS5.9 public query inference for extends10",
    "./declaration-consumer-smoke.mjs",
    {
      VIBORM_DECLARATION_COMPILER: "TS5.9",
      VIBORM_DECLARATION_CASE: "extends10",
    },
  ],
  ...(["TS5.9", "native"] as const).flatMap((compiler) =>
    (
      [
        "core-family",
        "target-family",
        "modifier-family",
        "chain-family",
        "lossy-models",
        "query-family",
      ] as const
    ).map(
      (fixture) =>
        [
          `retains ${compiler} public declarations for ${fixture}`,
          "./declaration-consumer-smoke.mjs",
          {
            VIBORM_DECLARATION_COMPILER: compiler,
            VIBORM_DECLARATION_CASE: fixture,
          },
        ] as const
    )
  ),
] as const;

/**
 * The suite runs as two parts, each its own bounded run with its own wall
 * (`pnpm test:package`): the type-checking smokes (`type-checks …`,
 * `retains …`), which are most of the time on a slow runner, and the rest.
 * `VIBORM_PACKAGE_PART` picks one; unset, both run, as locally.
 */
const isTypePart = (name: string) =>
  name.startsWith("type-checks") || name.startsWith("retains");
const part = process.env.VIBORM_PACKAGE_PART;
if (part !== undefined && part !== "types" && part !== "runtime")
  throw new Error(
    `VIBORM_PACKAGE_PART must be "types" or "runtime", not ${part}`
  );
const selected = scripts.filter(
  ([name]) => part === undefined || isTypePart(name) === (part === "types")
);

describe("built package", () => {
  let archive: string;
  let archiveRoot: string | undefined;
  beforeAll(() => {
    // Every isolated consumer reads the same artifact; packing per compiler
    // repeats identical work and consumes the aggregate qualification budget.
    archiveRoot = mkdtempSync(join(tmpdir(), "viborm-package-suite-"));
    archive = packedArchive(archiveRoot);
    assertBuiltPublicDistMatchesArchive(archive, REPOSITORY_ROOT);
  });
  afterAll(() => {
    if (archiveRoot) rmSync(archiveRoot, { recursive: true, force: true });
  });
  for (const [name, relativeScript, scriptEnv] of selected) {
    it(name, async () => {
      const script = fileURLToPath(new URL(relativeScript, import.meta.url));
      // Keep descendants in the launcher's monitored group. Package bail:1
      // ends qualification on any timeout; the existing bounded launcher then
      // tears down that complete group before another run can start.
      console.info(`[viborm-package-case] begin ${name}`);
      const pending = execute(process.execPath, [script], {
        cwd: REPOSITORY_ROOT,
        env: {
          ...process.env,
          NODE_OPTIONS: "--max-old-space-size=768",
          VIBORM_PACKAGE_TARBALL: archive,
          ...scriptEnv,
        },
        timeout: 30_000,
        killSignal: "SIGKILL",
      });
      let stageOutput = "";
      pending.child.stderr?.on("data", (chunk: Buffer) => {
        stageOutput += chunk.toString();
        const lines = stageOutput.split("\n");
        stageOutput = lines.pop() ?? "";
        for (const line of lines) {
          if (line.startsWith(PACKAGE_STAGE_PREFIX)) console.info(line);
        }
      });
      await pending;
      console.info(`[viborm-package-case] passed ${name}`);
    });
  }
});
