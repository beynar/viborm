/**
 * One call in SQL: what it is, where its statements go, and what a read or a
 * write asks of both. A read is one statement, sent and decoded here; a write
 * is the write path's (`../write`), which asks this for what a statement can
 * answer and for the failure a caller sees.
 */
import type {
  DatabaseAdapter,
  VectorSearchPlan,
  VectorSearchTuning,
} from "@adapters/database-adapter";
import type { AnyDriver } from "@drivers/driver";
import {
  borrowPositionalResult,
  resolvePositionalResultDriver,
} from "@drivers/positional-result";
import { transferPreparedStatement } from "@drivers/prepared-statement-provenance";
import type {
  BatchQuery,
  QueryExecutionContext,
  QueryResult,
} from "@drivers/types";
import {
  QueryEngineError,
  QueryError,
  retainWriteOutcomeFailure,
  TransactionError,
  UnsupportedOperationError,
  VibORMErrorCode,
} from "@errors";
import { type AnyModel, getModelKeyCatalog } from "@schema/model";
import { Sql, sql } from "@sql";
import {
  compileBindBudgetChunks,
  normalizedBindParameterLimit,
} from "../../bind-budget";
import type { PreparedBatchOperation } from "../../types";
import type { Sent, Statement } from "../write/send";
import {
  InvalidRelationResult,
  InvalidScalarResult,
  RecursiveOutputOverBudget,
} from "./decoder";
import { InsertValue } from "./insert-value";
import {
  type PreparedProjection,
  type Queries,
  type Query,
  type Read,
  type ResultRefusal,
  refusesWhileDecoding,
  returningSafeProjection,
  throughDerived,
} from "./query";
import { type EngineBackend, engineBackend } from "./query-backend";
import type { CallScope } from "./row-scope";
import {
  type EngineSchema,
  type Input,
  type Operation,
  record,
} from "./schema";
import { SqlQueries } from "./sql-queries";
import { hasOwn, listed, nameOf, tableOf } from "./terms";

/** The rows a write returns, named where a statement answers over them. */
const MUTATION_ROWS = "__viborm_mutation";
/** That answer, kept apart where it opens a CTE of its own. */
const MUTATION_ANSWER = "__viborm_answer";

const ATOMIC_RESOLUTION_OPERATIONS: ReadonlySet<string> = new Set([
  "update",
  "delete",
  "upsert",
]);

/** One member of a caller's unit, run so that its failure undoes only itself. */
export type MemberRollback = <T>(
  execute: (driver: AnyDriver) => Promise<T>,
  context: QueryExecutionContext
) => Promise<T>;

/** Where a write says what it left durable, to what listens for it. */
export interface WriteOutcomeSeam {
  readonly committedSegment?: () => Promise<void>;
  readonly mayBeVisible?: () => Promise<void>;
}

/** Whose unit the call runs in: its own, or a transaction its caller holds. */
export type ExecutionBinding =
  | {
      readonly kind: "borrowed-transaction";
      readonly driver: AnyDriver;
      readonly memberRollback?: MemberRollback;
      readonly operationRegion?: MemberRollback;
      readonly writeOutcome?: WriteOutcomeSeam;
    }
  | { readonly kind: "standalone"; readonly writeOutcome?: WriteOutcomeSeam };

export class SqlOperationContext {
  readonly schema: EngineSchema;
  readonly scope: CallScope | undefined;
  readonly modelName: string;
  readonly operation: Operation;
  readonly driver: AnyDriver & { readonly adapter: DatabaseAdapter };
  readonly backend: EngineBackend | undefined;
  /** Whether the call owns its unit, or prepares a package for an owner. */
  readonly #owner: "standalone" | "borrowed-transaction" | "batch-preparation";
  readonly #caller: QueryExecutionContext | undefined;
  /** The view the call's read was prepared by, where its preparer names one. */
  readonly #reader: Queries | undefined;
  #queries: SqlQueries | undefined;
  #correlation: string | undefined;
  #package: PreparedBatchOperation<unknown> | undefined;

  constructor(
    schema: EngineSchema,
    factoryDriver: AnyDriver,
    modelName: string,
    operation: Operation,
    binding?: ExecutionBinding,
    preparing = false,
    caller?: QueryExecutionContext,
    scope?: CallScope,
    reader?: Queries
  ) {
    this.schema = schema;
    this.scope = scope;
    this.modelName = modelName;
    this.operation = operation;
    this.#caller = caller;
    this.#reader = reader;
    this.#owner = preparing
      ? "batch-preparation"
      : (binding?.kind ?? "standalone");
    this.driver = (
      binding?.kind === "borrowed-transaction" ? binding.driver : factoryDriver
    ) as this["driver"];
    // The language is the driver's the call was made on: a transaction's view of it writes the same.
    this.backend =
      factoryDriver.backend && engineBackend(factoryDriver.backend);
  }

  /**
   * The call's own statement owner: the aliases it counts and the rows its
   * statements read are this call's. Made where the call first states or
   * decodes with it, which a read answered by the driver it was prepared for
   * never does ({@link #decoder}).
   */
  get queries(): SqlQueries {
    return (this.#queries ??= new (this.backend?.queries ?? SqlQueries)(
      this.schema,
      this.driver.adapter,
      this.driver.result,
      this.scope?.domain,
      this.scope
    ) as SqlQueries);
  }

  /**
   * What decodes a read's rows. The view that prepared the read does, where
   * the call has no row scope and the driver that answers is the one that
   * view was made for: decoding reads the adapter and the driver's parser and
   * nothing of a statement, and compiles its reader per batch either way. A
   * statement owner made only to decode was 4 % of a `findUnique`'s client
   * CPU and 0.7 kB. Any other call decodes with its own.
   */
  get #decoder(): Queries {
    const reader = this.#reader;
    return reader && !this.scope && reader.decs(this.driver)
      ? reader
      : this.queries;
  }

  /** What every statement of the call is attributed to. */
  get attribution(): QueryExecutionContext {
    return this.#caller ?? this.#own;
  }

  /** The call's own record of itself: an error's meta, whoever the caller is. */
  get #own(): QueryExecutionContext {
    return {
      model: this.modelName,
      operation: this.operation,
      correlationId: (this.#correlation ??= crypto.randomUUID()),
    };
  }

  /** The failure a caller sees: a value the result could not hold says so in the call's words. */
  failure(error: unknown): unknown {
    const { operation, modelName: model } = this;
    if (error instanceof InvalidScalarResult) {
      const driver = this.driver.driverName;
      const { scalarType, reason } = error;
      return new QueryError(
        `"${operation}" invalid ${scalarType} result: ${reason}.`,
        {
          code: VibORMErrorCode.QUERY_RESULT_INVALID,
          meta: { driver, model, operation, scalarType, reason },
        }
      );
    }
    if (error instanceof RecursiveOutputOverBudget) {
      const { relation, limit } = error;
      const feature = "recursive output budget";
      return new UnsupportedOperationError(
        `'${operation}' exceeded maxOccurrences (${limit}) on '${relation}'.`,
        { meta: { model, operation, relation, feature } }
      );
    }
    if (error instanceof InvalidRelationResult) {
      const { message, cyclic: relation } = error;
      const feature = "cyclic recursive traversal";
      return relation === undefined
        ? new QueryEngineError(message)
        : new UnsupportedOperationError(message, {
            meta: { relation, feature },
          });
    }
    return error instanceof Error && "refusal" in error
      ? (error as Error & ResultRefusal).refusal(operation, model)
      : error;
  }

  async run<T>(body: () => Promise<T>): Promise<T> {
    try {
      return await body();
    } catch (error) {
      throw this.failure(error);
    }
  }

  /** A read's rows as the call publishes them. */
  #published(read: Read, rows: Input[]): Input[] {
    const decoder = this.#decoder;
    decoder.chkRows(read.query, rows.length);
    return decoder.decodeResult(rows, this.operation, (raw) =>
      decoder.decodeProjection(read.query.shape, raw)
    );
  }

  /**
   * Executes a read requiring adapter-level vector search tuning (e.g. PG
   * `hnsw.ef_search` / `hnsw.iterative_scan`) with transaction-local isolation:
   * - borrowed transaction: reads current settings, applies, runs read, restores
   * - standalone with tx support: wraps in a short transaction (`SET LOCAL`)
   * - standalone stateless batch driver (e.g. Neon HTTP): runs in one `_executeBatch`
   */
  async #executeWithVectorSearch(
    statement: Sql,
    plan: VectorSearchPlan,
    tuning: VectorSearchTuning
  ): Promise<QueryResult<Input>> {
    const context = this.attribution;
    if (this.#owner === "borrowed-transaction") {
      const currentRes = await this.driver._execute<Input>(
        tuning.readCurrent(),
        context
      );
      const current = currentRes.rows[0] ?? {};
      const applyStmts = tuning.applyStatements(plan, current);
      for (const stmt of applyStmts) {
        await this.driver._execute(stmt, context);
      }
      let response: QueryResult<Input> | undefined;
      let readError: unknown;
      let hasReadError = false;
      try {
        response = await this.driver._execute<Input>(statement, context);
      } catch (err) {
        readError = err;
        hasReadError = true;
      }
      if (applyStmts.length > 0) {
        for (const stmt of tuning.restoreStatements(current)) {
          try {
            await this.driver._execute(stmt, context);
          } catch (restoreError) {
            // If the read failed and left a PG transaction in aborted state
            // (25P02), do not mask the original error with a restore error.
            if (!hasReadError) throw restoreError;
          }
        }
      }
      if (hasReadError) throw readError;
      return response!;
    }
    if (this.driver.supportsTransactions) {
      const applyStmts = tuning.applyStatements(plan);
      if (applyStmts.length === 0) {
        return this.driver._execute<Input>(statement, context);
      }
      return this.driver.withTransaction(
        async (tx) => {
          for (const stmt of applyStmts) {
            await tx._execute(stmt, context);
          }
          return tx._execute<Input>(statement, context);
        },
        undefined,
        context
      );
    }
    if (this.driver.supportsBatch) {
      const applyStmts = tuning.applyStatements(plan);
      if (applyStmts.length === 0) {
        return this.driver._execute<Input>(statement, context);
      }
      const queries: BatchQuery[] = [...applyStmts, statement].map((stmt) => {
        const prepared = this.driver._prepare(stmt, context);
        return transferPreparedStatement(prepared, {
          sql: prepared.sql,
          params: prepared.params ?? [],
          context,
        });
      });
      const results = await this.driver._executeBatch<Input>(
        queries,
        undefined,
        context
      );
      const last = results.at(-1);
      if (!last) {
        throw new TransactionError(
          `Driver '${this.driver.driverName}' omitted result for '${this.operation}'.`,
          { meta: { ...this.#own } }
        );
      }
      return last;
    }
    return this.driver._execute<Input>(statement, context);
  }

  /**
   * One read: its one statement sent, or queued for the owner the call
   * prepares for, and its rows decoded and decided once. `seen` is told the
   * driver's rows first; it takes object rows, as a prepared parser does.
   */
  async publish(
    read: Read,
    missing?: () => Error,
    seen?: (rows: readonly unknown[]) => void
  ): Promise<unknown> {
    const vectorSearch = read.query.vectorSearch;
    const tuning =
      vectorSearch !== undefined && this.#owner !== "batch-preparation"
        ? this.driver.adapter.vector?.searchTuning
        : undefined;
    if (tuning !== undefined && vectorSearch !== undefined) {
      const response = await this.#executeWithVectorSearch(
        read.query.sql,
        vectorSearch,
        tuning
      );
      seen?.(response.rows);
      return decide(read, missing, this.#published(read, response.rows));
    }
    const positional =
      seen === undefined &&
      this.#owner === "standalone" &&
      read.value.kind === "collection"
        ? resolvePositionalResultDriver(this.driver)
        : undefined;
    if (positional === undefined) {
      const response = await this.driver._execute<Input>(
        read.query.sql,
        this.attribution
      );
      seen?.(response.rows);
      return decide(read, missing, this.#published(read, response.rows));
    }
    const response = await positional(read.query.sql, this.attribution);
    if (
      response.kind === "positional" &&
      resolvePositionalResultDriver(this.driver) === positional
    ) {
      const decoder = this.#decoder;
      decoder.chkRows(read.query, response.rows.length);
      return decide(
        read,
        missing,
        decoder.decodeProjection(
          read.query.shape,
          response.rows,
          false,
          response.columns
        )
      );
    }
    const borrowed =
      response.kind === "borrowed"
        ? response.result
        : borrowPositionalResult(response);
    return decide(
      read,
      missing,
      this.#published(read, borrowed.rows.map(record))
    );
  }

  /** Decode already-fetched raw rows for a read without preparing SQL statements. */
  decodeRead(
    read: Read,
    missing: (() => Error) | undefined,
    rows: readonly Record<string, unknown>[]
  ): unknown {
    try {
      return decide(read, missing, this.#published(read, rows.map(record)));
    } catch (error) {
      throw this.failure(error);
    }
  }

  /** The read as a package: its statement, and the parser of its one result. */
  pubPrep(read: Read, missing?: () => Error): undefined {
    const context = this.attribution;
    const vectorSearch = read.query.vectorSearch;
    const tuning =
      vectorSearch !== undefined
        ? this.driver.adapter.vector?.searchTuning
        : undefined;
    const preambleStmts =
      tuning !== undefined && vectorSearch !== undefined
        ? tuning.applyStatements(vectorSearch)
        : [];
    const postambleStmts =
      preambleStmts.length > 0 && tuning !== undefined
        ? tuning.restoreStatements({})
        : [];
    const statements = [...preambleStmts, read.query.sql, ...postambleStmts];
    const queries = statements.map((stmt) => {
      const prepared = this.driver._prepare(stmt, context);
      // The driver owns the query's identity: what it registered against the
      // object it returned travels with the copy that carries the context.
      return transferPreparedStatement(prepared, {
        sql: prepared.sql,
        params: prepared.params ?? [],
        context,
      });
    });
    const resultIndex = preambleStmts.length;
    this.#package = {
      queries,
      parseResult: (results) => {
        const response = results[resultIndex];
        if (!response)
          throw new TransactionError(
            `Driver '${this.driver.driverName}' omitted result for '${this.operation}'.`,
            { meta: { ...this.#own } }
          );
        try {
          return decide(
            read,
            missing,
            this.#published(read, response.rows.map(record))
          );
        } catch (error) {
          throw this.failure(error);
        }
      },
    };
    return undefined;
  }

  preparedBatch(): PreparedBatchOperation<unknown> | undefined {
    return this.#package;
  }

  /** A write of several statements needs a unit that takes all or none. */
  reqAtom(): void {
    if (this.#owner !== "standalone") return;
    const driver = this.driver;
    const meta = { driver: driver.driverName, operation: this.operation };
    if (!(driver.supportsTransactions || driver.supportsBatch))
      throw new TransactionError(
        `Driver "${driver.driverName}" lacks transactions and atomic batches.`,
        { meta }
      );
    if (
      driver.supportsBatch &&
      !driver.supportsTransactions &&
      !driver.adapter.capabilities.supportsReturning &&
      ATOMIC_RESOLUTION_OPERATIONS.has(this.operation)
    )
      throw new TransactionError(
        this.operation === "upsert"
          ? "Non-returning upsert requires rollback."
          : `Driver '${driver.driverName}' '${this.operation}' requires rollback.`,
        { meta }
      );
  }

  /** Says what the write left durable; a failure to say it rides the write's own. */
  async stateWriteOutcome(
    say: (() => Promise<void>) | undefined,
    primary?: unknown
  ): Promise<void> {
    if (!say) return;
    try {
      await say();
    } catch (outcomeFailure) {
      if (primary === undefined) throw outcomeFailure;
      throw retainWriteOutcomeFailure(primary, outcomeFailure);
    }
  }

  /** The reads of the rows a many-row write names, each within the bind budget. */
  seriesQueries(
    projection: PreparedProjection,
    identities: Input[],
    operation: "createMany" | "updateMany" = "createMany"
  ): Query[] {
    if (identities.length === 0) return [];
    const queries = new Map<Sql, Query>();
    return compileBindBudgetChunks(
      identities.length,
      normalizedBindParameterLimit(this.driver.maxBindParametersPerStatement),
      (start, end) => {
        const query = this.queries.selectSeries(
          projection,
          identities.slice(start, end),
          operation
        );
        queries.set(query.sql, query);
        return query.sql;
      }
    ).map(({ statement }) => queries.get(statement)!);
  }

  /**
   * Statements that go together sent as one request, where a backend has
   * such a request: their answers, each as its own statement's. `whole` where
   * they are the call's whole unit, which the request then opens and closes,
   * and stops where one of them asks what is not so. A request that fails
   * says nothing of which statement did: the call is made again without.
   */
  together?(
    driver: AnyDriver,
    statements: readonly Statement[],
    whole: boolean
  ): Promise<Sent[]> | undefined;

  /** Whether a call whose own unit `error` undid is made again, the `attempt`th time: never here, where a writer that meets another waits for it. */
  again(_error: unknown, _attempt: number): boolean | Promise<boolean> {
    return false;
  }

  /** The rows with every value an extension computes put in; `asks` is how one asks the database in the call's unit, where it can be heard before the rows are written. */
  computed(
    model: AnyModel,
    rows: Input[],
    asks?: (statement: Sql, model: AnyModel) => Promise<readonly Input[]>
  ): Input[] | Promise<Input[]> {
    let fields: Map<string, [InsertValue, number[]]> | undefined;
    for (let index = 0; index < rows.length; index++) {
      const row = rows[index]!;
      for (const field in row) {
        const value = row[field];
        if (value instanceof InsertValue) {
          fields ??= new Map();
          const entry = fields.get(field);
          if (entry) entry[1].push(index);
          else fields.set(field, [value, [index]]);
        }
      }
    }
    return fields ? this.#compute(model, rows, fields, asks) : rows;
  }

  async #compute(
    model: AnyModel,
    rows: Input[],
    fields: Map<string, [InsertValue, number[]]>,
    asks?: (statement: Sql, model: AnyModel) => Promise<readonly Input[]>
  ): Promise<Input[]> {
    const spelt = this.queries.spelling(model, this.driver.dialect);
    const computed = rows.map((row) => ({ ...row }));
    for (const [field, [value, at]] of fields) {
      const values = await value.compute(
        {
          model: nameOf(model),
          rows: computed,
          field,
          sql: spelt,
          dialect: spelt.dialect,
          ...(asks && { read: (statement: Sql) => asks(statement, model) }),
        },
        at
      );
      for (const [position, index] of at.entries())
        computed[index]![field] = values[position];
    }
    return computed;
  }

  #overWrites: WeakMap<PreparedProjection, readonly [Sql, boolean]> | undefined;

  answersInStatement(
    model: AnyModel,
    projection: PreparedProjection,
    effect: "insert" | "update" | "delete",
    written?: Input
  ): boolean {
    const capabilities = this.driver.adapter.capabilities;
    if (!capabilities.supportsReturning) return false;
    if (returningSafeProjection(projection)) return true;
    if (refusesWhileDecoding(projection)) return false;
    if (effect === "delete") return capabilities.supportsCteWithMutations;
    if (written !== undefined) {
      const keys = getModelKeyCatalog(model).referenceableKeys;
      if (keys.some((key) => key.some((field) => hasOwn(written, field))))
        return false;
    }
    return this.#overWrite(model, projection)[1];
  }

  #overWrite(
    model: AnyModel,
    projection: PreparedProjection
  ): readonly [Sql, boolean] {
    const known = this.#overWrites?.get(projection);
    if (known !== undefined) return known;
    const a = this.driver.adapter;
    const table = tableOf(model);
    const name = Sql.leafText(a.identifiers.escape(table))!;
    let answer: Sql;
    let folds = true;
    if (a.capabilities.supportsCteWithMutations) {
      answer = this.queries.select(model, {}, undefined, {
        projection,
        source: MUTATION_ROWS,
      }).sql;
      if (a.cte.opens(answer))
        answer = throughDerived(a, answer, MUTATION_ANSWER);
    } else {
      answer = this.queries.sharing(() =>
        listed(this.queries.lowerProjection(projection, table))
      );
      folds = !a.cte.opens(answer);
    }
    folds &&= !Sql.peek(answer).strings.some((text) => {
      for (
        let at = text.indexOf(name);
        at !== -1;
        at = text.indexOf(name, at + 1)
      )
        if (text[at + name.length] !== ".") return true;
      return false;
    });
    const over = [answer, folds] as const;
    (this.#overWrites ??= new WeakMap()).set(projection, over);
    return over;
  }

  answering(
    model: AnyModel,
    statement: Sql,
    projection: PreparedProjection,
    extra: Sql[] = []
  ): Sql {
    const a = this.driver.adapter;
    if (returningSafeProjection(projection))
      return sql`${statement} ${a.mutations.returning(
        listed([...this.queries.lowerProjection(projection), ...extra])
      )}`;
    const [answer] = this.#overWrite(model, projection);
    if (!a.capabilities.supportsCteWithMutations)
      return sql`${statement} ${a.mutations.returning(answer)}`;
    return sql`${a.cte.with([
      {
        name: MUTATION_ROWS,
        query: sql`${statement} ${a.mutations.returning(sql.raw("*"))}`,
      },
    ])} ${answer}`;
  }
}

/** A read's value; the error of a required row that is not there. */
function decide(
  read: Read,
  missing: (() => Error) | undefined,
  rows: Input[]
): unknown {
  const value = read.result(rows);
  if (value === null && missing) throw missing();
  return value;
}
