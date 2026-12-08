import type { AnyDriver } from "../../drivers/driver";
import { MigrationError, VibORMErrorCode } from "../../errors";
import type { ResolvedRelationIndex } from "../../schema/validation/relation-resolution";
import { admitLiveMigrationCapability } from "../admission";
import { getPushMigrationDriver, type MigrationClient } from "../client-driver";
import {
  type DiffOptions,
  diff,
  type IndexPredicateCanonicalizer,
  isDestructiveOperation,
} from "../differ";
import type { MigrationDriver } from "../drivers";
import { emptyManagedSnapshot } from "../empty-snapshot";
import { applyNativeRename } from "../native-rename";
import {
  alwaysAddDropResolver,
  ambiguousDropKey,
  ambiguousToResolveChange,
  approveDestructiveOperations,
  resolveAmbiguousChanges,
  validateResolveResult,
} from "../resolver";
import { serializeResolvedModels } from "../serializer";
import type {
  AmbiguousChange,
  ChangeResolution,
  DiffOperation,
  DiffResult,
  ResolveCallback,
  Resolver,
  SchemaSnapshot,
} from "../types";
import { prepareSchemaProgram, sortOperations } from "../utils";
import {
  applyForceEnumResolutions,
  applyResolvedEnumMappings,
  detectEnumValueRemovals,
  type EnumRemoval,
  resolveEnumValueRemovalMappings,
} from "./enum-removals";
import {
  formatAmbiguousChangeDescription,
  formatDestructiveOperation,
} from "./format";

export { getPushMigrationDriver, type MigrationClient } from "../client-driver";

export interface PushOptions {
  /** Planner-only auto-resolution; public V1 push does not expose this key. */
  force?: boolean;
  /**
   * Skip schema validation before pushing. Validation catches definition
   * errors that would otherwise corrupt data silently (e.g. two relation
   * pairs sharing one junction table) — only skip it when deliberately
   * pushing a shape the validator flags.
   */
  skipValidation?: boolean;
  /** Preview SQL without executing */
  dryRun?: boolean;
  /**
   * Rebuild from the empty snapshot. Public V1 requires preview consent before
   * executing the resulting force-reset plan.
   */
  forceReset?: boolean;
  /**
   * Unified callback for resolving changes that require user input.
   * Called once per change, allowing granular control over each decision.
   *
   * Each change has methods for valid resolutions:
   * - Destructive: `change.proceed()`, `change.reject()`
   * - Ambiguous: `change.rename()`, `change.addAndDrop()`, `change.reject()`
   * - Enum value removal: `change.mapValues({...})`, `change.useNull()`, `change.reject()`
   *
   * A change the callback leaves undecided (returns `undefined`) refuses the
   * plan with MIGRATION_DESTRUCTIVE_REJECTED. Public `migrations.push()` has no
   * `force`; only the planner-internal `force` above turns an undecided change
   * into add+drop, acceptance or NULL.
   *
   * @example
   * ```ts
   * // Accept dropping a column, refuse everything else
   * await migrations.push({
   *   dryRun: true,
   *   resolve: async (change) => {
   *     if (change.type === "destructive" && change.operation === "dropColumn") {
   *       return change.proceed();
   *     }
   *     return change.reject();
   *   },
   * });
   * ```
   */
  resolve?: ResolveCallback;
  /** Installed PostgreSQL extensions probed once by push (`name -> version`). */
  installedExtensions?: ReadonlyMap<string, string> | undefined;
}

// Push deliberately carries NO storage owner. Ordinary push and force-reset
// synchronize the live namespace and nothing else: they read no journal, write
// no journal or snapshot, and cannot rewrite an estate's history as a side
// effect of a schema sync.

export interface PushPlan {
  operations: DiffOperation[];
  currentSchema: SchemaSnapshot;
}

/**
 * Introspects the current database schema without making any changes.
 * Useful for debugging or displaying current state.
 *
 * It changes nothing, but it READS live state, so it is a live migration
 * command and takes the one shared admission owner like every other one —
 * before any provider work. Without this gate an unbound MySQL client would
 * publish an inventory of whatever database its connection happened to default
 * to, which is exactly the ambient-default target §3.3 refuses to accept.
 * `push({ dryRun: true })` performs the same introspection behind the same
 * `read-only` admission; this entry point must not be the way around it.
 */
export async function introspect(
  client: MigrationClient
): Promise<SchemaSnapshot> {
  const migrationDriver = getPushMigrationDriver(client);
  admitLiveMigrationCapability(migrationDriver, "read-only", "introspect()");
  return introspectSchema(client.$driver, migrationDriver);
}

export async function introspectSchema(
  driver: AnyDriver,
  migrationDriver: MigrationDriver
): Promise<SchemaSnapshot> {
  return migrationDriver.introspect((sql, params) =>
    driver._executeRaw(sql, params)
  );
}

/**
 * Hands the differ a way to ask the database for its own spelling of a declared
 * partial-index predicate (Decision 7.4). Returns undefined when nobody can
 * answer, and the differ then compares the two texts raw — the reading that
 * plans a drop and a create, which is the safe direction.
 *
 * The whole canonicalization runs inside ONE transaction, for two reasons that
 * both matter: it pins a single connection (the scratch objects it needs exist
 * only inside their transaction, and a pool hands out a different connection
 * per statement), and a failure anywhere rolls the scratch away instead of
 * leaving it attached to a table this push may be about to drop.
 */
function buildIndexPredicateCanonicalizer(
  driver: AnyDriver,
  migrationDriver: MigrationDriver
): IndexPredicateCanonicalizer | undefined {
  const canonicalize = migrationDriver.canonicalizeIndexPredicates;
  if (!(canonicalize && driver.supportsTransactions)) return;

  return async (tableName, predicates) => {
    try {
      return await driver.withTransaction((tx) =>
        canonicalize.call(
          migrationDriver,
          tableName,
          predicates,
          (sql, params) => tx._executeRaw(sql, params)
        )
      );
    } catch {
      // Fail closed, and stay out of the way. A predicate the database cannot
      // parse, a connection that refused, a dialect that changed under us —
      // none of it may make a push fail, and none of it may be read as "these
      // two predicates are the same". Answering nothing leaves the differ with
      // the raw texts, which is exactly the pre-7.4 behavior.
      return predicates.map(() => undefined);
    }
  };
}

/**
 * The COMPLETE empty-to-desired program, compiled before a force-reset entry.
 *
 * §6.2: "Before entry, serialize and validate the desired schema, resolve its
 * relation index, compile the empty-to-desired DDL, and prove that program
 * contains no commit-boundary statement." Diffing against the LIVE database
 * would describe a program for a database this command is about to empty, so
 * the baseline is the empty snapshot — the state the clear produces.
 *
 * Nothing here reads live state, so it runs before the clear and its result is
 * what the one locked transaction executes.
 */
export async function planRebuildFromEmpty(
  client: MigrationClient,
  migrationDriver: MigrationDriver,
  options: PushOptions,
  relations: ResolvedRelationIndex
): Promise<PushPlan> {
  const desired = serializeResolvedModels(
    client.$schema,
    migrationDriver,
    relations,
    options.installedExtensions
  );
  const current = emptyManagedSnapshot();
  const diffOptions: DiffOptions = {
    projectRename: migrationDriver.projectNativeRename.bind(migrationDriver),
    refuseConstraintNameChurn:
      migrationDriver.capabilities.introspectionReadsConstraintNames,
    matchConstraintsByShape:
      !migrationDriver.capabilities.introspectionReadsConstraintNames,
  };
  const diffResult = await diff(current, desired, diffOptions);
  const operations = await resolvePushOperations(
    diffResult,
    desired,
    current,
    options,
    diffOptions
  );

  return {
    operations: prepareSchemaProgram(
      operations,
      current,
      desired,
      migrationDriver
    ),
    currentSchema: current,
  };
}

export async function planPush(
  client: MigrationClient,
  migrationDriver: MigrationDriver,
  options: PushOptions,
  relations: ResolvedRelationIndex
): Promise<PushPlan> {
  const desired = serializeResolvedModels(
    client.$schema,
    migrationDriver,
    relations,
    options.installedExtensions
  );
  // Live introspection sees the private columns and index, but a text
  // discriminator cannot reveal historical public/stored member mappings.
  // Push therefore compares structure only. Stored-value history is owned by
  // file-based generate(), where both serialized snapshots are available.
  const current = withDeclaredGeneratedExpressions(
    withDeclaredViews(
      withDeclaredRawTemplates(
        await introspectSchema(client.$driver, migrationDriver),
        desired
      ),
      desired
    ),
    desired
  );
  const diffOptions: DiffOptions = {
    projectRename: migrationDriver.projectNativeRename.bind(migrationDriver),
    canonicalizeIndexPredicate: buildIndexPredicateCanonicalizer(
      client.$driver,
      migrationDriver
    ),
    // `current` was just introspected. Where that introspection cannot read a
    // constraint's name back, the name it carries is a synthesis and matching
    // on it would make every unchanged constraint read as a change.
    refuseConstraintNameChurn:
      migrationDriver.capabilities.introspectionReadsConstraintNames,
    matchConstraintsByShape:
      !migrationDriver.capabilities.introspectionReadsConstraintNames,
  };
  const diffResult = await diff(current, desired, diffOptions);
  const operations = await resolvePushOperations(
    diffResult,
    desired,
    current,
    options,
    diffOptions
  );

  return {
    operations: prepareSchemaProgram(
      operations,
      current,
      desired,
      migrationDriver
    ),
    currentSchema: current,
  };
}

/**
 * The live generated columns with the expressions the schema declares for them.
 * PostgreSQL's introspection keeps only `{ stored, hash }` on unchanged
 * generated columns; rehydrating `expression` by `(table, column, hash)` lets
 * `ALTER COLUMN TYPE` on a referenced base column drop and recreate dependent
 * generated columns safely during `push()`.
 */
function withDeclaredGeneratedExpressions(
  current: SchemaSnapshot,
  desired: SchemaSnapshot
): SchemaSnapshot {
  const expressions = new Map<string, string>();
  for (const table of desired.tables) {
    for (const col of table.columns) {
      if (col.generated?.expression !== undefined) {
        expressions.set(
          `${table.name}\0${col.name}\0${col.generated.hash}`,
          col.generated.expression
        );
      }
    }
  }
  if (expressions.size === 0) return current;
  return {
    ...current,
    tables: current.tables.map((table) => ({
      ...table,
      columns: table.columns.map((col) => {
        if (!col.generated || col.generated.expression !== undefined)
          return col;
        const expression = expressions.get(
          `${table.name}\0${col.name}\0${col.generated.hash}`
        );
        return expression === undefined
          ? col
          : { ...col, generated: { ...col.generated, expression } };
      }),
    })),
  };
}

/**
 * The live raw indexes with the templates the schema declares for them. A
 * database holds a raw index's rendered text and its marker, never the
 * template, and a statement that re-creates the index as it is (a SQLite table
 * rebuild, a SurrealDB table moved under a new name) renders that template. A
 * template is the declared one when its index has the same name and hash.
 */
function withDeclaredRawTemplates(
  current: SchemaSnapshot,
  desired: SchemaSnapshot
): SchemaSnapshot {
  const templates = new Map<string, string>();
  for (const table of desired.tables)
    for (const index of table.indexes)
      if (index.raw?.template !== undefined)
        templates.set(`${index.name}\0${index.raw.hash}`, index.raw.template);
  if (templates.size === 0) return current;
  return {
    ...current,
    tables: current.tables.map((table) => ({
      ...table,
      indexes: table.indexes.map((index) => {
        if (!index.raw) return index;
        const { hash } = index.raw;
        const template = templates.get(`${index.name}\0${hash}`);
        return template === undefined
          ? index
          : { ...index, raw: { hash, template } };
      }),
    })),
  };
}

/**
 * The live views with the definitions the schema declares for them. A
 * database holds a view's rewritten text and its marker, never the body it
 * was given, and MySQL and SQLite do not say what a view reads; a view whose
 * name and hash are declared is the declared one, body and reads included.
 * What the database holds stays the database's: a materialized view's indexes
 * are compared as they are.
 */
function withDeclaredViews(
  current: SchemaSnapshot,
  desired: SchemaSnapshot
): SchemaSnapshot {
  if (current.views === undefined || desired.views === undefined)
    return current;
  const declared = new Map(
    desired.views.map((view) => [`${view.name}\0${view.hash}`, view])
  );
  return {
    ...current,
    views: current.views.map((view) => {
      const kept = declared.get(`${view.name}\0${view.hash}`);
      const { sql, dependsOn } = kept ?? view;
      // A view kept by triggers keeps the objects the database holds, and
      // takes how it is stored from its declaration.
      const storage = kept?.auto?.storage;
      return {
        ...view,
        sql,
        dependsOn,
        ...(view.auto && storage ? { auto: { ...view.auto, storage } } : {}),
      };
    }),
  };
}

async function resolvePushOperations(
  diffResult: DiffResult,
  desired: SchemaSnapshot,
  current: SchemaSnapshot,
  options: PushOptions,
  diffOptions: DiffOptions
): Promise<DiffOperation[]> {
  const force = options.force ?? false;
  const allEnumRemovals = detectEnumValueRemovals(
    diffResult.operations,
    current
  );

  if (options.resolve) {
    return resolveWithCallback(
      diffResult,
      current,
      desired,
      diffOptions,
      allEnumRemovals,
      options.resolve,
      force
    );
  }

  if (force) {
    const resolvedOperations = await resolveAmbiguousChanges(
      diffResult,
      current,
      desired,
      alwaysAddDropResolver,
      diffOptions
    );
    return applyForceEnumResolutions(resolvedOperations, allEnumRemovals);
  }

  rejectUnresolvedChanges(diffResult, allEnumRemovals);
  return [...diffResult.operations];
}

async function resolveWithCallback(
  diffResult: DiffResult,
  current: SchemaSnapshot,
  desired: SchemaSnapshot,
  diffOptions: DiffOptions,
  enumRemovals: EnumRemoval[],
  resolve: ResolveCallback,
  force = false
): Promise<DiffOperation[]> {
  const admittedAmbiguousDrops = new Set<string>();
  const ambiguityResolver: Resolver = async (changes) => {
    const resolutions = new Map<AmbiguousChange, ChangeResolution>();
    for (const change of changes) {
      const resolveChange = ambiguousToResolveChange(change);
      const result = validateResolveResult(
        "ambiguous",
        resolveChange,
        await resolve(resolveChange)
      );

      if (result === "reject") {
        throw new MigrationError(
          `Change rejected: ${resolveChange.description}`,
          VibORMErrorCode.MIGRATION_DESTRUCTIVE_REJECTED
        );
      }
      if (result === undefined) {
        if (force) {
          resolutions.set(change, { type: "addAndDrop" });
          admittedAmbiguousDrops.add(ambiguousDropKey(change));
          continue;
        }
        const advice =
          change.type === "ambiguousTable"
            ? `Exclude "${change.droppedTable}" via migrations.tables or return change.rename() / change.addAndDrop().`
            : "Return change.rename() or change.addAndDrop().";
        throw new MigrationError(
          `Unresolved ambiguous change: ${resolveChange.description}\n${advice}`,
          VibORMErrorCode.MIGRATION_DESTRUCTIVE_REJECTED
        );
      }
      resolutions.set(change, {
        type: result === "rename" ? "rename" : "addAndDrop",
      });
      if (result !== "rename") {
        admittedAmbiguousDrops.add(ambiguousDropKey(change));
      }
    }
    return resolutions;
  };

  const resolvedOperations = await resolveAmbiguousChanges(
    diffResult,
    current,
    desired,
    ambiguityResolver,
    diffOptions
  );
  const resolvedEnumRemovals = retargetEnumRemovals(
    enumRemovals,
    current,
    resolvedOperations,
    diffOptions.projectRename
  );
  await approveDestructiveOperations(
    resolvedOperations,
    resolve,
    force,
    admittedAmbiguousDrops
  );
  const finalOperations: DiffOperation[] = resolvedOperations.filter(
    (op) => op.type !== "alterEnum"
  );
  const enumColumnMappings = await resolveEnumValueRemovalMappings(
    resolvedEnumRemovals,
    resolve,
    force
  );

  finalOperations.push(
    ...applyResolvedEnumMappings(resolvedOperations, enumColumnMappings)
  );

  return sortOperations(finalOperations, { currentSchema: current });
}

function retargetEnumRemovals(
  removals: EnumRemoval[],
  current: SchemaSnapshot,
  operations: DiffOperation[],
  projectRename: typeof applyNativeRename = applyNativeRename
): EnumRemoval[] {
  let renamedCurrent = current;
  for (const operation of operations) {
    if (operation.type === "renameTable" || operation.type === "renameColumn") {
      renamedCurrent = projectRename(renamedCurrent, operation);
    }
  }

  return removals.map((removal) => {
    const tablePosition = current.tables.findIndex(
      (table) => table.name === removal.tableName
    );
    const currentTable = current.tables[tablePosition];
    const columnPosition = currentTable?.columns.findIndex(
      (column) => column.name === removal.columnName
    );
    const table = renamedCurrent.tables[tablePosition];
    const column =
      columnPosition === undefined ? undefined : table?.columns[columnPosition];
    if (!(currentTable && table && column)) {
      throw new MigrationError(
        `Cannot retarget enum removal for "${removal.tableName}.${removal.columnName}" through the accepted renames.`,
        VibORMErrorCode.INTERNAL_ERROR
      );
    }
    return { ...removal, tableName: table.name, columnName: column.name };
  });
}

function rejectUnresolvedChanges(
  diffResult: {
    operations: DiffOperation[];
    ambiguousChanges: AmbiguousChange[];
  },
  enumRemovalsNeedingResolution: EnumRemoval[]
): void {
  const destructiveOps = diffResult.operations.filter(isDestructiveOperation);
  const hasAmbiguous = diffResult.ambiguousChanges.length > 0;

  if (
    destructiveOps.length === 0 &&
    !hasAmbiguous &&
    enumRemovalsNeedingResolution.length === 0
  ) {
    return;
  }

  const descriptions: string[] = [];

  for (const op of destructiveOps) {
    descriptions.push(formatDestructiveOperation(op));
  }

  for (const change of diffResult.ambiguousChanges) {
    descriptions.push(formatAmbiguousChangeDescription(change));
  }

  for (const removal of enumRemovalsNeedingResolution) {
    descriptions.push(
      `[enumValueRemoval] "${removal.tableName}.${removal.columnName}" uses enum "${removal.enumName}" - removing values: ${removal.removedValues.join(", ")} (non-nullable)`
    );
  }

  throw new MigrationError(
    `Changes require resolution:\n${descriptions.join("\n")}\n\nProvide a resolve callback.`,
    VibORMErrorCode.MIGRATION_DESTRUCTIVE_REJECTED
  );
}
