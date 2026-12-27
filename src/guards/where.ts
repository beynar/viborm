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

/** True for plain objects (including `{}`) and non-typed-array class instances with own keys (excludes `Date`, `Uint8Array`, etc.). */
const isFilterObject = (value: unknown): value is Record<string, unknown> =>
  isRecord(value) &&
  !ArrayBuffer.isView(value) &&
  (isPlainObject(value) || Object.keys(value).length > 0);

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
    const scalar = model?.["~"].state.scalars[key]?.["~"].state;
    const next = isCombinator(model, key)
      ? combinatorTruth(key, value, model, schema, inside)
      : relations && Object.hasOwn(relations, key)
        ? relationTruth(relations[key]!, value, schema, inside)
        : key === "$through" && isRecord(value)
          ? truthOf(value, undefined, schema, inside)
          : scalarTruth(
              value,
              scalar?.type === "json",
              scalar?.array === true && !scalar.nullable,
              inside
            );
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

function quantifierTruth(
  operator: string,
  operand: unknown,
  target: AnyModel | undefined,
  hasSelf: boolean,
  schema: Readonly<Record<string, AnyModel>>,
  within: readonly unknown[]
): Truth {
  if (operator !== "every" && operator !== "some" && operator !== "none")
    return CONDITION;
  const body = truthOf(operand, target, schema, within);
  if (operator === "every")
    return matchesEveryRow(body)
      ? TRUE
      : hasSelf && body === FALSE
        ? FALSE
        : CONDITION;
  if (operator === "some")
    return body === FALSE
      ? FALSE
      : hasSelf && matchesEveryRow(body)
        ? TRUE
        : CONDITION;
  return body === FALSE
    ? TRUE
    : hasSelf && matchesEveryRow(body)
      ? FALSE
      : CONDITION;
}

function toOneTruth(
  operator: "is" | "isNot",
  operand: unknown,
  target: AnyModel | undefined,
  schema: Readonly<Record<string, AnyModel>>,
  within: readonly unknown[]
): Truth {
  if (operand === null || !isRecord(operand)) return CONDITION;
  const body = truthOf(operand, target, schema, within);
  if (operator === "isNot") return body === FALSE ? TRUE : CONDITION;
  return body === FALSE ? FALSE : matchesEveryRow(body) ? TRUE : CONDITION;
}

function variantBody(
  operand: Record<string, unknown>,
  target: AnyModel | undefined,
  schema: Readonly<Record<string, AnyModel>>,
  within: readonly unknown[]
): Truth {
  if (operand.isNot !== undefined) {
    if (!isRecord(operand.isNot)) return CONDITION;
    const inner = truthOf(operand.isNot, target, schema, within);
    return matchesEveryRow(inner) ? FALSE : inner === FALSE ? TRUE : CONDITION;
  }
  if (operand.is === undefined) return VACANT;
  if (!isRecord(operand.is)) return CONDITION;
  return truthOf(operand.is, target, schema, within);
}

function variantRelationTruth(
  relation: AnyRelation,
  cardinality: "one" | "many",
  entries: Readonly<Record<string, unknown>>,
  value: Record<string, unknown>,
  schema: Readonly<Record<string, AnyModel>>,
  within: readonly unknown[]
): Truth {
  if (cardinality === "one") {
    if (value.type !== undefined) {
      const target = resolveTargetModel(schema, relation, value.type);
      return variantBody(value, target, schema, within) === FALSE
        ? FALSE
        : CONDITION;
    }
    if (value.is === null || value.isNot !== undefined) return CONDITION;
    return Object.values(value).every((operand) => operand === undefined)
      ? VACANT
      : CONDITION;
  }
  const singleVariant = Object.keys(entries).length === 1;
  const arms: Truth[] = [];
  for (const [operator, operand] of Object.entries(value)) {
    if (operand === undefined) continue;
    if (
      (operator === "some" || operator === "none" || operator === "every") &&
      isFilterObject(operand) &&
      operand.type !== undefined
    ) {
      const target = resolveTargetModel(schema, relation, operand.type);
      const body = variantBody(operand, target, schema, within);
      if (operator === "some") arms.push(body === FALSE ? FALSE : CONDITION);
      else if (operator === "none")
        arms.push(body === FALSE ? TRUE : CONDITION);
      else arms.push(singleVariant && matchesEveryRow(body) ? TRUE : CONDITION);
    } else {
      arms.push(
        quantifierTruth(operator, operand, undefined, false, schema, within)
      );
    }
  }
  return conjunction(arms);
}

function relationTruth(
  relation: AnyRelation,
  value: unknown,
  schema: Readonly<Record<string, AnyModel>>,
  within: readonly unknown[]
): Truth {
  if (!isFilterObject(value)) return CONDITION;
  const { cardinality, target: domain } = relation["~"].state;
  if (domain.kind === "variants")
    return variantRelationTruth(
      relation,
      cardinality,
      domain.entries,
      value,
      schema,
      within
    );
  const target = resolveTargetModel(schema, relation);
  // Quantifier form: every to-many filter, and any recursive to-one filter.
  if (cardinality === "many" || value.recurse !== undefined) {
    const hasSelf = Boolean(value.recurse) && value.self === true;
    const arms: Truth[] = [];
    for (const [operator, operand] of Object.entries(value)) {
      if (
        operand === undefined ||
        operator === "recurse" ||
        operator === "self"
      )
        continue;
      arms.push(
        quantifierTruth(operator, operand, target, hasSelf, schema, within)
      );
    }
    return conjunction(arms);
  }
  // Ordinary to-one: explicit when every remaining key is `is` or `isNot`
  // (including `{}`), shorthand otherwise (which the engine lowers to `is`).
  const keys = Object.keys(value).filter(
    (key) =>
      !((key === "recurse" || key === "self") && value[key] === undefined)
  );
  if (keys.every((key) => key === "is" || key === "isNot")) {
    const arms: Truth[] = [];
    for (const key of keys) {
      const operand = value[key];
      if (operand !== undefined)
        arms.push(
          toOneTruth(
            key === "is" ? "is" : "isNot",
            operand,
            target,
            schema,
            within
          )
        );
    }
    return conjunction(arms);
  }
  return toOneTruth("is", value, target, schema, within);
}

/**
 * A scalar filter is vacant when every operator is `undefined`, constant TRUE
 * on `notIn: []` / `not: { in: [] }` (and `hasEvery: []` on a required list),
 * and constant FALSE on `in: []` / `hasSome: []` / `not: { notIn: [] }`.
 * JSON filters treat `{ equals: {} }` and `{ not: {} }` as real value comparisons.
 */
function scalarTruth(
  value: unknown,
  isJson: boolean,
  requiredList: boolean,
  within: readonly unknown[]
): Truth {
  if (within.includes(value)) return VACANT;
  if (!isFilterObject(value)) return CONDITION;
  const inside = [...within, value];
  const arms: Truth[] = [];
  for (const [operator, operand] of Object.entries(value)) {
    if (operand === undefined || (!isJson && operator === "mode")) continue;
    if (
      !isJson &&
      (operator === "in" || operator === "hasSome") &&
      Array.isArray(operand) &&
      operand.length === 0
    )
      arms.push(FALSE);
    else if (
      !isJson &&
      (operator === "notIn" || (requiredList && operator === "hasEvery")) &&
      Array.isArray(operand) &&
      operand.length === 0
    )
      arms.push(TRUE);
    else if (!isJson && operator === "not" && isFilterObject(operand))
      arms.push(negation(scalarTruth(operand, false, requiredList, inside)));
    else arms.push(CONDITION);
  }
  return conjunction(arms);
}
