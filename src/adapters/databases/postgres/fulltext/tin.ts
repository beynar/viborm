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

/**
 * Escape a single literal token for PlanetScale TIN / Tantivy query syntax
 * (`TINQL`). Wrapping in double quotes and escaping `\` and `"` neutralizes
 * every TINQL operator (`+`, `-`, `:`, `*`, `?`, `(`, `)`, `~`, `^`, `[`, `]`,
 * `{`, `}`, `AND`, `OR`, `NOT`, `IN`) so arbitrary user text cannot break
 * query parsing or inject syntax.
 */
function escapeTinQuoted(text: string): string {
  return `"${text.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/**
 * Translate a portable `(query, mode)` pair into safe TINQL.
 *
 * - `"plain"`: whitespace-separated literal terms, each quoted so special
 *   characters and boolean keywords are treated as plain text.
 * - `"phrase"`: the entire trimmed query wrapped as a single exact phrase.
 * - `"websearch"`: supports `"quoted phrases"`, `-excluded`, and `OR` while
 *   strictly escaping every term so malformed input never triggers a TINQL
 *   parse error.
 */
export function buildTinQuery(query: string, mode: FulltextSearchMode): string {
  const trimmed = query.trim();
  if (trimmed.length === 0) return '""';
  if (mode === "phrase") {
    return escapeTinQuoted(trimmed);
  }
  if (mode === "plain") {
    const tokens = trimmed.split(WHITESPACE_SPLIT).filter(Boolean);
    return tokens.map(escapeTinQuoted).join(" ");
  }
  // mode === "websearch"
  const out: string[] = [];
  const tokenRe = /(-?"[^"]*"|\S+)/g;
  const rawTokens = trimmed.match(tokenRe) ?? [];
  for (let i = 0; i < rawTokens.length; i++) {
    const tok = rawTokens[i]!;
    if (tok === "OR") {
      if (out.length > 0 && i + 1 < rawTokens.length && out.at(-1) !== "OR") {
        out.push("OR");
      }
      continue;
    }
    const negated = tok.startsWith("-") && tok.length > 1;
    const body = negated ? tok.slice(1) : tok;
    const unwrapped =
      body.startsWith('"') && body.endsWith('"') && body.length >= 2
        ? body.slice(1, -1)
        : body;
    if (unwrapped.trim().length === 0) continue;
    const escaped = escapeTinQuoted(unwrapped);
    out.push(negated ? `-${escaped}` : escaped);
  }
  if (out.length === 0) return '""';
  if (out.at(-1) === "OR") out.pop();
  return out.join(" ");
}

/**
 * PlanetScale Postgres TIN full-text engine (also compatible with open-source
 * `planetscale/lead`).
 *
 * Uses `USING tin` indexes, the `==>` match operator, and `tin.score(ctid)`
 * BM25 scoring (higher-is-better). Refuses `s.view` targets because views have
 * no physical `ctid`.
 */
export function tinFulltext(): PostgresFulltextEngine {
  return Object.freeze<PostgresFulltextEngine>({
    engineId: "pg-tin",
    requiresBaseTableCtid: true,
    requiredExtensions: [{ name: "tin" }],
    match(ctx: FulltextMatchContext): Sql {
      const tinql = buildTinQuery(ctx.query, ctx.mode);
      const clauses = ctx.columns.map(
        (col) => sql`(${col.column} ==> ${tinql})`
      );
      return clauses.length === 1
        ? clauses[0]!
        : sql`(${sql.join(clauses, " OR ")})`;
    },
    score(ctx: FulltextMatchContext) {
      if (ctx.isView) {
        throw new FeatureNotSupportedError(
          "fulltext",
          "tin.score",
          `PlanetScale TIN full-text scoring requires a physical base table (ctid); view "${ctx.tableName}" is unsupported.`
        );
      }
      const tinql = buildTinQuery(ctx.query, ctx.mode);
      const clauses = ctx.columns.map(
        (col) => sql`(${col.column} ==> ${tinql})`
      );
      const match =
        clauses.length === 1
          ? clauses[0]!
          : sql`(${sql.join(clauses, " OR ")})`;
      const aliasRef = sql.raw(quoteIdent(ctx.tableAlias));
      return {
        expr: sql`tin.score(${aliasRef}."ctid")::double precision`,
        direction: "desc" as const,
        match,
      };
    },
    migration: {
      accessMethod: "tin",
      requiredExtensions: [{ name: "tin" }],
      createIndex(ctx) {
        if (ctx.columns.length !== 1) {
          throw new QueryError(
            `PlanetScale TIN full-text index "${ctx.indexName}" supports a single column per index (combine multiple fields via .generated() or declare separate TIN indexes).`,
            {
              code: VibORMErrorCode.INVALID_INPUT,
              meta: { indexName: ctx.indexName, columns: [...ctx.columns] },
            }
          );
        }
        const indexName = ctx.quoteIdentifier(ctx.indexName);
        const col = ctx.quoteIdentifier(ctx.columns[0]!);
        const whereClause = ctx.where ? ` WHERE ${ctx.where}` : "";
        return `CREATE INDEX ${indexName} ON ${ctx.tableRef} USING tin (${col})${whereClause}`;
      },
      introspectIndex(row) {
        if (row.accessMethod !== "tin") return undefined;
        if (row.columns.length !== 1) return undefined;
        return { columns: [...row.columns] };
      },
    },
  });
}
