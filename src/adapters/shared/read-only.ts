import type { BatchReferenceSqlAdapter } from "../adapter-core-types";
import { createNamedConstraintIdentities } from "../constraint-identity";
import type { DatabaseAdapter } from "../database-adapter";

export interface ReadOnlyWriteParts {
  readonly set: DatabaseAdapter["set"];
  readonly mutations: DatabaseAdapter["mutations"];
  readonly assertions: DatabaseAdapter["assertions"];
  readonly lastInsertId: DatabaseAdapter["lastInsertId"];
  readonly batchRefs: BatchReferenceSqlAdapter;
  readonly constraints: ReturnType<typeof createNamedConstraintIdentities>;
}

/** Write-only adapter surfaces that read-only dialects refuse uniformly. */
export function createReadOnlyWriteParts(
  write: () => never
): ReadOnlyWriteParts {
  return {
    set: {
      assign: write,
      increment: write,
      decrement: write,
      multiply: write,
      divide: write,
      push: write,
      unshift: write,
    },
    mutations: {
      skipDuplicatesStrategy: "recoverableUniqueError",
      insert: write,
      insertAbsent: write,
      insertDefault: write,
      update: write,
      updateFrom: write,
      delete: write,
      returning: write,
      onConflict: write,
      onConflictUpdate: write,
      skipDuplicates: write,
    },
    assertions: {
      exists: write,
      notExists: write,
    },
    lastInsertId: write,
    batchRefs: {
      setup: write,
      cleanup: write,
      store: write,
      read: write,
    },
    constraints: createNamedConstraintIdentities(write),
  };
}
