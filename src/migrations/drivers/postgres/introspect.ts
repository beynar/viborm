/**
 * PostgreSQL Schema Introspection
 *
 * Reads the current database schema from PostgreSQL's information_schema
 * and system catalogs, returning a normalized SchemaSnapshot.
 *
 * Every catalog query is NAMESPACE-RELATIVE: the selected schema arrives as a
 * bound parameter (`$1`), never as a literal in a predicate and never as a
 * `public` fallback. The snapshot it produces stays namespace-RELATIVE in the
 * other direction — table, enum and type names are bare, exactly as the
 * serializer spells them — so one estate's snapshot never carries the schema
 * its DDL renderer qualifies with.
 */

import {
  canonicalizeDecimal,
  type DecimalDescriptor,
  decimalDefaultText,
} from "@validation/primitives/decimal-codec";
import { tsvectorFulltext } from "../../../adapters/databases/postgres/fulltext/tsvector";
import type { PostgresFulltextEngine } from "../../../adapters/databases/postgres/fulltext/types";
import type { AnyDriver } from "../../../drivers/driver";
import { MigrationError, VibORMErrorCode } from "../../../errors";
import { isString } from "../../../validation/value-guards";
import { readStoredDecimalDescriptor } from "../../decimal";
import { parseGeneratedColumnMarker } from "../../generated-column";
import { RAW_INDEX_MARKER_PREFIX, readRawIndexMarker } from "../../raw-index";
import type {
  EnumDef,
  ForeignKeyDef,
  IndexDef,
  PrimaryKeyDef,
  SchemaSnapshot,
  TableDef,
  UniqueConstraintDef,
  ViewDef,
} from "../../types";
import {
  type LiveAutoKeeper,
  readAutoViews,
  readKeeperMarker,
  readViewComment,
  readViewMarker,
} from "../../view";
import { groupBy, groupByNested, mapReferentialAction } from "../utils";
import { throwIfCatalogRefusal } from "./catalog-refusal";

import type {
  PgColumn,
  PgCrossSchemaForeignKey,
  PgEnum,
  PgForeignKey,
  PgIndex,
  PgPrimaryKey,
  PgTable,
  PgUniqueConstraint,
  PgView,
} from "./types";

// Regex for cleaning up PostgreSQL type casting (e.g., 'value'::text -> 'value')
const TYPE_CAST_REGEX =
  /::(?:"(?:[^"]|"")+"|[a-zA-Z_][\w$]*)(?:\.(?:"(?:[^"]|"")+"|[a-zA-Z_][\w$]*))?(?:\s+(?:varying|precision|with time zone|without time zone))?(?:\(\d+(?:,\s*\d+)?\))?(?:\[\])?$/;

/** The schemas PostgreSQL's own types live in; never estate-owned. */
const DIGITS_ONLY = /^\d+$/;
const BUILT_IN_TYPE_SCHEMAS = new Set(["pg_catalog", "information_schema"]);

/**
 * What one introspection run is bound to.
 *
 * `namespace` is the estate's schema, and `admittedExtensionTypes` is the set
 * of extension-owned base type names the CONCRETE adapter declares typmods
 * for (pgvector's `vector`, PostGIS's `geometry`/`geography`). An extension
 * type outside that set is still read — through `udt_name`, the way every
 * snapshot written before `format_type` was consulted holds it.
 */
export interface PostgresIntrospectionScope {
  readonly namespace: string;
  readonly tables?: readonly string[];
  readonly admittedExtensionTypes: ReadonlySet<string>;
  readonly executionDriver?: AnyDriver;
}

/**
 * Extension-owned base types whose SERVER-FORMATTED spelling introspection
 * reads, keyed by the adapter capability that declares them.
 *
 * These are the types whose modifiers a snapshot cannot be written without
 * (`vector(3)`, `geometry(Point,4326)`), so introspection reads
 * `format_type` for them instead of `udt_name`. The set admits a SPELLING,
 * never a type: an extension type outside it — `citext`, and anything else a
 * database has installed — reads back through `udt_name` like every built-in,
 * which is the spelling this driver's own renderer emits for it.
 */
const EXTENSION_TYPES_BY_CAPABILITY = {
  supportsVector: ["vector", "halfvec", "sparsevec"],
  geoPoint: ["geometry", "geography"],
} as const;

/**
 * The extension-owned base types the bound execution driver's adapter
 * declares, and whose `format_type` spelling introspection therefore reads.
 */
export function admittedExtensionTypes(
  executionDriver: AnyDriver | undefined
): ReadonlySet<string> {
  const adapter = executionDriver?.adapter;
  return new Set([
    ...(adapter?.capabilities.supportsVector
      ? EXTENSION_TYPES_BY_CAPABILITY.supportsVector
      : []),
    ...(adapter?.geoPoint ? EXTENSION_TYPES_BY_CAPABILITY.geoPoint : []),
  ]);
}

/** An index row, with the validity an interrupted CONCURRENTLY build clears. */
type PgIndexRow = PgIndex & {
  readonly is_valid: boolean;
  readonly opclass_name?: string | null;
  readonly index_options?: readonly string[] | null;
  readonly index_def?: string | null;
};

type RawExecutor = <T>(
  sql: string,
  params?: unknown[]
) => Promise<{ rows: T[] }>;

// =============================================================================
// SQL QUERIES
// =============================================================================

const notExtensionTable = (a: string) =>
  `AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d JOIN pg_catalog.pg_extension e ON e.oid=d.refobjid WHERE d.classid='pg_catalog.pg_class'::pg_catalog.regclass AND d.objid=${a}.oid AND d.refclassid='pg_catalog.pg_extension'::pg_catalog.regclass AND d.deptype='e')`;

export const POSTGRES_MANAGED_TABLE_NAMES_SOURCE = `SELECT c.relname::text AS table_name,c.relname::text AS name,c.relkind AS relation_kind,c.relispartition AS is_partition FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=$1 AND c.relkind IN ('r','p') ${notExtensionTable("c")}`;
export const POSTGRES_MANAGED_TABLE_NAMES_QUERY = `${POSTGRES_MANAGED_TABLE_NAMES_SOURCE} ORDER BY c.relname;`;

const BASE_TYPMOD =
  "CASE WHEN t.typtype='d' THEN t.typtypmod ELSE a.atttypmod END";
const BASE_TYPNAME = "COALESCE(bt.typname,t.typname)";
const BASE_TYPSCHEMA = "COALESCE(btn.nspname,tn.nspname)";

export const COLUMNS_SOURCE = `SELECT c.relname::text AS table_name,a.attname::text AS column_name,CASE WHEN ${BASE_TYPNAME}='numeric' AND ${BASE_TYPSCHEMA}='pg_catalog' THEN 'numeric' ELSE ${BASE_TYPNAME}::text END AS data_type,${BASE_TYPSCHEMA}::text AS udt_schema,${BASE_TYPNAME}::text AS udt_name,CASE WHEN a.attnotnull OR (t.typtype='d' AND t.typnotnull) THEN 'NO' ELSE 'YES' END AS is_nullable,CASE WHEN a.attgenerated='' THEN pg_catalog.pg_get_expr(ad.adbin,ad.adrelid) END AS column_default,a.attgenerated AS generated_kind,a.attidentity AS identity_kind,EXISTS(SELECT 1 FROM pg_catalog.pg_depend sd JOIN pg_catalog.pg_class sc ON sc.oid=sd.objid AND sc.relkind='S' WHERE sd.classid='pg_catalog.pg_class'::pg_catalog.regclass AND sd.refclassid='pg_catalog.pg_class'::pg_catalog.regclass AND sd.refobjid=c.oid AND sd.refobjsubid=a.attnum AND sd.deptype='a') AS has_owned_sequence,pg_catalog.col_description(c.oid,a.attnum) AS column_comment,CASE WHEN (${BASE_TYPMOD})>4 AND ${BASE_TYPNAME} IN ('bpchar','varchar') AND ${BASE_TYPSCHEMA}='pg_catalog' THEN (${BASE_TYPMOD})-4 END AS character_maximum_length,CASE WHEN ${BASE_TYPNAME}='numeric' AND ${BASE_TYPSCHEMA}='pg_catalog' AND (${BASE_TYPMOD})>0 THEN (((${BASE_TYPMOD})-4)>>16)&65535 END AS numeric_precision,CASE WHEN ${BASE_TYPNAME}='numeric' AND ${BASE_TYPSCHEMA}='pg_catalog' AND (${BASE_TYPMOD})>0 THEN CASE WHEN (((${BASE_TYPMOD})-4)&65535)>=32768 THEN (((${BASE_TYPMOD})-4)&65535)-65536 ELSE ((${BASE_TYPMOD})-4)&65535 END END AS numeric_scale,pg_catalog.format_type(a.atttypid,a.atttypmod) AS formatted_type,e.extname AS type_extension,en.nspname AS type_extension_schema,a.attnum AS ordinal_position FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace JOIN pg_catalog.pg_attribute a ON a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped JOIN pg_catalog.pg_type t ON t.oid=a.atttypid JOIN pg_catalog.pg_namespace tn ON tn.oid=t.typnamespace LEFT JOIN pg_catalog.pg_type bt ON t.typtype='d' AND bt.oid=t.typbasetype LEFT JOIN pg_catalog.pg_namespace btn ON btn.oid=bt.typnamespace LEFT JOIN pg_catalog.pg_attrdef ad ON ad.adrelid=c.oid AND ad.adnum=a.attnum AND a.atthasdef LEFT JOIN pg_catalog.pg_depend d ON d.classid='pg_catalog.pg_type'::regclass AND d.objid=CASE WHEN t.typcategory='A' THEN t.typelem ELSE t.oid END AND d.deptype='e' LEFT JOIN pg_catalog.pg_extension e ON e.oid=d.refobjid LEFT JOIN pg_catalog.pg_namespace en ON en.oid=e.extnamespace WHERE n.nspname=$1 AND c.relkind IN ('r','p') ${notExtensionTable("c")}`;

const keyConstraintSource = (kind: "p" | "u") =>
  `SELECT c.relname::text AS table_name,k.conname::text AS constraint_name,a.attname::text AS column_name,o.ordinality::int AS ordinal_position FROM pg_catalog.pg_constraint k JOIN pg_catalog.pg_class c ON c.oid=k.conrelid JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace JOIN LATERAL unnest(k.conkey) WITH ORDINALITY AS o(attnum,ordinality) ON TRUE JOIN pg_catalog.pg_attribute a ON a.attrelid=c.oid AND a.attnum=o.attnum WHERE n.nspname=$1 AND c.relkind IN ('r','p') AND k.contype='${kind}'`;

export const PRIMARY_KEYS_SOURCE = keyConstraintSource("p");

const VECTOR_OPCLASS_SQL =
  "(am.amname IN ('hnsw','ivfflat') AND ix.indnkeyatts=1 AND NOT ix.indisunique AND EXISTS (SELECT 1 FROM unnest(ix.indclass) AS cl(oid) JOIN pg_opclass opc ON opc.oid=cl.oid WHERE opc.opcname ~ '^(vector|halfvec)_(cosine|l2|ip)_ops$'))";

export const indexesSource = (nullsNotDistinct: string): string =>
  `SELECT t.relname AS table_name,i.relname AS index_name,a.attname AS column_name,ix.indisunique AS is_unique,ix.indisvalid AND ix.indisready AS is_valid,(ix.indexprs IS NOT NULL OR ix.indnkeyatts<>ix.indnatts OR ${nullsNotDistinct} OR EXISTS (SELECT 1 FROM unnest(ix.indoption) AS fl(v) WHERE fl.v<>0) OR (NOT ${VECTOR_OPCLASS_SQL} AND EXISTS (SELECT 1 FROM unnest(ix.indclass) AS cl(oid) JOIN pg_opclass opc ON opc.oid=cl.oid WHERE NOT opc.opcdefault)) OR EXISTS (SELECT 1 FROM generate_series(0,ix.indnkeyatts-1) AS k(p) LEFT JOIN pg_attribute attr ON attr.attrelid=t.oid AND attr.attnum=ix.indkey[k.p] WHERE ix.indcollation[k.p]<>COALESCE(attr.attcollation,0))) AS unsupported_structure,am.amname AS index_type,pg_get_expr(ix.indpred,ix.indrelid) AS filter_condition,pg_catalog.obj_description(ix.indexrelid,'pg_class') AS index_comment,(SELECT opc.opcname::text FROM unnest(ix.indclass) WITH ORDINALITY AS cl(oid,pos) JOIN pg_opclass opc ON opc.oid=cl.oid WHERE cl.pos=1) AS opclass_name,i.reloptions AS index_options,pg_catalog.pg_get_indexdef(i.oid) AS index_def,array_position(ix.indkey,a.attnum) AS ordinal_position FROM pg_index ix JOIN pg_class t ON t.oid=ix.indrelid JOIN pg_class i ON i.oid=ix.indexrelid JOIN pg_am am ON am.oid=i.relam JOIN pg_namespace n ON n.oid=t.relnamespace LEFT JOIN pg_attribute a ON a.attrelid=t.oid AND a.attnum=ANY(ix.indkey) LEFT JOIN pg_constraint c ON c.conindid=ix.indexrelid AND c.contype IN ('u','p','x') WHERE n.nspname=$1 AND NOT ix.indisprimary AND c.oid IS NULL AND t.relkind IN ('r','m')`;
const INDEXES_ORDER =
  " ORDER BY t.relname,i.relname,array_position(ix.indkey,a.attnum);";

export const NULLS_NOT_DISTINCT_QUERY = `SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute WHERE attrelid='pg_catalog.pg_index'::pg_catalog.regclass AND attname='indnullsnotdistinct' AND NOT attisdropped) AS present`;

const fkActionCase = (col: string) =>
  `CASE ${col} WHEN 'c' THEN 'CASCADE' WHEN 'n' THEN 'SET NULL' WHEN 'r' THEN 'RESTRICT' WHEN 'd' THEN 'SET DEFAULT' ELSE 'NO ACTION' END`;

const FK_JOIN_BASE =
  "FROM pg_catalog.pg_constraint k JOIN pg_catalog.pg_class o ON o.oid=k.conrelid JOIN pg_catalog.pg_namespace owner_ns ON owner_ns.oid=o.relnamespace JOIN pg_catalog.pg_class r ON r.oid=k.confrelid JOIN pg_catalog.pg_namespace referenced_ns ON referenced_ns.oid=r.relnamespace";

export const FOREIGN_KEYS_SOURCE = `SELECT o.relname AS table_name,k.conname AS constraint_name,la.attname AS column_name,r.relname AS foreign_table_name,ra.attname AS foreign_column_name,${fkActionCase("k.confdeltype")} AS delete_rule,${fkActionCase("k.confupdtype")} AS update_rule,l.ordinality AS ordinal_position ${FK_JOIN_BASE} JOIN LATERAL unnest(k.conkey) WITH ORDINALITY AS l(attnum,ordinality) ON TRUE JOIN LATERAL unnest(k.confkey) WITH ORDINALITY AS rc(attnum,ordinality) ON rc.ordinality=l.ordinality JOIN pg_catalog.pg_attribute la ON la.attrelid=o.oid AND la.attnum=l.attnum JOIN pg_catalog.pg_attribute ra ON ra.attrelid=r.oid AND ra.attnum=rc.attnum WHERE k.contype='f' AND owner_ns.nspname=$1 AND referenced_ns.nspname=$1`;

export const CROSS_SCHEMA_FOREIGN_KEYS_SOURCE = `SELECT k.conname AS constraint_name,owner_ns.nspname AS owning_schema,o.relname AS owning_table,referenced_ns.nspname AS referenced_schema,r.relname AS referenced_table ${FK_JOIN_BASE} WHERE k.contype='f' AND (owner_ns.nspname = $1) <> (referenced_ns.nspname = $1)`;

export const UNIQUE_CONSTRAINTS_SOURCE = keyConstraintSource("u");

export const ENUMS_SOURCE =
  "SELECT t.typname AS enum_name,e.enumlabel AS enum_value,e.enumsortorder AS sort_order FROM pg_type t JOIN pg_enum e ON t.oid=e.enumtypid JOIN pg_namespace n ON n.oid=t.typnamespace WHERE n.nspname=$1";

const AUTO_VIEW_TABLE_FILTER = `FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=$1 AND c.relkind='r' AND pg_catalog.obj_description(c.oid,'pg_class') LIKE 'viborm_view_%'`;
const AUTO_VIEW_PROC_FILTER = `FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname=$1 AND (p.prosrc LIKE '%viborm_view_%' OR pg_catalog.obj_description(p.oid,'pg_proc') LIKE 'viborm_view_%')`;

export const VIEWS_SOURCE = `SELECT c.oid AS view_oid,c.relname::text AS view_name,c.relkind='m' AS materialized,pg_catalog.pg_get_viewdef(c.oid) AS definition FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=$1 AND c.relkind IN ('v','m')`;
const VIEWS_UNORDERED = `SELECT v.view_name,v.materialized,v.definition,false AS stored,coalesce((SELECT json_agg(DISTINCT r.relname::text) FROM pg_catalog.pg_rewrite rw JOIN pg_catalog.pg_depend d ON d.classid='pg_catalog.pg_rewrite'::pg_catalog.regclass AND d.objid=rw.oid AND d.refclassid='pg_catalog.pg_class'::pg_catalog.regclass JOIN pg_catalog.pg_class r ON r.oid=d.refobjid JOIN pg_catalog.pg_namespace rn ON rn.oid=r.relnamespace WHERE rw.ev_class=v.view_oid AND r.oid<>v.view_oid AND rn.nspname=$1)::text,'[]') AS depends_on FROM (${VIEWS_SOURCE}) v UNION ALL SELECT c.relname::text,false,pg_catalog.obj_description(c.oid,'pg_class'),true,'[]' ${AUTO_VIEW_TABLE_FILTER} UNION ALL SELECT ''::text,false,NULL,true,'[]' WHERE EXISTS (SELECT 1 ${AUTO_VIEW_PROC_FILTER})`;

const jsonBundle = (
  alias: string,
  fields: string,
  order: string,
  source: string
) =>
  `(SELECT coalesce(json_agg(json_build_object(${fields
    .split(",")
    .map((f) => `'${f}',${alias}.${f}`)
    .join(",")}) ORDER BY ${order}),'[]'::json) FROM (${source}) ${alias})`;

const BUNDLE_ENTRIES: readonly (readonly [string, string])[] = [
  [
    "tables",
    jsonBundle(
      "t",
      "table_name,relation_kind,is_partition",
      "t.table_name",
      POSTGRES_MANAGED_TABLE_NAMES_SOURCE
    ),
  ],
  [
    "columns",
    jsonBundle(
      "c",
      "table_name,column_name,data_type,udt_schema,udt_name,is_nullable,column_default,generated_kind,identity_kind,has_owned_sequence,column_comment,character_maximum_length,numeric_precision,numeric_scale,formatted_type,type_extension,type_extension_schema",
      "c.table_name,c.ordinal_position",
      COLUMNS_SOURCE
    ),
  ],
  [
    "primary_keys",
    jsonBundle(
      "p",
      "table_name,constraint_name,column_name,ordinal_position",
      "p.table_name,p.ordinal_position",
      PRIMARY_KEYS_SOURCE
    ),
  ],
  [
    "foreign_keys",
    jsonBundle(
      "f",
      "table_name,constraint_name,column_name,foreign_table_name,foreign_column_name,delete_rule,update_rule,ordinal_position",
      "f.table_name,f.constraint_name,f.ordinal_position",
      FOREIGN_KEYS_SOURCE
    ),
  ],
  [
    "crossing_foreign_keys",
    jsonBundle(
      "x",
      "constraint_name,owning_schema,owning_table,referenced_schema,referenced_table",
      "x.owning_schema,x.owning_table,x.constraint_name",
      CROSS_SCHEMA_FOREIGN_KEYS_SOURCE
    ),
  ],
  [
    "unique_constraints",
    jsonBundle(
      "u",
      "table_name,constraint_name,column_name,ordinal_position",
      "u.table_name,u.constraint_name,u.ordinal_position",
      UNIQUE_CONSTRAINTS_SOURCE
    ),
  ],
  [
    "enums",
    jsonBundle(
      "e",
      "enum_name,enum_value,sort_order",
      "e.enum_name,e.sort_order",
      ENUMS_SOURCE
    ),
  ],
  [
    "views",
    jsonBundle(
      "vw",
      "view_name,materialized,definition,stored,depends_on",
      "vw.view_name",
      VIEWS_UNORDERED
    ),
  ],
];

/**
 * Single-round-trip `pg_catalog` bundle for tables, columns, keys, foreign keys,
 * cross-schema foreign keys, uniques, enums, and views. Uses explicit
 * `json_build_object` (never whole-row references) so PlanetScale Neki accepts it.
 */
export const BUNDLED_CATALOG_QUERY = `SELECT ${BUNDLE_ENTRIES.map(([k, q]) => `${q}::text AS ${k}`).join(",")};`;

/**
 * Single-statement `pg_catalog` snapshot JSON query (including indexes via
 * `pg_get_indexdef` for `NULLS NOT DISTINCT`, safe on all PG 12–18 & Neki).
 * Used by the lightweight runtime PostgreSQL driver for 3-statement pre-lock
 * no-op proof without bundling the 16.8 kB SQL digest generator.
 */
export const DECISION_SNAPSHOT_QUERY = `SELECT CASE WHEN EXISTS (SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname=$1::text) AND NOT EXISTS (SELECT 1 ${AUTO_VIEW_TABLE_FILTER}) AND NOT EXISTS (SELECT 1 ${AUTO_VIEW_PROC_FILTER}) THEN json_build_object(${[
  ...BUNDLE_ENTRIES,
  [
    "indexes",
    jsonBundle(
      "i",
      "table_name,index_name,column_name,is_unique,is_valid,unsupported_structure,index_type,filter_condition,index_comment,opclass_name,index_options,index_def,ordinal_position",
      "i.table_name,i.index_name,i.ordinal_position",
      indexesSource(
        "strpos(pg_catalog.pg_get_indexdef(ix.indexrelid), ' NULLS NOT DISTINCT') > 0"
      )
    ),
  ] as const,
]
  .map(([k, q]) => `'${k}',${q}`)
  .join(",")})::text END`;

const asRows = <T>(value: unknown): T[] =>
  Array.isArray(value) ? (value as T[]) : [];

/**
 * Parses the JSON payload produced by {@link DECISION_SNAPSHOT_QUERY} into a
 * `SchemaSnapshot`, returning `undefined` on any refusal or abstention so the
 * pre-lock no-op falls back cleanly to the locked path.
 */
export function parseDecisionSnapshotPayload(
  raw: unknown,
  scope: PostgresIntrospectionScope
): SchemaSnapshot | undefined {
  if (typeof raw !== "string" || raw.length === 0) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const r = parsed as Record<string, unknown>;
  try {
    return assemblePostgresSnapshot(
      scope,
      asRows<PgTable>(r.tables),
      asRows<PgColumn>(r.columns),
      asRows<PgPrimaryKey>(r.primary_keys),
      asRows<PgIndexRow>(r.indexes),
      asRows<PgForeignKey>(r.foreign_keys),
      asRows<PgCrossSchemaForeignKey>(r.crossing_foreign_keys),
      asRows<PgUniqueConstraint>(r.unique_constraints),
      asRows<PgEnum>(r.enums),
      asRows<PgView>(r.views),
      []
    );
  } catch {
    return undefined;
  }
}

const AUTO_KEEPERS_QUERY = `SELECT p.proname::text AS function_name,p.prosrc||coalesce(' '||pg_catalog.obj_description(p.oid,'pg_proc'),'') AS source,t.tgname::text AS trigger_name,c.relname::text AS table_name,t.tgenabled::text AS trigger_enabled FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace LEFT JOIN pg_catalog.pg_trigger t ON t.tgfoid=p.oid AND NOT t.tgisinternal LEFT JOIN pg_catalog.pg_class c ON c.oid=t.tgrelid WHERE n.nspname=$1 AND (p.prosrc LIKE '%viborm_view_%' OR pg_catalog.obj_description(p.oid,'pg_proc') LIKE 'viborm_view_%') ORDER BY p.proname,t.tgname;`;

// =============================================================================
// HELPER FUNCTIONS
// =============================================================================

/** The element type's name for an array type, else the name itself. */
function baseTypeName(udtName: string): string {
  return udtName.startsWith("_") ? udtName.slice(1) : udtName;
}

/**
 * The extension-owned type spelled the way this estate's DDL spells it.
 *
 * `format_type` qualifies the type when the extension's schema is not on the
 * session's `search_path` and leaves it bare when it is, so the same column
 * reads back two ways on two sessions. Removing exactly the PROVEN extension
 * schema — never a general prefix strip — makes the answer one, and keeps every
 * modifier and the array suffix the catalog supplied.
 */
function stripExtensionSchema(formattedType: string, schema: string): string {
  for (const prefix of [`${schema}.`, `"${schema.replaceAll('"', '""')}".`]) {
    if (formattedType.startsWith(prefix)) {
      return formattedType.slice(prefix.length);
    }
  }
  return formattedType;
}

/**
 * The one unrepresentable class: a type of another schema that no installed
 * extension owns (§4.2's external enum, domain, composite or UDT).
 *
 * The refusal names both schemas in its MESSAGE. `meta` carries only keys the
 * error metadata allowlist admits (`src/errors/diagnostics.ts`), which has no
 * namespace key today, so the schema travels in the message rather than being
 * silently dropped from a metadata object that claims to carry it.
 */
function refuseUnrepresentableType(
  col: PgColumn,
  scope: PostgresIntrospectionScope
): never {
  throw new MigrationError(
    `Column "${col.table_name}"."${col.column_name}" uses external type "${col.udt_schema}"."${baseTypeName(col.udt_name)}" outside "${scope.namespace}".`,
    VibORMErrorCode.FEATURE_NOT_SUPPORTED,
    {
      meta: {
        table: col.table_name,
        column: col.column_name,
        type: baseTypeName(col.udt_name),
        feature: "external-type",
      },
    }
  );
}

/**
 * The snapshot spelling of one column's type.
 *
 * Two readings, and a refusal for what neither can spell:
 *
 * 1. A provider object owned by an extension this adapter DECLARES keeps the
 *    server's own formatted spelling, so its modifiers and array structure
 *    survive the round trip (`vector(3)`, `geometry(Point,4326)`).
 * 2. Everything else keeps the `udt_name` reading every existing snapshot was
 *    written with — built-ins, estate-owned types, AND an extension type
 *    outside the two admitted capabilities. The capability decides which
 *    SPELLING is read, never whether a type is representable: `citext` is a
 *    shipped VibORM native type (`src/schema/scalars/native-types.ts`) that no
 *    capability can admit, and `udt_name` spells it exactly as the desired
 *    side does, so it round-trips. Refusing it would brick `introspect` and
 *    `push` for an estate that used it.
 * 3. A type of ANOTHER schema that no extension owns is refused, because
 *    nothing here can spell it: a snapshot carries bare names relative to the
 *    estate, and re-rendering that name would create a same-named object in
 *    the estate rather than reach the one the column actually has.
 */
function formatColumnType(
  col: PgColumn,
  scope: PostgresIntrospectionScope
): string {
  const extensionType = baseTypeName(col.udt_name);
  if (
    col.type_extension === "postgis" &&
    (extensionType === "geometry" || extensionType === "geography") &&
    !scope.admittedExtensionTypes.has(extensionType)
  ) {
    throw new MigrationError(
      `Column "${col.table_name}"."${col.column_name}" uses PostGIS ${extensionType}; construct the driver with postgis: true.`,
      VibORMErrorCode.DRIVER_NOT_SUPPORTED,
      {
        meta: {
          dialect: "postgresql",
          table: col.table_name,
          column: col.column_name,
          type: extensionType,
          feature: "GeoPoint",
        },
      }
    );
  }
  if (
    col.type_extension !== null &&
    col.type_extension_schema !== null &&
    scope.admittedExtensionTypes.has(extensionType)
  ) {
    return stripExtensionSchema(col.formatted_type, col.type_extension_schema);
  }

  // `type_extension === null` is what keeps an extension type installed
  // OUTSIDE the estate (the ordinary `CREATE EXTENSION citext` into `public`)
  // out of this refusal: the extension owns it, PostgreSQL resolves it for the
  // unqualified type token the renderer emits, and `udt_name` spells it.
  if (
    col.type_extension === null &&
    col.udt_schema !== scope.namespace &&
    !BUILT_IN_TYPE_SCHEMAS.has(col.udt_schema)
  ) {
    refuseUnrepresentableType(col, scope);
  }

  const elementType = baseTypeName(col.udt_name);
  const snapshotType = col.udt_name.startsWith("_")
    ? `${elementType}[]`
    : elementType;

  // The server's formatted built-in type retains every typmod, including
  // precision on timestamp/time, bit widths and array element modifiers.
  if (BUILT_IN_TYPE_SCHEMAS.has(col.udt_schema)) {
    return col.formatted_type;
  }

  return snapshotType;
}

/** `numeric[]`'s `udt_name`; PostgreSQL prefixes an array type with `_`. */
const NUMERIC_ARRAY_UDT = "_numeric";

/**
 * The declared decimal domain of a PostgreSQL column, or `undefined`.
 *
 * PostgreSQL is the one dialect that needs no reserved carrier: the typmod IS
 * the descriptor, so it is read from the catalog rather than from anything
 * VibORM wrote. A scalar reports it through `information_schema`; an array
 * reports it only inside `format_type`, so the two are recovered from the two
 * places the server keeps them.
 *
 * An unconstrained `numeric` has no typmod and therefore no domain — which is
 * correct, and is what makes the differ plan the conversion to a declared one.
 */
function readDecimalDomain(col: PgColumn): DecimalDescriptor | undefined {
  if (col.data_type === "numeric" && col.numeric_precision !== null) {
    return requireDecimalDomain(
      col,
      col.numeric_precision,
      col.numeric_scale ?? 0
    );
  }
  if (col.udt_name !== NUMERIC_ARRAY_UDT) return undefined;
  const match = NUMERIC_ARRAY_TYPMOD.exec(col.formatted_type);
  if (!match) return undefined;
  return requireDecimalDomain(col, match[1], match[2]);
}

const NUMERIC_ARRAY_TYPMOD = /^numeric\((-?\d+),(-?\d+)\)\[\]$/;

function requireDecimalDomain(
  col: PgColumn,
  precision: unknown,
  scale: unknown
): DecimalDescriptor {
  const descriptor = readStoredDecimalDescriptor(precision, scale, "pg");
  if (descriptor !== undefined) return descriptor;
  throw new MigrationError(
    `Column "${col.table_name}"."${col.column_name}" has NUMERIC(${String(precision)},${String(scale)}) outside VibORM's fixed-decimal domain.`,
    VibORMErrorCode.MIGRATION_INVALID_STATE,
    {
      meta: {
        dialect: "postgresql",
        table: col.table_name,
        column: col.column_name,
        type: "invalid-catalog-decimal-domain",
      },
    }
  );
}

const PG_SERIAL_UDT_TYPES = new Set(["int2", "int4", "int8"]);
const PG_NEXTVAL_DEFAULT = /^nextval\('(?:[^']|'')+'::regclass\)$/;
const PG_EMPTY_ARRAY_DEFAULT = /^ARRAY\[\]$/i;
const PG_ARRAY_CTOR_DEFAULT = /^ARRAY\[/i;

function isAutoIncrement(
  col: Pick<
    PgColumn,
    "udt_name" | "column_default" | "identity_kind" | "has_owned_sequence"
  >
): boolean {
  if (col.identity_kind === "a" || col.identity_kind === "d") return true;
  if (!col.column_default || col.has_owned_sequence === false) return false;
  return (
    PG_SERIAL_UDT_TYPES.has(col.udt_name) &&
    PG_NEXTVAL_DEFAULT.test(col.column_default.trim())
  );
}

/**
 * Every spelling PostgreSQL can give the terminal cast onto ONE named type.
 *
 * The server renders a default expression through `pg_get_expr`, which
 * qualifies the type only when the type's schema is off the session's
 * `search_path` and quotes an identifier only when the identifier needs it.
 * Both facts are session state, so the same column reads back as
 * `'active'::billing.state` on one connection and `'active'::state` on another,
 * and either half may be quoted. The set is enumerated rather than matched by
 * pattern because it must name THIS column's type exactly: a regex loose enough
 * to cover the spellings is also loose enough to eat an unrelated cast.
 */
function terminalCastSpellings(schema: string, typeName: string): string[] {
  const quoted = (name: string) => `"${name.replaceAll('"', '""')}"`;
  const qualifiers = ["", `${schema}.`, `${quoted(schema)}.`];
  const names = [typeName, quoted(typeName)];
  const spellings: string[] = [];
  for (const qualifier of qualifiers) {
    for (const name of names) {
      for (const array of ["", "[]"]) {
        spellings.push(`::${qualifier}${name}${array}`);
      }
    }
  }
  // Longest first: `::billing.state[]` must not be half-stripped by `::state`.
  return spellings.sort((left, right) => right.length - left.length);
}

/**
 * Removes the cast that names this column's own managed enum type, if the
 * default ends with one.
 *
 * §4.3: the strip is keyed on the column's catalog-proven `udt_schema` /
 * `udt_name` and on that name being an enum this estate manages — never on the
 * text alone. A default casting to a built-in, an extension type, a domain or a
 * composite therefore reaches the generic strip below unchanged, which is what
 * keeps every already-converged column byte-identical.
 */
function stripManagedEnumCast(
  columnDefault: string,
  col: PgColumn,
  scope: PostgresIntrospectionScope,
  managedEnums: ReadonlySet<string>
): string {
  const enumName = baseTypeName(col.udt_name);
  if (col.udt_schema !== scope.namespace || !managedEnums.has(enumName)) {
    return columnDefault;
  }
  for (const cast of terminalCastSpellings(col.udt_schema, enumName)) {
    if (columnDefault.endsWith(cast)) {
      return columnDefault.slice(0, -cast.length);
    }
  }
  return columnDefault;
}

function cleanDefault(
  col: PgColumn,
  scope: PostgresIntrospectionScope,
  managedEnums: ReadonlySet<string>
): string | undefined {
  const columnDefault = col.column_default;
  if (!columnDefault) return undefined;

  // Skip auto-increment defaults
  if (isAutoIncrement(col)) return undefined;

  // Clean up type casting (e.g., 'value'::text -> 'value').
  // Empty ARRAY[]::type[] on an array column canonicalizes to '{}';
  // non-empty ARRAY[...] keeps its cast so PostgreSQL never sees bare ARRAY[].
  const withoutEnumCast = stripManagedEnumCast(
    columnDefault,
    col,
    scope,
    managedEnums
  );
  const trimmed = withoutEnumCast.trim();
  const stripped = trimmed.replace(TYPE_CAST_REGEX, "").trim();
  if (col.udt_name.startsWith("_") && PG_EMPTY_ARRAY_DEFAULT.test(stripped)) {
    return "'{}'";
  }
  const cleaned = PG_ARRAY_CTOR_DEFAULT.test(stripped) ? trimmed : stripped;
  return renderDecimalDefault(cleaned, readDecimalDomain(col));
}

/**
 * Re-renders a decimal column's default through the codec, so both snapshot
 * sides hold the SAME of the two renderings.
 *
 * PostgreSQL deparses a decimal default in two spellings and the difference is
 * the sign: `DEFAULT 12.34000` comes back as the bare literal, while
 * `DEFAULT -12.34000` comes back as `'-12.34000'::numeric`, because the minus
 * is a unary operator over a constant and the folded result is spelled as a
 * cast literal. (Measured on PGlite 0.3.) Stripping the cast leaves the quotes
 * behind, so the negative default would never equal the one the serializer
 * emits and the estate would churn forever.
 *
 * Sending it back through `decimalDefaultText` settles both spellings at once:
 * the quotes are dropped by the grammar and the fraction is padded to the
 * scale, which is exactly what the serializer emitted. Anything that is not a
 * decimal literal — a function call, `NULL`, an array literal — is not a value
 * this rendering describes and passes through untouched.
 */
function renderDecimalDefault(
  cleaned: string,
  descriptor: DecimalDescriptor | undefined
): string {
  if (descriptor === undefined) return cleaned;
  const unquoted =
    cleaned.startsWith("'") && cleaned.endsWith("'") && cleaned.length > 1
      ? cleaned.slice(1, -1)
      : cleaned;
  const canonical = canonicalizeDecimal(unquoted);
  if (canonical === undefined) return cleaned;
  return decimalDefaultText("pg", canonical, descriptor);
}

/**
 * Refuses a foreign key that crosses the estate boundary, in either direction.
 *
 * This runs BEFORE the snapshot is returned, so push, public introspection and
 * every reset path that inventories objects refuse before planning a single
 * operation — an outbound reference would otherwise be silently dropped from
 * the snapshot (the owned-key query only sees same-schema pairs) and an inbound
 * one would turn a later table drop into somebody else's broken constraint.
 */
function assertNoCrossSchemaForeignKeys(
  crossing: readonly PgCrossSchemaForeignKey[],
  scope: PostgresIntrospectionScope
): void {
  const first = crossing.find(
    (fk) =>
      scope.tables === undefined ||
      (fk.owning_schema === scope.namespace &&
        scope.tables.includes(fk.owning_table)) ||
      (fk.referenced_schema === scope.namespace &&
        scope.tables.includes(fk.referenced_table))
  );
  if (!first) return;

  const direction = first.owning_schema === scope.namespace ? "out of" : "into";
  throw new MigrationError(
    `FK "${first.constraint_name}" crosses ${direction} schema "${scope.namespace}" ("${first.owning_schema}"."${first.owning_table}" -> "${first.referenced_schema}"."${first.referenced_table}")${crossing.length > 1 ? ` (${crossing.length} total)` : ""}.`,
    VibORMErrorCode.FEATURE_NOT_SUPPORTED,
    {
      meta: {
        constraint: first.constraint_name,
        table: first.owning_table,
        relation: first.referenced_table,
        feature: "cross-schema-foreign-key",
      },
    }
  );
}

// =============================================================================
// INTROSPECTION
// =============================================================================

export async function introspectPostgresSchema(
  executeRaw: RawExecutor,
  scope: PostgresIntrospectionScope
): Promise<SchemaSnapshot> {
  const namespace = [scope.namespace];

  // One after another: `push` runs these on its ONE pinned session, and a
  // connection runs one statement at a time. Overlapping them only queued
  // them inside the provider, which node-postgres warns it will refuse in
  // pg@9. Each is a short catalog read, named when the provider refuses it.
  const read = async <T>(
    query: string,
    sql: string,
    parameters: unknown[] = namespace
  ) => {
    try {
      return await executeRaw<T>(sql, parameters);
    } catch (error) {
      throwIfCatalogRefusal(query, error);
      throw error;
    }
  };
  const parseJsonArray = <T>(raw: unknown): T[] => {
    if (Array.isArray(raw)) return raw as T[];
    if (typeof raw !== "string" || raw.length === 0) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  };

  const bundleResult = await read<{
    tables: unknown;
    columns: unknown;
    primary_keys: unknown;
    foreign_keys: unknown;
    crossing_foreign_keys: unknown;
    unique_constraints: unknown;
    enums: unknown;
    views: unknown;
  }>("catalog", BUNDLED_CATALOG_QUERY);
  const bundle = bundleResult.rows[0];
  const tablesResult = { rows: parseJsonArray<PgTable>(bundle?.tables) };
  const columnsResult = { rows: parseJsonArray<PgColumn>(bundle?.columns) };
  const primaryKeysResult = {
    rows: parseJsonArray<PgPrimaryKey>(bundle?.primary_keys),
  };
  const foreignKeysResult = {
    rows: parseJsonArray<PgForeignKey>(bundle?.foreign_keys),
  };
  const crossSchemaForeignKeysResult = {
    rows: parseJsonArray<PgCrossSchemaForeignKey>(
      bundle?.crossing_foreign_keys
    ),
  };
  const uniqueConstraintsResult = {
    rows: parseJsonArray<PgUniqueConstraint>(bundle?.unique_constraints),
  };
  const enumsResult = { rows: parseJsonArray<PgEnum>(bundle?.enums) };
  const viewsResult = { rows: parseJsonArray<PgView>(bundle?.views) };

  const hasNullsNotDistinct =
    (
      await read<{ present: boolean }>(
        "nulls not distinct",
        NULLS_NOT_DISTINCT_QUERY,
        []
      )
    ).rows[0]?.present === true;
  const nullsNotDistinct = hasNullsNotDistinct
    ? "ix.indnullsnotdistinct"
    : "false";
  const indexesResult = await read<PgIndexRow>(
    "indexes",
    `${indexesSource(nullsNotDistinct)}${INDEXES_ORDER}`
  );
  // A table that holds a view kept by triggers is the view, not a table;
  // what keeps it is read only where one is.
  const autoTables = new Map<string, string>();
  for (const row of viewsResult.rows) {
    const hash = row.stored ? readViewComment(row.definition) : undefined;
    if (hash !== undefined) autoTables.set(row.view_name, hash);
  }
  // What is left of one whose table a hand dropped: its body's marked view,
  // or orphan marked functions/triggers signaled by the empty-name row.
  const leftBehind = viewsResult.rows.some(
    (row) =>
      (row.stored && row.view_name === "") ||
      (!row.stored &&
        row.view_name.endsWith("_viborm_body") &&
        readViewMarker(row.definition) !== undefined)
  );
  const autoKeepersResult =
    autoTables.size === 0 && !leftBehind
      ? { rows: [] }
      : await read<{
          function_name: string;
          source: string | null;
          trigger_name: string | null;
          table_name: string | null;
          trigger_enabled: string | null;
        }>("triggers of views", AUTO_KEEPERS_QUERY);

  return assemblePostgresSnapshot(
    scope,
    tablesResult.rows,
    columnsResult.rows,
    primaryKeysResult.rows,
    indexesResult.rows,
    foreignKeysResult.rows,
    crossSchemaForeignKeysResult.rows,
    uniqueConstraintsResult.rows,
    enumsResult.rows,
    viewsResult.rows,
    autoKeepersResult.rows
  );
}

function assemblePostgresSnapshot(
  scope: PostgresIntrospectionScope,
  tableRows: readonly PgTable[],
  columnRows: readonly PgColumn[],
  primaryKeyRows: readonly PgPrimaryKey[],
  indexRows: readonly PgIndexRow[],
  foreignKeyRows: readonly PgForeignKey[],
  crossingForeignKeyRows: readonly PgCrossSchemaForeignKey[],
  uniqueConstraintRows: readonly PgUniqueConstraint[],
  enumRows: readonly PgEnum[],
  viewRows: readonly PgView[],
  autoKeeperRows: readonly {
    function_name: string;
    source: string | null;
    trigger_name: string | null;
    table_name: string | null;
    trigger_enabled: string | null;
  }[]
): SchemaSnapshot {
  const autoTables = new Map<string, string>();
  for (const row of viewRows) {
    const hash = row.stored ? readViewComment(row.definition) : undefined;
    if (hash !== undefined) autoTables.set(row.view_name, hash);
  }

  assertNoCrossSchemaForeignKeys(crossingForeignKeyRows, scope);

  // Group results using helper functions
  const columnsByTable = groupBy(columnRows, (col) => col.table_name);
  const pkByTable = groupBy(primaryKeyRows, (pk) => pk.table_name);
  const indexesByTable = groupByNested(
    indexRows,
    (idx) => idx.table_name,
    (idx) => idx.index_name
  );
  const fkByTable = groupByNested(
    foreignKeyRows,
    (fk) => fk.table_name,
    (fk) => fk.constraint_name
  );
  const uniqueByTable = groupByNested(
    uniqueConstraintRows,
    (uq) => uq.table_name,
    (uq) => uq.constraint_name
  );
  const enumsByName = groupBy(enumRows, (e) => e.enum_name);
  const managedEnums = new Set(enumsByName.keys());

  // Build tables
  const tables: TableDef[] = [];

  for (const table of tableRows) {
    const tableName = table.table_name;
    if (autoTables.has(tableName)) continue;

    const selected =
      scope.tables === undefined || scope.tables.includes(tableName);
    if (
      selected &&
      (table.relation_kind === "p" || table.is_partition === true)
    )
      throw new MigrationError(
        `Unsupported partitioned table "${tableName}".`,
        VibORMErrorCode.MIGRATION_INVALID_STATE,
        { meta: { table: tableName, feature: "partitioned table" } }
      );
    const unmanagedGenerated = (columnsByTable.get(tableName) ?? []).find(
      (column) => {
        if (column.generated_kind === undefined || column.generated_kind === "")
          return false;
        const marker = parseGeneratedColumnMarker(column.column_comment);
        if (!marker) return true;
        return (column.generated_kind === "s") !== marker.stored;
      }
    );
    if (selected && unmanagedGenerated)
      throw new MigrationError(
        `Unsupported generated column "${tableName}.${unmanagedGenerated.column_name}".`,
        VibORMErrorCode.MIGRATION_INVALID_STATE,
        {
          meta: {
            table: tableName,
            column: unmanagedGenerated.column_name,
            feature: "generated column",
          },
        }
      );

    // Build columns
    const columns = (columnsByTable.get(tableName) || []).map((col) => {
      const generatedMarker =
        col.generated_kind !== undefined && col.generated_kind !== ""
          ? parseGeneratedColumnMarker(col.column_comment)
          : undefined;
      return {
        name: col.column_name,
        type: selected
          ? formatColumnType(col, scope)
          : col.udt_name.startsWith("_")
            ? `${baseTypeName(col.udt_name)}[]`
            : col.udt_name,
        nullable: col.is_nullable === "YES",
        default:
          selected && !generatedMarker
            ? cleanDefault(col, scope, managedEnums)
            : undefined,
        autoIncrement: isAutoIncrement(col),
        decimal: selected ? readDecimalDomain(col) : undefined,
        ...(generatedMarker ? { generated: generatedMarker } : {}),
      };
    });

    // Build primary key
    let primaryKey: PrimaryKeyDef | undefined;
    const pkCols = pkByTable.get(tableName);
    if (pkCols && pkCols.length > 0) {
      pkCols.sort((a, b) => a.ordinal_position - b.ordinal_position);
      const firstPk = pkCols[0];
      if (firstPk) {
        primaryKey = {
          columns: pkCols.map((pk) => pk.column_name),
          name: firstPk.constraint_name,
        };
      }
    }

    const indexes = readIndexes(
      tableName,
      indexesByTable.get(tableName),
      scope.tables === undefined || scope.tables.includes(tableName),
      false,
      scope.executionDriver
    );

    // Build foreign keys
    const foreignKeys: ForeignKeyDef[] = [];
    const tableFks = fkByTable.get(tableName);
    if (tableFks) {
      for (const [constraintName, fkCols] of tableFks) {
        fkCols.sort((a, b) => a.ordinal_position - b.ordinal_position);
        const firstFk = fkCols[0];
        if (firstFk) {
          foreignKeys.push({
            name: constraintName,
            columns: fkCols.map((fk) => fk.column_name),
            referencedTable: firstFk.foreign_table_name,
            referencedColumns: fkCols.map((fk) => fk.foreign_column_name),
            onDelete: mapReferentialAction(firstFk.delete_rule),
            onUpdate: mapReferentialAction(firstFk.update_rule),
          });
        }
      }
    }

    // Build unique constraints
    const uniqueConstraints: UniqueConstraintDef[] = [];
    const tableUniques = uniqueByTable.get(tableName);
    if (tableUniques) {
      for (const [constraintName, uqCols] of tableUniques) {
        uqCols.sort((a, b) => a.ordinal_position - b.ordinal_position);
        uniqueConstraints.push({
          name: constraintName,
          columns: uqCols.map((uq) => uq.column_name),
        });
      }
    }

    tables.push({
      name: tableName,
      columns,
      primaryKey,
      indexes,
      foreignKeys,
      uniqueConstraints,
    });
  }

  // Build enums
  const enums: EnumDef[] = [];
  for (const [enumName, enumVals] of enumsByName) {
    enumVals.sort((a, b) => a.sort_order - b.sort_order);
    enums.push({
      name: enumName,
      values: enumVals.map((e) => e.enum_value),
    });
  }

  // A view is VibORM's when its definition ends with the marker; any other
  // is not this schema's, and stays out of the snapshot. A materialized one
  // holds its indexes, read as a table's are.
  const views: ViewDef[] = [];
  for (const row of viewRows) {
    if (row.stored) continue;
    const hash = readViewMarker(row.definition);
    if (hash === undefined) continue;
    const reads: unknown = JSON.parse(row.depends_on);
    const indexes = row.materialized
      ? readIndexes(
          row.view_name,
          indexesByTable.get(row.view_name),
          scope.tables === undefined || scope.tables.includes(row.view_name),
          true
        )
      : [];
    views.push({
      name: row.view_name,
      hash,
      dependsOn: Array.isArray(reads)
        ? [...new Set(reads.filter(isString))].sort()
        : [],
      ...(row.materialized ? { materialized: true } : {}),
      ...(indexes.length > 0 ? { indexes } : {}),
    });
  }

  const keepers: LiveAutoKeeper[] = [];
  for (const row of autoKeeperRows) {
    const hash = readKeeperMarker(row.source);
    if (hash === undefined) continue;
    if (
      !keepers.some(
        ({ name, kind }) => kind === "function" && name === row.function_name
      )
    )
      keepers.push({ kind: "function", name: row.function_name, hash });
    if (row.trigger_name !== null && row.table_name !== null)
      keepers.push({
        kind: "trigger",
        name: row.trigger_name,
        table: row.table_name,
        hash,
        ...(row.trigger_enabled === "D" ? { disabled: true as const } : {}),
      });
  }
  views.push(
    ...readAutoViews(
      [...autoTables].map(([name, hash]) => ({
        name,
        hash,
        indexes: readIndexes(
          name,
          indexesByTable.get(name),
          scope.tables === undefined || scope.tables.includes(name)
        ),
      })),
      keepers,
      views
    )
  );
  views.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  return {
    tables,
    enums: enums.length > 0 ? enums : undefined,
    ...(views.length > 0 ? { views } : {}),
  };
}

/**
 * The indexes of one table or materialized view, from its catalog rows. In a
 * relation the scope `manages`, an index this declaration cannot represent is
 * refused, and an INVALID one too; elsewhere it is left out.
 */
const SUPPORTED_INDEX_METHODS = ["btree", "hash", "gin", "gist"] as const;

const VECTOR_OPCLASS_RE = /^(vector|halfvec)_(cosine|l2|ip)_ops$/;

function readPostgresVectorIndex(
  firstCol: PgIndexRow,
  indexName: string,
  indexCols: readonly PgIndexRow[]
): IndexDef | undefined {
  if (
    firstCol.unsupported_structure !== false ||
    firstCol.is_unique ||
    (firstCol.index_type !== "hnsw" && firstCol.index_type !== "ivfflat") ||
    indexCols.length !== 1 ||
    firstCol.column_name === null
  )
    return undefined;
  const opMatch = firstCol.opclass_name
    ? VECTOR_OPCLASS_RE.exec(firstCol.opclass_name)
    : null;
  if (!opMatch) return undefined;
  const storage = opMatch[1] === "halfvec" ? ("halfvec" as const) : undefined;
  const metric = opMatch[2] as "cosine" | "l2" | "ip";
  const method = firstCol.index_type;
  let m: number | undefined;
  let efConstruction: number | undefined;
  let lists: number | undefined;
  for (const entry of firstCol.index_options ?? []) {
    const eq = entry.indexOf("=");
    if (eq === -1) continue;
    const key = entry.slice(0, eq).trim().toLowerCase();
    const rawVal = entry.slice(eq + 1).trim();
    if (!DIGITS_ONLY.test(rawVal)) continue;
    const val = Number.parseInt(rawVal, 10);
    if (!Number.isSafeInteger(val) || val <= 0) continue;
    if (key === "m") m = val;
    else if (key === "ef_construction") efConstruction = val;
    else if (key === "lists") lists = val;
  }
  return {
    name: indexName,
    columns: [firstCol.column_name],
    unique: false,
    type: "vector",
    vector: {
      method,
      metric,
      ...(m !== undefined ? { m } : {}),
      ...(efConstruction !== undefined ? { efConstruction } : {}),
      ...(lists !== undefined ? { lists } : {}),
      ...(storage !== undefined ? { storage } : {}),
    },
    where: firstCol.filter_condition || undefined,
  };
}

function readPostgresFulltextIndex(
  firstCol: PgIndexRow,
  indexName: string,
  indexCols: readonly PgIndexRow[],
  executionDriver: AnyDriver | undefined
): IndexDef | undefined {
  if (firstCol.is_unique) return undefined;
  const adapterFt = executionDriver?.adapter.fulltext as
    | PostgresFulltextEngine
    | undefined;
  const ft = adapterFt?.migration ? adapterFt : tsvectorFulltext();
  const introspect = ft.migration.introspectIndex;
  if (!introspect) return undefined;
  const parsed = introspect({
    indexName,
    accessMethod: firstCol.index_type,
    columns: indexCols.flatMap((idx) =>
      idx.column_name === null ? [] : [idx.column_name]
    ),
    indexDef: firstCol.index_def,
    where: firstCol.filter_condition || undefined,
  });
  if (!parsed) return undefined;
  return {
    name: indexName,
    columns: parsed.columns,
    unique: false,
    type: "fulltext",
    ...(parsed.language !== undefined ? { language: parsed.language } : {}),
    where: firstCol.filter_condition || undefined,
  };
}

function readIndexes(
  relation: string,
  rows: Map<string, PgIndexRow[]> | undefined,
  managed: boolean,
  view = false,
  executionDriver?: AnyDriver
): IndexDef[] {
  const indexes: IndexDef[] = [];
  for (const [indexName, indexCols] of rows ?? []) {
    indexCols.sort((a, b) => a.ordinal_position - b.ordinal_position);
    const firstCol = indexCols[0];
    if (!firstCol) continue;
    const method = SUPPORTED_INDEX_METHODS.find(
      (candidate) => candidate === firstCol.index_type
    );
    if (managed && firstCol.is_valid === false) {
      throw new MigrationError(
        `PostgreSQL index "${relation}.${indexName}" is INVALID; resolve(), DROP INDEX CONCURRENTLY, or REINDEX.`,
        VibORMErrorCode.MIGRATION_INVALID_INDEX,
        { meta: { table: relation, indexName } }
      );
    }
    const raw = readPostgresRawIndex(firstCol.index_comment, indexName);
    if (raw) {
      indexes.push(raw);
      continue;
    }
    const vec = readPostgresVectorIndex(firstCol, indexName, indexCols);
    if (vec) {
      indexes.push(vec);
      continue;
    }
    const ft = readPostgresFulltextIndex(
      firstCol,
      indexName,
      indexCols,
      executionDriver
    );
    if (ft) {
      indexes.push(ft);
      continue;
    }
    if (managed && (firstCol.unsupported_structure !== false || !method)) {
      throw new MigrationError(
        `Unsupported PostgreSQL index "${relation}.${indexName}". ${view ? "Drop it." : "Use .rawIndex() or exclude table."}`,
        VibORMErrorCode.FEATURE_NOT_SUPPORTED,
        { meta: { table: relation, indexName } }
      );
    }
    if (!method) continue;
    if (indexCols.some((column) => column.column_name === null)) continue;
    indexes.push({
      name: indexName,
      columns: indexCols.flatMap((idx) =>
        idx.column_name === null ? [] : [idx.column_name]
      ),
      unique: firstCol.is_unique,
      type: method,
      where: firstCol.filter_condition || undefined,
    });
  }
  return indexes;
}

/** The raw index an index's comment marks, when VibORM wrote it for this index. */
function readPostgresRawIndex(
  comment: string | null,
  indexName: string
): IndexDef | undefined {
  return comment?.startsWith(RAW_INDEX_MARKER_PREFIX)
    ? readRawIndexMarker(
        comment.slice(RAW_INDEX_MARKER_PREFIX.length),
        indexName
      )
    : undefined;
}
