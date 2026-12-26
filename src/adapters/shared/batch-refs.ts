import { type Sql, sql } from "@sql";
import type { BatchId, BatchReferenceSqlAdapter } from "../adapter-core-types";

/**
 * The batch reference scratch table's name. The SQLite adapter spells it from
 * here, and SQLite migration introspection reads it to keep the scratch out of
 * a snapshot: on a transport without temporary objects (D1) the scratch is an
 * ordinary table in `main`.
 */
export const BATCH_REFS_TABLE = "__viborm_batch_refs";

interface OnConflictBatchRefsConfig {
  temporaryObjects?: boolean;
  lastInsertId?: () => Sql;
  /** The dialect's data-modifying CTE around an INSERT, storing its RETURNING. */
  storeReturning?: BatchReferenceSqlAdapter["storeReturning"];
}

interface BatchRefsConfig {
  table: Sql;
  batchIdColumn: Sql;
  keyColumn: Sql;
  valueColumn: Sql;
  createTable: Sql;
  castValue: (valueSql: Sql) => Sql;
  lastInsertId?: () => Sql;
  storeReturning?: BatchReferenceSqlAdapter["storeReturning"];
}

interface MySqlBatchRefsConfig extends BatchRefsConfig {
  duplicateValue: Sql;
}

export function createOnConflictBatchRefs(
  config: OnConflictBatchRefsConfig
): BatchReferenceSqlAdapter {
  const table = sql.raw(`"${BATCH_REFS_TABLE}"`);
  const create =
    config.temporaryObjects === false ? "CREATE TABLE" : "CREATE TEMP TABLE";
  const batchIdColumn = sql.raw('"batch_id"');
  const keyColumn = sql.raw('"ref_key"');
  const valueColumn = sql.raw('"ref_value"');
  const castValue = (valueSql: Sql) => sql`CAST((${valueSql}) AS TEXT)`;
  return createBatchRefs({
    table,
    batchIdColumn,
    keyColumn,
    valueColumn,
    createTable: sql.raw(
      `${create} IF NOT EXISTS "${BATCH_REFS_TABLE}" ("batch_id" TEXT NOT NULL, "ref_key" TEXT NOT NULL, "ref_value" TEXT, PRIMARY KEY ("batch_id", "ref_key"))`
    ),
    castValue,
    lastInsertId: config.lastInsertId,
    storeReturning: config.storeReturning,
    store: (batchId, key, valueSql) => {
      const value = castValue(valueSql);
      return sql`INSERT INTO ${table} (${batchIdColumn}, ${keyColumn}, ${valueColumn}) VALUES (${batchId}, ${key}, ${value}) ${sql.raw`ON CONFLICT`} (${batchIdColumn}, ${keyColumn}) DO UPDATE SET ${valueColumn} = EXCLUDED.${valueColumn}`;
    },
  });
}

export function createMySqlBatchRefs(
  config: MySqlBatchRefsConfig
): BatchReferenceSqlAdapter {
  return createBatchRefs({
    ...config,
    store: (batchId, key, valueSql) => {
      const value = config.castValue(valueSql);
      return sql`INSERT INTO ${config.table} (${config.batchIdColumn}, ${config.keyColumn}, ${config.valueColumn}) VALUES (${batchId}, ${key}, ${value}) ${sql.raw`ON DUPLICATE KEY UPDATE`} ${config.valueColumn} = ${config.duplicateValue}`;
    },
  });
}

function createBatchRefs(
  config: BatchRefsConfig & {
    store: (batchId: BatchId, key: string, valueSql: Sql) => Sql;
  }
): BatchReferenceSqlAdapter {
  const lastInsertId = config.lastInsertId;
  const storeReturning = config.storeReturning;
  // One owner of "how a generated increment key is stored": the CTE store is
  // the INSERT itself; the last insert id is a second statement after it.
  const storeInsertedKey: BatchReferenceSqlAdapter["storeInsertedKey"] =
    storeReturning
      ? (batchId, key, insert, column) => [
          storeReturning(batchId, key, insert, column),
        ]
      : lastInsertId
        ? (batchId, key, insert) => [
            insert,
            config.store(batchId, key, lastInsertId()),
          ]
        : undefined;

  return {
    setup: (_batchId) => [config.createTable],
    cleanup: (batchId) =>
      sql`DELETE FROM ${config.table} WHERE ${config.batchIdColumn} = ${batchId}`,
    store: config.store,
    read: (batchId, key) =>
      sql`(SELECT ${config.valueColumn} FROM ${config.table} WHERE ${config.batchIdColumn} = ${batchId} AND ${config.keyColumn} = ${key} ${sql.raw`LIMIT 1`})`,
    ...(lastInsertId
      ? {
          storeLastInsertId: (batchId: BatchId, key: string) =>
            config.store(batchId, key, lastInsertId()),
        }
      : {}),
    ...(storeReturning ? { storeReturning } : {}),
    ...(storeInsertedKey ? { storeInsertedKey } : {}),
  };
}
