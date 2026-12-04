// The closed per-dialect native-type catalog, and the scalar factories' one
// native-type admission.
//
// A native type's `type` is the ONE declaration string a migration driver emits
// into DDL verbatim — the three drivers write it as a column's type with no
// escaping, because a coded schema takes it from a typed constant. A schema
// document is written by whoever hands you one, so it decides what may occupy
// that position here. Coded maps and tagged declarations share the historical
// trusted schema-author escape hatch for custom type spellings. The round-1 answer was a word grammar; the reviewer proved it cannot
// work: `TEXT REFERENCES victims(id)`, `TEXT UNIQUE` and `TEXT CHECK(0)` are
// letters and spaces with an optional parenthesized group, indistinguishable
// from a multi-word type name, yet each appends a CONSTRAINT to a column in DDL.
// No regex over arbitrary SQL words separates a type from a clause.
//
// So the admissible set is CLOSED and derived, per dialect, from the one owner
// that already enumerates native types: the shipped `PG`/`MYSQL`/`SQLITE`
// constant trees. Derivation, not duplication —
//
//   - a string leaf (`{ db, type: "text" }`) contributes its EXACT value;
//   - a function leaf (a parameterized type) is probe-called at zero, one and
//     two integer arguments to learn its base name and which argument arities it
//     publishes; the catalog then admits that base bare, or with one or two
//     INTEGER arguments, at exactly those arities.
//
// The trees produce no word-argument type THROUGH A FUNCTION — `geometry(Point)`
// is a string leaf, matched exactly — so there is no word-argument rule, which
// is the narrowest rule the trees justify. A coded schema's constants are
// catalog members by construction. The schema-document reader and serializer
// consult this owner for the tagged `native` form; `admitNativeType` validates coded maps structurally. A TAGGED declaration written in code keeps its historical
// open contract (a custom `{ db, type }` still reaches DDL as written) — only a
// document refuses one outside the catalog. Nothing downstream sanitizes native
// types, and nothing can.
//
// This lives beside `native-types.ts` rather than in the document module because
// the scalar factories need it; it imports the constant trees, so the trees'
// module cannot import it back.

import { isRecord } from "@validation/value-guards";
import { mapGet } from "../record";
import { refuseBuilder } from "./common";
import {
  type DialectNativeType,
  isTaggedNativeType,
  MYSQL,
  NATIVE_DIALECTS,
  type NativeDialect,
  type NativeTypeDeclaration,
  type NativeTypeMap,
  PG,
  SQLITE,
} from "./native-types";

type Dialect = NativeDialect;

type DialectCatalog = {
  /** The exact type strings every string leaf produces. */
  readonly exact: Set<string>;
  /** A parameterized base name → the argument arities it publishes (0 = bare). */
  readonly templates: Map<string, Set<number>>;
};

/** Distinct non-zero probe arguments, so a produced form is unambiguous. */
const PROBE_ARGUMENTS: readonly number[][] = [[], [1], [1, 2]];

/** A parameterized-type argument the trees produce: a non-negative integer. */
const INTEGER_ARGUMENT = /^\d+$/;

const TYPE_EXPRESSION = /^[A-Za-z_][A-Za-z0-9_]*(\(\d+(,\d+)*\))?$/;

const CONSTANT_NAMES: Record<Dialect, string> = {
  pg: "PG",
  mysql: "MYSQL",
  sqlite: "SQLITE",
};

let catalogs: Record<Dialect, DialectCatalog> | undefined;

export function isNativeTypeInCatalog(db: Dialect, type: string): boolean {
  catalogs ??= buildCatalogs();
  const catalog = catalogs[db];
  if (catalog.exact.has(type)) return true;
  if (!TYPE_EXPRESSION.test(type)) return false;
  const open = type.indexOf("(");
  if (open === -1) return catalog.templates.get(type)?.has(0) === true;
  const base = type.slice(0, open);
  const arity = type.slice(open + 1, -1).split(",").length;
  return catalog.templates.get(base)?.has(arity) === true;
}

export function nativeTypeRefusal(db: Dialect): string {
  return `Native type must belong to '${db}' (${CONSTANT_NAMES[db]}) catalog`;
}

// =============================================================================
// SCALAR FACTORY ADMISSION
// =============================================================================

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
    else
      refuseBuilder(
        builder,
        `nativeType.${key}`,
        `Unknown dialect '${key}' (expected ${NATIVE_DIALECTS.join("/")})`
      );
  }
  return Object.freeze(snapshot);
}

/** One map entry: a native type of exactly its key's dialect, in its catalog. */
function admitEntry<Entry extends Dialect>(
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

// =============================================================================
// CATALOG CONSTRUCTION
// =============================================================================

function buildCatalogs(): Record<Dialect, DialectCatalog> {
  const build = (tree: unknown): DialectCatalog => {
    const catalog: DialectCatalog = { exact: new Set(), templates: new Map() };
    walk(tree, catalog);
    return catalog;
  };
  return { pg: build(PG), mysql: build(MYSQL), sqlite: build(SQLITE) };
}

function walk(node: any, catalog: DialectCatalog): void {
  if (typeof node === "function") {
    deriveFunction(node, catalog);
    return;
  }
  if (typeof node.type === "string") {
    catalog.exact.add(node.type);
    return;
  }
  for (const value of Object.values(node)) walk(value, catalog);
}

/** A parameterized-type leaf, called generically — hence the erased type. */
function deriveFunction(factory: any, catalog: DialectCatalog): void {
  for (const args of PROBE_ARGUMENTS) {
    const type: string = factory(...args).type;
    const open = type.indexOf("(");
    if (open === -1) {
      mapGet(catalog.templates, type, () => new Set()).add(0);
      continue;
    }
    const parts = type.slice(open + 1, -1).split(",");
    if (parts.every((part) => INTEGER_ARGUMENT.test(part))) {
      mapGet(catalog.templates, type.slice(0, open), () => new Set()).add(
        parts.length
      );
    }
  }
}
