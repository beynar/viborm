/**
 * `viborm/program`: an operation compiled once, over inputs its calls name.
 *
 * It is described with the client it runs on, then runs as its own plan does:
 * over that client's driver here, or anywhere `viborm/program/run` does.
 */
export {
  checkPrograms,
  type ProgramCheckEntry,
  type ProgramCheckReport,
} from "./check";
export { define, type Program } from "./define";
export {
  isProgramError,
  ProgramError,
  type ProgramErrorCode,
} from "./error";
export type {
  InputObject,
  InputShape,
  InputSpec,
  InputString,
  ProgramBound,
  ProgramInput,
  ScalarInputType,
} from "./input";
export type { ProgramStep, StepHandle } from "./step";
export type { CompiledPlan, PlanFingerprint, PlanTables } from "./types";
