/**
 * Centralized Type Mapping re-export barrel.
 *
 * Each dialect's implementation lives in its own module so importing one
 * dialect never pulls another dialect's type defaults or literal codecs.
 */

export {
  getMySQLType,
  MYSQL_PRINTED_CHARACTERS,
  MYSQL_TYPE_DEFAULTS,
  mysqlEnumType,
  parseMySqlEnumValues,
} from "./mysql/type-mapping";
export { getPostgresType, PG_TYPE_DEFAULTS } from "./postgres/type-mapping";
export { getSQLiteType, SQLITE_TYPE_DEFAULTS } from "./sqlite/type-mapping";
export type { ScalarTypeContext } from "./type-mapping-shared";
