import { ConnectionError } from "@errors";
import { withSuppressedFailure } from "./suppressed-failure";

/** True when a manual-redirect fetch answered a 3xx or opaque redirect. */
export function isRedirectResponse(response: Response): boolean {
  return (
    response.type === "opaqueredirect" ||
    (response.status >= 300 && response.status < 400)
  );
}

/**
 * Start canceling an unconsumed response body without awaiting, so an unread
 * cloned branch cannot stall rejection or turn the primary failure into a
 * timeout. Any cancellation rejection is attached to `primary` if provided.
 */
export function cancelResponseBody(
  response: Response,
  primary?: unknown
): void {
  try {
    response.body?.cancel().catch((cancelError) => {
      if (primary !== undefined) withSuppressedFailure(primary, cancelError);
    });
  } catch (cancelError) {
    if (primary !== undefined) withSuppressedFailure(primary, cancelError);
  }
}

/** Refuse any 3xx or opaque redirect before reading its body, canceling the stream. */
export function rejectRedirectResponse(
  response: Response,
  label: string,
  driver = label.toLowerCase()
): void {
  if (!isRedirectResponse(response)) return;
  const error = new ConnectionError(`${label} unexpected redirect.`, {
    meta: { driver, status: response.status },
  });
  cancelResponseBody(response, error);
  throw error;
}

export interface DeadlineScope {
  readonly signal: AbortSignal;
  readonly remainingMs: () => number | undefined;
  readonly expire: () => void;
  readonly dispose: () => void;
}

/**
 * Create a scoped deadline + caller `AbortSignal` controller. Call `dispose()`
 * in `finally` to clear the timer and detach the caller listener.
 */
export function createDeadlineScope(
  timeoutMs: number | false | undefined,
  signal: AbortSignal | undefined,
  onTimeout: () => Error
): DeadlineScope {
  signal?.throwIfAborted();
  const controller = new AbortController();
  const hasTimeout = typeof timeoutMs === "number";
  const deadline = hasTimeout ? Date.now() + timeoutMs : undefined;
  const expire = () => controller.abort(onTimeout());
  const timer = hasTimeout ? setTimeout(expire, timeoutMs) : undefined;
  const onAbort = () => controller.abort(signal?.reason);
  signal?.addEventListener("abort", onAbort, { once: true });
  return {
    signal: controller.signal,
    remainingMs: () =>
      deadline === undefined ? undefined : deadline - Date.now(),
    expire,
    dispose: () => {
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    },
  };
}

/**
 * Run `work` under one deadline and optional caller `AbortSignal`, racing
 * abort so a non-cooperative `fetch` or token refresh never postpones timeout.
 */
export async function runWithDeadline<T>(
  options: {
    readonly timeoutMs: number | false | undefined;
    readonly signal?: AbortSignal;
    readonly onTimeout: () => Error;
    readonly onFailure?: (
      error: unknown,
      aborted: boolean
    ) => void | Promise<void>;
  },
  work: (scope: DeadlineScope) => Promise<T>
): Promise<T> {
  const scope = createDeadlineScope(
    options.timeoutMs,
    options.signal,
    options.onTimeout
  );
  const aborted = new Promise<never>((_, reject) => {
    scope.signal.addEventListener("abort", () => reject(scope.signal.reason), {
      once: true,
    });
  });
  aborted.catch(() => undefined);
  try {
    const pending = work(scope);
    pending.catch(() => undefined);
    return await Promise.race([pending, aborted]);
  } catch (error) {
    await options.onFailure?.(error, scope.signal.aborted);
    throw scope.signal.aborted ? scope.signal.reason : error;
  } finally {
    scope.dispose();
  }
}
