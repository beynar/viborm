// Model & Scalar Validation Rules

import { validateSchema } from "../../../validation/primitives/helpers";
import { isValidSchemaIdentifier } from "../../identifier";
import { jsonNullKindOf } from "../../json-null";
import type { Model, ModelState } from "../../model";
import { getAmbiguousPublicSelectorNames } from "../../model/keys";
import { pushMap, stateOf } from "../../record";
import { isGeneratorDefault } from "../../scalars/common";
import { viewFacts } from "../../view/facts";
import { err, warn } from "../error";
import type { Schema, SchemaValidationIssue } from "../types";
import { getScalars } from "./model-members";
import { autoViewIndexed, viewIsItsRead } from "./view";

export const refinedStringDefault = (state: {
  readonly type: string;
  readonly array: boolean;
  readonly schema: unknown;
  readonly default: unknown;
}): boolean =>
  state.schema !== undefined &&
  state.type === "string" &&
  !state.array &&
  typeof state.default === "string";

function validateFieldNames(
  modelName: string,
  model: Model<any>
): SchemaValidationIssue[] {
  const errors: SchemaValidationIssue[] = [];
  for (const fieldName of Object.keys(stateOf(model).shape)) {
    if (isValidSchemaIdentifier(fieldName)) continue;
    errors.push(
      err("F001", `Invalid field '${fieldName}' in '${modelName}'`, {
        model: modelName,
        field: fieldName,
      })
    );
  }
  return errors;
}

/** M002: Model must have at least one scalar field */
export function modelHasFields(
  _s: Schema,
  name: string,
  model: Model<any>
): SchemaValidationIssue[] {
  return Object.keys(stateOf(model).scalars).length === 0
    ? [err("M002", `'${name}' needs at least one field`, { model: name })]
    : [];
}

/** M005: Model name must be valid identifier */
export function modelNameValid(
  _s: Schema,
  name: string,
  _m: Model<any>
): SchemaValidationIssue[] {
  return isValidSchemaIdentifier(name)
    ? []
    : [err("M005", `'${name}' is not a valid identifier`, { model: name })];
}

/** M007: Mapped table name (.map()) must be a valid identifier */
export function modelMappedNameValid(
  _s: Schema,
  name: string,
  model: Model<any>
): SchemaValidationIssue[] {
  const tableName = stateOf(model).tableName;
  return tableName !== undefined && !isValidSchemaIdentifier(tableName)
    ? [
        err("M007", `Invalid table '${String(tableName)}' on '${name}'`, {
          model: name,
        }),
      ]
    : [];
}

/** M006: A model must not occupy the client Promise-assimilation hook. */
export function modelNameNotReserved(
  _s: Schema,
  name: string,
  _m: Model<any>
): SchemaValidationIssue[] {
  return name === "then"
    ? [
        err("M006", `Model 'then' is reserved; rename and use .map("then")`, {
          model: name,
        }),
      ]
    : [];
}

/** Helper: Get compound ID field names from state */
export function getCompoundIdFields(model: Model<any>): string[] {
  const compoundId = stateOf(model).compoundId;
  if (!compoundId) return [];
  const constraints: NonNullable<ModelState["compoundId"]> = compoundId;
  return Object.keys(Object.values(constraints)[0]!.entries);
}

/** Helper: Get compound unique constraints from state */
export function getCompoundUniques(
  model: Model<any>
): Array<{ name: string; fields: string[] }> {
  const compoundUniques: ModelState["compoundUniques"] =
    stateOf(model).compoundUniques;
  if (!compoundUniques) return [];
  return Object.entries(compoundUniques).map(([name, schema]) => ({
    name,
    fields: Object.keys(schema.entries),
  }));
}

/** Single-pass field validation: M001, F001-F009 */
export function validateFieldsSinglePass(
  _s: Schema,
  name: string,
  model: Model<any>
): SchemaValidationIssue[] {
  const errors = validateFieldNames(name, model);
  const push = (code: string, msg: string, field?: string) =>
    errors.push(
      err(code, msg, field ? { model: name, field } : { model: name })
    );

  let idCount = 0;
  const columnToFields = new Map<string, string[]>();
  const compoundIdMembers = new Set(getCompoundIdFields(model));

  for (const [fname, scalar] of getScalars(model)) {
    const st = stateOf(scalar);

    if (st.columnName !== undefined && !isValidSchemaIdentifier(st.columnName))
      push(
        "F009",
        `Invalid column '${String(st.columnName)}' on '${name}.${fname}'`,
        fname
      );

    if (st.isId) idCount++;

    pushMap(columnToFields, st.columnName ?? fname, fname);

    if (
      st.hasDefault &&
      st.default !== undefined &&
      typeof st.default !== "function" &&
      st.type !== "decimal" &&
      !refinedStringDefault(st)
    ) {
      const jsonKind =
        st.type === "json" ? jsonNullKindOf(st.default) : undefined;
      const invalid =
        jsonKind === undefined
          ? Boolean(validateSchema(st.base, st.default).issues)
          : !(
              jsonKind === "JsonNull" ||
              (jsonKind === "DbNull" && st.nullable)
            );
      if (invalid)
        push("F004", `Default for '${name}.${fname}' mismatches type`, fname);
    }

    if (st.nullable && (st.isId || compoundIdMembers.has(fname)))
      push("F006", `ID '${name}.${fname}' cannot be nullable`, fname);

    if (st.isId && st.array)
      push("F007", `ID '${name}.${fname}' cannot be array`, fname);

    if (
      !st.isId &&
      (st.autoGenerate?.kind === "increment" || isGeneratorDefault(st.default))
    ) {
      errors.push(
        warn("F008", `Generated default on non-key '${name}.${fname}'`, {
          model: name,
          field: fname,
        })
      );
    }
  }

  const compoundIdCount = Object.keys(stateOf(model).compoundId ?? {}).length;
  const hasCompoundId = compoundIdCount > 0;

  if (idCount === 0 && !hasCompoundId && !viewFacts(model)) {
    if (!stateOf(model).readOnly) push("M001", `'${name}' needs an ID field`);
    else if (model["~"].withoutRowid)
      push("M001", `'${name}' needs an ID for withoutRowid()`);
  }

  if (idCount > 1 || (idCount > 0 && hasCompoundId) || compoundIdCount > 1)
    push("F002", `'${name}' has conflicting IDs`);

  for (const [col, fields] of columnToFields) {
    if (fields.length > 1)
      push(
        "F003",
        `Column '${col}' duplicated in '${name}': ${fields.join(", ")}`
      );
  }

  return errors;
}

/** I001: Index fields must exist. */
export function indexFieldsExist(
  _s: Schema,
  name: string,
  model: Model<any>
): SchemaValidationIssue[] {
  const errors: SchemaValidationIssue[] = [];
  const st = stateOf(model);
  const fields = new Set([
    ...Object.keys(st.scalars),
    ...(viewFacts(model)?.documents ?? []),
  ]);
  for (const idx of st.indexes) {
    for (const f of idx.fields) {
      if (!fields.has(f)) {
        errors.push(
          err("I001", `Index field '${f}' not in '${name}'`, {
            model: name,
            field: f,
          })
        );
      }
    }
  }
  return errors;
}

/** I002: Index names must be unique */
export function indexNameUnique(
  _s: Schema,
  name: string,
  model: Model<any>
): SchemaValidationIssue[] {
  const names = new Map<string, number>();
  const bump = (k: string) => names.set(k, (names.get(k) ?? 0) + 1);
  for (const idx of stateOf(model).indexes)
    if (idx.options.name) bump(idx.options.name);
  for (const { name: rawName } of model["~"].rawIndexes) bump(rawName);
  const errors: SchemaValidationIssue[] = [];
  for (const [iname, count] of names) {
    if (count > 1) {
      errors.push(
        err("I002", `Duplicate index '${iname}' in '${name}'`, { model: name })
      );
    }
  }
  return errors;
}

/** I003: Compound unique/id constraints must contain at least one field. */
export function compoundConstraintsNonEmpty(
  _s: Schema,
  name: string,
  model: Model<any>
): SchemaValidationIssue[] {
  const errors: SchemaValidationIssue[] = [];
  if (stateOf(model).compoundId && getCompoundIdFields(model).length === 0) {
    errors.push(err("I003", `Empty compound ID in '${name}'`, { model: name }));
  }
  for (const constraint of getCompoundUniques(model)) {
    if (constraint.fields.length === 0) {
      errors.push(
        err("I003", `Empty compound unique '${constraint.name}' in '${name}'`, {
          model: name,
        })
      );
    }
  }
  return errors;
}

const RESERVED_MEMBER_NAMES = {
  _count: "relation counts",
  _aggregate: "relation aggregates",
  _distance: "distance results",
  _score: "hybrid ranking scores",
  _relevance: "full-text relevance scores",
} as const;

/** F010: a model member never takes a reserved name. */
export function memberNamesAreNotReserved(
  _s: Schema,
  name: string,
  model: Model<any>
): SchemaValidationIssue[] {
  const shape = stateOf(model).shape;
  return Object.entries(RESERVED_MEMBER_NAMES)
    .filter(([reserved]) => Object.hasOwn(shape, reserved))
    .map(([reserved, output]) =>
      err(
        "F010",
        `'${name}.${reserved}' is reserved (${output}); rename and use .map("${reserved}")`,
        { model: name, field: reserved }
      )
    );
}

/** I006: one model-local public unique-where name has one meaning. */
export function publicSelectorNamesAreUnambiguous(
  _s: Schema,
  name: string,
  model: Model<any>
): SchemaValidationIssue[] {
  return getAmbiguousPublicSelectorNames(model).map((selector) =>
    err("I006", `Ambiguous selector '${selector}' in '${name}'`, {
      model: name,
    })
  );
}

/** I004: a fixed-decimal list is not a member of a key or an index. */
export function decimalListsAreNotKeyMembers(
  _s: Schema,
  name: string,
  model: Model<any>
): SchemaValidationIssue[] {
  const st = stateOf(model);
  const errors: SchemaValidationIssue[] = [];
  const check = (fields: readonly string[], position: string) => {
    for (const field of fields) {
      const sc = st.scalars[field];
      const s = sc && stateOf(sc);
      if (s?.type === "decimal" && s.array === true) {
        errors.push(
          err(
            "I004",
            `Decimal list '${name}.${field}' disallowed in ${position}`,
            { model: name, field }
          )
        );
      }
    }
  };
  for (const index of st.indexes) check(index.fields, "index");
  check(getCompoundIdFields(model), "compound ID");
  for (const c of getCompoundUniques(model))
    check(c.fields, `unique '${c.name}'`);
  return errors;
}

/** I005: GeoPoint has one portable physical index role and no key role. */
export function geoPointRolesArePortable(
  _s: Schema,
  name: string,
  model: Model<any>
): SchemaValidationIssue[] {
  const state = stateOf(model);
  const isPoint = (field: string): boolean => {
    const sc = state.scalars[field];
    return sc !== undefined && stateOf(sc).type === "point";
  };
  const issues: SchemaValidationIssue[] = [];
  const forbid = (field: string, where: string) =>
    issues.push(
      err("I005", `GeoPoint '${name}.${field}' cannot be ${where}`, {
        model: name,
        field,
      })
    );

  for (const [field, scalar] of getScalars(model)) {
    const s = stateOf(scalar);
    if (s.type === "point" && (s.isId || s.isUnique))
      forbid(field, "ID/unique");
  }
  for (const field of getCompoundIdFields(model))
    if (isPoint(field)) forbid(field, "in compound ID");
  for (const c of getCompoundUniques(model))
    for (const field of c.fields)
      if (isPoint(field)) forbid(field, `in unique '${c.name}'`);

  for (const index of state.indexes) {
    const pointFields = index.fields.filter(isPoint);
    const sc =
      pointFields.length === 1 ? state.scalars[pointFields[0]!] : undefined;
    const point = sc && stateOf(sc);
    const valid =
      index.fields.length === 1 &&
      pointFields.length === 1 &&
      point?.nullable === false &&
      index.options.type === "spatial" &&
      index.options.unique === undefined &&
      index.options.where === undefined;
    if (valid || (pointFields.length === 0 && index.options.type !== "spatial"))
      continue;
    const field = pointFields[0] ?? index.fields[0];
    issues.push(
      err(
        "I005",
        `Spatial index in '${name}' needs one non-null GeoPoint, non-unique, non-partial`,
        { model: name, ...(field ? { field } : {}) }
      )
    );
  }

  return issues;
}

export const modelRules = [
  modelHasFields,
  modelNameValid,
  modelNameNotReserved,
  modelMappedNameValid,
  validateFieldsSinglePass,
  indexFieldsExist,
  indexNameUnique,
  compoundConstraintsNonEmpty,
  publicSelectorNamesAreUnambiguous,
  memberNamesAreNotReserved,
  decimalListsAreNotKeyMembers,
  geoPointRolesArePortable,
  viewIsItsRead,
  autoViewIndexed,
];
