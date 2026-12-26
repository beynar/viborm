/**
 * The one reading of a provider's rows: a `Shape`, the vocabulary a statement
 * is read back in, compiled into closures that answer public values.
 *
 * It is driven by data alone. A shape says what each cell is, a
 * {@link DecodeProfile} how the dialect spells it, a {@link DecodeRuntime}
 * what one execution's driver adds; nothing here knows a model, an adapter or
 * a driver, so an executor that carries a serialized shape and no schema reads
 * its rows through the same code. That is also why a refusal here is a plain
 * error: whoever runs the statement owns the public one
 * (`SqlOperationContext.failure` for the engine).
 *
 * It imports codecs and nothing above them: no error class, schema, driver,
 * dialect or engine module.
 */
import { readArrayLiteralText } from "@adapters/shared/array-literal";
import { POLYMORPHIC_COLLECTION_ORPHANS_KEY } from "@query-engine/result-aliases";
import { normalizeBinaryValue } from "@validation/primitives/binary-shapes";
import {
  type DateTimePhysicalForm,
  decodePhysicalDateTime,
  decodeProviderTimestamp,
} from "@validation/primitives/datetime-physical-codec";
import {
  isDateTimeClock,
  isDateTimeInstant,
} from "@validation/primitives/datetime-values";
import { canonicalGeoPoint } from "@validation/primitives/geo-point-core";
import {
  decodePhysicalId,
  type IdentifierColumn,
} from "@validation/primitives/id-codec";
import {
  carriesRepeatedKey,
  DEFAULT_MAX_OCCURRENCES,
  type NormalizedRecurrence,
} from "@validation/relations/recurrence-core";
import {
  isPlainRecord,
  isRecord,
  isUint8Array,
} from "@validation/value-guards";
import {
  type DecimalDescriptor,
  type DecimalPhysicalRepresentation,
  decimalReader,
  decodeDecimalList,
} from "./decimal-result";

const isArr = Array.isArray;
const hasOwn = Object.hasOwn;

type Input = Record<string, unknown>;

export type Leaf = {
  kind: "scalar";
  type: string;
  nullable: boolean;
  /**
   * The DECLARING scalar, for consumers that compile a value codec from it.
   *
   * The fields beside it are a projection of this object's state, which SQL
   * lowering and row decoding read; a codec owner such as
   * a result value codec is addressed by the object itself and must
   * never re-dispatch on `type`, which would be a second scalar-meaning
   * authority (g4/unit03/note.md FU.6 B-1c). Absent on the leaves no declared
   * scalar produces — `_count`, `exist`, a non-decimal `_avg`, `_distance` —
   * whose meaning is the aggregate's, not a column's.
   */
  scalar?: object;
  /** A list column: the container decodes once, then each member as `type`. */
  list?: boolean;
  decimal?: DecimalDescriptor;
  /**
   * A `_sum` answering outside the field's domain: a decimal keeps the field
   * scale and drops its precision, a bigint may leave the int64 range, a
   * number may be `±Infinity`, and an int past 2^53 is the nearest double, as
   * a number sum is; `splitSum` states which travel as two parts.
   */
  widened?: boolean;
  /**
   * A widened sum the statement carries as `[high, low]`, so that no
   * intermediate total overflows or rounds, and how the two are joined.
   */
  splitSum?: "number" | "integer";
  /** The declared physical timestamp spelling of this column. */
  dateTime?: DateTimePhysicalForm;
  /**
   * The column's identifier domain and what it physically holds, resolved
   * once per (adapter, model, field) — a foreign key's DERIVED domain and a
   * private carrier column's referenced key included (`identifier.ts`).
   */
  id?: IdentifierColumn;
  enumValues?: ReadonlySet<string> | readonly string[];
  dimension?: number;
  /**
   * A time-step period (`groupBy`'s `{ column: step }`): the adapter's
   * `YYYY-MM-DD AD|BC` text of its first day, published as an ISO day. A
   * period may begin outside the DateTime domain (the week of 0000-01-01, the
   * year a zone moves 9999-12-31 into), so it is read as a calendar day, not
   * through the instant codec.
   */
  period?: true;
};
export type ProjectionShape =
  | {
      kind: "object";
      /**
       * `false` where the statement ALWAYS builds this document and says so —
       * a relation `_count` carrier. A provider `null` there is a malformed
       * row, not an absent relation. Left unset (nullable) everywhere a row
       * may genuinely be absent: a to-one relation, a variant arm. An
       * aggregate carrier (`_count`/`_sum`/`_avg`/`_min`/`_max` of
       * `aggregate`/`groupBy`) is always built too but is left unset, so a
       * provider `null` there publishes `null`: a compatibility answer
       * `tests/raptor3/result-decoder.test.ts` pins, not a stated contract.
       */
      nullable?: boolean;
      fields: Record<string, ProjectionShape | Leaf>;
      /**
       * Read-gated members (K5): each is present only where its gate, one of
       * `gates`, reads true; where it reads false the member is left out, or,
       * when the caller named it, the read fails at `refused`.
       */
      gated?: Readonly<Record<string, GatedMember>>;
      /** The boolean members the row carries for `gated`, never published. */
      gates?: readonly string[];
    }
  | CollectionShape
  | {
      kind: "variants";
      /** The public slot, for the refusal that names it. */
      relation: string;
      many: false;
      arms: Record<string, ProjectionShape>;
    }
  | {
      kind: "variants";
      relation: string;
      /** A junction-carried slot: each arm is a collection of its rows. */
      many: true;
      arms: Record<string, CollectionShape>;
    }
  | {
      kind: "recursive";
      relation: string;
      many: boolean;
      optional: boolean;
      recurrence: NormalizedRecurrence;
      row: ProjectionShape;
      identity: readonly Leaf[];
    };
export type Shape = ProjectionShape;
/**
 * The `JSON.stringify` replacer that writes a {@link Shape} as data: a leaf's
 * other members already state what its declaring scalar says, and a set of enum
 * values is listed.
 */
export function shapeAsData(
  this: unknown,
  key: string,
  value: unknown
): unknown {
  if (key === "scalar" && isRecord(this) && this.kind === "scalar")
    return undefined;
  return value instanceof Set ? [...value] : value;
}
/** One read-gated member of a document: its gate, and the path a caller named it at. */
export interface GatedMember {
  readonly gate: string;
  readonly refused?: string;
}
/** A to-many relation's rows. */
export type CollectionShape = {
  kind: "collection";
  /**
   * A negative `take` runs a reversed window; the decoder restores it. A
   * compiled program's plan may state the choice that decides it instead, and
   * its runner settles that before a reader is compiled.
   */
  reversed?: boolean | number;
  row: ProjectionShape;
};
/**
 * A physical value's provider continuation ({@link DecodeRuntime}),
 * bound to one execution's driver and adapter.
 */
export type FieldReader = (value: unknown) => unknown;
/**
 * One placement of the projection language, compiled for one decoded batch
 * ({@link compileReader}): it reads the provider's value there and
 * answers the public one.
 */
export type Reader = (value: unknown) => unknown;

/**
 * How one dialect spells what it returns: serializable, and built once per
 * (schema, adapter).
 */
export interface DecodeProfile {
  /** A carried document travels as the array of its members' values. */
  readonly arrayDocs?: boolean;
  /** An exact decimal, scalar and list member; text where unset. */
  readonly dec?: DecimalPhysicalRepresentation;
  readonly decList?: DecimalPhysicalRepresentation;
  /** A list may arrive as `{a,b}` text. */
  readonly arrayText?: boolean;
  /**
   * What a driver's own parser undoes where one runs, and
   * {@link transportReader} where none does: a top-level json cell is its
   * serialized text, a top-level boolean `"0"` or `"1"`.
   */
  readonly jsonAsText?: boolean;
  readonly stringBool?: boolean;
}

/** What reads the rows: a dialect's profile, and what one execution adds to it. */
export interface DecodeRuntime {
  readonly profile: DecodeProfile;
  /** The provider's continuation for a top-level cell of `type`, if any. */
  fieldReader?(type: string): FieldReader | undefined;
  /** The reader of a document with read-gated members; any shape with `gates` needs it. */
  readonly gatedDocument?: GatedDocumentCompiler;
}

/** Compiles a document with read-gated members (`gated-decoder.ts`). */
export type GatedDocumentCompiler = (
  readGate: Reader,
  shape: Extract<ProjectionShape, { kind: "object" }>,
  fields: readonly string[],
  readers: readonly Reader[],
  columns: readonly string[] | undefined,
  members: boolean
) => Reader;

/** The empty document an outer join leaves where an arm's record is missing. */
function orphanedArm(carrier: unknown, arm: ProjectionShape): boolean {
  if (arm.kind !== "object" || carrier == null) return false;
  const document = providerJson(carrier);
  return (
    typeof document === "object" &&
    document !== null &&
    (isArr(document)
      ? document.length === 0
      : Object.keys(document).length === 0) &&
    Object.keys(arm.fields).length > 0
  );
}

export function providerJson(value: unknown): unknown {
  return typeof value === "string" ? JSON.parse(value) : value;
}

export function providerDocument(value: unknown): Input | null | undefined {
  if (value === null) return null;
  return typeof value === "object" && !isArr(value)
    ? (value as Input)
    : undefined;
}

export function providerMembers(
  value: unknown,
  size: number
): unknown[] | null | undefined {
  const members = providerJson(value);
  if (members === null) return null;
  return isArr(members) && members.length === size ? members : undefined;
}

export function own(source: Record<string, unknown>, key: string): unknown {
  return hasOwn(source, key) ? source[key] : undefined;
}

/** The decoder identifies the invalid value; its operation owns public errors. */
export class InvalidScalarResult extends TypeError {
  readonly scalarType: string;
  readonly reason: string;
  constructor(scalarType: string, reason: string) {
    super(`Invalid provider ${scalarType === "int" ? "integer" : scalarType}`);
    this.scalarType = scalarType;
    this.reason = reason;
  }
}

/** Refuses a value a provider returned: it is not of the kind the read asked for. */
export function refuseResult(scalarType: string, reason = "invalid"): never {
  throw new InvalidScalarResult(scalarType, reason);
}

/**
 * A recursive projection decoded more occurrences under one outer row than
 * its budget (`recurse.maxOccurrences`). The decoder knows the slot; as for
 * {@link InvalidScalarResult}, its operation owns the public error.
 */
export class RecursiveOutputOverBudget extends RangeError {
  readonly relation: string;
  readonly limit: number;
  constructor(relation: string, limit: number) {
    super(`Recursive '${relation}' exceeds ${limit} occurrences`);
    this.relation = relation;
    this.limit = limit;
  }
}

/**
 * A relation's rows contradict the document that holds them: a recursive walk
 * comes back to an ancestor under `cycles: "reject"`, which `cyclic` names, or
 * a polymorphic slot names a record it does not carry.
 */
export class InvalidRelationResult extends Error {
  readonly cyclic?: string;
  constructor(message: string, cyclic?: string) {
    super(message);
    this.cyclic = cyclic;
  }
}

/**
 * The private recursive carrier's member names, stated once: the one wire
 * vocabulary the recursive lowering writes and `decodeRecursiveCarrier` reads.
 */
export const RECURSIVE_CARRIER = {
  r: "__rq_root",
  n: "__rq_nodes",
  e: "__rq_edges",
  k: "__rq_key",
  w: "__rq_row",
  p: "__rq_parent",
  c: "__rq_child",
  d: "__rq_depth",
};
export const BOOLEAN_LEAF: Leaf = {
  kind: "scalar",
  type: "boolean",
  nullable: false,
};

/**
 * The reader of `shape`, for one decoded batch.
 *
 * `internal` reads keep the physical spelling a later statement binds.
 * `carried` says the value is inside a JSON document, whose cells no driver
 * parser is asked about. `columns` says a row is the array of those columns.
 */
export function compileReader(
  shape: Shape | Leaf,
  runtime: DecodeRuntime,
  internal = false,
  carried = false,
  columns?: readonly string[]
): Reader {
  if (shape.kind === "scalar")
    return compileLeaf(shape, runtime, internal, carried);
  if (shape.kind === "recursive") {
    const readRow = compileReader(shape.row, runtime, internal, true);
    const readIdentity = shape.identity.map((leaf) =>
      compileReader(leaf, runtime, true, true)
    );
    return (value) =>
      decodeRecursiveCarrier(shape, value, readRow, readIdentity);
  }
  if (shape.kind === "variants") {
    const missingRecord = (type: string): never =>
      refuseRelation(
        `Polymorphic '${shape.relation}' missing '${type}' record.`
      );
    const slot = (value: unknown): Input => {
      const variants = providerDocument(providerJson(value));
      if (!variants) refuseResult("polymorphic slot", "not an object");
      const evidence = own(variants, POLYMORPHIC_COLLECTION_ORPHANS_KEY);
      if (evidence !== undefined) {
        const orphans = providerDocument(evidence);
        if (!orphans) refuseResult("polymorphic slot");
        for (const [type, count] of Object.entries(orphans))
          if (Number(count) > 0)
            if (type === "$storage")
              refuseRelation(`Polymorphic '${shape.relation}' invalid row.`);
            else missingRecord(type);
      }
      return variants;
    };
    if (shape.many) {
      const arms = Object.keys(shape.arms).map(
        (type) =>
          [
            type,
            compileCollection(shape.arms[type]!, runtime, internal),
          ] as const
      );
      return (value) => {
        const variants = slot(value);
        const values: unknown[] = [];
        for (const [type, read] of arms)
          for (const data of read(own(variants, type)))
            values.push({ type, data });
        return values;
      };
    }
    const arms = Object.keys(shape.arms).map((type) => {
      const arm = shape.arms[type]!;
      return [type, arm, compileReader(arm, runtime, internal, true)] as const;
    });
    return (value) => {
      const variants = slot(value);
      for (const [type, arm, read] of arms) {
        const carrier = own(variants, type);
        if (orphanedArm(carrier, arm)) missingRecord(type);
        const data = read(carrier);
        if (data !== null) return { type, data };
      }
      return null;
    };
  }
  if (shape.kind === "collection")
    return compileCollection(shape, runtime, internal);
  const fields = Object.keys(shape.fields);
  const readers: Reader[] = [];
  for (const field of fields) {
    const nested = shape.fields[field]!;
    readers.push(
      nested.kind === "scalar"
        ? compileLeaf(nested, runtime, internal, carried)
        : compileReader(nested, runtime, internal, true)
    );
  }
  const members = carried && runtime.profile.arrayDocs === true;
  if (shape.gates && !internal)
    return runtime.gatedDocument!(
      compileReader(BOOLEAN_LEAF, runtime, false, carried),
      shape,
      fields,
      readers,
      columns,
      members
    );
  const inherited = fields.map((field) => field in Object.prototype);
  if (members || columns) {
    const positions: number[] = [];
    let ordered = true;
    // Every member is present, at an index `Array.prototype` does not hold,
    // under a name `Object.prototype` does not either.
    let direct = true;
    for (let index = 0; index < fields.length; index++) {
      const position = columns ? columns.lastIndexOf(fields[index]!) : index;
      if (position !== index) ordered = false;
      if (inherited[index] || position < 0 || position in Array.prototype)
        direct = false;
      positions.push(position);
    }
    const readCells = (cells: readonly unknown[]): Input => {
      const document: Input = {};
      for (let index = 0; index < fields.length; index++) {
        const position = positions[index]!;
        const raw = hasOwn(cells, position) ? cells[position] : undefined;
        setOwn(document, fields[index]!, readers[index]!(raw));
      }
      return document;
    };
    // A plain array's own indices are all it can answer, so none is tested.
    const readPlain = direct
      ? compileTupleBuilder(fields, readers, ordered ? undefined : positions)
      : readCells;
    if (!members)
      return (value) => {
        if (!isArr(value)) refuseResult("row");
        return Object.getPrototypeOf(value) === Array.prototype
          ? readPlain(value)
          : readCells(value);
      };
    const size = fields.length + (shape.gates?.length ?? 0);
    return (value) => {
      const cells = providerMembers(value, size);
      if (!cells) return refuseInvalidDocument(cells, shape.nullable);
      return Object.getPrototypeOf(cells) === Array.prototype
        ? readPlain(cells)
        : readCells(cells);
    };
  }
  return (value) => {
    const source = providerDocument(providerJson(value));
    if (!source) return refuseInvalidDocument(source, shape.nullable);
    const plain = isPlainRecord(source);
    const document: Input = {};
    let index = 0;
    if (plain)
      for (const key in source) {
        if (key !== fields[index] || inherited[index]) break;
        document[key] = readers[index]!(source[key]);
        index++;
      }
    for (; index < fields.length; index++) {
      const field = fields[index]!;
      const decoded = readers[index]!(
        plain && !inherited[index] ? source[field] : own(source, field)
      );
      setOwn(document, field, decoded);
    }
    return document;
  };
}

function compileCollection(
  shape: CollectionShape,
  runtime: DecodeRuntime,
  internal: boolean
): (value: unknown) => unknown[] {
  const readRow = compileReader(shape.row, runtime, internal, true);
  return (value) => {
    const decoded = providerJson(value);
    if (!isArr(decoded)) refuseResult("collection", "not an array");
    const len = decoded.length;
    const rows = new Array<unknown>(len);
    for (let i = 0; i < len; i++) rows[i] = readRow(decoded[i]);
    return shape.reversed ? rows.reverse() : rows;
  };
}

function compileScalar(
  leaf: Leaf,
  runtime: DecodeRuntime,
  internal: boolean,
  provider?: FieldReader,
  list?: Reader
): Reader {
  const readValue = list ?? compileScalarValue(leaf, runtime, internal);
  const nullable = leaf.nullable;
  const allowsJsonNull = leaf.type === "json" && leaf.list !== true;
  const slow: Reader = (raw) => {
    if (raw === null) {
      if (nullable) return null;
      if (!allowsJsonNull)
        refuseResult(
          leaf.type,
          leaf.list ? "required list is null" : "required scalar is null"
        );
    }
    if (raw === undefined) refuseResult(leaf.type, "absent");
    return readValue(provider === undefined ? raw : provider(raw));
  };
  // What the decoder would answer as it came is tested inline, with no call.
  const read: Reader = provider
    ? slow
    : readValue === decodeString
      ? (raw) => (typeof raw === "string" ? raw : slow(raw))
      : readValue === decodeInt
        ? (raw) =>
            typeof raw === "number" && Number.isSafeInteger(raw)
              ? raw
              : slow(raw)
        : readValue === decodeBoolean
          ? (raw) => (typeof raw === "boolean" ? raw : slow(raw))
          : readValue === decodeNumber
            ? (raw) =>
                typeof raw === "number" && Number.isFinite(raw)
                  ? raw
                  : slow(raw)
            : slow;
  const { splitSum } = leaf;
  if (!splitSum) return read;
  return splitSum === "number"
    ? (parts) => read(joinNumberSum(parts))
    : (parts) => read(joinIntegerSum(parts, leaf.type));
}

function compileLeaf(
  leaf: Leaf,
  runtime: DecodeRuntime,
  internal: boolean,
  carried: boolean
): Reader {
  const provider = carried ? undefined : runtime.fieldReader?.(leaf.type);
  const list = leaf.list ? compileList(leaf, runtime, internal) : undefined;
  return compileScalar(leaf, runtime, internal, provider, list);
}

function compileScalarValue(
  leaf: Leaf,
  runtime: DecodeRuntime,
  internal: boolean
): Reader {
  const type = leaf.type;
  function bad(detail?: string): never {
    refuseResult(type, detail);
  }
  const identifier = leaf.id;
  if (identifier)
    return (value) => {
      const decoded =
        decodePhysicalId(value, identifier.domain, identifier.representation) ??
        bad("invalid identifier");
      return internal && identifier.representation === "text" ? value : decoded;
    };
  const direct = SCALAR_DECODERS[type];
  if (direct) return direct;
  switch (type) {
    case "int":
      return leaf.widened ? (sum) => decodeInt(sum, true) : decodeInt;
    case "number":
      return leaf.widened ? (sum) => sum : decodeNumber;
    case "decimal": {
      const read = decimalReader(leaf.widened === true, internal);
      const { dec = "text" } = runtime.profile;
      return (value) =>
        read(value, leaf.decimal!, dec) ?? bad("invalid decimal");
    }
    case "datetime":
      return (value) => {
        if (leaf.dateTime && leaf.dateTime !== "text")
          return decodePhysicalDateTime(value, leaf.dateTime) ?? bad();
        if (value instanceof Date)
          return isDateTimeInstant(value.getTime())
            ? new Date(value.getTime())
            : bad();
        const parsed =
          (typeof value === "string"
            ? decodeProviderTimestamp(value)
            : undefined) ?? bad();
        return internal ? value : parsed;
      };
    case "date":
      if (leaf.period) return decodePeriod;
      return (value) => {
        if (value instanceof Date) {
          const epoch = value.getTime();
          return isDateTimeInstant(epoch) && epoch % 864e5 === 0
            ? new Date(epoch)
            : bad();
        }
        const match = typeof value === "string" ? DATE_TEXT.exec(value) : null;
        return (
          (match &&
            decodeProviderTimestamp(
              `${match[1]}-${match[2]}-${match[3]}T00:00:00.000Z${match[4] ? " BC" : ""}`
            )) ||
          bad()
        );
      };
    case "enum": {
      const { enumValues } = leaf;
      const admitted =
        enumValues instanceof Set ? enumValues : new Set(enumValues);
      return (value) =>
        typeof value === "string" && admitted.has(value) ? value : bad();
    }
    case "vector":
      return (value) => {
        const decoded = providerJson(value);
        if (
          !isArr(decoded) ||
          decoded.some((member) => !Number.isFinite(member)) ||
          (leaf.dimension !== undefined && decoded.length !== leaf.dimension)
        )
          bad();
        return [...decoded];
      };
    case "point":
      return (value) => canonicalGeoPoint(providerJson(value), bad);
    default:
      return () => bad();
  }
}

function compileList(
  leaf: Leaf,
  runtime: DecodeRuntime,
  internal: boolean
): Reader {
  if (leaf.type === "decimal") {
    const { decList = "text" } = runtime.profile;
    return (value) =>
      decodeDecimalList(value, leaf.decimal!, decList, internal) ??
      refuseResult(leaf.type);
  }
  const readMember = compileScalar(
    { ...leaf, list: undefined, nullable: false },
    runtime,
    internal
  );
  const { arrayText } = runtime.profile;
  return (value) => {
    const items: unknown =
      typeof value !== "string"
        ? value
        : arrayText && value.startsWith("{")
          ? providerArrayMembers(value)
          : JSON.parse(value);
    if (!isArr(items)) refuseResult(leaf.type, "not an array");
    return items.map((item, index) => {
      if (!hasOwn(items, index)) refuseResult(leaf.type, "sparse array");
      return readMember(item);
    });
  };
}

/**
 * The {@link DecodeRuntime.fieldReader} of an executor with no driver parser
 * to undo what `profile` says the transport does. Out of `compileReader`, so
 * the engine, whose drivers own their transport's spellings, carries none of
 * it.
 */
export const transportReader =
  ({ jsonAsText, stringBool }: DecodeProfile) =>
  (type: string): FieldReader | undefined => {
    if (type === "json" && jsonAsText) return decodeJsonText;
    if (type === "boolean" && stringBool) return decodeBooleanText;
    return undefined;
  };

function decodeJsonText(value: unknown): unknown {
  try {
    return providerJson(value);
  } catch {
    refuseResult("json", "provider decode failed");
  }
}

function decodeBooleanText(value: unknown): unknown {
  return value === "0" || value === "1" ? value === "1" : value;
}

function refuseRelation(message: string): never {
  throw new InvalidRelationResult(message);
}

/** A copy made of own members alone; `path` holds the containers open above. */
function decodeJson(value: unknown, path?: object[]): unknown {
  if (value === null || typeof value === "string" || typeof value === "boolean")
    return value;
  if (typeof value === "number")
    return Number.isFinite(value)
      ? value
      : refuseResult("json", "non-finite number");
  if (typeof value === "bigint") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : refuseResult("json");
  }
  const list = isArr(value);
  if (!(list || isPlainRecord(value))) refuseResult("json");
  const open = path ?? [];
  if (open.includes(value)) refuseResult("json", "cyclic JSON");
  open.push(value);
  const copy = list ? jsonMembers(value, open) : jsonRecord(value, open);
  open.pop();
  return copy;
}

function jsonMembers(value: unknown[], open: object[]): unknown[] {
  const members = new Array<unknown>(value.length);
  for (let index = 0; index < value.length; index += 1) {
    if (!hasOwn(value, index)) refuseResult("json", "sparse array");
    members[index] = decodeJson(value[index], open);
  }
  return members;
}

function jsonRecord(value: Input, open: object[]): Input {
  const members: Input = {};
  for (const key in value)
    if (hasOwn(value, key)) setOwn(members, key, decodeJson(value[key], open));
  return members;
}

function decodeRecursiveCarrier(
  shape: Extract<Shape, { kind: "recursive" }>,
  value: unknown,
  readRow: Reader,
  readIdentity: readonly Reader[]
): unknown {
  function bad(what: string, detail?: string): never {
    refuseResult(`recursive ${what}`, detail);
  }
  const doc = (v: unknown, t: string): Input => {
    const d = providerDocument(v);
    if (!d) bad(t, "not an object");
    return d;
  };
  const carrier = doc(providerJson(value), "carrier");
  const C = RECURSIVE_CARRIER;
  const root = own(carrier, C.r);
  const rawNodes = own(carrier, C.n);
  const rawEdges = own(carrier, C.e);
  if (!(isArr(root) && isArr(rawNodes) && isArr(rawEdges))) bad("carrier");

  const identity = (tuple: unknown): string => {
    if (!isArr(tuple) || tuple.length !== shape.identity.length)
      bad("identity");
    let index = 0;
    for (const read of readIdentity) read(tuple[index++]);
    return JSON.stringify(tuple);
  };
  const rootKey = identity(root);
  const nodes = new Map<string, unknown>();
  for (const rawNode of rawNodes) {
    const node = doc(rawNode, "node");
    const key = identity(own(node, C.k));
    if (nodes.has(key)) bad("node", "duplicate node");
    nodes.set(key, own(node, C.w));
  }

  type Edge = readonly [child: string, depth?: number];
  const edges = new Map<string, Edge[]>();
  const facts = new Set<string>();
  const maxDepth = shape.recurrence.depth;
  for (const rawEdge of rawEdges) {
    const edge = doc(rawEdge, "edge");
    const parent = identity(own(edge, C.p));
    const child = identity(own(edge, C.c));
    if (!nodes.has(child)) bad("edge endpoint");
    const rawDepth = own(edge, C.d);
    let depth: number | undefined;
    if (maxDepth === false) {
      if (rawDepth !== undefined) bad("depth");
    } else {
      if (
        !Number.isSafeInteger(rawDepth) ||
        (rawDepth as number) < 1 ||
        (rawDepth as number) > maxDepth
      )
        bad("depth");
      depth = rawDepth as number;
    }
    const fact = `${parent}\0${child}\0${depth ?? ""}`;
    if (facts.has(fact)) bad("edge", "duplicate edge");
    facts.add(fact);
    const next: Edge = depth === undefined ? [child] : [child, depth];
    const outgoing = edges.get(parent);
    if (outgoing) outgoing.push(next);
    else edges.set(parent, [next]);
  }

  const successors = new Map<string, readonly string[]>();
  for (const [parent, entries] of edges) {
    if (parent !== rootKey && !nodes.has(parent)) bad("edge endpoint");
    const unique = [...new Set(entries.map((entry) => entry[0]))];
    if (!shape.many && unique.length > 1) bad("singular relation");
    successors.set(parent, unique);
  }

  const cutoff = (depth: number) => !carriesRepeatedKey(maxDepth, depth);
  const consumed = new Set<Edge>();
  const reached = new Set<string>();
  const levels = new Set<string>();
  const pending: (readonly [string, number])[] = [[rootKey, 0]];
  for (const [parent, level] of pending) {
    const children = new Set<string>();
    for (const entry of edges.get(parent) ?? []) {
      const [child, depth] = entry;
      if (depth !== undefined && depth !== level + 1) continue;
      consumed.add(entry);
      reached.add(child);
      children.add(child);
      const at = depth === undefined ? child : `${depth} ${child}`;
      if (levels.has(at)) continue;
      levels.add(at);
      pending.push([child, level + 1]);
    }
    if (
      maxDepth !== false &&
      !cutoff(level) &&
      children.size !== (successors.get(parent)?.length ?? 0)
    )
      bad("depth");
  }
  if (maxDepth !== false && consumed.size !== facts.size) bad("depth");
  if (reached.size !== nodes.size) bad("unreachable node");

  const collapse = (rows: Input[]): unknown =>
    shape.many ? rows : (rows[0] ?? null);
  type Frame = [string, number, Input, readonly string[], Input[], number];
  const active = new Set<string>([rootKey]);
  const stack: Frame[] = [];
  let occurrences = 0;
  const budget = shape.recurrence.maxOccurrences ?? DEFAULT_MAX_OCCURRENCES;
  const follow = (from: number, key: string): void => {
    if (active.has(key)) {
      if (shape.recurrence.cycles === "reject")
        throw new InvalidRelationResult(
          `Recursive '${shape.relation}' has a cycle.`,
          shape.relation
        );
      if (shape.recurrence.cycles === "prevent") return;
    }
    if (++occurrences > budget)
      throw new RecursiveOutputOverBudget(shape.relation, budget);
    active.add(key);
    const decoded = readRow(nodes.get(key));
    if (decoded === null) bad("row");
    const d = from + 1;
    stack.push([
      key,
      d,
      decoded as Input,
      cutoff(d) ? [] : (successors.get(key) ?? []),
      [],
      0,
    ]);
  };
  const rootRows: Input[] = [];
  for (const child of successors.get(rootKey) ?? []) {
    follow(0, child);
    while (stack.length) {
      const cur = stack.at(-1)!;
      if (cur[5] < cur[3].length) {
        follow(cur[1], cur[3][cur[5]++]!);
        continue;
      }
      active.delete(cur[0]);
      stack.pop();
      if (!cutoff(cur[1])) cur[2][shape.relation] = collapse(cur[4]);
      (stack.at(-1)?.[4] ?? rootRows).push(cur[2]);
    }
  }
  return collapse(rootRows);
}

/** Assigns `key`, as an own member even where `Object.prototype` names it. */
function setOwn(target: Input, key: string, value: unknown): void {
  if (key in Object.prototype)
    Object.defineProperty(target, key, {
      configurable: true,
      enumerable: true,
      value,
      writable: true,
    });
  else target[key] = value;
}

function refuseInvalidDocument(
  source: null | undefined,
  nullable: boolean | undefined
): null {
  if (source === null) {
    if (nullable === false) refuseResult("row", "null document");
    return null;
  }
  refuseResult("row", "not a row");
}

const INTEGER_TEXT = /^(?:0|-?[1-9]\d*)$/;
const DATE_TEXT = /^(\d{4})-(\d{2})-(\d{2})(?: (BC))?$/;
const PERIOD_TEXT = /^(\d{4,})(-\d{2}-\d{2}) (AD|BC)$/;
const decodePeriod: Reader = (value) => {
  const match = typeof value === "string" ? PERIOD_TEXT.exec(value) : null;
  if (!match) refuseResult("date");
  if (match[3] === "AD") return match[1]! + match[2]!;
  const year = 1 - Number(match[1]);
  return `${year < 0 ? "-" : ""}${String(Math.abs(year)).padStart(4, "0")}${match[2]}`;
};
const TIME_TEXT =
  /^(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?(?:(Z)|([+-])(\d{2})(?::?(\d{2}))?(?::?(\d{2}))?)?$/;
const TRAILING_FRACTION_ZEROS = /0+$/;
const SECONDS_PER_DAY = 86_400;

function decodeString(value: unknown): unknown {
  if (typeof value === "string") return value;
  refuseResult("string", "not a string");
}

function decodeBoolean(value: unknown): unknown {
  if (typeof value === "boolean") return value;
  if (value === 0 || value === 0n) return false;
  if (value === 1 || value === 1n) return true;
  refuseResult("boolean", "not a boolean");
}

function decodeInt(value: unknown, sum = false): unknown {
  const parsed =
    typeof value === "bigint" ||
    (typeof value === "string" && INTEGER_TEXT.test(value))
      ? Number(value)
      : value;
  if (typeof parsed !== "number") refuseResult("int", "not an integer");
  if (!(sum ? Number.isInteger(parsed) : Number.isSafeInteger(parsed)))
    refuseResult("int", "outside safe integer range");
  return parsed;
}

function decodeBigint(value: unknown): bigint {
  if (typeof value === "bigint") return value;
  if (typeof value === "number" && Number.isSafeInteger(value))
    return BigInt(value);
  if (typeof value === "string" && INTEGER_TEXT.test(value))
    return BigInt(value);
  refuseResult("bigint", "not an integer");
}

function decodeNumber(value: unknown): number {
  const parsed =
    typeof value === "string" && value.trim() !== "" ? Number(value) : value;
  if (!Number.isFinite(parsed)) refuseResult("number", "not a finite number");
  return parsed as number;
}

const NUMBER_SUM_SCALE = 2 ** 64;

function joinNumberSum(value: unknown): number | null {
  const [first, second] = sumParts(value, "number");
  const high = first === null ? null : decodeNumber(first);
  const low = second === null ? null : decodeNumber(second);
  if (high === null) return low;
  return high * NUMBER_SUM_SCALE + (low ?? 0);
}

const INTEGER_SUM_SCALE = 2n ** 32n;

function joinIntegerSum(value: unknown, type: string): string | null {
  const [high, low] = sumParts(value, type);
  if (high === null) return null;
  return String(decodeBigint(high) * INTEGER_SUM_SCALE + decodeBigint(low));
}

function sumParts(value: unknown, type: string): [unknown, unknown] {
  if (!isArr(value) || value.length !== 2) refuseResult(type);
  return [value[0], value[1]];
}

function decodeTime(value: unknown): string {
  const match = typeof value === "string" ? TIME_TEXT.exec(value) : null;
  let hour = Number(match?.[1]);
  let minute = Number(match?.[2]);
  let second = Number(match?.[3]);
  if (!(match && isDateTimeClock(hour, minute, second)))
    refuseResult("time", "invalid time");
  const fraction = match[4]?.replace(TRAILING_FRACTION_ZEROS, "");
  if (fraction && fraction.length > 3)
    refuseResult("time", "precision exceeds ms");
  let clock = `${match[1]}:${match[2]}:${match[3]}`;
  if (match[6]) {
    const offsetHour = Number(match[7]);
    const offsetMinute = Number(match[8] ?? 0);
    const offsetSecond = Number(match[9] ?? 0);
    if (offsetHour > 23 || offsetMinute > 59 || offsetSecond > 59)
      refuseResult("time", "invalid timezone");
    const offset = offsetHour * 3600 + offsetMinute * 60 + offsetSecond;
    if (offset > 0) {
      const local = hour * 3600 + minute * 60 + second;
      const utc =
        (local + (match[6] === "-" ? offset : -offset) + SECONDS_PER_DAY) %
        SECONDS_PER_DAY;
      hour = Math.floor(utc / 3600);
      minute = Math.floor((utc % 3600) / 60);
      second = utc % 60;
      clock = [hour, minute, second]
        .map((part) => String(part).padStart(2, "0"))
        .join(":");
    }
  }
  return fraction ? `${clock}.${fraction}` : clock;
}

function decodeBlob(value: unknown): Uint8Array {
  if (isUint8Array(value)) {
    const out = new Uint8Array(value.byteLength);
    out.set(value);
    return out;
  }
  return normalizeBinaryValue(value).bytes ?? refuseResult("blob");
}

const SCALAR_DECODERS: Record<string, Reader> = {
  string: decodeString,
  boolean: decodeBoolean,
  bigint: decodeBigint,
  time: decodeTime,
  blob: decodeBlob,
  json: decodeJson,
};

function providerArrayMembers(text: string): unknown[] {
  return readArrayLiteralText(text) ?? refuseResult("enum", "not an array");
}

function compileTupleBuilder(
  fields: readonly string[],
  readers: readonly Reader[],
  positions?: readonly number[]
): (row: readonly unknown[]) => Input {
  const n = fields.length;
  if (positions === undefined) {
    return (row) => {
      const document: Input = {};
      let i = 0;
      for (; i + 3 < n; i += 4) {
        document[fields[i]!] = readers[i]!(row[i]);
        document[fields[i + 1]!] = readers[i + 1]!(row[i + 1]);
        document[fields[i + 2]!] = readers[i + 2]!(row[i + 2]);
        document[fields[i + 3]!] = readers[i + 3]!(row[i + 3]);
      }
      for (; i < n; i++) document[fields[i]!] = readers[i]!(row[i]);
      return document;
    };
  }
  return (row) => {
    const document: Input = {};
    for (let i = 0; i < n; i++)
      document[fields[i]!] = readers[i]!(row[positions[i]!]);
    return document;
  };
}
