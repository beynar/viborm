/**
 * The decoder's decimal seam: which entry of the central codec reads a
 * decimal cell or list, in one decimal-named leaf. `decoder.ts` reaches the
 * codec only through here, so the decimal-language census reads this module in
 * full and the decoder's integer, date and JSON readers stay outside a decimal
 * region. What the engine BINDS goes through `decimal.ts`.
 */
import {
  type DecimalDescriptor,
  type DecimalPhysicalRepresentation,
  decodePhysicalDecimal,
  decodePhysicalDecimalList,
  decodePhysicalWidenedSum,
  materializePhysicalDecimal,
  materializePhysicalWidenedSum,
  toDecimal,
} from "@validation/primitives/decimal-codec";

export type {
  DecimalDescriptor,
  DecimalPhysicalRepresentation,
} from "@validation/primitives/decimal-codec";

/**
 * The reading of one cell: a widened `_sum` keeps the field scale and drops
 * its precision; an internal read keeps the codec's text, a public one
 * materializes the Decimal. It answers `undefined` for the codec's refusal.
 */
export function decimalReader(widened: boolean, internal: boolean) {
  if (widened)
    return internal ? decodePhysicalWidenedSum : materializePhysicalWidenedSum;
  return internal ? decodePhysicalDecimal : materializePhysicalDecimal;
}

/** One decimal list cell; `undefined` is the codec's refusal. */
export function decodeDecimalList(
  value: unknown,
  descriptor: DecimalDescriptor,
  representation: DecimalPhysicalRepresentation,
  internal: boolean
): unknown[] | undefined {
  const members = decodePhysicalDecimalList(value, descriptor, representation);
  return internal ? members : members?.map((member) => toDecimal(member));
}
