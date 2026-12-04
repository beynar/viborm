import { type AnyModel, getModelKeyCatalog } from "@schema/model";
import type {
  StaticForeignKeyMembership,
  StaticJunctionMembership,
  StaticRecursiveMembership,
} from "@schema/relation/static-membership";
import type { RelationState } from "@schema/relation/types";
import type { ResolvedSlot } from "@schema/validation/relation-resolution";
import { boolean } from "../primitives/boolean";
import { createSchema, fail, ok } from "../primitives/helpers";
import { literal } from "../primitives/literal";
import { validateInteger } from "../primitives/number";
import { object } from "../primitives/object";
import { optional } from "../primitives/optional";
import { refused } from "../primitives/refused";
import { coerce } from "../primitives/transform";
import { union } from "../primitives/union";
import type { V } from "../primitives/v";
import type { ValidationResult, VibSchema } from "../types";
import { isRecord } from "../value-guards";

export interface NormalizedRecurrence {
  readonly depth: number | false;
  readonly cycles: "reject" | "prevent" | "allow";
  /** A projection's own output budget, when its caller set one. */
  readonly maxOccurrences?: number;
  /**
   * A filter's: its author states that the rows its predicate holds of, and
   * the rows that reach them, are few ({@link SELECTIVE}).
   */
  readonly selective?: true;
  /**
   * A projection's: its caller states that each outer row's walk reaches few
   * rows of the table ({@link PROJECTION_OPTIONS}).
   */
  readonly fewRows?: true;
}

/**
 * How many occurrences one recursive projection decodes under one outer row
 * unless its `recurse.maxOccurrences` says otherwise. An occurrence is one
 * output row: a node reached by several paths is counted once per path, which
 * is why a graph can outgrow it with few stored rows.
 */
export const DEFAULT_MAX_OCCURRENCES = 10_000;

/**
 * Whether an occurrence at `level` carries the repeated key — the outer slot's
 * own occurrences are level 1. It does at every level of an exhaustive
 * traversal and at every level before a numeric cutoff; at the cutoff the key
 * is absent. The decoder and the cache walker both read this one rule.
 */
export function carriesRepeatedKey(
  depth: number | false,
  level: number
): boolean {
  return depth === false || level < depth;
}

/**
 * A foreign-key traversal has no cycle policy to choose: it rejects every
 * cycle it reaches. `preventCycles` is therefore refused by the bag's own type,
 * so no downstream guard has to know which topology a nested bag belongs to.
 */
type ForeignKeyWalk = {
  readonly depth?: number | false;
  readonly preventCycles?: undefined;
};

type GraphWalk =
  | { readonly depth?: number; readonly preventCycles?: boolean }
  | { readonly depth: false; readonly preventCycles?: true };

/**
 * A projection's bag adds its output budget and `fewRows`. A `where` filter
 * reads the closure as a set and decodes no occurrence, so it has nothing to
 * bound nor to read by key, and refuses both keys by its own type.
 */
type ProjectionOptions = {
  readonly maxOccurrences?: number;
  readonly fewRows?: boolean;
};

/**
 * A filter's bag adds `selective`: a fact of the data only its author knows,
 * which a projection, decoding every occurrence, has no use for.
 */
type Selective = { readonly selective?: boolean };

export type ForeignKeyFilterRecurse = true | (ForeignKeyWalk & Selective);

export type GraphFilterRecurse = true | (GraphWalk & Selective);

export type ForeignKeyRecurse = true | (ForeignKeyWalk & ProjectionOptions);

export type GraphRecurse = true | (GraphWalk & ProjectionOptions);

export type ForeignKeyRecurrenceSchema = V.Schema<
  ForeignKeyRecurse,
  NormalizedRecurrence
>;

export type GraphRecurrenceSchema = V.Schema<
  GraphRecurse,
  NormalizedRecurrence
>;

export type RecurrenceSchema =
  | ForeignKeyRecurrenceSchema
  | GraphRecurrenceSchema;

type ForeignKeyFilterRecurrenceSchema = V.Schema<
  ForeignKeyFilterRecurse,
  NormalizedRecurrence
>;

type GraphFilterRecurrenceSchema = V.Schema<
  GraphFilterRecurse,
  NormalizedRecurrence
>;

/** `true`, `{}` and an omitted or undefined nested `depth` mean this depth. */
const DEFAULT_DEPTH = 100;
const DEPTH_BOUNDS = Object.freeze({ minimum: 1, maximum: 1000 });

const depth = Object.assign(
  createSchema<number, number>("integer", (value) => {
    const integer = validateInteger(value);
    if (integer.issues) return integer;
    return integer.value >= 1 && integer.value <= 1000
      ? ok(integer.value)
      : fail("recurse.depth must be 1..1000");
  }),
  DEPTH_BOUNDS
);

const foreignKeyOptions = object({
  depth: optional(union([depth, literal(false)])),
  preventCycles: optional(
    refused("preventCycles requires junction recursion.")
  ),
});

const boundedGraphOptions = object({
  depth: optional(depth),
  preventCycles: optional(boolean()),
});

const exhaustiveGraphOptions = object(
  {
    depth: literal(false),
    preventCycles: optional(literal(true)),
  },
  { atLeast: ["depth"] }
);

const PROJECTION_OPTIONS = {
  maxOccurrences: optional(
    createSchema<number, number>("integer", (value) =>
      typeof value === "number" && Number.isSafeInteger(value) && value >= 1
        ? ok(value)
        : fail("recurse.maxOccurrences must be >= 1")
    )
  ),
  fewRows: optional(boolean()),
};

const SELECTIVE = { selective: optional(boolean()) };

type BagOptions = ProjectionOptions & { readonly selective?: boolean };

const normalizeRecurrence = (
  cycles: NormalizedRecurrence["cycles"],
  options: { readonly depth?: number | false } & BagOptions
): NormalizedRecurrence => ({
  depth: options.depth ?? DEFAULT_DEPTH,
  cycles,
  ...(options.maxOccurrences !== undefined && {
    maxOccurrences: options.maxOccurrences,
  }),
  ...(options.selective === true && { selective: true as const }),
  ...(options.fewRows === true && { fewRows: true as const }),
});

const trueWalk = (cycles: NormalizedRecurrence["cycles"]) =>
  coerce(literal(true), () => ({ depth: DEFAULT_DEPTH, cycles }));
const TRUE_FOREIGN_KEY = trueWalk("reject");
const TRUE_GRAPH = trueWalk("prevent");

interface RecurrenceLanguages {
  readonly projection: {
    readonly foreignKey: ForeignKeyRecurrenceSchema;
    readonly junction: GraphRecurrenceSchema;
  };
  readonly filter: {
    readonly foreignKey: ForeignKeyFilterRecurrenceSchema;
    readonly junction: GraphFilterRecurrenceSchema;
  };
}

function buildLanguage(
  extra: typeof PROJECTION_OPTIONS
): RecurrenceLanguages["projection"];
function buildLanguage(extra: typeof SELECTIVE): RecurrenceLanguages["filter"];
function buildLanguage(extra: typeof PROJECTION_OPTIONS | typeof SELECTIVE) {
  return {
    foreignKey: union([
      TRUE_FOREIGN_KEY,
      coerce(foreignKeyOptions.extend(extra), (options) =>
        normalizeRecurrence("reject", options)
      ),
    ]),
    junction: union([
      TRUE_GRAPH,
      coerce(
        union([
          boundedGraphOptions.extend(extra),
          exhaustiveGraphOptions.extend(extra),
        ]),
        (options) =>
          normalizeRecurrence(
            options.preventCycles === false ? "allow" : "prevent",
            options
          )
      ),
    ]),
  };
}

const LANGUAGES: RecurrenceLanguages = {
  projection: buildLanguage(PROJECTION_OPTIONS),
  filter: buildLanguage(SELECTIVE),
};

/**
 * The runtime eligibility reader: the recurrence language a resolved slot
 * admits in its placement, or `undefined` when the slot cannot recurse.
 *
 * It reads three facts, each from its owner. The model's complete primary row
 * key comes from the key catalog. The edge kind comes from the resolved slot:
 * only an ordinary foreign-key or junction edge recurses, never a variant
 * carrier or an inverse bound to variant storage. Self-identity is the edge's
 * two endpoints sharing one model object, which is runtime identity rather
 * than structural agreement.
 *
 * The remaining conditions of the contract are already facts of a resolved
 * ordinary edge, so they are not asked again: only `s.toOne` declares a
 * foreign key, so a collection never owns one; the resolver publishes an
 * edge's `unique` exactly when both endpoints are singular, so a singular
 * inverse is always the proven one-to-one side; and a junction edge is
 * resolved only between two collections.
 */
export function recurrenceSchema(
  resolved: ResolvedSlot,
  reader: AnyModel
): RecurrenceSchema | undefined;
export function recurrenceSchema(
  resolved: ResolvedSlot,
  reader: AnyModel,
  placement: "filter"
): ForeignKeyFilterRecurrenceSchema | GraphFilterRecurrenceSchema | undefined;
export function recurrenceSchema(
  resolved: ResolvedSlot,
  reader: AnyModel,
  placement: keyof RecurrenceLanguages = "projection"
) {
  const { edge, slot } = resolved;
  if (edge.kind !== "foreignKey" && edge.kind !== "junction") return undefined;
  const [first, second] = edge.endpoints;
  if (first.source !== second.source) return undefined;
  // A walk names each row it starts from by the table's key: a view reading
  // the slot recurses only where it keeps that key.
  const key = getModelKeyCatalog(slot.source).rowKey;
  if (!key?.fields.every((field) => field in reader["~"].state.scalars))
    return undefined;
  return LANGUAGES[placement][edge.kind];
}

/**
 * The one refusal of `recurse` on a slot that cannot recurse, shared by every
 * placement that spells the key: a `select`/`include` node and a `where`
 * relation filter.
 */
export const UNAVAILABLE_RECURRENCE =
  "recurse requires a self-relation with primary key.";

const UNAVAILABLE_RECURRENCE_SCHEMA = optional(refused(UNAVAILABLE_RECURRENCE));

export const unavailableRecurrence = () => UNAVAILABLE_RECURRENCE_SCHEMA;

export type UnavailableRecurrenceSchema = ReturnType<
  typeof unavailableRecurrence
>;

export const unavailableRecursiveClause = (clause: string) =>
  optional(refused(`${clause} invalid with recurse`));

export type UnavailableRecursiveClauseSchema = ReturnType<
  typeof unavailableRecursiveClause
>;

/**
 * The static eligibility reader: the recurrence language a slot admits, or
 * `never` when it cannot recurse, so a recursive form whose `recurse` is
 * required is uninhabitable there.
 */
export type RecurrenceFor<
  Source extends AnyModel,
  Key,
  S extends RelationState,
  Placement extends keyof RecurrenceLanguages = "projection",
> = StaticRecursiveMembership<Source, Key, S> extends StaticForeignKeyMembership
  ? RecurrenceLanguages[Placement]["foreignKey"]
  : StaticRecursiveMembership<Source, Key, S> extends StaticJunctionMembership
    ? RecurrenceLanguages[Placement]["junction"]
    : never;

/**
 * `recurse` and `self` are the recursive form's own words. Spelled `undefined`
 * they are unspelled, as `v.object` reads every undefined key, so a toggle
 * such as `recurse: deep ? true : undefined` meets the ordinary language
 * without them. A spelled `self` stays, for that language to refuse or to read
 * as a target field of the same name.
 */
const withoutUnspelledClosure = (value: unknown): unknown => {
  if (
    !(
      isRecord(value) &&
      ("recurse" in value || ("self" in value && value.self === undefined))
    )
  ) {
    return value;
  }
  const { recurse: _recurse, self, ...rest } = value;
  return self === undefined ? rest : { ...rest, self };
};

/**
 * The language of a slot that may spell `recurse`. A spelled `recurse` decides
 * the form, so it meets only the recursive member and that member's own
 * refusals, or the shared refusal where the slot has no recursive member;
 * every other value meets the ordinary language exactly as before. JSON Schema
 * still reads the ordinary alternatives and the recursive member as one union.
 */
export const withRecursiveNode = (
  ordinary: VibSchema<any, any> & { readonly options?: unknown },
  recursive: VibSchema<any, any> | undefined
) => {
  const validateOrdinary = ordinary["~standard"].validate;
  const validateRecursive = recursive?.["~standard"].validate;
  const schema = createSchema("union", (value) => {
    if (!isRecord(value) || value.recurse === undefined) {
      return validateOrdinary(
        withoutUnspelledClosure(value)
      ) as ValidationResult<unknown>;
    }
    return validateRecursive
      ? (validateRecursive(value) as ValidationResult<unknown>)
      : fail(UNAVAILABLE_RECURRENCE, ["recurse"]);
  });
  // A union lends its alternatives; an object's `options` are its settings,
  // never a list, so the object itself is the one alternative.
  const alternatives: readonly unknown[] = Array.isArray(ordinary.options)
    ? ordinary.options
    : [ordinary];
  return Object.assign(schema, {
    options: [...alternatives, ...(recursive ? [recursive] : [])],
  });
};
