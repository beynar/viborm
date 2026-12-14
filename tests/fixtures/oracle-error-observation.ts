export interface ObservedProductionError {
  readonly kind: "unexpected-error";
  readonly name: string;
  readonly code: string | null;
  readonly statementIndex: number | null;
}

/**
 * Captures a judged production error as a stable structured observation.
 * Intentionally omits `message` (redacted in production / dialect-dependent)
 * and identifies error classes by `name` and `code` rather than `instanceof`.
 */
export function observeProductionError(
  error: unknown
): ObservedProductionError {
  const rec =
    typeof error === "object" && error !== null
      ? (error as Record<string, unknown>)
      : null;
  const name =
    rec && typeof rec.name === "string" && rec.name.length > 0
      ? rec.name
      : error instanceof Error
        ? error.name
        : typeof error;
  const code = rec && typeof rec.code === "string" ? rec.code : null;
  const meta =
    rec && typeof rec.meta === "object" && rec.meta !== null
      ? (rec.meta as Record<string, unknown>)
      : null;
  const statementIndex =
    meta && typeof meta.statementIndex === "number"
      ? meta.statementIndex
      : null;
  return {
    kind: "unexpected-error",
    name,
    code,
    statementIndex,
  };
}

export function isObservedProductionError(
  value: unknown
): value is ObservedProductionError {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { readonly kind?: unknown }).kind === "unexpected-error" &&
    typeof (value as { readonly name?: unknown }).name === "string"
  );
}

export function formatObservedProductionError(
  observed: ObservedProductionError
): string {
  const parts = [observed.name];
  if (observed.code !== null) parts.push(`code=${observed.code}`);
  if (observed.statementIndex !== null)
    parts.push(`statementIndex=${observed.statementIndex}`);
  return `unexpected production error (${parts.join(", ")})`;
}

export function hasErrorIdentity(
  error: unknown,
  expected: { readonly name?: string; readonly code?: string }
): boolean {
  const observed = observeProductionError(error);
  if (expected.name !== undefined && observed.name !== expected.name)
    return false;
  if (expected.code !== undefined && observed.code !== expected.code)
    return false;
  return true;
}

export async function runObserved<T>(fn: () => PromiseLike<T>): Promise<
  | { readonly ok: true; readonly value: T }
  | {
      readonly ok: false;
      readonly error: ObservedProductionError;
      readonly raw: unknown;
    }
> {
  try {
    return { ok: true, value: await fn() };
  } catch (error) {
    return { ok: false, error: observeProductionError(error), raw: error };
  }
}
