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
export { define, type Program, type ProgramContext } from "./define";
export type {
  InputObject,
  InputShape,
  InputSpec,
  InputString,
  ProgramParams,
  ProgramValues,
  ScalarInputType,
  ServerObject,
  ServerShape,
  ServerSpec,
  ServerString,
} from "./input";
export type { ProgramStep, StepHandle } from "./step";
export type { CompiledPlan, PlanFingerprint, PlanTables } from "./types";
