// The variant-storage subowner.
//
// It owns the PHYSICAL half of a variant carrier: the row-held `(type, id)`
// column pair and its portable-identity restriction, the per-variant member
// junction names and topologies, and the schema-wide reservation set every
// generated name is checked against. Pairing, inverse cardinality, and
// uniqueness are the relation resolver's; this module never discovers an
// inverse and never decides a topology.
//
// The mandatory relation-definition gate is its only caller.

import { sameDecimalDescriptor } from "@validation/primitives/decimal-codec";
import { isValidSchemaIdentifier } from "../../identifier";
import { getModelKeyCatalog, type Model } from "../../model";
import { stateOf } from "../../record";
import { automaticForeignKeyIndexName } from "../../relation/helpers";
import {
  type ResolvedJunctionTopology,
  resolveJunctionTopology,
  resolveVariantMemberNames,
  type VariantMemberNames,
} from "../../relation/junction-topology";
import type { VariantJunctionOverride } from "../../relation/types";
import { string } from "../../scalars";
import type { Scalar } from "../../scalars/base";
import { relErr, thrownAsError } from "../error";
import type { ResolvedVariantRowStorage } from "../relation-resolution";
import type {
  Schema,
  SchemaValidationIssue,
  ValidationContext,
} from "../types";
import { getScalars } from "./model-members";

const PORTABLE_ID_TYPES = new Set(["string", "int", "bigint", "decimal"]);

// =============================================================================
// SCHEMA-WIDE PHYSICAL NAME RESERVATIONS
// =============================================================================

export interface StoredReferenceFact {
  readonly o: Model<any>;
  readonly f: readonly string[];
  readonly u: boolean;
}

export function collectReservedPhysicalNames(
  schema: Schema,
  ctx: ValidationContext,
  junctionNames: readonly string[],
  storedReferences: readonly StoredReferenceFact[]
): Set<string> {
  const reserved = new Set<string>(junctionNames);
  for (const [candidateName, candidate] of schema) {
    const state = stateOf(candidate);
    const tableName = state.tableName ?? candidateName;
    const col = (f: string) => {
      const sc = state.scalars[f];
      return sc ? (stateOf(sc).columnName ?? f) : f;
    };
    const pkCols: string[] = [];
    const covering: string[][] = [pkCols];
    const emitted = new Set<string>();
    for (const index of state.indexes) {
      const idxName =
        index.options.name ?? `${tableName}_${index.fields.join("_")}_idx`;
      reserved.add(idxName);
      emitted.add(idxName);
      if (!index.options.where) covering.push(index.fields.map(col));
    }
    for (const index of candidate["~"].rawIndexes) reserved.add(index.name);
    let hasPk = Boolean(state.compoundId);
    for (const [field, scalar] of getScalars(candidate)) {
      const s = stateOf(scalar);
      const c = s.columnName ?? field;
      if (s.isId) {
        hasPk = true;
        pkCols.push(c);
      } else if (s.isUnique) {
        reserved.add(`${tableName}_${c}_key`);
      }
      if (s.isUnique) covering.push([c]);
    }
    if (hasPk) reserved.add(`${tableName}_pkey`);
    const [compoundId] = Object.values(
      (state.compoundId ?? {}) as Record<
        string,
        { entries: Record<string, unknown> }
      >
    );
    if (compoundId) pkCols.push(...Object.keys(compoundId.entries).map(col));
    for (const [name, c] of Object.entries(
      (state.compoundUniques ?? {}) as Record<
        string,
        { entries?: Record<string, unknown> } | undefined
      >
    )) {
      reserved.add(`${tableName}_${name}_key`);
      if (c?.entries) covering.push(Object.keys(c.entries).map(col));
    }
    const own = storedReferences.filter((fact) => fact.o === candidate);
    for (const fact of own) if (fact.u) covering.push(fact.f.map(col));
    for (const fact of own) {
      if (fact.u) continue;
      const fkCols = fact.f.map(col);
      if (covering.some((cols) => fkCols.every((c, i) => cols[i] === c)))
        continue;
      const name = automaticForeignKeyIndexName(tableName, fkCols, emitted);
      if (name === undefined) continue;
      emitted.add(name);
      reserved.add(name);
    }
  }
  for (const tableName of ctx.tableToModels.keys()) reserved.add(tableName);
  return reserved;
}

// =============================================================================
// ROW-HELD VARIANT STORAGE
// =============================================================================

export function checkVariantRowStorage(
  modelName: string,
  ownerTable: string,
  relationName: string,
  optional: boolean,
  members: readonly (readonly [string, Model<any>])[],
  reservedColumns: Set<string>,
  reservedIndexes: Set<string>,
  indexNameCounts: ReadonlyMap<string, number>
): readonly [
  ResolvedVariantRowStorage | undefined,
  ReadonlyMap<string, string>,
  SchemaValidationIssue[],
] {
  const issues: SchemaValidationIssue[] = [];
  const fail = (code: string, msg: string, repair: string) =>
    issues.push(relErr(code, modelName, relationName, msg, repair));
  const typeColumnName = `${relationName}_type`;
  const idColumnName = `${relationName}_id`;
  const indexName = variantRowIndexName(ownerTable, relationName);
  const namesValid =
    [typeColumnName, idColumnName, indexName].every(isValidSchemaIdentifier) &&
    !reservedColumns.has(typeColumnName) &&
    !reservedColumns.has(idColumnName) &&
    !reservedIndexes.has(indexName) &&
    indexNameCounts.get(indexName)! === 1;
  if (!namesValid) {
    fail(
      "P008",
      `'${modelName}.${relationName}' storage name invalid/collision`,
      `Rename '${relationName}' or table`
    );
  }
  reservedColumns.add(typeColumnName).add(idColumnName);
  reservedIndexes.add(indexName);

  const referencedFields = new Map<string, string>();
  const keys: (readonly [Model<any>, string, Scalar])[] = [];
  for (const [variant, target] of members) {
    const pk = singlePrimaryKey(target);
    if (!pk) {
      fail(
        "P009",
        `Variant '${variant}' of '${modelName}.${relationName}' needs scalar ID`,
        `Add .id() on '${variant}'`
      );
      continue;
    }
    referencedFields.set(variant, pk[0]);
    keys.push([target, pk[0], pk[1]]);
  }

  const head = keys[0];
  const portable =
    head !== undefined &&
    keys.every((key) => hasCompatibleVariantIdentity(head[2], key[2]));
  if (keys.length > 0 && !portable) {
    fail(
      "P002",
      `Variants of '${modelName}.${relationName}' need matching IDs`,
      "Align variant ID types"
    );
  }

  return [
    namesValid && portable && referencedFields.size === members.length && head
      ? {
          typeColumn: {
            name: typeColumnName,
            scalar: string(),
            nullable: optional,
          },
          idColumn: {
            name: idColumnName,
            scalar: head[2],
            nullable: optional,
            reference: { model: head[0], field: head[1] },
          },
          indexName,
        }
      : undefined,
    referencedFields,
    issues,
  ];
}

function hasCompatibleVariantIdentity(
  first: Scalar,
  candidate: Scalar
): boolean {
  const fs = stateOf(first);
  const cs = stateOf(candidate);
  if (
    !PORTABLE_ID_TYPES.has(cs.type) ||
    cs.array === true ||
    candidate["~"].nativeType !== undefined ||
    cs.type !== fs.type
  )
    return false;
  return (
    cs.type !== "decimal" ||
    (fs.decimal !== undefined &&
      cs.decimal !== undefined &&
      sameDecimalDescriptor(cs.decimal, fs.decimal))
  );
}

/** The generated composite index name of one row-held carrier. */
export function variantRowIndexName(
  ownerTable: string,
  relationName: string
): string {
  return `${ownerTable}_${relationName}_poly_idx`;
}

function singlePrimaryKey(
  model: Model<any>
): readonly [string, Scalar] | undefined {
  const cid = stateOf(model).compoundId;
  if (cid && Object.keys(cid).length > 0) return undefined;
  const primaryKeys = getScalars(model).filter(([, s]) => stateOf(s).isId);
  return primaryKeys.length === 1 ? primaryKeys[0] : undefined;
}

// =============================================================================
// MEMBER JUNCTION STORAGE
// =============================================================================

export type VariantMemberInput = readonly [
  variant: string,
  target: Model<any>,
  targetName: string,
  junction: VariantJunctionOverride | undefined,
];

function memberNamesAndTopology(
  model: Model<any>,
  modelName: string,
  ownerTable: string,
  relationName: string,
  [variant, target, targetName, junction]: VariantMemberInput,
  ownerRowKey: readonly string[],
  targetRowKey: readonly string[],
  pairName: string | undefined
): readonly [VariantMemberNames, () => ResolvedJunctionTopology] {
  const names = resolveVariantMemberNames({
    ownerTableName: ownerTable,
    ownerModelName: modelName,
    relationField: relationName,
    publicType: variant,
    ownerRowKeyIsCompound: ownerRowKey.length > 1,
    targetRowKeyIsCompound: targetRowKey.length > 1,
    junction,
  });
  return [
    names,
    () =>
      resolveJunctionTopology({
        table: names.table,
        source: {
          model,
          modelName,
          rowKey: ownerRowKey,
          token: names.sourceToken,
        },
        target: {
          model: target,
          modelName: targetName,
          rowKey: targetRowKey,
          token: names.targetToken,
        },
        pairName,
      }),
  ];
}

const rowKeyOf = (model: Model<any>) =>
  getModelKeyCatalog(model).rowKey?.fields;

/** Per-variant member junctions: one fixed-target junction per variant. */
export function checkVariantMemberJunctions(
  modelName: string,
  model: Model<any>,
  ownerTable: string,
  relationName: string,
  members: readonly VariantMemberInput[],
  reservedColumns: ReadonlySet<string>,
  reservedIndexes: Set<string>,
  memberNameCounts: ReadonlyMap<string, number>
): readonly [
  ReadonlyMap<string, ResolvedJunctionTopology>,
  SchemaValidationIssue[],
] {
  const issues: SchemaValidationIssue[] = [];
  const fail = (code: string, msg: string, repair: string) =>
    issues.push(relErr(code, modelName, relationName, msg, repair));
  const topologies = new Map<string, ResolvedJunctionTopology>();
  const ownerRowKey = rowKeyOf(model);
  if (!ownerRowKey?.length) {
    fail(
      "P018",
      `'${modelName}.${relationName}' needs owner PK`,
      `Add primary key on '${modelName}'`
    );
    return [topologies, issues];
  }

  for (const member of members) {
    const [variant, target, targetName] = member;
    const targetRowKey = rowKeyOf(target);
    if (!targetRowKey?.length) {
      fail(
        "P009",
        `Variant '${variant}' of '${modelName}.${relationName}' needs PK`,
        `Add primary key on '${targetName}'`
      );
      continue;
    }
    const [names, build] = memberNamesAndTopology(
      model,
      modelName,
      ownerTable,
      relationName,
      member,
      ownerRowKey,
      targetRowKey,
      `${modelName}.${relationName}.${variant}`
    );
    const repair = `Set .through({ ${variant}: { table, source, target } })`;
    try {
      const topology = build();
      const revIdx = topology.reverseIndexName();
      const collision = [names.table, revIdx].find(
        (n) =>
          !isValidSchemaIdentifier(n) ||
          reservedColumns.has(n) ||
          reservedIndexes.has(n) ||
          memberNameCounts.get(n)! > 1
      );
      for (const n of [
        names.table,
        topology.foreignKeyName("source"),
        topology.foreignKeyName("target"),
        revIdx,
        topology.uniqueTargetName(),
      ])
        reservedIndexes.add(n);
      if (collision !== undefined) {
        fail(
          "P019",
          `Variant '${variant}' of '${modelName}.${relationName}' junction '${collision}' collides or invalid`,
          repair
        );
        continue;
      }
      topologies.set(variant, topology);
    } catch (error) {
      reservedIndexes.add(names.table);
      fail("P019", thrownAsError(error).message, repair);
    }
  }
  return [topologies, issues];
}

export function planVariantMemberNames(
  model: Model<any>,
  modelName: string,
  ownerTable: string,
  relationName: string,
  member: VariantMemberInput
): readonly string[] | undefined {
  const ownerRowKey = rowKeyOf(model);
  const targetRowKey = rowKeyOf(member[1]);
  if (!(ownerRowKey?.length && targetRowKey?.length)) return;
  const [names, build] = memberNamesAndTopology(
    model,
    modelName,
    ownerTable,
    relationName,
    member,
    ownerRowKey,
    targetRowKey,
    undefined
  );
  try {
    const topology = build();
    return [
      names.table,
      topology.foreignKeyName("source"),
      topology.foreignKeyName("target"),
      topology.reverseIndexName(),
    ];
  } catch {
    return [names.table];
  }
}
