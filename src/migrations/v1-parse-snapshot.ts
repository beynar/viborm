/**
 * Hostile parser and hash owner for Migration V1 schema snapshots.
 *
 * Snapshot bytes are admitted only after exact-key validation,
 * re-canonicalization against the original bytes, and hash recomputation.
 */

import type { DecimalDescriptor } from "../validation/primitives/decimal-codec";
import { isNumber, isRecord, isString } from "../validation/value-guards";
import {
  assertCanonicalBytes,
  canonicalizeJson,
  parseJsonBytes,
} from "./canonical-json";
import { generatedColumnHash } from "./generated-column";
import { domainHash, HASH_DOMAIN, isSha256, type Sha256 } from "./identity";
import {
  parseExtensionRequirement,
  rawIndexFields,
  rawIndexHash,
} from "./raw-index";
import type {
  AutoViewCascade,
  AutoViewDef,
  AutoViewObject,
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
  ReferentialAction,
  SchemaSnapshot,
  TableDef,
  UniqueConstraintDef,
  ViewDef,
} from "./types";
import {
  corrupt,
  exactKeys,
  exactObject,
  ks,
  parseArray,
  parseBoolean,
  parseMember,
  parseNonEmptyArray,
  parseString,
  parseStringArray,
  refuse,
  reqIds,
  reqStr,
} from "./v1-parse-shared";
import { isViewHash, sortAutoViewObjects } from "./view";

const SNAPSHOT_KEYS = ks("enums polymorphicStorage tables views");
const TABLE_KEYS = ks(
  "columns foreignKeys indexes junction name primaryKey relationStorage uniqueConstraints"
);
const TABLE_REQUIRED_KEYS = ks(
  "columns foreignKeys indexes name uniqueConstraints"
);
const COLUMN_KEYS = ks(
  "autoIncrement dateTime geoPointEncoding generated decimal default name nullable type"
);
const GENERATED_COLUMN_KEYS = ks("expression hash stored");
const GENERATED_COLUMN_REQUIRED_KEYS = ks("hash stored");
const DECIMAL_KEYS = ks("precision scale");
const PRIMARY_KEY_KEYS = ks("columns name withoutRowid");
const INDEX_KEYS = ks("columns language name raw type unique vector where");
const VECTOR_INDEX_KEYS = ks("efConstruction lists m method metric storage");
const VECTOR_INDEX_REQUIRED_KEYS = ks("method metric");
const RAW_INDEX_KEYS = ks("hash requires template");
const RAW_INDEX_REQUIRED_KEYS = ks("hash template");
const FOREIGN_KEY_KEYS = ks(
  "columns name onDelete onUpdate referencedColumns referencedTable"
);
const UNIQUE_CONSTRAINT_KEYS = ks("columns name");
const ENUM_KEYS = ks("name values");
const VIEW_KEYS = ks("auto dependsOn hash indexes materialized name sql");
const AUTO_VIEW_KEYS = ks("objects storage");
const AUTO_OBJECT_KEYS = ks("kind name table");
const AUTO_OBJECT_KINDS = ["function", "trigger", "view"] as const;
const AUTO_STORAGE_KEYS = ks(
  "cascades columns grouped key reads source sourceKey"
);
const AUTO_CASCADE_KEYS = ks("children table trigger");
const AUTO_CHILD_KEYS = ks("action columns referencedColumns table");
const AUTO_ACTIONS = ["cascade", "setNull"] as const;
const VIEW_REQUIRED_KEYS = ks("dependsOn hash name sql");
const RELATION_STORAGE_KEYS = ks("idColumn index kind typeColumn");
const POLYMORPHIC_TO_ONE_KEYS = ks(
  "kind members ownerTable relation storageRef"
);
const POLYMORPHIC_TO_MANY_KEYS = ks("kind members ownerTable relation");
const POLYMORPHIC_TO_ONE_MEMBER_KEYS = ks("publicType storedType targetTable");
const POLYMORPHIC_TO_MANY_MEMBER_KEYS = ks(
  "inverseCardinality memberJunctionTable publicType storedType targetTable"
);
const DATETIME_PHYSICAL: Readonly<Record<string, string>> = {
  text: "TEXT",
  epochMillis: "INTEGER",
  julianDay: "REAL",
};

function parseColumn(value: unknown, label: string): ColumnDef {
  const record = exactObject(
    value,
    COLUMN_KEYS,
    ks("name nullable type"),
    label
  );
  const column: ColumnDef = {
    name: reqStr(record, "name", label),
    type: reqStr(record, "type", label),
    nullable: parseBoolean(record.nullable, `${label}.nullable`),
  };
  if ("default" in record)
    column.default = parseString(record.default, `${label}.default`);
  if ("autoIncrement" in record)
    column.autoIncrement = parseBoolean(
      record.autoIncrement,
      `${label}.autoIncrement`
    );
  if ("decimal" in record)
    column.decimal = parseDecimalDescriptor(record.decimal, `${label}.decimal`);
  if ("geoPointEncoding" in record) {
    if (
      (record.geoPointEncoding !== "legacy" &&
        record.geoPointEncoding !== "binary64") ||
      column.type.toUpperCase() !== "VIBORM_GEO_TEXT" ||
      column.decimal !== undefined ||
      "dateTime" in record
    )
      refuse(`${label}.geoPointEncoding invalid`);
    column.geoPointEncoding = record.geoPointEncoding;
  }
  if ("dateTime" in record) {
    if (
      !isString(record.dateTime) ||
      (record.dateTime !== "text" &&
        record.dateTime !== "epochMillis" &&
        record.dateTime !== "julianDay")
    )
      refuse(`${label}.dateTime invalid`);
    if (column.type.toUpperCase() !== DATETIME_PHYSICAL[record.dateTime])
      refuse(`${label}.dateTime contradicts type`);
    if (column.decimal !== undefined)
      refuse(`${label} cannot be both dateTime and decimal`);
    column.dateTime = record.dateTime;
  }
  if ("generated" in record) {
    const gen = exactObject(
      record.generated,
      GENERATED_COLUMN_KEYS,
      GENERATED_COLUMN_REQUIRED_KEYS,
      `${label}.generated`
    );
    const stored = parseBoolean(gen.stored, `${label}.generated.stored`);
    const hash = reqStr(gen, "hash", `${label}.generated`);
    if (!isSha256(hash)) refuse(`${label}.generated.hash invalid`);
    const expression =
      "expression" in gen
        ? reqStr(gen, "expression", `${label}.generated`)
        : undefined;
    if (
      expression !== undefined &&
      generatedColumnHash(expression, stored) !== hash
    ) {
      refuse(`${label}.generated.hash does not match expression`);
    }
    column.generated = {
      ...(expression !== undefined ? { expression } : {}),
      stored,
      hash,
    };
  }
  return column;
}

function parseDecimalDescriptor(
  value: unknown,
  label: string
): DecimalDescriptor {
  const record = exactKeys(value, DECIMAL_KEYS, label);
  if (
    !(isNumber(record.precision) && Number.isSafeInteger(record.precision)) ||
    record.precision < 1
  )
    refuse(`${label}.precision invalid`);
  if (
    !(isNumber(record.scale) && Number.isSafeInteger(record.scale)) ||
    Object.is(record.scale, -0) ||
    record.scale < 0 ||
    record.scale > record.precision
  )
    refuse(`${label}.scale invalid`);
  return { precision: record.precision, scale: record.scale };
}

function parsePrimaryKey(value: unknown, label: string): PrimaryKeyDef {
  const record = exactObject(value, PRIMARY_KEY_KEYS, ["columns"], label);
  const primaryKey: PrimaryKeyDef = {
    columns: reqIds(record, "columns", label),
  };
  if ("name" in record) primaryKey.name = reqStr(record, "name", label);
  if ("withoutRowid" in record) {
    if (record.withoutRowid !== true)
      refuse(`${label}.withoutRowid must be true`);
    primaryKey.withoutRowid = true;
  }
  return primaryKey;
}

function parseIndex(value: unknown, label: string): IndexDef {
  const record = exactObject(
    value,
    INDEX_KEYS,
    ks("columns name unique"),
    label
  );
  const index: IndexDef = {
    name: reqStr(record, "name", label),
    columns: reqIds(record, "columns", label),
    unique: parseBoolean(record.unique, `${label}.unique`),
  };
  if ("type" in record)
    index.type = parseMember(
      record.type,
      [
        "btree",
        "hash",
        "gin",
        "gist",
        "fulltext",
        "spatial",
        "vector",
      ] as const,
      `${label}.type invalid`
    );
  if ("language" in record) {
    if (index.type !== "fulltext")
      refuse(`${label}.language requires type "fulltext"`);
    index.language = reqStr(record, "language", label);
  }
  if ("vector" in record) {
    if (index.type !== "vector")
      refuse(`${label}.vector requires type "vector"`);
    const vec = exactObject(
      record.vector,
      VECTOR_INDEX_KEYS,
      VECTOR_INDEX_REQUIRED_KEYS,
      `${label}.vector`
    );
    const method = parseMember(
      vec.method,
      ["hnsw", "ivfflat"] as const,
      `${label}.vector.method invalid`
    );
    const metric = parseMember(
      vec.metric,
      ["cosine", "l2", "ip"] as const,
      `${label}.vector.metric invalid`
    );
    const parsePosInt = (v: unknown, field: string): number => {
      if (typeof v !== "number" || !Number.isSafeInteger(v) || v <= 0)
        refuse(`${label}.vector.${field} must be a positive integer`);
      return v;
    };
    const m = vec.m === undefined ? undefined : parsePosInt(vec.m, "m");
    const efConstruction =
      vec.efConstruction === undefined
        ? undefined
        : parsePosInt(vec.efConstruction, "efConstruction");
    const lists =
      vec.lists === undefined ? undefined : parsePosInt(vec.lists, "lists");
    const storage =
      vec.storage === undefined
        ? undefined
        : parseMember(
            vec.storage,
            ["halfvec"] as const,
            `${label}.vector.storage invalid`
          );
    index.vector = {
      method,
      metric,
      ...(m !== undefined ? { m } : {}),
      ...(efConstruction !== undefined ? { efConstruction } : {}),
      ...(lists !== undefined ? { lists } : {}),
      ...(storage !== undefined ? { storage } : {}),
    };
  }
  if ("where" in record)
    index.where = parseString(record.where, `${label}.where`);
  if ("raw" in record) {
    const raw = exactObject(
      record.raw,
      RAW_INDEX_KEYS,
      RAW_INDEX_REQUIRED_KEYS,
      `${label}.raw`
    );
    const template = parseString(raw.template, `${label}.raw.template`);
    if (raw.hash !== rawIndexHash(template))
      refuse(`${label}.raw.hash mismatch`);
    if (index.unique || index.type !== undefined || index.where !== undefined)
      refuse(`${label} raw index cannot be unique, typed, or partial`);
    if (rawIndexFields(template).length !== index.columns.length)
      refuse(`${label}.columns mismatch template`);
    let requires: string[] | undefined;
    if ("requires" in raw && raw.requires !== undefined) {
      const list = parseStringArray(raw.requires, `${label}.raw.requires`);
      if (list.length === 0) refuse(`${label}.raw.requires must not be empty`);
      for (const spec of list) {
        try {
          parseExtensionRequirement(spec, `${label}.raw.requires`);
        } catch {
          refuse(`${label}.raw.requires contains invalid spec "${spec}"`);
        }
      }
      requires = list;
    }
    index.raw = {
      hash: raw.hash,
      template,
      ...(requires === undefined ? {} : { requires }),
    };
  }
  return index;
}

const REFERENTIAL_ACTIONS: readonly ReferentialAction[] = [
  "cascade",
  "setNull",
  "restrict",
  "noAction",
  "setDefault",
];

function parseForeignKey(value: unknown, label: string): ForeignKeyDef {
  const record = exactObject(
    value,
    FOREIGN_KEY_KEYS,
    ks("columns name referencedColumns referencedTable"),
    label
  );
  const foreignKey: ForeignKeyDef = {
    name: reqStr(record, "name", label),
    columns: reqIds(record, "columns", label),
    referencedTable: reqStr(record, "referencedTable", label),
    referencedColumns: reqIds(record, "referencedColumns", label),
  };
  if ("onDelete" in record)
    foreignKey.onDelete = parseMember(
      record.onDelete,
      REFERENTIAL_ACTIONS,
      `${label}.onDelete invalid`
    );
  if ("onUpdate" in record)
    foreignKey.onUpdate = parseMember(
      record.onUpdate,
      REFERENTIAL_ACTIONS,
      `${label}.onUpdate invalid`
    );
  return foreignKey;
}

function parseUniqueConstraint(
  value: unknown,
  label: string
): UniqueConstraintDef {
  const record = exactKeys(value, UNIQUE_CONSTRAINT_KEYS, label);
  return {
    name: reqStr(record, "name", label),
    columns: reqIds(record, "columns", label),
  };
}

function parseRelationStorage(
  value: unknown,
  label: string
): Readonly<Record<string, PolymorphicToOneStorageRegistryEntry>> {
  if (!isRecord(value)) refuse(`${label} must be an object`);
  const entries: Record<string, PolymorphicToOneStorageRegistryEntry> = {};
  for (const [storageRef, rawEntry] of Object.entries(value)) {
    const entryLabel = `${label}.${storageRef}`;
    const record = exactKeys(rawEntry, RELATION_STORAGE_KEYS, entryLabel);
    if (record.kind !== "polymorphicToOne")
      refuse(`${entryLabel}.kind must be polymorphicToOne`);
    Object.defineProperty(entries, storageRef, {
      configurable: true,
      enumerable: true,
      value: {
        kind: "polymorphicToOne",
        typeColumn: reqStr(record, "typeColumn", entryLabel),
        idColumn: reqStr(record, "idColumn", entryLabel),
        index: reqStr(record, "index", entryLabel),
      },
      writable: true,
    });
  }
  return entries;
}

function parseTable(value: unknown, label: string): TableDef {
  const record = exactObject(value, TABLE_KEYS, TABLE_REQUIRED_KEYS, label);
  const name = reqStr(record, "name", label);
  for (const key of [
    "columns",
    "indexes",
    "foreignKeys",
    "uniqueConstraints",
  ] as const) {
    if (!Array.isArray(record[key])) refuse(`${label}.${key} must be an array`);
  }
  const table: TableDef = {
    name,
    columns: parseArray(record.columns, `${label}.columns`, parseColumn),
    indexes: parseArray(record.indexes, `${label}.indexes`, parseIndex),
    foreignKeys: parseArray(
      record.foreignKeys,
      `${label}.foreignKeys`,
      parseForeignKey
    ),
    uniqueConstraints: parseArray(
      record.uniqueConstraints,
      `${label}.uniqueConstraints`,
      parseUniqueConstraint
    ),
  };
  if ("primaryKey" in record)
    table.primaryKey = parsePrimaryKey(
      record.primaryKey,
      `${label}.primaryKey`
    );
  if ("relationStorage" in record)
    table.relationStorage = parseRelationStorage(
      record.relationStorage,
      `${label}.relationStorage`
    );
  if (record.junction === true) table.junction = true;
  return table;
}

function parseEnum(value: unknown, label: string): EnumDef {
  const record = exactKeys(value, ENUM_KEYS, label);
  return {
    name: reqStr(record, "name", label),
    values: parseStringArray(record.values, `${label}.values`),
  };
}

/** Strictly ascending: each once, in the one order a snapshot writes them. */
function ascending(names: readonly string[]): boolean {
  return names.every((name, index) => index === 0 || names[index - 1]! < name);
}

/** What keeps a view kept by triggers, as the serializer writes it: every member, its objects sorted. */
function parseAutoView(value: unknown, label: string): AutoViewDef {
  const record = exactKeys(value, AUTO_VIEW_KEYS, label);
  const objects = parseNonEmptyArray(
    record.objects,
    `${label}.objects`,
    (item, itemLabel): AutoViewObject => {
      const object = exactObject(
        item,
        AUTO_OBJECT_KEYS,
        ks("kind name"),
        itemLabel
      );
      return {
        kind: parseMember(
          object.kind,
          AUTO_OBJECT_KINDS,
          `${itemLabel}.kind invalid`
        ),
        name: reqStr(object, "name", itemLabel),
        ...("table" in object
          ? { table: reqStr(object, "table", itemLabel) }
          : {}),
      };
    }
  );
  if (JSON.stringify(sortAutoViewObjects(objects)) !== JSON.stringify(objects))
    refuse(`${label}.objects not sorted`);
  const storageLabel = `${label}.storage`;
  const storage = exactObject(
    record.storage,
    AUTO_STORAGE_KEYS,
    ks("columns grouped key reads source sourceKey"),
    storageLabel
  );
  const grouped = parseBoolean(storage.grouped, `${storageLabel}.grouped`);
  const reads = reqIds(storage, "reads", storageLabel);
  if (!ascending(reads)) refuse(`${storageLabel}.reads not sorted/unique`);
  const parsed: AutoViewStorage = {
    source: reqStr(storage, "source", storageLabel),
    columns: parseNonEmptyArray(
      storage.columns,
      `${storageLabel}.columns`,
      parseColumn
    ),
    key: reqIds(storage, "key", storageLabel),
    sourceKey: reqIds(storage, "sourceKey", storageLabel),
    grouped,
    reads,
  };
  if ("cascades" in storage) {
    parsed.cascades = parseNonEmptyArray(
      storage.cascades,
      `${storageLabel}.cascades`,
      (item, itemLabel): AutoViewCascade => {
        const cascade = exactKeys(item, AUTO_CASCADE_KEYS, itemLabel);
        return {
          table: reqStr(cascade, "table", itemLabel),
          trigger: reqStr(cascade, "trigger", itemLabel),
          children: parseNonEmptyArray(
            cascade.children,
            `${itemLabel}.children`,
            (child, childLabel) => {
              const entry = exactKeys(child, AUTO_CHILD_KEYS, childLabel);
              return {
                table: reqStr(entry, "table", childLabel),
                columns: reqIds(entry, "columns", childLabel),
                referencedColumns: reqIds(
                  entry,
                  "referencedColumns",
                  childLabel
                ),
                action: parseMember(
                  entry.action,
                  AUTO_ACTIONS,
                  `${childLabel}.action invalid`
                ),
              };
            }
          ),
        };
      }
    );
  }
  return { objects, storage: parsed };
}

function parseView(value: unknown, label: string): ViewDef {
  const record = exactObject(value, VIEW_KEYS, VIEW_REQUIRED_KEYS, label);
  if (!isViewHash(record.hash)) refuse(`${label}.hash invalid`);
  const dependsOn = reqIds(record, "dependsOn", label);
  if (!ascending(dependsOn)) refuse(`${label}.dependsOn not sorted/unique`);
  const view: ViewDef = {
    name: reqStr(record, "name", label),
    hash: record.hash,
    sql: reqStr(record, "sql", label),
    dependsOn,
  };
  if ("materialized" in record) {
    if (record.materialized !== true)
      refuse(`${label}.materialized must be true`);
    view.materialized = true;
  }
  if ("auto" in record) {
    if (view.materialized)
      refuse(`${label} cannot be both materialized and auto`);
    view.auto = parseAutoView(record.auto, `${label}.auto`);
  }
  if ("indexes" in record) {
    if (!(view.materialized || view.auto))
      refuse(`${label}.indexes requires materialized/auto view`);
    view.indexes = parseNonEmptyArray(
      record.indexes,
      `${label}.indexes`,
      parseIndex
    );
  }
  return view;
}

function parsePolymorphicMemberBase(
  record: Record<string, unknown>,
  label: string
): PolymorphicToOneSnapshotMember {
  return {
    publicType: reqStr(record, "publicType", label),
    storedType: reqStr(record, "storedType", label),
    targetTable: reqStr(record, "targetTable", label),
  };
}

function parseToOneMember(
  value: unknown,
  label: string
): PolymorphicToOneSnapshotMember {
  return parsePolymorphicMemberBase(
    exactKeys(value, POLYMORPHIC_TO_ONE_MEMBER_KEYS, label),
    label
  );
}

function parseToManyMember(
  value: unknown,
  label: string
): PolymorphicToManySnapshotMember {
  const record = exactKeys(value, POLYMORPHIC_TO_MANY_MEMBER_KEYS, label);
  if (
    record.inverseCardinality !== "one" &&
    record.inverseCardinality !== "many"
  )
    refuse(`${label}.inverseCardinality invalid`);
  return {
    ...parsePolymorphicMemberBase(record, label),
    memberJunctionTable: reqStr(record, "memberJunctionTable", label),
    inverseCardinality: record.inverseCardinality,
  };
}

function parsePolymorphicStorage(
  value: unknown,
  label: string
): PolymorphicSnapshotStorage {
  if (!isRecord(value)) refuse(`${label} must be an object`);
  if (value.kind === "toOne") {
    const record = exactKeys(value, POLYMORPHIC_TO_ONE_KEYS, label);
    return {
      ownerTable: reqStr(record, "ownerTable", label),
      relation: reqStr(record, "relation", label),
      kind: "toOne",
      storageRef: reqStr(record, "storageRef", label),
      members: parseArray(record.members, `${label}.members`, parseToOneMember),
    };
  }
  if (value.kind === "toMany") {
    const record = exactKeys(value, POLYMORPHIC_TO_MANY_KEYS, label);
    return {
      ownerTable: reqStr(record, "ownerTable", label),
      relation: reqStr(record, "relation", label),
      kind: "toMany",
      members: parseArray(
        record.members,
        `${label}.members`,
        parseToManyMember
      ),
    };
  }
  refuse(`${label}.kind must be toOne or toMany`);
}

export function parseSnapshotDocument(
  bytes: Uint8Array,
  expectedHash: Sha256
): SchemaSnapshot {
  const parsed = parseJsonBytes(bytes, `snapshots/${expectedHash}.json`);
  const record = exactObject(parsed, SNAPSHOT_KEYS, ["tables"], "snapshot");
  const snapshot: SchemaSnapshot = {
    tables: parseArray(record.tables, "snapshot.tables", parseTable),
  };
  if ("enums" in record)
    snapshot.enums = parseArray(record.enums, "snapshot.enums", parseEnum);
  if ("polymorphicStorage" in record)
    snapshot.polymorphicStorage = parseArray(
      record.polymorphicStorage,
      "snapshot.polymorphicStorage",
      parsePolymorphicStorage
    );
  if ("views" in record) {
    const views = parseNonEmptyArray(record.views, "snapshot.views", parseView);
    if (!ascending(views.map(({ name }) => name)))
      refuse("snapshot.views not sorted/unique");
    snapshot.views = views;
  }
  assertCanonicalBytes(bytes, snapshot, `snapshots/${expectedHash}.json`);
  if (domainHash(HASH_DOMAIN.snapshot, bytes) !== expectedHash)
    corrupt("snapshot hash mismatch");
  return snapshot;
}

export function encodeSnapshot(snapshot: SchemaSnapshot): {
  bytes: Uint8Array;
  snapshotHash: Sha256;
} {
  const bytes = canonicalizeJson(omitUndefinedKeys(snapshot));
  return { bytes, snapshotHash: domainHash(HASH_DOMAIN.snapshot, bytes) };
}

export function omitUndefinedKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(omitUndefinedKeys);
  if (!isRecord(value)) return value;
  const admitted: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    const item = value[key];
    if (item !== undefined) admitted[key] = omitUndefinedKeys(item);
  }
  return admitted;
}
