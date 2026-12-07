import { QueryError, VibORMErrorCode } from "@errors";
import { type Sql, sql } from "@sql";
import { derivedIdentifierName } from "../../../../sql/derived-identifier";
import { createIdentifierQuoter } from "../../../../sql/identifiers";
import type { FulltextMatchContext } from "../../../database-adapter";
import {
  assertPgTextConfig,
  pgColumnTsVector,
  pgTsQuery,
} from "./tsvector-helpers";
import type { PostgresFulltextEngine } from "./types";

const quoteIdent = createIdentifierQuoter('"');

export interface LakebaseFulltextOptions {
  readonly defaultLanguage?: string | undefined;
}

const LAKEBASE_INDEX_RE =
  /USING\s+lakebase_bm25\s*\(\s*\(?\s*to_tsvector\s*\(\s*'([^']+)'::regconfig\s*,\s*(?:COALESCE\s*\(\s*)?("(?:[^"]|"")+"|[a-zA-Z_][a-zA-Z0-9_$]*)/i;

function unquotePgIdentifier(token: string): string {
  return token.startsWith('"') && token.endsWith('"')
    ? token.slice(1, -1).replaceAll('""', '"')
    : token;
}

/**
 * Neon `lakebase_text` BM25 full-text engine (Issue #204).
 *
 * Uses `USING lakebase_bm25 ((to_tsvector('<lang>', col)))` and the `<@>`
 * BM25 distance operator (negated in L7 so `_relevance` is always
 * higher-is-better across all engines).
 */
export function lakebaseFulltext(
  options?: LakebaseFulltextOptions
): PostgresFulltextEngine {
  const defaultLanguage = assertPgTextConfig(
    options?.defaultLanguage ?? "english"
  );

  return Object.freeze<PostgresFulltextEngine>({
    engineId: "pg-lakebase",
    requiredExtensions: [{ name: "lakebase_text" }],
    match(ctx: FulltextMatchContext): Sql {
      const lang = assertPgTextConfig(ctx.language ?? defaultLanguage);
      const tsq = pgTsQuery(ctx.query, ctx.mode, lang);
      const tsv =
        ctx.columns.length === 1
          ? pgColumnTsVector(ctx.columns[0]!, lang)
          : sql.join(
              ctx.columns.map((c) => pgColumnTsVector(c, lang)),
              " || "
            );
      return sql`(${tsv} @@ ${tsq})`;
    },
    score(ctx: FulltextMatchContext) {
      if (ctx.columns.length !== 1) {
        throw new QueryError(
          "Lakebase BM25 relevance scoring requires a single indexed column (use a .generated() column to combine fields).",
          {
            code: VibORMErrorCode.INVALID_INPUT,
            meta: { columns: ctx.columns.map((c) => c.fieldName) },
          }
        );
      }
      const col = ctx.columns[0]!;
      const lang = assertPgTextConfig(ctx.language ?? defaultLanguage);
      const tsv = pgColumnTsVector(col, lang);
      const tsq = pgTsQuery(ctx.query, ctx.mode, lang);
      const indexName = derivedIdentifierName(
        ctx.indexName ?? `${ctx.tableName}_${col.fieldName}_idx`
      );
      const regclassLiteral = ctx.namespace
        ? `${quoteIdent(ctx.namespace)}.${quoteIdent(indexName)}`
        : quoteIdent(indexName);
      const regclassSql = sql.raw(
        `'${regclassLiteral.replace(/'/g, "''")}'::regclass`
      );
      // Neon `lakebase_text` defines `to_bm25query(tsvector, regclass)` (NOT
      // `tsquery`). Keep `@@` with `tsq` for plain/phrase/websearch filtering,
      // order by the bare `<@>` ascending so PG plans a `lakebase_bm25` Index
      // Scan, and negate only in `expr` so `_relevance` is higher-is-better.
      const queryVec = sql`to_tsvector('${sql.raw(lang)}'::regconfig, ${ctx.query})`;
      const distance = sql`(${tsv} <@> to_bm25query(${queryVec}, ${regclassSql}))`;
      return {
        expr: sql`(-(${distance}))::double precision`,
        orderExpr: distance,
        orderDirection: "asc" as const,
        direction: "desc" as const,
        match: sql`(${tsv} @@ ${tsq})`,
      };
    },
    migration: {
      accessMethod: "lakebase_bm25",
      defaultLanguage,
      requiredExtensions: [{ name: "lakebase_text" }],
      createIndex(ctx) {
        if (ctx.columns.length !== 1) {
          throw new QueryError(
            `Lakebase BM25 index "${ctx.indexName}" supports a single column per index.`,
            {
              code: VibORMErrorCode.INVALID_INPUT,
              meta: { indexName: ctx.indexName, columns: [...ctx.columns] },
            }
          );
        }
        const lang = assertPgTextConfig(ctx.language ?? defaultLanguage);
        const indexName = ctx.quoteIdentifier(ctx.indexName);
        const col = ctx.quoteIdentifier(ctx.columns[0]!);
        const expr = ctx.columnIsTsvector[0]
          ? col
          : `(to_tsvector(${ctx.escapeValue(lang)}::regconfig, COALESCE(${col}, '')))`;
        const whereClause = ctx.where ? ` WHERE ${ctx.where}` : "";
        return `CREATE INDEX ${indexName} ON ${ctx.tableRef} USING lakebase_bm25 (${expr})${whereClause}`;
      },
      introspectIndex(row) {
        if (row.accessMethod !== "lakebase_bm25") return undefined;
        if (!row.indexDef) return undefined;
        const match = LAKEBASE_INDEX_RE.exec(row.indexDef);
        if (!match) {
          return row.columns.length === 1
            ? { columns: [...row.columns] }
            : undefined;
        }
        return {
          columns: [unquotePgIdentifier(match[2]!)],
          language: match[1]!,
        };
      },
    },
  });
}
