/**
 * The definition boundary for `s.decimal({ precision, scale })`.
 *
 * A scale cannot be inferred from storage, a value, a driver, or an operation:
 * SQLite ignores the numbers in `DECIMAL(10,5)` and may put a fractional value
 * in a binary64 double. So the domain is DECLARED once, here, and every later
 * consumer — validation, DDL, binding, decoding, comparison, arithmetic,
 * migration — reads that one frozen fact off the resolved scalar.
 *
 * The descriptor is the developer's own argument, or two numbers a schema
 * document carried verbatim; neither is a hostile object, so it is read like
 * any other argument — no read-once snapshot, no key enumeration. What this
 * module owns is whether the two numbers name a domain at all.
 */

import type { StandardSchemaV1 } from "@standard-schema/spec";
import type { DecimalDescriptor } from "@validation/primitives/decimal-codec";
import { validateSchema } from "@validation/primitives/helpers";
import { isRecord } from "@validation/value-guards";
import { refuseBuilder } from "../common";

/** The one construction-time refusal of a decimal declaration. */
function refuse(path: string, message: string): never {
  refuseBuilder("s.decimal", path, message);
}

export function readDecimalDescriptor(source: unknown): DecimalDescriptor {
  const rec = isRecord(source) ? source : undefined;
  const precision = rec?.precision;
  const scale = rec?.scale;
  if (
    !(
      typeof precision === "number" &&
      Number.isSafeInteger(precision) &&
      precision >= 1
    )
  ) {
    refuse("descriptor.precision", "'precision' must be positive int");
  }
  if (
    !(
      typeof scale === "number" &&
      Number.isSafeInteger(scale) &&
      scale >= 0 &&
      scale <= precision &&
      !Object.is(scale, -0)
    )
  ) {
    refuse("descriptor.scale", "'scale' must be 0..precision");
  }
  return Object.freeze({ precision, scale });
}

export function refuseDecimalListKey(
  position: "id" | "unique" | "array"
): never {
  refuse(
    position,
    position === "array"
      ? "Decimal key cannot become a list"
      : `Decimal list cannot be '.${position}()'`
  );
}

export function normalizeDecimalDefault(
  value: unknown,
  schema: StandardSchemaV1<unknown, unknown>
): unknown {
  if (typeof value === "function") return value;
  const result = validateSchema(schema, value);
  if (result.issues !== undefined) {
    refuse("default", "Decimal default fails field schema");
  }
  return result.value;
}
