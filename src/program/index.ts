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
  RowFieldObject,
  RowFieldSpec,
  RowFieldString,
  RowFieldsShape,
  RowInput,
  RowsInputObject,
  ScalarInputType,
  ServerObject,
  ServerShape,
  ServerSpec,
  ServerString,
} from "./input";
export type {
  BranchAnswer,
  BranchLeafAnswer,
  ProgramEach,
  ProgramMatch,
  ProgramStep,
  ProgramWhen,
  StepHandle,
} from "./step";
export {
  type ProgramStore,
  type ProgramStoreOptions,
  store,
} from "./store";
export { PROGRAM_STORE_TABLE } from "./store-sql";
export type {
  ProgramOrPlan,
  StoredListItem,
  StoredSaveEntry,
  StoredSaveInput,
  StoredSaveOptions,
  StoreManagement,
} from "./stored";
export type {
  CompiledPlan,
  PlanConditionalStatement,
  PlanFingerprint,
  PlanGuardCond,
  PlanLeafAnswer,
  PlanRepeatedStatement,
  PlanTables,
} from "./types";
