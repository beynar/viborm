import { decimalColumnType } from "@validation/primitives/decimal-codec";
import {
  MYSQL_LITERAL_ESCAPES,
  mysqlStringLiteral,
} from "../../../adapters/databases/mysql/string-literal";
import {
  defaultType,
  requireDecimalDomain,
  type ScalarTypeContext,
} from "../type-mapping-shared";

export const MYSQL_TYPE_DEFAULTS = {
  string: "TEXT",
  int: "INT",
  number: "DOUBLE",
  boolean: "TINYINT(1)",
  datetime: "DATETIME(3)",
  datetimetz: "DATETIME(3)",
  date: "DATE",
  time: "TIME(3)",
  timetz: "TIME(3)",
  bigint: "BIGINT",
  json: "JSON",
  blob: "BLOB",
  vector: "JSON",
  point: "POINT SRID 4326",
  enum: "TEXT",
} as const;

export function mysqlEnumType(values: readonly string[]): string {
  return `ENUM(${values.map((value) => mysqlStringLiteral(value)).join(", ")})`;
}

const ENUM_VALUES_REGEX = /enum\((.+)\)/i;

export const MYSQL_PRINTED_CHARACTERS: ReadonlyMap<string, string> = new Map([
  ["'", "'"],
  ...[...MYSQL_LITERAL_ESCAPES].map(
    ([character, sequence]) =>
      [sequence.slice(1), character] as [string, string]
  ),
]);

export function parseMySqlEnumValues(columnType: string): string[] | null {
  const match = columnType.match(ENUM_VALUES_REGEX);
  if (!match?.[1]) return null;

  const content = match[1];
  const values: string[] = [];
  let i = 0;

  while (i < content.length) {
    while (i < content.length && (content[i] === " " || content[i] === ",")) {
      i++;
    }
    if (i >= content.length) break;
    if (content[i] !== "'") {
      i++;
      continue;
    }
    i++;
    let value = "";
    while (i < content.length) {
      if (content[i] === "\\" && i + 1 < content.length) {
        const printed = MYSQL_PRINTED_CHARACTERS.get(content[i + 1] ?? "");
        if (printed === undefined) return null;
        value += printed;
        i += 2;
      } else if (content[i] === "'" && content[i + 1] === "'") {
        value += "'";
        i += 2;
      } else if (content[i] === "'") {
        i++;
        break;
      } else {
        value += content[i];
        i++;
      }
    }
    values.push(value);
  }

  return values.length > 0 ? values : null;
}

/** MySQL lists use JSON; scalar decimals retain their declared precision/scale. */
export function getMySQLType(context: ScalarTypeContext): string {
  if (context.array) return "JSON";
  const type = context.type;
  if (type === "decimal")
    return decimalColumnType("mysql", requireDecimalDomain(context));
  if (type === "datetime")
    return context.withTimezone
      ? MYSQL_TYPE_DEFAULTS.datetimetz
      : MYSQL_TYPE_DEFAULTS.datetime;
  if (type === "time")
    return context.withTimezone
      ? MYSQL_TYPE_DEFAULTS.timetz
      : MYSQL_TYPE_DEFAULTS.time;
  return defaultType(MYSQL_TYPE_DEFAULTS, type);
}
