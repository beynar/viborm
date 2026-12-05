import { PG } from "@schema/scalars/native-types";
import { decimalColumnType } from "@validation/primitives/decimal-codec";
import {
  defaultType,
  requireDecimalDomain,
  type ScalarTypeContext,
} from "../type-mapping-shared";

export const PG_TYPE_DEFAULTS = {
  string: PG.STRING.TEXT.type,
  int: PG.INT.INTEGER.type,
  number: PG.FLOAT.DOUBLE_PRECISION.type,
  boolean: PG.BOOLEAN.BOOLEAN.type,
  datetime: PG.DATETIME.TIMESTAMP(3).type,
  datetimetz: PG.DATETIME.TIMESTAMPTZ(3).type,
  date: PG.DATETIME.DATE.type,
  time: PG.DATETIME.TIME(3).type,
  timetz: PG.DATETIME.TIMETZ(3).type,
  bigint: PG.BIGINT.BIGINT.type,
  json: PG.JSON.JSONB.type,
  blob: PG.BLOB.BYTEA.type,
  vector: "vector",
  point: "geography(Point,4326)",
  enum: PG.STRING.TEXT.type,
} as const;

/** PostgreSQL keeps native lists, exact decimal typmods and vector dimensions. */
export function getPostgresType(context: ScalarTypeContext): string {
  const type = context.type;
  let baseType: string;
  if (type === "decimal")
    baseType = decimalColumnType("pg", requireDecimalDomain(context));
  else if (type === "datetime" && context.withTimezone)
    baseType = PG_TYPE_DEFAULTS.datetimetz;
  else if (type === "time" && context.withTimezone)
    baseType = PG_TYPE_DEFAULTS.timetz;
  else if (type === "vector" && context.dimension !== undefined)
    baseType = `${PG_TYPE_DEFAULTS.vector}(${context.dimension})`;
  else baseType = defaultType(PG_TYPE_DEFAULTS, type);
  return context.array ? `${baseType}[]` : baseType;
}
