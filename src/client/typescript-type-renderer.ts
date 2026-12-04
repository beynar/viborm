import { COUNT_RESULT_KEY } from "@adapters/shared/result-parsing";
import { QueryEngineError } from "@errors";
import {
  type AggregateLeaf,
  classifyAggregateLeaf,
} from "@query-engine/result/result-aggregate-leaf";
import { classifyResultColumn } from "@query-engine/result/result-column";
import { buildExpectedResultShape } from "@query-engine/result/result-shape";
import type {
  ExpectedAggregateResultShape,
  ExpectedPolymorphicResultShape,
  ExpectedRelationResultShape,
  ExpectedResultShape,
  Operation,
} from "@query-engine/types";
import { type AnyModel, Model } from "@schema/model";
import {
  type AnyRelation,
  isVariantRelationState,
  slotMayBeEmpty,
} from "@schema/relation";
import type { Scalar, ScalarType } from "@schema/scalars";
import type { ResolvedRelationIndex } from "@schema/validation/relation-resolution";
import { type ViewFacts, viewFacts } from "@schema/view/facts";
import type { Operations, Schema } from "./types";

type TypeNode =
  | { readonly k: "a"; readonly v: string }
  | { readonly k: "r"; readonly e: TypeNode; readonly ro: boolean }
  | { readonly k: "o"; readonly f: readonly TypeField[] }
  | { readonly k: "u"; readonly m: readonly TypeNode[] };

interface TypeField {
  readonly n: string;
  readonly t: TypeNode;
  readonly ro?: true;
  readonly op?: true;
}

type AliasDeclaration = { readonly n: string; t: TypeNode };

const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const atom = (v: string): TypeNode => ({ k: "a", v });
const NULL_TYPE = atom("null");
const NUM_TYPE = atom("number");
const arrayOf = (e: TypeNode, ro = false): TypeNode => ({ k: "r", e, ro });
const objectOf = (f: readonly TypeField[]): TypeNode => ({ k: "o", f });

const need = <T>(v: T | undefined, what: string): T => {
  if (v) return v;
  throw new QueryEngineError(`Missing ${what}.`);
};

function unionOf(...nodes: readonly TypeNode[]): TypeNode {
  const members: TypeNode[] = [];
  const seen = new Set<string>();
  for (const node of nodes) {
    for (const c of node.k === "u" ? node.m : [node]) {
      const id = renderType(c, 0);
      if (seen.has(id)) continue;
      seen.add(id);
      members.push(c);
    }
  }
  return members.length === 0
    ? atom("never")
    : members.length === 1
      ? members[0]!
      : { k: "u", m: members };
}

function renderPropertyName(name: string): string {
  return IDENTIFIER.test(name) ? name : JSON.stringify(name);
}

const indent = (depth: number): string => "  ".repeat(depth);

function renderType(node: TypeNode, depth: number): string {
  switch (node.k) {
    case "a":
      return node.v;
    case "r":
      return `${node.ro ? "ReadonlyArray" : "Array"}<${renderType(node.e, depth)}>`;
    case "u":
      return node.m.map((m) => renderType(m, depth)).join(" | ");
    case "o": {
      if (node.f.length === 0) return "{}";
      const pad = indent(depth + 1);
      const fields = node.f.map(
        (f) =>
          `${pad}${f.ro ? "readonly " : ""}${renderPropertyName(f.n)}${f.op ? "?" : ""}: ${renderType(f.t, depth + 1)};`
      );
      return `{\n${fields.join("\n")}\n${indent(depth)}}`;
    }
    default:
      throw new QueryEngineError("Unknown renderer node.");
  }
}

function enumType(scalar: Scalar): TypeNode {
  const values = Reflect.get(scalar["~"].state.base, "values");
  if (!(Array.isArray(values) && values.every((v) => typeof v === "string")))
    throw new QueryEngineError("Invalid enum values.");
  return unionOf(...values.map((v) => atom(JSON.stringify(v))));
}

const SCALAR_ATOMS: Readonly<
  Record<Exclude<ScalarType, "vector" | "point" | "enum">, string>
> = Object.freeze({
  string: "string",
  time: "string",
  int: "number",
  number: "number",
  decimal: 'import("viborm").Decimal',
  boolean: "boolean",
  datetime: "Date",
  date: "Date",
  bigint: "bigint",
  json: "unknown",
  blob: "Uint8Array",
});

function scalarType(scalar: Scalar): TypeNode {
  const state = scalar["~"].state;
  let value: TypeNode;
  if (Object.hasOwn(SCALAR_ATOMS, state.type)) {
    value = atom(SCALAR_ATOMS[state.type as keyof typeof SCALAR_ATOMS]);
  } else if (state.type === "vector") {
    value = arrayOf(NUM_TYPE);
  } else if (state.type === "point") {
    value = objectOf([
      { n: "longitude", t: NUM_TYPE },
      { n: "latitude", t: NUM_TYPE },
    ]);
  } else if (state.type === "enum") {
    value = enumType(scalar);
  } else {
    throw new QueryEngineError("Unsupported renderer scalar.");
  }
  if (state.array) value = arrayOf(value);
  return state.nullable ? unionOf(value, NULL_TYPE) : value;
}

const periodType = (scalar: Scalar): TypeNode =>
  scalar["~"].state.nullable
    ? unionOf(atom("string"), NULL_TYPE)
    : atom("string");

function aggregateLeafType(leaf: AggregateLeaf): TypeNode {
  switch (leaf.kind) {
    case "count":
    case "number":
      return leaf.nullable ? unionOf(NUM_TYPE, NULL_TYPE) : NUM_TYPE;
    case "scalar":
    case "widenedSum":
      return unionOf(scalarType(leaf.scalar), NULL_TYPE);
    case "unknown":
      throw new QueryEngineError("Unknown aggregate field.");
    default:
      throw new QueryEngineError("Unknown aggregate leaf.");
  }
}

function aggregateType(
  model: AnyModel,
  name: "_count" | "_avg" | "_sum" | "_min" | "_max",
  expected: ExpectedAggregateResultShape | undefined
): TypeNode {
  if (name === "_count" && expected?.fields === undefined) return NUM_TYPE;
  const fields = need(expected?.fields, `aggregate '${name}' shape`);
  return objectOf(
    [...fields].map((n) => ({
      n,
      t: aggregateLeafType(
        classifyAggregateLeaf(name, n, model["~"].state.scalars)
      ),
    }))
  );
}

function variantEnvelope(
  variants: readonly (readonly [string, TypeNode])[],
  many: boolean,
  optional: boolean
): TypeNode {
  const arms = variants.map(([tag, data]) =>
    objectOf([
      { n: "type", t: atom(JSON.stringify(tag)), ro: true },
      { n: "data", t: data, ro: true },
    ])
  );
  const member = arms.length === 0 ? atom("never") : unionOf(...arms);
  return many
    ? arrayOf(member, true)
    : optional
      ? unionOf(member, NULL_TYPE)
      : member;
}

function polymorphicType(
  expected: ExpectedPolymorphicResultShape,
  declarations: AliasDeclaration[]
): TypeNode {
  return variantEnvelope(
    [...expected.variants].map(([tag, v]) => [
      tag,
      rowType(v.model, v.shape, declarations),
    ]),
    expected.cardinality === "many",
    expected.optional
  );
}

const relationValue = (
  expected: ExpectedRelationResultShape,
  row: TypeNode
): TypeNode =>
  expected.cardinality === "many"
    ? arrayOf(row)
    : expected.optional
      ? unionOf(row, NULL_TYPE)
      : row;

function recursiveRowType(
  key: string,
  expected: ExpectedRelationResultShape,
  depth: number | false,
  declarations: AliasDeclaration[]
): TypeNode {
  const declaration: AliasDeclaration = {
    n: `VibORMRecursiveNode${declarations.length + 1}`,
    t: atom("never"),
  };
  declarations.push(declaration);
  const self = atom(declaration.n);
  declaration.t = objectOf([
    ...rowFields(expected.model, expected.shape, declarations),
    {
      n: key,
      t: relationValue(expected, self),
      ...(depth !== false && { op: true as const }),
    },
  ]);
  return self;
}

const rowType = (
  model: AnyModel,
  shape: ExpectedResultShape,
  declarations: AliasDeclaration[]
): TypeNode => objectOf(rowFields(model, shape, declarations));

function rowFields(
  model: AnyModel,
  shape: ExpectedResultShape,
  declarations: AliasDeclaration[]
): TypeField[] {
  const fields: TypeField[] = [];
  for (const rawKey of shape.rawKeys) {
    const column = classifyResultColumn(model, rawKey, shape);
    switch (column.kind) {
      case "empty":
        break;
      case "distance":
        fields.push({
          n: "_distance",
          t:
            column.scalar?.["~"].state.type === "point" &&
            column.scalar["~"].state.nullable
              ? unionOf(NUM_TYPE, NULL_TYPE)
              : NUM_TYPE,
        });
        break;
      case "scalar":
        fields.push({
          n: column.key,
          t: shape.periods?.has(column.key)
            ? periodType(column.scalar)
            : scalarType(column.scalar),
        });
        break;
      case "relation": {
        const expected = need(
          column.expected,
          `relation '${column.key}' shape`
        );
        const relatedRow = expected.recurrence
          ? recursiveRowType(
              column.key,
              expected,
              expected.recurrence.depth,
              declarations
            )
          : rowType(expected.model, expected.shape, declarations);
        fields.push({ n: column.key, t: relationValue(expected, relatedRow) });
        break;
      }
      case "polymorphic":
        fields.push({
          n: column.key,
          t: polymorphicType(
            need(column.expected, `polymorphic '${column.key}' shape`),
            declarations
          ),
        });
        break;
      case "relationCounts":
        fields.push({
          n: "_count",
          t: objectOf(
            [...need(column.relations, "relation-count shape")].map((n) => ({
              n,
              t: NUM_TYPE,
            }))
          ),
        });
        break;
      case "relationAggregates":
        fields.push({
          n: "_aggregate",
          t: objectOf(
            [...column.relations].map(([n, expected]) => ({
              n,
              t: rowType(expected.model, expected.shape, declarations),
            }))
          ),
        });
        break;
      case "aggregate":
        fields.push({
          n: column.name,
          t: aggregateType(model, column.name, column.expected),
        });
        break;
      case "unknown":
        throw new QueryEngineError(`Unknown result column '${column.key}'.`);
      default:
        throw new QueryEngineError("Unknown result column.");
    }
  }
  return fields;
}

const countType = (shape: ExpectedResultShape): TypeNode =>
  shape.rawKeys.length === 1 && shape.rawKeys[0] === COUNT_RESULT_KEY
    ? NUM_TYPE
    : objectOf(shape.rawKeys.map((n) => ({ n, t: NUM_TYPE })));

const renderDeclarations = (
  declarations: readonly AliasDeclaration[]
): string =>
  declarations.map(({ n, t }) => `type ${n} = ${renderType(t, 0)};`).join("\n");

export function operationResultType(
  model: AnyModel,
  publicOperation: Operations,
  engineOperation: Operation,
  args: Record<string, unknown>,
  index: ResolvedRelationIndex
): string {
  if (
    (publicOperation === "createMany" ||
      publicOperation === "updateMany" ||
      publicOperation === "deleteMany") &&
    engineOperation === publicOperation
  ) {
    return renderType(objectOf([{ n: "count", t: NUM_TYPE }]), 0);
  }

  const shape = need(
    buildExpectedResultShape(model, engineOperation, args, index),
    `result shape for '${publicOperation}'`
  );

  const declarations: AliasDeclaration[] = [];
  let value =
    shape.carrier === "existence"
      ? atom("boolean")
      : shape.carrier === "count"
        ? countType(shape)
        : rowType(model, shape, declarations);

  if (
    publicOperation === "findMany" ||
    publicOperation === "groupBy" ||
    engineOperation === "createManyAndReturn" ||
    engineOperation === "updateManyAndReturn" ||
    engineOperation === "deleteManyAndReturn"
  ) {
    value = arrayOf(value);
  } else if (
    publicOperation === "findFirst" ||
    publicOperation === "findUnique"
  ) {
    value = unionOf(value, NULL_TYPE);
  }
  return declarations.length === 0
    ? renderType(value, 0)
    : renderDeclarations([
        { n: "VibORMOperationResult", t: value },
        ...declarations,
      ]);
}

function settledModel(relation: AnyRelation, variant?: string): AnyModel {
  const target = relation["~"].settleTarget(variant);
  if (target instanceof Model) return target;
  throw new QueryEngineError("Relation target is not a model.");
}

function schemaModelReference(model: AnyModel): TypeNode {
  const modelName = need(model["~"].names.ts, "hydrated model name");
  return atom(`VibORMSchema[${JSON.stringify(modelName)}]`);
}

function schemaRelationType(
  model: AnyModel,
  fieldName: string,
  relation: AnyRelation,
  index: ResolvedRelationIndex
): TypeNode {
  const resolved = need(
    index.get(model)?.get(fieldName),
    `relation slot '${fieldName}'`
  );
  const state = relation["~"].state;
  const many = state.cardinality === "many";
  const optional = slotMayBeEmpty(resolved);
  if (isVariantRelationState(state)) {
    return variantEnvelope(
      Object.keys(state.target.entries).map((tag) => [
        tag,
        schemaModelReference(settledModel(relation, tag)),
      ]),
      many,
      optional
    );
  }
  const target = schemaModelReference(settledModel(relation));
  return many
    ? arrayOf(target)
    : optional
      ? unionOf(target, NULL_TYPE)
      : target;
}

/** A `findMany` payload on `model`, admitted as the client admits it. */
export type AdmitRead = (
  model: AnyModel,
  args: Readonly<Record<string, unknown>>
) => Record<string, unknown>;

function documentFields(
  facts: ViewFacts,
  admit: AdmitRead,
  index: ResolvedRelationIndex,
  declarations: AliasDeclaration[]
): TypeField[] {
  const sourceFacts = viewFacts(facts.source);
  const read = sourceFacts
    ? documentFields(sourceFacts, admit, index, declarations)
    : [];
  if (facts.documents.some((name) => !sourceFacts?.documents.includes(name)))
    read.push(
      ...rowFields(
        facts.source,
        need(
          buildExpectedResultShape(
            facts.source,
            "findMany",
            admit(facts.source, facts.query),
            index
          ),
          "view result shape"
        ),
        declarations
      )
    );
  return facts.documents.map((name) => read.find((f) => f.n === name)!);
}

function schemaModelType(
  model: AnyModel,
  index: ResolvedRelationIndex,
  admit: AdmitRead,
  declarations: AliasDeclaration[]
): TypeNode {
  const state = model["~"].state;
  const facts = viewFacts(model);
  const fields: TypeField[] = [];
  for (const fieldName of Object.keys(state.shape)) {
    const scalar = Object.hasOwn(state.scalars, fieldName)
      ? state.scalars[fieldName]
      : undefined;
    if (scalar) {
      fields.push({ n: fieldName, t: scalarType(scalar) });
      continue;
    }
    const relation = Object.hasOwn(state.relations, fieldName)
      ? state.relations[fieldName]
      : undefined;
    if (relation) {
      if (facts && !index.get(model)?.has(fieldName)) continue;
      fields.push({
        n: fieldName,
        t: schemaRelationType(model, fieldName, relation, index),
      });
      continue;
    }
    throw new QueryEngineError(
      `Model '${model["~"].names.ts ?? "model"}' has unknown field '${fieldName}'.`
    );
  }
  if (facts?.documents.length)
    fields.push(...documentFields(facts, admit, index, declarations));
  return objectOf(fields);
}

export function schemaType(
  schema: Schema,
  index: ResolvedRelationIndex,
  admit: AdmitRead
): string {
  const declarations: AliasDeclaration[] = [];
  const models = Object.entries(schema).map(([n, model]) => ({
    n,
    t: schemaModelType(model, index, admit, declarations),
  }));
  return renderDeclarations([
    { n: "VibORMSchema", t: objectOf(models) },
    ...declarations,
  ]);
}
