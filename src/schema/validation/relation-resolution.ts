/**
 * The one schema-wide relation topology owner (plan §6).
 *
 * A declaration states two facts: the slot cardinality its factory was spelled
 * with, and the target domain its argument names. Everything else about an edge
 * — who its partner is, which endpoint owns the foreign key, whether storage is
 * a row reference or a junction, whether that storage is unique, whether a
 * singular slot may be empty — is derived HERE, once per schema, from the whole
 * graph. Nothing downstream rescans for an inverse.
 *
 * The gate publishes a complete trusted index or a list of
 * `SchemaValidationIssue`s. There is no partial index and no `unresolved` arm: a
 * consumer holding an index holds a graph whose every physical fact the FK,
 * variant-storage and junction subowners invoked here have already proven.
 *
 * PAIRING IS A GRAPH, NOT A LADDER. Candidates are collected structurally, then
 * partitioned by the exact relation-name claim, then counted. No candidate wins
 * by being ordinary, variant, first, or sole.
 */

import { isRecord } from "../../validation/value-guards";
import { findReferenceableKey, getModelKeyCatalog, type Model } from "../model";
import { mapGet, own, pushMap, stateOf } from "../record";
import {
  type JunctionOverrideView,
  JunctionPhysicalNameError,
  resolveOrdinaryJunctionNames,
} from "../relation/helpers";
import {
  type DeclaredJunctionSideInput,
  type ResolvedJunctionTopology,
  resolveDeclaredJunctionTopology,
  resolveJunctionTopology,
} from "../relation/junction-topology";
import type { PolymorphicStorageColumn } from "../relation/polymorphic";
import type {
  AnyRelation,
  JunctionReferentialAction,
  JunctionSideActions,
  ReferentialAction,
  RelationCardinality,
  RelationSlot,
  RelationState,
  VariantManyEntry,
  VariantOneEntry,
} from "../relation/types";
import type { Scalar } from "../scalars/base";
import { type ViewFacts, viewFacts, viewTable } from "../view/facts";
import { err, relErr, thrownAsError } from "./error";
import { deriveIdDomains } from "./id-domains";
import { checkStoredReference } from "./rules/fk";
import {
  checkJunctionModel,
  type JunctionModelContext,
} from "./rules/junction-model";
import { getScalars } from "./rules/model-members";
import {
  checkVariantMemberJunctions,
  checkVariantRowStorage,
  collectReservedPhysicalNames,
  planVariantMemberNames,
  type StoredReferenceFact,
  type VariantMemberInput,
  variantRowIndexName,
} from "./rules/polymorphic";
import type { Schema, SchemaValidationIssue, ValidationContext } from "./types";

// =============================================================================
// TRUSTED FORMS (§6.6)
// =============================================================================

export type ResolvedVariantRowStorage = {
  readonly typeColumn: PolymorphicStorageColumn;
  readonly idColumn: PolymorphicStorageColumn;
  readonly indexName: string;
};

/** The exact normalized entry, narrowed to what physical storage may read. */
export type ResolvedVariantStorageIdentity = {
  readonly storedValue: string;
};

export type ResolvedVariantRowMember = {
  readonly variant: string;
  readonly entry: ResolvedVariantStorageIdentity;
  readonly targetModel: Model<any>;
  readonly referencedField: string;
  readonly inverse?: RelationSlot;
};

export type ResolvedVariantJunctionMember = {
  readonly variant: string;
  readonly entry: ResolvedVariantStorageIdentity;
  readonly inverse?: RelationSlot;
  /** A singular bound inverse makes this member's target side unique. */
  readonly uniqueTarget: boolean;
  readonly topology: ResolvedJunctionTopology;
};

export type ResolvedStoredReference = {
  readonly members: readonly [
    {
      readonly foreignField: string;
      readonly referencedField: string;
    },
    ...{
      readonly foreignField: string;
      readonly referencedField: string;
    }[],
  ];
  readonly onDelete?: ReferentialAction;
  readonly onUpdate?: ReferentialAction;
};

export type ResolvedRelationEdge =
  | {
      readonly kind: "foreignKey";
      readonly endpoints: readonly [RelationSlot, RelationSlot];
      readonly owner: RelationSlot;
      readonly reference: ResolvedStoredReference;
      readonly unique: boolean;
      /**
       * A declared junction's side with no inverse of its own: the other
       * endpoint is the collection that hops through it, not a pair of this
       * edge, and that slot still resolves to the junction.
       */
      readonly junctionSide?: true;
    }
  | {
      readonly kind: "junction";
      readonly endpoints: readonly [RelationSlot, RelationSlot];
      /** Each side's foreign-key actions travel on that side. */
      readonly topology: ResolvedJunctionTopology;
    }
  | {
      readonly kind: "variantRowCarrier";
      readonly carrier: RelationSlot;
      readonly members: readonly [
        ResolvedVariantRowMember,
        ...ResolvedVariantRowMember[],
      ];
      readonly uniqueTarget: boolean;
      readonly storage: ResolvedVariantRowStorage;
    }
  | {
      readonly kind: "variantJunctionCarrier";
      readonly carrier: RelationSlot;
      readonly members: readonly [
        ResolvedVariantJunctionMember,
        ...ResolvedVariantJunctionMember[],
      ];
    };

export type ResolvedVariantRowEdge = Extract<
  ResolvedRelationEdge,
  { readonly kind: "variantRowCarrier" }
>;

export type ResolvedVariantJunctionEdge = Extract<
  ResolvedRelationEdge,
  { readonly kind: "variantJunctionCarrier" }
>;

export type ResolvedVariantEdge =
  | ResolvedVariantRowEdge
  | ResolvedVariantJunctionEdge;

/** The two model-target edge forms, the only ones an ordinary slot resolves to. */
export type ResolvedOrdinaryEdge = Exclude<
  ResolvedRelationEdge,
  ResolvedVariantEdge
>;

export type ResolvedSlot =
  | {
      readonly slot: RelationSlot;
      readonly edge: Exclude<ResolvedRelationEdge, ResolvedVariantEdge>;
      readonly member?: never;
    }
  | {
      /** The public carrier slot spans the edge's complete member collection. */
      readonly slot: RelationSlot;
      readonly edge: ResolvedVariantEdge;
      readonly member?: never;
    }
  | {
      /** An ordinary inverse is a view of exactly one existing member record. */
      readonly slot: RelationSlot;
      readonly edge: ResolvedVariantRowEdge;
      readonly member: ResolvedVariantRowEdge["members"][number];
    }
  | {
      readonly slot: RelationSlot;
      readonly edge: ResolvedVariantJunctionEdge;
      readonly member: ResolvedVariantJunctionEdge["members"][number];
    };

export type ResolvedRelationIndex = ReadonlyMap<
  Model<any>,
  ReadonlyMap<string, ResolvedSlot>
>;

/**
 * The trusted index XOR the reasons there is none.
 *
 * `issues` is present on BOTH arms and means the same thing on each: everything
 * the gate has to say about this schema. On the successful arm it can only hold
 * WARNINGS — one error is what makes the arm unsuccessful — and dropping them
 * there would silently lose every advisory the subowners produce about a schema
 * that happens to be valid, which is most of them.
 */
export type RelationResolution =
  | {
      readonly ok: true;
      readonly index: ResolvedRelationIndex;
      readonly issues: readonly SchemaValidationIssue[];
    }
  | {
      readonly ok: false;
      readonly issues: readonly SchemaValidationIssue[];
      readonly cause?: Error;
    };

/**
 * The ON DELETE action a stored reference's constraint carries: the declared
 * one, else Prisma's default — SET NULL when every local member is nullable,
 * RESTRICT otherwise. TOTAL nullability, not the nullable subset the write side
 * clears: one referential action governs the whole constraint. The migration
 * serializer spells the constraint from this answer and the engine reads it to
 * know which deletes the database refuses, so the two cannot disagree.
 */
const isNull = (s: Scalar | undefined): boolean =>
  s !== undefined && stateOf(s).nullable === true;

const sameSlot = (a: RelationSlot, b: RelationSlot): boolean =>
  a.source === b.source && a.field === b.field;

export function foreignKeyOnDelete(
  edge: Extract<ResolvedRelationEdge, { readonly kind: "foreignKey" }>
): ReferentialAction {
  if (edge.reference.onDelete !== undefined) return edge.reference.onDelete;
  const scalars = stateOf(edge.owner.source).scalars;
  return edge.reference.members.every((m) => isNull(scalars[m.foreignField]))
    ? "setNull"
    : "restrict";
}

/** A junction side's ON DELETE action: the declared one, else CASCADE (Prisma parity). */
export function junctionOnDelete(
  side: Pick<ResolvedJunctionTopology["source"], "onDelete">
): ReferentialAction {
  return side.onDelete ?? "cascade";
}

/**
 * Stable unique edge enumeration, derived from the index rather than stored
 * beside it. Walk named schema/model/field order and yield an edge only at its
 * canonical anchor — a foreign key at its owner, a junction at `endpoints[0]`,
 * either variant family at its carrier — so carrier storage keeps its
 * historical serializer position even when an inverse model sorts earlier.
 */
export function* resolvedEdges(
  index: ResolvedRelationIndex
): Generator<ResolvedRelationEdge> {
  for (const [model, slots] of index) {
    for (const [field, resolved] of slots) {
      if (resolved.member) continue;
      const edge = resolved.edge;
      const anchor =
        edge.kind === "foreignKey"
          ? edge.owner
          : edge.kind === "junction"
            ? edge.endpoints[0]
            : edge.carrier;
      if (anchor.source === model && anchor.field === field) yield edge;
    }
  }
}

// =============================================================================
// CONTEXTUAL GRAPH NODES
// =============================================================================

interface RegisteredModel {
  readonly m: Model<any>;
  readonly n: string;
}

interface SlotNode {
  readonly s: RelationSlot;
  readonly x: Model<any>;
  readonly m: string;
  readonly f: string;
  readonly t: RelationState;
  readonly r: AnyRelation;
}

/** An ordinary slot, or one variant of a carrier: the two pairable things. */
interface Endpoint {
  readonly n: SlotNode;
  readonly v: string | undefined;
  readonly t: Model<any>;
  readonly tn: string;
  readonly nm: string | undefined;
  readonly c: RelationCardinality;
  readonly o: number;
}

type VariantMember = Endpoint & { readonly v: string };

const isVariant = (ep: Endpoint): ep is VariantMember => ep.v !== undefined;

/** Paired partner endpoint, or 0 = missing, 1 = nameMismatch, 2 = ambiguous. */
type Verdict = Endpoint | 0 | 1 | 2;

type VariantMapEntry = VariantOneEntry | VariantManyEntry;

const pairedOf = (
  verdicts: ReadonlyMap<Endpoint, Verdict>,
  ep: Endpoint
): Endpoint | undefined => {
  const v = verdicts.get(ep);
  return typeof v === "object" ? v : undefined;
};

// =============================================================================
// THE GATE
// =============================================================================

export function resolveSchemaRelations(
  schema: Schema,
  context: ValidationContext,
  checked = false
): RelationResolution {
  const issues: SchemaValidationIssue[] = [];
  const byIdentity = new Map<unknown, RegisteredModel>();
  for (const [n, m] of schema) {
    byIdentity.set(m, { m, n });
    if (
      stateOf(m).readOnly &&
      m["~"].relationNames.length &&
      !getModelKeyCatalog(m).rowKey
    )
      issues.push(
        err(
          "M009",
          `Read-only model '${n}' needs a primary key for relations`,
          { model: n }
        )
      );
  }

  const nodes = collectSlotNodes(schema);
  const [endpoints, targetCause] = settleTargets(nodes, byIdentity, issues);
  if (targetCause) return { ok: false, issues, cause: targetCause };

  const byHolder = new Map<Model<any>, Endpoint[]>();
  for (const ep of endpoints) pushMap(byHolder, ep.n.x, ep);

  const structural = new Map<Endpoint, Endpoint[]>();
  const verdicts = new Map<Endpoint, Verdict>();
  for (const ep of endpoints) {
    const candidates = (byHolder.get(ep.t) ?? []).filter(
      (c) =>
        c.t === ep.n.x &&
        c.n !== ep.n &&
        !(c.v !== undefined && ep.v !== undefined)
    );
    structural.set(ep, candidates);
    const exact = matching(ep, candidates);
    verdicts.set(
      ep,
      exact.length === 1
        ? exact[0]!
        : exact.length > 1
          ? 2
          : candidates.length === 0 || ep.v !== undefined
            ? 0
            : 1
    );
  }

  const [jmPairs, jmSides, jmCause] = settleJunctionModels(
    endpoints,
    byHolder,
    structural,
    verdicts,
    byIdentity,
    issues
  );
  if (jmCause) return { ok: false, issues, cause: jmCause };

  reportPairingIssues(endpoints, structural, verdicts, issues, jmSides);

  const pub: Publication = {
    e: [],
    s: [],
    r: [],
    jt: new Map(),
    jn: [],
    js: jmSides,
    i: issues,
  };

  for (const ep of endpoints) {
    const partner = pairedOf(verdicts, ep);
    if (
      !partner ||
      ep.v !== undefined ||
      partner.v !== undefined ||
      !pairedOf(verdicts, partner) ||
      ep.o > partner.o
    )
      continue;
    const edge = resolveOrdinaryPair(ep, partner, pub);
    if (!edge) continue;
    pub.e.push(edge);
    pub.s.push({ slot: ep.n.s, edge }, { slot: partner.n.s, edge });
  }
  for (const pair of jmPairs.values()) resolveModelJunction(pair, pub);
  reportJunctionTableClaims(pub, context, checked);
  if (!checked) reportRequiredCycles(pub, byIdentity);

  resolveCarriers(schema, context, nodes, endpoints, verdicts, pub);

  if (issues.some((entry) => entry.severity === "error")) {
    return { ok: false, issues };
  }
  const index = buildIndex(schema, pub.s);
  const identifiers = deriveIdDomains(index, context);
  if (identifiers.issues.length > 0) {
    return { ok: false, issues: [...issues, ...identifiers.issues] };
  }
  return { ok: true, index, issues };
}

interface Publication {
  readonly e: ResolvedRelationEdge[];
  readonly s: ResolvedSlot[];
  readonly r: StoredReferenceFact[];
  readonly jt: Map<string, string[]>;
  readonly jn: string[];
  readonly js: ReadonlySet<Endpoint>;
  readonly i: SchemaValidationIssue[];
}

// =============================================================================
// SLOT NODES AND TARGET SETTLEMENT
// =============================================================================

function collectSlotNodes(models: ReadonlyMap<string, Model<any>>): SlotNode[] {
  const nodes: SlotNode[] = [];
  for (const [m, model] of models) {
    if (viewFacts(model)) continue;
    const relations: Record<string, AnyRelation> = stateOf(model).relations;
    for (const [f, r] of Object.entries(relations)) {
      nodes.push({
        s: { source: model, field: f },
        x: model,
        m,
        f,
        t: stateOf(r),
        r,
      });
    }
  }
  return nodes;
}

function settleRegistered(
  run: () => unknown,
  code: string,
  node: SlotNode,
  byIdentity: ReadonlyMap<unknown, RegisteredModel>,
  issues: SchemaValidationIssue[],
  label: string,
  unreg: string
): readonly [RegisteredModel | undefined, Error | undefined] {
  let settled: unknown;
  try {
    settled = run();
  } catch (thrown) {
    const cause = thrownAsError(thrown);
    issues.push(
      refusal(
        code,
        node,
        `${label} threw: ${cause.message}`,
        "Return registered model"
      )
    );
    return [undefined, cause];
  }
  const reg = byIdentity.get(settled);
  if (!reg) issues.push(refusal(code, node, unreg, "Register model"));
  return [reg, undefined];
}

function settleTargets(
  nodes: readonly SlotNode[],
  byIdentity: ReadonlyMap<unknown, RegisteredModel>,
  issues: SchemaValidationIssue[]
): readonly [Endpoint[], Error | undefined] {
  const endpoints: Endpoint[] = [];
  for (const node of nodes) {
    const target = node.t.target;
    const variants =
      target.kind === "model" ? [undefined] : Object.keys(target.entries);
    for (const v of variants) {
      const [reg, cause] = settleRegistered(
        () => node.r["~"].settleTarget(v),
        v === undefined ? "R006" : "P001",
        node,
        byIdentity,
        issues,
        `Target for ${v ? `variant '${v}' of ` : ""}'${node.m}.${node.f}'`,
        v === undefined
          ? `'${node.m}.${node.f}' targets unregistered model`
          : `Variant '${v}' of '${node.m}.${node.f}' unregistered`
      );
      if (cause) return [endpoints, cause];
      if (!reg) continue;
      endpoints.push({
        n: node,
        v,
        t: reg.m,
        tn: reg.n,
        nm: node.t.name,
        c: node.t.cardinality,
        o: endpoints.length,
      });
    }
  }
  return [endpoints, undefined];
}

// =============================================================================
// THE CANDIDATE GRAPH (§6.2)
// =============================================================================

function matching(ep: Endpoint, candidates: readonly Endpoint[]): Endpoint[] {
  return candidates.filter((c) => c.nm === ep.nm);
}

function reportPairingIssues(
  endpoints: readonly Endpoint[],
  structural: ReadonlyMap<Endpoint, Endpoint[]>,
  verdicts: ReadonlyMap<Endpoint, Verdict>,
  issues: SchemaValidationIssue[],
  junctionSides: ReadonlySet<Endpoint>
): void {
  for (const ep of endpoints) {
    if (junctionSides.has(ep)) continue;
    const v = verdicts.get(ep);
    if (typeof v !== "number") continue;
    const candidates = structural.get(ep)!;
    if (v === 0) {
      if (ep.v === undefined)
        issues.push(
          viewFacts(ep.t)
            ? refusal(
                "R002",
                ep.n,
                `'${path(ep)}' targets view '${ep.tn}'`,
                "Target view's source"
              )
            : refusal(
                "R002",
                ep.n,
                `'${path(ep)}' has no inverse in '${ep.tn}'`,
                `Add inverse on '${ep.tn}'`
              )
        );
    } else if (v === 2) {
      const competing = matching(ep, candidates);
      issues.push(
        refusal(
          "R009",
          ep.n,
          `${describe(ep)} has ${competing.length} inverses in '${ep.tn}'`,
          "Match .name() on each pair",
          competing.map(path)
        )
      );
    } else if (!candidates.some((c) => verdicts.get(c) === 1 && c.o < ep.o)) {
      issues.push(
        refusal(
          "R010",
          ep.n,
          `${describe(ep)} name ${ep.nm === undefined ? "none" : `'${ep.nm}'`} unmatched in '${ep.tn}'`,
          "Match .name() on both ends",
          candidates.map(path)
        )
      );
    }
  }
}

function describe(ep: Endpoint): string {
  return ep.v === undefined
    ? `'${ep.n.m}.${ep.n.f}'`
    : `Variant '${ep.v}' of '${ep.n.m}.${ep.n.f}'`;
}

function path(ep: Endpoint): string {
  return ep.v === undefined
    ? `${ep.n.m}.${ep.n.f}`
    : `${ep.n.m}.${ep.n.f}.${ep.v}`;
}

// =============================================================================
// ORDINARY TOPOLOGY (§6.3, §6.4)
// =============================================================================

function resolveOrdinaryPair(
  first: Endpoint,
  second: Endpoint,
  pub: Publication
): ResolvedOrdinaryEdge | undefined {
  const endpoints: readonly [RelationSlot, RelationSlot] = [
    first.n.s,
    second.n.s,
  ];
  if (first.c === "many" && second.c === "many") {
    return resolveJunctionEdge(first, second, endpoints, pub);
  }
  const pair = [first, second];
  const badJ = pair.find((ep) => ep.n.t.junction !== undefined);
  if (badJ) {
    pub.i.push(misplaced(badJ, "junction", "junction pairs"));
    return;
  }

  const owners = pair.filter((ep) => ep.n.t.foreignKey !== undefined);
  if (owners.length === 2) {
    pub.i.push(
      refusal(
        "CM003",
        first.n,
        `'${path(first)}' and '${path(second)}' both declare FK`,
        "Drop FK from one end",
        [path(first), path(second)]
      )
    );
    return;
  }
  const owner = owners[0];
  if (!owner) {
    const [onlyOne, alsoOne] = pair.filter((ep) => ep.c === "one");
    const req = onlyOne && !alsoOne ? onlyOne : first;
    pub.i.push(
      refusal(
        "FK004",
        req.n,
        `'${path(req)}' has no FK`,
        `Add .fields().references() on '${path(req)}'`
      )
    );
    return;
  }

  const partner = owner === first ? second : first;
  const unique = first.c === "one" && second.c === "one";
  const reference = storedReference(owner, partner, unique, pub);
  return (
    reference && {
      kind: "foreignKey",
      endpoints,
      owner: owner.n.s,
      reference,
      unique,
    }
  );
}

function storedReference(
  owner: Endpoint,
  partner: Endpoint,
  unique: boolean,
  pub: Publication
): ResolvedStoredReference | undefined {
  const fk = owner.n.t.foreignKey!;
  const [reference, refIssues] = checkStoredReference(
    owner.n.m,
    owner.n.x,
    owner.n.f,
    partner.n.m,
    partner.n.x,
    fk
  );
  pub.i.push(...refIssues);
  if (!unique && findReferenceableKey(owner.n.x, fk.fields) !== undefined) {
    pub.i.push(
      refusal(
        "FK009",
        owner.n,
        `'${path(owner)}' unique FK contradicts to-many '${path(partner)}'`,
        `Drop unique on [${fk.fields.join(", ")}] or use s.toOne`
      )
    );
    return;
  }
  if (!reference) return;
  pub.r.push({
    o: owner.n.x,
    f: reference.members.map((m) => m.foreignField),
    u: unique,
  });
  return reference;
}

function resolveJunctionEdge(
  first: Endpoint,
  second: Endpoint,
  endpoints: readonly [RelationSlot, RelationSlot],
  pub: Publication
): ResolvedOrdinaryEdge | undefined {
  const configured = [first, second].filter(
    (ep) => ep.n.t.junction !== undefined
  );
  if (configured.length === 2) {
    pub.i.push(
      refusal(
        "R011",
        first.n,
        `'${path(first)}' and '${path(second)}' both configure junction`,
        "Configure on one end",
        [path(first), path(second)]
      )
    );
    return;
  }
  const configuring = configured[0];
  if (configuring?.n.t.junction?.model !== undefined) return;
  const overrides =
    configuring === undefined
      ? undefined
      : configuring === first
        ? configuring.n.t.junction
        : mirrorOverrides(configuring.n.t.junction!);

  const rk = (ep: Endpoint) => getModelKeyCatalog(ep.n.x).rowKey?.fields ?? [];
  const sourceRowKey = rk(first);
  const targetRowKey = rk(second);
  const names = resolveOrdinaryJunctionNames({
    sourceModelName: first.n.m,
    targetModelName: second.n.m,
    sourceField: first.n.f,
    targetField: second.n.f,
    sourceRowKeyIsCompound: sourceRowKey.length > 1,
    targetRowKeyIsCompound: targetRowKey.length > 1,
    pairName: first.nm,
    overrides,
  });
  pushMap(pub.jt, names.table, `${path(first)}, ${path(second)}`);
  const sideInput = (
    ep: Endpoint,
    rowKey: readonly string[],
    token: string,
    side: "source" | "target"
  ) => ({
    model: ep.n.x,
    modelName: ep.n.m,
    rowKey,
    token,
    ...(overrides?.onDelete?.[side] && { onDelete: overrides.onDelete[side] }),
    ...(overrides?.onUpdate?.[side] && { onUpdate: overrides.onUpdate[side] }),
  });
  try {
    const topology = resolveJunctionTopology({
      table: names.table,
      source: sideInput(first, sourceRowKey, names.sourceToken, "source"),
      target: sideInput(second, targetRowKey, names.targetToken, "target"),
      pairName: first.nm,
    });
    topology.foreignKeyName("source");
    topology.foreignKeyName("target");
    pub.jn.push(names.table, topology.reverseIndexName());
    return { kind: "junction", endpoints, topology };
  } catch (error) {
    pub.i.push(
      refusal(
        error instanceof JunctionPhysicalNameError && error.kind === "collision"
          ? "JT003"
          : "JT002",
        first.n,
        thrownAsError(error).message,
        "Set .through()/.source()/.target()"
      )
    );
    return;
  }
}

/** JT001: one physical junction table belongs to exactly one resolved pair. */
function reportJunctionTableClaims(
  pub: Publication,
  context: ValidationContext,
  checked: boolean
): void {
  for (const [table, claims] of pub.jt) {
    const models = context.tableToModels.get(table);
    if (models) {
      pub.i.push(
        err(
          "JT003",
          `Junction '${table}' collides with table of ${models.join(", ")}`,
          { candidates: models, repair: "Change .through() or .map()" }
        )
      );
    }
    if (checked || claims.length < 2) continue;
    pub.i.push(
      err("JT001", `Junction '${table}' claimed by: ${claims.join("; ")}`, {
        candidates: claims,
        repair: "Use distinct .through() or .name()",
      })
    );
  }
}

function reportRequiredCycles(
  pub: Publication,
  byIdentity: ReadonlyMap<unknown, RegisteredModel>
): void {
  const graph = new Map<string, string[]>();
  for (const edge of pub.e) {
    if (edge.kind !== "foreignKey") continue;
    const {
      owner,
      endpoints: [first, second],
      reference,
    } = edge;
    const scalars = stateOf(owner.source).scalars;
    if (reference.members.some((m) => isNull(scalars[m.foreignField])))
      continue;
    const from = byIdentity.get(owner.source)?.n;
    const to = byIdentity.get((first === owner ? second : first).source)?.n;
    if (from !== undefined && to !== undefined) pushMap(graph, from, to);
  }

  const mark = new Map<string, 1 | 2>();
  const reported = new Set<string>();
  const walk = (node: string, trail: string[]): void => {
    const state = mark.get(node);
    if (state === 1) {
      const cycle = [...trail.slice(trail.indexOf(node)), node];
      const key = [...cycle].sort().join("->");
      if (reported.has(key)) return;
      reported.add(key);
      pub.i.push(
        err("CM002", `Circular required relations: ${cycle.join(" → ")}`, {
          repair: "Make one FK nullable",
        })
      );
      return;
    }
    if (state === 2) return;
    mark.set(node, 1);
    trail.push(node);
    for (const neighbor of graph.get(node) ?? []) walk(neighbor, trail);
    mark.set(node, 2);
    trail.pop();
  };
  for (const node of graph.keys()) if (!mark.has(node)) walk(node, []);
}

function mirrorOverrides(o: JunctionOverrideView): JunctionOverrideView {
  const swap = (a: JunctionSideActions | undefined) =>
    a && { source: a.target, target: a.source };
  return {
    ...(o.table !== undefined && { table: o.table }),
    ...(o.target !== undefined && { source: o.target }),
    ...(o.source !== undefined && { target: o.source }),
    ...(o.onDelete && { onDelete: swap(o.onDelete) }),
    ...(o.onUpdate && { onUpdate: swap(o.onUpdate) }),
  };
}

function refusal(
  code: string,
  at: SlotNode,
  message: string,
  repair: string,
  candidates?: readonly string[]
): SchemaValidationIssue {
  return relErr(
    code,
    at.m,
    at.f,
    message,
    repair,
    candidates && { candidates }
  );
}

function misplaced(
  ep: Endpoint,
  what: string,
  where: string
): SchemaValidationIssue {
  return refusal(
    "R012",
    ep.n,
    `${describe(ep)} cannot declare ${what} (only ${where})`,
    `Remove ${what} from '${path(ep)}'`
  );
}

// =============================================================================
// A DECLARED MODEL AS THE JUNCTION
// =============================================================================

interface ModelJunctionPair {
  readonly a: Endpoint;
  readonly b: Endpoint;
  readonly c: JunctionModelContext;
  readonly as: Endpoint;
  readonly bs: Endpoint;
}

function settleJunctionModels(
  endpoints: readonly Endpoint[],
  byHolder: ReadonlyMap<Model<any>, Endpoint[]>,
  structural: ReadonlyMap<Endpoint, Endpoint[]>,
  verdicts: ReadonlyMap<Endpoint, Verdict>,
  byIdentity: ReadonlyMap<unknown, RegisteredModel>,
  issues: SchemaValidationIssue[]
): readonly [
  ReadonlyMap<Endpoint, ModelJunctionPair>,
  ReadonlySet<Endpoint>,
  Error | undefined,
] {
  const pairs = new Map<Endpoint, ModelJunctionPair>();
  const sides = new Set<Endpoint>();
  const claims = new Map<Model<any>, string>();
  const exempt = (side: Endpoint) => {
    const v = verdicts.get(side);
    if (
      v === 0 ||
      (v === 1 &&
        structural.get(side)!.every((c) => typeof verdicts.get(c) === "object"))
    )
      sides.add(side);
  };
  for (const ep of endpoints) {
    const node = ep.n;
    if (node.t.junction?.model === undefined) continue;
    const [reg, cause] = settleRegistered(
      () => node.r["~"].settleJunctionModel!(),
      "JT004",
      node,
      byIdentity,
      issues,
      `Junction getter for '${path(ep)}'`,
      `'${path(ep)}' goes through unregistered model`
    );
    if (cause) return [pairs, sides, cause];
    if (!reg) continue;
    const held = byHolder.get(reg.m) ?? [];
    const pair = settleJunctionPair(ep, reg, held, verdicts, claims, issues);
    if (!pair) {
      for (const c of held) if (c.c === "one") exempt(c);
      continue;
    }
    pairs.set(pair.a, pair);
    exempt(pair.as);
    exempt(pair.bs);
  }
  return [pairs, sides, undefined];
}

function settleJunctionPair(
  ep: Endpoint,
  reg: RegisteredModel,
  held: readonly Endpoint[],
  verdicts: ReadonlyMap<Endpoint, Verdict>,
  claims: Map<Model<any>, string>,
  issues: SchemaValidationIssue[]
): ModelJunctionPair | undefined {
  const node = ep.n;
  const partner = pairedOf(verdicts, ep);
  if (
    !partner ||
    ep.c !== "many" ||
    partner.c !== "many" ||
    partner.v !== undefined ||
    !pairedOf(verdicts, partner) ||
    partner.n.t.junction !== undefined
  )
    return;

  const { m: model, n: modelName } = reg;
  const ctx: JunctionModelContext = {
    m: model,
    mn: modelName,
    at: path(ep),
    hn: node.m,
    hf: node.f,
  };
  const fail = (code: string, msg: string, repair: string) => {
    issues.push(relErr(code, ctx.hn, ctx.hf, msg, repair));
    return undefined;
  };
  const claimedBy = claims.get(model);
  if (claimedBy !== undefined) {
    return fail(
      "JT009",
      `'${modelName}' already junction of '${claimedBy}'`,
      "Use another junction model"
    );
  }
  claims.set(model, ctx.at);
  const relations: Record<string, AnyRelation> = stateOf(model).relations;
  if (
    Object.values(relations).some((r) => stateOf(r).target.kind === "variants")
  ) {
    return fail(
      "JT007",
      `'${modelName}' has polymorphic relation`,
      "Remove polymorphic relation"
    );
  }
  const overrides = node.t.junction!;
  const selfRelation = node.x === partner.n.x;
  const choose = (side: "source" | "target", at: Endpoint) => {
    const named = overrides[side];
    if (named !== undefined) return named;
    if (selfRelation) {
      return fail(
        "JT006",
        `Self junction '${ctx.at}' via '${modelName}' needs .${side}()`,
        "Set .source() and .target()"
      );
    }
    const aimed = held.filter((c) => c.c === "one" && c.t === at.n.x);
    return aimed.length === 1
      ? aimed[0]!.n.f
      : fail(
          "JT006",
          `'${ctx.at}' ${side}: '${modelName}' has ${aimed.length} to-one(s) to '${at.n.m}'`,
          `Set .${side}()`
        );
  };
  const sourceName = choose("source", ep);
  const targetName = choose("target", partner);
  if (sourceName === undefined || targetName === undefined) return;
  const source = settleSide(ctx, "source", sourceName, ep, held, issues);
  const target = settleSide(ctx, "target", targetName, partner, held, issues);
  if (!(source && target)) return;
  if (source === target) {
    return fail(
      "JT005",
      `'${ctx.at}' uses '${sourceName}' for both sides`,
      `Use two distinct to-ones on '${modelName}'`
    );
  }
  const firstIsDeclaring = ep.o < partner.o;
  return {
    a: firstIsDeclaring ? ep : partner,
    b: firstIsDeclaring ? partner : ep,
    c: ctx,
    as: firstIsDeclaring ? source : target,
    bs: firstIsDeclaring ? target : source,
  };
}

function settleSide(
  ctx: JunctionModelContext,
  side: "source" | "target",
  name: string,
  at: Endpoint,
  held: readonly Endpoint[],
  issues: SchemaValidationIssue[]
): Endpoint | undefined {
  const { mn, m: model } = ctx;
  const fail = (msg: string, repair: string) => {
    issues.push(relErr("JT005", ctx.hn, ctx.hf, msg, repair));
    return undefined;
  };
  const relation: AnyRelation | undefined = own(stateOf(model).relations, name);
  if (!relation) {
    return fail(
      `'${ctx.at}' ${side} '${name}' not on '${mn}'`,
      `Add to-one '${name}' or fix .${side}()`
    );
  }
  const state = stateOf(relation);
  const ep = held.find((c) => c.n.f === name);
  const label = `'${mn}.${name}' (${side} of '${ctx.at}')`;
  if (state.cardinality !== "one" || state.foreignKey === undefined) {
    return fail(
      `${label} must be to-one with FK`,
      `Add .fields().references() on '${name}'`
    );
  }
  if (!ep) return;
  if (ep.t !== at.n.x) {
    return fail(
      `${label} targets '${ep.tn}', expected '${at.n.m}'`,
      `Target '${at.n.m}' or fix .${side}()`
    );
  }
  const scalars = stateOf(model).scalars;
  const nullable = state.foreignKey.fields.filter((f) => isNull(scalars[f]));
  if (nullable.length > 0) {
    return fail(
      `${label} has nullable FK: ${nullable.join(", ")}`,
      `Make ${nullable.join(", ")} non-nullable`
    );
  }
  return ep;
}

function sideReference(
  side: Endpoint,
  hoppedFrom: Endpoint,
  pub: Publication
): ResolvedStoredReference | undefined {
  for (const edge of pub.e) {
    if (edge.kind === "foreignKey" && edge.owner === side.n.s)
      return edge.reference;
  }
  if (!pub.js.has(side)) return;
  const reference = storedReference(side, hoppedFrom, false, pub);
  if (!reference) return;
  const edge: ResolvedOrdinaryEdge = {
    kind: "foreignKey",
    endpoints: [side.n.s, hoppedFrom.n.s],
    owner: side.n.s,
    reference,
    unique: false,
    junctionSide: true,
  };
  pub.e.push(edge);
  pub.s.push({ slot: side.n.s, edge });
  return reference;
}

function resolveModelJunction(pair: ModelJunctionPair, pub: Publication): void {
  const { a: first, b: second, c: ctx } = pair;
  const { m: model, mn: modelName } = ctx;
  const r1 = sideReference(pair.as, first, pub);
  const r2 = sideReference(pair.bs, second, pub);
  if (!(r1 && r2)) return;

  const overrides = first.n.t.junction ?? second.n.t.junction!;
  if (overrides.onDelete || overrides.onUpdate) {
    pub.i.push(
      relErr(
        "JT010",
        ctx.hn,
        ctx.hf,
        `'${ctx.at}' cannot set actions; '${modelName}' owns FKs`,
        `Move actions to '${modelName}'`
      )
    );
    return;
  }

  const key = checkJunctionModel(ctx, first.n.x, r1, second.n.x, r2, pub.i);
  if (!key) return;

  const mState = stateOf(model);
  const side = (
    token: Endpoint,
    at: Endpoint,
    ref: ResolvedStoredReference
  ): DeclaredJunctionSideInput => ({
    model: at.n.x,
    modelName: at.n.m,
    token: token.n.f,
    fields: ref.members.map(
      (m) =>
        stateOf(mState.scalars[m.foreignField]!).columnName ?? m.foreignField
    ),
    rowKey: ref.members.map((m) => m.referencedField),
    onDelete: (ref.onDelete ?? "restrict") as JunctionReferentialAction,
    ...(ref.onUpdate && {
      onUpdate: ref.onUpdate as JunctionReferentialAction,
    }),
  });
  const topology = resolveDeclaredJunctionTopology({
    table: mState.tableName ?? modelName,
    source: side(pair.as, first, r1),
    target: side(pair.bs, second, r2),
    pairName: first.nm,
    declared: { model, key },
  });
  const edge: ResolvedOrdinaryEdge = {
    kind: "junction",
    endpoints: [first.n.s, second.n.s],
    topology,
  };
  pub.e.push(edge);
  pub.s.push({ slot: first.n.s, edge }, { slot: second.n.s, edge });
}

// =============================================================================
// VARIANT TOPOLOGY (§6.5)
// =============================================================================

function resolveCarriers(
  schema: Schema,
  context: ValidationContext,
  nodes: readonly SlotNode[],
  endpoints: readonly Endpoint[],
  verdicts: ReadonlyMap<Endpoint, Verdict>,
  pub: Publication
): void {
  const carriers = new Map<
    SlotNode,
    readonly [Readonly<Record<string, VariantMapEntry>>, VariantMember[]]
  >();
  for (const node of nodes) {
    if (node.t.target.kind === "variants")
      carriers.set(node, [node.t.target.entries, []]);
  }
  if (carriers.size === 0) return;

  for (const ep of endpoints) {
    if (isVariant(ep)) carriers.get(ep.n)![1].push(ep);
  }

  const bump = (map: Map<string, number>, key: string) =>
    map.set(key, (map.get(key) ?? 0) + 1);
  const memberInput = (
    entries: Readonly<Record<string, VariantMapEntry>>,
    m: VariantMember
  ): VariantMemberInput => [m.v, m.t, m.tn, entries[m.v]?.junction];
  const tableOf = (node: SlotNode) => stateOf(node.x).tableName ?? node.m;

  const memberNameCounts = new Map<string, number>();
  const indexNameCounts = new Map<string, number>();
  for (const [carrier, [entries, members]] of carriers) {
    const tbl = tableOf(carrier);
    if (carrier.t.cardinality === "one") {
      bump(indexNameCounts, variantRowIndexName(tbl, carrier.f));
      continue;
    }
    for (const member of members) {
      for (const claim of planVariantMemberNames(
        carrier.x,
        carrier.m,
        tbl,
        carrier.f,
        memberInput(entries, member)
      ) ?? [])
        bump(memberNameCounts, claim);
    }
  }

  const reservedIndexes = collectReservedPhysicalNames(
    schema,
    context,
    pub.jn,
    pub.r
  );

  for (const [carrier, [entries, members]] of carriers) {
    const reservedColumns = new Set(
      getScalars(carrier.x).map(([field, s]) => stateOf(s).columnName ?? field)
    );
    const bound = new Map<string, Endpoint>();
    for (const member of members) {
      const inverse = pairedOf(verdicts, member);
      if (!(inverse && pairedOf(verdicts, inverse))) continue;
      if (
        inverse.n.t.foreignKey !== undefined ||
        inverse.n.t.junction !== undefined
      ) {
        pub.i.push(
          inverse.n.t.foreignKey !== undefined
            ? misplaced(inverse, "FK", "ordinary owners")
            : misplaced(inverse, "junction", "junction pairs")
        );
        continue;
      }
      bound.set(member.v, inverse);
    }
    let edge: ResolvedVariantEdge | undefined;
    if (carrier.t.cardinality === "one") {
      const cardinalities = new Set([...bound.values()].map((inv) => inv.c));
      if (cardinalities.size > 1) {
        pub.i.push(
          refusal(
            "P012",
            carrier,
            `'${carrier.m}.${carrier.f}' mixes to-one and to-many inverses`,
            "Match inverse cardinalities"
          )
        );
      } else {
        const [storage, referencedFields, storageIssues] =
          checkVariantRowStorage(
            carrier.m,
            tableOf(carrier),
            carrier.f,
            carrier.t.optional === true,
            members.map((m) => [m.v, m.t]),
            reservedColumns,
            reservedIndexes,
            indexNameCounts
          );
        pub.i.push(...storageIssues);
        if (storage) {
          const [head, ...rest] = members.map(
            (member): ResolvedVariantRowMember => {
              const inverse = bound.get(member.v);
              return {
                variant: member.v,
                entry: entries[member.v]!,
                targetModel: member.t,
                referencedField: referencedFields.get(member.v)!,
                ...(inverse && { inverse: inverse.n.s }),
              };
            }
          );
          edge = {
            kind: "variantRowCarrier",
            carrier: carrier.s,
            members: [head!, ...rest],
            uniqueTarget: cardinalities.has("one"),
            storage,
          };
        }
      }
    } else {
      const [topologies, jIssues] = checkVariantMemberJunctions(
        carrier.m,
        carrier.x,
        tableOf(carrier),
        carrier.f,
        members.map((m) => memberInput(entries, m)),
        reservedColumns,
        reservedIndexes,
        memberNameCounts
      );
      pub.i.push(...jIssues);
      const resolved: ResolvedVariantJunctionMember[] = [];
      for (const member of members) {
        const topology = topologies.get(member.v);
        const entry = entries[member.v];
        if (!(topology && entry)) break;
        const inverse = bound.get(member.v);
        resolved.push({
          variant: member.v,
          entry,
          uniqueTarget: inverse?.c === "one",
          topology,
          ...(inverse && { inverse: inverse.n.s }),
        });
      }
      const [head, ...rest] = resolved;
      if (resolved.length === members.length && head) {
        edge = {
          kind: "variantJunctionCarrier",
          carrier: carrier.s,
          members: [head, ...rest],
        };
      }
    }
    if (!edge) continue;
    pub.e.push(edge);
    pub.s.push({ slot: carrier.s, edge });
    for (const member of edge.members) {
      if (member.inverse) {
        pub.s.push({ slot: member.inverse, edge, member } as ResolvedSlot);
      }
    }
  }
}

// =============================================================================
// PUBLICATION
// =============================================================================

function buildIndex(
  models: ReadonlyMap<string, Model<any>>,
  slots: readonly ResolvedSlot[]
): ResolvedRelationIndex {
  const resolvedBySlot = new Map<Model<any>, Map<string, ResolvedSlot>>();
  for (const resolved of slots) {
    mapGet(resolvedBySlot, resolved.slot.source, () => new Map()).set(
      resolved.slot.field,
      resolved
    );
  }
  const index = new Map<Model<any>, Map<string, ResolvedSlot>>();
  for (const model of models.values()) {
    const declared = resolvedBySlot.get(model);
    const ordered = new Map<string, ResolvedSlot>();
    for (const field of Object.keys(stateOf(model).relations)) {
      const resolved = declared?.get(field);
      if (resolved) ordered.set(field, resolved);
    }
    index.set(model, ordered);
  }
  const inherited = new Set<Model<any>>();
  const inherit = (model: Model<any>): void => {
    const facts = viewFacts(model);
    if (facts === undefined || inherited.has(model)) return;
    inherited.add(model);
    inherit(facts.source);
    const from = index.get(facts.source);
    const ownSlots = index.get(model)!;
    for (const field of Object.keys(stateOf(model).relations)) {
      const resolved = from?.get(field);
      if (resolved && heldKeys(model, resolved).length === 0)
        ownSlots.set(field, resolved);
    }
    settleCount(facts, index);
  };
  for (const model of models.values()) inherit(model);
  return index;
}

function settleCount(facts: ViewFacts, index: ResolvedRelationIndex): void {
  const { source, query } = facts;
  const projection = isRecord(query.select) ? query.select : query.include;
  if (
    viewFacts(source)?.documents.includes("_count") !== false ||
    (isRecord(projection) && isRecord(projection._count))
  )
    return;
  const slots = index.get(viewTable(source));
  const inherited = index.get(source);
  if (slots === undefined || inherited === undefined) return;
  const relations: Record<string, AnyRelation> = stateOf(source).relations;
  for (const [field, relation] of Object.entries(relations))
    if (
      stateOf(relation).cardinality === "many" &&
      !(slots.has(field) && !inherited.has(field))
    )
      return;
  facts.documents = facts.documents.filter((name) => name !== "_count");
}

export function slotKeyFields({
  edge,
  slot,
  member,
}: ResolvedSlot): readonly string[] {
  if (edge.kind === "foreignKey")
    return edge.reference.members.map((key) =>
      sameSlot(edge.owner, slot) ? key.foreignField : key.referencedField
    );
  if (edge.kind === "variantRowCarrier")
    return member
      ? [(member as ResolvedVariantRowMember).referencedField]
      : [edge.storage.typeColumn.name, edge.storage.idColumn.name];
  const junction = edge.kind === "junction";
  const { topology } = junction
    ? edge
    : ((member as ResolvedVariantJunctionMember | undefined) ??
      edge.members[0]);
  const side = (junction ? sameSlot(edge.endpoints[0], slot) : !member)
    ? topology.source
    : topology.target;
  return side.members.map((key) => key.referencedField);
}

/** Whether a slot holds its own foreign key: a to-one, the only end `.fields()` is on. */
function ownsToOne({ edge, slot }: ResolvedSlot): boolean {
  return edge.kind === "foreignKey" && sameSlot(edge.owner, slot);
}

function heldKeys(view: Model<any>, resolved: ResolvedSlot): string[] {
  const keys = slotKeyFields(resolved);
  const facts = viewFacts(view)!;
  if (facts.aggregated === undefined)
    return keys.filter((key) => !(key in stateOf(view).scalars));
  if (!ownsToOne(resolved)) return [...keys];
  return keys.filter((key) => {
    const origin = facts.aggregated!.origins[key];
    return !(origin?.field === key && !origin.aggregate && !origin.step);
  });
}

export function uninheritedRelationMessage(
  view: Model<any>,
  field: string,
  index: ResolvedRelationIndex
): string {
  const resolved = index.get(viewTable(view))?.get(field);
  const named = (resolved ? heldKeys(view, resolved) : [])
    .map((key) => `'${key}'`)
    .join(", ");
  const reason = resolved
    ? viewFacts(view)?.aggregated
      ? `aggregated view needs \`by\` key${ownsToOne(resolved) ? ` (${named})` : ""}`
      : `missing key ${named}`
    : "no such relation";
  return `View '${view["~"].names.ts}' omits '${field}': ${reason}`;
}
