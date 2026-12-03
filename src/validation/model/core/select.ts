// Select and include schema factories

import type { AnyModel } from "@schema/model";
import type { StringKeyOf } from "@schema/model/helper";
import type { AnyRelation } from "@schema/relation";
import type { ScalarState } from "@schema/scalars";
import { viewFacts } from "@schema/view/facts";
import { polymorphicAggregateRefusal } from "@validation/relations/aggregate";
import { lazyEntriesFromObject } from "../../primitives/from-object";
import { entriesFromKeys } from "../../primitives/record";
import v, { type V } from "../../primitives/v";
import type { VibSchema } from "../../types";
import { isRecord } from "../../value-guards";
import type { ScalarSchemas } from "../index";
import {
  type ProjectableScalarKeys,
  projectableScalarNames,
  type ViewDocumentKeys,
} from "./projection";

// =============================================================================
// SELECT SCHEMA
// =============================================================================

/**
 * Build select schema - boolean selection for each scalar field, nested select for relations
 */
type ModelStateOf<M extends AnyModel> = M["~"]["state"];
type ModelScalars<M extends AnyModel> = ModelStateOf<M>["scalars"];
type ModelScalarKey<M extends AnyModel> = StringKeyOf<ModelScalars<M>>;
type ScalarStateOf<F> = F extends { "~": { state: infer S } }
  ? S extends ScalarState
    ? S
    : never
  : never;
type AnyVectorScalarKeys<M extends AnyModel> = {
  [K in keyof ModelScalars<M>]: ScalarStateOf<
    ModelScalars<M>[K]
  >["type"] extends "vector"
    ? K extends string
      ? K
      : never
    : never;
}[keyof ModelScalars<M>];
type AnyPointScalarKeys<M extends AnyModel> = {
  [K in keyof ModelScalars<M>]: ScalarStateOf<
    ModelScalars<M>[K]
  >["type"] extends "point"
    ? K extends string
      ? K
      : never
    : never;
}[keyof ModelScalars<M>];
/**
 * Both halves of the select schema are keyed on {@link ProjectableScalarKeys},
 * so a model-level `.omit()`-ed scalar has no `select` entry at all: naming it
 * is an "Unknown key" parse failure rather than a way around the schema's own
 * exclusion. See `projection.ts` for why that layer is hard and the other two
 * are not.
 */
type VectorScalarKeys<M extends AnyModel> = Extract<
  ProjectableScalarKeys<M>,
  AnyVectorScalarKeys<M>
>;
type PointScalarKeys<M extends AnyModel> = Extract<
  ProjectableScalarKeys<M>,
  AnyPointScalarKeys<M>
>;
type PlainScalarKeys<M extends AnyModel> = Exclude<
  ProjectableScalarKeys<M>,
  AnyVectorScalarKeys<M> | AnyPointScalarKeys<M>
>;

const scalarSelectSchema = v.boolean({ optional: true });
const vectorDistanceMetricSchema = v.enum(["l2", "cosine"]);

// =============================================================================
// _count SCHEMA (object form + Prisma's `_count: true` shorthand)
// =============================================================================

/** The desugared shorthand: one `true` entry per counted relation. */
type CountAllSelection = Record<string, true>;

/** Both relation namespaces a `_count` (and an `include`) reaches across. */
type RelationSchemaBundle = {
  relations: Record<string, any>;
  polymorphic: Record<string, any>;
};

/**
 * `_count` accepts either Prisma's shorthand `true` or the explicit
 * `{ select: { <relation>: true | { where } } }` object. The shorthand is
 * desugared here, so everything downstream (query engine, result parser) only
 * ever sees the object form.
 */
export type CountSchema<F extends RelationSchemaBundle> = V.Union<
  readonly [
    V.Coerce<V.Literal<true>, { select: CountAllSelection }>,
    V.Object<
      {
        select: V.Object<
          V.FromObject<
            F["relations"],
            "countFilter",
            { optional: true }
          >["entries"] &
            V.FromObject<
              F["polymorphic"],
              "countFilter",
              { optional: true }
            >["entries"],
          { optional: true }
        >;
      },
      { optional: true }
    >,
  ]
>;

/**
 * Prisma's `_count: true` means "count every LIST relation of this model": the
 * generated `<Model>CountOutputType` contains only to-many (collection) fields
 * — a to-one relation never appears there. viborm's
 * explicit object form is a deliberate superset (name a to-one relation and it
 * will be counted), but the shorthand mirrors Prisma's rule exactly.
 *
 * A model with no to-many relations expands to `{ select: {} }` — exactly what
 * the explicit empty object form does today (no relation-count key in the
 * result). Prisma generates no `_count` at all for such a model, so there is no
 * Prisma behavior to mirror; the pinned contract is that equivalence.
 */
const toManyRelationNames = (
  model: AnyModel,
  slots: ReadonlyMap<string, unknown>
): string[] => {
  const relations: Record<string, AnyRelation> = model["~"].state.relations;
  const names: string[] = [];
  // ONE cardinality read across both target domains. A variant COLLECTION is a
  // list relation by every reading that matters here — it holds many rows and
  // it has a count — and a singular slot of either domain is excluded for the
  // same reason: Prisma's rule is about lists, not about how the far side is
  // addressed.
  // A relation a view names without inheriting it has no slot: none to count.
  for (const name of Object.keys(relations)) {
    if (slots.has(name) && relations[name]!["~"].state.cardinality === "many") {
      names.push(name);
    }
  }
  return names;
};

const getCountSchema = <F extends RelationSchemaBundle>(
  model: AnyModel,
  schemas: F,
  slots: ReadonlyMap<string, unknown>
): CountSchema<F> => {
  const countAllNames = toManyRelationNames(model, slots);
  const relationEntries = v.fromObject<
    F["relations"],
    "countFilter",
    { optional: true }
  >(schemas.relations, "countFilter", { optional: true });
  const polymorphicEntries = v.fromObject<
    F["polymorphic"],
    "countFilter",
    { optional: true }
  >(schemas.polymorphic, "countFilter", { optional: true });

  return v.union([
    // A fresh object per parse — the desugared value is handed to the engine
    // and must never alias a schema-level singleton.
    v.coerce(v.literal(true), (): { select: CountAllSelection } => {
      const select: CountAllSelection = {};
      for (const name of countAllNames) {
        select[name] = true;
      }
      return { select };
    }),
    v.object(
      {
        select: v.object(
          { ...relationEntries.entries, ...polymorphicEntries.entries },
          { optional: true }
        ),
      },
      { optional: true }
    ),
  ]) as CountSchema<F>;
};

// =============================================================================
// _aggregate SCHEMA (aggregates of a relation's rows)
// =============================================================================

/** The polymorphic slots of a bundle, each a named refusal under `_aggregate`. */
type PolymorphicAggregateEntries<F extends RelationSchemaBundle> = V.FromKeys<
  (keyof F["polymorphic"] & string)[],
  VibSchema<never, never>
>["entries"];

/** An `_aggregate` that names no relation asks for nothing. */
const requireAggregatedRelation = (
  entries: Record<string, unknown>
): string | undefined =>
  Object.keys(entries).length > 0
    ? undefined
    : "'_aggregate' names at least one relation.";

/**
 * `_aggregate: { <relation>: { where?, _count?, _sum?, _avg?, _min?, _max? } }`:
 * per to-many relation, the aggregates of the rows it reaches. Each relation's
 * own `aggregate` family admits the entry; a to-one relation and a polymorphic
 * slot are named refusals.
 */
export type RelationAggregatesSchema<F extends RelationSchemaBundle> = V.Object<
  V.FromObject<F["relations"], "aggregate", { optional: true }>["entries"] &
    PolymorphicAggregateEntries<F>,
  { readonly refuse: typeof requireAggregatedRelation }
>;

const getRelationAggregatesSchema = <F extends RelationSchemaBundle>(
  schemas: F
): RelationAggregatesSchema<F> =>
  v.object(
    {
      ...v.fromObject(schemas.relations, "aggregate", { optional: true })
        .entries,
      ...v.fromKeys(
        Object.keys(schemas.polymorphic),
        polymorphicAggregateRefusal()
      ).entries,
    },
    { refuse: requireAggregatedRelation }
  ) as RelationAggregatesSchema<F>;

export const vectorDistanceSelectSchema = v.object(
  {
    _distance: v.object(
      {
        to: v.array(v.number()),
        metric: vectorDistanceMetricSchema,
      },
      { partial: false }
    ),
  },
  { partial: false }
);

export const pointDistanceSelectSchema = v.object(
  {
    _distance: v.object(
      {
        to: v.point(),
      },
      { partial: false }
    ),
  },
  { partial: false }
);

const vectorScalarSelectSchema = v.union([
  scalarSelectSchema,
  vectorDistanceSelectSchema,
]);
type VectorScalarSelectSchema = typeof vectorScalarSelectSchema;
const pointScalarSelectSchema = v.union([
  scalarSelectSchema,
  pointDistanceSelectSchema,
]);
type PointScalarSelectSchema = typeof pointScalarSelectSchema;

const selects = (value: unknown): boolean =>
  value !== undefined && value !== false;

/**
 * A written `select` names what the row carries, so one that names nothing
 * (`{}`, only `false`, or a `_count` that counts no relation, as `_count: true`
 * does on a model with no to-many relation) is a caller mistake, refused at its
 * own path. Leaving `select` out is how a caller asks for the default row.
 */
const requireSelectedField = (
  select: Record<string, unknown>
): string | undefined =>
  Object.entries(select).some(([key, value]) =>
    // A view's `_count` column is selected with a boolean, as a scalar is.
    key === "_count" && isRecord(value)
      ? Object.values(new Object(value.select)).some(selects)
      : selects(value)
  )
    ? undefined
    : "select needs at least one truthy value; leave it out to return the default row.";

/** The refusal every written `select` carries ({@link requireSelectedField}). */
type SelectRefusal = { readonly refuse: typeof requireSelectedField };

export type SelectSchema<
  M extends AnyModel,
  F extends ScalarSchemas<M>,
> = V.Object<
  V.FromKeys<PlainScalarKeys<M>[], typeof scalarSelectSchema>["entries"] &
    V.FromKeys<VectorScalarKeys<M>[], VectorScalarSelectSchema>["entries"] &
    V.FromKeys<PointScalarKeys<M>[], PointScalarSelectSchema>["entries"] &
    V.FromObject<F["relations"], "select">["entries"] &
    V.FromObject<F["polymorphic"], "select">["entries"] & {
      _count: CountSchema<F>;
      _aggregate: RelationAggregatesSchema<F>;
    } & V.FromKeys<ViewDocumentKeys<M>[], typeof scalarSelectSchema>["entries"],
  SelectRefusal
>;

/** The scalar half of a select schema, shared by both factories below. */
const getScalarSelectEntries = <M extends AnyModel>(model: M) => {
  // Scalar fields: boolean selection, plus vector-only computed distance select
  const vectorScalarKeys: VectorScalarKeys<M>[] = [];
  const pointScalarKeys: PointScalarKeys<M>[] = [];
  const plainScalarKeys: PlainScalarKeys<M>[] = [];

  const scalarKeys = projectableScalarNames(model) as ModelScalarKey<M>[];
  for (const fieldName of scalarKeys) {
    const scalar = model["~"].state.scalars[fieldName];
    if (scalar["~"].state.type === "vector") {
      vectorScalarKeys.push(fieldName as VectorScalarKeys<M>);
      continue;
    }
    if (scalar["~"].state.type === "point") {
      pointScalarKeys.push(fieldName as PointScalarKeys<M>);
      continue;
    }
    plainScalarKeys.push(fieldName as PlainScalarKeys<M>);
  }

  const scalarEntries = entriesFromKeys<
    PlainScalarKeys<M>[],
    typeof scalarSelectSchema
  >(plainScalarKeys, scalarSelectSchema);
  const vectorEntries = entriesFromKeys<
    VectorScalarKeys<M>[],
    typeof vectorScalarSelectSchema
  >(vectorScalarKeys, vectorScalarSelectSchema);

  const pointEntries = entriesFromKeys<
    PointScalarKeys<M>[],
    typeof pointScalarSelectSchema
  >(pointScalarKeys, pointScalarSelectSchema);

  return {
    ...scalarEntries,
    ...vectorEntries,
    ...pointEntries,
  };
};

/**
 * The SCALAR-ONLY projection: {@link SelectSchema} without relation keys and
 * without `_count`.
 *
 * This is the projection of a bulk write (`createMany` / `updateMany` /
 * `deleteMany` with a `select`). Those rows come out of the write statement's
 * `RETURNING` clause — an expression list with no table alias to correlate
 * against — so a relation subquery embedded there binds its outer column
 * reference by NAME and is silently captured by the inner table whenever the two
 * share a column name. The observable result was wrong data, not an error: a
 * to-many relation always came back `[]`, and a self-referencing to-one came
 * back `null`, while the identical projection through `findMany` returned the
 * real rows. Refusing the key is the fail-closed answer; read relations in a
 * separate query, which is what the underlying implementation would have to do
 * anyway.
 *
 * Prisma divergence, deliberate: Prisma's `createManyAndReturn` /
 * `updateManyAndReturn` DO accept relations here — its generator emits dedicated
 * `<Model>SelectCreateManyAndReturn` / `<Model>IncludeCreateManyAndReturn` types
 * (prisma 6.8.2, `prisma-client/generator-build`, `Model.argsTypes`).
 */
export type ScalarSelectSchema<M extends AnyModel> = V.Object<
  V.FromKeys<PlainScalarKeys<M>[], typeof scalarSelectSchema>["entries"] &
    V.FromKeys<VectorScalarKeys<M>[], VectorScalarSelectSchema>["entries"] &
    V.FromKeys<PointScalarKeys<M>[], PointScalarSelectSchema>["entries"],
  SelectRefusal
>;

/**
 * A relation node's `$through`: the link row of a declared model's junction,
 * `true` for its projectable scalars or `{ select }` of them. Scalars only, and
 * only plain ones, so a relation or a computed distance is an unknown key: what
 * a link row holds is what its columns hold.
 */
export type ThroughSelectSchema<M extends AnyModel> = V.Union<
  readonly [
    V.Coerce<V.Boolean, { select: Record<string, true> } | false>,
    V.Object<
      {
        select: V.Object<
          V.FromKeys<
            ProjectableScalarKeys<M>[],
            typeof scalarSelectSchema
          >["entries"],
          SelectRefusal
        >;
      },
      { partial: false }
    >,
  ]
>;

export const getThroughSelectSchema = <M extends AnyModel>(
  model: M
): ThroughSelectSchema<M> => {
  const names = projectableScalarNames(model);
  return v.union([
    // Fresh per parse: the engine must never hold a schema-level singleton.
    v.coerce(v.boolean(), (value: boolean) =>
      value
        ? {
            select: Object.fromEntries(
              names.map((field): [string, true] => [field, true])
            ),
          }
        : (false as const)
    ),
    v.object(
      {
        select: v.object(
          v.fromKeys(names as ProjectableScalarKeys<M>[], scalarSelectSchema)
            .entries,
          { refuse: requireSelectedField }
        ),
      },
      { partial: false }
    ),
  ]) as never;
};

/**
 * What a written `select` or `include` is provided under: `$` and the
 * model's name, which no create of the model shares, so a key a chain
 * projects (`parseProviding`) is added to a projection and never to data.
 */
const projection = (model: AnyModel) => `$${model["~"].names.ts}`;

/** A written `select` refuses a key it does not declare, unless the parse adds it. */
const selectOptions = (model: AnyModel) => ({
  refuse: requireSelectedField,
  provides: projection(model),
});

export const getScalarSelectSchema = <M extends AnyModel>(
  model: M
): ScalarSelectSchema<M> =>
  v.object(getScalarSelectEntries(model), selectOptions(model));

const projectionStats = <M extends AnyModel, F extends RelationSchemaBundle>(
  model: M,
  schemas: F,
  slots: ReadonlyMap<string, unknown>
) => ({
  _count: v.lazyRef(() => getCountSchema(model, schemas, slots)),
  _aggregate: v.lazyRef(() => getRelationAggregatesSchema(schemas)),
});

export const getSelectSchema = <M extends AnyModel, F extends ScalarSchemas<M>>(
  model: M,
  fieldSchemas: F,
  slots: ReadonlyMap<string, unknown>
): SelectSchema<M, F> => {
  const scalarEntries = getScalarSelectEntries(model);

  // Relations: use relation's select schema (supports boolean or nested)
  const relationEntries = lazyEntriesFromObject<F["relations"], "select">(
    fieldSchemas.relations,
    "select"
  );
  const polymorphicEntries = lazyEntriesFromObject<F["polymorphic"], "select">(
    fieldSchemas.polymorphic,
    "select"
  );

  return v.object(
    {
      ...scalarEntries,
      ...relationEntries,
      ...polymorphicEntries,
      // Accepts `true` (count every to-many relation) or the explicit
      // { select: { <relation>: true | { where } } } object.
      ...projectionStats(model, fieldSchemas, slots),
      // A view's JSON columns, each whole, by a boolean: frozen documents
      // take no nested arguments. Last, so a column named `_count` is one.
      ...entriesFromKeys<ViewDocumentKeys<M>[], typeof scalarSelectSchema>(
        (viewFacts(model)?.documents ?? []) as ViewDocumentKeys<M>[],
        scalarSelectSchema
      ),
    },
    selectOptions(model)
  );
};

// =============================================================================
// INCLUDE SCHEMA
// =============================================================================

/**
 * Build include schema - nested include for each relation
 */

export type IncludeSchema<
  M extends AnyModel,
  F extends RelationSchemaBundle,
> = V.Object<
  V.FromObject<F["relations"], "include", { optional: true }>["entries"] & {
    _count: CountSchema<F>;
    _aggregate: RelationAggregatesSchema<F>;
  } & V.FromObject<F["polymorphic"], "include", { optional: true }>["entries"] &
    V.FromKeys<
      Extract<ViewDocumentKeys<M>, StoredCounts>[],
      typeof scalarSelectSchema
    >["entries"],
  { readonly provides: string | undefined }
>;

/** The keys a view may store as a column where a read counts at read time. */
type StoredCounts = "_count" | "_aggregate";
const STORED_COUNTS: readonly string[] = ["_count", "_aggregate"];

export const getIncludeSchema = <
  M extends AnyModel,
  F extends RelationSchemaBundle,
>(
  model: M,
  schemas: F,
  slots: ReadonlyMap<string, unknown>
): IncludeSchema<M, F> => {
  // Relations: use relation's include schema (supports boolean or nested with where/orderBy/etc.)
  const relationEntries = lazyEntriesFromObject<F["relations"], "include">(
    schemas.relations,
    "include"
  );
  const polymorphicEntries = lazyEntriesFromObject<F["polymorphic"], "include">(
    schemas.polymorphic,
    "include"
  );

  const options = { provides: projection(model) };
  return v.object(
    {
      ...relationEntries,
      ...polymorphicEntries,
      // Prisma supports `_count` under include as well as select — both the
      // `true` shorthand and the explicit object; mirror the select-schema
      // entry (the query engine already builds _count in include position).
      ...projectionStats(model, schemas, slots),
      // A view's stored `_count` or `_aggregate` is a column, which counts
      // nothing at read time: read whole by a boolean, as `select` reads it.
      ...entriesFromKeys(
        (viewFacts(model)?.documents ?? []).filter((name) =>
          STORED_COUNTS.includes(name)
        ) as Extract<ViewDocumentKeys<M>, StoredCounts>[],
        scalarSelectSchema
      ),
    },
    options
  );
};
