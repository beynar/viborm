import { QueryError } from "@errors";
import type { QueryResult } from "./types";

export interface NormalizedResultContext {
  provider: string;
  operation: string;
  model?: string;
  correlationId?: string;
}

export function createNormalizedResultMeta(
  context: NormalizedResultContext
): Record<string, unknown> {
  return {
    driver: context.provider,
    operation: context.operation,
    ...(context.model ? { model: context.model } : {}),
    ...(context.correlationId ? { correlationId: context.correlationId } : {}),
  };
}

const NON_NEGATIVE_DECIMAL_REGEX = /^(?:0|[1-9]\d*)$/;

const isNonNegSafeInt = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

function malformedQueryResult(
  context: NormalizedResultContext,
  detail: string,
  extraMeta?: Record<string, unknown>
): QueryError {
  return new QueryError(
    `Driver "${context.provider}" ${detail} for "${context.operation}".`,
    {
      meta: extraMeta
        ? { ...createNormalizedResultMeta(context), ...extraMeta }
        : createNormalizedResultMeta(context),
    }
  );
}

export function normalizeProviderRowCount(
  value: unknown,
  context: NormalizedResultContext,
  options?: { allowDecimalString?: boolean; nullValue?: number }
): number {
  let normalized = value === null ? options?.nullValue : value;
  if (
    options?.allowDecimalString === true &&
    typeof normalized === "string" &&
    NON_NEGATIVE_DECIMAL_REGEX.test(normalized)
  ) {
    normalized = Number(normalized);
  }
  if (!isNonNegSafeInt(normalized))
    throw malformedQueryResult(context, "returned malformed rowCount");
  return normalized;
}

export function normalizeProviderInsertId(
  value: unknown,
  context: NormalizedResultContext,
  options?: { allowNumber?: boolean }
): number | bigint | undefined {
  if (typeof value === "string") {
    if (!NON_NEGATIVE_DECIMAL_REGEX.test(value))
      throw malformedQueryResult(context, "returned malformed insertId");
    return value === "0" ? undefined : BigInt(value);
  }
  if (options?.allowNumber === true && isNonNegSafeInt(value)) {
    return value === 0 ? undefined : value;
  }
  throw malformedQueryResult(context, "returned malformed insertId");
}

function malformedNormalizedResult(
  context: NormalizedResultContext,
  resultIndex?: number
): QueryError {
  return malformedQueryResult(
    context,
    `returned malformed result${resultIndex === undefined ? "" : ` at index ${resultIndex}`}`,
    resultIndex === undefined ? undefined : { resultIndex }
  );
}

export function isNormalizedResultRow(
  value: unknown
): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    Object.prototype.toString.call(value) === "[object Object]"
  );
}

function hasNormalizedRows(value: unknown): value is Record<string, unknown>[] {
  if (!Array.isArray(value)) return false;
  for (let index = 0; index < value.length; index += 1) {
    if (!(Object.hasOwn(value, index) && isNormalizedResultRow(value[index]))) {
      return false;
    }
  }
  return true;
}

/**
 * Assert the single cross-driver success contract. Empty row arrays and a
 * rowCount of zero are valid; missing fields, non-record rows, and invented
 * counts are not.
 */
export function assertNormalizedQueryResult(
  result: QueryResult<unknown> | undefined,
  context: NormalizedResultContext,
  resultIndex?: number
): void {
  const id = result?.insertId;
  const hasValidInsertId =
    id === undefined ||
    (typeof id === "bigint" && id >= 0n) ||
    isNonNegSafeInt(id);
  if (
    !(
      isNormalizedResultRow(result) &&
      hasNormalizedRows(result.rows) &&
      isNonNegSafeInt(result.rowCount) &&
      hasValidInsertId
    )
  ) {
    throw malformedNormalizedResult(context, resultIndex);
  }
}

/**
 * Native and planned batches must return one normalized result for each
 * submitted statement, in the same order.
 */
export function assertNormalizedBatchResults(
  results: readonly QueryResult<unknown>[],
  expectedStatementCount: number,
  context: NormalizedResultContext
): void {
  if (!Array.isArray(results) || results.length !== expectedStatementCount) {
    const actualResultCount = Array.isArray(results) ? results.length : 0;
    throw malformedQueryResult(
      context,
      `returned ${actualResultCount} results (expected ${expectedStatementCount})`,
      { expectedStatementCount, actualResultCount }
    );
  }

  for (let resultIndex = 0; resultIndex < results.length; resultIndex += 1) {
    assertNormalizedQueryResult(results[resultIndex], context, resultIndex);
  }
}
