import type { Model } from "./model";
import type { SchemaValidationIssue } from "./validation/types";

function checkModelRegistrationEntry(
  modelKey: string,
  model: Model<any>,
  claimedInThisPass: Map<Model<any>, string>
): SchemaValidationIssue | undefined {
  if (
    model === null ||
    typeof model !== "object" ||
    !model["~"]?.names ||
    !model["~"]?.state?.scalars
  )
    return {
      code: "M008",
      message: `Schema entry '${modelKey}' is not an s.model()`,
      severity: "error",
      model: modelKey,
    };
  const claimed = model["~"].names.ts ?? claimedInThisPass.get(model);
  if (claimed !== undefined && claimed !== modelKey)
    return {
      code: "M003",
      message: `Model '${claimed}' cannot also register as '${modelKey}'`,
      severity: "error",
      model: modelKey,
    };
  claimedInThisPass.set(model, modelKey);
  return;
}

/**
 * Prove that every model object in one registration batch has one schema key.
 *
 * The model's hydrated name is the lifetime claim. The local map covers the
 * still-unhydrated batch, so `{ alpha: shared, beta: shared }` is refused before
 * hydration writes either name. Repeating the same object under the same key is
 * deliberately idempotent.
 */
export function preflightModelRegistrationIdentity(
  registrations: Iterable<readonly [string, Model<any>]>
): SchemaValidationIssue | undefined {
  const claimedInThisPass = new Map<Model<any>, string>();
  for (const [modelKey, model] of registrations) {
    const issue = checkModelRegistrationEntry(
      modelKey,
      model,
      claimedInThisPass
    );
    if (issue !== undefined) return issue;
  }
  return;
}

/** Same identity preflight directly over a schema record, avoiding `Object.entries`. */
export function preflightModelRegistrationIdentityRecord(
  schema: Record<string, Model<any>>
): SchemaValidationIssue | undefined {
  const claimedInThisPass = new Map<Model<any>, string>();
  for (const modelKey in schema) {
    if (!Object.hasOwn(schema, modelKey)) continue;
    const issue = checkModelRegistrationEntry(
      modelKey,
      schema[modelKey]!,
      claimedInThisPass
    );
    if (issue !== undefined) return issue;
  }
  return;
}
