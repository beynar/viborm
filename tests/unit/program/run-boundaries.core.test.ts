/**
 * What `viborm/program/run` carries: codecs, and nothing a schema, an engine or
 * a database client would bring with it.
 */
import { readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import ts from "typescript";
import { expect, test } from "vitest";

const SRC = resolve(import.meta.dirname, "../../../src");

/** The modules `entry` runs, its value imports followed to the end. */
function modulesOf(entry: string): string[] {
  const seen = new Set([entry]);
  for (const file of seen) {
    const { outputText } = ts.transpileModule(readFileSync(file, "utf8"), {
      compilerOptions: {
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ESNext,
      },
    });
    for (const { fileName } of ts.preProcessFile(outputText).importedFiles)
      seen.add(
        `${fileName.startsWith(".") ? join(dirname(file), fileName) : join(SRC, fileName.replace("@", ""))}.ts`
      );
  }
  return [...seen].map((file) => relative(SRC, file)).sort();
}

test("the runner carries codec leaves alone", () => {
  // Exact on purpose: a package, a Node module, `@errors`, a schema, a driver,
  // an adapter or the engine would each be a line more, or a file not found.
  expect(modulesOf(join(SRC, "program/run-entry.ts"))).toEqual([
    "adapters/shared/array-literal.ts",
    "adapters/shared/assertion-sentinel.ts",
    "adapters/shared/condition-holds.ts",
    "adapters/shared/wire-encode.ts",
    "adapters/shared/wire-text.ts",
    "program/error.ts",
    "program/run-entry.ts",
    "program/run.ts",
    "program/send.ts",
    "query-engine/raptor3/shared/decimal-result.ts",
    "query-engine/raptor3/shared/decoder.ts",
    "query-engine/raptor3/shared/gated-decoder.ts",
    "query-engine/result-aliases.ts",
    "validation/primitives/binary-shapes.ts",
    "validation/primitives/datetime-physical-codec.ts",
    "validation/primitives/datetime-values.ts",
    "validation/primitives/decimal-codec.ts",
    "validation/primitives/decimal-value.ts",
    "validation/primitives/geo-point-core.ts",
    "validation/primitives/geo-values.ts",
    "validation/primitives/id-codec.ts",
    "validation/primitives/id-formats-core.ts",
    "validation/primitives/iso-core.ts",
    "validation/primitives/json-core.ts",
    "validation/primitives/result.ts",
    "validation/relations/recurrence-core.ts",
    "validation/value-guards.ts",
  ]);
});

test("the program store carries codec leaves and store modules alone", () => {
  expect(modulesOf(join(SRC, "program/store-entry.ts"))).toEqual([
    "adapters/shared/array-literal.ts",
    "adapters/shared/assertion-sentinel.ts",
    "adapters/shared/condition-holds.ts",
    "adapters/shared/wire-encode.ts",
    "adapters/shared/wire-text.ts",
    "program/error.ts",
    "program/run.ts",
    "program/send.ts",
    "program/store-cache.ts",
    "program/store-codec.ts",
    "program/store-entry.ts",
    "program/store-sql.ts",
    "program/store-validate.ts",
    "program/stored.ts",
    "query-engine/raptor3/shared/decimal-result.ts",
    "query-engine/raptor3/shared/decoder.ts",
    "query-engine/raptor3/shared/gated-decoder.ts",
    "query-engine/result-aliases.ts",
    "validation/primitives/binary-shapes.ts",
    "validation/primitives/datetime-physical-codec.ts",
    "validation/primitives/datetime-values.ts",
    "validation/primitives/decimal-codec.ts",
    "validation/primitives/decimal-value.ts",
    "validation/primitives/geo-point-core.ts",
    "validation/primitives/geo-values.ts",
    "validation/primitives/id-codec.ts",
    "validation/primitives/id-formats-core.ts",
    "validation/primitives/iso-core.ts",
    "validation/primitives/json-core.ts",
    "validation/primitives/result.ts",
    "validation/relations/recurrence-core.ts",
    "validation/value-guards.ts",
  ]);
});
