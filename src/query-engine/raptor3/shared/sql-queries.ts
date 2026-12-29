/**
 * What reads and writes a statement in SQL. {@link Queries} owns the descriptions,
 * which no language appears in, and how rows are decoded; aliases, joins, CTEs and
 * flags belong to this language and live here. Another language answers the same
 * abstract members. See `docs/architecture/query-backend-frontier.md`.
 */

import type { ArithmeticTarget } from "@adapters/adapter-core-types";
import {
  adapterPinnedTable,
  assembleAdapterSelect,
} from "@adapters/adapter-internals";
import type { QueryParts } from "@adapters/adapter-query-parts";
import type {
  DatabaseAdapter,
  FulltextColumnRef,
  FulltextMatchContext,
  FulltextSearchMode,
  FulltextSql,
  GeoPointSql,
  TextMatch,
  VectorSearchPlan,
} from "@adapters/database-adapter";
import type { Dialect } from "@drivers/types";
import { FeatureNotSupportedError, QueryEngineError } from "@errors";
import {
  CURSOR_CARRIER_PREFIX,
  POLYMORPHIC_COLLECTION_ORPHANS_KEY,
  periodColumnKey,
} from "@query-engine/result-aliases";
import { jsonNullKindOf } from "@schema/json-null";
import { type AnyModel, findAddressableKey } from "@schema/model";
import { slotMayBeEmpty } from "@schema/relation/clearability";
import type { ResolvedJunctionSide } from "@schema/relation/junction-topology";
import type { Scalar } from "@schema/scalars/base";
import type { ScalarState } from "@schema/scalars/common";
import {
  type NativeTypeDeclaration,
  nativeTypeFor,
} from "@schema/scalars/native-types-core";
import { viewFacts } from "@schema/view/facts";
import { Sql, sql } from "@sql";
import {
  type GroupedColumn,
  groupedColumn,
  timeStepUnsupported,
} from "@validation/model/args/time-step";
import { geoBoundsForDistance } from "@validation/primitives/geo-area-codec";
import type { GeoArea, GeoPoint } from "@validation/primitives/geo-values";
import {
  validateIsoDate,
  validateIsoTime,
  validateIsoTimestamp,
} from "@validation/primitives/iso-core";
import type { NormalizedRecurrence } from "@validation/relations/recurrence";
import { SqlSlot } from "../../../sql/slot";
import {
  canonicalDecimal,
  decimalMembers,
  decimalSumOperand,
  dividesByZero,
  exactDecimalDomain,
  requireDecimal,
} from "./decimal";
import {
  aggregatedIdentifier,
  encodeIdentifier,
  type IdentifierColumn,
  isCompact,
  transportedIdentifier,
} from "./identifier";
import type { ModelSql } from "./insert-value";
import { unreachable } from "./invariant";
import {
  AGGREGATES,
  type Aggregate,
  admittedTemporal,
  aggregateRow,
  approximateOrder,
  BOOLEAN_LEAF,
  type BoundOperand,
  type BoundOperation,
  balancedOr,
  type CarriedRow,
  type Closure,
  COUNT_LEAF,
  CURSOR_ORDER_REFUSAL,
  callerText,
  conjunction,
  distanceUpperBound,
  firstRow,
  isAggregate,
  isParameterOperand,
  type KnownRow,
  type Leaf,
  memberRead,
  NO_GATES,
  type OperationPredicate,
  type OrderTerm,
  type PreparedAggregates,
  type PreparedDomain,
  type PreparedOperand,
  type PreparedPredicate,
  type PreparedProjection,
  type PreparedProjectionField,
  type PreparedRelationAggregate,
  type PreparedRelationProjection,
  type PreparedScalar,
  type PreparedSelector,
  type PreparedTarget,
  type PreparedUpdate,
  Queries,
  type Query,
  RECURSIVE_CARRIER,
  type Read,
  ROOT_CANDIDATES,
  readsRelation,
  readUpdate,
  relations,
  reversedRows,
  rowIdentity,
  rowSet,
  rowValue,
  type ScalarStateOf,
  type SelectControls,
  type Shape,
  type SplitSumSql,
  sharedKey,
  states,
  throughDerived,
} from "./query";
import { type CallScope, Parameter, type RowPurpose } from "./row-scope";
import { RawRows, RowsOf } from "./rows-of";
import {
  type Arguments,
  entries,
  type Input,
  type ReadOperation,
} from "./schema";
import {
  bindMembership,
  hopFieldsOf,
  linkMembers,
  type Membership,
} from "./storage";
import {
  engineFault,
  fromEntries,
  hasOwn,
  isArr,
  listed,
  nameOf,
  objEntries,
  objKeys,
  pushTo,
  tableOf,
  unsupported,
} from "./terms";

/** A select's controls, and a condition spelled for the alias this language gives it. */
export interface SqlSelectControls extends SelectControls {
  condition?: Sql | ((alias: string) => Sql);
  approximate?: boolean;
  unique?: boolean;
}

const PLAIN_INSERT_SCALARS = new Set(
  "string int number boolean bigint blob enum".split(" ")
);

export interface Page {
  readonly o?: Sql;
  readonly j?: Sql[];
  readonly l?: Sql;
  readonly f?: Sql;
  readonly c?: Sql;
  readonly d?: Sql;
  readonly do?: Sql;
  readonly dr?: QueryParts["distinctOrder"];
  /** Every ORDER BY term reads a plain column of the base row (no subquery/aggregate). */
  readonly s?: boolean;
}
type OrderJoins = [aliases: Map<string, string>, joins: Sql[]];
interface LoweringFrame {
  readonly a: string | undefined;
  e: boolean;
  j?: Sql[] | undefined;
}
interface SetTest {
  readonly a: string;
  readonly c: readonly string[];
  readonly h: boolean;
}
interface Enclosing {
  b?: SharedBody;
}
interface PlacedBody {
  readonly s: SqlSlot;
  readonly i: Sql;
  readonly u: Sql;
  readonly t: SetTest;
  readonly w?: Enclosing;
}
interface SharedBody {
  readonly n: string;
  readonly q: Sql;
  readonly c: boolean;
  readonly r?: true;
  sv?: true;
  readonly sl: PlacedBody[];
}
interface UnstatedBody {
  readonly n: string;
  readonly sl: readonly [Pick<PlacedBody, "s" | "i">];
  readonly st: () => void;
}
interface WrappedPage {
  readonly s: SqlSlot;
  readonly o: Sql;
  readonly i: Sql;
  readonly c: ReadonlySet<string>;
}
interface CteEntry {
  readonly name: string;
  readonly query: Sql;
  readonly inlined?: boolean;
  readonly materialized?: boolean;
  readonly recursive?: boolean;
}
interface RankContext {
  readonly winAlias: string;
  readonly vectorArmAlias?: string;
  readonly relevanceArmAlias?: string;
}
interface SharedBodies {
  k?: Map<string, SharedBody>;
  readonly o: (SharedBody | UnstatedBody)[];
  l?: Map<string, UnstatedBody>;
  readonly a?: Map<string, SqlSlot[]>;
  w?: Map<string, WrappedPage>;
  r?: readonly [string, Sql];
  t?: CteEntry[];
}
interface TestedColumns {
  readonly t: SetTest;
  readonly b: SharedBody[];
  readonly p: [SharedBody, PlacedBody][];
}
interface FlagPlan {
  readonly s: readonly SharedBody[];
  readonly g: readonly TestedColumns[];
  readonly v: number;
}
type FlagChoice = (plans: readonly FlagPlan[]) => readonly FlagPlan[];
interface FlagMember {
  readonly name: string;
  readonly query: Sql;
  readonly inlined: boolean;
}
type Quantified = readonly [of: (query: Sql) => Sql, holds: boolean];

const UNIQUE_PAGE: Page = { s: true };

const isSubqueryProjectionField = (field: PreparedProjectionField): boolean =>
  field.kind !== "scalar" &&
  field.kind !== "document" &&
  field.kind !== "sentinel";

const ARITHMETIC: Partial<Record<string, "add" | "subtract" | "multiply">> = {
  increment: "add",
  decrement: "subtract",
  multiply: "multiply",
};

const LATERAL_VALUE = "r";

const joined = (a?: Sql[], b?: Sql[], c?: Sql[]): Sql[] | undefined =>
  a?.length || b?.length || c?.length
    ? [...(a ?? []), ...(b ?? []), ...(c ?? [])]
    : undefined;

const bySlot = (bodies: readonly SharedBody[]): Map<Sql, SharedBody> => {
  const of = new Map<Sql, SharedBody>();
  for (const body of bodies)
    for (const placed of body.sl) of.set(placed.s, body);
  return of;
};

const rankedWalks = (
  query: Sql,
  walks: readonly SharedBody[]
): [SharedBody, number][] => {
  const of = bySlot(walks);
  const read = new Map<SharedBody, Sql[]>();
  relations(query, (fragment) => {
    const body = of.get(fragment);
    if (body !== undefined) pushTo(read, body, fragment);
  });
  return [...read]
    .map(([body, places]): [SharedBody, number] => [
      body,
      places.reduce((sum, place) => sum + relations(place), 0) -
        relations(body.q) -
        places.length,
    ])
    .sort((left, right) => right[1] - left[1]);
};

const covers = (fields: readonly string[], keys: readonly string[]): boolean =>
  fields.length === keys.length &&
  keys.every((field) => fields.includes(field));

const joinsOnce = (edge: Membership): boolean => {
  const resolved = edge.scope.edge;
  return (
    edge.kind === "reference" &&
    resolved.kind === "foreignKey" &&
    (edge.owner === "source" || resolved.unique)
  );
};

const sortKey = (
  e: Sql,
  d: boolean,
  n: "first" | "last" | undefined,
  b: boolean,
  f?: string,
  x?: true
): OrderTerm => ({ e, d, n: n ?? (d ? "first" : "last"), x, b, f });

const reverseOrder = (terms: readonly OrderTerm[]): OrderTerm[] =>
  terms.map((term) => ({
    ...term,
    d: !term.d,
    n: term.x ? term.n : term.n === "first" ? "last" : "first",
  }));

const identityEntries = (model: AnyModel, input: Input): Input => {
  const identity: Input = {};
  for (const [name, value] of objEntries(input)) {
    const key = findAddressableKey(model, name);
    if (key?.name)
      for (const field of key.fields) identity[field] = (value as Input)[field];
    else identity[name] = value;
  }
  return identity;
};

const candidatesFor = (
  operation: ReadOperation,
  args: Arguments
): SqlSelectControls =>
  approximateOrder(operation, args)
    ? { ...ROOT_CANDIDATES, approximate: true }
    : ROOT_CANDIDATES;

const isExactNum = (t: string) =>
  t === "bigint" || t === "number" || t === "decimal";
const isWideText = (t: string) => t === "bigint" || t === "decimal";
const oneRow = (): Query["expectedRows"] => ({
  count: 1,
  missing: new QueryEngineError("Missing row."),
});

const distinctParts = (
  page: Page,
  distinctColumnAliases: string[]
): Partial<QueryParts> =>
  page.d
    ? {
        distinct: page.d,
        distinctOrderBy: page.do,
        distinctOrder: page.dr,
        distinctColumnAliases,
      }
    : {};

export class SqlQueries extends Queries {
  declare readonly adapter: DatabaseAdapter;
  get #a(): DatabaseAdapter {
    return this.adapter;
  }
  get #cap() {
    return this.#a.capabilities;
  }
  get #op() {
    return this.#a.operators;
  }
  get #ex() {
    return this.#a.expressions;
  }
  get #js() {
    return this.#a.json;
  }
  get #sq() {
    return this.#a.subqueries;
  }
  get #ag() {
    return this.#a.aggregates;
  }
  get #ob() {
    return this.#a.orderBy;
  }
  get #fl() {
    return this.#a.filters;
  }
  get #ar() {
    return this.#a.arrays;
  }
  get #jn() {
    return this.#a.joins;
  }
  get #and() {
    return this.#op.and;
  }
  get #eq() {
    return this.#op.eq;
  }
  #at(alias: string, field: string): Sql {
    if (alias === this.#readAlias) this.#readColumns?.add(field);
    return this.#a.identifiers.column(alias, field);
  }
  #qcol(alias: string, col: string): Sql {
    return this.#a.identifiers.column(alias, col);
  }
  #readAlias: string | undefined;
  #readColumns: Set<string> | undefined;
  get #named() {
    return this.#a.identifiers.aliased;
  }
  get #escaped() {
    return this.#a.identifiers.escape;
  }
  get #cast() {
    return this.#ex.cast;
  }
  get #inner() {
    return this.#jn.inner;
  }
  get #lit() {
    return this.#a.literals;
  }
  get #true() {
    return this.#lit.true();
  }
  get #false() {
    return this.#lit.false();
  }
  get #null() {
    return this.#lit.null();
  }
  get #literal() {
    return this.#lit.value;
  }
  get #document() {
    return this.#js.document;
  }
  get #object() {
    return this.#js.object;
  }
  get #arrDocs(): boolean {
    return this.#cap.carriesDocumentsAsArrays === true;
  }
  #cd(members: [string, Sql][]): Sql {
    return this.#arrDocs
      ? this.#jArr(members.map(([, value]) => value))
      : this.#object(members);
  }
  carriedDocument(members: [string, Sql][]): Sql {
    return this.#cd(members);
  }
  get #noDocument(): Sql {
    return this.#arrDocs ? this.#object([]) : this.#js.emptyArray();
  }
  get #aside() {
    return this.#sq.correlate;
  }
  get #or() {
    return this.#op.or;
  }
  get #isNull() {
    return this.#op.isNull;
  }
  get #isNotNull() {
    return this.#op.isNotNull;
  }
  #not(x: Sql): Sql {
    return this.#op.not(x);
  }
  #existsCheck(from: Sql, where: Sql): Sql {
    return this.#sq.existsCheck(from, where);
  }
  #aggCount(x?: Sql): Sql {
    return this.#ag.count(x);
  }
  #selClause(x: Sql): Sql {
    return this.#a.clauses.select(x);
  }
  #jArr(x: Sql[]): Sql {
    return this.#js.array(x);
  }
  #colRef(name: string, alias?: string): Sql {
    return alias ? this.#at(alias, name) : this.#escaped(name);
  }
  #al(): string {
    return `q${this.#nextAlias++}`;
  }
  #val(value: unknown): Sql {
    return value instanceof Sql
      ? callerText(this.settle(value))
      : this.#literal(value);
  }
  value(value: unknown): Sql {
    return this.#val(value);
  }
  #ks(model: AnyModel): readonly string[] {
    return this.schema.keys(model);
  }
  #cn(model: AnyModel, field: string): string {
    return this.columnName(model, field);
  }
  #ph(model: AnyModel, field: string) {
    return this.physical(model, field);
  }
  #lf(model: AnyModel, field: string): Leaf {
    return this.leaf(model, field);
  }
  #dm(model: AnyModel, purpose: RowPurpose) {
    return this.domainOf(model, purpose);
  }
  #sv(scalar: PreparedScalar, value: unknown, id?: IdentifierColumn): Sql {
    return this.scalarValue(scalar.physical.scalar, value, scalar.field, id);
  }
  #sc(model: AnyModel, field: string): PreparedScalar {
    return this.scalar(model, field);
  }
  #ps(model: AnyModel, where: Input, unique = false) {
    return this.prepareSelector(model, where, unique, false);
  }
  #noFeat(feature: string, usage: string, message: string): never {
    throw new FeatureNotSupportedError(feature, usage, message);
  }
  #co(alias: string, cols: readonly string[]): Sql[] {
    return cols.map((c) => this.#at(alias, c));
  }
  #baseColumns(alias: string, cols: readonly string[]): Sql {
    return listed(
      this.#cap.namesQualifiedColumns
        ? this.#co(alias, cols)
        : cols.map((c) => this.#named(this.#at(alias, c), c))
    );
  }
  #both(a: Sql, b?: Sql): Sql {
    return b ? this.#and(a, b) : a;
  }

  #nextAlias = 0;
  /**
   * The statement's aliases that read a stored row of a model's table as it
   * stands ({@link table}), by model: a derived row (a produced row, a masked
   * or paged window, a locked source) is never one.
   */
  readonly #rows = new Map<string, AnyModel>();
  /**
   * The produced row a judgement is lowering over ({@link holds}): the alias
   * it is read under, per field whether the value the write sets is null,
   * where the write states it, and what folds that into a predicate over it.
   */
  declare known: KnownRow | undefined;
  /**
   * The statement part lowering here reads a masked window (K5): its read-
   * gated columns are already NULL where their rows do not carry them.
   */
  #masked = false;
  /**
   * The relation filter bodies of the statement lowering here, where the
   * adapter shares them ({@link sharingBodies}).
   */
  #shared: SharedBodies | undefined;
  /**
   * The read lowering here is bounded: a unique, first or existence read, or
   * a `take` (`capabilities.joinsJunctionFilters`). Each read sets it; a
   * write's owner never reads, so its statements are never bounded.
   */
  #bounded = false;
  /**
   * The joins of the statement part lowering here that a to-one relation it
   * projects is read through ({@link lateralScope}); `undefined`, a scalar
   * subquery reads it.
   */
  #laterals: Sql[] | undefined;
  #rankCtx: RankContext | undefined;
  /**
   * `build`'s statement, where the adapter shares relation bodies
   * (`capabilities.sharesRelationBodies`): each body the statement lowers
   * more than once is stated once, in a `WITH` before it, as the key set
   * every arm repeating it tests ({@link relationExists}); a body lowered once
   * keeps its place, so a statement that repeats none is unchanged. One scope
   * per statement: a statement lowered inside another's joins it.
   *
   * A recursive filter's walk stays in place, and each key set is tested
   * where it is read, until the statement references more relations than
   * the adapter's `relationsPerStatement` ({@link relations}): then walks it
   * repeats become reaching sets ({@link sharedWalk}), those saving the most
   * relations first, until it fits, and if still over, rows join the key
   * sets they test ({@link flagging}), the largest saving first. Each costs
   * plans: a reaching set is computed for every row of its table (a check of
   * one row reads them all), and a joined flag member is read again per row
   * of a correlated subquery, where the test it replaces was hashed once
   * (PostgreSQL holds a one-column set as an array instead, computed once).
   * The bound is the driver's to state (Neki: 256); absent, nothing changes.
   */
  /**
   * `lower`'s value and the lateral joins of the to-one relations it projects
   * (`capabilities.joinsToOneLaterally`), where `open` and no relation budget
   * holds; none otherwise. Every projection lowered inside reads its own.
   */
  #hasCtidRelevanceOrder(orderBy: unknown): boolean {
    if (this.#a.fulltext?.requiresBaseTableCtid !== true || !orderBy)
      return false;
    const entries = isArr(orderBy) ? orderBy : [orderBy];
    return entries.some(
      (entry) =>
        typeof entry === "object" &&
        entry !== null &&
        (entry as Input)._relevance !== undefined
    );
  }
  protected readonly usesProjectionJoins: boolean = false;
  protected projectAlias(name: string): string {
    return name;
  }
  protected addProjectionJoin(join: Sql): void {
    this.#laterals!.push(join);
  }
  protected collectProjectionJoins<T>(lower: () => T): [T, Sql[]] {
    return this.#lateralScope(true, lower);
  }
  #lateralScope<T>(open: boolean, lower: () => T): [T, Sql[]] {
    const outer = this.#laterals;
    const joins: Sql[] = [];
    const { joinsToOneLaterally, relationsPerStatement } = this.#cap;
    this.#laterals =
      open &&
      (this.usesProjectionJoins ||
        (joinsToOneLaterally && relationsPerStatement === undefined))
        ? joins
        : undefined;
    try {
      return [lower(), joins];
    } finally {
      this.#laterals = outer;
    }
  }
  #sharingBodies(build: () => Sql): Sql {
    if (this.#shared) return build();
    const budget = this.#cap.relationsPerStatement;
    const shared: SharedBodies = {
      o: [],
      a: budget === undefined ? undefined : new Map(),
    };
    this.#shared = shared;
    let statement: Sql;
    try {
      statement = build();
    } finally {
      this.#shared = undefined;
    }
    const repeated: SharedBody[] = [];
    for (const body of shared.o)
      if (!("st" in body) && body.sl.length > 1) repeated.push(body);
      else body.sl[0]!.s.settle(body.sl[0]!.i);
    if (repeated.length === 0) {
      return shared.t?.length
        ? sql`${this.#a.cte.with(shared.t)} ${statement}`
        : statement;
    }
    const walks = repeated.filter((body) => body.r);
    const settle = (
      reaching: ReadonlySet<SharedBody>,
      flagged: FlagChoice = () => [],
      materialized?: Set<SharedBody>,
      whole?: boolean
    ) =>
      this.#settled(
        statement,
        shared,
        repeated,
        reaching,
        flagged,
        materialized,
        whole
      );
    const materialized = new Set<SharedBody>();
    let query = settle(new Set(), undefined, materialized);
    const lifted = new Set(
      walks.filter(
        (walk) =>
          walk.sv && walk.sl.every(({ w }) => w?.b && materialized.has(w.b))
      )
    );
    if (lifted.size) query = settle(lifted);
    if (budget === undefined) return query;
    let count = relations(query);
    if (count <= budget) return query;
    const reaching = new Set<SharedBody>(lifted);
    for (const [body, saves] of rankedWalks(query, walks)) {
      if (count <= budget) break;
      reaching.add(body);
      count -= saves;
    }
    query = settle(reaching);
    count = relations(query);
    if (count <= budget) return query;
    query = settle(reaching, (plans) =>
      [...plans]
        .sort((left, right) => right.v - left.v)
        .filter((plan) => {
          if (count <= budget) return false;
          count -= plan.v;
          return true;
        })
    );
    if (relations(query) <= budget) return query;
    const all: FlagChoice = (plans) => plans;
    const allWalks = new Set(walks);
    query = settle(allWalks, all);
    return relations(query) <= budget || !this.#ar.ofRows
      ? query
      : settle(allWalks, all, undefined, true);
  }
  #settled(
    statement: Sql,
    shared: SharedBodies,
    repeated: readonly SharedBody[],
    reaching: ReadonlySet<SharedBody>,
    flagged: FlagChoice,
    materialized?: Set<SharedBody>,
    whole?: boolean
  ): Sql {
    const stated: SharedBody[] = [];
    for (const body of repeated) {
      const keep = !body.r || reaching.has(body);
      if (keep) stated.push(body);
      for (const placed of body.sl) placed.s.settle(keep ? placed.u : placed.i);
    }
    for (const slots of shared.a?.values() ?? [])
      for (const slot of slots) slot.settle(sql.empty);
    for (const wrapped of shared.w?.values() ?? []) wrapped.s.settle(sql.empty);
    const uses = bySlot(stated);
    const readers = new Map<SharedBody, number>();
    const attached = new Map<Sql, string>();
    for (const [alias, slots] of shared.a ?? [])
      for (const slot of slots) attached.set(slot, alias);
    const reads = new Set<SharedBody>();
    const within = new Map<string, number>();
    const scan = (query: Sql, index: number, body?: SharedBody) => {
      Sql.peekRuns(query, (node) => {
        const used = uses.get(node);
        if (used) {
          readers.set(used, (readers.get(used) ?? 0) + 1);
          if (body) reads.add(body);
        }
        const alias = attached.get(node);
        if (alias && !within.has(alias)) within.set(alias, index);
        return false;
      });
    };
    for (const [index, body] of stated.entries()) scan(body.q, index, body);
    for (const tail of shared.t ?? []) scan(tail.query, stated.length);
    scan(statement, stated.length);
    const [atoms, after, held] = this.#flagging(
      shared,
      stated,
      within,
      flagged,
      whole ? readers : undefined
    );
    for (const body of stated)
      for (const placed of body.sl)
        placed.s.settle(atoms.get(placed) ?? placed.u);
    if (materialized)
      for (const body of reads)
        if (body.c && (readers.get(body) ?? 0) > 1) materialized.add(body);
    const definitions = [
      ...stated.flatMap((body) => [
        ...(held.has(body)
          ? []
          : [
              {
                name: body.n,
                query: body.q,
                ...(body.r
                  ? { recursive: true }
                  : { inlined: body.c && !reads.has(body) }),
              },
            ]),
        ...(after.get(body) ?? []),
      ]),
      ...(shared.t ?? []),
    ];
    return definitions.length
      ? sql`${this.#a.cte.with(definitions)} ${statement}`
      : statement;
  }
  #flagging(
    shared: SharedBodies,
    repeated: readonly SharedBody[],
    within: ReadonlyMap<string, number>,
    flagged: FlagChoice,
    whole?: ReadonlyMap<SharedBody, number>
  ): [
    Map<PlacedBody, Sql>,
    Map<SharedBody, FlagMember[]>,
    ReadonlySet<SharedBody>,
  ] {
    const atoms = new Map<PlacedBody, Sql>();
    const after = new Map<SharedBody, FlagMember[]>();
    const inRow = new Set<SharedBody>();
    const order = new Map(repeated.map((body, index) => [body, index]));
    const tested = new Map<string, TestedColumns>();
    const root = shared.r;
    const rooted = new Set<Sql>();
    if (whole && root && within.has(root[0]))
      Sql.peekRuns(root[1], (node) => {
        rooted.add(node);
        return false;
      });
    for (const body of repeated)
      for (const placed of body.sl) {
        const test = placed.t;
        const width = test.c.length;
        const held = width < 2 && rooted.has(placed.s);
        if (!(held || within.has(test.a)) || (width === 0 && !whole)) continue;
        const key = held ? "\0" : `${test.a}\0${test.c.join("\0")}`;
        let group = tested.get(key);
        if (!group)
          tested.set(
            key,
            (group = {
              t: held ? { ...test, a: root![0], c: [] } : test,
              b: [],
              p: [],
            })
          );
        group.p.push([body, placed]);
        if (!group.b.includes(body)) group.b.push(body);
      }
    const arrays = (width: number) => width < 2 && Boolean(this.#ar.ofRows);
    const saves = (
      groups: readonly TestedColumns[],
      sets: readonly SharedBody[]
    ) =>
      groups.reduce((sum, group) => sum + group.p.length, 0) -
      (sets.length === 1 || arrays(groups[0]!.t.c.length)
        ? sets.length
        : sets.length + 1) -
      groups.length;
    const own = (groups: readonly TestedColumns[]) => {
      const combinations = new Map<string, TestedColumns[]>();
      for (const group of groups)
        pushTo(combinations, group.b.map((body) => body.n).join(","), group);
      return [...combinations.values()].map((same) => {
        const s = same[0]!.b;
        return { s, g: same, v: saves(same, s) };
      });
    };
    let components: TestedColumns[][] = [];
    for (const group of tested.values()) {
      if (group.p.length < 2) continue;
      const keep: TestedColumns[][] = [];
      const merged = [group];
      const gw = group.t.c.length || 1;
      for (const component of components)
        if (
          component.some(
            (other) =>
              (other.t.c.length || 1) === gw &&
              other.b.some((body) => group.b.includes(body))
          )
        )
          merged.push(...component);
        else keep.push(component);
      keep.push(merged);
      components = keep;
    }
    const plans: FlagPlan[] = components.flatMap((component) => {
      const separate = own(component).filter((plan) => plan.v > 0);
      const s = [...new Set(component.flatMap((group) => group.b))].sort(
        (l, r) => order.get(l)! - order.get(r)!
      );
      const last = order.get(s.at(-1)!)!;
      const together = { s, g: component, v: saves(component, s) };
      return component.every((group) => within.get(group.t.a)! > last) &&
        together.v > separate.reduce((sum, plan) => sum + plan.v, 0)
        ? [together]
        : separate;
    });
    const joins = new Map<string, Sql[]>();
    const outerJoins = new Map<SqlSlot, Sql[]>();
    const wrappedNodes = new Map<WrappedPage, readonly [Set<Sql>, Set<Sql>]>();
    const nodesOf = (wrapped: WrappedPage) => {
      let pair = wrappedNodes.get(wrapped);
      if (!pair) {
        const inner = new Set<Sql>();
        const outer = new Set<Sql>();
        Sql.peekRuns(wrapped.i, (node) => {
          inner.add(node);
          return false;
        });
        Sql.peekRuns(wrapped.o, (node) => {
          outer.add(node);
          return false;
        });
        wrappedNodes.set(wrapped, (pair = [inner, outer]));
      }
      return pair;
    };
    let named = shared.o.length;
    const chosen = new Set(flagged(plans));
    for (const plan of plans) {
      if (!chosen.has(plan)) continue;
      const { s: sets, g: groups } = plan;
      const keys = groups[0]!.t.c.map((_, index) => `k${index}`);
      const name = `__shared_${named++}`;
      const held = arrays(keys.length);
      const ownSets = new Set<SharedBody>();
      if (whole && held) {
        const allPlaced = groups.flatMap((group) => group.p);
        for (const body of sets)
          if (
            !body.r &&
            allPlaced.filter(([placedBody]) => placedBody === body).length ===
              whole.get(body)
          ) {
            ownSets.add(body);
            inRow.add(body);
          }
      }
      pushTo(after, sets.at(-1)!, {
        name,
        query: held
          ? this.#keyArrays(sets, ownSets)
          : this.#flagSet(sets, keys),
        inlined: false,
      });
      for (const { t: test, p: placed } of groups) {
        const flag = this.#al();
        const member = this.#aliasedIdent(name, flag);
        const joinSql = held
          ? this.#jn.cross(member)
          : this.#jn.left(
              member,
              this.#and(
                ...test.c.map((column, index) =>
                  this.#eq(
                    this.#at(flag, keys[index]!),
                    this.#at(test.a, column)
                  )
                )
              )
            );
        const wrapped = shared.w?.get(test.a);
        if (wrapped) {
          const [innerNodes, outerNodes] = nodesOf(wrapped);
          const inInner = placed.some(([, slot]) => innerNodes.has(slot.s));
          const inOuter = placed.some(([, slot]) => outerNodes.has(slot.s));
          if (inInner || !inOuter) pushTo(joins, test.a, joinSql);
          if (
            inOuter &&
            (held || test.c.every((column) => wrapped.c.has(column)))
          )
            pushTo(outerJoins, wrapped.s, joinSql);
        } else {
          pushTo(joins, test.a, joinSql);
        }
        for (const [body, slot] of placed) {
          const col = this.#at(
            flag,
            !held && sets.length === 1 ? keys[0]! : `f${sets.indexOf(body)}`
          );
          if (held) {
            const holds = slot.t.c.length
              ? this.#ex.coalesce(
                  this.#ar.has(col, this.#at(slot.t.a, slot.t.c[0]!)),
                  this.#false
                )
              : col;
            atoms.set(slot, slot.t.h ? holds : this.#not(holds));
          } else
            atoms.set(slot, (slot.t.h ? this.#isNotNull : this.#isNull)(col));
        }
      }
    }
    for (const [alias, slots] of shared.a ?? []) {
      const joined = joins.get(alias);
      if (joined)
        for (const slot of slots) slot.settle(sql` ${sql.join(joined, " ")}`);
    }
    for (const [slot, joined] of outerJoins)
      slot.settle(sql` ${sql.join(joined, " ")}`);
    return [atoms, after, inRow];
  }
  #keyArrays(bodies: readonly SharedBody[], own: ReadonlySet<SharedBody>): Sql {
    return this.#selClause(
      listed(
        bodies.map((body, index) =>
          this.#named(
            body.sl[0]!.t.c.length === 0
              ? own.has(body)
                ? this.#fl.some(body.q)
                : body.sl[0]!.u
              : this.#ar.ofRows!(
                  own.has(body)
                    ? body.q
                    : this.#selectSql({
                        columns: this.#at(body.n, "k0"),
                        from: memberRead(this.#a, body.n),
                      })
                ),
            `f${index}`
          )
        )
      )
    );
  }
  #flagSet(bodies: readonly SharedBody[], keys: readonly string[]): Sql {
    const a = this.#a;
    if (bodies.length === 1) {
      const columns = keys.map((key) => this.#at(bodies[0]!.n, key));
      return this.#selectSql({
        columns: listed(columns),
        from: memberRead(a, bodies[0]!.n),
        groupBy: listed(columns),
      });
    }
    const flags = bodies.map((_, index) => `f${index}`);
    const absent = this.#cast(this.#null, "integer");
    let terms = bodies.map((body, member) =>
      this.#selectSql({
        columns: listed([
          ...keys.map((key) => this.#named(this.#at(body.n, key), key)),
          ...flags.map((flag, index) =>
            this.#named(index === member ? sql`1` : absent, flag)
          ),
        ]),
        from: memberRead(a, body.n),
      })
    );
    const bound = this.#cap.compoundSelectTerms ?? terms.length;
    while (terms.length > bound) {
      const next: Sql[] = [];
      for (let i = 0; i < terms.length; i += bound) {
        const chunk = terms.slice(i, i + bound);
        next.push(
          chunk.length === 1
            ? chunk[0]!
            : throughDerived(a, a.setOperations.unionAll(...chunk), this.#al())
        );
      }
      terms = next;
    }
    const held = this.#al();
    const columns = keys.map((key) => this.#at(held, key));
    return this.#selectSql({
      columns: listed([
        ...columns,
        ...flags.map((flag) =>
          this.#named(this.#ag.max(this.#at(held, flag)), flag)
        ),
      ]),
      from: this.#aside(a.setOperations.unionAll(...terms), held),
      groupBy: listed(columns),
    });
  }
  /**
   * A write's statement, sharing its bodies where the adapter does: every
   * repeated body its WHERE (and its produced row's judgement) lowers is one
   * `WITH` member ahead of the `UPDATE` or `DELETE`, as a read's is.
   */
  sharing(build: () => Sql): Sql;
  sharing(build: () => Sql | undefined): Sql | undefined;
  sharing(build: () => Sql | undefined): Sql | undefined {
    return this.#shares(
      build,
      (statement) => statement,
      (_, statement) => statement
    );
  }
  /**
   * What `build` makes, the statement `of` it sharing its bodies where the
   * adapter does and put back by `into`; as made where it holds none.
   */
  #shares<T>(
    build: () => T,
    of: (made: T) => Sql | undefined,
    into: (made: T, statement: Sql) => T
  ): T {
    if (!this.shBodies) return build();
    let made!: T;
    const statement = this.#sharingBodies(() => {
      made = build();
      return of(made) ?? sql.empty;
    });
    // A statement that shared nothing is the one made: it is not put back.
    const own = of(made);
    return own === undefined || own === statement
      ? made
      : into(made, statement);
  }
  /** `args`, ordered by {@link defaultOrder} when it states no order. */
  #ordered(model: AnyModel, args: Arguments): Arguments {
    if (args.orderBy !== undefined) return args;
    const orderBy = this.defaultOrder(model);
    return orderBy === undefined ? args : { ...args, orderBy };
  }
  /** This view's `Queries` reading under `domain`, for `call`'s values. */
  override under(domain: PreparedDomain, call?: CallScope): Queries {
    return new SqlQueries(this.schema, this.#a, this.result, domain, call);
  }
  #setBound(model: AnyModel, alias: string): readonly Sql[] {
    const bound = this.#boundOf(model);
    const lowered = bound && this.#ls(bound, alias);
    return lowered ? [lowered] : [];
  }
  #linkBound(
    edge: Extract<Membership, { kind: "junction" }>,
    link: string
  ): readonly Sql[] {
    const model = edge.declared?.model;
    const bound = model && this.#boundOf(model);
    if (!bound) return [];
    const holds = (side: typeof edge.sourceSide, field: string) =>
      side.members.some((pair) => pair.junctionField === field);
    for (const field of bound.facts.fields)
      if (!(holds(edge.sourceSide, field) && holds(edge.targetSide, field)))
        return [];
    return this.#setBound(model, link);
  }
  #boundOf(model: AnyModel): PreparedSelector | undefined {
    const excluded = this.excluded;
    return !excluded?.length || this.#negative || this.unbounded > 0
      ? undefined
      : this.domain?.bound(model, excluded);
  }
  unbounded = 0;
  readonly #enclosing: Enclosing[] = [];
  #inside<T>(enclosing: Enclosing, lower: () => T): T {
    this.#enclosing.push(enclosing);
    try {
      return lower();
    } finally {
      this.#enclosing.pop();
    }
  }
  #negative = false;
  #opposite<T>(lower: () => T): T {
    this.#negative = !this.#negative;
    try {
      return lower();
    } finally {
      this.#negative = !this.#negative;
    }
  }
  get #lowersLayer(): boolean {
    return (this.excluded?.length ?? 0) > 0;
  }
  alias(): string {
    return this.#al();
  }
  rootAlias(): string {
    this.#nextAlias = 0;
    this.#rows.clear();
    return this.#al();
  }
  #attached(model: AnyModel, alias: string): Sql {
    const table = this.#tbl(model, alias);
    const point = this.#attachPoint(alias);
    return point === sql.empty ? table : sql`${table}${point}`;
  }
  #wrapPageFrom(
    inner: Sql,
    alias: string,
    outerSql: Sql,
    innerSql: Sql,
    baseCols: readonly string[]
  ): Sql {
    const aside = this.#aside(inner, alias);
    const shared = this.#shared;
    if (!shared?.a) return aside;
    const slot = new SqlSlot(sql.empty);
    (shared.w ??= new Map()).set(alias, {
      s: slot,
      o: outerSql,
      i: innerSql,
      c: new Set(baseCols),
    });
    return sql`${aside}${slot}`;
  }
  #attachPoint(alias: string): Sql {
    const attach = this.#shared?.a;
    if (!attach) return sql.empty;
    const slot = new SqlSlot(sql.empty);
    pushTo(attach, alias, slot);
    return slot;
  }
  #rowAlias(model: AnyModel): string {
    const alias = this.#al();
    this.#rows.set(alias, model);
    return alias;
  }
  #tbl(model: AnyModel, alias?: string): Sql {
    if (alias !== undefined) this.#rows.set(alias, model);
    return this.#tableNamed(tableOf(model), alias);
  }
  table(model: AnyModel, alias?: string): Sql {
    return this.#tbl(model, alias);
  }
  #tableNamed(name: string, alias?: string): Sql {
    return (this.#pinned ?? this.#a.identifiers.table)(name, alias);
  }
  #pinned: ((name: string, alias?: string) => Sql) | undefined;
  #col(model: AnyModel, field: string, alias?: string): Sql {
    return this.#colRef(this.#cn(model, field), alias);
  }
  column(model: AnyModel, field: string, alias?: string): Sql {
    return this.#col(model, field, alias);
  }
  spelling(model: AnyModel, dialect: Dialect): ModelSql {
    return {
      dialect,
      table: (alias) => this.#tbl(model, alias),
      column: (field, alias) => this.#col(model, field, alias),
      value: (field, value) => this.#fv(model, field, value),
      name: (...path) =>
        sql.join(
          path.map((part) => this.#escaped(part)),
          "."
        ),
      visible: (alias, options) =>
        new RowsOf(
          model,
          alias,
          options?.update && { kind: "update", writes: options.update },
          options?.where
        ),
    };
  }
  settle(fragment: Sql): Sql {
    Sql.each(fragment, (node) => {
      if (!(node instanceof RowsOf)) return;
      const { model } = node;
      if (node instanceof RawRows)
        unsupported(`${nameOf(model)}.$rows() requires $queryRaw.`);
      const domain = this.#dm(model, "root");
      const judged = node.judgement
        ? this.domainOf(model, "root", node.judgement)
        : domain;
      const named =
        node.where === undefined
          ? judged
          : this.andSelectors(model, [
              ...(judged ? [judged] : []),
              this.prepareSelector(
                model,
                this.schema.admit(model, "findMany", { where: node.where })
                  .where
              ),
            ]);
      node.settle((named && this.#ls(named, node.alias)) ?? sql.raw("1 = 1"));
    });
    return fragment;
  }
  rowsOf(model: AnyModel, alias: string): Sql {
    const row = this.rootAlias();
    const domain = this.#dm(model, "root");
    this.#pinned = adapterPinnedTable(this.#a);
    try {
      return this.#sq.rows(
        this.#tbl(model, row),
        row,
        domain && this.#ls(domain, row),
        alias,
        !model["~"].withoutRowid && viewFacts(model) === undefined
      );
    } finally {
      this.#pinned = undefined;
    }
  }
  #fv(model: AnyModel, field: string, value: unknown): Sql {
    return this.scalarValue(
      this.#ph(model, field).scalar,
      value,
      field,
      this.#lf(model, field).id
    );
  }
  fieldValue(model: AnyModel, field: string, value: unknown): Sql {
    return this.#fv(model, field, value);
  }
  /** Hoist per-column scalar metadata once across all rows of a bulk insert. */
  fieldValueEncoder(model: AnyModel, field: string): (value: unknown) => Sql {
    const scalar = this.#ph(model, field).scalar;
    const id = this.#lf(model, field).id;
    const state = scalar["~"].state;
    if (
      state.array !== true &&
      !isCompact(id) &&
      PLAIN_INSERT_SCALARS.has(state.type)
    ) {
      const lit = this.#literal;
      const nil = this.#null;
      return (value: unknown): Sql =>
        value == null
          ? nil
          : value instanceof Sql
            ? callerText(this.settle(value))
            : lit(value);
    }
    return (value: unknown): Sql => this.scalarValue(scalar, value, field, id);
  }
  protected scalarValue(
    scalar: Scalar,
    value: unknown,
    field: string,
    id?: IdentifierColumn
  ): Sql {
    const a = this.#a;
    const state = scalar["~"].state;
    if (value instanceof Sql) {
      const fragment = callerText(this.settle(value));
      return state.type === "decimal" && !state.array
        ? this.#ex.decimalCast(fragment, state.decimal)
        : fragment;
    }
    const sentinel = jsonNullKindOf(value);
    if (sentinel)
      return sentinel === "DbNull" ? this.#null : this.#js.value(null);
    if (value === null || value === undefined) return this.#null;
    const member = state.array === true;
    if (member && isArr(value))
      return this.#listValue(state, value, field, scalar["~"].nativeType);
    const lit = this.#lit;
    if (isCompact(id))
      return lit.id(encodeIdentifier(id, value), id.representation);
    switch (state.type) {
      case "bigint":
        return this.#literal(member ? String(value) : value);
      case "decimal":
        return member
          ? this.#literal(decimalMembers(state, [value], field, a.result)[0]!)
          : lit.decimal(
              canonicalDecimal(value, field),
              requireDecimal(state, field)
            );
      case "json":
        return lit.json(value);
      case "point": {
        const p = value as GeoPoint;
        return this.#geoPoint("value").value(
          this.#val(p.longitude),
          this.#val(p.latitude)
        );
      }
      case "vector":
        return this.#cap.supportsVector
          ? a.vector.literal(value as number[], this.#vectorStorage(scalar))
          : lit.json(value);
      case "datetime":
      case "date": {
        const wire = admittedTemporal(
          value,
          state.type === "date" ? validateIsoDate : validateIsoTimestamp
        );
        return typeof wire === "string"
          ? lit.dateTime(
              wire,
              state.type === "date" ? undefined : scalar["~"].nativeType,
              member
            )
          : this.#literal(wire);
      }
      case "time": {
        const admitted = validateIsoTime(value);
        const wire = "value" in admitted ? admitted.value : value;
        return typeof wire === "string" && lit.time
          ? lit.time(wire, scalar["~"].nativeType)
          : this.#literal(wire);
      }
      default:
        return this.#literal(value);
    }
  }
  #listValue(
    state: ScalarState,
    values: readonly unknown[],
    field: string,
    nativeType?: NativeTypeDeclaration
  ): Sql {
    if (state.type === "decimal")
      return this.#ar.value(
        decimalMembers(state, values, field, this.#a.result)
      );
    return state.type === "enum"
      ? this.#ar.enumValue([...values])
      : this.#ar.value(
          [...values],
          state.type === "datetime" ||
            state.type === "date" ||
            state.type === "time"
            ? state.type
            : undefined,
          nativeType
        );
  }
  #geoPoint(usage: string): GeoPointSql {
    return (
      this.#a.geoPoint ?? this.#noFeat("point", usage, "GeoPoint unsupported.")
    );
  }
  pC(model: AnyModel, field: string, alias?: string): Sql {
    const physical = this.#ph(model, field);
    return this.#spelled(
      physical.state,
      this.#lf(model, field),
      this.#colRef(physical.name, alias)
    );
  }
  #projectedAs(
    model: AnyModel,
    field: string,
    alias: string | undefined,
    own: boolean
  ): Sql {
    const physical = this.#ph(model, field);
    const column = this.#colRef(physical.name, alias);
    const expression = this.#spelled(
      physical.state,
      this.#lf(model, field),
      column
    );
    const aliasName = this.projectAlias(field);
    return own && expression === column && physical.name === aliasName
      ? column
      : this.#named(expression, aliasName);
  }
  #spelled(state: ScalarStateOf, leaf: Leaf, column: Sql): Sql {
    if (state.array)
      return isExactNum(state.type)
        ? this.#ar.exactNumericProjection(column)
        : transportedIdentifier(this.#a, leaf.id, column, leaf.nullable);
    if (isWideText(state.type)) return this.#cast(column, "text");
    if (state.type === "point") {
      const g = this.#geoPoint("projection");
      const proj = this.#js.objectFromColumns([
        ["longitude", this.#document(this.#js.number(g.longitude(column)))],
        ["latitude", this.#document(this.#js.number(g.latitude(column)))],
      ]);
      return state.nullable
        ? this.#when(this.#isNull(column), this.#null, proj)
        : proj;
    }
    return transportedIdentifier(this.#a, leaf.id, column, leaf.nullable);
  }
  #carriedValue(leaf: Shape | Leaf, expr: Sql): Sql {
    if (leaf.kind !== "scalar") return this.#document(expr);
    const { type, list } = leaf;
    if (list)
      return isExactNum(type)
        ? this.#ar.exactNumericProjection(expr)
        : this.#document(expr);
    if (isWideText(type)) return this.#cast(expr, "text");
    if (type === "json" || type === "point" || type === "vector")
      return this.#document(expr);
    if (type === "number") return this.#js.number(expr);
    if (type === "blob")
      return this.#when(
        this.#isNull(expr),
        this.#null,
        this.#ex.blobToHex(expr)
      );
    return expr;
  }
  jW(edge: Extract<Membership, { kind: "junction" }>, values: Input): Sql {
    return this.#and(
      ...linkMembers(edge)
        .filter(({ pair }) => hasOwn(values, pair.junctionField))
        .map(({ side, pair }) =>
          this.#eq(
            this.#escaped(pair.junctionField),
            this.#fv(
              side.model,
              pair.referencedField,
              values[pair.junctionField]
            )
          )
        )
    );
  }
  junctionSideConditions(
    side: ResolvedJunctionSide,
    junctionAlias: string | undefined,
    endpoint: string | Input | CarriedRow
  ): Sql[] {
    return side.members.map((pair) =>
      this.#eq(
        this.#colRef(pair.junctionField, junctionAlias),
        typeof endpoint === "string"
          ? this.#col(side.model, pair.referencedField, endpoint)
          : typeof endpoint === "function"
            ? endpoint(pair.referencedField)
            : this.#fv(
                side.model,
                pair.referencedField,
                endpoint[pair.referencedField]
              )
      )
    );
  }
  #prepareUpdate(
    model: AnyModel,
    field: string,
    value: unknown
  ): PreparedUpdate {
    const update = readUpdate(value);
    if (
      update.kind === "arithmetic" &&
      update.operator === "divide" &&
      exactDecimalDomain(this.#ph(model, field).state) &&
      dividesByZero(update.by)
    )
      engineFault(`Cannot divide decimal '${field}' by zero.`);
    return update;
  }
  #arithmeticTarget(
    model: AnyModel,
    field: string,
    source?: Sql
  ): ArithmeticTarget {
    const { state, nativeType } = this.#ph(model, field);
    const type = state.type;
    return {
      integer: type === "int" || type === "bigint",
      domain:
        type === "int" || type === "bigint" || type === "number"
          ? type
          : undefined,
      ...(nativeType ? { nativeType } : {}),
      decimal: exactDecimalDomain(state),
      ...(source ? { source } : {}),
    };
  }
  override updateAssignment(
    model: AnyModel,
    field: string,
    value: unknown,
    source?: Sql
  ): Sql {
    const { set } = this.#a;
    const column = this.#col(model, field);
    const update = this.#prepareUpdate(model, field, value);
    if (update.kind === "value")
      return set.assign(column, this.#fv(model, field, update.value));
    if (update.kind === "list")
      return set[update.operator](
        column,
        this.#fv(model, field, update.members)
      );
    return set[update.operator](
      column,
      this.#fv(model, field, update.by),
      this.#arithmeticTarget(model, field, source)
    );
  }
  updateValue(
    model: AnyModel,
    field: string,
    value: unknown,
    before: Sql
  ): Sql {
    const update = this.#prepareUpdate(model, field, value);
    if (!this.named(model, field, update))
      engineFault(
        `Cannot precompute '${nameOf(model) ?? "unknown"}.${field}' for '${update.operator}'.`
      );
    if (update.kind === "value") return this.#fv(model, field, update.value);
    const state = this.#ph(model, field).state;
    const base = state.type === "int" ? this.#cast(before, "integer") : before;
    const operand = this.#fv(model, field, update.by);
    return this.#ex[
      ARITHMETIC[update.operator] ??
        (state.type === "int" || state.type === "bigint"
          ? "integerDivide"
          : "divide")
    ](base, operand);
  }
  #within(
    model: AnyModel,
    selector: Pick<PreparedSelector, "model" | "predicate"> | undefined,
    purpose: RowPurpose
  ): Pick<PreparedSelector, "model" | "predicate"> | undefined {
    const scope = this.scope(model, purpose);
    if (!scope?.predicate) return selector;
    if (!selector?.predicate) return scope;
    return {
      model,
      predicate: conjunction([selector.predicate, scope.predicate]),
    };
  }
  #ls(
    selector: Pick<PreparedSelector, "model" | "predicate">,
    alias?: string
  ): Sql | undefined {
    if (!selector.predicate) return undefined;
    const frames = this.#frames;
    this.#frames = [{ a: alias, e: false }];
    try {
      return this.#lowerStated(selector.predicate, alias);
    } finally {
      this.#frames = frames;
    }
  }
  override lowerSelector(
    selector: Pick<PreparedSelector, "model" | "predicate">,
    alias?: string
  ): Sql | undefined {
    return this.#ls(selector, alias);
  }
  #frames: LoweringFrame[] = [];
  #outerAlias(up: number | undefined, alias: string | undefined): string {
    const frames = this.#frames;
    const at = frames.length - 1 - (up ?? 0);
    const owner = up ? frames[at]?.a : alias;
    if (owner === undefined) unsupported("{ $row, up } has no outer row.");
    for (let index = at + 1; index < frames.length; index++)
      frames[index]!.e = true;
    return owner;
  }
  #lowerStated(predicate: PreparedPredicate, alias?: string): Sql | undefined {
    if (predicate.kind === "layer") {
      const resolved = predicate.resolve(this, alias);
      if (!resolved) return undefined;
      const excluded = (this.excluded ??= []);
      excluded.push(predicate.layer);
      try {
        return this.lowerPredicate(resolved, alias);
      } finally {
        excluded.pop();
      }
    }
    if (predicate.kind !== "and") return this.lowerPredicate(predicate, alias);
    const { predicates } = predicate;
    if (predicates.length === 1) {
      const only = this.#lowerStated(predicates[0]!, alias);
      return only && this.#and(only);
    }
    const members: Sql[] = [];
    // biome-ignore lint/style/useForOf: no iterator at every filter node (E5.1, measured).
    for (let index = 0; index < predicates.length; index++) {
      const lowered = this.#lowerStated(predicates[index]!, alias);
      if (lowered !== undefined) members.push(lowered);
    }
    return members.length === 0 && predicates.length > 0
      ? undefined
      : this.#and(...members);
  }
  lowerWhere(
    model: AnyModel,
    where: Input | undefined,
    alias?: string
  ): Sql | undefined {
    const selector = this.#within(
      model,
      where === undefined ? undefined : this.#ps(model, where),
      "root"
    );
    return selector && this.#ls(selector, alias);
  }
  override locatedValue(
    model: AnyModel,
    field: string,
    selector: PreparedSelector,
    forUpdate?: boolean
  ): Sql {
    const alias = this.#al();
    return this.#scalar({
      columns: this.#col(model, field, alias),
      from: this.#tbl(model, alias),
      where: this.#ls(selector, alias),
      limit: this.#val(1),
      ...(forUpdate && { forUpdate }),
    });
  }
  mL(
    model: AnyModel,
    selector: PreparedSelector,
    limit: number | undefined
  ): { readonly where?: Sql; readonly suffix?: Sql } {
    const where =
      !this.#cap.supportsMutationTargetInSubquery &&
      selector.predicate &&
      readsRelation(selector.predicate)
        ? this.#capped(selector)
        : this.#ls(selector, tableOf(model));
    if (limit === undefined) return { where };
    if (!this.#cap.supportsMutationRowLimit)
      return { where: this.#all([where, this.#capped(selector, limit)]) };
    return {
      where,
      suffix: sql`${this.#a.clauses.orderBy(this.ascendingKeys(model))} ${this.#a.clauses.limit(this.#val(limit))}`,
    };
  }
  #capped(selector: PreparedSelector, limit?: number, alias?: string): Sql {
    const { model } = selector;
    const inner = this.#al();
    const keys = this.keyOrder(model);
    const capped = this.#selectSql({
      columns: listed(keys.map((field) => this.#col(model, field, inner))),
      from: this.#tbl(model, inner),
      where: this.#ls(selector, inner),
      ...(limit !== undefined && {
        orderBy: this.ascendingKeys(model, inner),
        limit: this.#val(limit),
      }),
    });
    return this.#op.in(
      rowValue(keys.map((field) => this.#col(model, field, alias))),
      this.#sq.scalar(
        this.#cap.supportsMutationTargetInSubquery
          ? capped
          : throughDerived(this.#a, capped, this.#al())
      )
    );
  }
  ascendingKeys(model: AnyModel, alias?: string): Sql {
    return listed(
      this.keyOrder(model).map((field) =>
        this.#ob.asc(this.#col(model, field, alias))
      )
    );
  }
  #lowerIdentity(model: AnyModel, identity: Input, alias?: string): Sql {
    return this.#and(
      ...objEntries(identity).map(([field, value]) =>
        this.#eq(this.#col(model, field, alias), this.#fv(model, field, value))
      )
    );
  }
  protected apart(predicate: PreparedPredicate, alias?: string): Sql {
    const frame = this.#frames.at(-1);
    const joins = frame?.j;
    if (!joins) return this.lowerPredicate(predicate, alias);
    frame!.j = undefined;
    try {
      return this.lowerPredicate(predicate, alias);
    } finally {
      frame!.j = joins;
    }
  }
  protected lowerPredicate(predicate: PreparedPredicate, alias?: string): Sql {
    // biome-ignore lint/style/useDefaultSwitchClause: the prepared predicate union is exhaustive; a default would be dead code.
    switch (predicate.kind) {
      case "and":
      case "layer":
        return this.#lowerStated(predicate, alias) ?? this.#true;
      case "or":
        return balancedOr(
          predicate.predicates.map((member) => this.apart(member, alias)),
          (arms) => this.#or(...arms)
        );
      case "not":
        return this.#not(
          this.#opposite(() => this.apart(predicate.predicate, alias))
        );
      case "always":
        return predicate.value ? this.#true : this.#false;
      case "condition":
        return predicate.condition.holds(this.values, this.instant)
          ? this.#true
          : this.#false;
      case "operation":
        return this.lowerOperation(this.#bound(predicate), alias);
      case "relation":
        return this.#lowerRelationPredicate(predicate, alias);
      case "exists":
        return this.#lowerExists(predicate, alias ?? "");
      case "window":
        return this.#capped(predicate.selector, predicate.limit, alias);
    }
  }
  /**
   * The operation with its parameters' values read for this call, so the
   * value-dependent lowering reads them as any value. R6 has made each
   * present (a spread one a list).
   */
  #bound(predicate: OperationPredicate): BoundOperation {
    if (
      predicate.operand?.kind !== "parameter" &&
      !(predicate.value instanceof Parameter) &&
      !predicate.operands?.some(isParameterOperand)
    )
      return predicate as BoundOperation;
    return this.#boundParameters(predicate);
  }
  /** {@link bound}'s operation, which reads at least one parameter. */
  #boundParameters(predicate: OperationPredicate): BoundOperation {
    const { operand, operands, value, ...rest } = predicate;
    const read = (parameter: Parameter) =>
      parameter.read(this.values, this.instant);
    const bound = (member: PreparedOperand): BoundOperand[] => {
      if (member.kind !== "parameter") return [member];
      const given = read(member.parameter);
      return member.spread
        ? (given as unknown[]).map((item) => ({ kind: "value", value: item }))
        : [{ kind: "value", value: given }];
    };
    return {
      ...rest,
      ...(operand && { operand: bound(operand)[0]! }),
      ...(operands && { operands: operands.flatMap(bound) }),
      value: value instanceof Parameter ? read(value) : value,
    };
  }
  #preparedColumn(scalar: PreparedScalar, alias?: string): Sql {
    return this.#guarded(
      scalar.model,
      scalar.field,
      this.#colRef(scalar.physical.name, alias),
      alias
    );
  }
  /**
   * `column`, `model`'s `field` at `alias`, as an operand the caller wrote
   * (K5): a read-gated field reads NULL on a row that does not carry it, in
   * every position a caller writes it. A layer's predicates read the column
   * itself: they lower inside the layer.
   */
  #guarded(model: AnyModel, field: string, column: Sql, alias?: string): Sql {
    return this.#lowersLayer || this.#masked
      ? column
      : (this.domain?.project?.guarded(this, model, field, column, alias) ??
          column);
  }
  /** `model`'s `field` at `alias` as an operand the caller wrote ({@link guarded}). */
  #operand(model: AnyModel, field: string, alias?: string): Sql {
    return this.#guarded(model, field, this.#col(model, field, alias), alias);
  }
  /** `model`'s read-gated fields, where the call's domain gates some (K5). */
  #gates(model: AnyModel) {
    return this.domain?.project?.projected(model)?.gates;
  }
  /** Whether a caller's operand over `model`'s `field` may read NULL (K5). */
  #gatedHere(model: AnyModel, field: string): boolean {
    return !this.#lowersLayer && this.#gates(model)?.has(field) === true;
  }
  /** `fn` lowered over a masked window ({@link masked}). */
  #overMasked<T>(fn: () => T): T {
    this.#masked = true;
    try {
      return fn();
    } finally {
      this.#masked = false;
    }
  }
  #lowerTarget(target: PreparedTarget, alias?: string): Sql {
    return target.kind === "column"
      ? this.#preparedColumn(target.scalar, alias)
      : this.#aggregateExpression(target.aggregate, target.scalar, alias);
  }
  protected lowerOperation(predicate: BoundOperation, alias?: string): Sql {
    const op = this.#op;
    const ex = this.#ex;
    const arr = this.#ar;
    const { operator, target, operand } = predicate;
    const scalar = target.scalar;
    const isCol = target.kind === "column";
    const counted = !isCol && target.aggregate === "_count";
    const state = counted ? undefined : scalar?.physical.state;
    const isList = Boolean(state?.array);
    const column = this.#lowerTarget(target, alias);
    if (
      state?.type === "json" &&
      !isList &&
      !(isCol && target.key && this.#cap.jsonTextKeys)
    )
      return this.#lowerJsonOperation(predicate, column);
    const insensitive = Boolean(predicate.insensitive);
    const id =
      isCol && scalar ? this.#lf(scalar.model, scalar.field).id : undefined;
    const text =
      !(isCol && target.key && !insensitive) &&
      state !== undefined &&
      !isList &&
      (state.type === "string" || state.type === "enum") &&
      !isCompact(id);
    const pattern =
      operator === "contains" ||
      operator === "startsWith" ||
      operator === "endsWith";
    const isNormalizedTime =
      !(isCol && target.key) &&
      state?.type === "time" &&
      !isList &&
      ex.normalizeTime !== undefined;
    const exact = (expression: Sql, field = scalar) =>
      text
        ? ex.caseSensitiveText(
            expression,
            field?.physical.nativeType,
            pattern || insensitive
          )
        : isNormalizedTime
          ? ex.normalizeTime!(expression, field?.physical.nativeType)
          : expression;
    const nativeType = scalar?.physical.nativeType;
    const folded =
      text && insensitive
        ? ex.caseSensitiveText(ex.caseFold(column, nativeType))
        : column;
    const spelledAsText = (member: BoundOperand): boolean =>
      member.kind === "field" &&
      (state?.type === "enum" || member.scalar.physical.state.type === "enum");
    const raw = (member: BoundOperand): Sql => {
      if (member.kind === "field") {
        const reference = this.#preparedColumn(
          member.scalar,
          member.up === undefined ? alias : this.#outerAlias(member.up, alias)
        );
        return spelledAsText(member)
          ? this.#cast(reference, "text")
          : reference;
      }
      if (member.kind === "sql")
        return this.#val(
          new Sql(
            member.strings,
            member.operands.map((slot) =>
              slot.kind === "field"
                ? this.#preparedColumn(slot.scalar, alias)
                : slot.value
            )
          )
        );
      return scalar && !counted
        ? this.#targetValue(target, scalar, member.value, id)
        : this.#val(member.value);
    };
    const bind = (member: BoundOperand, fold = false): Sql => {
      const value = raw(member);
      if (member.kind !== "field") return fold ? ex.caseFold(value) : value;
      return fold
        ? ex.caseSensitiveText(
            ex.caseFold(value, member.scalar.physical.nativeType)
          )
        : exact(value, member.scalar);
    };
    switch (operator) {
      case "equals": {
        const single = operand!;
        const isVal = single.kind === "value";
        const literal = isVal ? single.value : undefined;
        if (isVal && literal === null) return this.#isNull(column);
        if (state?.type === "point" && !isList)
          return this.#geoPoint("equals").equals(column, literal as GeoPoint);
        if (isList && isArr(literal)) return this.#eq(column, bind(single));
        if (
          insensitive &&
          (!isVal || typeof literal === "string" || literal instanceof Sql)
        )
          return this.#eq(folded, bind(single, true));
        if (text && isVal && !(literal instanceof Sql))
          return op.exactTextEq(column, bind(single), nativeType);
        return this.#eq(
          exact(spelledAsText(single) ? this.#cast(column, "text") : column),
          bind(single)
        );
      }
      case "lt":
      case "lte":
      case "gt":
      case "gte":
        return op[operator](
          text && insensitive ? folded : exact(column),
          bind(operand!, text && insensitive)
        );
      case "in":
      case "notIn": {
        const negated = operator === "notIn";
        const operands = predicate.operands ?? [];
        if (operands.length === 0) return negated ? this.#true : this.#false;
        if (insensitive)
          return balancedOr(
            operands.map((member) =>
              (negated ? op.neq : this.#eq)(folded, bind(member, true))
            ),
            (arms) => (negated ? this.#and(...arms) : this.#or(...arms))
          );
        const list = this.#a.literals.list(
          operands.map((member) => bind(member))
        );
        return negated
          ? op.notIn(exact(column), list)
          : text
            ? op.exactTextIn(column, list, nativeType)
            : op.in(exact(column), list);
      }
      case "contains":
      case "startsWith":
      case "endsWith":
        return insensitive
          ? op.insensitiveText(operator, column, raw(operand!), nativeType)
          : operator === "startsWith" &&
              operand!.kind === "value" &&
              typeof operand!.value === "string"
            ? op.startsWithPrefix(column, operand!.value, nativeType)
            : op[`${operator}Text`](exact(column), bind(operand!));
      case "has":
        return predicate.value === null
          ? this.#false
          : arr.has(column, this.#sv(scalar!, predicate.value));
      case "hasEvery":
      case "hasSome": {
        const values = predicate.value as unknown[];
        return values.length === 0
          ? operator === "hasEvery"
            ? this.#isNotNull(column)
            : this.#false
          : arr[operator](column, this.#sv(scalar!, values));
      }
      case "isEmpty": {
        const empty = arr.isEmpty(column);
        return predicate.value ? empty : this.#not(empty);
      }
      case "search": {
        const ft = this.#fulltext("search");
        const rawSearch = predicate.value as
          | string
          | {
              query: string;
              mode?: FulltextSearchMode;
              language?: string;
            };
        const query =
          typeof rawSearch === "string" ? rawSearch : rawSearch.query;
        const mode: FulltextSearchMode =
          (typeof rawSearch === "string" ? "plain" : rawSearch.mode) ?? "plain";
        const language =
          typeof rawSearch === "string" ? undefined : rawSearch.language;
        const targetModel = scalar!.model;
        const fieldName = scalar!.field;
        const fieldGate = this.#fieldGate(targetModel, fieldName, alias);
        const bareCol = this.#col(targetModel, fieldName, alias);
        const match = ft.match(
          this.#fulltextCtx(
            targetModel,
            [fieldName],
            alias,
            [bareCol],
            query,
            mode,
            language
          )
        );
        if (fieldGate === undefined) return match;
        // Under SQL NOT, (NULL AND FALSE) evaluates to FALSE so NOT(...) would
        // return TRUE and leak hidden matches. In negative contexts use CASE so
        // unauthorized rows yield NULL (matching guarded() 3VL semantics); in
        // positive contexts COALESCE(gate, FALSE) keeps the predicate 2-valued
        // and index-eligible.
        return this.#negative
          ? this.#when(fieldGate, match, this.#null)
          : this.#and(this.#ex.coalesce(fieldGate, this.#false), match);
      }
      case "within": {
        const area = predicate.value as GeoArea;
        const geoPoint = this.#geoPoint("within");
        if ("bounds" in area) return geoPoint.withinBounds(column, area.bounds);
        return (
          geoPoint.withinPolygon?.(column, area.polygon) ??
          this.#noFeat(
            "point",
            "within polygon",
            "GeoPoint polygon unsupported."
          )
        );
      }
      default: {
        const spec = predicate.value as Input;
        const expr = this.distanceExpression(
          column,
          scalar!.physical.scalar,
          scalar!.physical.state,
          scalar!.field,
          spec,
          "filter"
        );
        const upper = predicate.probe ? distanceUpperBound(spec) : undefined;
        const bounds: Sql[] =
          upper === undefined
            ? []
            : [
                this.#geoPoint("distance filter").withinBounds(
                  column,
                  geoBoundsForDistance(spec.to as GeoPoint, upper)
                ),
              ];
        for (const k of ["lt", "lte", "gt", "gte"] as const)
          if (spec[k] !== undefined)
            bounds.push(op[k](expr, this.#val(spec[k])));
        return this.#and(...bounds);
      }
    }
  }
  #targetValue(
    target: PreparedTarget,
    scalar: PreparedScalar,
    value: unknown,
    id: IdentifierColumn | undefined
  ): Sql {
    if (target.kind === "aggregate") {
      if (target.aggregate === "_min" || target.aggregate === "_max") {
        const aggregateId = this.#lf(scalar.model, scalar.field).id;
        if (isCompact(aggregateId))
          return aggregatedIdentifier(
            this.#a,
            aggregateId,
            this.#sv(scalar, value, aggregateId)
          );
      }
      if (target.aggregate === "_sum")
        return this.#sumTargetValue(scalar, value, id);
    }
    return this.#sv(scalar, value, id);
  }
  #sumTargetValue(
    scalar: PreparedScalar,
    value: unknown,
    id: IdentifierColumn | undefined
  ): Sql {
    const domain = exactDecimalDomain(scalar.physical.state);
    const operand = domain ? decimalSumOperand(value, domain) : undefined;
    if (!domain || operand === undefined) return this.#sv(scalar, value, id);
    const { canonical, coefficient } = operand;
    const precision = this.#ag.decimalSumOperandPrecision(coefficient);
    if (precision === undefined) {
      const digits = coefficient.length - Number(coefficient.startsWith("-"));
      engineFault(`Decimal '${scalar.field}' (${digits}) exceeds cast domain.`);
    }
    return this.#a.literals.decimal(canonical, {
      precision: Math.max(domain.precision, precision),
      scale: domain.scale,
    });
  }
  #lowerJsonOperation(predicate: BoundOperation, column: Sql): Sql {
    const j = this.#js;
    const op = this.#op;
    const path =
      predicate.target.kind === "column" && predicate.target.path
        ? [...predicate.target.path]
        : [];
    const { value, operator } = predicate;
    const target = j.extract(column, path);
    const eq = (left: Sql, right: unknown) => j.equals(left, j.value(right));
    const text = (kind: TextMatch): Sql => {
      const operand = value instanceof Sql ? value : this.#literal(value);
      return predicate.insensitive
        ? op.insensitiveText(
            kind,
            j.foldableStringAtPath(column, path),
            operand
          )
        : op[`${kind}Text`](j.stringAtPath(column, path), operand);
    };
    switch (operator) {
      case "equals": {
        const sentinel = jsonNullKindOf(value);
        if (sentinel) {
          const isDbNull = this.#isNull(column);
          const isJNull = eq(target, null);
          return sentinel === "DbNull"
            ? isDbNull
            : sentinel === "JsonNull"
              ? isJNull
              : this.#or(isDbNull, isJNull);
        }
        return value === null && path.length === 0
          ? this.#isNull(column)
          : eq(target, value);
      }
      case "lt":
      case "lte":
      case "gt":
      case "gte":
        if (typeof value === "number" || typeof value === "string")
          return op[operator](
            j[typeof value === "number" ? "numberAtPath" : "stringAtPath"](
              column,
              path
            ),
            this.#val(value)
          );
        return engineFault(`JSON '${operator}' needs number/string.`);
      case "string_contains":
        return text("contains");
      case "string_starts_with":
        return text("startsWith");
      case "string_ends_with":
        return text("endsWith");
      case "array_contains":
        return j.contains(target, j.value(isArr(value) ? value : [value]));
      case "array_starts_with":
        return eq(j.extract(column, [...path, "0"]), value);
      default:
        return eq(j.lastElement(target), value);
    }
  }
  #vectorStorage(scalar: Scalar): "vector" | "halfvec" | undefined {
    const native = nativeTypeFor(
      this.natType(scalar),
      "pg"
    )?.type.toLowerCase();
    return native?.startsWith("halfvec") ? "halfvec" : undefined;
  }
  #fieldGate(model: AnyModel, field: string, alias?: string): Sql | undefined {
    return this.#lowersLayer || this.#masked
      ? undefined
      : this.domain?.project?.gatePredicate(this, model, field, alias);
  }
  #fulltext(feature: string): FulltextSql {
    const ft = this.#a.fulltext;
    if (!ft)
      this.#noFeat(
        "fulltext",
        feature,
        `Full-text ${feature} is unsupported on this database adapter.`
      );
    return ft;
  }
  #fulltextCtx(
    model: AnyModel,
    fields: readonly string[],
    alias: string | undefined,
    columns: readonly Sql[],
    query: string,
    mode: FulltextSearchMode,
    language?: string,
    explicitIndex?: string
  ): FulltextMatchContext {
    const tableName = tableOf(model);
    const colRefs: FulltextColumnRef[] = fields.map((fieldName, idx) => {
      const physical = this.#ph(model, fieldName);
      const pgNative = nativeTypeFor(
        this.natType(physical.scalar),
        "pg"
      )?.type.toLowerCase();
      return {
        column: columns[idx]!,
        columnName: physical.name,
        fieldName,
        isPrecomputedTsvector: pgNative === "tsvector",
      };
    });
    const declaredIndexes = model["~"].state.indexes;
    let resolvedIndexName = explicitIndex;
    let resolvedLanguage = language;
    let matchedDeclaredIndex = false;
    for (const idx of declaredIndexes) {
      const opts = idx.options as
        | { type?: string; name?: string; language?: string }
        | undefined;
      if (opts?.type !== "fulltext") continue;
      const matchesCols =
        idx.fields.length === fields.length &&
        idx.fields.every((f, i) => f === fields[i]);
      const idxName = opts.name ?? `${tableName}_${idx.fields.join("_")}_idx`;
      if (explicitIndex !== undefined) {
        if (idxName === explicitIndex) {
          // Never allow an explicit index override to read/score fields outside
          // the requested (and gate-checked) `fields` list.
          if (idx.fields.some((f) => !fields.includes(f))) {
            unsupported(
              `Full-text index "${explicitIndex}" covers fields outside [${fields.join(", ")}].`
            );
          }
          matchedDeclaredIndex = true;
          resolvedIndexName = idxName;
          resolvedLanguage ??= opts.language;
          break;
        }
      } else if (matchesCols) {
        resolvedIndexName ??= idxName;
        resolvedLanguage ??= opts.language;
        break;
      }
    }
    if (explicitIndex !== undefined && !matchedDeclaredIndex) {
      const hasReadGates =
        (this.domain?.project?.projected(model)?.gates.size ?? 0) > 0;
      const modelOmit = model["~"].state.omit as
        | Record<string, boolean | "always" | "default" | undefined>
        | undefined;
      const hasAlwaysOmit = objKeys(model["~"].state.scalars).some(
        (field) =>
          this.#ph(model, field).state.omit === "always" ||
          modelOmit?.[field] === true ||
          modelOmit?.[field] === "always"
      );
      if (hasReadGates || hasAlwaysOmit) {
        unsupported(
          `Undeclared full-text index "${explicitIndex}" cannot be used on a model with restricted fields.`
        );
      }
    }
    return {
      tableAlias: alias ?? this.rootAlias(),
      tableName,
      columns: colRefs,
      query,
      mode,
      language: resolvedLanguage,
      indexName: resolvedIndexName,
      isView: viewFacts(model) !== undefined,
    };
  }
  #resolveSelector(
    model: AnyModel,
    args: Partial<Arguments>,
    controls: SqlSelectControls
  ) {
    const given =
      controls.selector ??
      (args.where === undefined ? undefined : this.#ps(model, args.where));
    return controls.purpose === undefined
      ? given
      : this.#within(model, given, controls.purpose);
  }
  #relevanceScore(
    ft: NonNullable<DatabaseAdapter["fulltext"]>,
    model: AnyModel,
    fields: readonly string[],
    alias: string | undefined,
    rel: Input
  ) {
    return ft.score(
      this.#fulltextCtx(
        model,
        fields,
        alias,
        fields.map((f) => this.#col(model, f, alias)),
        rel.search as string,
        (rel.mode as FulltextSearchMode | undefined) ?? "plain",
        rel.language as string | undefined,
        rel.index as string | undefined
      )
    );
  }
  #relevanceCondition(
    model: AnyModel,
    orderBy: Arguments["orderBy"],
    alias: string
  ): Sql | undefined {
    const entries = isArr(orderBy) ? orderBy : orderBy ? [orderBy] : [];
    const conditions: Sql[] = [];
    for (const entry of entries) {
      if (
        typeof entry !== "object" ||
        entry === null ||
        entry._relevance === undefined
      )
        continue;
      const rel = entry._relevance as Input;
      const fields = rel.fields as string[];
      const ft = this.#fulltext("orderBy._relevance");
      for (const field of fields) {
        const gate = this.#fieldGate(model, field, alias);
        if (gate !== undefined) conditions.push(gate);
      }
      const scored = this.#relevanceScore(ft, model, fields, alias, rel);
      if (scored.match) conditions.push(scored.match);
    }
    return conditions.length === 0 ? undefined : this.#and(...conditions);
  }
  #approximateDistanceGate(
    model: AnyModel,
    orderBy: Arguments["orderBy"],
    alias: string
  ): Sql | undefined {
    const first = isArr(orderBy) ? orderBy[0] : orderBy;
    if (!first) return undefined;
    const [field] = objKeys(first);
    return field === undefined
      ? undefined
      : this.#fieldGate(model, field, alias);
  }
  protected distanceExpression(
    column: Sql,
    scalar: Scalar,
    state: ScalarState,
    field: string,
    specification: Input,
    usage: "filter" | "orderBy" | "select",
    servable = false
  ): Sql {
    if (state.type === "vector") {
      if (!this.#cap.supportsVector)
        this.#noFeat(
          "vector",
          usage,
          `vector ${usage === "orderBy" ? "orderBy" : "distance"} requires pgvector`
        );
      const to = specification.to as number[];
      const { dimension } = state;
      if (dimension !== undefined && to.length !== dimension)
        unsupported(
          `Vector '${field}' expected ${dimension}, got ${to.length}.`
        );
      const vec = this.#a.vector;
      const metric =
        specification.metric === "cosine"
          ? "cosine"
          : specification.metric === "ip"
            ? "ip"
            : "l2";
      return vec[metric](
        column,
        vec.literal(to, this.#vectorStorage(scalar)),
        usage === "orderBy" ? (servable ? "servable" : "exact") : undefined
      );
    }
    const geoPoint = this.#geoPoint(`distance ${usage}`);
    if (!geoPoint.distance)
      this.#noFeat(
        "point",
        `distance ${usage}`,
        "GeoPoint distance unsupported."
      );
    const target = specification.to as GeoPoint;
    return geoPoint.distance(
      column,
      geoPoint.value(this.#val(target.longitude), this.#val(target.latitude))
    );
  }
  #lowerRelationPredicate(
    predicate: Extract<PreparedPredicate, { kind: "relation" }>,
    parentAlias?: string
  ): Sql {
    const { edge, closure, quantifier: quant, predicate: body } = predicate;
    if (quant === "every" && !predicate.link && !(body && states(body)))
      return this.#true;
    const pa = parentAlias ?? "";
    const childAlias = this.#rowAlias(edge.target);
    const linkAlias = predicate.link ? this.#al() : undefined;
    const semijoin =
      !closure &&
      body !== undefined &&
      (quant === "some" || quant === "is") &&
      edge.kind === "reference" &&
      !edge.discriminator;
    const frame: LoweringFrame = {
      a: childAlias,
      e: false,
      ...(semijoin && { j: [] }),
    };
    const parent = semijoin ? this.#frames.at(-1) : undefined;
    const joinable = parent?.j !== undefined;
    const marked = parent?.e === true;
    if (joinable) parent!.e = false;
    this.#frames.push(frame);
    let nested: Sql | undefined;
    const enclosing: Enclosing = {};
    try {
      nested =
        body &&
        this.#inside(enclosing, () =>
          quant === "none" || quant === "isNot"
            ? this.#opposite(() => this.lowerPredicate(body, childAlias))
            : this.lowerPredicate(body, childAlias)
        );
    } finally {
      this.#frames.pop();
    }
    if (predicate.link) {
      if (!this.#lowersLayer)
        this.domain?.refuseHiddenLinkRow(
          this,
          edge,
          predicate.linkFields!,
          "filter"
        );
      const held = this.lowerPredicate(predicate.link, linkAlias);
      nested = nested ? this.#and(nested, held) : held;
    }
    const deeper = Boolean(body && readsRelation(body));
    if (joinable) {
      const above = parent!.e;
      parent!.e ||= marked;
      if (above) {
        parent!.j!.push(
          this.#inner(
            this.#tbl(edge.target, childAlias),
            this.#both(
              this.#membershipWhere(edge, childAlias, pa),
              this.#relatedWhere(edge, childAlias, !predicate.unscoped, deeper)
            )
          ),
          ...frame.j!
        );
        return nested!;
      }
    }
    const stated = nested
      ? [quant === "every" ? this.#not(nested) : nested]
      : [];
    const quantified = this.#quantified(predicate);
    const range = (): Sql => {
      if (closure) {
        const { cte, cteName, walk, childColumns } = this.walk(
          edge,
          pa,
          closure
        );
        const query = sql`${cte} ${this.#existsCheck(
          sql`${this.#aliasedIdent(cteName, walk)} ${this.#inner(
            this.#tbl(edge.target, childAlias),
            this.#sr(edge.target, childAlias, this.#co(walk, childColumns))
          )}${this.#attachPoint(childAlias)}`,
          this.#and(...stated)
        )}`;
        return this.#sharedWalk(
          edge,
          pa,
          childAlias,
          closure,
          stated,
          query,
          quantified,
          closure.selective === true && quant !== "every"
        );
      }
      return this.#relationExists(
        edge,
        pa,
        childAlias,
        !predicate.unscoped,
        stated,
        quantified,
        enclosing,
        deeper,
        frame.e,
        frame.j,
        linkAlias
      );
    };
    return quantified[1] ? range() : this.#opposite(range);
  }
  #quantified(
    predicate: Extract<PreparedPredicate, { kind: "relation" }>
  ): Quantified {
    const { quantifier } = predicate;
    const holds =
      quantifier === "some" ||
      quantifier === (predicate.predicate ? "is" : "isNot");
    return [this.#fl[holds ? "some" : "none"], holds];
  }
  #relatedWhere(
    edge: Membership,
    child: string,
    scoped: boolean,
    deeper: boolean
  ): Sql | undefined {
    return scoped ? this.#relatedDomain(edge.target, child, deeper) : undefined;
  }
  #relatedDomain(
    model: AnyModel,
    child: string,
    deeper: boolean
  ): Sql | undefined {
    const domain = this.#dm(model, "related");
    const lowered = domain && this.#ls(domain, child);
    return lowered && deeper ? this.#sq.isolated(lowered) : lowered;
  }
  #relationExists(
    edge: Membership,
    parent: string,
    child: string,
    scoped: boolean,
    stated: readonly Sql[],
    quantified: Quantified,
    enclosing: Enclosing,
    deeper = false,
    correlatedAbove = false,
    joins: readonly Sql[] = [],
    link?: string
  ): Sql {
    const junctions = this.#cap.joinsJunctionFilters;
    const joined =
      edge.kind === "junction" &&
      (link !== undefined ||
        junctions === true ||
        (junctions === "unbounded" &&
          (!this.#bounded || this.#frames.length > 1)))
        ? this.#junctionJoin(edge, child, parent, link)
        : undefined;
    const member = joined?.[1] ?? this.#membershipWhere(edge, child, parent);
    const related = this.#inside(enclosing, () =>
      this.#relatedWhere(edge, child, scoped, deeper)
    );
    const table =
      joined?.[0] ??
      (this.#cap.boundsExpressionDepth
        ? this.#tbl(edge.target, child)
        : this.#attached(edge.target, child));
    const inline = quantified[0](
      this.#existsCheck(
        joins.length === 0 ? table : sql`${table} ${sql.join(joins, " ")}`,
        this.#and(this.#both(member, related), ...stated)
      )
    );
    const shared = this.#shared;
    const conditions = related ? [related, ...stated] : stated;
    if (
      !shared ||
      correlatedAbove ||
      joins.length > 0 ||
      edge.kind !== "reference" ||
      edge.discriminator !== undefined ||
      conditions.length === 0
    )
      return inline;
    const from =
      shared.a === undefined ? table : this.#attached(edge.target, child);
    const bound = quantified[1] ? this.#setBound(edge.target, child) : [];
    const place = (held?: UnstatedBody): Sql => {
      const query = this.#selectSql({
        columns: listed(
          edge.pairs.map((pair, index) =>
            this.#named(this.#col(edge.target, pair.target, child), `k${index}`)
          )
        ),
        from,
        where: this.#and(...conditions, ...bound),
      });
      const [body, slot] = this.#placed(
        shared,
        () => sharedKey(query),
        () => ({ q: query, c: true }),
        inline,
        quantified,
        parent,
        edge.source,
        edge.pairs.map((pair) => pair.source),
        undefined,
        held
      );
      enclosing.b = body;
      return slot;
    };
    if (!(shared.k || shared.a || this.#pinned)) {
      const alone = (shared.l ??= new Map());
      const shape = `${tableOf(edge.target)}\0${edge.pairs
        .map((pair) => this.#cn(edge.target, pair.target))
        .join("\0")}`;
      if (!alone.has(shape)) {
        const slot = new SqlSlot(inline);
        const held: UnstatedBody = {
          n: `__shared_${shared.o.length}`,
          sl: [{ s: slot, i: inline }],
          st: () => {
            place(held);
          },
        };
        alone.set(shape, held);
        shared.o.push(held);
        return slot;
      }
    }
    return place();
  }
  #placed(
    shared: SharedBodies,
    keyed: () => string,
    state: (name: string) => Omit<SharedBody, "n" | "sl">,
    inline: Sql,
    quantified: Quantified,
    alias: string,
    model?: AnyModel,
    fields: readonly string[] = [],
    within?: PlacedBody["w"],
    held?: UnstatedBody
  ): [SharedBody, Sql] {
    const alone = shared.l;
    if (held === undefined && alone !== undefined) {
      shared.l = undefined;
      for (const unstated of alone.values()) unstated.st();
    }
    const byKey = (shared.k ??= new Map());
    const key = keyed();
    let body = byKey.get(key);
    if (body === undefined) {
      const n = held?.n ?? `__shared_${shared.o.length}`;
      body = { n, sl: [], ...state(n) };
      byKey.set(key, body);
      if (held === undefined) shared.o.push(body);
      else shared.o[shared.o.indexOf(held)] = body;
    }
    const name = body.n;
    const use = quantified[0](
      this.#existsCheck(
        memberRead(this.#a, name),
        model
          ? this.#and(
              ...fields.map((field, index) =>
                this.#eq(
                  this.#col(model, field, alias),
                  this.#at(name, `k${index}`)
                )
              )
            )
          : this.#true
      )
    );
    const slot = held?.sl[0].s ?? new SqlSlot(use);
    if (held !== undefined) slot.settle(use);
    body.sl.push({
      s: slot,
      i: inline,
      u: use,
      t: {
        a: alias,
        c: model ? fields.map((field) => this.#cn(model, field)) : [],
        h: quantified[1],
      },
      w: within,
    });
    return [body, slot];
  }
  #sharedWalk(
    edge: Membership,
    parent: string,
    child: string,
    closure: Closure,
    stated: readonly Sql[],
    walk: Sql,
    quantified: Quantified,
    selective: boolean
  ): Sql {
    const shared = this.#shared;
    const model = edge.source;
    const keys = this.#ks(model);
    const inline = quantified[0](walk);
    if (
      shared === undefined ||
      this.#cap.boundsRecursionIterations === true ||
      !(
        this.#rows.get(parent) === model ||
        hopFieldsOf(edge).every((field) => keys.includes(field))
      )
    )
      return inline;
    const bound = quantified[1] ? this.#setBound(model, child) : [];
    const bounded = bound.length > 0;
    const [body, slot] = this.#placed(
      shared,
      () =>
        bounded
          ? `${sharedKey(walk)} bounded ${sharedKey(bound[0]!)}`
          : sharedKey(walk),
      (name) => ({
        q: this.#reachingSet(name, edge, child, closure, stated, bounded),
        c: false,
        r: true,
      }),
      inline,
      quantified,
      parent,
      model,
      keys,
      this.#enclosing.at(-1)
    );
    if (selective) body.sv = true;
    return slot;
  }
  #reachingSet(
    name: string,
    edge: Membership,
    child: string,
    closure: Closure,
    stated: readonly Sql[],
    bounded: boolean
  ): Sql {
    const model = edge.source;
    const { depth, self } = closure;
    const keys = this.#ks(model);
    const keyColumns = keys.map((_, index) => `k${index}`);
    const depthColumn = "depth";
    const at = (value: Sql) =>
      depth === false ? [] : [this.#named(value, depthColumn)];
    const domain = this.#dm(edge.target, "related");
    const related = (alias: string) =>
      domain ? [this.#ls(domain, alias)!] : [];
    const bound = bounded
      ? (alias: string) => this.#setBound(model, alias)
      : undefined;
    const [anchorKey, anchorJoins] = self
      ? [this.#rowKey(model, child), []]
      : this.#predecessor(
          edge,
          (field) => this.#col(model, field, child),
          bound
        );
    const anchor = this.#selectSql({
      columns: listed([
        ...this.#aliased(keyColumns, anchorKey),
        ...at(this.#int(self ? 0 : 1)),
      ]),
      from: anchorJoins.length
        ? sql.join([this.#attached(model, child), ...anchorJoins], " ")
        : this.#attached(model, child),
      where: this.#all(
        self
          ? [...stated, ...(bound?.(child) ?? [])]
          : [...related(child), ...stated]
      ),
    });
    const set = this.#al();
    const carried = (column: string) => this.#at(set, column);
    const reached =
      domain || !this.#joinsPredecessor(edge) ? this.#al() : undefined;
    const [prevKey, prevJoins] = this.#predecessor(
      edge,
      (field) =>
        reached === undefined
          ? carried(keyColumns[keys.indexOf(field)]!)
          : this.#col(model, field, reached),
      bound
    );
    const recursive = this.#selectSql({
      columns: listed([
        ...this.#aliased(keyColumns, prevKey),
        ...at(this.#ex.add(carried(depthColumn), this.#val(1))),
      ]),
      from: sql.join(
        [
          this.#aliasedIdent(name, set),
          ...(reached === undefined
            ? []
            : [
                this.#inner(
                  this.#tbl(model, reached),
                  this.#and(
                    this.#sr(model, reached, keyColumns.map(carried)),
                    ...related(reached)
                  )
                ),
              ]),
          ...prevJoins,
        ],
        " "
      ),
      where: this.#all(
        depth === false
          ? []
          : [this.#op.lt(carried(depthColumn), this.#val(depth))]
      ),
    });
    return this.#a.setOperations.union(anchor, recursive);
  }
  #joinsPredecessor(edge: Membership): boolean {
    const keys = this.#ks(edge.source);
    if (edge.kind !== "reference")
      return (
        !covers(
          edge.sourceSide.members.map((member) => member.referencedField),
          keys
        ) &&
        edge.targetSide.members.every((member) =>
          keys.includes(member.referencedField)
        )
      );
    return (
      edge.discriminator === undefined &&
      !covers(
        edge.pairs.map((pair) => pair.source),
        keys
      ) &&
      edge.pairs.every((pair) => keys.includes(pair.target))
    );
  }
  #predecessor(
    edge: Membership,
    into: CarriedRow,
    bound?: (row: string) => readonly Sql[]
  ): [readonly Sql[], readonly Sql[]] {
    const model = edge.source;
    const keys = this.#ks(model);
    if (edge.kind === "reference") {
      const sources = edge.pairs.map((pair) => pair.source);
      if (!(bound || edge.discriminator) && covers(sources, keys))
        return [
          keys.map((field) => into(edge.pairs[sources.indexOf(field)]!.target)),
          [],
        ];
      const row = this.#al();
      const arm = edge.discriminator;
      return [
        this.#rowKey(model, row),
        [
          this.#inner(
            this.#tbl(model, row),
            this.#and(
              ...(arm
                ? [
                    this.#eq(
                      arm.side === "source"
                        ? this.#col(model, arm.field, row)
                        : into(arm.field),
                      this.#val(arm.value)
                    ),
                  ]
                : []),
              ...edge.pairs.map((pair) =>
                this.#eq(this.#col(model, pair.source, row), into(pair.target))
              ),
              ...(bound?.(row) ?? [])
            )
          ),
        ],
      ];
    }
    const link = this.#al();
    const linked = this.#inner(
      this.#tableNamed(edge.table, link),
      this.#side(edge, edge.targetSide, link, into, true)
    );
    const referenced = edge.sourceSide.members.map(
      (member) => member.referencedField
    );
    if (!bound && covers(referenced, keys))
      return [
        keys.map((field) =>
          this.#at(
            link,
            edge.sourceSide.members[referenced.indexOf(field)]!.junctionField
          )
        ),
        [linked],
      ];
    const row = this.#al();
    return [
      this.#rowKey(model, row),
      [
        linked,
        this.#inner(
          this.#tbl(model, row),
          this.#and(
            ...this.junctionSideConditions(edge.sourceSide, link, row),
            ...(bound?.(row) ?? [])
          )
        ),
      ],
    ];
  }
  #junctionJoin(
    edge: Extract<Membership, { kind: "junction" }>,
    child: string,
    parent: string,
    link = this.#al()
  ): [Sql, Sql] {
    return [
      sql`${this.#tableNamed(edge.table, link)} ${this.#inner(
        this.#tbl(edge.target, child),
        this.#and(
          ...edge.targetSide.members.map((field) =>
            this.#eq(
              this.#col(edge.target, field.referencedField, child),
              this.#at(link, field.junctionField)
            )
          )
        )
      )}`,
      this.#side(edge, edge.sourceSide, link, parent, true),
    ];
  }
  #lowerExists(
    predicate: Extract<PreparedPredicate, { kind: "exists" }>,
    alias: string
  ): Sql {
    const { model } = predicate;
    const child = this.#rowAlias(model);
    const frame: LoweringFrame = { a: child, e: false };
    this.#frames.push(frame);
    let stated: Sql[];
    try {
      stated = predicate.predicate
        ? [this.lowerPredicate(predicate.predicate, child)]
        : [];
    } finally {
      this.#frames.pop();
    }
    const related = this.#relatedDomain(
      model,
      child,
      Boolean(predicate.predicate && readsRelation(predicate.predicate))
    );
    const where =
      this.#all(related ? [related, ...stated] : stated) ?? this.#true;
    const inline = this.#existsCheck(this.#attached(model, child), where);
    const shared = this.#shared;
    const some = this.#fl.some;
    if (shared === undefined || frame.e) return some(inline);
    const query = this.#selectSql({
      columns: sql`1`,
      from: this.#attached(model, child),
      where,
      limit: this.#val(1),
    });
    return this.#placed(
      shared,
      () => sharedKey(query),
      () => ({ q: query, c: false }),
      some(inline),
      [some, true],
      alias
    )[1];
  }
  #parentClaimsArm(edge: Membership, parentAlias: string): Sql | undefined {
    if (
      edge.kind !== "reference" ||
      edge.owner !== "source" ||
      edge.discriminator?.side !== "source"
    )
      return undefined;
    return this.#and(
      this.#eq(
        this.#col(edge.source, edge.discriminator.field, parentAlias),
        this.#val(edge.discriminator.value)
      ),
      ...edge.pairs.map((pair) =>
        this.#isNotNull(this.#col(edge.source, pair.source, parentAlias))
      )
    );
  }
  #correlation(
    edge: Membership,
    parent: string | CarriedRow,
    target: string,
    scoped = true
  ): Sql {
    const member = this.#membershipWhere(edge, target, parent);
    return scoped ? this.#related(edge, target, member) : member;
  }
  #related(edge: Membership, target: string, member: Sql): Sql {
    const domain = this.#dm(edge.target, "related");
    return this.#both(member, domain && this.#ls(domain, target));
  }
  memWhere(edge: Membership, parent: Input, alias: string, held = false): Sql {
    return this.#membershipWhere(edge, alias, parent, held);
  }
  #membershipWhere(
    edge: Membership,
    target: string,
    source: string | Input | CarriedRow,
    held = false
  ): Sql {
    if (edge.kind === "reference") {
      const given = typeof source === "object" ? source : undefined;
      const read =
        typeof source === "string"
          ? (field: string) => this.#col(edge.source, field, source)
          : typeof source === "function"
            ? source
            : undefined;
      return this.#and(
        ...(edge.discriminator
          ? [
              this.#eq(
                edge.discriminator.side === "source"
                  ? read
                    ? read(edge.discriminator.field)
                    : this.#val(given![edge.discriminator.field])
                  : this.#col(edge.target, edge.discriminator.field, target),
                this.#val(edge.discriminator.value)
              ),
            ]
          : []),
        ...edge.pairs.map((pair) =>
          read
            ? this.#eq(
                read(pair.source),
                this.#col(edge.target, pair.target, target)
              )
            : this.#eq(
                this.#col(edge.target, pair.target, target),
                this.#fv(edge.target, pair.target, given![pair.source])
              )
        )
      );
    }
    const junction = this.#al();
    return this.#op.in(
      rowValue(
        edge.targetSide.members.map((field) =>
          this.#col(edge.target, field.referencedField, target)
        )
      ),
      this.#scalar({
        columns: listed(
          edge.targetSide.members.map((field) =>
            this.#at(junction, field.junctionField)
          )
        ),
        from: this.#tableNamed(edge.table, junction),
        where: this.#side(edge, edge.sourceSide, junction, source, true),
        forUpdate: held,
      })
    );
  }
  protected lowerOrder(terms: readonly OrderTerm[]): Sql | undefined {
    if (terms.length === 0) return undefined;
    const ob = this.#ob;
    return listed(
      terms.map((term) => {
        const direction = term.d ? "desc" : "asc";
        return term.b
          ? ob[term.n === "first" ? "nullsFirst" : "nullsLast"](
              term.e,
              direction
            )
          : ob[direction](term.e);
      })
    );
  }
  #orderTerms(
    model: AnyModel,
    input: Arguments["orderBy"],
    alias: string,
    cursored = false,
    joins?: OrderJoins,
    approximate = false
  ): OrderTerm[] {
    if (!input) return [];
    const terms: OrderTerm[] = [];
    for (const order of entries(input)) {
      for (const field of objKeys(order)) {
        const direction = order[field];
        if (direction === undefined) continue;
        if (
          model["~"].state.relations[field]?.["~"].state.cardinality === "many"
        )
          this.#collectionOrder(model, field, direction as Input, alias, terms);
        else
          terms.push(
            this.#orderTerm(
              model,
              field,
              direction,
              alias,
              cursored,
              joins,
              approximate && terms.length === 0
            )
          );
      }
    }
    return terms;
  }
  #collectionOrder(
    model: AnyModel,
    field: string,
    specification: Input,
    alias: string,
    terms: OrderTerm[]
  ): void {
    const { edges } = this.countedMemberships(model, field);
    const [aggregate, members] = objEntries(specification)[0] ?? [];
    if (aggregate === undefined || aggregate === "_count") {
      terms.push(
        sortKey(
          this.#correlatedCount(edges, undefined, alias),
          members === "desc",
          undefined,
          false
        )
      );
      return;
    }
    const edge = edges[0]!;
    const [name, direction] = objEntries(members as Input)[0]!;
    const { sort, nulls } =
      typeof direction === "string"
        ? { sort: direction, nulls: undefined }
        : (direction as Input);
    const childAlias = this.#al();
    const scalar = this.#sc(edge.target, name);
    const keys = (aggregate === "_sum" &&
      this.#splitSumSql(scalar, this.#preparedColumn(scalar, childAlias))
        ?.order) || [
      this.#aggregateExpression(aggregate as Aggregate, scalar, childAlias),
    ];
    const where = this.#correlation(edge, alias, childAlias);
    for (const key of keys)
      terms.push(
        sortKey(
          this.#scalar({
            columns: key,
            from: this.#tbl(edge.target, childAlias),
            where,
          }),
          sort === "desc",
          nulls as "first" | "last" | undefined,
          true
        )
      );
  }
  #orderTerm(
    model: AnyModel,
    field: string,
    direction: unknown,
    alias: string,
    cursored = false,
    joins?: OrderJoins,
    servable = false
  ): OrderTerm {
    if (field === "_rank") {
      throw engineFault("orderBy._rank must lower through #selectRanked.");
    }
    if (field === "_relevance") {
      if (cursored) unsupported(CURSOR_ORDER_REFUSAL);
      const rel = direction as Input;
      const fields = rel.fields as string[];
      const ft = this.#fulltext("orderBy._relevance");
      const scored = this.#relevanceScore(ft, model, fields, alias, rel);
      const orderExpr = scored.orderExpr ?? scored.expr;
      const bestFirst = rel.sort !== "asc";
      const desc = scored.orderDirection === "asc" ? !bestFirst : bestFirst;
      return sortKey(
        orderExpr,
        desc,
        scored.orderExpr ? undefined : "last",
        !scored.orderExpr
      );
    }
    if (model["~"].state.relations[field])
      return this.#relationOrderTerm(
        model,
        field,
        direction as Input,
        alias,
        joins
      );
    const physical = this.#ph(model, field);
    const state = physical.state;
    const column = this.#operand(model, field, alias);
    const nullable = physical.nullable || this.#gatedHere(model, field);
    const spec =
      direction === "asc" || direction === "desc"
        ? undefined
        : (direction as Input);
    if (spec?._distance !== undefined) {
      if (cursored) unsupported(CURSOR_ORDER_REFUSAL);
      const distance = spec._distance as Input;
      const point = state.type === "point";
      // Under servable (approximate) vector ordering, keep the bare column so
      // HNSW/IVFFlat remains eligible; `page` ANDs any read gate into WHERE.
      const distanceColumn =
        servable && state.type === "vector"
          ? this.#col(model, field, alias)
          : column;
      return sortKey(
        this.distanceExpression(
          distanceColumn,
          physical.scalar,
          state,
          field,
          distance,
          "orderBy",
          servable
        ),
        distance.sort === "desc",
        point ? "last" : undefined,
        point,
        undefined,
        point ? true : undefined
      );
    }
    return sortKey(
      column,
      (spec ? spec.sort : direction) === "desc",
      spec?.nulls as "first" | "last" | undefined,
      nullable,
      field
    );
  }
  #relationOrderTerm(
    model: AnyModel,
    field: string,
    specification: Input,
    alias: string,
    joins?: OrderJoins
  ): OrderTerm {
    const edge = bindMembership(this.schema, model, field);
    const [nested] = objEntries(specification);
    if (joins && joinsOnce(edge)) {
      const path = `${alias}.${field}`;
      let joined = joins[0].get(path);
      if (joined === undefined) {
        joined = this.#al();
        joins[0].set(path, joined);
        joins[1].push(
          this.#jn.left(
            this.#tbl(edge.target, joined),
            this.#correlation(edge, alias, joined)
          )
        );
      }
      const term = this.#orderTerm(
        edge.target,
        nested![0],
        nested![1],
        joined,
        false,
        joins
      );
      return sortKey(term.e, term.d, term.n, true);
    }
    const childAlias = this.#al();
    const correlation = this.#correlation(edge, alias, childAlias);
    const inner = this.#orderTerm(
      edge.target,
      nested![0],
      nested![1],
      childAlias
    );
    return sortKey(
      this.#scalar({
        columns: inner.e,
        from: this.#tbl(edge.target, childAlias),
        where: correlation,
        limit: this.#val(1),
      }),
      inner.d,
      inner.n,
      true
    );
  }
  protected page(
    model: AnyModel,
    args: Pick<
      Partial<Arguments>,
      "orderBy" | "take" | "skip" | "cursor" | "distinct"
    >,
    alias: string,
    purpose?: RowPurpose,
    joined = true,
    approximate = false
  ): Page {
    const backward = args.take !== undefined && args.take < 0;
    const cursored = args.cursor !== undefined;
    const joins: OrderJoins | undefined = joined ? [new Map(), []] : undefined;
    const requested = this.#orderTerms(
      model,
      args.orderBy,
      alias,
      cursored,
      joins,
      approximate
    );
    const terms = this.#completeOrder(
      model,
      requested,
      alias,
      args.cursor ? objKeys(identityEntries(model, args.cursor)) : []
    );
    if (cursored && requested.some((term) => term.f === undefined))
      unsupported(CURSOR_ORDER_REFUSAL);
    const presented = backward ? reverseOrder(terms) : terms;
    const distinct = (args.distinct?.length ?? 0) > 0;
    return {
      o: this.lowerOrder(presented),
      j: joins?.[1].length ? joins[1] : undefined,
      do: backward && distinct ? this.lowerOrder(terms) : undefined,
      dr:
        distinct && terms.length > 0
          ? this.#distinctOrder(terms, presented, model)
          : undefined,
      l: args.take === undefined ? undefined : this.#val(Math.abs(args.take)),
      f: args.skip === undefined ? undefined : this.#val(args.skip),
      c: this.#all([
        args.cursor === undefined
          ? undefined
          : this.#cursorCondition(model, presented, args.cursor, purpose),
        approximate
          ? this.#approximateDistanceGate(model, args.orderBy, alias)
          : undefined,
        this.#relevanceCondition(model, args.orderBy, alias),
      ]),
      d: args.distinct?.length
        ? listed(
            args.distinct.map((field) => this.#operand(model, field, alias))
          )
        : undefined,
      s: requested.every((term) => term.f !== undefined),
    };
  }
  #distinctOrder(
    terms: readonly OrderTerm[],
    presented: readonly OrderTerm[],
    model?: AnyModel
  ): QueryParts["distinctOrder"] {
    const taken = new Set<string>();
    if (model) {
      for (const field of model["~"].scalarFieldNames) {
        taken.add(field.toLowerCase());
        taken.add(this.#cn(model, field).toLowerCase());
      }
      for (const relation of objKeys(model["~"].state.relations))
        taken.add(relation.toLowerCase());
    }
    const names = terms.map((_, index) => {
      let name = `_ord${index}`;
      for (let suffix = 0; taken.has(name.toLowerCase()); suffix++)
        name = `_ord${index}_${suffix}`;
      taken.add(name.toLowerCase());
      return name;
    });
    return {
      keys: listed(
        terms.map((term, index) => this.#named(term.e, names[index]!))
      ),
      orderBy: this.lowerOrder(
        presented.map((term, index) => ({
          ...term,
          e: this.#escaped(names[index]!),
        }))
      )!,
    };
  }
  #completeOrder(
    model: AnyModel,
    requested: readonly OrderTerm[],
    alias: string,
    cursorFields: readonly string[] = []
  ): OrderTerm[] {
    const terms = [...requested];
    // Without a primary key, only an explicit unique cursor completes the order.
    const identity = this.#ks(model).length ? this.keyOrder(model) : [];
    if (!(identity.length || cursorFields.length)) return terms;
    const ordered = new Set<string>();
    for (const term of terms) if (term.f !== undefined) ordered.add(term.f);
    const completion =
      cursorFields.length === 0 ? identity : [...identity, ...cursorFields];
    const tieDescending = requested.at(-1)?.d ?? false;
    for (const field of completion) {
      if (ordered.has(field)) continue;
      ordered.add(field);
      const physical = this.#ph(model, field);
      terms.push(
        sortKey(
          this.#operand(model, field, alias),
          tieDescending,
          undefined,
          physical.nullable || this.#gatedHere(model, field),
          field
        )
      );
    }
    return terms;
  }
  #cursorCondition(
    model: AnyModel,
    order: readonly OrderTerm[],
    cursor: Input,
    purpose: RowPurpose | undefined
  ): Sql {
    const op = this.#op;
    const identity = identityEntries(model, cursor);
    const sourceAlias = this.#al();
    const scope = purpose && this.#dm(model, purpose);
    const where = this.#and(
      ...(scope ? [this.#ls(scope, sourceAlias)!] : []),
      ...objEntries(identity).map(([field, value]) => {
        if (value === null)
          engineFault(`Cursor field '${field}' cannot be null.`);
        return this.#eq(
          this.#operand(model, field, sourceAlias),
          this.#fv(model, field, value)
        );
      })
    );
    const lead = order[0]!;
    const descending = lead.d;
    const cursorRow = (columns: Sql[]) =>
      this.#selectSql({
        columns: listed(columns),
        from: this.#tbl(model, sourceAlias),
        where,
        limit: this.#val(1),
      });
    const keyColumns = order.map((term) =>
      this.#operand(model, term.f!, sourceAlias)
    );
    const bound = (left: Sql, columns: Sql[]) =>
      op[descending ? "lte" : "gte"](left, this.#sq.scalar(cursorRow(columns)));
    let predicate: Sql;
    let narrow: boolean;
    if (order.every((term) => !term.b && term.d === descending)) {
      predicate = bound(rowValue(order.map((term) => term.e)), keyColumns);
      narrow = order.length > 1 && !!this.#cap.boundsCursor;
    } else {
      const cursorAlias = this.#al();
      const carrier = (index: number) => `${CURSOR_CARRIER_PREFIX}${index}`;
      const derived = cursorRow(
        keyColumns.map((column, index) => this.#named(column, carrier(index)))
      );
      const equalities: Sql[] = [];
      const afterTerms: Sql[] = [];
      for (let index = 0; index < order.length; index++) {
        const term = order[index]!;
        const row = term.e;
        const key = this.#at(cursorAlias, carrier(index));
        const rn = this.#isNull(row);
        const rnn = this.#isNotNull(row);
        const kn = this.#isNull(key);
        const knn = this.#isNotNull(key);
        const strict = this.#and(rnn, op[term.d ? "lt" : "gt"](row, key));
        afterTerms.push(
          this.#and(
            ...equalities,
            term.n === "first"
              ? this.#or(this.#and(kn, rnn), this.#and(knn, strict))
              : this.#and(knn, this.#or(rn, strict))
          )
        );
        equalities.push(
          this.#or(this.#and(rn, kn), this.#and(rnn, knn, this.#eq(row, key)))
        );
      }
      afterTerms.push(this.#and(...equalities));
      predicate = op.exists(
        this.#selectSql({
          columns: this.#true,
          from: this.#aside(derived, cursorAlias),
          where: this.#or(...afterTerms),
        })
      );
      narrow = !lead.b;
    }
    return narrow
      ? this.#and(bound(lead.e, [keyColumns[0]!]), predicate)
      : predicate;
  }
  /**
   * One `SELECT`, its statement sharing its relation bodies where the adapter
   * does ({@link sharingBodies}): a row a write locates or captures
   * (`FOR UPDATE`, after the `WITH`) or re-reads, and a premise's probe, as
   * a read's. Inside a statement already sharing (a read's), it joins that
   * statement's scope.
   */
  override select(
    model: AnyModel,
    args: Partial<Arguments>,
    membership?: { edge: Membership; parent: Input },
    controls: SqlSelectControls = {}
  ): Query {
    return this.#sharingQuery(() =>
      this.#select(model, args, membership, controls)
    );
  }
  /** The query `build` makes, its statement sharing its bodies where the adapter does. */
  #sharingQuery(build: () => Query): Query {
    return this.#shares(
      build,
      (query) => query.sql,
      (query, statement) => ({ ...query, sql: statement })
    );
  }
  #extractRankSpec(orderBy: Arguments["orderBy"]): Input | undefined {
    const first = isArr(orderBy) ? orderBy[0] : orderBy;
    if (
      typeof first === "object" &&
      first !== null &&
      typeof first._rank === "object" &&
      first._rank !== null
    ) {
      return first._rank as Input;
    }
    return undefined;
  }
  #selectRanked(
    model: AnyModel,
    args: Partial<Arguments>,
    rank: Input,
    controls: SqlSelectControls
  ): Query {
    const keyFields = this.#ks(model);
    if (keyFields.length === 0) {
      unsupported("orderBy._rank requires a model or view with a key.");
    }
    const arms = rank.by as Input[];
    const k = (rank.k as number | undefined) ?? 60;
    const take = args.take ?? 20;
    const skip = args.skip ?? 0;
    const distinctFields = args.distinct ?? [];
    const defaultCandidates = Math.max(
      60,
      (skip + take) * (distinctFields.length > 0 ? 10 : 4)
    );
    const candidates = Math.max(
      (rank.candidates as number | undefined) ?? defaultCandidates,
      skip + take
    );
    const weights = (rank.weights as number[] | undefined) ?? arms.map(() => 1);
    const keyAliases = keyFields.map((_, idx) => `_k${idx}`);

    const selector = this.#resolveSelector(model, args, controls);

    const ctes: CteEntry[] = [];
    const armRankNames: string[] = [];
    const vectorArms: { readonly idx: number; readonly name: string }[] = [];
    const relevanceArms: { readonly idx: number; readonly name: string }[] = [];
    let usesApproxVector = false;

    const kCol = (cteAlias: string, idx: number): Sql =>
      this.#qcol(cteAlias, keyAliases[idx]!);

    for (let i = 0; i < arms.length; i++) {
      const arm = arms[i]!;
      const [armKey, armVal] = objEntries(arm)[0]!;
      const armAlias = this.#al();
      const rawName = `__rk_${i}_raw`;
      const rankedName = `__rk_${i}`;
      armRankNames.push(rankedName);

      const baseFilter = selector ? this.#ls(selector, armAlias) : undefined;
      let valExpr: Sql;
      let rawOrderExpr: Sql | undefined;
      let rawOrderDesc: boolean | undefined;
      let rawOrderServable = false;
      let valAlias = "_s";
      let desc = true;
      let filterNaN = false;
      let armWhereExtra: Sql | undefined;

      if (armKey === "_relevance") {
        const rel = armVal as Input;
        const fields = rel.fields as string[];
        const ft = this.#fulltext("orderBy._rank");
        const gates: Sql[] = [];
        for (const f of fields) {
          const g = this.#fieldGate(model, f, armAlias);
          if (g !== undefined) gates.push(g);
        }
        const scored = this.#relevanceScore(ft, model, fields, armAlias, rel);
        if (scored.match) gates.push(scored.match);
        armWhereExtra = gates.length > 0 ? this.#and(...gates) : undefined;
        valExpr = scored.expr;
        valAlias = "_s";
        desc = rel.sort !== "asc";
        if (scored.orderExpr) {
          rawOrderExpr = scored.orderExpr;
          rawOrderDesc = scored.orderDirection === "asc" ? !desc : desc;
          rawOrderServable = true;
        }
        relevanceArms.push({ idx: i, name: rankedName });
      } else {
        const physical = this.#ph(model, armKey);
        const spec =
          armVal === "asc" || armVal === "desc" ? undefined : (armVal as Input);
        if (spec?._distance !== undefined) {
          const distance = spec._distance as Input;
          const isVec = physical.state.type === "vector";
          const approx = isVec && distance.approximate === true;
          if (approx) usesApproxVector = true;
          const gate = this.#fieldGate(model, armKey, armAlias);
          if (gate !== undefined) armWhereExtra = gate;
          const colExpr = this.#col(model, armKey, armAlias);
          // Filter NULL vector/point rows out of the distance arm so they never
          // pollute candidate slots or rank ordering.
          const notNull = this.#isNotNull(colExpr);
          armWhereExtra =
            armWhereExtra === undefined
              ? notNull
              : this.#and(armWhereExtra, notNull);
          valExpr = this.distanceExpression(
            colExpr,
            physical.scalar,
            physical.state,
            armKey,
            distance,
            "orderBy",
            approx
          );
          valAlias = "_d";
          desc = distance.sort === "desc";
          filterNaN = isVec && distance.metric === "cosine";
          if (filterNaN && !approx && desc) {
            const notNaN = this.#ex.isNotNaN(valExpr);
            armWhereExtra =
              armWhereExtra === undefined
                ? notNaN
                : this.#and(armWhereExtra, notNaN);
          }
          vectorArms.push({ idx: i, name: rankedName });
        } else {
          const gate = this.#fieldGate(model, armKey, armAlias);
          if (gate !== undefined) armWhereExtra = gate;
          valExpr = this.#col(model, armKey, armAlias);
          valAlias = "_s";
          desc = (spec ? spec.sort : armVal) === "desc";
        }
      }

      const rawWhere = this.#all([baseFilter, armWhereExtra]);
      // Vector arms with approximate:true use bare distance ORDER BY without
      // trailing PK so HNSW/IVFFlat index scans remain eligible.
      const rawOrder = this.lowerOrder([
        sortKey(
          rawOrderExpr ?? valExpr,
          rawOrderDesc ?? desc,
          rawOrderServable ? undefined : "last",
          !rawOrderServable
        ),
      ])!;
      const rawQuery = this.#selectSql({
        columns: listed([
          ...keyFields.map((f, idx) =>
            this.#named(this.#col(model, f, armAlias), keyAliases[idx]!)
          ),
          this.#named(valExpr, valAlias),
        ]),
        from: this.#attached(model, armAlias),
        where: rawWhere,
        orderBy: rawOrder,
        limit: this.#val(candidates),
      });
      // Materialize raw arm on PostgreSQL (`materialized: true` -> AS MATERIALIZED)
      // so PG 12+ does not inline ROW_NUMBER() into the HNSW/TIN scan.
      ctes.push({ name: rawName, query: rawQuery, materialized: true });

      const rawValCol = this.#qcol(rawName, valAlias);
      const rnOrder = this.lowerOrder([
        sortKey(rawValCol, desc, "last", true),
        ...keyAliases.map((_, idx) =>
          sortKey(kCol(rawName, idx), false, "last", false)
        ),
      ])!;
      const rankedQuery = this.#selectSql({
        columns: listed([
          ...keyAliases.map((_, idx) => kCol(rawName, idx)),
          rawValCol,
          this.#named(this.#ex.rowNumber(rnOrder), "_rn"),
        ]),
        from: this.#escaped(rawName),
        where: filterNaN ? this.#ex.isNotNaN(rawValCol) : undefined,
      });
      ctes.push({ name: rankedName, query: rankedQuery });
    }

    // Fuse arms via float8 RRF: SUM(CAST(w AS float8) / CAST(k + _rn AS float8))
    const unionArms = armRankNames.map((armName, i) => {
      const wFloat = this.#cast(this.#val(weights[i]!), "float");
      const denomFloat = this.#cast(
        this.#ex.add(this.#val(k), this.#qcol(armName, "_rn")),
        "float"
      );
      return this.#selectSql({
        columns: listed([
          ...keyAliases.map((_, idx) => kCol(armName, idx)),
          this.#named(this.#ex.divide(wFloat, denomFloat), "_part"),
        ]),
        from: this.#escaped(armName),
      });
    });
    const fusedName = "__rk_fused";
    const unionAlias = "__rk_u";
    const unionSql =
      unionArms.length === 1
        ? unionArms[0]!
        : this.#a.setOperations.unionAll(...unionArms);
    const fusedQuery = this.#selectSql({
      columns: listed([
        ...keyAliases.map((_, idx) => kCol(unionAlias, idx)),
        this.#named(
          this.#a.aggregates.sum(this.#qcol(unionAlias, "_part")),
          "_score"
        ),
      ]),
      from: this.#aside(unionSql, unionAlias),
      groupBy: listed(keyAliases.map((_, idx) => kCol(unionAlias, idx))),
    });
    ctes.push({ name: fusedName, query: fusedQuery });

    // Winning page CTE `__rk_win`: applies optional `distinct` (reusing
    // `#distinctOrder`) + ORDER BY _score DESC, pk ASC + LIMIT/OFFSET so outer
    // `$access` and `include` laterals run ONLY on the winning `take` rows.
    const winName = "__rk_win";
    const scoreDescOrder = (ref: string) => [
      sortKey(this.#qcol(ref, "_score"), true, "last", false),
      ...keyAliases.map((_, idx) =>
        sortKey(kCol(ref, idx), false, "last", false)
      ),
    ];
    let winQuery: Sql;
    if (distinctFields.length > 0) {
      const distAlias = this.#al();
      const joinCond = this.#and(
        ...keyFields.map((f, idx) =>
          this.#eq(this.#col(model, f, distAlias), kCol(fusedName, idx))
        )
      );
      const terms = scoreDescOrder(fusedName);
      const distPage: Page = {
        o: this.lowerOrder(terms),
        d: listed(
          distinctFields.map((f) => this.#operand(model, f, distAlias))
        ),
        dr: this.#distinctOrder(terms, terms),
        l: args.take === undefined ? undefined : this.#val(take),
        f: args.skip === undefined ? undefined : this.#val(skip),
      };
      winQuery = this.#selectSql({
        columns: listed([
          ...keyAliases.map((aName, idx) =>
            this.#named(kCol(fusedName, idx), aName)
          ),
          this.#named(this.#qcol(fusedName, "_score"), "_score"),
        ]),
        from: this.#escaped(fusedName),
        joins: [this.#inner(this.#tbl(model, distAlias), joinCond)],
        orderBy: distPage.o,
        limit: distPage.l,
        offset: distPage.f,
        ...distinctParts(distPage, [...keyAliases, "_score"]),
      });
    } else {
      winQuery = this.#selectSql({
        columns: listed([
          ...keyAliases.map((_, idx) => kCol(fusedName, idx)),
          this.#qcol(fusedName, "_score"),
        ]),
        from: this.#escaped(fusedName),
        orderBy: this.lowerOrder(scoreDescOrder(fusedName)),
        limit: args.take === undefined ? undefined : this.#val(take),
        offset: args.skip === undefined ? undefined : this.#val(skip),
      });
    }
    ctes.push({ name: winName, query: winQuery });

    // Outer SELECT over the winning `take` rows: join base table + optional
    // single vector/relevance arm for shorthand projection reuse, plus any
    // `$access` evidence and `include` laterals.
    const alias = this.rootAlias();
    this.#rows.set(alias, model);
    const prepared = controls.projection ?? this.prepareProjection(model, args);

    const needsVectorJoin =
      vectorArms.length === 1 &&
      prepared.fields.some((f) => f.kind === "distance" && f.fromRank);
    const needsRelevanceJoin =
      relevanceArms.length === 1 &&
      prepared.fields.some((f) => f.kind === "relevance" && f.fromRank);
    const vectorArmAlias = needsVectorJoin ? vectorArms[0]!.name : undefined;
    const relevanceArmAlias = needsRelevanceJoin
      ? relevanceArms[0]!.name
      : undefined;

    const prevRankCtx = this.#rankCtx;
    this.#rankCtx = { winAlias: winName, vectorArmAlias, relevanceArmAlias };
    let projection: Sql[];
    let laterals: Sql[];
    try {
      [projection, laterals] = this.#lateralScope(true, () =>
        this.lowerProjection(prepared, alias, controls.purpose !== undefined)
      );
    } finally {
      this.#rankCtx = prevRankCtx;
    }

    const outerJoins: Sql[] = [
      this.#inner(
        this.#tbl(model, alias),
        this.#and(
          ...keyFields.map((f, idx) =>
            this.#eq(this.#col(model, f, alias), kCol(winName, idx))
          )
        )
      ),
    ];
    if (vectorArmAlias) {
      outerJoins.push(
        this.#jn.left(
          this.#escaped(vectorArmAlias),
          this.#and(
            ...keyAliases.map((_, idx) =>
              this.#eq(kCol(vectorArmAlias, idx), kCol(winName, idx))
            )
          )
        )
      );
    }
    if (relevanceArmAlias) {
      outerJoins.push(
        this.#jn.left(
          this.#escaped(relevanceArmAlias),
          this.#and(
            ...keyAliases.map((_, idx) =>
              this.#eq(kCol(relevanceArmAlias, idx), kCol(winName, idx))
            )
          )
        )
      );
    }
    outerJoins.push(...laterals);

    const outerQuery = this.#selectSql({
      columns: listed(projection),
      from: this.#escaped(winName),
      joins: outerJoins,
      orderBy: this.lowerOrder(scoreDescOrder(winName)),
    });

    const shared = this.#shared;
    let finalSql: Sql;
    if (shared) {
      shared.t = [...(shared.t ?? []), ...ctes];
      finalSql = outerQuery;
    } else {
      finalSql = sql`${this.#a.cte.with(ctes)} ${outerQuery}`;
    }

    return {
      sql: finalSql,
      shape: prepared.shape,
      ...(usesApproxVector
        ? {
            vectorSearch: {
              efSearch: Math.min(1000, Math.max(40, candidates)),
              iterativeScan: "relaxed_order" as const,
            },
          }
        : {}),
    };
  }
  #select(
    model: AnyModel,
    args: Partial<Arguments>,
    membership: { edge: Membership; parent: Input } | undefined,
    controls: SqlSelectControls
  ): Query {
    const rankSpec =
      membership === undefined &&
      !controls.unique &&
      controls.source === undefined
        ? this.#extractRankSpec(args.orderBy)
        : undefined;
    if (rankSpec !== undefined) {
      return this.#selectRanked(model, args, rankSpec, controls);
    }
    const alias = this.rootAlias();
    const src = controls.source;
    if (src === undefined) this.#rows.set(alias, model);
    const windowed =
      args.take !== undefined ||
      args.skip !== undefined ||
      Boolean(args.distinct?.length);
    const ordered = windowed ? new Set<string>() : undefined;
    const projected = windowed ? new Set<string>() : undefined;
    const outerAlias = this.#readAlias;
    const outerColumns = this.#readColumns;
    this.#readAlias = alias;
    this.#readColumns = ordered;
    let page: Page;
    let prepared: PreparedProjection;
    let bounded: boolean;
    let distinct: boolean;
    let gated: boolean;
    let canWrap: boolean;
    let projection: Sql[];
    let laterals: Sql[];
    try {
      page = controls.unique
        ? UNIQUE_PAGE
        : this.page(
            model,
            args,
            alias,
            controls.purpose,
            !controls.forUpdate,
            controls.approximate
          );
      prepared = controls.projection ?? this.prepareProjection(model, args);
      bounded = page.l !== undefined || page.f !== undefined;
      distinct = Boolean(page.d);
      gated = bounded || distinct;
      canWrap =
        src === undefined &&
        !controls.forUpdate &&
        !(gated && page.j) &&
        !this.#hasCtidRelevanceOrder(args.orderBy);
      this.#readColumns = projected;
      [projection, laterals] = this.#lateralScope(
        canWrap || this.usesProjectionJoins,
        () =>
          this.lowerProjection(prepared, alias, controls.purpose !== undefined)
      );
    } finally {
      this.#readAlias = outerAlias;
      this.#readColumns = outerColumns;
    }
    const selector = this.#resolveSelector(model, args, controls);
    const filter = selector ? this.#ls(selector, alias) : undefined;
    const unless =
      controls.unless &&
      this.#not(
        this.#ex.coalesce(
          this.#opposite(() => this.#ls(controls.unless!, alias)) ?? this.#true,
          this.#false
        )
      );
    const columns = listed(projection);
    const where = this.#all([
      membership &&
        this.#membershipWhere(membership.edge, alias, membership.parent),
      filter,
      unless,
      page.c,
      controls.identity && this.#lowerIdentity(model, controls.identity, alias),
      typeof controls.condition === "function"
        ? controls.condition(alias)
        : controls.condition,
    ]);
    const shared = this.#shared;
    if (shared?.a && src === undefined && !controls.forUpdate)
      shared.r ??= [
        alias,
        sql`${columns}${sql.join(laterals, "")}${where ?? sql.empty}${page.o ?? sql.empty}`,
      ];
    const from =
      src === undefined
        ? controls.forUpdate
          ? this.#tbl(model, alias)
          : this.#attached(model, alias)
        : this.#aliasedIdent(src, alias);
    const baseCols =
      gated && canWrap ? [...new Set([...projected!, ...ordered!])] : [];
    const wrapBase =
      gated &&
      canWrap &&
      baseCols.length > 0 &&
      (laterals.length > 0 ||
        ((distinct ||
          (this.#cap.joinsToOneLaterally === true && page.s === true)) &&
          prepared.fields.some(isSubqueryProjectionField)));
    const querySql = wrapBase
      ? this.#selectSql({
          columns,
          from: this.#wrapPageFrom(
            this.#selectSql({
              columns: this.#baseColumns(alias, baseCols),
              from,
              where,
              orderBy: page.o,
              limit: page.l,
              offset: page.f,
              ...distinctParts(page, baseCols),
            }),
            alias,
            sql`${columns}${sql.join(laterals, "")}${page.o ?? sql.empty}`,
            sql`${where ?? sql.empty}${page.o ?? sql.empty}${page.d ?? sql.empty}`,
            baseCols
          ),
          joins: laterals,
          orderBy: page.o,
        })
      : this.#selectSql({
          columns,
          from,
          joins: joined(page.j, laterals),
          where,
          orderBy: page.o,
          limit: page.l,
          offset: page.f,
          forUpdate: controls.forUpdate,
          ...distinctParts(
            page,
            prepared.fields.map((field) => this.projectAlias(field.name))
          ),
        });
    const rootHorizon = (args.skip ?? 0) + (args.take ?? 20);
    const vectorSearch: VectorSearchPlan | undefined =
      controls.approximate &&
      (filter !== undefined ||
        page.c !== undefined ||
        this.domain !== undefined ||
        rootHorizon > 40 ||
        (args.distinct?.length ?? 0) > 0)
        ? {
            efSearch: Math.min(1000, Math.max(40, rootHorizon)),
            iterativeScan: "strict_order",
          }
        : undefined;
    return {
      sql: querySql,
      shape: prepared.shape,
      ...(vectorSearch ? { vectorSearch } : {}),
    };
  }
  override read(
    model: AnyModel,
    operation: ReadOperation,
    args: Arguments
  ): Read {
    this.#bounded =
      operation === "findUnique" ||
      operation === "findFirst" ||
      operation === "exist" ||
      (operation !== "groupBy" && args.take !== undefined);
    return this.#shares(
      () => this.#read(model, operation, args),
      (read) => read.query.sql,
      (read, statement) => ({
        ...read,
        query: { ...read.query, sql: statement },
      })
    );
  }
  #read(model: AnyModel, operation: ReadOperation, args: Arguments): Read {
    if (operation === "findUnique" || operation === "findFirst") {
      const query =
        operation === "findUnique"
          ? this.#select(model, args, undefined, {
              selector:
                args.where === undefined
                  ? undefined
                  : this.#ps(model, args.where, true),
              purpose: "root",
              unique: true,
            })
          : this.#select(
              model,
              {
                ...this.#ordered(model, args),
                take: args.take === undefined ? 1 : Math.sign(args.take),
              },
              undefined,
              candidatesFor(operation, args)
            );
      return { query, single: true, value: query.shape, result: firstRow };
    }
    if (operation === "findMany") {
      const backward = args.take !== undefined && args.take < 0;
      const query = this.#select(
        model,
        this.#ordered(model, args),
        undefined,
        candidatesFor(operation, args)
      );
      return {
        query,
        single: false,
        value: rowSet(query),
        result: backward ? reversedRows : rowIdentity,
      };
    }
    return this.#readAggregate(model, operation, args);
  }
  #readAggregate(
    model: AnyModel,
    operation: Exclude<ReadOperation, "findUnique" | "findFirst" | "findMany">,
    args: Arguments
  ): Read {
    switch (operation) {
      case "exist": {
        const alias = this.rootAlias();
        const rows = this.#selectSql({
          columns: this.#true,
          from: this.#tbl(model, alias),
          where: this.lowerWhere(model, args.where, alias),
        });
        const query: Query = {
          sql: this.#selClause(
            this.#named(this.#op.exists(rows), this.projectAlias("_count"))
          ),
          shape: { kind: "object", fields: { _count: BOOLEAN_LEAF } },
          expectedRows: oneRow(),
        };
        return {
          query,
          single: false,
          value: BOOLEAN_LEAF,
          result: (rows) => rows[0]?._count ?? false,
        };
      }
      case "count": {
        const selected = args.select as Input | undefined;
        const outputs: [string, string?][] = selected
          ? [
              ...(selected._all ? [["_all"] as [string]] : []),
              ...objKeys(selected)
                .filter((field) => field !== "_all" && selected[field])
                .map((field): [string, string] => [field, field]),
            ]
          : [["_count"]];
        const fields = outputs.flatMap(([, field]) =>
          field === undefined ? [] : [field]
        );
        const query = this.#aggregated(
          model,
          args,
          fields,
          (alias) =>
            outputs.map(([name, field]): [string, Sql] => [
              name,
              this.#aggCount(
                field === undefined
                  ? undefined
                  : this.#operand(model, field, alias)
              ),
            ]),
          fromEntries(outputs.map(([name]) => [name, COUNT_LEAF]))
        );
        query.expectedRows = oneRow();
        return {
          query,
          single: selected !== undefined,
          value: selected ? query.shape : COUNT_LEAF,
          result: (rows) =>
            selected ? (rows[0] ?? {}) : ((rows[0]?._count as number) ?? 0),
        };
      }
      case "aggregate": {
        const [fields, shape, columns] = this.#prepareAggregates(model, args);
        const query = this.#aggregated(model, args, fields, columns, shape);
        return {
          query,
          single: true,
          value: query.shape,
          result: aggregateRow,
        };
      }
      case "groupBy": {
        const query = this.grouped(model, args);
        return {
          query,
          single: false,
          value: rowSet(query),
          result: rowIdentity,
        };
      }
      default:
        return unreachable(operation, "read operation");
    }
  }
  #aggregated(
    model: AnyModel,
    args: Arguments,
    fields: readonly string[],
    columns: (alias: string) => [string, Sql][],
    shapeFields: Record<string, Shape | Leaf>
  ): Query {
    const inner = this.rootAlias();
    const page = this.page(model, this.#ordered(model, args), inner, "root");
    const filter = this.lowerWhere(model, args.where, inner);
    const aggregate = (alias: string, from: Sql, where?: Sql): Query => ({
      sql: this.#selectSql({
        columns: listed(
          columns(alias).map(([name, expression]) =>
            this.#named(expression, this.projectAlias(name))
          )
        ),
        from,
        where,
      }),
      shape: { kind: "object", fields: shapeFields },
    });
    if (!((page.l ?? page.f ?? page.c) || this.#gates(model)?.size))
      return aggregate(inner, this.#tbl(model, inner), filter);
    const window = this.#selectSql({
      columns: fields.length
        ? listed(
            [...new Set(fields)].map((field) =>
              this.#named(
                this.#operand(model, field, inner),
                this.#cn(model, field)
              )
            )
          )
        : this.#named(this.#val(1), "0viborm_row"),
      from: this.#tbl(model, inner),
      joins: page.j,
      where: this.#all([filter, page.c]),
      orderBy: page.o,
      limit: page.l,
      offset: page.f,
    });
    const outer = this.#al();
    return this.#overMasked(() => aggregate(outer, this.#aside(window, outer)));
  }
  #prepareAggregates(
    model: AnyModel,
    args: Arguments
  ): [
    string[],
    Record<string, Shape | Leaf>,
    (alias: string) => [string, Sql][],
  ] {
    const selection = this.aggSel(model, args as Input);
    const fields: string[] = [];
    for (const member of selection.members)
      for (const field of member.fields ?? [])
        if (field !== "_all") fields.push(field);
    return [
      fields,
      selection.shape,
      (alias) => this.aggCols(model, selection, alias),
    ];
  }
  protected aggCols(
    model: AnyModel,
    { shape, members }: PreparedAggregates,
    alias: string
  ): [string, Sql][] {
    return members.map(({ name, fields }): [string, Sql] => {
      if (fields === undefined) return [name, this.#aggCount()];
      const leaves = (shape[name] as Extract<Shape, { kind: "object" }>).fields;
      return [
        name,
        this.#cd(
          fields.map((field): [string, Sql] => {
            const leaf = leaves[field] as Leaf;
            const scalar =
              field === "_all" ? undefined : this.#sc(model, field);
            const split = this.spSum(leaf);
            return [
              field,
              split
                ? this.#jArr(
                    split(this.#preparedColumn(scalar!, alias)).parts.map(
                      (part) => this.#carriedValue(leaf, part)
                    )
                  )
                : this.#carriedValue(
                    leaf,
                    this.#aggregateExpression(name, scalar, alias)
                  ),
            ];
          })
        ),
      ];
    });
  }
  #splitSumSql(scalar: PreparedScalar, column: Sql): SplitSumSql | undefined {
    return this.spSum(this.aggregateLeaf(scalar.model, "_sum", scalar.field))?.(
      column
    );
  }
  #aggregateExpression(
    aggregate: Aggregate,
    scalar: PreparedScalar | undefined,
    alias?: string
  ): Sql {
    const ag = this.#ag;
    const column = scalar ? this.#preparedColumn(scalar, alias) : undefined;
    const state = scalar?.physical.state;
    // biome-ignore lint/style/useDefaultSwitchClause: the Aggregate union is exhaustive; a default would be dead code.
    switch (aggregate) {
      case "_count":
        return this.#aggCount(column);
      case "_sum":
        return this.#splitSumSql(scalar!, column!)?.value ?? ag.sum(column!);
      case "_min":
      case "_max":
        return ag[aggregate === "_min" ? "min" : "max"](
          aggregatedIdentifier(
            this.#a,
            this.#lf(scalar!.model, scalar!.field).id,
            column!
          ),
          state?.type === "boolean"
        );
      case "_avg":
        return state?.type === "decimal" && state.decimal
          ? ag.decimalAvg(column!, state.decimal)
          : ag.avg(column!, state?.type === "int" || state?.type === "bigint");
    }
  }
  override selectSeries(
    prepared: PreparedProjection,
    identities: Input[],
    operation: "createMany" | "updateMany" = "createMany"
  ): Query {
    return this.#sharingQuery(() =>
      this.#selectSeries(prepared, identities, operation)
    );
  }
  #selectSeries(
    prepared: PreparedProjection,
    identities: Input[],
    operation: "createMany" | "updateMany"
  ): Query {
    const model = prepared.model;
    const alias = this.rootAlias();
    const projection = this.lowerProjection(prepared, alias);
    const predicates = identities.map((identity) =>
      this.#lowerIdentity(model, identity, alias)
    );
    return {
      sql: this.#selectSql({
        columns: listed(projection),
        from: this.#tbl(model, alias),
        where: balancedOr(predicates, (arms) => this.#or(...arms)),
        orderBy: this.#ex.caseWhen(
          predicates.map((when, index) => ({
            when,
            then: sql.raw(String(index)),
          })),
          sql.raw(String(identities.length))
        ),
      }),
      shape: prepared.shape,
      expectedRows: this.seriesExpectation(model, identities.length, operation),
    };
  }
  lowerProjection(
    projection: PreparedProjection,
    alias?: string,
    visible = false
  ): Sql[] {
    const columns: Sql[] = [];
    const own = alias ? this.#cap.namesQualifiedColumns === true : false;
    for (const field of projection.fields)
      columns.push(
        this.lowerProjectionEntry(projection, field, alias, visible, own)
      );
    return columns;
  }
  protected lowerProjectionEntry(
    projection: PreparedProjection,
    field: PreparedProjectionField,
    alias?: string,
    visible = false,
    own = alias ? this.#cap.namesQualifiedColumns === true : false
  ): Sql {
    return field.kind === "scalar"
      ? this.#projectedAs(projection.model, field.name, alias, own)
      : this.#named(
          this.#lowerProjectionField(projection, field, alias, visible),
          this.projectAlias(field.name)
        );
  }
  #lowerSpecialProjectionField(
    projection: PreparedProjection,
    field: Exclude<
      PreparedProjectionField,
      {
        kind:
          | "scalar"
          | "document"
          | "sentinel"
          | "relation"
          | "evidence"
          | "gate";
      }
    >,
    alias?: string
  ): Sql {
    const pa = alias ?? "";
    if (field.kind === "counts")
      return this.#cd(
        field.counts.map((count): [string, Sql] => [
          count.relation,
          this.#correlatedCount(count.edges, count.selector, pa, count.negated),
        ])
      );
    if (field.kind === "aggregates")
      return this.#cd(
        field.aggregates.map((entry): [string, Sql] => [
          entry.relation,
          this.#document(this.#correlatedAggregates(entry, pa)),
        ])
      );
    if (field.kind === "score") {
      const ctx = this.#rankCtx;
      if (!ctx) engineFault("select._score requires orderBy._rank.");
      return this.#qcol(ctx.winAlias, "_score");
    }
    if (field.kind === "distance") {
      const physical = this.#ph(projection.model, field.field);
      const exactExpr = this.distanceExpression(
        this.#operand(projection.model, field.field, alias),
        physical.scalar,
        physical.state,
        field.field,
        field.specification,
        "select"
      );
      if (field.fromRank && this.#rankCtx?.vectorArmAlias) {
        return this.#ex.coalesce(
          this.#qcol(this.#rankCtx.vectorArmAlias, "_d"),
          exactExpr
        );
      }
      return exactExpr;
    }
    if (field.kind === "relevance") {
      const rel = field.specification;
      const fields = rel.fields as string[];
      const ft = this.#fulltext("select._relevance");
      const zeroFloat = this.#cast(this.#val(0), "float");
      if (
        field.fromRank &&
        this.#rankCtx?.relevanceArmAlias &&
        ft.requiresBaseTableCtid
      ) {
        return this.#ex.coalesce(
          this.#qcol(this.#rankCtx.relevanceArmAlias, "_s"),
          zeroFloat
        );
      }
      const gates: Sql[] = [];
      for (const f of fields) {
        const g = this.#fieldGate(projection.model, f, alias);
        if (g !== undefined) gates.push(g);
      }
      const scoreExpr = this.#relevanceScore(
        ft,
        projection.model,
        fields,
        alias,
        rel
      ).expr;
      const gatedFallback =
        gates.length > 0
          ? this.#when(this.#and(...gates), scoreExpr, zeroFloat)
          : scoreExpr;
      if (field.fromRank && this.#rankCtx?.relevanceArmAlias) {
        return this.#ex.coalesce(
          this.#qcol(this.#rankCtx.relevanceArmAlias, "_s"),
          gatedFallback
        );
      }
      return gatedFallback;
    }
    const resolved = this.schema.index.get(projection.model)!.get(field.name)!;
    let integrity: [string, Sql][] | undefined;
    if (field.memberships.length > 0)
      integrity = field.memberships.map((member) => [
        member.variant,
        this.#orphanedMemberships(member.edge, pa),
      ]);
    else if (resolved.edge.kind === "variantRowCarrier") {
      const edge = resolved.edge;
      const type = this.#col(
        projection.model,
        edge.storage.typeColumn.name,
        alias
      );
      const id = this.#col(projection.model, edge.storage.idColumn.name, alias);
      const empty = slotMayBeEmpty(resolved)
        ? this.#and(this.#isNull(type), this.#isNull(id))
        : this.#false;
      const valid = this.#and(
        this.#isNotNull(id),
        this.#or(
          ...edge.members.map((member) =>
            this.#eq(type, this.#val(member.entry.storedValue))
          )
        )
      );
      integrity = [
        [
          "$storage",
          this.#when(this.#or(empty, valid), this.#val(0), this.#val(1)),
        ],
      ];
    }
    return this.#object([
      ...field.arms.map((arm): [string, Sql] => {
        const row = this.#lowerRelationProjection(arm, pa);
        const claim = field.many
          ? undefined
          : this.#parentClaimsArm(arm.edge, pa);
        return [
          arm.variant,
          this.#document(
            claim
              ? this.#when(
                  claim,
                  this.#ex.coalesce(row, this.#missingArm(arm.edge, pa)),
                  this.#null
                )
              : row
          ),
        ];
      }),
      ...(integrity
        ? [
            [
              POLYMORPHIC_COLLECTION_ORPHANS_KEY,
              this.#document(this.#js.objectFromColumns(integrity)),
            ] as [string, Sql],
          ]
        : []),
    ]);
  }
  #lowerProjectionField(
    projection: PreparedProjection,
    field: PreparedProjectionField,
    alias?: string,
    visible = false
  ): Sql {
    if (field.kind === "scalar")
      return this.pC(projection.model, field.name, alias);
    if (field.kind === "document") return this.#colRef(field.name, alias);
    if (field.kind === "sentinel")
      return this.#cast(this.#literal(1), "integer");
    if (field.kind === "evidence" || field.kind === "gate")
      return this.domain!.project!.lower(
        this,
        projection.model,
        field,
        alias,
        visible
      );
    const pa = alias ?? "";
    if (field.kind === "relation")
      return this.#duplicateMembershipGuard(
        field.edge,
        pa,
        field.recurrence
          ? this.#lateralScope(false, () =>
              this.#lowerRecursiveRelationProjection(
                field,
                field.recurrence!,
                pa
              )
            )[0]
          : this.#lowerRelationProjection(field, pa, true)
      );
    return this.#lateralScope(false, () =>
      this.#lowerSpecialProjectionField(projection, field, alias)
    )[0];
  }
  truth(condition: Sql | undefined): Sql {
    return condition === undefined
      ? this.#true
      : this.#when(condition, this.#true, this.#false);
  }
  #missingArm(edge: Membership, parentAlias: string): Sql {
    if (this.#dm(edge.target, "related") === undefined) return this.#cd([]);
    const target = this.#al();
    return this.#when(
      this.#op.exists(
        this.#existsCheck(
          this.#tbl(edge.target, target),
          this.#correlation(edge, parentAlias, target, false)
        )
      ),
      this.#null,
      this.#cd([])
    );
  }
  #duplicateMembershipGuard(
    edge: Membership,
    parentAlias: string,
    projected: Sql
  ): Sql {
    if (
      edge.kind !== "junction" ||
      edge.many ||
      edge.scope.edge.kind !== "variantJunctionCarrier"
    )
      return projected;
    return this.#when(
      this.#op.gt(this.#links(edge, this.#al(), parentAlias), this.#val(1)),
      this.#noDocument,
      projected
    );
  }
  #orphanedMemberships(
    edge: Extract<Membership, { kind: "junction" }>,
    parentAlias: string
  ): Sql {
    const junction = this.#al();
    const target = this.#al();
    return this.#links(
      edge,
      junction,
      parentAlias,
      this.#fl.none(
        this.#existsCheck(
          this.#tbl(edge.target, target),
          this.#side(edge, edge.targetSide, junction, target)
        )
      )
    );
  }
  #side(
    edge: Extract<Membership, { kind: "junction" }>,
    side: Extract<Membership, { kind: "junction" }>["sourceSide"],
    link: string,
    endpoint: string | Input | CarriedRow,
    bound = false
  ): Sql {
    return this.#and(
      ...this.junctionSideConditions(side, link, endpoint),
      ...(bound ? this.#linkBound(edge, link) : [])
    );
  }
  #links(
    edge: Extract<Membership, { kind: "junction" }>,
    junction: string,
    parentAlias: string,
    ...more: Sql[]
  ): Sql {
    return this.#scalar({
      columns: this.#aggCount(),
      from: this.#tableNamed(edge.table, junction),
      where: this.#and(
        ...this.junctionSideConditions(edge.sourceSide, junction, parentAlias),
        ...more
      ),
    });
  }
  #correlatedCount(
    edges: readonly Membership[],
    selector: Pick<PreparedSelector, "model" | "predicate"> | undefined,
    parentAlias: string,
    negated = false
  ): Sql {
    return edges
      .map((edge) => {
        const childAlias = this.#al();
        const filter = selector
          ? negated
            ? this.#opposite(() => this.#ls(selector, childAlias)!)
            : this.#ls(selector, childAlias)!
          : undefined;
        return this.#scalar({
          columns: this.#aggCount(),
          from: this.#tbl(edge.target, childAlias),
          where: this.#both(
            this.#correlation(edge, parentAlias, childAlias),
            filter && (negated ? this.#not(filter) : filter)
          ),
        });
      })
      .reduce((total, arm) => this.#ex.add(total, arm));
  }
  #correlatedAggregates(
    entry: PreparedRelationAggregate,
    parentAlias: string
  ): Sql {
    const target = entry.edge.target;
    const childAlias = this.#al();
    return this.#scalar({
      columns: this.#cd(this.aggCols(target, entry.selection, childAlias)),
      from: this.#tbl(target, childAlias),
      where: this.#both(
        this.#correlation(entry.edge, parentAlias, childAlias),
        entry.selector && this.#ls(entry.selector, childAlias)
      ),
    });
  }
  #lowerRelationProjection(
    relation: PreparedRelationProjection,
    alias: string,
    lateral = false
  ): Sql {
    const {
      edge,
      arguments: nested,
      projection,
      linkRow,
      linkWhere,
    } = relation;
    const childAlias = this.#rowAlias(edge.target);
    const unpaged =
      nested.take === undefined &&
      nested.skip === undefined &&
      !nested.distinct?.length;
    const unordered =
      unpaged && nested.orderBy === undefined && nested.cursor === undefined;
    const childOrdered = unpaged ? undefined : new Set<string>();
    const childProjected = unpaged ? undefined : new Set<string>();
    const outerAlias = this.#readAlias;
    const outerColumns = this.#readColumns;
    let window: Page;
    let bounded: boolean;
    let distinct: boolean;
    let gated: boolean;
    let canWrap: boolean;
    let child: Sql[];
    let laterals: Sql[];
    try {
      if (!unpaged) {
        this.#readAlias = childAlias;
        this.#readColumns = childOrdered;
      }
      window = unordered
        ? UNIQUE_PAGE
        : this.page(edge.target, nested, childAlias, "related");
      bounded = window.l !== undefined || window.f !== undefined;
      distinct = Boolean(window.d);
      gated = bounded || distinct;
      canWrap =
        !(
          linkRow ||
          (gated && window.j) ||
          this.#hasCtidRelevanceOrder(nested.orderBy)
        ) &&
        (this.#cap.joinsToOneLaterally === true || distinct);
      if (!unpaged) this.#readColumns = childProjected;
      [child, laterals] = this.#lateralScope(
        unpaged || (canWrap && gated && this.#cap.joinsToOneLaterally === true),
        () => this.lowerProjection(projection, childAlias, true)
      );
    } finally {
      this.#readAlias = outerAlias;
      this.#readColumns = outerColumns;
    }
    const [srcFrom, srcWhere, srcJoins, srcLink] = this.#memberSource(
      edge,
      alias,
      childAlias
    );
    const lowered = linkWhere && this.#ls(linkWhere, srcLink);
    const linkColumn = (index: number) => `$through_${index}`;
    if (linkRow)
      for (const [index, field] of linkRow.fields.entries())
        child.push(
          this.#named(this.pC(linkRow.model, field, srcLink), linkColumn(index))
        );
    const childWhere = this.#all([
      srcWhere,
      nested.selector && this.#ls(nested.selector, childAlias),
      lowered,
      window.c,
    ]);
    const childLimit = edge.many
      ? (window.l ?? (window.o ? this.#a.noLimitValue : undefined))
      : this.#val(1);
    const childBaseCols =
      canWrap && gated
        ? [...new Set([...childProjected!, ...childOrdered!])]
        : [];
    const wrapChild =
      canWrap &&
      gated &&
      childBaseCols.length > 0 &&
      (laterals.length > 0 ||
        ((distinct || window.s === true) &&
          projection.fields.some(isSubqueryProjectionField)));
    const childColumns = listed(child);
    const page = wrapChild
      ? this.#selectSql({
          columns: childColumns,
          from: this.#wrapPageFrom(
            this.#selectSql({
              columns: this.#baseColumns(childAlias, childBaseCols),
              from: srcFrom,
              joins: srcJoins,
              where: childWhere,
              orderBy: window.o,
              limit: childLimit,
              offset: window.f,
              ...distinctParts(window, childBaseCols),
            }),
            childAlias,
            sql`${childColumns}${sql.join(laterals, "")}${window.o ?? sql.empty}`,
            sql`${srcJoins ? sql.join(srcJoins, "") : sql.empty}${childWhere ?? sql.empty}${window.o ?? sql.empty}${window.d ?? sql.empty}`,
            childBaseCols
          ),
          joins: laterals,
          orderBy: window.o,
        })
      : this.#selectSql({
          columns: childColumns,
          from: srcFrom,
          joins: joined(srcJoins, window.j, laterals),
          where: childWhere,
          orderBy: window.o,
          limit: childLimit,
          offset: window.f,
          ...distinctParts(window, [
            ...projection.fields.map((field) => field.name),
            ...(linkRow ? linkRow.fields.map((_, i) => linkColumn(i)) : []),
          ]),
        });
    const pageAlias = this.#al();
    const object = this.#pageObject(projection, pageAlias, linkRow, linkColumn);
    const from = this.#aside(page, pageAlias);
    if (edge.many) return this.#scalar({ columns: this.#js.agg(object), from });
    const joins = lateral ? this.#laterals : undefined;
    if (joins === undefined) return this.#scalar({ columns: object, from });
    const row = this.#al();
    joins.push(
      this.#jn.lateralLeft(
        this.#selectSql({
          columns: this.#named(object, LATERAL_VALUE),
          from,
        }),
        row
      )
    );
    return this.#at(row, LATERAL_VALUE);
  }
  #pageObject(
    projection: PreparedProjection,
    pageAlias: string,
    linkRow: PreparedRelationProjection["linkRow"],
    linkColumn: (index: number) => string
  ): Sql {
    const fields = projection.shape.fields;
    const names = objKeys(fields);
    const values: Sql[] = [];
    for (const field of names)
      values.push(
        this.#carriedValue(fields[field]!, this.#at(pageAlias, field))
      );
    if (linkRow) {
      names.push("$through");
      values.push(
        this.#cd(
          linkRow.fields.map((field, index): [string, Sql] => [
            field,
            this.#carriedValue(
              linkRow.shape.fields[field]!,
              this.#at(pageAlias, linkColumn(index))
            ),
          ])
        )
      );
    }
    for (const gate of projection.shape.gates ?? NO_GATES) {
      names.push(gate);
      values.push(this.#at(pageAlias, gate));
    }
    return this.#arrDocs
      ? this.#jArr(values)
      : this.#object(
          names.map((name, index): [string, Sql] => [name, values[index]!])
        );
  }

  #recursiveIdentity(model: AnyModel, key: readonly Sql[]): Sql {
    return this.#jArr(
      this.#ks(model).map((field, index) => {
        const leaf = this.#lf(model, field);
        return this.#carriedValue(
          leaf,
          transportedIdentifier(this.#a, leaf.id, key[index]!, leaf.nullable)
        );
      })
    );
  }

  #rowKey(model: AnyModel, alias: string): Sql[] {
    return this.#ks(model).map((field) => this.#col(model, field, alias));
  }
  #sr(model: AnyModel, alias: string, carried: readonly Sql[]): Sql {
    return this.#and(
      ...this.#rowKey(model, alias).map((column, index) =>
        this.#eq(column, carried[index]!)
      )
    );
  }
  sameRow(model: AnyModel, alias: string, carried: readonly Sql[]): Sql {
    return this.#sr(model, alias, carried);
  }

  #step(
    edge: Membership,
    current: string | CarriedRow,
    next: string,
    scoped = true
  ): Sql {
    if (edge.kind !== "junction")
      return this.#inner(
        this.#tbl(edge.target, next),
        this.#correlation(edge, current, next, scoped)
      );
    const link = this.#al();
    return sql`${this.#inner(
      this.#tableNamed(edge.table, link),
      this.#side(edge, edge.sourceSide, link, current, true)
    )} ${this.#junctionTarget(edge, link, next)}`;
  }
  #memberSource(
    edge: Membership,
    parent: string,
    child: string
  ): [from: Sql, where: Sql, joins?: Sql[], link?: string] {
    if (edge.kind !== "junction")
      return [
        this.#attached(edge.target, child),
        this.#correlation(edge, parent, child),
      ];
    const link = this.#al();
    return [
      this.#tableNamed(edge.table, link),
      this.#side(edge, edge.sourceSide, link, parent),
      [this.#junctionTarget(edge, link, child)],
      link,
    ];
  }
  #junctionTarget(
    edge: Extract<Membership, { kind: "junction" }>,
    link: string,
    next: string
  ): Sql {
    return this.#inner(
      this.#tbl(edge.target, next),
      this.#related(edge, next, this.#side(edge, edge.targetSide, link, next))
    );
  }

  walk(
    edge: Membership,
    parentAlias: string,
    start:
      | Closure
      | {
          readonly depth: number | false;
          readonly edges: true;
          readonly selector?: Pick<PreparedSelector, "model" | "predicate">;
        },
    scoped = true
  ) {
    const model = edge.target;
    const keys = this.#ks(model);
    const scope = this.#al();
    const pfx = `__${scope}_`;
    const cteName = `${pfx}recursive`;
    const { depth } = start;
    const edges = "edges" in start;
    const cols = (tag: string, n = keys.length) =>
      Array.from({ length: n }, (_, i) => `${pfx}${tag}_${i}`);
    const parentColumns = edges ? cols("parent") : [];
    const childColumns = cols("child");
    const depthColumn = `${pfx}depth`;
    const selector = edges ? start.selector : undefined;
    const hop = (value: Sql) =>
      depth === false ? [] : [this.#named(value, depthColumn)];
    const reached = (alias: string) =>
      selector ? [this.#ls(selector, alias)!] : [];

    const self = !edges && start.self;
    const carries =
      this.shBodies &&
      (!self ||
        this.#rows.get(parentAlias) === model ||
        hopFieldsOf(edge).every((field) => keys.includes(field)));
    const hopFields = carries
      ? hopFieldsOf(edge).filter((field) => !keys.includes(field))
      : [];
    const hopColumns = cols("hop", hopFields.length);
    const row = (alias: string) => [
      ...this.#aliased(childColumns, this.#rowKey(model, alias)),
      ...this.#aliased(
        hopColumns,
        hopFields.map((field) => this.#col(model, field, alias))
      ),
    ];
    const anchorChild = this.#al();
    const firstHop = this.#selectSql({
      columns: listed([
        ...this.#aliased(parentColumns, this.#rowKey(model, parentAlias)),
        ...row(anchorChild),
        ...hop(this.#int(1)),
      ]),
      from: this.#tbl(model, anchorChild),
      where: this.#and(
        this.#correlation(edge, parentAlias, anchorChild, scoped),
        ...reached(anchorChild)
      ),
    });
    const seed = self ? this.#al() : undefined;
    const anchor = seed
      ? this.#selectSql({
          columns: listed(
            this.#co(seed, [
              ...childColumns,
              ...hopColumns,
              ...(depth === false ? [] : [depthColumn]),
            ])
          ),
          from: this.#aside(
            this.#a.setOperations.union(
              this.#selClause(
                listed([...row(parentAlias), ...hop(this.#int(0))])
              ),
              firstHop
            ),
            seed
          ),
        })
      : firstHop;

    const walk = this.#al();
    const carried = (column: string) => this.#at(walk, column);
    let current: string | CarriedRow;
    let reread: Sql | undefined;
    if (carries)
      current = (field) =>
        carried(
          keys.includes(field)
            ? childColumns[keys.indexOf(field)]!
            : hopColumns[hopFields.indexOf(field)]!
        );
    else {
      current = this.#al();
      reread = this.#inner(
        this.#tbl(model, current),
        this.#sr(model, current, childColumns.map(carried))
      );
    }
    const next = this.#al();
    const recursive = this.#selectSql({
      columns: listed([
        ...this.#aliased(parentColumns, childColumns.map(carried)),
        ...row(next),
        ...hop(this.#ex.add(carried(depthColumn), this.#val(1))),
      ]),
      from: sql.join(
        [
          this.#aliasedIdent(cteName, walk),
          ...(reread ? [reread] : []),
          this.#step(edge, current, next, scoped),
        ],
        " "
      ),
      where: this.#all([
        ...(depth === false
          ? []
          : [this.#op.lt(carried(depthColumn), this.#val(depth))]),
        ...reached(next),
      ]),
    });
    return {
      cte: this.#a.cte.recursive(cteName, anchor, recursive, "distinct"),
      cteName,
      scope,
      walk,
      parentColumns,
      childColumns,
      depthColumn,
    };
  }
  #when(when: Sql, then: Sql, otherwise: Sql): Sql {
    return this.#ex.caseWhen([{ when, then }], otherwise);
  }
  #selectSql(parts: QueryParts): Sql {
    return assembleAdapterSelect(this.#a, parts);
  }
  #aliasedIdent(name: string, alias: string): Sql {
    return this.#named(this.#escaped(name), alias);
  }
  #int(value: number): Sql {
    return this.#cast(this.#val(value), "integer");
  }
  #scalar(parts: QueryParts): Sql {
    return this.#sq.scalar(this.#selectSql(parts));
  }
  #all(conditions: readonly (Sql | false | undefined)[]): Sql | undefined {
    const out = conditions.filter((x): x is Sql => Boolean(x));
    return out.length === 0 ? undefined : this.#and(...out);
  }
  #aliased(names: readonly string[], expressions: readonly Sql[]): Sql[] {
    return names.map((name, index) => this.#named(expressions[index]!, name));
  }

  #lowerRecursiveRelationProjection(
    relation: PreparedRelationProjection,
    recurrence: NormalizedRecurrence,
    parentAlias: string
  ): Sql {
    const model = relation.edge.target;
    const {
      cte,
      cteName,
      scope,
      walk,
      parentColumns,
      childColumns,
      depthColumn,
    } = this.walk(relation.edge, parentAlias, {
      depth: recurrence.depth,
      edges: true,
      selector: relation.arguments.selector,
    });
    const wChild = this.#co(walk, childColumns);
    const C = RECURSIVE_CARRIER;
    const idOf = (k: readonly Sql[]) => this.#recursiveIdentity(model, k);
    const ids = this.#al();
    const idColumns = childColumns.map((_, i) => `__${scope}_id_${i}`);
    const tag = (s: string) => `__${scope}_${s}`;
    const distinctIds = this.#selectSql({
      distinct: listed(wChild),
      distinctColumnAliases: idColumns,
      columns: listed(this.#aliased(idColumns, wChild)),
      from: this.#aliasedIdent(cteName, walk),
    });
    const node = this.#rowAlias(model);
    const nodeShape = relation.projection.shape;
    const lowered = new Map(
      relation.projection.fields.map((field) => [field.name, field])
    );
    const nodeCarrier = this.#object([
      [C.k, idOf(this.#rowKey(model, node))],
      [
        C.w,
        this.#cd(
          [...objKeys(nodeShape.fields), ...(nodeShape.gates ?? NO_GATES)].map(
            (name): [string, Sql] => [
              name,
              this.#carriedValue(
                nodeShape.fields[name] ?? BOOLEAN_LEAF,
                this.#lowerProjectionField(
                  relation.projection,
                  lowered.get(name)!,
                  node,
                  true
                )
              ),
            ]
          )
        ),
      ],
    ]);
    const idTable = this.#aside(distinctIds, ids);
    const table = this.#tbl(model, node);
    const sameNode = this.#sr(model, node, this.#co(ids, idColumns));
    const byKey =
      recurrence.fewRows &&
      this.#cap.readsNodesByKey &&
      this.#document(
        this.#scalar({ columns: nodeCarrier, from: table, where: sameNode })
      );
    const nodes = this.#scalar({
      columns: this.#js.agg(byKey || nodeCarrier),
      from: byKey ? idTable : sql`${idTable} ${this.#inner(table, sameNode)}`,
    });

    const edgeWalk = this.#al();
    const edgeChild = this.#al();
    const eParent = this.#co(edgeWalk, parentColumns);
    const eChild = this.#co(edgeWalk, childColumns);
    const edgeCarrierName = tag("edge");
    const edgePairs: [string, Sql][] = [
      [C.p, idOf(eParent)],
      [C.c, idOf(eChild)],
    ];
    if (recurrence.depth !== false)
      edgePairs.push([C.d, this.#at(edgeWalk, depthColumn)]);
    const keys = this.#ks(model);
    const order = this.#completeOrder(
      model,
      this.#orderTerms(model, relation.arguments.orderBy, edgeChild),
      edgeChild
    );
    const keyed = order.map((term) =>
      term.f === undefined || this.#gatedHere(model, term.f)
        ? -1
        : keys.indexOf(term.f)
    );
    const joins = keyed.includes(-1);
    const siblingOrder = this.lowerOrder(
      joins
        ? order
        : order.map((term, index) => ({
            ...term,
            e: eChild[keyed[index]!]!,
          }))
    );
    const walked = this.#aliasedIdent(cteName, edgeWalk);
    const edgePage = this.#selectSql({
      columns: this.#named(this.#object(edgePairs), edgeCarrierName),
      from: joins
        ? sql`${walked} ${this.#inner(
            this.#tbl(model, edgeChild),
            this.#sr(model, edgeChild, eChild)
          )}`
        : walked,
      orderBy: listed([
        ...eParent.map((c) => this.#ob.asc(c)),
        ...(siblingOrder ? [siblingOrder] : []),
      ]),
      limit: this.#a.noLimitValue,
    });
    const edgePageAlias = this.#al();
    const edges = this.#scalar({
      columns: this.#js.agg(
        this.#document(this.#at(edgePageAlias, edgeCarrierName))
      ),
      from: this.#aside(edgePage, edgePageAlias),
    });

    const carrier = (nodeFacts: Sql, edgeFacts: Sql) =>
      this.#object([
        [C.r, idOf(this.#rowKey(model, parentAlias))],
        [C.n, this.#document(nodeFacts)],
        [C.e, this.#document(edgeFacts)],
      ]);
    const cteSel = (body: Sql) => sql`${cte} ${this.#selClause(body)}`;
    if (!this.#cap.supportsLateralJoins)
      return this.#sq.scalar(cteSel(carrier(nodes, edges)));
    const one = this.#al();
    const facts = this.#al();
    const nf = tag("nodes");
    const ef = tag("edges");
    return this.#scalar({
      columns: carrier(this.#at(facts, nf), this.#at(facts, ef)),
      from: this.#aside(this.#selClause(sql`1`), one),
      joins: [
        this.#jn.lateral(
          cteSel(listed([this.#named(nodes, nf), this.#named(edges, ef)])),
          facts
        ),
      ],
    });
  }
  grouped(model: AnyModel, args: Arguments): Query {
    const alias = this.rootAlias();
    const by = args.by!.map(groupedColumn);
    const grouped: ReadonlySet<string> = new Set(by.map(({ field }) => field));
    const stepped = by.some(({ step }) => step !== undefined);
    if (stepped && !this.#a.period) throw timeStepUnsupported();
    const masked = this.domain?.project?.window(this, model, args.where);
    let window = masked;
    let periods: Map<string, string> | undefined;
    if (stepped) {
      const inner = this.#al();
      periods = new Map();
      const columns = this.schema
        .storedFields(model)
        .map((field) =>
          this.#named(this.#col(model, field, inner), this.#cn(model, field))
        );
      for (const { field, step } of by) {
        if (step === undefined) continue;
        const name = periodColumnKey(periods.size);
        periods.set(field, name);
        const { scalar } = this.#ph(model, field);
        const state = scalar["~"].state;
        columns.push(
          this.#named(
            this.#a.period!.of(
              this.#col(model, field, inner),
              step,
              {
                date: state.type === "date",
                withTimezone: state.withTimezone === true,
                nativeType: this.natType(scalar),
              },
              args.timeZone ?? "UTC"
            ),
            name
          )
        );
      }
      window = this.#selectSql({
        columns: listed(columns),
        from: masked ? this.#aside(masked, inner) : this.#tbl(model, inner),
        where: masked ? undefined : this.lowerWhere(model, args.where, inner),
      });
    }
    const lower = () =>
      this.#grouped(model, args, alias, by, grouped, periods, {
        from: window ? this.#aside(window, alias) : this.#tbl(model, alias),
        where: window ? undefined : this.lowerWhere(model, args.where, alias),
      });
    return masked ? this.#overMasked(lower) : lower();
  }
  #grouped(
    model: AnyModel,
    args: Arguments,
    alias: string,
    by: readonly GroupedColumn[],
    grouped: ReadonlySet<string>,
    periods: ReadonlyMap<string, string> | undefined,
    rows: { readonly from: Sql; readonly where?: Sql }
  ): Query {
    const [, aggShape, aggCols] = this.#prepareAggregates(model, args);
    const fields: Record<string, Shape | Leaf> = {};
    const key = (field: string): Sql => {
      const period = periods?.get(field);
      return period === undefined
        ? this.#col(model, field, alias)
        : this.#at(alias, period);
    };
    const columns: Sql[] = by.map(({ field, step }) => {
      const declared = this.#lf(model, field);
      const leaf: Leaf =
        step === undefined
          ? declared
          : {
              kind: "scalar",
              type: "date",
              nullable: declared.nullable,
              period: true,
            };
      fields[field] = this.#gatedHere(model, field)
        ? { ...leaf, nullable: true }
        : leaf;
      return this.#named(
        step === undefined
          ? this.pC(model, field, alias)
          : this.#a.period!.text(key(field)),
        this.projectAlias(field)
      );
    });
    for (const [name, expression] of aggCols(alias)) {
      fields[name] = aggShape[name]!;
      columns.push(this.#named(expression, this.projectAlias(name)));
    }
    return {
      sql: this.#selectSql({
        columns: listed(columns),
        from: rows.from,
        where: rows.where,
        groupBy: listed(by.map(({ field }) => key(field))),
        having: args.having
          ? this.lowerPredicate(
              this.#prepareHaving(model, args.having as Input),
              alias
            )
          : undefined,
        orderBy: this.lowerOrder(
          this.grpOrd(model, args.orderBy, alias, grouped, periods)
        ),
        limit: args.take === undefined ? undefined : this.#val(args.take),
        offset: args.skip === undefined ? undefined : this.#val(args.skip),
      }),
      shape: { kind: "object", fields },
    };
  }
  #prepareHaving(model: AnyModel, having: Input): PreparedPredicate {
    return conjunction(
      objEntries(having).flatMap(([key, value]) => {
        if (value === undefined) return [];
        if (this.comb(model, key))
          return [
            this.combine(
              key,
              entries(value).map((clause) =>
                this.#prepareHaving(model, clause as Input)
              )
            ),
          ];
        const scalar = this.#sc(model, key);
        const filter = value as Input;
        const aggregated = AGGREGATES.filter(
          (name) => filter[name] !== undefined
        );
        return aggregated.length === 0
          ? [this.prepOps({ kind: "column", scalar }, value)]
          : aggregated.map((aggregate) =>
              this.prepOps(
                { kind: "aggregate", aggregate, scalar },
                filter[aggregate]
              )
            );
      })
    );
  }
  protected grpOrd(
    model: AnyModel,
    input: Arguments["orderBy"],
    alias: string,
    grouped: ReadonlySet<string>,
    periods: ReadonlyMap<string, string> | undefined
  ): OrderTerm[] {
    const term = (name: string, direction: unknown): OrderTerm => {
      const ordered = this.#orderTerm(model, name, direction, alias);
      const period = periods?.get(name);
      return period === undefined
        ? ordered
        : { ...ordered, e: this.#at(alias, period) };
    };
    const terms = entries(input ?? {}).flatMap((order) =>
      objEntries(order).flatMap(([name, direction]) => {
        if (direction === undefined) return [];
        if (!isAggregate(name)) return [term(name, direction)];
        return objEntries(direction as Input).flatMap(([field, sort]) => {
          const scalar = field === "_all" ? undefined : this.#sc(model, field);
          const split =
            name === "_sum" &&
            this.#splitSumSql(scalar!, this.#preparedColumn(scalar!, alias));
          return (
            split
              ? split.order
              : [this.#aggregateExpression(name, scalar, alias)]
          ).map((key) => sortKey(key, sort === "desc", undefined, false));
        });
      })
    );
    const ordered = new Set(terms.map((term) => term.f));
    for (const field of grouped)
      if (!ordered.has(field)) terms.push(term(field, "asc"));
    return terms;
  }
}
