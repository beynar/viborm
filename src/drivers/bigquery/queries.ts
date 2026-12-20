import type { BigQueryAdapter } from "@adapters/databases/bigquery/bigquery-adapter";
import { encodeBigQueryAlias } from "@adapters/databases/bigquery/identifiers";
import { UnsupportedOperationError } from "@errors";
import type {
  Leaf,
  PreparedDomain,
  ProjectionShape,
  Queries,
  Read,
} from "@query-engine/raptor3/shared/query";
import type { CallScope } from "@query-engine/raptor3/shared/row-scope";
import type {
  Arguments,
  ReadOperation,
} from "@query-engine/raptor3/shared/schema";
import type { SqlQueries } from "@query-engine/raptor3/shared/sql-queries";
import { physicalField } from "@query-engine/raptor3/shared/storage";
import type { AnyModel } from "@schema/model";
import type { Sql } from "@sql";
import { WindowedRelationQueries } from "../shared/windowed-relation-queries";

export class BigQueryQueries extends WindowedRelationQueries {
  declare readonly adapter: BigQueryAdapter;

  constructor(...args: ConstructorParameters<typeof SqlQueries>) {
    super("BigQuery", ...args);
  }

  override under(domain: PreparedDomain, call?: CallScope): Queries {
    return new BigQueryQueries(
      this.schema,
      this.adapter,
      this.result,
      domain,
      call
    );
  }

  override read(
    model: AnyModel,
    operation: ReadOperation,
    args: Arguments
  ): Read {
    for (const field of args.distinct ?? [])
      if (physicalField(this.schema, model, field).state.type === "number")
        throw new UnsupportedOperationError(
          "BigQuery cannot partition a distinct read by FLOAT64.",
          { meta: { dialect: "bigquery", feature: "distinct", field } }
        );
    return super.read(model, operation, args);
  }

  // BigQuery cannot de-correlate scalar subqueries that return ARRAY or STRUCT,
  // and rewrites output column/STRUCT aliases containing `$` or `:` to `f0_`.
  protected override readonly usesProjectionJoins = true;
  protected override readonly internalPrefix = "__bq_";
  protected override projectAlias(name: string): string {
    return encodeBigQueryAlias(name);
  }

  // ARRAY_AGG accepts ASC/DESC alone. Rank nullable terms in the window,
  // where GoogleSQL can place NULLs explicitly even on an unlimited page.
  protected override readonly rankNullableOrder = true;

  /** The REST decoder keeps BYTES in records as base64. Only a selected
   * blob scalar needs the nested reader's hex representation. */
  protected carried(leaf: ProjectionShape | Leaf, column: Sql): Sql {
    return leaf.kind === "scalar" && leaf.type === "blob"
      ? this.adapter.expressions.blobToHex(column)
      : column;
  }
}
