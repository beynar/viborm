#!/usr/bin/env node

/**
 * Non-arbitrary oracle confidence report for VibORM.
 *
 * Combines three orthogonal, factual signals across all `@tanstack/oracles`
 * properties without relying on arbitrary thresholds:
 *
 *   1. Declared semantic reach (`histories.states`, `measured`, `constructed`,
 *      `calibrations`, `probes`) and observed reach counts (`<id> <unit> reach {...}`),
 *      separating random `generated` reach from `constructed` guarantees.
 *   2. Oracle-only V8 line/branch/function coverage scoped strictly to the
 *      production source files declared in each property's `owns`.
 *   3. Optional `oracle-gaps` mutation classification (`killed`, `crashed`,
 *      `not-observed`, `random-only-kill`, `not-distinguished`, `unreached`,
 *      `branch-never-taken`), measuring law discrimination strictly on reached code.
 *
 * Usage:
 *   node scripts/oracle-confidence.mjs [--static-only] [--only <file...>]
 *     [--gaps-root <dir>] [--gaps-dir <group>=<dir>]
 *     [--json-out <path>] [--md-out <path>]
 *     [--fail-on-crashed] [--fail-on-unreached-state]
 */

import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import {
  ISOLATED_PGLITE_PROVIDER_RSS_CEILING,
  startBoundedProcess,
  vitestArgumentsWithSingleWorker,
} from "./bounded-process.mjs";
import { acquireTestRunLock } from "./test-run-lock.mjs";

export const PROJECT_ROOT = resolve(
  dirname(fileURLToPath(import.meta.url)),
  ".."
);

const coveragePackageRequire = createRequire(
  import.meta.resolve("@vitest/coverage-v8")
);
const { createCoverageMap } = coveragePackageRequire("istanbul-lib-coverage");

// biome-ignore lint/suspicious/noControlCharactersInRegex: strip ANSI color escapes from Vitest stdout
const ANSI_ESCAPE_RE = /\u001b\[[0-9;]*m/g;
const LINE_SPLIT_RE = /\r?\n/;
const REACH_LINE_RE =
  /^[·×\s]*([a-zA-Z0-9._-]+)\s+(.+?)\s+reach\s+(\{.*\})\s*$/;
const ORACLE_CHUNK_SIZE = 3;

// =============================================================================
// 1. Static AST Extraction of Oracle Properties
// =============================================================================

function getPropertyName(prop) {
  if (!prop.name) return undefined;
  if (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)) {
    return prop.name.text;
  }
  return undefined;
}

function getObjectProp(obj, name) {
  if (!(obj && ts.isObjectLiteralExpression(obj))) return undefined;
  for (const prop of obj.properties) {
    if (ts.isPropertyAssignment(prop) && getPropertyName(prop) === name) {
      return prop.initializer;
    }
  }
  return undefined;
}

function readStringLiteral(node) {
  if (!node) return undefined;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return node.text;
  }
  if (ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) {
    return readStringLiteral(node.expression);
  }
  return undefined;
}

function readStringArray(node) {
  if (!node) return [];
  if (ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) {
    return readStringArray(node.expression);
  }
  if (!ts.isArrayLiteralExpression(node)) return [];
  const out = [];
  for (const el of node.elements) {
    const text = readStringLiteral(el);
    if (text !== undefined) out.push(text);
  }
  return out;
}

function dynamicKey(prop) {
  return ts.isSpreadAssignment(prop) || ts.isComputedPropertyName(prop.name);
}

function readDeclaredStates(node, unsupported) {
  const names = [];
  const probes = [];
  if (!node) return { names, probes };
  if (ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) {
    return readDeclaredStates(node.expression, unsupported);
  }
  if (!ts.isArrayLiteralExpression(node)) unsupported(node);
  for (const el of node.elements) {
    const str = readStringLiteral(el);
    if (str !== undefined) {
      names.push(str);
      continue;
    }
    if (ts.isObjectLiteralExpression(el) && !el.properties.some(dynamicKey)) {
      const name = readStringLiteral(getObjectProp(el, "name"));
      const probe = readStringLiteral(getObjectProp(el, "probe"));
      if (name !== undefined) {
        names.push(name);
        if (probe !== undefined) probes.push({ name, probe });
        continue;
      }
    }
    unsupported(el);
  }
  return { names, probes };
}

function readConstructed(node) {
  if (!(node && ts.isArrayLiteralExpression(node))) return [];
  const out = [];
  for (const el of node.elements) {
    if (!ts.isObjectLiteralExpression(el)) continue;
    const name = readStringLiteral(getObjectProp(el, "name")) ?? "(unnamed)";
    const enters = readStringArray(getObjectProp(el, "enters"));
    out.push({ name, enters });
  }
  return out;
}

function normalizeOwnedPath(entry) {
  const hashIdx = entry.indexOf("#");
  return (hashIdx === -1 ? entry : entry.slice(0, hashIdx)).replace(/\\/g, "/");
}

export function extractOracleMetadata(sourceText, relFilePath, suite) {
  const sf = ts.createSourceFile(
    relFilePath,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS
  );
  const properties = [];

  const unsupported = (node) => {
    const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
    throw new Error(
      `${relFilePath}:${line + 1}: oracleProperty requires a direct call with an inline object, a literal id and static states`
    );
  };
  const visit = (node) => {
    if (
      ts.isImportDeclaration(node) &&
      node.moduleSpecifier.text === "@tanstack/oracles" &&
      node.importClause?.namedBindings &&
      ts.isNamespaceImport(node.importClause.namedBindings)
    )
      unsupported(node);
    // Following an alias or a wrapper would require evaluating arbitrary code.
    if (ts.isIdentifier(node) && node.text === "oracleProperty") {
      const parent = node.parent;
      if (ts.isImportSpecifier(parent) && !parent.propertyName) return;
      if (!ts.isCallExpression(parent) || parent.expression !== node)
        unsupported(node);
      const opts = parent.arguments[0];
      const id = readStringLiteral(getObjectProp(opts, "id"));
      if (!id || opts.properties.some(dynamicKey)) unsupported(node);
      const rawOwns = readStringArray(getObjectProp(opts, "owns"));
      const owns = [...new Set(rawOwns.map(normalizeOwnedPath))].sort();
      const histories = getObjectProp(opts, "histories");
      if (
        histories &&
        (!ts.isObjectLiteralExpression(histories) ||
          histories.properties.some(dynamicKey))
      )
        unsupported(node);
      const statesInfo = readDeclaredStates(
        getObjectProp(histories, "states"),
        unsupported
      );
      const measuredInfo = readDeclaredStates(
        getObjectProp(histories, "measured"),
        unsupported
      );
      const constructed = readConstructed(
        getObjectProp(histories, "constructed")
      );
      const fixedNode = getObjectProp(histories, "fixed");
      const fixedCount =
        fixedNode && ts.isArrayLiteralExpression(fixedNode)
          ? fixedNode.elements.length
          : 0;
      const calNode = getObjectProp(opts, "calibrations");
      const calibrationCount =
        calNode && ts.isArrayLiteralExpression(calNode)
          ? calNode.elements.length
          : 0;
      const isEnumerated = getObjectProp(histories, "enumerated") !== undefined;

      properties.push({
        id,
        file: relFilePath.replace(/\\/g, "/"),
        suite,
        owns,
        states: statesInfo.names,
        measured: measuredInfo.names,
        probes: [...statesInfo.probes, ...measuredInfo.probes],
        constructed,
        fixedCount,
        calibrationCount,
        isEnumerated,
      });
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);
  return properties;
}

export function discoverOracleProperties(rootDir = PROJECT_ROOT) {
  const out = [];
  const suites = [
    { dir: "tests/oracles", suite: "credential-free" },
    { dir: "tests/oracles-docker", suite: "docker" },
  ];
  for (const { dir, suite } of suites) {
    const absDir = join(rootDir, dir);
    if (!existsSync(absDir)) continue;
    const files = readdirSync(absDir)
      .filter((f) => f.endsWith(".oracle.test.ts"))
      .sort();
    for (const file of files) {
      const relPath = `${dir}/${file}`;
      const text = readFileSync(join(absDir, file), "utf8");
      const properties = extractOracleMetadata(text, relPath, suite);
      if (!properties.length)
        throw new Error(`${relPath}: no static oracleProperty registration`);
      out.push(...properties);
    }
  }
  return out;
}

// =============================================================================
// 2. Reach Output Parser (`<id> <unit> reach {...}`)
// =============================================================================

export function parseReachOutput(stdoutText) {
  const byProperty = new Map();

  for (const rawLine of stdoutText.split(LINE_SPLIT_RE)) {
    const line = rawLine.replace(ANSI_ESCAPE_RE, "").trim();
    const match = REACH_LINE_RE.exec(line);
    if (!match) continue;
    const [, propId, unitLabel, jsonText] = match;
    let counts;
    try {
      counts = JSON.parse(jsonText);
    } catch {
      continue;
    }
    if (!counts || typeof counts !== "object") continue;

    let entry = byProperty.get(propId);
    if (!entry) {
      entry = {
        units: 0,
        totalByState: {},
        generatedByState: {},
        constructedByState: {},
      };
      byProperty.set(propId, entry);
    }
    entry.units += 1;

    const isGenerated = unitLabel.endsWith(": generated");
    const isEnumerated = unitLabel === "enumerated";
    for (const [state, count] of Object.entries(counts)) {
      const n = typeof count === "number" ? count : 0;
      entry.totalByState[state] = (entry.totalByState[state] ?? 0) + n;
      if (isGenerated) {
        entry.generatedByState[state] =
          (entry.generatedByState[state] ?? 0) + n;
      } else if (!isEnumerated) {
        entry.constructedByState[state] =
          (entry.constructedByState[state] ?? 0) + n;
      }
    }
  }

  return Object.fromEntries(byProperty);
}

// =============================================================================
// 3. Oracle-Only V8 Coverage Summarizer (Istanbul `coverage-final.json`)
// =============================================================================

function ratio(covered, total) {
  return {
    covered,
    total,
    pct: total === 0 ? 100 : Math.round((covered / total) * 1000) / 10,
  };
}

export function summarizeV8Coverage(coverageFinal, rootDir = PROJECT_ROOT) {
  const byFile = {};
  if (!coverageFinal || typeof coverageFinal !== "object") return byFile;

  for (const [absPath, data] of Object.entries(coverageFinal)) {
    const rel = relative(rootDir, absPath).replace(/\\/g, "/");
    const stmtCounts = Object.values(data.s ?? {});
    const stmtsTotal = stmtCounts.length;
    const stmtsCovered = stmtCounts.filter((c) => c > 0).length;

    const fnCounts = Object.values(data.f ?? {});
    const fnsTotal = fnCounts.length;
    const fnsCovered = fnCounts.filter((c) => c > 0).length;

    let branchesTotal = 0;
    let branchesCovered = 0;
    for (const arr of Object.values(data.b ?? {})) {
      if (!Array.isArray(arr)) continue;
      for (const hit of arr) {
        branchesTotal += 1;
        if (hit > 0) branchesCovered += 1;
      }
    }

    byFile[rel] = {
      statements: ratio(stmtsCovered, stmtsTotal),
      branches: ratio(branchesCovered, branchesTotal),
      functions: ratio(fnsCovered, fnsTotal),
    };
  }

  return byFile;
}

// =============================================================================
// 4. `oracle-gaps` Results Aggregator
// =============================================================================

function emptyGapBucket() {
  return {
    total: 0,
    killed: 0,
    crashed: 0,
    notObserved: 0,
    randomOnlyKill: 0,
    agreementOnlyKill: 0,
    notDistinguished: 0,
    unreached: 0,
    inconclusive: 0,
    branchNeverTaken: 0,
    indeterminate: 0,
    other: 0,
  };
}

function recordMutant(bucket, mutant) {
  bucket.total += 1;
  const outcome = mutant.outcome;
  const cls = mutant.class;
  if (outcome === "killed") {
    bucket.killed += 1;
  } else if (outcome === "crashed") {
    bucket.crashed += 1;
  } else if (outcome === "unreached") {
    bucket.unreached += 1;
  } else if (outcome === "random-only-kill") {
    bucket.randomOnlyKill += 1;
  } else if (outcome === "agreement-only-kill") {
    bucket.agreementOnlyKill += 1;
  } else if (outcome === "survived") {
    if (cls === "not-observed") bucket.notObserved += 1;
    else if (cls === "not-distinguished") bucket.notDistinguished += 1;
    else if (cls === "branch-never-taken") bucket.branchNeverTaken += 1;
    else if (cls === "indeterminate") bucket.indeterminate += 1;
    else bucket.other += 1;
  } else {
    // blocked, setup-error, unowned and unknown outcomes establish no reach.
    bucket.inconclusive += 1;
  }
}

function finalizeGapBucket(bucket) {
  const reached = bucket.total - bucket.unreached - bucket.inconclusive;
  return {
    ...bucket,
    reached,
    effectiveKillPct:
      reached > 0 ? Math.round((bucket.killed / reached) * 1000) / 10 : null,
  };
}

export function summarizeOracleGaps(gapEntries) {
  const rawByFile = new Map();
  const rawByGroup = new Map();

  for (const { group, results } of gapEntries) {
    const items = Array.isArray(results)
      ? results
      : (results?.mutants ?? results?.results ?? []);
    let groupBucket = rawByGroup.get(group);
    if (!groupBucket) {
      groupBucket = emptyGapBucket();
      rawByGroup.set(group, groupBucket);
    }
    if (
      results?.provisional ||
      results?.incomplete ||
      results?.completed === false ||
      results?.complete === false
    ) {
      groupBucket.provisional = true;
    }
    if (
      results?.options?.diffBase &&
      Array.isArray(results.results) &&
      items.length === 0
    ) {
      groupBucket.emptyDiff = true;
    }
    for (const m of items) {
      recordMutant(groupBucket, m);
      const src =
        typeof m.source === "string" ? m.source.replace(/\\/g, "/") : null;
      if (src) {
        let fileBucket = rawByFile.get(src);
        if (!fileBucket) {
          fileBucket = emptyGapBucket();
          rawByFile.set(src, fileBucket);
        }
        recordMutant(fileBucket, m);
      }
    }
  }

  return {
    byFile: Object.fromEntries(
      [...rawByFile.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => [k, finalizeGapBucket(v)])
    ),
    byGroup: Object.fromEntries(
      [...rawByGroup.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => [k, finalizeGapBucket(v)])
    ),
  };
}

export function loadOracleGapsFromDirs(namedDirs) {
  const entries = [];
  for (const { group, dir } of namedDirs) {
    const file = join(dir, "results.json");
    if (!existsSync(file)) continue;
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    entries.push({ group, results: parsed });
  }
  return summarizeOracleGaps(entries);
}

// =============================================================================
// 5. Report Builder & Markdown Renderer
// =============================================================================

function aggregateV8ForFiles(files, v8ByFile) {
  let sc = 0;
  let st = 0;
  let bc = 0;
  let bt = 0;
  let fc = 0;
  let ft = 0;
  let matched = 0;
  for (const f of files) {
    const cov = v8ByFile[f];
    if (!cov) continue;
    matched += 1;
    sc += cov.statements.covered;
    st += cov.statements.total;
    bc += cov.branches.covered;
    bt += cov.branches.total;
    fc += cov.functions.covered;
    ft += cov.functions.total;
  }
  if (matched === 0) return null;
  return {
    matchedFiles: matched,
    statements: ratio(sc, st),
    branches: ratio(bc, bt),
    functions: ratio(fc, ft),
  };
}

export function buildConfidenceReport({
  properties,
  reachByProperty = {},
  v8ByFile = {},
  gaps = { byFile: {}, byGroup: {} },
  expectCredentialFreeReach = false,
  onlyFiles = [],
  expectedGapGroups = [],
}) {
  const onlyFileSet = new Set(onlyFiles.map((f) => f.replace(/\\/g, "/")));
  const ownedFilesMap = new Map();
  const propertyRows = [];

  for (const prop of properties) {
    for (const file of prop.owns) {
      const owners = ownedFilesMap.get(file) ?? [];
      owners.push(prop.id);
      ownedFilesMap.set(file, owners);
    }

    const reach = reachByProperty[prop.id];
    const unreachedStates = [];
    const generatedOnlyMisses = [];
    let statesHit = 0;

    if (reach) {
      for (const state of prop.states) {
        const total = reach.totalByState[state] ?? 0;
        if (total > 0) statesHit += 1;
        else unreachedStates.push(state);
        if (
          !prop.isEnumerated &&
          total > 0 &&
          (reach.generatedByState[state] ?? 0) === 0
        ) {
          generatedOnlyMisses.push(state);
        }
      }
    }

    const reachExpected =
      expectCredentialFreeReach &&
      prop.suite === "credential-free" &&
      (onlyFileSet.size === 0 || onlyFileSet.has(prop.file));

    const measuredCounts = reach
      ? Object.fromEntries(
          prop.measured.map((state) => [state, reach.totalByState[state] ?? 0])
        )
      : null;

    propertyRows.push({
      ...prop,
      reachExpected,
      reachObserved: Boolean(reach),
      reachUnits: reach?.units ?? 0,
      reachCounts: reach
        ? {
            totalByState: reach.totalByState,
            generatedByState: reach.generatedByState,
            constructedByState: reach.constructedByState,
          }
        : null,
      measuredCounts,
      statesHit,
      unreachedStates,
      generatedOnlyMisses,
      v8: aggregateV8ForFiles(prop.owns, v8ByFile),
    });
  }

  const ownedFiles = [...ownedFilesMap.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([file, owners]) => ({
      file,
      owners,
      v8: v8ByFile[file] ?? null,
      gaps: gaps.byFile[file] ?? null,
    }));

  const crashedGapFiles = Object.entries(gaps.byFile)
    .filter(([, bucket]) => (bucket?.crashed ?? 0) > 0)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([file, bucket]) => ({ file, crashed: bucket.crashed }));

  const missingGapGroups = expectedGapGroups
    .filter((group) => {
      const bucket = gaps.byGroup[group];
      return (
        !bucket ||
        bucket.provisional ||
        (bucket.reached === 0 && !(bucket.emptyDiff && bucket.total === 0))
      );
    })
    .sort((a, b) => a.localeCompare(b));

  const signals = {
    blindReachProperties: propertyRows
      .filter((p) => p.states.length === 0)
      .map((p) => p.id),
    unobservedCredentialFreeProperties: propertyRows
      .filter((p) => p.reachExpected && !p.reachObserved)
      .map((p) => p.id),
    unreachedDeclaredStates: propertyRows
      .filter((p) => p.unreachedStates.length > 0)
      .map((p) => ({ id: p.id, states: p.unreachedStates })),
    constructedRescuedStates: propertyRows
      .filter((p) => p.generatedOnlyMisses.length > 0)
      .map((p) => ({ id: p.id, states: p.generatedOnlyMisses })),
    crashedGapFiles,
    missingGapGroups,
    notObservedGapFiles: ownedFiles
      .filter((f) => (f.gaps?.notObserved ?? 0) > 0)
      .map((f) => ({ file: f.file, notObserved: f.gaps.notObserved })),
    randomOnlyKillFiles: ownedFiles
      .filter((f) => (f.gaps?.randomOnlyKill ?? 0) > 0)
      .map((f) => ({ file: f.file, randomOnlyKill: f.gaps.randomOnlyKill })),
  };

  const credentialFreeProps = propertyRows.filter(
    (p) => p.suite === "credential-free"
  );
  const withStatesCount = propertyRows.filter(
    (p) => p.states.length > 0
  ).length;
  const totalDeclaredStates = propertyRows.reduce(
    (acc, p) => acc + p.states.length,
    0
  );
  const totalHitStates = propertyRows.reduce((acc, p) => acc + p.statesHit, 0);

  return {
    summary: {
      totalProperties: propertyRows.length,
      credentialFreeProperties: credentialFreeProps.length,
      dockerProperties: propertyRows.length - credentialFreeProps.length,
      propertiesWithDeclaredStates: withStatesCount,
      totalDeclaredStates,
      totalHitStates,
      totalOwnedFiles: ownedFiles.length,
      v8MeasuredFiles: ownedFiles.filter((f) => f.v8 !== null).length,
      gapsMeasuredFiles: ownedFiles.filter((f) => f.gaps !== null).length,
    },
    properties: propertyRows,
    ownedFiles,
    gapsByGroup: gaps.byGroup,
    signals,
  };
}

function fmtPct(metric) {
  if (!metric) return "—";
  return `${metric.pct.toFixed(1)}% (${metric.covered}/${metric.total})`;
}

export function renderMarkdownReport(report) {
  const lines = [];
  const s = report.summary;
  lines.push("# VibORM Oracle Confidence Report");
  lines.push("");
  lines.push(
    `- **Properties**: ${s.totalProperties} (${s.credentialFreeProperties} credential-free, ${s.dockerProperties} Docker)`
  );
  lines.push(
    `- **Declared semantic states**: ${s.propertiesWithDeclaredStates}/${s.totalProperties} properties (${s.totalHitStates}/${s.totalDeclaredStates} states observed in this run)`
  );
  lines.push(
    `- **Owned production files**: ${s.totalOwnedFiles} (${s.v8MeasuredFiles} with oracle-only V8 coverage, ${s.gapsMeasuredFiles} with \`oracle-gaps\` mutation data)`
  );
  lines.push("");
  lines.push("## 1. Oracle Properties — Reach & Contract Discipline");
  lines.push("");
  lines.push(
    "| Property | Suite | Owns | States (hit/decl) | Rescued by `constructed` | Measured | Constructed | Calibrations | V8 Branches (`owns`) | V8 Stmts (`owns`) |"
  );
  lines.push("|---|---|---:|---:|---|---:|---:|---:|---|---|");
  for (const p of report.properties) {
    const statesCell =
      p.states.length === 0
        ? "0 (blind)"
        : p.reachObserved
          ? `${p.statesHit}/${p.states.length}`
          : `—/${p.states.length}`;
    const rescued =
      p.generatedOnlyMisses.length > 0
        ? p.generatedOnlyMisses.map((x) => `\`${x}\``).join(", ")
        : "—";
    const measuredCell =
      p.measured.length === 0
        ? "—"
        : p.measuredCounts === null
          ? `— (${p.measured.length} decl)`
          : Object.entries(p.measuredCounts)
              .map(([name, count]) => `\`${name}\`: ${count}`)
              .join(", ");
    lines.push(
      `| \`${p.id}\` | ${p.suite} | ${p.owns.length} | ${statesCell} | ${rescued} | ${measuredCell} | ${p.constructed.length} | ${p.calibrationCount} | ${fmtPct(p.v8?.branches)} | ${fmtPct(p.v8?.statements)} |`
    );
  }

  const measuredFiles = report.ownedFiles.filter(
    (f) => f.v8 !== null || f.gaps !== null
  );
  if (measuredFiles.length > 0) {
    lines.push("");
    lines.push(
      "## 2. Owned Production Files — Oracle-Only V8 × `oracle-gaps` Discrimination"
    );
    lines.push("");
    lines.push(
      "| Source File | V8 Stmts | V8 Branches | Gaps Killed / Reached | Inconclusive | Crashed | Not-Observed | Random-Only |"
    );
    lines.push("|---|---|---|---|---:|---:|---:|---:|");
    for (const f of measuredFiles) {
      const g = f.gaps;
      const killCell = g
        ? g.effectiveKillPct !== null
          ? `${g.effectiveKillPct.toFixed(1)}% (${g.killed}/${g.reached})`
          : `— (0/${g.total} reached)`
        : "—";
      lines.push(
        `| \`${f.file}\` | ${fmtPct(f.v8?.statements)} | ${fmtPct(f.v8?.branches)} | ${killCell} | ${g ? g.inconclusive : "—"} | ${g ? g.crashed : "—"} | ${g ? g.notObserved : "—"} | ${g ? g.randomOnlyKill : "—"} |`
      );
    }
  }

  lines.push("");
  lines.push("## 3. Actionable Non-Arbitrary Signals");
  lines.push("");
  if (report.signals.unobservedCredentialFreeProperties.length > 0) {
    lines.push(
      `- **Credential-free properties missing \`reach\` output**: ${report.signals.unobservedCredentialFreeProperties.map((id) => `\`${id}\``).join(", ")}`
    );
  }
  if (report.signals.unreachedDeclaredStates.length > 0) {
    lines.push(
      `- **Unreached declared states**: ${report.signals.unreachedDeclaredStates.map((x) => `\`${x.id}\` (${x.states.join(", ")})`).join("; ")}`
    );
  }
  if (report.signals.missingGapGroups.length > 0) {
    lines.push(
      `- **Missing expected \`oracle-gaps\` groups**: ${report.signals.missingGapGroups.map((g) => `\`${g}\``).join(", ")}`
    );
  }
  if (report.signals.constructedRescuedStates.length > 0) {
    lines.push(
      `- **States missed by random \`generated\` and rescued by \`constructed\`**: ${report.signals.constructedRescuedStates.map((x) => `\`${x.id}\` (${x.states.join(", ")})`).join("; ")}`
    );
  }
  if (report.signals.crashedGapFiles.length > 0) {
    lines.push(
      `- **\`oracle-gaps\` crashed mutants (should be 0)**: ${report.signals.crashedGapFiles.map((x) => `\`${x.file}\` (${x.crashed})`).join(", ")}`
    );
  }
  if (report.signals.notObservedGapFiles.length > 0) {
    lines.push(
      `- **\`oracle-gaps\` not-observed mutants**: ${report.signals.notObservedGapFiles.map((x) => `\`${x.file}\` (${x.notObserved})`).join(", ")}`
    );
  }
  if (report.signals.randomOnlyKillFiles.length > 0) {
    lines.push(
      `- **\`oracle-gaps\` random-only kills (missing \`constructed\` state)**: ${report.signals.randomOnlyKillFiles.map((x) => `\`${x.file}\` (${x.randomOnlyKill})`).join(", ")}`
    );
  }
  if (report.signals.blindReachProperties.length > 0) {
    lines.push(
      `- **Properties without declared \`states\` (\`reach {}\`)**: ${report.signals.blindReachProperties.length}/${s.totalProperties} (${report.signals.blindReachProperties.map((id) => `\`${id}\``).join(", ")})`
    );
  } else {
    lines.push("- All oracle properties declare explicit `states`.");
  }

  return `${lines.join("\n")}\n`;
}

// =============================================================================
// 6. CLI Runner
// =============================================================================

function parseArgs(argv) {
  const opts = {
    staticOnly: false,
    only: [],
    gapsDirs: [],
    gapsRoot: null,
    expectedGapGroups: [],
    jsonOut: null,
    mdOut: null,
    failOnCrashed: false,
    failOnUnreachedState: false,
    failOnBlind: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--static-only") {
      opts.staticOnly = true;
    } else if (arg === "--fail-on-crashed") {
      opts.failOnCrashed = true;
    } else if (arg === "--fail-on-unreached-state") {
      opts.failOnUnreachedState = true;
    } else if (arg === "--fail-on-blind") {
      opts.failOnBlind = true;
    } else if (arg === "--gaps-root") {
      const root = argv[++i];
      if (!root || root.startsWith("--"))
        throw new Error("--gaps-root requires a directory");
      opts.gapsRoot = resolve(root);
    } else if (arg === "--expect-gaps-groups") {
      const raw = argv[++i] ?? "";
      for (const item of raw.split(",")) {
        const group = item.trim();
        if (group.length > 0) opts.expectedGapGroups.push(group);
      }
    } else if (arg === "--gaps-dir") {
      const spec = argv[++i] ?? "";
      const eq = spec.indexOf("=");
      if (eq === -1) {
        opts.gapsDirs.push({ group: spec, dir: resolve(spec) });
      } else {
        opts.gapsDirs.push({
          group: spec.slice(0, eq),
          dir: resolve(spec.slice(eq + 1)),
        });
      }
    } else if (arg === "--json-out") {
      opts.jsonOut = resolve(argv[++i] ?? "");
    } else if (arg === "--md-out") {
      opts.mdOut = resolve(argv[++i] ?? "");
    } else if (arg === "--only") {
      while (i + 1 < argv.length && !argv[i + 1].startsWith("--")) {
        opts.only.push(argv[++i]);
      }
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return opts;
}

async function runOraclesWithV8Coverage(ownedFiles, oracleFiles, onlyFiles) {
  const targets = onlyFiles.length > 0 ? onlyFiles : oracleFiles;
  const tempCovDir = mkdtempSync(join(tmpdir(), "viborm-oracle-v8-"));
  const vitestEntry = fileURLToPath(
    new URL("../node_modules/vitest/vitest.mjs", import.meta.url)
  );
  const merged = createCoverageMap({});
  let combinedStdout = "";
  const releaseLock = acquireTestRunLock("Oracle confidence V8");

  try {
    for (let offset = 0; offset < targets.length; offset += ORACLE_CHUNK_SIZE) {
      const chunk = targets.slice(offset, offset + ORACLE_CHUNK_SIZE);
      const partDir = join(tempCovDir, `part-${offset}`);
      mkdirSync(partDir, { recursive: true });
      const vitestArgs = vitestArgumentsWithSingleWorker([
        "run",
        "--config",
        "vitest.oracles.config.ts",
        "--reporter=dot",
        "--coverage.enabled",
        "--coverage.provider=v8",
        "--coverage.reporter=json",
        `--coverage.reportsDirectory=${partDir}`,
        ...ownedFiles.map((f) => `--coverage.include=${f}`),
        ...chunk,
      ]);

      const stdoutPath = join(tempCovDir, `part-${offset}.out.log`);
      const stderrPath = join(tempCovDir, `part-${offset}.err.log`);
      const outFd = openSync(stdoutPath, "w");
      const errFd = openSync(stderrPath, "w");
      let outcome;
      try {
        const bounded = startBoundedProcess({
          arguments: [vitestEntry, ...vitestArgs],
          command: process.execPath,
          env: { ...process.env, NO_COLOR: "1" },
          heapLimitMb: 768,
          label: `Oracle V8 chunk ${Math.floor(offset / ORACLE_CHUNK_SIZE) + 1}/${Math.ceil(targets.length / ORACLE_CHUNK_SIZE)}`,
          rssCeiling: ISOLATED_PGLITE_PROVIDER_RSS_CEILING,
          stdio: ["ignore", outFd, errFd],
          wallLimitMs: 300_000,
        });
        outcome = await bounded.completion;
      } finally {
        closeSync(outFd);
        closeSync(errFd);
      }
      const stdout = existsSync(stdoutPath)
        ? readFileSync(stdoutPath, "utf8")
        : "";
      const stderr = existsSync(stderrPath)
        ? readFileSync(stderrPath, "utf8")
        : "";

      if (outcome.error || outcome.stopReason || outcome.code !== 0) {
        process.stderr.write(stdout);
        process.stderr.write(stderr);
        const errDetail =
          outcome.error instanceof Error
            ? outcome.error.message
            : String(outcome.error ?? "");
        throw new Error(
          `Oracle V8 coverage chunk (${chunk.join(", ")}) failed (code=${String(outcome.code)}, stop=${String(outcome.stopReason ?? "")}, err=${errDetail})`
        );
      }
      combinedStdout += `\n${stdout}`;
      const covPath = join(partDir, "coverage-final.json");
      if (existsSync(covPath)) {
        merged.merge(JSON.parse(readFileSync(covPath, "utf8")));
      }
    }

    return {
      reachByProperty: parseReachOutput(combinedStdout),
      v8ByFile: summarizeV8Coverage(merged.toJSON(), PROJECT_ROOT),
    };
  } finally {
    releaseLock();
    rmSync(tempCovDir, { recursive: true, force: true });
  }
}

const ORACLE_GAPS_PREFIX_RE = /^oracle-gaps-/;

export function collectGapsDirsFromRoot(gapsRoot) {
  if (gapsRoot == null) return [];
  if (!existsSync(gapsRoot))
    throw new Error(`--gaps-root does not exist: ${gapsRoot}`);
  const dirs = [];
  for (const entry of readdirSync(gapsRoot, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      dirs.push({
        group: entry.name.replace(ORACLE_GAPS_PREFIX_RE, ""),
        dir: join(gapsRoot, entry.name),
      });
    }
  }
  if (existsSync(join(gapsRoot, "results.json"))) {
    dirs.push({
      group: basename(gapsRoot).replace(ORACLE_GAPS_PREFIX_RE, "") || "gaps",
      dir: gapsRoot,
    });
  }
  return dirs.sort((a, b) => a.group.localeCompare(b.group));
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const properties = discoverOracleProperties(PROJECT_ROOT);
  const credentialFree = properties.filter(
    (p) => p.suite === "credential-free"
  );
  const ownedFiles = [...new Set(credentialFree.flatMap((p) => p.owns))].sort();
  const oracleFiles = [...new Set(credentialFree.map((p) => p.file))].sort();

  const namedGapDirs = [
    ...opts.gapsDirs,
    ...collectGapsDirsFromRoot(opts.gapsRoot),
  ];
  const gaps = loadOracleGapsFromDirs(namedGapDirs);

  let reachByProperty = {};
  let v8ByFile = {};
  if (!opts.staticOnly) {
    const measured = await runOraclesWithV8Coverage(
      ownedFiles,
      oracleFiles,
      opts.only
    );
    reachByProperty = measured.reachByProperty;
    v8ByFile = measured.v8ByFile;
  }

  const report = buildConfidenceReport({
    properties,
    reachByProperty,
    v8ByFile,
    gaps,
    expectCredentialFreeReach: !opts.staticOnly,
    onlyFiles: opts.only,
    expectedGapGroups: opts.expectedGapGroups,
  });
  const markdown = renderMarkdownReport(report);
  process.stdout.write(markdown);

  if (opts.jsonOut) {
    mkdirSync(dirname(opts.jsonOut), { recursive: true });
    writeFileSync(opts.jsonOut, `${JSON.stringify(report, null, 2)}\n`);
  }
  if (opts.mdOut) {
    mkdirSync(dirname(opts.mdOut), { recursive: true });
    writeFileSync(opts.mdOut, markdown);
  }

  const checkCrashed = opts.failOnCrashed || opts.gapsRoot !== null;
  if (checkCrashed && report.signals.crashedGapFiles.length > 0) {
    process.stderr.write(
      `Error: crashed mutants present in oracle-gaps: ${report.signals.crashedGapFiles.map((f) => `${f.file} (${f.crashed})`).join(", ")}\n`
    );
    process.exit(1);
  }
  if (
    opts.expectedGapGroups.length > 0 &&
    report.signals.missingGapGroups.length > 0
  ) {
    process.stderr.write(
      `Error: expected oracle-gaps groups missing or without completed evidence: ${report.signals.missingGapGroups.join(", ")}\n`
    );
    process.exit(1);
  }
  if (
    opts.failOnUnreachedState &&
    (report.signals.unreachedDeclaredStates.length > 0 ||
      report.signals.unobservedCredentialFreeProperties.length > 0)
  ) {
    if (report.signals.unobservedCredentialFreeProperties.length > 0) {
      process.stderr.write(
        `Error: credential-free oracle properties produced no reach output: ${report.signals.unobservedCredentialFreeProperties.join(", ")}\n`
      );
    }
    if (report.signals.unreachedDeclaredStates.length > 0) {
      process.stderr.write(
        "Error: declared oracle states were never reached.\n"
      );
    }
    process.exit(1);
  }
  if (opts.failOnBlind && report.signals.blindReachProperties.length > 0) {
    process.stderr.write(
      `Error: oracle properties without declared states: ${report.signals.blindReachProperties.join(", ")}\n`
    );
    process.exit(1);
  }
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  await main();
}
