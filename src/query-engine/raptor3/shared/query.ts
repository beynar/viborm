import {
  assembleAdapterSelect,
  sharedAdapterFor,
} from "@adapters/adapter-internals";
import { passThroughParseField } from "@adapters/adapter-result-parser";
import type {
  DatabaseAdapter,
  EngineFacts,
  VectorSearchPlan,
} from "@adapters/database-adapter";
import { readArrayLiteralText } from "@adapters/shared/array-literal";
import type { DriverResultParser } from "@drivers/exports";
import type { Dialect } from "@drivers/types";
import {
  QueryEngineError,
  TransactionError,
  UnsupportedOperationError,
  VibORMError,
} from "@errors";
import type { PreparedDomain } from "@extensions/row-domain";
import {
  DISTANCE_SELECTED_TWICE,
  selectedArm,
} from "@query-engine/result/result-shape";
import {
  EMPTY_ROW_RESULT_KEY,
  POLYMORPHIC_COLLECTION_ORPHANS_KEY,
} from "@query-engine/result-aliases";
import { fieldRefPayload, formatFieldRef, isFieldRef } from "@schema/field-ref";
import { jsonNullKindOf } from "@schema/json-null";
import {
  type AnyModel,
  findAddressableKey,
  getModelKeyCatalog,
  type OrderedModelKey,
} from "@schema/model";
import { slotMayBeEmpty } from "@schema/relation/clearability";
import type { Scalar } from "@schema/scalars/base";
import type { ScalarState } from "@schema/scalars/common";
import type { NativeTypeDeclaration } from "@schema/scalars/native-types";
import type {
  ResolvedSlot,
  ResolvedVariantEdge,
} from "@schema/validation/relation-resolution";
import { type ViewFacts, viewFacts } from "@schema/view/facts";
import { Sql, sql } from "@sql";
import { defaultProjectionNames } from "@validation/model/core/projection";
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
import { validateGeoPoint } from "@validation/primitives/geo-point-codec";
import {
  carriesRepeatedKey,
  DEFAULT_MAX_OCCURRENCES,
  type NormalizedRecurrence,
} from "@validation/relations/recurrence";
import { isUint8Array } from "@validation/value-guards";
import type { Operation } from "../../types";
import {
  type DecimalDescriptor,
  decodeDecimalList,
  decodeDecimalScalar,
  exactDecimalDomain,
  sameDecimalDomain,
} from "./decimal";
import {
  decodeIdentifier,
  type IdentifierColumn,
  identifierColumn,
  incomparableIdentifiers,
} from "./identifier";
import type { ModelSql } from "./insert-value";
import {
  type CallScope,
  type CallValues,
  Condition,
  Existence,
  OuterColumn,
  Parameter,
  type RowPurpose,
  type WriteJudgement,
} from "./row-scope";
import {
  type Arguments,
  type DefaultRelation,
  type EngineSchema,
  entries,
  type Input,
  memo,
  type QueryViews,
  type ReadOperation,
  record,
} from "./schema";
import { type Membership, type PhysicalField, physicalField } from "./storage";
import {
  engineFault,
  fromEntries,
  hasOwn,
  instant,
  isArr,
  isObj,
  isPlain,
  keyPart,
  listed,
  nameOf,
  objEntries,
  objKeys,
  objValues,
  pushTo,
  scalarsOf,
  tableOf,
  unsupported,
} from "./terms";

/** `Object.freeze`, named once for what an extension states and shares. */
export const freeze = Object.freeze;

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
  scalar?: Scalar;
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
  /** The declared physical timestamp spelling of this column. */
  dateTime?: DateTimePhysicalForm;
  /**
   * The column's identifier domain and what it physically holds, resolved
   * once per (adapter, model, field) — a foreign key's DERIVED domain and a
   * private carrier column's referenced key included (`identifier.ts`).
   */
  id?: IdentifierColumn;
  enumValues?: ReadonlySet<string>;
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
/** One read-gated member of a document: its gate, and the path a caller named it at. */
export interface GatedMember {
  readonly gate: string;
  readonly refused?: string;
}
/** A to-many relation's rows. */
type CollectionShape = {
  kind: "collection";
  /** A negative `take` runs a reversed window; the decoder restores it. */
  reversed?: boolean;
  row: ProjectionShape;
};
/**
 * A physical value's provider continuation ({@link Queries.fieldReader}),
 * bound to one execution's driver and adapter.
 */
type FieldReader = (value: unknown) => unknown;
/**
 * One placement of the projection language, compiled for one decoded batch
 * ({@link Queries.compileReader}): it reads the provider's value there and
 * answers the public one.
 */
export type Reader = (value: unknown) => unknown;
type RelationProjectionArguments = Pick<
  Partial<Arguments>,
  "orderBy" | "take" | "skip" | "cursor" | "distinct"
> & {
  readonly selector?: Pick<PreparedSelector, "model" | "predicate">;
};
/** The link row columns one relation node reads: `$through`. */
interface PreparedLinkRow {
  readonly model: AnyModel;
  readonly fields: readonly string[];
  readonly shape: Extract<ProjectionShape, { kind: "object" }>;
}
export interface PreparedRelationProjection {
  readonly edge: Membership;
  readonly linkRow?: PreparedLinkRow;
  /** A nested `where`'s `$through`, tested on the link this page joins. */
  readonly linkWhere?: Pick<PreparedSelector, "model" | "predicate">;
  readonly arguments: RelationProjectionArguments;
  readonly projection: PreparedProjection;
  readonly recurrence?: NormalizedRecurrence;
}
/**
 * One aggregate selection, as `aggregate`, `groupBy` and a relation's
 * `_aggregate` admit it ({@link Queries.aggregateSelection}): the decoder
 * shape of each selected aggregate, and the members it was built from, in that
 * shape's own key order. A lowering builds each carrier from `members`.
 */
export interface PreparedAggregates {
  readonly shape: Record<string, Shape | Leaf>;
  /** Each aggregate, in {@link AGGREGATES} order: `undefined` for `_count: true`'s row count. */
  readonly members: readonly {
    readonly name: Aggregate;
    readonly fields: readonly string[] | undefined;
  }[];
}
/** One `_aggregate` entry: a relation's rows, the filter that narrows them, what is aggregated. */
export interface PreparedRelationAggregate {
  readonly relation: string;
  readonly edge: Membership;
  readonly selector?: Pick<PreparedSelector, "model" | "predicate">;
  readonly selection: PreparedAggregates;
}
/** One counted slot: its memberships, and the filter that narrows them. */
export type PreparedCount = {
  readonly relation: string;
  /** Every membership the slot counts: one edge, or every variant arm. */
  readonly edges: readonly Membership[];
  readonly selector?: Pick<PreparedSelector, "model" | "predicate">;
  /** A tagged `isNot` counts the arm's members the selector does NOT match. */
  readonly negated?: true;
};
export type PreparedProjectionField =
  | { readonly kind: "scalar"; readonly name: string }
  /** A view's JSON column, read as it is stored: the document a read carries. */
  | { readonly kind: "document"; readonly name: string }
  | {
      /**
       * The sentinel column of an EMPTY default projection. A model whose
       * every scalar is omitted still has rows, and `SELECT  FROM …` is a
       * syntax error, so one constant column carries the row's existence. It
       * is not in the decoder's shape, so the caller reads `{}`.
       */
      readonly kind: "sentinel";
      readonly name: string;
    }
  | {
      readonly kind: "counts";
      readonly name: string;
      readonly counts: readonly PreparedCount[];
    }
  | {
      readonly kind: "aggregates";
      readonly name: string;
      readonly aggregates: readonly PreparedRelationAggregate[];
    }
  | {
      /**
       * A declared projection key (K5): per row, whether each named
       * predicate holds beside the layer's `read`.
       */
      readonly kind: "evidence";
      readonly name: string;
      readonly evidence: DeclaredEvidence;
      readonly names: readonly (readonly [string, Input])[];
    }
  | {
      /** A read-gated member's gate (K5): a boolean the decoder reads. */
      readonly kind: "gate";
      readonly name: string;
      readonly gate: FieldGate;
    }
  | {
      readonly kind: "distance";
      readonly name: string;
      readonly field: string;
      readonly specification: Input;
      readonly fromRank?: true;
    }
  | {
      readonly kind: "relevance";
      readonly name: string;
      readonly specification: Input;
      readonly fromRank?: true;
    }
  | {
      readonly kind: "score";
      readonly name: string;
    }
  | ({
      readonly kind: "relation";
      readonly name: string;
    } & PreparedRelationProjection)
  | {
      readonly kind: "variants";
      readonly name: string;
      readonly many: boolean;
      readonly arms: readonly ({
        readonly variant: string;
      } & PreparedRelationProjection)[];
      /**
       * Every CONFIGURED member of a junction-carried slot, selected or not:
       * the subjects of the integrity probe (Arnaud's D-26). `only` selects
       * what is READ, never what is TRUE, so this list is not the arms'.
       */
      readonly memberships: readonly {
        readonly variant: string;
        readonly edge: Extract<Membership, { kind: "junction" }>;
      }[];
    };
export interface PreparedProjection {
  readonly model: AnyModel;
  readonly fields: readonly PreparedProjectionField[];
  readonly shape: Extract<ProjectionShape, { kind: "object" }>;
}

/**
 * May this prepared projection ride a mutation's `RETURNING`?
 *
 * The projection owner answers, because the answer is a property of how each
 * field LOWERS: a scalar is a column of the mutated row, while a relation
 * carrier, a variant slot and a `_count` all read OTHER rows through a
 * correlated subquery, which no `RETURNING` carries. A physical owner asking
 * "does this name a relation?" was the same question answered a second time.
 *
 * This is the RELOCATION of that one kind-test into the module that owns the
 * kinds — not a new per-field fact and not a wider rule. A `_distance` is an
 * expression over the mutated row's own columns and could ride a `RETURNING`,
 * but no provider in the qualified set declares the distance tier, so nothing
 * can witness that arm; it stays outside the gate until one can.
 */
export function returningSafeProjection(
  projection: PreparedProjection
): boolean {
  return projection.fields.every(
    (field) => field.kind === "scalar" || field.kind === "sentinel"
  );
}
/**
 * May decoding this projection REFUSE a row its statement already answered?
 * A read-gated member (`GatedFieldRefusal`), a recursive relation (its output
 * budget, a rejected cycle) and a variant slot (its integrity probe) each
 * raise while decoding, after the statement. A write that answers its
 * projection in its own statement (`OperationContext.answersInStatement`)
 * could not roll back under such a refusal, so this owner says which do. A
 * malformed provider result is not counted: it is no refusal of the row.
 */
export function refusesWhileDecoding(projection: PreparedProjection): boolean {
  return projection.fields.some(
    (field) =>
      field.kind === "gate" ||
      field.kind === "variants" ||
      (field.kind === "relation" &&
        (field.recurrence !== undefined ||
          refusesWhileDecoding(field.projection)))
  );
}
export interface Query {
  sql: Sql;
  shape: Shape;
  vectorSearch?: VectorSearchPlan;
  expectedRows?: {
    readonly count: number;
    readonly missing: Error;
  };
}
/** What a {@link Queries.select} takes beyond its arguments. */
export interface SelectControls {
  forUpdate?: boolean;
  identity?: Input;
  projection?: PreparedProjection;
  selector?: Pick<PreparedSelector, "model" | "predicate">;
  /** Rows this selector does not take, NULL read as not taken. */
  unless?: Pick<PreparedSelector, "model" | "predicate">;
  /** The rows the read takes: its selector and cursor anchor under it. */
  purpose?: RowPurpose;
  /**
   * The relation the root row is read FROM in place of the model's table: a
   * `WITH` member of the same statement carrying the table's columns (a
   * write's `RETURNING *`, `OperationContext`'s projection over its own write).
   */
  source?: string;
}
/**
 * What writes a read in a database's language. {@link Queries} is the SQL one;
 * a driver supplies another through `driver.backend`. It takes the admitted
 * arguments and answers one statement with its shape, and decoding stays shared.
 */
export interface ReadBackend {
  read(model: AnyModel, operation: ReadOperation, args: Arguments): Read;
}
/** One statement plus the operation's own cardinality and public shape. */
export interface Read {
  readonly query: Query;
  /**
   * Does this verb publish ONE value rather than the row set? Stated here, by
   * the owner that decides the cardinality, so no consumer re-derives it.
   */
  readonly single: boolean;
  /**
   * The PUBLIC value's own shape — which is not always the row shape
   * `query.shape` decodes: `count` publishes a number and `exist` a boolean
   * over a row of `{_count}`, and `findMany`/`groupBy` publish the set of rows.
   */
  readonly value: ProjectionShape | Leaf;
  result(rows: Input[]): unknown;
}
/**
 * What a write asks of a selector before it trusts what it knows of a row:
 * the row's own fields the selector reads, the values every row it takes
 * holds, and the relations it reads other rows through.
 */
export interface SelectorFacts {
  fields: Set<string>;
  /**
   * The literal equalities the selector's own conjunction states: what every
   * row it takes holds. An equality under an `OR` or a `NOT`, or inside a
   * relation's body, is none.
   */
  equals: Map<string, unknown>;
  /**
   * The admitted unique selector's DISCRIMINATOR pins: the literal equality of
   * every `key: true` prepared column, which is exactly what the shipped
   * `partitionWhereUnique` files under `entries`
   * (`write-engine/shared.ts:154-166`). An extended `where`'s filter half and
   * every entry of a selector admitted as a filter are absent by
   * construction: they are `equals` and not a pin.
   */
  keys: Map<string, unknown>;
  exact: boolean;
  /** The models, and the junction tables, whose rows the selector reads besides its own row. */
  reads: Set<AnyModel | string>;
}
/** Expressions compared as one: a row value, or the expression itself alone. */
export function rowValue(items: Sql[]): Sql {
  return items.length === 1 ? items[0]! : sql`(${listed(items)})`;
}
/** Every column of `query`, read through a derived table named `alias`. */
export function throughDerived(
  adapter: DatabaseAdapter,
  query: Sql,
  alias: string
): Sql {
  return assembleAdapterSelect(adapter, {
    columns: sql.raw("*"),
    from: adapter.subqueries.correlate(query, alias),
  });
}
export function newSelectorFacts(exact = true): SelectorFacts {
  return {
    fields: new Set(),
    equals: new Map(),
    keys: new Map(),
    exact,
    reads: new Set(),
  };
}
/**
 * The facts of what `facts`' selector holds apart: an arm of an `OR` or a
 * `NOT` (`own`: it reads the same row's fields), a relation's body. It reads
 * what the selector reads and pins nothing of the selector's row.
 */
const apart = (facts: SelectorFacts, own = false): SelectorFacts => ({
  ...newSelectorFacts(false),
  reads: facts.reads,
  ...(own && { fields: facts.fields }),
});
export type PreparedScalar = {
  readonly model: AnyModel;
  readonly field: string;
  readonly physical: PhysicalField;
};
export type PreparedOperand =
  | { readonly kind: "value"; readonly value: unknown }
  | {
      readonly kind: "field";
      readonly scalar: PreparedScalar;
      /** An enclosing row's column: how many relation bodies above (`$row`). */
      readonly up?: number;
    }
  /**
   * A call value of a domain predicate, read at lowering; `spread` when it is
   * a whole `in`/`notIn` list, one value operand per member once read.
   */
  | {
      readonly kind: "parameter";
      readonly parameter: Parameter;
      readonly spread?: true;
    }
  | {
      readonly kind: "sql";
      readonly strings: readonly string[];
      readonly operands: readonly Extract<
        PreparedOperand,
        { kind: "value" | "field" }
      >[];
    };
/** An operand as lowering reads it: every parameter's value read. */
export type BoundOperand = Exclude<PreparedOperand, { kind: "parameter" }>;
/**
 * What a prepared operator compares. A physical column, a JSON value addressed
 * inside one, and an aggregate over a column are three targets of the SAME
 * operator vocabulary — `where` and `having` never interpret operators twice.
 */
/** A scalar column's declared state, as the lowering reads it. */
export type ScalarStateOf = PreparedScalar["physical"]["scalar"]["~"]["state"];
export type PreparedTarget =
  | {
      readonly kind: "column";
      readonly scalar: PreparedScalar;
      readonly path?: readonly string[];
      /**
       * The column is addressed as a member of a unique `where`'s DISCRIMINATOR
       * rather than as a filter, so the comparison is the CONSTRAINT's, not the
       * engine's text contract: it names the row the provider's own unique
       * index holds under this value.
       *
       * A byte-exact conjunct here would ask a stricter question than the index
       * that answers it — on a case-insensitive collation a probe could report
       * a key free and the very next INSERT be rejected for duplicating it —
       * so the shipped engine spells exactly this half with the dialect's plain
       * equality (`buildUniqueEquality`, `builders/where-unique-builder.ts:213`)
       * and leaves the extended `where`'s filter half to `buildWhere`.
       */
      readonly key?: true;
    }
  | {
      readonly kind: "aggregate";
      readonly aggregate: Aggregate;
      readonly scalar?: PreparedScalar;
    };
/**
 * A recursive relation filter's range ({@link PreparedPredicate}), and
 * whether its author stated it selective ({@link NormalizedRecurrence}).
 */
export type Closure = {
  readonly depth: number | false;
  readonly self: boolean;
  readonly selective?: true;
};
/** A row read through columns a walk or a key set carries, by field. */
export type CarriedRow = (field: string) => Sql;
export type PreparedPredicate =
  | {
      readonly kind: "and" | "or";
      readonly predicates: readonly PreparedPredicate[];
    }
  | { readonly kind: "not"; readonly predicate: PreparedPredicate }
  | { readonly kind: "always"; readonly value: boolean }
  /** A test of a call value that reads no column. */
  | { readonly kind: "condition"; readonly condition: Condition }
  | {
      /**
       * Whether some row of `model` the call may see holds `predicate` (any
       * row without one): reads no column of the row it judges, so it is
       * the same everywhere in a statement (`$exists`).
       */
      readonly kind: "exists";
      readonly model: AnyModel;
      readonly predicate?: PreparedPredicate;
    }
  | {
      /**
       * One layer's domain predicate for `model`, the unit R6 judges: what
       * made it says what it is for a call (`resolve`: `undefined` where the
       * call drops it), over the row read under `alias` where one is given.
       * While it lowers, its relation reads take every other layer at its
       * default and never this one (R5).
       */
      readonly kind: "layer";
      readonly layer: number;
      readonly model: string;
      readonly predicate: PreparedPredicate;
      readonly resolve: (
        queries: Queries,
        alias?: string
      ) => PreparedPredicate | undefined;
    }
  | {
      readonly kind: "operation";
      readonly operator: string;
      readonly target: PreparedTarget;
      readonly operand?: PreparedOperand;
      readonly operands?: readonly PreparedOperand[];
      readonly value?: unknown;
      readonly insensitive?: boolean;
      /**
       * Set on a bounded GeoPoint `distance` filter in POSITIVE polarity: the
       * comparison implies the bounding box of its smallest finite upper
       * bound, so the box is a conjunct the provider can answer from the
       * spatial index. Under a negation the box would be part of what is
       * negated, which is why polarity is a preparation fact and not a
       * lowering guess.
       */
      readonly probe?: true;
    }
  | {
      readonly kind: "relation";
      readonly edge: Membership;
      readonly quantifier: string;
      readonly predicate?: PreparedPredicate;
      /**
       * The relation is correlated by membership alone: the predicate states
       * which members count itself, so the lowering `Queries`' domain never
       * joins it (a premise that names its own visibility).
       */
      readonly unscoped?: true;
      /**
       * The quantifier ranges over the edge's CLOSURE from the parent row: the
       * rows 1..`depth` hops away (every hop when `depth` is false), and the
       * parent itself when `self` holds. The cycle policy is deliberately not
       * carried: a set does not depend on the paths that reach it.
       */
      readonly closure?: Closure;
      /**
       * `$through`: what the link row joining each target must hold, tested
       * with the target's own conditions on that one link. A model's scalars
       * only, so it reads no other row and no bound ever narrows it.
       */
      readonly link?: PreparedPredicate;
      readonly linkFields?: readonly string[];
    }
  | {
      /** The first `limit` rows of `selector` in key order ({@link Queries.window}). */
      readonly kind: "window";
      readonly selector: PreparedSelector;
      readonly limit: number;
    };
export type OperationPredicate = Extract<
  PreparedPredicate,
  { kind: "operation" }
>;
/** An operation as lowering reads it ({@link Queries.lowerOperation}). */
export type BoundOperation = Omit<
  OperationPredicate,
  "operand" | "operands"
> & {
  readonly operand?: BoundOperand;
  readonly operands?: readonly BoundOperand[];
};
/**
 * A conjunction of nothing states nothing; every other prepared predicate is a
 * condition. This is the one reading of "this arm built no condition" that the
 * shipped builders express by answering `undefined`
 * (`builders/where-builder.ts:217-308`, `operations/groupby-having.ts:77-173`).
 */
export function states(predicate: PreparedPredicate): boolean {
  if (predicate.kind === "layer") return states(predicate.predicate);
  return predicate.kind !== "and" || predicate.predicates.some(states);
}
/**
 * An `OR` whose every arm is one value equality on the same plain column, as
 * that column's `in` (platform-15): the same three-valued answer, so a long
 * chain binds as the one list `in` binds instead of one arm per expression
 * level. A JSON, list, point or vector column compares by its own rules, a
 * folded or referenced operand is not a member, and `null` is `IS NULL`.
 */
const unwrap = (arm: PreparedPredicate): PreparedPredicate => {
  let current = arm;
  while (current.kind === "and" && current.predicates.length === 1)
    current = current.predicates[0]!;
  return current;
};
function sameColumnIn(
  arms: readonly PreparedPredicate[]
): PreparedPredicate | undefined {
  const operands: PreparedOperand[] = [];
  let target: Extract<PreparedTarget, { kind: "column" }> | undefined;
  for (let arm of arms) {
    arm = unwrap(arm);
    const operand = arm.kind === "operation" ? arm.operand : undefined;
    if (
      arm.kind !== "operation" ||
      arm.operator !== "equals" ||
      arm.insensitive ||
      arm.target.kind !== "column" ||
      arm.target.path ||
      operand?.kind !== "value" ||
      operand.value === null ||
      operand.value instanceof Sql ||
      (target &&
        (arm.target.scalar.model !== target.scalar.model ||
          arm.target.scalar.field !== target.scalar.field ||
          arm.target.key !== target.key))
    )
      return;
    target ??= arm.target;
    operands.push(operand);
  }
  const state = target?.scalar.physical.state;
  if (
    !target ||
    state?.array === true ||
    state?.type === "json" ||
    state?.type === "point" ||
    state?.type === "vector"
  )
    return;
  return {
    kind: "operation",
    operator: "in",
    target,
    operands,
    insensitive: false,
  };
}
type RelationPredicate = Extract<PreparedPredicate, { kind: "relation" }>;
const MERGED_QUANTIFIERS = {
  or: new Set(["some", "is"]),
  and: new Set(["none", "isNot"]),
} as const;
/** The arms of a `kind` connective, through nested ones and one-member `and`s. */
function connectiveArms(
  kind: "and" | "or",
  arms: readonly PreparedPredicate[],
  into: PreparedPredicate[]
): PreparedPredicate[] {
  for (let arm of arms) {
    arm = unwrap(arm);
    if (arm.kind === kind) connectiveArms(kind, arm.predicates, into);
    else into.push(arm);
  }
  return into;
}
/** Do two quantifiers range over the same rows: edge, quantifier, scope, walk? */
function sameRange(left: RelationPredicate, right: RelationPredicate): boolean {
  return (
    // A body is merged over one range; a link condition belongs to its own.
    left.link === undefined &&
    right.link === undefined &&
    left.edge === right.edge &&
    left.quantifier === right.quantifier &&
    left.unscoped === right.unscoped &&
    left.closure?.depth === right.closure?.depth &&
    left.closure?.self === right.closure?.self
  );
}
/**
 * The arms of a `kind` connective with every group of quantifiers over the
 * same range ({@link MERGED_QUANTIFIERS}) merged into the first of them, its
 * body the disjunction of theirs in their order; `undefined` where no two
 * merge, so a connective with nothing to merge keeps its own structure. The
 * merged relation states one subquery (and one recursive walk) where each
 * arm stated its own: an acceptance rule's three ancestor walks per
 * document level become two.
 */
export function mergeQuantifiers(
  kind: "and" | "or",
  arms: readonly PreparedPredicate[]
): PreparedPredicate[] | undefined {
  const quantifiers: ReadonlySet<string> = MERGED_QUANTIFIERS[kind];
  let candidates = 0;
  for (const arm of arms) candidates += quantifiedArms(arm, kind, quantifiers);
  if (candidates < 2) return;
  const merged: PreparedPredicate[] = [];
  const groups: [
    at: number,
    head: RelationPredicate,
    bodies: PreparedPredicate[],
    selective: boolean,
  ][] = [];
  for (const arm of connectiveArms(kind, arms, [])) {
    if (
      arm.kind === "relation" &&
      arm.predicate !== undefined &&
      quantifiers.has(arm.quantifier)
    ) {
      const group = groups.find(([, head]) => sameRange(head, arm));
      if (group) {
        group[2].push(arm.predicate);
        group[3] &&= arm.closure?.selective === true;
        continue;
      }
      groups.push([
        merged.length,
        arm,
        [arm.predicate],
        arm.closure?.selective === true,
      ]);
    }
    merged.push(arm);
  }
  let changed = false;
  for (const [at, head, bodies, selective] of groups) {
    if (bodies.length === 1) continue;
    changed = true;
    const { closure } = head;
    merged[at] = {
      ...head,
      predicate: disjunction(bodies),
      ...(closure?.selective &&
        !selective && {
          closure: { depth: closure.depth, self: closure.self },
        }),
    };
  }
  return changed ? merged : undefined;
}
/** How many arms of a `kind` connective `arm` holds that may merge. */
function quantifiedArms(
  arm: PreparedPredicate,
  kind: "and" | "or",
  quantifiers: ReadonlySet<string>
): number {
  if (arm.kind === "relation")
    return arm.predicate !== undefined && quantifiers.has(arm.quantifier)
      ? 1
      : 0;
  if (arm.kind !== kind && !(arm.kind === "and" && arm.predicates.length === 1))
    return 0;
  let count = 0;
  for (const member of arm.predicates)
    count += quantifiedArms(member, kind, quantifiers);
  return count;
}
/** `predicates` AND-ed, as they stand. */
export const conjunction = (
  predicates: readonly PreparedPredicate[]
): PreparedPredicate => ({ kind: "and", predicates });
/**
 * `arms` OR-ed: one column's `in` ({@link sameColumnIn}), the quantifiers
 * over one relation merged ({@link mergeQuantifiers}), or the `or` itself.
 */
function disjunction(arms: readonly PreparedPredicate[]): PreparedPredicate {
  const sameColumn = sameColumnIn(arms);
  if (sameColumn) return sameColumn;
  const merged = mergeQuantifiers("or", arms);
  if (merged === undefined) return { kind: "or", predicates: arms };
  return merged.length === 1 ? merged[0]! : { kind: "or", predicates: merged };
}
/** Does the predicate read another row: a relation subquery anywhere in it? */
export function readsRelation(predicate: PreparedPredicate): boolean {
  switch (predicate.kind) {
    case "relation":
    case "exists":
      return true;
    case "and":
    case "or":
      return predicate.predicates.some(readsRelation);
    case "not":
    case "layer":
      return readsRelation(predicate.predicate);
    default:
      return false;
  }
}
/**
 * The smallest FINITE upper bound a distance filter states, or `undefined`
 * when it states none. A bound of zero or less bounds nothing worth probing:
 * the box degenerates to the point itself.
 */
export function distanceUpperBound(value: unknown): number | undefined {
  if (!isObj(value)) return undefined;
  const { lt, lte } = value;
  const bounds = [lt, lte].filter(
    (bound): bound is number => typeof bound === "number" && bound > 0
  );
  return bounds.length === 0 ? undefined : Math.min(...bounds);
}

function orphanedArm(carrier: unknown, arm: ProjectionShape): boolean {
  if (arm.kind !== "object" || carrier === null || carrier === undefined)
    return false;
  const document = providerJson(carrier);
  if (!isObj(document)) return false;
  return objKeys(document).length === 0 && objKeys(arm.fields).length > 0;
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

export const CURSOR_ORDER_REFUSAL = "Cursor requires scalar orderBy.";
/** A disjunction of nothing is FALSE; it is the one predicate that says so. */
export const VACUOUS_FALSE: PreparedPredicate = {
  kind: "always",
  value: false,
};
/** One normalized sort key; `f` marks a direct scalar a cursor can use. */
export interface OrderTerm {
  /** expression */
  readonly e: Sql;
  /** descending */
  readonly d: boolean;
  /** nulls placement */
  readonly n: "first" | "last";
  /** expressionNulls */
  readonly x?: true;
  /** nullable */
  readonly b: boolean;
  /** field */
  readonly f?: string;
}
export interface PreparedSelector {
  readonly model: AnyModel;
  readonly facts: SelectorFacts;
  readonly uniqueKey?: OrderedModelKey;
  readonly uniqueValues?: ReadonlyMap<string, unknown>;
  readonly predicate?: PreparedPredicate;
  /**
   * A row domain narrowed this selector ({@link Queries.candidates}): it
   * states more than its unique key, so a consumer that would trust the key
   * alone to name the row must not.
   */
  readonly scoped?: true;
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
function refuseResult(scalarType: string, reason = "invalid"): never {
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
  /** The result-size refusal of `operation`, which ran the projection. */
  refusal(operation: Operation, model: string): UnsupportedOperationError {
    return new UnsupportedOperationError(
      `'${operation}' exceeded maxOccurrences (${this.limit}) on '${this.relation}'.`,
      {
        meta: {
          model,
          operation,
          relation: this.relation,
          feature: "recursive output budget",
        },
      }
    );
  }
}

/**
 * An error raised while a result is read that states its own refusal: as for
 * {@link InvalidScalarResult}, its operation owns the public error.
 */
export interface ResultRefusal {
  refusal(operation: Operation, model: string): Error;
}

/** The public output name of a `_distance` projection, stated once. */
const DISTANCE_FIELD = "_distance";
/** The public output name of a `_relevance` projection, stated once. */
const RELEVANCE_FIELD = "_relevance";
/** The public output name of a `_score` projection, stated once. */
const SCORE_FIELD = "_score";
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
export const AGGREGATES = ["_count", "_avg", "_sum", "_min", "_max"] as const;
/**
 * The aggregate vocabulary as a TYPE, so the lowering switch over it is
 * exhaustive by construction rather than by a sentence (N4, plan §4).
 * {@link isAggregate} is the ONE narrowing of a payload key into it — the same
 * set admission enumerates (`validation/model/args/aggregate.ts`), never a
 * second one.
 */
export type Aggregate = (typeof AGGREGATES)[number];
const AGGREGATE_NAMES: ReadonlySet<string> = new Set(AGGREGATES);
export function isAggregate(name: string): name is Aggregate {
  return AGGREGATE_NAMES.has(name);
}
export const BOOLEAN_LEAF: Leaf = {
  kind: "scalar",
  type: "boolean",
  nullable: false,
};
export const COUNT_LEAF: Leaf = {
  kind: "scalar",
  type: "int",
  nullable: false,
};
const QUANTIFIERS: ReadonlySet<string> = new Set(
  "is isNot some every none".split(" ")
);
const FILTER_OPERATORS: ReadonlySet<string> = new Set(
  "equals not in notIn lt lte gt gte contains startsWith endsWith mode search has hasEvery hasSome isEmpty path string_contains string_starts_with string_ends_with array_contains array_starts_with array_ends_with within distance".split(
    " "
  )
);

const SINGLE_OPS: ReadonlySet<string> = new Set(
  "equals lt lte gt gte contains startsWith endsWith".split(" ")
);

/**
 * Whether an admitted object addresses operators rather than being one whole
 * value. Only the two scalars whose own values ARE objects can be ambiguous.
 */
function addressesOperators(
  state: ScalarState | undefined,
  value: Input
): boolean {
  if (!isPlain(value)) return false;
  if (state?.type !== "json" && state?.type !== "point") return true;
  return objKeys(value).some((key) => FILTER_OPERATORS.has(key));
}

const ARITHMETIC_UPDATES = [
  "increment",
  "decrement",
  "multiply",
  "divide",
] as const;
const LIST_UPDATES = ["push", "unshift"] as const;

/** One admitted scalar update payload, interpreted once and lowered twice. */
export type PreparedUpdate =
  | { readonly kind: "value"; readonly value: unknown }
  | {
      readonly kind: "arithmetic";
      readonly operator: (typeof ARITHMETIC_UPDATES)[number];
      readonly by: unknown;
    }
  | {
      readonly kind: "list";
      readonly operator: (typeof LIST_UPDATES)[number];
      readonly members: readonly unknown[];
    };

export function wholeValue(
  value: unknown
): { readonly value: unknown } | undefined {
  if (value instanceof Sql || !isPlain(value)) return { value };
  return hasOwn(value, "set") ? { value: value.set } : undefined;
}

export function readUpdate(value: unknown): PreparedUpdate {
  const whole = wholeValue(value);
  if (whole) return { kind: "value", value: whole.value };
  const operation = value as Input;
  for (const operator of ARITHMETIC_UPDATES)
    if (hasOwn(operation, operator))
      return { kind: "arithmetic", operator, by: operation[operator] };
  for (const operator of LIST_UPDATES)
    if (hasOwn(operation, operator)) {
      const members = operation[operator];
      return {
        kind: "list",
        operator,
        members: isArr(members) ? members : [members],
      };
    }
  engineFault(`Unknown update op: ${objKeys(operation).join(", ")}`);
}

/** Query scopes and output shapes share no record-identity requirement. */
/**
 * A temporal operand's WIRE form: what the ADMISSION boundary makes of it.
 *
 * A payload's instant crossed `validation/primitives/iso.ts` before it reached
 * this engine — `Date` in, ISO spelling out — and a value the engine DECODED
 * is the `Date` of that same instant, which is bound BACK whenever an
 * identity, a membership or a premise is built from a row the engine read: a
 * `dateTime` or `date` key captured on a transport without RETURNING answers
 * `UPDATE … WHERE ("id" = ? OR "id" = ?)`, and no driver binds a `Date`
 * ("SQLite3 can only bind numbers, strings, bigints, buffers, and null"). So a
 * captured instant crosses the same boundary the payload did, which spells a
 * `Date` as `Date.prototype.toISOString` produces it (`iso.ts:75`).
 *
 * That spelling addresses the row wherever the column's stored form is
 * INSTANT-valued — SQLite INTEGER/REAL, the PostgreSQL and MySQL timestamp
 * types — and wherever the payload's own spelling was that one. A TEXT-stored
 * `dateTime` admits MORE than one spelling of one instant: the same boundary
 * admits a valid ISO STRING unchanged (`ok(value)`, `iso.ts:94`) and the
 * SQLite adapter keeps that string byte for byte
 * (`sqlite-adapter.ts:288-296`), so a key written `2020-03-01T10:00:00Z` or
 * with a `+02:00` offset is stored as those bytes and `…:00.000Z` names no
 * row of its own. Nothing here re-spells it: a capture of such a column never
 * decodes to a `Date` at all, because the row decoder keeps the PROVIDER's
 * spelling for an INTERNAL read and materializes the `Date` only for a public
 * one ({@link Queries.decodeScalar}, the split the decimal arm beside it
 * already takes). A string reaches this function only to pass through, so the
 * captured identity binds the stored bytes and the spelling still has exactly
 * one owner (FC-02B, which repaired `g4/release/n5/note.md` §6's residual).
 * Every other value passes through untouched. The other captured domains bind
 * as they are — measured: `bigint`, `decimal` and `time` are already
 * provider-bindable, and `blob`, `json`, `point` and `vector` can be neither a
 * key nor a unique, so no identity carries one.
 */
export function admittedTemporal(
  value: unknown,
  admit: (value: unknown) => { value: string } | { issues: unknown }
): unknown {
  if (!(value instanceof Date)) return value;
  const admitted = admit(value);
  return "value" in admitted ? admitted.value : value;
}

/**
 * The selection a query that writes no `select` asks for: every name the
 * default projection's one owner (`defaultProjectionNames`) keeps.
 */
function defaultSelection(model: AnyModel): Record<string, true> {
  const selection: Record<string, true> = {};
  for (const field of defaultProjectionNames(model)) selection[field] = true;
  return selection;
}

/**
 * A relation member's prepared field, its members written out: a literal
 * that spreads after members of its own (`{ kind, name, ...nested }`) takes
 * V8's generic property copy, which was 1.6 % of a three-level read's client
 * CPU (2026-11-16). It names every member of
 * {@link PreparedRelationProjection}.
 */
function relationField(
  name: string,
  nested: PreparedRelationProjection
): PreparedProjectionField {
  return {
    kind: "relation",
    name,
    edge: nested.edge,
    linkRow: nested.linkRow,
    linkWhere: nested.linkWhere,
    arguments: nested.arguments,
    projection: nested.projection,
    recurrence: nested.recurrence,
  };
}

/**
 * Does `select` name exactly the default selection: every name of the default
 * projection, `true`, in its order? It then prepares what no `select`
 * prepares. An inherited enumerable key fails the count, and takes the
 * general path.
 */
function namesDefault(model: AnyModel, select: Input): boolean {
  const names = defaultProjectionNames(model);
  let at = 0;
  for (const name in select) {
    if (select[name] !== true || names[at] !== name) return false;
    at++;
  }
  return at === names.length;
}

/**
 * Is a relation member's admitted node its target's default read: `true`, or
 * a node holding nothing but a `select` that names the default selection?
 */
function namesDefaultNode(edge: Membership, selection: unknown): boolean {
  if (selection === true) return true;
  const node = record(selection);
  for (const key in node) if (key !== "select") return false;
  return (
    node.select === undefined || namesDefault(edge.target, record(node.select))
  );
}

export function rowSet(query: Query): ProjectionShape {
  return { kind: "collection", row: query.shape };
}

export function firstRow(rows: Input[]): Input | null {
  return rows[0] ?? null;
}

/**
 * The vector distance an index may serve approximately (`approximate: true`),
 * where a read lets it: a root `findMany`/`findFirst` whose FIRST order term is
 * that distance, nearest first, reading the first `take > 0` rows with no
 * cursor, skip or distinct. An index answers exactly that question and nothing
 * else, so everywhere else — a nested window, an aggregate, a count — the flag
 * names nothing and the read is exact. Every backend reads this one answer.
 */
export function approximateOrder(
  operation: ReadOperation,
  args: Partial<Arguments>
):
  | { readonly field: string; readonly distance: Input; readonly take: number }
  | undefined {
  let take: number | undefined;
  if (operation === "findMany") take = args.take;
  else if (operation === "findFirst") take = args.take ?? 1;
  if (
    !(take !== undefined && take > 0) ||
    args.cursor !== undefined ||
    args.skip ||
    args.distinct?.length
  )
    return undefined;
  const first = entries(args.orderBy)[0] ?? {};
  const field = objKeys(first).find((key) => first[key] !== undefined);
  if (field === undefined) return undefined;
  const distance = (first[field] as Input)._distance as Input;
  return distance?.approximate === true && distance.sort !== "desc"
    ? { field, distance, take }
    : undefined;
}

export function aggregateRow(rows: Input[]): Input {
  return rows[0] ?? {};
}

export function rowIdentity(rows: Input[]): Input[] {
  return rows;
}

export function reversedRows(rows: Input[]): Input[] {
  return rows.reverse();
}

/** A filter read's controls: it takes the root domain's rows. */
export const ROOT_CANDIDATES = { purpose: "root" as const };
/** `"`, `_` or `` ` ``: a character an alias token sits between. */
const aliasEdge = (code: number) => code === 34 || code === 95 || code === 96;
/**
 * `text` with each alias the per-statement counter minted renumbered in
 * order of first appearance (`renumbered` carries the order across a body's
 * runs). An alias token is `q<digits>` inside an identifier: quoted `"q1"`
 * (PostgreSQL, SQLite) or `` `q1` `` (MySQL), or within a derived name
 * (`__q1_recursive`), so between two of {@link aliasEdge}'s characters. A
 * scan, not a regular expression: keying is most of what sharing costs.
 */
function renumberAliases(
  text: string,
  renumbered: Map<string, number>
): string {
  let out = "";
  let from = 0;
  let at = text.indexOf("q");
  while (at !== -1) {
    let next = at + 1;
    if (aliasEdge(text.charCodeAt(at - 1))) {
      let end = next;
      let code = text.charCodeAt(end);
      while (code >= 48 && code <= 57) code = text.charCodeAt(++end);
      if (end > next && aliasEdge(code)) {
        const minted = text.slice(next, end);
        let local = renumbered.get(minted);
        if (local === undefined) {
          local = renumbered.size;
          renumbered.set(minted, local);
        }
        out += `${text.slice(from, next)}${local}`;
        from = end;
      }
      next = end;
    }
    at = text.indexOf("q", next);
  }
  return from === 0 ? text : out + text.slice(from);
}
/**
 * A caller's `Sql` operand as lowered, parenthesized ({@link Queries.value}):
 * text the engine did not write, so nothing in it is an alias of the
 * engine's, whatever it spells ({@link sharedKey}).
 */
class CallerText extends Sql {}
const isCallerText = (fragment: Sql): boolean => fragment instanceof CallerText;
export const callerText = (fragment: Sql): Sql =>
  new CallerText(["(", ")"], [fragment]);
const valueIds = new WeakMap<object, number>();
let nextValueId = 0;
/** A bound value as a key: a primitive by value, a `Date` by its instant, a list by its members, anything else by identity. */
function valueKey(value: unknown): string {
  if (value instanceof Date) return `d${value.getTime()}`;
  if (isArr(value)) return `a${JSON.stringify(value.map(valueKey))}`;
  if (
    value === null ||
    (typeof value !== "object" && typeof value !== "function")
  )
    return `${typeof value}:${String(value)}`;
  return `o${memo(valueIds, value, () => nextValueId++)}`;
}
/**
 * Two bodies are one where their texts are equal once their aliases are
 * renumbered in order of appearance, and their values are equal: the same
 * rows of the same table under the same conditions. A body holding another
 * reads it provisionally, by its key set's name, which equal bodies share.
 * Only the engine's own text holds its aliases: a caller's `Sql` operand
 * ({@link CallerText}) is compared as written, so `'_q1_'` and `'_q2_'` stay
 * two bodies (ENG-4, review 2). Its runs are found on the fragment tree,
 * which no lowering flattens before its statement settles ({@link SqlSlot}).
 */
/** The places a statement reads a shared member unaliased, `FROM "<name>"`. */
const memberReads = new WeakSet<Sql>();
/** `name`'s member read unaliased, as a `FROM` item ({@link relations}). */
export function memberRead(a: DatabaseAdapter, name: string): Sql {
  const read = sql`${a.identifiers.escape(name)}`;
  memberReads.add(read);
  return read;
}
/**
 * How many relations `statement` references as PlanetScale's Neki counts
 * them (it refuses over 256): each `FROM` item, a table, a reference to a
 * `WITH` member or a derived table, wherever it is, a member's own counted
 * once, used or not. Every item the engine writes is either aliased by the
 * statement's counter, `"q<n>"` where it is defined (followed by anything
 * but the `.` of a column it qualifies), or one of its {@link memberReads}.
 * A caller's `Sql` operand is not counted. `visit` sees every fragment
 * read.
 */
export function relations(
  statement: Sql,
  visit?: (fragment: Sql) => void
): number {
  let count = 0;
  const { runs } = Sql.peekRuns(statement, (fragment) => {
    if (memberReads.has(fragment)) count++;
    visit?.(fragment);
    return isCallerText(fragment);
  });
  let text = "";
  for (const run of runs) text += run.opaque ? " " : run.text;
  let at = text.indexOf("q");
  while (at !== -1) {
    const quote = text.charCodeAt(at - 1);
    let end = at + 1;
    while (text.charCodeAt(end) >= 48 && text.charCodeAt(end) <= 57) end++;
    if (
      (quote === 34 || quote === 96) &&
      end > at + 1 &&
      text.charCodeAt(end) === quote &&
      text.charCodeAt(end + 1) !== 46
    )
      count++;
    at = text.indexOf("q", end);
  }
  return count;
}
export function sharedKey(query: Sql): string {
  const { runs, values } = Sql.peekRuns(query, isCallerText);
  const renumbered = new Map<string, number>();
  // SQL text and bound strings may contain any delimiter: each part is
  // length-prefixed (a caller's run marked `!`), after the count of runs,
  // so the tuple boundaries, array members included, survive in the key.
  let key = `${runs.length}|`;
  for (const { text, opaque } of runs) {
    const part = opaque ? text : renumberAliases(text, renumbered);
    key += `${opaque ? "!" : ""}${part.length}:${part}`;
  }
  for (const value of values) {
    const part = valueKey(value);
    key += `${part.length}:${part}`;
  }
  return key;
}

/**
 * Textual alias renumbering cannot distinguish a physical name from an
 * alias. Such schemas keep their relation bodies inline: an optimization
 * must never rename a column, table, junction or namespace in its identity.
 * An alias is `q<n>` between quotes or underscores
 * ({@link renumberAliases}), so only a name that is one, or holds one at an
 * end or between underscores, resembles it; `seq1` or `freq2` do not. A name
 * holds no quote (`isValidSchemaIdentifier`).
 */
const aliasLikeSchemas = new WeakMap<EngineSchema, boolean>();
const ALIAS_LIKE_NAME = /(?:^|_)q\d+(?:_|$)/;
const resemblesAlias = (name: string) => ALIAS_LIKE_NAME.test(name);
function hasAliasLikeNames(schema: EngineSchema): boolean {
  // Physical names are immutable for the schema lifetime, shared by every
  // bound view. Scan them once, not for each operation's Queries.
  return memo(aliasLikeSchemas, schema, () => {
    for (const [model, slots] of schema.index) {
      if (resemblesAlias(tableOf(model))) return true;
      for (const field of schema.storedFields(model))
        if (resemblesAlias(physicalField(schema, model, field).name))
          return true;
      for (const { edge } of slots.values()) {
        const junctions =
          edge.kind === "junction"
            ? [edge.topology]
            : edge.kind === "variantJunctionCarrier"
              ? edge.members.map((member) => member.topology)
              : [];
        for (const junction of junctions) {
          if (resemblesAlias(junction.table)) return true;
          for (const side of [junction.source, junction.target])
            if (
              side.members.some((member) =>
                resemblesAlias(member.junctionField)
              )
            )
              return true;
        }
      }
    }
    return false;
  });
}
/** The scalar types a value of which has one spelling: two texts that differ are two values. */
const SPELLED_ONCE: ReadonlySet<string> = new Set(
  "string enum boolean int bigint".split(" ")
);
/** No layer is lowering. */
export const NO_LAYERS: readonly number[] = [];
/** A projection that carries no gate member (K5). */
export const NO_GATES: readonly string[] = [];
export const isParameterOperand = (operand: PreparedOperand): boolean =>
  operand.kind === "parameter";

/** One layer's projection key on a model (K5), with the layer's `read`. */
export interface DeclaredEvidence {
  readonly layer: number;
  readonly read: Input;
  readonly names: readonly (readonly [string, Input])[];
}
/**
 * What a read-gated field's row must hold, per layer gating it: the layer's
 * `read` and the field's predicate there.
 */
export type FieldGate = readonly (readonly [number, Input, Input])[];
/** A model's projection keys and read-gated fields under one domain (K5). */
export interface ProjectedFacts {
  readonly keys: ReadonlyMap<string, DeclaredEvidence>;
  readonly gates: ReadonlyMap<string, FieldGate>;
}

export const NO_RELATIONS: readonly string[] = [];
function variantCarrier(
  resolved: ResolvedSlot
): ResolvedVariantEdge | undefined {
  return resolved.member === undefined &&
    (resolved.edge.kind === "variantRowCarrier" ||
      resolved.edge.kind === "variantJunctionCarrier")
    ? resolved.edge
    : undefined;
}

/** A relation node or body without its `$through`, which belongs to the link. */
function withoutLinkKey(map: Input): Input {
  const { $through: _taken, ...rest } = map;
  return rest;
}

/** Generated boolean sets must not inherit a provider's linear expression depth. */
export function balancedOr<T>(
  items: readonly T[],
  join: (items: readonly T[]) => T
): T {
  const build = (start: number, end: number): T => {
    if (end - start < 2) return end === start ? join([]) : items[start]!;
    const middle = start + Math.floor((end - start) / 2);
    return join([build(start, middle), build(middle, end)]);
  };
  return build(0, items.length);
}

/** A produced row a judgement reads: its alias, which written fields are null, and what folds them in. */
export interface KnownRow {
  readonly alias: string;
  readonly nulls: ReadonlyMap<string, boolean>;
  readonly fold: (
    predicate: PreparedPredicate,
    nulls: ReadonlyMap<string, boolean>
  ) => PreparedPredicate;
}

export abstract class Queries {
  readonly schema: EngineSchema;
  readonly adapter: EngineFacts;
  readonly #views: QueryViews;
  /**
   * The DRIVER's own representation rules (D-17). Scalar meaning is owned by
   * the existing codecs, but "what shape does THIS transport hand back?" is
   * owned by the driver and the adapter — SQLite stores `json` as TEXT and
   * booleans as 0/1, MySQL hands back naive wall-clock datetimes — and that
   * chain is declared, implemented by every adapter and driver, and was
   * reached by nothing. The decoder asks it once per row value, at the row
   * boundary, and never for a value a JSON window already decoded.
   */
  protected readonly result: DriverResultParser | undefined;
  /**
   * The row domain this `Queries` reads under: every to-many relation it
   * correlates, and every root read or lookup that names a purpose. Absent on
   * every path of a client without rules.
   */
  readonly domain: PreparedDomain | undefined;
  /**
   * The produced row a judgement is lowering over, where one is: declared
   * here for what a layer folds over it (`overKnown`), held by `SqlQueries`.
   */
  declare known?: KnownRow;
  /** The call whose values the domain's parameters read. */
  readonly #call: CallScope | undefined;
  /**
   * The layers whose predicates are lowering here, outermost first: inside
   * one, a relation read takes every other layer at its default (R5). On this
   * `Queries`, so the statement keeps its one alias counter.
   */
  protected excluded: number[] | undefined;
  protected readonly shBodies: boolean;
  constructor(
    schema: EngineSchema,
    adapter: EngineFacts,
    result?: DriverResultParser,
    domain?: PreparedDomain,
    call?: CallScope
  ) {
    this.schema = schema;
    this.adapter = adapter;
    this.#views = schema.qViews(adapter);
    this.result = result;
    this.domain = domain;
    this.#call = call;
    this.shBodies =
      adapter.capabilities.sharesRelationBodies === true &&
      !resemblesAlias(adapter.namespace ?? "") &&
      !hasAliasLikeNames(schema);
  }
  get #s() {
    return this.schema;
  }
  get #a() {
    return this.adapter;
  }
  #slot(model: AnyModel, name: string): ResolvedSlot {
    return this.#s.index.get(model)!.get(name)!;
  }
  #bm(model: AnyModel, name: string, variant?: string): Membership {
    return this.#s.membership(model, name, variant);
  }
  #ps(model: AnyModel, where: Input) {
    return this.prepareSelector(model, where, false, false);
  }
  #ph(model: AnyModel, field: string): PhysicalField {
    return this.#s.physicalField(model, field);
  }
  #lf(model: AnyModel, field: string): Leaf {
    return this.leaf(model, field);
  }
  #sc(model: AnyModel, field: string): PreparedScalar {
    return { model, field, physical: this.#ph(model, field) };
  }
  protected defaultOrder(model: AnyModel): Arguments["orderBy"] {
    return this.domain?.rows.order?.get(nameOf(model)) as
      | Arguments["orderBy"]
      | undefined;
  }
  abstract under(domain: PreparedDomain, call?: CallScope): Queries;
  decs(driver: {
    readonly adapter: EngineFacts;
    readonly result?: DriverResultParser;
  }): boolean {
    return (
      driver.result === this.result &&
      (driver.adapter === this.adapter ||
        sharedAdapterFor(driver.adapter) === this.adapter)
    );
  }
  /**
   * The domain predicate a lowering-time read takes for `model`: the call's
   * own outside every layer, under `judgement` for a write; inside one, the
   * defaults' without the layers lowering, which a layer's traversal only
   * reads.
   */
  protected scope(
    model: AnyModel,
    purpose: RowPurpose,
    judgement?: WriteJudgement
  ): PreparedSelector | undefined {
    const excluded = this.excluded;
    return excluded === undefined || excluded.length === 0
      ? this.domain?.selector(model, purpose, NO_LAYERS, judgement)
      : this.domain?.defaults.selector(model, purpose, excluded);
  }
  /**
   * The domain predicate a read lowering here takes for `model` and
   * `purpose`; `undefined` where it states none, or the call drops all it
   * states (R6), so the statement is the one without a domain.
   */
  domainOf(
    model: AnyModel,
    purpose: RowPurpose,
    judgement?: WriteJudgement
  ): PreparedSelector | undefined {
    const scope = this.scope(model, purpose, judgement);
    return scope && !this.#drops(scope.predicate) ? scope : undefined;
  }
  get values(): CallValues | undefined {
    return this.#call?.rows.values;
  }
  #instantOf: (() => Date) | undefined;
  /**
   * The call's one instant: a domain that reads it lowers for its call. Made
   * when first read, so a `Queries` whose domain reads no value makes none.
   */
  get instant(): () => Date {
    return (this.#instantOf ??= () => this.#call!.instant());
  }
  /**
   * The ONE provider continuation for a physical value of `type`, bound to
   * THIS execution's driver and adapter: the driver first (it owns the
   * transport's own spellings), then the adapter (it owns the dialect's), then
   * the engine's strict codec, which is the caller of the reader this returns.
   *
   * The driver's `next(value, type)` hands the adapter its value only: the
   * adapter is always asked about the leaf's own `type`. The adapter's `next()`
   * — or `next(undefined)` — answers the value the ADAPTER was handed, which is
   * the driver's transformed one, and either leg may answer without calling
   * `next` at all.
   *
   * A provider that raises the library's own error has already said what went
   * wrong, and that error reaches the caller intact; only a FOREIGN throw is
   * reported as a malformed scalar.
   *
   * The reader holds a driver's parser, so it belongs to the execution that
   * built this `Queries`, never to a shared leaf or projection: a borrowed
   * transaction may bind a different driver to the same prepared shape.
   */
  #fieldReader(type: string): FieldReader | undefined {
    const adapter = this.#a.result;
    const driverParse = this.result?.parseField;
    if (driverParse === undefined) {
      const descriptor = Object.getOwnPropertyDescriptor(adapter, "parseField");
      const isPassthrough =
        descriptor !== undefined
          ? descriptor.get === undefined &&
            descriptor.value === passThroughParseField
          : adapter.parseField === passThroughParseField;
      if (isPassthrough) return undefined;
    }
    const adapterLeg = (input: unknown): unknown =>
      adapter.parseField(input, type, (transformed?: unknown) =>
        transformed === undefined ? input : transformed
      );
    return (value) => {
      try {
        return driverParse
          ? driverParse(value, type, adapterLeg)
          : adapterLeg(value);
      } catch (error) {
        if (
          error instanceof InvalidScalarResult ||
          error instanceof VibORMError
        )
          throw error;
        refuseResult(type, "provider decode failed");
      }
    };
  }
  decodeResult(
    raw: Input[],
    operation: Operation,
    decode: (rows: Input[]) => Input[]
  ): Input[] {
    const adapterDecode = (input: unknown): unknown =>
      this.#a.result.parseResult(input, operation, (transformed?: unknown) =>
        decode((transformed === undefined ? input : transformed) as Input[])
      );
    const driverParse = this.result?.parseResult;
    return (
      driverParse
        ? driverParse(raw, operation, adapterDecode)
        : adapterDecode(raw)
    ) as Input[];
  }
  columnName(model: AnyModel, field: string): string {
    return this.#ph(model, field).name;
  }
  protected natType(scalar: Scalar): NativeTypeDeclaration | undefined {
    return scalar["~"].state.array ? undefined : scalar["~"].nativeType;
  }
  protected leaf(model: AnyModel, field: string): Leaf {
    const leaves = memo(this.#views.leaves, model, () => new Map());
    return memo(leaves, field, () => {
      const physical = this.#ph(model, field);
      const { scalar, nullable } = physical;
      const state = scalar["~"].state;
      return {
        kind: "scalar",
        type: state.type,
        nullable,
        scalar,
        list: state.array ? true : undefined,
        decimal: state.type === "decimal" ? state.decimal : undefined,
        dateTime:
          state.type === "datetime"
            ? (this.#a.result.dateTimeRepresentation?.(this.natType(scalar)) ??
              "text")
            : undefined,
        enumValues:
          state.type === "enum" && "enumValues" in scalar
            ? new Set(scalar.enumValues as readonly string[])
            : undefined,
        dimension: state.dimension,
        id: identifierColumn(this.#a, this.#s.index, model, field, physical),
      };
    });
  }
  namesUpdate(model: AnyModel, field: string, value: unknown): boolean {
    return this.named(model, field, readUpdate(value));
  }
  protected named(
    model: AnyModel,
    field: string,
    update: PreparedUpdate
  ): update is Exclude<PreparedUpdate, { kind: "list" }> {
    if (update.kind !== "arithmetic") return update.kind === "value";
    return !(
      (update.operator === "multiply" || update.operator === "divide") &&
      exactDecimalDomain(this.#ph(model, field).state) !== undefined
    );
  }
  /** `model`'s names and values as this lowering spells them, for a fragment written by hand. */
  abstract spelling(model: AnyModel, dialect: Dialect): ModelSql;
  abstract updateAssignment(
    model: AnyModel,
    field: string,
    value: unknown
  ): Sql;
  /**
   * One prepared selector. `unique` states that the caller admitted this
   * `where` as a UNIQUE selector (a `whereUnique` input): its top-level
   * addressable-key entries are the row's discriminator and compare through the
   * constraint, while every other entry — an extended `where`'s filters, its
   * `AND`/`OR`/`NOT` arms and its relation predicates — stays a filter. The
   * same `{ id: … }` object is a discriminator under `findUnique` and a filter
   * under `findFirst`, so the fact belongs to the admitted operation and cannot
   * be recovered from the object's shape.
   * SQL-only consumers omit dependency summaries through `includeFacts`; the
   * unique constraint comparison remains independent of that collection.
   */
  prepareSelector(
    model: AnyModel,
    where?: Input,
    unique?: boolean
  ): PreparedSelector;
  prepareSelector(
    model: AnyModel,
    where: Input | undefined,
    unique: boolean,
    includeFacts: false
  ): Pick<PreparedSelector, "model" | "predicate">;
  prepareSelector(
    model: AnyModel,
    where?: Input,
    unique = false,
    includeFacts = true
  ): Pick<PreparedSelector, "model" | "predicate"> | PreparedSelector {
    if (!includeFacts)
      return {
        model,
        predicate: where
          ? this.#rooted(model, undefined, () =>
              this.#prepareWhere(model, where, undefined, unique)
            )
          : undefined,
      };
    const facts = newSelectorFacts();
    const keys = objKeys(where ?? {});
    const uniqueKey =
      keys.length === 1 ? findAddressableKey(model, keys[0]!) : undefined;
    const selected = uniqueKey
      ? uniqueKey.name
        ? (where![uniqueKey.name] as Input)
        : where!
      : undefined;
    return {
      model,
      facts,
      uniqueKey,
      uniqueValues: selected
        ? new Map(uniqueKey!.fields.map((field) => [field, selected[field]]))
        : undefined,
      predicate: where
        ? this.#rooted(model, facts, () =>
            this.#prepareWhere(model, where, facts, unique)
          )
        : undefined,
    };
  }
  /**
   * The rows a predicate being prepared reads, from its root to the relation
   * body it is in: what a `{ $row, up }` names. `sealed` says why a reference
   * may not cross that body.
   */
  #scopes: readonly [AnyModel, SelectorFacts | undefined, string?][] = [];
  #rooted<T>(
    model: AnyModel,
    facts: SelectorFacts | undefined,
    prepare: () => T
  ): T {
    const scopes = this.#scopes;
    this.#scopes = [[model, facts]];
    try {
      return prepare();
    } finally {
      this.#scopes = scopes;
    }
  }
  /** One row's identity as prepared meaning: its key fields' equalities. */
  identityPredicate(
    model: AnyModel,
    identity: Input,
    facts: SelectorFacts
  ): PreparedPredicate {
    return conjunction(
      objEntries(identity).map(([field, value]) =>
        this.#prepareScalarPredicate(model, field, value, facts, true)
      )
    );
  }
  /**
   * The complement of a CAPTURED identity set — "this row is not one of the
   * rows the engine read" — as prepared meaning.
   *
   * A captured set is identities the engine itself read, so its complement is
   * composed here from {@link identityPredicate}'s equalities under the one
   * combinator owner ({@link combine}), and never spelled as a public
   * `{ NOT: { OR: … } }` payload: N4 lets a model DECLARE a scalar or relation
   * named `NOT`, `OR` or `AND`, and such a payload is then read as that field
   * ({@link combinator}) — the public name wins, as validation admitted it. An
   * internal premise that borrowed public syntax could not survive that, which
   * is why the meaning is stated and only the SQL is spelled.
   *
   * An empty set excludes nothing: it states no condition, so a caller that
   * conjoins it through {@link andSelectors} keeps exactly its own selector —
   * the truth both consumers already carried, one by omitting the bag and the
   * other through the vacuous `NOT` of an empty `OR`.
   */
  excludeIdentities(
    model: AnyModel,
    identities: readonly Input[]
  ): PreparedSelector {
    const facts = newSelectorFacts();
    const captured = this.#capturedSet(model, identities, facts, false);
    return {
      model,
      facts,
      predicate:
        identities.length === 0 ? undefined : this.combine("NOT", [captured]),
    };
  }
  /**
   * The captured identity set ITSELF — "this row is one of the rows the engine
   * read" — and the positive counterpart of {@link excludeIdentities}.
   *
   * D-65 gives the consuming UPDATE/DELETE of a captured ROOT set both facts:
   * the rows the capture named, and the selector it captured them by. This
   * states the first, from the same identities' own equalities under the same
   * combinator owner, so the effect addresses the captured rows with no public
   * payload to collide with a declared `OR` (N4).
   *
   * An empty set names NO row — the vacuous FALSE {@link combine} already
   * states — which is why each caller answers an empty capture before any
   * statement is built.
   */
  includeIdentities(
    model: AnyModel,
    identities: readonly Input[]
  ): PreparedSelector {
    const facts = newSelectorFacts();
    return {
      model,
      facts,
      predicate: this.#capturedSet(model, identities, facts),
    };
  }
  #capturedSet(
    model: AnyModel,
    identities: readonly Input[],
    facts: SelectorFacts,
    taken = true
  ): PreparedPredicate {
    const keys = this.#s.keys(model);
    const field = keys.length === 1 ? keys[0] : undefined;
    if (
      field &&
      this.#lf(model, field).type !== "json" &&
      identities.length > 0 &&
      identities.every(
        (identity) => objKeys(identity).length === 1 && hasOwn(identity, field)
      )
    )
      return this.#prepareScalarPredicate(
        model,
        field,
        { in: identities.map((identity) => identity[field]) },
        facts
      );
    const held = taken && identities.length === 1 ? facts : apart(facts, true);
    const captured = identities.map((identity) =>
      this.identityPredicate(model, identity, held)
    );
    if (captured.length > 0) facts.exact = false;
    return balancedOr(captured, (arms) => this.combine("OR", arms));
  }
  andSelectors(
    model: AnyModel,
    selectors: readonly PreparedSelector[]
  ): PreparedSelector {
    const facts = newSelectorFacts();
    const predicates: PreparedPredicate[] = [];
    for (const selector of selectors) {
      for (const field of selector.facts.fields) facts.fields.add(field);
      for (const [field, value] of selector.facts.equals)
        facts.equals.set(field, value);
      for (const [field, value] of selector.facts.keys)
        facts.keys.set(field, value);
      facts.exact &&= selector.facts.exact;
      for (const read of selector.facts.reads) facts.reads.add(read);
      if (selector.predicate) predicates.push(selector.predicate);
    }
    return {
      model,
      facts,
      predicate: predicates.length === 0 ? undefined : conjunction(predicates),
    };
  }
  /**
   * The key-preserving conjunction: `selector` AND `domain`'s predicate for
   * `purpose`, keeping the selector's unique key, so the consumers that read
   * the key to recover (race convergence, a hidden conflict's rethrow) behave
   * as without a domain; `scoped` tells the ones that trust the key alone to
   * name the row (the RETURNING confirmation fast path, the targeted
   * `ON CONFLICT` fold) that it no longer does. A write's `judgement` adds
   * its verb's predicates. The selector itself where the domain states
   * nothing for its model.
   */
  candidates(
    selector: PreparedSelector,
    purpose: RowPurpose,
    domain: PreparedDomain | undefined = this.domain,
    judgement?: WriteJudgement
  ): PreparedSelector {
    const scope = domain?.selector(
      selector.model,
      purpose,
      NO_LAYERS,
      judgement
    );
    if (scope === undefined) return selector;
    return {
      ...this.andSelectors(selector.model, [selector, scope]),
      uniqueKey: selector.uniqueKey,
      uniqueValues: selector.uniqueValues,
      scoped: true,
    };
  }
  abstract lowerSelector(
    selector: Pick<PreparedSelector, "model" | "predicate">,
    alias?: string
  ): Sql | undefined;
  /** Whether the call drops every layer `predicate` is made of (R6). */
  #drops(predicate: PreparedPredicate | undefined): boolean {
    if (predicate?.kind === "layer")
      return predicate.resolve(this) === undefined;
    return (
      predicate?.kind === "and" &&
      predicate.predicates.length > 0 &&
      predicate.predicates.every((member) => this.#drops(member))
    );
  }
  abstract locatedValue(
    model: AnyModel,
    field: string,
    selector: PreparedSelector
  ): Sql;
  /**
   * The first `limit` rows of `selector` in key order, as prepared meaning: a
   * limited window two statements of one atomic unit both name — a premise
   * about the window, then the effect over it — and agree on by construction,
   * because a total order leaves the same data one answer. Its rows are rows
   * of `selector`, so the selector's facts hold for them.
   */
  window(selector: PreparedSelector, limit: number): PreparedSelector {
    return {
      model: selector.model,
      facts: selector.facts,
      predicate: { kind: "window", selector, limit },
    };
  }
  /**
   * A combinator, unless the model declares a field by that name: validation
   * extends its three combinator entries with the model's own fields, so a
   * scalar or relation literally named `AND` wins the key there
   * (`validation/model/core/where.ts`, `validation/model/args/aggregate.ts`
   * for `having`), and
   * the engine reads the admitted payload the same way (N4).
   */
  protected comb(model: AnyModel, key: string): key is "AND" | "OR" | "NOT" {
    return (
      (key === "AND" || key === "OR" || key === "NOT") &&
      !scalarsOf(model)[key] &&
      !model["~"].state.relations[key]
    );
  }
  combine(
    key: "AND" | "OR" | "NOT",
    arms: readonly PreparedPredicate[]
  ): PreparedPredicate {
    const stated = arms.filter(states);
    if (key === "OR")
      return stated.length === 0 ? VACUOUS_FALSE : disjunction(stated);
    const predicates: readonly PreparedPredicate[] =
      key === "AND"
        ? (mergeQuantifiers("and", stated) ?? stated)
        : stated.map((predicate) => ({ kind: "not" as const, predicate }));
    return conjunction(predicates);
  }
  #prepareWhere(
    model: AnyModel,
    where: Input,
    facts: SelectorFacts | undefined,
    unique = false,
    positive = true
  ): PreparedPredicate {
    if (where instanceof Condition) {
      if (facts) facts.exact = false;
      return { kind: "condition", condition: where };
    }
    if (where instanceof Existence) return this.#prepareExists(where, facts);
    return conjunction(
      objEntries(where).map(([field, operand]) => {
        if (this.comb(model, field)) {
          const held = facts && field !== "AND" ? apart(facts, true) : facts;
          if (held !== facts) facts!.exact = false;
          return this.combine(
            field,
            entries(operand).map((clause) =>
              this.#prepareWhere(
                model,
                clause,
                held,
                false,
                field === "NOT" ? !positive : positive
              )
            )
          );
        }
        if (model["~"].state.relations[field])
          return this.#prepareSlotPredicate(
            model,
            field,
            operand,
            facts,
            positive
          );
        // An ordinary scalar predicate is not a unique discriminator. Only
        // unique selectors and possible compound names need the key catalog.
        const key =
          unique || scalarsOf(model)[field] === undefined
            ? findAddressableKey(model, field)
            : undefined;
        if (key?.name)
          return conjunction(
            key.fields.map((member) =>
              this.#prepareScalarPredicate(
                model,
                member,
                (operand as Input)[member],
                facts,
                unique,
                positive
              )
            )
          );
        return this.#prepareScalarPredicate(
          model,
          field,
          operand,
          facts,
          unique && key !== undefined,
          positive
        );
      })
    );
  }
  /**
   * `$exists`: the target's rows, read by the statement wherever it sits, so
   * a write to them orders before it (a read of the target with no path).
   */
  #prepareExists(
    existence: Existence,
    facts: SelectorFacts | undefined
  ): PreparedPredicate {
    const model = this.#s.schema[existence.model]!;
    const nestedFacts = facts && apart(facts);
    const scopes = this.#scopes;
    this.#scopes = [...scopes, [model, nestedFacts]];
    let predicate: PreparedPredicate;
    try {
      predicate = this.#prepareWhere(model, existence.where, nestedFacts);
    } finally {
      this.#scopes = scopes;
    }
    if (facts) {
      facts.exact = false;
      facts.reads.add(model);
    }
    return {
      kind: "exists",
      model,
      ...(states(predicate) && { predicate }),
    };
  }
  protected scalar(model: AnyModel, field: string): PreparedScalar {
    return this.#sc(model, field);
  }
  #prepareScalarPredicate(
    model: AnyModel,
    field: string,
    value: unknown,
    facts: SelectorFacts | undefined,
    key = false,
    positive = true
  ): PreparedPredicate {
    const scalar = this.#sc(model, field);
    // A JSON key is a literal even if its members spell filter operators.
    const literalJsonKey =
      key && scalar.physical.state.type === "json" && isObj(value);
    if (facts) {
      facts.fields.add(field);
      const filter =
        !literalJsonKey &&
        isObj(value) &&
        !(value instanceof Sql) &&
        !(value instanceof Parameter) &&
        !isFieldRef(value)
          ? value
          : undefined;
      const hasEquality =
        filter === undefined ||
        (objKeys(filter).length === 1 && "equals" in filter);
      const equality = filter && hasEquality ? filter.equals : value;
      if (hasEquality && (equality === null || typeof equality !== "object")) {
        facts.equals.set(field, equality);
        if (key) facts.keys.set(field, equality);
      } else if (
        literalJsonKey ||
        !(hasEquality && equality instanceof Parameter)
      )
        facts.exact = false;
    }
    return this.prepOps(
      key ? { kind: "column", scalar, key: true } : { kind: "column", scalar },
      value,
      false,
      positive
    );
  }
  protected prepOps(
    target: PreparedTarget,
    value: unknown,
    insensitive = false,
    positive = true
  ): PreparedPredicate {
    const state = target.scalar?.physical.state;
    const shorthand =
      (target.kind === "column" && target.key && state?.type === "json") ||
      !isObj(value) ||
      value instanceof Sql ||
      isFieldRef(value) ||
      jsonNullKindOf(value) !== undefined ||
      (state?.array && isArr(value)) ||
      !addressesOperators(state, value);
    return shorthand
      ? this.#prepareOperation(target, "equals", value, insensitive, positive)
      : this.#prepareOperatorFilter(target, value, insensitive, positive);
  }
  #prepareOperatorFilter(
    target: PreparedTarget,
    value: unknown,
    insensitive: boolean,
    positive: boolean
  ): PreparedPredicate {
    const state = target.scalar?.physical.state;
    const filter = value as Input;
    const declared = filter.mode;
    const folded =
      state?.type === "json" && declared !== undefined
        ? declared === "insensitive"
        : insensitive || declared === "insensitive";
    const scoped: PreparedTarget =
      state?.type === "json" && isArr(filter.path)
        ? {
            ...(target as Extract<PreparedTarget, { kind: "column" }>),
            path: [...(filter.path as string[])],
          }
        : target;
    const predicates: PreparedPredicate[] = [];
    for (const name of objKeys(filter)) {
      if (name === "mode" || name === "path") continue;
      const operand = filter[name];
      predicates.push(
        name === "equals"
          ? this.prepOps(scoped, operand, folded, positive)
          : name === "not"
            ? {
                kind: "not",
                predicate: this.prepOps(scoped, operand, folded, !positive),
              }
            : this.#prepareOperation(scoped, name, operand, folded, positive)
      );
    }
    return conjunction(predicates);
  }
  #prepareOperation(
    target: PreparedTarget,
    operator: string,
    value: unknown,
    insensitive: boolean,
    positive = true
  ): PreparedPredicate {
    const owner = target.scalar;
    const opOf = (v: unknown): PreparedOperand =>
      owner ? this.#prepareOperand(owner, v) : { kind: "value", value: v };
    if (operator === "in" || operator === "notIn")
      return {
        kind: "operation",
        operator,
        target,
        operands:
          value instanceof Parameter
            ? [{ kind: "parameter", parameter: value, spread: true }]
            : (value as unknown[]).map(opOf),
        insensitive,
      };
    if (SINGLE_OPS.has(operator))
      return {
        kind: "operation",
        operator,
        target,
        operand: opOf(value),
        value,
        insensitive,
      };
    return {
      kind: "operation",
      operator,
      target,
      value,
      insensitive,
      ...(operator === "distance" &&
        positive &&
        owner?.physical.state.type === "point" &&
        distanceUpperBound(value) !== undefined && { probe: true }),
    };
  }
  #prepareOperand(owner: PreparedScalar, value: unknown): PreparedOperand {
    if (value instanceof Parameter)
      return { kind: "parameter", parameter: value };
    if (value instanceof OuterColumn)
      return this.#prepareOuterOperand(owner, value);
    if (isFieldRef(value)) {
      if (owner.physical.state.type === "json")
        unsupported(`Field ref '${formatFieldRef(value)}' invalid in JSON.`);
      return this.#prepareFieldOperand(owner, value);
    }
    if (!(value instanceof Sql)) return { kind: "value", value };
    const flat = Sql.peek(value);
    const operands = flat.values.map((member) => {
      if (isFieldRef(member)) return this.#prepareFieldOperand(owner, member);
      const pending = [member];
      const seen = new WeakSet<object>();
      for (const nested of pending) {
        if (isFieldRef(nested)) unsupported("Field ref must be top-level.");
        if (nested instanceof OuterColumn)
          unsupported("{ $row, up } cannot nest in SQL.");
        if (!isObj(nested) || seen.has(nested)) continue;
        seen.add(nested);
        for (const descriptor of objValues(
          Object.getOwnPropertyDescriptors(nested)
        ))
          if ("value" in descriptor) pending.push(descriptor.value);
      }
      return { kind: "value", value: member } as const;
    });
    return operands.some((member) => member.kind === "field")
      ? { kind: "sql", strings: [...flat.strings], operands }
      : { kind: "value", value };
  }
  #checkComparable(
    label: string,
    owner: PreparedScalar,
    targetModel: AnyModel,
    targetField: string,
    targetState: ScalarState
  ): void {
    const own = exactDecimalDomain(owner.physical.state);
    const other = exactDecimalDomain(targetState);
    if (own && other && !sameDecimalDomain(own, other))
      unsupported(
        `${label} decimal(${other.precision},${other.scale}) != '${owner.field}' decimal(${own.precision},${own.scale}).`
      );
    const storage = incomparableIdentifiers(
      this.#lf(owner.model, owner.field).id,
      this.#lf(targetModel, targetField).id,
      owner.field,
      targetField
    );
    if (storage !== undefined)
      unsupported(`${label} incompatible with '${owner.field}': ${storage}`);
  }
  #prepareFieldOperand(
    owner: PreparedScalar,
    value: Parameters<typeof fieldRefPayload>[0]
  ): Extract<PreparedOperand, { kind: "field" }> {
    const { model } = owner;
    const payload = fieldRefPayload(value);
    const scope = nameOf(model) ?? "unknown";
    const ref = `Field ref '${formatFieldRef(value)}'`;
    if (payload.model !== scope) unsupported(`${ref} must target '${scope}'.`);
    if (payload.list) unsupported(`${ref} is a list field.`);
    const referenced = scalarsOf(model)[payload.field];
    if (!referenced) unsupported(`${ref} is not a scalar of '${scope}'.`);
    this.#checkComparable(
      `Field ref '${payload.field}' on '${scope}'`,
      owner,
      model,
      payload.field,
      referenced["~"].state
    );
    return { kind: "field", scalar: this.#sc(model, payload.field) };
  }
  #prepareOuterOperand(
    owner: PreparedScalar,
    value: OuterColumn
  ): Extract<PreparedOperand, { kind: "field" }> {
    const spelled = `{ $row: ${JSON.stringify(value.$row)}, up: ${value.up} }`;
    const scopes = this.#scopes;
    const at = scopes.length - 1 - value.up;
    if (at < 0)
      unsupported(
        `${spelled} exceeds ${Math.max(scopes.length - 1, 0)} enclosing relation(s).`
      );
    for (let index = at + 1; index < scopes.length; index++)
      if (scopes[index]![2] !== undefined)
        unsupported(`${spelled} crosses ${scopes[index]![2]} relation.`);
    const [model, facts] = scopes[at]!;
    const name = nameOf(model) ?? "unknown";
    const referenced = scalarsOf(model)[value.$row];
    const own = owner.physical.state;
    if (!referenced) unsupported(`${spelled} is not a scalar of '${name}'.`);
    const other = referenced["~"].state;
    const fmt = (s: ScalarState) => (s.array ? `${s.type}[]` : s.type);
    if (
      own.array ||
      other.array ||
      own.type === "json" ||
      !(
        own.type === other.type ||
        (own.type === "string" && other.type === "enum") ||
        (own.type === "enum" && other.type === "string")
      )
    )
      unsupported(
        `${spelled} (${fmt(other)}) incompatible with '${owner.field}' (${fmt(own)}).`
      );
    this.#checkComparable(spelled, owner, model, value.$row, other);
    facts?.fields.add(value.$row);
    return {
      kind: "field",
      scalar: this.#sc(model, value.$row),
      ...(value.up > 0 && { up: value.up }),
    };
  }
  #prepareSlotPredicate(
    model: AnyModel,
    name: string,
    operand: unknown,
    facts: SelectorFacts | undefined,
    positive = true
  ): PreparedPredicate {
    const resolved = this.#slot(model, name);
    const entries = operand as Input;
    const carrier = variantCarrier(resolved);
    if (!carrier) {
      const edge = this.#bm(model, name);
      const recurrence = entries.recurse as NormalizedRecurrence | undefined;
      const closure: Closure | undefined = recurrence && {
        depth: recurrence.depth,
        self: entries.self === true,
        ...(recurrence.selective && { selective: true }),
      };
      const arms: [string, unknown][] = closure
        ? objEntries(entries).filter(
            ([key, value]) => QUANTIFIERS.has(key) && value !== undefined
          )
        : objKeys(entries).every((key) => QUANTIFIERS.has(key))
          ? objEntries(entries)
          : [["is", entries]];
      return conjunction(
        arms.map(([quantifier, value]) =>
          this.#relationPredicate(
            edge,
            quantifier,
            value,
            facts,
            positive,
            closure
          )
        )
      );
    }
    const members = carrier.members;
    const many = carrier.kind === "variantJunctionCarrier";
    const variantEdge = (variant: unknown) =>
      this.#bm(model, name, variant as string);
    if (!many && entries.type === undefined) {
      const cond = "is" in entries ? null : { not: null };
      return conjunction(
        [carrier.storage.typeColumn.name, carrier.storage.idColumn.name].map(
          (field) => this.#prepareScalarPredicate(model, field, cond, facts)
        )
      );
    }
    const arms: [string | undefined, Input][] = many
      ? (objEntries(entries) as [string, Input][])
      : [[undefined, entries]];
    return conjunction(
      arms.map(([quantifier, tagged]) => {
        const edge = variantEdge(tagged.type);
        const negated = tagged.isNot !== undefined;
        const inexact =
          negated || quantifier === "none" || quantifier === "every";
        const inner = this.#relationScope(
          edge,
          (negated ? tagged.isNot : tagged.is) as Input | undefined,
          facts,
          inexact,
          positive,
          undefined,
          "polymorphic"
        );
        const quantified: PreparedPredicate = {
          kind: "relation",
          edge,
          quantifier: quantifier ?? "some",
          predicate:
            negated && inner ? { kind: "not", predicate: inner } : inner,
        };
        if (quantifier !== "every") return quantified;
        return conjunction([
          ...(inner ? [quantified] : []),
          ...members
            .filter((member) => member.variant !== tagged.type)
            .map((member) =>
              this.#relationPredicate(
                variantEdge(member.variant),
                "none",
                undefined,
                facts,
                positive
              )
            ),
        ]);
      })
    );
  }
  #relationPredicate(
    edge: Membership,
    quantifier: string,
    value: unknown,
    facts: SelectorFacts | undefined,
    positive = true,
    closure?: Closure
  ): PreparedPredicate {
    const body =
      value === null || value === undefined ? undefined : (value as Input);
    const linkWhere =
      edge.kind === "junction" && edge.declared
        ? (body?.$through as Input | undefined)
        : undefined;
    const link = linkWhere && {
      link: this.#ps(
        (edge as Extract<Membership, { kind: "junction" }>).declared!.model,
        linkWhere
      ).predicate,
      linkFields: objKeys(linkWhere),
    };
    return {
      kind: "relation",
      edge,
      quantifier,
      ...link,
      predicate: this.#relationScope(
        edge,
        link ? withoutLinkKey(body!) : body,
        facts,
        quantifier === "none" ||
          quantifier === "every" ||
          quantifier === "isNot",
        positive,
        closure
      ),
      ...(closure && { closure }),
    };
  }
  /**
   * One relation's body, and the read of other rows it is. `inexact` is also
   * this arm's POLARITY: `none`, `isNot` and `every` consume their nested
   * predicate under a negation — `every` emits `NOT(nested)` inside its
   * `NOT EXISTS` — so a conjunct added there is a conjunct of what is
   * negated. One fact, read twice, instead of a second flag that could
   * disagree with it.
   */
  #relationScope(
    edge: Membership,
    where: Input | undefined,
    facts: SelectorFacts | undefined,
    inexact: boolean,
    positive = true,
    closure?: Closure,
    sealed: string | undefined = closure && "recursive"
  ): PreparedPredicate | undefined {
    if (facts) {
      // What other rows hold is not stated by what its own row holds.
      facts.exact = false;
      facts.reads.add(edge.target);
      if (edge.kind === "junction") facts.reads.add(edge.table);
    }
    if (!where) return;
    const scopes = this.#scopes;
    const nestedFacts = facts && apart(facts);
    this.#scopes = [...scopes, [edge.target, nestedFacts, sealed]];
    try {
      return this.#prepareWhere(
        edge.target,
        where,
        nestedFacts,
        false,
        positive && !inexact
      );
    } finally {
      this.#scopes = scopes;
    }
  }
  #refs?: Map<object, number>;
  /** Row identities, recalled selectors and nested connect use one equality. */
  text(value: unknown): string {
    return JSON.stringify(
      keyPart(
        value,
        this.#a.capabilities.jsonTextKeys,
        (this.#refs ??= new Map())
      )
    );
  }
  same(a: unknown, b: unknown): boolean {
    return a instanceof Date || b instanceof Date
      ? instant(a) === instant(b)
      : a === b || this.text(a) === this.text(b);
  }
  /**
   * Whether a row that holds `held` of `field` holds the value `asked`:
   * `undefined` where the two are spelled apart and may still be one value to
   * the database (an instant, a decimal, a number, a document, an
   * identifier), which then answers.
   */
  tld(
    model: AnyModel,
    field: string,
    held: unknown,
    asked: unknown
  ): boolean | undefined {
    if (this.same(held, asked)) return true;
    const leaf = this.#lf(model, field);
    return leaf.list || leaf.id || !SPELLED_ONCE.has(leaf.type)
      ? undefined
      : false;
  }
  physical(model: AnyModel, field: string): PhysicalField {
    return this.#ph(model, field);
  }
  keyOrder(model: AnyModel): readonly string[] {
    const catalog = getModelKeyCatalog(model);
    const bare = catalog.addressableKeys.find(
      (key) => key.kind === "primary" && key.name === undefined
    );
    if (bare) return bare.fields;
    const rowKey = catalog.rowKey;
    if (!rowKey) engineFault("Paginated orderBy requires PK.");
    const fields = new Set<string>(rowKey.fields);
    return objKeys(scalarsOf(model)).filter((field) => fields.has(field));
  }
  abstract select(
    model: AnyModel,
    args: Partial<Arguments>,
    membership?: { edge: Membership; parent: Input },
    controls?: SelectControls
  ): Query;
  abstract read(
    model: AnyModel,
    operation: ReadOperation,
    args: Arguments
  ): Read;
  protected spSum(leaf: Leaf): SplitSum | undefined {
    if (!leaf.widened) return undefined;
    const { numberSum, integerSum } = this.#a.aggregates;
    if (leaf.type === "number")
      return numberSum && { sql: numberSum, join: joinNumberSum };
    return (
      integerSum && {
        sql: integerSum,
        join: (parts) => joinIntegerSum(parts, leaf.type),
      }
    );
  }
  abstract selectSeries(
    prepared: PreparedProjection,
    identities: Input[],
    operation?: "createMany" | "updateMany"
  ): Query;
  protected seriesExpectation(
    model: AnyModel,
    count: number,
    operation: "createMany" | "updateMany"
  ): NonNullable<Query["expectedRows"]> {
    const msg = `${operation} with 'select' could not read back a row at its primary key.`;
    return {
      count,
      missing:
        operation === "createMany"
          ? new QueryEngineError(msg)
          : new TransactionError(msg, {
              meta: { model: nameOf(model) ?? "unknown", operation },
            }),
    };
  }
  #projectCounts(
    model: AnyModel,
    name: string,
    selection: unknown,
    fields: Record<string, Shape | Leaf>,
    prepared: PreparedProjectionField[]
  ): void {
    const counts = this.#prepareCounts(model, selection);
    if (counts.length === 0) return;
    fields[name] = {
      kind: "object",
      nullable: false,
      fields: fromEntries(counts.map((count) => [count.relation, COUNT_LEAF])),
    };
    prepared.push({ kind: "counts", name, counts });
  }
  #projectAggregates(
    model: AnyModel,
    name: string,
    selection: Input,
    fields: Record<string, Shape | Leaf>,
    prepared: PreparedProjectionField[]
  ): void {
    const aggregates: PreparedRelationAggregate[] = [];
    const shapes: Record<string, Shape> = {};
    for (const relation of objKeys(selection)) {
      const entry = selection[relation] as Input;
      const edge = this.#bm(model, relation);
      const aggregated = this.aggSel(edge.target, entry);
      shapes[relation] = {
        kind: "object",
        nullable: false,
        fields: aggregated.shape,
      };
      aggregates.push({
        relation,
        edge,
        selector:
          entry.where === undefined
            ? undefined
            : this.#ps(edge.target, entry.where as Input),
        selection: aggregated,
      });
    }
    fields[name] = { kind: "object", nullable: false, fields: shapes };
    prepared.push({ kind: "aggregates", name, aggregates });
  }
  aggSel(model: AnyModel, args: Input): PreparedAggregates {
    const shape: Record<string, Shape | Leaf> = {};
    const members: PreparedAggregates["members"][number][] = [];
    for (const name of AGGREGATES) {
      const selection = args[name];
      if (!selection) continue;
      if (name === "_count" && selection === true) {
        shape._count = COUNT_LEAF;
        members.push({ name, fields: undefined });
        continue;
      }
      const selected = objKeys(selection as Input).filter(
        (field) => (selection as Input)[field]
      );
      if (selected.length === 0) continue;
      const leaves: Record<string, Leaf> = {};
      for (const field of selected)
        leaves[field] = this.aggregateLeaf(model, name, field);
      shape[name] = { kind: "object", fields: leaves };
      members.push({ name, fields: selected });
    }
    return { shape, members };
  }
  aggregateLeaf(model: AnyModel, aggregate: Aggregate, field: string): Leaf {
    if (aggregate === "_count") return COUNT_LEAF;
    const leaf = this.#lf(model, field);
    return aggregate === "_avg" && leaf.type !== "decimal"
      ? { kind: "scalar", type: "number", nullable: true }
      : {
          ...leaf,
          nullable: true,
          widened: aggregate === "_sum" ? true : undefined,
        };
  }
  #projectVariants(
    model: AnyModel,
    name: string,
    resolved: ResolvedSlot,
    selection: unknown,
    fields: Record<string, Shape | Leaf>,
    prepared: PreparedProjectionField[],
    path: string
  ): void {
    const edge = resolved.edge as ResolvedVariantEdge;
    const many = edge.kind === "variantJunctionCarrier";
    const collections: Record<string, CollectionShape> = {};
    const documents: Record<string, Shape> = {};
    const preparedArms: ({
      readonly variant: string;
    } & PreparedRelationProjection)[] = [];
    const memberships = many
      ? edge.members.map(({ variant }) => ({
          variant,
          edge: this.#bm(model, name, variant) as Extract<
            Membership,
            { kind: "junction" }
          >,
        }))
      : [];
    for (const { variant } of edge.members) {
      const arm = selectedArm(selection, many, variant);
      if (arm === undefined) continue;
      const nested = this.#prepareRelationProjection(
        this.#bm(model, name, variant),
        arm,
        `${path}${many ? "variants." : ""}${variant}.`
      );
      if (many) collections[variant] = collectionShape(nested);
      else documents[variant] = this.#relationShape(nested);
      preparedArms.push({ variant, ...nested });
    }
    fields[name] = many
      ? { kind: "variants", relation: name, many, arms: collections }
      : { kind: "variants", relation: name, many, arms: documents };
    prepared.push({
      kind: "variants",
      name,
      many,
      arms: preparedArms,
      memberships,
    });
  }
  prepareProjection(
    model: AnyModel,
    args: Partial<Arguments>,
    internal = false,
    path = "",
    namedSelect: unknown = args.select
  ): PreparedProjection {
    const added = internal
      ? undefined
      : this.domain?.project?.preparing(model, namedSelect, path);
    const scalars =
      args.select === undefined ||
      (added === undefined && namesDefault(model, args.select));
    const shared =
      scalars && args.include === undefined && namedSelect === undefined;
    const defaults = added?.defaults ?? this.#views.defaultProjections;
    if (shared) {
      const resolved = defaults.get(model);
      if (resolved !== undefined) return resolved;
    }
    let selected: Input;
    let prepared: PreparedProjectionField[];
    let fields: Record<string, Shape | Leaf>;
    if (scalars && args.include !== undefined && added === undefined) {
      const base = this.prepareProjection(model, {}, true);
      prepared = base.fields[0]?.kind === "sentinel" ? [] : base.fields.slice();
      fields = { ...base.shape.fields };
      selected = args.include;
    } else {
      selected = args.select ?? defaultSelection(model);
      if (args.include !== undefined)
        selected = { ...selected, ...args.include, ...selected };
      prepared = [];
      fields = {};
    }
    let distanceSelected = false;
    const view = viewFacts(model);
    const rels = model["~"].state.relations;
    for (const name of objKeys(selected)) {
      const selection = selected[name];
      if (!selection) continue;
      if (view?.documents.includes(name)) {
        prepared.push({ kind: "document", name });
        fields[name] = this.#documentShape(model, view, name);
        continue;
      }
      if (name === "_count") {
        this.#projectCounts(model, name, selection, fields, prepared);
        continue;
      }
      if (name === "_aggregate") {
        this.#projectAggregates(
          model,
          name,
          selection as Input,
          fields,
          prepared
        );
        continue;
      }
      if (name === SCORE_FIELD) {
        if (selection === true) {
          const orderEntries = isArr(args.orderBy)
            ? args.orderBy
            : args.orderBy
              ? [args.orderBy]
              : [];
          const rankEntry = orderEntries.find(
            (entry) => isObj(entry) && entry._rank !== undefined
          );
          if (!(rankEntry && isObj(rankEntry._rank))) {
            engineFault("select._score requires orderBy._rank.");
          }
          prepared.push({
            kind: "score",
            name: SCORE_FIELD,
          });
          fields[SCORE_FIELD] = {
            kind: "scalar",
            type: "number",
            nullable: false,
          };
        }
        continue;
      }
      if (name === DISTANCE_FIELD) {
        if (selection === true) {
          if (distanceSelected) engineFault(DISTANCE_SELECTED_TWICE);
          const orderEntries = isArr(args.orderBy)
            ? args.orderBy
            : args.orderBy
              ? [args.orderBy]
              : [];
          const rankEntry = orderEntries.find(
            (entry) => isObj(entry) && entry._rank !== undefined
          );
          const vectorArms: [string, Input][] = [];
          const fromRank = rankEntry !== undefined;
          const sources: Input[] =
            rankEntry && isObj(rankEntry._rank) && isArr(rankEntry._rank.by)
              ? (rankEntry._rank.by as Input[])
              : (orderEntries.filter(isObj) as Input[]);
          for (const arm of sources) {
            if (!isObj(arm)) continue;
            for (const key of objKeys(arm)) {
              const val = arm[key];
              if (isObj(val) && isObj(val._distance)) {
                vectorArms.push([key, val._distance as Input]);
              }
            }
          }
          if (vectorArms.length !== 1) {
            engineFault(
              "select._distance shorthand requires a single '_distance' term in orderBy or orderBy._rank."
            );
          }
          const [vecField, vecSpec] = vectorArms[0]!;
          prepared.push({
            kind: "distance",
            name: DISTANCE_FIELD,
            field: vecField,
            specification: vecSpec,
            ...(fromRank ? { fromRank: true as const } : {}),
          });
          const physical = this.#ph(model, vecField);
          const gated = Boolean(
            this.domain?.project?.projected(model)?.gates.has(vecField)
          );
          fields[DISTANCE_FIELD] = {
            kind: "scalar",
            type: "number",
            nullable:
              physical.nullable ||
              gated ||
              (physical.state.type === "vector" && vecSpec.metric === "cosine"),
          };
          distanceSelected = true;
        }
        continue;
      }
      if (name === RELEVANCE_FIELD) {
        if (selection === true) {
          const orderEntries = isArr(args.orderBy)
            ? args.orderBy
            : args.orderBy
              ? [args.orderBy]
              : [];
          const relEntry = orderEntries.find(
            (entry) => isObj(entry) && entry._relevance !== undefined
          );
          if (relEntry && isObj(relEntry._relevance)) {
            prepared.push({
              kind: "relevance",
              name: RELEVANCE_FIELD,
              specification: relEntry._relevance as Input,
            });
          } else {
            const rankEntry = orderEntries.find(
              (entry) => isObj(entry) && entry._rank !== undefined
            );
            const rankBy =
              rankEntry && isObj(rankEntry._rank) && isArr(rankEntry._rank.by)
                ? (rankEntry._rank.by as Input[])
                : [];
            const relArms = rankBy
              .filter((arm) => isObj(arm) && isObj(arm._relevance))
              .map((arm) => arm._relevance as Input);
            if (relArms.length !== 1) {
              engineFault(
                "select._relevance requires orderBy._relevance or orderBy._rank with exactly one _relevance arm."
              );
            }
            prepared.push({
              kind: "relevance",
              name: RELEVANCE_FIELD,
              specification: relArms[0]!,
              fromRank: true,
            });
          }
          fields[RELEVANCE_FIELD] = {
            kind: "scalar",
            type: "number",
            nullable: false,
          };
        }
        continue;
      }
      const isRel = Boolean(rels[name]);
      if (!isRel) {
        const distance =
          selection === true ? undefined : (selection as Input)._distance;
        if (distance !== undefined) {
          if (distanceSelected) engineFault(DISTANCE_SELECTED_TWICE);
          const spec = distance as Input;
          prepared.push({
            kind: "distance",
            name: DISTANCE_FIELD,
            field: name,
            specification: spec,
          });
          const physical = this.#ph(model, name);
          const gated = Boolean(
            this.domain?.project?.projected(model)?.gates.has(name)
          );
          fields[DISTANCE_FIELD] = {
            kind: "scalar",
            type: "number",
            nullable:
              physical.nullable ||
              gated ||
              (physical.state.type === "vector" && spec.metric === "cosine"),
          };
          distanceSelected = true;
          continue;
        }
      }
      if (added?.key(name, selection, fields, prepared)) continue;
      if (!isRel) {
        prepared.push({ kind: "scalar", name });
        fields[name] = this.#lf(model, name);
        added?.field(name, prepared);
        continue;
      }
      const resolved = this.#slot(model, name);
      const childPath = `${path}${args.include?.[name] === undefined ? "select" : "include"}.${name}.`;
      if (variantCarrier(resolved)) {
        this.#projectVariants(
          model,
          name,
          resolved,
          selection,
          fields,
          prepared,
          childPath
        );
        continue;
      }
      const edge = this.#bm(model, name);
      if (this.domain === undefined && namesDefaultNode(edge, selection)) {
        const relation = this.#defaultRelation(edge);
        fields[name] = relation.shape;
        prepared.push(relation.field);
        continue;
      }
      const nested = this.#prepareRelationProjection(
        edge,
        selection,
        childPath
      );
      fields[name] = this.#relationShape(nested);
      prepared.push(relationField(name, nested));
    }
    if (prepared.length === 0)
      prepared.push({ kind: "sentinel", name: EMPTY_ROW_RESULT_KEY });
    const projection: PreparedProjection = {
      model,
      fields: prepared,
      shape: { kind: "object", fields, ...added?.shape() },
    };
    if (shared) defaults.set(model, projection);
    return projection;
  }
  #documentShape(view: AnyModel, facts: ViewFacts, name: string): Shape | Leaf {
    const shapes = memo(
      this.#views.documents,
      view,
      () =>
        (this.domain?.queries ?? this).prepareProjection(
          facts.source,
          this.#s.admit(facts.source, "findMany", facts.query)
        ).shape.fields
    );
    return shapes[name]!;
  }
  #defaultRelation(edge: Membership): DefaultRelation {
    const relations = memo(
      this.#views.defaultRelations,
      edge.source,
      () => new Map<string, DefaultRelation>()
    );
    return memo(relations, edge.name, () => {
      const nested = this.#prepareRelationProjection(edge, true);
      return {
        field: relationField(edge.name, nested),
        shape: this.#relationShape(nested),
      };
    });
  }
  #relationShape(nested: PreparedRelationProjection): Shape {
    const { edge, recurrence } = nested;
    if (recurrence)
      return {
        kind: "recursive",
        relation: edge.name,
        many: edge.many,
        optional: slotMayBeEmpty(this.#slot(edge.source, edge.name)),
        recurrence,
        row: nested.projection.shape,
        identity: this.#s
          .keys(edge.target)
          .map((field) => this.#lf(edge.target, field)),
      };
    return edge.many ? collectionShape(nested) : nested.projection.shape;
  }
  #prepareLinkRow(
    edge: Membership,
    nested: Partial<Arguments>
  ): [Partial<Arguments>, PreparedLinkRow?] {
    if (edge.kind !== "junction" || !edge.declared) return [nested];
    const { select, include } = nested as {
      select?: Record<string, unknown>;
      include?: Record<string, unknown>;
    };
    const asked = select?.$through ?? include?.$through;
    if (select?.$through === undefined && include?.$through === undefined)
      return [nested];
    const rest = {
      ...nested,
      ...(select && { select: withoutLinkKey(select as Input) }),
      ...(include && { include: withoutLinkKey(include as Input) }),
    };
    if (!asked) return [rest];
    const model = edge.declared.model;
    const named = objEntries((asked as Input).select as Input)
      .filter(([, wanted]) => wanted === true)
      .map(([field]) => field);
    this.domain?.refuseHiddenLinkRow(this, edge, named, "read");
    return [
      rest,
      {
        model,
        fields: named,
        shape: {
          kind: "object",
          fields: fromEntries(
            named.map((field) => [field, this.#lf(model, field)])
          ),
        },
      },
    ];
  }
  #prepareRelationProjection(
    edge: Membership,
    selection: unknown,
    path = ""
  ): PreparedRelationProjection {
    const [taken, linkRow] = this.#prepareLinkRow(
      edge,
      selection === true ? {} : (selection as Input as Partial<Arguments>)
    );
    const linkWhere =
      edge.kind === "junction" && edge.declared
        ? (taken.where?.$through as Input | undefined)
        : undefined;
    if (linkWhere)
      this.domain?.refuseHiddenLinkRow(
        this,
        edge,
        objKeys(linkWhere),
        "filter"
      );
    const nested = linkWhere
      ? { ...taken, where: withoutLinkKey(taken.where as Input) }
      : taken;
    return {
      edge,
      linkRow,
      linkWhere:
        linkWhere &&
        this.#ps(
          (edge as Extract<Membership, { kind: "junction" }>).declared!.model,
          linkWhere
        ),
      arguments: {
        selector: nested.where
          ? this.#ps(edge.target, nested.where)
          : undefined,
        orderBy:
          nested.orderBy ??
          (edge.many ? this.defaultOrder(edge.target) : undefined),
        take: nested.take,
        skip: nested.skip,
        cursor: nested.cursor,
        distinct: nested.distinct,
      },
      projection: this.prepareProjection(edge.target, nested, false, path),
      recurrence: nested.recurse,
    };
  }
  #prepareCounts(
    model: AnyModel,
    selection: unknown
  ): readonly PreparedCount[] {
    const counts: PreparedCount[] = [];
    for (const [relation, configuration] of objEntries(
      (selection as Input).select as Input
    )) {
      if (!configuration) continue;
      const { edges, variants } = this.countedMemberships(model, relation);
      const where =
        configuration === true
          ? undefined
          : ((configuration as Input).where as Input | undefined);
      if (where === undefined) {
        counts.push({ relation, edges });
        continue;
      }
      if (!variants) {
        counts.push({
          relation,
          edges,
          selector: this.#ps(edges[0]!.target, where),
        });
        continue;
      }
      const arm = edges.find(
        (edge) => edge.scope.member?.variant === where.type
      );
      if (!arm)
        engineFault(
          `Unknown polymorphic target '${String(where.type)}' on '${relation}'.`
        );
      const negated = where.isNot !== undefined;
      const inner = negated ? where.isNot : where.is;
      counts.push({
        relation,
        edges: [arm],
        selector:
          inner === undefined
            ? undefined
            : this.#ps(arm.target, inner as Input),
        ...(negated && { negated: true }),
      });
    }
    return counts;
  }
  countedMemberships(
    model: AnyModel,
    relation: string
  ): {
    readonly edges: readonly Membership[];
    readonly variants: boolean;
  } {
    const carrier = variantCarrier(this.#slot(model, relation));
    return {
      edges: carrier
        ? carrier.members.map(({ variant }) =>
            this.#bm(model, relation, variant)
          )
        : [this.#bm(model, relation)],
      variants: carrier !== undefined,
    };
  }
  chkRows(query: Query, rows: number): void {
    if (query.expectedRows && rows < query.expectedRows.count)
      throw query.expectedRows.missing;
    if (query.expectedRows && rows > query.expectedRows.count)
      engineFault("createMany row count mismatch.");
  }
  decodeQuery(query: Query, rows: Input[]): Input[] {
    this.chkRows(query, rows.length);
    return this.decodeProjection(query.shape, rows, true);
  }
  decodeProjection(
    shape: ProjectionShape,
    rows: Input[] | unknown[][],
    internal = false,
    columns?: readonly string[]
  ): Input[] {
    const len = rows.length;
    if (len === 0) return [];
    const read = this.compileReader(shape, internal, false, columns);
    const out = new Array<Input>(len);
    for (let i = 0; i < len; i++) out[i] = read(rows[i]) as Input;
    return out;
  }
  compileReader(
    shape: Shape | Leaf,
    internal: boolean,
    carried: boolean,
    columns?: readonly string[]
  ): Reader {
    return this.#cr(shape, internal, carried, columns);
  }
  #cr(
    shape: Shape | Leaf,
    internal: boolean,
    carried: boolean,
    columns?: readonly string[]
  ): Reader {
    if (shape.kind === "scalar")
      return this.#compileLeaf(shape, internal, carried);
    if (shape.kind === "recursive") {
      const readRow = this.#cr(shape.row, internal, true);
      const readIdentity = shape.identity.map((leaf) =>
        this.#cr(leaf, true, true)
      );
      return (value) =>
        decodeRecursiveCarrier(shape, value, readRow, readIdentity);
    }
    if (shape.kind === "variants") {
      const missingRecord = (type: string): never =>
        engineFault(
          `Polymorphic '${shape.relation}' missing '${type}' record.`
        );
      const slot = (value: unknown): Input => {
        const variants = providerDocument(providerJson(value));
        if (!variants) refuseResult("polymorphic slot", "not an object");
        const evidence = own(variants, POLYMORPHIC_COLLECTION_ORPHANS_KEY);
        if (evidence !== undefined) {
          const orphans = providerDocument(evidence);
          if (!orphans) refuseResult("polymorphic slot");
          for (const [type, count] of objEntries(orphans))
            if (Number(count) > 0)
              if (type === "$storage")
                engineFault(`Polymorphic '${shape.relation}' invalid row.`);
              else missingRecord(type);
        }
        return variants;
      };
      if (shape.many) {
        const arms = objKeys(shape.arms).map(
          (type) =>
            [
              type,
              this.#compileCollection(shape.arms[type]!, internal),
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
      const arms = objKeys(shape.arms).map((type) => {
        const arm = shape.arms[type]!;
        return [type, arm, this.#cr(arm, internal, true)] as const;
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
      return this.#compileCollection(shape, internal);
    const fields = objKeys(shape.fields);
    const readers: Reader[] = [];
    for (const field of fields) {
      const nested = shape.fields[field]!;
      readers.push(
        nested.kind === "scalar"
          ? this.#compileLeaf(nested, internal, carried)
          : this.#cr(nested, internal, true)
      );
    }
    const members =
      carried && this.#a.capabilities.carriesDocumentsAsArrays === true;
    if (shape.gates && !internal)
      return this.domain!.project!.gatedDocument(
        this,
        carried,
        shape,
        fields,
        readers,
        columns,
        members
      );
    const inherited = fields.map((field) => field in Object.prototype);
    const hasInherited = inherited.some(Boolean);
    if (members) {
      const size = fields.length + (shape.gates?.length ?? 0);
      const fastTuple =
        !hasInherited && allIdentityIndicesSafe(fields.length)
          ? compileTupleBuilder(fields, readers)
          : undefined;
      return (value) => {
        const source = providerMembers(value, size);
        if (!source) return refuseInvalidDocument(source, shape.nullable);
        const plain = Object.getPrototypeOf(source) === Array.prototype;
        if (plain && fastTuple !== undefined) return fastTuple(source);
        const document: Input = {};
        for (let index = 0; index < fields.length; index++) {
          const field = fields[index]!;
          const raw =
            plain || hasOwn(source, index) ? source[index] : undefined;
          const decoded = readers[index]!(raw);
          if (inherited[index]) defineOwn(document, field, decoded);
          else document[field] = decoded;
        }
        return document;
      };
    }
    if (columns) {
      const positions = fields.map((field) => columns.lastIndexOf(field));
      const fastTuple =
        !hasInherited && allOwnIndicesSafe(positions)
          ? compileTupleBuilder(
              fields,
              readers,
              isIdentityPositions(positions) ? undefined : positions
            )
          : undefined;
      return (value) => {
        if (!isArr(value)) refuseResult("row");
        if (
          fastTuple !== undefined &&
          Object.getPrototypeOf(value) === Array.prototype
        )
          return fastTuple(value);
        const document: Input = {};
        for (let index = 0; index < fields.length; index++) {
          const position = positions[index]!;
          const raw =
            position >= 0 && hasOwn(value, position)
              ? value[position]
              : undefined;
          const field = fields[index]!;
          const decoded = readers[index]!(raw);
          if (inherited[index]) defineOwn(document, field, decoded);
          else document[field] = decoded;
        }
        return document;
      };
    }
    return (value) => {
      const source = providerDocument(providerJson(value));
      if (!source) return refuseInvalidDocument(source, shape.nullable);
      const plain = isPlain(source);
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
        if (inherited[index]) defineOwn(document, field, decoded);
        else document[field] = decoded;
      }
      return document;
    };
  }
  #compileCollection(
    shape: CollectionShape,
    internal: boolean
  ): (value: unknown) => unknown[] {
    const readRow = this.#cr(shape.row, internal, true);
    return (value) => {
      const decoded = providerJson(value);
      if (!isArr(decoded)) refuseResult("collection", "not an array");
      const len = decoded.length;
      const rows = new Array<unknown>(len);
      for (let i = 0; i < len; i++) rows[i] = readRow(decoded[i]);
      return shape.reversed ? rows.reverse() : rows;
    };
  }
  #compileScalar(
    leaf: Leaf,
    internal: boolean,
    provider?: FieldReader,
    list?: Reader
  ): Reader {
    const readValue = list ?? this.#compileScalarValue(leaf, internal);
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
    const unchanged = provider ? undefined : UNCHANGED_BY.get(readValue);
    const read: Reader =
      unchanged === "string"
        ? (raw) => (typeof raw === "string" ? raw : slow(raw))
        : unchanged === "boolean"
          ? (raw) => (typeof raw === "boolean" ? raw : slow(raw))
          : unchanged === "int"
            ? (raw) =>
                typeof raw === "number" && Number.isSafeInteger(raw)
                  ? raw
                  : slow(raw)
            : unchanged === "num"
              ? (raw) =>
                  typeof raw === "number" && Number.isFinite(raw)
                    ? raw
                    : slow(raw)
              : slow;
    const join = this.spSum(leaf)?.join;
    return join ? (parts) => read(join(parts)) : read;
  }
  #compileLeaf(leaf: Leaf, internal: boolean, carried: boolean): Reader {
    const provider = carried ? undefined : this.#fieldReader(leaf.type);
    const list = leaf.list ? this.#compileList(leaf, internal) : undefined;
    return this.#compileScalar(leaf, internal, provider, list);
  }
  #compileScalarValue(leaf: Leaf, internal: boolean): Reader {
    const type = leaf.type;
    function bad(detail?: string): never {
      refuseResult(type, detail);
    }
    const identifier = leaf.id;
    if (identifier)
      return (value) => {
        const decoded =
          decodeIdentifier(identifier, value) ?? bad("invalid identifier");
        return internal && identifier.representation === "text"
          ? value
          : decoded;
      };
    const direct = SCALAR_DECODERS[type];
    if (direct) return direct;
    switch (type) {
      case "int":
        return leaf.widened ? (sum) => decodeInt(sum, true) : decodeInt;
      case "number":
        return leaf.widened ? (sum) => sum : decodeNumber;
      case "decimal":
        return (value) =>
          decodeDecimalScalar(
            value,
            leaf.decimal!,
            leaf.widened === true,
            internal,
            this.#a.result
          ) ?? bad("invalid decimal");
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
          const match =
            typeof value === "string" ? DATE_TEXT.exec(value) : null;
          return (
            (match &&
              decodeProviderTimestamp(
                `${match[1]}-${match[2]}-${match[3]}T00:00:00.000Z${match[4] ? " BC" : ""}`
              )) ||
            bad()
          );
        };
      case "enum":
        return (value) =>
          typeof value === "string" && leaf.enumValues?.has(value)
            ? value
            : bad();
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
        return (value) => {
          const point = validateGeoPoint(providerJson(value));
          if (point.issues) bad(point.issues[0]?.message);
          return point.value;
        };
      default:
        return () => bad();
    }
  }
  #compileList(leaf: Leaf, internal: boolean): Reader {
    if (leaf.type === "decimal")
      return (value) =>
        decodeDecimalList(value, leaf.decimal!, internal, this.#a.result) ??
        refuseResult(leaf.type);
    const readMember = this.#compileScalar(
      { ...leaf, list: undefined, nullable: false },
      internal
    );
    const arrayText = this.#a.result.enumListRepresentation === "arrayText";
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
}

function decodeJson(value: unknown): unknown {
  if (value === null || typeof value === "string" || typeof value === "boolean")
    return value;
  if (typeof value === "number")
    return Number.isFinite(value)
      ? value
      : refuseResult("json", "non-finite number");
  return jsonValue(value, []);
}

function jsonValue(value: unknown, seen: object[]): unknown {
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
  if (isArr(value)) {
    if (seen.includes(value)) refuseResult("json", "cyclic JSON");
    seen.push(value);
    const members = new Array<unknown>(value.length);
    for (let index = 0; index < value.length; index += 1) {
      if (!hasOwn(value, index)) refuseResult("json", "sparse array");
      members[index] = jsonValue(value[index], seen);
    }
    seen.pop();
    return members;
  }
  if (isPlain(value)) {
    if (seen.includes(value)) refuseResult("json", "cyclic JSON");
    seen.push(value);
    const members: Record<string, unknown> = {};
    for (const key in value) {
      if (!hasOwn(value, key)) continue;
      const member = jsonValue(value[key], seen);
      if (key in Object.prototype) defineOwn(members, key, member);
      else members[key] = member;
    }
    seen.pop();
    return members;
  }
  refuseResult("json");
}

function collectionShape(nested: PreparedRelationProjection): CollectionShape {
  const take = nested.arguments.take;
  return {
    kind: "collection",
    reversed: take !== undefined && take < 0 ? true : undefined,
    row: nested.linkRow
      ? {
          ...nested.projection.shape,
          fields: {
            ...nested.projection.shape.fields,
            $through: nested.linkRow.shape,
          },
        }
      : nested.projection.shape,
  };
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
    pushTo(edges, parent, depth === undefined ? [child] : [child, depth]);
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
        throw new UnsupportedOperationError(
          `Recursive '${shape.relation}' has a cycle.`,
          {
            meta: {
              relation: shape.relation,
              feature: "cyclic recursive traversal",
            },
          }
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

function defineOwn(
  target: Record<string, unknown>,
  key: string,
  value: unknown
): void {
  Object.defineProperty(target, key, {
    configurable: true,
    enumerable: true,
    value,
    writable: true,
  });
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

const UNCHANGED_BY = new Map<Reader, string>([
  [decodeString, "string"],
  [decodeBoolean, "boolean"],
  [decodeInt, "int"],
  [decodeNumber, "num"],
]);

function decodeInt(value: unknown, sum = false): unknown {
  if (typeof value === "number") {
    if (sum ? Number.isInteger(value) : Number.isSafeInteger(value))
      return value;
    refuseResult("int", "outside safe integer range");
  }
  const parsed =
    typeof value === "bigint"
      ? Number(value)
      : typeof value === "string" && INTEGER_TEXT.test(value)
        ? Number(value)
        : undefined;
  if (parsed === undefined) refuseResult("int", "not an integer");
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
  if (typeof value === "number") {
    if (Number.isFinite(value)) return value;
    refuseResult("number", "not a finite number");
  }
  const parsed =
    typeof value === "string" && value.trim() !== ""
      ? Number(value)
      : Number.NaN;
  if (!Number.isFinite(parsed)) refuseResult("number", "not a finite number");
  return parsed;
}

export type SplitSumSql = ReturnType<
  DatabaseAdapter["aggregates"]["numberSum"]
>;
interface SplitSum {
  readonly sql: (expr: Sql) => SplitSumSql;
  readonly join: (parts: unknown) => unknown;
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
  if (typeof value !== "string") refuseResult("time", "invalid time");
  const match = TIME_TEXT.exec(value);
  if (!match) refuseResult("time", "invalid time");
  let hour = Number(match[1]);
  let minute = Number(match[2]);
  let second = Number(match[3]);
  if (!isDateTimeClock(hour, minute, second))
    refuseResult("time", "invalid time");
  const fraction = match[4]
    ? match[4].replace(TRAILING_FRACTION_ZEROS, "")
    : "";
  if (fraction.length > 3) refuseResult("time", "precision exceeds ms");
  if (match[6]) {
    const offsetHour = Number(match[7]);
    const offsetMinute = Number(match[8] ?? 0);
    const offsetSecond = Number(match[9] ?? 0);
    if (offsetHour > 23 || offsetMinute > 59 || offsetSecond > 59)
      refuseResult("time", "invalid timezone");
    const offsetSeconds = offsetHour * 3600 + offsetMinute * 60 + offsetSecond;
    if (offsetSeconds !== 0) {
      const signed = match[6] === "-" ? -offsetSeconds : offsetSeconds;
      const utc =
        (((hour * 3600 + minute * 60 + second - signed) % SECONDS_PER_DAY) +
          SECONDS_PER_DAY) %
        SECONDS_PER_DAY;
      hour = Math.floor(utc / 3600);
      minute = Math.floor((utc % 3600) / 60);
      second = utc % 60;
      const clock = `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}:${String(second).padStart(2, "0")}`;
      return fraction ? `${clock}.${fraction}` : clock;
    }
  }
  const clock = `${match[1]}:${match[2]}:${match[3]}`;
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

function allIdentityIndicesSafe(len: number): boolean {
  for (let i = 0; i < len; i++) if (i in Array.prototype) return false;
  return true;
}

function allOwnIndicesSafe(positions: readonly number[]): boolean {
  for (const position of positions) {
    if (position < 0 || position in Array.prototype) return false;
  }
  return true;
}

function isIdentityPositions(positions: readonly number[]): boolean {
  for (let i = 0; i < positions.length; i++)
    if (positions[i] !== i) return false;
  return true;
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

export type { PreparedDomain } from "@extensions/row-domain";
