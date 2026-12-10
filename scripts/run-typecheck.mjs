/**
 * Complete TypeScript checking across the entire estate, partitioned into
 * balanced native TypeScript 7 (`typescript-native`, typescript@7.0.2) shards
 * whose union is mathematically asserted to equal every file `tsconfig.json`
 * selects.
 *
 * Why dynamic exact partitioning instead of a single monolithic process:
 * - As the test estate grew past 2,600 files (~50M+ instantiations), a single
 *   native `tsgo` process reached 8,127 MiB RSS against the 8,192 MiB ceiling
 *   (only ~64 MiB of headroom).
 * - Splitting `tsconfig.json`'s exact `fileNames` (parsed dynamically via the
 *   already-installed JS `typescript@5.9.3` compiler API) into 3 contiguous
 *   shards drops peak RSS to ~4,500 MiB (>3.5 GiB of headroom) at essentially
 *   identical wall time (~70 s), while making it impossible for any file to be
 *   forgotten: every non-test file belongs to Shard 1 and every test file
 *   belongs to exactly one shard, asserted before any compiler runs.
 */
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import {
  formatBoundedResourceLine,
  startBoundedProcess,
  WHOLE_ESTATE_TYPECHECK_RSS_CEILING,
} from "./bounded-process.mjs";
import { acquireTestRunLock } from "./test-run-lock.mjs";

const REPOSITORY_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const nativeTscEntry = fileURLToPath(
  new URL("../node_modules/typescript-native/bin/tsc", import.meta.url)
);
const rootProject = fileURLToPath(new URL("../tsconfig.json", import.meta.url));
const WALL_LIMIT_MS = 5 * 60 * 1000;
const TYPECHECK_SHARD_COUNT = 3;
const label = "TypeScript (whole estate, native)";

/**
 * The declaration an exported extended client emits: the whole-estate program
 * runs with `--noEmit`, and an expanded client is no diagnostic at all (one
 * ordered model emitted 1.2 MB without one). Each export of the fixture must
 * stay a `VibORMClient<…>` reference and fit its budget, in bytes; measured
 * at a quarter to a half of these. Emission writes every program file, so it
 * goes to a scratch directory.
 */
const emitProject = fileURLToPath(
  new URL(
    "../tests/types/client/declaration-emit/tsconfig.json",
    import.meta.url
  )
);
const emitDeclaration =
  "tests/types/client/declaration-emit/extended-clients.d.ts";
const COMPOSED_BUDGET = 96 * 1024;
const emitBudgets = {
  base: 8 * 1024,
  ordered: 24 * 1024,
  softDeleted: 24 * 1024,
  governed: 32 * 1024,
  governedAs: 32 * 1024,
  hooked: 8 * 1024,
  composed: COMPOSED_BUDGET,
  composedAs: COMPOSED_BUDGET,
};
const EXPORTED_CONST = /^export declare const (\w+): /m;
const EACH_EXPORT = /^(?=export declare const )/m;
const CLIENT_REFERENCE = 'import("@src/index").VibORMClient<';

function isTestFile(repositoryRoot, absoluteFile) {
  const rel = relative(repositoryRoot, absoluteFile).split("\\").join("/");
  return rel.startsWith("tests/") || rel.startsWith("packages/studio/test/");
}

/**
 * Partition `tsconfig.json`'s complete `fileNames` into `shardCount` contiguous
 * shards whose union equals `allFiles` exactly. Shard 1 holds all non-test
 * files plus a smaller contiguous slice of tests so peak RSS stays balanced
 * across all shards; contiguous slicing keeps tests in the same directory
 * together so `tsgo` reuses shared schema/fixture instantiations per shard.
 */
export function partitionTypecheckFiles(
  allFiles,
  repositoryRoot = REPOSITORY_ROOT,
  shardCount = TYPECHECK_SHARD_COUNT
) {
  const sorted = [...new Set(allFiles)].sort();
  const nonTestFiles = [];
  const testFiles = [];
  for (const file of sorted) {
    if (isTestFile(repositoryRoot, file)) testFiles.push(file);
    else nonTestFiles.push(file);
  }
  if (shardCount <= 1 || testFiles.length < shardCount) {
    return [sorted];
  }
  // Split testFiles into equal contiguous slices (keeping directory locality so
  // tsgo reuses shared schema/fixture instantiations) and attach all non-test
  // files to shard 1 so every production/script file is checked together.
  const sliceSize = Math.ceil(testFiles.length / shardCount);
  const shards = [];
  for (let i = 0; i < shardCount; i += 1) {
    const slice = testFiles.slice(i * sliceSize, (i + 1) * sliceSize);
    const shard = i === 0 ? [...nonTestFiles, ...slice] : slice;
    if (shard.length > 0) shards.push(shard);
  }

  // Invariant: exact disjoint partition covering 100% of tsconfig's fileNames.
  const seen = new Set();
  for (const shard of shards) {
    for (const file of shard) {
      if (seen.has(file)) {
        throw new Error(`Typecheck partition duplicated ${file}`);
      }
      seen.add(file);
    }
  }
  if (seen.size !== sorted.length) {
    throw new Error(
      `Typecheck partition covered ${seen.size} of ${sorted.length} files`
    );
  }
  for (const file of sorted) {
    if (!seen.has(file)) {
      throw new Error(`Typecheck partition omitted ${file}`);
    }
  }
  return shards;
}

export function readRootProjectFiles(
  configPath = rootProject,
  repositoryRoot = REPOSITORY_ROOT
) {
  const read = ts.readConfigFile(configPath, ts.sys.readFile);
  if (read.error) {
    throw new Error(
      ts.flattenDiagnosticMessageText(read.error.messageText, "\n")
    );
  }
  const parsed = ts.parseJsonConfigFileContent(
    read.config,
    ts.sys,
    repositoryRoot
  );
  if (parsed.errors.length > 0) {
    throw new Error(
      parsed.errors
        .map((error) =>
          ts.flattenDiagnosticMessageText(error.messageText, "\n")
        )
        .join("\n")
    );
  }
  return parsed.fileNames;
}

function declarationFailures(declaration) {
  const exports = declaration.split(EACH_EXPORT).slice(1);
  const failures = [];
  const seen = new Set();
  for (const text of exports) {
    const [head, name] = text.match(EXPORTED_CONST) ?? [];
    const budget = emitBudgets[name];
    if (budget === undefined) {
      failures.push(`${name ?? text.slice(0, 40)} has no budget`);
      continue;
    }
    seen.add(name);
    if (!text.startsWith(`${head}${CLIENT_REFERENCE}`))
      failures.push(`${name} is not written as a VibORMClient reference`);
    if (text.length > budget)
      failures.push(`${name}: ${text.length} bytes, budget ${budget}`);
  }
  for (const name of Object.keys(emitBudgets))
    if (!seen.has(name)) failures.push(`${name} was not emitted`);
  return failures;
}

async function main() {
  const releaseTestRunLock = acquireTestRunLock(label);
  let run;
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.once(signal, () => run?.terminate("SIGTERM", "interrupted"));
  }

  async function stage(stageLabel, options) {
    run = startBoundedProcess({
      command: process.execPath,
      label: stageLabel,
      ...options,
    });
    const outcome = await run.completion;
    process.stderr.write(`${formatBoundedResourceLine(stageLabel, outcome)}\n`);
    if (outcome.error) process.stderr.write(`${outcome.error.message}\n`);
    if (outcome.stopReason) {
      process.stderr.write(`${stageLabel}: stopped (${outcome.stopReason}).\n`);
    }
    return outcome.error || outcome.stopReason ? 1 : (outcome.code ?? 1);
  }

  let code = 0;
  // Ephemeral shard tsconfigs live under `node_modules/.cache/` (gitignored)
  // so `extends: "../../../tsconfig.json"` resolves `paths` and `types`
  // identically to the root project without touching the working tree.
  const shardConfigDir = join(
    REPOSITORY_ROOT,
    "node_modules",
    ".cache",
    `viborm-typecheck-${process.pid}`
  );
  try {
    const shards = partitionTypecheckFiles(readRootProjectFiles());
    rmSync(shardConfigDir, { recursive: true, force: true });
    mkdirSync(shardConfigDir, { recursive: true });
    for (let index = 0; index < shards.length; index += 1) {
      const shardFiles = shards[index];
      const shardConfigPath = join(
        shardConfigDir,
        `tsconfig.shard-${index + 1}.json`
      );
      writeFileSync(
        shardConfigPath,
        JSON.stringify({
          extends: "../../../tsconfig.json",
          include: [],
          files: shardFiles,
        })
      );
      code = await stage(`${label} [${index + 1}/${shards.length}]`, {
        arguments: [
          nativeTscEntry,
          "--project",
          shardConfigPath,
          "--noEmit",
          "--singleThreaded",
        ],
        // Each shard covers ~1/3 of the test estate, peaking ~4.5 GiB RSS
        // (well inside the unchanged 8192 MiB / 300 s detectors).
        env: {
          ...process.env,
          GOMEMLIMIT: process.env.GOMEMLIMIT ?? "4GiB",
        },
        rssCeiling: WHOLE_ESTATE_TYPECHECK_RSS_CEILING,
        wallLimitMs: WALL_LIMIT_MS,
      });
      if (code !== 0) break;
    }
    if (code === 0) {
      const outDir = mkdtempSync(join(tmpdir(), "viborm-declaration-emit-"));
      try {
        code = await stage(
          "TypeScript (extended-client declarations, native)",
          {
            arguments: [
              nativeTscEntry,
              "--project",
              emitProject,
              "--outDir",
              outDir,
              "--singleThreaded",
            ],
            env: { ...process.env, GOMEMLIMIT: "1200MiB" },
            wallLimitMs: 60_000,
          }
        );
        if (code === 0) {
          const failures = declarationFailures(
            readFileSync(join(outDir, emitDeclaration), "utf8")
          );
          for (const failure of failures)
            process.stderr.write(`Extended-client declarations: ${failure}\n`);
          if (failures.length > 0) code = 1;
        }
      } finally {
        rmSync(outDir, { recursive: true, force: true });
      }
    }
  } finally {
    rmSync(shardConfigDir, { recursive: true, force: true });
    releaseTestRunLock();
  }
  process.exit(code);
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  await main();
}
