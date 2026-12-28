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
  pgCteCapture,
  pgRowCapture,
} from "@adapters/shared/program-batch";
import type { AnyDriver } from "@drivers/exports";
import { type Query, relations } from "@query-engine/raptor3/shared/query";
import type { Input } from "@query-engine/raptor3/shared/schema";
import { nameOf } from "@query-engine/raptor3/shared/terms";
import type { Statement } from "@query-engine/raptor3/write/send";
import type { AnyModel } from "@schema/model";
import { Sql, sql } from "@sql";
import type { ProgramQueries } from "./queries";
import { columnOf } from "./samples";
import { Branch, type PlanState, widest } from "./statement";
import type { StepRef } from "./step";
import { mapValues, Ref, refuse, Token } from "./token";
import type { Fragment, PlanGuard } from "./types";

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

export class Script {
  readonly plan: PlanState;
  readonly reader: ProgramQueries;
  readonly driver: AnyDriver;
  readonly guards: PlanGuard[] = [];
  readonly #statements: (readonly Fragment[])[] = [];
  /** What the steps written so far say of their rows, by field. */
  readonly #left: Map<string, unknown>[] = [];
  #references = 0;
  #batch: Sql | undefined;

  constructor(plan: PlanState, reader: ProgramQueries, driver: AnyDriver) {
    this.plan = plan;
    this.reader = reader;
    this.driver = driver;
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
    return this.#statements.push(parts) - 1;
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
    return at;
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

  /** Every statement, and how many were put before the first one written. */
  finish(): { statements: (readonly Fragment[])[]; before: number } {
    if (!this.#batch) return { statements: this.#statements, before: 0 };
    const { adapter } = this.reader;
    const written = this.#statements.length;
    const setup = batchRefsSetup(adapter);
    for (const statement of [...setup, batchRefsCleanup(adapter, this.#batch)])
      this.add(statement);
    const own = this.#statements.splice(0, written);
    return {
      statements: [
        ...this.#statements.splice(0, setup.length),
        ...own,
        ...this.#statements,
      ],
      before: setup.length,
    };
  }

  // --- references ------------------------------------------------------------

  /** The parameter that names this call's references among those of others. */
  get #call(): Sql {
    this.#batch ??= this.plan.fresh();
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
  /** Keeps what the row `key` names holds of `kept`'s field. */
  capture(model: AnyModel, key: Input, kept: Kept): Sql {
    const { reader } = this;
    const named = reader.includeIdentities(model, [key]);
    return this.store(
      model,
      kept,
      reader.locatedValue(model, kept.field, named)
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
  /** PostgreSQL: keeps the fields `rows` reads of one row, all in one statement. */
  capturing(rows: Sql, kept: readonly Kept[]): Sql {
    return pgRowCapture(
      rows,
      this.#call,
      kept.map(({ field, number }) => ({
        key: String(number),
        column: this.reader.adapter.identifiers.escape(field),
      }))
    );
  }
  /** What `kept` stands for, as a value of the steps after. */
  reference(step: number, model: AnyModel, { field, number }: Kept): Ref {
    const { adapter } = this.reader;
    const { scalar, nullable, id } = this.#column(model, field);
    return new Ref(
      `Step ${step}'s '${field}'`,
      columnOf(scalar, id),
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
