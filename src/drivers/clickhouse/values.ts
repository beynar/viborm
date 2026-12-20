import { clickHouseDate } from "@adapters/databases/clickhouse/clickhouse-adapter";
import { QueryError, VibORMErrorCode } from "@errors";
import { canonicalDecimalText } from "@validation/primitives/decimal-value";
import { isRecord } from "@validation/value-guards";
import { type PhysicalType, physicalType } from "./types";

function invalid(message: string): never {
  throw new QueryError(message, {
    code: VibORMErrorCode.INVALID_INPUT,
    meta: { driver: "clickhouse" },
  });
}
export function malformed(what: string): never {
  throw new QueryError(`Invalid ClickHouse result (${what}).`, {
    code: VibORMErrorCode.QUERY_RESULT_INVALID,
    meta: { driver: "clickhouse" },
  });
}

// ClickHouse reads HTTP fields in escaped text format. Escape before the
// multipart encoder can normalize newlines. Array members use quoted text.
function escaped(value: string) {
  return value
    .replaceAll("\\", "\\\\")
    .replaceAll("\n", "\\n")
    .replaceAll("\r", "\\r")
    .replaceAll("\t", "\\t")
    .replaceAll("\0", "\\0");
}
// ClickHouse's decimal text parser can shift bound Float64 parameters by 1 ULP
// (and underflow subnormals like Number.MIN_VALUE to 0). Send IEEE-754 bit
// patterns as Int64 and reconstruct them with reinterpretAsFloat64.
function float64Bits(value: number): string {
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, value, true);
  return String(view.getBigInt64(0, true));
}
function scalarType(value: unknown): {
  type: string;
  number?: true;
  text?: string;
} {
  switch (typeof value) {
    case "string":
      return { type: "String" };
    case "boolean":
      return { type: "Bool" };
    case "number":
      if (!Number.isFinite(value))
        invalid("ClickHouse requires a finite number.");
      return {
        type: Number.isSafeInteger(value) ? "Int64" : "Float64",
        number: true,
      };
    case "bigint":
      if (BigInt.asIntN(64, value) === value) return { type: "Int64" };
      if (BigInt.asUintN(64, value) === value) return { type: "UInt64" };
      return invalid("ClickHouse integer outside Int64/UInt64.");
    default:
      break;
  }
  if (value instanceof Date && Number.isFinite(value.getTime())) {
    const iso = clickHouseDate(value.toISOString());
    return {
      type: "DateTime64(3, 'UTC')",
      text: iso.slice(0, -1).replace("T", " "),
    };
  }
  const decimal = canonicalDecimalText(value);
  if (decimal !== undefined) {
    const [whole, fraction = ""] = decimal.replace("-", "").split(".");
    const digits = whole === "0" ? 0 : whole!.length;
    const precision = Math.max(1, digits + fraction.length);
    if (precision > 76) invalid("ClickHouse decimal exceeds 76 digits.");
    return { type: `Decimal(${precision}, ${fraction.length})`, text: decimal };
  }
  return invalid(
    "ClickHouse cannot infer this parameter. Write typed NULLs and empty arrays directly in SQL."
  );
}
interface CapturedElement {
  readonly value: unknown;
  readonly text: string | undefined;
}
function analyzeArray(
  value: readonly unknown[],
  capture: boolean
): { element: string; entries: CapturedElement[] } {
  if (!value.length) invalid("ClickHouse requires a typed empty array in SQL.");
  let type: string | undefined;
  let maxWhole = 0;
  let maxScale = 0;
  let allNumbers = true;
  const entries: CapturedElement[] = [];
  // biome-ignore lint/style/useForOf: index access ignores shadowed [Symbol.iterator] on caller arrays.
  for (let i = 0; i < value.length; i++) {
    const item: unknown = value[i];
    const member = scalarType(item);
    if (!member.number) allNumbers = false;
    if (member.type.startsWith("Decimal(")) {
      if (type && type !== "Decimal")
        invalid("ClickHouse requires a homogeneous array.");
      type = "Decimal";
      const [whole, fraction = ""] = member.text!.replace("-", "").split(".");
      maxWhole = Math.max(maxWhole, whole === "0" ? 0 : whole!.length);
      maxScale = Math.max(maxScale, fraction.length);
    } else {
      if (type === "Decimal")
        invalid("ClickHouse requires a homogeneous array.");
      if (!type) type = member.type;
      else if (type !== member.type) {
        const pair =
          (type === "Int64" && member.type === "Float64") ||
          (type === "Float64" && member.type === "Int64")
            ? "Float64"
            : (type === "Int64" && member.type === "UInt64") ||
                (type === "UInt64" && member.type === "Int64") ||
                (type === "Int128" &&
                  (member.type === "Int64" || member.type === "UInt64"))
              ? "Int128"
              : undefined;
        if (!pair) invalid("ClickHouse requires a homogeneous array.");
        type = pair;
      }
    }
    if (capture) entries.push({ value: item, text: member.text });
  }
  // Keep mixed JS numbers (Int64 + Float64) distinct from mixed bigint + number.
  if (type === "Float64" && !allNumbers)
    invalid("ClickHouse requires a homogeneous array.");
  if (type === "Decimal") {
    const precision = Math.max(1, maxWhole + maxScale);
    if (precision > 76) invalid("ClickHouse decimal exceeds 76 digits.");
    return { element: `Decimal(${precision}, ${maxScale})`, entries };
  }
  return { element: type!, entries };
}
function formatScalar(
  value: unknown,
  elementType: string,
  exactFloatBits: boolean,
  validated?: string
): string {
  if (validated !== undefined) return validated;
  if (typeof value === "string") return escaped(value);
  if (typeof value === "number")
    return elementType === "Float64" && exactFloatBits
      ? float64Bits(value)
      : String(value);
  return String(value);
}

export function parameter(
  value: unknown,
  exactFloatBits = false
): { type: string; text: string } {
  if (!Array.isArray(value)) {
    const { type, text } = scalarType(value);
    return { type, text: formatScalar(value, type, exactFloatBits, text) };
  }
  const { element, entries } = analyzeArray(value, true);
  const quoted = element === "String" || element.startsWith("DateTime");
  const items: string[] = [];
  for (const entry of entries) {
    const formatted = formatScalar(
      entry.value,
      element,
      exactFloatBits,
      entry.text
    );
    items.push(quoted ? `'${formatted.replaceAll("'", "\\'")}'` : formatted);
  }
  return { type: `Array(${element})`, text: `[${items.join(",")}]` };
}
export function parameterText(value: unknown, exactFloatBits = false): string {
  return parameter(value, exactFloatBits).text;
}
export function parameterSql(name: string, value: unknown): string {
  const type = Array.isArray(value)
    ? `Array(${analyzeArray(value, false).element})`
    : scalarType(value).type;
  if (type === "Float64") return `reinterpretAsFloat64({${name}:Int64})`;
  if (type === "Array(Float64)")
    return `arrayMap(x -> reinterpretAsFloat64(x), {${name}:Array(Int64)})`;
  return `{${name}:${type}}`;
}
const integer = /^-?\d+$/;
const decimal = /^-?\d+(?:\.\d+)?$/;
function decodeFloat(v: unknown, f32: boolean): number {
  if (typeof v === "number")
    return Number.isFinite(v)
      ? f32
        ? Math.fround(v)
        : v
      : malformed("number");
  if (typeof v === "string") {
    switch (v.toLowerCase()) {
      case "nan":
      case "-nan":
      case "+nan":
        return Number.NaN;
      case "inf":
      case "+inf":
      case "infinity":
      case "+infinity":
        return Number.POSITIVE_INFINITY;
      case "-inf":
      case "-infinity":
        return Number.NEGATIVE_INFINITY;
      default:
        return malformed("number");
    }
  }
  return malformed("number");
}
function decoder(
  column: PhysicalType,
  name: string,
  rawType: string
): (v: unknown) => unknown {
  switch (column.type) {
    case "nullable": {
      const read = decoder(column.element, name, rawType);
      return (v) => (v === null ? null : read(v));
    }
    case "array": {
      const read = decoder(column.element, name, rawType);
      return (v) => (Array.isArray(v) ? v.map(read) : malformed("array"));
    }
    case "bigint":
    case "wide":
      return (v) =>
        (typeof v === "string" && integer.test(v)) ||
        (typeof v === "number" && Number.isSafeInteger(v))
          ? BigInt(v)
          : malformed("integer");
    case "decimal":
      return (v) =>
        typeof v === "string" && decimal.test(v) ? v : malformed("decimal");
    case "int":
      return (v) => (Number.isSafeInteger(v) ? v : malformed("int"));
    case "float32":
      // JSONCompact prints the shortest decimal that round-trips at 32 bits.
      return (v) => decodeFloat(v, true);
    case "number":
      return (v) => decodeFloat(v, false);
    case "boolean":
      return (v) => (typeof v === "boolean" ? v : malformed("boolean"));
    case "nothing":
      return () => malformed("nothing");
    case "unsupported":
      return malformed(
        `unsupported physical type ${rawType} for column ${name}`
      );
    default:
      // ISO timestamps keep all source digits for raw reads. The model's
      // datetime codec truncates to JavaScript milliseconds.
      return (v) => (typeof v === "string" ? v : malformed(column.type));
  }
}

export function rowDecoder<T>(meta: unknown) {
  if (!(Array.isArray(meta) && meta.length)) malformed("meta");
  const names = new Set<string>();
  const columns = meta.map((field: unknown) => {
    if (
      !isRecord(field) ||
      typeof field.name !== "string" ||
      !field.name.trim() ||
      names.has(field.name) ||
      typeof field.type !== "string"
    )
      malformed("column");
    names.add(field.name);
    return {
      name: field.name,
      read: decoder(physicalType(field.type), field.name, field.type),
    };
  });
  return (row: unknown): T => {
    if (!Array.isArray(row) || row.length !== columns.length)
      malformed("row width");
    const result: T & Record<string, unknown> = Object.create(Object.prototype);
    const record: Record<string, unknown> = result;
    for (const [index, { name, read }] of columns.entries()) {
      const value = read(row[index]);
      if (name === "__proto__")
        Object.defineProperty(result, name, {
          value,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      else record[name] = value;
    }
    return result;
  };
}
