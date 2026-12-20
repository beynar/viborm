/**
 * Live-capability admission
 *
 * ONE decision admits a migration command to live database state. Direct
 * `push()` and every high-level migration command reach it here; no command
 * reinterprets either fact for itself.
 */

import { MigrationError, VibORMErrorCode } from "../errors";
import type { BoundMigrationDriver } from "./drivers";
import { canPinSession, runsMigrationBatches } from "./pinned-session";
import { formatMigrationTarget, readNamespaceAttestation } from "./target";

/** Catalogs that VibORM can inspect but never migrate. */
export function readOnlyDialect(dialect: string) {
  if (dialect === "clickhouse") return "ClickHouse";
  return dialect === "snowflake"
    ? "Snowflake"
    : dialect === "bigquery"
      ? "BigQuery"
      : undefined;
}

export function requireMigrations(dialect: string): void {
  const name = readOnlyDialect(dialect);
  if (name)
    throw new MigrationError(
      `${name} has no migrations: VibORM only reads it (introspectSchema() reads its schema).`,
      VibORMErrorCode.FEATURE_NOT_SUPPORTED,
      { meta: { dialect } }
    );
}

/**
 * What a command asks of live state.
 *
 * - `effectful` — the command can write, or promises a concurrency-stable
 *   decision read from live state (apply/down/reset/verify/push, and the live
 *   dry down/reset decisions the CLI confirms against).
 * - `batch` — effectful work whose every effect can go out as one atomic
 *   request per transactional group (apply): admitted as `effectful` is, and
 *   also on a PostgreSQL transport with no session that runs such a request
 *   (plan D7), where that work refuses any step needing a session itself.
 * - `read-only` — a point-in-time read that changes nothing (status, log,
 *   apply dry-run, push dry-run introspection).
 *
 * Offline and storage-only work — generate, check — never reaches this owner
 * at all.
 */
export type MigrationLiveRequirement = "effectful" | "batch" | "read-only";

/**
 * Admits (or refuses) live migration work for one command.
 *
 * The failure precedence for MySQL is exact and is the whole point of the
 * owner: an absent attestation is `DRIVER_NOT_SUPPORTED`, and only AFTER the
 * capability is admitted does an absent namespace become
 * `MIGRATION_INVALID_STATE`. Reversing them would report a missing database
 * name for a driver whose routing was never provable in the first place.
 *
 * PostgreSQL namespaces are proven earlier, when the estate target is resolved
 * — a PostgreSQL driver with no adapter namespace never reaches a live
 * boundary. SQLite has no namespace to prove.
 */
export function admitLiveMigrationCapability(
  migrationDriver: BoundMigrationDriver,
  requirement: MigrationLiveRequirement,
  command: string
): void {
  const { target } = migrationDriver;

  if (target.dialect === "postgresql") {
    admitPinnedSessionCapability(migrationDriver, requirement, command);
    return;
  }

  if (target.dialect === "sqlite") {
    admitSqliteFamilyCapability(migrationDriver, requirement, command);
    return;
  }

  if (target.dialect !== "mysql") {
    return;
  }

  if (requirement !== "read-only") {
    const attestation = readNamespaceAttestation(
      migrationDriver.executionDriver
    );
    if (attestation === undefined) {
      throw new MigrationError(
        `${command} refused: MySQL "${migrationDriver.executionDriver.driverName}" lacks migrationNamespaceAttestation.`,
        VibORMErrorCode.DRIVER_NOT_SUPPORTED,
        {
          meta: {
            driver: migrationDriver.executionDriver.driverName,
            command,
            target: formatMigrationTarget(target, migrationDriver.namespace),
          },
        }
      );
    }
  }

  if (migrationDriver.namespace === undefined) {
    throw new MigrationError(
      `${command} requires MySQL namespace or database.`,
      VibORMErrorCode.MIGRATION_INVALID_STATE,
      {
        meta: {
          driver: migrationDriver.executionDriver.driverName,
          command,
          target: formatMigrationTarget(target),
        },
      }
    );
  }
}

function admitSqliteFamilyCapability(
  migrationDriver: BoundMigrationDriver,
  requirement: MigrationLiveRequirement,
  command: string
): void {
  const capability = migrationDriver.sqliteMigrationCapability;
  if (
    requirement === "read-only" ||
    (capability !== undefined && capability.exclusion !== "none")
  )
    return;
  const { driverName } = migrationDriver.executionDriver;
  throw new MigrationError(
    `${command} refused: SQLite "${driverName}" ${capability === undefined ? "has no sqliteMigrationCapability" : "is read-only"}.`,
    VibORMErrorCode.DRIVER_NOT_SUPPORTED,
    {
      meta: {
        driver: driverName,
        command,
        target: formatMigrationTarget(migrationDriver.target),
      },
    }
  );
}

function admitPinnedSessionCapability(
  migrationDriver: BoundMigrationDriver,
  requirement: MigrationLiveRequirement,
  command: string
): void {
  const driver = migrationDriver.executionDriver;
  if (
    requirement === "read-only" ||
    (requirement === "batch" && runsMigrationBatches(driver))
  )
    return;
  const meta = {
    driver: driver.driverName,
    command,
    target: formatMigrationTarget(migrationDriver.target),
  };
  if (!canPinSession(driver)) {
    throw new MigrationError(
      `${command} refused: "${driver.driverName}" has no interactive session.`,
      VibORMErrorCode.DRIVER_NOT_SUPPORTED,
      { meta }
    );
  }
  if (driver.migrationSessionAttestation === "dedicated-session") return;
  const pooler = driver["migrationSessionEndpoints"]?.()
    .flatMap(endpointHosts)
    .find((host) => HYPERDRIVE_HOST.test(host) || NEON_POOLER_HOST.test(host));
  if (pooler === undefined) return;
  throw new MigrationError(
    `${command} refused: "${pooler}" is a pooler; use direct endpoint or migrationSessionAttestation: "dedicated-session".`,
    VibORMErrorCode.DRIVER_NOT_SUPPORTED,
    { meta }
  );
}

/** Cloudflare Hyperdrive's local endpoint, as a Worker binding names it. */
const HYPERDRIVE_HOST = /\.hyperdrive\.local\.?$/i;
/** A Neon endpoint id with the pooled-connection suffix. */
const NEON_POOLER_HOST = /^ep-[^.]*-pooler\./i;
/**
 * A URL's host list and query. Userinfo runs to the LAST `@` before the path,
 * as WHATWG URL (and so `pg-connection-string`) reads an unencoded `@`.
 */
const URL_PARTS =
  /^[a-z][a-z\d+.-]*:\/\/(?:[^/?#]*@)?([^/?#]*)[^?#]*\??([^#]*)/i;
const PORT = /:\d*$/;

/**
 * The host names one configured endpoint names, without ports: a bare host,
 * or every host of a (possibly multi-host) connection URL, including the
 * libpq `host` query parameter that overrides it.
 */
function endpointHosts(endpoint: unknown): string[] {
  if (typeof endpoint !== "string") return [];
  const url = URL_PARTS.exec(endpoint);
  const hosts = url
    ? [url[1] ?? "", ...new URLSearchParams(url[2]).getAll("host")]
    : [endpoint];
  return hosts.flatMap((list) =>
    list.split(",").map((host) => host.replace(PORT, ""))
  );
}
