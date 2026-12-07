import { QueryError, VibORMErrorCode } from "@errors";
import { type Sql, sql } from "@sql";
import type {
  FulltextColumnRef,
  FulltextSearchMode,
} from "../../../database-adapter";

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
