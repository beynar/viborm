/**
 * The row a write would leave, judged in the statement that writes it: the
 * SQL an extension's `place` and `moves` rules add to an INSERT or an UPDATE.
 * The engine lowers predicates and names rows; what is judged, and how the
 * judgement rides the write, is stated here, beside what declares it.
 */
import { assembleAdapterSelect } from "@adapters/adapter-internals";
import {
  type JudgedSpelling,
  holds as judgedHolds,
  type TypedHead,
} from "@adapters/judged";
import type { RowSeriesSql } from "@adapters/shared/standard-sql";
import {
  NO_RELATIONS,
  type PreparedPredicate,
  type PreparedSelector,
  rowValue,
  throughDerived,
  wholeValue,
} from "@query-engine/raptor3/shared/query";
import type { Input } from "@query-engine/raptor3/shared/schema";
import type { SqlQueries } from "@query-engine/raptor3/shared/sql-queries";
import type { AnyModel } from "@schema/model";
import { Sql, sql } from "@sql";
import { fold } from "./layers";
import { readsAny } from "./reads";

function typedHead(
  q: SqlQueries,
  model: AnyModel
): { readonly fields: readonly string[]; readonly typed: TypedHead } {
  const a = q.adapter;
  const fields = q.schema.storedFields(model);
  const typed = q.alias();
  const from = q.table(model, typed);
  const head = assembleAdapterSelect(a, {
    columns: sql.join(
      fields.map((field) => q.column(model, field, typed)),
      ", "
    ),
    from,
    where: a.literals.false(),
  });
  return {
    fields,
    typed: {
      head,
      from,
      table: q.table(model),
      alias: typed,
      columns: fields.map((field) => q.columnName(model, field)),
    },
  };
}

/**
 * The rows of `model` a write produces, as ONE FROM item read under
 * `alias`: every stored field, each row's value as `row` lowers it (NULL
 * where it says nothing). The model's own columns type them, through an
 * empty read of the table, so a bound value takes its column's type where
 * PostgreSQL would resolve a bare parameter as text; how the rows follow
 * it is the dialect's (`typedRows`), so a chunk is bounded by its binds
 * alone.
 */
function producedRows(
  q: SqlQueries,
  spelling: JudgedSpelling,
  model: AnyModel,
  rows: readonly ((field: string) => Sql | undefined)[],
  alias: string
): Sql {
  const a = q.adapter;
  const { fields, typed } = typedHead(q, model);
  return spelling.typedRows(
    a,
    typed,
    rows.map((row) => fields.map((field) => row(field) ?? a.literals.null())),
    alias
  );
}
/**
 * The row read as `alias` does not reach itself through `relation`, a
 * to-one relation of its model to itself: no row its new target leads to,
 * that target included, is the row. The walk is physical, read under no
 * domain: a cycle through a row the caller cannot see is still a cycle.
 */
function outsideOwnSubtree(
  q: SqlQueries,
  model: AnyModel,
  relation: string,
  alias: string
): Sql {
  const a = q.adapter;
  const { cte, cteName, walk, childColumns } = q.walk(
    q.schema.membership(model, relation),
    alias,
    { depth: false, self: false },
    false
  );
  return a.filters.none(
    sql`${cte} ${assembleAdapterSelect(a, {
      columns: sql.raw("1"),
      from: a.identifiers.aliased(a.identifiers.escape(cteName), walk),
      where: q.sameRow(
        model,
        alias,
        childColumns.map((name) => a.identifiers.column(walk, name))
      ),
    })}`
  );
}
/**
 * `predicate` over a produced row whose fields' nullness the write states
 * (`nulls`: field to whether its value is null), each null test of such a
 * field replaced by its outcome: the values a write sets fold into its
 * judgement, so an arm on a key it leaves null does not reach the statement.
 * Only the row's own columns: a relation reads other rows, and is kept as it
 * is.
 */
const foldKnownNulls = (
  predicate: PreparedPredicate,
  nulls: ReadonlyMap<string, boolean>
): PreparedPredicate =>
  fold(
    predicate,
    // The conditions of a call were folded before it is judged: every leaf
    // here is an operation, which the first test only narrows.
    (leaf) =>
      leaf.kind === "operation" &&
      leaf.operator === "equals" &&
      leaf.target.kind === "column" &&
      leaf.target.path === undefined &&
      leaf.operand?.kind === "value" &&
      leaf.operand.value === null &&
      leaf.target.scalar.physical.scalar["~"].state.type !== "json"
        ? nulls.get(leaf.target.scalar.field)
        : undefined,
    false
  );
function guardSql(
  q: SqlQueries,
  spelling: JudgedSpelling,
  model: AnyModel,
  judged: Pick<PreparedSelector, "model" | "predicate"> | undefined,
  alias: string,
  nulls: ReadonlyMap<string, boolean>,
  from?: Sql,
  acyclic: readonly string[] = NO_RELATIONS,
  observe?: <T>(lower: () => T) => T
): Sql | undefined {
  const a = q.adapter;
  const outer = q.known;
  q.known = { alias, nulls, fold: foldKnownNulls };
  let lowered: Sql | undefined;
  try {
    lowered =
      judged &&
      (observe
        ? observe(() => q.lowerSelector(judged, alias))
        : q.lowerSelector(judged, alias));
  } finally {
    q.known = outer;
  }
  const conditions = [
    ...(lowered === undefined ? [] : [lowered]),
    ...acyclic.map((relation) => outsideOwnSubtree(q, model, relation, alias)),
  ];
  return conditions.length === 0
    ? undefined
    : a.subqueries.scalar(
        judgedHolds(a, spelling, a.operators.and(...conditions), from)
      );
}

/**
 * The SELECT `select` makes of the guard `judged` puts on the produced row
 * `from` reads (and, for each `acyclic` relation, the row outside its own
 * subtree), read with the statement's shared bodies: the adapter's
 * assertion, 1 or the statement that carries it fails before it writes.
 * `undefined` where nothing is left to judge: the call drops every layer
 * `judged` is made of (R6).
 */
function holds(
  q: SqlQueries,
  spelling: JudgedSpelling,
  model: AnyModel,
  judged: Pick<PreparedSelector, "model" | "predicate"> | undefined,
  alias: string,
  nulls: ReadonlyMap<string, boolean>,
  select: (guard: Sql) => Parameters<typeof assembleAdapterSelect>[1],
  from?: Sql,
  acyclic: readonly string[] = NO_RELATIONS
): Sql | undefined {
  return q.sharing(() => {
    const guard = guardSql(
      q,
      spelling,
      model,
      judged,
      alias,
      nulls,
      from,
      acyclic
    );
    return guard && assembleAdapterSelect(q.adapter, select(guard));
  });
}

function knownNulls(
  q: SqlQueries,
  model: AnyModel,
  written: ReadonlySet<string>,
  rows: readonly Input[]
): Map<string, boolean> {
  // A field's nullness folds where every row states the same one; a field
  // no row writes is null in each.
  const nulls = new Map<string, boolean>();
  for (const field of q.schema.storedFields(model)) {
    const states = new Set(
      rows.map((row) => {
        const value = written.has(field) ? row[field] : null;
        return value instanceof Sql
          ? undefined
          : value === null || value === undefined;
      })
    );
    const [state] = states;
    if (states.size === 1 && state !== undefined) nulls.set(field, state);
  }
  return nulls;
}

/**
 * The SELECT an INSERT of `rows` reads its values from when the rows it
 * creates are judged (R4): each row a value of the derived table, kept
 * where `judged` holds of it and failing the statement where it does not,
 * before any row is written or any constraint is checked. One statement:
 * nothing it writes is visible to its own judgement.
 */
export function producedSource(
  q: SqlQueries,
  spelling: JudgedSpelling,
  model: AnyModel,
  columns: readonly string[],
  rows: readonly Input[],
  judged: PreparedSelector
): Sql | undefined {
  const alias = q.alias();
  const written = new Set(columns);
  const from = producedRows(
    q,
    spelling,
    model,
    rows.map(
      (row) => (field) =>
        written.has(field) ? q.fieldValue(model, field, row[field]) : undefined
    ),
    alias
  );
  const nulls = knownNulls(q, model, written, rows);
  return holds(q, spelling, model, judged, alias, nulls, (guard) => ({
    columns: sql.join(
      columns.map((field) => q.column(model, field, alias)),
      ", "
    ),
    from,
    where: sql`${guard} = 1`,
  }));
}

/**
 * Structural SELECT for an INSERT of a dynamic row series judged by `judged`:
 * splits the FROM item into `{ prefix, first?, row, separator, suffix }` so
 * each chunk is assembled at execution time without pre-chunking in the store.
 */
export function producedRowSeries(
  q: SqlQueries,
  spelling: JudgedSpelling,
  model: AnyModel,
  columns: readonly string[],
  row: Input,
  judged: PreparedSelector,
  observe?: <T>(lower: () => T) => T
): RowSeriesSql | undefined {
  const a = q.adapter;
  const alias = q.alias();
  const written = new Set(columns);
  const { fields, typed } = typedHead(q, model);
  const rowCells = fields.map((field) =>
    written.has(field)
      ? q.fieldValue(model, field, row[field])
      : a.literals.null()
  );
  const from = spelling.typedRowSeries(a, typed, rowCells, alias);
  const nulls = knownNulls(q, model, written, [row]);
  const guard = q.sharing(() =>
    guardSql(
      q,
      spelling,
      model,
      judged,
      alias,
      nulls,
      undefined,
      NO_RELATIONS,
      observe
    )
  );
  if (!guard) return undefined;
  const selectCols = sql.join(
    columns.map((field) => q.column(model, field, alias)),
    ", "
  );
  return {
    ...from,
    prefix: sql`${a.clauses.select(selectCols)} ${a.clauses.from(from.prefix)}`,
    suffix: sql`${from.suffix} ${a.clauses.where(sql`${guard} = 1`)}`,
  };
}
/**
 * The WHERE of an UPDATE of `model` assigning `values` that judges the
 * rows it produces (R4): the keys of the rows `candidates` selects
 * (lowered at the alias it is handed; the first `limit` in key order),
 * read ONCE, before the statement writes any of them, each group of one
 * key kept where its produced row's assertion holds (the row as it stands
 * with the assignments applied, typed as {@link producedRows}): 1, or the
 * statement fails before it writes.
 *
 * An aggregate is computed over the rows its WHERE kept, so a row the
 * update does not write is never judged: a guard in a select list or a
 * WHERE is not, since PostgreSQL and MySQL flatten an `IN` subquery and
 * order its conditions by cost (measured: a viewed row's refused guard
 * raised before the predicate that excludes it). A set read once is
 * judged against the rows as they stand before the write, never against
 * a row the statement wrote earlier: SQLite and MySQL evaluate an
 * UPDATE's own SET row by row (measured: a team's lead demoted early made
 * its other members' new rows unwritable). On MySQL, which refuses to read
 * the written table from its own subquery, the set is a derived table,
 * materialized before the write (`#capped`'s form). `undefined` where
 * nothing is left to judge.
 */
export function producedWhere(
  q: SqlQueries,
  spelling: JudgedSpelling,
  model: AnyModel,
  candidates: (alias: string) => Sql | undefined,
  values: Input,
  judged: PreparedSelector | undefined,
  acyclic: readonly string[] = NO_RELATIONS,
  limit?: number
): Sql | undefined {
  if (judged === undefined && acyclic.length === 0) return undefined;
  const a = q.adapter;
  const row = q.alias();
  const produced = q.alias();
  const current = (field: string) => q.column(model, field, row);
  const rowKeys = q.schema.keys(model);
  // A value only the database computes (a list append, an exact
  // decimal's multiply or divide) has no value to judge: it is refused
  // where the judgement reads it (`updateValue`), and stands as it was
  // where nothing does, since no answer depends on it.
  const unread = (field: string) =>
    !(
      q.namesUpdate(model, field, values[field]) ||
      (judged?.predicate &&
        readsAny(judged.predicate, new Set([field]), rowKeys)) ||
      acyclic.some((relation) => {
        const edge = q.schema.membership(model, relation);
        return (
          edge.kind === "reference" &&
          edge.pairs.some((pair) => pair.source === field)
        );
      })
    );
  const from = producedRows(
    q,
    spelling,
    model,
    [
      (field) =>
        values[field] === undefined || unread(field)
          ? current(field)
          : q.updateValue(model, field, values[field], current(field)),
    ],
    produced
  );
  // A write's values hold no `undefined`: `schema.scalars` leaves it out.
  const nulls = new Map<string, boolean>();
  for (const [field, value] of Object.entries(values)) {
    const whole = wholeValue(value);
    if (whole && !(whole.value instanceof Sql))
      nulls.set(field, whole.value === null);
  }
  const keys = q.keyOrder(model).map(current);
  const set = holds(
    q,
    spelling,
    model,
    judged,
    produced,
    nulls,
    (guard) => ({
      columns: sql.join(keys, ", "),
      from: q.table(model, row),
      where: candidates(row),
      groupBy: sql.join(keys, ", "),
      having: sql`${a.aggregates.min(guard)} = 1`,
      ...(limit !== undefined && {
        orderBy: q.ascendingKeys(model, row),
        limit: q.value(limit),
      }),
    }),
    from,
    acyclic
  );
  if (set === undefined) return undefined;
  const table = model["~"].names.sql!;
  return a.operators.in(
    rowValue(q.keyOrder(model).map((field) => q.column(model, field, table))),
    a.subqueries.scalar(
      a.capabilities.supportsMutationTargetInSubquery
        ? set
        : throughDerived(a, set, q.alias())
    )
  );
}
