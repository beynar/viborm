// A declared model as a junction: the key that makes a `connect` through it writable.
//
// The relation-topology gate is the only caller. It settles the thunk, chooses
// each side, publishes its foreign key, and hands this subowner the settled
// references; every consumer past the gate reads the one
// `ResolvedJunctionTopology` it publishes.

import {
  findReferenceableKey,
  getModelKeyCatalog,
  type Model,
} from "../../model";
import { stateOf } from "../../record";
import type { Scalar } from "../../scalars/base";
import { relErr } from "../error";
import type { ResolvedStoredReference } from "../relation-resolution";
import type { SchemaValidationIssue } from "../types";

export interface JunctionModelContext {
  readonly m: Model<any>;
  readonly mn: string;
  readonly at: string;
  readonly hn: string;
  readonly hf: string;
}

function pairKey(
  model: Model<any>,
  m1: Model<any>,
  r1: ResolvedStoredReference,
  m2: Model<any>,
  r2: ResolvedStoredReference
): readonly string[] | undefined {
  const f1 = r1.members.map((m) => m.foreignField);
  const f2 = r2.members.map((m) => m.foreignField);
  const union = new Set([...f1, ...f2]);
  const shared = new Set(f1.filter((f) => f2.includes(f)));
  const follows = (
    omitted: readonly string[],
    m: Model<any>,
    r: ResolvedStoredReference
  ) =>
    findReferenceableKey(
      m,
      r.members
        .filter((x) => !omitted.includes(x.foreignField))
        .map((x) => x.referencedField)
    ) !== undefined;
  return getModelKeyCatalog(model).referenceableKeys.find((key) => {
    if (!key.every((f) => union.has(f))) return false;
    const omitted = [...union].filter((f) => !key.includes(f));
    return (
      omitted.every((f) => shared.has(f)) &&
      (omitted.length === 0 ||
        follows(omitted, m1, r1) ||
        follows(omitted, m2, r2))
    );
  });
}

/** The physical key a link conflicts on, or the refusal that leaves it none. */
export function checkJunctionModel(
  ctx: JunctionModelContext,
  m1: Model<any>,
  r1: ResolvedStoredReference,
  m2: Model<any>,
  r2: ResolvedStoredReference,
  issues: SchemaValidationIssue[]
): readonly string[] | undefined {
  const scalars: Record<string, Scalar> = stateOf(ctx.m).scalars;
  const key = pairKey(ctx.m, m1, r1, m2, r2);
  if (!key) {
    issues.push(
      relErr(
        "JT008",
        ctx.hn,
        ctx.hf,
        `'${ctx.mn}' lacks key over '${ctx.at}'`,
        `Add .id() or .unique() on '${ctx.mn}'`
      )
    );
    return;
  }
  return key.map((f) => stateOf(scalars[f]!).columnName ?? f);
}
