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
  Input,
  ReadOperation,
} from "@query-engine/raptor3/shared/schema";
import type { SqlQueries } from "@query-engine/raptor3/shared/sql-queries";
import { physicalField } from "@query-engine/raptor3/shared/storage";
import type { AnyModel } from "@schema/model";
import type { Sql } from "@sql";
import { isRecord } from "@validation/value-guards";
import { WindowedRelationQueries } from "../shared/windowed-relation-queries";

type ObjectProjectionShape = Extract<ProjectionShape, { kind: "object" }>;

const STRUCT_SHAPES = new WeakSet<ProjectionShape>();

function needsAliasRestore(shape: ObjectProjectionShape): boolean {
  if (shape.gates?.some((gate) => encodeBigQueryAlias(gate) !== gate))
    return true;
  for (const [name, nested] of Object.entries(shape.fields)) {
    if (encodeBigQueryAlias(name) !== name) return true;
    if (nested.kind === "collection") {
      if (nested.row.kind === "object" && needsAliasRestore(nested.row))
        return true;
    } else if (
      nested.kind === "object" &&
      STRUCT_SHAPES.has(nested) &&
      needsAliasRestore(nested)
    )
      return true;
  }
  return false;
}

function restoreRow(shape: ObjectProjectionShape, row: Input): Input {
  const out: Input = {};
  for (const [name, nested] of Object.entries(shape.fields)) {
    const wire = encodeBigQueryAlias(name);
    if (!Object.hasOwn(row, wire)) continue;
    let member = row[wire];
    if (nested.kind === "collection") {
      const rowShape = nested.row;
      if (rowShape.kind === "object" && Array.isArray(member))
        member = member.map((item) =>
          isRecord(item) ? restoreRow(rowShape, item) : item
        );
    } else if (
      nested.kind === "object" &&
      STRUCT_SHAPES.has(nested) &&
      isRecord(member)
    )
      member = restoreRow(nested, member);
    Object.defineProperty(out, name, {
      value: member,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  for (const gate of shape.gates ?? []) {
    const wire = encodeBigQueryAlias(gate);
    if (!Object.hasOwn(row, wire)) continue;
    Object.defineProperty(out, gate, {
      value: row[wire],
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out;
}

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
  // `__vba_` with non-hex suffixes (`__vba_k0`, `__vba_o0`, `__vba_rn`, `__vba_v`)
  // is disjoint from every `encodeBigQueryAlias` output, even case-insensitively.
  protected override readonly usesProjectionJoins = true;
  protected override readonly internalPrefix = "__vba_";
  protected override projectAlias(name: string): string {
    return encodeBigQueryAlias(name);
  }
  protected override recordRelationShape(shape: ProjectionShape): void {
    STRUCT_SHAPES.add(shape);
  }

  override decodeProjection(
    shape: ProjectionShape,
    rows: Input[] | unknown[][],
    internal = false,
    columns?: readonly string[]
  ): Input[] {
    if (
      columns === undefined &&
      shape.kind === "object" &&
      rows.length > 0 &&
      needsAliasRestore(shape)
    ) {
      const restored: Input[] = [];
      for (const row of rows) {
        if (!isRecord(row))
          return super.decodeProjection(shape, rows, internal, columns);
        restored.push(restoreRow(shape, row));
      }
      return super.decodeProjection(shape, restored, internal, columns);
    }
    return super.decodeProjection(shape, rows, internal, columns);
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
