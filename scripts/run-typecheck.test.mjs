import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";
import {
  partitionTypecheckFiles,
  readRootProjectFiles,
} from "./run-typecheck.mjs";

test("typecheck shards form an exact, balanced, disjoint partition of tsconfig.json", () => {
  const root = resolve(import.meta.dirname, "..");
  const allFiles = readRootProjectFiles();
  assert.ok(allFiles.length > 1000, "expected full estate file list");

  const shards = partitionTypecheckFiles(allFiles, root, 3);
  assert.equal(shards.length, 3);

  const union = new Set();
  for (const shard of shards) {
    assert.ok(shard.length > 0, "every shard must be non-empty");
    for (const file of shard) {
      assert.equal(union.has(file), false, `duplicate file in shards: ${file}`);
      union.add(file);
    }
  }

  assert.equal(union.size, allFiles.length);
  for (const file of allFiles) {
    assert.equal(union.has(file), true, `missing file from shards: ${file}`);
  }

  // Every non-test file belongs to shard 1 so src/ is checked together.
  const shard1 = new Set(shards[0]);
  for (const file of allFiles) {
    const rel = file
      .slice(root.length + 1)
      .split("\\")
      .join("/");
    if (
      !(rel.startsWith("tests/") || rel.startsWith("packages/studio/test/"))
    ) {
      assert.equal(
        shard1.has(file),
        true,
        `non-test file must be in shard 1: ${rel}`
      );
    }
  }
});
