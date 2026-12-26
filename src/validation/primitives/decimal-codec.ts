/**
 * The field-aware decimal codec: the descriptor type, the two physical
 * vocabularies a column crosses through, the provider decode grammars and
 * their domain limits, the two DDL renderings, the widened-sum decode and the
 * JSON list container. The value and its arithmetic are `decimal-value.ts`'s;
 * a value whose `canonicalDecimalText` answers was built by its constructor,
 * so there is nothing here to snapshot or defend against.
 */

import { isString } from "../value-guards";
import {
  admitDecimal,
  canonicalDecimalText,
  type Decimal,
  domainRefusal,
  fromCanonical,
  fromCoefficient,
  toCoefficient,
} from "./decimal-value";

// =============================================================================
// THE DOMAIN
// =============================================================================

/**
 * The fixed-decimal domain: multiples of `10^-scale` whose unscaled coefficient
 * has at most `precision` digits. Frozen once by `s.decimal` and carried by
 * reference through every modifier.
 */
export interface DecimalDescriptor {
  readonly precision: number;
  readonly scale: number;
}

/** Whether two optional descriptor references declare the same value domain. */
export function sameDecimalDescriptor(
  left: DecimalDescriptor | undefined,
  right: DecimalDescriptor | undefined
): boolean {
  if (left === undefined || right === undefined) return left === right;
  return left.precision === right.precision && left.scale === right.scale;
}

/**
 * The two exact physical vocabularies a decimal field can cross through.
 *
 * The active adapter selects one; this codec alone interprets it. The value
 * cannot select its own vocabulary because `"120"` is logical 120 as native
 * decimal text and logical 1.2 as a scale-2 coefficient.
 */
export type DecimalPhysicalRepresentation = "text" | "coefficient";

/**
 * The codec's names for four value-module seams: the admission rule
 * (`admitDecimal`), the brand reader (`canonicalDecimalText`), the
 * grammar-skipping decode seam (`fromCanonical`) and the coefficient at a
 * scale (`toCoefficient`). Each is the same function, not a wrapper around it.
 * They are the names every other module reaches: the language census lets only
 * this codec and the root entry import a construction seam from the value
 * module at runtime, so `primitives/decimal.ts`, the engine's binders, result
 * parser and cache, and the migration readers build and admit through here.
 */
export const canonicalizeDecimal = admitDecimal;
export const canonicalizeMaterializedDecimal = canonicalDecimalText;
export const toDecimal = fromCanonical;
export const logicalToCoefficient = toCoefficient;

// =============================================================================
// THE COEFFICIENT VOCABULARY
// =============================================================================

/**
 * The one physical coefficient spelling: `0`, or an optional minus and digits
 * with no leading zero. `BigInt` alone would also read `" 1 "`, `"0x10"` and
 * `""`, so a provider value crosses this before it becomes a number.
 */
const COEFFICIENT_REGEX = /^(?:0|-?[1-9]\d*)$/;

// =============================================================================
// PROVIDER TEXT DECODE
// =============================================================================

/** Physical decimal text emitted by PostgreSQL/MySQL: optional minus, no leading zero, optional fraction. */
const PROVIDER_TEXT_REGEX = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/;

/**
 * One untrusted provider value, or `undefined` when it is outside its
 * vocabulary, `scale` or `precision`; a SUM, which widens, states no precision.
 *
 * It answers what its vocabulary reads first, native text its canonical text
 * and a coefficient its Decimal, so that {@link textOf} and {@link decimalOf}
 * each convert the other one alone. A coefficient's length is bounded before
 * its `BigInt` is built.
 */
function decodePhysical(
  value: unknown,
  representation: DecimalPhysicalRepresentation,
  scale: number,
  precision = Number.POSITIVE_INFINITY
): string | Decimal | undefined {
  if (!isString(value)) return undefined;
  if (representation === "coefficient") {
    const digits = value.startsWith("-") ? value.length - 1 : value.length;
    return digits <= precision && COEFFICIENT_REGEX.test(value)
      ? fromCoefficient(BigInt(value), scale)
      : undefined;
  }
  if (!PROVIDER_TEXT_REGEX.test(value)) return undefined;
  const canonical = admitDecimal(value)!;
  return domainRefusal(canonical, precision, scale) === undefined
    ? canonical
    : undefined;
}

const textOf = (decoded: string | Decimal | undefined): string | undefined =>
  isString(decoded) ? decoded : canonicalDecimalText(decoded);

const decimalOf = (
  decoded: string | Decimal | undefined
): Decimal | undefined =>
  isString(decoded) ? fromCanonical(decoded) : decoded;

// =============================================================================
// PROVIDER PHYSICAL REPRESENTATION
// =============================================================================

/**
 * Encode one trusted canonical logical value in the vocabulary selected by the
 * active adapter. SQL construction remains with that adapter.
 */
export function encodePhysicalDecimal(
  canonical: string,
  descriptor: DecimalDescriptor,
  representation: DecimalPhysicalRepresentation
): string {
  return representation === "coefficient"
    ? toCoefficient(canonical, descriptor.scale)
    : canonical;
}

/**
 * Decode one untrusted provider scalar into canonical private logical text.
 *
 * A column declared `NUMERIC(p,s)` cannot answer outside the field's domain, so
 * a value that does is a column the schema no longer describes rather than a
 * number to widen the field for.
 */
export function decodePhysicalDecimal(
  value: unknown,
  { scale, precision }: DecimalDescriptor,
  representation: DecimalPhysicalRepresentation
): string | undefined {
  return textOf(decodePhysical(value, representation, scale, precision));
}

/**
 * Decode one ordinary scalar directly into its one fresh public Decimal.
 */
export function materializePhysicalDecimal(
  value: unknown,
  { scale, precision }: DecimalDescriptor,
  representation: DecimalPhysicalRepresentation
): Decimal | undefined {
  return decimalOf(decodePhysical(value, representation, scale, precision));
}

/**
 * Encode the ordered input members that the adapter will place in its native
 * array or JSON-backed coefficient container. Canonicalization stays inside
 * the codec so the caller does not need a second list pass or conversion owner.
 */
export function encodePhysicalDecimalListMembers(
  values: readonly unknown[],
  descriptor: DecimalDescriptor,
  representation: DecimalPhysicalRepresentation
): string[] | undefined {
  const members = new Array<string>(values.length);
  for (const [index, value] of values.entries()) {
    const canonical = admitDecimal(value);
    if (canonical === undefined) return undefined;
    members[index] = encodePhysicalDecimal(
      canonical,
      descriptor,
      representation
    );
  }
  return members;
}

/**
 * Decode one provider list into canonical private logical members, order and
 * multiplicity kept, or `undefined` when a member is outside its vocabulary.
 * Text means a native array of exact decimal strings; coefficient means one
 * JSON text container of coefficient strings.
 */
export function decodePhysicalDecimalList(
  value: unknown,
  descriptor: DecimalDescriptor,
  representation: DecimalPhysicalRepresentation
): string[] | undefined {
  try {
    const container: unknown =
      representation === "text"
        ? value
        : isString(value)
          ? JSON.parse(value)
          : undefined;
    if (!Array.isArray(container)) return undefined;
    const members = new Array<string>(container.length);
    for (let index = 0; index < members.length; index++) {
      if (!Object.hasOwn(container, index)) return undefined;
      const canonical = decodePhysicalDecimal(
        container[index],
        descriptor,
        representation
      );
      if (canonical === undefined) return undefined;
      members[index] = canonical;
    }
    return members;
  } catch {
    // Malformed JSON, or an array whose own reads throw.
    return undefined;
  }
}

/**
 * Decode an exact SUM while retaining only the declared scale. The field
 * precision is deliberately not applied because sums widen.
 */
export function decodePhysicalWidenedSum(
  value: unknown,
  descriptor: DecimalDescriptor,
  representation: DecimalPhysicalRepresentation
): string | undefined {
  return textOf(decodePhysical(value, representation, descriptor.scale));
}

/** Decode one widened SUM directly into its one fresh public Decimal. */
export function materializePhysicalWidenedSum(
  value: unknown,
  descriptor: DecimalDescriptor,
  representation: DecimalPhysicalRepresentation
): Decimal | undefined {
  return decimalOf(decodePhysical(value, representation, descriptor.scale));
}

// =============================================================================
// THE TWO DDL RENDERINGS
// =============================================================================

/** The dialects that spell a fixed decimal, in `NativeType["db"]` vocabulary. */
export type DecimalDialect = "pg" | "mysql" | "sqlite";

// =============================================================================
// PROVIDER PHYSICAL LIMITS
// =============================================================================

/**
 * What each provider can physically store, as one table (plan 3.1).
 *
 * PostgreSQL's `NUMERIC(p,s)` tops out at 1000 digits. MySQL's `DECIMAL(p,s)`
 * tops out at 65 digits with at most 30 after the point, and exact coefficient
 * arithmetic additionally needs `precision + scale <= 65`. SQLite's bound is not
 * a storage limit at all — it stores the unscaled coefficient in an int64 — but
 * the requirement of the one-statement multiply/divide: `precision + scale <=
 * 18` is what makes every in-range rounded result computable without
 * overflowing the intermediate, and 18 digits is also the widest literal
 * SQLite's own parser reads as an integer rather than as a REAL, which is what
 * the descriptor's range CHECK is written in.
 *
 * A descriptor is syntactically valid at model construction regardless: a
 * schema valid for PostgreSQL stays a valid model graph, and only BINDING it to
 * a provider that cannot store it fails.
 */
const PROVIDER_LIMITS: Record<
  DecimalDialect,
  { readonly precision: number; readonly scale: number; readonly sum?: number }
> = {
  pg: { precision: 1000, scale: 1000 },
  mysql: { precision: 65, scale: 30, sum: 65 },
  sqlite: { precision: 18, scale: 18, sum: 18 },
};

/**
 * Why this provider cannot store this descriptor, or `undefined` when it can:
 * one sentence per failing bound, naming the descriptor, the provider and the
 * limit — the caller adds the field. Read by the schema bind boundary
 * (`provider-limits.ts`) before any provider I/O, and by the migration layer.
 */
export function describeProviderLimitRefusal(
  dialect: DecimalDialect,
  descriptor: DecimalDescriptor
): string | undefined {
  const limit = PROVIDER_LIMITS[dialect];
  const { precision, scale } = descriptor;
  const named = describeDecimalDomain(descriptor);
  return precision > limit.precision
    ? `${named} exceeds max precision ${limit.precision}`
    : scale > limit.scale
      ? `${named} exceeds max scale ${limit.scale}`
      : limit.sum !== undefined && precision + scale > limit.sum
        ? `${named} requires precision + scale <= ${limit.sum}`
        : undefined;
}

/**
 * The physical column type for this descriptor.
 *
 * SQLite has no exact decimal type — `DECIMAL(10,5)` is only a NUMERIC-affinity
 * spelling whose numbers it ignores — so it stores the signed integer
 * coefficient and the migration driver adds the range check that makes the
 * declared precision real.
 *
 * No space after the comma, on every dialect: the emitted text is compared by
 * the differ, so one descriptor has one spelling.
 */
export function decimalColumnType(
  dialect: DecimalDialect,
  { precision, scale }: DecimalDescriptor
): string {
  return dialect === "sqlite"
    ? "INTEGER"
    : `${dialect === "pg" ? "NUMERIC" : "DECIMAL"}(${precision},${scale})`;
}

/**
 * The DDL literal for a default. PostgreSQL and MySQL take the value padded to
 * `scale` fraction digits, because that is what MySQL reads back from
 * `information_schema`: canonical `1.2` on a scale-5 column would read back as
 * `1.20000` and the differ would see a change on every push. SQLite takes the
 * coefficient, the same integer the column stores.
 *
 * The text is padded, never rounded: PostgreSQL introspection hands back
 * catalog text the column's scale never touched (`DEFAULT 1.005` on
 * `NUMERIC(10,2)` stays `1.005`), and the differ compares what the DDL
 * declared. A scale-0 column keeps the integer part.
 */
export function decimalDefaultText(
  dialect: DecimalDialect,
  canonical: string,
  descriptor: DecimalDescriptor
): string {
  const { scale } = descriptor;
  if (dialect === "sqlite") return toCoefficient(canonical, scale);
  const point = canonical.indexOf(".");
  if (scale === 0) return point === -1 ? canonical : canonical.slice(0, point);
  if (point === -1) return `${canonical}.${"0".repeat(scale)}`;
  return canonical.padEnd(point + 1 + scale, "0");
}

/**
 * The physical value of one trusted literal decimal-list default.
 *
 * PostgreSQL owns a native numeric array, so every logical member is padded to
 * the declared scale just like a scalar DDL default. MySQL and the SQLite
 * family own coefficient-string JSON containers, exactly like their runtime
 * list writes. This codec renders the VALUE only; migration drivers still own
 * string quoting and provider expression syntax.
 */
export function decimalListDefaultText(
  dialect: DecimalDialect,
  canonicals: readonly string[],
  descriptor: DecimalDescriptor
): string {
  if (dialect !== "pg") {
    return encodeDecimalListContainer(canonicals, descriptor.scale);
  }
  return `{${canonicals.map((c) => decimalDefaultText("pg", c, descriptor)).join(",")}}`;
}

// =============================================================================
// THE JSON LIST CONTAINER
// =============================================================================

export function encodeDecimalListContainer(
  canonicals: readonly string[],
  scale: number
): string {
  return JSON.stringify(canonicals.map((c) => toCoefficient(c, scale)));
}

/** Domain diagnostics and catalog admission share the value descriptor owner. */
export function describeDecimalDomain(descriptor: DecimalDescriptor): string {
  return `precision ${descriptor.precision}, scale ${descriptor.scale}`;
}

const STORED_DECIMAL_INTEGER = /^-?\d+$/;
export function readStoredDecimalDescriptor(
  precisionValue: unknown,
  scaleValue: unknown,
  dialect: DecimalDialect
): DecimalDescriptor | undefined {
  const precision = readStoredDecimalInteger(precisionValue);
  const scale = readStoredDecimalInteger(scaleValue);
  if (
    precision === undefined ||
    scale === undefined ||
    precision <= 0 ||
    scale < 0 ||
    scale > precision
  )
    return undefined;
  const descriptor = { precision, scale };
  return describeProviderLimitRefusal(dialect, descriptor) === undefined
    ? descriptor
    : undefined;
}

function readStoredDecimalInteger(value: unknown): number | undefined {
  const parsed =
    typeof value === "number"
      ? value
      : isString(value) && STORED_DECIMAL_INTEGER.test(value)
        ? Number(value)
        : Number.NaN;
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}
