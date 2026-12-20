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
