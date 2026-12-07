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
const PG_TSVECTOR_TERM_EXACT_RE =
  /^to_tsvector\s*\(\s*'([^']+)'::regconfig\s*,\s*(?:COALESCE\s*\(\s*)?("(?:[^"]|"")+"|[a-zA-Z_][a-zA-Z0-9_$]*)(?:\s*,\s*''(?:::[a-zA-Z_ ]+)?\s*\))?\s*\)$/i;
const PG_BARE_IDENT_RE = /^("(?:[^"]|"")+"|[a-zA-Z_][a-zA-Z0-9_$]*)$/;

function unquotePgIdentifier(token: string): string {
  return token.startsWith('"') && token.endsWith('"')
    ? token.slice(1, -1).replaceAll('""', '"')
    : token;
}

function stripOuterParens(input: string): string {
  let s = input.trim();
  while (s.startsWith("(") && s.endsWith(")")) {
    let depth = 0;
    let inSingle = false;
    let inDouble = false;
    let wrapsWhole = true;
    for (let i = 0; i < s.length; i++) {
      const ch = s[i]!;
      const next = s[i + 1];
      if (inSingle) {
        if (ch === "'" && next === "'") i++;
        else if (ch === "'") inSingle = false;
        continue;
      }
      if (inDouble) {
        if (ch === '"' && next === '"') i++;
        else if (ch === '"') inDouble = false;
        continue;
      }
      if (ch === "'") inSingle = true;
      else if (ch === '"') inDouble = true;
      else if (ch === "(") depth++;
      else if (ch === ")") {
        depth--;
        if (depth === 0 && i < s.length - 1) {
          wrapsWhole = false;
          break;
        }
      }
    }
    if (!wrapsWhole) break;
    s = s.slice(1, -1).trim();
  }
  return s;
}

function splitTopLevelConcat(expr: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let start = 0;
  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i]!;
    const next = expr[i + 1];
    if (inSingle) {
      if (ch === "'" && next === "'") i++;
      else if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if (ch === '"' && next === '"') i++;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (ch === "'") inSingle = true;
    else if (ch === '"') inDouble = true;
    else if (ch === "(") depth++;
    else if (ch === ")") depth--;
    else if (depth === 0 && ch === "|" && next === "|") {
      parts.push(expr.slice(start, i).trim());
      i++;
      start = i + 1;
    }
  }
  parts.push(expr.slice(start).trim());
  return parts;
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
        const body = stripOuterParens(bodyMatch[1]!);
        const terms = splitTopLevelConcat(body);
        const columns: string[] = [];
        let language: string | undefined;
        let hasTsVectorCall = false;
        for (const rawTerm of terms) {
          const term = stripOuterParens(rawTerm);
          const fnMatch = PG_TSVECTOR_TERM_EXACT_RE.exec(term);
          if (fnMatch) {
            hasTsVectorCall = true;
            if (language === undefined) language = fnMatch[1]!;
            columns.push(unquotePgIdentifier(fnMatch[2]!));
            continue;
          }
          const bareMatch = PG_BARE_IDENT_RE.exec(term);
          if (bareMatch) {
            columns.push(unquotePgIdentifier(bareMatch[1]!));
            continue;
          }
          return undefined;
        }
        if (!hasTsVectorCall || columns.length === 0) return undefined;
        return {
          columns,
          ...(language !== undefined ? { language } : {}),
        };
      },
    },
  });
}
