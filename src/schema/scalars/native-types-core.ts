// Core native-type declarations and bound-dialect resolution.
// Kept separate from the PG / MYSQL / SQLITE constant catalogs so runtime
// modules that only resolve or admit native types never pull dialect catalogs.

export interface NativeType {
  readonly db: "pg" | "mysql" | "sqlite" | "bigquery";
  readonly type: string;
}

/** The dialects a native type can name. */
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
  readonly bigquery?: DialectNativeType<"bigquery">;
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
  "bigquery",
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

export type NativeTypeArgument<Db extends NativeDialect, Given> =
  | (DialectNativeType<Db> & Partial<Record<NativeDialect, never>>)
  | Given;

export type ExactNativeTypeMap<Given> = {
  [Key in keyof Given]: Key extends NativeDialect
    ? DialectNativeType<Key>
    : never;
} & ([keyof Given & NativeDialect] extends [never] ? never : unknown);
