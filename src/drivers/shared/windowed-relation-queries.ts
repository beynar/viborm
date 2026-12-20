/** A relation page independent of its parent, ranked per join key.
 * Only the aggregate correlates. Each adapter renders its window filter,
 * ordered collection and singular result in its own SQL.
 */
import { assembleAdapterSelect } from "@adapters/adapter-internals";
import type { DatabaseAdapter } from "@adapters/database-adapter";
import { FeatureNotSupportedError, UnsupportedOperationError } from "@errors";
import type {
  Leaf,
  PreparedProjection,
  PreparedProjectionField,
  PreparedRelationProjection,
  ProjectionShape,
  Read,
} from "@query-engine/raptor3/shared/query";
import type {
  Arguments,
  ReadOperation,
} from "@query-engine/raptor3/shared/schema";
import { SqlQueries } from "@query-engine/raptor3/shared/sql-queries";
import { physicalField } from "@query-engine/raptor3/shared/storage";
import { type AnyModel, findAddressableKey } from "@schema/model";
import { viewFacts } from "@schema/view/facts";
import { type Sql, sql } from "@sql";
import { isRecord } from "@validation/value-guards";

interface OrderKey {
  readonly expression: Sql;
  readonly descending: boolean;
  readonly nulls: "first" | "last";
  readonly nullable: boolean;
}

const KEY = (prefix: string, index: number) => `${prefix}k${index}`;
const ORDER = (prefix: string, index: number) => `${prefix}o${index}`;
const RANK = (prefix: string) => `${prefix}rn`;
const VALUE = (prefix: string) => `${prefix}v`;

interface WindowedAdapter extends DatabaseAdapter {
  readonly relations: {
    rank(partition: readonly Sql[], order: Sql | undefined): Sql;
    qualify(page: Sql, condition: Sql): Sql;
    row(members: [string, Sql][]): Sql;
    emptyArray(): Sql;
    arrayAgg(value: Sql, order: Sql | undefined): Sql;
    first(array: Sql): Sql;
    vectorText(column: Sql): Sql;
    pointObject(column: Sql): Sql;
  };
}

export abstract class WindowedRelationQueries extends SqlQueries {
  declare readonly adapter: WindowedAdapter;
  readonly #provider: string;
  readonly #dialect: string;

  protected readonly rankNullableOrder: boolean = false;
  protected readonly internalPrefix: string = "$";
  protected recordRelationShape(_shape: ProjectionShape): void {
    /* Overridden by dialects whose STRUCT aliases are restored per shape. */
  }
  protected abstract carried(leaf: ProjectionShape | Leaf, column: Sql): Sql;

  #refused(what: string): never {
    throw new UnsupportedOperationError(
      `${this.#provider} reads a relation without ${what}. Read it with a second query, or with $queryRaw.`,
      { meta: { dialect: this.#dialect, feature: what } }
    );
  }
  /**
   * The engine makes its own view, under no domain, once per schema, adapter
   * and driver parser, as a client is created: a schema holding a view
   * (`s.view`) is refused there, whichever factory built the client.
   */
  constructor(
    provider: string,
    ...args: ConstructorParameters<typeof SqlQueries>
  ) {
    super(...args);
    this.#provider = provider;
    this.#dialect = provider.toLowerCase();
    if (this.domain === undefined)
      for (const [name, model] of Object.entries(this.schema.schema))
        if (viewFacts(model))
          throw new FeatureNotSupportedError(
            this.#dialect,
            "view",
            `The schema declares '${name}' as a view, which VibORM neither creates nor reads on ${provider}. Read its query on its source model.`
          );
  }

  override read(
    model: AnyModel,
    operation: ReadOperation,
    args: Arguments
  ): Read {
    if (args.cursor !== undefined && !this.#keyedCursor(model, args))
      throw new UnsupportedOperationError(
        `${this.#provider} pages with a cursor only in the order of the model's single-field key, alone. Order by that key, or page with skip.`,
        { meta: { dialect: this.#dialect, feature: "cursor" } }
      );
    // An aggregate of a collection's rows orders by a correlated subquery in
    // ORDER BY, which Snowflake documents in WHERE only, a junction's
    // `IN (SELECT …)` included; never run on an account, so refused by name.
    const { orderBy } = args;
    for (const term of Array.isArray(orderBy)
      ? orderBy
      : orderBy
        ? [orderBy]
        : [])
      for (const [field, specification] of Object.entries(term))
        if (
          model["~"].state.relations[field]?.["~"].state.cardinality ===
            "many" &&
          isRecord(specification) &&
          Object.keys(specification).some((key) => key !== "_count")
        )
          this.#refused("an order by an aggregate of its rows");
    return super.read(model, operation, args);
  }

  #keyedCursor(
    model: AnyModel,
    { cursor, orderBy }: Pick<Arguments, "cursor" | "orderBy">
  ): boolean {
    const keys = this.schema.keys(model);
    if (!cursor || keys.length > 1) return false;
    const [key, ...more] = Object.keys(cursor);
    if (!key || more.length) return false;
    if (
      keys.length
        ? keys[0] !== key
        : findAddressableKey(model, key)?.kind !== "unique" ||
          physicalField(this.schema, model, key).nullable
    )
      return false;
    const order = orderBy ?? this.defaultOrder(model);
    const terms = Array.isArray(order) ? order : order ? [order] : [];
    // One term at most: the key twice is two comparisons, a row again.
    return (
      terms.length <= 1 &&
      terms.every(
        (term) =>
          isRecord(term) && Object.keys(term).every((field) => field === key)
      )
    );
  }

  #guardedColumn(model: AnyModel, field: string, alias?: string): Sql {
    const column = this.column(model, field, alias);
    return (
      this.domain?.project?.guarded(this, model, field, column, alias) ?? column
    );
  }

  override lowerProjection(
    projection: PreparedProjection,
    alias?: string,
    visible = false
  ): Sql[] {
    const a = this.adapter;
    return projection.fields.map((field) => {
      if (field.kind === "relation")
        return a.identifiers.aliased(
          this.#relation(field, alias ?? ""),
          this.projectAlias(field.name)
        );
      if (field.kind === "variants") this.#refused("a polymorphic slot");
      // Snowflake answers a correlated aggregate over no row with NULL, not
      // with the one row an ungrouped aggregate is (see `#relation`).
      if (field.kind === "aggregates")
        this.#refused("the aggregates of its rows ('_aggregate')");
      // A vector and a point are spelled exactly here: the SQL backend's
      // projections would read them through prints that round them.
      const type =
        field.kind === "scalar"
          ? physicalField(this.schema, projection.model, field.name).scalar["~"]
              .state.type
          : undefined;
      if (type === "vector" || type === "point") {
        const column = this.#guardedColumn(projection.model, field.name, alias);
        return a.identifiers.aliased(
          type === "vector"
            ? a.relations.vectorText(column)
            : a.relations.pointObject(column),
          this.projectAlias(field.name)
        );
      }
      return super.lowerProjection(
        { ...projection, fields: [field] },
        alias,
        visible
      )[0]!;
    });
  }

  /** One relation of the row at `parentAlias`, as one aggregate value. */
  #relation(
    field: Extract<PreparedProjectionField, { kind: "relation" }>,
    parentAlias: string
  ): Sql {
    const relation: PreparedRelationProjection = field;
    const { edge, arguments: nested, projection } = relation;
    if (relation.recurrence) this.#refused("recursion");
    if (relation.linkRow || relation.linkWhere)
      this.#refused("its $through row");
    if (edge.discriminator) this.#refused("a polymorphic slot");
    if (nested.cursor !== undefined) this.#refused("a cursor");
    if (nested.distinct?.length) this.#refused("distinct");
    this.recordRelationShape(projection.shape);

    const a = this.adapter;
    const prefix = this.internalPrefix;
    const childAlias = this.alias();
    const [columns, childJoins] = this.usesProjectionJoins
      ? this.collectProjectionJoins(() =>
          this.lowerProjection(projection, childAlias, true)
        )
      : [this.lowerProjection(projection, childAlias, true), []];
    const where: Sql[] = [];
    let from: Sql;
    let joins: Sql[] | undefined;
    // The child's side of each key pair, and the parent column it equals.
    const keys: [child: Sql, parent: Sql][] = [];
    if (edge.kind === "reference") {
      from = this.table(edge.target, childAlias);
      for (const pair of edge.pairs)
        keys.push([
          this.column(edge.target, pair.target, childAlias),
          this.column(edge.source, pair.source, parentAlias),
        ]);
    } else {
      const link = this.alias();
      from = a.identifiers.table(edge.table, link);
      joins = [
        a.joins.inner(
          this.table(edge.target, childAlias),
          a.operators.and(
            ...this.junctionSideConditions(edge.targetSide, link, childAlias)
          )
        ),
      ];
      for (const pair of edge.sourceSide.members)
        keys.push([
          a.identifiers.column(link, pair.junctionField),
          this.column(edge.source, pair.referencedField, parentAlias),
        ]);
    }
    if (childJoins.length) joins = [...(joins ?? []), ...childJoins];
    if (this.usesProjectionJoins)
      for (const [child] of keys) where.push(a.operators.isNotNull(child));
    // The related domain enters where the SQL backend's `correlation` puts
    // it: on the target row, outside any quantifier.
    const domain = this.domainOf(edge.target, "related");
    if (domain) where.push(this.lowerSelector(domain, childAlias)!);
    if (nested.selector)
      where.push(this.lowerSelector(nested.selector, childAlias)!);

    const order = this.#order(edge.target, nested.orderBy, childAlias);
    // A negative `take` reads the window backwards; the decoder restores it.
    const backward = nested.take !== undefined && nested.take < 0;
    const presented: OrderKey[] = backward
      ? order.map((key) => ({
          ...key,
          descending: !key.descending,
          nulls: key.nulls === "first" ? "last" : "first",
        }))
      : order;
    const windowed =
      !edge.many ||
      nested.take !== undefined ||
      nested.skip !== undefined ||
      (this.rankNullableOrder && presented.some((term) => term.nullable));
    const pageColumns = [...columns];
    for (const [index, [child]] of keys.entries())
      pageColumns.push(a.identifiers.aliased(child, KEY(prefix, index)));
    const qualify: Sql[] = [];
    const rankName = RANK(prefix);
    if (windowed) {
      pageColumns.push(
        a.identifiers.aliased(
          a.relations.rank(
            keys.map(([child]) => child),
            this.#orderList(presented)
          ),
          rankName
        )
      );
      const rank = a.identifiers.escape(rankName);
      const skip = nested.skip ?? 0;
      if (skip > 0) qualify.push(a.operators.gt(rank, this.value(skip)));
      if (!edge.many) qualify.push(a.operators.eq(rank, this.value(1)));
      else if (nested.take !== undefined)
        qualify.push(
          a.operators.lte(rank, this.value(skip + Math.abs(nested.take)))
        );
    } else {
      for (const [index, key] of presented.entries())
        pageColumns.push(
          a.identifiers.aliased(key.expression, ORDER(prefix, index))
        );
    }
    const page = assembleAdapterSelect(a, {
      columns: sql.join(pageColumns, ", "),
      from,
      joins,
      where: where.length === 0 ? undefined : a.operators.and(...where),
    });
    const pageAlias = this.alias();
    const qualified =
      qualify.length === 0
        ? page
        : a.relations.qualify(page, a.operators.and(...qualify));

    const members: [string, Sql][] = Object.entries(
      projection.shape.fields
    ).map(([name, leaf]) => {
      const sqlName = this.projectAlias(name);
      return [
        sqlName,
        this.carried(leaf, a.identifiers.column(pageAlias, sqlName)),
      ];
    });
    for (const gate of projection.shape.gates ?? []) {
      const sqlName = this.projectAlias(gate);
      members.push([sqlName, a.identifiers.column(pageAlias, sqlName)]);
    }
    const object = a.relations.row(members);
    const within = windowed
      ? a.orderBy.asc(a.identifiers.column(pageAlias, rankName))
      : this.#orderList(
          presented.map((key, index) => ({
            ...key,
            expression: a.identifiers.column(pageAlias, ORDER(prefix, index)),
          }))
        );
    const aggregated = a.relations.arrayAgg(object, within);
    const valueExpr = edge.many ? aggregated : a.relations.first(aggregated);
    if (this.usesProjectionJoins) {
      const joinAlias = this.alias();
      const valueName = VALUE(prefix);
      const groupKeys = keys.map((_, index) =>
        a.identifiers.column(pageAlias, KEY(prefix, index))
      );
      const grouped = assembleAdapterSelect(a, {
        columns: sql.join(
          [...groupKeys, a.identifiers.aliased(valueExpr, valueName)],
          ", "
        ),
        from: a.subqueries.correlate(qualified, pageAlias),
        groupBy: sql.join(groupKeys, ", "),
      });
      this.addProjectionJoin(
        a.joins.left(
          a.subqueries.correlate(grouped, joinAlias),
          a.operators.and(
            ...keys.map(([, parent], index) =>
              a.operators.eq(
                a.identifiers.column(joinAlias, KEY(prefix, index)),
                parent
              )
            )
          )
        )
      );
      const joinedValue = a.identifiers.column(joinAlias, valueName);
      return edge.many
        ? a.expressions.coalesce(joinedValue, a.relations.emptyArray())
        : joinedValue;
    }
    const read = a.subqueries.scalar(
      assembleAdapterSelect(a, {
        columns: valueExpr,
        from: a.subqueries.correlate(qualified, pageAlias),
        where: a.operators.and(
          ...keys.map(([, parent], index) =>
            a.operators.eq(
              a.identifiers.column(pageAlias, KEY(prefix, index)),
              parent
            )
          )
        ),
      })
    );
    // Snowflake evaluates the subquery as a grouped join, so a parent with no
    // row has no group and reads NULL, whatever the aggregate would answer
    // over zero rows: the empty list is stated outside it (measured on a real
    // account, 2026-11-11).
    return edge.many
      ? a.expressions.coalesce(read, a.relations.emptyArray())
      : read;
  }

  /**
   * A nested page's order: the caller's scalar terms, then the target's key,
   * NULLs placed as the SQL backend's page places them.
   */
  #order(model: AnyModel, input: unknown, alias: string): OrderKey[] {
    const keys: OrderKey[] = [];
    const ordered = new Set<string>();
    const terms = Array.isArray(input) ? input : input ? [input] : [];
    let tieDescending = false;
    const project = this.domain?.project;
    for (const term of terms) {
      // Admitted by the orderBy schema already: a record of field terms.
      if (!isRecord(term)) continue;
      for (const [field, direction] of Object.entries(term)) {
        if (direction === undefined) continue;
        if (model["~"].state.relations[field])
          this.#refused(
            "an order by a related row, its _count or an aggregate"
          );
        let descending: boolean;
        let nulls: "first" | "last" | undefined;
        if (direction === "asc" || direction === "desc")
          descending = direction === "desc";
        else if (isRecord(direction)) {
          if (direction._distance !== undefined)
            this.#refused("an order by distance");
          descending = direction.sort === "desc";
          if (direction.nulls === "first" || direction.nulls === "last")
            nulls = direction.nulls;
        } else continue;
        ordered.add(field);
        // An operand the caller wrote, as the backend's own order spells it:
        // a read-gated field reads NULL on a row that does not carry it.
        tieDescending = descending;
        keys.push({
          expression: this.#guardedColumn(model, field, alias),
          descending,
          nulls: nulls ?? (descending ? "first" : "last"),
          nullable:
            physicalField(this.schema, model, field).nullable ||
            project?.projected(model)?.gates.has(field) === true,
        });
      }
    }
    for (const field of this.keyOrder(model)) {
      if (ordered.has(field)) continue;
      keys.push({
        expression: this.column(model, field, alias),
        descending: tieDescending,
        nulls: tieDescending ? "first" : "last",
        nullable: physicalField(this.schema, model, field).nullable,
      });
    }
    return keys;
  }

  #orderList(keys: readonly OrderKey[]): Sql | undefined {
    if (keys.length === 0) return undefined;
    const a = this.adapter;
    return sql.join(
      keys.map((key) => {
        const direction = key.descending ? "desc" : "asc";
        if (!key.nullable) return a.orderBy[direction](key.expression);
        return a.orderBy[key.nulls === "first" ? "nullsFirst" : "nullsLast"](
          key.expression,
          direction
        );
      }),
      ", "
    );
  }
}
