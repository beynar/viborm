/**
 * Runtime-only Migration V1 client and tree-shakable operation entrypoints.
 *
 * Exposes only live production runtime operations (`status`, `apply`, `verify`,
 * `log`) without importing authoring, diffing, serialization, DDL compilation,
 * push, reset, rollback, prune, or cross-dialect drivers.
 */

import { CLIENT_DIAGNOSTICS } from "../drivers/execution-context";
import { MigrationError, VibORMErrorCode } from "../errors";
import { errorCause } from "../errors/diagnostic-safety";
import { type ApplyV1Result, applyV1 } from "./apply-v1";
import type { MigrationClient } from "./client-driver";
import { snapshotExactRecord } from "./input-boundary";
import { type MigrationLimits, resolveMigrationLimits } from "./limits";
import { logV1 } from "./log-v1";
import { annotateMigrationFailure } from "./execute-dispatch";
import { type StatusV1Result, statusV1 } from "./status-v1";
import {
  isMigrationStorageReader,
  type MigrationStorageReader,
} from "./storage/contract";
import {
  MANAGED_TABLES,
  MIGRATION_LIMITS,
  normalizeManagedTables,
} from "./target";
import type { ApplyV1Options, LedgerEventV1 } from "./v1-types";
import { type VerifyV1Result, verifyV1 } from "./verify-v1";

export interface RuntimeMigrationClientOptions {
  readonly storage: MigrationStorageReader;
  readonly tables?: readonly string[];
  readonly limits?: MigrationLimits;
}

export interface RuntimeMigrationLogOptions {
  readonly tables?: readonly string[];
  readonly limits?: MigrationLimits;
}

export interface RuntimeMigrations {
  status(): Promise<StatusV1Result>;
  verify(): Promise<VerifyV1Result>;
  log(): Promise<readonly LedgerEventV1[]>;
  apply(options?: ApplyV1Options): Promise<ApplyV1Result>;
}

function refuseRuntimeOptions(message: string, cause?: Error): never {
  throw new MigrationError(message, VibORMErrorCode.INVALID_INPUT, { cause });
}

function refuseSnowflake(client: MigrationClient): void {
  if (client.$driver.dialect === "snowflake") {
    throw new MigrationError(
      "Snowflake has no migrations: VibORM only reads it (introspectSchema() reads its schema).",
      VibORMErrorCode.FEATURE_NOT_SUPPORTED,
      { meta: { dialect: "snowflake" } }
    );
  }
}

function readStorage(storage: unknown): MigrationStorageReader {
  let valid: boolean;
  try {
    valid = isMigrationStorageReader(storage);
  } catch (failure) {
    return refuseRuntimeOptions(
      "migration client storage could not be inspected",
      errorCause(failure)
    );
  }
  if (!valid) {
    return refuseRuntimeOptions(
      "migration client storage must implement MigrationStorageReader"
    );
  }
  return storage as MigrationStorageReader;
}

function bindClient(
  client: MigrationClient,
  record: Readonly<Record<string, unknown>> | undefined
): MigrationClient {
  const tables = normalizeManagedTables(
    record?.tables as readonly string[] | undefined
  );
  const limits =
    record?.limits === undefined
      ? undefined
      : resolveMigrationLimits(record.limits as MigrationLimits);
  if (tables === undefined && limits === undefined) return client;
  return {
    $driver: client.$driver,
    $schema: client.$schema,
    [MANAGED_TABLES]: tables,
    [MIGRATION_LIMITS]: limits,
    [CLIENT_DIAGNOSTICS]: client[CLIENT_DIAGNOSTICS],
  };
}

function named<T>(step: string, promise: Promise<T>): Promise<T> {
  return promise.catch((failure: unknown) => {
    throw annotateMigrationFailure(failure, { step });
  });
}

function parseRuntimeOptions(
  client: MigrationClient,
  options: RuntimeMigrationClientOptions,
  allowed: readonly string[] = ["storage", "tables", "limits"]
): {
  readonly bound: MigrationClient;
  readonly storage: MigrationStorageReader;
  readonly record: Readonly<Record<string, unknown>>;
} {
  refuseSnowflake(client);
  const record = snapshotExactRecord(
    options,
    allowed,
    "migration client options",
    refuseRuntimeOptions
  );
  return {
    bound: bindClient(client, record),
    storage: readStorage(record.storage),
    record,
  };
}

/**
 * Creates a lightweight runtime-only migration client (`status`, `apply`,
 * `verify`, `log`) for production Workers and application servers.
 */
export function createRuntimeMigrationClient(
  client: MigrationClient,
  options: RuntimeMigrationClientOptions
): RuntimeMigrations {
  const { bound, storage } = parseRuntimeOptions(client, options);
  return Object.freeze({
    status: () => statusV1(bound, storage),
    verify: () => verifyV1(bound, storage),
    log: () => logV1(bound),
    apply: (applyOptions) =>
      named("apply", applyV1(bound, storage, applyOptions)),
  });
}

/** Tree-shakable standalone `status()` for minimal runtime bundles. */
export function getMigrationStatus(
  client: MigrationClient,
  options: RuntimeMigrationClientOptions
): Promise<StatusV1Result> {
  const { bound, storage } = parseRuntimeOptions(client, options);
  return statusV1(bound, storage);
}

/** Tree-shakable standalone `apply()` for minimal runtime bundles. */
export function applyMigrations(
  client: MigrationClient,
  options: RuntimeMigrationClientOptions & {
    readonly apply?: ApplyV1Options;
  }
): Promise<ApplyV1Result> {
  const { bound, storage, record } = parseRuntimeOptions(client, options, [
    "storage",
    "tables",
    "limits",
    "apply",
  ]);
  return named(
    "apply",
    applyV1(bound, storage, record.apply as ApplyV1Options | undefined)
  );
}

/** Tree-shakable standalone `verify()` for minimal runtime bundles. */
export function verifyMigrations(
  client: MigrationClient,
  options: RuntimeMigrationClientOptions
): Promise<VerifyV1Result> {
  const { bound, storage } = parseRuntimeOptions(client, options);
  return verifyV1(bound, storage);
}

/** Tree-shakable standalone `log()` for minimal runtime bundles. */
export function getMigrationLog(
  client: MigrationClient,
  options?: RuntimeMigrationLogOptions
): Promise<readonly LedgerEventV1[]> {
  refuseSnowflake(client);
  const record =
    options === undefined
      ? undefined
      : snapshotExactRecord(
          options,
          ["tables", "limits"],
          "migration client options",
          refuseRuntimeOptions
        );
  return logV1(bindClient(client, record));
}
