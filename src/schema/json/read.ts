// Document SHAPE: the one owner of "does this value have the format's shape".
//
// It answers exactly that, and nothing semantic. Whether a scalar type HAS the
// modifier a node spells, whether a foreign key pairs, whether a stored-value
// bag is exact, whether a graph resolves — those belong to the scalar classes,
// the relation factories and the resolution gate, which already refuse them by
// name. What this boundary uniquely owns is the JSON POINTER: it is the first
// place that knows where in the author's artifact a fact was written, and the
// only place that can report every such fact at once instead of the first.
//
// The document is caller-controlled input, and inspecting it is executable too:
// a property accessor, a `getPrototypeOf` trap and an `ownKeys` trap can all run
// code. So every value read, every prototype check and every key enumeration
// goes through the boundary's guarded inspection owner (`member`,
// `inspectPlainRecord`, `inspectKeys`), and any value rendered into a message
// through `renderValue` — a hostile object can neither smuggle inherited entries
// nor throw its way out as the caller's own value.

import { isValidSchemaIdentifier } from "@schema/identifier";
import type { IndexType } from "@schema/model/model";
import type {
  JunctionReferentialAction,
  ReferentialAction,
} from "@schema/relation/types";
import type { AutoGenerateType, ScalarType } from "@schema/scalars/common";
import {
  isNativeTypeInCatalog,
  nativeTypeRefusal,
} from "@schema/scalars/native-catalog";
import {
  type DialectNativeType,
  NATIVE_DIALECTS,
  type NativeDialect,
  type NativeType,
  type NativeTypeMap,
} from "@schema/scalars/native-types";
import type { JsonValue } from "@validation/primitives/json";
import {
  readDefaultValue,
  readValueRecord,
  reservedKey,
} from "./default-codec";
import type {
  CompoundKeyDocument,
  EnumDocument,
  FieldDocument,
  GenerateDocument,
  IndexDocument,
  JunctionDocument,
  JunctionNamesDocument,
  JunctionSidesDocument,
  ModelDocument,
  ModelTargetDocument,
  RelationFieldDocument,
  ScalarFieldDocument,
  SchemaDocument,
  VariantJunctionDocument,
  VariantTargetDocument,
  ViewDocument,
} from "./document";
import { isRelationField, SCHEMA_DOCUMENT_VERSION } from "./document";
import { SCALAR_TYPE_NAMES } from "./factories";
import {
  addIssue,
  type DocumentIssues,
  documentRoot,
  inspectKeys,
  inspectPlainRecord,
  member,
  pointer,
  refuseDocument,
  renderValue,
  throwIfRefused,
} from "./issues";

// =============================================================================
// CLOSED VOCABULARIES
// =============================================================================

// Each vocabulary is spelled as a `Record<Union, true>` so the type it narrows
// to is the only statement of its membership: a token added to the union and
// not to the record is a compile error, and the reverse is too. The relation
// terminal and the scalar classes still own these vocabularies for CODED
// schemas; here they are part of the document's shape.

const REFERENTIAL_ACTIONS: Record<ReferentialAction, true> = {
  cascade: true,
  setNull: true,
  restrict: true,
  noAction: true,
};

const JUNCTION_ACTIONS: Record<JunctionReferentialAction, true> = {
  cascade: true,
  restrict: true,
  noAction: true,
};

const INDEX_TYPES: Record<IndexType, true> = {
  btree: true,
  hash: true,
  gin: true,
  gist: true,
  fulltext: true,
  spatial: true,
  vector: true,
};

const GENERATE_KINDS: Record<AutoGenerateType, true> = {
  uuid: true,
  uuidv7: true,
  ulid: true,
  ksuid: true,
  nanoid: true,
  cuid: true,
  increment: true,
  now: true,
  updatedAt: true,
};

const isReferentialAction = (value: unknown): value is ReferentialAction =>
  typeof value === "string" && Object.hasOwn(REFERENTIAL_ACTIONS, value);

const isJunctionAction = (value: unknown): value is JunctionReferentialAction =>
  typeof value === "string" && Object.hasOwn(JUNCTION_ACTIONS, value);

const isIndexType = (value: unknown): value is IndexType =>
  typeof value === "string" && Object.hasOwn(INDEX_TYPES, value);

const isGenerateKind = (value: unknown): value is AutoGenerateType =>
  typeof value === "string" && Object.hasOwn(GENERATE_KINDS, value);

const isNativeDialect = (value: unknown): value is NativeDialect =>
  typeof value === "string" &&
  NATIVE_DIALECTS.some((dialect) => dialect === value);

const isScalarTypeName = (value: unknown): value is ScalarType =>
  typeof value === "string" && SCALAR_TYPE_NAMES.has(value);

// =============================================================================
// NODE KEY SETS
// =============================================================================

const DOCUMENT_KEYS = ["version", "light", "enums", "models", "views"];
const ENUM_KEYS = ["values", "name"];
const MODEL_KEYS = [
  "table",
  "fields",
  "indexes",
  "ids",
  "uniques",
  "omit",
  "readOnly",
  "withoutRowid",
];
const INDEX_KEYS = ["fields", "name", "unique", "type", "where", "language"];
const COMPOUND_KEYS = ["fields", "name"];
const VIEW_KEYS = [
  "source",
  "query",
  "table",
  "materialized",
  "refresh",
  "indexes",
];
const NATIVE_KEYS = ["db", "type"];
const GENERATE_KEYS = ["kind", "prefix", "length", "implicit", "generate"];
const JUNCTION_KEYS = [
  "table",
  "model",
  "source",
  "target",
  "onDelete",
  "onUpdate",
  "onDeleteSides",
  "onUpdateSides",
];
const JUNCTION_SIDE_KEYS = ["source", "target"];
const VARIANT_JUNCTION_KEYS = ["table", "source", "target"];
const SCALAR_FIELD_KEYS = [
  "type",
  "native",
  "nativeByDialect",
  "nullable",
  "array",
  "id",
  "unique",
  "column",
  "default",
  "generate",
  "enum",
  "dimension",
  "precision",
  "scale",
  "withoutTimezone",
];

/**
 * Every key SOME field node declares.
 *
 * Used only when `type` names no field at all: the arm is then undecided, so
 * the keys that can still be called unknown are the ones no arm has. Reporting
 * `fields` beside an unknown `type` would be telling an author their `toOne`
 * key is wrong when the parser does not yet know it is not a `toOne`.
 */
const ANY_FIELD_KEYS = [
  ...new Set([
    ...SCALAR_FIELD_KEYS,
    ...relationKeys({ cardinality: "one", variants: false }),
    ...relationKeys({ cardinality: "many", variants: false }),
    ...relationKeys({ cardinality: "one", variants: true }),
    ...relationKeys({ cardinality: "many", variants: true }),
  ]),
];

/**
 * The keys one relation arm admits.
 *
 * The four arms are the four capability surfaces the factories publish — a
 * model-target `toOne` has `.fields()`, a variant-target `toOne` has
 * `.optional()`, and so on. Those surfaces exist only as TYPES over private
 * terminal classes, so the document's own exactness is stated here.
 */
function relationKeys(node: RelationArm): string[] {
  const keys = ["type", "name"];
  if (node.variants) {
    keys.push("variants", "values");
    keys.push(node.cardinality === "one" ? "optional" : "through");
    return keys;
  }
  keys.push("target");
  if (node.cardinality === "one") {
    keys.push("fields", "references", "onDelete", "onUpdate");
    return keys;
  }
  keys.push("junction");
  return keys;
}

type RelationArm = {
  readonly cardinality: "one" | "many";
  readonly variants: boolean;
};

// =============================================================================
// GUARDED VALUE READS
// =============================================================================

/**
 * Every element of a caller-supplied array, read through the one guarded
 * accessor. An array's INDEXES are ordinary properties, so each of them is
 * executable input exactly as a named key is.
 */
function elements(
  value: readonly unknown[],
  path: string,
  issues: DocumentIssues
): unknown[] {
  const read: unknown[] = [];
  for (let index = 0; index < value.length; index += 1) {
    read.push(member(value, String(index), path, issues));
  }
  return read;
}

function asRecord(
  value: unknown,
  path: string,
  issues: DocumentIssues,
  what: string
): Record<string, unknown> | undefined {
  if (inspectPlainRecord(value, path, issues, "J004")) return value;
  addIssue(issues, path, "J004", `${what} must be a plain JSON object`);
  return;
}

function asString(
  value: unknown,
  path: string,
  issues: DocumentIssues,
  what: string
): string | undefined {
  if (typeof value === "string") return value;
  addIssue(issues, path, "J004", `${what} must be a string`);
  return;
}

function asBoolean(
  value: unknown,
  path: string,
  issues: DocumentIssues,
  what: string
): boolean | undefined {
  if (typeof value === "boolean") return value;
  addIssue(issues, path, "J004", `${what} must be a boolean`);
  return;
}

function asNumber(
  value: unknown,
  path: string,
  issues: DocumentIssues,
  what: string
): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  addIssue(issues, path, "J004", `${what} must be a finite number`);
  return;
}

function asStringArray(
  value: unknown,
  path: string,
  issues: DocumentIssues,
  what: string
): string[] | undefined {
  if (!Array.isArray(value)) {
    addIssue(issues, path, "J004", `${what} must be an array of strings`);
    return;
  }
  // Every bad element is reported, not the first: an author fixing a list of
  // names should see the whole list's verdict in one pass. The array itself is
  // still refused — a partial one would build a declaration nobody wrote.
  const strings: string[] = [];
  let complete = true;
  for (const [position, entry] of elements(value, path, issues).entries()) {
    const text = asString(entry, pointer(path, String(position)), issues, what);
    if (text === undefined) {
      complete = false;
      continue;
    }
    strings.push(text);
  }
  return complete ? strings : undefined;
}

/**
 * A node's own keys, walked ONCE: an unknown key is refused, and an own key
 * whose value is explicitly `undefined` is refused too.
 *
 * Object input can carry `key: undefined`; JSON text cannot, and object input
 * describes exactly what JSON text can — so absence is spelled by omitting the
 * key, never by setting it to `undefined`. Read as absent, an own `undefined`
 * silently became a node the author did not write. This is the ONE place that
 * rule lives (external review 7); the OPTIONS bag is the deliberate exception
 * and reads its own way — `validate?: boolean` admits `undefined` by the TS
 * optional-property idiom, which refusing would fight.
 */
function optBool(
  node: Record<string, unknown>,
  key: string,
  path: string,
  issues: DocumentIssues
): boolean | undefined {
  const raw = member(node, key, path, issues);
  return raw === undefined
    ? undefined
    : asBoolean(raw, pointer(path, key), issues, `\`${key}\``);
}

function readArrayNode<T>(
  node: Record<string, unknown>,
  key: string,
  parentPath: string,
  issues: DocumentIssues,
  readItem: (entry: unknown, entryPath: string) => T | undefined
): T[] | undefined {
  const path = pointer(parentPath, key);
  const raw = member(node, key, parentPath, issues);
  if (raw === undefined) return;
  if (!Array.isArray(raw)) {
    addIssue(issues, path, "J004", `\`${key}\` must be an array`);
    return;
  }
  const out: T[] = [];
  for (const [position, entry] of elements(raw, path, issues).entries()) {
    const item = readItem(entry, pointer(path, String(position)));
    if (item !== undefined) out.push(item);
  }
  return out;
}

function optString(
  node: Record<string, unknown>,
  key: string,
  path: string,
  issues: DocumentIssues
): string | undefined {
  const raw = member(node, key, path, issues);
  return raw === undefined
    ? undefined
    : asString(raw, pointer(path, key), issues, `\`${key}\``);
}

function readRecordMap<T>(
  record: Record<string, unknown>,
  path: string,
  issues: DocumentIssues,
  keyWhat: string,
  readEntry: (value: unknown, entryPath: string) => T | undefined
): Record<string, T> {
  const map: Record<string, T> = {};
  for (const key of inspectKeys(record, path, issues, "J004")) {
    const entryPath = pointer(path, key);
    if (!refuseInvalidKey(key, entryPath, issues, keyWhat)) continue;
    const entry = readEntry(member(record, key, path, issues), entryPath);
    if (entry !== undefined) map[key] = entry;
  }
  return map;
}

function refuseUnknownKeys(
  record: Record<string, unknown>,
  allowed: readonly string[],
  path: string,
  issues: DocumentIssues
): void {
  for (const key of inspectKeys(record, path, issues, "J004")) {
    if (!allowed.includes(key)) {
      addIssue(
        issues,
        pointer(path, key),
        "J003",
        `Unknown key '${key}'; expected ${renderKeys(allowed)}`
      );
      continue;
    }
    if (member(record, key, path, issues) === undefined) {
      addIssue(
        issues,
        pointer(path, key),
        "J004",
        `'${key}' cannot be \`undefined\`; omit absent keys`
      );
    }
  }
}

function refuseInvalidKey(
  key: string,
  path: string,
  issues: DocumentIssues,
  what: string
): boolean {
  if (isValidSchemaIdentifier(key)) return true;
  addIssue(issues, path, "J005", `${what} '${key}' is not a valid identifier`);
  return false;
}

function renderKeys(keys: readonly string[]): string {
  return keys.map((key) => `'${key}'`).join(", ");
}

// =============================================================================
// DOCUMENT
// =============================================================================

export function readDocument(input: string | object): SchemaDocument {
  const issues: DocumentIssues = [];
  const value = intake(input, issues);
  throwIfRefused(issues);
  const node = asRecord(value, documentRoot, issues, "A schema document");
  if (node === undefined) throw refuseDocument(issues);
  refuseUnknownKeys(node, DOCUMENT_KEYS, documentRoot, issues);

  const version = member(node, "version", documentRoot, issues);
  if (version !== SCHEMA_DOCUMENT_VERSION) {
    addIssue(
      issues,
      pointer(documentRoot, "version"),
      "J002",
      `Unsupported version ${renderValue(version)}; expected version ${SCHEMA_DOCUMENT_VERSION}`
    );
    throw refuseDocument(issues);
  }

  const document: SchemaDocument = {
    version: SCHEMA_DOCUMENT_VERSION,
    models: readModels(node, issues),
  };
  if (optBool(node, "light", documentRoot, issues)) document.light = true;
  const enums = readEnums(node, issues);
  if (enums !== undefined) document.enums = enums;
  const views = readViews(node, issues);
  if (views !== undefined) document.views = views;
  resolveReferences(document, issues);
  throwIfRefused(issues);
  return document;
}

function intake(input: string | object, issues: DocumentIssues): unknown {
  if (typeof input !== "string") return input;
  try {
    return JSON.parse(input);
  } catch (thrown) {
    addIssue(issues, documentRoot, "J001", `Invalid JSON: ${String(thrown)}`);
    return;
  }
}

function readEnums(
  node: Record<string, unknown>,
  issues: DocumentIssues
): Record<string, EnumDocument> | undefined {
  const path = pointer(documentRoot, "enums");
  const raw = member(node, "enums", documentRoot, issues);
  if (raw === undefined) return;
  const record = asRecord(raw, path, issues, "`enums`");
  return (
    record &&
    readRecordMap(record, path, issues, "Enum reference", (v, p) =>
      readEnumNode(v, p, issues)
    )
  );
}

function readEnumNode(
  value: unknown,
  path: string,
  issues: DocumentIssues
): EnumDocument | undefined {
  const node = asRecord(value, path, issues, "Enum definition");
  if (node === undefined) return;
  refuseUnknownKeys(node, ENUM_KEYS, path, issues);
  const values = asStringArray(
    member(node, "values", path, issues),
    pointer(path, "values"),
    issues,
    "`values`"
  );
  if (values === undefined) return;
  const definition: EnumDocument = { values };
  const name = optString(node, "name", path, issues);
  if (name !== undefined) definition.name = name;
  return definition;
}

function readModels(
  node: Record<string, unknown>,
  issues: DocumentIssues
): Record<string, ModelDocument> {
  const path = pointer(documentRoot, "models");
  const record = asRecord(
    member(node, "models", documentRoot, issues),
    path,
    issues,
    "`models`"
  );
  return record === undefined
    ? {}
    : readRecordMap(record, path, issues, "Model key", (v, p) =>
        readModelNode(v, p, issues)
      );
}

function readViews(
  node: Record<string, unknown>,
  issues: DocumentIssues
): Record<string, ViewDocument> | undefined {
  const path = pointer(documentRoot, "views");
  const raw = member(node, "views", documentRoot, issues);
  if (raw === undefined) return;
  const record = asRecord(raw, path, issues, "`views`");
  return (
    record &&
    readRecordMap(record, path, issues, "View key", (v, p) =>
      readViewNode(v, p, issues)
    )
  );
}

function readViewNode(
  value: unknown,
  path: string,
  issues: DocumentIssues
): ViewDocument | undefined {
  const node = asRecord(value, path, issues, "View");
  if (node === undefined) return;
  refuseUnknownKeys(node, VIEW_KEYS, path, issues);
  const source = asString(
    member(node, "source", path, issues),
    pointer(path, "source"),
    issues,
    "`source`"
  );
  const query = readViewQuery(node, path, issues);
  if (source === undefined || query === undefined) return;
  const view: ViewDocument = { source, query };
  const table = optString(node, "table", path, issues);
  if (table !== undefined) view.table = table;
  if (optBool(node, "materialized", path, issues)) view.materialized = true;
  const refresh = member(node, "refresh", path, issues);
  if (refresh === "auto" && view.materialized) view.refresh = "auto";
  else if (refresh !== undefined)
    addIssue(
      issues,
      pointer(path, "refresh"),
      "J004",
      '`refresh` must be "auto" with `materialized: true`'
    );
  const indexes = readIndexes(node, path, issues);
  if (indexes !== undefined) view.indexes = indexes;
  return view;
}

function readViewQuery(
  node: Record<string, unknown>,
  viewPath: string,
  issues: DocumentIssues
): Record<string, JsonValue> | undefined {
  const path = pointer(viewPath, "query");
  const record = asRecord(
    member(node, "query", viewPath, issues),
    path,
    issues,
    "`query`"
  );
  if (record === undefined) return;
  if (reservedKey(inspectKeys(record, path, issues, "J004")) !== undefined) {
    addIssue(issues, path, "J004", "`query` cannot be a tagged value");
    return;
  }
  return readValueRecord(record, path, issues, "query");
}

// =============================================================================
// MODEL
// =============================================================================

function readModelNode(
  value: unknown,
  path: string,
  issues: DocumentIssues
): ModelDocument | undefined {
  const node = asRecord(value, path, issues, "Model");
  if (node === undefined) return;
  refuseUnknownKeys(node, MODEL_KEYS, path, issues);
  const model: ModelDocument = { fields: readFields(node, path, issues) };

  const table = optString(node, "table", path, issues);
  if (table !== undefined) model.table = table;
  const indexes = readIndexes(node, path, issues);
  if (indexes !== undefined) model.indexes = indexes;
  const ids = readCompoundKeys(node, "ids", path, issues);
  if (ids !== undefined) model.ids = ids;
  const uniques = readCompoundKeys(node, "uniques", path, issues);
  if (uniques !== undefined) model.uniques = uniques;
  const omit = readOmit(node, path, issues);
  if (omit !== undefined) model.omit = omit;
  const readOnly = member(node, "readOnly", path, issues);
  if (readOnly === true) model.readOnly = true;
  else if (readOnly !== undefined)
    addIssue(
      issues,
      pointer(path, "readOnly"),
      "J004",
      "readOnly must be true"
    );
  if (optBool(node, "withoutRowid", path, issues)) model.withoutRowid = true;
  return model;
}

function readFields(
  node: Record<string, unknown>,
  modelPath: string,
  issues: DocumentIssues
): Record<string, FieldDocument> {
  const path = pointer(modelPath, "fields");
  const record = asRecord(
    member(node, "fields", modelPath, issues),
    path,
    issues,
    "`fields`"
  );
  return record === undefined
    ? {}
    : readRecordMap(record, path, issues, "Field key", (v, p) =>
        readFieldNode(v, p, issues)
      );
}

function readIndexes(
  node: Record<string, unknown>,
  modelPath: string,
  issues: DocumentIssues
): IndexDocument[] | undefined {
  return readArrayNode(node, "indexes", modelPath, issues, (entry, entryPath) =>
    readIndexNode(entry, entryPath, issues)
  );
}

function readIndexNode(
  value: unknown,
  path: string,
  issues: DocumentIssues
): IndexDocument | undefined {
  const node = asRecord(value, path, issues, "Index");
  if (node === undefined) return;
  if (inspectKeys(node, path, issues, "J004").includes("where")) {
    addIssue(
      issues,
      pointer(path, "where"),
      "J009",
      "`where` is refused in v1 (raw SQL)"
    );
  }
  refuseUnknownKeys(node, INDEX_KEYS, path, issues);
  const fields = asStringArray(
    member(node, "fields", path, issues),
    pointer(path, "fields"),
    issues,
    "`fields`"
  );
  if (fields === undefined) return;
  const index: IndexDocument = { fields };
  const name = optString(node, "name", path, issues);
  if (name !== undefined) index.name = name;
  const unique = optBool(node, "unique", path, issues);
  if (unique !== undefined) index.unique = unique;
  const type = member(node, "type", path, issues);
  if (type !== undefined) {
    if (isIndexType(type)) {
      index.type = type;
    } else {
      addIssue(
        issues,
        pointer(path, "type"),
        "J004",
        `\`type\` must be ${renderKeys(Object.keys(INDEX_TYPES))}`
      );
    }
  }
  const language = optString(node, "language", path, issues);
  if (language !== undefined) index.language = language;
  return index;
}

function readCompoundKeys(
  node: Record<string, unknown>,
  key: "ids" | "uniques",
  modelPath: string,
  issues: DocumentIssues
): CompoundKeyDocument[] | undefined {
  return readArrayNode(node, key, modelPath, issues, (entry, entryPath) =>
    readCompoundKeyNode(entry, entryPath, issues)
  );
}

function readCompoundKeyNode(
  value: unknown,
  path: string,
  issues: DocumentIssues
): CompoundKeyDocument | undefined {
  const node = asRecord(value, path, issues, "Compound key");
  if (node === undefined) return;
  refuseUnknownKeys(node, COMPOUND_KEYS, path, issues);
  const fields = asStringArray(
    member(node, "fields", path, issues),
    pointer(path, "fields"),
    issues,
    "`fields`"
  );
  if (fields === undefined) return;
  const constraint: CompoundKeyDocument = { fields };
  const name = optString(node, "name", path, issues);
  if (name !== undefined) constraint.name = name;
  return constraint;
}

function readOmit(
  node: Record<string, unknown>,
  modelPath: string,
  issues: DocumentIssues
): string[] | undefined {
  const raw = member(node, "omit", modelPath, issues);
  if (raw === undefined) return;
  return asStringArray(raw, pointer(modelPath, "omit"), issues, "`omit`");
}

// =============================================================================
// FIELD
// =============================================================================

function readFieldNode(
  value: unknown,
  path: string,
  issues: DocumentIssues
): FieldDocument | undefined {
  const node = asRecord(value, path, issues, "Field");
  if (node === undefined) return;
  const type = member(node, "type", path, issues);
  if (type === "toOne" || type === "toMany") {
    return readRelationField(node, type, path, issues);
  }
  if (isScalarTypeName(type)) {
    return readScalarField(node, type, path, issues);
  }
  addIssue(
    issues,
    pointer(path, "type"),
    "J004",
    `\`type\` must be 'toOne', 'toMany', or ${renderKeys([...SCALAR_TYPE_NAMES])}`
  );
  refuseUnknownKeys(node, ANY_FIELD_KEYS, path, issues);
  return;
}

function readScalarField(
  node: Record<string, unknown>,
  type: ScalarType,
  path: string,
  issues: DocumentIssues
): ScalarFieldDocument | undefined {
  refuseUnknownKeys(node, SCALAR_FIELD_KEYS, path, issues);
  const field = readScalarArm(node, type, path, issues);
  if (field === undefined) return;

  readFlag(node, "nullable", path, issues, field);
  readFlag(node, "array", path, issues, field);
  readFlag(node, "id", path, issues, field);
  readFlag(node, "unique", path, issues, field);
  readFlag(node, "withoutTimezone", path, issues, field);

  const column = optString(node, "column", path, issues);
  if (column !== undefined) field.column = column;
  const dimension = member(node, "dimension", path, issues);
  if (dimension !== undefined) {
    if (type === "point") {
      refusePointModifier("dimension", path, issues);
    } else {
      const size = asNumber(
        dimension,
        pointer(path, "dimension"),
        issues,
        "`dimension`"
      );
      if (size !== undefined) field.dimension = size;
    }
  }
  if (type !== "decimal") {
    refuseDecimalDomainBound(node, "precision", path, issues);
    refuseDecimalDomainBound(node, "scale", path, issues);
  }
  const native = member(node, "native", path, issues);
  if (native !== undefined) {
    if (field.type === "point") {
      refusePointModifier("native", path, issues);
    } else if (field.type === "decimal") {
      addIssue(
        issues,
        pointer(path, "native"),
        "J003",
        "`native` is not allowed on decimal fields"
      );
    } else {
      const nativeType = readNativeNode(
        native,
        pointer(path, "native"),
        issues
      );
      if (nativeType !== undefined) field.native = nativeType;
    }
  }
  const byDialect = member(node, "nativeByDialect", path, issues);
  if (byDialect !== undefined) {
    if (field.type === "point") {
      refusePointModifier("nativeByDialect", path, issues);
    } else if (field.type === "decimal" || native !== undefined) {
      addIssue(
        issues,
        pointer(path, "nativeByDialect"),
        "J003",
        field.type === "decimal"
          ? "`nativeByDialect` is not allowed on decimal fields"
          : "Use either `native` or `nativeByDialect`, not both"
      );
    } else {
      const map = readNativeByDialectNode(
        byDialect,
        pointer(path, "nativeByDialect"),
        issues
      );
      if (map !== undefined) field.nativeByDialect = map;
    }
  }
  const generate = member(node, "generate", path, issues);
  if (generate !== undefined) {
    if (type === "point") {
      refusePointModifier("generate", path, issues);
    } else {
      const declaration = readGenerateNode(
        generate,
        pointer(path, "generate"),
        issues,
        field.id === true
      );
      if (declaration !== undefined) field.generate = declaration;
    }
  }
  const defaultValue = member(node, "default", path, issues);
  if (defaultValue !== undefined) {
    const literal = readDefaultValue(
      defaultValue,
      pointer(path, "default"),
      issues
    );
    if (literal !== undefined) field.default = literal;
  }
  return field;
}

function readRequiredDomainBound(
  node: Record<string, unknown>,
  key: "precision" | "scale",
  path: string,
  issues: DocumentIssues
): number | undefined {
  const value = member(node, key, path, issues);
  if (value === undefined) {
    addIssue(
      issues,
      pointer(path, key),
      "J004",
      `Decimal field requires \`${key}\``
    );
    return;
  }
  return asNumber(value, pointer(path, key), issues, `\`${key}\``);
}

function refuseDecimalDomainBound(
  node: Record<string, unknown>,
  key: "precision" | "scale",
  path: string,
  issues: DocumentIssues
): void {
  if (member(node, key, path, issues) === undefined) return;
  addIssue(
    issues,
    pointer(path, key),
    "J003",
    `\`${key}\` is only valid on 'decimal'`
  );
}

function readScalarArm(
  node: Record<string, unknown>,
  type: ScalarType,
  path: string,
  issues: DocumentIssues
): ScalarFieldDocument | undefined {
  const raw = member(node, "enum", path, issues);
  const enumPath = pointer(path, "enum");
  if (type !== "enum") {
    if (raw !== undefined) {
      addIssue(issues, enumPath, "J003", "`enum` is only valid on 'enum'");
    }
    if (type === "decimal") {
      const precision = readRequiredDomainBound(
        node,
        "precision",
        path,
        issues
      );
      const scale = readRequiredDomainBound(node, "scale", path, issues);
      if (precision === undefined || scale === undefined) return;
      return { type, precision, scale };
    }
    return { type };
  }
  if (raw === undefined) {
    addIssue(issues, enumPath, "J004", "Enum field requires `enum`");
    return;
  }
  if (typeof raw === "string") return { type, enum: raw };
  const values = asStringArray(raw, enumPath, issues, "`enum`");
  return values && { type, enum: values };
}

type ScalarFlagKey = "nullable" | "array" | "id" | "unique" | "withoutTimezone";

function readFlag(
  node: Record<string, unknown>,
  key: ScalarFlagKey,
  path: string,
  issues: DocumentIssues,
  field: ScalarFieldDocument
): void {
  const raw = member(node, key, path, issues);
  if (raw === undefined) return;
  if (key === "nullable") {
    const flag = asBoolean(raw, pointer(path, key), issues, `\`${key}\``);
    if (flag !== undefined) field.nullable = flag;
    return;
  }
  if (field.type === "point") {
    refusePointModifier(key, path, issues);
    return;
  }
  const flag = asBoolean(raw, pointer(path, key), issues, `\`${key}\``);
  if (flag !== undefined) field[key] = flag;
}

function refusePointModifier(
  key: string,
  path: string,
  issues: DocumentIssues
): void {
  addIssue(
    issues,
    pointer(path, key),
    "J007",
    `'point' has no '${key}' modifier`
  );
}

function readNativeNode(
  value: unknown,
  path: string,
  issues: DocumentIssues
): NativeType | undefined {
  const node = asRecord(value, path, issues, "`native`");
  if (node === undefined) return;
  refuseUnknownKeys(node, NATIVE_KEYS, path, issues);
  const db = member(node, "db", path, issues);
  const type = asString(
    member(node, "type", path, issues),
    pointer(path, "type"),
    issues,
    "`native.type`"
  );
  if (!isNativeDialect(db)) {
    addIssue(
      issues,
      pointer(path, "db"),
      "J004",
      `\`native.db\` must be ${renderKeys(NATIVE_DIALECTS)}`
    );
    return;
  }
  if (type === undefined) return;
  if (!isNativeTypeInCatalog(db, type)) {
    addIssue(issues, pointer(path, "type"), "J011", nativeTypeRefusal(db));
    return;
  }
  return { db, type };
}

function readNativeByDialectNode(
  value: unknown,
  path: string,
  issues: DocumentIssues
): NativeTypeMap | undefined {
  const node = asRecord(value, path, issues, "`nativeByDialect`");
  if (node === undefined) return;
  refuseUnknownKeys(node, NATIVE_DIALECTS, path, issues);
  const map: {
    pg?: DialectNativeType<"pg">;
    mysql?: DialectNativeType<"mysql">;
    sqlite?: DialectNativeType<"sqlite">;
    bigquery?: DialectNativeType<"bigquery">;
  } = {};
  const pg = readDialectEntry(node, "pg", path, issues);
  if (pg !== undefined) map.pg = pg;
  const mysql = readDialectEntry(node, "mysql", path, issues);
  if (mysql !== undefined) map.mysql = mysql;
  const sqlite = readDialectEntry(node, "sqlite", path, issues);
  if (sqlite !== undefined) map.sqlite = sqlite;
  const bigquery = readDialectEntry(node, "bigquery", path, issues);
  if (bigquery !== undefined) map.bigquery = bigquery;
  return map;
}

function readDialectEntry<Dialect extends NativeDialect>(
  node: Record<string, unknown>,
  dialect: Dialect,
  path: string,
  issues: DocumentIssues
): DialectNativeType<Dialect> | undefined {
  const value = member(node, dialect, path, issues);
  if (value === undefined) return;
  const entryPath = pointer(path, dialect);
  const entry = readNativeNode(value, entryPath, issues);
  if (entry === undefined) return;
  if (entry.db !== dialect) {
    addIssue(
      issues,
      pointer(entryPath, "db"),
      "J004",
      `'${dialect}' entry \`db\` must be '${dialect}'`
    );
    return;
  }
  return { db: dialect, type: entry.type };
}

function readGenerateNode(
  value: unknown,
  path: string,
  issues: DocumentIssues,
  isKey: boolean
): GenerateDocument | undefined {
  const node = asRecord(value, path, issues, "`generate`");
  if (node === undefined) return;
  refuseUnknownKeys(node, GENERATE_KEYS, path, issues);
  const kind = member(node, "kind", path, issues);
  if (!isGenerateKind(kind)) {
    addIssue(
      issues,
      pointer(path, "kind"),
      "J004",
      `\`generate.kind\` must be ${renderKeys(Object.keys(GENERATE_KINDS))}`
    );
    return;
  }
  const declaration: GenerateDocument = { kind };
  const generated = member(node, "generate", path, issues);
  if (generated !== undefined) {
    const flag = asBoolean(
      generated,
      pointer(path, "generate"),
      issues,
      "`generate`"
    );
    if (kind === "now" || kind === "updatedAt" || kind === "increment") {
      addIssue(
        issues,
        pointer(path, "generate"),
        "J004",
        "`generate` boolean is only for string ID formats"
      );
    } else if (flag !== undefined) declaration.generate = flag;
  }
  const prefix = optString(node, "prefix", path, issues);
  if (prefix !== undefined) declaration.prefix = prefix;
  const length = member(node, "length", path, issues);
  if (length !== undefined) {
    const size = asNumber(length, pointer(path, "length"), issues, "`length`");
    if (size !== undefined) declaration.length = size;
  }
  if (optBool(node, "implicit", path, issues)) {
    if (kind !== "ulid") {
      addIssue(
        issues,
        pointer(path, "implicit"),
        "J004",
        '`generate.implicit` requires `kind: "ulid"`'
      );
    } else if (isKey) {
      declaration.implicit = true;
    } else {
      addIssue(
        issues,
        pointer(path, "implicit"),
        "J004",
        "`generate.implicit` requires `id: true`"
      );
    }
  }
  return declaration;
}

// =============================================================================
// RELATION
// =============================================================================

function readRelationField(
  node: Record<string, unknown>,
  type: "toOne" | "toMany",
  path: string,
  issues: DocumentIssues
): RelationFieldDocument | undefined {
  const target = member(node, "target", path, issues);
  const variants = member(node, "variants", path, issues);
  if ((target === undefined) === (variants === undefined)) {
    addIssue(
      issues,
      path,
      "J004",
      "Relation requires either `target` or `variants`"
    );
    return;
  }
  const cardinality = type === "toOne" ? "one" : "many";
  refuseUnknownKeys(
    node,
    relationKeys({ cardinality, variants: variants !== undefined }),
    path,
    issues
  );
  const name = optString(node, "name", path, issues);
  if (target === undefined) {
    return readVariantTargetArm(
      node,
      { type, variants },
      name,
      cardinality,
      path,
      issues
    );
  }
  const key = asString(target, pointer(path, "target"), issues, "`target`");
  if (key === undefined) return;
  return readModelTargetArm(
    node,
    { type, target: key },
    name,
    cardinality,
    path,
    issues
  );
}

function readModelTargetArm(
  node: Record<string, unknown>,
  relation: ModelTargetDocument,
  name: string | undefined,
  cardinality: "one" | "many",
  path: string,
  issues: DocumentIssues
): ModelTargetDocument {
  if (name !== undefined) relation.name = name;
  if (cardinality === "many") {
    const junction = member(node, "junction", path, issues);
    if (junction !== undefined) {
      const overrides = readJunctionNode(
        junction,
        pointer(path, "junction"),
        issues
      );
      if (overrides !== undefined) relation.junction = overrides;
    }
    return relation;
  }
  for (const key of ["fields", "references"] as const) {
    const raw = member(node, key, path, issues);
    if (raw === undefined) continue;
    const keys = asStringArray(raw, pointer(path, key), issues, `\`${key}\``);
    if (keys !== undefined) relation[key] = keys;
  }
  for (const key of ["onDelete", "onUpdate"] as const) {
    const raw = member(node, key, path, issues);
    if (raw === undefined) continue;
    if (isReferentialAction(raw)) {
      relation[key] = raw;
      continue;
    }
    addIssue(
      issues,
      pointer(path, key),
      "J004",
      `\`${key}\` must be ${renderKeys(Object.keys(REFERENTIAL_ACTIONS))}`
    );
  }
  return relation;
}

function readVariantTargetArm(
  node: Record<string, unknown>,
  relation: { type: "toOne" | "toMany"; variants: unknown },
  name: string | undefined,
  cardinality: "one" | "many",
  path: string,
  issues: DocumentIssues
): VariantTargetDocument | undefined {
  const map = readStringMap(
    relation.variants,
    pointer(path, "variants"),
    issues,
    "`variants`"
  );
  if (map === undefined) return;
  const declaration: VariantTargetDocument = {
    type: relation.type,
    variants: map,
  };
  if (name !== undefined) declaration.name = name;
  const values = member(node, "values", path, issues);
  if (values !== undefined) {
    const bag = readStringMap(
      values,
      pointer(path, "values"),
      issues,
      "`values`"
    );
    if (bag !== undefined) declaration.values = bag;
  }
  if (cardinality === "one") {
    const optional = optBool(node, "optional", path, issues);
    if (optional !== undefined) declaration.optional = optional;
    return declaration;
  }
  const through = member(node, "through", path, issues);
  if (through !== undefined) {
    const junctions = readThroughMap(through, pointer(path, "through"), issues);
    if (junctions !== undefined) declaration.through = junctions;
  }
  return declaration;
}

function readStringMap(
  value: unknown,
  path: string,
  issues: DocumentIssues,
  what: string
): Record<string, string> | undefined {
  const record = asRecord(value, path, issues, what);
  return (
    record &&
    readRecordMap(record, path, issues, "Variant key", (v, p) =>
      asString(v, p, issues, what)
    )
  );
}

function readThroughMap(
  value: unknown,
  path: string,
  issues: DocumentIssues
): Record<string, VariantJunctionDocument> | undefined {
  const record = asRecord(value, path, issues, "`through`");
  return (
    record &&
    readRecordMap(record, path, issues, "Variant key", (v, p) =>
      readVariantJunctionNode(v, p, issues)
    )
  );
}

function readVariantJunctionNode(
  value: unknown,
  path: string,
  issues: DocumentIssues
): VariantJunctionDocument | undefined {
  const node = asRecord(value, path, issues, "Member junction");
  if (node === undefined) return;
  refuseUnknownKeys(node, VARIANT_JUNCTION_KEYS, path, issues);
  const req = (k: string) =>
    asString(
      member(node, k, path, issues),
      pointer(path, k),
      issues,
      `\`${k}\``
    );
  const table = req("table");
  const source = req("source");
  const target = req("target");
  if (table === undefined || source === undefined || target === undefined) {
    return;
  }
  return { table, source, target };
}

function readJunctionNode(
  value: unknown,
  path: string,
  issues: DocumentIssues
): JunctionDocument | undefined {
  const node = asRecord(value, path, issues, "`junction`");
  if (node === undefined) return;
  refuseUnknownKeys(node, JUNCTION_KEYS, path, issues);
  if (inspectKeys(node, path, issues, "J004").length === 0) {
    addIssue(
      issues,
      path,
      "J004",
      "`junction` must declare at least one option"
    );
    return;
  }
  const names: JunctionNamesDocument = {};
  for (const key of ["table", "model", "source", "target"] as const) {
    const text = optString(node, key, path, issues);
    if (text !== undefined) names[key] = text;
  }
  if (names.table !== undefined && names.model !== undefined)
    addIssue(
      issues,
      path,
      "J004",
      "`junction` takes 'table' or 'model', never both"
    );
  const onDelete = readJunctionActionSpelling(node, "onDelete", path, issues);
  const onUpdate = readJunctionActionSpelling(node, "onUpdate", path, issues);
  return {
    ...names,
    ...(typeof onDelete === "string"
      ? { onDelete }
      : onDelete && { onDeleteSides: onDelete }),
    ...(typeof onUpdate === "string"
      ? { onUpdate }
      : onUpdate && { onUpdateSides: onUpdate }),
  };
}

function readJunctionActionSpelling(
  node: Record<string, unknown>,
  key: "onDelete" | "onUpdate",
  path: string,
  issues: DocumentIssues
): JunctionReferentialAction | JunctionSidesDocument | undefined {
  const raw = member(node, key, path, issues);
  const sidesKey = `${key}Sides` as const;
  const rawSides = member(node, sidesKey, path, issues);
  if (raw !== undefined && rawSides !== undefined) {
    addIssue(
      issues,
      pointer(path, sidesKey),
      "J004",
      `Use \`${key}\` or \`${sidesKey}\`, not both`
    );
    return;
  }
  if (rawSides !== undefined) {
    return readJunctionSides(
      rawSides,
      pointer(path, sidesKey),
      issues,
      sidesKey
    );
  }
  if (raw === undefined) return;
  return readJunctionAction(raw, pointer(path, key), issues, key);
}

function readJunctionSides(
  value: unknown,
  path: string,
  issues: DocumentIssues,
  key: "onDeleteSides" | "onUpdateSides"
): JunctionSidesDocument | undefined {
  const node = asRecord(value, path, issues, `\`${key}\``);
  if (node === undefined) return;
  refuseUnknownKeys(node, JUNCTION_SIDE_KEYS, path, issues);
  const readSide = (side: "source" | "target") => {
    const raw = member(node, side, path, issues);
    if (raw !== undefined) {
      return readJunctionAction(
        raw,
        pointer(path, side),
        issues,
        `${key}.${side}`
      );
    }
    addIssue(
      issues,
      pointer(path, side),
      "J004",
      `\`${key}\` requires '${side}'`
    );
    return;
  };
  const source = readSide("source");
  const target = readSide("target");
  if (source === undefined || target === undefined) return;
  return { source, target };
}

function readJunctionAction(
  raw: unknown,
  path: string,
  issues: DocumentIssues,
  key: string
): JunctionReferentialAction | undefined {
  if (isJunctionAction(raw)) return raw;
  addIssue(
    issues,
    path,
    "J004",
    `\`${key}\` must be ${renderKeys(Object.keys(JUNCTION_ACTIONS))}; 'setNull' cannot null a membership-key member`
  );
  return;
}

// =============================================================================
// DOCUMENT-LOCAL REFERENCES
// =============================================================================

function resolveReferences(
  document: SchemaDocument,
  issues: DocumentIssues
): void {
  const modelsPath = pointer(documentRoot, "models");
  for (const [modelKey, model] of Object.entries(document.models)) {
    const modelPath = pointer(modelsPath, modelKey);
    const fieldsPath = pointer(modelPath, "fields");
    for (const [fieldKey, field] of Object.entries(model.fields)) {
      resolveTargetReferences(
        document,
        field,
        pointer(fieldsPath, fieldKey),
        issues
      );
    }
    resolveOmitReferences(model, modelPath, issues);
  }
  resolveViewReferences(document, issues);
}

function resolveViewReferences(
  document: SchemaDocument,
  issues: DocumentIssues
): void {
  const views = document.views ?? {};
  const viewsPath = pointer(documentRoot, "views");
  for (const [viewKey, view] of Object.entries(views)) {
    const viewPath = pointer(viewsPath, viewKey);
    if (Object.hasOwn(document.models, viewKey)) {
      addIssue(
        issues,
        viewPath,
        "J013",
        `'${viewKey}' is in both \`models\` and \`views\``
      );
    }
    const sourcePath = pointer(viewPath, "source");
    if (
      !(
        Object.hasOwn(document.models, view.source) ||
        Object.hasOwn(views, view.source)
      )
    ) {
      addIssue(
        issues,
        sourcePath,
        "J006",
        `\`source\` '${view.source}' not in \`models\` or \`views\``
      );
      continue;
    }
    if (readsItself(views, viewKey)) {
      addIssue(
        issues,
        sourcePath,
        "J012",
        `View '${viewKey}' reads itself in a cycle`
      );
    }
  }
}

function readsItself(
  views: Readonly<Record<string, ViewDocument>>,
  viewKey: string
): boolean {
  const followed = new Set<string>();
  let key = views[viewKey]?.source;
  while (key !== undefined && Object.hasOwn(views, key)) {
    if (key === viewKey) return true;
    if (followed.has(key)) return false;
    followed.add(key);
    key = views[key]?.source;
  }
  return false;
}

function resolveTargetReferences(
  document: SchemaDocument,
  field: FieldDocument,
  path: string,
  issues: DocumentIssues
): void {
  if (!isRelationField(field)) return;
  if (field.target !== undefined) {
    refuseUnknownModel(document, field.target, pointer(path, "target"), issues);
  }
  if (field.junction?.model !== undefined) {
    refuseUnknownModel(
      document,
      field.junction.model,
      pointer(path, "junction", "model"),
      issues
    );
  }
  for (const [variantKey, target] of Object.entries(field.variants ?? {})) {
    refuseUnknownModel(
      document,
      target,
      pointer(path, "variants", variantKey),
      issues
    );
  }
}

function refuseUnknownModel(
  document: SchemaDocument,
  target: string,
  path: string,
  issues: DocumentIssues
): void {
  if (Object.hasOwn(document.models, target)) return;
  addIssue(issues, path, "J006", `Model '${target}' not in \`models\``);
}

function resolveOmitReferences(
  model: ModelDocument,
  modelPath: string,
  issues: DocumentIssues
): void {
  for (const [position, name] of (model.omit ?? []).entries()) {
    const field = model.fields[name];
    if (field !== undefined && !isRelationField(field)) continue;
    addIssue(
      issues,
      pointer(modelPath, "omit", String(position)),
      "J006",
      `\`omit\` '${name}' is not a scalar field`
    );
  }
}
