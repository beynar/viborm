import { errorCause } from "../errors/diagnostic-safety";
/**
 * One execution owner for authenticated SQL slices and typed parameters.
 * Apply, down, reset, and push consume this. There is no second executor.
 */

import type { AnyDriver, CommitRerunningDriver } from "../drivers/driver";
import { attachMissingMeta } from "../drivers/driver-error-context";
import type { SqlDialect } from "../drivers/types";
import {
  ConnectionError,
  isVibORMError,
  MigrationError,
  type MigrationErrorMeta,
  type VibORMError,
  VibORMErrorCode,
} from "../errors";
import type { MigrationBatch } from "./pinned-session";
import { decodeParameter } from "./runtime-dispatch";
import { sliceDispatch } from "./sql-blob";
import { readExecutableStatements } from "./statement-safety";
import { readFlag } from "./v1-parse-shared";
import type {
  LedgerEffectStateV1,
  MigrationBooleanCheckV1,
  MigrationDispatchV1,
  MigrationOperationV1,
  MigrationParameterV1,
  MigrationStepV1,
} from "./v1-types";

/**
 * Every statement a migration runs, as the engine built it: the driver may run
 * it again where its own transaction around it was refused at its commit
 * (`rerunRefusedCommit`, SurrealDB), which a caller's raw statement never is.
 */
export async function executeExactSql(
  producer: AnyDriver,
  sql: string,
  parameters: readonly unknown[] = []
): Promise<void> {
  const send = () => producer._executeRaw(sql, [...parameters]);
  await (rerunsRefusedCommits(producer)
    ? producer.rerunRefusedCommit(sql, send)
    : send());
}

/**
 * Whether `driver` makes one transaction of a batch it sends, and runs it
 * again where that transaction was refused at its commit (SurrealDB).
 */
export const rerunsRefusedCommits = (
  driver: AnyDriver
): driver is AnyDriver & CommitRerunningDriver =>
  typeof Reflect.get(driver, "rerunRefusedCommit") === "function";

/**
 * Dispatches that commit together or not at all, as ONE request: the driver
 * makes one transaction of the batch, outside any other. Refused at its
 * commit, nothing of it was applied, so it runs again (`rerunRefusedCommit`),
 * which no other failure does. The engine opens that transaction: a
 * migration's text never holds `BEGIN`, `COMMIT` or `CANCEL`
 * (`statement-safety.ts`).
 */
export async function executeDispatchGroup(
  producer: AnyDriver & CommitRerunningDriver,
  blob: Uint8Array,
  dispatches: readonly MigrationDispatchV1[],
  targetNamespace?: string
): Promise<void> {
  const queries = dispatches.map((dispatch) =>
    dispatchQuery(blob, dispatch, targetNamespace)
  );
  await producer.rerunRefusedCommit(queries, () =>
    producer._executeBatch(queries)
  );
}

/** A dispatch's exact text and its decoded parameters. */
function dispatchQuery(
  blob: Uint8Array,
  dispatch: MigrationDispatchV1,
  targetNamespace: string | undefined
): { readonly sql: string; readonly params: unknown[] } {
  return {
    sql: sliceDispatch(blob, dispatch),
    params: dispatch.parameters.map((parameter) =>
      decodeParameter(parameter, targetNamespace)
    ),
  };
}

export async function executeDispatch(
  producer: AnyDriver,
  blob: Uint8Array,
  dispatch: MigrationDispatchV1,
  targetNamespace?: string
): Promise<void> {
  const { sql, params } = dispatchQuery(blob, dispatch, targetNamespace);
  await executeExactSql(producer, sql, params);
}

export async function evaluateCheck(
  producer: AnyDriver,
  blob: Uint8Array,
  check: MigrationBooleanCheckV1,
  targetNamespace?: string
): Promise<boolean> {
  const { sql, params } = dispatchQuery(blob, check.query, targetNamespace);
  const result = await producer._executeRaw<Record<string, unknown>>(
    sql,
    params
  );
  if (result.rows.length !== 1)
    throw new MigrationError(
      `Check ${check.id} must return 1 row`,
      VibORMErrorCode.MIGRATION_INVALID_STATE
    );
  const values = Object.values(result.rows[0]!);
  if (values.length !== 1)
    throw new MigrationError(
      `Check ${check.id} must return 1 column`,
      VibORMErrorCode.MIGRATION_INVALID_STATE
    );
  const flag = readFlag(values[0]);
  if (flag === undefined)
    throw new MigrationError(
      `Check ${check.id} must return boolean`,
      VibORMErrorCode.MIGRATION_INVALID_STATE
    );
  return flag === check.equals;
}

const TRAILING_SEMICOLON = /;\s*$/;

/**
 * {@link evaluateCheck} as a condition one request asserts (plan D7): the
 * check's one row holds one value, `check.equals` in a spelling
 * `readFlag` reads. No row, more rows, or another value do not hold. A
 * check with another number of columns is refused, as `evaluateCheck`
 * refuses it: the `UNION ALL` with one column fails the request, which rolls
 * back. Columns are named, never read as one whole row, which PlanetScale
 * Neki refuses.
 */
export function checkCondition(
  blob: Uint8Array,
  check: MigrationBooleanCheckV1,
  targetNamespace: string | undefined
): { readonly sql: string; readonly params: unknown[] } {
  const { sql, params } = dispatchQuery(blob, check.query, targetNamespace);
  const spellings = check.equals ? "'true', 't', '1'" : "'false', 'f', '0'";
  return {
    sql: `(SELECT CASE WHEN count(*) = 1 THEN min(one.value::text) END FROM (SELECT * FROM (\n${sql.replace(TRAILING_SEMICOLON, "")}\n) AS checked UNION ALL SELECT NULL WHERE false) AS one(value)) IN (${spellings})`,
    params,
  };
}

/**
 * Whether `error` is the provider refusing a statement — its answer carries a
 * provider code — rather than a failure of the transport.
 */
export function providerRefused(error: unknown): error is VibORMError {
  return (
    isVibORMError(error) &&
    !(error instanceof ConnectionError) &&
    (error.meta.providerCode !== undefined ||
      error.meta.providerSqlState !== undefined)
  );
}

/**
 * The provider's SQLSTATE and code of a refusal, for the meta of the
 * migration error that wraps it (both are on the error-metadata allow-list;
 * the provider's text stays in the cause, disclosed as the driver's
 * diagnostics allow), and the statement when those diagnostics disclosed it:
 * a wrapped cause keeps no meta of its own. Nothing for a transport failure.
 */
export function providerFacts(error: unknown): {
  readonly providerCode?: unknown;
  readonly providerSqlState?: unknown;
  readonly query?: string;
} {
  if (!providerRefused(error)) return {};
  const { providerCode, providerSqlState, query } = error.meta;
  return {
    ...(providerCode === undefined ? {} : { providerCode }),
    ...(providerSqlState === undefined ? {} : { providerSqlState }),
    ...(query === undefined ? {} : { query }),
  };
}

export interface StepProgress {
  readonly operationId: string;
  readonly dispatchId: string;
  readonly skipped: boolean;
}

/**
 * Records one step's progress. An opaque stepwise step is announced (`none`)
 * before it runs, then answered: `committed`, or — refused whole, nothing of
 * it committed — `none` again with the refusal as `failure`. An announcement
 * never answered may have committed.
 */
type OnProgress = (
  progress: StepProgress,
  effect: LedgerEffectStateV1,
  failure?: string
) => Promise<void>;

/** The edge a program runs, and its command step: every failure names both. */
export interface DispatchEdge {
  readonly fromState: string | null;
  readonly toState: string | null;
  /** `apply`, `down`, `resolve` or `reset-replay`. */
  readonly step: string;
}

/** Where one dispatch sits: its edge, operation, statement and boundary. */
interface DispatchSite {
  readonly edge: DispatchEdge | undefined;
  readonly operationId: string;
  readonly statementIndex: number;
  readonly strategy: "transactional" | "stepwise" | "atomic";
}

/**
 * `failure`, naming where in the command it happened: the keys it already has
 * stay its own. A transport failure keeps its class, so a lost connection is
 * still the retryable `ConnectionError` it is (plan S2).
 */
export function annotateMigrationFailure(
  failure: unknown,
  meta: MigrationErrorMeta
): unknown {
  return isVibORMError(failure) ? attachMissingMeta(failure, meta) : failure;
}

/** Optional fast-path hooks for proven stepwise execution. */
export interface ExecuteOperationsOptions {
  /**
   * True when the caller just proved the origin snapshot across this edge's
   * managed scope under the migration lock on a fresh (non-resumed) attempt,
   * so driver-compiled complement pre-DDL probes are already proven.
   */
  readonly provenOrigin?: boolean;
  /**
   * Atomically evaluates `postcheck` and records the `step-confirmed` ledger
   * row in one statement (PostgreSQL stepwise). Returns `true` if `postcheck`
   * held and the row was inserted, `false` if `postcheck` did not hold.
   */
  readonly confirmProvenStep?: (
    postcheck: MigrationBooleanCheckV1,
    progress: StepProgress
  ) => Promise<boolean>;
}

/**
 * `atomic` is a program inside a real transaction (plan D5): its rollback
 * undoes whatever a failure leaves half done, so no step is probed, and the
 * caller proves the destination once. Its progress is reported only when
 * asked (one part of an edge split at Neki's commit boundaries,
 * `apply-v1.ts`): each report lands in the step's own transaction, so it
 * commits with the step or not at all.
 */
export async function executeOperations(
  producer: AnyDriver,
  blob: Uint8Array,
  operations: readonly MigrationOperationV1[],
  boundary: "transactional" | "stepwise" | "atomic",
  onProgress?: OnProgress,
  targetNamespace?: string,
  edge?: DispatchEdge,
  options?: ExecuteOperationsOptions
): Promise<void> {
  let statementIndex = 0;
  let originStillProven = options?.provenOrigin === true;
  for (const operation of operations) {
    for (const step of operation.steps) {
      await executeStep(
        producer,
        blob,
        {
          edge,
          operationId: operation.id,
          statementIndex,
          strategy: boundary,
        },
        step,
        boundary,
        onProgress,
        targetNamespace,
        originStillProven ? options : { ...options, provenOrigin: false }
      );
      if (step.retry === "opaque") {
        originStillProven = false;
      }
      statementIndex += 1;
    }
  }
}

function siteMeta(site: DispatchSite, dispatchId: string): MigrationErrorMeta {
  const { edge } = site;
  return {
    ...(edge ? { step: edge.step } : {}),
    strategy: site.strategy,
    ...(edge?.fromState ? { fromState: edge.fromState } : {}),
    ...(edge?.toState ? { toState: edge.toState, stateId: edge.toState } : {}),
    operationId: site.operationId,
    dispatchId,
    statementIndex: site.statementIndex,
  };
}

/**
 * Runs one dispatch. A statement the provider refused — its answer carries a
 * provider code — becomes a MigrationError naming its edge, operation,
 * dispatch and statement, with that code; SQL and parameters stay on the
 * cause, behind diagnostics. A transport failure is not a refusal: it stays
 * what it is, and the pinned session reports a lost connection as the
 * retryable failure it is (plan S2).
 */
async function runDispatch(
  producer: AnyDriver,
  blob: Uint8Array,
  site: DispatchSite,
  dispatch: MigrationDispatchV1,
  targetNamespace: string | undefined
): Promise<void> {
  try {
    await executeDispatch(producer, blob, dispatch, targetNamespace);
  } catch (error) {
    if (!providerRefused(error))
      throw annotateMigrationFailure(
        error,
        siteMeta(site, dispatch.dispatchId)
      );
    throw refusal(site, dispatch.dispatchId, error);
  }
}

function refusal(
  site: DispatchSite,
  dispatchId: string,
  error: VibORMError,
  meta?: MigrationErrorMeta
): MigrationError {
  return new MigrationError(
    `Migration statement ${site.statementIndex} of operation ${site.operationId} failed`,
    VibORMErrorCode.MIGRATION_FAILED,
    {
      cause: error,
      meta: {
        ...siteMeta(site, dispatchId),
        ...providerFacts(error),
        ...meta,
      },
    }
  );
}

/**
 * Leaders of a statement that may COMMIT part of its work before it fails: a
 * procedure, a PostgreSQL `DO` block, a statement prepared earlier.
 */
const COMMITS_INSIDE = new Set(["CALL", "DO", "EXECUTE"]);

/**
 * Whether the provider's refusal of `sql` proves none of it committed: one
 * statement, run bare as a transaction of its own, which the server undoes
 * whole when it refuses it (VibORM's MySQL tables are InnoDB). Not one led by
 * {@link COMMITS_INSIDE}, nor a `CONCURRENTLY` statement, which commits in
 * phases.
 */
function refusedWhole(
  error: unknown,
  sql: string,
  dialect: AnyDriver["dialect"]
): error is VibORMError {
  if (!providerRefused(error)) return false;
  const statements = readExecutableStatements(sql, dialect as SqlDialect);
  const [leader = "", ...rest] = statements[0] ?? [];
  return (
    statements.length === 1 &&
    !COMMITS_INSIDE.has(leader) &&
    !rest.includes("CONCURRENTLY")
  );
}

function sameParameters(
  left: readonly MigrationParameterV1[],
  right: readonly MigrationParameterV1[]
): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) {
    const a = left[i]!;
    const b = right[i]!;
    if (a.kind !== b.kind) return false;
    if ("value" in a && "value" in b && a.value !== b.value) return false;
  }
  return true;
}

/**
 * Whether `pre` and `post` execute the exact same query with opposite boolean
 * expectations (true for every generated CREATE/DROP/ADD probe pair). When
 * `post` already evaluated to a valid boolean that did not match `post.equals`,
 * `pre` is guaranteed to hold without sending the same query a second time.
 */
function isComplementCheck(
  blob: Uint8Array,
  pre: MigrationBooleanCheckV1,
  post: MigrationBooleanCheckV1
): boolean {
  if (pre.equals === post.equals) return false;
  if (!sameParameters(pre.query.parameters, post.query.parameters))
    return false;
  if (
    pre.query.sqlHash === post.query.sqlHash &&
    pre.query.offset === post.query.offset &&
    pre.query.length === post.query.length
  ) {
    return true;
  }
  return sliceDispatch(blob, pre.query) === sliceDispatch(blob, post.query);
}

async function executeStep(
  producer: AnyDriver,
  blob: Uint8Array,
  site: DispatchSite,
  step: MigrationStepV1,
  boundary: "transactional" | "stepwise" | "atomic",
  onProgress?: OnProgress,
  targetNamespace?: string,
  options?: ExecuteOperationsOptions
): Promise<void> {
  const { operationId } = site;
  if (boundary === "atomic") {
    await runDispatch(producer, blob, site, step.execute, targetNamespace);
    // Recorded, when asked, in the transaction the step ran in: with it.
    await onProgress?.(
      { operationId, dispatchId: step.execute.dispatchId, skipped: false },
      "committed"
    );
    return;
  }
  if (step.retry === "proven") {
    const skipPreProbes =
      options?.provenOrigin === true &&
      step.precheck.kind === "driver" &&
      step.postcheck.kind === "driver" &&
      isComplementCheck(blob, step.precheck, step.postcheck);
    if (!skipPreProbes) {
      if (
        await evaluateCheck(producer, blob, step.postcheck, targetNamespace)
      ) {
        await onProgress?.(
          { operationId, dispatchId: step.execute.dispatchId, skipped: true },
          "none"
        );
        return;
      }
      if (
        !(
          isComplementCheck(blob, step.precheck, step.postcheck) ||
          (await evaluateCheck(producer, blob, step.precheck, targetNamespace))
        )
      ) {
        throw new MigrationError(
          `Proven step ${operationId} is neither at origin nor destination`,
          VibORMErrorCode.MIGRATION_INVALID_STATE,
          { meta: { lastConfirmedStep: step.execute.dispatchId } }
        );
      }
    }
    await runDispatch(producer, blob, site, step.execute, targetNamespace);
    const progress: StepProgress = {
      operationId,
      dispatchId: step.execute.dispatchId,
      skipped: false,
    };
    if (options?.confirmProvenStep && step.postcheck.kind === "driver") {
      if (!(await options.confirmProvenStep(step.postcheck, progress))) {
        throw new MigrationError(
          `Proven step ${operationId} failed its postcheck`,
          VibORMErrorCode.MIGRATION_PARTIAL_EFFECT,
          {
            meta: {
              lastConfirmedStep: step.execute.dispatchId,
              effectState: "partial",
              partial: true,
            },
          }
        );
      }
      return;
    }
    if (
      !(await evaluateCheck(producer, blob, step.postcheck, targetNamespace))
    ) {
      throw new MigrationError(
        `Proven step ${operationId} failed its postcheck`,
        VibORMErrorCode.MIGRATION_PARTIAL_EFFECT,
        {
          meta: {
            lastConfirmedStep: step.execute.dispatchId,
            effectState: "partial",
            partial: true,
          },
        }
      );
    }
    await onProgress?.(progress, "committed");
    return;
  }

  if (boundary === "stepwise") {
    const progress = {
      operationId,
      dispatchId: step.execute.dispatchId,
      skipped: false,
    };
    await onProgress?.(progress, "none");
    try {
      await executeDispatch(producer, blob, step.execute, targetNamespace);
    } catch (error) {
      const sql = sliceDispatch(blob, step.execute);
      if (refusedWhole(error, sql, producer.dialect)) {
        const refused = refusal(site, step.execute.dispatchId, error, {
          effectState: "none",
          partial: true,
        });
        // Unrecorded, the announcement stands: it may have committed.
        await onProgress?.(
          progress,
          "none",
          `${refused.code}: ${refused.message}`
        )?.catch(() => undefined);
        throw refused;
      }
      throw new MigrationError(
        `Opaque stepwise dispatch ${step.execute.dispatchId} failed with an ambiguous outcome`,
        VibORMErrorCode.MIGRATION_AMBIGUOUS_COMMIT,
        {
          cause: errorCause(error),
          meta: {
            ...siteMeta(site, step.execute.dispatchId),
            lastConfirmedStep: step.execute.dispatchId,
            effectState: "may-have-committed",
            partial: true,
          },
        }
      );
    }
    await onProgress?.(progress, "committed");
    return;
  }

  await runDispatch(producer, blob, site, step.execute, targetNamespace);
  await onProgress?.(
    { operationId, dispatchId: step.execute.dispatchId, skipped: false },
    "committed"
  );
}

export async function evaluateAllChecks(
  producer: AnyDriver,
  blob: Uint8Array,
  checks: readonly MigrationBooleanCheckV1[],
  targetNamespace?: string
): Promise<boolean> {
  for (const check of checks) {
    if (!(await evaluateCheck(producer, blob, check, targetNamespace))) {
      return false;
    }
  }
  return true;
}

/**
 * The one owner of "authored checks must hold": every one of `checks` holds,
 * else `refusal` is the command's MIGRATION_DRIFT. Inside one request (plan
 * D7) each is asserted there instead, as its {@link checkCondition}.
 */
export async function assertAllChecks(
  producer: AnyDriver,
  blob: Uint8Array,
  checks: readonly MigrationBooleanCheckV1[],
  targetNamespace: string | undefined,
  refusal: string,
  batch?: MigrationBatch
): Promise<void> {
  const drift = () =>
    new MigrationError(refusal, VibORMErrorCode.MIGRATION_DRIFT);
  if (batch) {
    for (const check of checks) {
      const { sql, params } = checkCondition(blob, check, targetNamespace);
      batch.assert(sql, params, drift());
    }
    return;
  }
  if (!(await evaluateAllChecks(producer, blob, checks, targetNamespace))) {
    throw drift();
  }
}
