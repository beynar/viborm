/**
 * Migration Driver Registry (pure runtime-safe leaf module).
 *
 * Keeps the dialect implementation registry free of authoring `MigrationDriver`
 * imports (`./base`), so runtime-only bundles (`viborm/migrations/<dialect>/runtime`)
 * never pull `drivers/base.ts` or authoring utilities into shared chunks.
 */

import type {
  AnyDriver,
  SqliteMigrationCapability,
} from "../../drivers/driver";
import {
  type DiagnosticDisclosure,
  MigrationError,
  VibORMErrorCode,
} from "../../errors";
import {
  DEFAULT_MIGRATION_LIMITS,
  type ResolvedMigrationLimits,
} from "../limits";
import { resolveMigrationEstate, selectManagedSnapshot } from "../target";
import type { MigrationTarget } from "../types";
import type { MigrationDriver } from "./base";
import type { RuntimeMigrationDriver } from "./runtime-base";
import type { Dialect } from "./types";

const driverRegistry = new Map<string, RuntimeMigrationDriver>();
const fullDrivers = new Set<string>();

/**
 * The implementation each stock SQLite driver binds to, by name.
 */
const STOCK_SQLITE_BINDINGS: ReadonlyMap<string, string> = new Map([
  ["sqlite3", "sqlite3"],
  ["bun-sqlite", "sqlite3"],
  ["libsql", "libsql"],
]);

/**
 * The closed table of admitted declarations, as bound: stock SQLite, a
 * Durable Object, and D1 (read-only).
 */
const SQLITE_MIGRATION_CAPABILITIES: readonly SqliteMigrationCapability[] = [
  Object.freeze({
    foreignKeys: "pragma",
    reservedTablePrefixes: "none",
    exclusion: "database-write-lock",
  }),
  Object.freeze({
    foreignKeys: "pragma",
    reservedTablePrefixes: "_cf_",
    exclusion: "frame",
  }),
  Object.freeze({
    foreignKeys: "none",
    reservedTablePrefixes: "_cf_",
    exclusion: "none",
  }),
];

/**
 * Registers a full migration driver (authoring + runtime).
 * Supersedes any runtime-only driver registered under the same name.
 */
export function registerMigrationDriver(driver: MigrationDriver): void {
  driverRegistry.set(driver.driverName, driver);
  fullDrivers.add(driver.driverName);
}

/**
 * Registers a lightweight runtime-only migration driver (`apply`, `status`,
 * `verify`, `log`). Leaves an already-registered full authoring driver intact.
 */
export function registerRuntimeMigrationDriver(
  driver: RuntimeMigrationDriver
): void {
  if (!driverRegistry.has(driver.driverName)) {
    driverRegistry.set(driver.driverName, driver);
  }
}

/**
 * A migration driver bound to one estate.
 */
export interface BoundMigrationDriver extends MigrationDriver {
  readonly target: MigrationTarget;
  readonly executionDriver: AnyDriver;
  /** The SQLite capability read once at binding; admission decides from it. */
  readonly sqliteMigrationCapability: SqliteMigrationCapability | undefined;
  /** The command's limits: the client's own, or the defaults. */
  readonly limits: ResolvedMigrationLimits;
  /**
   * What the command's failures disclose: its client's own instrumentation
   * `diagnostics`, carried by the session its statements run on.
   */
  readonly diagnostics: DiagnosticDisclosure | undefined;
}

function bindMigrationDriver(
  driver: AnyDriver,
  tables: readonly string[] | undefined,
  limits: ResolvedMigrationLimits,
  diagnostics: DiagnosticDisclosure | undefined,
  requireFull: boolean
): BoundMigrationDriver {
  const { target: baseTarget, namespace } = resolveMigrationEstate(driver);
  const target =
    tables === undefined
      ? baseTarget
      : Object.freeze({ ...baseTarget, tables });
  const capability =
    target.dialect === "sqlite"
      ? readSqliteMigrationCapability(driver)
      : undefined;
  const implementation = findMigrationDriver(
    driver.driverName,
    target.dialect,
    capability,
    requireFull
  );

  const bound: BoundMigrationDriver = Object.create(implementation);
  Object.defineProperties(bound, {
    target: { value: target, enumerable: true },
    executionDriver: { value: driver, enumerable: true },
    namespace: { value: namespace, enumerable: true },
    sqliteMigrationCapability: { value: capability, enumerable: true },
    limits: { value: limits, enumerable: true },
    diagnostics: { value: diagnostics, enumerable: true },
    introspect: {
      async value(
        this: RuntimeMigrationDriver,
        executeRaw: Parameters<RuntimeMigrationDriver["introspect"]>[0]
      ) {
        // `this.target`, not the bound one: a history command restates the
        // managed set on a view of this driver (`withManagedTables`).
        return selectManagedSnapshot(
          await implementation.introspect.call(this, executeRaw),
          (this as BoundMigrationDriver).target
        );
      },
    },
  });
  Object.freeze(bound);
  return bound;
}

/**
 * Looks up a FULL migration driver (authoring + runtime) and binds it to this
 * driver's estate. Refuses a runtime-only driver with `DRIVER_NOT_SUPPORTED`
 * so mixed runtime/full imports fail cleanly rather than throwing `TypeError`.
 */
export function getMigrationDriver(
  driver: AnyDriver,
  tables?: readonly string[],
  limits: ResolvedMigrationLimits = DEFAULT_MIGRATION_LIMITS,
  diagnostics?: DiagnosticDisclosure
): BoundMigrationDriver {
  return bindMigrationDriver(driver, tables, limits, diagnostics, true);
}

/**
 * Looks up a runtime-capable migration driver (either full or runtime-only)
 * and binds it to this driver's estate.
 */
export function getRuntimeMigrationDriver(
  driver: AnyDriver,
  tables?: readonly string[],
  limits: ResolvedMigrationLimits = DEFAULT_MIGRATION_LIMITS,
  diagnostics?: DiagnosticDisclosure
): BoundMigrationDriver {
  return bindMigrationDriver(driver, tables, limits, diagnostics, false);
}

function readSqliteMigrationCapability(
  driver: AnyDriver
): SqliteMigrationCapability | undefined {
  const declared: unknown = driver.sqliteMigrationCapability;
  if (typeof declared !== "object" || declared === null) return;
  const foreignKeys: unknown = Reflect.get(declared, "foreignKeys");
  const reservedTablePrefixes: unknown = Reflect.get(
    declared,
    "reservedTablePrefixes"
  );
  const exclusion: unknown = Reflect.get(declared, "exclusion");
  return SQLITE_MIGRATION_CAPABILITIES.find(
    (capability) =>
      capability.foreignKeys === foreignKeys &&
      capability.reservedTablePrefixes === reservedTablePrefixes &&
      capability.exclusion === exclusion
  );
}

function findMigrationDriver(
  driverName: string,
  dialect: Dialect,
  capability: SqliteMigrationCapability | undefined,
  requireFull: boolean
): RuntimeMigrationDriver {
  let name: string | undefined = dialect;
  if (dialect === "sqlite") {
    name = capability ? "sqlite3" : STOCK_SQLITE_BINDINGS.get(driverName);
  }
  const driver = name === undefined ? undefined : driverRegistry.get(name);
  if (driver) {
    if (requireFull && name !== undefined && !fullDrivers.has(name)) {
      const entry =
        dialect === "postgresql" ? "postgres" : dialect;
      throw new MigrationError(
        `Migration driver "${driverName}" only registered its runtime driver; import "viborm/migrations/${entry}" for authoring commands.`,
        VibORMErrorCode.DRIVER_NOT_SUPPORTED,
        { meta: { driver: driverName, dialect } }
      );
    }
    return driver;
  }
  throw new MigrationError(
    name === undefined
      ? `The SQLite driver "${driverName}" declares no \`sqliteMigrationCapability\`, so no migration implementation binds to it.`
      : `No migration driver registered for "${driverName}" (dialect: ${dialect}).`,
    VibORMErrorCode.DRIVER_NOT_SUPPORTED,
    { meta: { driver: driverName, dialect } }
  );
}
