import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  buildConfidenceReport,
  collectGapsDirsFromRoot,
  discoverOracleProperties,
  extractOracleMetadata,
  loadOracleGapsFromDirs,
  PROJECT_ROOT,
  parseReachOutput,
  renderMarkdownReport,
  summarizeOracleGaps,
  summarizeV8Coverage,
} from "./oracle-confidence.mjs";

const MISSING_ROOT = /--gaps-root does not exist/;
const EMPTY_FILE = /empty\.oracle\.test\.ts.*oracleProperty/;
const DYNAMIC_PROPERTY = /demo.ts:1: oracleProperty/;

test("extractOracleMetadata parses owns, states, probes, measured, constructed, and calibrations", () => {
  const sample = `
    oracleProperty({
      id: "viborm.sample.prop",
      owns: ["src/a.ts#fn", "src/b.ts", "src/a.ts"],
      histories: {
        states: ["s1", { name: "s2", probe: "viborm#s2" }],
        measured: ["m1"],
        fixed: [{ name: "f1", history: [] }],
        constructed: [{ name: "c1", enters: ["s1", "s2"], build: (b) => b }],
        arbitrary: arb,
        fixedSeeds: [1],
        runs: 10,
      },
      calibrations: [{ name: "cal1" }, { name: "cal2" }],
    });
  `;
  const [meta] = extractOracleMetadata(
    sample,
    "tests/oracles/sample.oracle.test.ts",
    "credential-free"
  );
  assert.equal(meta.id, "viborm.sample.prop");
  assert.deepEqual(meta.owns, ["src/a.ts", "src/b.ts"]);
  assert.deepEqual(meta.states, ["s1", "s2"]);
  assert.deepEqual(meta.measured, ["m1"]);
  assert.deepEqual(meta.probes, [{ name: "s2", probe: "viborm#s2" }]);
  assert.deepEqual(meta.constructed, [{ name: "c1", enters: ["s1", "s2"] }]);
  assert.equal(meta.fixedCount, 1);
  assert.equal(meta.calibrationCount, 2);
});

test("discoverOracleProperties covers every oracle file and enforces non-empty owns + states on new write oracles", () => {
  const props = discoverOracleProperties(PROJECT_ROOT);
  assert.ok(
    props.length >= 40,
    `expected >= 40 properties, got ${props.length}`
  );
  for (const prop of props) {
    assert.ok(
      prop.owns.length > 0,
      `oracle property ${prop.id} in ${prop.file} must declare owns`
    );
  }
  const byId = new Map(props.map((p) => [p.id, p]));
  for (const id of [
    "viborm.write.nested-writes-differential",
    "viborm.write.nested-equals-flat-tx",
    "viborm.write.numeric-arithmetic-exactness",
    "viborm.write.transport-dialogue-vs-batch",
    "viborm.write.bind-budget-chunking-invariance",
    "viborm.views.auto-maintained-triggers",
    "viborm.extensions.composed-stack-invariants",
    "viborm.docker.nested-writes-pg-mysql-parity",
    "viborm.docker.concurrent-auto-view-group-writes",
  ]) {
    const p = byId.get(id);
    assert.ok(p, `missing oracle property ${id}`);
    assert.ok(p.states.length > 0, `${id} must declare explicit states`);
    assert.ok(
      p.constructed.length > 0,
      `${id} must declare constructed histories`
    );
    assert.ok(
      p.calibrationCount > 0,
      `${id} must declare at least one calibration`
    );
  }
});

test("parseReachOutput separates generated reach from constructed rescue", () => {
  const stdout = [
    '\u001b[32m·\u001b[39mviborm.demo.prop fixed seed 1: c1 reach {"a":2,"b":2}',
    '··viborm.demo.prop fixed seed 1: generated reach {"a":5,"b":0}',
    'viborm.demo.prop random seed: c1 reach {"a":2,"b":2}',
    'viborm.demo.prop random seed: generated reach {"a":4,"b":0}',
  ].join("\n");
  const parsed = parseReachOutput(stdout);
  assert.equal(parsed["viborm.demo.prop"].units, 4);
  assert.equal(parsed["viborm.demo.prop"].totalByState.a, 13);
  assert.equal(parsed["viborm.demo.prop"].totalByState.b, 4);
  assert.equal(parsed["viborm.demo.prop"].generatedByState.b, 0);
  assert.equal(parsed["viborm.demo.prop"].constructedByState.b, 4);
});

test("buildConfidenceReport combines reach, V8 oracle-only coverage, and oracle-gaps without arbitrary thresholds", () => {
  const properties = [
    {
      id: "viborm.demo.prop",
      file: "tests/oracles/demo.oracle.test.ts",
      suite: "credential-free",
      owns: ["src/demo.ts"],
      states: ["sHit", "sRescued", "sMissed"],
      measured: ["mHit", "mZero"],
      probes: [],
      constructed: [{ name: "c1", enters: ["sHit", "sRescued"] }],
      fixedCount: 1,
      calibrationCount: 1,
      isEnumerated: false,
    },
    {
      id: "viborm.demo.unrun",
      file: "tests/oracles-docker/demo.oracle.test.ts",
      suite: "docker",
      owns: ["src/demo.ts"],
      states: ["sDocker"],
      measured: ["mUnrun"],
      probes: [],
      constructed: [{ name: "cDocker", enters: ["sDocker"] }],
      fixedCount: 1,
      calibrationCount: 1,
      isEnumerated: false,
    },
  ];
  const reachByProperty = parseReachOutput(
    [
      'viborm.demo.prop fixed seed 1: c1 reach {"sHit":2,"sRescued":2,"sMissed":0,"mHit":4,"mZero":0}',
      'viborm.demo.prop fixed seed 1: generated reach {"sHit":3,"sRescued":0,"sMissed":0,"mHit":3,"mZero":0}',
    ].join("\n")
  );
  const v8ByFile = summarizeV8Coverage(
    {
      [`${PROJECT_ROOT}/src/demo.ts`]: {
        s: { 0: 5, 1: 0, 2: 3, 3: 1 },
        f: { 0: 1, 1: 0 },
        b: { 0: [2, 0], 1: [1, 1] },
      },
    },
    PROJECT_ROOT
  );
  const gaps = summarizeOracleGaps([
    {
      group: "demo",
      results: [
        { source: "src/demo.ts", outcome: "killed" },
        { source: "src/demo.ts", outcome: "killed" },
        { source: "src/demo.ts", outcome: "unreached" },
        {
          source: "src/demo.ts",
          outcome: "survived",
          class: "not-observed",
        },
        { source: "src/demo.ts", outcome: "crashed" },
        { source: "src/demo.ts", outcome: "random-only-kill" },
      ],
    },
  ]);

  const report = buildConfidenceReport({
    properties,
    reachByProperty,
    v8ByFile,
    gaps,
  });

  assert.equal(report.properties[0].statesHit, 2);
  assert.deepEqual(report.properties[0].unreachedStates, ["sMissed"]);
  assert.deepEqual(report.properties[0].generatedOnlyMisses, ["sRescued"]);
  assert.deepEqual(report.properties[0].measuredCounts, { mHit: 7, mZero: 0 });
  assert.equal(report.properties[0].reachCounts.totalByState.mHit, 7);
  assert.equal(report.properties[0].reachCounts.generatedByState.sHit, 3);
  assert.equal(report.properties[1].measuredCounts, null);
  assert.equal(report.properties[1].reachCounts, null);
  assert.equal(report.ownedFiles[0].v8.statements.pct, 75);
  assert.equal(report.ownedFiles[0].v8.branches.pct, 75);
  // 5 reached (6 total - 1 unreached), 2 killed => 40.0%
  assert.equal(report.ownedFiles[0].gaps.effectiveKillPct, 40);
  assert.equal(report.signals.crashedGapFiles.length, 1);
  assert.equal(report.signals.notObservedGapFiles.length, 1);
  assert.equal(report.signals.randomOnlyKillFiles.length, 1);

  const md = renderMarkdownReport(report);
  assert.ok(md.includes("VibORM Oracle Confidence Report"));
  assert.ok(md.includes("`sRescued`"));
  assert.ok(md.includes("`mHit`: 7, `mZero`: 0"));
  assert.ok(md.includes("— (1 decl)"));
  assert.ok(md.includes("40.0% (2/5)"));
});

test("collectGapsDirsFromRoot discovers artifact subdirectories and strips oracle-gaps- prefix", () => {
  const root = mkdtempSync(join(tmpdir(), "oracle-gaps-root-"));
  try {
    mkdirSync(join(root, "oracle-gaps-write-store"));
    mkdirSync(join(root, "oracle-gaps-arithmetic"));
    mkdirSync(join(root, "custom-group"));
    writeFileSync(join(root, "ignored.txt"), "not a directory");

    const dirs = collectGapsDirsFromRoot(root);
    assert.deepEqual(
      dirs.map((d) => d.group),
      ["arithmetic", "custom-group", "write-store"]
    );
    assert.throws(
      () => collectGapsDirsFromRoot(join(root, "missing")),
      MISSING_ROOT
    );

    // Single-artifact download extracts results.json directly into gapsRoot.
    const singleRoot = mkdtempSync(join(tmpdir(), "oracle-gaps-single-"));
    try {
      writeFileSync(
        join(singleRoot, "results.json"),
        JSON.stringify([
          { source: "src/demo.ts", outcome: "killed" },
          { source: "src/demo.ts", outcome: "unreached" },
        ])
      );
      const singleDirs = collectGapsDirsFromRoot(singleRoot);
      assert.equal(singleDirs.length, 1);
      const loaded = loadOracleGapsFromDirs(singleDirs);
      assert.equal(loaded.byFile["src/demo.ts"].killed, 1);
      assert.equal(loaded.byFile["src/demo.ts"].effectiveKillPct, 100);
    } finally {
      rmSync(singleRoot, { recursive: true, force: true });
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("every discovered oracle property across the repository declares at least one semantic state", () => {
  const properties = discoverOracleProperties(PROJECT_ROOT);
  assert.ok(properties.length >= 47);
  const blind = properties
    .filter((p) => p.states.length === 0)
    .map((p) => `${p.id} (${p.file})`);
  assert.deepEqual(
    blind,
    [],
    `Found oracle properties without declared histories.states: ${blind.join(", ")}`
  );
});

test("buildConfidenceReport flags unobserved credential-free properties, missing expected gap groups, and unowned crashed files", () => {
  const properties = [
    {
      id: "viborm.cf.observed",
      file: "tests/oracles/a.oracle.test.ts",
      suite: "credential-free",
      owns: ["src/a.ts"],
      states: ["s1"],
      measured: [],
      probes: [],
      constructed: [],
      fixedCount: 0,
      calibrationCount: 1,
      isEnumerated: false,
    },
    {
      id: "viborm.cf.silent",
      file: "tests/oracles/b.oracle.test.ts",
      suite: "credential-free",
      owns: ["src/b.ts"],
      states: ["s2"],
      measured: [],
      probes: [],
      constructed: [],
      fixedCount: 0,
      calibrationCount: 1,
      isEnumerated: false,
    },
    {
      id: "viborm.docker.skipped",
      file: "tests/oracles-docker/d.oracle.test.ts",
      suite: "docker",
      owns: ["src/d.ts"],
      states: ["s3"],
      measured: [],
      probes: [],
      constructed: [],
      fixedCount: 0,
      calibrationCount: 1,
      isEnumerated: false,
    },
  ];
  const reachByProperty = parseReachOutput(
    'viborm.cf.observed fixed seed 1: generated reach {"s1":2}'
  );
  const gaps = summarizeOracleGaps([
    {
      group: "present-group",
      results: [{ source: "src/unowned.ts", outcome: "crashed" }],
    },
    {
      group: "empty-group",
      results: [],
    },
  ]);

  const fullReport = buildConfidenceReport({
    properties,
    reachByProperty,
    gaps,
    expectCredentialFreeReach: true,
    expectedGapGroups: ["present-group", "empty-group", "missing-group"],
  });

  assert.deepEqual(fullReport.signals.unobservedCredentialFreeProperties, [
    "viborm.cf.silent",
  ]);
  assert.deepEqual(fullReport.signals.missingGapGroups, [
    "empty-group",
    "missing-group",
  ]);
  assert.deepEqual(fullReport.signals.crashedGapFiles, [
    { file: "src/unowned.ts", crashed: 1 },
  ]);

  const md = renderMarkdownReport(fullReport);
  assert.ok(md.includes("Credential-free properties missing `reach` output"));
  assert.ok(md.includes("`viborm.cf.silent`"));
  assert.ok(md.includes("Missing expected `oracle-gaps` groups"));
  assert.ok(md.includes("`missing-group`"));

  // Scoped --only run only expects reach from the targeted file.
  const scopedReport = buildConfidenceReport({
    properties,
    reachByProperty,
    expectCredentialFreeReach: true,
    onlyFiles: ["tests/oracles/a.oracle.test.ts"],
  });
  assert.deepEqual(scopedReport.signals.unobservedCredentialFreeProperties, []);
});

test("dynamic oracle registrations cannot escape discovery", () => {
  for (const arg of [
    "options",
    "{id: dynamic}",
    "{id: 'one', histories: {states: ['hit', dynamic]}}",
    "{id: 'one', histories: config}",
    "",
    "{id: 'one', ...options}",
    "{id: 'one', histories: {states: [{name: 'x', ...override}]}}",
    "{id: 'one', histories: {measured: [{name: 'x', [key]: 'y'}]}}",
    "{id: 'one', histories: {states: ['hit'], [key]: []}}",
  ]) {
    assert.throws(
      () =>
        extractOracleMetadata(
          `oracleProperty(${arg})`,
          "demo.ts",
          "credential-free"
        ),
      DYNAMIC_PROPERTY
    );
  }
});

test("indirect oracle registrations are diagnosed at their source", () => {
  for (const source of [
    "import * as o from '@tanstack/oracles'; o['oracleProperty']({id:'x'})",
    "import * as o from '@tanstack/oracles'; o.oracleProperty({id:'x'})",
    "const register = oracleProperty",
    "oracles.oracleProperty({id: 'x'})",
    "import {oracleProperty as register} from '@tanstack/oracles'",
  ]) {
    assert.throws(
      () => extractOracleMetadata(source, "demo.ts", "credential-free"),
      DYNAMIC_PROPERTY
    );
  }
});

test("discovered oracle files must register a property", () => {
  const root = mkdtempSync(join(tmpdir(), "empty-oracle-"));
  try {
    const dir = join(root, "tests/oracles");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "empty.oracle.test.ts"), "export {};");
    assert.throws(() => discoverOracleProperties(root), EMPTY_FILE);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("agreement-only kills count as reached without a behavioral kill", () => {
  const gaps = summarizeOracleGaps([
    {
      group: "mixed",
      results: ["killed", "agreement-only-kill"].map((outcome) => ({
        source: "a.ts",
        outcome,
      })),
    },
  ]);
  const { reached, inconclusive, effectiveKillPct } = gaps.byGroup.mixed;
  assert.deepEqual(
    { reached, inconclusive, effectiveKillPct },
    { reached: 2, inconclusive: 0, effectiveKillPct: 50 }
  );
});

test("inconclusive outcomes never count as reached or satisfy expected audits", () => {
  const unknown = ["blocked", "setup-error", "unowned"].map((outcome) => ({
    source: "a.ts",
    outcome,
  }));
  const killed = { source: "a.ts", outcome: "killed" };
  const gaps = summarizeOracleGaps([
    { group: "mixed", results: [...unknown, killed] },
    { group: "blocked", results: unknown },
    { group: "provisional", results: { provisional: true, results: [killed] } },
    { group: "incomplete", results: { completed: false, results: [killed] } },
    {
      group: "empty-diff",
      results: {
        options: { diffBase: "HEAD" },
        provisional: false,
        results: [],
      },
    },
    { group: "lost-diff", results: { options: { diffBase: "HEAD" } } },
  ]);
  assert.equal(gaps.byGroup.mixed.reached, 1);
  assert.equal(gaps.byGroup.mixed.inconclusive, 3);
  assert.equal(gaps.byGroup.mixed.effectiveKillPct, 100);
  assert.equal(gaps.byGroup.blocked.effectiveKillPct, null);
  const report = buildConfidenceReport({
    properties: [],
    gaps,
    expectedGapGroups: Object.keys(gaps.byGroup),
  });
  assert.deepEqual(report.signals.missingGapGroups, [
    "blocked",
    "incomplete",
    "lost-diff",
    "provisional",
  ]);
});
