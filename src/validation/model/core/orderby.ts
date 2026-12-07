import type { AnyModel } from "@schema/model";
import type { DecimalListScalarKeys, StringKeyOf } from "@schema/model/helper";
import type { ScalarState } from "@schema/scalars";
import { idDomainOfState } from "@schema/scalars/string/id-domain";
import { array } from "../../primitives/array";
import { boolean } from "../../primitives/boolean";
import { enum_ } from "../../primitives/enum";
import { lazyEntriesFromObject } from "../../primitives/from-object";
import { patchValidate } from "../../primitives/helpers";
import { isCompactIdFormat } from "../../primitives/id-codec";
import { number } from "../../primitives/number";
import { object } from "../../primitives/object";
import { noOperandExpression } from "../../primitives/operand";
import { point } from "../../primitives/point";
import { refused } from "../../primitives/refused";
import { string } from "../../primitives/string";
import { union } from "../../primitives/union";
import type { V } from "../../primitives/v";
import type { VibSchema } from "../../types";
import type { ScalarSchemas } from "../index";

const orderEnum = enum_(["asc", "desc"]);
const vectorDistanceMetricSchema = enum_(["l2", "cosine", "ip"]);
const fulltextModeSchema = enum_(["plain", "websearch", "phrase"]);
const relevanceStringSchema = string();
const forbiddenOrderByKeySchema = (key: string): VibSchema<never, never> =>
  refused(`OrderBy key '${key}' is not valid here.`);

const refuseInvalidRelevance = (
  entry: Record<string, unknown>
): string | undefined => {
  const fields = entry.fields;
  if (!Array.isArray(fields) || fields.length === 0) {
    return "'_relevance.fields' requires at least one field.";
  }
  const search = entry.search;
  if (typeof search !== "string" || search.trim().length === 0) {
    return "'_relevance.search' must be a non-empty string.";
  }
  return undefined;
};

const refuseInvalidRankArm = (
  entry: Record<string, unknown>
): string | undefined => {
  const keys = Object.keys(entry).filter((k) => entry[k] !== undefined);
  if (keys.length !== 1) {
    return "Each '_rank.by' arm must specify exactly one ordering criterion.";
  }
  if (keys[0] === "_rank") {
    return "'_rank' cannot be nested inside '_rank.by'.";
  }
  return undefined;
};

/** Wraps an `orderBy` term-or-list schema to refuse `_rank` outside top-level findMany/findFirst. */
export function refuseRankOrderBy<S extends VibSchema<any, any>>(schema: S): S {
  return patchValidate(schema, (inner) => (value: unknown) => {
    const res = inner(value);
    if ("issues" in res && res.issues) return res;
    const entries = Array.isArray(value) ? value : [value];
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      if (
        entry !== null &&
        typeof entry === "object" &&
        "_rank" in entry &&
        (entry as Record<string, unknown>)._rank !== undefined
      ) {
        return {
          issues: [
            {
              message:
                "'orderBy._rank' is only supported on top-level findMany and findFirst queries.",
              path: Array.isArray(value) ? [i, "_rank"] : ["_rank"],
            },
          ],
        };
      }
    }
    return res;
  });
}

const refuseInvalidRank = (
  entry: Record<string, unknown>
): string | undefined => {
  const by = entry.by;
  if (!Array.isArray(by) || by.length === 0) {
    return "'_rank.by' requires at least one ranking arm.";
  }
  if (entry.k !== undefined) {
    if (typeof entry.k !== "number" || !Number.isFinite(entry.k) || entry.k <= 0) {
      return "'_rank.k' must be a positive finite number.";
    }
  }
  if (entry.candidates !== undefined) {
    if (
      typeof entry.candidates !== "number" ||
      !Number.isSafeInteger(entry.candidates) ||
      entry.candidates < 1
    ) {
      return "'_rank.candidates' must be a positive integer.";
    }
  }
  if (entry.weights !== undefined) {
    if (!Array.isArray(entry.weights) || entry.weights.length !== by.length) {
      return "'_rank.weights' length must match '_rank.by' length.";
    }
    for (const w of entry.weights) {
      if (typeof w !== "number" || !Number.isFinite(w) || w <= 0) {
        return "'_rank.weights' entries must be positive finite numbers.";
      }
    }
  }
  return undefined;
};

export const sortOrderSchema = union([
  orderEnum,
  object(
    {
      sort: orderEnum,
      nulls: enum_(["first", "last"]),
      _distance: forbiddenOrderByKeySchema("_distance"),
    },
    { atLeast: ["sort"] }
  ),
]);
export type SortOrderSchema = typeof sortOrderSchema;

export const vectorDistanceOrderSchema = object(
  {
    _distance: object(
      {
        to: array(number()),
        metric: vectorDistanceMetricSchema,
        sort: orderEnum,
        approximate: boolean(),
      },
      { atLeast: ["to", "metric"] }
    ),
    sort: forbiddenOrderByKeySchema("sort"),
    nulls: forbiddenOrderByKeySchema("nulls"),
  },
  { atLeast: ["_distance"] }
);

export const pointDistanceOrderSchema = object(
  {
    _distance: object(
      {
        to: point(),
        sort: orderEnum,
      },
      { partial: false }
    ),
    sort: forbiddenOrderByKeySchema("sort"),
    nulls: forbiddenOrderByKeySchema("nulls"),
  },
  { atLeast: ["_distance"] }
);
export type PointDistanceOrderSchema = typeof pointDistanceOrderSchema;

export const vectorSortOrderSchema = union([
  sortOrderSchema,
  vectorDistanceOrderSchema,
]);
export type VectorSortOrderSchema = typeof vectorSortOrderSchema;

/**
 * Build orderBy schema - sort direction for each scalar field and nested relation ordering
 */
type ModelStateOf<M extends AnyModel> = M["~"]["state"];
type ModelScalars<M extends AnyModel> = ModelStateOf<M>["scalars"];
type ModelScalarKey<M extends AnyModel> = StringKeyOf<ModelScalars<M>>;
type ScalarStateOf<F> = F extends { "~": { state: infer S } }
  ? S extends ScalarState
    ? S
    : never
  : never;
type ModelDecimalListScalarKeys<M extends AnyModel> = Extract<
  DecimalListScalarKeys<ModelScalars<M>>,
  ModelScalarKey<M>
>;
export type OrderableScalarKeys<M extends AnyModel> = Exclude<
  ModelScalarKey<M>,
  ModelDecimalListScalarKeys<M> | PointScalarKeys<M>
>;
type VectorScalarKeys<M extends AnyModel> = {
  [K in keyof ModelScalars<M>]: ScalarStateOf<
    ModelScalars<M>[K]
  >["type"] extends "vector"
    ? K extends string
      ? K
      : never
    : never;
}[keyof ModelScalars<M>];
type PointScalarKeys<M extends AnyModel> = {
  [K in keyof ModelScalars<M>]: ScalarStateOf<
    ModelScalars<M>[K]
  >["type"] extends "point"
    ? K extends string
      ? K
      : never
    : never;
}[keyof ModelScalars<M>];
type NonVectorScalarKeys<M extends AnyModel> = Exclude<
  OrderableScalarKeys<M>,
  VectorScalarKeys<M>
>;

/** A decimal list has equality semantics, but no portable numeric ordering. */
export const isOrderableScalarState = (state: ScalarState): boolean =>
  state.type !== "point" && (state.type !== "decimal" || state.array !== true);

export const decimalListOrderByRefusalSchema = refused(
  "Decimal list cannot be ordered."
);
export type DecimalListOrderByRefusalSchema =
  typeof decimalListOrderByRefusalSchema;

export function isDecimalListScalarKey<M extends AnyModel>(
  model: M,
  fieldName: ModelScalarKey<M>
): fieldName is ModelDecimalListScalarKeys<M> {
  const state = model["~"].state.scalars[fieldName]["~"].state;
  return state.type === "decimal" && state.array === true;
}

/**
 * A polymorphic slot is orderable exactly as far as its cardinality allows: a
 * COLLECTION offers `{ _count }` like any list relation, a to-one slot offers a
 * named refusal (there is no single column to sort by when the target model is
 * chosen per row). Both entries exist, because the family key set is identical
 * across cardinalities — see `relations/polymorphic/index.ts` for why.
 */
export interface RelevanceOrderInput<Field extends string = string> {
  readonly fields: readonly Field[];
  readonly search: string;
  readonly mode?: "plain" | "websearch" | "phrase" | undefined;
  readonly language?: string | undefined;
  readonly sort?: "asc" | "desc" | undefined;
  readonly index?: string | undefined;
}

type SearchableStringScalarKeys<M extends AnyModel> = {
  [K in keyof ModelScalars<M>]: ModelScalars<M>[K] extends {
    "~": { state: { type: "string" } };
  }
    ? ModelScalars<M>[K] extends { "~": { state: { array: true } } }
      ? never
      : K & string
    : never;
}[keyof ModelScalars<M>];

export type RelevanceOrderSchema<M extends AnyModel> = VibSchema<
  RelevanceOrderInput<SearchableStringScalarKeys<M>>,
  RelevanceOrderInput<SearchableStringScalarKeys<M>>
>;

export interface RankOrderInput<Arm = Record<string, unknown>> {
  readonly k?: number | undefined;
  readonly candidates?: number | undefined;
  readonly by: readonly Arm[];
  readonly weights?: readonly number[] | undefined;
}

type RankArmSort =
  | "asc"
  | "desc"
  | {
      readonly sort: "asc" | "desc";
      readonly nulls?: "first" | "last" | undefined;
    };

type RankArmVector =
  | "asc"
  | "desc"
  | {
      readonly _distance: {
        readonly to: readonly number[];
        readonly metric: "l2" | "cosine" | "ip";
        readonly sort?: "asc" | "desc" | undefined;
        readonly approximate?: boolean | undefined;
      };
    };

type RankArmPoint = {
  readonly _distance: {
    readonly to: {
      readonly longitude: number;
      readonly latitude: number;
    };
    readonly sort?: "asc" | "desc" | undefined;
  };
};

type RankArmEntry<F> = F extends { "~": { state: { type: infer T } } }
  ? T extends "vector"
    ? RankArmVector
    : T extends "point"
      ? RankArmPoint
      : RankArmSort
  : RankArmSort;

type RankArmInput<M extends AnyModel> = {
  readonly [K in keyof ModelScalars<M>]?: RankArmEntry<ModelScalars<M>[K]>;
} & {
  readonly _relevance?: RelevanceOrderInput<SearchableStringScalarKeys<M>>;
};

export type RankOrderSchema<M extends AnyModel> = VibSchema<
  RankOrderInput<RankArmInput<M>>,
  RankOrderInput<RankArmInput<M>>
>;

export type OrderBySchema<
  M extends AnyModel,
  F extends ScalarSchemas<M>,
> = V.Object<
  V.FromKeys<NonVectorScalarKeys<M>[], SortOrderSchema>["entries"] &
    V.FromKeys<VectorScalarKeys<M>[], VectorSortOrderSchema>["entries"] &
    V.FromKeys<PointScalarKeys<M>[], PointDistanceOrderSchema>["entries"] &
    V.FromKeys<
      ModelDecimalListScalarKeys<M>[],
      DecimalListOrderByRefusalSchema
    >["entries"] & {
      _relevance: RelevanceOrderSchema<M>;
      _rank: RankOrderSchema<M>;
    } & V.FromObject<F["relations"], "orderBy">["entries"] &
    V.FromObject<F["polymorphic"], "orderBy">["entries"]
>;
export const getOrderBySchema = <
  M extends AnyModel,
  F extends ScalarSchemas<M>,
>(
  model: M,
  fieldSchemas: F
): OrderBySchema<M, F> => {
  const entries: Record<string, VibSchema<any, any>> = {};
  const scalars = model["~"].state.scalars;
  const modelOmit = model["~"].state.omit;
  const searchableFields: string[] = [];
  for (const fieldName of Object.keys(scalars) as ModelScalarKey<M>[]) {
    const state = scalars[fieldName]["~"].state;
    const type = state.type;
    const idDomain = idDomainOfState(state);
    const modelOmitMode = modelOmit?.[fieldName];
    const alwaysOmitted =
      state.omit === "always" ||
      modelOmitMode === true ||
      modelOmitMode === "always";
    if (
      !alwaysOmitted &&
      type === "string" &&
      !state.array &&
      !(idDomain !== undefined && isCompactIdFormat(idDomain.format))
    ) {
      searchableFields.push(fieldName);
    }
    entries[fieldName] = isDecimalListScalarKey(model, fieldName)
      ? decimalListOrderByRefusalSchema
      : type === "vector"
        ? vectorSortOrderSchema
        : type === "point"
          ? pointDistanceOrderSchema
          : sortOrderSchema;
  }

  const relevanceSchema = object(
    {
      fields: array(enum_(searchableFields as SearchableStringScalarKeys<M>[])),
      search: relevanceStringSchema,
      mode: fulltextModeSchema,
      language: relevanceStringSchema,
      sort: orderEnum,
      index: relevanceStringSchema,
    },
    {
      atLeast: ["fields", "search"],
      refuse: refuseInvalidRelevance,
    }
  );

  const rankArmSchema = object(
    {
      ...entries,
      _relevance: relevanceSchema,
    },
    { refuse: refuseInvalidRankArm }
  );

  const rankSchema = object(
    {
      k: number(),
      candidates: number(),
      by: array(rankArmSchema),
      weights: array(number()),
    },
    {
      atLeast: ["by"],
      refuse: refuseInvalidRank,
    }
  );

  const schema = object({
    ...entries,
    _relevance: relevanceSchema,
    _rank: rankSchema,
    ...lazyEntriesFromObject<F["relations"], "orderBy">(
      fieldSchemas.relations,
      "orderBy"
    ),
    ...lazyEntriesFromObject<F["polymorphic"], "orderBy">(
      fieldSchemas.polymorphic,
      "orderBy"
    ),
  }) as OrderBySchema<M, F>;
  const closed = noOperandExpression(schema, "'orderBy'");
  return patchValidate(schema, () => closed["~standard"].validate);
};
