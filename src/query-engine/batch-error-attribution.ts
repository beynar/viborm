import { batchMayContainAssertionCollision } from "@drivers/error-mapping";
import type { AnyDriver } from "@drivers/exports";
import type { BatchQuery } from "@drivers/types";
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

const toFailureError = (guard: PreparedBatchGuard): Error =>
  createFailureError(guard.failure, guard.model, guard.operation);

/**
 * Only a provider index identifies a failing guard. Raw and rewritten statements
 * can mutate even when they look like reads. Rollback undoes those effects and
 * concurrent commits can change any premise before a re-probe. Without an
 * index, attribute only when all possible owners agree.
 */
export function batchGuard(
  error: NestedWriteAssertionError,
  guards: readonly PreparedBatchGuard[],
  driver: AnyDriver,
  statements: readonly BatchQuery[]
): PreparedBatchGuard | Error {
  const { statementIndex } = error.meta;
  if (typeof statementIndex === "number")
    return guards.find((guard) => guard.queryIndex === statementIndex) ?? error;
  const [candidate] = guards;
  if (!candidate)
    return new NestedWriteError(NESTED_WRITE_ASSERTION_FLOOR_MESSAGE, "", {
      code: VibORMErrorCode.NESTED_WRITE_ASSERTION_FAILED,
      cause: error,
    });
  if (
    guards.every((g) => sameAttribution(g, candidate)) &&
    !batchMayContainAssertionCollision(
      statements,
      driver.dialect,
      new Set(guards.map((g) => g.queryIndex))
    )
  )
    return candidate;
  return error;
}

export function attributeOperationBatchError(
  error: unknown,
  guards: readonly PreparedBatchGuard[],
  driver: AnyDriver,
  statements: readonly BatchQuery[] = []
): unknown {
  if (!(error instanceof NestedWriteAssertionError)) return error;
  const guard = batchGuard(error, guards, driver, statements);
  return guard instanceof Error ? guard : toFailureError(guard);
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
