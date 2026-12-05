import { SQLITE } from "@schema/scalars/native-types";
import { decimalColumnType } from "@validation/primitives/decimal-codec";
import { SQLITE_GEO_POINT_TYPE } from "../../../adapters/databases/sqlite/storage/geo-point";
import { SQLITE_DECIMAL_LIST_TYPE } from "../../decimal";
import {
  defaultType,
  requireDecimalDomain,
  type ScalarTypeContext,
} from "../type-mapping-shared";

export const SQLITE_TYPE_DEFAULTS = {
  string: SQLITE.STRING.TEXT.type,
  int: SQLITE.INT.INTEGER.type,
  number: SQLITE.FLOAT.REAL.type,
  boolean: SQLITE.BOOLEAN.INTEGER.type,
  datetime: SQLITE.DATETIME.TEXT.type,
  date: SQLITE.DATETIME.TEXT.type,
  time: SQLITE.DATETIME.TEXT.type,
  bigint: SQLITE.BIGINT.INTEGER.type,
  json: "JSON",
  blob: SQLITE.BLOB.BLOB.type,
  vector: "JSON",
  point: SQLITE_GEO_POINT_TYPE,
  enum: SQLITE.STRING.TEXT.type,
} as const;

/** SQLite lists use JSON, except the checked decimal TEXT container. */
export function getSQLiteType(context: ScalarTypeContext): string {
  if (context.array)
    return context.type === "decimal" ? SQLITE_DECIMAL_LIST_TYPE : "JSON";
  const type = context.type;
  return type === "decimal"
    ? decimalColumnType("sqlite", requireDecimalDomain(context))
    : defaultType(SQLITE_TYPE_DEFAULTS, type);
}
