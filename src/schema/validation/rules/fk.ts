// The stored-reference subowner.
//
// It proves that a declared `.fields(...).references(...)` pair is physically
// legal — every member exists, aligns by position with its counterpart, matches
// scalar types, and references a key the target can be addressed by — and
// returns the one `ResolvedStoredReference` the trusted edge carries. The
// mandatory relation-definition gate is its only caller; no consumer repeats
// these checks and none receives the untrusted declaration.
//
// Arity is not checked here: `.references(...)` accepts only an equal-arity
// tuple, so an unequal pair cannot be constructed.

import { sameDecimalDescriptor } from "@validation/primitives/decimal-codec";
import { findReferenceableKey, type Model } from "../../model";
import { stateOf } from "../../record";
import type { ForeignKeyDeclaration } from "../../relation";
import type { Scalar, ScalarState } from "../../scalars/base";
import { sqliteDateTimePhysicalForm } from "../../scalars/datetime/physical";
import { relErr, warn } from "../error";
import type { ResolvedStoredReference } from "../relation-resolution";
import type { SchemaValidationIssue } from "../types";

function describeMember(
  state: ScalarState,
  dateTimeForm: string | undefined
): string {
  if (state.array) return `${state.type}[]`;
  if (state.type === "decimal" && state.decimal)
    return `decimal(${state.decimal.precision},${state.decimal.scale})`;
  return dateTimeForm ? `datetime(${dateTimeForm})` : state.type;
}

function dtForm(scalar: Scalar, state: ScalarState): string | undefined {
  return state.type === "datetime" && !state.array
    ? sqliteDateTimePhysicalForm(scalar["~"].nativeType)
    : undefined;
}

export function checkStoredReference(
  modelName: string,
  model: Model<any>,
  relationName: string,
  targetName: string,
  target: Model<any>,
  foreignKey: ForeignKeyDeclaration
): readonly [ResolvedStoredReference | undefined, SchemaValidationIssue[]] {
  const { fields, references, onDelete, onUpdate } = foreignKey;
  const issues: SchemaValidationIssue[] = [];
  const localScalars = stateOf(model).scalars;
  const targetScalars = stateOf(target).scalars;
  let anyNullable = false;
  let legal = true;
  const fail = (
    code: string,
    msg: string,
    repair: string,
    field?: string
  ): void => {
    legal = false;
    issues.push(
      relErr(
        code,
        modelName,
        relationName,
        msg,
        repair,
        field ? { field } : undefined
      )
    );
  };

  for (const [position, foreignField] of fields.entries()) {
    const local = localScalars[foreignField];
    if (!local) {
      fail(
        "FK001",
        `FK '${foreignField}' not in '${modelName}'`,
        `Declare '${foreignField}' or fix .fields()`,
        foreignField
      );
      continue;
    }
    const localState = stateOf(local);
    if (localState.type === "decimal" && localState.array) {
      fail(
        "FK010",
        `FK '${foreignField}' is decimal[]`,
        "Use a scalar field",
        foreignField
      );
      continue;
    }
    if (localState.type === "point") {
      fail(
        "FK011",
        `FK '${foreignField}' is GeoPoint`,
        "Use portable key",
        foreignField
      );
    }
    if (localState.nullable) anyNullable = true;
    const referencedField = references[position]!;
    const remote = targetScalars[referencedField];
    if (!remote) {
      fail(
        "FK002",
        `Ref '${referencedField}' not in '${targetName}'`,
        "Fix .references()",
        referencedField
      );
      continue;
    }
    const remoteState = stateOf(remote);
    const sameType = localState.type === remoteState.type;
    const localDt = dtForm(local, localState);
    const remoteDt = dtForm(remote, remoteState);
    if (
      !sameType ||
      Boolean(localState.array) !== Boolean(remoteState.array) ||
      (localState.type === "decimal" &&
        !sameDecimalDescriptor(localState.decimal, remoteState.decimal)) ||
      (localDt !== undefined && remoteDt !== undefined && localDt !== remoteDt)
    ) {
      fail(
        "FK003",
        `Type mismatch: '${foreignField}' (${describeMember(localState, localDt)}) → '${referencedField}' (${describeMember(remoteState, remoteDt)})`,
        `Match '${targetName}.${referencedField}'`
      );
    }
  }

  const targetKey = findReferenceableKey(target, references);
  if (!targetKey) {
    fail(
      "FK005",
      `[${references.join(", ")}] in '${targetName}' not unique/ID`,
      `Mark .id() or .unique() on '${targetName}'`
    );
  }

  if (onDelete === "setNull" || onUpdate === "setNull") {
    for (const foreignField of fields) {
      const local = localScalars[foreignField];
      if (local && !stateOf(local).nullable) {
        fail(
          "RA004",
          `SET NULL on '${relationName}' needs nullable '${foreignField}'`,
          `Make '${foreignField}' .nullable() or change action`
        );
      }
    }
  }

  if (onDelete === "cascade" && !anyNullable) {
    issues.push(
      warn("RA003", `CASCADE on required '${relationName}'`, {
        model: modelName,
        relation: relationName,
      })
    );
  }

  const members = fields.map((foreignField, position) => ({
    foreignField,
    referencedField: references[position]!,
  }));
  if (targetKey) {
    members.sort(
      (a, b) =>
        targetKey.indexOf(a.referencedField) -
        targetKey.indexOf(b.referencedField)
    );
  }
  const [head, ...rest] = members;
  return [
    legal && head
      ? {
          members: [head, ...rest],
          ...(onDelete && { onDelete }),
          ...(onUpdate && { onUpdate }),
        }
      : undefined,
    issues,
  ];
}
