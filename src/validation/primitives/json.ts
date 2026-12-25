import { isFieldRef } from "@schema/field-ref";
import type {
  ComputeInput,
  ComputeOutput,
  ScalarOptions,
  ValidationResult,
  VibSchema,
} from "../types";
import { buildSchema } from "./helpers";
import { validateJsonDocument } from "./json-core";

// =============================================================================
// JSON Schema
// =============================================================================

/**
 * JSON-compatible value type.
 * Represents any value that can be safely serialized to JSON.
 */
export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue };

/** JSON serialization omits undefined object members and nulls array holes. */
export type JsonInput =
  | string
  | number
  | boolean
  | null
  | readonly (JsonInput | undefined)[]
  | { [key: string]: JsonInput | undefined };

/**
 * A JSON value in WRITE position: everything `JsonValue` allows EXCEPT a bare
 * top-level `null`.
 *
 * Once `DbNull` and `JsonNull` exist, a top-level `null` no longer says which
 * of the two nulls it means, so it is not a legal write value — the same line
 * Prisma draws with its own `InputJsonValue`. Nested nulls are untouched:
 * `{ a: null }` is an ordinary document.
 */
export type InputJsonValue = Exclude<JsonInput, null>;

export interface BaseJsonSchema<
  Opts extends ScalarOptions<JsonInput, any> | undefined = undefined,
> extends VibSchema<
    ComputeInput<JsonInput, Opts>,
    ComputeOutput<JsonValue, Opts>
  > {}

export interface JsonSchema<TInput = JsonInput, TOutput = JsonValue>
  extends VibSchema<TInput, TOutput> {
  readonly type: "json";
}

/**
 * Validate that a value is JSON-compatible.
 */
function validateJson(value: unknown): ValidationResult<JsonValue> {
  return validateJsonDocument(value, isFieldRef);
}

/**
 * Create a JSON schema that validates any JSON-compatible value.
 * Accepts: strings, numbers (finite), booleans, null, arrays, plain objects.
 * Rejects: undefined, functions, symbols, bigint, circular references, class instances.
 *
 * @example
 * const data = v.json();
 * const optionalData = v.json({ optional: true });
 * const nullableData = v.json({ nullable: true });
 */
// @__NO_SIDE_EFFECTS__
export function json<
  const Opts extends ScalarOptions<JsonInput, any> | undefined = undefined,
>(
  options?: Opts
): JsonSchema<ComputeInput<JsonInput, Opts>, ComputeOutput<JsonValue, Opts>> {
  return buildSchema<JsonInput, Opts | undefined>(
    "json",
    validateJson,
    options
  ) as JsonSchema<
    ComputeInput<JsonInput, Opts>,
    ComputeOutput<JsonValue, Opts>
  >;
}

// Export for reuse
export { validateJson };
