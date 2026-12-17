// Native Database Type Overrides
// Provides typed constants for database-specific column types.
// Runtime modules that only need `nativeTypeFor` or `NATIVE_DIALECTS` import
// `./native-types-core`, keeping these catalogs out of runtime bundles.

export {
  type DialectNativeType,
  type ExactNativeTypeMap,
  isTaggedNativeType,
  NATIVE_DIALECTS,
  type NativeDialect,
  type NativeType,
  type NativeTypeArgument,
  type NativeTypeDeclaration,
  type NativeTypeMap,
  nativeTypeFor,
} from "./native-types-core";

import type { DialectNativeType, NativeDialect } from "./native-types-core";

const fixed =
  <const Db extends NativeDialect>(db: Db) =>
  <const Type extends string>(type: Type) =>
    ({ db, type }) as const;

const sized =
  <Db extends NativeDialect>(db: Db, name: string) =>
  (n: number): DialectNativeType<Db> => ({ db, type: `${name}(${n})` });

const opt =
  <Db extends NativeDialect>(db: Db, name: string) =>
  (precision?: number): DialectNativeType<Db> => ({
    db,
    type: precision !== undefined ? `${name}(${precision})` : name,
  });

const makePg = () => {
  const p = fixed("pg");
  const sz = (n: string) => sized("pg", n);
  const op = (n: string) => opt("pg", n);
  return {
    STRING: {
      TEXT: p("text"),
      VARCHAR: sz("varchar"),
      CHAR: sz("char"),
      CITEXT: p("citext"),
      UUID: p("uuid"),
      BIT: sz("bit"),
      VARBIT: (n?: number): DialectNativeType<"pg"> => ({
        db: "pg",
        type: n ? `varbit(${n})` : "varbit",
      }),
      XML: p("xml"),
      INET: p("inet"),
      CIDR: p("cidr"),
      MACADDR: p("macaddr"),
      MACADDR8: p("macaddr8"),
      TSVECTOR: p("tsvector"),
      TSQUERY: p("tsquery"),
    },
    INT: { SMALLINT: p("smallint"), INTEGER: p("integer"), OID: p("oid") },
    BIGINT: { BIGINT: p("bigint") },
    FLOAT: { REAL: p("real"), DOUBLE_PRECISION: p("double precision") },
    BOOLEAN: { BOOLEAN: p("boolean") },
    DATETIME: {
      TIMESTAMP: op("timestamp"),
      TIMESTAMPTZ: op("timestamptz"),
      DATE: p("date"),
      TIME: op("time"),
      TIMETZ: op("timetz"),
    },
    JSON: { JSON: p("json"), JSONB: p("jsonb") },
    BLOB: { BYTEA: p("bytea") },
    VECTOR: { VECTOR: p("vector"), HALFVEC: p("halfvec") },
  } as const;
};

export const PG = /*#__PURE__*/ makePg();

const makeMysql = () => {
  const m = fixed("mysql");
  const sz = (n: string) => sized("mysql", n);
  const op = (n: string) => opt("mysql", n);
  return {
    STRING: {
      VARCHAR: sz("VARCHAR"),
      CHAR: sz("CHAR"),
      TEXT: m("TEXT"),
      TINYTEXT: m("TINYTEXT"),
      MEDIUMTEXT: m("MEDIUMTEXT"),
      LONGTEXT: m("LONGTEXT"),
      BIT: sz("BIT"),
    },
    INT: {
      TINYINT: m("TINYINT"),
      TINYINT_UNSIGNED: m("TINYINT UNSIGNED"),
      SMALLINT: m("SMALLINT"),
      SMALLINT_UNSIGNED: m("SMALLINT UNSIGNED"),
      MEDIUMINT: m("MEDIUMINT"),
      MEDIUMINT_UNSIGNED: m("MEDIUMINT UNSIGNED"),
      INT: m("INT"),
      INT_UNSIGNED: m("INT UNSIGNED"),
      YEAR: m("YEAR"),
    },
    BIGINT: { BIGINT: m("BIGINT"), BIGINT_UNSIGNED: m("BIGINT UNSIGNED") },
    FLOAT: { FLOAT: m("FLOAT"), DOUBLE: m("DOUBLE") },
    BOOLEAN: { TINYINT: m("TINYINT(1)") },
    DATETIME: {
      DATETIME: op("DATETIME"),
      TIMESTAMP: op("TIMESTAMP"),
      DATE: m("DATE"),
      TIME: op("TIME"),
    },
    JSON: { JSON: m("JSON") },
    BLOB: {
      BLOB: m("BLOB"),
      TINYBLOB: m("TINYBLOB"),
      MEDIUMBLOB: m("MEDIUMBLOB"),
      LONGBLOB: m("LONGBLOB"),
      BINARY: sz("BINARY"),
      VARBINARY: sz("VARBINARY"),
    },
  } as const;
};

export const MYSQL = /*#__PURE__*/ makeMysql();

const makeSqlite = () => {
  const sq = fixed("sqlite");
  return {
    STRING: { TEXT: sq("TEXT") },
    INT: { INTEGER: sq("INTEGER") },
    BIGINT: { INTEGER: sq("INTEGER") },
    FLOAT: { REAL: sq("REAL") },
    BOOLEAN: { INTEGER: sq("INTEGER") },
    DATETIME: { TEXT: sq("TEXT"), REAL: sq("REAL"), INTEGER: sq("INTEGER") },
    JSON: { TEXT: sq("TEXT") },
    BLOB: { BLOB: sq("BLOB") },
  } as const;
};

export const SQLITE = /*#__PURE__*/ makeSqlite();
