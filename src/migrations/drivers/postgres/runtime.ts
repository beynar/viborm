/**
 * Lightweight PostgreSQL Runtime Migration Driver
 *
 * Implements only what live migration execution (`apply`, `status`, `verify`,
 * `log`) needs: `pg_catalog` introspection, advisory locking, Neki detection,
 * schema preflight, adoption hazards, and partial-index predicate canonicalization.
 *
 * Imports ZERO DDL generators, ZERO `compile.ts`, ZERO `catalog-digest.ts`,
 * ZERO `PostgresAdapter`, ZERO `type-mapping.ts`, and ZERO `drivers/base.ts`.
 */

import { arrayLiteralText } from "../../../adapters/databases/postgres/array-literal";
import type { PostgresFulltextEngine } from "../../../adapters/databases/postgres/fulltext/types";
import { MigrationError, VibORMErrorCode } from "../../../errors";
import { errorCause } from "../../../errors/diagnostic-safety";
import { renderQualifiedIdentifier } from "../../../sql/identifiers";
import { providerFacts } from "../../execute-dispatch";
import { DEFAULT_MIGRATION_LIMITS } from "../../limits";
import {
  compareExtensionVersions,
  extractRawIndexAccessMethod,
  parseExtensionRequirement,
} from "../../raw-index";
import { tableRewrites } from "../../runtime-dispatch";
import {
  type CatalogHazard,
  catalogCommitBoundaries,
} from "../../statement-safety";
import type { SchemaSnapshot } from "../../types";
import {
  type LiveRelation,
  refuseRelationCollision,
  viewRelationNames,
} from "../../view";
import type { BoundMigrationDriver } from "..";
import { type AdoptionHazard, RuntimeMigrationDriver } from "../runtime-base";
import type { MigrationCapabilities } from "../types";
import {
  type BatchExecutor,
  canonicalizeIndexPredicates,
} from "./canonicalize-index-predicate";
import { postgresControlDialect } from "./control";
import {
  admittedExtensionTypes,
  DECISION_SNAPSHOT_QUERY,
  introspectPostgresSchema,
  parseDecisionSnapshotPayload,
} from "./introspect";

type RawExecutor = <T>(
  sql: string,
  params?: unknown[]
) => Promise<{ rows: T[] }>;

const VECTOR_TYPE_TOKEN = /^(vector|halfvec|sparsevec)(?:\(\d+\))?(?:\[\])?$/i;
const PG_GEO_POINT_PHYSICAL = "geography(point,4326)";
const PLAN_ROWS =
  /\(cost=\d+(?:\.\d+)?\.\.\d+(?:\.\d+)?\s+rows=(\d+)\s+width=\d+\)\s*$/;

const NAMESPACE_EXISTS_QUERY =
  "SELECT 1 AS present FROM pg_catalog.pg_namespace WHERE nspname = $1";

const PG_INSTALLED_EXTENSIONS_QUERY =
  "SELECT extname, extversion FROM pg_catalog.pg_extension";

export async function readInstalledPostgresExtensions(
  executeRaw: RawExecutor
): Promise<ReadonlyMap<string, string>> {
  const result = await executeRaw<{ extname: string; extversion: string }>(
    PG_INSTALLED_EXTENSIONS_QUERY
  );
  const map = new Map<string, string>();
  for (const row of result.rows) {
    map.set(row.extname, row.extversion);
  }
  return map;
}

const postgisObj = (cls: string, fn: string, arg: string) =>
  `('pg_catalog.pg_${cls}'::pg_catalog.regclass::pg_catalog.oid,pg_catalog.to_reg${fn}('${arg}')::pg_catalog.oid)`;

const POSTGIS_PREFLIGHT_QUERY = `WITH postgis AS (SELECT oid FROM pg_catalog.pg_extension WHERE extname='postgis'),req(c,o) AS (VALUES ${[
  postgisObj("type", "type", "geometry"),
  postgisObj("type", "type", "geography"),
  postgisObj(
    "proc",
    "procedure",
    "st_makepoint(double precision,double precision)"
  ),
  postgisObj("proc", "procedure", "st_setsrid(geometry,integer)"),
  postgisObj("proc", "procedure", "st_x(geometry)"),
  postgisObj("proc", "procedure", "st_y(geometry)"),
  postgisObj("proc", "procedure", "st_geomfromgeojson(text)"),
  postgisObj("proc", "procedure", "st_intersects(geography,geography)"),
  postgisObj("operator", "operator", "&&(geography,geography)"),
].join(
  ","
)}) SELECT (EXISTS(SELECT 1 FROM postgis) AND NOT EXISTS(SELECT 1 FROM req WHERE req.o IS NULL OR NOT EXISTS(SELECT 1 FROM pg_catalog.pg_depend d CROSS JOIN postgis WHERE d.classid=req.c AND d.objid=req.o AND d.objsubid=0 AND d.refclassid='pg_catalog.pg_extension'::pg_catalog.regclass AND d.refobjid=postgis.oid AND d.deptype='e'))) AS ready`;

export const ADOPTION_HAZARDS_QUERY = `SELECT c.relname AS "table",c.relpersistence='u' AS unlogged,c.relrowsecurity OR c.relforcerowsecurity AS "rowSecurity",EXISTS(SELECT 1 FROM pg_catalog.pg_trigger g WHERE g.tgrelid=c.oid AND NOT g.tgisinternal) AS triggers,EXISTS(SELECT 1 FROM pg_catalog.pg_rewrite w WHERE w.ev_class=c.oid AND w.rulename<>'_RETURN') AS rules,EXISTS(SELECT 1 FROM pg_catalog.pg_constraint k WHERE k.conrelid=c.oid AND k.contype='c') AS checks,EXISTS(SELECT 1 FROM pg_catalog.pg_constraint k WHERE k.conrelid=c.oid AND k.contype='x') AS exclusions,EXISTS(SELECT 1 FROM pg_catalog.pg_constraint k JOIN pg_catalog.pg_index ix ON ix.indexrelid=k.conindid WHERE k.conrelid=c.oid AND k.contype IN ('p','u') AND ix.indnkeyatts<>ix.indnatts) AS "includeKeys",EXISTS(SELECT 1 FROM pg_catalog.pg_constraint k WHERE k.conrelid=c.oid AND k.condeferrable) AS deferrable,(SELECT string_agg('column "'||a.attname||'"',', ' ORDER BY a.attnum) FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_type t ON t.oid=a.atttypid WHERE a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped AND a.attcollation<>0 AND a.attcollation<>t.typcollation) AS collated FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=$1 AND c.relname=ANY($2::text[]) AND c.relkind IN ('r','p') ORDER BY c.relname`;

export const NEKI = new WeakMap<object, boolean>();

export async function serverIsNeki(
  driver: object,
  executeRaw: RawExecutor
): Promise<boolean> {
  const known = NEKI.get(driver);
  if (known !== undefined) return known;
  const { rows } = await executeRaw<{ neki: boolean }>(
    "SELECT pg_catalog.version() LIKE '%(Neki)%' AS neki"
  );
  const neki = rows[0]?.neki === true;
  NEKI.set(driver, neki);
  return neki;
}

function estimatePlanRows(rows: readonly Record<string, string>[]): {
  readonly estimate: number | undefined;
  readonly summary: string;
} {
  const lines = rows.map((row) => Object.values(row)[0] ?? "");
  let minIndent = Number.POSITIVE_INFINITY;
  let total = 0;
  let found = false;
  for (const line of lines) {
    const match = PLAN_ROWS.exec(line);
    if (!match) continue;
    const indent = line.length - line.trimStart().length;
    const value = Number(match[1]);
    if (indent < minIndent) {
      minIndent = indent;
      total = value;
      found = true;
    } else if (indent === minIndent) {
      total += value;
    }
  }
  return {
    estimate: found ? total : undefined,
    summary: lines.join("\n"),
  };
}

function nekiRefusal(
  dialect: string,
  { kind, change, statement }: CatalogHazard,
  inside: boolean
): MigrationError {
  const reason =
    kind === "rows"
      ? "cannot read earlier DDL in same tx"
      : "cannot alter/drop new/renamed table columns in same tx (NK316)";
  const where = inside
    ? `stmt ${statement.position + 1} (${statement.words}) after ${change.words} in one dispatch`
    : `stmt ${statement.position + 1} (${statement.words}) after stmt ${change.position + 1} (${change.words})`;
  return new MigrationError(
    `Neki: ${reason}: ${where}.`,
    VibORMErrorCode.MIGRATION_UNSUPPORTED_PROVIDER,
    {
      meta: {
        dialect,
        feature: inside
          ? "dependent statements in one dispatch"
          : kind === "rows"
            ? "data after DDL in one tx"
            : "column change on new relation in one tx",
      },
    }
  );
}

function snapshotUsesGeoPoint(snapshot: SchemaSnapshot): boolean {
  return snapshot.tables.some((table) =>
    table.columns.some(
      (column) =>
        column.type.toLowerCase().replace(/\s+/g, "") === PG_GEO_POINT_PHYSICAL
    )
  );
}

export const pgEscapeIdentifier = (name: string): string =>
  `"${name.replaceAll('"', '""')}"`;

export const pgEstateNamespace = (
  driver: RuntimeMigrationDriver
): string | undefined =>
  driver.target?.dialect === "postgresql" ? driver.target.namespace : undefined;

export function pgRequireNamespace(driver: RuntimeMigrationDriver): string {
  const namespace = pgEstateNamespace(driver);
  if (namespace !== undefined) return namespace;
  throw new MigrationError(
    "PostgreSQL migration driver not bound; use getMigrationDriver(driver).",
    VibORMErrorCode.MIGRATION_INVALID_STATE,
    { meta: { dialect: driver.dialect } }
  );
}

export const pgQualify = (
  driver: RuntimeMigrationDriver,
  objectName: string
): string =>
  renderQualifiedIdentifier(
    (name) => driver.escapeIdentifier(name),
    pgEstateNamespace(driver),
    objectName
  );

export function pgProvesLockFlag(
  rows: readonly unknown[],
  key: string
): boolean {
  const row = rows[0];
  return (
    rows.length === 1 &&
    typeof row === "object" &&
    row !== null &&
    Reflect.get(row, key) === true
  );
}

export const PG_CAPABILITIES: MigrationCapabilities = {
  supportsNativeEnums: true,
  supportsAddEnumValueInTransaction: true,
  supportsIndexTypes: ["btree", "hash", "gin", "gist"],
  supportsNativeArrays: true,
  supportsAddForeignKeyViaAlter: true,
  introspectionReadsConstraintNames: true,
};

export async function pgAdoptionHazards(
  driver: RuntimeMigrationDriver,
  tables: readonly string[],
  executeRaw: RawExecutor
): Promise<readonly AdoptionHazard[]> {
  if (tables.length === 0) return [];
  const { rows } = await executeRaw<{
    table: string;
    unlogged: boolean;
    rowSecurity: boolean;
    triggers: boolean;
    rules: boolean;
    checks: boolean;
    exclusions: boolean;
    includeKeys: boolean;
    deferrable: boolean;
    collated: string | null;
  }>(ADOPTION_HAZARDS_QUERY, [
    pgRequireNamespace(driver),
    arrayLiteralText(tables),
  ]);
  return rows.flatMap((row) =>
    [
      row.triggers && "triggers",
      row.rules && "rules",
      row.rowSecurity && "row-level security",
      row.unlogged && "UNLOGGED storage",
      row.checks && "CHECK constraints",
      row.exclusions && "EXCLUDE constraints",
      row.includeKeys && "INCLUDE columns on keys",
      row.deferrable && "DEFERRABLE keys",
      row.collated && `a collation on ${row.collated}`,
    ]
      .filter((feature): feature is string => typeof feature === "string")
      .map((feature) => ({ table: row.table, feature }))
  );
}

export interface PgExtensionPreflightRequirement {
  readonly name: string;
  readonly minVersion?: string | undefined;
  readonly source: string;
}

/**
 * Verify that every required PostgreSQL extension exists in `pg_extension`
 * and satisfies its optional `minVersion` before any DDL runs.
 */
export async function pgPreflightExtensions(
  driver: RuntimeMigrationDriver,
  executeRaw: RawExecutor,
  requirements: readonly PgExtensionPreflightRequirement[]
): Promise<ReadonlyMap<string, string>> {
  const installed = new Map<string, string>();
  if (requirements.length === 0) return installed;
  const names = [...new Set(requirements.map((req) => req.name))];
  const res = await executeRaw<{ extname: string; extversion: string }>(
    "SELECT extname, extversion FROM pg_catalog.pg_extension WHERE extname = ANY($1::text[])",
    [arrayLiteralText(names)]
  );
  for (const row of res.rows) {
    installed.set(row.extname, row.extversion);
  }
  for (const req of requirements) {
    const version = installed.get(req.name);
    if (version === undefined) {
      throw new MigrationError(
        `${req.source} requires PostgreSQL extension "${req.name}", which is not installed.`,
        VibORMErrorCode.MIGRATION_INVALID_STATE,
        {
          meta: {
            dialect: driver.dialect,
            extension: req.name,
            feature: req.name,
          },
        }
      );
    }
    if (
      req.minVersion !== undefined &&
      compareExtensionVersions(version, req.minVersion) < 0
    ) {
      throw new MigrationError(
        `${req.source} requires PostgreSQL extension "${req.name}" >= ${req.minVersion} (installed: ${version}).`,
        VibORMErrorCode.MIGRATION_INVALID_STATE,
        {
          meta: {
            dialect: driver.dialect,
            extension: req.name,
            installedVersion: version,
            requiredVersion: req.minVersion,
          },
        }
      );
    }
  }
  return installed;
}

const PG_BUILTIN_ACCESS_METHODS: ReadonlySet<string> = new Set([
  "btree",
  "hash",
  "gist",
  "gin",
  "spgist",
  "brin",
]);

/**
 * Opt-in PostgreSQL extension installation prior to schema DDL.
 *
 * Installs missing required extensions via
 * `CREATE EXTENSION IF NOT EXISTS "<ext>" SCHEMA "<targetSchema>"`
 * in individual committed statements (Neki `NK316` commit boundary safe),
 * refusing unavailable extensions or missing privileges before any schema DDL
 * effect. Never emits `DROP EXTENSION`.
 */
export async function ensurePostgresExtensions(
  driver: RuntimeMigrationDriver,
  executeRaw: RawExecutor,
  snapshots: readonly SchemaSnapshot[],
  options?: { readonly schema?: string | undefined }
): Promise<readonly string[]> {
  const required = new Map<string, string>();
  const addReq = (name: string, source: string) => {
    if (!required.has(name)) required.set(name, source);
  };
  for (const snapshot of snapshots) {
    if (snapshotUsesGeoPoint(snapshot)) {
      addReq("postgis", "GeoPoint column");
    }
    for (const table of snapshot.tables) {
      for (const column of table.columns) {
        if (VECTOR_TYPE_TOKEN.test(column.type)) {
          addReq("vector", `Vector column "${table.name}.${column.name}"`);
        }
      }
      for (const index of table.indexes) {
        if (index.type === "vector" && index.vector) {
          addReq("vector", `Vector index "${table.name}.${index.name}"`);
        } else if (index.type === "fulltext") {
          const ft = driver.executionDriver?.adapter.fulltext as
            | PostgresFulltextEngine
            | undefined;
          for (const req of ft?.migration.requiredExtensions ?? []) {
            addReq(req.name, `Fulltext index "${table.name}.${index.name}"`);
          }
        } else if (index.raw?.requires) {
          for (const spec of index.raw.requires) {
            const parsed = parseExtensionRequirement(
              spec,
              `Raw index "${table.name}.${index.name}"`
            );
            addReq(parsed.name, `Raw index "${table.name}.${index.name}"`);
          }
        }
      }
    }
  }
  if (required.size === 0) return [];

  const installed = await readInstalledPostgresExtensions(executeRaw);
  const missing = [...required.entries()].filter(
    ([name]) => !installed.has(name)
  );
  if (missing.length === 0) return [];

  const availRes = await executeRaw<{
    name: string;
    relocatable: boolean;
    schema: string | null;
  }>(
    "SELECT a.name, COALESCE(v.relocatable, true) AS relocatable, v.schema FROM pg_catalog.pg_available_extensions a LEFT JOIN pg_catalog.pg_available_extension_versions v ON v.name = a.name AND v.version = a.default_version WHERE a.name = ANY($1::text[])",
    [arrayLiteralText(missing.map(([name]) => name))]
  );
  const available = new Map(
    availRes.rows.map((r) => [
      r.name,
      { relocatable: r.relocatable !== false, schema: r.schema },
    ])
  );
  for (const [name, source] of missing) {
    if (!available.has(name)) {
      throw new MigrationError(
        `Cannot install PostgreSQL extension "${name}" required by ${source}: extension is not available on this server.`,
        VibORMErrorCode.MIGRATION_INVALID_STATE,
        {
          meta: {
            dialect: driver.dialect,
            extension: name,
            feature: name,
          },
        }
      );
    }
  }

  const targetSchema = options?.schema ?? pgRequireNamespace(driver);
  const created: string[] = [];
  for (const [name, source] of missing) {
    const extMeta = available.get(name);
    // Non-relocatable extensions with a fixed schema refuse `SCHEMA "..."`
    // with PG 0A000; install them into their own declared schema instead.
    const useSchemaClause =
      extMeta === undefined ||
      extMeta.relocatable ||
      extMeta.schema === null ||
      extMeta.schema === targetSchema;
    const ddl = useSchemaClause
      ? `CREATE EXTENSION IF NOT EXISTS ${driver.escapeIdentifier(name)} SCHEMA ${driver.escapeIdentifier(targetSchema)}`
      : `CREATE EXTENSION IF NOT EXISTS ${driver.escapeIdentifier(name)}`;
    try {
      await executeRaw(ddl);
      created.push(name);
    } catch (error) {
      throw new MigrationError(
        `Failed to install PostgreSQL extension "${name}" (schema "${targetSchema}") required by ${source}: ${error instanceof Error ? error.message : String(error)}`,
        VibORMErrorCode.MIGRATION_INVALID_STATE,
        {
          cause: error instanceof Error ? error : undefined,
          meta: {
            dialect: driver.dialect,
            extension: name,
            schema: targetSchema,
          },
        }
      );
    }
  }
  return created;
}

async function pgPreflightRawIndexRequirements(
  driver: RuntimeMigrationDriver,
  executeRaw: RawExecutor,
  snapshots: readonly SchemaSnapshot[]
): Promise<void> {
  const extRequirements: PgExtensionPreflightRequirement[] = [];
  const accessMethods: {
    readonly method: string;
    readonly table: string;
    readonly indexName: string;
    readonly requires?: readonly string[] | undefined;
  }[] = [];
  for (const snapshot of snapshots) {
    for (const table of snapshot.tables) {
      for (const index of table.indexes) {
        if (index.type === "vector" && index.vector) {
          accessMethods.push({
            method: index.vector.method,
            table: table.name,
            indexName: index.name,
            requires: ["vector"],
          });
          continue;
        }
        if (index.type === "fulltext") {
          const ft = driver.executionDriver?.adapter.fulltext as
            | PostgresFulltextEngine
            | undefined;
          const migration = ft?.migration;
          if (migration) {
            const source = `Fulltext index "${table.name}.${index.name}"`;
            for (const req of migration.requiredExtensions) {
              extRequirements.push({
                name: req.name,
                minVersion: req.minVersion,
                source,
              });
            }
            const am = migration.accessMethod.toLowerCase();
            if (!PG_BUILTIN_ACCESS_METHODS.has(am)) {
              accessMethods.push({
                method: am,
                table: table.name,
                indexName: index.name,
                requires: migration.requiredExtensions.map((r) => r.name),
              });
            }
          }
          continue;
        }
        if (!index.raw) continue;
        const source = `Raw index "${table.name}.${index.name}"`;
        for (const spec of index.raw.requires ?? []) {
          const parsed = parseExtensionRequirement(spec, source);
          extRequirements.push({
            name: parsed.name,
            minVersion: parsed.minVersion,
            source,
          });
        }
        if (index.raw.template !== undefined) {
          const method = extractRawIndexAccessMethod(index.raw.template);
          if (method !== undefined && !PG_BUILTIN_ACCESS_METHODS.has(method)) {
            accessMethods.push({
              method,
              table: table.name,
              indexName: index.name,
              requires: index.raw.requires,
            });
          }
        }
      }
    }
  }
  await pgPreflightExtensions(driver, executeRaw, extRequirements);
  if (accessMethods.length === 0) return;
  const distinctMethods = [...new Set(accessMethods.map((m) => m.method))];
  const amRes = await executeRaw<{ amname: string }>(
    "SELECT amname FROM pg_catalog.pg_am WHERE amname = ANY($1::text[])",
    [arrayLiteralText(distinctMethods)]
  );
  const available = new Set(amRes.rows.map((row) => row.amname.toLowerCase()));
  for (const item of accessMethods) {
    if (!available.has(item.method)) {
      const extHint =
        item.requires && item.requires.length > 0
          ? ` (requires extension ${item.requires.join(", ")})`
          : "";
      throw new MigrationError(
        `Raw index "${item.table}.${item.indexName}" uses access method "${item.method}", which is not installed in pg_am${extHint}.`,
        VibORMErrorCode.MIGRATION_INVALID_STATE,
        {
          meta: {
            dialect: driver.dialect,
            table: item.table,
            indexName: item.indexName,
            accessMethod: item.method,
          },
        }
      );
    }
  }
}

export async function pgPreflightSchemaRequirements(
  driver: RuntimeMigrationDriver,
  snapshots: readonly SchemaSnapshot[],
  executeRaw: RawExecutor,
  program: readonly string[],
  splits = false
): Promise<boolean> {
  try {
    const { boundaries, first, inside } = catalogCommitBoundaries(program);
    const neki =
      boundaries.length > 0 && (await serverIsNeki(driver, executeRaw));
    const refused = neki ? (inside ?? (splits ? undefined : first)) : undefined;
    if (refused) throw nekiRefusal(driver.dialect, refused, refused === inside);

    const { largeTableRows } = driver.limits ?? DEFAULT_MIGRATION_LIMITS;
    const rewrites = largeTableRows > 0 ? tableRewrites(program) : [];
    const tables = [...new Set(rewrites.map(({ table }) => table))];
    const relations =
      tables.length === 0
        ? []
        : (
            await executeRaw<{ relation: string | null }>(
              "SELECT pg_catalog.to_regclass(name)::text AS relation FROM unnest($1::text[]) WITH ORDINALITY AS input(name, position) ORDER BY position",
              [arrayLiteralText(tables)]
            )
          ).rows;
    for (const [index, { relation }] of relations.entries()) {
      if (relation === null) continue;
      const explain = `EXPLAIN SELECT 1 FROM ${relation}`;
      const plan = await executeRaw<Record<string, string>>(explain);
      const { estimate, summary } = estimatePlanRows(plan.rows);
      if (estimate !== undefined && estimate <= largeTableRows) {
        continue;
      }
      const table = tables[index]!;
      const operations = [
        ...new Set(
          rewrites.flatMap((item) =>
            item.table === table ? [item.operation] : []
          )
        ),
      ];
      const operation = operations.join(" and ");
      const steps = operations.every((name) => name.endsWith(" validation"))
        ? " Or use generate({ lowLock: true })."
        : "";
      const size =
        estimate === undefined
          ? `unestimated (${JSON.stringify(summary)})`
          : `~${estimate} rows`;
      throw new MigrationError(
        `Blocked ${operation} on ${table} (${size} > largeTableRows ${largeTableRows}); nothing ran.${steps}`,
        VibORMErrorCode.MIGRATION_INVALID_STATE,
        {
          meta: { table, operation, feature: "large table rewrite" },
        }
      );
    }

    const vectors = new Set(
      snapshots.flatMap((snapshot) =>
        snapshot.tables.flatMap((table) =>
          table.columns.flatMap(
            (column) =>
              VECTOR_TYPE_TOKEN.exec(column.type)?.[1]?.toLowerCase() ?? []
          )
        )
      )
    );
    if (
      vectors.size > 0 &&
      !driver.executionDriver?.adapter.capabilities.supportsVector
    )
      throw new MigrationError(
        "pgvector required: enable pgvector: true.",
        VibORMErrorCode.DRIVER_NOT_SUPPORTED,
        { meta: { dialect: driver.dialect, feature: "vector" } }
      );
    if (
      snapshots.some(snapshotUsesGeoPoint) &&
      !driver.executionDriver?.adapter.geoPoint
    )
      throw new MigrationError(
        "PostGIS required: enable postgis: true.",
        VibORMErrorCode.DRIVER_NOT_SUPPORTED,
        { meta: { dialect: driver.dialect, feature: "GeoPoint" } }
      );
    const declaredNames = [
      ...new Set(
        snapshots.flatMap((snapshot) => [
          ...snapshot.tables.map((table) => table.name),
          ...(snapshot.views ?? []).flatMap(viewRelationNames),
        ])
      ),
    ];
    if (declaredNames.length > 0) {
      const liveRelations = await executeRaw<{
        name: string;
        kind: string;
        definition: string | null;
        comment: string | null;
      }>(
        `SELECT relation.relname AS name, relation.relkind AS kind, CASE WHEN relation.relkind IN ('v','m') THEN pg_catalog.pg_get_viewdef(relation.oid) END AS definition, pg_catalog.obj_description(relation.oid, 'pg_class') AS comment FROM pg_catalog.pg_class relation JOIN pg_catalog.pg_namespace namespace ON namespace.oid=relation.relnamespace WHERE namespace.nspname=$1 AND relation.relkind IN ('r','p','f','v','m') AND relation.relname=ANY($2::text[])`,
        [pgRequireNamespace(driver), arrayLiteralText(declaredNames)]
      );
      refuseRelationCollision(
        "PostgreSQL",
        snapshots,
        liveRelations.rows.map(
          (row): LiveRelation => ({
            name: row.name,
            kind:
              row.kind === "v"
                ? "view"
                : row.kind === "m"
                  ? "materialized view"
                  : "table",
            definition: row.definition,
            comment: row.comment ?? undefined,
          })
        )
      );
    }
    if (vectors.size > 0) {
      const proof = await executeRaw<{ ready: boolean }>(
        `SELECT NOT EXISTS (SELECT 1 FROM unnest($1::text[]) AS required(name) WHERE NOT EXISTS (SELECT 1 FROM pg_catalog.pg_extension AS e JOIN pg_catalog.pg_depend AS d ON d.refobjid=e.oid AND d.refclassid='pg_catalog.pg_extension'::regclass AND d.deptype='e' JOIN pg_catalog.pg_type AS t ON t.oid=d.objid AND d.classid='pg_catalog.pg_type'::regclass WHERE e.extname='vector' AND t.typname=required.name AND pg_catalog.pg_type_is_visible(t.oid))) AS ready`,
        [arrayLiteralText([...vectors])]
      );
      if (proof.rows.length !== 1 || proof.rows[0]?.ready !== true)
        throw new MigrationError(
          "pgvector preflight failed: install the vector extension.",
          VibORMErrorCode.MIGRATION_INVALID_STATE,
          { meta: { dialect: driver.dialect, feature: "vector" } }
        );
    }
    await pgPreflightRawIndexRequirements(driver, executeRaw, snapshots);
    const needsAuto = snapshots.some((snapshot) =>
      (snapshot.views ?? []).some((view) => view.auto !== undefined)
    );
    const needsEnum = snapshots.some(
      (snapshot) => (snapshot.enums?.length ?? 0) > 0
    );
    const needsVirtualGenerated = snapshots.some((snapshot) =>
      snapshot.tables.some((table) =>
        table.columns.some(
          (col) => col.generated !== undefined && col.generated.stored === false
        )
      )
    );
    if (needsAuto || needsEnum || needsVirtualGenerated) {
      const version = await executeRaw<{ version: string }>(
        "SELECT current_setting('server_version_num') AS version"
      );
      const number = Number(version.rows[0]?.version);
      if (
        needsVirtualGenerated &&
        (!Number.isInteger(number) || number < 180_000)
      )
        throw new MigrationError(
          "PostgreSQL VIRTUAL generated columns require PG 18+ (server_version_num >= 180000); use { stored: true } on PostgreSQL 12–17.",
          VibORMErrorCode.MIGRATION_UNSUPPORTED_PROVIDER
        );
      if (needsAuto && (!Number.isInteger(number) || number < 140_000))
        throw new MigrationError(
          "PostgreSQL auto views require PG 14+ (server_version_num >= 140000).",
          VibORMErrorCode.MIGRATION_UNSUPPORTED_PROVIDER
        );
      if (needsEnum && (!Number.isInteger(number) || number < 120_000))
        throw new MigrationError(
          "PostgreSQL enum migrations require PG 12+ (server_version_num >= 120000).",
          VibORMErrorCode.MIGRATION_UNSUPPORTED_PROVIDER
        );
    }
    if (!snapshots.some(snapshotUsesGeoPoint)) return neki;
    let rows: readonly { ready?: unknown }[];
    try {
      rows = (await executeRaw<{ ready?: unknown }>(POSTGIS_PREFLIGHT_QUERY))
        .rows;
    } catch (failure) {
      throw new MigrationError(
        "PostGIS preflight query failed.",
        VibORMErrorCode.MIGRATION_INVALID_STATE,
        {
          cause: errorCause(failure),
          meta: {
            dialect: driver.dialect,
            feature: "GeoPoint",
            ...providerFacts(failure),
          },
        }
      );
    }
    if (rows.length !== 1 || rows[0]?.ready !== true) {
      throw new MigrationError(
        "PostGIS preflight failed: install PostGIS.",
        VibORMErrorCode.MIGRATION_INVALID_STATE,
        { meta: { dialect: driver.dialect, feature: "GeoPoint" } }
      );
    }
    return neki;
  } catch (failure) {
    if (failure instanceof MigrationError) throw failure;
    throw new MigrationError(
      "PostgreSQL schema preflight failed.",
      VibORMErrorCode.MIGRATION_INVALID_STATE,
      {
        cause: errorCause(failure),
        meta: {
          dialect: driver.dialect,
          feature: "schema catalog",
          ...providerFacts(failure),
        },
      }
    );
  }
}

export async function pgProveNamespaceExists(
  driver: RuntimeMigrationDriver,
  executeRaw: RawExecutor
): Promise<void> {
  const namespace = pgRequireNamespace(driver);
  const { rows } = await executeRaw<{ present: number }>(
    NAMESPACE_EXISTS_QUERY,
    [namespace]
  );
  if (rows.length === 0) {
    throw new MigrationError(
      `PostgreSQL schema "${namespace}" does not exist; create it or fix namespace.`,
      VibORMErrorCode.MIGRATION_INVALID_STATE,
      {
        meta: { dialect: driver.dialect, driver: driver.driverName, namespace },
      }
    );
  }
}

export function pgGenerateAcquireLock(
  driver: RuntimeMigrationDriver,
  lockId: number
): string {
  const { lockWait } = driver.limits ?? DEFAULT_MIGRATION_LIMITS;
  return `WITH RECURSIVE lock_attempt AS (
      SELECT pg_try_advisory_xact_lock(${lockId}) AS acquired, clock_timestamp() + interval '${lockWait / 1000} seconds' AS deadline
      UNION ALL
      SELECT pg_try_advisory_xact_lock(${lockId}), previous.deadline
      FROM lock_attempt previous
      CROSS JOIN LATERAL (SELECT pg_sleep(CASE WHEN previous.acquired THEN 0 ELSE 0.05 END)) waiting
      WHERE NOT previous.acquired AND clock_timestamp() < previous.deadline
    ) SELECT acquired FROM lock_attempt ORDER BY acquired DESC LIMIT 1`;
}

export function pgCommitsSchemaChangesAlone(driver: object): boolean {
  for (
    let owner: object | null = driver;
    owner !== null;
    owner = Object.getPrototypeOf(owner)
  ) {
    const neki = NEKI.get(owner);
    if (neki !== undefined) return neki;
  }
  return false;
}

export class PostgresRuntimeMigrationDriver extends RuntimeMigrationDriver {
  readonly dialect = "postgresql" as const;
  readonly driverName = "postgresql";
  readonly capabilities: MigrationCapabilities = PG_CAPABILITIES;
  override readonly controlDialect = postgresControlDialect;

  escapeIdentifier(name: string): string {
    return pgEscapeIdentifier(name);
  }

  async introspect(executeRaw: RawExecutor): Promise<SchemaSnapshot> {
    await this.proveNamespaceExists(executeRaw);
    return await introspectPostgresSchema(executeRaw, {
      namespace: pgRequireNamespace(this),
      tables: this.target?.tables,
      admittedExtensionTypes: admittedExtensionTypes(this.executionDriver),
      executionDriver: this.executionDriver,
    });
  }

  override decisionSnapshotQuery(this: BoundMigrationDriver) {
    const namespace = pgRequireNamespace(this);
    const scope = {
      namespace,
      tables: this.target.tables,
      admittedExtensionTypes: admittedExtensionTypes(this.executionDriver),
    };
    return {
      sql: DECISION_SNAPSHOT_QUERY,
      parameters: [namespace],
      parse: (raw: unknown) => parseDecisionSnapshotPayload(raw, scope),
    };
  }

  override adoptionHazards(
    tables: readonly string[],
    executeRaw: RawExecutor
  ): Promise<readonly AdoptionHazard[]> {
    return pgAdoptionHazards(this, tables, executeRaw);
  }

  override preflightSchemaRequirements(
    snapshots: readonly SchemaSnapshot[],
    executeRaw: RawExecutor,
    program: readonly string[],
    splits = false
  ): Promise<boolean> {
    return pgPreflightSchemaRequirements(
      this,
      snapshots,
      executeRaw,
      program,
      splits
    );
  }

  override readInstalledExtensions(
    executeRaw: RawExecutor
  ): Promise<ReadonlyMap<string, string>> {
    return readInstalledPostgresExtensions(executeRaw);
  }

  override installRequiredExtensions(
    executeRaw: RawExecutor,
    snapshots: readonly SchemaSnapshot[],
    options?: { readonly schema?: string | undefined }
  ): Promise<readonly string[]> {
    return ensurePostgresExtensions(this, executeRaw, snapshots, options);
  }

  override proveNamespaceExists(executeRaw: RawExecutor): Promise<void> {
    return pgProveNamespaceExists(this, executeRaw);
  }

  override canonicalizeIndexPredicates(
    tableName: string,
    predicates: readonly string[],
    executeRaw: RawExecutor,
    executeBatch?: BatchExecutor
  ): Promise<ReadonlyArray<string | undefined>> {
    return canonicalizeIndexPredicates(
      pgRequireNamespace(this),
      pgQualify(this, tableName),
      predicates,
      executeRaw,
      executeBatch
    );
  }

  generateAcquireLock(lockId: number): string {
    return pgGenerateAcquireLock(this, lockId);
  }

  generateReleaseLock(lockId: number): string {
    return `SELECT pg_advisory_unlock(${lockId}) AS released`;
  }

  override holdsSessionLock(read: RawExecutor): Promise<boolean> {
    NEKI.delete(this);
    return serverIsNeki(this, read);
  }

  override commitsSchemaChangesAlone(): boolean {
    return pgCommitsSchemaChangesAlone(this);
  }

  override generateSessionLock(lockId: number): string {
    return `SELECT pg_try_advisory_lock(${lockId}) AS acquired`;
  }

  override generateLockFree(lockId: number): string {
    return `pg_try_advisory_xact_lock(${lockId})`;
  }

  override provesLockAcquired(rows: readonly unknown[]): boolean {
    return pgProvesLockFlag(rows, "acquired");
  }

  override provesLockReleased(rows: readonly unknown[]): boolean {
    return pgProvesLockFlag(rows, "released");
  }
}

export const postgresRuntimeMigrationDriver =
  new PostgresRuntimeMigrationDriver();
