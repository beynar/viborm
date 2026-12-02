import { selectManagedSnapshot } from "./target";
/**
 * Model-to-SchemaSnapshot Serializer
 *
 * Converts VibORM model definitions into a database-agnostic SchemaSnapshot
 * that can be compared with the current database state.
 *
 * Database-specific logic is delegated to the MigrationDriver:
 * - Type mapping (mapScalarType)
 * - Default expressions (getDefaultExpression)
 * - Enum handling (capabilities.supportsNativeEnums, getEnumColumnType)
 */

import type { Dialect } from "../drivers/types";
import {
  MigrationError,
  UnsupportedOperationError,
  VibORMErrorCode,
} from "../errors";
import { hydrateSchemaNames } from "../schema/hydration";
import { lightModels } from "../schema/json/light";
import {
  type AnyModel,
  getModelKeyCatalog,
  getTableName as getModelTableName,
  isTotalIndex,
  type ModelState,
} from "../schema/model";
import type { RelationSlot } from "../schema/relation";
import { automaticForeignKeyIndexName } from "../schema/relation/helpers";
import type { Scalar } from "../schema/scalars/base";
import { sqliteDateTimePhysicalForm } from "../schema/scalars/datetime/physical";
import {
  describeDecimalProviderLimitRefusal,
  findDecimalProviderLimitRefusal,
} from "../schema/scalars/decimal/provider-limits";
import { idDomainOf } from "../schema/validation/id-domains";
import {
  foreignKeyOnDelete,
  junctionOnDelete,
  type ResolvedRelationEdge,
  type ResolvedRelationIndex,
  type ResolvedVariantJunctionEdge,
  type ResolvedVariantJunctionMember,
  type ResolvedVariantRowEdge,
  resolvedEdges,
} from "../schema/validation/relation-resolution";
import { resolveSchemaOrThrow } from "../schema/validation/validator";
import { heldField, viewFacts } from "../schema/view/facts";
import type { MigrationDriver } from "./drivers";
import { declaredRawIndex, RAW_INDEX_TEMPLATE_KEY } from "./raw-index";
import type {
  AutoViewStorage,
  ColumnDef,
  EnumDef,
  ForeignKeyDef,
  IndexDef,
  PolymorphicSnapshotStorage,
  PolymorphicToManySnapshotMember,
  PolymorphicToOneSnapshotMember,
  PolymorphicToOneStorageRegistryEntry,
  PrimaryKeyDef,
  SchemaSnapshot,
  TableDef,
  UniqueConstraintDef,
  ViewDef,
} from "./types";
import { viewDefinition, viewSourceReads } from "./view-definition";

// =============================================================================
// SERIALIZER
// =============================================================================

export interface SerializeOptions {
  migrationDriver: MigrationDriver;
}

/** Translate the shared pure refusal into the migration boundary's error. */
export function assertMigrationDecimalDomainsFitProvider(
  models: Record<string, AnyModel>,
  dialect: Dialect
): void {
  const refusal = findDecimalProviderLimitRefusal(models, dialect);
  if (refusal === undefined) return;
  throw new MigrationError(
    describeDecimalProviderLimitRefusal(refusal),
    VibORMErrorCode.MIGRATION_INVALID_STATE
  );
}

/** One model's edges, bucketed at their anchors in declaration order. */
interface ModelEdges {
  readonly variants: ResolvedVariantEdgeRef[];
  readonly foreignKeys: ResolvedForeignKeyEdge[];
}

type ResolvedVariantEdgeRef =
  | ResolvedVariantRowEdge
  | ResolvedVariantJunctionEdge;
type ResolvedForeignKeyEdge = Extract<
  ResolvedRelationEdge,
  { kind: "foreignKey" }
>;
type ResolvedJunctionEdge = Extract<ResolvedRelationEdge, { kind: "junction" }>;

/**
 * Stage the ONE derived edge iterator into the two emission buckets the
 * serializer already had (D4): per-model variant storage and foreign keys for
 * the model phase, and ordinary junctions for the phase that follows it.
 *
 * `resolvedEdges` yields each edge exactly once, at its canonical anchor, in
 * schema/model/field order — which is the order both phases already walked. No
 * topology is stored here and none is re-expanded (§11.5.9).
 */
function stageEdges(index: ResolvedRelationIndex): {
  readonly byModel: ReadonlyMap<AnyModel, ModelEdges>;
  readonly junctions: readonly ResolvedJunctionEdge[];
} {
  const byModel = new Map<AnyModel, ModelEdges>();
  const junctions: ResolvedJunctionEdge[] = [];
  const bucket = (model: AnyModel): ModelEdges => {
    const held = byModel.get(model);
    if (held) return held;
    const created: ModelEdges = { variants: [], foreignKeys: [] };
    byModel.set(model, created);
    return created;
  };
  for (const edge of resolvedEdges(index)) {
    if (edge.kind === "junction") {
      // A declared model's table is that model's: the loop over models owns it,
      // and each side's foreign key arrives as its own edge below.
      if (!edge.topology.declared) junctions.push(edge);
      continue;
    }
    if (edge.kind === "foreignKey") {
      bucket(edge.owner.source).foreignKeys.push(edge);
      continue;
    }
    bucket(edge.carrier.source).variants.push(edge);
  }
  return { byModel, junctions };
}

/** `(model, field)` is the whole contextual identity of a slot. */
function isSlot(one: RelationSlot, other: RelationSlot): boolean {
  return one.source === other.source && one.field === other.field;
}

/** The endpoint an ordinary edge reaches FROM the given one. */
function partnerOf(
  edge: ResolvedForeignKeyEdge | ResolvedJunctionEdge,
  from: RelationSlot
): RelationSlot {
  const [first, second] = edge.endpoints;
  return isSlot(first, from) ? second : first;
}

/**
 * An index declared with `.index()` on a table or a materialized view, named
 * after the relation unless it names itself. `.map()` renames a column, so
 * the DDL names the column and not the TypeScript field, as the compound
 * uniques and the foreign-key columns do.
 */
function declaredIndex(
  model: AnyModel,
  relation: string,
  index: ModelState["indexes"][number]
): IndexDef {
  return {
    name: index.options.name || `${relation}_${index.fields.join("_")}_idx`,
    columns: index.fields.map((field) => model["~"].getFieldName(field).sql),
    unique: index.options.unique ?? false,
    type: index.options.type,
    where: index.options.where,
  };
}

/**
 * A materialized view's indexes: a unique one for each key the view derives
 * from its source, named as a table's primary key and uniques are (each is
 * what `findUnique` can name, and one of them is what a concurrent refresh
 * needs), then each declared one. A view holds no constraint, so a key is an
 * index there.
 */
function materializedViewIndexes(view: AnyModel, name: string): IndexDef[] {
  const column = (field: string) => view["~"].getFieldName(field).sql;
  const keys = getModelKeyCatalog(view).addressableKeys.flatMap(
    (key): IndexDef[] =>
      key.fields.length === 0
        ? []
        : [
            {
              name:
                key.kind === "primary"
                  ? `${name}_pkey`
                  : `${name}_${key.name ?? column(key.fields[0]!)}_key`,
              columns: key.fields.map(column),
              unique: true,
            },
          ]
  );
  return [
    ...keys,
    ...view["~"].state.indexes.map((index) => declaredIndex(view, name, index)),
  ];
}

/**
 * How a view kept by triggers is stored: a table of its columns, keyed by
 * its key (its source's primary key in a view of rows, its grouped columns
 * in a view of groups), and what its triggers read of its source. A column
 * that holds its source's values (a selected or grouped field, a least or a
 * greatest value) is the source's column under the view's name, so a value
 * is stored as its source stores it (an enum in its own type); any other
 * (a count, a sum, an average) is its own scalar's. None takes a default.
 */
function autoViewStorage(
  view: AnyModel,
  name: string,
  columnOf: (
    model: AnyModel,
    tableName: string,
    fieldName: string,
    scalar: Scalar
  ) => ColumnDef
): AutoViewStorage {
  const facts = viewFacts(view)!;
  const { source, aggregated } = facts;
  const scalars: Record<string, Scalar> = view["~"].state.scalars;
  const sourceScalars: Record<string, Scalar> = source["~"].state.scalars;
  const sourceTable = source["~"].names.sql!;
  const columnName = (field: string) => view["~"].getFieldName(field).sql!;
  const columns = facts.columns
    .filter((field) => scalars[field] !== undefined)
    .map((field): ColumnDef => {
      const scalar = scalars[field]!;
      const held = heldField(facts, field);
      const stored =
        held === undefined
          ? columnOf(view, name, field, scalar)
          : columnOf(source, sourceTable, held, sourceScalars[held]!);
      const column = columnName(field);
      return {
        ...stored,
        name: column,
        // A CHECK naming the source's column names one the view's table
        // holds under another name (SQLite's enum).
        type:
          stored.name === column || !stored.type.includes("CHECK(")
            ? stored.type
            : columnOf(view, name, field, scalar).type,
        nullable: scalar["~"].state.nullable,
        default: undefined,
        autoIncrement: false,
      };
    });
  const key = aggregated
    ? aggregated.by
    : (getModelKeyCatalog(source).addressableKeys.find(
        (candidate) => candidate.kind === "primary"
      )?.fields ?? []);
  return {
    source: sourceTable,
    columns,
    key: key.map(columnName),
    sourceKey: key.map((field) => source["~"].getFieldName(field).sql!),
    grouped: aggregated !== undefined,
    reads: viewSourceReads(view),
  };
}

/**
 * Refuses a view kept by triggers whose stored column (key or indexed) is
 * narrowed relative to its source: MySQL keys or indexes a string column as
 * `VARCHAR(191)` where an unindexed source column is `TEXT`, so a longer
 * value written to the source would fail inside the trigger or initial fill.
 */
function refuseNarrowedColumns(
  view: string,
  model: AnyModel,
  storage: AutoViewStorage,
  tables: readonly TableDef[]
): void {
  const facts = viewFacts(model)!;
  const source = tables.find(({ name }) => name === storage.source);
  if (source === undefined) return;
  for (const field of facts.columns) {
    const held = heldField(facts, field);
    if (held === undefined) continue;
    const column = model["~"].getFieldName(field).sql;
    const sourceColumn = facts.source["~"].getFieldName(held).sql;
    const target = storage.columns.find(({ name }) => name === column);
    const read = source.columns.find(({ name }) => name === sourceColumn)?.type;
    if (read === undefined || target === undefined || target.type === read)
      continue;
    // Match a narrower source column (e.g. an indexed VARCHAR(191) FK) so a
    // later `.index()` on the view never hits a bare CREATE INDEX on TEXT.
    if (target.type.toUpperCase() === "TEXT") {
      target.type = read;
      continue;
    }
    if (!read.toUpperCase().includes("TEXT")) continue;
    throw new UnsupportedOperationError(
      `View '${view}' cannot be kept current by triggers: its column '${column}' would be stored as ${target.type}, narrower than its source's ${read}, and a longer value written to '${storage.source}' would be refused. Index '${sourceColumn}' on its source, which stores it there the same way.`,
      { meta: { model: view, feature: "auto view" } }
    );
  }
}

/**
 * Serializes a collection of VibORM models into a SchemaSnapshot
 */
export function serializeModels(
  models: Record<string, AnyModel>,
  options: SerializeOptions
): SchemaSnapshot {
  hydrateSchemaNames(models);
  assertMigrationDecimalDomainsFitProvider(
    models,
    options.migrationDriver.dialect
  );
  return serializeResolvedModels(
    models,
    options.migrationDriver,
    resolveSchemaOrThrow(models)
  );
}

/** Internal composition seam for a boundary that already owns resolution. */
export function serializeResolvedModels(
  models: Record<string, AnyModel>,
  migrationDriver: MigrationDriver,
  index: ResolvedRelationIndex
): SchemaSnapshot {
  const { byModel, junctions } = stageEdges(index);
  const tables: TableDef[] = [];
  const enums: EnumDef[] = [];
  const enumsSet = new Set<string>();
  const polymorphicStorage: PolymorphicSnapshotStorage[] = [];
  // One registry for EVERY junction-shaped table — polymorphic member
  // junctions (registered by the model loop below, model iteration order then
  // member declaration order) and ordinary many-to-many junctions (registered
  // by the walk that follows) — so the "one table name, one definition"
  // invariant covers both routes through the same map.
  const junctionTables = new Map<string, { def: TableDef; pairKey: string }>();
  // A view holds no table, column, key or foreign key: its definition, and a
  // materialized view its indexes.
  const views: ViewDef[] = [];
  // Each view kept by triggers, whose keepers are known once every table is.
  const autoViews: [ViewDef, AutoViewStorage, AnyModel][] = [];

  /**
   * The column of `model`'s scalar `fieldName` in its table `tableName`: a
   * table's, or the column a view kept by triggers stores the source's in.
   */
  const columnOf = (
    model: AnyModel,
    tableName: string,
    fieldName: string,
    scalar: Scalar
  ): ColumnDef => {
    const scalarState = scalar["~"].state;
    // Use model's nameRegistry for column name resolution (supports field reuse)
    const columnName = model["~"].getFieldName(fieldName).sql;

    // Handle enum types (only for databases that support native enums)
    let columnType: string;
    // The LIST representation is decided before enum identity is spelled. A
    // dialect with native arrays keeps both — `enumname[]` — while the others
    // store the list in the same container every other list uses, where an
    // element type has no expression at all: an inline `ENUM(...)` or a
    // `TEXT CHECK(col IN ...)` describes ONE member, so spelling it for a
    // list produces a column that refuses every value the field can hold.
    const spellsEnumColumn =
      scalarState.type === "enum" &&
      (scalarState.array !== true ||
        migrationDriver.capabilities.supportsNativeArrays);
    if (spellsEnumColumn) {
      const enumScalar = scalar as any;
      const enumValues = enumScalar.enumValues as string[] | undefined;

      if (migrationDriver.capabilities.supportsNativeEnums && enumValues) {
        // Use explicit enum name if provided, otherwise auto-generate
        const enumName =
          scalarState.enumName && migrationDriver.dialect === "postgresql"
            ? scalarState.enumName
            : migrationDriver.getEnumColumnType(
                tableName,
                columnName,
                enumValues
              );

        const previousEnum = enums.find((item) => item.name === enumName);
        if (
          previousEnum &&
          JSON.stringify(previousEnum.values) !== JSON.stringify(enumValues)
        )
          throw new MigrationError(
            `Enum type "${enumName}" is declared with incompatible values`,
            VibORMErrorCode.MIGRATION_INVALID_STATE
          );
        if (!enumsSet.has(enumName)) {
          enums.push({
            name: enumName,
            values: enumValues,
          });
          enumsSet.add(enumName);
        }
        columnType = scalarState.array ? `${enumName}[]` : enumName;
      } else {
        // Fall back to driver's default enum column type
        columnType = migrationDriver.getEnumColumnType(
          tableName,
          columnName,
          enumValues || []
        );
      }
    } else {
      // A foreign key's identifier domain is DERIVED from the key it
      // references, so it is read against the model through the same
      // resolved index this serialization is already built from.
      columnType = migrationDriver.mapScalarType(
        scalar,
        scalarState,
        idDomainOf(model, fieldName, index)
      );
    }

    const columnDef: ColumnDef = {
      name: columnName,
      type: columnType,
      nullable: scalarState.nullable,
      default: migrationDriver.getDefaultExpression(scalar, scalarState),
      autoIncrement: scalarState.autoGenerate?.kind === "increment",
      // Carried by REFERENCE off the resolved scalar, never rebuilt: the
      // frozen descriptor is the one source of truth, and the physical type
      // above is derived from it. On SQLite that type is `INTEGER` or `TEXT`
      // whatever the domain is, so without this the differ would see no
      // change when the domain moved.
      decimal: scalarState.decimal,
      geoPointEncoding:
        migrationDriver.dialect === "sqlite" && scalarState.type === "point"
          ? "binary64"
          : undefined,
      dateTime:
        migrationDriver.dialect === "sqlite" &&
        scalarState.type === "datetime" &&
        scalarState.array !== true
          ? sqliteDateTimePhysicalForm(scalar["~"].nativeType)
          : undefined,
    };

    return columnDef;
  };

  for (const [modelName, model] of Object.entries(models)) {
    // Every migration path states its schema here, so this is the one refusal.
    if (lightModels.has(model))
      throw new MigrationError(
        `Model "${modelName}" comes from a light schema document, which leaves out the indexes a migration keeps: a push or a migration of it would drop them. Introspect the database without \`light\` to migrate.`,
        VibORMErrorCode.MIGRATION_INVALID_STATE
      );
    const modelState = model["~"].state;
    const tableName =
      model["~"].names.sql || modelState.tableName || modelName.toLowerCase();
    if (viewFacts(model) !== undefined) {
      const definition = viewDefinition(model, {
        models,
        relations: index,
        migrationDriver,
      });
      // A view kept by triggers is a table keyed by the view's key: its
      // primary key is that key, and its other keys are unique indexes.
      const storage = definition.auto
        ? autoViewStorage(model, tableName, columnOf)
        : undefined;
      // Through the driver's own pass over a table's indexes, so a view's
      // index is named and typed as a table's would be.
      // Its columns go through it too, as a table's do: MySQL keys a string
      // column it indexes in a VARCHAR.
      const stored =
        definition.materialized || storage
          ? migrationDriver.finalizeTable({
              name: tableName,
              columns: storage?.columns ?? [],
              primaryKey: storage ? { columns: storage.key } : undefined,
              indexes: materializedViewIndexes(model, tableName).filter(
                (index) =>
                  index.columns.join("\u0000") !== storage?.key.join("\u0000")
              ),
              foreignKeys: [],
              uniqueConstraints: [],
            })
          : undefined;
      const indexes = stored?.indexes ?? [];
      if (storage && stored) storage.columns = stored.columns;
      const def: ViewDef = {
        name: tableName,
        hash: definition.hash,
        sql: definition.sql,
        dependsOn: [...definition.dependsOn],
        ...(definition.materialized ? { materialized: true } : {}),
        ...(indexes.length > 0 ? { indexes } : {}),
      };
      views.push(def);
      if (storage) autoViews.push([def, storage, model]);
      continue;
    }

    const columns: ColumnDef[] = [];
    const indexes: IndexDef[] = [];
    const foreignKeys: ForeignKeyDef[] = [];
    const uniqueConstraints: UniqueConstraintDef[] = [];
    const relationStorage: Record<
      string,
      PolymorphicToOneStorageRegistryEntry
    > = {};
    let primaryKey: PrimaryKeyDef | undefined;
    const pkColumns: string[] = [];

    // Process scalars
    for (const [fieldName, scalar] of Object.entries<Scalar>(
      modelState.scalars
    )) {
      const scalarState = scalar["~"].state;
      const columnDef = columnOf(model, tableName, fieldName, scalar);
      const columnName = columnDef.name;
      columns.push(columnDef);

      // Track primary key columns
      if (scalarState.isId) {
        pkColumns.push(columnName);
      }

      // Handle unique constraints on individual fields
      if (scalarState.isUnique && !scalarState.isId) {
        uniqueConstraints.push({
          name: `${tableName}_${columnName}_key`,
          columns: [columnName],
        });
      }
    }

    // Handle compound primary key
    if (modelState.compoundId) {
      const firstKey = Object.keys(modelState.compoundId)[0];
      const compoundIdSchema = firstKey
        ? modelState.compoundId[firstKey]
        : undefined;
      if (compoundIdSchema?.entries) {
        pkColumns.push(
          ...Object.keys(compoundIdSchema.entries).map(
            (field) => model["~"].getFieldName(field).sql
          )
        );
      }
    }

    // Set primary key. `WITHOUT ROWID` is SQLite's alone, and SQLite's
    // AUTOINCREMENT is a rowid's: the pair is refused here, before any
    // migration names the table, and never on a dialect that ignores it.
    const withoutRowid =
      model["~"].withoutRowid && migrationDriver.dialect === "sqlite";
    const incremented = columns.find((column) => column.autoIncrement);
    if (withoutRowid && incremented)
      throw new MigrationError(
        `"${modelName}" is declared withoutRowid, and its ID "${incremented.name}" uses .increment(): SQLite's AUTOINCREMENT needs a rowid`,
        VibORMErrorCode.INVALID_INPUT,
        { meta: { model: modelName, field: incremented.name } }
      );
    // A model without an ID (M001, refused by validation unless the caller
    // skipped it) has no key to cluster on: the option would be dropped.
    if (withoutRowid && pkColumns.length === 0)
      throw new MigrationError(
        `"${modelName}" is declared withoutRowid and has no ID: SQLite's WITHOUT ROWID needs a primary key`,
        VibORMErrorCode.INVALID_INPUT,
        { meta: { model: modelName } }
      );
    // F006 refuses a nullable key member on the validated path; this is the
    // one for `skipValidation`, which would publish a column every dialect
    // builds NOT NULL, so every later proof of the state would refuse it.
    const nullableKey = columns.find(
      (column) => column.nullable && pkColumns.includes(column.name)
    );
    if (nullableKey)
      throw new MigrationError(
        `"${modelName}.${nullableKey.name}" is nullable and a member of the ID: every database builds a primary-key column NOT NULL`,
        VibORMErrorCode.INVALID_INPUT,
        { meta: { model: modelName, field: nullableKey.name } }
      );
    if (pkColumns.length > 0) {
      primaryKey = {
        columns: pkColumns,
        name: `${tableName}_pkey`,
        ...(withoutRowid ? { withoutRowid: true as const } : {}),
      };
    }

    // Handle compound unique constraints
    const compoundUniques: ModelState["compoundUniques"] =
      modelState.compoundUniques;
    if (compoundUniques) {
      for (const [constraintName, schema] of Object.entries(compoundUniques)) {
        if (schema?.entries) {
          uniqueConstraints.push({
            name: `${tableName}_${constraintName}_key`,
            columns: Object.keys(schema.entries).map(
              (field) => model["~"].getFieldName(field).sql
            ),
          });
        }
      }
    }

    // Process indexes from model state. One resolution of the columns serves
    // both readers: the CREATE INDEX, and the foreign-key index's coverage
    // decision, which has to compare the same names or it emits a duplicate.
    const declaredIndexColumns: string[][] = [];
    for (const indexDef of modelState.indexes) {
      const declared = declaredIndex(model, tableName, indexDef);
      indexes.push(declared);
      if (isTotalIndex(declared)) {
        declaredIndexColumns.push(declared.columns);
      }
    }

    // A raw index is never a key and never covers a foreign key: its text may
    // index an expression of the columns it names, or not in their order. It is
    // listed before the foreign-key indexes so that an automatic one yields
    // its name to it. A dialect it has no text for has no such index.
    const templateKey = RAW_INDEX_TEMPLATE_KEY[migrationDriver.dialect];
    for (const rawIndex of model["~"].rawIndexes) {
      const template = templateKey && rawIndex.templates[templateKey];
      if (template === undefined) continue;
      // I002 sees explicit names only; an `.index()` without one takes its
      // name here, and two indexes under one name fail the second CREATE.
      if (indexes.some(({ name }) => name === rawIndex.name))
        throw new MigrationError(
          `The raw index "${modelName}.${rawIndex.name}" has the name of another index of "${modelName}": give one of them another name.`,
          VibORMErrorCode.INVALID_INPUT,
          { meta: { model: modelName, indexName: rawIndex.name } }
        );
      indexes.push(
        declaredRawIndex(
          modelName,
          rawIndex.name,
          template,
          migrationDriver.dialect,
          (field) =>
            Object.hasOwn(modelState.scalars, field)
              ? model["~"].getFieldName(field).sql
              : undefined
        )
      );
    }

    // Variant storage is relation-owned, so it never appears in the public
    // scalar map. The RESOLVED CARRIER EDGE is the single source for the
    // row-held private columns and index, the collection member junction
    // tables, and generated-file member history.
    const modelEdges = byModel.get(model) ?? { variants: [], foreignKeys: [] };
    for (const edge of modelEdges.variants) {
      if (edge.kind === "variantJunctionCarrier") {
        const members: PolymorphicToManySnapshotMember[] = [];
        for (const member of edge.members) {
          const memberDef = serializeMemberJunction(
            model,
            tableName,
            member,
            migrationDriver,
            index
          );
          // pairName is always set for a member junction: the resolved topology
          // is built exclusively by the gate, which passes
          // `${model}.${relation}.${publicType}` — already distinct from every
          // ordinary pairKey spelling.
          const pairKey = member.topology.pairName!;
          const existing = junctionTables.get(memberDef.name);
          if (
            existing &&
            (existing.pairKey !== pairKey ||
              JSON.stringify(existing.def) !== JSON.stringify(memberDef))
          ) {
            throw new Error(
              `Junction table "${memberDef.name}" is shared by multiple distinct relation pairs. ` +
                "Give each pair a distinct .name() or its own .through() table name."
            );
          }
          if (!existing) {
            junctionTables.set(memberDef.name, { def: memberDef, pairKey });
          }

          const memberTarget = member.topology.target.model;
          const targetModelName = memberTarget["~"].names.ts;
          members.push({
            publicType: member.variant,
            storedType: member.entry.storedValue,
            targetTable: getModelTableName(
              memberTarget,
              targetModelName?.toLowerCase() ?? "unknown"
            ),
            memberJunctionTable: member.topology.table,
            inverseCardinality: member.uniqueTarget ? "one" : "many",
          });
        }
        polymorphicStorage.push({
          ownerTable: tableName,
          relation: edge.carrier.field,
          kind: "toMany",
          members,
        });
        continue;
      }
      const storage = edge.storage;
      const typeScalarState = storage.typeColumn.scalar["~"].state;
      const idScalarState = storage.idColumn.scalar["~"].state;
      columns.push(
        {
          name: storage.typeColumn.name,
          type: migrationDriver.mapScalarType(
            storage.typeColumn.scalar,
            typeScalarState
          ),
          nullable: storage.typeColumn.nullable,
        },
        {
          name: storage.idColumn.name,
          // The carrier's id column holds every variant's KEY, and a key's
          // domain may be DERIVED, so the column names the key it stands in for
          // and that key is resolved against the index. Every variant agrees on
          // the answer or this storage does not exist (P002).
          type: migrationDriver.mapScalarType(
            storage.idColumn.scalar,
            idScalarState,
            storage.idColumn.reference === undefined
              ? undefined
              : idDomainOf(
                  storage.idColumn.reference.model,
                  storage.idColumn.reference.field,
                  index
                )
          ),
          nullable: storage.idColumn.nullable,
        }
      );
      indexes.push({
        name: storage.indexName,
        columns: [storage.typeColumn.name, storage.idColumn.name],
        unique: edge.uniqueTarget,
      });
      // The physical facts stay in the TableDef above where the structural
      // differ owns them; the registry annotates which of those parts are
      // relation-owned, keyed by the storage ref the metadata entry carries.
      relationStorage[storage.typeColumn.name] = {
        kind: "polymorphicToOne",
        typeColumn: storage.typeColumn.name,
        idColumn: storage.idColumn.name,
        index: storage.indexName,
      };

      const members: PolymorphicToOneSnapshotMember[] = [];
      for (const member of edge.members) {
        const targetModelName = member.targetModel["~"].names.ts;
        members.push({
          publicType: member.variant,
          storedType: member.entry.storedValue,
          targetTable: getModelTableName(
            member.targetModel,
            targetModelName?.toLowerCase() ?? "unknown"
          ),
        });
      }
      polymorphicStorage.push({
        ownerTable: tableName,
        relation: edge.carrier.field,
        kind: "toOne",
        storageRef: storage.typeColumn.name,
        members,
      });
    }

    // A UNIQUE foreign key gets a unique constraint at the bottom of the
    // relation loop, and that constraint is an index — so it covers the
    // foreign-key index exactly as a declared unique does. It is collected HERE,
    // before the loop, because `uniqueConstraints` grows INSIDE it: one model may
    // name the same columns from a plural and from a singular edge (legal, and
    // measured through `serializeModels`), and reading the half-built list made
    // the answer depend on which relation the schema happened to spell first —
    // `many` before `one` emitted the redundant index, `one` before `many` did
    // not. The condition mirrors the branch that pushes the constraint, so this
    // claims coverage only where the constraint follows.
    const oneToOneFkColumns: string[][] = [];
    for (const edge of modelEdges.foreignKeys) {
      if (!edge.unique) continue;
      oneToOneFkColumns.push(
        edge.reference.members.map(
          (member) => model["~"].getFieldName(member.foreignField).sql
        )
      );
    }

    // Process foreign keys. ONE edge per stored reference, at its OWNER, in the
    // owner's declaration order — the gate decided which endpoint stores the
    // reference, so there is no family label to test and no inverse to discover.
    for (const edge of modelEdges.foreignKeys) {
      const targetSlot = partnerOf(edge, edge.owner);
      const targetModel = targetSlot.source;
      const targetModelState = targetModel["~"].state;
      const targetTableName =
        targetModel["~"].names.sql ||
        targetModelState.tableName ||
        edge.owner.field.toLowerCase();

      // Resolve TS field names to actual column names (.map() support)
      const fkFields = edge.reference.members.map(
        (member) => member.foreignField
      );
      const fkColumns = fkFields.map(
        (field) => model["~"].getFieldName(field).sql
      );
      const referencedColumns = edge.reference.members.map(
        (member) => targetModel["~"].getFieldName(member.referencedField).sql
      );

      // Prisma parity: without an explicit .onDelete(), a stored reference whose
      // every local member is nullable defaults to SET NULL and a required one to
      // RESTRICT, so deletes behave identically across databases (MySQL checks
      // self-referencing FKs row-by-row where PG/SQLite validate at statement
      // end). The rule has one owner, `foreignKeyOnDelete`, which the engine's
      // referential requirement reads too.
      foreignKeys.push({
        name: `${tableName}_${fkColumns.join("_")}_fkey`,
        columns: fkColumns,
        referencedTable: targetTableName,
        referencedColumns,
        onDelete: foreignKeyOnDelete(edge),
        onUpdate: edge.reference.onUpdate ?? "noAction",
      });

      // The inverse of a plural stored reference is to-many: every include,
      // relation filter and nested-write locate reads this table through the FK
      // columns. MySQL/InnoDB indexes an FK constraint by itself;
      // PostgreSQL and SQLite do not, so serialize the index on every
      // dialect — one snapshot shape for the differ, and on MySQL the
      // explicit index takes the place of the implicit one. A UNIQUE FK
      // needs nothing here: the unique constraint below is its index.
      if (edge.unique) {
        // 1:1 FK must be unique at the DB level, or it degrades to N:1
        const fkKey = [...fkColumns].sort().join(",");
        const alreadyUnique =
          [...pkColumns].sort().join(",") === fkKey ||
          uniqueConstraints.some(
            (u) => [...u.columns].sort().join(",") === fkKey
          ) ||
          indexes.some(
            (i) =>
              i.unique &&
              isTotalIndex(i) &&
              [...i.columns].sort().join(",") === fkKey
          );
        if (!alreadyUnique) {
          uniqueConstraints.push({
            name: `${tableName}_${fkColumns.join("_")}_key`,
            columns: fkColumns,
          });
        }
        continue;
      }

      // The primary key, every unique constraint and every declared index
      // is backed by an index on all three dialects, and an index serves
      // any prefix of its columns — so a FK index over such a prefix
      // would only duplicate one the database already has.
      const coveringColumns = [
        pkColumns,
        ...uniqueConstraints.map((unique) => unique.columns),
        ...oneToOneFkColumns,
        ...declaredIndexColumns,
      ];
      const alreadyIndexed = coveringColumns.some((columns) =>
        fkColumns.every((column, position) => columns[position] === column)
      );
      if (alreadyIndexed) continue;
      // An index the schema declares over exactly these columns but
      // does not cover them — a partial index — auto-names itself the
      // way this one does, and a database keeps one index per name. So
      // the automatic index falls back on the name of the constraint it
      // serves. Only a schema that has no foreign-key index today can
      // take the fallback, so no database that already holds the index
      // is renamed into a drop and a create.
      //
      // A schema may of course have spent BOTH names on indexes of its
      // own — `.index([...], { name: "<table>_<cols>_fkey_idx" })` is
      // legal. Then this index has no name left to take, and pushing it
      // anyway put two entries under one name into the snapshot: the
      // differ emitted two `CREATE INDEX` and the second failed the
      // whole push (measured on better-sqlite3: `index
      // zz_fb_kid_ownerId_fkey_idx already exists`). The index is a read
      // optimization, not a correctness requirement, so it yields to the
      // names the schema declared.
      const name = automaticForeignKeyIndexName(
        tableName,
        fkColumns,
        new Set(indexes.map((index) => index.name))
      );
      if (name !== undefined) {
        indexes.push({ name, columns: fkColumns, unique: false });
      }
    }

    tables.push({
      name: tableName,
      columns,
      primaryKey,
      indexes,
      foreignKeys,
      uniqueConstraints,
      // Key omitted when empty so ordinary tables keep their exact shape.
      ...(Object.keys(relationStorage).length > 0 ? { relationStorage } : {}),
    });
  }

  // ==========================================================================
  // ORDINARY JUNCTION TABLES
  //
  // One edge per resolved pair, at `endpoints[0]` — the canonically first
  // endpoint, which is the very endpoint the old two-model walk registered from.
  // A member VIEW of a variant carrier never appears here: the gate resolved
  // that slot onto its carrier's edge, so the skip that used to rescan for a
  // compatible binding is now structural.
  // ==========================================================================
  for (const edge of junctions) {
    const sourceSlot = edge.endpoints[0];
    const model = sourceSlot.source;
    const modelName = model["~"].names.ts;
    const sourceTableName =
      model["~"].names.sql ||
      model["~"].state.tableName ||
      (modelName ?? "").toLowerCase();
    const targetSlot = partnerOf(edge, sourceSlot);
    const targetModel = targetSlot.source;
    const targetModelName = targetModel["~"].names.ts;
    if (!(modelName && targetModelName)) {
      throw new Error(
        `Target model for relation "${sourceSlot.field}" has no name. ` +
          "Schema may not be hydrated. Call hydrateSchemaNames() first."
      );
    }
    const targetTableName = targetModel["~"].names.sql;
    if (!targetTableName) {
      throw new Error(
        `Target model "${targetModelName}" has no SQL table name. ` +
          "Schema may not be hydrated. Call hydrateSchemaNames() first."
      );
    }

    const sourcePkFields = getPrimaryKeyFieldDefs(
      model,
      migrationDriver,
      index
    );
    const targetPkFields = getPrimaryKeyFieldDefs(
      targetModel,
      migrationDriver,
      index
    );
    const topology = edge.topology;
    // Decorate the owner's members with the driver-typed key defs by index:
    // the members were zipped from these same row-key lists, so both sides
    // carry exactly one member per key def and the lookup cannot miss.
    const sourceMembers = topology.source.members.map((member, index) => ({
      column: member.junctionField,
      pk: sourcePkFields[index]!,
    }));
    const targetMembers = topology.target.members.map((member, index) => ({
      column: member.junctionField,
      pk: targetPkFields[index]!,
    }));

    // Canonical column order: sorted model names decide (as the generated
    // table name does), so both sides serialize the identical table. Each
    // side carries its own foreign key's actions, so the reorder below moves
    // an action with the table and columns it constrains. Prisma parity: an
    // action the owner left unstated is CASCADE, so deleting an endpoint row
    // removes its associations.
    const sourceSide = {
      members: sourceMembers,
      table: sourceTableName,
      sortKey: modelName.toLowerCase(),
      onDelete: junctionOnDelete(topology.source),
      onUpdate: topology.source.onUpdate ?? "cascade",
    };
    const targetSide = {
      members: targetMembers,
      table: targetTableName,
      sortKey: targetModelName.toLowerCase(),
      onDelete: junctionOnDelete(topology.target),
      onUpdate: topology.target.onUpdate ?? "cascade",
    };
    let [first, second] = [sourceSide, targetSide];
    if (!topology.sourceIsFirst) {
      [first, second] = [second, first];
    }

    const firstColumns = first.members.map((member) => member.column);
    const secondColumns = second.members.map((member) => member.column);

    const junctionDef: TableDef = {
      name: topology.table,
      columns: [
        ...first.members.map((member) => ({
          name: member.column,
          type: member.pk.type,
          nullable: false,
        })),
        ...second.members.map((member) => ({
          name: member.column,
          type: member.pk.type,
          nullable: false,
        })),
      ],
      primaryKey: { columns: [...firstColumns, ...secondColumns] },
      // The PK covers first-side lookups; reverse traversal needs one
      // index over the complete second-side stored reference.
      indexes: [
        {
          name: topology.reverseIndexName(),
          columns: secondColumns,
          unique: false,
        },
      ],
      foreignKeys: [
        {
          name: topology.foreignKeyName(
            topology.sourceIsFirst ? "source" : "target"
          ),
          columns: firstColumns,
          referencedTable: first.table,
          referencedColumns: first.members.map((member) => member.pk.column),
          onDelete: first.onDelete,
          onUpdate: first.onUpdate,
        },
        {
          name: topology.foreignKeyName(
            topology.sourceIsFirst ? "target" : "source"
          ),
          columns: secondColumns,
          referencedTable: second.table,
          referencedColumns: second.members.map((member) => member.pk.column),
          onDelete: second.onDelete,
          onUpdate: second.onUpdate,
        },
      ],
      uniqueConstraints: [],
    };

    // Both sides of a pair serialize identically after canonicalization, so
    // a mismatch means two different relation pairs collide on one table.
    // Pair identity (models + relation name) catches collisions even when
    // the column defs happen to be byte-identical.
    const pairKey = `${[first.sortKey, second.sortKey].join("::")}::${
      topology.pairName ?? ""
    }`;
    const existing = junctionTables.get(topology.table);
    if (existing) {
      if (
        existing.pairKey !== pairKey ||
        JSON.stringify(existing.def) !== JSON.stringify(junctionDef)
      ) {
        throw new Error(
          `Junction table "${topology.table}" is shared by multiple distinct many-to-many relation pairs. ` +
            "Give each pair a distinct .name() or its own .through() table name."
        );
      }
      continue;
    }
    junctionTables.set(topology.table, { def: junctionDef, pairKey });
  }

  // Append junction tables to the tables array
  for (const { def } of junctionTables.values()) {
    tables.push(migrationDriver.markJunction?.(def) ?? def);
  }

  const finalized = tables.map((table) => migrationDriver.finalizeTable(table));
  for (const [view, storage, model] of autoViews) {
    // MySQL keys or indexes a string column in a narrower type than it stores
    // an unindexed one in; elsewhere a column keeps its source's type.
    if (migrationDriver.dialect === "mysql")
      refuseNarrowedColumns(view.name, model, storage, finalized);
    const cascades = migrationDriver.autoViewCascades(
      view.name,
      storage,
      finalized
    );
    const kept = cascades?.length ? { ...storage, cascades } : storage;
    view.auto = {
      objects: migrationDriver.autoViewObjects(view.name, kept),
      storage: kept,
    };
  }
  const snapshot: SchemaSnapshot = {
    tables: finalized,
    enums: enums.length > 0 ? enums : undefined,
    ...(polymorphicStorage.length > 0 ? { polymorphicStorage } : {}),
    // Absent without a view, so such a snapshot keeps its bytes and hash.
    ...(views.length > 0
      ? {
          views: views.sort((a, b) =>
            a.name < b.name ? -1 : Number(a.name > b.name)
          ),
        }
      : {}),
  };
  return migrationDriver.target
    ? selectManagedSnapshot(snapshot, migrationDriver.target, true)
    : snapshot;
}

// =============================================================================
// HELPER FUNCTIONS
// =============================================================================

/**
 * Serialize ONE polymorphic collection member's junction table, byte-reusing
 * the ordinary junction template: canonical orientation, driver types zipped
 * BY INDEX against the stored topology's sides, PK without a name, one
 * reverse index when uniqueness does not cover it, and two FIXED-cascade foreign keys —
 * `resolveJunctionPairActions` is NEVER called on this path (member actions
 * are cascade by design; a hostile referential-action spelling never reaches
 * this DDL). Consumes ONLY the stored `ResolvedJunctionTopology`: every
 * physical name comes from the topology's own methods, never reconstructed
 * from naming conventions.
 */
function serializeMemberJunction(
  ownerModel: AnyModel,
  ownerTableName: string,
  member: ResolvedVariantJunctionMember,
  migrationDriver: MigrationDriver,
  relations: ResolvedRelationIndex
): TableDef {
  const junction = member.topology;
  const targetModel = junction.target.model;
  const targetModelName = targetModel["~"].names.ts;
  const targetTableName = getModelTableName(
    targetModel,
    targetModelName?.toLowerCase() ?? "unknown"
  );
  const sourcePkFields = getPrimaryKeyFieldDefs(
    ownerModel,
    migrationDriver,
    relations
  );
  const targetPkFields = getPrimaryKeyFieldDefs(
    targetModel,
    migrationDriver,
    relations
  );
  // Decorate the sides with the driver-typed key defs by index: the stored
  // topology zipped its members from the same model-key-catalog row keys these
  // defs come from, so both lists carry exactly one entry per key def.
  const sourceMembers = junction.source.members.map(
    (junctionMember, index) => ({
      column: junctionMember.junctionField,
      pk: sourcePkFields[index]!,
    })
  );
  const targetMembers = junction.target.members.map(
    (junctionMember, index) => ({
      column: junctionMember.junctionField,
      pk: targetPkFields[index]!,
    })
  );

  const sourceSide = { members: sourceMembers, table: ownerTableName };
  const targetSide = { members: targetMembers, table: targetTableName };
  let [first, second] = [sourceSide, targetSide];
  if (!junction.sourceIsFirst) {
    [first, second] = [second, first];
  }

  const firstColumns = first.members.map(
    (junctionMember) => junctionMember.column
  );
  const secondColumns = second.members.map(
    (junctionMember) => junctionMember.column
  );

  return {
    name: junction.table,
    columns: [
      ...first.members.map((junctionMember) => ({
        name: junctionMember.column,
        type: junctionMember.pk.type,
        nullable: false,
      })),
      ...second.members.map((junctionMember) => ({
        name: junctionMember.column,
        type: junctionMember.pk.type,
        nullable: false,
      })),
    ],
    primaryKey: { columns: [...firstColumns, ...secondColumns] },
    // The PK covers the first side. A singular target on the second side has
    // its unique constraint already; otherwise reverse lookup needs an index.
    indexes:
      member.uniqueTarget && junction.sourceIsFirst
        ? []
        : [
            {
              name: junction.reverseIndexName(),
              columns: secondColumns,
              unique: false,
            },
          ],
    foreignKeys: [
      {
        name: junction.foreignKeyName(
          junction.sourceIsFirst ? "source" : "target"
        ),
        columns: firstColumns,
        referencedTable: first.table,
        referencedColumns: first.members.map(
          (junctionMember) => junctionMember.pk.column
        ),
        onDelete: "cascade",
        onUpdate: "cascade",
      },
      {
        name: junction.foreignKeyName(
          junction.sourceIsFirst ? "target" : "source"
        ),
        columns: secondColumns,
        referencedTable: second.table,
        referencedColumns: second.members.map(
          (junctionMember) => junctionMember.pk.column
        ),
        onDelete: "cascade",
        onUpdate: "cascade",
      },
    ],
    // The unique side is the complete ordered TARGET side, NOT the reverse
    // index flipped: when the target sorts canonical-first the reverse index
    // covers the OWNER side, and the PK prefix does not make target columns
    // unique. The name is asked LAST (idx → first fkey → second fkey → key)
    // so the other three refusal positions stay where they are.
    uniqueConstraints: member.uniqueTarget
      ? [
          {
            name: junction.uniqueTargetName(),
            columns: targetMembers.map(
              (junctionMember) => junctionMember.column
            ),
          },
        ]
      : [],
  };
}

/**
 * Get every primary-key member in model-key order.
 */
function getPrimaryKeyFieldDefs(
  model: AnyModel,
  migrationDriver: MigrationDriver,
  relations: ResolvedRelationIndex
): readonly { field: string; column: string; type: string }[] {
  const modelState = model["~"].state;
  const modelName = model["~"].names.ts;
  const rowKey = getModelKeyCatalog(model).rowKey?.fields;
  if (!rowKey || rowKey.length === 0) {
    throw new Error(
      `Model "${modelName}" has no primary key. Schema may not be hydrated.`
    );
  }
  return rowKey.map((field) => {
    const scalar = modelState.scalars[field];
    if (!scalar) {
      throw new Error(
        `Primary-key field '${field}' of model "${modelName}" is not a scalar.`
      );
    }
    const scalarState = scalar["~"].state;
    return {
      field,
      column: model["~"].getFieldName(field).sql,
      // A junction column holds the referenced primary KEY's values, and that
      // key's identifier domain may be DERIVED — the one-to-one child whose
      // primary key is its parent foreign key is the ordinary case — so it is
      // read against the model through the same resolved index every other
      // column of this serialization is typed from. Reading the scalar's own
      // declaration types the junction column as text beside the sixteen-byte
      // column it references, which PostgreSQL refuses to key at all.
      type: migrationDriver.mapScalarType(
        scalar,
        scalarState,
        idDomainOf(model, field, relations)
      ),
    };
  });
}

export { getColumnName } from "../schema/model";

/**
 * Gets the SQL table name for a model
 */
export function getTableName(model: AnyModel, modelName: string): string {
  return getModelTableName(model, modelName.toLowerCase());
}
