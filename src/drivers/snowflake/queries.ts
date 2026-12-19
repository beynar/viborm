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

import type { SnowflakeAdapter } from "@adapters/databases/snowflake/snowflake-adapter";
import type {
  Leaf,
  PreparedDomain,
  ProjectionShape,
  Queries,
} from "@query-engine/raptor3/shared/query";
import type { CallScope } from "@query-engine/raptor3/shared/row-scope";
import type { SqlQueries } from "@query-engine/raptor3/shared/sql-queries";
import type { Sql } from "@sql";
import { WindowedRelationQueries } from "../shared/windowed-relation-queries";

export class SnowflakeQueries extends WindowedRelationQueries {
  declare readonly adapter: SnowflakeAdapter;

  constructor(...args: ConstructorParameters<typeof SqlQueries>) {
    super("Snowflake", ...args);
  }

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
   * A page column carried inside the relation's document, in the spelling
   * its decoder reads: exact text for what a JSON number would round, hex for
   * bytes, and an ISO instant for a timestamp, which a VARIANT would otherwise
   * spell in the session's output format.
   */
  protected carried(leaf: ProjectionShape | Leaf, column: Sql): Sql {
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
