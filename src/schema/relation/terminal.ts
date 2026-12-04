// Shared immutable-terminal machinery: the construction-time refusal vocabulary
// and the source-independent target once-cell.
//
// Every structurally knowable fact about a declaration is decided HERE or in the
// factory/modifier that owns it, before the value enters trusted relation state.
// Facts that need the schema graph — is the settled return a registered model,
// which endpoint owns the foreign key, does the pair exist — belong to the
// full-schema relation resolver and are deliberately absent.

import { isValidSchemaIdentifier } from "../identifier";
import { refuseBuilder } from "../scalars/common";
import type {
  JunctionReferentialAction,
  JunctionSideActions,
  NonEmptyFieldTuple,
  ReferentialAction,
} from "./types";

/** The builder label carried by every construction-time refusal. */
export type RelationBuilder = "s.toOne" | "s.toMany" | "s.model";

export function refuseRelationInput(
  builder: RelationBuilder,
  path: string,
  message: string,
  cause?: Error
): never {
  refuseBuilder(builder, path, message, cause);
}

// =============================================================================
// PLAIN-RECORD READS
// =============================================================================

/**
 * A caller-supplied map is a variant declaration only when it is a plain
 * record: a hostile prototype would otherwise smuggle inherited entries past
 * own-key enumeration into schema truth.
 */
export function isPlainRecord(
  value: unknown
): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/**
 * Own ENUMERABLE string keys — the declaration surface of a record. Symbol keys
 * and inherited entries are not declarations, and neither is an own key hidden
 * behind `enumerable: false`.
 */
export function declaredKeys(record: Record<string, unknown>): string[] {
  return Object.keys(record);
}

/** Exactly these keys, in any order. */
export function hasExactKeys(
  actual: readonly string[],
  expected: readonly string[]
): boolean {
  return (
    actual.length === expected.length &&
    expected.every((key) => actual.includes(key))
  );
}

/**
 * Read one caller-owned property exactly once. Accessors are executable input:
 * when one throws, the declaration boundary owns the V4002 refusal and keeps a
 * normalized cause instead of leaking the caller's thrown value.
 */
export function readCallerProperty(
  builder: RelationBuilder,
  record: Record<string, unknown>,
  property: string,
  path: string
): unknown {
  try {
    return Reflect.get(record, property);
  } catch (thrown) {
    refuseRelationInput(
      builder,
      path,
      `Could not read '${path}'`,
      normalizeThrown(thrown, `Reading '${path}' threw non-Error`)
    );
  }
}

export function normalizeRelationName(
  builder: RelationBuilder,
  name: unknown
): string {
  if (typeof name !== "string" || !name)
    refuseRelationInput(builder, "name", "Relation name required");
  return name;
}

export function normalizeReferentialAction(
  path: string,
  action: unknown
): ReferentialAction {
  if (
    action === "cascade" ||
    action === "setNull" ||
    action === "restrict" ||
    action === "noAction"
  ) {
    return action;
  }
  refuseRelationInput("s.toOne", path, "Invalid referential action");
}

function normalizeJunctionAction(
  path: string,
  action: unknown
): JunctionReferentialAction {
  if (action === "cascade" || action === "restrict" || action === "noAction") {
    return action;
  }
  refuseRelationInput("s.toMany", path, "Invalid junction action");
}

export function normalizeJunctionActions(
  path: "onDelete" | "onUpdate",
  declared: unknown
): JunctionSideActions {
  if (typeof declared !== "object" || declared === null) {
    const action = normalizeJunctionAction(path, declared);
    return Object.freeze({ source: action, target: action });
  }
  if (
    !(
      isPlainRecord(declared) &&
      hasExactKeys(declaredKeys(declared), ["source", "target"])
    )
  ) {
    refuseRelationInput(
      "s.toMany",
      path,
      `'${path}' must be { source, target }`
    );
  }
  const side = (name: "source" | "target"): JunctionReferentialAction =>
    normalizeJunctionAction(
      `${path}.${name}`,
      readCallerProperty("s.toMany", declared, name, `${path}.${name}`)
    );
  return Object.freeze({ source: side("source"), target: side("target") });
}

export function normalizeJunctionToken(path: string, token: unknown): string {
  if (!isValidSchemaIdentifier(token))
    refuseRelationInput("s.toMany", path, `Invalid '${path}' identifier`);
  return token;
}

export function normalizeFieldTuple(
  builder: RelationBuilder,
  path: string,
  fields: readonly string[]
): NonEmptyFieldTuple {
  const [head, ...rest] = fields;
  if (head === undefined)
    refuseRelationInput(builder, path, `'${path}' requires a field`);
  if (new Set(fields).size !== fields.length)
    refuseRelationInput(builder, path, `'${path}' has duplicate field`);
  return [head, ...rest];
}

// =============================================================================
// TARGET SETTLEMENT
// =============================================================================

type SettledTarget = readonly [1, unknown] | readonly [0, Error];

export function createTargetSettlement(
  readGetter: (variantKey: string | undefined) => unknown
): (variantKey?: string) => unknown {
  const cells = new Map<string, SettledTarget>();
  return (variantKey?: string): unknown => {
    const cellKey = variantKey ?? "";
    let cell = cells.get(cellKey);
    if (cell === undefined) {
      cell = settleTargetOnce(readGetter, variantKey);
      cells.set(cellKey, cell);
    }
    if (cell[0] === 1) return cell[1];
    throw cell[1];
  };
}

function settleTargetOnce(
  readGetter: (variantKey: string | undefined) => unknown,
  variantKey: string | undefined
): SettledTarget {
  const getter = readGetter(variantKey);
  if (typeof getter !== "function")
    return [0, new Error("Relation target must be a function")];
  try {
    return [1, getter()];
  } catch (thrown) {
    return [0, normalizeThrown(thrown, "Relation target threw")];
  }
}

/**
 * One normalization, owned here: a thrown `Error` keeps its identity across
 * every consumer, and a non-Error throw becomes exactly one `Error` that every
 * consumer then shares.
 */
function normalizeThrown(thrown: unknown, nonErrorPrefix: string): Error {
  if (thrown instanceof Error) return thrown;
  let rendered: string;
  try {
    rendered = typeof thrown === "symbol" ? thrown.toString() : String(thrown);
  } catch {
    rendered = "<unrenderable non-Error value>";
  }
  return new Error(`${nonErrorPrefix}: ${rendered}`);
}
