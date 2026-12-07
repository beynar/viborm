import { FeatureNotSupportedError, QueryError, VibORMErrorCode } from "@errors";
import { type Sql, sql } from "@sql";
import { createIdentifierQuoter } from "../../../../sql/identifiers";
import type {
  FulltextMatchContext,
  FulltextSearchMode,
} from "../../../database-adapter";
import type { PostgresFulltextEngine } from "./types";

const quoteIdent = createIdentifierQuoter('"');
const WHITESPACE_SPLIT = /\s+/;
const KEY_FIELD_RE = /key_field\s*=/i;

export interface ParadeDbFulltextOptions {
  /** Primary key column name registered as `key_field` on the BM25 index (defaults to `"id"`). */
  readonly keyField?: string | undefined;
}

/**
 * Quote a literal token for Tantivy/ParadeDB query syntax. Wrapping in double
 * quotes and escaping `\` and `"` neutralizes every Tantivy operator AND
 * boolean keyword (`AND`, `OR`, `NOT`, `IN`) so arbitrary user text cannot
 * break parsing.
 */
function escapeParadeDbQuoted(text: string): string {
  return `"${text.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function formatParadeDbQuery(query: string, mode: FulltextSearchMode): string {
  const trimmed = query.trim();
  if (trimmed.length === 0) return '""';
  if (mode === "phrase") {
    return escapeParadeDbQuoted(trimmed);
  }
  if (mode === "websearch") {
    const tokens = trimmed.match(/-?"[^"]*"|\S+/g) ?? [];
    const parts: string[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const raw = tokens[i]!;
      if (raw === "OR") {
        if (
          parts.length > 0 &&
          i + 1 < tokens.length &&
          parts.at(-1) !== "OR"
        ) {
          parts.push("OR");
        }
        continue;
      }
      const negated = raw.startsWith("-") && raw.length > 1;
      const body = negated ? raw.slice(1) : raw;
      const unwrapped =
        body.startsWith('"') && body.endsWith('"') && body.length >= 2
          ? body.slice(1, -1)
          : body;
      if (unwrapped.trim().length === 0) continue;
      const quoted = escapeParadeDbQuoted(unwrapped);
      parts.push(negated ? `-${quoted}` : quoted);
    }
    if (parts.length === 0) return '""';
    if (parts.at(-1) === "OR") parts.pop();
    return parts.join(" ");
  }
  // plain: quote every token so Tantivy operators & keywords cannot be injected
  return trimmed
    .split(WHITESPACE_SPLIT)
    .filter((t) => t.length > 0)
    .map(escapeParadeDbQuoted)
    .join(" AND ");
}

/**
 * ParadeDB `pg_search` BM25 full-text engine.
 *
 * Uses `USING bm25 ("<keyField>", "<col>", ...) WITH (key_field='<keyField>')`,
 * the `@@@` BM25 match operator, and `paradedb.score(<alias>."<keyField>")`
 * (higher-is-better).
 */
export function paradeDbFulltext(
  options?: ParadeDbFulltextOptions
): PostgresFulltextEngine {
  const keyField = options?.keyField ?? "id";
  const quotedKey = quoteIdent(keyField);

  const buildMatch = (ctx: FulltextMatchContext): Sql => {
    const formatted = formatParadeDbQuery(ctx.query, ctx.mode);
    if (ctx.columns.length === 1) {
      return sql`(${ctx.columns[0]!.column} @@@ ${formatted})`;
    }
    return sql`(${sql.join(
      ctx.columns.map((c) => sql`(${c.column} @@@ ${formatted})`),
      " OR "
    )})`;
  };

  return Object.freeze<PostgresFulltextEngine>({
    engineId: "pg-paradedb",
    requiresBaseTableCtid: true,
    requiredExtensions: [{ name: "pg_search" }],
    match(ctx: FulltextMatchContext): Sql {
      return buildMatch(ctx);
    },
    score(ctx: FulltextMatchContext) {
      if (ctx.isView) {
        throw new FeatureNotSupportedError(
          "fulltext",
          "paradedb.score",
          `ParadeDB BM25 scoring requires a physical indexed base table; view "${ctx.tableName}" is unsupported.`
        );
      }
      const keyRef = sql.raw(`${quoteIdent(ctx.tableAlias)}.${quotedKey}`);
      return {
        expr: sql`paradedb.score(${keyRef})::double precision`,
        direction: "desc" as const,
        match: buildMatch(ctx),
      };
    },
    migration: {
      accessMethod: "bm25",
      requiredExtensions: [{ name: "pg_search" }],
      createIndex(ctx) {
        if (ctx.columns.length === 0) {
          throw new QueryError(
            `ParadeDB BM25 index "${ctx.indexName}" requires at least one column.`,
            { code: VibORMErrorCode.INVALID_INPUT }
          );
        }
        const indexName = ctx.quoteIdentifier(ctx.indexName);
        const allCols = ctx.columns.includes(keyField)
          ? ctx.columns
          : [keyField, ...ctx.columns];
        const colList = allCols.map((c) => ctx.quoteIdentifier(c)).join(", ");
        const whereClause = ctx.where ? ` WHERE ${ctx.where}` : "";
        return `CREATE INDEX ${indexName} ON ${ctx.tableRef} USING bm25 (${colList}) WITH (key_field=${ctx.escapeValue(keyField)})${whereClause}`;
      },
      introspectIndex(row) {
        if (row.accessMethod !== "bm25") return undefined;
        // Distinguish ParadeDB (`key_field=...`) from Timescale `pg_textsearch`.
        if (!(row.indexDef && KEY_FIELD_RE.test(row.indexDef))) {
          return undefined;
        }
        const indexedCols = row.columns.filter((c) => c !== keyField);
        return {
          columns: indexedCols.length > 0 ? indexedCols : [...row.columns],
        };
      },
    },
  });
}
