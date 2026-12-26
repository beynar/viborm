export type ProgramErrorCode =
  | "UNSUPPORTED_VERSION"
  | "INVALID_INPUT"
  | "INVALID_RESULT"
  | "NOT_FOUND"
  | "FORBIDDEN"
  | "ASSERTION_FAILED"
  | "UNSUPPORTED_OPERATION";

/** What a refusal knows beside its words; each is absent where it says nothing. */
export interface ProgramErrorFacts {
  readonly model?: string;
  readonly operation?: string;
  /** The statement it came from. */
  readonly step?: number;
  /** The input it is about, `name` or `name[index]`, or a guard's relation. */
  readonly path?: string;
  readonly meta?: Record<string, unknown>;
  /** The database's failure a guard's refusal is read from. */
  readonly cause?: unknown;
}

/**
 * Which statement of its batch an error came from: MySQL's failed assertion
 * names none. Kept beside the error, which is its client's and stays as it came.
 */
export const failedStatementIndex = new WeakMap<object, number>();

/**
 * What a program refuses. It is not a `VibORMError`: the runner carries none of
 * the library, and an error the database raised reaches the caller as it came,
 * unless it is a guard of the plan failing.
 */
export class ProgramError extends Error {
  override readonly name = "ProgramError";
  readonly code: ProgramErrorCode;
  readonly model?: string;
  readonly operation?: string;
  readonly step?: number;
  readonly path?: string;
  readonly meta?: Record<string, unknown>;

  constructor(
    code: ProgramErrorCode,
    message: string,
    facts: ProgramErrorFacts = {}
  ) {
    super(message, facts);
    this.code = code;
    Object.assign(this, facts);
  }
}

export function isProgramError(error: unknown): error is ProgramError {
  return error instanceof ProgramError;
}
