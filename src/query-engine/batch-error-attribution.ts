import { batchMayContainAssertionCollision } from "@drivers/error-mapping";
import type { AnyDriver, QueryExecutionContext } from "@drivers/exports";
import {
  ForbiddenError,
  ForeignKeyError,
  NESTED_WRITE_ASSERTION_FLOOR_MESSAGE,
  NestedWriteAssertionError,
  NestedWriteError,
  NotFoundError,
  TransactionError,
  VibORMErrorCode,
} from "@errors";
import type { PreparedBatchGuard, PreparedGuardFailure } from "./types";

/**
 * Materialize a guard's declared {@link PreparedGuardFailure} as its typed
 * error — the ONE failure-to-error construction, which the engine's own
 * referential refusal reuses when it runs outside a package
 * (`Commands.restrictFailure`). A `notFound` failure rebuilds
 * its sentence from the model and verb, so the declared message is never
 * user-facing for that kind; the `raceable` mark is what lets the routed retry
 * re-plan and converge, so it survives every arm.
 */
export function createFailureError(
  failure: PreparedGuardFailure,
  model: string,
  operation: string
): Error {
  const { kind, message, raceable } = failure;
  if (kind === "notFound") return new NotFoundError(model, operation);
  if (kind === "forbidden") {
    return new ForbiddenError(
      model,
      operation,
      failure.reason === undefined ? undefined : { reason: failure.reason }
    );
  }
  const meta = { model, operation };
  if (kind === "foreignKey") return new ForeignKeyError(message, { meta });
  const error =
    kind === "nestedWrite"
      ? new NestedWriteError(message, failure.relation ?? "")
      : new TransactionError(message, { meta });
  if (raceable) error.meta.raceable = true;
  return error;
}

const READ_ONLY_SQL = /^\s*select\b/i;

const toFailureError = (guard: PreparedBatchGuard): Error =>
  createFailureError(guard.failure, guard.model, guard.operation);

/**
 * Attribute a native-batch assertion failure to the guard that raised it (P6
 * pure-leaf extraction, consumed by the client's shared-batch path): a
 * `NestedWriteAssertionError` carries the index of the offending statement when
 * the driver surfaces it, else each guard's probe is re-run to locate the
 * violated precondition. The attributed error reconstructs the guard's typed
 * failure with the correct model/operation.
 *
 * The re-probe runs AFTER the atomic batch rolled back, which makes it blind to
 * two sibling-write classes: a premise broken by a sibling write is restored by
 * rollback and probes clean, while a premise SATISFIED by an earlier write in
 * the same batch (e.g. `[create(x), update(x), update(missing)]`) is undone by
 * rollback and probes violated even though it succeeded in-batch. Guards after
 * the first mutating statement therefore cannot be blamed by post-rollback
 * probing: when every remaining candidate guard would raise the same failure for
 * the same model/operation, whichever fired produces the same error; when they
 * disagree (or an ordinary statement could raise the dialect's assertion
 * signature), the raw driver-mapped error stands unattributed.
 */
export async function attributeOperationBatchError(
  error: unknown,
  guards: readonly PreparedBatchGuard[],
  driver: AnyDriver,
  statements: readonly {
    readonly sql: string;
    readonly context?: QueryExecutionContext;
  }[] = []
): Promise<unknown> {
  if (!(error instanceof NestedWriteAssertionError)) return error;
  const { statementIndex } = error.meta;
  if (typeof statementIndex === "number") {
    const guard = guards.find((c) => c.queryIndex === statementIndex);
    return guard ? toFailureError(guard) : error;
  }
  const guardIndexes = new Set(guards.map((g) => g.queryIndex));
  if (
    guards.length > 0 &&
    batchMayContainAssertionCollision(statements, driver.dialect, guardIndexes)
  ) {
    return error;
  }
  const firstWrite = statements.findIndex(
    (s, i) => !(guardIndexes.has(i) || READ_ONLY_SQL.test(s.sql))
  );
  const unresolved: PreparedBatchGuard[] = [];
  for (const guard of guards) {
    if (firstWrite !== -1 && guard.queryIndex > firstWrite) {
      unresolved.push(guard);
      continue;
    }
    const { rows } = await driver._execute(
      guard.probe,
      statements[guard.queryIndex]?.context
    );
    if (rows.length > 0 !== (guard.premise === "exists")) {
      return toFailureError(guard);
    }
  }
  const remaining = unresolved.length ? unresolved : guards;
  const [candidate] = remaining;
  if (candidate) {
    return remaining.every((g) => sameAttribution(g, candidate))
      ? toFailureError(candidate)
      : error;
  }
  return new NestedWriteError(NESTED_WRITE_ASSERTION_FLOOR_MESSAGE, "", {
    code: VibORMErrorCode.NESTED_WRITE_ASSERTION_FAILED,
    cause: error,
  });
}

/**
 * Two guards that would produce the SAME error: same model, same operation, and
 * a failure identical in every field the reconstruction below reads.
 */
function sameAttribution(
  guard: PreparedBatchGuard,
  other: PreparedBatchGuard
): boolean {
  const a = guard.failure;
  const b = other.failure;
  return (
    guard.model === other.model &&
    guard.operation === other.operation &&
    a.kind === b.kind &&
    a.message === b.message &&
    a.relation === b.relation &&
    a.reason === b.reason &&
    a.raceable === b.raceable
  );
}
