import { QueryError, VibORMErrorCode } from "@errors";
import { canonicalDecimalText } from "@validation/primitives/decimal-value";
import { isRecord } from "@validation/value-guards";
import { base64ToBytes, bytesToBase64 } from "../shared/webcrypto-jwt";

function invalid(message: string): never {
  throw new QueryError(message, {
    code: VibORMErrorCode.INVALID_INPUT,
    meta: { driver: "bigquery" },
  });
}

export function malformed(what: string): never {
  throw new QueryError(`Invalid BigQuery result (${what}).`, {
    code: VibORMErrorCode.QUERY_RESULT_INVALID,
    meta: { driver: "bigquery" },
  });
}

function scalar(value: unknown): { type: string; value: string } {
  switch (typeof value) {
    case "string":
      return { type: "STRING", value };
    case "boolean":
      return { type: "BOOL", value: String(value) };
    case "bigint":
      if (BigInt.asIntN(64, value) !== value)
        invalid("BigQuery integer exceeds INT64.");
      return { type: "INT64", value: String(value) };
    case "number":
      if (!Number.isFinite(value))
        invalid("BigQuery requires a finite number.");
      return {
        type: Number.isSafeInteger(value) ? "INT64" : "FLOAT64",
        value: String(value),
      };
    default:
      break;
  }
  if (value instanceof Date && Number.isFinite(value.getTime()))
    return { type: "TIMESTAMP", value: value.toISOString() };
  if (value instanceof Uint8Array)
    return { type: "BYTES", value: bytesToBase64(value) };
  const decimal = canonicalDecimalText(value);
  if (decimal !== undefined) {
    const [whole, fraction = ""] = decimal.replace("-", "").split(".");
    if (whole!.length <= 29 && fraction.length <= 9)
      return { type: "NUMERIC", value: decimal };
    // BIGNUMERIC is a signed 256-bit coefficient at scale 38, including
    // the partial 77th digit. Precision alone cannot check that boundary.
    if (fraction.length > 38 || whole!.length > 39)
      invalid("BigQuery decimal exceeds BIGNUMERIC.");
    const coefficient =
      BigInt(decimal.replace(".", "")) * 10n ** BigInt(38 - fraction.length);
    if (BigInt.asIntN(256, coefficient) !== coefficient)
      invalid("BigQuery decimal exceeds BIGNUMERIC.");
    return { type: "BIGNUMERIC", value: decimal };
  }
  return invalid(
    "BigQuery cannot infer this parameter's type. Write a typed NULL (CAST(NULL AS ...)) or a typed array directly in SQL."
  );
}

export function encodeParameters(values: readonly unknown[]) {
  return values.map((input, index) => {
    const name = `p${index}`;
    if (!Array.isArray(input)) {
      const { type, value } = scalar(input);
      return { name, parameterType: { type }, parameterValue: { value } };
    }
    let type: string | undefined;
    // A JS number list can include whole and fractional elements. Never
    // promote a bigint into a floating-point array. Validate each slot once by
    // index so sparse arrays fail immediately and shadowed array methods or
    // getters cannot alter encoding.
    let hasBigInt = false;
    const arrayValues: { value: string | null }[] = [];
    // biome-ignore lint/style/useForOf: index access ignores shadowed [Symbol.iterator] on caller arrays.
    for (let i = 0; i < input.length; i++) {
      const item: unknown = input[i];
      if (item === null) {
        arrayValues.push({ value: null });
        continue;
      }
      if (typeof item === "bigint") hasBigInt = true;
      const member = scalar(item);
      const next = member.type;
      if (
        (type === "INT64" && next === "FLOAT64") ||
        (type === "FLOAT64" && next === "INT64")
      ) {
        if (hasBigInt)
          invalid("BigQuery requires a homogeneous parameter array.");
        type = "FLOAT64";
      } else if (
        (type === "NUMERIC" || type === "BIGNUMERIC") &&
        (next === "NUMERIC" || next === "BIGNUMERIC")
      ) {
        if (next === "BIGNUMERIC") type = next;
      } else {
        if (type && type !== next)
          invalid("BigQuery requires a homogeneous parameter array.");
        type = next;
      }
      arrayValues.push({ value: member.value });
    }
    if (!type)
      invalid(
        "BigQuery cannot infer an empty or all-null array type. Write ARRAY<T>[] directly in SQL."
      );
    return {
      name,
      parameterType: { type: "ARRAY", arrayType: { type } },
      parameterValue: { arrayValues },
    };
  });
}

const INTEGER = /^-?\d+$/;
const DECIMAL = /^-?\d+(?:\.\d+)?$/;
const WKT_POINT = /^POINT\s*\(\s*([^\s]+)\s+([^\s)]+)\s*\)$/i;
function point(longitude: unknown, latitude: unknown) {
  if (
    typeof longitude !== "number" ||
    typeof latitude !== "number" ||
    !Number.isFinite(longitude) ||
    !Number.isFinite(latitude)
  )
    malformed("GEOGRAPHY");
  return { longitude, latitude };
}
function geography(text: string) {
  const match = WKT_POINT.exec(text);
  if (match) return point(Number(match[1]), Number(match[2]));
  if (text.startsWith("{")) {
    const geo: unknown = JSON.parse(text);
    if (isRecord(geo) && geo.type === "Point") {
      if (!Array.isArray(geo.coordinates)) malformed("GEOGRAPHY");
      return point(geo.coordinates[0], geo.coordinates[1]);
    }
  }
  return text;
}

/** Preserve six digits for raw reads. The DateTime codec takes whole
 * milliseconds. Floor before the epoch too, so -1 µs is in 1969. */
function instant(text: string) {
  if (!INTEGER.test(text)) malformed("TIMESTAMP");
  const micros = BigInt(text);
  const remainder = ((micros % 1000n) + 1000n) % 1000n;
  const date = new Date(Number((micros - remainder) / 1000n));
  if (!Number.isFinite(date.getTime())) malformed("TIMESTAMP range");
  return `${date.toISOString().slice(0, -1)}${String(remainder).padStart(3, "0")}Z`;
}

function decode(type: string, value: unknown): unknown {
  if (typeof value !== "string") return malformed(type);
  switch (type) {
    case "INT64":
    case "INTEGER":
      if (!INTEGER.test(value)) malformed(type);
      return BigInt(value);
    case "NUMERIC":
    case "BIGNUMERIC":
    case "DECIMAL":
    case "BIGDECIMAL":
      if (!DECIMAL.test(value)) malformed(type);
      return value;
    case "FLOAT":
    case "FLOAT64": {
      const number = Number(value);
      if (!value.trim() || (Number.isNaN(number) && value !== "NaN"))
        malformed(type);
      return number;
    }
    case "BOOLEAN":
    case "BOOL":
      if (value !== "true" && value !== "false") malformed(type);
      return value === "true";
    case "TIMESTAMP":
      return instant(value);
    // A civil DATETIME has no zone. Preserve that distinction for raw reads.
    case "DATETIME":
      return value.replace(" ", "T");
    case "BYTES":
    case "JSON":
    case "GEOGRAPHY":
      try {
        if (type === "BYTES") return base64ToBytes(value);
        return type === "JSON" ? JSON.parse(value) : geography(value);
      } catch {
        return malformed(type);
      }
    default:
      return value;
  }
}

function cellValue(cell: unknown): unknown {
  if (!isRecord(cell)) malformed("cell");
  return cell.v;
}

/** Compile the recursive REST schema once, and reuse it across pages. */
export function rowDecoder<T>(
  fields: unknown,
  target: "raw" | "model" | "json" = "raw"
): (row: unknown) => T {
  if (!Array.isArray(fields)) malformed("missing schema.fields");
  const names = new Set<string>();
  const columns = fields.map((field: unknown) => {
    if (
      !isRecord(field) ||
      typeof field.name !== "string" ||
      !field.name ||
      typeof field.type !== "string" ||
      names.has(field.name)
    )
      malformed("schema field");
    names.add(field.name);
    const type = field.type.toUpperCase();
    const read =
      type === "RECORD" || type === "STRUCT"
        ? rowDecoder(field.fields, target === "raw" ? "raw" : "json")
        : (raw: unknown) => {
            // A STRUCT is exposed as JSON in a model. Keep its exact integers
            // and base64 bytes in the JSON domain. Raw SQL retains native values.
            if (
              target === "json" &&
              type === "BYTES" &&
              typeof raw === "string"
            )
              return raw;
            const decoded = decode(type, raw);
            return target === "json" && typeof decoded === "bigint"
              ? String(decoded)
              : decoded;
          };
    const member = (cell: unknown) => {
      const value = cellValue(cell);
      return value == null ? null : read(value);
    };
    return {
      name: field.name,
      read:
        field.mode === "REPEATED"
          ? (cell: unknown) => {
              const items = cellValue(cell);
              if (items == null) return null;
              if (!Array.isArray(items)) malformed("repeated field");
              return items.map(member);
            }
          : member,
    };
  });
  return (row: unknown) => {
    if (
      !(isRecord(row) && Array.isArray(row.f)) ||
      row.f.length !== columns.length
    )
      malformed("row cell count");
    const result: T = Object.create(Object.prototype);
    for (const [index, column] of columns.entries())
      Object.defineProperty(result, column.name, {
        value: column.read(row.f[index]),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    return result;
  };
}
