import type { GuardFailureKind } from "./types";

export type ProgramErrorCode =
  | "UNSUPPORTED_VERSION"
  | "INVALID_INPUT"
  | "INVALID_RESULT"
  | "NOT_FOUND"
  | "ASSERTION_FAILED"
  | "FORBIDDEN"
  | "UNSUPPORTED_OPERATION"
  | "GUARD_FAILED"
  | "PLAN_NOT_FOUND"
  | "INVALID_PAYLOAD";

/** What a caller may tell refusals of one code apart by. */
export interface ProgramErrorMeta {
  /** The kind of the guard that failed. */
  readonly kind?: GuardFailureKind;
  /** Why a write is forbidden, where its rule says so. */
  readonly reason?: string;
  /** The refusal is of a selected field its caller may not read, at `path`. */
  readonly gatedField?: true;
  /** The scalar type whose provider value was rejected on `INVALID_RESULT`. */
  readonly scalarType?: string;
  /** The preamble guard index that failed in `runMany`. */
  readonly batchGuard?: number;
  /** Optional caller diagnostic label on a failing preamble guard. */
  readonly guardTag?: string;
  /** Set when a raw `{ sql, isFailure }` preamble guard failed (never auto-retried). */
  readonly rawGuard?: true;
  /** Plan index within a `runMany` batch. */
  readonly plan?: number;
  /** Statement step within that plan before `step` was set to `plan`. */
  readonly planStep?: number;
  readonly [fact: string]: unknown;
}

/** What a refusal knows beside its words; each is absent where it says nothing. */
export interface ProgramErrorFacts {
  readonly model?: string;
  readonly operation?: string;
  /** The statement it came from. */
  readonly step?: number;
  /** The input it is about, `name` or `name[index]`, a guard's relation, or a selected field. */
  readonly path?: string;
  readonly meta?: ProgramErrorMeta;
  /** The database's failure a guard's refusal is read from. */
  readonly cause?: unknown;
}

/**
 * What a program refuses. It is not a `VibORMError`: the runner carries none of
 * the library, and an error the database raised reaches the caller as it came,
 * unless it is a guard of the plan failing.
 */
export class ProgramError extends Error {
  override readonly name = "ProgramError";
  // Declared, not defined: a fact that says nothing is no member either.
  declare readonly code: ProgramErrorCode;
  declare readonly model?: string;
  declare readonly operation?: string;
  declare readonly step?: number;
  declare readonly path?: string;
  declare readonly meta?: ProgramErrorMeta;

  constructor(
    code: ProgramErrorCode,
    message: string,
    facts: ProgramErrorFacts = {}
  ) {
    // An `Error` takes a cause itself, as a member no enumeration shows, which
    // assigning the same one again leaves as it is.
    super(message, facts);
    this.code = code;
    Object.assign(this, facts);
  }
}

export function isProgramError(error: unknown): error is ProgramError {
  return error instanceof ProgramError;
}
