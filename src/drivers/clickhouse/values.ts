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
const FLOAT_BITS = new DataView(new ArrayBuffer(8));
function float64Bits(value: number): string {
  FLOAT_BITS.setFloat64(0, value, true);
  return String(FLOAT_BITS.getBigInt64(0, true));
}
function scalar(
  value: unknown,
  exactFloatBits = false
): { type: string; text: string; floatBits?: string } {
  switch (typeof value) {
    case "string":
      return { type: "String", text: escaped(value) };
    case "boolean":
      return { type: "Bool", text: String(value) };
    case "number": {
      if (!Number.isFinite(value))
        invalid("ClickHouse requires a finite number.");
      const bits = float64Bits(value);
      return Number.isSafeInteger(value)
        ? { type: "Int64", text: String(value), floatBits: bits }
        : {
            type: "Float64",
            text: exactFloatBits ? bits : String(value),
            floatBits: bits,
          };
    }
    case "bigint":
      if (BigInt.asIntN(64, value) === value)
        return { type: "Int64", text: String(value) };
      if (BigInt.asUintN(64, value) === value)
        return { type: "UInt64", text: String(value) };
      return invalid("ClickHouse integer outside Int64/UInt64.");
    default:
      break;
  }
  if (value instanceof Date && Number.isFinite(value.getTime()))
    return {
      type: "DateTime64(3, 'UTC')",
      text: clickHouseDate(value.toISOString()).slice(0, -1).replace("T", " "),
    };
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

export function parameter(
  value: unknown,
  exactFloatBits = false
): { type: string; text: string } {
  if (!Array.isArray(value)) {
    const { type, text } = scalar(value, exactFloatBits);
    return { type, text };
  }
  if (!value.length) invalid("ClickHouse requires a typed empty array in SQL.");
  let type: string | undefined;
  let maxWhole = 0;
  let maxScale = 0;
  const members = Array.from(value, (x: unknown) => {
    const member = scalar(x, exactFloatBits);
    if (member.type.startsWith("Decimal(")) {
      if (type && type !== "Decimal")
        invalid("ClickHouse requires a homogeneous array.");
      type = "Decimal";
      const [whole, fraction = ""] = member.text.replace("-", "").split(".");
      maxWhole = Math.max(maxWhole, whole === "0" ? 0 : whole!.length);
      maxScale = Math.max(maxScale, fraction.length);
      return member;
    }
    if (type === "Decimal") invalid("ClickHouse requires a homogeneous array.");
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
    return member;
  });
  // Keep mixed JS numbers (Int64 + Float64) distinct from mixed bigint + number.
  if (
    type === "Float64" &&
    members.some((member) => member.floatBits === undefined)
  )
    invalid("ClickHouse requires a homogeneous array.");
  if (type === "Decimal") {
    const precision = Math.max(1, maxWhole + maxScale);
    if (precision > 76) invalid("ClickHouse decimal exceeds 76 digits.");
    type = `Decimal(${precision}, ${maxScale})`;
  }
  const quoted = type === "String" || type!.startsWith("DateTime");
  const items =
    type === "Float64" && exactFloatBits
      ? members.map((member) => member.floatBits!)
      : members.map((member) =>
          quoted ? `'${member.text.replaceAll("'", "\\'")}'` : member.text
        );
  return { type: `Array(${type})`, text: `[${items.join(",")}]` };
}
export function parameterSql(name: string, value: unknown): string {
  const { type } = parameter(value);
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
