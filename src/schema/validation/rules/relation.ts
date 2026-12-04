// Advisory cross-model relation rules.
//
// Every structural relation invariant — pairing, ownership, uniqueness, modifier
// placement, physical junction naming — belongs to the mandatory
// relation-definition gate (`../relation-resolution`). What survives here is
// advice about how a schema is SPELLED, which the gate has no opinion about:
// scalars that look like foreign keys but are not, a required insert cycle, and
// the hand-rolled `*_type` + `*_id` pattern a variant carrier replaces.

import type { Model } from "../../model";
import { stateOf } from "../../record";
import { warn } from "../error";
import type { Schema, SchemaValidationIssue } from "../types";
import { getCompoundIdFields, getCompoundUniques } from "./model";
import { getRelationValues, getScalars } from "./model-members";

/** CM001: FK fields should have corresponding relation (warning) */
export function noOrphanFkFields(
  _s: Schema,
  name: string,
  model: Model<any>
): SchemaValidationIssue[] {
  const errors: SchemaValidationIssue[] = [];
  const fkFields = new Set<string>();
  for (const rel of getRelationValues(model)) {
    for (const field of stateOf(rel).foreignKey?.fields ?? []) {
      fkFields.add(field);
    }
  }
  const compoundFields = new Set(getCompoundIdFields(model));
  for (const cu of getCompoundUniques(model)) {
    for (const f of cu.fields) compoundFields.add(f);
  }
  for (const [fname, scalar] of getScalars(model)) {
    if (
      fname.endsWith("Id") &&
      !fkFields.has(fname) &&
      !compoundFields.has(fname) &&
      !stateOf(scalar).isId
    ) {
      errors.push(
        warn("CM001", `'${name}.${fname}' looks like an unused FK`, {
          model: name,
          field: fname,
        })
      );
    }
  }
  return errors;
}

const POLYMORPHIC_TYPE_REGEX = /_type$|Type$/;
export function polymorphicRelationWarning(
  _s: Schema,
  name: string,
  model: Model<any>
): SchemaValidationIssue[] {
  const errors: SchemaValidationIssue[] = [];
  const fieldNames = Object.keys(stateOf(model).scalars);

  for (const fname of fieldNames) {
    if (!(fname.endsWith("_type") || fname.endsWith("Type"))) continue;

    const base = fname.replace(POLYMORPHIC_TYPE_REGEX, "");
    const idField = fieldNames.find(
      (f) => f === `${base}_id` || f === `${base}Id`
    );

    if (!idField) continue;
    const hasRelation = getRelationValues(model).some((relation) =>
      stateOf(relation).foreignKey?.fields.includes(idField)
    );
    if (hasRelation) continue;
    errors.push(
      warn(
        "CM004",
        `'${fname}' + '${idField}' in '${name}' looks like hand-rolled polymorphic fields`,
        { model: name, field: fname }
      )
    );
  }
  return errors;
}

export const relationRules = [noOrphanFkFields, polymorphicRelationWarning];
