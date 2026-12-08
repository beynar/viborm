import { CONTROL_TABLES } from "../../control-types";
import { isSqliteStateControlDefinition } from "./control";
/**
 * SQLite Schema Introspection
 *
 * Reads the current database schema from SQLite's PRAGMA statements
 * and sqlite_master, returning a normalized SchemaSnapshot.
 */

import { BATCH_REFS_TABLE } from "@adapters/shared/batch-refs";
import {
  sqliteDefinitionKeywords,
  sqliteTableDefinitions,
} from "../../../adapters/databases/sqlite/storage/column-constraints";
import { readSqliteDecimalConstraint } from "../../../adapters/databases/sqlite/storage/decimal";
import {
  isSqliteFts5ShadowTable,
  parseSqliteFts5VirtualTable,
} from "../../../adapters/databases/sqlite/storage/fts5";
import {
  readSqliteGeoPointColumn,
  SQLITE_GEO_POINT_TYPE,
} from "../../../adapters/databases/sqlite/storage/geo-point";
import {
  readSqliteIdentifier,
  skipSqlNonStructuralRegion,
} from "../../../adapters/databases/sqlite/storage/sql-lexing";
import type { SqliteMigrationCapability } from "../../../drivers/driver";
import { MigrationError, VibORMErrorCode } from "../../../errors";
import { parseGeneratedColumnMarker } from "../../generated-column";
import { RAW_INDEX_MARKER_PREFIX, readRawIndexMarker } from "../../raw-index";
import type {
  ColumnDef,
  ForeignKeyDef,
  IndexDef,
  PrimaryKeyDef,
  SchemaSnapshot,
  TableDef,
  UniqueConstraintDef,
  ViewDef,
} from "../../types";
import {
  holdsAutoViewBody,
  type LiveAutoKeeper,
  type LiveAutoTable,
  readAutoViews,
  readKeeperMarker,
  readViewMarker,
  viewMarker,
} from "../../view";
import { mapReferentialAction } from "../utils";
import type {
  SqliteColumn,
  SqliteForeignKey,
  SqliteIndex,
  SqliteIndexColumn,
  SqliteInt,
  SqliteTable,
} from "./types";

// =============================================================================
// HELPER FUNCTIONS
// =============================================================================

function escapeIdentifier(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

const SQLITE_WHITESPACE_RE = /\s/;

function skipSqliteWhitespaceAndComments(text: string, index: number): number {
  let cursor = index;
  while (cursor < text.length) {
    while (cursor < text.length && SQLITE_WHITESPACE_RE.test(text[cursor]!)) {
      cursor++;
    }
    const isComment =
      (text[cursor] === "-" && text[cursor + 1] === "-") ||
      (text[cursor] === "/" && text[cursor + 1] === "*");
    if (!isComment) break;
    cursor = skipSqlNonStructuralRegion(text, cursor);
  }
  return cursor;
}

/**
 * Recover the balanced SQL expression inside `GENERATED ALWAYS AS (<expr>)`
 * from SQLite's `sqlite_master.sql` column definition so table rebuilds can
 * re-emit unchanged generated columns verbatim.
 *
 * Uses quote- and comment-aware scanning after the leading column identifier so
 * quoted identifiers, string literals, comments, or earlier parenthesized
 * constraints containing `AS (` cannot hijack the match.
 */
function extractSqliteGeneratedExpression(
  definitionText: string
): string | undefined {
  const columnToken = readSqliteIdentifier(definitionText, 0);
  if (!columnToken) return undefined;

  let cursor = columnToken.end;
  let depth = 0;
  let exprStart = -1;
  while (cursor < definitionText.length) {
    cursor = skipSqliteWhitespaceAndComments(definitionText, cursor);
    if (cursor >= definitionText.length) break;
    const skipped = skipSqlNonStructuralRegion(definitionText, cursor);
    if (skipped !== cursor) {
      cursor = skipped;
      continue;
    }
    const ch = definitionText[cursor]!;
    if (ch === "(") {
      depth++;
      cursor++;
      continue;
    }
    if (ch === ")") {
      if (depth > 0) depth--;
      cursor++;
      continue;
    }
    if (depth === 0) {
      const token = readSqliteIdentifier(definitionText, cursor);
      if (token) {
        cursor = token.end;
        if (!token.quoted && token.value.toUpperCase() === "AS") {
          const afterAs = skipSqliteWhitespaceAndComments(
            definitionText,
            cursor
          );
          if (definitionText[afterAs] === "(") {
            exprStart = afterAs + 1;
            break;
          }
        }
        continue;
      }
    }
    cursor++;
  }
  if (exprStart === -1) return undefined;

  let exprDepth = 1;
  let i = exprStart;
  while (i < definitionText.length) {
    const skipped = skipSqlNonStructuralRegion(definitionText, i);
    if (skipped !== i) {
      i = skipped;
      continue;
    }
    const ch = definitionText[i]!;
    if (ch === "(") {
      exprDepth++;
    } else if (ch === ")") {
      exprDepth--;
      if (exprDepth === 0) {
        const expr = definitionText.slice(exprStart, i).trim();
        return expr.length > 0 ? expr : undefined;
      }
    }
    i++;
  }
  return undefined;
}

/**
 * A pragma's integer column, as a number.
 *
 * SQLite reports integers, but the driver decides how they arrive: the LibSQL
 * driver runs with `intMode: "bigint"` (`src/drivers/libsql/index.ts`), so every
 * pragma integer reaches this file as BigInt. Read raw, each one is wrong in a
 * different way — `1n === 1` is false, so a unique index reads as non-unique
 * and a NOT NULL column reads as nullable; and `a.seqno - b.seqno` yields a
 * BigInt that `Array#sort` refuses outright, which crashes the introspection of
 * any index over two or more columns. Normalizing here, once, is what lets the
 * rest of this file compare plain numbers.
 */
function int(value: SqliteInt): number {
  return Number(value);
}

/** The predicate half of a stored `CREATE INDEX … WHERE …`, if there is one. */
const TRAILING_WHERE = /^WHERE\s+([\s\S]+)$/i;
/** The defaults SQLite's column grammar takes without parentheses. */
// Identifiers include NULL, TRUE, FALSE and CURRENT_*, and SQLite reads a
// bare or double-quoted one in a default as a string literal.
const LITERAL_DEFAULT =
  /^(?:[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?|0x[\da-f]+|'(?:[^']|'')*'|x'[\da-f]*'|"(?:[^"]|"")*"|[a-z_][\w$]*)$/i;

/**
 * A column's default as DDL. `PRAGMA table_info` reports `DEFAULT (expr)`
 * without its parentheses, and an expression is a legal default only inside
 * them: a table recreation that wrote `strftime(...)` back verbatim (an
 * `s.dateTime().now()` column) was a `CREATE TABLE` SQLite refused.
 */
function columnDefault(value: string | null): string | undefined {
  if (value === null) return;
  return LITERAL_DEFAULT.test(value) ? value : `(${value})`;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * The CHECK the SQLite driver embeds in an enum column type.
 *
 * `PRAGMA table_info` reports only `TEXT`. The values live in
 * `sqlite_master.sql` as `CHECK("col" IN ('a', 'b'))`, which is the same
 * spelling `getEnumColumnType` writes into the desired snapshot. Reconstruct
 * that suffix so fingerprint and differ see one type.
 */
function sqliteEnumCheckSuffix(
  tableSql: string | null,
  columnName: string
): string | undefined {
  if (!tableSql) return;
  const quoted = escapeIdentifier(columnName);
  const match = tableSql.match(
    new RegExp(
      `CHECK\\(\\s*${escapeRegExp(quoted)}\\s+IN\\s*\\((\\s*(?:'(?:[^']|'')*'\\s*,\\s*)*'(?:[^']|'')*'\\s*)\\)\\s*\\)`,
      "i"
    )
  );
  const list = match?.[1];
  if (!list) return;
  const values: string[] = [];
  const literals = /'((?:[^']|'')*)'/g;
  let literal = literals.exec(list);
  while (literal) {
    const value = literal[1];
    if (value !== undefined) values.push(value.replace(/''/g, "'"));
    literal = literals.exec(list);
  }
  if (values.length === 0) return;
  const escaped = values
    .map((value) => `'${value.replace(/'/g, "''")}'`)
    .join(", ");
  return ` CHECK(${quoted} IN (${escaped}))`;
}

/**
 * Reads the predicate of a partial index back out of the text SQLite stored.
 *
 * SQLite keeps `sqlite_master.sql` as the statement was written and re-spells
 * nothing (measured on 3.51: the predicate, its inner spacing and its padding
 * all come back byte-identical; only the statement terminator is dropped), so
 * the predicate the differ compares is the one the serializer emitted. This
 * reads it out and does not normalize it — `indexesEqual` is the one place the
 * two snapshot producers' spellings are reconciled.
 *
 * The predicate is whatever follows the column list, not whatever follows the
 * first `WHERE` in the text: a column may be named `a WHERE b`. So walk the
 * statement to the parenthesis that closes the column list, skipping quoted
 * identifiers and string literals, and read the tail from there.
 */
/** The marker `generateCreateIndex` ends a raw index's text with. */
const RAW_INDEX_TRAILER = new RegExp(
  String.raw`/\* ${RAW_INDEX_MARKER_PREFIX}(\{[^\n]*\}) \*/\s*$`
);

/** The raw index an index's stored text marks, when VibORM wrote it for this index. */
function sqliteRawIndex(
  sql: string | null,
  name: string
): IndexDef | undefined {
  const marker = sql === null ? undefined : RAW_INDEX_TRAILER.exec(sql)?.[1];
  return marker === undefined ? undefined : readRawIndexMarker(marker, name);
}

function partialIndexPredicate(sql: string | null): string | undefined {
  if (!sql) return undefined;

  let depth = 0;
  let cursor = 0;
  let columnListEnd = -1;

  while (cursor < sql.length) {
    // Quoted tokens and comments are skipped through the ONE owner of where a
    // non-structural SQLite region ends, shared with the reserved decimal-
    // constraint reader: both read text SQLite stored verbatim, and both are
    // wrong the same way if its contents are read as syntax.
    const skipped = skipSqlNonStructuralRegion(sql, cursor);
    if (skipped !== cursor) {
      cursor = skipped;
      continue;
    }

    const char = sql[cursor];

    if (char === "(") {
      depth++;
    } else if (char === ")") {
      depth--;
      if (depth === 0) {
        columnListEnd = cursor;
        break;
      }
    }
    cursor++;
  }

  if (columnListEnd === -1) return undefined;

  const match = TRAILING_WHERE.exec(sql.slice(columnListEnd + 1).trimStart());
  return match?.[1];
}

// =============================================================================
// INTROSPECTION
// =============================================================================

/** `CREATE TABLE … (…) WITHOUT ROWID`: the two words at the statement's top level. */
function isWithoutRowid(sql: string): boolean {
  const words = sqliteDefinitionKeywords(sql);
  return words.some(
    (word, index) => word === "WITHOUT" && words[index + 1] === "ROWID"
  );
}

/**
 * What a stored `CREATE TABLE` declares beyond the snapshot's vocabulary and
 * that changes how the table behaves: `STRICT` typing, an `ON CONFLICT`
 * resolution on a key or NOT NULL (`REPLACE` overwrites a row a create would
 * have refused), and a column collation other than BINARY, which the
 * declaration never writes. A quoted collation name is not read, so it counts.
 * An indexed column's collation is refused by every reader already (V8001),
 * and a CHECK by introspection (V11009).
 */
export function sqliteTableHazards(sql: string): string[] {
  const hazards: string[] = [];
  if (sqliteDefinitionKeywords(sql).includes("STRICT")) hazards.push("STRICT");
  for (const { text, columnName } of sqliteTableDefinitions(sql)) {
    const words = sqliteDefinitionKeywords(text);
    const where =
      columnName === undefined
        ? "a table constraint"
        : `column "${columnName}"`;
    if (words.some((word, i) => word === "ON" && words[i + 1] === "CONFLICT"))
      hazards.push(`ON CONFLICT on ${where}`);
    if (
      words.some((word, i) => word === "COLLATE" && words[i + 1] !== "BINARY")
    )
      hazards.push(`a collation on ${where}`);
  }
  return hazards;
}

/**
 * Whether a column holds NULL. `PRAGMA table_info` reports what was declared,
 * and SQLite enforces more only in two places: a WITHOUT ROWID key, which it
 * already reports as `notnull = 1`, and the rowid alias — a rowid table's
 * one-column INTEGER key, the only key with no backing `pk` index (the
 * `INTEGER PRIMARY KEY DESC` quirk has one, and holds NULL). Any other key
 * column of a rowid table accepts NULL unless it is declared NOT NULL.
 */
export function sqliteColumnNullable(
  notnull: number,
  pk: number,
  keyIndexed: boolean
): boolean {
  return notnull === 0 && (pk === 0 || keyIndexed);
}

/**
 * Recognizes table-level `PRIMARY KEY (<col> [ASC|DESC] AUTOINCREMENT)` clauses
 * using quote- and comment-aware scanning, returning the lower-cased column name.
 */
function tablePrimaryKeyAutoIncrementColumn(
  definition: string
): string | undefined {
  let cursor = 0;
  const headerKeywords: string[] = [];
  let openParen = -1;
  while (cursor < definition.length) {
    const skipped = skipSqlNonStructuralRegion(definition, cursor);
    if (skipped !== cursor) {
      cursor = skipped;
      continue;
    }
    if (definition[cursor] === "(") {
      openParen = cursor;
      break;
    }
    const token = readSqliteIdentifier(definition, cursor);
    if (token) {
      if (!token.quoted) headerKeywords.push(token.value.toUpperCase());
      cursor = token.end;
      continue;
    }
    cursor++;
  }
  if (
    openParen === -1 ||
    headerKeywords.length < 2 ||
    headerKeywords.at(-2) !== "PRIMARY" ||
    headerKeywords.at(-1) !== "KEY"
  ) {
    return undefined;
  }

  let depth = 1;
  cursor = openParen + 1;
  let columnName: string | undefined;
  let hasAutoIncrement = false;
  while (cursor < definition.length && depth > 0) {
    const skipped = skipSqlNonStructuralRegion(definition, cursor);
    if (skipped !== cursor) {
      cursor = skipped;
      continue;
    }
    const ch = definition[cursor];
    if (ch === "(") {
      depth++;
      cursor++;
      continue;
    }
    if (ch === ")") {
      depth--;
      cursor++;
      continue;
    }
    if (ch === "," && depth === 1) {
      // Compound table-level primary keys cannot use AUTOINCREMENT.
      return undefined;
    }
    if (depth === 1) {
      const token = readSqliteIdentifier(definition, cursor);
      if (token) {
        if (columnName === undefined) {
          columnName = token.value.toLowerCase();
        } else if (
          !token.quoted &&
          token.value.toUpperCase() === "AUTOINCREMENT"
        ) {
          hasAutoIncrement = true;
        }
        cursor = token.end;
        continue;
      }
    }
    cursor++;
  }
  return hasAutoIncrement ? columnName : undefined;
}

export async function introspect(
  executeRaw: <T>(sql: string, params?: unknown[]) => Promise<{ rows: T[] }>,
  managedTables?: readonly string[],
  reservedTablePrefixes: SqliteMigrationCapability["reservedTablePrefixes"] = "none"
): Promise<SchemaSnapshot> {
  // Get all tables. `sql` rides along on the query that was already being made
  // — the reserved decimal constraints are read out of it, and a second live
  // read for them would be a raw-execution call site the architecture census
  // pins per file. The engine's batch reference scratch is not part of the
  // user's schema: it is TEMP where the transport admits temporary objects and
  // never appears here, but on D1 it is an ordinary table in `main`, and a
  // snapshot that carried it would have push and diff plan its drop.
  // Cloudflare (D1, Durable Objects) owns the `_cf_` tables and forbids their
  // PRAGMAs. Filter that exact prefix only where the driver's capability
  // reserves it; GLOB treats `_` literally, and an ordinary SQLite
  // application's similarly named tables stay visible.
  // The views and triggers ride along too: any carrying VibORM's marker belong to this schema.
  const relationsResult = await executeRaw<SqliteTable>(
    `SELECT name, sql, type, tbl_name FROM sqlite_master WHERE (((type = 'table' OR type = 'view' OR type = 'trigger') AND name NOT GLOB 'sqlite_*' AND name <> ?${reservedTablePrefixes === "_cf_" ? " AND name NOT GLOB '_cf_*'" : ""}) OR (type = 'index' AND sql IS NOT NULL)) ORDER BY name`,
    [BATCH_REFS_TABLE]
  );

  const tables: TableDef[] = [];
  // SQLite does not check what a view reads when one is dropped, so its
  // reads are not read here: push takes a declared view's from its declaration.
  const views: ViewDef[] = [];
  const keepers: LiveAutoKeeper[] = [];
  const rawTableRows: SqliteTable[] = [];
  const ftsTableNames = new Set<string>();
  const ftsIndexesByTable = new Map<string, IndexDef[]>();
  const indexSqlByTable = new Map<string, Map<string, string | null>>();

  const controlOnly =
    managedTables !== undefined &&
    managedTables.length > 0 &&
    managedTables.every(
      (name) => name === CONTROL_TABLES.state || name === CONTROL_TABLES.log
    );
  const managedSet = managedTables ? new Set(managedTables) : undefined;

  for (const row of relationsResult.rows) {
    if (row.type === "trigger") {
      if (!controlOnly) {
        const hash = readKeeperMarker(row.sql);
        if (hash !== undefined)
          keepers.push({
            kind: "trigger",
            name: row.name,
            table: row.tbl_name ?? undefined,
            hash,
          });
      }
      continue;
    }
    if (row.type === "view") {
      if (!controlOnly) {
        const hash = readViewMarker(row.sql);
        if (hash !== undefined)
          views.push({ name: row.name, hash, dependsOn: [] });
      }
      continue;
    }
    if (row.type === "index") {
      const owner = row.tbl_name;
      if (owner) {
        let map = indexSqlByTable.get(owner);
        if (!map) {
          map = new Map();
          indexSqlByTable.set(owner, map);
        }
        map.set(row.name, row.sql);
      }
      continue;
    }
    if (controlOnly && !managedSet!.has(row.name)) continue;
    const fts = parseSqliteFts5VirtualTable(row.name, row.sql);
    if (fts) {
      ftsTableNames.add(fts.ftsTableName);
      let list = ftsIndexesByTable.get(fts.tableName);
      if (!list) {
        list = [];
        ftsIndexesByTable.set(fts.tableName, list);
      }
      list.push({
        name: fts.indexName,
        columns: [...fts.columns],
        unique: false,
        type: "fulltext",
      });
      continue;
    }
    rawTableRows.push(row);
  }
  const tableRows: SqliteTable[] =
    ftsTableNames.size === 0
      ? rawTableRows
      : rawTableRows.filter(
          (row) => !isSqliteFts5ShadowTable(row.name, ftsTableNames)
        );

  // Batch-read table metadata via SQLite table-valued PRAGMA functions (SQLite 3.16+):
  // constant O(1) queries regardless of schema size, staying under D1's 100-param limit.
  const detailTableNames = managedSet
    ? tableRows
        .filter(
          (row) =>
            managedSet.has(row.name) ||
            row.name === CONTROL_TABLES.state ||
            row.name === CONTROL_TABLES.log ||
            readAutoTableMarker(row.sql) !== undefined
        )
        .map((row) => row.name)
    : tableRows.map((row) => row.name);
  const detailSet = new Set(detailTableNames);
  const cfFilter =
    reservedTablePrefixes === "_cf_" ? " AND m.name NOT GLOB '_cf_*'" : "";
  const buildTableScope = (names: readonly string[]) =>
    names.length <= 50
      ? {
          where: `WHERE m.type = 'table' AND m.name IN (${names.map(() => "?").join(",")})`,
          params: [...names] as unknown[],
        }
      : {
          where: `WHERE m.type = 'table' AND m.name NOT GLOB 'sqlite_*' AND m.name <> ?${cfFilter}`,
          params: [BATCH_REFS_TABLE] as unknown[],
        };

  const columnsByTable = new Map<string, SqliteColumn[]>();
  const indexesByTable = new Map<string, SqliteIndex[]>();
  const fksByTable = new Map<string, SqliteForeignKey[]>();
  const indexColsByName = new Map<string, SqliteIndexColumn[]>();

  if (detailTableNames.length > 0) {
    const detailScope = buildTableScope(detailTableNames);
    const hasGeneratedTables = tableRows.some(
      (row) =>
        detailSet.has(row.name) &&
        parseGeneratedColumnMarker(row.sql) !== undefined
    );
    const colsResult = await executeRaw<SqliteColumn & { _tbl: string }>(
      hasGeneratedTables
        ? `SELECT m.name AS _tbl, c.cid, c.name, c.type, c."notnull", c.dflt_value, c.pk, c.hidden FROM sqlite_master m JOIN pragma_table_xinfo(m.name) c ${detailScope.where} AND c.hidden IN (0, 2, 3) ORDER BY m.name, c.cid`
        : `SELECT m.name AS _tbl, c.cid, c.name, c.type, c."notnull", c.dflt_value, c.pk FROM sqlite_master m JOIN pragma_table_info(m.name) c ${detailScope.where} ORDER BY m.name, c.cid`,
      detailScope.params
    );
    for (const row of colsResult.rows) {
      if (!detailSet.has(row._tbl)) continue;
      let list = columnsByTable.get(row._tbl);
      if (!list) {
        list = [];
        columnsByTable.set(row._tbl, list);
      }
      list.push(row);
    }

    // Order by index name (matching PostgreSQL and MySQL) rather than `i.seq`,
    // which SQLite assigns in reverse creation order (LIFO) and would otherwise
    // oscillate index order across pull -> push -> pull roundtrips.
    const idxsResult = await executeRaw<SqliteIndex & { _tbl: string }>(
      `SELECT m.name AS _tbl, i.seq, i.name, i."unique", i.origin, i.partial FROM sqlite_master m JOIN pragma_index_list(m.name) i ${detailScope.where} ORDER BY m.name, i.name`,
      detailScope.params
    );
    let hasNonRawIndex = false;
    for (const row of idxsResult.rows) {
      if (!detailSet.has(row._tbl)) continue;
      let list = indexesByTable.get(row._tbl);
      if (!list) {
        list = [];
        indexesByTable.set(row._tbl, list);
      }
      list.push(row);
      const raw = sqliteRawIndex(
        indexSqlByTable.get(row._tbl)?.get(row.name) ?? null,
        row.name
      );
      if (!raw) hasNonRawIndex = true;
    }

    if (hasNonRawIndex) {
      const xinfoResult = await executeRaw<
        SqliteIndexColumn & { _idx: string }
      >(
        `SELECT il.name AS _idx, x.seqno, x.cid, x.name, x."desc", x.coll, x.key FROM (SELECT i.name FROM sqlite_master m JOIN pragma_index_list(m.name) i ${detailScope.where}) il JOIN pragma_index_xinfo(il.name) x ORDER BY il.name, x.seqno`,
        detailScope.params
      );
      for (const row of xinfoResult.rows) {
        let list = indexColsByName.get(row._idx);
        if (!list) {
          list = [];
          indexColsByName.set(row._idx, list);
        }
        list.push(row);
      }
    }
  }

  if (tableRows.length > 0) {
    const allNames = tableRows.map((row) => row.name);
    const fkScope = buildTableScope(allNames);
    const fksResult = await executeRaw<SqliteForeignKey & { _tbl: string }>(
      `SELECT m.name AS _tbl, f.id, f.seq, f."table", f."from", f."to", f.on_update, f.on_delete, f."match" FROM sqlite_master m JOIN pragma_foreign_key_list(m.name) f ${fkScope.where} ORDER BY m.name, f.id, f.seq`,
      fkScope.params
    );
    for (const row of fksResult.rows) {
      let list = fksByTable.get(row._tbl);
      if (!list) {
        list = [];
        fksByTable.set(row._tbl, list);
      }
      list.push(row);
    }
  }

  const pkColumnsByTable = new Map<string, string[]>();
  const registerPkColumns = (name: string, cols: readonly SqliteColumn[]) => {
    const pkCols = cols
      .filter((col) => int(col.pk) > 0)
      .sort((a, b) => int(a.pk) - int(b.pk))
      .map((col) => col.name);
    if (pkCols.length > 0) {
      pkColumnsByTable.set(name, pkCols);
      const lower = name.toLowerCase();
      if (!pkColumnsByTable.has(lower)) pkColumnsByTable.set(lower, pkCols);
    }
  };
  for (const [name, cols] of columnsByTable) {
    registerPkColumns(name, cols);
  }

  // Scoped introspection reads foreign keys for all visible tables so crossing
  // edges are detected, while only loading full column details for managed
  // tables. Resolve primary-key columns for any unmanaged parent referenced by
  // a shorthand `REFERENCES parent` constraint without expanding detail scope.
  const tableNameByLower = new Map<string, string>();
  for (const row of tableRows) {
    const lower = row.name.toLowerCase();
    if (!tableNameByLower.has(lower)) tableNameByLower.set(lower, row.name);
  }
  const extraPkTableNames = new Set<string>();
  for (const fkList of fksByTable.values()) {
    for (const fk of fkList) {
      if (fk.to !== null && fk.to !== undefined) continue;
      if (
        pkColumnsByTable.has(fk.table) ||
        pkColumnsByTable.has(fk.table.toLowerCase())
      ) {
        continue;
      }
      const actualName = tableNameByLower.get(fk.table.toLowerCase());
      if (actualName) extraPkTableNames.add(actualName);
    }
  }
  if (extraPkTableNames.size > 0) {
    const extraScope = buildTableScope([...extraPkTableNames]);
    const extraPkResult = await executeRaw<SqliteColumn & { _tbl: string }>(
      `SELECT m.name AS _tbl, c.cid, c.name, c.type, c."notnull", c.dflt_value, c.pk FROM sqlite_master m JOIN pragma_table_info(m.name) c ${extraScope.where} AND c.pk > 0 ORDER BY m.name, c.pk`,
      extraScope.params
    );
    const extraByTable = new Map<string, SqliteColumn[]>();
    for (const row of extraPkResult.rows) {
      if (!extraPkTableNames.has(row._tbl)) continue;
      let list = extraByTable.get(row._tbl);
      if (!list) {
        list = [];
        extraByTable.set(row._tbl, list);
      }
      list.push(row);
    }
    for (const [name, cols] of extraByTable) {
      registerPkColumns(name, cols);
    }
  }

  for (const tableRow of tableRows) {
    const tableName = tableRow.name;

    const selected =
      managedTables === undefined || managedTables.includes(tableName);
    const definitions = sqliteTableDefinitions(tableRow.sql ?? "");
    const generatedByColumn = new Map<
      string,
      {
        readonly stored: boolean;
        readonly hash: string;
        readonly expression?: string | undefined;
      }
    >();
    let hasUnmanagedGenerated = false;
    for (const definition of definitions) {
      if (!sqliteDefinitionKeywords(definition.text).includes("AS")) continue;
      const marker = parseGeneratedColumnMarker(definition.text);
      if (marker && definition.columnName !== undefined) {
        const expression = extractSqliteGeneratedExpression(definition.text);
        generatedByColumn.set(definition.columnName.toLowerCase(), {
          ...marker,
          ...(expression !== undefined ? { expression } : {}),
        });
      } else {
        hasUnmanagedGenerated = true;
      }
    }
    if (selected && hasUnmanagedGenerated)
      throw new MigrationError(
        `SQLite table "${tableName}" has unsupported generated columns.`,
        VibORMErrorCode.MIGRATION_INVALID_STATE,
        { meta: { table: tableName, feature: "generated columns" } }
      );
    if (
      selected &&
      sqliteDefinitionKeywords((tableRow.sql ?? "").split("(")[0]!).includes(
        "VIRTUAL"
      )
    )
      throw new MigrationError(
        `SQLite virtual table "${tableName}" is unsupported.`,
        VibORMErrorCode.MIGRATION_INVALID_STATE,
        { meta: { table: tableName, feature: "virtual table" } }
      );

    const tableSql = tableRow.sql;
    const autoIncrementColumns = new Set<string>();
    for (const definition of definitions) {
      if (definition.columnName !== undefined) {
        if (sqliteDefinitionKeywords(definition.text).includes("AUTOINCREMENT"))
          autoIncrementColumns.add(definition.columnName.toLowerCase());
      } else {
        const pkAutoInc = tablePrimaryKeyAutoIncrementColumn(definition.text);
        if (pkAutoInc !== undefined) autoIncrementColumns.add(pkAutoInc);
      }
    }
    const tableCols = columnsByTable.get(tableName) ?? [];
    const tableIndexes = indexesByTable.get(tableName) ?? [];
    const keyIndexed = tableIndexes.some(({ origin }) => origin === "pk");
    const indexSql =
      indexSqlByTable.get(tableName) ?? new Map<string, string | null>();
    const tableFks = fksByTable.get(tableName) ?? [];

    // Build columns
    const columns: ColumnDef[] = [];
    const pkColumns: { name: string; position: number }[] = [];

    for (const col of tableCols) {
      const pk = int(col.pk);
      const hidden = col.hidden !== undefined ? int(col.hidden) : 0;
      const generatedMarker = generatedByColumn.get(col.name.toLowerCase());
      if (
        selected &&
        (hidden === 2 || hidden === 3) &&
        (!generatedMarker || generatedMarker.stored !== (hidden === 3))
      ) {
        throw new MigrationError(
          `SQLite table "${tableName}" has unsupported generated columns.`,
          VibORMErrorCode.MIGRATION_INVALID_STATE,
          { meta: { table: tableName, feature: "generated columns" } }
        );
      }
      const type = col.type || "TEXT";
      const nullable = sqliteColumnNullable(int(col.notnull), pk, keyIndexed);
      const geoPointEncoding = readSqliteGeoPointColumn(
        tableSql,
        { name: col.name, type, nullable },
        escapeIdentifier
      );
      columns.push({
        name: col.name,
        geoPointEncoding,
        type: geoPointEncoding
          ? SQLITE_GEO_POINT_TYPE
          : `${type}${sqliteEnumCheckSuffix(tableSql, col.name) ?? ""}`,
        nullable,
        default: generatedMarker ? undefined : columnDefault(col.dflt_value),
        autoIncrement:
          pk === 1 && autoIncrementColumns.has(col.name.toLowerCase()),
        ...(generatedMarker ? { generated: generatedMarker } : {}),
        // The declared domain, recovered from the reserved CHECK constraint
        // the driver wrote. Nothing else on this dialect carries it: the type
        // is `INTEGER` (or `TEXT`) at every precision and scale, and the
        // pragma reports no constraints at all — so a side that could not
        // recover it would read as a change on every push, forever.
        decimal: readSqliteDecimalConstraint(
          tableSql,
          // The descriptor proof consumes the exact declared type PRAGMA
          // reported. The generic snapshot fallback above may call an untyped
          // column TEXT, but that normalization cannot turn BLOB affinity into
          // the writer-owned TEXT decimal-list carrier.
          { name: col.name, type: col.type, nullable },
          escapeIdentifier
        ),
      });

      if (pk > 0) {
        pkColumns.push({ name: col.name, position: pk });
      }
    }

    if (selected) {
      const checks = definitions.reduce(
        (count, definition) =>
          count +
          sqliteDefinitionKeywords(definition.text).filter(
            (word) => word === "CHECK"
          ).length,
        0
      );
      const represented = columns.reduce(
        (count, column) =>
          count +
          Number(column.decimal !== undefined) +
          Number(column.geoPointEncoding !== undefined) +
          Number(sqliteEnumCheckSuffix(tableSql, column.name) !== undefined),
        0
      );
      if (
        checks !== represented &&
        !isSqliteStateControlDefinition(tableName, tableSql)
      )
        throw new MigrationError(
          `SQLite table "${tableName}" has unrepresented CHECK constraints.`,
          VibORMErrorCode.MIGRATION_INVALID_STATE,
          { meta: { table: tableName, feature: "CHECK constraints" } }
        );
    }

    // Build primary key (sort by pk position)
    let primaryKey: PrimaryKeyDef | undefined;
    if (pkColumns.length > 0) {
      pkColumns.sort((a, b) => a.position - b.position);
      primaryKey = {
        name: `${tableName}_pkey`,
        columns: pkColumns.map((p) => p.name),
        // The table's options follow its definitions, outside any paren.
        ...(isWithoutRowid(tableSql ?? "") ? { withoutRowid: true } : {}),
      };
    }

    // Build indexes and unique constraints
    const indexes: IndexDef[] = [];
    const uniqueConstraints: UniqueConstraintDef[] = [];

    for (const idx of tableIndexes) {
      // A raw index is its marker, whatever its key semantics are.
      const raw = sqliteRawIndex(indexSql.get(idx.name) ?? null, idx.name);
      if (raw) {
        indexes.push(raw);
        continue;
      }
      // xinfo exposes the physical key semantics that index_info erases.
      // Auxiliary rowid columns are not key members; user expressions, DESC
      // and collations cannot be faithfully recreated by this declaration DSL.
      const indexCols = indexColsByName.get(idx.name) ?? [];
      const keys = indexCols.filter((column) => int(column.key) === 1);
      const unsupported =
        keys.length === 0 ||
        keys.some(
          (column) =>
            int(column.cid) < 0 ||
            column.name === null ||
            int(column.desc) !== 0 ||
            column.coll !== "BINARY"
        );
      if (unsupported) {
        if (managedTables === undefined || managedTables.includes(tableName)) {
          throw new MigrationError(
            `Unsupported SQLite index "${tableName}.${idx.name}"; use .rawIndex() or exclude table.`,
            VibORMErrorCode.FEATURE_NOT_SUPPORTED,
            { meta: { table: tableName, indexName: idx.name } }
          );
        }
        continue;
      }
      // PK membership is already represented by the table's primary key.
      if (idx.origin === "pk") continue;
      const indexColumns = keys
        .sort((a, b) => int(a.seqno) - int(b.seqno))
        .flatMap((column) => (column.name === null ? [] : [column.name]));

      const unique = int(idx.unique) === 1;
      if (unique && idx.origin === "u") {
        // This is a unique constraint
        uniqueConstraints.push({
          name: idx.name,
          columns: indexColumns,
        });
      } else {
        indexes.push({
          name: idx.name,
          columns: indexColumns,
          unique,
          where: partialIndexPredicate(indexSql.get(idx.name) ?? null),
        });
      }
    }

    for (const ftsIndex of ftsIndexesByTable.get(tableName) ?? []) {
      indexes.push(ftsIndex);
    }

    // Build foreign keys - group by id (constraint)
    const fkMap = new Map<number, SqliteForeignKey[]>();
    for (const fk of tableFks) {
      const id = int(fk.id);
      const existing = fkMap.get(id) || [];
      existing.push(fk);
      fkMap.set(id, existing);
    }

    const foreignKeys: ForeignKeyDef[] = [];
    for (const [id, fkCols] of fkMap) {
      const sorted = fkCols.sort((a, b) => int(a.seq) - int(b.seq));
      const first = sorted[0];
      if (first) {
        const refPk =
          pkColumnsByTable.get(first.table) ??
          pkColumnsByTable.get(first.table.toLowerCase());
        const referencedColumns = sorted.map((f, index) => {
          if (f.to !== null && f.to !== undefined) return f.to;
          const resolved = refPk?.[index];
          if (!resolved) {
            throw new MigrationError(
              `Foreign key "${tableName}_fk_${id}" references "${first.table}" without explicit columns, but "${first.table}" has no matching primary key column.`,
              VibORMErrorCode.MIGRATION_INVALID_STATE,
              {
                meta: {
                  table: tableName,
                  referencedTable: first.table,
                },
              }
            );
          }
          return resolved;
        });
        foreignKeys.push({
          name: `${tableName}_fk_${id}`,
          columns: sorted.map((f) => f.from),
          referencedTable: first.table,
          referencedColumns,
          onDelete: mapReferentialAction(first.on_delete),
          onUpdate: mapReferentialAction(first.on_update),
        });
      }
    }

    tables.push({
      name: tableName,
      columns,
      primaryKey,
      indexes,
      foreignKeys,
      uniqueConstraints,
    });
  }

  // A table whose statement opens with a view's marker holds a view kept by
  // triggers, which is the view and not a table; its keepers are the
  // triggers whose statement carries the same marker.
  const autoTables: LiveAutoTable[] = [];
  const sqlByTable = new Map(
    relationsResult.rows.map((row) => [row.name, row.sql])
  );
  for (let at = tables.length - 1; at >= 0; at--) {
    const table = tables[at]!;
    const hash = readAutoTableMarker(sqlByTable.get(table.name));
    if (hash === undefined) continue;
    autoTables.unshift({ name: table.name, hash, indexes: table.indexes });
    tables.splice(at, 1);
  }
  if (autoTables.length > 0 || keepers.length > 0 || holdsAutoViewBody(views)) {
    views.push(...readAutoViews(autoTables, keepers, views));
    views.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  }

  // SQLite doesn't have native enum types
  return { tables, enums: [], ...(views.length > 0 ? { views } : {}) };
}

/**
 * The hash a table's statement names in the marker it opens its column list
 * with (`CREATE TABLE "v" (/* viborm_view_<hash> *\/ …`), where a view kept by
 * triggers carries it.
 */
function readAutoTableMarker(
  text: string | null | undefined
): string | undefined {
  return text?.match(AUTO_TABLE_MARKER)?.[1];
}

/** A table's marker as the comment it is, where it holds a view kept by triggers. */
export function autoTableComment(
  text: string | null | undefined
): string | undefined {
  const hash = readAutoTableMarker(text);
  return hash === undefined ? undefined : viewMarker(hash);
}
const AUTO_TABLE_MARKER = /^[^(]*\(\/\* viborm_view_([0-9a-f]{40}) \*\//;
