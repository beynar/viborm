/**
 * Where a FOREIGN KEY gets its identifier domain.
 *
 * A key declares its format; the columns that reference it do not repeat the
 * declaration. `post.authorId` referencing `user.id` — a `.uuid("usr")` — holds
 * exactly the values `user.id` holds, so it admits them, normalizes them and
 * stores them the same way, and it does so without a generator of its own and
 * without a single character of its own declaration. That is the whole rule:
 * DERIVED, never re-declared.
 *
 * It is a fact of the SCHEMA, not of a scalar, which is why it lives at L5
 * beside the resolution that already knows which field references which. The
 * FK scalar's state is never touched: no default is installed on it, and two
 * models sharing one `s.string()` instance stay independent, because the answer
 * is keyed by (model, field) and not by the scalar.
 *
 * Derivation is a FIXPOINT because a referenced key may itself be a foreign
 * key — a one-to-one child whose primary key is its parent reference is the
 * ordinary case, and a chain of them is not unusual. A reference CYCLE is
 * one answer, not several: every field on it holds every other's values, so
 * it holds the one domain its declarations and the keys it reaches outside
 * itself agree on, whatever order the schema lists its models in. A cycle with
 * no declaration anywhere on it simply has no domain; it is not an error, it
 * is a schema of plain strings.
 *
 * Two things make it fail, and both are the same failure: DISAGREEMENT. A field
 * reached through several references (a shared foreign key, a compound member,
 * a polymorphic variant row) must find one domain at the end of every one of
 * them, and a field that declares a domain must declare the one its target
 * already has. There is no first-target fallback and no "closest" rule: two
 * answers to "what does this column hold" is not something a default can fix.
 */

import {
  describeIdDomain,
  type IdDomain,
  sameIdDomain,
} from "@validation/primitives/id-codec";
import type { Model } from "../model";
import { mapGet, pushMap, stateOf } from "../record";
import {
  NATIVE_DIALECTS,
  type NativeTypeDeclaration,
  nativeTypeFor,
} from "../scalars/native-types-core";
import {
  describeIdNativeTypes,
  idDomainOfState,
  idStorageOf,
} from "../scalars/string/id-domain";
import { heldField, type ViewFacts, viewFacts } from "../view/facts";
import { err, relErr } from "./error";
import type { ResolvedRelationIndex } from "./relation-resolution";
import { resolvedEdges } from "./relation-resolution";
import type { SchemaValidationIssue, ValidationContext } from "./types";

/** Per model, the domain of each field that has one — declared or derived. */
export type IdDomainIndex = ReadonlyMap<
  Model<any>,
  ReadonlyMap<string, IdDomain>
>;

/** The derived domains, plus everything disagreement had to say. */
export interface IdDomainDerivation {
  readonly domains: IdDomainIndex;
  readonly issues: readonly SchemaValidationIssue[];
}

type ReferenceTarget = readonly [Model<any>, string];

type ReferenceGraph = Map<Model<any>, Map<string, ReferenceTarget[]>>;

const MEMO = new WeakMap<ResolvedRelationIndex, IdDomainIndex>();

const mapOf = <K, V>(
  outer: Map<Model<any>, Map<K, V>>,
  model: Model<any>
): Map<K, V> => mapGet(outer, model, () => new Map());

/** Every `(owner.field) → (target.field)` edge the resolved index states. */
function buildReferenceGraph(index: ResolvedRelationIndex): ReferenceGraph {
  const graph: ReferenceGraph = new Map();
  for (const edge of resolvedEdges(index)) {
    if (edge.kind !== "foreignKey") continue;
    const owner = edge.owner;
    const other =
      edge.endpoints[0] === owner ? edge.endpoints[1] : edge.endpoints[0];
    const byField = mapOf(graph, owner.source);
    for (const member of edge.reference.members) {
      pushMap(byField, member.foreignField, [
        other.source,
        member.referencedField,
      ]);
    }
  }
  return graph;
}

function declaredDomainOf(
  model: Model<any>,
  field: string
): IdDomain | undefined {
  const scalar = stateOf(model).scalars[field];
  return scalar ? idDomainOfState(stateOf(scalar)) : undefined;
}

function nameOf(ctx: ValidationContext | undefined, model: Model<any>): string {
  return ctx?.modelToName.get(model) ?? model["~"].names.ts ?? "model";
}

export function deriveIdDomains(
  index: ResolvedRelationIndex,
  ctx?: ValidationContext
): IdDomainDerivation {
  const domains = new Map<Model<any>, Map<string, IdDomain>>();
  const issues: SchemaValidationIssue[] = [];
  for (const model of index.keys()) {
    for (const field in stateOf(model).scalars) {
      if (declaredDomainOf(model, field) !== undefined) {
        return deriveDeclaredIdDomains(index, ctx, domains, issues);
      }
    }
  }
  MEMO.set(index, domains);
  return { domains, issues };
}

function deriveDeclaredIdDomains(
  index: ResolvedRelationIndex,
  ctx: ValidationContext | undefined,
  domains: Map<Model<any>, Map<string, IdDomain>>,
  issues: SchemaValidationIssue[]
): IdDomainDerivation {
  const graph = buildReferenceGraph(index);
  const settled = new Map<Model<any>, Map<string, IdDomain | undefined>>();
  const discovered = new Map<Model<any>, Map<string, number>>();
  const open: ReferenceTarget[] = [];
  let discoveries = 0;

  const marker = (model: Model<any>, field: string): string =>
    `${nameOf(ctx, model)}.${field}`;

  const settleComponent = (members: readonly ReferenceTarget[]) => {
    let hasAgreed = false;
    let agreed: IdDomain | undefined;
    let agreedModel: Model<any> | undefined;
    let agreedField = "";
    let conflicted = false;

    const record = (
      model: Model<any>,
      field: string,
      declared: IdDomain | undefined,
      domain: IdDomain | undefined,
      fromModel: Model<any>,
      fromField: string
    ) => {
      if (!hasAgreed) {
        hasAgreed = true;
        agreed = domain;
        agreedModel = fromModel;
        agreedField = fromField;
        return;
      }
      if (sameIdDomain(agreed, domain)) return;
      conflicted = true;
      const own = marker(model, field);
      const agreedFrom = marker(agreedModel!, agreedField);
      const from =
        fromModel === model && fromField === field
          ? own
          : marker(fromModel, fromField);
      const other = from === own ? agreedFrom : from;
      issues.push(
        err(
          "FK012",
          `'${own}': ${describeIdDomain2(agreed)} (${agreedFrom}) vs ${describeIdDomain2(domain)} (${from})`,
          {
            model: nameOf(ctx, model),
            field,
            candidates: [agreedFrom, from],
            repair:
              declared === undefined
                ? "Align target ID formats"
                : `Match '${other}' or omit format`,
          }
        )
      );
    };

    for (const [model, field] of members) {
      const declared = declaredDomainOf(model, field);
      if (declared !== undefined) {
        record(model, field, declared, declared, model, field);
      }
      const targets = graph.get(model)?.get(field);
      if (targets !== undefined) {
        for (const [tm, tf] of targets) {
          const outside = settled.get(tm);
          if (outside?.has(tf) === true) {
            record(model, field, declared, outside.get(tf), tm, tf);
          }
        }
      }
    }
    const final = conflicted ? undefined : agreed;
    for (const [model, field] of members) {
      mapOf(settled, model).set(field, final);
      if (final !== undefined) mapOf(domains, model).set(field, final);
    }
  };

  const connect = (node: ReferenceTarget): number => {
    const [model, field] = node;
    const discovery = discoveries++;
    mapOf(discovered, model).set(field, discovery);
    const startIndex = open.length;
    open.push(node);
    let lowest = discovery;
    const targets = graph.get(model)?.get(field);
    if (targets !== undefined) {
      for (const target of targets) {
        const [tm, tf] = target;
        const seen = discovered.get(tm)?.get(tf);
        if (seen === undefined) lowest = Math.min(lowest, connect(target));
        else if (settled.get(tm)?.has(tf) !== true)
          lowest = Math.min(lowest, seen);
      }
    }
    if (lowest === discovery) settleComponent(open.splice(startIndex));
    return lowest;
  };

  const resolve = (model: Model<any>, field: string): IdDomain | undefined => {
    if (settled.get(model)?.has(field) !== true) connect([model, field]);
    return settled.get(model)?.get(field);
  };

  const resolvedDomainOf = (
    model: Model<any>,
    field: string
  ): IdDomain | undefined => {
    const byField = settled.get(model);
    if (byField?.has(field)) return byField.get(field);
    return declaredDomainOf(model, field);
  };

  for (const [model, byField] of graph) {
    for (const field of byField.keys()) resolve(model, field);
  }

  for (const model of index.keys()) {
    if (viewFacts(model) === undefined) continue;
    const byField = new Map<string, IdDomain>();
    for (const column in stateOf(model).scalars) {
      let curModel: Model<any> = model;
      let curField: string | undefined = column;
      let facts: ViewFacts | undefined;
      while (curField !== undefined && (facts = viewFacts(curModel))) {
        curField = heldField(facts, curField);
        curModel = facts.source;
      }
      const domain =
        curField !== undefined
          ? (declaredDomainOf(curModel, curField) ??
            domains.get(curModel)?.get(curField))
          : undefined;
      if (domain !== undefined) byField.set(column, domain);
    }
    if (byField.size > 0) domains.set(model, byField);
  }

  for (const [model, byField] of graph) {
    const settledModel = settled.get(model);
    const scalars = stateOf(model).scalars;
    for (const [field, targets] of byField) {
      const domain = settledModel?.get(field);
      if (domain === undefined) continue;
      const own = scalars[field]?.["~"].nativeType;
      for (const [tm, tf] of targets) {
        const split = storageDisagreement(
          domain,
          own,
          stateOf(tm).scalars[tf]?.["~"].nativeType
        );
        if (split === undefined) continue;
        const [dialect, ownCol, theirCol] = split;
        const ownMarker = marker(model, field);
        const targetMarker = marker(tm, tf);
        issues.push(
          err(
            "FK012",
            `'${ownMarker}' (${ownCol}) vs '${targetMarker}' (${theirCol}) on ${dialect}`,
            {
              model: nameOf(ctx, model),
              field,
              candidates: [ownMarker, targetMarker],
              repair: `Match ${dialect} type '${theirCol}'`,
            }
          )
        );
      }
    }
  }

  for (const edge of resolvedEdges(index)) {
    if (edge.kind !== "variantRowCarrier") continue;
    const [head, ...rest] = edge.members;
    const agreed = resolvedDomainOf(head.targetModel, head.referencedField);
    let agreedModel = head.targetModel;
    let agreedField = head.referencedField;
    let carrier: string | undefined;
    for (const member of rest) {
      const domain = resolvedDomainOf(
        member.targetModel,
        member.referencedField
      );
      if (sameIdDomain(agreed, domain)) continue;
      carrier ??= marker(edge.carrier.source, edge.carrier.field);
      const agreedFrom = marker(agreedModel, agreedField);
      const memberMarker = marker(member.targetModel, member.referencedField);
      issues.push(
        relErr(
          "P002",
          nameOf(ctx, edge.carrier.source),
          edge.carrier.field,
          `'${carrier}': ${describeIdDomain2(agreed)} (${agreedFrom}) vs ${describeIdDomain2(domain)} (${memberMarker})`,
          "Align variant ID formats",
          { candidates: [agreedFrom, memberMarker] }
        )
      );
      agreedModel = member.targetModel;
      agreedField = member.referencedField;
    }
  }

  for (const model of index.keys()) {
    const scalars = stateOf(model).scalars;
    const settledModel = settled.get(model);
    let mName: string | undefined;
    for (const field in scalars) {
      let domain: IdDomain | undefined;
      if (settledModel?.has(field)) {
        domain = settledModel.get(field);
      } else {
        domain = declaredDomainOf(model, field);
        if (domain !== undefined) mapOf(domains, model).set(field, domain);
      }
      if (domain === undefined) continue;
      const declaration = scalars[field]?.["~"].nativeType;
      if (declaration === undefined) continue;
      for (const dialect of NATIVE_DIALECTS) {
        const nativeType = nativeTypeFor(declaration, dialect);
        if (
          nativeType === undefined ||
          idStorageOf(domain, declaration, dialect) !== undefined
        )
          continue;
        mName ??= nameOf(ctx, model);
        issues.push(
          err(
            "F013",
            `'${mName}.${field}' ${describeIdDomain(domain)} invalid for ${dialect} '${nativeType.type}'`,
            {
              model: mName,
              field,
              repair: `Specify ${describeIdNativeTypes(domain.format, dialect)}`,
            }
          )
        );
      }
    }
  }

  if (issues.length === 0) MEMO.set(index, domains);
  return { domains, issues };
}

function storageDisagreement(
  domain: IdDomain,
  own: NativeTypeDeclaration | undefined,
  theirs: NativeTypeDeclaration | undefined
): readonly [string, string, string] | undefined {
  if (own === theirs) return;
  for (const dialect of NATIVE_DIALECTS) {
    const a = idStorageOf(domain, own, dialect);
    const b = idStorageOf(domain, theirs, dialect);
    if (
      a !== undefined &&
      b !== undefined &&
      a.representation !== b.representation
    ) {
      return [dialect, a.columnType, b.columnType];
    }
  }
  return;
}

const describeIdDomain2 = (domain: IdDomain | undefined): string =>
  domain === undefined ? "no ID domain" : describeIdDomain(domain);

export function idDomainsOf(index: ResolvedRelationIndex): IdDomainIndex {
  return MEMO.get(index) ?? deriveIdDomains(index).domains;
}

export function idDomainOf(
  model: Model<any>,
  field: string,
  index: ResolvedRelationIndex | undefined
): IdDomain | undefined {
  const declared = declaredDomainOf(model, field);
  if (declared !== undefined || index === undefined) return declared;
  return idDomainsOf(index).get(model)?.get(field);
}
