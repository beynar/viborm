/**
 * A program being written: its statements and guards, and what one step
 * leaves for the next in the database itself.
 */
import {
  batchRefsCleanup,
  batchRefsRead,
  batchRefsSetup,
  batchRefsStore,
  batchRefsStoreLastInsertId,
  batchRefValueExpr,
  castBatchRefRead,
  indexedAssertion,
  indexedJudgement,
  mysqlRefRead,
  mysqlRefStore,
  mysqlRefStoreLastInsertId,
  pgAuthorizedReadRow,
  pgCteCapture,
} from "@adapters/shared/program-batch";
import type { RowSeriesSql } from "@adapters/shared/standard-sql";
import type { AnyDriver } from "@drivers/exports";
import { normalizedBindParameterLimit } from "@query-engine/bind-budget";
import { type Query, relations } from "@query-engine/raptor3/shared/query";
import type { Input } from "@query-engine/raptor3/shared/schema";
import { nameOf } from "@query-engine/raptor3/shared/terms";
import type { Statement } from "@query-engine/raptor3/write/send";
import type { PreparedGuardFailure } from "@query-engine/types";
import type { AnyModel } from "@schema/model";
import { Sql, sql } from "@sql";
import type { ProgramQueries } from "./queries";
import { Branch, type PlanState, widest } from "./statement";
import type { StepRef } from "./step";
import { mapValues, Ref, refuse, Token } from "./token";
import type {
  Fragment,
  PlanConditionalStatement,
  PlanGuard,
  PlanGuardCond,
  PlanRepeatedStatement,
  PlanStatement,
} from "./types";

/** What Cloudflare D1 takes of one statement. */
const D1_STATEMENT_BYTES = 100_000;

/** The most relations a statement may reference, over what its choices answer. */
function relationsIn(statement: Sql): number {
  let count = relations(statement);
  for (const value of Sql.peek(statement).values)
    if (value instanceof Branch)
      count += Math.max(...Object.values(value.arms).map(relationsIn));
  return count;
}

/** The constants MySQL reads once it runs a statement, not while it prepares it. */
const LATE: Readonly<Record<string, Sql>> = {
  TRUE: sql.raw("(SELECT MAX(TRUE))"),
  FALSE: sql.raw("(SELECT MAX(FALSE))"),
};

/**
 * `statement`, no arm of it a constant MySQL folds as it prepares it. It drops
 * the subquery beside one there, and then takes what that read for a read of
 * the table the statement writes (`ER_UPDATE_TABLE_USED`).
 */
function unfolded(statement: Sql): Sql {
  const { strings, values } = Sql.peek(statement);
  return new Sql(
    strings,
    values.map((value) =>
      value instanceof Branch
        ? new Branch(
            value.choice,
            mapValues(
              value.arms,
              (arm) => LATE[Sql.leafText(arm) ?? ""] ?? unfolded(arm)
            )
          )
        : value
    )
  );
}

/** Where a reference is kept until the program ends, and its number there. */
export interface Kept {
  readonly field: string;
  readonly number: number;
}

/** Whether `parts` binds parameter `bindIndex` (batch scratch refs are always top-level binds). */
const usesBind = (parts: readonly Fragment[], bindIndex: number): boolean =>
  parts.some(
    (part) => typeof part === "object" && "p" in part && part.p === bindIndex
  );

export class Script {
  readonly plan: PlanState;
  readonly reader: ProgramQueries;
  readonly driver: AnyDriver;
  readonly guards: PlanGuard[] = [];
  readonly #statements: PlanStatement[] = [];
  readonly #restoreStatements: PlanConditionalStatement[] = [];
  /** What the steps written so far say of their rows, by field. */
  readonly #left: Map<string, unknown>[] = [];
  #conds: readonly PlanGuardCond[] = [];
  #references = 0;
  #batch: Sql | undefined;
  #batchBind: number | undefined;

  constructor(plan: PlanState, reader: ProgramQueries, driver: AnyDriver) {
    this.plan = plan;
    this.reader = reader;
    this.driver = driver;
  }

  /** Runs `work` attaching `conds` to every statement emitted within it. */
  under<T>(conds: readonly PlanGuardCond[], work: () => T): T {
    const previous = this.#conds;
    this.#conds = conds;
    try {
      return work();
    } finally {
      this.#conds = previous;
    }
  }

  // --- statements ------------------------------------------------------------

  /** The position of `statement`, the last of the program so far. */
  add(statement: Sql): number {
    const { adapter } = this.reader;
    const parts = this.plan.fragments(statement);
    if (this.plan.target === "d1" && widest(parts) > D1_STATEMENT_BYTES)
      refuse(
        `The statement may exceed the ${D1_STATEMENT_BYTES} bytes D1 takes: declare fewer variable inputs.`
      );
    const bound = adapter.capabilities.relationsPerStatement;
    if (bound !== undefined && relationsIn(statement) > bound)
      refuse(`The statement references more than ${bound} relations.`);
    const entry: PlanStatement =
      this.#conds.length > 0 ? { w: this.#conds, s: parts } : parts;
    return this.#statements.push(entry) - 1;
  }

  /**
   * The position of `query`, after what tunes the index of a vector search it
   * may read. That holds until the program ends: `restore` puts it back where
   * other steps follow.
   */
  addRead({ sql: read, vectorSearch }: Query, restore = false): number {
    const tuning = vectorSearch && this.reader.adapter.vector.searchTuning;
    if (!tuning) return this.add(read);
    const { supportsTransactions, supportsBatch } = this.driver;
    if (!(supportsTransactions || supportsBatch))
      refuse(
        "Vector search tuning requires a driver with transactions or batches."
      );
    for (const statement of tuning.applyStatements(vectorSearch))
      this.add(statement);
    const at = this.add(read);
    if (restore)
      for (const statement of tuning.restoreStatements({})) this.add(statement);
    else
      for (const statement of tuning.restoreStatements({}))
        this.#restoreStatements.push({
          ...(this.#conds.length > 0 && { w: this.#conds }),
          s: this.plan.fragments(statement),
        });
    return at;
  }

  /**
   * Adds `query` transformed with its guard index, registering the guard on
   * the exact statement that runs the query (after any vector tuning statements).
   */
  addGuardedRead(
    query: Query,
    guard: Omit<PlanGuard, "statement">,
    build: (guardIndex: number) => Sql,
    restore = false
  ): number {
    const index = this.guards.length;
    const statement = this.addRead({ ...query, sql: build(index) }, restore);
    this.guards.push({ ...guard, statement });
    return statement;
  }

  /**
   * `statement` of `operation`, with the guard it is: one that asks, and stops
   * the program itself, or a write that judges the rows it leaves.
   */
  write(asked: Statement, operation: string): number {
    const { probe, premise, stops, model } = asked;
    const { dialect } = this.plan;
    const mutation =
      dialect === "mysql" && !premise ? unfolded(asked.sql) : asked.sql;
    if (!stops) return this.add(mutation);
    const { kind, message, relation, reason } = stops;
    const guard = this.guards.length;
    const statement = this.add(
      probe && premise
        ? indexedAssertion(this.reader.adapter, dialect, probe, premise, guard)
        : indexedJudgement(dialect, mutation, guard)
    );
    this.guards.push({
      statement,
      model: nameOf(model),
      operation,
      kind,
      message,
      ...(relation !== undefined && { relation }),
      ...(reason !== undefined && { reason }),
    });
    return statement;
  }

  /**
   * Adds a chunked multi-row statement driven by `rows` slot `slot`, with
   * optional create-judgement guard and genuine self-table read flag.
   */
  addRepeated(
    slot: number,
    series: RowSeriesSql,
    judged?: {
      readonly model: AnyModel;
      readonly stops: PreparedGuardFailure;
      readonly operation: string;
    },
    readsTarget = false
  ): number {
    const { adapter } = this.reader;
    const { dialect, target } = this.plan;
    const unfold = (part: Sql): Sql =>
      dialect === "mysql" && judged ? unfolded(part) : part;
    const prefix = unfold(series.prefix);
    const first = series.first && unfold(series.first);
    const row = unfold(series.row);
    let suffix = unfold(series.suffix);
    let guardIndex: number | undefined;
    if (judged) {
      guardIndex = this.guards.length;
      suffix = indexedJudgement(dialect, suffix, guardIndex);
    }
    const bound = adapter.capabilities.relationsPerStatement;
    if (
      bound !== undefined &&
      relationsIn(prefix) + relationsIn(first ?? row) + relationsIn(suffix) >
        bound
    )
      refuse(`The statement references more than ${bound} relations.`);
    const mp = normalizedBindParameterLimit(
      this.driver.maxBindParametersPerStatement
    );
    const entry: PlanRepeatedStatement = {
      ...(this.#conds.length > 0 && { w: this.#conds }),
      r: slot,
      p: this.plan.fragments(prefix),
      ...(first && { f: this.plan.fragments(first) }),
      t: this.plan.fragments(row),
      d: series.separator,
      x: this.plan.fragments(suffix),
      ...(mp !== undefined && { mp }),
      ...(target === "d1" && { mb: D1_STATEMENT_BYTES }),
      ...(readsTarget && { sc: 1 }),
    };
    const statement = this.#statements.push(entry) - 1;
    if (judged) {
      const { kind, message } = judged.stops;
      this.guards.push({
        statement,
        model: nameOf(judged.model),
        operation: judged.operation,
        kind,
        message,
      });
    }
    return statement;
  }

  /** Every statement, how many were put before the first one written, and any trailing `runMany` restore statements. */
  finish(): {
    statements: PlanStatement[];
    before: number;
    restore: PlanConditionalStatement[];
  } {
    if (!this.#batch)
      return {
        statements: this.#statements,
        before: 0,
        restore: this.#restoreStatements,
      };
    const { adapter } = this.reader;
    const batchBind = this.#batchBind!;
    let unconditionalScratch = false;
    const own = this.#statements.map((entry): PlanStatement => {
      if ("r" in entry) return entry;
      if ("s" in entry)
        return usesBind(entry.s, batchBind) ? { ...entry, u: 1 } : entry;
      if (usesBind(entry, batchBind)) unconditionalScratch = true;
      return entry;
    });
    const setup = batchRefsSetup(adapter);
    const lifecycle = [...setup, batchRefsCleanup(adapter, this.#batch)].map(
      (stmt): PlanStatement => {
        const parts = this.plan.fragments(stmt);
        return unconditionalScratch ? parts : { u: 2, s: parts };
      }
    );
    return {
      statements: [
        ...lifecycle.slice(0, setup.length),
        ...own,
        ...lifecycle.slice(setup.length),
      ],
      before: setup.length,
      restore: this.#restoreStatements,
    };
  }

  // --- references ------------------------------------------------------------

  /** The parameter that names this call's references among those of others. */
  get #call(): Sql {
    if (!this.#batch) {
      const { sql: freshSql, bind } = this.plan.freshWithBind();
      this.#batch = freshSql;
      this.#batchBind = bind;
    }
    return this.#batch;
  }
  /** A place for `field` of a row. */
  keep(field: string): Kept {
    return { field, number: this.#references++ };
  }
  /** Keeps `value`, an expression over `kept`'s own column of `model`. */
  store(model: AnyModel, { field, number }: Kept, value: Sql): Sql {
    const { adapter } = this.reader;
    const { dialect } = this.plan;
    if (dialect === "mysql") return mysqlRefStore(number, value);
    const { scalar, id } = this.#column(model, field);
    return batchRefsStore(
      adapter,
      this.#call,
      String(number),
      batchRefValueExpr(adapter, dialect, value, scalar, id)
    );
  }
  /** Keeps what the row `key` (or explicit `selector`) names holds of `kept`'s field. */
  capture(
    model: AnyModel,
    key: Input,
    kept: Kept,
    reader: ProgramQueries = this.reader,
    selector = reader.includeIdentities(model, [key]),
    forUpdate = false
  ): Sql {
    return this.store(
      model,
      kept,
      reader.locatedValue(model, kept.field, selector, forUpdate)
    );
  }
  /** Keeps the key `insert` generates, in the statements that replace it. */
  inserting(model: AnyModel, insert: Sql, kept: Kept): Sql[] {
    const { dialect } = this.plan;
    if (dialect === "postgresql")
      return [this.returning(model, insert, [kept])];
    return [
      insert,
      dialect === "mysql"
        ? mysqlRefStoreLastInsertId(kept.number)
        : batchRefsStoreLastInsertId(
            this.reader.adapter,
            this.#call,
            String(kept.number)
          ),
    ];
  }
  /** PostgreSQL: `mutation`, keeping what is asked of the row it leaves. */
  returning(
    model: AnyModel,
    mutation: Sql,
    kept: readonly Kept[],
    answer?: Parameters<typeof pgCteCapture>[3]
  ): Sql {
    const { adapter } = this.reader;
    return pgCteCapture(
      mutation,
      this.#call,
      kept.map(({ field, number }) => {
        const { scalar, id } = this.#column(model, field);
        return {
          key: String(number),
          column: adapter.identifiers.escape(
            this.reader.columnName(model, field)
          ),
          toText: (column: Sql) =>
            batchRefValueExpr(adapter, "postgresql", column, scalar, id),
        };
      }),
      answer
    );
  }
  /** PostgreSQL: one authorized observation asserting existence, capturing `kept`, and optionally projecting. */
  authorizedRead(
    model: AnyModel,
    read: Sql,
    columns: readonly Sql[],
    guard: number,
    kept: readonly Kept[],
    returnSelect?: (source: string) => Sql
  ): Sql {
    const { adapter } = this.reader;
    const captures = kept.map(({ field, number }) => {
      const { scalar, id } = this.#column(model, field);
      return {
        key: String(number),
        column: adapter.identifiers.escape(
          this.reader.columnName(model, field)
        ),
        toText: (column: Sql) =>
          batchRefValueExpr(adapter, "postgresql", column, scalar, id),
      };
    });
    return pgAuthorizedReadRow(
      read,
      columns,
      guard,
      captures.length > 0 ? this.#call : undefined,
      captures,
      returnSelect
    );
  }
  /** What `kept` stands for, as a value of the steps after. */
  reference(step: number, model: AnyModel, { field, number }: Kept): Ref {
    const { adapter } = this.reader;
    const { scalar, nullable, id } = this.#column(model, field);
    return new Ref(
      `Step ${step}'s '${field}'`,
      this.reader.columnOf(scalar, id),
      field,
      this.plan.dialect === "mysql"
        ? mysqlRefRead(number)
        : castBatchRefRead(
            adapter,
            this.plan.dialect,
            batchRefsRead(adapter, this.#call, String(number)),
            scalar,
            id
          ),
      nullable
    );
  }
  #column(model: AnyModel, field: string) {
    const { scalar, nullable } = this.reader.physical(model, field);
    return { scalar, nullable, id: this.reader.identifier(model, field) };
  }

  /** What a step leaves of its row: values known here, or references. */
  leave(step: number, fields: Map<string, unknown>): void {
    this.#left[step] = fields;
  }
  /** What `ref` stands for at `path`. */
  read({ step, field }: StepRef, path: string): unknown {
    const value = this.#left[step]!.get(field);
    return value instanceof Token ? value.at(path) : value;
  }
}
