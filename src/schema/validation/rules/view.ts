// View rules (W001-W004): a view is its read of its source, and nothing else.

import { MAX_SCHEMA_IDENTIFIER_BYTES } from "../../identifier";
import { getTableName, type Model } from "../../model";
import { stateOf } from "../../record";
import type { AnyRelation } from "../../relation";
import type { Scalar } from "../../scalars/base";
import { autoViewBodyName } from "../../view/auto-names";
import { viewFacts } from "../../view/facts";
import { err, warn } from "../error";
import type {
  Schema,
  SchemaValidationIssue,
  ValidationContext,
} from "../types";

/** Whether every member of `declared` is `source`'s own, under the same name. */
function sameMembers(
  declared: Record<string, unknown> | undefined,
  source: Record<string, unknown> | undefined
): boolean {
  return Object.keys(declared ?? {}).every(
    (name) => declared?.[name] === source?.[name]
  );
}

export function viewIsItsRead(
  _schema: Schema,
  model: string,
  view: Model<any>,
  ctx: ValidationContext
): SchemaValidationIssue[] {
  const facts = viewFacts(view);
  if (!facts) return [];
  const state = stateOf(view);
  const source = stateOf(facts.source);
  const derived = facts.aggregated ?? source;
  const refused: [code: string, what: string][] = [];
  if (!ctx.modelToName.has(facts.source))
    refused.push(["W001", "reads unregistered source"]);
  if (
    !(
      sameMembers(state.scalars, derived.scalars) &&
      Object.keys(state.scalars).every((name) =>
        facts.columns.includes(name)
      ) &&
      sameMembers(state.compoundId, derived.compoundId) &&
      sameMembers(
        state.compoundUniques,
        facts.aggregated ? undefined : source.compoundUniques
      )
    ) ||
    view["~"].rawIndexes.length > 0 ||
    view["~"].withoutRowid ||
    state.omit
  )
    refused.push(["W002", "declares extra fields, keys, raw indexes, or omit"]);
  if (state.readOnly) refused.push(["W002", "cannot be declared external"]);
  if (state.indexes.length > 0 && !facts.materialized)
    refused.push(["W002", "needs .materialized() for indexes"]);
  if (state.indexes.some((index) => index.options.unique))
    refused.push(["W002", "disallows unique index"]);
  const indexedDocument = state.indexes
    .flatMap((index) => index.fields)
    .find((field) => facts.documents.includes(field));
  if (indexedDocument !== undefined)
    refused.push(["W002", `cannot index JSON '${indexedDocument}'`]);
  if (!sameMembers(state.relations, source.relations))
    refused.push(["W003", "cannot declare relation"]);
  const columns = new Set(
    Object.entries(state.scalars as Record<string, Scalar>).map(
      ([field, scalar]) => stateOf(scalar).columnName ?? field
    )
  );
  const twice = facts.documents.find((document) => columns.has(document));
  if (twice !== undefined) refused.push(["W004", `collides '${twice}'`]);
  const repeated = facts.columns.find(
    (column, at) => facts.columns.indexOf(column) !== at
  );
  if (repeated !== undefined)
    refused.push(["W004", `duplicates '${repeated}'`]);
  const unnamed = facts.columns.find((column) => !(column in derived.scalars));
  if (unnamed !== undefined)
    refused.push([
      "W004",
      `'${unnamed}' > ${MAX_SCHEMA_IDENTIFIER_BYTES} bytes`,
    ]);
  if (facts.refresh === "auto") {
    const body = autoViewBodyName(getTableName(view, model));
    for (const [other, otherName] of ctx.modelToName) {
      if (other !== view && getTableName(other, otherName) === body) {
        refused.push(["W004", `body '${body}' collides '${otherName}'`]);
        break;
      }
    }
  }
  return refused.map(([code, what]) =>
    err(code, `View '${model}' ${what}`, { model })
  );
}

export function autoViewIndexed(
  _schema: Schema,
  model: string,
  view: Model<any>,
  _ctx: ValidationContext
): SchemaValidationIssue[] {
  const facts = viewFacts(view);
  if (facts?.refresh !== "auto" || facts.aggregated === undefined) return [];
  const { by } = facts.aggregated;
  const state = stateOf(facts.source);
  const scalars: Record<string, Scalar> = state.scalars;
  const scalarNames = Object.keys(scalars);
  const keys = (record: Record<string, { entries: object }> | undefined) =>
    Object.values(record ?? {}).map((key) => Object.keys(key.entries));
  const relations: Record<string, AnyRelation> = state.relations;
  const leading: (readonly string[])[] = [
    scalarNames.filter((field) => stateOf(scalars[field]!).isId),
    ...scalarNames
      .filter((field) => stateOf(scalars[field]!).isUnique)
      .map((field) => [field]),
    ...keys(state.compoundId),
    ...keys(state.compoundUniques),
    ...state.indexes
      .filter((index) => !index.options.where)
      .map((index) => index.fields),
    ...Object.values(relations).map(
      (relation) => stateOf(relation).foreignKey?.fields ?? []
    ),
  ];
  if (
    leading.some(
      (fields) =>
        fields.length >= by.length &&
        by.every((field) => fields.slice(0, by.length).includes(field))
    )
  )
    return [];
  const partial = leading.some(
    (fields) => fields.length > 0 && by.includes(fields[0]!)
  );
  return [
    warn(
      "W006",
      `Auto view '${model}' [${by.join(", ")}] unindexed (${partial ? "prefix" : "full"} scan)`,
      { model, repair: `Add .index(${JSON.stringify(by)})` }
    ),
  ];
}
