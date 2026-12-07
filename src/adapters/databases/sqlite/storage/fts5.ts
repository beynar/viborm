import type { FulltextSearchMode } from "../../../database-adapter";

/**
 * Shared SQLite FTS5 naming, introspection parsing, and query formatting.
 *
 * One authoritative owner shared between `SQLiteAdapter` (L7) and SQLite
 * migrations / introspection (L12), matching `decimal.ts` and `geo-point.ts`.
 */

export const SQLITE_FTS5_PREFIX = "__viborm_fts_";
export const SQLITE_FTS5_TRIGGER_PREFIX = "__viborm_fts_tr_";
export const SQLITE_FTS5_SHADOW_SUFFIXES = [
  "_data",
  "_idx",
  "_content",
  "_docsize",
  "_config",
] as const;

export function sqliteFts5TableName(indexName: string): string {
  return `${SQLITE_FTS5_PREFIX}${indexName}`;
}

export function sqliteFts5TriggerNames(indexName: string): {
  readonly ai: string;
  readonly ad: string;
  readonly au: string;
} {
  return {
    ai: `${SQLITE_FTS5_TRIGGER_PREFIX}${indexName}_ai`,
    ad: `${SQLITE_FTS5_TRIGGER_PREFIX}${indexName}_ad`,
    au: `${SQLITE_FTS5_TRIGGER_PREFIX}${indexName}_au`,
  };
}

export function defaultSqliteFts5IndexName(
  tableName: string,
  columns: readonly string[]
): string {
  return `${tableName}_${columns.join("_")}_idx`;
}

export function isSqliteFts5TriggerName(name: string): boolean {
  return name.startsWith(SQLITE_FTS5_TRIGGER_PREFIX);
}

export function isSqliteFts5ShadowTable(
  tableName: string,
  ftsTableNames: ReadonlySet<string>
): boolean {
  for (const suffix of SQLITE_FTS5_SHADOW_SUFFIXES) {
    if (
      tableName.endsWith(suffix) &&
      ftsTableNames.has(tableName.slice(0, -suffix.length))
    ) {
      return true;
    }
  }
  return false;
}

export interface ParsedSqliteFts5Table {
  readonly ftsTableName: string;
  readonly indexName: string;
  readonly tableName: string;
  readonly columns: readonly string[];
}

const FTS5_VIRTUAL_RE =
  /^CREATE\s+VIRTUAL\s+TABLE\s+(?:"((?:[^"]|"")+)"|(\S+))\s+USING\s+fts5\s*\(([\s\S]+)\)\s*$/i;

function unquoteDouble(raw: string): string {
  return raw.replace(/""/g, '"');
}

function unquoteOptionValue(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replace(/""/g, '"');
  }
  return trimmed;
}

/**
 * Splits a top-level comma-separated FTS5 argument list while respecting
 * single- and double-quoted segments.
 */
function splitFts5Args(body: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!;
    if (quote !== null) {
      if (ch === quote) {
        if (body[i + 1] === quote) {
          i++;
        } else {
          quote = null;
        }
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ",") {
      parts.push(body.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = body.slice(start).trim();
  if (tail.length > 0) parts.push(tail);
  return parts;
}

/**
 * Parses a VibORM-managed SQLite FTS5 virtual table definition from
 * `sqlite_master.sql`. Returns `undefined` for non-VibORM virtual tables.
 */
export function parseSqliteFts5VirtualTable(
  name: string,
  sqlText: string | null
): ParsedSqliteFts5Table | undefined {
  if (!(name.startsWith(SQLITE_FTS5_PREFIX) && sqlText)) return undefined;
  const match = FTS5_VIRTUAL_RE.exec(sqlText.trim());
  if (!match) return undefined;
  const args = splitFts5Args(match[3]!);
  const columns: string[] = [];
  let contentTable: string | undefined;
  for (const arg of args) {
    const eqIdx = arg.indexOf("=");
    if (eqIdx !== -1) {
      const key = arg.slice(0, eqIdx).trim().toLowerCase();
      const val = unquoteOptionValue(arg.slice(eqIdx + 1));
      if (key === "content") contentTable = val;
      continue;
    }
    const trimmed = arg.trim();
    if (
      trimmed.startsWith('"') &&
      trimmed.endsWith('"') &&
      trimmed.length >= 2
    ) {
      columns.push(unquoteDouble(trimmed.slice(1, -1)));
    } else if (trimmed.length > 0) {
      columns.push(trimmed);
    }
  }
  if (!contentTable || columns.length === 0) return undefined;
  return {
    ftsTableName: name,
    indexName: name.slice(SQLITE_FTS5_PREFIX.length),
    tableName: contentTable,
    columns,
  };
}

const WHITESPACE_SPLIT = /\s+/;

function escapeFts5Phrase(term: string): string {
  return `"${term.replace(/"/g, '""')}"`;
}

/**
 * Formats a caller search query into a safe SQLite FTS5 `MATCH` expression.
 * Returns `undefined` when the query has no matchable positive terms (SQLite
 * FTS5 rejects empty `MATCH ''` and unary `NOT`).
 */
export function formatSqliteFts5Query(
  query: string,
  mode: FulltextSearchMode
): string | undefined {
  const trimmed = query.trim();
  if (trimmed.length === 0) return undefined;
  if (mode === "phrase") {
    return escapeFts5Phrase(trimmed);
  }
  if (mode === "websearch") {
    const tokens = trimmed.match(/-?"[^"]*"|\S+/g) ?? [];
    const positives: string[] = [];
    const negatives: string[] = [];
    let pendingOr = false;
    for (const raw of tokens) {
      if (raw.toUpperCase() === "OR") {
        if (positives.length > 0) pendingOr = true;
        continue;
      }
      if (raw.startsWith('-"') && raw.endsWith('"') && raw.length >= 3) {
        const inner = raw.slice(2, -1).trim();
        if (inner.length > 0) negatives.push(escapeFts5Phrase(inner));
        pendingOr = false;
        continue;
      }
      if (raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2) {
        const inner = raw.slice(1, -1).trim();
        if (inner.length === 0) continue;
        const phrase = escapeFts5Phrase(inner);
        if (pendingOr && positives.length > 0) {
          positives[positives.length - 1] =
            `(${positives.at(-1)} OR ${phrase})`;
          pendingOr = false;
        } else {
          positives.push(phrase);
        }
        continue;
      }
      if (raw.startsWith("-") && raw.length > 1) {
        negatives.push(escapeFts5Phrase(raw.slice(1)));
        pendingOr = false;
        continue;
      }
      const term = escapeFts5Phrase(raw);
      if (pendingOr && positives.length > 0) {
        positives[positives.length - 1] = `(${positives.at(-1)} OR ${term})`;
        pendingOr = false;
      } else {
        positives.push(term);
      }
    }
    if (positives.length === 0) return undefined;
    const base = positives.join(" ");
    if (negatives.length === 0) return base;
    return `${base} NOT ${negatives.join(" NOT ")}`;
  }
  // plain: quote every whitespace token so FTS5 operators (OR/NOT/NEAR/*/:/^) cannot inject
  const terms = trimmed
    .split(WHITESPACE_SPLIT)
    .filter((t) => t.length > 0)
    .map(escapeFts5Phrase);
  return terms.length > 0 ? terms.join(" ") : undefined;
}
