import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { TEST_LAYERS, type TestLayer } from "@tests/contracts/contract";
import { DRIVER_CONTRACT_IDS } from "@tests/contracts/drivers/contract-ids";
import { REPOSITORY_ROOT } from "@tests/fixtures/repo-paths";
import { classifyTestFile } from "@tests/inventory";
import { CONTRACT_ASSIGNMENTS, PROVIDERS } from "@tests/providers/matrix";
import ts from "typescript";
import { describe, expect, it } from "vitest";

async function collectFiles(directory: string): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const entryPath = join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await collectFiles(entryPath)));
    } else {
      files.push(entryPath);
    }
  }
  return files;
}

/** Vitest's registrars: a registration inside one of their bodies runs. */
const REGISTRARS = new Set(["describe", "suite", "it", "test"]);
/** A member that keeps a registrar's body from running, whatever follows. */
const SKIPPING_MEMBERS = new Set(["skip", "todo"]);

/** `describe.concurrent.skip` as `["describe", "concurrent", "skip"]`. */
function memberChain(expression: ts.Expression): string[] | undefined {
  if (ts.isIdentifier(expression)) {
    return [expression.text];
  }
  if (ts.isPropertyAccessExpression(expression)) {
    const chain = memberChain(expression.expression);
    return chain && [...chain, expression.name.text];
  }
  return undefined;
}

/**
 * Whether a call's body never runs, whatever the environment: a registrar
 * chain through `skip` or `todo` (`describe.skip(...)`, `it.todo(...)`,
 * `describe.skip.each(table)(...)`), or a `skipIf(true)` / `runIf(false)`
 * gate with a literal condition. A gate on a runtime value
 * (`describe.skipIf(!url)`) and the availability alias
 * `describeIf = url ? describe : describe.skip` are not calls of this shape.
 */
function neverRuns(call: ts.CallExpression): boolean {
  const direct = memberChain(call.expression);
  if (direct) {
    return (
      REGISTRARS.has(direct[0] ?? "") &&
      direct.slice(1).some((member) => SKIPPING_MEMBERS.has(member))
    );
  }
  if (!ts.isCallExpression(call.expression)) {
    return false;
  }
  const gate = call.expression;
  const chain = memberChain(gate.expression);
  if (!(chain && REGISTRARS.has(chain[0] ?? ""))) {
    return false;
  }
  if (chain.slice(1).some((member) => SKIPPING_MEMBERS.has(member))) {
    return true;
  }
  const condition = gate.arguments[0]?.kind;
  const member = chain.at(-1);
  return (
    (member === "skipIf" && condition === ts.SyntaxKind.TrueKeyword) ||
    (member === "runIf" && condition === ts.SyntaxKind.FalseKeyword)
  );
}

/**
 * A provider file's source without the calls whose body never runs
 * (`neverRuns`): a registration inside one is not a run.
 */
function runnableSource(fileName: string, text: string): string {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest);
  const skipped: Array<readonly [number, number]> = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && neverRuns(node)) {
      skipped.push([node.getStart(source), node.getEnd()]);
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  let runnable = "";
  let cursor = 0;
  for (const [start, end] of skipped) {
    runnable += text.slice(cursor, start);
    cursor = end;
  }
  return runnable + text.slice(cursor);
}

const runtimeOwners: ReadonlyArray<{
  prefix: string;
  layer: TestLayer;
}> = [
  { prefix: "tests/unit/validation/", layer: "validation" },
  { prefix: "tests/unit/scalars/", layer: "scalars" },
  {
    prefix: "tests/unit/operation-schemas/",
    layer: "operation-schemas",
  },
  { prefix: "tests/unit/relations/", layer: "relations" },
  {
    prefix: "tests/unit/schema-validation/",
    layer: "schema-validation",
  },
  { prefix: "tests/unit/schema-json/", layer: "schema-json" },
  { prefix: "tests/contracts/architecture/", layer: "query-engine" },
  { prefix: "tests/contracts/engine/", layer: "query-engine" },
  { prefix: "tests/contracts/adapters/", layer: "adapters" },
  { prefix: "tests/contracts/drivers/", layer: "drivers" },
  { prefix: "tests/contracts/extensions/", layer: "client" },
  { prefix: "tests/contracts/public-client/", layer: "client" },
  { prefix: "tests/unit/cache/", layer: "cache" },
  { prefix: "tests/unit/guards/", layer: "client" },
  { prefix: "tests/unit/instrumentation/", layer: "instrumentation" },
  { prefix: "tests/unit/migrations/", layer: "migrations" },
  { prefix: "tests/unit/permissions/", layer: "permissions" },
  { prefix: "tests/unit/better-auth/", layer: "better-auth" },
  { prefix: "tests/unit/program/", layer: "program" },
];

describe("contract and provider matrix", () => {
  it("keeps one stable ContractDefinition ID per behavior registration", async () => {
    const behaviorDirectory = join(
      REPOSITORY_ROOT,
      "tests/contracts/drivers/behaviors"
    );
    const behaviorFiles = (await collectFiles(behaviorDirectory)).filter(
      (file) => file.endsWith("-behavior.ts")
    );
    const sourceIds: string[] = [];

    for (const behaviorFile of behaviorFiles) {
      const source = await readFile(behaviorFile, "utf8");
      const ids = [
        ...source.matchAll(/defineContract\(\{\s*id:\s*"([^"]+)"/g),
      ].flatMap((match) => (match[1] ? [match[1]] : []));
      expect(source, behaviorFile).toContain("defineContract");
      expect(ids.length, behaviorFile).toBeGreaterThan(0);
      sourceIds.push(...ids);
    }

    expect(new Set(sourceIds).size).toBe(sourceIds.length);
    expect(sourceIds.sort()).toEqual(
      [...Object.values(DRIVER_CONTRACT_IDS)].sort()
    );
  });

  it("assigns every contract to every provider exactly once", () => {
    const contractIds = new Set<string>(Object.values(DRIVER_CONTRACT_IDS));
    const providerIds = new Set<string>(
      PROVIDERS.map((provider) => provider.id)
    );
    const assignmentKeys = CONTRACT_ASSIGNMENTS.map(
      (assignment) => `${assignment.providerId}:${assignment.contractId}`
    );

    expect(new Set(assignmentKeys).size).toBe(assignmentKeys.length);
    expect(CONTRACT_ASSIGNMENTS).toHaveLength(
      contractIds.size * providerIds.size
    );

    for (const assignment of CONTRACT_ASSIGNMENTS) {
      expect(contractIds.has(assignment.contractId)).toBe(true);
      expect(providerIds.has(assignment.providerId)).toBe(true);
      if (assignment.decision === "waive") {
        expect(assignment.reason?.trim().length).toBeGreaterThan(0);
      } else {
        expect(assignment.reason).toBeUndefined();
      }
    }

    for (const contractId of contractIds) {
      expect(
        CONTRACT_ASSIGNMENTS.some(
          (assignment) =>
            assignment.contractId === contractId &&
            assignment.decision === "run"
        ),
        contractId
      ).toBe(true);
    }
  });

  it("counts no registration that a static skip keeps from running", () => {
    const skipped = [
      "describe.skip",
      "describe.todo",
      "describe.concurrent.skip",
      "describe.skipIf(true)",
      "describe.runIf(false)",
      "describe.skip.each([1])",
      "suite.skip",
      "it.skip",
      "it.todo",
      "test.skip",
      "test.skipIf(true)",
    ];
    for (const wrapper of skipped) {
      expect(
        runnableSource(
          "probe.test.ts",
          `${wrapper}("x", () => { fooContract.register(); });`
        ),
        wrapper
      ).not.toContain("fooContract.register(");
    }
    const running = [
      "describe",
      "describeIf",
      "describe.skipIf(!url)",
      "describe.runIf(url)",
      "describe.skipIf(false)",
      "describe.runIf(true)",
      "describe.each([1])",
    ];
    for (const wrapper of running) {
      expect(
        runnableSource(
          "probe.test.ts",
          `const describeIf = url ? describe : describe.skip;\n${wrapper}("x", () => { fooContract.register(); });`
        ),
        wrapper
      ).toContain("fooContract.register(");
    }
  });

  it("matches matrix run decisions to provider registrations", async () => {
    const contractEntries = Object.entries(DRIVER_CONTRACT_IDS);

    for (const provider of PROVIDERS) {
      let providerSource = "";
      for (const sourceFile of provider.sourceFiles) {
        providerSource += runnableSource(
          sourceFile,
          await readFile(join(REPOSITORY_ROOT, sourceFile), "utf8")
        );
      }

      const runIds = new Set(
        CONTRACT_ASSIGNMENTS.filter(
          (assignment) =>
            assignment.providerId === provider.id &&
            assignment.decision === "run"
        ).map((assignment) => assignment.contractId)
      );

      for (const [contractName, contractId] of contractEntries) {
        const registration = `${contractName}.register(`;
        if (runIds.has(contractId)) {
          expect(providerSource, `${provider.id}:${contractId}`).toContain(
            registration
          );
        } else {
          expect(providerSource, `${provider.id}:${contractId}`).not.toContain(
            registration
          );
        }
      }
    }
  });

  it("gives every layer one runtime core owner and one type core", async () => {
    const testFiles = await collectFiles(join(REPOSITORY_ROOT, "tests"));
    const runtimeCounts = new Map<TestLayer, number>();
    const typeCounts = new Map<TestLayer, number>();

    for (const layer of TEST_LAYERS) {
      runtimeCounts.set(layer, 0);
      typeCounts.set(layer, 0);
    }

    for (const absoluteFile of testFiles) {
      const file = relative(REPOSITORY_ROOT, absoluteFile);
      if (file.endsWith(".core.test.ts")) {
        const owners = runtimeOwners.filter(({ prefix }) =>
          file.startsWith(prefix)
        );
        expect(owners, file).toHaveLength(1);
        const owner = owners[0];
        if (owner) {
          runtimeCounts.set(
            owner.layer,
            (runtimeCounts.get(owner.layer) ?? 0) + 1
          );
        }
      }

      if (file.endsWith(".core.types.ts")) {
        const owners = TEST_LAYERS.filter((layer) =>
          file.startsWith(`tests/types/${layer}/`)
        );
        expect(owners, file).toHaveLength(1);
        const owner = owners[0];
        if (owner) {
          typeCounts.set(owner, (typeCounts.get(owner) ?? 0) + 1);
        }
      }
    }

    for (const layer of TEST_LAYERS) {
      expect(runtimeCounts.get(layer), `${layer} runtime core`).toBeGreaterThan(
        0
      );
      expect(typeCounts.get(layer), `${layer} type core`).toBeGreaterThan(0);
    }
  });

  it("inventories every executable test by owner and boundary", async () => {
    const testFiles = (await collectFiles(join(REPOSITORY_ROOT, "tests")))
      .map((file) => relative(REPOSITORY_ROOT, file))
      .filter(
        (file) =>
          file.endsWith(".test.ts") ||
          file.endsWith(".core.types.ts") ||
          file.endsWith("-smoke.mjs")
      );

    for (const file of testFiles) {
      const inventory = classifyTestFile(file);
      expect(inventory, file).toBeDefined();
      expect(inventory?.file).toBe(file);
    }
  });
});
