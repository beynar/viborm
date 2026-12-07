import { QueryError, VibORMErrorCode } from "@errors";
import { type Sql, sql } from "@sql";
import { createIdentifierQuoter } from "../../../../sql/identifiers";
import type {
  FulltextMatchContext,
  FulltextSearchMode,
} from "../../../database-adapter";
import type { PostgresFulltextEngine } from "./types";

const quoteIdent = createIdentifierQuoter('"');

export interface ParadeDbFulltextOptions {
  /** Primary key column name registered as `key_field` on the BM25 index (defaults to `"id"`). */
  readonly keyField?: string | undefined;
}

/** Escape special Tantivy/ParadeDB query syntax characters for plain/phrase searches. */
function escapeParadeDbTerm(term: string): string {
  return term.replace(/([+\-&|!(){}[\]^"~*?:\\/])/g, "\\$1");
}

function formatParadeDbQuery(
  query: string,
  mode: FulltextSearchMode
): string {
  const trimmed = query.trim();
  if (trimmed.length === 0) return "";
  if (mode === "phrase") {
    return `"${trimmed.replace(/["\\]/g, "\\$&")}"`;
  }
  if (mode === "websearch") {
    const tokens = trimmed.match(/"[^"]*"|\S+/g) ?? [];
    const parts: string[] = [];
    for (const raw of tokens) {
      if (raw.toUpperCase() === "OR") {
        parts.push("OR");
      } else if (raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2) {
        const inner = raw.slice(1, -1).replace(/["\\]/g, "\\$&");
        parts.push(`"${inner}"`);
      } else if (raw.startsWith("-") && raw.length > 1) {
        parts.push(`-${escapeParadeDbTerm(raw.slice(1))}`);
      } else {
        parts.push(escapeParadeDbTerm(raw));
      }
    }
    return parts.join(" ");
  }
  // plain: escape every token so Tantivy operators cannot be injected
  return trimmed
    .split(/\s+/)
    .filter((t) => t.length > 0)
    .map(escapeParadeDbTerm)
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
    requiredExtensions: [{ name: "pg_search" }],
    match(ctx: FulltextMatchContext): Sql {
      return buildMatch(ctx);
    },
    score(ctx: FulltextMatchContext) {
      const keyRef = sql.raw(`${quoteIdent(ctx.tableAlias)}.${quotedKey}`);
      return {
        expr: sql`paradedb.score(${keyRef})::double precision`,
        direction: "desc" as const,
        match: buildMatch(ctx),
      };
    },
    migration: {
      accessMethod: "bm25",
      defaultLanguage: "english",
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
        const indexedCols = row.columns.filter((c) => c !== keyField);
        return {
          columns: indexedCols.length > 0 ? indexedCols : [...row.columns],
        };
      },
    },
  });
}
