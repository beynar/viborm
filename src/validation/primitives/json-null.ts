// JSON null sentinel operand schemas
// Admits `DbNull` / `JsonNull` / `AnyNull` into the exact JSON slots that can
// mean something by them, and refuses them everywhere else BY NAME.

import {
  type AnyJsonNullSentinel,
  isJsonNullSentinel,
  JsonNull,
  type JsonNullKind,
  type JsonNullSentinel,
} from "@schema/json-null";
import type { InferInput, InferOutput, VibSchema } from "../types";
import { createSchema, fail, validateSchema, withWrapped } from "./helpers";
import { ok } from "./result";

/**
 * Why this is a brand-discriminated wrapper and not `v.union([...])`: a union
 * rewrites every existing operand failure into "Value did not match any union
 * member: …". Here the brand is the discriminator, so a non-sentinel value is
 * handed straight to the wrapped schema and keeps its exact message, and a
 * sentinel gets a sentinel-specific one. Same reasoning as
 * {@link file://./field-ref.ts}.
 */
export interface JsonNullOrSchema<
  TAllowed extends JsonNullKind,
  TSchema extends VibSchema<any, any>,
> extends VibSchema<
    InferInput<TSchema> | JsonNullSentinel<TAllowed>,
    InferOutput<TSchema> | JsonNullSentinel<TAllowed>
  > {
  readonly type: "json_null_or";
  /** The sentinel kinds this slot accepts. */
  readonly allowed: readonly JsonNullKind[];
  /** The operand schema this wraps. */
  readonly wrapped: TSchema;
  /** Mirrors the wrapped schema, for the object validator's absent-key path. */
  readonly acceptsUndefined: boolean;
}

/**
 * A JSON WRITE slot: the sentinels it accepts, the whole JSON document
 * language, and — deliberately — NOT a bare `null`.
 *
 * `null` is excluded from the INPUT type as well as refused at runtime, which
 * is Prisma's rule: its `InputJsonValue` documents that `null` is disallowed at
 * the top level of a JSON write because its meaning would be ambiguous, and
 * directs callers to `Prisma.JsonNull` / `Prisma.DbNull`
 * (`@prisma/client`, `runtime/client.d.ts`, the `InputJsonValue` doc comment;
 * https://www.prisma.io/docs/orm/prisma-client/special-fields-and-types/working-with-json-fields#using-null-values).
 * `null` is only excluded at the TOP level — `{ a: null }` is an ordinary
 * document and stays legal, exactly as in Prisma.
 */
export interface JsonWriteSchema<
  TAllowed extends JsonNullKind,
  TSchema extends VibSchema<any, any>,
> extends VibSchema<
    Exclude<InferInput<TSchema>, null> | JsonNullSentinel<TAllowed>,
    InferOutput<TSchema> | JsonNullSentinel<TAllowed>
  > {
  readonly type: "json_write";
  readonly allowed: readonly JsonNullKind[];
  readonly wrapped: TSchema;
  readonly acceptsUndefined: boolean;
}

/** `DbNull, JsonNull or AnyNull` — for the refusal messages. */
function listKinds(kinds: readonly JsonNullKind[]): string {
  if (kinds.length === 1) return kinds[0] as string;
  return `${kinds.slice(0, -1).join(", ")} or ${kinds.at(-1)}`;
}

function refuseSentinel(
  sentinel: AnyJsonNullSentinel,
  allowed: readonly JsonNullKind[],
  where: string
) {
  return fail(
    allowed.length === 0
      ? `JSON null sentinels are not supported in ${where}.`
      : `${sentinel.kind} is not supported in ${where}; pass ${listKinds(allowed)}.`
  );
}

function checkSentinel(
  value: AnyJsonNullSentinel,
  allowed: readonly JsonNullKind[],
  where: string
) {
  return allowed.includes(value.kind)
    ? ok(value)
    : refuseSentinel(value, allowed, where);
}

export function jsonNullOr<
  TAllowed extends JsonNullKind,
  TSchema extends VibSchema<any, any>,
>(
  allowed: readonly TAllowed[],
  wrapped: TSchema,
  where: string
): JsonNullOrSchema<TAllowed, TSchema> {
  const schema = createSchema<
    InferInput<TSchema> | JsonNullSentinel<TAllowed>,
    InferOutput<TSchema> | JsonNullSentinel<TAllowed>
  >("json_null_or", (value) => {
    if (isJsonNullSentinel(value)) {
      return checkSentinel(value, allowed, where) as never;
    }
    return validateSchema(wrapped, value) as never;
  }) as JsonNullOrSchema<TAllowed, TSchema>;

  return withWrapped(schema, wrapped, { allowed });
}

export function jsonWrite<
  TAllowed extends JsonNullKind,
  TSchema extends VibSchema<any, any>,
>(
  allowed: readonly TAllowed[],
  wrapped: TSchema,
  where: string,
  nullRefusal: string
): JsonWriteSchema<TAllowed, TSchema> {
  const schema = createSchema<
    Exclude<InferInput<TSchema>, null> | JsonNullSentinel<TAllowed>,
    InferOutput<TSchema> | JsonNullSentinel<TAllowed>
  >("json_write", (value) => {
    if (isJsonNullSentinel(value)) {
      return checkSentinel(value, allowed, where) as never;
    }
    if (value === null) return fail(nullRefusal) as never;
    const result = validateSchema(wrapped, value);
    return (
      !result.issues && result.value === null && value !== undefined
        ? checkSentinel(JsonNull, allowed, where)
        : result
    ) as never;
  }) as JsonWriteSchema<TAllowed, TSchema>;

  return withWrapped(schema, wrapped, { allowed });
}
