/**
 * The rows a model keeps where a call deletes them: what such a row takes
 * instead of going, and what it meets where the database would have refused
 * its removal (`keep`). The engine asks the call's tombstones; this module,
 * brought by `keep`, answers.
 */
import { assembleAdapterSelect } from "@adapters/adapter-internals";
import type { Schema } from "@client/types";
import type {
  PreparedDomain,
  PreparedPredicate,
  PreparedSelector,
  Queries,
  Query,
} from "@query-engine/raptor3/shared/query";
import {
  COUNT_LEAF,
  newSelectorFacts,
} from "@query-engine/raptor3/shared/query";
import type {
  Condition,
  Tombstones,
} from "@query-engine/raptor3/shared/row-scope";
import type { EngineSchema, Input } from "@query-engine/raptor3/shared/schema";
import type { SqlQueries } from "@query-engine/raptor3/shared/sql-queries";
import {
  bindMembership,
  type Membership,
} from "@query-engine/raptor3/shared/storage";
import type { Writer } from "@query-engine/raptor3/write/statements";
import type { PreparedGuardFailure } from "@query-engine/types";
import type { AnyModel } from "@schema/model";
import type { AnyRelation } from "@schema/relation/types";
import type { AdmittedArgs } from "./arguments";
import { rebind, refuseUndeclared } from "./call-rows";
import type { ExtensionPart } from "./chain";
import { extensionError, shared } from "./chain";
import { bindRows } from "./rows";

/** Per managed model, what its deletes write instead, and who declared it. */
export class Kept extends Map<string, ResolvedKept> implements Tombstones {
  /**
   * Whether a delete of `model` removes its rows: its `keep` keeps them
   * where its test holds (`when`) or fails (`unless`), and the call's
   * arguments say otherwise, where its argument's `.on()` accepts it.
   */
  removes(model: string, values: AdmittedArgs | undefined): boolean {
    const kept = this.get(model);
    return (
      kept?.test !== undefined &&
      // Its test names an argument (`keep` refuses `now`): no instant.
      kept.test.holds({ args: values ?? {} }) !== kept.keeps
    );
  }
  marks(writer: Writer, model: AnyModel): Input | undefined {
    const { scope, schema } = writer.operation;
    const mark = this.get(model["~"].names.ts!);
    if (!mark) return undefined;
    // A kept row is updated: it takes what every update of its model takes.
    return writer.values(
      model,
      "update",
      schema.update(
        model,
        mark.at === undefined
          ? mark.assign
          : { ...mark.assign, [mark.at]: scope!.instant() }
      ),
      {}
    );
  }
  referenced(
    schema: EngineSchema,
    edge: Membership | undefined,
    of?: Input
  ): true | { readonly slot: string; readonly identity: Input } {
    const slot =
      edge &&
      schema
        .restrictingSlots(edge.target)
        .find(
          (name) =>
            schema.index.get(edge.target)?.get(name)?.edge ===
              edge.scope.edge &&
            !(edge.target === edge.source && name === edge.name)
        );
    return slot ? { slot, identity: of! } : true;
  }
  restriction(
    schema: EngineSchema,
    model: AnyModel
  ): PreparedGuardFailure | undefined {
    const slots = schema.restrictingSlots(model);
    return slots.length > 0
      ? {
          kind: "foreignKey",
          message: `Cannot delete '${model["~"].names.ts!}' record: a related record still references it through one of its relations whose foreign key restricts deletes: ${slots
            .map((slot) => `'${slot}'`)
            .join(", ")}.`,
          raceable: false,
        }
      : undefined;
  }
  /**
   * Every row of `selector` locked, answered as ONE row: the inner read takes
   * the row locks (`FOR UPDATE`), and the count over it, which must consume
   * every row, is all that crosses the wire. Locking a million candidates
   * then costs one row back, not a million keys.
   */
  lock(queries: Queries, selector: PreparedSelector): Query {
    // Tombstones lock only on a SQL write: the engine hands its SqlQueries.
    const q = queries as SqlQueries;
    const a = q.adapter;
    const inner = q.rootAlias();
    const locked = assembleAdapterSelect(a, {
      columns: a.literals.true(),
      from: q.table(selector.model, inner),
      where: q.lowerSelector(selector, inner),
      forUpdate: true,
    });
    return {
      sql: assembleAdapterSelect(a, {
        columns: a.identifiers.aliased(a.aggregates.count(), "_count"),
        from: a.subqueries.correlate(locked, q.alias()),
      }),
      shape: { kind: "object", fields: { _count: COUNT_LEAF } },
    };
  }
  /**
   * The rows a hard delete meets the database's restrict on. A member is
   * visible when it satisfies its model's inputs in `visible`; one member may
   * be excepted by identity: the parent a nested delete keeps its link to,
   * whose own membership a hard delete removes first.
   */
  selector(
    queries: Queries,
    model: AnyModel,
    visible: PreparedDomain | undefined,
    except?: { readonly slot: string; readonly identity: Input }
  ): PreparedSelector {
    const predicates = queries.schema
      .restrictingSlots(model)
      .map((slot): PreparedPredicate => {
        const edge = bindMembership(queries.schema, model, slot);
        const arms: PreparedPredicate[] = [];
        const domain = visible?.selector(edge.target, "related")?.predicate;
        if (domain) arms.push(domain);
        if (except?.slot === slot)
          arms.push(
            queries.combine("NOT", [
              // The member's own facts: a premise states them, nothing plans on them.
              queries.identityPredicate(
                edge.target,
                except.identity,
                newSelectorFacts(false)
              ),
            ])
          );
        // Visibility is the given domain's, never the lowering call's own.
        return {
          kind: "relation",
          edge,
          quantifier: "some",
          predicate:
            arms.length === 0 ? undefined : queries.combine("AND", arms),
          unscoped: true,
        };
      });
    return {
      model,
      facts: newSelectorFacts(false),
      predicate: queries.combine("OR", predicates),
    };
  }
}

/** Map each declared junction model in `schema` to the `holder.field` slot that owns it. */
function buildJunctionHolders(schema: Schema): Map<unknown, string> {
  const holders = new Map<unknown, string>();
  for (const holder in schema) {
    if (!Object.hasOwn(schema, holder)) continue;
    const relations = schema[holder]!["~"].state.relations;
    for (const field in relations) {
      if (!Object.hasOwn(relations, field)) continue;
      const internal = (relations[field] as AnyRelation)["~"];
      if (internal.state.junction?.model !== undefined) {
        const target = internal.settleJunctionModel!();
        if (!holders.has(target)) holders.set(target, `${holder}.${field}`);
      }
    }
  }
  return holders;
}

/** What a delete of one model writes instead of removing the row, as `keep` writes it. */
interface KeptModel {
  /** The DateTime field that receives the call's one instant. */
  readonly at?: string;
  readonly assign: Readonly<Record<string, unknown>>;
  /**
   * `keep(when(…))` or `keep(unless(…))`: the test of an argument, and
   * whether the row is kept where it holds (`when`) or where it fails.
   * Without one, every delete keeps the row.
   */
  readonly test?: Condition;
  readonly keeps?: boolean;
}

/** What a delete of one managed model writes, and who declared it. */
export interface ResolvedKept extends KeptModel {
  readonly extension: string;
}

/**
 * Kept rows of one model, brought by its `keep`. A delete of a managed
 * model is an update, which every filter of the chain reads as it reads
 * any, so the filters' binding binds a chain that keeps rows; a later
 * entry for a model replaces one.
 */
export function keptPart(model: string, entry: KeptModel): ExtensionPart {
  return {
    join(application) {
      const { next, schema, name: extension } = application;
      refuseUndeclared(application, [entry.test?.parameter.arg]);
      const holder = shared(application, buildJunctionHolders, () =>
        buildJunctionHolders(schema)
      ).get(schema[model]!);
      if (holder !== undefined)
        extensionError(
          `Extension "${extension}" rule.${model}.delete.instead: the model is the junction of '${holder}', so a kept link would still be followed. Delete the link with the relation's disconnect, or the row through its delegate.`,
          extension
        );
      const kept = new Kept(next.kept);
      kept.set(model, { extension, ...entry });
      next.kept = kept;
      next.bindRows = bindRows;
    },
    seal(application) {
      rebind(application, bindRows);
    },
  };
}
