import { QueryError, VibORMErrorCode } from "@errors";
import { type Sql, sql } from "@sql";
import { derivedIdentifierName } from "../../../../sql/derived-identifier";
import type {
  FulltextMatchContext,
  FulltextSearchMode,
} from "../../../database-adapter";
import { assertPgTextConfig, pgRegclassLiteral } from "./tsvector-helpers";
import type { PostgresFulltextEngine } from "./types";

export interface PgTextSearchFulltextOptions {
  readonly defaultLanguage?: string | undefined;
  readonly k1?: number | undefined;
  readonly b?: number | undefined;
}

const PG_TEXTSEARCH_INDEX_RE =
  /USING\s+bm25\s*\(\s*("(?:[^"]|"")+"|[a-zA-Z_][a-zA-Z0-9_$]*)\s*\)(?:[\s\S]*?text_config\s*=\s*(?:'([^']+)'|([a-zA-Z_][a-zA-Z0-9_.]*)))?/i;
const KEY_FIELD_RE = /key_field\s*=/i;

function unquotePgIdentifier(token: string): string {
  return token.startsWith('"') && token.endsWith('"')
    ? token.slice(1, -1).replaceAll('""', '"')
    : token;
}

function formatBm25QueryText(query: string, mode: FulltextSearchMode): string {
  const trimmed = query.trim();
  if (trimmed.length === 0) return "";
  if (mode === "phrase") {
    return `"${trimmed.replace(/"/g, "")}"`;
  }
  return trimmed;
}

/**
 * Timescale `pg_textsearch` BM25 full-text engine.
 *
 * Uses `USING bm25 ("<col>") WITH (text_config='<lang>')` and the `<@>`
 * BM25 distance operator (negated in L7 so `_relevance` is always
 * higher-is-better across all engines).
 */
export function pgTextSearchFulltext(
  options?: PgTextSearchFulltextOptions
): PostgresFulltextEngine {
  const defaultLanguage = assertPgTextConfig(
    options?.defaultLanguage ?? "english"
  );
  const k1 = options?.k1;
  const b = options?.b;
  if (k1 !== undefined && (!Number.isFinite(k1) || k1 <= 0)) {
    throw new QueryError(
      `pg_textsearch BM25 option "k1" must be a finite number > 0 (got ${String(k1)}).`,
      { code: VibORMErrorCode.INVALID_INPUT, meta: { k1 } }
    );
  }
  if (b !== undefined && (!Number.isFinite(b) || b < 0 || b > 1)) {
    throw new QueryError(
      `pg_textsearch BM25 option "b" must be a finite number in [0, 1] (got ${String(b)}).`,
      { code: VibORMErrorCode.INVALID_INPUT, meta: { b } }
    );
  }

  const indexRegclassSql = (
    ctx: FulltextMatchContext,
    fieldName: string
  ): Sql => {
    const indexName = derivedIdentifierName(
      ctx.indexName ?? `${ctx.tableName}_${fieldName}_idx`
    );
    return pgRegclassLiteral(ctx.namespace, indexName);
  };

  return Object.freeze<PostgresFulltextEngine>({
    engineId: "pg-textsearch",
    requiredExtensions: [{ name: "pg_textsearch" }],
    match(ctx: FulltextMatchContext): Sql {
      if (ctx.columns.length !== 1) {
        throw new QueryError(
          "pg_textsearch BM25 search requires a single indexed column (use a .generated() column to combine fields).",
          {
            code: VibORMErrorCode.INVALID_INPUT,
            meta: { columns: ctx.columns.map((c) => c.fieldName) },
          }
        );
      }
      const col = ctx.columns[0]!;
      const q = formatBm25QueryText(ctx.query, ctx.mode);
      const idx = indexRegclassSql(ctx, col.fieldName);
      return sql`((${col.column} <@> to_bm25query(${q}, ${idx})) < 0)`;
    },
    score(ctx: FulltextMatchContext) {
      if (ctx.columns.length !== 1) {
        throw new QueryError(
          "pg_textsearch BM25 relevance scoring requires a single indexed column (use a .generated() column to combine fields).",
          {
            code: VibORMErrorCode.INVALID_INPUT,
            meta: { columns: ctx.columns.map((c) => c.fieldName) },
          }
        );
      }
      const col = ctx.columns[0]!;
      const q = formatBm25QueryText(ctx.query, ctx.mode);
      const idx = indexRegclassSql(ctx, col.fieldName);
      const distance = sql`(${col.column} <@> to_bm25query(${q}, ${idx}))`;
      // pg_textsearch `<@>` returns negative BM25 scores (more negative = better);
      // order by the bare `<@>` ascending so PostgreSQL can plan a `bm25` Index
      // Scan, and negate only in `expr` so `_relevance` is higher-is-better.
      return {
        expr: sql`(-(${distance}))::double precision`,
        orderExpr: distance,
        orderDirection: "asc" as const,
        direction: "desc" as const,
        match: sql`(${distance} < 0)`,
      };
    },
    migration: {
      accessMethod: "bm25",
      defaultLanguage,
      requiredExtensions: [{ name: "pg_textsearch" }],
      createIndex(ctx) {
        if (ctx.columns.length !== 1) {
          throw new QueryError(
            `pg_textsearch BM25 index "${ctx.indexName}" supports a single column per index.`,
            {
              code: VibORMErrorCode.INVALID_INPUT,
              meta: { indexName: ctx.indexName, columns: [...ctx.columns] },
            }
          );
        }
        const lang = assertPgTextConfig(ctx.language ?? defaultLanguage);
        const indexName = ctx.quoteIdentifier(ctx.indexName);
        const col = ctx.quoteIdentifier(ctx.columns[0]!);
        const withParts = [`text_config=${ctx.escapeValue(lang)}`];
        if (k1 !== undefined) withParts.push(`k1=${k1}`);
        if (b !== undefined) withParts.push(`b=${b}`);
        const whereClause = ctx.where ? ` WHERE ${ctx.where}` : "";
        return `CREATE INDEX ${indexName} ON ${ctx.tableRef} USING bm25 (${col}) WITH (${withParts.join(", ")})${whereClause}`;
      },
      introspectIndex(row) {
        if (row.accessMethod !== "bm25") return undefined;
        if (!row.indexDef) return undefined;
        // ParadeDB also uses access method `bm25`, distinguished by `key_field`.
        if (KEY_FIELD_RE.test(row.indexDef)) return undefined;
        const match = PG_TEXTSEARCH_INDEX_RE.exec(row.indexDef);
        if (!match) {
          return row.columns.length === 1
            ? { columns: [...row.columns] }
            : undefined;
        }
        const rawLang = match[2] ?? match[3];
        const lowerLang = rawLang?.toLowerCase();
        const language = lowerLang?.startsWith("pg_catalog.")
          ? lowerLang.slice("pg_catalog.".length)
          : lowerLang;
        return {
          columns: [unquotePgIdentifier(match[1]!)],
          ...(language ? { language } : {}),
        };
      },
    },
  });
}
