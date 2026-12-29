/**
 * Dialect-aware SQL, DDL, identifier validation, and missing-table detection
 * for VibORM's compiled program store (`_viborm_programs`).
 *
 * Pure leaf module: imports zero ORM, schema, driver, adapter, or migration code.
 */
import { arrayLiteralText } from "@adapters/shared/array-literal";
import type { WireDialect } from "@adapters/shared/wire-encode";
import { ProgramError } from "./error";
import type { BatchGuard, SendQuery } from "./types";

/** Default physical table name reserved for VibORM's compiled program store. */
export const PROGRAM_STORE_TABLE = "_viborm_programs" as const;

const UTF8 = new TextEncoder();
const UTF8_DECODER = new TextDecoder();

/** Maximum PostgreSQL NAMEDATALEN - 1 identifier length in UTF-8 bytes. */
const MAX_IDENT_BYTES = 63;
/** Portable index-key limits matching MySQL VARBINARY(191) / VARBINARY(128). */
export const MAX_HASH_BYTES = 191;
export const MAX_SCOPE_BYTES = 191;
export const MAX_REVISION_BYTES = 128;

/** SQLite / D1 100-bind limit budgets (8 cols × 11 rows = 88; 90 hashes + 1 scope = 91; 45 pairs × 2 + 3 = 93). */
const SQLITE_GET_CHUNK = 90;
const SQLITE_UPSERT_CHUNK = 11;
const SQLITE_VERIFY_CHUNK = 45;
const PG_MYSQL_UPSERT_CHUNK = 200;

const STORE_COLUMNS = [
  "scope",
  "hash",
  "revision",
  "content_hash",
  "schema_hash",
  "rules_hash",
  "payload",
  "updated_at",
] as const;

export const utf8Bytes = (value: string): number => UTF8.encode(value).length;

export function validateStoreKey(
  value: unknown,
  label: string,
  maxBytes: number,
  allowEmpty = false
): string {
  if (typeof value !== "string")
    throw new ProgramError("INVALID_INPUT", `${label} must be a string.`);
  if (value.includes("\0"))
    throw new ProgramError(
      "INVALID_INPUT",
      `${label} cannot contain NUL bytes.`
    );
  const bytes = utf8Bytes(value);
  if ((!allowEmpty && bytes === 0) || bytes > maxBytes)
    throw new ProgramError(
      "INVALID_INPUT",
      `${label} must be between ${allowEmpty ? 0 : 1} and ${maxBytes} UTF-8 bytes.`
    );
  return value;
}

export const validateIdentifier = (value: unknown, label: string): string =>
  validateStoreKey(value, label, MAX_IDENT_BYTES, false);

export function quoteIdent(dialect: WireDialect, ident: string): string {
  return dialect === "mysql"
    ? `\`${ident.replace(/`/g, "``")}\``
    : `"${ident.replace(/"/g, '""')}"`;
}

export function qualifyTable(
  dialect: WireDialect,
  table: string,
  schema?: string
): string {
  const qt = quoteIdent(dialect, table);
  return schema !== undefined ? `${quoteIdent(dialect, schema)}.${qt}` : qt;
}

const ph = (dialect: WireDialect, index: number): string =>
  dialect === "postgresql" ? `$${index}` : "?";

function fnv1a32Hex(input: string): string {
  let hash = 0x81_1c_9d_c5;
  for (const b of UTF8.encode(input)) {
    // biome-ignore lint/suspicious/noBitwiseOperators: FNV-1a 32-bit hash
    hash ^= b;
    hash = Math.imul(hash, 0x01_00_01_93);
  }
  // biome-ignore lint/suspicious/noBitwiseOperators: unsigned 32-bit conversion
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function truncateUtf8(value: string, maxBytes: number): string {
  let out = "";
  let used = 0;
  for (const ch of value) {
    const len = utf8Bytes(ch);
    if (used + len > maxBytes) break;
    out += ch;
    used += len;
  }
  return out;
}

export function storeIndexName(table: string): string {
  return utf8Bytes(table) <= 49
    ? `${table}_scope_rev_idx`
    : `${truncateUtf8(table, 40)}_${fnv1a32Hex(table)}_sr_idx`;
}

export function ddlQueries(
  dialect: WireDialect,
  table: string,
  schema?: string
): SendQuery[] {
  const qt = qualifyTable(dialect, table, schema);
  if (dialect === "mysql") {
    return [
      {
        sql: `CREATE TABLE IF NOT EXISTS ${qt} (\`scope\` VARBINARY(191) NOT NULL, \`hash\` VARBINARY(191) NOT NULL, \`revision\` VARBINARY(128) NOT NULL DEFAULT '', \`content_hash\` CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL, \`schema_hash\` VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin, \`rules_hash\` VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin, \`payload\` LONGTEXT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL, \`updated_at\` BIGINT NOT NULL, PRIMARY KEY (\`scope\`, \`hash\`), KEY \`idx_scope_rev\` (\`scope\`, \`revision\`)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`,
        params: [],
      },
    ];
  }
  const updatedType = dialect === "postgresql" ? "BIGINT" : "INTEGER";
  const idx = quoteIdent(dialect, storeIndexName(table));
  return [
    {
      sql: `CREATE TABLE IF NOT EXISTS ${qt} ("scope" TEXT NOT NULL, "hash" TEXT NOT NULL, "revision" TEXT NOT NULL DEFAULT '', "content_hash" TEXT NOT NULL, "schema_hash" TEXT, "rules_hash" TEXT, "payload" TEXT NOT NULL, "updated_at" ${updatedType} NOT NULL, PRIMARY KEY ("scope", "hash"))`,
      params: [],
    },
    {
      sql:
        dialect === "sqlite"
          ? `CREATE INDEX IF NOT EXISTS ${qualifyTable(dialect, storeIndexName(table), schema)} ON ${quoteIdent(dialect, table)} ("scope", "revision")`
          : `CREATE INDEX IF NOT EXISTS ${idx} ON ${qt} ("scope", "revision")`,
      params: [],
    },
  ];
}

const escapeRegex = (text: string): string =>
  text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const SQLITE_ERROR_PREFIX = /^(?:D1_ERROR|SQLite?Error):\s*/i;
const SQLITE_ERROR_SUFFIX = /:\s*SQLITE_[A-Z_]+(?:\s*\([^)]*\))?\s*$/i;
const verifiedMissingStoreErrors = new WeakSet<object>();

/** Marks an error whose store table was verified absent via catalog lookup. */
export const markMissingStoreTable = (error: object): void => {
  verifiedMissingStoreErrors.add(error);
};

/**
 * Strictly checks whether `error` (or its cause chain) is a missing-table error
 * for the exact configured store table. Rejects missing columns, permissions,
 * and unrelated or similarly prefixed tables.
 */
export function isMissingStoreTable(
  error: unknown,
  dialect: WireDialect,
  tableName: string,
  schema?: string
): boolean {
  if (
    typeof error === "object" &&
    error !== null &&
    verifiedMissingStoreErrors.has(error)
  )
    return true;
  const escTable = escapeRegex(tableName);
  const visited = new Set<object>();
  let current: unknown = error;
  for (
    let depth = 0;
    depth < 6 && current !== null && typeof current === "object";
    depth++
  ) {
    if (visited.has(current)) break;
    visited.add(current);
    const rec = current as {
      readonly code?: unknown;
      readonly errno?: unknown;
      readonly table?: unknown;
      readonly message?: unknown;
      readonly cause?: unknown;
      readonly meta?: { readonly cause?: unknown };
    };
    const msg = typeof rec.message === "string" ? rec.message : "";
    if (dialect === "postgresql") {
      if (rec.code === "42P01") {
        if (rec.table === tableName) return true;
        const prefix =
          schema !== undefined ? `${escapeRegex(schema)}\\.` : '(?:[^"]+\\.)?';
        if (
          new RegExp(
            `relation "(?:${prefix})${escTable}" does not exist`,
            "i"
          ).test(msg)
        )
          return true;
      }
    } else if (dialect === "sqlite") {
      const normalized = msg
        .trim()
        .replace(SQLITE_ERROR_PREFIX, "")
        .replace(SQLITE_ERROR_SUFFIX, "")
        .trim();
      if (
        new RegExp(
          `^no such table:\\s*(?:(?:["\`\\[]?(?:main|temp|[^"\`\\]\\s.]+)["\`\\]]?\\.)?)(?:["\`\\[]${escTable}["\`\\]]|${escTable})\\s*$`,
          "i"
        ).test(normalized)
      )
        return true;
    } else if (
      (rec.code === "ER_NO_SUCH_TABLE" || rec.errno === 1146) &&
      new RegExp(`Table '(?:[^']*\\.)?${escTable}' doesn't exist`, "i").test(
        msg
      )
    ) {
      return true;
    }
    current = rec.cause ?? rec.meta?.cause;
  }
  return false;
}

export function decodeStoreText(value: unknown): string {
  if (typeof value === "string") return value;
  if (value instanceof Uint8Array) return UTF8_DECODER.decode(value);
  return String(value);
}

export function decodeNullableText(value: unknown): string | null {
  return value === null || value === undefined ? null : decodeStoreText(value);
}

export function decodeUpdatedAt(value: unknown): number {
  if (typeof value === "number") return value;
  if (typeof value === "bigint") return Number(value);
  return Number(decodeStoreText(value));
}

export interface StoreRowInput {
  readonly scope: string;
  readonly hash: string;
  readonly revision: string;
  readonly contentHash: string;
  readonly schemaHash: string | null;
  readonly rulesHash: string | null;
  readonly payload: string;
  readonly updatedAt: number;
}

function byHashesQueries(
  dialect: WireDialect,
  qtable: string,
  clause: string,
  scope: string,
  hashes: readonly string[]
): SendQuery[] {
  if (hashes.length === 0) return [];
  if (dialect === "postgresql") {
    return [
      {
        sql: `${clause} ${qtable} WHERE "scope" = $1 AND "hash" = ANY($2::text[])`,
        params: [scope, arrayLiteralText(hashes)],
      },
    ];
  }
  const qs = quoteIdent(dialect, "scope");
  const qh = quoteIdent(dialect, "hash");
  const queries: SendQuery[] = [];
  for (let i = 0; i < hashes.length; i += SQLITE_GET_CHUNK) {
    const chunk = hashes.slice(i, i + SQLITE_GET_CHUNK);
    queries.push({
      sql: `${clause} ${qtable} WHERE ${qs} = ? AND ${qh} IN (${chunk.map(() => "?").join(", ")})`,
      params: [scope, ...chunk],
    });
  }
  return queries;
}

export function getManyQueries(
  dialect: WireDialect,
  qtable: string,
  scope: string,
  hashes: readonly string[]
): SendQuery[] {
  const cols = ["hash", "payload", "revision", "content_hash"]
    .map((c) => quoteIdent(dialect, c))
    .join(", ");
  return byHashesQueries(dialect, qtable, `SELECT ${cols} FROM`, scope, hashes);
}

export function deleteHashesQueries(
  dialect: WireDialect,
  qtable: string,
  scope: string,
  hashes: readonly string[]
): SendQuery[] {
  return byHashesQueries(dialect, qtable, "DELETE FROM", scope, hashes);
}

export function upsertManyQueries(
  dialect: WireDialect,
  qtable: string,
  rows: readonly StoreRowInput[],
  mode: "replace" | "insertOnly"
): SendQuery[] {
  if (rows.length === 0) return [];
  const chunkSize =
    dialect === "sqlite" ? SQLITE_UPSERT_CHUNK : PG_MYSQL_UPSERT_CHUNK;
  const colList = STORE_COLUMNS.map((c) => quoteIdent(dialect, c)).join(", ");
  const updateCols = STORE_COLUMNS.slice(2);
  const queries: SendQuery[] = [];

  for (let start = 0; start < rows.length; start += chunkSize) {
    const chunk = rows.slice(start, start + chunkSize);
    const params: unknown[] = [];
    const tuples: string[] = [];
    for (const row of chunk) {
      const base = params.length;
      params.push(
        row.scope,
        row.hash,
        row.revision,
        row.contentHash,
        row.schemaHash,
        row.rulesHash,
        row.payload,
        row.updatedAt
      );
      tuples.push(
        dialect === "postgresql"
          ? `(${STORE_COLUMNS.map((_, idx) => `$${base + idx + 1}`).join(", ")})`
          : "(?, ?, ?, ?, ?, ?, ?, ?)"
      );
    }
    if (dialect === "mysql") {
      const prefix =
        mode === "insertOnly" ? "INSERT IGNORE INTO" : "INSERT INTO";
      const suffix =
        mode === "replace"
          ? ` ON DUPLICATE KEY UPDATE ${updateCols.map((c) => `\`${c}\` = VALUES(\`${c}\`)`).join(", ")}`
          : "";
      queries.push({
        sql: `${prefix} ${qtable} (${colList}) VALUES ${tuples.join(", ")}${suffix}`,
        params,
      });
    } else {
      const conflict =
        mode === "replace"
          ? ` ON CONFLICT ("scope", "hash") DO UPDATE SET ${updateCols.map((c) => `"${c}" = EXCLUDED."${c}"`).join(", ")}`
          : ' ON CONFLICT ("scope", "hash") DO NOTHING';
      queries.push({
        sql: `INSERT INTO ${qtable} (${colList}) VALUES ${tuples.join(", ")}${conflict}`,
        params,
      });
    }
  }
  return queries;
}

export function syncQueries(
  dialect: WireDialect,
  table: string,
  schema: string | undefined,
  qtable: string,
  scope: string,
  rows: readonly StoreRowInput[]
): SendQuery[] {
  if (dialect === "postgresql") {
    const lock: SendQuery = {
      sql: "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
      params: [JSON.stringify([schema ?? "", table, scope])],
    };
    const cleanup: SendQuery =
      rows.length === 0
        ? { sql: `DELETE FROM ${qtable} WHERE "scope" = $1`, params: [scope] }
        : {
            sql: `DELETE FROM ${qtable} WHERE "scope" = $1 AND NOT ("hash" = ANY($2::text[]))`,
            params: [scope, arrayLiteralText(rows.map((r) => r.hash))],
          };
    return [
      lock,
      cleanup,
      ...upsertManyQueries("postgresql", qtable, rows, "replace"),
    ];
  }
  return [
    clearScopeQuery(dialect, qtable, scope),
    ...upsertManyQueries(dialect, qtable, rows, "replace"),
  ];
}

export function pruneExceptQuery(
  dialect: WireDialect,
  qtable: string,
  scope: string,
  revision: string
): SendQuery {
  return {
    sql: `DELETE FROM ${qtable} WHERE ${quoteIdent(dialect, "scope")} = ${ph(dialect, 1)} AND ${quoteIdent(dialect, "revision")} <> ${ph(dialect, 2)}`,
    params: [scope, revision],
  };
}

export function clearScopeQuery(
  dialect: WireDialect,
  qtable: string,
  scope: string
): SendQuery {
  return {
    sql: `DELETE FROM ${qtable} WHERE ${quoteIdent(dialect, "scope")} = ${ph(dialect, 1)}`,
    params: [scope],
  };
}

export function listQuery(
  dialect: WireDialect,
  qtable: string,
  scope: string,
  revision?: string
): SendQuery {
  const q = (c: string) => quoteIdent(dialect, c);
  const cols = [
    "hash",
    "revision",
    "content_hash",
    "schema_hash",
    "rules_hash",
    "updated_at",
  ]
    .map(q)
    .join(", ");
  const filter =
    revision === undefined
      ? `${q("scope")} = ${ph(dialect, 1)}`
      : `${q("scope")} = ${ph(dialect, 1)} AND ${q("revision")} = ${ph(dialect, 2)}`;
  return {
    sql: `SELECT ${cols} FROM ${qtable} WHERE ${filter} ORDER BY ${q("hash")} ASC`,
    params: revision === undefined ? [scope] : [scope, revision],
  };
}

export interface ActiveEntryCheck {
  readonly hash: string;
  readonly contentHash: string;
}

/**
 * Builds preamble declarative `BatchGuard`s verifying that every `(hash, content_hash)`
 * pair is still active in `_viborm_programs` (and matches `revision` when pinned).
 */
export function verifyActiveGuards(
  dialect: WireDialect,
  qtable: string,
  scope: string,
  entries: readonly ActiveEntryCheck[],
  revision?: string
): BatchGuard[] {
  if (entries.length === 0) return [];
  const message =
    "Stored program plan is no longer active or was overwritten in the store.";
  if (dialect === "postgresql") {
    const hashes = arrayLiteralText(entries.map((e) => e.hash));
    const contentHashes = arrayLiteralText(entries.map((e) => e.contentHash));
    const params: unknown[] =
      revision !== undefined
        ? [scope, revision, hashes, contentHashes, entries.length]
        : [scope, hashes, contentHashes, entries.length];
    const [pRev, pH, pC, pLen] =
      revision !== undefined
        ? [' AND "revision" = $2', "$3", "$4", "$5"]
        : ["", "$2", "$3", "$4"];
    return [
      {
        check: `(SELECT COUNT(*) FROM ${qtable} WHERE "scope" = $1${pRev} AND ("hash", "content_hash") IN (SELECT * FROM unnest(${pH}::text[], ${pC}::text[]))) = ${pLen}`,
        params,
        message,
        tag: "verifyActive",
      },
    ];
  }

  const q = (c: string) => quoteIdent(dialect, c);
  const guards: BatchGuard[] = [];
  for (let i = 0; i < entries.length; i += SQLITE_VERIFY_CHUNK) {
    const chunk = entries.slice(i, i + SQLITE_VERIFY_CHUNK);
    const params: unknown[] = [scope];
    let where = `${q("scope")} = ?`;
    if (revision !== undefined) {
      where += ` AND ${q("revision")} = ?`;
      params.push(revision);
    }
    const pairs = chunk.map((entry) => {
      params.push(entry.hash, entry.contentHash);
      return `(${q("hash")} = ? AND ${q("content_hash")} = ?)`;
    });
    params.push(chunk.length);
    guards.push({
      check: `(SELECT COUNT(*) FROM ${qtable} WHERE ${where} AND (${pairs.join(" OR ")})) = ?`,
      params,
      message,
      tag: "verifyActive",
    });
  }
  return guards;
}
