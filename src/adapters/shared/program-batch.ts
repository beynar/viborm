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
import { Sql, sql } from "@sql";
import type { IdentifierColumn } from "@validation/primitives/id-codec";
import { getAdapterInternals } from "../adapter-internals";
import type { DatabaseAdapter } from "../database-adapter";
import { JUDGED } from "../judged";
import { GUARD_FAILURE_PARTS } from "./assertion-sentinel";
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

/** SQLite: the key the INSERT just before generated. */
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

// MySQL opens a temporary table once a statement, and a later step may read
// several references: there each is a variable of its session, which holds the
// value in its own type and collation. `index` numbers it in its program.

const mysqlRef = (index: number): Sql => sql.raw(`@__viborm_ref_${index}`);

export const mysqlRefStore = (index: number, value: Sql): Sql =>
  sql`SET ${mysqlRef(index)} := (${value})`;

/** The key the INSERT just before generated. */
export const mysqlRefStoreLastInsertId = (index: number): Sql =>
  mysqlRefStore(index, sql.raw("LAST_INSERT_ID()"));

export const mysqlRefRead = mysqlRef;

/** Structural marker for guard sentinel `index`; flattens to its SQL literal for direct execution and lowers to `{ g: index }` in plan compilation. */
export class GuardRef extends Sql {
  readonly index: number;
  constructor(index: number) {
    super([`'__viborm_assert__${index}'`], []);
    this.index = index;
  }
}

function guardFailureSqlMarker(dialect: WireDialect, guard: number): Sql {
  const [before, after] = GUARD_FAILURE_PARTS[dialect];
  return new Sql([before, after], [new GuardRef(guard)]);
}

/**
 * The statement that fails its batch unless `probe` finds a row, or finds none.
 *
 * Each database is given a text it cannot read, which puts the guard's number
 * in its failure ({@link ASSERTION_SENTINEL}), where the runner reads it.
 */
export function indexedAssertion(
  adapter: DatabaseAdapter,
  dialect: WireDialect,
  probe: Sql,
  premise: "exists" | "notExists",
  guard: number
): Sql {
  const not = sql.raw(premise === "exists" ? "" : "NOT ");
  const failure = guardFailureSqlMarker(dialect, guard);
  const answer = adapter.identifiers.escape("__viborm_assert__");
  return sql`SELECT CASE WHEN ${not}EXISTS (${probe}) THEN 1 ELSE ${failure} END AS ${answer}`;
}

/** `write`, whose judgement fails naming `guard` instead of itself. */
export function indexedJudgement(
  dialect: WireDialect,
  write: Sql,
  guard: number
): Sql {
  const { refused } = JUDGED[dialect]!;
  const [before, after] = GUARD_FAILURE_PARTS[dialect];
  const { strings, values } = Sql.peek(write);
  const outStrings: string[] = [];
  const outValues: unknown[] = [];
  for (let i = 0; i < strings.length; i++) {
    const parts = strings[i]!.split(refused);
    outStrings.push(parts[0]!);
    for (let j = 1; j < parts.length; j++) {
      outStrings[outStrings.length - 1] += before;
      outValues.push(new GuardRef(guard));
      outStrings.push(after + parts[j]!);
    }
    if (i < values.length) outValues.push(values[i]);
  }
  return new Sql(outStrings, outValues);
}

/** One reference a mutation leaves, from a column of the rows it returns. */
export interface BatchRefCapture {
  readonly key: string;
  /** The escaped column, unqualified. */
  readonly column: Sql;
  /** What is stored of it, where that is not its own text. */
  readonly toText?: (column: Sql) => Sql;
}

/** The references of the row the statement's `__viborm_m` holds. */
function pgStoreRow(batchId: Sql, captures: readonly BatchRefCapture[]): Sql {
  const rows = captures.map(
    ({ key, column, toText }) =>
      sql`SELECT ${batchId}, ${key}, CAST(${toText?.(column) ?? column} AS TEXT) FROM "__viborm_m"`
  );
  return sql`INSERT INTO "__viborm_batch_refs" ("batch_id", "ref_key", "ref_value") ${sql.join(rows, " UNION ALL ")} ON CONFLICT ("batch_id", "ref_key") DO UPDATE SET "ref_value" = EXCLUDED."ref_value"`;
}

/**
 * PostgreSQL: one authorized observation (`read`) that asserts a row exists
 * (raising `__viborm_assert__<guard>` on 0 rows regardless of planner join
 * ordering), optionally captures references from it, and optionally projects
 * the answer from the exact same observed row.
 */
export function pgAuthorizedReadRow(
  read: Sql,
  columns: readonly Sql[],
  guard: number,
  batchId?: Sql,
  captures?: readonly BatchRefCapture[],
  returnSelect?: (source: string) => Sql
): Sql {
  const failure = guardFailureSqlMarker("postgresql", guard);
  const assertRow = sql`SELECT CASE WHEN EXISTS (SELECT 1 FROM "__viborm_m") THEN 1 ELSE ${failure} END`;
  const observed =
    columns.length > 0
      ? sql`WITH "__viborm_m" (${sql.join(columns, ", ")}) AS (${read})`
      : sql`WITH "__viborm_m" AS (${read})`;
  const stored = captures?.length
    ? sql`, "__viborm_s" AS (${pgStoreRow(batchId!, captures)})`
    : sql.empty;
  if (!returnSelect)
    return sql`${observed}${stored} ${assertRow} AS "__viborm_assert__"`;
  return sql`${observed}${stored}, "__viborm_g" AS MATERIALIZED (${assertRow} AS "_g") SELECT "__viborm_r".* FROM "__viborm_g" LEFT JOIN (${returnSelect("__viborm_m")}) AS "__viborm_r" ON TRUE WHERE "__viborm_g"."_g" = 1`;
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
  const mutated = sql`WITH "__viborm_m" AS (${mutation} RETURNING ${sql.join([...returned.values()], ", ")})`;
  const stored = pgStoreRow(batchId, captures);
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
  dialect: "postgresql" | "sqlite",
  column: Sql,
  scalar: Scalar,
  id?: IdentifierColumn
): Sql {
  // SQLite's `hex` and `printf` answer a text for NULL.
  const present = (text: Sql): Sql =>
    dialect === "sqlite"
      ? sql`CASE WHEN ${column} IS NOT NULL THEN ${text} END`
      : text;
  if (id?.representation === "bytes")
    return present(adapter.expressions.blobToHex(column));
  if (dialect === "sqlite" && isSqliteReal(scalar))
    // A cast to text keeps 15 digits, and a double needs 17.
    return present(sql`printf('%!.17g', ${column})`);
  return column;
}

/**
 * A reference's text as the value `scalar`'s column holds, in that column's own
 * type: it is compared with one and assigned to one. `scalar` is a key's or one
 * a step passes on, so no list, document, bytes, vector or point.
 */
export function castBatchRefRead(
  adapter: DatabaseAdapter,
  dialect: "postgresql" | "sqlite",
  read: Sql,
  scalar: Scalar,
  id?: IdentifierColumn
): Sql {
  const { type, decimal } = scalar["~"].state;
  const { expressions } = adapter;
  if (id && id.representation !== "text")
    return expressions.idCast(read, id.representation);
  if (type === "decimal") return expressions.decimalCast(read, decimal!);
  if (dialect === "sqlite") {
    if (isSqliteReal(scalar)) return expressions.cast(read, "float");
    return SQLITE_INTEGERS.has(type) ||
      (type === "datetime" && sqliteForm(scalar) === "epochMillis")
      ? expressions.cast(read, "bigint")
      : read;
  }
  const target = postgresType(adapter, scalar);
  return sql`CAST(${read} AS ${typeof target === "string" ? sql.raw(target) : target})`;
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
