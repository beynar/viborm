import { QueryError, VibORMErrorCode } from "@errors";
import { type Sql, sql } from "@sql";
import type {
  FulltextColumnRef,
  FulltextMatchContext,
  FulltextSearchMode,
} from "../../../database-adapter";
import type { PostgresFulltextEngine } from "./types";

const PG_REGCONFIG_RE = /^[a-zA-Z_][a-zA-Z0-9_]*(?:\.[a-zA-Z_][a-zA-Z0-9_]*)?$/;

export function assertPgTextConfig(language: string): string {
  if (!PG_REGCONFIG_RE.test(language)) {
    throw new QueryError(
      `Invalid PostgreSQL text search configuration "${language}".`,
      { code: VibORMErrorCode.INVALID_INPUT, meta: { language } }
    );
  }
  return language;
}

export function pgTsQuery(
  query: string,
  mode: FulltextSearchMode,
  language: string
): Sql {
  const cfg = assertPgTextConfig(language);
  const fn =
    mode === "websearch"
      ? "websearch_to_tsquery"
      : mode === "phrase"
        ? "phraseto_tsquery"
        : "plainto_tsquery";
  return sql`${sql.raw(fn)}(${cfg}::regconfig, ${query})`;
}

export function pgColumnTsVector(
  col: FulltextColumnRef,
  language: string
): Sql {
  if (col.isPrecomputedTsvector) return col.column;
  const cfg = assertPgTextConfig(language);
  return sql`to_tsvector(${cfg}::regconfig, COALESCE(${col.column}, ''))`;
}

function combinedTsVector(
  columns: readonly FulltextColumnRef[],
  language: string
): Sql {
  if (columns.length === 1) return pgColumnTsVector(columns[0]!, language);
  return sql.join(
    columns.map((c) => pgColumnTsVector(c, language)),
    " || "
  );
}

const PG_TSVECTOR_EXPR_INDEX_RE =
  /USING\s+gin\s*\(\s*\(?\s*to_tsvector\s*\(\s*'([^']+)'::regconfig\s*,\s*(?:COALESCE\s*\(\s*)?"?([a-zA-Z_][a-zA-Z0-9_]*)"?/i;

export interface TsvectorFulltextOptions {
  readonly defaultLanguage?: string | undefined;
}

/**
 * Default PostgreSQL full-text engine using built-in `tsvector` + `GIN`.
 *
 * Works with zero extensions, automatically taking advantage of precomputed
 * `.generated(..., { stored: true })` `PG.STRING.TSVECTOR` columns without
 * re-parsing `to_tsvector()` at query time.
 */
export function tsvectorFulltext(
  options?: TsvectorFulltextOptions
): PostgresFulltextEngine {
  const defaultLanguage = assertPgTextConfig(
    options?.defaultLanguage ?? "simple"
  );

  return Object.freeze<PostgresFulltextEngine>({
    engineId: "pg-tsvector",
    requiredExtensions: [],
    match(ctx: FulltextMatchContext): Sql {
      const lang = assertPgTextConfig(ctx.language ?? defaultLanguage);
      const tsv = combinedTsVector(ctx.columns, lang);
      const tsq = pgTsQuery(ctx.query, ctx.mode, lang);
      return sql`(${tsv} @@ ${tsq})`;
    },
    score(ctx: FulltextMatchContext) {
      const lang = assertPgTextConfig(ctx.language ?? defaultLanguage);
      const tsv = combinedTsVector(ctx.columns, lang);
      const tsq = pgTsQuery(ctx.query, ctx.mode, lang);
      return {
        expr: sql`ts_rank_cd(${tsv}, ${tsq})::double precision`,
        direction: "desc" as const,
        match: sql`(${tsv} @@ ${tsq})`,
      };
    },
    migration: {
      accessMethod: "gin",
      defaultLanguage,
      requiredExtensions: [],
      createIndex(ctx) {
        const lang = assertPgTextConfig(ctx.language ?? defaultLanguage);
        const indexName = ctx.quoteIdentifier(ctx.indexName);
        const exprs = ctx.columns.map((col, idx) => {
          const quoted = ctx.quoteIdentifier(col);
          return ctx.columnIsTsvector[idx]
            ? quoted
            : `(to_tsvector(${ctx.escapeValue(lang)}::regconfig, COALESCE(${quoted}, '')))`;
        });
        const exprList =
          exprs.length === 1 && !ctx.columnIsTsvector[0]
            ? exprs[0]!
            : exprs.length === 1
              ? exprs[0]!
              : `(${ctx.columns
                  .map((col, idx) => {
                    const quoted = ctx.quoteIdentifier(col);
                    return ctx.columnIsTsvector[idx]
                      ? quoted
                      : `to_tsvector(${ctx.escapeValue(lang)}::regconfig, COALESCE(${quoted}, ''))`;
                  })
                  .join(" || ")})`;
        const whereClause = ctx.where ? ` WHERE ${ctx.where}` : "";
        return `CREATE INDEX ${indexName} ON ${ctx.tableRef} USING gin (${exprList})${whereClause}`;
      },
      introspectIndex(row) {
        if (row.accessMethod !== "gin") return undefined;
        if (!row.indexDef) return undefined;
        const match = PG_TSVECTOR_EXPR_INDEX_RE.exec(row.indexDef);
        if (!match) return undefined;
        return {
          columns: [match[2]!],
          language: match[1]!,
        };
      },
    },
  });
}
