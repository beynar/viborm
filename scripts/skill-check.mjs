#!/usr/bin/env node
/**
 * Checks the agent skill the package ships, `skills/viborm/`:
 *
 * - every relative link names a file inside the skill;
 * - no text names a package version, which the next release would make false;
 * - every `viborm/<entry>` a code block imports or the text names in backticks
 *   is a package export, and every name imported from it is in the reviewed
 *   public surface (`tests/package/public-surface-golden.mjs`);
 * - every `ts` or `typescript` block type-checks against the source, with the
 *   native compiler, as `docs-extension-examples.mjs` does for the docs.
 *
 * A file's first TypeScript block declares the schema and client its later
 * blocks use: each later block is compiled after it, and may redeclare any of
 * its names. No block is exempt. A block shows a mistake by putting
 * `// @ts-expect-error` above it, so the check also proves each "do not write
 * this" is still refused.
 *
 *   node scripts/skill-check.mjs
 *
 * Exit 1 when anything above does not hold.
 */

import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";
import { PACKAGE_SURFACE_GOLDEN } from "../tests/package/public-surface-golden.mjs";
import {
  assemble,
  entryPaths,
  extractBlocks,
  ROOT,
  syntaxErrors,
} from "./docs-extension-examples.mjs";

const SKILL = join(ROOT, "skills", "viborm");
const CACHE_ROOT = join(ROOT, "node_modules", ".cache");
const TSC = join(ROOT, "node_modules", "typescript-native", "bin", "tsc");

const FENCE = /^\s*```/;
const INLINE_CODE = /`[^`]*`/g;
const LINK = /\]\(\s*<?([^)\s>]+)|^\s*\[[^\]]+\]:\s*<?([^\s>]+)/g;
const ABSOLUTE = /^(?:[a-z][a-z\d+.-]*:|#)/i;
const FRAGMENT = /#.*$/;
// `1.2.3` (never four parts, an IP address), `v1.2`, `v1.x`, `viborm@1`.
const VERSION =
  /(?<![\d.])v?\d+\.\d+\.\d+(?!\.?\d)|\bv\d+\.(?:\d+|x)\b|\bviborm@[\^~]?v?\d[\w.-]*/gi;
const ENTRY = /`(viborm(?:\/[\w-]+)*)`/g;
const SPECIFIER = /^viborm(?:\/|$)/;
const DIAGNOSTIC = /^(.+?)\((\d+),\d+\): error (TS\d+: .*)$/;

const EXPORTS = JSON.parse(
  readFileSync(join(ROOT, "package.json"), "utf8")
).exports;

/** `viborm/pg` → `./pg`, the key of the manifest and of the golden. */
const subpath = (specifier) => `.${specifier.slice("viborm".length)}`;

/** Every Markdown file under `root`, as sorted absolute paths. */
const markdownFiles = (root) =>
  readdirSync(root, { recursive: true })
    .filter((path) => path.endsWith(".md"))
    .map((path) => join(root, path))
    .sort();

/** What the text of one file states wrongly: links, versions, entries. */
export function checkText(source, file, root) {
  const findings = [];
  let fenced = false;
  for (const [index, text] of source.split("\n").entries()) {
    const report = (message) => findings.push({ line: index + 1, message });
    for (const [version] of text.matchAll(VERSION))
      report(`names the version "${version}"`);
    if (FENCE.test(text)) fenced = !fenced;
    if (fenced) continue;
    for (const [, specifier] of text.matchAll(ENTRY))
      if (!Object.hasOwn(EXPORTS, subpath(specifier)))
        report(`"${specifier}" is not a package export`);
    for (const [, inline, reference] of text
      .replaceAll(INLINE_CODE, "")
      .matchAll(LINK)) {
      const link = inline ?? reference;
      if (ABSOLUTE.test(link)) continue;
      const target = resolve(dirname(file), link.replace(FRAGMENT, ""));
      if (!target.startsWith(root + sep))
        report(`link "${link}" leaves the skill`);
      else if (!existsSync(target)) report(`link "${link}" names no file`);
    }
  }
  return findings;
}

/** The `viborm` imports of one block that the public surface does not hold. */
export function checkImports(code) {
  const file = ts.createSourceFile("block.ts", code, ts.ScriptTarget.Latest);
  const findings = [];
  for (const statement of file.statements) {
    const specifier = statement.moduleSpecifier?.text;
    if (specifier === undefined || !SPECIFIER.test(specifier)) continue;
    const line =
      file.getLineAndCharacterOfPosition(statement.getStart(file)).line + 1;
    const surface = PACKAGE_SURFACE_GOLDEN[subpath(specifier)];
    if (!(surface && Object.hasOwn(EXPORTS, subpath(specifier)))) {
      findings.push({
        line,
        message: `"${specifier}" is not a package export`,
      });
      continue;
    }
    const named =
      statement.importClause?.namedBindings ?? statement.exportClause;
    for (const element of named?.elements ?? []) {
      const name = (element.propertyName ?? element.name).text;
      if (!(surface.runtime.includes(name) || surface.typeOnly.includes(name)))
        findings.push({
          line,
          message: `"${specifier}" has no export "${name}"`,
        });
    }
  }
  return findings;
}

/** The compiler's findings on `modules`, a map of relative file name → module text. */
function compile(modules) {
  mkdirSync(CACHE_ROOT, { recursive: true });
  const dir = mkdtempSync(join(CACHE_ROOT, "skill-check-"));
  try {
    const absoluteToName = new Map();
    for (const [name, text] of modules) {
      const full = join(dir, name);
      absoluteToName.set(full, name);
      writeFileSync(full, text);
    }
    const base = join(ROOT, "tsconfig.json");
    const { paths } = JSON.parse(readFileSync(base, "utf8")).compilerOptions;
    const aliases = Object.fromEntries(
      Object.entries(paths).map(([alias, targets]) => [
        alias,
        targets.map((target) => join(ROOT, target)),
      ])
    );
    writeFileSync(
      join(dir, "tsconfig.json"),
      JSON.stringify({
        extends: base,
        compilerOptions: {
          types: ["node"],
          paths: { ...aliases, ...entryPaths() },
        },
        include: [],
        files: [...absoluteToName.keys()],
      })
    );
    const result = spawnSync(
      process.execPath,
      // One checker: four pass the memory ceiling `run-node-safe.mjs` enforces.
      [
        TSC,
        "-p",
        join(dir, "tsconfig.json"),
        "--pretty",
        "false",
        "--checkers",
        "1",
      ],
      { cwd: dir, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }
    );
    const output = `${result.stdout}${result.stderr}`;
    const found = [];
    for (const text of output.split("\n")) {
      const match = DIAGNOSTIC.exec(text);
      if (match === null) continue;
      const [, path, line, message] = match;
      const name = absoluteToName.get(resolve(dir, path));
      found.push({
        name,
        path: resolve(dir, path),
        line: Number(line),
        message,
      });
    }
    // A compiler that failed without naming a block's error checked nothing.
    if (result.status !== 0 && !found.some(({ name }) => name !== undefined))
      throw new Error(
        `The compiler failed outside the skill's blocks:\n${output}`
      );
    return found;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Every finding on the skill at `root`, and how much of it was read. */
export function checkSkill(root = SKILL) {
  const findings = [];
  const placed = new Map();
  const files = markdownFiles(root);
  let count = 0;
  for (const file of files) {
    const source = readFileSync(file, "utf8");
    const report = (found) => findings.push({ file, ...found });
    for (const found of checkText(source, file, root)) report(found);
    const blocks = extractBlocks(source);
    count += blocks.length;
    for (const [index, block] of blocks.entries()) {
      const at = ({ line, message }) =>
        report({ line: block.line + line - 1, message });
      for (const found of checkImports(block.code)) at(found);
      const { text, offset } = assemble(
        index === 0 ? "" : blocks[0].code,
        block.code
      );
      // The compiler stops at a file it cannot parse, so such a block is
      // reported here and kept from it, and so are the blocks compiled after it.
      const unparsed = syntaxErrors(block.code);
      for (const { line, code, message } of unparsed)
        at({ line, message: `${code}: ${message}` });
      if (unparsed.length > 0) {
        if (index === 0) break;
        continue;
      }
      placed.set(`${files.indexOf(file)}_${index}.ts`, {
        file,
        index,
        text,
        offset,
        at,
      });
    }
  }
  if (placed.size > 0) {
    const diagnostics = compile(
      new Map([...placed].map(([name, { text }]) => [name, text]))
    );
    // Track errors already reported on each file's preamble (block 0) so we
    // don't duplicate them on follow-up blocks, while NEVER silently dropping
    // a diagnostic that only appears inside an assembled follow-up preamble.
    const blockZeroMessages = new Map();
    for (const { name, message } of diagnostics) {
      const block = name !== undefined ? placed.get(name) : undefined;
      if (block?.index === 0) {
        const set = blockZeroMessages.get(block.file) ?? new Set();
        set.add(message);
        blockZeroMessages.set(block.file, set);
      }
    }
    for (const { name, line, message } of diagnostics) {
      const block = name !== undefined ? placed.get(name) : undefined;
      if (block === undefined) continue;
      if (line > block.offset) {
        block.at({ line: line - block.offset, message });
      } else if (!blockZeroMessages.get(block.file)?.has(message)) {
        block.at({ line: 1, message: `(preamble) ${message}` });
      }
    }
  }
  return { findings, files: files.length, blocks: count };
}

function main() {
  const { findings, files, blocks } = checkSkill();
  for (const { file, line, message } of findings)
    console.log(`${relative(ROOT, file)}:${line} ${message}`);
  console.log(`${files} files, ${blocks} blocks, ${findings.length} findings`);
  if (findings.length > 0) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main();
