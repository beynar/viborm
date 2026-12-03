import { DbNull } from "@schema/json-null";
import type { CleanedWhere } from "better-auth/adapters";

export type VibormWhere = Record<string, unknown>;

/** An empty disjunction: VibORM lowers it to FALSE. */
const NO_ROW: VibormWhere = { OR: [] };
/** FALSE, negated. Not `{}`, which VibORM drops from a disjunction. */
const EVERY_ROW: VibormWhere = { NOT: NO_ROW };

const COMPARISON_OPERATORS = {
  lt: "lt",
  lte: "lte",
  gt: "gt",
  gte: "gte",
  contains: "contains",
  starts_with: "startsWith",
  ends_with: "endsWith",
} as const;

export interface WhereColumnFacts {
  /** Whether the column may hold SQL NULL. */
  readonly nullable: (column: string) => boolean;
  /** Whether the column accepts VibORM `mode: "insensitive"` text folding. */
  readonly supportsInsensitive?: (column: string) => boolean;
}

const isTextOperand = (operand: unknown): boolean =>
  typeof operand === "string" ||
  (Array.isArray(operand) && operand.every((item) => typeof item === "string"));

const isNullValue = (value: unknown): boolean =>
  value === null || value === DbNull;

function convertCondition(
  { field, value, operator, mode }: CleanedWhere,
  facts: WhereColumnFacts
): VibormWhere {
  // Undefined compares to nothing in SQL, matching no row.
  if (value === undefined) return NO_ROW;

  const canFold =
    mode === "insensitive" &&
    isTextOperand(value) &&
    (facts.supportsInsensitive ? facts.supportsInsensitive(field) : true);
  const fold = canFold ? { mode: "insensitive" as const } : {};

  switch (operator) {
    case "eq":
      if (isNullValue(value)) {
        return facts.nullable(field) ? { [field]: { equals: value } } : NO_ROW;
      }
      return { [field]: { equals: value, ...fold } };

    case "ne":
      if (isNullValue(value)) {
        return facts.nullable(field) ? { [field]: { not: value } } : EVERY_ROW;
      }
      return { [field]: { not: { equals: value, ...fold } } };

    case "in":
    case "not_in": {
      const members: unknown[] = Array.isArray(value) ? value : [value];
      const values = members.filter(
        (item) => item !== null && item !== undefined && item !== DbNull
      );
      if (operator === "not_in" && values.length < members.length) {
        return NO_ROW;
      }
      if (values.length === 0) {
        return operator === "in" ? NO_ROW : EVERY_ROW;
      }
      const listFold =
        mode === "insensitive" &&
        isTextOperand(values) &&
        (facts.supportsInsensitive ? facts.supportsInsensitive(field) : true)
          ? { mode: "insensitive" as const }
          : {};
      return {
        [field]: {
          [operator === "in" ? "in" : "notIn"]: values,
          ...listFold,
        },
      };
    }

    default: {
      // Null comparisons (<, <=, >, >=, LIKE) evaluate to SQL UNKNOWN -> no row.
      if (isNullValue(value)) return NO_ROW;
      return { [field]: { [COMPARISON_OPERATORS[operator]]: value, ...fold } };
    }
  }
}

/**
 * Translate Better Auth's cleaned `where` conditions to a VibORM `where` object.
 *
 * Every AND condition holds, and at least one OR condition holds when present —
 * matching Better Auth's first-party SQL adapter grouping.
 */
export function convertWhere(
  where: CleanedWhere[] | undefined,
  factsOrNullable: WhereColumnFacts | ((column: string) => boolean)
): VibormWhere {
  if (!where || where.length === 0) return {};
  const facts: WhereColumnFacts =
    typeof factsOrNullable === "function"
      ? { nullable: factsOrNullable }
      : factsOrNullable;
  if (where.length === 1) {
    return convertCondition(where[0]!, facts);
  }
  const and: VibormWhere[] = [];
  const or: VibormWhere[] = [];
  for (const clause of where) {
    const converted = convertCondition(clause, facts);
    if (clause.connector === "OR") {
      or.push(converted);
    } else {
      and.push(converted);
    }
  }
  return {
    ...(and.length > 0 ? { AND: and } : {}),
    ...(or.length > 0 ? { OR: or } : {}),
  };
}
