/** The physical spelling shared by system.columns and JSONCompact.meta. */
export type PhysicalType =
  | { type: "nullable"; element: PhysicalType }
  | { type: "array"; element: PhysicalType }
  | { type: "enum"; enum: string[] }
  | { type: "decimal"; precision: number; scale: number }
  | { type: "datetime"; precision: number; zone?: string }
  | { type: "string" | "date" | "boolean" | "int" | "number" | "bigint" }
  | { type: "float32" }
  | { type: "wide" }
  | { type: "nothing" }
  | { type: "unsupported" };

const wrapper = /^(LowCardinality|Nullable|Array)\(([\s\S]+)\)$/;
const decimal = /^Decimal(?:(32|64|128|256)\((\d+)\)|\((\d+),\s*(\d+)\))$/;
const timestamp =
  /^DateTime(?:64\(([0-9])(?:,\s*'([^']+)')?\)|\('([^']+)'\))?$/;
const fixed = /^FixedString\([1-9]\d*\)$/;
const enumeration = /^Enum(?:8|16)\(([\s\S]+)\)$/;
const label = /\s*'((?:[^'\\]|\\.)*)'\s*=\s*-?\d+\s*(,|$)/y;
const escapedCharacter = /\\(.)/g;
const escapes: Record<string, string> = {
  n: "\n",
  t: "\t",
  r: "\r",
  "0": "\0",
  b: "\b",
  f: "\f",
  "'": "'",
  "\\": "\\",
};
const precisions: Record<string, number> = { 32: 9, 64: 18, 128: 38, 256: 76 };

export function physicalType(name: string): PhysicalType {
  const w = wrapper.exec(name);
  if (w) {
    const element = physicalType(w[2]!.trim());
    if (w[1] === "LowCardinality") return element;
    return { type: w[1] === "Array" ? "array" : "nullable", element };
  }
  const d = decimal.exec(name);
  if (d) {
    const precision = d[1] ? precisions[d[1]]! : Number(d[3]);
    const scale = Number(d[2] ?? d[4]);
    if (precision >= 1 && precision <= 76 && scale <= precision)
      return { type: "decimal", precision, scale };
  }
  const t = timestamp.exec(name);
  if (t)
    return {
      type: "datetime",
      precision: Number(t[1] ?? 0),
      zone: t[2] ?? t[3],
    };
  const e = enumeration.exec(name);
  if (e) {
    const values: string[] = [];
    label.lastIndex = 0;
    for (;;) {
      const match = label.exec(e[1]!);
      if (!match) break;
      values.push(
        match[1]!.replace(escapedCharacter, (_, c: string) => escapes[c] ?? c)
      );
      if (!match[2]) return { type: "enum", enum: values };
    }
  }
  switch (name) {
    case "Int8":
    case "Int16":
    case "Int32":
    case "UInt8":
    case "UInt16":
      return { type: "int" };
    case "UInt32":
    case "Int64":
    case "UInt64":
      return { type: "bigint" };
    case "Int128":
    case "Int256":
    case "UInt128":
    case "UInt256":
      return { type: "wide" };
    case "Float32":
      return { type: "float32" };
    case "Float64":
      return { type: "number" };
    case "String":
    case "UUID":
      return { type: "string" };
    case "Bool":
      return { type: "boolean" };
    case "Date":
    case "Date32":
      return { type: "date" };
    case "Nothing":
      return { type: "nothing" };
    default:
      return { type: fixed.test(name) ? "string" : "unsupported" };
  }
}
