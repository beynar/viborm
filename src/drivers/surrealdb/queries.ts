/**
 * `docs/architecture/query-backend-frontier.md` step 5.
 *
 * `Commands` locates and captures rows through `Queries.select`, so a nested
 * write reads through this. Everything else it asks of `Queries` is shared.
 */

import type { Dialect } from "@drivers/types";
import { UnsupportedOperationError } from "@errors";
import type { ModelSql } from "@query-engine/raptor3/shared/insert-value";
import {
  type PreparedDomain,
  type PreparedPredicate,
  type PreparedProjection,
  type PreparedSelector,
  Queries,
  type Query,
  type SelectControls,
} from "@query-engine/raptor3/shared/query";
import type {
  CallScope,
  Condition,
  Parameter,
  RowPurpose,
} from "@query-engine/raptor3/shared/row-scope";
import type { Arguments, Input } from "@query-engine/raptor3/shared/schema";
import type { Membership } from "@query-engine/raptor3/shared/storage";
import { viewFacts } from "@schema/view/facts";
import { Sql, sql } from "@sql";
import { SurrealReadBackend, surrealName } from "./read-backend";

type AnyModel = Parameters<Queries["select"]>[0];

function refuse(what: string): never {
  throw new UnsupportedOperationError(
    `The SurrealDB write backend does not support ${what} yet.`
  );
}

export class SurrealQueries extends Queries {
  /**
   * A view (`DEFINE TABLE … AS SELECT … FROM <source>`) keys each of its rows
   * by its source record's id, under its own table (measured on SurrealDB
   * 4.0: `v:p1` for `t:p1`, an array id kept whole). So a view's record holds
   * its source's key, whether or not its query projects it, and every key
   * part is read where the source's is: a view's key order is its source's.
   * An aggregated view's row is a group, which the database ids by the list
   * of its `by` values (`v:[1, 'EUR']`): its key order is its `by` list, a
   * nullable member included (a group of NONE is `v:[NONE]`).
   */
  override keyOrder(model: AnyModel): readonly string[] {
    const facts = viewFacts(model);
    if (facts === undefined)
      return model["~"].state.readOnly && !this.schema.keys(model).length
        ? []
        : super.keyOrder(model);
    return facts.aggregated?.by ?? this.keyOrder(facts.source);
  }

  /** `id` is the record's: a field of that name beside a key of another lives apart. */
  override columnName(model: AnyModel, field: string): string {
    const column = super.columnName(model, field);
    return column === "id" && !this.keyOrder(model).includes(field)
      ? "id_field"
      : column;
  }

  /** A caller's filter on a link row is a test of what a direct read could hide. */
  refuseHiddenLink(
    edge: Membership,
    filter: { readonly linkFields?: readonly string[] }
  ): void {
    if (!this.lowersLayer)
      this.domain?.refuseHiddenLinkRow(
        this,
        edge,
        filter.linkFields!,
        "filter"
      );
  }

  override under(domain: PreparedDomain, call?: CallScope): Queries {
    return new SurrealQueries(
      this.schema,
      this.adapter,
      this.result,
      domain,
      call
    );
  }

  /** A layer's predicate for this call, read while it lowers: `undefined` where it drops. */
  /** A layer's predicate for this call, `undefined` where the call drops it. */
  resolved(
    node: Extract<PreparedPredicate, { kind: "layer" }>
  ): PreparedPredicate | undefined {
    return node.resolve(this);
  }

  layer(
    node: Extract<PreparedPredicate, { kind: "layer" }>,
    lower: (resolved: PreparedPredicate) => Sql
  ): Sql | undefined {
    const resolved = node.resolve(this);
    if (resolved === undefined) return undefined;
    const excluded = (this.excluded ??= []);
    excluded.push(node.layer);
    try {
      return lower(resolved);
    } finally {
      excluded.pop();
    }
  }

  /** `predicate` among the rows this call may see for `purpose`. */
  scoped(
    model: AnyModel,
    predicate: PreparedPredicate | undefined,
    purpose: RowPurpose
  ): PreparedPredicate | undefined {
    const scope = this.scope(model, purpose)?.predicate;
    if (scope === undefined) return predicate;
    return predicate === undefined
      ? scope
      : { kind: "and", predicates: [predicate, scope] };
  }

  /** Whether a layer's predicates are lowering here, which read every column as it is. */
  get lowersLayer(): boolean {
    return (this.excluded?.length ?? 0) > 0;
  }

  /** The order this call's extensions give a read that states none. */
  orderOf(model: AnyModel): Arguments["orderBy"] {
    return this.defaultOrder(model);
  }

  /** What a call's value is, in a domain's condition or operand. */
  callValue(parameter: Parameter): unknown {
    return parameter.read(this.values, this.instant);
  }

  holds(condition: Condition): boolean {
    return condition.holds(this.values, this.instant);
  }

  override read(
    model: AnyModel,
    operation: Parameters<Queries["read"]>[1],
    args: Arguments
  ) {
    return this.lowering.read(model, operation, args);
  }

  /** These spell a statement's parts, and only a statement written whole is read here. */
  override updateAssignment(): Sql {
    return refuse("an assignment spelled apart from its statement");
  }

  override lowerSelector(): Sql | undefined {
    return refuse("a condition spelled apart from its statement");
  }

  spelling(model: AnyModel, dialect: Dialect): ModelSql {
    const low = this.lowering;
    return {
      dialect,
      table: () => surrealName(model["~"].names.sql!),
      column: (field) => low.physical(model, field),
      value: (field, value) => low.value(model, field, value),
      name: (...path) => sql.raw(path.join(".")),
      visible: (_alias, options) => {
        if (options?.update)
          throw new UnsupportedOperationError(
            "SurrealDB: the rows a call may update are not a condition yet"
          );
        const seen = this.scoped(
          model,
          options?.where === undefined
            ? undefined
            : this.prepareSelector(
                model,
                this.schema.admit(model, "findMany", {
                  where: options.where as Input,
                }).where as Input
              ).predicate,
          "root"
        );
        return seen ? low.predicate(seen, true) : sql.raw("true");
      },
    };
  }

  #backend: SurrealReadBackend | undefined;

  /** What spells this call's reads, and the parts of its writes that read: one, so that what a statement computes ahead of itself is stated once. */
  get lowering(): SurrealReadBackend {
    this.#backend ??= new SurrealReadBackend(this);
    return this.#backend;
  }

  /** A field of the row `selector` names, read inside the statement that spends it. */
  override locatedValue(
    model: AnyModel,
    field: string,
    selector: PreparedSelector
  ): Sql {
    const where = selector.predicate
      ? sql`WHERE ${this.lowering.predicate(selector.predicate, true)} `
      : sql.raw("");
    return sql`(SELECT VALUE ${this.lowering.physical(model, field)} FROM ${surrealName(model["~"].names.sql!)} ${where}LIMIT 1)[0]`;
  }

  /** Rows a write named, by key, in the order it named them: a list reads so. */
  override selectSeries(
    prepared: PreparedProjection,
    identities: Input[],
    operation: "createMany" | "updateMany" = "createMany"
  ): Query {
    const { model } = prepared;
    const records = sql.join(
      identities.map((identity) => this.lowering.recordOfRow(model, identity)),
      ", "
    );
    return {
      sql: sql`SELECT ${this.lowering.columns(prepared)} FROM [${records}]`,
      shape: prepared.shape,
      expectedRows: this.seriesExpectation(model, identities.length, operation),
    };
  }

  /**
   * `forUpdate` reads as it is: SurrealDB takes no lock, and a transaction that
   * writes a row another committed fails at its own commit.
   */
  override select(
    model: AnyModel,
    args: Partial<Arguments>,
    membership?: { edge: Membership; parent: Input },
    controls: SelectControls = {}
  ): Query {
    if (controls.source) refuse("a read over a write's own rows");
    const projection =
      controls.projection ?? this.prepareProjection(model, args);
    const given = controls.selector
      ? controls.selector.predicate
      : args.where === undefined
        ? undefined
        : this.prepareSelector(model, args.where).predicate;
    const predicate = controls.purpose
      ? this.scoped(model, given, controls.purpose)
      : given;
    // A path reads a record's members without scanning the table holding them.
    const path =
      membership?.edge.kind === "junction" && !membership.edge.declared
        ? this.lowering.membersOf(membership.edge, membership.parent)
        : undefined;
    // A whole key stated as values is the record itself, read without a filter.
    const identity = controls.identity;
    const keys = identity && !path ? this.keyOrder(model) : [];
    const record =
      identity &&
      keys.length > 0 &&
      keys.every(
        (key) => identity[key] != null && !(identity[key] instanceof Sql)
      )
        ? this.lowering.recordOfRow(model, identity)
        : undefined;
    const conditions = () => [
      ...(membership && !path
        ? [this.lowering.member(membership.edge, membership.parent)]
        : []),
      ...(identity && !record ? [this.lowering.identity(model, identity)] : []),
      ...(controls.unless?.predicate
        ? [this.lowering.predicate(controls.unless.predicate, false)]
        : []),
    ];
    return {
      sql: this.lowering.hoisted(() =>
        this.lowering.statement(
          model,
          projection,
          record ? { ...args, unordered: true } : args,
          predicate,
          conditions(),
          path ?? record
        )
      ),
      shape: projection.shape,
    };
  }
}
