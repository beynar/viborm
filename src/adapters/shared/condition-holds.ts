/**
 * What a test of a call's value asks of it, in the filter vocabulary, and
 * whether it holds. The engine folds a rule with it at each call, and a
 * compiled program decides with it: one answer for both.
 */
export type ConditionTest =
  | { readonly exists: boolean }
  | { readonly equals: unknown }
  | { readonly in: readonly unknown[] }
  | { readonly has: unknown }
  | { readonly hasSome: readonly unknown[] };

/** Whether `test` holds of `value`, `undefined` where the call has none. */
export function holdsCondition(value: unknown, test: ConditionTest): boolean {
  if ("exists" in test) return (value !== undefined) === test.exists;
  if (value === undefined) return false;
  if ("equals" in test) return Object.is(value, test.equals);
  if ("in" in test) return test.in.includes(value);
  if (!Array.isArray(value)) return false;
  if ("has" in test) return value.includes(test.has);
  return test.hasSome.some((member) => value.includes(member));
}
