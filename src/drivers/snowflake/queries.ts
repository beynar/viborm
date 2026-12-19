/**
 * Snowflake's reads: the SQL backend's, with one form changed.
 *
 * The SQL backend reads a relation as a correlated subquery over a correlated
 * page (`(SELECT json_agg(…) FROM (SELECT … WHERE parent.id = child.fk ORDER
 * BY … LIMIT n) AS page)`). Snowflake refuses both halves of that: a `LIMIT`
 * is allowed only in an uncorrelated subquery, and a derived table may not
 * read an outer row (`Unsupported subquery type cannot be evaluated`). What it
 * does evaluate is a correlated scalar subquery that is an aggregate, whose
 * correlation is an equality in its own `WHERE`
 * (docs.snowflake.com/en/user-guide/querying-subqueries): it decorrelates
 * that into a grouped join.
 *
 * So a relation here is read from an UNCORRELATED page, which projects the
 * key it joins its parent on and windows itself per key, and only the
 * aggregate around it is correlated:
 *
 * ```sql
 * (SELECT COALESCE(ARRAY_AGG(OBJECT_CONSTRUCT_KEEP_NULL('id', "p"."id", …))
 *         WITHIN GROUP (ORDER BY "p"."$rn"), ARRAY_CONSTRUCT())
 *    FROM (SELECT "c"."id", …, "c"."authorId" AS "$k0",
 *                 ROW_NUMBER() OVER (PARTITION BY "c"."authorId" ORDER BY …) AS "$rn"
 *            FROM "posts" AS "c" WHERE …
 *         QUALIFY "$rn" <= 2) AS "p"
 *   WHERE "p"."$k0" = "parent"."id")
 * ```
 *
 * A deeper relation is the same form inside the page's own select list,
 * correlated to the page's row. Every other part of a read — the root page,
 * filters (`EXISTS` correlated in a `WHERE` is supported), `_count`,
 * aggregates and groups — is the SQL backend's, through the Snowflake
 * adapter.
 *
 * Refused, with a typed error before anything is sent: a nested `cursor` or
 * `distinct`, a nested order by a relation, a `_count` or an aggregate, a
 * recursive relation, a polymorphic slot, a junction's `$through` row, a
 * relation's `_aggregate` and an order by an aggregate of its rows at any
 * level; a root `cursor` whose order is not the model's single-field key
 * alone.
 */

import { assembleAdapterSelect } from "@adapters/adapter-internals";
import type { SnowflakeAdapter } from "@adapters/databases/snowflake/snowflake-adapter";
import { FeatureNotSupportedError, UnsupportedOperationError } from "@errors";
import type {
  Leaf,
  PreparedDomain,
  PreparedProjection,
  PreparedProjectionField,
  PreparedRelationProjection,
  ProjectionShape,
  Queries,
  Read,
} from "@query-engine/raptor3/shared/query";
import type { CallScope } from "@query-engine/raptor3/shared/row-scope";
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

/** What a nested read on Snowflake does not express. */
function refused(what: string): never {
  throw new UnsupportedOperationError(
    `Snowflake reads a relation without ${what}. Read it with a second query, or with $queryRaw.`,
    { meta: { dialect: "snowflake", feature: what } }
  );
}

interface OrderKey {
  readonly expression: Sql;
  readonly descending: boolean;
  readonly nulls: "first" | "last";
  readonly nullable: boolean;
}

const KEY = (index: number) => `$k${index}`;
const ORDER = (index: number) => `$o${index}`;
const RANK = "$rn";

export class SnowflakeQueries extends SqlQueries {
  declare readonly adapter: SnowflakeAdapter;

  /**
   * The engine makes its own view, under no domain, once per schema, adapter
   * and driver parser, as a client is created: a schema holding a view
   * (`s.view`) is refused there, whichever factory built the client.
   */
  constructor(...args: ConstructorParameters<typeof SqlQueries>) {
    super(...args);
    if (this.domain === undefined)
      for (const [name, model] of Object.entries(this.schema.schema))
        if (viewFacts(model))
          throw new FeatureNotSupportedError(
            "snowflake",
            "view",
            `The schema declares '${name}' as a view, which VibORM neither creates nor reads on Snowflake. Read its query on its source model.`
          );
  }

  /**
   * Under a domain (an extension's rows, order or permissions) the reads stay
   * Snowflake's: the SQL backend's `under` answers its own class.
   */
  override under(domain: PreparedDomain, call?: CallScope): Queries {
    return new SnowflakeQueries(
      this.schema,
      this.adapter,
      this.result,
      domain,
      call
    );
  }

  /**
   * A root `cursor` ordered by the model's single-field key alone (the
   * caller's order, else the one an extension gives the model): the SQL
   * backend then compares that key with one uncorrelated scalar subquery,
   * which Snowflake evaluates (measured, ascending and descending, with
   * `distinct` too). A longer order compares a row of keys with a
   * multi-column subquery, which it refuses ("Scalar subquery with
   * multi-column SELECT clause").
   */
  override read(
    model: AnyModel,
    operation: ReadOperation,
    args: Arguments
  ): Read {
    if (args.cursor !== undefined && !this.#keyedCursor(model, args))
      throw new UnsupportedOperationError(
        "Snowflake pages with a cursor only in the order of the model's single-field key, alone. Order by that key, or page with skip.",
        { meta: { dialect: "snowflake", feature: "cursor" } }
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
          refused("an order by an aggregate of its rows");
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
          field.name
        );
      if (field.kind === "variants") refused("a polymorphic slot");
      // Snowflake answers a correlated aggregate over no row with NULL, not
      // with the one row an ungrouped aggregate is (see `#relation`).
      if (field.kind === "aggregates")
        refused("the aggregates of its rows ('_aggregate')");
      // A vector and a point are spelled exactly here: the SQL backend's
      // projections would read them through prints that round them.
      const type =
        field.kind === "scalar"
          ? physicalField(this.schema, projection.model, field.name).scalar["~"]
              .state.type
          : undefined;
      if (type === "vector" || type === "point") {
        const column = this.column(projection.model, field.name, alias);
        return a.identifiers.aliased(
          type === "vector"
            ? a.relations.vectorText(column)
            : a.relations.pointObject(column),
          field.name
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
    if (relation.recurrence) refused("recursion");
    if (relation.linkRow || relation.linkWhere) refused("its $through row");
    if (edge.discriminator) refused("a polymorphic slot");
    if (nested.cursor !== undefined) refused("a cursor");
    if (nested.distinct?.length) refused("distinct");

    const a = this.adapter;
    const childAlias = this.alias();
    const columns = this.lowerProjection(projection, childAlias, true);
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
    // The related domain enters where the SQL backend's `correlation` puts
    // it: on the target row, outside any quantifier.
    const domain = this.domainOf(edge.target, "related");
    if (domain) where.push(this.lowerSelector(domain, childAlias)!);
    if (nested.selector)
      where.push(this.lowerSelector(nested.selector, childAlias)!);

    const order = this.#order(edge.target, nested.orderBy, childAlias);
    // A negative `take` reads the window backwards; the decoder restores it.
    const backward = nested.take !== undefined && nested.take < 0;
    const presented = backward
      ? order.map((key) => ({
          ...key,
          descending: !key.descending,
          nulls: key.nulls === "first" ? ("last" as const) : ("first" as const),
        }))
      : order;
    const windowed =
      !edge.many || nested.take !== undefined || nested.skip !== undefined;
    const pageColumns = [...columns];
    for (const [index, [child]] of keys.entries())
      pageColumns.push(a.identifiers.aliased(child, KEY(index)));
    const qualify: Sql[] = [];
    if (windowed) {
      pageColumns.push(
        a.identifiers.aliased(
          a.relations.rank(
            keys.map(([child]) => child),
            this.#orderList(presented)
          ),
          RANK
        )
      );
      const rank = a.identifiers.escape(RANK);
      const skip = nested.skip ?? 0;
      if (skip > 0) qualify.push(a.operators.gt(rank, this.value(skip)));
      if (!edge.many) qualify.push(a.operators.eq(rank, this.value(1)));
      else if (nested.take !== undefined)
        qualify.push(
          a.operators.lte(rank, this.value(skip + Math.abs(nested.take)))
        );
    } else {
      for (const [index, key] of presented.entries())
        pageColumns.push(a.identifiers.aliased(key.expression, ORDER(index)));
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
    ).map(([name, leaf]) => [
      name,
      this.#carried(leaf, a.identifiers.column(pageAlias, name)),
    ]);
    for (const gate of projection.shape.gates ?? [])
      members.push([gate, a.identifiers.column(pageAlias, gate)]);
    const object = a.json.object(members);
    const within = windowed
      ? a.orderBy.asc(a.identifiers.column(pageAlias, RANK))
      : this.#orderList(
          presented.map((key, index) => ({
            ...key,
            expression: a.identifiers.column(pageAlias, ORDER(index)),
          }))
        );
    const aggregated = a.relations.arrayAgg(object, within);
    const read = a.subqueries.scalar(
      assembleAdapterSelect(a, {
        columns: edge.many ? aggregated : a.relations.first(aggregated),
        from: a.subqueries.correlate(qualified, pageAlias),
        where: a.operators.and(
          ...keys.map(([, parent], index) =>
            a.operators.eq(a.identifiers.column(pageAlias, KEY(index)), parent)
          )
        ),
      })
    );
    // Snowflake evaluates the subquery as a grouped join, so a parent with no
    // row has no group and reads NULL, whatever the aggregate would answer
    // over zero rows: the empty list is stated outside it (measured on a real
    // account, 2026-11-11).
    return edge.many ? a.expressions.coalesce(read, a.json.emptyArray()) : read;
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
          refused("an order by a related row, its _count or an aggregate");
        let descending: boolean;
        let nulls: "first" | "last" | undefined;
        if (direction === "asc" || direction === "desc")
          descending = direction === "desc";
        else if (isRecord(direction)) {
          if (direction._distance !== undefined)
            refused("an order by distance");
          descending = direction.sort === "desc";
          if (direction.nulls === "first" || direction.nulls === "last")
            nulls = direction.nulls;
        } else continue;
        ordered.add(field);
        // An operand the caller wrote, as the backend's own order spells it:
        // a read-gated field reads NULL on a row that does not carry it.
        const column = this.column(model, field, alias);
        tieDescending = descending;
        keys.push({
          expression:
            project?.guarded(this, model, field, column, alias) ?? column,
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

  /**
   * A page column carried inside the relation's document, in the spelling
   * its decoder reads: exact text for what a JSON number would round, hex for
   * bytes, and an ISO instant for a timestamp, which a VARIANT would otherwise
   * spell in the session's output format.
   */
  #carried(leaf: ProjectionShape | Leaf, column: Sql): Sql {
    const a = this.adapter;
    if (leaf.kind !== "scalar") return a.json.document(column);
    if (leaf.list)
      return leaf.type === "decimal" ||
        leaf.type === "bigint" ||
        leaf.type === "number"
        ? a.arrays.exactNumericProjection(column)
        : column;
    switch (leaf.type) {
      case "decimal":
      case "bigint":
        return a.expressions.cast(column, "text");
      case "number":
        return a.json.number(column);
      case "datetime":
        return a.relations.timestampText(column);
      case "date":
        return a.relations.dateText(column);
      case "time":
        return a.relations.timeText(column);
      case "blob":
        return a.expressions.caseWhen(
          [{ when: a.operators.isNull(column), then: a.literals.null() }],
          a.expressions.blobToHex(column)
        );
      default:
        return column;
    }
  }
}
