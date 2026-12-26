/**
 * The SQL of a program of several statements: the references one leaves for the
 * next, and the guards that stop it.
 *
 * Only the program compiler imports this module, so no adapter and no
 * application carries it. An adapter does not name its dialect; where these
 * spellings differ, the caller gives the dialect its driver declares.
 */

import { UnsupportedOperationError } from "@errors";
import type { Scalar } from "@schema/scalars/base";
import { sqliteDateTimePhysicalForm } from "@schema/scalars/datetime/physical";
import { nativeTypeFor } from "@schema/scalars/native-types-core";
import { type Sql, sql } from "@sql";
import type { IdentifierColumn } from "@validation/primitives/id-codec";
import { getAdapterInternals } from "../adapter-internals";
import type { DatabaseAdapter } from "../database-adapter";
import type { WireDialect } from "./wire-encode";

// The references of a batch. The adapter spells them for the engine's batches
// too; a program names its own by a parameter.

export const batchRefsSetup = (adapter: DatabaseAdapter): Sql[] =>
  getAdapterInternals(adapter).batchRefs.setup("");

export const batchRefsCleanup = (adapter: DatabaseAdapter, batchId: Sql): Sql =>
  getAdapterInternals(adapter).batchRefs.cleanup(batchId);

export const batchRefsStore = (
  adapter: DatabaseAdapter,
  batchId: Sql,
  key: string,
  value: Sql
): Sql => getAdapterInternals(adapter).batchRefs.store(batchId, key, value);

/** SQLite and MySQL: the key the INSERT just before generated. */
export const batchRefsStoreLastInsertId = (
  adapter: DatabaseAdapter,
  batchId: Sql,
  key: string
): Sql =>
  getAdapterInternals(adapter).batchRefs.storeLastInsertId!(batchId, key);

export const batchRefsRead = (
  adapter: DatabaseAdapter,
  batchId: Sql,
  key: string
): Sql => getAdapterInternals(adapter).batchRefs.read(batchId, key);

/**
 * The statement that fails its batch unless `probe` finds a row, or finds none.
 *
 * PostgreSQL and SQLite put the guard's number in their failure, where the
 * runner reads it. MySQL's words are its own, so its assertion is the adapter's
 * and the runner goes by the statement that failed. `lock` holds the found rows
 * until the end of the transaction.
 */
export function indexedAssertion(
  adapter: DatabaseAdapter,
  dialect: WireDialect,
  probe: Sql,
  premise: "exists" | "notExists",
  guard: number,
  lock = false
): Sql {
  const checked =
    lock && premise === "exists" && adapter.capabilities.supportsRowLocks
      ? sql`${probe} FOR UPDATE`
      : probe;
  if (dialect === "mysql") return adapter.assertions[premise](checked);
  const not = sql.raw(premise === "exists" ? "" : "NOT ");
  const failure = sql.raw(
    dialect === "sqlite"
      ? `json_extract('{}', '__viborm_assert__${guard}')`
      : `CAST((SELECT '__viborm_assert__${guard}') AS integer)`
  );
  return sql`SELECT CASE WHEN ${not}EXISTS (${checked}) THEN 1 ELSE ${failure} END AS "__viborm_assert__"`;
}

/** One reference a mutation leaves, from a column of the rows it returns. */
export interface BatchRefCapture {
  readonly key: string;
  /** The escaped column, unqualified. */
  readonly column: Sql;
  /** What is stored of it, where that is not its own text. */
  readonly toText?: (column: Sql) => Sql;
}

/**
 * PostgreSQL: `mutation` and the references read from the row it returns, in
 * one statement. With `returnSelect` that statement answers its SELECT over the
 * returned rows, which hold `columns` too.
 */
export function pgCteCapture(
  mutation: Sql,
  batchId: Sql,
  captures: readonly BatchRefCapture[],
  returnSelect?: {
    readonly columns: readonly Sql[];
    readonly select: (source: string) => Sql;
  }
): Sql {
  // A column returned twice would be ambiguous to whoever reads it.
  const returned = new Map<string, Sql>();
  for (const column of [
    ...captures.map((capture) => capture.column),
    ...(returnSelect?.columns ?? []),
  ])
    returned.set(column.toStatement(), column);
  const rows = captures.map(
    ({ key, column, toText }) =>
      sql`SELECT ${batchId}, ${key}, CAST(${toText?.(column) ?? column} AS TEXT) FROM "__viborm_m"`
  );
  const mutated = sql`WITH "__viborm_m" AS (${mutation} RETURNING ${sql.join([...returned.values()], ", ")})`;
  const stored = sql`INSERT INTO "__viborm_batch_refs" ("batch_id", "ref_key", "ref_value") ${sql.join(rows, " UNION ALL ")} ON CONFLICT ("batch_id", "ref_key") DO UPDATE SET "ref_value" = EXCLUDED."ref_value"`;
  return returnSelect
    ? sql`${mutated}, "__viborm_s" AS (${stored}) ${returnSelect.select("__viborm_m")}`
    : sql`${mutated} ${stored}`;
}

/**
 * What a reference keeps of `column`, such that its text names the same value:
 * the store casts it to text, and {@link castBatchRefRead} reads it back.
 */
export function batchRefValueExpr(
  adapter: DatabaseAdapter,
  dialect: WireDialect,
  column: Sql,
  scalar: Scalar,
  id?: IdentifierColumn
): Sql {
  const { type } = scalar["~"].state;
  const { expressions } = adapter;
  // SQLite's `hex` and `printf` answer a text for NULL.
  const present = (text: Sql): Sql =>
    dialect === "sqlite"
      ? sql`CASE WHEN ${column} IS NOT NULL THEN ${text} END`
      : text;
  if (id?.representation === "bytes" || type === "blob")
    return present(expressions.blobToHex(column));
  if (dialect === "sqlite" && isSqliteReal(scalar))
    // A cast to text keeps 15 digits, and a double needs 17.
    return present(sql`printf('%!.17g', ${column})`);
  // MySQL writes a FLOAT with 6 digits, and the double it is with them all.
  if (dialect === "mysql" && type === "number")
    return expressions.cast(column, "float");
  return column;
}

/**
 * A reference's text as the value `scalar`'s column holds, in that column's own
 * type: it is compared with one and assigned to one. `scalar` is a key's, so no
 * list, vector or point.
 */
export function castBatchRefRead(
  adapter: DatabaseAdapter,
  dialect: WireDialect,
  read: Sql,
  scalar: Scalar,
  id?: IdentifierColumn
): Sql {
  const { type, decimal } = scalar["~"].state;
  const { expressions } = adapter;
  if (id && id.representation !== "text")
    return expressions.idCast(read, id.representation);
  if (type === "blob") return expressions.idCast(read, "bytes");
  if (type === "decimal") return expressions.decimalCast(read, decimal!);
  if (dialect === "sqlite") {
    if (isSqliteReal(scalar)) return expressions.cast(read, "float");
    return SQLITE_INTEGERS.has(type) ||
      (type === "datetime" && sqliteForm(scalar) === "epochMillis")
      ? expressions.cast(read, "bigint")
      : read;
  }
  const target =
    dialect === "mysql" ? mysqlTarget(scalar) : postgresType(adapter, scalar);
  return target === undefined
    ? read
    : sql`CAST(${read} AS ${typeof target === "string" ? sql.raw(target) : target})`;
}

type ScalarType = Scalar["~"]["state"]["type"];

const SQLITE_INTEGERS: ReadonlySet<string> = new Set([
  "int",
  "bigint",
  "boolean",
]);

const sqliteForm = (scalar: Scalar) =>
  sqliteDateTimePhysicalForm(scalar["~"].nativeType);

const isSqliteReal = (scalar: Scalar): boolean => {
  const { type } = scalar["~"].state;
  return (
    type === "number" ||
    (type === "datetime" && sqliteForm(scalar) === "julianDay")
  );
};

const MYSQL_UNSIGNED = /UNSIGNED/;
/** MySQL's cast targets; every other type is compared as the text it is. */
const MYSQL_TARGETS: Readonly<Partial<Record<ScalarType, string>>> = {
  int: "SIGNED",
  bigint: "SIGNED",
  boolean: "UNSIGNED",
  number: "DOUBLE",
  datetime: "DATETIME(6)",
  date: "DATE",
  time: "TIME(6)",
  json: "JSON",
};

function mysqlTarget(scalar: Scalar): string | undefined {
  const target = MYSQL_TARGETS[scalar["~"].state.type];
  // Past 2^63 a signed cast wraps.
  return target === "SIGNED" &&
    MYSQL_UNSIGNED.test(
      nativeTypeFor(scalar["~"].nativeType, "mysql")?.type ?? ""
    )
    ? "UNSIGNED"
    : target;
}

/** The types PostgreSQL's columns have where the model declares none. */
const POSTGRES_TYPES: Readonly<Partial<Record<ScalarType, string>>> = {
  string: "text",
  int: "integer",
  bigint: "bigint",
  number: "double precision",
  boolean: "boolean",
  datetime: "timestamp",
  date: "date",
  time: "time",
  json: "jsonb",
};

function postgresType(adapter: DatabaseAdapter, scalar: Scalar): string | Sql {
  const { type, withTimezone, enumName } = scalar["~"].state;
  const declared = nativeTypeFor(scalar["~"].nativeType, "pg");
  if (declared) return declared.type;
  if (type !== "enum")
    return `${POSTGRES_TYPES[type]}${withTimezone ? "tz" : ""}`;
  if (enumName) return adapter.identifiers.table(enumName);
  // Its type is named after its table and column, which a scalar does not know.
  throw new UnsupportedOperationError(
    "A program cannot pass on the value of an enum without a name on PostgreSQL. Name it with .name()."
  );
}
