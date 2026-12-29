/**
 * What a column is compared with, and the sample values that find how the
 * library sends one: no rule of a type or a dialect is stated again here.
 */
import type { WireScalarSpec } from "@adapters/shared/wire-encode";
import type { Scalar } from "@schema/scalars/base";
import { nativeTypeFor } from "@schema/scalars/native-types-core";
import type {
  IdDomain,
  IdentifierColumn,
} from "@validation/primitives/id-codec";
import { MAX_VECTOR_DIMENSION } from "./input";
import { refuse } from "./token";
import type { InputKind } from "./types";

/** An operand's column, as the wire encodes a value for it. */
export interface Column {
  readonly kinds: readonly InputKind[];
  readonly spec: WireScalarSpec;
  readonly enumValues?: readonly string[];
  /** The database's own type, where the model declares one or it keeps a zone. */
  readonly native?: string;
}

/** The kinds a column of each type is compared with. */
const KINDS: Readonly<Record<string, readonly InputKind[]>> = {
  string: ["string", "enum"],
  number: ["number", "int"],
};

export function columnOf(
  scalar: Scalar,
  id?: IdentifierColumn,
  supportsVector = false
): Column {
  const { type, decimal, withTimezone, dimension } = scalar["~"].state;
  const { nativeType } = scalar["~"];
  const vectorStorage =
    type === "vector" && supportsVector
      ? nativeTypeFor(nativeType, "pg")
          ?.type.toLowerCase()
          .startsWith("halfvec")
        ? ("halfvec" as const)
        : ("vector" as const)
      : undefined;
  return {
    kinds: id ? ["string"] : (KINDS[type] ?? [type as InputKind]),
    spec: {
      type,
      decimal,
      id,
      ...(dimension !== undefined && { dimension }),
      ...(vectorStorage !== undefined && { vectorStorage }),
    },
    ...("enumValues" in scalar && {
      enumValues: scalar.enumValues as readonly string[],
    }),
    ...((nativeType || withTimezone) && {
      native: JSON.stringify([nativeType, withTimezone]),
    }),
  };
}
export const COUNTED: Column = {
  kinds: ["int", "number"],
  spec: { type: "number" },
};
export const STRING_COLUMN: Column = {
  kinds: ["string"],
  spec: { type: "string" },
};
export const JSON_VALUE_COLUMN: Column = {
  kinds: ["json", "string", "int", "number", "boolean"],
  spec: { type: "json" },
};

const ID_PAYLOADS: Readonly<Record<string, (digit: string) => string>> = {
  uuid: (digit) => `00000000-0000-4000-8000-00000000000${digit}`,
  uuidv7: (digit) => `00000000-0000-7000-8000-00000000000${digit}`,
  ulid: (digit) => digit.padStart(26, "0"),
  ksuid: (digit) => digit.padStart(27, "0"),
  cuid: (digit) => `c${digit.padStart(23, "0")}`,
};

function sampleId({ format, prefix, length }: IdDomain, digit: string): string {
  const payload =
    ID_PAYLOADS[format]?.(digit) ?? digit.padStart(length ?? 21, "0");
  return prefix ? `${prefix}-${payload}` : payload;
}

/** `digits` as an exact decimal of `scale` fraction digits. */
function decimalText(digits: string, scale: number): string {
  const padded = digits.padStart(scale + 1, "0");
  const point = padded.length - scale;
  return scale === 0
    ? padded
    : `${padded.slice(0, point)}.${padded.slice(point)}`;
}

/** Two different values of a column, as its schema admits them. */
export function samplesOf({
  type,
  id,
  decimal,
  dimension,
}: WireScalarSpec): [unknown, unknown] {
  if (id) return [sampleId(id.domain, "1"), sampleId(id.domain, "2")];
  switch (type) {
    case "int":
      return [1, 2];
    case "number":
      return [1, 2.5];
    case "bigint":
      return [1n, 2n];
    case "boolean":
      return [true, false];
    case "decimal": {
      const { precision, scale } = decimal!;
      return [
        decimalText("8".repeat(precision), scale),
        decimalText("9".repeat(precision), scale),
      ];
    }
    case "datetime":
      return ["2001-02-03T04:05:06.007Z", "2002-03-04T05:06:07.008Z"];
    case "date":
      return ["2001-02-03", "2002-03-04"];
    case "time":
      return ["04:05:06.007", "05:06:07.008"];
    case "blob":
      return [new Uint8Array([1]), new Uint8Array([2])];
    case "json":
      return [{ a: 1 }, ["b"]];
    case "point":
      return [
        { longitude: 1, latitude: 2 },
        { longitude: 3, latitude: 4 },
      ];
    case "vector": {
      const dim = dimension ?? 3;
      if (!Number.isSafeInteger(dim) || dim < 1 || dim > MAX_VECTOR_DIMENSION)
        refuse(
          `Vector dimension ${dim} must be an integer between 1 and ${MAX_VECTOR_DIMENSION}.`
        );
      return [
        Array.from({ length: dim }, (_, i) => (i % 100) + 1),
        Array.from({ length: dim }, (_, i) => (i % 100) + 101),
      ];
    }
    default:
      return ["a", "b"];
  }
}

/** The ways one column's values travel: a stored list's members, a numeric timestamp, a cast bigint, or point coordinates. */
export const travels = (spec: WireScalarSpec): WireScalarSpec[] => {
  if (spec.type === "point")
    return [
      { ...spec, coord: "lon" },
      { ...spec, coord: "lat" },
    ];
  if (spec.type === "json") return [spec, { ...spec, jsonArrayWrap: true }];
  return [
    spec,
    ...(
      [
        { member: true },
        { castBigInt: true },
        { timeWithZone: true },
        { dateTime: "epochMillis" },
        { dateTime: "julianDay" },
      ] as const
    ).map((way) => ({ ...spec, ...way })),
  ];
};
