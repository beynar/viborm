/**
 * Narrows an unknown value to the record representation used by validated
 * object inputs. This does not assert a plain prototype or safe property reads.
 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function isString(value: unknown): value is string {
  return typeof value === "string";
}

export function isBigInt(value: unknown): value is bigint {
  return typeof value === "bigint";
}

export function isBoolean(value: unknown): value is boolean {
  return typeof value === "boolean";
}

/**
 * Identifies a Date by its `[[DateValue]]` slot, which only a `Date.prototype`
 * method can read: a Date from another realm passes, an object that merely
 * spells `getTime` does not. Whether that instant is NaN is a separate
 * question, owned by the schemas that consume this.
 */
export function isDate(value: unknown): value is Date {
  // Non-objects hold no slot, and plain objects / arrays cannot be Dates:
  // short-circuiting them avoids throwing on the hot path of cache keys and
  // JSON validation while still rejecting Proxy(new Date()) and throwing traps.
  if (value === null || typeof value !== "object") return false;
  try {
    const proto = Object.getPrototypeOf(value);
    if (proto === Object.prototype || proto === null || Array.isArray(value)) {
      return false;
    }
    Date.prototype.getTime.call(value);
    return true;
  } catch {
    return false;
  }
}

// %TypedArray%.prototype — home of the `Symbol.toStringTag` accessor that reads
// `[[TypedArrayName]]`.
const typedArrayPrototype: object = Object.getPrototypeOf(Uint8Array.prototype);

/**
 * Identifies a Uint8Array — a Node Buffer and one from another realm included —
 * by its `[[TypedArrayName]]` slot, so an own `Symbol.toStringTag` property, a
 * DataView, and every other typed-array kind are refused.
 */
export function isUint8Array(value: unknown): value is Uint8Array {
  if (value === null || typeof value !== "object") return false;
  return (
    Reflect.get(typedArrayPrototype, Symbol.toStringTag, value) === "Uint8Array"
  );
}

/**
 * Identifies an ArrayBuffer — including one from another realm — by its
 * `[[ArrayBufferData]]` internal slot.
 */
export function isArrayBuffer(value: unknown): value is ArrayBuffer {
  if (value === null || typeof value !== "object") return false;
  try {
    const proto = Object.getPrototypeOf(value);
    if (
      proto === Object.prototype ||
      proto === null ||
      Array.isArray(value) ||
      ArrayBuffer.isView(value)
    ) {
      return false;
    }
    Reflect.get(ArrayBuffer.prototype, "byteLength", value);
    return true;
  } catch {
    return false;
  }
}

/**
 * An object of this realm whose prototype is `Object.prototype` or null. Any
 * other prototype could smuggle inherited entries past own-key enumeration: a
 * relation's map of variants, for one, is read as a declaration.
 */
export function isPlainRecord(
  value: unknown
): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** Whether `value`'s prototype is null or any realm's `Object.prototype`. */
export function isPlainPrototype(value: object): boolean {
  try {
    const prototype: object | null = Object.getPrototypeOf(value);
    if (prototype === null || prototype === Object.prototype) return true;
    if (Object.getPrototypeOf(prototype) !== null) return false;
    // Distinguish a foreign realm's Object.prototype from Object.create(Object.create(null)).
    if (Object.keys(prototype).length > 0) return false;
    const ctorDesc = Object.getOwnPropertyDescriptor(prototype, "constructor");
    return (
      typeof ctorDesc?.value === "function" &&
      !ctorDesc.enumerable &&
      ctorDesc.value.prototype === prototype
    );
  } catch {
    return false;
  }
}

export function isNumber(value: unknown): value is number {
  return typeof value === "number";
}

type UnknownFunction = (...args: never[]) => unknown;

export function isFunction<FunctionType extends UnknownFunction>(
  value: unknown
): value is FunctionType {
  return typeof value === "function";
}

/** Assigns `key`, as an own member even where `Object.prototype` names it. */
export function setOwn(
  target: Record<string, unknown>,
  key: string,
  value: unknown
): void {
  if (key in Object.prototype)
    Object.defineProperty(target, key, {
      configurable: true,
      enumerable: true,
      value,
      writable: true,
    });
  else target[key] = value;
}
