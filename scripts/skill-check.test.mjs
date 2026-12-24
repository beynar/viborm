import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import test from "node:test";
import { checkImports, checkSkill, checkText } from "./skill-check.mjs";

const FENCE = "```";
const block = (...lines) => [`${FENCE}ts`, ...lines, FENCE].join("\n");
const messages = (found) => found.map(({ message }) => message);

/** Write `files` as a skill, and give its root to `body`. */
const withSkill = (files, body) => {
  const root = mkdtempSync(join(tmpdir(), "viborm-skill-"));
  try {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    }
    return body(root);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
};

test("the skill the package ships has no finding", () => {
  const { findings, blocks } = checkSkill();
  assert.deepEqual(findings, []);
  assert.ok(blocks > 0);
});

test("a relative link must name a file inside the skill", () => {
  const page = [
    "[ok](./references/a.md) [part](references/a.md#part) [top](#top)",
    "[site](https://example.com/x.md) `[code](gone.md)`",
    "[broken](references/gone.md)",
    "[outside](../../README.md)",
    "[later]: references/later.md",
    FENCE,
    "[fenced](gone.md)",
    FENCE,
  ].join("\n");
  withSkill(
    { "SKILL.md": page, "references/a.md": "[up](../SKILL.md)" },
    (root) => {
      assert.deepEqual(checkText(page, join(root, "SKILL.md"), root), [
        { line: 3, message: 'link "references/gone.md" names no file' },
        { line: 4, message: 'link "../../README.md" leaves the skill' },
        { line: 5, message: 'link "references/later.md" names no file' },
      ]);
      const nested = join(root, "references/a.md");
      assert.deepEqual(checkText("[up](../SKILL.md)", nested, root), []);
    }
  );
});

test("no text names a version, in prose or in a block", () => {
  const read = (text) => messages(checkText(text, "/skill/SKILL.md", "/skill"));
  assert.deepEqual(read("Since 1.20.1, and v2.0.0-rc.1."), [
    'names the version "1.20.1"',
    'names the version "v2.0.0"',
  ]);
  assert.deepEqual(read("In v1.4 and v1.x: npm i viborm@^1"), [
    'names the version "v1.4"',
    'names the version "v1.x"',
    'names the version "viborm@^1"',
  ]);
  assert.deepEqual(read(block("// new in 1.20.0")), [
    'names the version "1.20.0"',
  ]);
  assert.deepEqual(
    read("127.0.0.1:5432, s.decimal(10.25), Migration V1, npm i viborm"),
    []
  );
});

test("an entry named in the text must be a package export", () => {
  const read = (text) => messages(checkText(text, "/skill/SKILL.md", "/skill"));
  assert.deepEqual(
    read("Import from `viborm`, `viborm/pg` or `viborm/nope`."),
    ['"viborm/nope" is not a package export']
  );
});

test("an import must name an export of the public surface", () => {
  const code = [
    'import { s, type InferModel, column as c } from "viborm";',
    "import {",
    "  createClient,",
    '} from "viborm/prisma";',
    'import { Pool } from "pg";',
    'import { s as schema } from "viborm";',
    'export { model } from "viborm";',
  ].join("\n");
  assert.deepEqual(checkImports(code), [
    { line: 1, message: '"viborm" has no export "InferModel"' },
    { line: 1, message: '"viborm" has no export "column"' },
    { line: 2, message: '"viborm/prisma" is not a package export' },
    { line: 7, message: '"viborm" has no export "model"' },
  ]);
});

test("each block type-checks after the first block of its file", () => {
  const schema = block(
    'import { s } from "viborm";',
    "const user = s.model({ id: s.string().id() });"
  );
  const files = {
    "SKILL.md": [
      schema, // lines 1-4
      block("const user = 1;", "user.toFixed();"), // may redeclare a name
      block(
        "// @ts-expect-error a relation has no optional()",
        "s.toOne(() => user).optional();"
      ),
      block("s.toOne(() => user).optional();"), // line 14
      block("// @ts-expect-error nothing is wrong here", "s.string();"), // line 17
      block("const broken = ;"), // line 21
    ].join("\n"),
    "references/a.md": block("s.string();"), // `s` belongs to the other file
    // Nothing can compile after a first block that does not parse.
    "references/b.md": [block("const b = ;"), block("b.gone();")].join("\n"),
  };
  const found = withSkill(files, (root) =>
    checkSkill(root).findings.map(
      ({ file, line, message }) =>
        `${relative(root, file)}:${line} ${message.split(":")[0]}`
    )
  );
  assert.deepEqual(found.sort(), [
    "SKILL.md:14 TS2339",
    "SKILL.md:17 TS2578",
    "SKILL.md:21 TS1109",
    "references/a.md:2 TS2304",
    "references/b.md:2 TS1109",
  ]);
});

test("diagnostics emitted only inside a follow-up block's assembled preamble are reported", () => {
  const files = {
    "SKILL.md": [
      block(
        "const getY = () => y;",
        "const y = x;",
        "const x = 1;",
        "void getY();"
      ),
      // Redeclaring `x` causes `preambleFor` to drop `y` and `x` while keeping
      // `getY`, producing a TS2304 diagnostic inside lines 1..offset that does
      // not occur when compiling block 0 on its own.
      block("const x = 2;", "void x;"),
    ].join("\n"),
  };
  const found = withSkill(files, (root) => checkSkill(root).findings);
  assert.ok(
    found.some(
      ({ message }) =>
        message.startsWith("(preamble) ") && message.includes("TS2304")
    ),
    `expected preamble TS2304 finding, got ${JSON.stringify(found)}`
  );
});
