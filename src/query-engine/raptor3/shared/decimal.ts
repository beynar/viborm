/**
 * The engine's decimal seam: every place Raptor 3 BINDS a value through the
 * central decimal codec, in one decimal-named module. Results are read by the
 * one decoder, through its own seam (`decimal-result.ts`).
 *
 * The codec owns what an exact decimal is. This module owns what the engine
 * adds when it asks: which codec entry a traversal takes (a bound literal, a
 * list member, a `having` operand), the provider's list representation with
 * its one default, and the engine's sentence for a value the codec refuses.
 */
import type { DatabaseAdapter } from "@adapters/database-adapter";
import type { ScalarState } from "@schema/scalars/common";
import {
  canonicalizeDecimal,
  type DecimalDescriptor,
  encodePhysicalDecimalListMembers,
  logicalToCoefficient,
  sameDecimalDescriptor,
} from "@validation/primitives/decimal-codec";
import { engineFault } from "./terms";

export type { DecimalDescriptor } from "@validation/primitives/decimal-codec";

/** The provider's result contract, where its decimal spellings are declared. */
type ResultContract = DatabaseAdapter["result"];

/**
 * The declared domain of an exact decimal COLUMN, or `undefined` when the state
 * is not one. A list answers `undefined`: its members live in a container and
 * the scalar comparison this domain governs is not one a list has.
 */
export function exactDecimalDomain(
  state: ScalarState
): DecimalDescriptor | undefined {
  return state.type === "decimal" && state.array !== true
    ? state.decimal
    : undefined;
}

/** The declared domain a decimal field must carry before a value can bind. */
export function requireDecimal(
  state: ScalarState,
  field: string
): DecimalDescriptor {
  if (!state.decimal)
    engineFault(`Decimal '${field}' has no declared precision/scale.`);
  return state.decimal;
}

export function canonicalDecimal(value: unknown, field: string): string {
  const canonical = canonicalizeDecimal(value);
  if (canonical === undefined)
    engineFault(`Decimal '${field}' value is not an exact decimal.`);
  return canonical;
}

export function decimalMembers(
  state: ScalarState,
  values: readonly unknown[],
  field: string,
  result: ResultContract
): string[] {
  const members = encodePhysicalDecimalListMembers(
    values,
    requireDecimal(state, field),
    result.decimalListRepresentation ?? "text"
  );
  if (members === undefined)
    engineFault(`Decimal list '${field}' member is not an exact decimal.`);
  return members;
}

/** Whether an arithmetic operand is the exact zero no provider may divide by. */
export function dividesByZero(by: unknown): boolean {
  return canonicalizeDecimal(by) === "0";
}

/** Two exact decimal columns compare only in one declared domain. */
export function sameDecimalDomain(
  own: DecimalDescriptor,
  other: DecimalDescriptor
): boolean {
  return sameDecimalDescriptor(own, other);
}

/**
 * A `having` `_sum` operand: its canonical form and its coefficient at the
 * domain's scale, or `undefined` when the value is not an exact decimal.
 */
export function decimalSumOperand(
  value: unknown,
  domain: DecimalDescriptor
): { readonly canonical: string; readonly coefficient: string } | undefined {
  const canonical = canonicalizeDecimal(value);
  if (canonical === undefined) return undefined;
  return {
    canonical,
    coefficient: logicalToCoefficient(canonical, domain.scale),
  };
}
