// Native Database Type Overrides
// Provides typed constants for database-specific column types

// =============================================================================
// NATIVE TYPE INTERFACE
// =============================================================================

export interface NativeType {
  readonly db: "pg" | "mysql" | "sqlite";
  readonly type: string;
}

/** The three dialects a native type can name. */
export type NativeDialect = NativeType["db"];

/**
 * A native type of ONE dialect — what every `PG` / `MYSQL` / `SQLITE` constant
 * is, parameterized ones included, so `PG.STRING.VARCHAR(80)` can fill a `pg`
 * entry of a {@link NativeTypeMap} and cannot fill a `mysql` one.
 */
export interface DialectNativeType<Dialect extends NativeDialect>
  extends NativeType {
  readonly db: Dialect;
}

/**
 * One scalar's native type on each dialect it names:
 * `s.string({ pg: PG.STRING.CITEXT, mysql: MYSQL.STRING.LONGTEXT })`.
 *
 * A dialect the map leaves out keeps that scalar's automatic column, exactly
 * as a tagged {@link NativeType} leaves every OTHER dialect's column alone.
 */
export interface NativeTypeMap {
  readonly pg?: DialectNativeType<"pg">;
  readonly mysql?: DialectNativeType<"mysql">;
  readonly sqlite?: DialectNativeType<"sqlite">;
}

/**
 * What a scalar factory's native-type argument declares: the tagged shorthand
 * (one dialect) or a {@link NativeTypeMap} (several). Scalars store the
 * declaration in the form it was written, so a schema document restates it
 * faithfully; every PHYSICAL reader asks {@link nativeTypeFor} instead of
 * inspecting the form.
 */
export type NativeTypeDeclaration = NativeType | NativeTypeMap;

/** Every dialect, in the order a per-dialect question visits them. */
export const NATIVE_DIALECTS: readonly NativeDialect[] = [
  "pg",
  "mysql",
  "sqlite",
];

/** Whether a declaration is the tagged shorthand rather than a map. */
export const isTaggedNativeType = (
  declaration: NativeTypeDeclaration
): declaration is NativeType => "db" in declaration;

/**
 * The native type a declaration selects on one dialect, or `undefined` for the
 * dialect's automatic column.
 *
 * The ONE bound-dialect resolver. A migration driver, an adapter and the
 * identifier storage owner each know which dialect they speak and ask this;
 * none of them reads the declaration's form. A tagged shorthand for another
 * dialect is that dialect's automatic column, as it always was.
 */
export function nativeTypeFor(
  declaration: NativeTypeDeclaration | undefined,
  dialect: NativeDialect
): NativeType | undefined {
  if (declaration === undefined) return undefined;
  if (isTaggedNativeType(declaration)) {
    return declaration.db === dialect ? declaration : undefined;
  }
  return declaration[dialect];
}

/**
 * A scalar factory's native-type argument: the tagged shorthand of dialect
 * `Db`, or the map `Given`, which the factory bounds by
 * {@link ExactNativeTypeMap}.
 *
 * The tagged shorthand keeps its historical shape: a `NativeType`, a union of
 * them, a generic `T extends NativeType`, a custom `type`, or one with unrelated
 * extra keys held in a variable all still compile, a fresh literal with an extra
 * key is still an excess-property error, and a value missing `db` or `type` is
 * still refused — except that a dialect key BESIDE its `db` is refused, since
 * that object would be two declarations at once.
 *
 * `Db` is inferred from a tagged value's `db` only so that TypeScript counts the
 * value as matched by this first member and keeps it out of `Given`: an
 * argument reaches `Given` only when it is not tagged, and `Given` is naked so
 * a union-typed argument (`NativeType | NativeTypeMap`) reaches it whole.
 */
export type NativeTypeArgument<Db extends NativeDialect, Given> =
  | (DialectNativeType<Db> & Partial<Record<NativeDialect, never>>)
  | Given;

/**
 * The bound of a factory's `Given`: every key a dialect, each entry a native
 * type of its own key's dialect, and at least one dialect key. `{ type: "text" }`,
 * `{ postgres: … }`, `{}` and a `Date` are refused; an unknown key is refused
 * beside a real one, fresh and held in a variable. An argument that fails the
 * bound is refused against the bound itself, which is TypeScript's fallback.
 *
 * The exactness is a homomorphic mapped type, so it judges each member of a
 * union-typed map on its own. Measured traps (TS 7.0.2) that shaped it: a
 * generic CONSTRAINED to the weak `NativeTypeMap` falls back to that weak type
 * and admitted `{ foo: 1 }` and a `Date`; a parameter spelled `Given & NoInfer<…>`
 * makes TypeScript infer one member of a union argument; and a bound that is a
 * conditional type distributing over `Given` is a circular constraint (TS2313).
 * The at-least-one test is therefore not distributive: a union of maps with no
 * dialect key in COMMON is refused — annotate such a variable `NativeTypeMap`.
 */
export type ExactNativeTypeMap<Given> = {
  [Key in keyof Given]: Key extends NativeDialect
    ? DialectNativeType<Key>
    : never;
} & ([keyof Given & NativeDialect] extends [never] ? never : unknown);

// =============================================================================
// CONSTANT BUILDERS
// =============================================================================

/** A fixed native type: its `db` and `type` keep their literal types. */
const fixed =
  <const Db extends NativeDialect>(db: Db) =>
  <const Type extends string>(type: Type) =>
    ({ db, type }) as const;

/** A type that takes one required size: `varchar(80)`. */
const sized =
  <Db extends NativeDialect>(db: Db, name: string) =>
  (n: number): DialectNativeType<Db> => ({ db, type: `${name}(${n})` });

/** A type whose precision is optional: `timestamp` or `timestamp(3)`. */
const opt =
  <Db extends NativeDialect>(db: Db, name: string) =>
  (precision?: number): DialectNativeType<Db> => ({
    db,
    type: precision !== undefined ? `${name}(${precision})` : name,
  });

// =============================================================================
// POSTGRESQL NATIVE TYPES
// =============================================================================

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

// =============================================================================
// MYSQL NATIVE TYPES
// =============================================================================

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

// =============================================================================
// SQLITE NATIVE TYPES
// =============================================================================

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
