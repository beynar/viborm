import { type Sql, sql } from "@sql";
import type {
  FulltextColumnRef,
  FulltextMatchContext,
} from "../../../database-adapter";
import {
  assertPgTextConfig,
  pgColumnTsVector,
  pgTsQuery,
} from "./tsvector-helpers";
import type { PostgresFulltextEngine } from "./types";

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

const PG_GIN_BODY_RE = /USING\s+gin\s*\(([\s\S]+)\)(?:\s+WHERE\s+[\s\S]+)?$/i;
const PG_TSVECTOR_TERM_RE =
  /to_tsvector\s*\(\s*'([^']+)'::regconfig\s*,\s*(?:COALESCE\s*\(\s*)?("(?:[^"]|"")+"|[a-zA-Z_][a-zA-Z0-9_$]*)/gi;

function unquotePgIdentifier(token: string): string {
  return token.startsWith('"') && token.endsWith('"')
    ? token.slice(1, -1).replaceAll('""', '"')
    : token;
}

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
        const bodyMatch = PG_GIN_BODY_RE.exec(row.indexDef);
        if (!bodyMatch) return undefined;
        const body = bodyMatch[1]!;
        const columns: string[] = [];
        let language: string | undefined;
        for (const match of body.matchAll(PG_TSVECTOR_TERM_RE)) {
          if (language === undefined) language = match[1]!;
          columns.push(unquotePgIdentifier(match[2]!));
        }
        if (columns.length === 0) return undefined;
        return {
          columns,
          ...(language !== undefined ? { language } : {}),
        };
      },
    },
  });
}
