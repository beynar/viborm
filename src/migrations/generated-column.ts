/**
 * Generated columns (`Scalar.generated(expr, { stored })`).
 *
 * One owner for template resolution (`{field}` placeholders track `.map()`
 * column renames), deterministic identity hashing, and catalog markers
 * (`viborm:gen:<stored|virtual>:<sha256>`).
 *
 * Databases rewrite generated expressions when storing them in their catalogs,
 * so diff and fingerprint compare `(stored, hash)` read back from the column
 * comment / inline SQL marker, matching how `raw-index.ts` and `view.ts` work.
 * Hand-made unmanaged generated columns carry no marker and remain refused.
 */

import type { Dialect } from "../drivers/types";
import { MigrationError, VibORMErrorCode } from "../errors";
import type {
  DialectGeneratedExpression,
  GeneratedColumnSpec,
} from "../schema/scalars";
import {
  domainHash,
  HASH_DOMAIN,
  isSha256,
  type Sha256,
  utf8Bytes,
} from "./identity";
import type { GeneratedColumnDef } from "./types";

export const GENERATED_COLUMN_MARKER_PREFIX = "viborm:gen:";

const DIALECT_KEY: Readonly<
  Partial<Record<Dialect, keyof DialectGeneratedExpression>>
> = {
  postgresql: "pg",
  mysql: "mysql",
  sqlite: "sqlite",
};

const PLACEHOLDER = /\{([A-Za-z_][A-Za-z0-9_]*)\}/g;
const MARKER_RE = /viborm:gen:(stored|virtual):([0-9a-f]{64})/;

/** Deterministic content hash of a rendered generated column declaration. */
export function generatedColumnHash(
  expression: string,
  stored: boolean
): Sha256 {
  const payload = `${stored ? "stored" : "virtual"}\0${expression.trim()}`;
  return domainHash(HASH_DOMAIN.generatedColumn, utf8Bytes(payload));
}

/** Format the catalog marker stored in PG/MySQL column comments or SQLite DDL. */
export function formatGeneratedColumnMarker(
  generated: Pick<GeneratedColumnDef, "stored" | "hash">
): string {
  return `${GENERATED_COLUMN_MARKER_PREFIX}${generated.stored ? "stored" : "virtual"}:${generated.hash}`;
}

/** Parse a VibORM generated-column marker from a comment or SQL fragment. */
export function parseGeneratedColumnMarker(
  text: string | null | undefined
): { readonly stored: boolean; readonly hash: Sha256 } | undefined {
  if (!text) return undefined;
  const match = MARKER_RE.exec(text);
  if (!match) return undefined;
  const hash = match[2]!;
  if (!isSha256(hash)) return undefined;
  return {
    stored: match[1] === "stored",
    hash,
  };
}

/**
 * Resolve a scalar's `.generated()` declaration for `dialect`, substituting
 * every `{field}` placeholder with its quoted physical column name.
 */
export function serializeGeneratedColumn(
  spec: GeneratedColumnSpec,
  dialect: Dialect,
  selfField: string,
  fieldToColumn: ReadonlyMap<string, string>,
  generatedFields: ReadonlySet<string>,
  quoteIdentifier: (id: string) => string,
  context: string
): GeneratedColumnDef {
  let template: string | undefined;
  if (typeof spec.expression === "string") {
    template = spec.expression;
  } else {
    const key = DIALECT_KEY[dialect];
    template = key ? spec.expression[key] : undefined;
  }
  if (!template || template.trim().length === 0) {
    throw new MigrationError(
      `${context} declares .generated() without an expression for dialect "${dialect}".`,
      VibORMErrorCode.INVALID_INPUT,
      { meta: { dialect, field: selfField } }
    );
  }
  const rendered = template.replace(
    PLACEHOLDER,
    (_match, fieldName: string) => {
      if (fieldName === selfField) {
        throw new MigrationError(
          `${context} generated expression cannot reference itself ("{${fieldName}}").`,
          VibORMErrorCode.INVALID_INPUT,
          { meta: { field: selfField } }
        );
      }
      if (generatedFields.has(fieldName)) {
        throw new MigrationError(
          `${context} generated expression cannot reference another generated column ("{${fieldName}}").`,
          VibORMErrorCode.INVALID_INPUT,
          { meta: { field: selfField, referenced: fieldName } }
        );
      }
      const columnName = fieldToColumn.get(fieldName);
      if (!columnName) {
        throw new MigrationError(
          `${context} generated expression references unknown scalar "{${fieldName}}".`,
          VibORMErrorCode.INVALID_INPUT,
          { meta: { field: selfField, referenced: fieldName } }
        );
      }
      return quoteIdentifier(columnName);
    }
  );
  const expression = rendered.trim();
  return {
    expression,
    stored: spec.stored,
    hash: generatedColumnHash(expression, spec.stored),
  };
}
