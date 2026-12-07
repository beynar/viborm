import { emptyRecord } from "@schema/record";
import type { AnyRelation } from "@schema/relation";
import { refuseRelationInput } from "@schema/relation/terminal";
// Deep import: the references-stage predicate is the `s.model(...)` boundary's
// own instrument and is deliberately not part of the relation package surface.
import { isReferencesStage } from "@schema/relation/to-one";
import type { Scalar } from "@schema/scalars/base";

/**
 * Record of model fields - the canonical type for scalar and relation definitions.
 * A model field is either a scalar or a relation; ONE relation map holds both
 * target domains.
 */
export type AnyModelField = Scalar | AnyRelation;
export type ModelShape = Record<string, AnyModelField>;

/**
 * The shape `s.model(...)` and `.extends(...)` accept: a model shape with no
 * member named `_count`, `_aggregate` or `_distance`, the names a selection's
 * own outputs reserve (relation counts and aggregates, a distance). This is
 * the compile-time spelling of
 * rule F010 for TypeScript callers; F010 (`memberNamesAreNotReserved`) stays
 * the contract for every caller. It constrains keys only and never reads a
 * member's type, so it cannot change what a shape infers. Each key's type is
 * its reason spelled as a string literal, so the diagnostic a caller reads
 * names it: no model member is a string, so nothing a shape can hold
 * satisfies it. `$through` is a selection's own key too, refused at runtime as
 * no identifier (F001); this names the reason a caller would otherwise guess at.
 */
export type DeclaredModelShape = ModelShape & {
  readonly _count?: "`_count` is reserved for relation counts (F010)";
  readonly _aggregate?: "`_aggregate` is reserved for relation aggregates (F010)";
  readonly _distance?: "`_distance` is reserved for distance results (F010)";
  readonly _score?: "`_score` is reserved for hybrid ranking scores (F010)";
  readonly _relevance?: "`_relevance` is reserved for full-text relevance scores (F010)";
  readonly $through?: "`$through` is reserved for a relation's link row (F010)";
};

export type NameFromKeys<
  TFields extends string[],
  TName extends string = "",
> = TFields extends readonly [
  infer F extends string,
  ...infer R extends string[],
]
  ? R extends []
    ? `${TName}_${F}`
    : NameFromKeys<R, TName extends "" ? F : `${TName}_${F}`>
  : never;

export interface CompoundConstraint<
  TFields extends string[],
  TName extends string | undefined = undefined,
> {
  fields: TFields;
  name: TName extends undefined ? NameFromKeys<TFields> : TName;
}

/** Any compound constraint (for loose typing) */
export type AnyCompoundConstraint = CompoundConstraint<string[]>;

export type ToString<T> = T extends
  | string
  | number
  | bigint
  | boolean
  | null
  | undefined
  ? `${T}`
  : never;

export type StringKeyOf<T extends Record<string, any>> = {
  [K in keyof T]: K extends string ? K : never;
}[keyof T];

export type ScalarKeys<T extends ModelShape> = {
  [K in keyof T]: T[K] extends Scalar ? ToString<K> : never;
}[keyof T];

/** Fixed-decimal list keys, which have value semantics but no key semantics. */
export type DecimalListScalarKeys<T extends ModelShape> = {
  [K in keyof T]: T[K] extends Scalar
    ? T[K]["~"]["state"] extends { type: "decimal"; array: true }
      ? ToString<K>
      : never
    : never;
}[keyof T];

/** GeoPoint keys have value semantics but no portable key/order semantics. */
export type PointScalarKeys<T extends ModelShape> = {
  [K in keyof T]: T[K] extends Scalar
    ? T[K]["~"]["state"]["type"] extends "point"
      ? ToString<K>
      : never
    : never;
}[keyof T];

export type NonNullablePointScalarKeys<T extends ModelShape> = {
  [K in keyof T]: T[K] extends Scalar
    ? T[K]["~"]["state"]["type"] extends "point"
      ? T[K]["~"]["state"]["nullable"] extends true
        ? never
        : ToString<K>
      : never
    : never;
}[keyof T];

export type VectorScalarKeys<T extends ModelShape> = {
  [K in keyof T]: T[K] extends Scalar
    ? T[K]["~"]["state"]["type"] extends "vector"
      ? ToString<K>
      : never
    : never;
}[keyof T];

export type NonPointScalarKeys<T extends ModelShape> = Exclude<
  ScalarKeys<T>,
  string extends keyof T ? never : PointScalarKeys<T>
>;

/** Scalar keys except fixed-decimal lists, which cannot be physical keys. */
export type NonDecimalListScalarKeys<T extends ModelShape> = Exclude<
  ScalarKeys<T>,
  string extends keyof T ? never : DecimalListScalarKeys<T>
>;

/** Scalar keys admitted in IDs, unique constraints, and foreign-key identity. */
export type PortableKeyScalarKeys<T extends ModelShape> = Exclude<
  NonDecimalListScalarKeys<T>,
  string extends keyof T ? never : PointScalarKeys<T>
>;

/** Extract relation keys from ModelState */
export type RelationKeys<T extends ModelShape> = {
  [K in keyof T]: T[K] extends AnyRelation ? ToString<K> : never;
}[keyof T];

export type RequiredScalarKeys<T extends ModelShape> = {
  [K in keyof T]: T[K] extends Scalar
    ? T[K]["~"]["state"]["optional"] extends true
      ? never
      : T[K]["~"]["state"]["generated"] extends true
        ? never
        : ToString<K>
    : never;
}[keyof T];

export type UniqueScalarKeys<T extends ModelShape> = {
  [K in keyof T]: T[K] extends Scalar
    ? T[K]["~"]["state"]["isId"] extends true
      ? ToString<K>
      : T[K]["~"]["state"]["isUnique"] extends true
        ? ToString<K>
        : never
    : never;
}[keyof T];

/** Numeric scalar types for aggregations (avg, sum) */
export type NumericScalarType = "int" | "number" | "decimal" | "bigint";

/** Extract keys of numeric scalars from a ModelShape */
export type NumericScalarKeys<T extends ModelShape> = {
  [K in keyof T]: T[K] extends Scalar
    ? T[K]["~"]["state"]["array"] extends true
      ? never
      : T[K]["~"]["state"]["type"] extends NumericScalarType
        ? ToString<K>
        : never
    : never;
}[keyof T];

export type ScalarMap<T extends ModelShape> = {
  [K in ScalarKeys<T>]: T[K] extends Scalar ? T[K] : never;
};

export type RelationMap<T extends ModelShape> = {
  [K in RelationKeys<T>]: T[K] extends AnyRelation ? T[K] : never;
};

export type UniqueScalarMap<T extends ModelShape> = {
  [K in UniqueScalarKeys<T>]: T[K] extends Scalar ? T[K] : never;
};

/**
 * ONE relation boundary, keyed on the internal brand.
 *
 * Trusted relation state originates only in `s.toOne` / `s.toMany`, and both
 * target domains carry `kind: "relation"` — so a model has one relation map and
 * no consumer has to ask which family a member belongs to. Scalars keep
 * `state.type`, so the two brands cannot collide.
 */
const SCALAR_TYPES = new Set<string>([
  "string",
  "int",
  "number",
  "decimal",
  "boolean",
  "datetime",
  "date",
  "time",
  "bigint",
  "json",
  "blob",
  "vector",
  "point",
  "enum",
]);

function internalState(value: unknown): object | undefined {
  if (
    (typeof value !== "object" || value === null) &&
    typeof value !== "function"
  )
    return undefined;
  const internal = Reflect.get(value, "~");
  if (typeof internal !== "object" || internal === null) return undefined;
  const state = Reflect.get(internal, "state");
  return typeof state === "object" && state !== null ? state : undefined;
}

function isScalar(value: unknown, state: object): value is Scalar {
  const type = Reflect.get(state, "type");
  return typeof type === "string" && SCALAR_TYPES.has(type);
}

function isRelation(value: unknown, state: object): value is AnyRelation {
  return Reflect.get(state, "kind") === "relation";
}

/** Classify a model shape into its scalar, relation, and unique-scalar maps in one pass. */
export const classifyShape = <T extends ModelShape>(fields: T) => {
  const scalars = emptyRecord<Scalar>();
  const relations = emptyRecord<AnyRelation>();
  const uniques = emptyRecord<Scalar>();
  for (const [key, value] of Object.entries(fields)) {
    const state = internalState(value);
    if (state !== undefined) {
      if (isScalar(value, state)) {
        scalars[key] = value;
        if (value["~"].state.isUnique || value["~"].state.isId)
          uniques[key] = value;
        continue;
      }
      if (isRelation(value, state)) {
        relations[key] = value;
        continue;
      }
    }
    if (isReferencesStage(value)) {
      refuseRelationInput(
        "s.model",
        key,
        `Relation '${key}' started \`.fields(...)\` without \`.references(...)\``
      );
    }
  }
  return {
    scalars: scalars as ScalarMap<T>,
    relations: relations as RelationMap<T>,
    uniques: uniques as UniqueScalarMap<T>,
  };
};

export const getNameFromKeys = <
  Name extends string | undefined,
  TFields extends any[],
>(
  name: Name,
  fields: TFields
) => {
  return (
    name ??
    (fields.join("_") as Name extends undefined ? NameFromKeys<TFields> : Name)
  );
};
