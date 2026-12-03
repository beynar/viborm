import type { Schema } from "@client/types";
import { renderVibormSchema, type VibormSchemaOptions } from "@src/better-auth";
import { s } from "@src/index";
import type { BetterAuthOptions } from "better-auth";
import { getAuthTables } from "better-auth/db";

const schemaCache = new Map<string, Schema>();
const COMMENT_LINES = /^\/\/[^\n]*\n+/gm;
const VIBORM_IMPORT = /^import\s+\{[^}]+\}\s+from\s+"viborm";\s*$/m;
const EXPORT_CONST = /^export\s+const\s+/gm;

/**
 * Evaluate `renderVibormSchema` output in memory against VibORM's `s` builder.
 * Mirrors what `@better-auth/cli` writes on disk without creating temp files.
 */
export function buildAuthSchema(
  options: BetterAuthOptions,
  schemaOptions?: VibormSchemaOptions
): Schema {
  const tables = getAuthTables(options);
  const code = renderVibormSchema(tables, {
    numericIds: options.advanced?.database?.generateId === "serial",
    ...schemaOptions,
  });
  let cached = schemaCache.get(code);
  if (!cached) {
    const exportName = schemaOptions?.exportName ?? "authSchema";
    const stripped = code
      .replace(COMMENT_LINES, "")
      .replace(VIBORM_IMPORT, "")
      .replace(EXPORT_CONST, "const ");
    const evaluate = new Function("s", `${stripped}\nreturn ${exportName};`);
    cached = evaluate(s) as Schema;
    schemaCache.set(code, cached);
  }
  return cached;
}
