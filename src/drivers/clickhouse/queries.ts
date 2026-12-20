import { UnsupportedOperationError } from "@errors";
import {
  type PreparedDomain,
  type PreparedProjection,
  type PreparedSelector,
  readsRelation,
} from "@query-engine/raptor3/shared/query";
import type { CallScope } from "@query-engine/raptor3/shared/row-scope";
import type {
  Arguments,
  Input,
  ReadOperation,
} from "@query-engine/raptor3/shared/schema";
import { SqlQueries } from "@query-engine/raptor3/shared/sql-queries";
import type { AnyModel } from "@schema/model";
import { viewFacts } from "@schema/view/facts";

function refused(feature: string): never {
  throw new UnsupportedOperationError(
    `ClickHouse does not support ${feature}. Use a flat read or $queryRaw.`,
    { meta: { dialect: "clickhouse", feature } }
  );
}

function flat<T extends Pick<PreparedSelector, "predicate"> | undefined>(
  selector: T
): T {
  if (selector?.predicate && readsRelation(selector.predicate))
    refused("relation filters");
  return selector;
}

export class ClickHouseQueries extends SqlQueries {
  constructor(...args: ConstructorParameters<typeof SqlQueries>) {
    super(...args);
    if (!this.domain)
      for (const model of Object.values(this.schema.schema))
        if (viewFacts(model)) refused("s.view() declarations");
  }
  override under(domain: PreparedDomain, call?: CallScope) {
    return new ClickHouseQueries(
      this.schema,
      this.adapter,
      this.result,
      domain,
      call
    );
  }
  override read(model: AnyModel, operation: ReadOperation, args: Arguments) {
    if (args.cursor !== undefined) refused("cursor pagination");
    if (args.recurse) refused("recursive reads");
    const order = args.orderBy;
    for (const term of Array.isArray(order) ? order : order ? [order] : [])
      for (const name of Object.keys(term))
        if (Object.hasOwn(model["~"].state.relations, name))
          refused("relation ordering");
    return super.read(model, operation, args);
  }
  override lowerProjection(
    projection: PreparedProjection,
    alias?: string,
    visible = false
  ) {
    for (const field of projection.fields)
      if (
        field.kind === "relation" ||
        field.kind === "variants" ||
        field.kind === "counts" ||
        field.kind === "aggregates"
      )
        refused("relation selections");
    return super.lowerProjection(projection, alias, visible);
  }
  // Check the admitted predicate, including logical arms and extension domains.
  // Correlated EXISTS requires allow_experimental_correlated_subqueries on 25.8.
  override prepareSelector(
    model: AnyModel,
    where?: Input,
    unique?: boolean
  ): PreparedSelector;
  override prepareSelector(
    model: AnyModel,
    where: Input | undefined,
    unique: boolean,
    includeFacts: false
  ): Pick<PreparedSelector, "model" | "predicate">;
  override prepareSelector(
    model: AnyModel,
    where?: Input,
    unique = false,
    includeFacts = true
  ) {
    return flat(
      includeFacts
        ? super.prepareSelector(model, where, unique)
        : super.prepareSelector(model, where, unique, false)
    );
  }
  protected override scope(...args: Parameters<SqlQueries["scope"]>) {
    return flat(super.scope(...args));
  }
  override lowerSelector(
    selector: Pick<PreparedSelector, "model" | "predicate">,
    alias?: string
  ) {
    return super.lowerSelector(flat(selector), alias);
  }
}
