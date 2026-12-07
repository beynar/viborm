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

const PG_USING_GIN_OPEN_RE = /USING\s+gin\s*\(/i;
const PG_TSVECTOR_TERM_EXACT_RE =
  /^to_tsvector\s*\(\s*'([^']+)'::regconfig\s*,\s*(?:COALESCE\s*\(\s*)?("(?:[^"]|"")+"|[a-zA-Z_][a-zA-Z0-9_$]*)(?:\s*,\s*''(?:::[a-zA-Z_ ]+)?\s*\))?\s*\)$/i;
const PG_BARE_IDENT_RE = /^("(?:[^"]|"")+"|[a-zA-Z_][a-zA-Z0-9_$]*)$/;

function extractGinKeyList(indexDef: string): string | undefined {
  const match = PG_USING_GIN_OPEN_RE.exec(indexDef);
  if (!match) return undefined;
  const start = match.index + match[0].length;
  let depth = 1;
  let inSingle = false;
  let inDouble = false;
  for (let i = start; i < indexDef.length; i++) {
    const ch = indexDef[i]!;
    const next = indexDef[i + 1];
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
      if (depth === 0) {
        return indexDef.slice(start, i);
      }
    }
  }
  return undefined;
}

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

/**
 * Recursively flatten PostgreSQL's left-associative parenthesization of 3+
 * concatenated `||` terms (e.g. `(((a || b) || c))` -> `[a, b, c]`).
 */
function flattenConcatTerms(expr: string): string[] {
  const stripped = stripOuterParens(expr);
  const parts = splitTopLevelConcat(stripped);
  if (parts.length <= 1) return [stripped];
  const out: string[] = [];
  for (const part of parts) {
    out.push(...flattenConcatTerms(part));
  }
  return out;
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
        const keyList = extractGinKeyList(row.indexDef);
        if (!keyList) return undefined;
        const terms = flattenConcatTerms(keyList);
        const columns: string[] = [];
        let language: string | undefined;
        let hasTsVectorCall = false;
        for (const term of terms) {
          const fnMatch = PG_TSVECTOR_TERM_EXACT_RE.exec(term);
          if (fnMatch) {
            hasTsVectorCall = true;
            const termLang = fnMatch[1]!;
            if (language === undefined) language = termLang;
            else if (language !== termLang) return undefined;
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
