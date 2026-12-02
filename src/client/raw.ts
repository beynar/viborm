/**
 * Raw SQL client surface — Prisma-shaped, safe by construction.
 *
 * Four methods, two families:
 *
 * - `$queryRaw` / `$executeRaw` are TAGGED TEMPLATES. Every interpolation
 *   becomes a bound parameter rendered in the driver's own placeholder style
 *   ($1, ?, :1), so a value can never reach the statement as text. They also
 *   accept a prebuilt `Sql` fragment (`sql`/`join`/`empty`/`raw`).
 * - `$queryRawUnsafe` / `$executeRawUnsafe` take a hand-written statement
 *   string plus positional parameters. The caller owns the escaping.
 *
 * `$queryRaw*` answers the ROWS (`T[]`); `$executeRaw*` answers the AFFECTED
 * COUNT (`number`) — Prisma's split, not a `QueryResult` envelope.
 *
 */

import type { DatabaseAdapter } from "@adapters/database-adapter";
import { markVerbatimBatchQuery } from "@drivers/driver-batch-query-kind";
import type {
  AnyDriver,
  QueryExecutionContext,
  QueryResult,
} from "@drivers/exports";
import { transferPreparedStatement } from "@drivers/prepared-statement-provenance";
import { validateRawParameters } from "@drivers/provider-parameter-snapshot";
import {
  InvalidTransactionInputError,
  QueryError,
  retainWriteOutcomeFailure,
  UnsupportedOperationError,
  VibORMErrorCode,
} from "@errors";
import type { CallOrigin } from "@extensions/origin";
import type {
  AroundHandlers,
  CallMode,
  RawQueryKind,
  WriteOutcomeNotifications,
} from "@extensions/query";
import type { UnitSource } from "@extensions/unit-source";
import {
  createOperationExecutionContext,
  observeTransactionBatchPhase,
  withOperationErrorContext,
} from "@query-engine/execution-context";
import { PendingExecution } from "@query-engine/pending-execution";
import type { QueryEngine } from "@query-engine/query-engine";
import { snapshotQueryInput } from "@query-engine/query-inspection";
import type { CallRows } from "@query-engine/raptor3/shared/row-scope";
import { RawRows } from "@query-engine/raptor3/shared/rows-of";
import {
  registerTransactionOperationOwner,
  type TransactionOperation,
  type TransactionOperationOwner,
} from "@query-engine/transaction-operation";
import { type AnyModel, getTableName } from "@schema/model";
import { getModelKeyCatalog } from "@schema/model/keys";
import { autoViewBodyName } from "@schema/view/auto-names";
import { viewFacts } from "@schema/view/facts";
import { isSql, Sql } from "@sql";
import { executeArrayTransaction } from "./array-transaction";

/** The four raw methods, spelled exactly as a caller types them. */
export type RawMethodName =
  | "$executeRaw"
  | "$executeRawUnsafe"
  | "$queryRaw"
  | "$queryRawUnsafe";

/** The exact runtime inventory used by client routing and extension lookup. */
export const RAW_METHOD_NAMES = Object.freeze({
  $executeRaw: true,
  $executeRawUnsafe: true,
  $queryRaw: true,
  $queryRawUnsafe: true,
} satisfies Readonly<Record<RawMethodName, true>>);

/** The execute families are the only raw calls that publish write outcomes. */
function isRawWrite(method: RawMethodName): boolean {
  return method === "$executeRaw" || method === "$executeRawUnsafe";
}

/**
 * The type-only brand of a {@link RowsFragment}: nothing at runtime carries it.
 */
declare const ROWS_FRAGMENT: unique symbol;

/**
 * `<model>.$rows(alias)`: the rows of a model the client it was taken on may
 * read, as a `FROM` item of a tagged `$queryRaw` — a derived table named
 * `alias`, filtered by the row domain a `findMany` of that model on that
 * client takes. Interpolated anywhere else it is refused.
 */
export interface RowsFragment extends Sql {
  readonly [ROWS_FRAGMENT]: true;
}

/**
 * A lowercase SQL name, so an unquoted reference to it reads the same on
 * every dialect (PostgreSQL folds unquoted names).
 */
const ROWS_ALIAS = /^[a-z_][a-z0-9_]{0,62}$/;

/** `<model>.$rows(alias)` on the client whose engine is `engine`. */
export function createRowsFragment(
  engine: QueryEngine,
  model: AnyModel,
  alias: unknown
): RowsFragment {
  if (typeof alias !== "string" || !ROWS_ALIAS.test(alias)) {
    throw new QueryError(
      `${model["~"].names.ts}.$rows() takes an alias matching ${ROWS_ALIAS}`,
      { code: VibORMErrorCode.INVALID_INPUT }
    );
  }
  return new RawRows(model, alias, engine) as unknown as RowsFragment;
}

/**
 * `<view>.$refresh(options)` on the client whose engine is `engine`: the
 * adapter's statement that recomputes a materialized view, sent as that
 * client's `$executeRaw` (in its transaction, and what its extensions see of
 * a raw statement), or nothing on a database that stores no view's rows.
 * `concurrently` is refused without a key wherever it runs, so that code
 * written for one database runs on another.
 */
async function sendRefresh(
  engine: QueryEngine,
  model: AnyModel,
  options: unknown
): Promise<void> {
  const name = model["~"].names.ts;
  const facts = viewFacts(model);
  if (!facts?.materialized)
    throw new UnsupportedOperationError(
      `'${name}' is not a materialized view ($refresh).`
    );
  const concurrently =
    (options as { concurrently?: unknown } | undefined)?.concurrently === true;
  // PostgreSQL matches the rows of a concurrent refresh by a unique index.
  if (concurrently && getModelKeyCatalog(model).addressableKeys.length === 0)
    throw new UnsupportedOperationError(
      `'${name}' has no key to be refreshed concurrently by ($refresh).`
    );
  const adapter = engine.driver.adapter as unknown as DatabaseAdapter;
  const table = getTableName(model);
  const raw = createRawSurface({ engine });
  // A view kept by triggers is computed whole again from the view that holds
  // its body, atomically inside the active transaction or one of its own.
  if (facts.refresh === "auto") {
    const key = getModelKeyCatalog(model).addressableKeys[0]?.fields[0];
    const statements = adapter.refreshAuto?.(
      table,
      autoViewBodyName(table),
      getTableName(facts.source),
      key ? model["~"].getFieldName(key).sql : ""
    );
    if (!statements) return;
    const ops = statements.map((statement) => raw.$executeRaw(statement));
    if (engine.transaction) {
      for (const op of ops) await op;
    } else {
      await executeArrayTransaction(
        ops,
        engine,
        undefined,
        createOperationExecutionContext(
          "$transaction",
          "$transaction([...])",
          engine.extensionChain
        )
      );
    }
    return;
  }
  const statement = adapter.refresh?.(table, concurrently);
  if (statement) await raw.$executeRaw(statement);
}

/**
 * `<view>.$refresh(options)`, sent once, when it is first awaited, as an
 * operation is: one handed to the array form of `$transaction`, which takes
 * operations alone, is refused there with nothing sent outside the
 * transaction.
 */
export const refreshView = (
  engine: QueryEngine,
  model: AnyModel,
  options: unknown
): PromiseLike<void> => {
  let sent: Promise<void> | undefined;
  return {
    then: (resolve, reject) => {
      sent ??= sendRefresh(engine, model, options);
      return sent.then(resolve, reject);
    },
  };
};

/**
 * The `FROM` item a `$rows` fragment stands for in a raw call of `engine`:
 * the domain a `findMany` of its model on that same view would take,
 * arguments bound to it included, read at the raw call's one instant.
 */
function settleRawRows(
  engine: QueryEngine,
  method: RawMethodName,
  rows: RawRows,
  instant: () => Date
): Sql {
  const { client, model, alias } = rows;
  // The raw call's own view only: its chain and the arguments it binds. A
  // fragment of the base client or another `$as` would read other rows.
  if (
    client.route !== engine.route ||
    client.extensionChain !== engine.extensionChain ||
    client.bound !== engine.bound
  ) {
    throw rawInputError(
      method,
      "received a $rows() fragment of another client or view: take it from the handle the raw call runs on"
    );
  }
  const chain = client.extensionChain;
  const binding = chain?.callRows;
  let facts: CallRows | undefined;
  if (binding !== undefined) {
    const name = model["~"].names.ts!;
    facts = binding.call(
      name,
      chain?.args?.admit(name, "findMany", "findMany", {}, client.bound)?.values
    );
  }
  return engine.route.rowsOf(model, alias, facts, instant);
}

/** Where a `$rows` fragment is refused: anywhere but its one place. */
const ROWS_ONLY =
  "received a $rows() fragment: only a tagged $queryRaw takes one, interpolated directly";

/**
 * Refuse a `$rows` fragment inside a fragment the caller built: settling it
 * there would write one call's domain into a fragment another call may
 * reuse (a fragment keeps the text it first flattens to).
 */
function refuseNestedRows(method: RawMethodName, fragment: Sql): void {
  Sql.each(fragment, (node) => {
    if (node instanceof RawRows) {
      throw rawInputError(method, ROWS_ONLY);
    }
  });
}

/** What a safe raw call accepts as its first argument. */
export type RawQueryInput = Sql | TemplateStringsArray;

/**
 * The raw surface, on the client and on an interactive transaction client.
 */
export interface RawSurface {
  /**
   * Run a SELECT and get the rows. Interpolations are bound parameters.
   *
   * @example
   * ```ts
   * const rows = await client.$queryRaw<{ id: string }>`
   *   SELECT id FROM "user" WHERE age >= ${18}
   * `;
   * ```
   */
  $queryRaw<T = unknown>(query: RawQueryInput): RawOperation<T[]>;
  $queryRaw<T = unknown>(
    query: TemplateStringsArray,
    ...values: unknown[]
  ): RawOperation<T[]>;
  /**
   * Run a hand-written SELECT string with positional parameters. The statement
   * text is used verbatim — never build it from user input.
   */
  $queryRawUnsafe<T = unknown>(
    query: string,
    ...values: unknown[]
  ): RawOperation<T[]>;
  /**
   * Run a statement and get the affected row count. Interpolations are bound
   * parameters.
   */
  $executeRaw(query: RawQueryInput): RawOperation<number>;
  $executeRaw(
    query: TemplateStringsArray,
    ...values: unknown[]
  ): RawOperation<number>;
  /**
   * Run a hand-written statement string with positional parameters. The
   * statement text is used verbatim — never build it from user input.
   */
  $executeRawUnsafe(query: string, ...values: unknown[]): RawOperation<number>;
}

export interface RawSurfaceOptions {
  /** The engine owns both the target driver and transaction-operation scope. */
  engine: QueryEngine;
}

function isTemplateStringsArray(value: unknown): value is TemplateStringsArray {
  // A tagged template hands its callee the cooked strings array carrying a
  // `raw` sibling array — the one shape a plain string or Sql never has.
  return Array.isArray(value) && Array.isArray(Reflect.get(value, "raw"));
}

function rawInputError(
  method: RawMethodName,
  message: string,
  parameterIndex?: number
): QueryError {
  return new QueryError(`${method} ${message}`, {
    code: VibORMErrorCode.INVALID_INPUT,
    meta:
      parameterIndex === undefined ? { method } : { method, parameterIndex },
  });
}

function copyIndexedValues(values: readonly unknown[]): unknown[] {
  const copy = new Array<unknown>(values.length);
  for (let index = 0; index < values.length; index += 1) {
    if (Object.hasOwn(values, index)) copy[index] = values[index];
  }
  return copy;
}

function copySqlStrings(strings: readonly string[]): string[] {
  const copy = new Array<string>(strings.length);
  for (let index = 0; index < strings.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(strings, index);
    if (
      descriptor === undefined ||
      !("value" in descriptor) ||
      typeof descriptor.value !== "string"
    ) {
      throw new TypeError("Sql fragment strings must be plain string values");
    }
    copy[index] = descriptor.value;
  }
  return copy;
}

function createOperationSql(query: Sql): Sql {
  return new Sql(
    copySqlStrings(query.strings),
    copyIndexedValues(query.values)
  );
}

function validateRawParametersFirst(
  method: RawMethodName,
  params: readonly unknown[]
): void {
  validateRawParameters(params, {
    invalidDate: (parameterIndex) =>
      rawInputError(
        method,
        `received an invalid Date as bound parameter ${parameterIndex}. An invalid Date names no instant, so a provider either refuses the statement after dispatch or binds it as null.`,
        parameterIndex
      ),
    unsupportedArray: (parameterIndex) =>
      rawInputError(
        method,
        `received raw array parameter ${parameterIndex} with custom inherited or accessor behavior. VibORM cannot validate that behavior without invoking caller code before dispatch.`,
        parameterIndex
      ),
  });
}

type CapturedRawQuery =
  | {
      readonly family: "safe";
      readonly query: RawQueryInput;
      readonly values: readonly unknown[];
    }
  | {
      readonly family: "unsafe";
      readonly query: unknown;
      readonly values: readonly unknown[];
    };

/**
 * A statement once resolved: also the one object an `around` part's two
 * moments of it are handed.
 */
type ResolvedRawQuery = (
  | { readonly kind: "fragment"; readonly query: Sql }
  | {
      readonly kind: "verbatim";
      readonly sql: string;
      readonly params: readonly unknown[];
    }
) &
  CallOrigin & {
    /** Its input, once snapshotted (`inputOf`). */
    input?: Readonly<Record<string, unknown>>;
  };

/**
 * A resolved statement's input, snapshotted once: what its first moments and
 * its query handlers read.
 */
const inputOf = (query: ResolvedRawQuery): Readonly<Record<string, unknown>> =>
  (query.input ??= snapshotQueryInput(
    query.kind === "fragment"
      ? { query: query.query }
      : { sql: query.sql, params: [...query.params] }
  ));

type RawRow<T> = T extends (infer Row)[] ? Row : unknown;

function captureValues(values: readonly unknown[]): readonly unknown[] {
  return Object.freeze(copyIndexedValues(values));
}

/**
 * The nominal marker that separates a raw operation from a bare promise. It is
 * `declare`d, so it exists only in the type system: nothing is added to the
 * value at runtime and the packed public surface gains no export.
 */
declare const RAW_OPERATION: unique symbol;

/**
 * A lazy raw statement that remains assignable to `Promise<T>`.
 *
 * The brand is load-bearing. Without it this interface is STRUCTURALLY
 * identical to `Promise<T>`, so `$transaction([Promise.resolve(1)])`
 * typechecked and then threw `InvalidTransactionInputError` at runtime: an
 * array member has to be an object the transaction-operation owner registry
 * recognises (`readTransactionOperation`), which a bare promise is not. The
 * type now refuses what the implementation refuses.
 */
export interface RawOperation<T> extends Promise<T> {
  readonly [RAW_OPERATION]: true;
}

const rawOperationConstruction = Object.freeze({});

type CreateDeferredRawOperation = <T>(
  engine: QueryEngine,
  method: RawMethodName,
  captured: CapturedRawQuery,
  parse: (raw: QueryResult<RawRow<T>>) => T
) => DeferredRawOperation<T>;

let createDeferredRawOperation: CreateDeferredRawOperation;

let rawTransactionOwner: TransactionOperationOwner<
  DeferredRawOperation<unknown>
>;

class DeferredRawOperation<T>
  implements RawOperation<T>, TransactionOperation<T>
{
  // Type-only: the brand has no runtime representation, and the registry - not
  // this field - is what authenticates an array member.
  declare readonly [RAW_OPERATION]: true;

  readonly [Symbol.toStringTag] = "Promise";

  readonly #engine: QueryEngine;
  readonly #execution: PendingExecution<T>;
  readonly #context: QueryExecutionContext;
  readonly #method: RawMethodName;
  readonly #captured: CapturedRawQuery;
  readonly #parse: (raw: QueryResult<RawRow<T>>) => T;
  readonly #queryHandlers: AroundHandlers | undefined;
  #resolved: ResolvedRawQuery | undefined;
  #observationCommitCertainty: "committed" | "may-have-committed" | undefined;

  static {
    createDeferredRawOperation = <T>(
      engine: QueryEngine,
      method: RawMethodName,
      captured: CapturedRawQuery,
      parse: (raw: QueryResult<RawRow<T>>) => T
    ) =>
      new DeferredRawOperation<T>(
        rawOperationConstruction,
        engine,
        method,
        captured,
        parse
      );
    rawTransactionOwner = Object.freeze({
      clientId: (operation) => operation.#engine.clientId,
      scopeId: (operation) => operation.#engine.scopeId,
      model: () => "$raw",
      operation: (operation) => operation.#method,
      context: (operation) => operation.#context,
      prepareAdmission: (operation) => {
        operation.#resolve();
      },
      around: (operation) => ({
        context: operation.#queryContext("array", operation.#resolve()),
        handlers: operation.#queryHandlers,
        write: isRawWrite(operation.#method),
      }),
      executeCore: (operation, driver, notifications) =>
        operation.#execution.executeReserved(() =>
          operation.#runResolved(driver, operation.#resolve(), notifications)
        ),
      unit: (operation) => operation.#unit(),
      reserveWith: (operation, driver) => {
        operation.#execution.reserveWith(driver);
      },
      executeWith: (operation, driver) => {
        const execute = () =>
          operation.#runResolved(driver, operation.#resolve());
        const observation = operation.#engine.extensionChain?.observation;
        if (observation === undefined) {
          return operation.#execution.executeWith(driver, execute);
        }
        return operation.#execution.executeWith(driver, () =>
          observation.run(operation.#unit(true), execute)
        );
      },
      prepare: (operation, driver = operation.#engine.driver) => {
        const query = operation.#resolve();
        if (query.kind === "verbatim") {
          return markVerbatimBatchQuery({
            sql: query.sql,
            params: [...query.params],
            context: operation.#context,
          });
        }
        const prepared = driver._prepare(query.query, operation.#context);
        return transferPreparedStatement(prepared, {
          sql: prepared.sql,
          params: prepared.params ? [...prepared.params] : [],
          context: operation.#context,
        });
      },
      prepareBatch: async () => undefined,
      parseResult: (operation, raw) => operation.#parse(raw),
      observeBatchPhase: (operation, driver, execute) =>
        observeTransactionBatchPhase(operation.#context, driver, execute),
    } satisfies TransactionOperationOwner<DeferredRawOperation<unknown>>);
    registerTransactionOperationOwner(
      DeferredRawOperation.prototype,
      (value): value is DeferredRawOperation<unknown> => #engine in value,
      rawTransactionOwner
    );
    Object.freeze(DeferredRawOperation.prototype);
  }

  private constructor(
    construction: typeof rawOperationConstruction,
    engine: QueryEngine,
    method: RawMethodName,
    captured: CapturedRawQuery,
    parse: (raw: QueryResult<RawRow<T>>) => T
  ) {
    if (construction !== rawOperationConstruction) {
      throw new InvalidTransactionInputError();
    }
    this.#engine = engine;
    this.#method = method;
    this.#captured = captured;
    this.#parse = parse;
    this.#queryHandlers = engine.extensionChain?.around?.handlers(
      undefined,
      method
    );
    this.#execution = new PendingExecution<T>("$raw", method);
    this.#context = createOperationExecutionContext(
      "$raw",
      method,
      engine.extensionChain
    );
    Object.freeze(this);
  }

  #resolve(): ResolvedRawQuery {
    if (this.#resolved) return this.#resolved;

    // Refusing before memoizing keeps a rejected statement rejected however
    // many times admission, the `around` parts and execution ask for it.
    const resolved = this.#resolveQuery();
    validateRawParametersFirst(
      this.#method,
      resolved.kind === "fragment" ? resolved.query.values : resolved.params
    );
    // The first moments of the parts without a target (the lookup's
    // `global`) see the statement once it is known, before anything sends
    // it: what they throw refuses it.
    const request = this.#engine.extensionChain?.call;
    request?.apply(this.#method, inputOf(resolved), request.global, resolved);
    this.#resolved = resolved;
    return resolved;
  }

  #resolveQuery(): ResolvedRawQuery {
    const method = this.#method;
    const { query, values } = this.#captured;
    if (this.#captured.family === "unsafe") {
      if (values.some((value) => value instanceof RawRows)) {
        throw rawInputError(method, ROWS_ONLY);
      }
      if (typeof query === "string") {
        return { kind: "verbatim", sql: query, params: [...values] };
      }
    } else if (isTemplateStringsArray(query)) {
      return { kind: "fragment", query: new Sql(query, this.#settle(values)) };
    } else if (isSql(query)) {
      if (values.length > 0) {
        throw rawInputError(
          method,
          "received an Sql fragment together with extra values. The fragment already carries its parameters — interpolate them into it instead."
        );
      }
      refuseNestedRows(method, query);
      return { kind: "fragment", query: createOperationSql(query) };
    }
    throw rawInputError(
      method,
      `expects a tagged template (${method}\`SELECT ...\`) or an Sql fragment built with sql\`...\`. Received a value that is neither.`
    );
  }

  /**
   * The template's values with each `$rows` fragment settled to the `FROM`
   * item it stands for, at this call's one instant; the captured values
   * themselves when it holds none.
   */
  #settle(values: readonly unknown[]): readonly unknown[] {
    let settled: unknown[] | undefined;
    let instant: Date | undefined;
    for (let index = 0; index < values.length; index += 1) {
      const value = values[index];
      if (value instanceof RawRows) {
        if (isRawWrite(this.#method)) {
          throw rawInputError(this.#method, ROWS_ONLY);
        }
        settled ??= [...values];
        settled[index] = settleRawRows(
          this.#engine,
          this.#method,
          value,
          () => (instant ??= new Date())
        );
      } else if (value instanceof Sql) refuseNestedRows(this.#method, value);
    }
    return settled ?? values;
  }

  #queryContext(mode: CallMode, query: ResolvedRawQuery) {
    return Object.freeze({
      mode,
      kind: this.#method.slice(1) as RawQueryKind,
      model: undefined,
      operation: this.#method,
      input: inputOf(query),
      call: query,
    });
  }

  #run(driver: AnyDriver): Promise<T> {
    return withOperationErrorContext(this.#context, () =>
      this.#runAttributed(driver)
    );
  }

  #runAttributed(driver: AnyDriver): Promise<T> {
    const handlers = this.#queryHandlers;
    const coordination = this.#engine.extensionChain?.coordination;
    if (
      coordination === undefined ||
      handlers === undefined ||
      handlers.length === 0
    ) {
      return this.#runResolved(
        driver,
        this.#resolve(),
        this.#withObservationNotifications()
      );
    }
    let query: ResolvedRawQuery;
    try {
      query = this.#resolve();
    } catch (error) {
      return Promise.reject(error);
    }
    // Handlers come with `around`, which coordinates with what runs them.
    return coordination.executePreparedQuery!<T, Record<string, unknown>>(
      this.#queryContext(
        this.#engine.transaction ? "transaction" : "direct",
        query
      ),
      handlers,
      (notifications) =>
        this.#runResolved(
          driver,
          query,
          this.#withObservationNotifications(notifications)
        ),
      isRawWrite(this.#method),
      this.#engine.transaction
    );
  }

  async #runResolved(
    driver: AnyDriver,
    query: ResolvedRawQuery,
    notifications?: WriteOutcomeNotifications
  ): Promise<T> {
    const writeNotifications = isRawWrite(this.#method)
      ? notifications
      : undefined;
    let raw: QueryResult<RawRow<T>>;
    try {
      raw =
        query.kind === "fragment"
          ? await driver._execute<RawRow<T>>(query.query, this.#context)
          : await driver._executeRaw<RawRow<T>>(
              query.sql,
              [...query.params],
              this.#context
            );
    } catch (error) {
      try {
        await writeNotifications?.mayHaveCommitted();
      } catch (outcomeFailure) {
        throw retainWriteOutcomeFailure(error, outcomeFailure);
      }
      throw error;
    }

    let parseOutcome:
      | { readonly status: "success"; readonly value: T }
      | { readonly status: "failure"; readonly error: unknown };
    try {
      parseOutcome = { status: "success", value: this.#parse(raw) };
    } catch (error) {
      parseOutcome = { status: "failure", error };
    }
    try {
      await writeNotifications?.committed();
    } catch (outcomeFailure) {
      if (parseOutcome.status === "failure") {
        throw retainWriteOutcomeFailure(parseOutcome.error, outcomeFailure);
      }
      throw outcomeFailure;
    }
    if (parseOutcome.status === "failure") throw parseOutcome.error;
    return parseOutcome.value;
  }

  #getPromise(): Promise<T> {
    return this.#execution.executeDefault(() => {
      const observation = this.#engine.extensionChain?.observation;
      if (observation === undefined) {
        return this.#run(this.#engine.driver);
      }
      return observation.run(this.#unit(true), () =>
        this.#run(this.#engine.driver)
      );
    });
  }

  /**
   * This call's `operation` unit. Its certainty is the call's own, except
   * for an array member, whose array reports it.
   */
  #unit(certain?: true): UnitSource {
    return {
      kind: "operation",
      operation: this.#method,
      context: this.#context,
      driver: this.#engine.driver,
      ...(certain ? { certainty: () => this.#observationCommitCertainty } : {}),
    };
  }

  #withObservationNotifications(
    notifications?: WriteOutcomeNotifications
  ): WriteOutcomeNotifications | undefined {
    if (
      this.#engine.transaction !== undefined ||
      this.#engine.extensionChain?.observation === undefined
    ) {
      return notifications;
    }
    const publish = async (
      certainty: "committed" | "may-have-committed",
      notify: (() => Promise<void>) | undefined
    ): Promise<void> => {
      let notificationFailed = false;
      let notificationFailure: unknown;
      try {
        await notify?.();
      } catch (error) {
        notificationFailed = true;
        notificationFailure = error;
      }
      if (
        certainty === "committed" ||
        this.#observationCommitCertainty === undefined
      ) {
        this.#observationCommitCertainty = certainty;
      }
      if (notificationFailed) throw notificationFailure;
    };
    return Object.freeze({
      committed: () => publish("committed", notifications?.committed),
      mayHaveCommitted: () =>
        publish("may-have-committed", notifications?.mayHaveCommitted),
    });
  }

  then<TResult1 = T, TResult2 = never>(
    onfulfilled?: ((value: T) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
  ): Promise<TResult1 | TResult2> {
    return this.#getPromise().then(onfulfilled, onrejected);
  }

  catch<TResult = never>(
    onrejected?: ((reason: unknown) => TResult | PromiseLike<TResult>) | null
  ): Promise<T | TResult> {
    return this.#getPromise().catch(onrejected);
  }

  finally(onfinally?: (() => void) | null): Promise<T> {
    return this.#getPromise().finally(onfinally);
  }
}

/**
 * Build the four raw methods bound to one query-engine scope.
 *
 * Inside an interactive transaction the engine carries the transaction-bound
 * driver and scope identity, so raw and model operations share both ownership
 * checks and execution.
 */
export function createRawSurface(options: RawSurfaceOptions): RawSurface {
  const { engine } = options;
  // The RawSurface interface owns the overloads; a name fixes the family
  // (the `Unsafe` suffix) and the answer (rows, or the affected count). The
  // computed key gives each function its public `.name` (`$queryRaw`, ...).
  const method = (name: RawMethodName) =>
    ({
      [name]: (query: unknown, ...values: unknown[]) =>
        createDeferredRawOperation<unknown>(
          engine,
          name,
          {
            family: name.endsWith("Unsafe") ? "unsafe" : "safe",
            query,
            values: captureValues(values),
          } as CapturedRawQuery,
          isRawWrite(name) ? (raw) => raw.rowCount : (raw) => raw.rows
        ),
    })[name];
  return {
    $executeRaw: method("$executeRaw"),
    $executeRawUnsafe: method("$executeRawUnsafe"),
    $queryRaw: method("$queryRaw"),
    $queryRawUnsafe: method("$queryRawUnsafe"),
  } as RawSurface;
}
