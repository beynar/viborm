import type { ValidationFailure, ValidationResult } from "../types";

/** Pre-computed frozen failure for hot-path primitive checks. */
export function frozenFail(message: string): ValidationFailure {
  return Object.freeze({
    issues: Object.freeze([Object.freeze({ message })]),
  });
}

/**
 * Create a success result.
 */
export function ok<T>(value: T): ValidationResult<T> {
  return { value };
}
