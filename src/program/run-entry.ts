/**
 * `viborm/program/run`: runs a compiled plan with no client, schema, driver or
 * adapter in the bundle.
 */
export type { WireDialect, WireScalarSpec } from "@adapters/shared/wire-encode";
export type {
  DecodeProfile,
  Leaf,
  Shape,
} from "@query-engine/raptor3/shared/decoder";
export {
  isProgramError,
  ProgramError,
  type ProgramErrorCode,
} from "./error";
export { run, runMany } from "./run";
export {
  d1Send,
  mysqlSend,
  neonHttpSend,
  pgSend,
  sqliteSend,
} from "./send";
export type {
  BatchGuard,
  BoundSlot,
  CompiledPlan,
  Fragment,
  GenKind,
  GuardFailureKind,
  InputKind,
  InputSlot,
  PlanAnswer,
  PlanBind,
  PlanBody,
  PlanChoice,
  PlanConditionalStatement,
  PlanConst,
  PlanDecimal,
  PlanDomain,
  PlanFingerprint,
  PlanGuard,
  PlanGuardCond,
  PlanId,
  PlanLeafAnswer,
  PlanRepeatedStatement,
  PlanStatement,
  PlanTables,
  PlanWireSpec,
  ProgramTarget,
  RunManyOptions,
  Send,
  SendQuery,
  SendResult,
} from "./types";
