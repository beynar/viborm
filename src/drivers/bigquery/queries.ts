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
import { groupedColumn } from "@validation/model/args/time-step";
import { isRecord } from "@validation/value-guards";
import { WindowedRelationQueries } from "../shared/windowed-relation-queries";

type ObjectProjectionShape = Extract<ProjectionShape, { kind: "object" }>;
type AliasEncoder = (name: string) => string;

interface SchemaAliasFacts {
  readonly collisions: ReadonlyMap<string, string>;
  readonly restore: WeakMap<ObjectProjectionShape, boolean>;
}

const STRUCT_SHAPES = new WeakSet<ProjectionShape>();
const SCHEMA_ALIASES = new WeakMap<object, SchemaAliasFacts>();
const AGGREGATE_KEYS = [
  "_all",
  "_count",
  "_aggregate",
  "_sum",
  "_avg",
  "_min",
  "_max",
  "_distance",
];

// Assign bounded `__vba_x<n>` aliases to case-colliding member names across the
// schema. `x` is non-hex so these stay disjoint from hex-encoded `__vba_<hex>`
// aliases and internal paging keys (`k`, `o`, `rn`, `v`), and stay well below
// BigQuery's 300-character column alias limit regardless of field name length.
function aliasFactsOf(
  schema: ConstructorParameters<typeof SqlQueries>[0]
): SchemaAliasFacts {
  const cached = SCHEMA_ALIASES.get(schema);
  if (cached) return cached;
  const byLower = new Map<string, Set<string>>();
  const add = (name: string) => {
    const lower = name.toLowerCase();
    let names = byLower.get(lower);
    if (!names) {
      names = new Set();
      byLower.set(lower, names);
    }
    names.add(name);
  };
  for (const key of AGGREGATE_KEYS) add(key);
  for (const model of Object.values(schema.schema)) {
    for (const name of model["~"].scalarFieldNames) add(name);
    for (const name of Object.keys(model["~"].state.relations)) add(name);
  }
  const collisions = new Map<string, string>();
  let index = 0;
  for (const names of byLower.values()) {
    if (names.size < 2) continue;
    for (const name of [...names].sort())
      collisions.set(name, `__vba_x${index++}`);
  }
  const facts: SchemaAliasFacts = { collisions, restore: new WeakMap() };
  SCHEMA_ALIASES.set(schema, facts);
  return facts;
}

function needsAliasRestore(
  shape: ObjectProjectionShape,
  project: AliasEncoder,
  cache: WeakMap<ObjectProjectionShape, boolean>
): boolean {
  const cached = cache.get(shape);
  if (cached !== undefined) return cached;
  let restore = false;
  if (shape.gates?.some((gate) => project(gate) !== gate)) restore = true;
  else
    for (const [name, nested] of Object.entries(shape.fields)) {
      if (project(name) !== name) {
        restore = true;
        break;
      }
      if (nested.kind === "collection") {
        if (
          nested.row.kind === "object" &&
          needsAliasRestore(nested.row, project, cache)
        ) {
          restore = true;
          break;
        }
      } else if (
        nested.kind === "object" &&
        STRUCT_SHAPES.has(nested) &&
        needsAliasRestore(nested, project, cache)
      ) {
        restore = true;
        break;
      }
    }
  cache.set(shape, restore);
  return restore;
}

function restoreRow(
  shape: ObjectProjectionShape,
  row: Input,
  project: AliasEncoder
): Input {
  const out: Input = {};
  for (const [name, nested] of Object.entries(shape.fields)) {
    const wire = project(name);
    if (!Object.hasOwn(row, wire)) continue;
    let member = row[wire];
    if (nested.kind === "collection") {
      const rowShape = nested.row;
      if (rowShape.kind === "object" && Array.isArray(member))
        member = member.map((item) =>
          isRecord(item) ? restoreRow(rowShape, item, project) : item
        );
    } else if (
      nested.kind === "object" &&
      STRUCT_SHAPES.has(nested) &&
      isRecord(member)
    )
      member = restoreRow(nested, member, project);
    Object.defineProperty(out, name, {
      value: member,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  for (const gate of shape.gates ?? []) {
    const wire = project(gate);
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

// GoogleSQL PARTITION BY (used by distinct emulation) forbids FLOAT64, JSON and
// ARRAY. GROUP BY allows FLOAT64, forbids JSON, and VibORM orders grouped rows
// by every grouped key — which GoogleSQL ORDER BY forbids on ARRAY.
function distinctUnsupportedKind(
  state: ReturnType<typeof physicalField>["state"]
): string | undefined {
  if (state.array) return "ARRAY";
  if (state.type === "number") return "FLOAT64";
  if (state.type === "json") return "JSON";
  return undefined;
}

function groupByUnsupportedReason(
  state: ReturnType<typeof physicalField>["state"]
): string | undefined {
  if (state.type === "json") return "BigQuery cannot group rows by JSON.";
  if (state.array) return "BigQuery cannot order grouped rows by ARRAY.";
  return undefined;
}

export class BigQueryQueries extends WindowedRelationQueries {
  declare readonly adapter: BigQueryAdapter;
  readonly #aliases: SchemaAliasFacts;

  constructor(...args: ConstructorParameters<typeof SqlQueries>) {
    super("BigQuery", ...args);
    this.#aliases = aliasFactsOf(args[0]);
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
    for (const field of args.distinct ?? []) {
      const kind = distinctUnsupportedKind(
        physicalField(this.schema, model, field).state
      );
      if (kind)
        throw new UnsupportedOperationError(
          `BigQuery cannot partition a distinct read by ${kind}.`,
          { meta: { dialect: "bigquery", feature: "distinct", field } }
        );
    }
    if (operation === "groupBy")
      for (const entry of args.by ?? []) {
        const { field } = groupedColumn(entry);
        const message = groupByUnsupportedReason(
          physicalField(this.schema, model, field).state
        );
        if (message)
          throw new UnsupportedOperationError(message, {
            meta: { dialect: "bigquery", feature: "groupBy", field },
          });
      }
    return super.read(model, operation, args);
  }

  // BigQuery cannot de-correlate scalar subqueries that return ARRAY or STRUCT,
  // and rewrites output column/STRUCT aliases containing `$` or `:` to `f0_`.
  // `__vba_` with non-hex suffixes (`__vba_k0`, `__vba_o0`, `__vba_rn`, `__vba_v`)
  // is disjoint from every `encodeBigQueryAlias` output, even case-insensitively.
  protected override readonly usesProjectionJoins = true;
  protected override readonly internalPrefix = "__vba_";
  protected override projectAlias(name: string): string {
    return this.#aliases.collisions.get(name) ?? encodeBigQueryAlias(name);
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
    const project = (name: string) => this.projectAlias(name);
    if (
      columns === undefined &&
      shape.kind === "object" &&
      rows.length > 0 &&
      needsAliasRestore(shape, project, this.#aliases.restore)
    ) {
      const restored: Input[] = [];
      for (const row of rows) {
        if (!isRecord(row))
          return super.decodeProjection(shape, rows, internal, columns);
        restored.push(restoreRow(shape, row, project));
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
