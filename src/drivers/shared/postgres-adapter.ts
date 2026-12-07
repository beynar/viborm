import type { PgVectorOptions } from "@adapters/database-adapter";
import type { PostgresFulltextEngine } from "@adapters/databases/postgres/fulltext/types";
import { PostgresAdapter } from "@adapters/databases/postgres/postgres-adapter";
import { ClientInitializationError, unsupportedVector } from "@errors";
import { defineImmutableDriverFact } from "./driver-options";

/**
 * Install a PostgreSQL driver's adapter: `pgvector` alone decides the vector
 * capability (and optional HNSW search tuning), `postgis` the spatial one,
 * `fulltext` the pluggable PostgreSQL full-text engine (defaults to built-in
 * `tsvectorFulltext()`), `sharedRelationBodies` whether a statement states
 * each relation body it repeats once (the default: the answers are the same
 * and the statement smaller; `false` keeps every body inline, as 1.2.4 spelled
 * it), `relationsPerStatement` the relations a statement may reference before
 * it trades plans for fewer (absent: unbounded until the server says otherwise,
 * `relation-bound.ts`; PlanetScale Neki needs 256).
 */
export function installPostgresAdapter(
  driver: object,
  namespace: string | undefined,
  options: {
    readonly pgvector?: boolean | PgVectorOptions;
    readonly postgis?: boolean;
    readonly fulltext?: PostgresFulltextEngine;
    readonly sharedRelationBodies?: boolean;
    readonly relationsPerStatement?: number;
  }
): void {
  const pgvectorEnabled =
    options.pgvector === true ||
    (typeof options.pgvector === "object" && options.pgvector !== null);
  const pgvectorOptions =
    typeof options.pgvector === "object" && options.pgvector !== null
      ? options.pgvector
      : undefined;
  const adapter = new PostgresAdapter(
    namespace,
    options.postgis === true,
    options.fulltext,
    pgvectorOptions
  );
  adapter.capabilities.supportsVector = pgvectorEnabled;
  const bound = options.relationsPerStatement;
  // A bound of 0, a fraction or NaN would escalate every statement or none.
  if (bound !== undefined && !(Number.isSafeInteger(bound) && bound > 0))
    throw new ClientInitializationError(
      `"relationsPerStatement" must be positive int; got ${typeof bound === "number" ? bound : typeof bound}.`
    );
  if (options.sharedRelationBodies !== false) {
    adapter.capabilities.sharesRelationBodies = true;
    adapter.capabilities.relationsPerStatement = bound;
  }
  if (!pgvectorEnabled) adapter.vector = unsupportedVector;
  defineImmutableDriverFact(driver, "adapter", adapter);
}
