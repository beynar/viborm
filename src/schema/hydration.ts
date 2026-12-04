/**
 * Schema Hydration
 *
 * Hydrates schema name slots (tsName, sqlName) for models and scalars.
 * This is called once at client initialization when the full schema context is available.
 *
 * - tsName: The TypeScript key name in the schema (e.g., "email", "User")
 * - sqlName: The resolved database name (e.g., "email_column", "users")
 *
 * Names are stored in the model's nameRegistry, not on the scalar instances.
 * This allows the same scalar to be reused across multiple models with different keys.
 */

import { isValidSchemaIdentifier } from "./identifier";
import type { Model, NameRegistry } from "./model";
import { stateOf } from "./record";
import { preflightModelRegistrationIdentity } from "./registration-preflight";
import type { Scalar } from "./scalars/base";
import type { SchemaNames } from "./scalars/common";
import { SchemaValidationError } from "./validation/error";

export type Schema = Record<string, Model<any>>;

export function hydrateSchemaNames(schema: Schema, checked = false): void {
  if (checked) {
    for (const modelKey of Object.keys(schema))
      bindModelNames(modelKey, schema[modelKey]!);
    return;
  }
  const registrations = Object.entries(schema);
  const identityIssue = preflightModelRegistrationIdentity(registrations);
  if (identityIssue) throw new SchemaValidationError([identityIssue]);
  for (const [modelKey, model] of registrations) {
    preflightModelIdentifiers(modelKey, model);
  }
  for (const [modelKey, model] of registrations) {
    bindModelNames(modelKey, model);
  }
}

function preflightModelIdentifiers(modelKey: string, model: Model<any>): void {
  const state = stateOf(model);

  assertValidIdentifier("Model", modelKey);
  if (state.tableName !== undefined) {
    assertValidIdentifier("Mapped table", state.tableName, modelKey);
  }
  for (const fieldKey of Object.keys(state.shape)) {
    assertValidIdentifier("Field", fieldKey, modelKey);
  }
  for (const scalar of Object.values(state.scalars as Record<string, Scalar>)) {
    const col = stateOf(scalar).columnName;
    if (col !== undefined)
      assertValidIdentifier("Mapped column", col, modelKey);
  }
}

function bindModelNames(modelKey: string, model: Model<any>): void {
  const names = model["~"].names as SchemaNames;
  if (names.ts === modelKey) return;
  const state = stateOf(model);
  const registry = model["~"].nameRegistry as NameRegistry;

  names.ts = modelKey;
  names.sql = state.tableName ?? modelKey;

  const scalars = state.scalars as Record<string, Scalar>;
  for (const fieldKey in scalars) {
    registry.fields.set(fieldKey, {
      ts: fieldKey,
      sql: stateOf(scalars[fieldKey]!).columnName ?? fieldKey,
    });
  }
}

function assertValidIdentifier(
  kind: "Field" | "Mapped column" | "Mapped table" | "Model",
  identifier: unknown,
  modelName?: string
): void {
  if (isValidSchemaIdentifier(identifier)) return;
  throw new Error(
    `${kind} '${String(identifier)}'${modelName ? ` in '${modelName}'` : ""} is not a valid ASCII identifier (<=63 bytes)`
  );
}

export function isSchemaHydrated(schema: Schema): boolean {
  const firstModel = Object.values(schema)[0];
  return !firstModel || firstModel["~"].names.ts !== undefined;
}

export function getModelSqlName(model: Model<any>): string {
  const sqlName = model["~"].names.sql;
  if (!sqlName) throw new Error("Schema not hydrated");
  return sqlName;
}

/**
 * Get the SQL name for a scalar field key.
 * Delegates to model["~"].getFieldName().
 */
export function getFieldSqlName(model: Model<any>, fieldKey: string): string {
  return model["~"].getFieldName(fieldKey).sql;
}
