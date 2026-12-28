import type { AnyModel } from "@schema/model";
import type { RelationState } from "@schema/relation";
import type {
  ForeignKeyOf,
  JunctionFactsOf,
  JunctionModelOf,
  RelationsOf,
  TargetGetter,
  TargetModelOf,
} from "@schema/relation/static-membership";
import type { ResolvedSlot } from "@schema/validation/relation-resolution";
import type { ModelSchemas } from "@validation/model";
import { refuseDefaultOnlySkipDuplicates } from "@validation/model/args/mutation";
import { array } from "../primitives/array";
import { boolean } from "../primitives/boolean";
import { entriesFromObject } from "../primitives/from-object";
import {
  createSchema,
  fail,
  issuesUnder,
  validateSchema,
} from "../primitives/helpers";
import { object } from "../primitives/object";
import { refused } from "../primitives/refused";
import { ok } from "../primitives/result";
import { singleOrArray } from "../primitives/single-or-array";
import type { V } from "../primitives/v";
import type { VibSchema } from "../types";
import { isRecord } from "../value-guards";

export const TO_MANY_QUANTIFIERS = ["some", "every", "none"] as const;

export const quantifierEntries = <T>(where: T) => ({
  some: where,
  every: where,
  none: where,
});

export const requireQuantifier = (
  subject: string,
  quantifiers: readonly string[]
): ((value: Record<string, unknown>) => string | undefined) => {
  const refusal = `${subject} requires one of: ${quantifiers.join(", ")}.`;
  return (value) =>
    quantifiers.some((q) => value[q] !== undefined) ? undefined : refusal;
};

export const linkedMany =
  (linked: <S>(schema: S) => S) => (get: () => VibSchema<any, any>) => () =>
    singleOrArray(linked(get()));

export const upsertObject = (
  where: () => VibSchema<any, any>,
  create: () => VibSchema<any, any>,
  update: () => VibSchema<any, any>
) => object({ where, create, update }, { partial: false });

export const connectOrCreateSchema = (
  where: () => VibSchema<any, any>,
  create: () => VibSchema<any, any>
) => object({ where, create }, { partial: false });

export const toOneSupplyEntries = (
  create: () => VibSchema<any, any>,
  connect: () => VibSchema<any, any>
) => ({
  create,
  connect,
  connectOrCreate: connectOrCreateSchema(connect, create),
});

export const coreProjectionEntries = (
  core: () => {
    readonly select: VibSchema<any, any>;
    readonly include: VibSchema<any, any>;
    readonly omit: VibSchema<any, any>;
  }
) => ({
  select: () => core().select,
  include: () => core().include,
  omit: () => core().omit,
});

export const nestedCreateManySchema = (create: () => VibSchema<any, any>) =>
  object(
    {
      data: () => array(create()),
      skipDuplicates: boolean({ optional: true }),
    },
    { atLeast: ["data"], refuse: refuseDefaultOnlySkipDuplicates }
  );

/**
 * The one model a MODEL-target relation names. A variant target names several,
 * and its schema families reach them through their own entry map instead.
 */
export type TargetModel<S extends RelationState> =
  TargetGetter<S> extends () => infer T
    ? T extends AnyModel
      ? T
      : never
    : never;

export type GetTargetSchemas<S extends RelationState> = ModelSchemas<
  TargetModel<S>
>;

type CreateSchemaGetter<S extends RelationState> = (
  state: S
) => () => GetTargetSchemas<S>;

export type SchemaGetter<S extends RelationState> = ReturnType<
  CreateSchemaGetter<S>
>;

/**
 * The schemas of the declared model holding a slot's junction, where one does:
 * `$through` reads, filters and writes that model's scalars through them.
 */
export type JunctionSchemas = (() => ModelSchemas<AnyModel>) | undefined;

/**
 * The scalars of a link row a `$through` filter may test: each field's own
 * filter, and nothing else, so a relation inside it is an unknown key.
 */
export type LinkFilterSchema<M extends AnyModel> = V.Object<
  V.FromObject<ModelSchemas<M>["scalars"], "filter">["entries"]
>;

/** A target's `where` with `$through` beside it, the input it adds and no more. */
export type WhereWithLinkFilter<
  Where extends VibSchema<any, any>,
  M extends AnyModel,
> = VibSchema<
  Where[" vibInferred"]["0"] & {
    $through?: LinkFilterSchema<M>[" vibInferred"]["0"];
  },
  Where[" vibInferred"]["1"]
>;

export const nestedWriteRefusal = (model: AnyModel | undefined) =>
  model?.["~"].state.readOnly
    ? refused("Nested write to read-only model")
    : undefined;

/**
 * The schemas of a relation a database view names but has not inherited
 * (`uninheritedRelationMessage`): every use of it, a filter, a selection, an
 * order or a count, is refused with the same reason.
 */
export const refusedRelationSchemas = (message: string) => {
  const r = refused(message);
  return {
    filter: r,
    create: r,
    createMany: r,
    update: r,
    select: r,
    include: r,
    orderBy: r,
    countFilter: r,
    aggregate: r,
  };
};

export const junctionModelOf = (
  resolved: ResolvedSlot
): AnyModel | undefined =>
  resolved.edge.kind === "junction"
    ? resolved.edge.topology.declared?.model
    : undefined;

export const whereWithLinkFilter = (
  own: () => VibSchema<any, any>,
  junctionSchemas: JunctionSchemas,
  link: () => VibSchema<any, any> = () =>
    object(entriesFromObject(junctionSchemas!().scalars as never, "filter"))
): (() => VibSchema<any, any>) => {
  if (!junctionSchemas) return own;
  let linked: VibSchema<any, any> | undefined;
  return () => {
    linked ??= (own() as V.Object<any, any>).extend({ $through: link() });
    return linked;
  };
};

/**
 * A nested write's target with its link values beside it: whatever the target's
 * own schema is, split on `$through` so that schema reads exactly what it reads
 * on any other slot. The identity on a slot with no declared junction.
 *
 * What a `$through` may write: each stated column through its own create schema
 * (`.schema()`, type conversion, a nullable's null), the columns it does not
 * state left out, so an existing link keeps them and a new one takes its
 * defaults. A member column belongs to the two sides and a relation is no
 * column, so both are refused by name.
 */
export const withLinkWrite = (
  resolved: ResolvedSlot,
  junctionSchemas: JunctionSchemas
) => {
  const { edge } = resolved;
  if (!(junctionSchemas && edge.kind === "junction"))
    return <Schema>(schema: Schema) => schema;
  const { source, target, declared } = edge.topology;
  const members = new Set(
    [...source.members, ...target.members].map((member) => member.junctionField)
  );
  const modelScalars = declared!.model["~"].state.scalars;
  const link = createSchema("object", (value) => {
    if (!isRecord(value)) return fail("$through must be an object");
    const scalars = junctionSchemas().scalars as Record<
      string,
      { readonly create: VibSchema }
    >;
    const admitted: Record<string, unknown> = {};
    for (const [field, given] of Object.entries(value)) {
      if (given === undefined) continue;
      if (!Object.hasOwn(scalars, field))
        return fail(`$through.${field} is not a junction column`);
      if (members.has(modelScalars[field]!["~"].state.columnName ?? field))
        return fail(`$through.${field} is a read-only junction key`);
      const result = validateSchema(scalars[field]!.create, given);
      if (result.issues)
        return {
          issues: issuesUnder("$through", issuesUnder(field, result.issues)),
        };
      admitted[field] = result.value;
    }
    return ok(admitted);
  });
  return <Schema>(schema: Schema) =>
    createSchema("object", (value) => {
      if (!(isRecord(value) && Object.hasOwn(value, "$through")))
        return validateSchema(schema as VibSchema, value);
      const { $through, ...rest } = value;
      const own = validateSchema(schema as VibSchema, rest);
      // A key spelled `undefined` reads as absent, as on every other object.
      if (own.issues || $through === undefined) return own;
      const written = validateSchema(link, $through);
      if (written.issues) return written;
      return ok({ ...(own.value as object), $through: written.value });
    }) as unknown as Schema;
};

/**
 * The columns a `$through` may name: the junction model's scalars but the two
 * sides' own. The sides are the to-ones `.source()` / `.target()` named, else
 * the to-ones aimed at either endpoint, read here and not from the resolved
 * edge, which types cannot reach.
 */
type LinkMemberFields<Facts, M, Source, Target> = {
  [K in keyof RelationsOf<M>]: ForeignKeyOf<RelationsOf<M>[K]> extends {
    readonly fields: infer Fields extends readonly string[];
  }
    ? Facts extends { readonly source: string; readonly target: string }
      ? K extends Facts["source"] | Facts["target"]
        ? Fields[number]
        : never
      : TargetModelOf<RelationsOf<M>[K]> extends Source | Target
        ? Fields[number]
        : never
    : never;
}[keyof RelationsOf<M>];

type LinkScalars<M extends AnyModel> = ModelSchemas<M>["scalars"];
type LinkEntries<M extends AnyModel> = V.FromObject<
  LinkScalars<M>,
  "create"
>["entries"];

/** A scalar with neither a default nor a null to stand on, as `create` reads it. */
type RequiredLinkKeys<M extends AnyModel> = {
  [K in keyof M["~"]["state"]["scalars"]]: M["~"]["state"]["scalars"][K]["~"]["state"]["optional"] extends true
    ? never
    : K;
}[keyof M["~"]["state"]["scalars"]];

/** What `$through` may state, the keys a create requires required here too. */
type LinkWriteInput<M extends AnyModel, Members> = {
  [K in Exclude<keyof LinkEntries<M>, Members | RequiredLinkKeys<M>>]?: V.Input<
    LinkEntries<M>[K]
  >;
} & {
  [K in Exclude<
    Extract<keyof LinkEntries<M>, RequiredLinkKeys<M>>,
    Members
  >]: V.Input<LinkEntries<M>[K]>;
};

/** The columns one slot's `$through` may name, for the literal walk to read. */
export type LinkWriteKeys<Source, Key, R> =
  JunctionModelOf<Source, Key, R> extends infer M extends AnyModel
    ? Exclude<
        keyof M["~"]["state"]["scalars"],
        LinkMemberFields<
          JunctionFactsOf<Source, Key, R>,
          M,
          Source,
          TargetModelOf<R>
        >
      >
    : never;

/**
 * A nested write's target input on a slot a declared model holds: `$through` is
 * optional where every other column of the link can fill itself, and required
 * where one cannot. Every other slot reads its target's own schema unchanged.
 */
export type WithLinkWrite<
  Schema extends VibSchema<any, any>,
  Source,
  Key,
  S,
> = [
  JunctionModelOf<Source, Key, { readonly "~": { readonly state: S } }>,
] extends [never]
  ? Schema
  : JunctionModelOf<
        Source,
        Key,
        { readonly "~": { readonly state: S } }
      > extends infer M extends AnyModel
    ? LinkWriteInput<
        M,
        LinkMemberFields<
          JunctionFactsOf<Source, Key, { readonly "~": { readonly state: S } }>,
          M,
          Source,
          TargetModelOf<{ readonly "~": { readonly state: S } }>
        >
      > extends infer Written
      ? VibSchema<
          Schema[" vibInferred"]["0"] &
            (Record<never, never> extends Written
              ? { $through?: Written }
              : { $through: Written }),
          Schema[" vibInferred"]["1"]
        >
      : Schema
    : Schema;
