/**
 * RuntimeMigrationDriver Base Class
 *
 * Minimal runtime surface required by live estate execution (`apply`, `status`,
 * `verify`, `log`): introspection, locking, preflight, adoption hazards, and
 * dialect-owned session hooks. Carries ZERO DDL generation, type mapping,
 * view writers, or offline compilation code.
 *
 * The full `MigrationDriver` (`drivers/base.ts`) extends this class with
 * authoring/DDL methods (`generate`, `push`, `reset`).
 */

import type { AnyModel } from "@schema/model";
import type {
  AnyDriver,
  SqliteMigrationCapability,
} from "../../drivers/driver";
import type { ControlDialect } from "../control-types";
import type { Sha256 } from "../identity";
import type { ResolvedMigrationLimits } from "../limits";
import type { CatalogRead } from "../target";
import type { MigrationTarget, SchemaSnapshot } from "../types";
import type { MigrationOperationV1 } from "../v1-types";
import type { BoundMigrationDriver } from ".";
import type { SqliteLockBridge } from "./sqlite/lock-bridge";
import type { Dialect, MigrationCapabilities } from "./types";

/** One live feature on an adopted table that snapshots cannot represent. */
export interface AdoptionHazard {
  readonly table: string;
  readonly feature: string;
}

/** The reserved control tables, excluded by the catalog digest as by `introspectManaged`. */
export interface ControlTableNames {
  readonly state: string;
  readonly log: string;
}

export abstract class RuntimeMigrationDriver {
  /** The SQL dialect this driver targets */
  abstract readonly dialect: Dialect;

  /** The specific driver name (e.g., "pg", "sqlite3", "libsql", "mysql2") */
  abstract readonly driverName: string;

  /** Dialect capabilities for migration planning */
  abstract readonly capabilities: MigrationCapabilities;

  /** Dialect-owned control-plane SQL and authentication hooks. */
  readonly controlDialect?: ControlDialect;

  /** MySQL sequential program runner (DDL autocommits per statement). */
  runSequentialProgram?<T>(
    producer: AnyDriver,
    migrationDriver: BoundMigrationDriver,
    body: (recording: AnyDriver) => Promise<T>
  ): Promise<T>;

  /** SQLite single-connection session and BEGIN IMMEDIATE / frame lock bridge. */
  readonly sqliteLockBridge?: SqliteLockBridge;

  /** Live namespace set on a bound view by `getMigrationDriver`. */
  declare readonly namespace?: string;

  /** Durable estate target set on a bound view by `getMigrationDriver`. */
  declare readonly target?: MigrationTarget;

  /** Bound execution driver set by `getMigrationDriver`. */
  declare readonly executionDriver?: AnyDriver;

  /** SQLite migration capability set on a bound view by `getMigrationDriver`. */
  declare readonly sqliteMigrationCapability?: SqliteMigrationCapability;

  /** Command limits set on a bound view by `getMigrationDriver`. */
  declare readonly limits?: ResolvedMigrationLimits;

  /** Escapes a database identifier (table name, column name, etc.). */
  abstract escapeIdentifier(name: string): string;

  /**
   * Introspects the current database schema and returns a normalized
   * SchemaSnapshot.
   */
  abstract introspect(
    executeRaw: <T>(sql: string, params?: unknown[]) => Promise<{ rows: T[] }>
  ): Promise<SchemaSnapshot>;

  /**
   * Proves that the target namespace (PostgreSQL schema, MySQL database)
   * exists before catalog queries run against it.
   */
  async proveNamespaceExists(
    _executeRaw: <T>(sql: string, params?: unknown[]) => Promise<{ rows: T[] }>
  ): Promise<void> {
    // Default: dialect has no namespace preflight.
  }

  /**
   * Checks dialect-specific schema prerequisites before live effects run.
   * Returns `true` when the provider requires commit-boundary splits (Neki).
   */
  async preflightSchemaRequirements(
    _snapshots: readonly SchemaSnapshot[],
    _executeRaw: <T>(sql: string, params?: unknown[]) => Promise<{ rows: T[] }>,
    _program: readonly string[] = [],
    _splits = false
  ): Promise<boolean> {
    return false;
  }

  /** Reads installed dialect extensions (e.g. PG `pg_extension`), when supported. */
  async readInstalledExtensions(
    _executeRaw: <T>(sql: string, params?: unknown[]) => Promise<{ rows: T[] }>
  ): Promise<ReadonlyMap<string, string> | undefined> {
    return undefined;
  }

  /** Installs opt-in required extensions prior to schema DDL, when supported. */
  async installRequiredExtensions(
    _executeRaw: <T>(sql: string, params?: unknown[]) => Promise<{ rows: T[] }>,
    _snapshots: readonly SchemaSnapshot[],
    _options?: { readonly schema?: string | undefined }
  ): Promise<readonly string[]> {
    return [];
  }

  /**
   * Live features on `tables` that VibORM snapshots do not represent, refusing
   * adoption before any effect.
   */
  async adoptionHazards(
    _tables: readonly string[],
    _executeRaw: <T>(sql: string, params?: unknown[]) => Promise<{ rows: T[] }>
  ): Promise<readonly AdoptionHazard[]> {
    return [];
  }

  /**
   * Projects partial-index predicates through the live database so the
   * declared spelling matches the catalog's deparse (PostgreSQL).
   */
  canonicalizeIndexPredicates?(
    tableName: string,
    predicates: readonly string[],
    executeRaw: <T>(sql: string, params?: unknown[]) => Promise<{ rows: T[] }>,
    executeBatch?: <T>(
      statements: readonly string[]
    ) => Promise<ReadonlyArray<{ rows: T[] }>>
  ): Promise<ReadonlyArray<string | undefined>>;

  /**
   * Live managed schema fingerprint in one SQL statement (full PostgreSQL driver).
   */
  catalogDigestQuery?(
    this: BoundMigrationDriver,
    control: ControlTableNames,
    deparsedPredicates?: boolean
  ): { readonly sql: string; readonly parameters: unknown[] };
  catalogDigest?(
    this: BoundMigrationDriver,
    producer: AnyDriver,
    control: ControlTableNames
  ): Promise<Sha256 | undefined>;

  /**
   * Single-statement live catalog bundle for pre-lock PostgreSQL no-op proof
   * when `catalogDigestQuery` is omitted (lightweight runtime PostgreSQL driver).
   */
  decisionSnapshotQuery?(this: BoundMigrationDriver): {
    readonly sql: string;
    readonly parameters: unknown[];
    readonly parse: (raw: unknown) => SchemaSnapshot | undefined;
  };

  /**
   * Lifts dialect-specific foreign-key enforcement pragmas around a program
   * (SQLite table recreations).
   */
  runWithForeignKeysLifted?<T>(
    pinned: AnyDriver,
    statements: readonly string[],
    transactional: boolean,
    run: (
      inside: <R>(
        transaction: AnyDriver,
        body: (producer: AnyDriver) => Promise<R>
      ) => Promise<R>
    ) => Promise<T>
  ): Promise<T>;

  /**
   * Rewrites manual-SQL rows that a dialect stores in a non-canonical form
   * (SQLite DateTime/Time text).
   */
  canonicalizeLiveStorage?(
    producer: AnyDriver,
    operations: readonly MigrationOperationV1[],
    models: Record<string, AnyModel>,
    snapshot: SchemaSnapshot
  ): Promise<void>;

  /** Generates SQL to acquire a migration lock. Returns null if not supported. */
  abstract generateAcquireLock(lockId: number): string | null;

  /** Generates SQL to release a migration lock. Returns null if not supported. */
  abstract generateReleaseLock(lockId: number): string | null;

  /** Session-scoped advisory lock SQL (stepwise PostgreSQL / Neki). */
  generateSessionLock(_lockId: number): string | null {
    return null;
  }

  /** Lock-free condition for pre-lock no-op reads. */
  generateLockFree(_lockId: number): string {
    return "false";
  }

  /** Whether this command holds a session lock alone (Neki). */
  holdsSessionLock(
    _read: <T>(sql: string, params?: unknown[]) => Promise<{ rows: T[] }>
  ): Promise<boolean> {
    return Promise.resolve(false);
  }

  /** Whether schema-changing statements must commit alone (Neki). */
  commitsSchemaChangesAlone(): boolean {
    return false;
  }

  /** Whether the rows returned by lock acquisition prove the lock was taken. */
  provesLockAcquired(_rows: readonly unknown[]): boolean {
    return false;
  }

  /** Whether the rows returned by lock release prove the lock was released. */
  provesLockReleased(_rows: readonly unknown[]): boolean {
    return false;
  }

  /** Target-selection statement on a pinned session (MySQL `USE`). */
  generateSelectTarget(): string | null {
    return null;
  }

  /** Proves session invariants on a pinned session (MySQL strict mode). */
  async proveSession(_read: CatalogRead): Promise<this> {
    return this;
  }

  /** Runs dialect-specific recovery statements before a sequential program. */
  programPreamble(_producer: AnyDriver): Promise<readonly string[]> {
    return Promise.resolve([]);
  }

  /** Waits for asynchronous index builds after commit (SurrealDB). */
  awaitIndexBuilds?(
    producer: AnyDriver,
    statements: readonly string[]
  ): Promise<void>;

  /** Custom record-based lock lifecycle (SurrealDB). */
  holdLock?<T>(
    producer: AnyDriver,
    lockId: number,
    body: () => Promise<T>
  ): Promise<T>;
}
