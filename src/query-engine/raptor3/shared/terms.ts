import { QueryEngineError, UnsupportedOperationError } from "@errors";
import { FIELD_REF_BRAND, isFieldRef } from "@schema/field-ref";
import type { AnyModel } from "@schema/model";
import { Sql, sql } from "@sql";

export const objKeys = Object.keys;
export const objEntries = Object.entries;
export const objValues = Object.values;
export const fromEntries = Object.fromEntries;
export const hasOwn = Object.hasOwn;
export const assign = Object.assign;
export const isArr = Array.isArray;
export const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null;
export const isPlain = (v: unknown): v is Record<string, unknown> => {
  if (!isObj(v)) return false;
  const p = Object.getPrototypeOf(v);
  return p === Object.prototype || p === null;
};
export const pushTo = <K, V>(map: Map<K, V[]>, key: K, value: V): void => {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
};

/** A model's name, as the schema's keys say it. */
export const nameOf = (model: AnyModel): string => model["~"].names.ts!;
/** A model's table, as the database names it. */
export const tableOf = (model: AnyModel): string => model["~"].names.sql!;
/** The scalars a model declares, by field. */
export const scalarsOf = (model: AnyModel) => model["~"].state.scalars;
/** Parts of a statement, one after the other with a comma between. */
export const listed = (parts: readonly Sql[]): Sql => sql.join(parts, ", ");
/** One structural spelling for row identity and recalled selector values. */
export const keyPart = (
  v: unknown,
  ordered?: boolean,
  refs?: Map<object, number>,
  opaque?: boolean
): unknown => {
  if (v === null || typeof v === "boolean" || typeof v === "string") return v;
  if (v === undefined) return ["u"];
  if (typeof v === "number" || typeof v === "bigint") return ["n", `${v}`];
  if (v instanceof Date) return ["d", `${v.getTime()}`];
  if (v instanceof Uint8Array) return ["b", Uint8Array.prototype.join.call(v)];
  if (v instanceof Sql) {
    const { strings, values } = Sql.peek(v);
    return [
      "s",
      strings,
      values.map((item) => keyPart(item, ordered, refs, true)),
    ];
  }
  if (isFieldRef(v)) {
    const f = v[FIELD_REF_BRAND];
    return ["r", f.model, f.field];
  }
  if (opaque && isObj(v) && refs) {
    const id = refs.get(v) ?? refs.size;
    refs.set(v, id);
    return ["x", id];
  }
  if (isArr(v)) return ["a", v.map((item) => keyPart(item, ordered, refs))];
  if (isPlain(v)) {
    const keys = objKeys(v);
    if (!ordered) keys.sort();
    return ["o", keys.map((k) => [k, keyPart(v[k], ordered, refs)])];
  }
  return ["p", String(v)];
};

export const instant = (value: unknown) =>
  value instanceof Date
    ? +value
    : typeof value === "string"
      ? Date.parse(value)
      : Number.NaN;

/** Refuses what the engine does not support, in the caller's words. */
export function unsupported(message: string): never {
  throw new UnsupportedOperationError(message);
}

/** Stops on a state the engine itself should never reach. */
export function engineFault(message: string): never {
  throw new QueryEngineError(message);
}
