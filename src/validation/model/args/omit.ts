/**
 * `omit` — the inverse of `select`.
 *
 * `omit: { passwordHash: true }` returns every projectable scalar EXCEPT the
 * named ones. It composes with `include` (relations ride alongside the reduced
 * scalar set) and with `select`: `select` names the candidate fields, then
 * `omit` subtracts selected scalars flagged `true`.
 *
 * DESUGARING. `omit` never reaches the query engine. This wrapper rewrites it
 * into the explicit `select` it denotes, immediately after the payload
 * validates, so exactly one projection vocabulary exists downstream — the same
 * trick the relation `include` nodes have always used
 * (`buildSelectionFromState`, `src/validation/relations/select-include.ts`).
 * The engine's default-projection branch is therefore untouched, and so is
 * `include`: the resulting args carry a scalar-only `select` NEXT TO the
 * original `include`, which is the exact shape the V2 write operations already
 * hand the read builder (`defaultSelect` + `parsedInclude` in
 * `CreateOperation` / `DeleteOperation`).
 *
 * EMPTY PROJECTIONS FAIL CLOSED. An `omit` that removes every default scalar,
 * or every truthy field of an explicit `select`, denotes `select: {}`. Answering
 * it with the default projection would return fields the caller asked to hide,
 * so it is refused here at the parse boundary.
 */

import type { AnyModel } from "@schema/model";
import { fail, wrapObjectSchema } from "@validation/primitives/helpers";
import type {
  ObjectOptions,
  ObjectSchema,
} from "@validation/primitives/object";
import { isRecord } from "@validation/value-guards";
import { boolean } from "../../primitives/boolean";
import { lazyRef } from "../../primitives/lazy";
import { object } from "../../primitives/object";
import { entriesFromKeys } from "../../primitives/record";
import type { V } from "../../primitives/v";
import type { CoreSchemas } from "../core";
import {
  defaultProjectionNames,
  type ProjectableScalarKeys,
  type ViewDocumentKeys,
} from "../core/projection";
import type { ScalarSchemas } from "../index";
import { rejectSelectInclude } from "./select-include-exclusivity";

const omitFlagSchema = boolean({ optional: true });

type OmittableKeys<M extends AnyModel> =
  | ProjectableScalarKeys<M>
  | ViewDocumentKeys<M>;

export type OmitSchema<M extends AnyModel> = V.Object<
  V.FromKeys<OmittableKeys<M>[], typeof omitFlagSchema>["entries"],
  { optional: true }
>;

export const getOmitSchema = <M extends AnyModel>(model: M): OmitSchema<M> =>
  object(
    entriesFromKeys<OmittableKeys<M>[], typeof omitFlagSchema>(
      defaultProjectionNames(model) as OmittableKeys<M>[],
      omitFlagSchema
    ),
    { optional: true }
  ) as OmitSchema<M>;

// ---------------------------------------------------------------------------
// Desugaring wrapper
// ---------------------------------------------------------------------------

const modelLabel = (model: AnyModel): string =>
  model["~"].names.ts ?? model["~"].state.tableName ?? "model";

/**
 * The projection an `omit` denotes: every name of the default projection the
 * value did not flag `true`. `undefined` means "nothing left", which the
 * caller refuses.
 */
export const buildOmitSelection = (
  model: AnyModel,
  omitValue: Record<string, unknown>
): Record<string, true> | undefined => {
  const selection: Record<string, true> = {};
  for (const field of defaultProjectionNames(model)) {
    if (omitValue[field] === true) continue;
    selection[field] = true;
  }
  return Object.keys(selection).length > 0 ? selection : undefined;
};

const emptyOmitMessage = (
  kind: "readable" | "selected",
  model: AnyModel,
  operation: string
): string =>
  `'omit' on '${operation}' excluded all ${kind} fields of '${modelLabel(model)}'.`;

export const emptyOmitProjectionMessage = (
  model: AnyModel,
  operation: string
): string => emptyOmitMessage("readable", model, operation);

export const emptySelectedOmitProjectionMessage = (
  model: AnyModel,
  operation: string
): string => emptyOmitMessage("selected", model, operation);

const hasProjectedValue = (selection: Record<string, unknown>): boolean =>
  Object.values(selection).some((v) => v !== false && v !== undefined);

/** Subtract local omit flags from an already-validated explicit selection. */
const subtractOmitFromSelection = (
  selection: Record<string, unknown>,
  omitValue: Record<string, unknown>
): Record<string, unknown> => {
  const reduced: Record<string, unknown> = {};
  for (const field of Object.keys(selection)) {
    if (omitValue[field] === true) continue;
    reduced[field] = selection[field];
  }
  return reduced;
};

/**
 * Desugar `omit` into the one downstream projection vocabulary. With an
 * explicit `select`, subtract from that validated selection. Without one,
 * build the default scalar complement. Applied outside the other projection
 * guards so the rewrite happens after those guards validate the raw payload.
 */
export const withOmitProjection = <
  TEntries,
  TOpts extends ObjectOptions | undefined,
>(
  schema: ObjectSchema<TEntries, TOpts>,
  model: AnyModel,
  operation: string
): ObjectSchema<TEntries, TOpts> => {
  const standard = schema["~standard"];
  return wrapObjectSchema(schema, (value) => {
    const hasOmit = isRecord(value) && value.omit !== undefined;
    const result = standard.validate(value) as Exclude<
      ReturnType<typeof standard.validate>,
      PromiseLike<unknown>
    >;
    if (!hasOmit || result.issues) return result;
    return projectOmit(result, model, operation) as typeof result;
  });
};

export const projectionRefs = <M extends AnyModel, F extends ScalarSchemas<M>>(
  core: CoreSchemas<M, F>
) => ({
  select: lazyRef(() => core.select),
  include: lazyRef(() => core.include),
  omit: lazyRef(() => core.omit),
});

export const withProjection = <
  TEntries,
  TOpts extends ObjectOptions | undefined,
>(
  schema: ObjectSchema<TEntries, TOpts>,
  model: AnyModel,
  operation: string
): ObjectSchema<TEntries, TOpts> =>
  withOmitProjection(rejectSelectInclude(schema), model, operation);

/**
 * `omit` desugared into the `select` it means, apart from the per-call
 * validator so that arguments without `omit` never compile it.
 */
function projectOmit(
  result: { readonly value: unknown },
  model: AnyModel,
  operation: string
) {
  const validated = result.value as Record<string, unknown>;
  const omitValue = validated.omit as Record<string, unknown>;
  const explicitSelection = isRecord(validated.select)
    ? validated.select
    : undefined;
  const selection = explicitSelection
    ? subtractOmitFromSelection(explicitSelection, omitValue)
    : buildOmitSelection(model, omitValue);
  if (!selection) return fail(emptyOmitProjectionMessage(model, operation));
  if (
    explicitSelection &&
    hasProjectedValue(explicitSelection) &&
    !hasProjectedValue(selection)
  ) {
    return fail(emptySelectedOmitProjectionMessage(model, operation));
  }

  // The rewrite drops a key the schema declares and adds one it also declares,
  // so the OUTPUT type is unchanged in kind but not provably so to the checker
  // (`TEntries` is opaque here). Widening through `unknown` keeps the assertion
  // to the one place that performs the substitution.
  const { omit: _omit, ...rest } = validated;
  const rewritten: unknown = { ...rest, select: selection };
  return { value: rewritten as Record<string, unknown> };
}

// ---------------------------------------------------------------------------
// Upsert's projection
// ---------------------------------------------------------------------------

/**
 * `upsert` is the one write with NO whole-args parse — its create/update arms
 * are delegated to sub-operations that must receive the RAW payload, and the
 * untaken arm must not be validated at all (see `UpsertOperation`). Its
 * projection therefore gets its own small schema, so `omit` still desugars
 * through the ONE wrapper above instead of growing a second implementation
 * inside the engine.
 */
export type UpsertProjectionSchema<
  M extends AnyModel,
  F extends ScalarSchemas<M>,
> = V.Object<{
  select: CoreSchemas<M, F>["select"];
  include: CoreSchemas<M, F>["include"];
  omit: OmitSchema<M>;
}>;

export const getUpsertProjectionSchema = <
  M extends AnyModel,
  F extends ScalarSchemas<M>,
>(
  model: M,
  core: CoreSchemas<M, F>
): UpsertProjectionSchema<M, F> =>
  withOmitProjection(object(projectionRefs(core)), model, "upsert");
