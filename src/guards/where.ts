/**
 * Whether a bulk write's `where` matches every row: what `requireWhere`
 * refuses. Uses the engine's four-valued logical truth lattice
 * (`VACANT / TRUE / CONDITION / FALSE`) so boolean combinators, `every`,
 * `recurse`, to-one `is` / shorthand, and model fields named `AND`/`OR`/`NOT`
 * match how statements actually evaluate.
 */
import type { AnyModel, AnyRelation } from "../index";

/** True for non-null, non-array objects. */
export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** True for plain object literals or null-prototype records (excludes Date, Decimal, etc.). */
export function isPlainObject(
  value: unknown
): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** No stated predicate; a stated constant TRUE; a real condition; constant FALSE. */
const VACANT = 0;
const TRUE = 1;
const CONDITION = 2;
const FALSE = 3;
type Truth = typeof VACANT | typeof TRUE | typeof CONDITION | typeof FALSE;

const matchesEveryRow = (truth: Truth): boolean => truth < CONDITION;

const conjunction = (arms: readonly Truth[]): Truth =>
  arms.reduce<Truth>((a, b) => (a > b ? a : b), VACANT);

const negation = (arm: Truth): Truth =>
  arm === TRUE ? FALSE : arm === FALSE ? TRUE : arm;

const disjunction = (arms: readonly Truth[]): Truth => {
  let truth: Truth = FALSE;
  for (const arm of arms) {
    if (arm === TRUE) return TRUE;
    if (arm === CONDITION) truth = CONDITION;
  }
  return truth;
};

/** Resolve a single-target relation's model from the schema map. */
export function resolveTargetModel(
  schema: Readonly<Record<string, AnyModel>>,
  relation: AnyRelation,
  variant?: unknown
): AnyModel | undefined {
  const { target: domain } = relation["~"].state;
  let name: string | undefined;
  if (domain.kind === "variants") {
    if (typeof variant !== "string" || !Object.hasOwn(domain.entries, variant))
      return undefined;
    name = variant;
  }
  const settled = relation["~"].settleTarget(name);
  return Object.values(schema).find((model) => model === settled);
}

/** Whether `key` is a boolean combinator rather than a declared field of `model`. */
function isCombinator(model: AnyModel | undefined, key: string): boolean {
  if (key !== "AND" && key !== "OR" && key !== "NOT") return false;
  if (model === undefined) return true;
  const { scalars, relations } = model["~"].state;
  return !(Object.hasOwn(scalars, key) || Object.hasOwn(relations, key));
}

/**
 * True when `where` is absent, empty, or evaluates vacuously to TRUE (matching
 * every row). Non-object values (`where: true`, `where: 5`) return `false` so
 * schema validation refuses them as malformed input.
 */
export function isUnconditionedWhere(
  where: unknown,
  model: AnyModel | undefined,
  schema: Readonly<Record<string, AnyModel>>
): boolean {
  if (where === undefined || where === null) return true;
  if (!isRecord(where)) return false;
  return matchesEveryRow(truthOf(where, model, schema, []));
}

function truthOf(
  where: unknown,
  model: AnyModel | undefined,
  schema: Readonly<Record<string, AnyModel>>,
  within: readonly unknown[]
): Truth {
  if (where === undefined || where === null || within.includes(where))
    return VACANT;
  if (!isRecord(where)) return CONDITION;
  const inside = [...within, where];
  const relations: Readonly<Record<string, AnyRelation>> | undefined =
    model?.["~"].state.relations;
  let truth: Truth = VACANT;
  for (const [key, value] of Object.entries(where)) {
    if (value === undefined) continue;
    const next = isCombinator(model, key)
      ? combinatorTruth(key, value, model, schema, inside)
      : relations && Object.hasOwn(relations, key)
        ? relationTruth(relations[key]!, value, schema, inside)
        : scalarTruth(value);
    if (next > truth) truth = next;
  }
  return truth;
}

function combinatorTruth(
  key: string,
  value: unknown,
  model: AnyModel | undefined,
  schema: Readonly<Record<string, AnyModel>>,
  within: readonly unknown[]
): Truth {
  const clauses = Array.isArray(value) ? value : [value];
  const arms = clauses.map((clause) => truthOf(clause, model, schema, within));
  if (key === "AND") return conjunction(arms);
  if (key === "OR") return disjunction(arms);
  return conjunction(arms.map(negation));
}

function relationTruth(
  relation: AnyRelation,
  value: unknown,
  schema: Readonly<Record<string, AnyModel>>,
  within: readonly unknown[]
): Truth {
  if (value === null || !isRecord(value)) return CONDITION;
  const { cardinality, target: domain } = relation["~"].state;
  const target =
    domain.kind === "model" ? resolveTargetModel(schema, relation) : undefined;
  if (cardinality === "many") {
    // To-many: ignore `undefined` entries and `recurse`/`self` modifiers.
    // `some`/`none` (or any unknown key) is a real condition; `every` over an
    // unconditioned body lowers to TRUE in SQL even alongside `recurse`/`self`.
    let hasEvery = false;
    for (const [operator, operand] of Object.entries(value)) {
      if (
        operand === undefined ||
        operator === "recurse" ||
        operator === "self"
      )
        continue;
      if (operator === "every") {
        hasEvery = true;
        continue;
      }
      return CONDITION;
    }
    if (!hasEvery) return VACANT;
    return matchesEveryRow(truthOf(value.every, target, schema, within))
      ? TRUE
      : CONDITION;
  }
  // Polymorphic to-one: naming a `type` discriminator filters to that variant,
  // and `is: null` / `isNot` filter by presence; only an all-undefined object is vacant.
  if (domain.kind === "variants") {
    if (
      value.type !== undefined ||
      value.is === null ||
      value.isNot !== undefined
    )
      return CONDITION;
    return Object.values(value).every((operand) => operand === undefined)
      ? VACANT
      : CONDITION;
  }
  // Ordinary to-one: `{ is: X }` and non-empty shorthand `X` both emit an
  // `EXISTS` check; an empty or all-undefined shorthand `{}` is vacant (dropped
  // by the engine, so `NOT: { author: {} }` also matches every row).
  if (Object.hasOwn(value, "is") || Object.hasOwn(value, "isNot")) {
    if (value.isNot !== undefined) return CONDITION;
    const body = value.is;
    if (body === undefined) {
      for (const [operator, operand] of Object.entries(value))
        if (operator !== "is" && operator !== "isNot" && operand !== undefined)
          return CONDITION;
      return VACANT;
    }
    if (body === null || !isRecord(body)) return CONDITION;
    return matchesEveryRow(truthOf(body, target, schema, within))
      ? TRUE
      : CONDITION;
  }
  if (!isPlainObject(value)) return CONDITION;
  if (Object.values(value).every((operand) => operand === undefined))
    return VACANT;
  return matchesEveryRow(truthOf(value, target, schema, within))
    ? TRUE
    : CONDITION;
}

/**
 * A scalar filter is vacant only when it is a plain operator object whose
 * entries are all `undefined` (e.g. `{}` or `{ equals: undefined }`). A defined
 * operand such as JSON `{ equals: {} }` or a non-plain value (`Date`, `Decimal`)
 * is a real condition.
 */
function scalarTruth(value: unknown): Truth {
  if (!isPlainObject(value)) return CONDITION;
  return Object.values(value).every((operand) => operand === undefined)
    ? VACANT
    : CONDITION;
}
