import type { BigQueryAdapter } from "@adapters/databases/bigquery/bigquery-adapter";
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

  // ARRAY_AGG accepts ASC/DESC alone. Rank nullable terms in the window,
  // where GoogleSQL can place NULLs explicitly even on an unlimited page.
  protected override readonly rankNullableOrder = true;

  /** The page already spells exact numerics as text. JSON would encode
   * BYTES as base64, while VibORM's nested blob reader expects hex. */
  protected carried(leaf: ProjectionShape | Leaf, column: Sql): Sql {
    return leaf.kind === "scalar" && leaf.type === "blob"
      ? this.adapter.expressions.blobToHex(column)
      : column;
  }
}
