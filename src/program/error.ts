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
  /** The input it is about, `name` or `name[index]`. */
  readonly path?: string;
  readonly meta?: Record<string, unknown>;
}

/**
 * What a program refuses. It is not a `VibORMError`: the runner carries none of
 * the library, and an error the database raised reaches the caller as it came.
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
    super(message);
    this.code = code;
    this.model = facts.model;
    this.operation = facts.operation;
    this.step = facts.step;
    this.path = facts.path;
    this.meta = facts.meta;
  }
}

export function isProgramError(error: unknown): error is ProgramError {
  return error instanceof ProgramError;
}
