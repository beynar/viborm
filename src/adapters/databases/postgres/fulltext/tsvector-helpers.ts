import { QueryError, VibORMErrorCode } from "@errors";
import { type Sql, sql } from "@sql";
import { createIdentifierQuoter } from "../../../../sql/identifiers";
import type {
  FulltextColumnRef,
  FulltextSearchMode,
} from "../../../database-adapter";

const quoteIdent = createIdentifierQuoter('"');
const PG_REGCONFIG_RE = /^[a-zA-Z_][a-zA-Z0-9_]*(?:\.[a-zA-Z_][a-zA-Z0-9_]*)?$/;

/**
 * Render a PostgreSQL constant `regclass` literal (`'"ns"."idx"'::regclass`)
 * safe under both `standard_conforming_strings = on` and `off`.
 */
export function pgRegclassLiteral(
  namespace: string | undefined,
  indexName: string
): Sql {
  const literal = namespace
    ? `${quoteIdent(namespace)}.${quoteIdent(indexName)}`
    : quoteIdent(indexName);
  if (literal.includes("\0")) {
    throw new QueryError(
      "PostgreSQL regclass index name cannot contain NUL bytes.",
      { code: VibORMErrorCode.INVALID_INPUT }
    );
  }
  if (literal.includes("\\")) {
    const escaped = literal.replaceAll("\\", "\\\\").replaceAll("'", "''");
    return sql.raw(`E'${escaped}'::regclass`);
  }
  return sql.raw(`'${literal.replaceAll("'", "''")}'::regclass`);
}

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
  // Emit the validated regconfig as a SQL literal (not a `$n` param) so
  // PostgreSQL matches expression indexes even on generic prepared plans.
  return sql`${sql.raw(fn)}('${sql.raw(cfg)}'::regconfig, ${query})`;
}

export function pgColumnTsVector(
  col: FulltextColumnRef,
  language: string
): Sql {
  if (col.isPrecomputedTsvector) return col.column;
  const cfg = assertPgTextConfig(language);
  return sql`to_tsvector('${sql.raw(cfg)}'::regconfig, COALESCE(${col.column}, ''))`;
}
