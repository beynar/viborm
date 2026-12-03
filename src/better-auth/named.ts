import { ClientInitializationError } from "@errors";
import type { CleanedWhere } from "better-auth/adapters";

export type VibormAdapterOperation =
  | "create"
  | "findOne"
  | "findMany"
  | "count"
  | "update"
  | "updateMany"
  | "delete"
  | "deleteMany"
  | "consumeOne"
  | "incrementOne";

/**
 * Controls how the adapter sets VibORM's per-call `named` option for
 * server-side prepared statements (see driver `namedStatements`).
 *
 * - `undefined`: omits `named`, deferring entirely to the driver's default.
 * - `false`: passes `named: false` on every call so Better Auth never consumes
 *   slots in an automatic driver statement cache.
 * - `true`: passes `named: true` on bounded recurrent hot-path operations
 *   (`findOne`, `findMany`, `consumeOne`, `incrementOne`, `delete`) and
 *   `named: false` on dynamic-arity (`in`/`not_in`), custom-select, paginated
 *   (`offset`), `OR`, or high-cardinality calls so `namedStatements.max` is
 *   never exhausted.
 * - `{ models?, operations? }`: applies the same bounded-shape guard scoped to
 *   the chosen models (canonical keys or physical model names) and operations.
 */
export type VibormNamedStatementsOption =
  | boolean
  | {
      readonly models?: readonly string[];
      readonly operations?: readonly VibormAdapterOperation[];
    };

const ALL_OPERATIONS = new Set<string>([
  "create",
  "findOne",
  "findMany",
  "count",
  "update",
  "updateMany",
  "delete",
  "deleteMany",
  "consumeOne",
  "incrementOne",
]);

/** Default hot-path operations eligible when `namedStatements: true`. */
const DEFAULT_HOT_PATH_OPERATIONS: readonly VibormAdapterOperation[] = [
  "findOne",
  "findMany",
  "consumeOne",
  "incrementOne",
  "delete",
];

/** Upper bound on AND predicates in a named hot-path query. */
const MAX_NAMED_CONDITIONS = 4;
/** Upper bound on updated columns in a named update query. */
const MAX_NAMED_UPDATE_COLUMNS = 4;

export interface ResolvedNamedPolicy {
  readonly mode: "off" | "never" | "bounded";
  readonly models: ReadonlySet<string> | undefined;
  readonly operations: ReadonlySet<VibormAdapterOperation>;
}

const OFF_POLICY: ResolvedNamedPolicy = {
  mode: "off",
  models: undefined,
  operations: new Set(),
};

const NEVER_POLICY: ResolvedNamedPolicy = {
  mode: "never",
  models: undefined,
  operations: new Set(),
};

export function resolveNamedPolicy(
  option: VibormNamedStatementsOption | undefined
): ResolvedNamedPolicy {
  if (option === undefined) return OFF_POLICY;
  if (option === false) return NEVER_POLICY;
  if (option === true) {
    return {
      mode: "bounded",
      models: undefined,
      operations: new Set(DEFAULT_HOT_PATH_OPERATIONS),
    };
  }
  if (typeof option !== "object" || option === null || Array.isArray(option)) {
    throw new ClientInitializationError(
      "vibormAdapter: namedStatements must be a boolean or { models?, operations? }.",
      { meta: { operation: "configuration" } }
    );
  }
  let models: ReadonlySet<string> | undefined;
  if (option.models !== undefined) {
    if (
      !Array.isArray(option.models) ||
      option.models.some(
        (name) => typeof name !== "string" || name.length === 0
      )
    ) {
      throw new ClientInitializationError(
        "vibormAdapter: namedStatements.models must be an array of non-empty model names.",
        { meta: { operation: "configuration" } }
      );
    }
    models = new Set(option.models);
  }
  let operations: ReadonlySet<VibormAdapterOperation>;
  if (option.operations !== undefined) {
    if (
      !Array.isArray(option.operations) ||
      option.operations.some(
        (op) => typeof op !== "string" || !ALL_OPERATIONS.has(op)
      )
    ) {
      throw new ClientInitializationError(
        "vibormAdapter: namedStatements.operations contains an unknown adapter operation.",
        { meta: { operation: "configuration" } }
      );
    }
    operations = new Set(option.operations);
  } else {
    operations = new Set(DEFAULT_HOT_PATH_OPERATIONS);
  }
  return { mode: "bounded", models, operations };
}

export interface NamedCallShape {
  readonly operation: VibormAdapterOperation;
  readonly model: string;
  readonly modelKey: string;
  readonly where?: readonly CleanedWhere[] | undefined;
  readonly hasCustomSelect?: boolean;
  readonly hasJoin?: boolean;
  readonly hasOffset?: boolean;
  readonly updateFieldCount?: number;
}

/**
 * Whether `where` has a fixed, low-cardinality SQL template:
 * AND-only, scalar (no `in`/`not_in` variable bind lists), defined values, and
 * within `MAX_NAMED_CONDITIONS`.
 */
function hasBoundedWhere(
  conditions: readonly CleanedWhere[] | undefined,
  allowEmpty: boolean
): boolean {
  const list = conditions ?? [];
  if (list.length === 0) return allowEmpty;
  if (list.length > MAX_NAMED_CONDITIONS) return false;
  for (const clause of list) {
    if (clause.connector === "OR") return false;
    if (clause.operator === "in" || clause.operator === "not_in") return false;
    if (clause.value === undefined) return false;
  }
  return true;
}

/**
 * Decide the per-call `named` argument to hand to VibORM.
 * Returns `undefined` when `namedStatements` is unconfigured, `true` when the
 * call is an eligible bounded hot path, and `false` otherwise.
 */
export function resolveNamedOption(
  policy: ResolvedNamedPolicy,
  call: NamedCallShape
): boolean | undefined {
  if (policy.mode === "off") return undefined;
  if (policy.mode === "never") return false;
  if (!policy.operations.has(call.operation)) return false;
  if (
    policy.models !== undefined &&
    !policy.models.has(call.modelKey) &&
    !policy.models.has(call.model)
  ) {
    return false;
  }
  if (call.hasCustomSelect) return false;

  switch (call.operation) {
    case "create":
      return true;
    case "count":
      return hasBoundedWhere(call.where, true);
    case "findOne":
      return hasBoundedWhere(call.where, false);
    case "findMany":
      if (call.hasOffset || call.hasJoin) return false;
      return hasBoundedWhere(call.where, false);
    case "update":
    case "updateMany":
      if (
        call.updateFieldCount !== undefined &&
        (call.updateFieldCount === 0 ||
          call.updateFieldCount > MAX_NAMED_UPDATE_COLUMNS)
      ) {
        return false;
      }
      return hasBoundedWhere(call.where, false);
    default:
      return hasBoundedWhere(call.where, false);
  }
}
