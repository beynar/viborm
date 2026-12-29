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

export const utf8Bytes = (value: string): number => UTF8.encode(value).length;

export function validateIdentifier(value: unknown, label: string): string {
  if (typeof value !== "string")
    throw new ProgramError("INVALID_INPUT", `${label} must be a string.`);
  if (value.includes("\0"))
    throw new ProgramError(
      "INVALID_INPUT",
      `${label} cannot contain NUL bytes.`
    );
  const bytes = utf8Bytes(value);
  if (bytes < 1 || bytes > MAX_IDENT_BYTES)
    throw new ProgramError(
      "INVALID_INPUT",
      `${label} must be between 1 and ${MAX_IDENT_BYTES} UTF-8 bytes.`
    );
  return value;
}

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

function fnv1a32Hex(input: string): string {
  const bytes = UTF8.encode(input);
  let hash = 0x81_1c_9d_c5;
  for (const b of bytes) {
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
  if (utf8Bytes(table) <= 49) return `${table}_scope_rev_idx`;
  return `${truncateUtf8(table, 40)}_${fnv1a32Hex(table)}_sr_idx`;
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
      sql: `CREATE INDEX IF NOT EXISTS ${idx} ON ${qt} ("scope", "revision")`,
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
 * and unrelated or similarly prefixed tables (e.g. `_viborm_programs-old`).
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
        const rx = new RegExp(
          `relation "(?:${prefix})${escTable}" does not exist`,
          "i"
        );
        if (rx.test(msg)) return true;
      }
    } else if (dialect === "sqlite") {
      const normalized = msg
        .trim()
        .replace(SQLITE_ERROR_PREFIX, "")
        .replace(SQLITE_ERROR_SUFFIX, "")
        .trim();
      const rx = new RegExp(
        `^no such table:\\s*(?:(?:["\`\\[]?(?:main|temp|[^"\`\\]\\s.]+)["\`\\]]?\\.)?)(?:["\`\\[]${escTable}["\`\\]]|${escTable})\\s*$`,
        "i"
      );
      if (rx.test(normalized)) return true;
    } else if (rec.code === "ER_NO_SUCH_TABLE" || rec.errno === 1146) {
      const rx = new RegExp(
        `Table '(?:[^']*\\.)?${escTable}' doesn't exist`,
        "i"
      );
      if (rx.test(msg)) return true;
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
  if (value === null || value === undefined) return null;
  return decodeStoreText(value);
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

export function getManyQueries(
  dialect: WireDialect,
  qtable: string,
  scope: string,
  hashes: readonly string[]
): SendQuery[] {
  if (hashes.length === 0) return [];
  if (dialect === "postgresql") {
    return [
      {
        sql: `SELECT "hash", "payload", "revision", "content_hash" FROM ${qtable} WHERE "scope" = $1 AND "hash" = ANY($2::text[])`,
        params: [scope, arrayLiteralText(hashes)],
      },
    ];
  }
  const qs = quoteIdent(dialect, "scope");
  const qh = quoteIdent(dialect, "hash");
  const qp = quoteIdent(dialect, "payload");
  const qr = quoteIdent(dialect, "revision");
  const qc = quoteIdent(dialect, "content_hash");
  const queries: SendQuery[] = [];
  for (let i = 0; i < hashes.length; i += SQLITE_GET_CHUNK) {
    const chunk = hashes.slice(i, i + SQLITE_GET_CHUNK);
    const placeholders = chunk.map(() => "?").join(", ");
    queries.push({
      sql: `SELECT ${qh}, ${qp}, ${qr}, ${qc} FROM ${qtable} WHERE ${qs} = ? AND ${qh} IN (${placeholders})`,
      params: [scope, ...chunk],
    });
  }
  return queries;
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
  const cols = [
    "scope",
    "hash",
    "revision",
    "content_hash",
    "schema_hash",
    "rules_hash",
    "payload",
    "updated_at",
  ].map((c) => quoteIdent(dialect, c));
  const colList = cols.join(", ");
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
          ? `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6}, $${base + 7}, $${base + 8})`
          : "(?, ?, ?, ?, ?, ?, ?, ?)"
      );
    }
    if (dialect === "mysql") {
      const prefix =
        mode === "insertOnly" ? "INSERT IGNORE INTO" : "INSERT INTO";
      const suffix =
        mode === "replace"
          ? " ON DUPLICATE KEY UPDATE `revision` = VALUES(`revision`), `content_hash` = VALUES(`content_hash`), `schema_hash` = VALUES(`schema_hash`), `rules_hash` = VALUES(`rules_hash`), `payload` = VALUES(`payload`), `updated_at` = VALUES(`updated_at`)"
          : "";
      queries.push({
        sql: `${prefix} ${qtable} (${colList}) VALUES ${tuples.join(", ")}${suffix}`,
        params,
      });
    } else {
      const conflict =
        mode === "replace"
          ? ' ON CONFLICT ("scope", "hash") DO UPDATE SET "revision" = EXCLUDED."revision", "content_hash" = EXCLUDED."content_hash", "schema_hash" = EXCLUDED."schema_hash", "rules_hash" = EXCLUDED."rules_hash", "payload" = EXCLUDED."payload", "updated_at" = EXCLUDED."updated_at"'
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
    const lockKey = JSON.stringify([schema ?? "", table, scope]);
    const lock: SendQuery = {
      sql: "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
      params: [lockKey],
    };
    if (rows.length === 0) {
      return [
        lock,
        { sql: `DELETE FROM ${qtable} WHERE "scope" = $1`, params: [scope] },
      ];
    }
    return [
      lock,
      {
        sql: `DELETE FROM ${qtable} WHERE "scope" = $1 AND NOT ("hash" = ANY($2::text[]))`,
        params: [scope, arrayLiteralText(rows.map((r) => r.hash))],
      },
      ...upsertManyQueries("postgresql", qtable, rows, "replace"),
    ];
  }
  const qs = quoteIdent(dialect, "scope");
  return [
    { sql: `DELETE FROM ${qtable} WHERE ${qs} = ?`, params: [scope] },
    ...upsertManyQueries(dialect, qtable, rows, "replace"),
  ];
}

export function pruneExceptQuery(
  dialect: WireDialect,
  qtable: string,
  scope: string,
  revision: string
): SendQuery {
  const qs = quoteIdent(dialect, "scope");
  const qr = quoteIdent(dialect, "revision");
  return {
    sql:
      dialect === "postgresql"
        ? `DELETE FROM ${qtable} WHERE ${qs} = $1 AND ${qr} <> $2`
        : `DELETE FROM ${qtable} WHERE ${qs} = ? AND ${qr} <> ?`,
    params: [scope, revision],
  };
}

export function deleteHashesQueries(
  dialect: WireDialect,
  qtable: string,
  scope: string,
  hashes: readonly string[]
): SendQuery[] {
  if (hashes.length === 0) return [];
  if (dialect === "postgresql") {
    return [
      {
        sql: `DELETE FROM ${qtable} WHERE "scope" = $1 AND "hash" = ANY($2::text[])`,
        params: [scope, arrayLiteralText(hashes)],
      },
    ];
  }
  const qs = quoteIdent(dialect, "scope");
  const qh = quoteIdent(dialect, "hash");
  const queries: SendQuery[] = [];
  for (let i = 0; i < hashes.length; i += SQLITE_GET_CHUNK) {
    const chunk = hashes.slice(i, i + SQLITE_GET_CHUNK);
    const placeholders = chunk.map(() => "?").join(", ");
    queries.push({
      sql: `DELETE FROM ${qtable} WHERE ${qs} = ? AND ${qh} IN (${placeholders})`,
      params: [scope, ...chunk],
    });
  }
  return queries;
}

export function clearScopeQuery(
  dialect: WireDialect,
  qtable: string,
  scope: string
): SendQuery {
  const qs = quoteIdent(dialect, "scope");
  return {
    sql:
      dialect === "postgresql"
        ? `DELETE FROM ${qtable} WHERE ${qs} = $1`
        : `DELETE FROM ${qtable} WHERE ${qs} = ?`,
    params: [scope],
  };
}

export function listQuery(
  dialect: WireDialect,
  qtable: string,
  scope: string,
  revision?: string
): SendQuery {
  const qs = quoteIdent(dialect, "scope");
  const qh = quoteIdent(dialect, "hash");
  const qr = quoteIdent(dialect, "revision");
  const qc = quoteIdent(dialect, "content_hash");
  const qsh = quoteIdent(dialect, "schema_hash");
  const qrh = quoteIdent(dialect, "rules_hash");
  const qu = quoteIdent(dialect, "updated_at");
  const select = `SELECT ${qh}, ${qr}, ${qc}, ${qsh}, ${qrh}, ${qu} FROM ${qtable}`;
  if (revision === undefined) {
    return {
      sql:
        dialect === "postgresql"
          ? `${select} WHERE ${qs} = $1 ORDER BY ${qh} ASC`
          : `${select} WHERE ${qs} = ? ORDER BY ${qh} ASC`,
      params: [scope],
    };
  }
  return {
    sql:
      dialect === "postgresql"
        ? `${select} WHERE ${qs} = $1 AND ${qr} = $2 ORDER BY ${qh} ASC`
        : `${select} WHERE ${qs} = ? AND ${qr} = ? ORDER BY ${qh} ASC`,
    params: [scope, revision],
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
    if (revision !== undefined) {
      return [
        {
          check: `(SELECT COUNT(*) FROM ${qtable} WHERE "scope" = $1 AND "revision" = $2 AND ("hash", "content_hash") IN (SELECT * FROM unnest($3::text[], $4::text[]))) = $5`,
          params: [scope, revision, hashes, contentHashes, entries.length],
          message,
          tag: "verifyActive",
        },
      ];
    }
    return [
      {
        check: `(SELECT COUNT(*) FROM ${qtable} WHERE "scope" = $1 AND ("hash", "content_hash") IN (SELECT * FROM unnest($2::text[], $3::text[]))) = $4`,
        params: [scope, hashes, contentHashes, entries.length],
        message,
        tag: "verifyActive",
      },
    ];
  }

  const qs = quoteIdent(dialect, "scope");
  const qr = quoteIdent(dialect, "revision");
  const qh = quoteIdent(dialect, "hash");
  const qc = quoteIdent(dialect, "content_hash");
  const guards: BatchGuard[] = [];
  for (let i = 0; i < entries.length; i += SQLITE_VERIFY_CHUNK) {
    const chunk = entries.slice(i, i + SQLITE_VERIFY_CHUNK);
    const params: unknown[] = [scope];
    let where = `${qs} = ?`;
    if (revision !== undefined) {
      where += ` AND ${qr} = ?`;
      params.push(revision);
    }
    const pairs = chunk.map((entry) => {
      params.push(entry.hash, entry.contentHash);
      return `(${qh} = ? AND ${qc} = ?)`;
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
