import { QueryEngineError, UnsupportedOperationError } from "@errors";
import type { AnyModel } from "@schema/model";
import { type Sql, sql } from "@sql";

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
export const keyPart = (v: unknown): unknown => {
  if (v === null || typeof v === "boolean" || typeof v === "string") return v;
  if (v === undefined) return ["u"];
  if (typeof v === "number" || typeof v === "bigint") return ["n", `${v}`];
  if (v instanceof Date) return ["d", `${v.getTime()}`];
  if (v instanceof Uint8Array) return ["b", Uint8Array.prototype.join.call(v)];
  if (isArr(v)) return ["a", v.map(keyPart)];
  if (isPlain(v))
    return [
      "o",
      objKeys(v)
        .sort()
        .map((k) => [k, keyPart(v[k])]),
    ];
  return ["p", `${v}`];
};

const instant = (value: unknown) =>
  value instanceof Date
    ? +value
    : typeof value === "string"
      ? Date.parse(value)
      : Number.NaN;

/** Instants can travel as text. Everything else uses the row key's typed equality. */
export const same = (a: unknown, b: unknown): boolean =>
  a instanceof Date || b instanceof Date
    ? instant(a) === instant(b)
    : a === b || JSON.stringify(keyPart(a)) === JSON.stringify(keyPart(b));

/** Refuses what the engine does not support, in the caller's words. */
export function unsupported(message: string): never {
  throw new UnsupportedOperationError(message);
}

/** Stops on a state the engine itself should never reach. */
export function engineFault(message: string): never {
  throw new QueryEngineError(message);
}
