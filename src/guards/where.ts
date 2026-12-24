/**
 * Whether a bulk write's `where` states no condition: what `requireWhere`
 * refuses. Read from the arguments as the caller wrote them, before
 * validation, so a member spelled `undefined` is an absent one, and an
 * `AND`, `OR` or `NOT` is what its arms are.
 */
import { isPlainPrototype, isRecord } from "../validation/value-guards";

/**
 * `within` holds the objects being read, so a `where` that contains itself
 * ends: that arm states nothing.
 *
 * Not an object at all (`where: true`) is validation's to refuse, not an
 * empty `where`.
 */
export function isEmptyWhere(
  where: unknown,
  within: readonly unknown[] = []
): boolean {
  if (where === undefined || where === null || within.includes(where))
    return true;
  if (!isRecord(where)) return false;
  const inside = [...within, where];
  return Object.entries(where).every(([key, value]) =>
    key === "AND" || key === "OR" || key === "NOT"
      ? [value].flat().every((arm) => isEmptyWhere(arm, inside))
      : isEmptyFilter(value, inside)
  );
}

/**
 * A field's filter that states nothing: `undefined`, or an object of
 * operators none of which has a value. `every` over a `where` that states
 * nothing holds for every row, so it states nothing either; `some`, `none`
 * and `is` ask for a related row whatever they hold. A value that is no
 * plain object (a `Date`, a `Decimal`, `null`) is a condition.
 */
function isEmptyFilter(filter: unknown, within: readonly unknown[]): boolean {
  if (filter === undefined) return true;
  return (
    isRecord(filter) &&
    isPlainPrototype(filter) &&
    Object.entries(filter).every(
      ([operator, operand]) =>
        operand === undefined ||
        (operator === "every" && isEmptyWhere(operand, within))
    )
  );
}
