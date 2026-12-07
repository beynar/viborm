import type { FulltextSql } from "../../../database-adapter";

export interface PostgresFulltextExtensionRequirement {
  readonly name: string;
  readonly minVersion?: string | undefined;
}

export interface PostgresFulltextIndexContext {
  readonly tableRef: string;
  readonly indexName: string;
  readonly columns: readonly string[];
  readonly columnIsTsvector: readonly boolean[];
  readonly language?: string | undefined;
  readonly where?: string | undefined;
  readonly quoteIdentifier: (id: string) => string;
  readonly escapeValue: (val: string) => string;
}

export interface PostgresFulltextIntrospectRow {
  readonly indexName: string;
  readonly accessMethod: string;
  readonly columns: readonly string[];
  readonly indexDef?: string | null;
  readonly where?: string | undefined;
}

export interface PostgresFulltextMigrationAdapter {
  readonly accessMethod: string;
  readonly defaultLanguage?: string | undefined;
  readonly requiredExtensions: readonly PostgresFulltextExtensionRequirement[];
  createIndex(ctx: PostgresFulltextIndexContext): string;
  introspectIndex?(
    row: PostgresFulltextIntrospectRow
  ):
    | { readonly columns: string[]; readonly language?: string | undefined }
    | undefined;
}

/**
 * Pluggable, tree-shakeable PostgreSQL full-text engine.
 *
 * One authority owns both query lowering (`match`/`score`) and typed
 * `.index(..., { type: "fulltext" })` DDL/introspection so query and index
 * semantics can never drift apart.
 */
export interface PostgresFulltextEngine extends FulltextSql {
  readonly requiredExtensions: readonly PostgresFulltextExtensionRequirement[];
  readonly migration: PostgresFulltextMigrationAdapter;
}
