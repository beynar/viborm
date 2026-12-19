// Runtime native-type admission for scalar factories.
// Separated from `native-catalog.ts` so scalar builders never pull the
// PG / MYSQL / SQLITE constant catalogs into runtime bundles.

import { isRecord } from "@validation/value-guards";
import { refuseBuilder } from "./common";
import {
  type DialectNativeType,
  isTaggedNativeType,
  NATIVE_DIALECTS,
  type NativeDialect,
  type NativeTypeDeclaration,
  type NativeTypeMap,
} from "./native-types-core";

export function admitNativeType(
  builder: string,
  declaration: NativeTypeDeclaration | undefined
): NativeTypeDeclaration | undefined {
  return declaration === undefined
    ? undefined
    : admitDeclaredNativeType(builder, declaration);
}

/** A declared native type, out of line: most scalars declare none. */
function admitDeclaredNativeType(
  builder: string,
  declaration: NativeTypeDeclaration
): NativeTypeDeclaration {
  if (!isRecord(declaration)) {
    refuseBuilder(builder, "nativeType", "Invalid native type");
  }
  if (isTaggedNativeType(declaration)) {
    const { db, type } = declaration;
    if (!NATIVE_DIALECTS.includes(db) || typeof type !== "string") {
      refuseBuilder(
        builder,
        "nativeType",
        `Tagged native type needs \`db\` (${NATIVE_DIALECTS.join("/")}) and string \`type\``
      );
    }
    const beside = NATIVE_DIALECTS.find((dialect) =>
      Object.hasOwn(declaration, dialect)
    );
    if (beside !== undefined) {
      refuseBuilder(
        builder,
        `nativeType.${beside}`,
        `Tagged native type ('${db}') cannot also have '${beside}' entry`
      );
    }
    return declaration;
  }
  return admitNativeTypeMap(builder, declaration);
}

function admitNativeTypeMap(
  builder: string,
  map: NativeTypeMap
): NativeTypeMap {
  const snapshot: {
    pg?: DialectNativeType<"pg">;
    mysql?: DialectNativeType<"mysql">;
    sqlite?: DialectNativeType<"sqlite">;
    bigquery?: DialectNativeType<"bigquery">;
  } = {};
  const keys = Object.keys(map);
  if (keys.length === 0) {
    refuseBuilder(builder, "nativeType", "Native-type map is empty");
  }
  for (const key of keys) {
    if (key === "pg") snapshot.pg = admitEntry(builder, key, map.pg);
    else if (key === "mysql")
      snapshot.mysql = admitEntry(builder, key, map.mysql);
    else if (key === "sqlite")
      snapshot.sqlite = admitEntry(builder, key, map.sqlite);
    else if (key === "bigquery")
      snapshot.bigquery = admitEntry(builder, key, map.bigquery);
    else
      refuseBuilder(
        builder,
        `nativeType.${key}`,
        `Unknown dialect '${key}' (expected ${NATIVE_DIALECTS.join("/")})`
      );
  }
  return Object.freeze(snapshot);
}

/** One map entry: a native type of exactly its key's dialect. */
function admitEntry<Entry extends NativeDialect>(
  builder: string,
  dialect: Entry,
  entry: unknown
): DialectNativeType<Entry> {
  const rec = isRecord(entry) ? entry : undefined;
  const db = rec?.db;
  const type = rec?.type;
  if (db !== dialect || typeof type !== "string") {
    refuseBuilder(
      builder,
      `nativeType.${dialect}`,
      `'${dialect}' entry must be { db: "${dialect}", type: string }`
    );
  }
  return Object.freeze({ db: dialect, type });
}
