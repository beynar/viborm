/**
 * What VibORM admits as a JSON document, and the plain copy it makes of one.
 * Apart from the schema built on it (`json.ts`), so an executor without a
 * schema admits the same documents (`viborm/program/run`).
 */
import type { ValidationResult } from "../types";
import {
  isBoolean,
  isNumber,
  isPlainPrototype,
  isRecord,
  isString,
} from "../value-guards";
import type { JsonValue } from "./json";
import { frozenFail, ok } from "./result";

// Pre-computed error for fast path
const NOT_JSON_ERROR = /* @__PURE__ */ frozenFail(
  "Expected JSON-compatible value"
);

const INVALID_JSON = Symbol("invalid JSON");

/** Refuses a value `refuses` names, at any depth, beside what JSON cannot hold. */
export function validateJsonDocument(
  value: unknown,
  refuses?: (value: object) => boolean
): ValidationResult<JsonValue> {
  const normalized = normalizeJson(value, refuses, new WeakMap());
  return normalized === INVALID_JSON ? NOT_JSON_ERROR : ok(normalized);
}

/**
 * Check if a value is JSON-compatible (can be serialized without loss).
 * Rejects: undefined, functions, symbols, bigint, circular references.
 */
function normalizeJson(
  value: unknown,
  refuses: ((value: object) => boolean) | undefined,
  seen: WeakMap<object, JsonValue | typeof INVALID_JSON>
): JsonValue | typeof INVALID_JSON {
  if (value === null || isString(value) || isBoolean(value)) return value;
  if (isNumber(value)) return Number.isFinite(value) ? value : INVALID_JSON;
  if (!(isRecord(value) || Array.isArray(value))) return INVALID_JSON;
  if (refuses?.(value)) return INVALID_JSON;
  const previous = seen.get(value);
  if (previous !== undefined) return previous;
  seen.set(value, INVALID_JSON); // A back-edge is a cycle; completed aliases are reusable.
  if (Array.isArray(value)) {
    const result: JsonValue[] = [];
    for (const original of value) {
      const member =
        original === undefined ? null : normalizeJson(original, refuses, seen);
      if (member === INVALID_JSON) return INVALID_JSON;
      result.push(member);
    }
    seen.set(value, result);
    return result;
  }
  if (!isPlainPrototype(value)) return INVALID_JSON;
  const result: Record<string, JsonValue> = {};
  for (const key of Object.keys(value)) {
    const original = value[key];
    if (original === undefined) {
      continue;
    }
    const member = normalizeJson(original, refuses, seen);
    if (member === INVALID_JSON) return INVALID_JSON;
    Object.defineProperty(result, key, {
      value: member,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  seen.set(value, result);
  return result;
}
