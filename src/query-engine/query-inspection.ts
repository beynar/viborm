import { Sql } from "@sql";
import { isRecord } from "@validation/value-guards";

type OpaqueInspectionKind = "accessor" | "function" | "unsupported";

const opaqueInspectionValues = Object.freeze({
  accessor: opaqueInspectionValue("accessor"),
  function: opaqueInspectionValue("function"),
  unsupported: opaqueInspectionValue("unsupported"),
});

const gopd = Object.getOwnPropertyDescriptor;
const sqlStringsGetter = gopd(Sql.prototype, "strings")?.get;
const sqlValuesGetter = gopd(Sql.prototype, "values")?.get;

function opaqueInspectionValue(
  kind: OpaqueInspectionKind
): Readonly<Record<string, unknown>> {
  const value: Record<string, unknown> = Object.create(null);
  value.opaque = kind;
  return Object.freeze(value);
}

/** Copy the prepared payload without exposing caller authority or core state. */
export function snapshotQueryInput(
  input: Record<string, unknown>
): Readonly<Record<string, unknown>> {
  return snapshotOwn(input, new Map(), false);
}

/**
 * One plain record or array, copied own key by own key: each enumerable data
 * member is snapshotted, an accessor is disclosed as opaque, and an array keeps
 * its `length` descriptor — array exotic-object invariants guarantee it is the
 * non-configurable data descriptor of one valid uint32 length, and a proxy that
 * lies there is rejected by `getOwnPropertyDescriptor` before this point.
 */
function snapshotOwn(
  input: object,
  seen: Map<object, unknown>,
  array: boolean
): Readonly<Record<string, unknown>> {
  const snapshot: Record<string, unknown> = array ? [] : Object.create(null);
  seen.set(input, snapshot);
  const fail = () => {
    seen.set(input, opaqueInspectionValues.unsupported);
    return opaqueInspectionValues.unsupported;
  };
  let keys: readonly PropertyKey[];
  try {
    keys = Reflect.ownKeys(input);
  } catch {
    return fail();
  }
  for (const key of keys) {
    let descriptor: PropertyDescriptor | undefined;
    try {
      descriptor = gopd(input, key);
    } catch {
      return fail();
    }
    if (descriptor === undefined) continue;
    if (array && key === "length") {
      Object.defineProperty(snapshot, key, descriptor);
      continue;
    }
    if (!descriptor.enumerable) continue;
    Object.defineProperty(snapshot, key, {
      configurable: false,
      enumerable: true,
      value:
        "value" in descriptor
          ? snapshotValue(descriptor.value, seen)
          : opaqueInspectionValues.accessor,
      writable: false,
    });
  }
  return Object.freeze(snapshot);
}

function snapshotValue(value: unknown, seen: Map<object, unknown>): unknown {
  if (typeof value === "function") return opaqueInspectionValues.function;
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value)) return seen.get(value);
  const keep = <T>(s: T): T => {
    seen.set(value, s);
    return s;
  };
  try {
    if (Array.isArray(value)) return snapshotOwn(value, seen, true);
    const prototype = Object.getPrototypeOf(value);
    if (prototype === Sql.prototype && value instanceof Sql)
      return snapshotSql(value, seen);
    if (prototype === Date.prototype && value instanceof Date)
      return keep(Object.freeze(new Date(Date.prototype.getTime.call(value))));
    if (value instanceof Uint8Array) return keep(new Uint8Array(value));
    if (prototype === ArrayBuffer.prototype && value instanceof ArrayBuffer)
      return keep(value.slice(0));
    if (prototype === Map.prototype && value instanceof Map) {
      const snapshot = keep(new Map<unknown, unknown>());
      Map.prototype.forEach.call(value, (member: unknown, key: unknown) => {
        snapshot.set(snapshotValue(key, seen), snapshotValue(member, seen));
      });
      return snapshot;
    }
    if (prototype === Set.prototype && value instanceof Set) {
      const snapshot = keep(new Set<unknown>());
      Set.prototype.forEach.call(value, (member: unknown) => {
        snapshot.add(snapshotValue(member, seen));
      });
      return snapshot;
    }
    if (ArrayBuffer.isView(value)) return keep(structuredClone(value));
    if (
      (prototype === Object.prototype || prototype === null) &&
      isRecord(value)
    )
      return snapshotOwn(value, seen, false);
  } catch {
    // A hostile proxy or malformed built-in is disclosed only as an opaque fact.
  }
  return keep(opaqueInspectionValues.unsupported);
}

function snapshotSql(value: Sql, seen: Map<object, unknown>): Sql {
  if (!(sqlStringsGetter && sqlValuesGetter))
    throw new TypeError("Sql getters unavailable");
  const sourceStrings = Reflect.apply(sqlStringsGetter, value, []);
  const sourceValues = Reflect.apply(sqlValuesGetter, value, []);
  const strings = new Array<string>(sourceStrings.length);
  for (let index = 0; index < sourceStrings.length; index += 1) {
    const descriptor = gopd(sourceStrings, index);
    if (
      !(
        descriptor &&
        "value" in descriptor &&
        typeof descriptor.value === "string"
      )
    )
      throw new TypeError("Sql strings must be strings");
    strings[index] = descriptor.value;
  }
  const detachedValues = new Array<unknown>(sourceValues.length);
  const snapshot = new Sql(strings, detachedValues);
  seen.set(value, snapshot);
  for (let index = 0; index < sourceValues.length; index += 1) {
    const descriptor = gopd(sourceValues, index);
    detachedValues[index] =
      descriptor && "value" in descriptor
        ? snapshotValue(descriptor.value, seen)
        : opaqueInspectionValues.accessor;
  }

  for (const style of ["?", "$n", ":n"] as const) snapshot.toStatement(style);
  for (const key of Reflect.ownKeys(snapshot)) {
    const member = Reflect.get(snapshot, key);
    if (member !== null && typeof member === "object") Object.freeze(member);
  }
  Object.freeze(snapshot);
  return snapshot;
}
