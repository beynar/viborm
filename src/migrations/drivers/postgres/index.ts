import { PostgresAdapter } from "@adapters/databases/postgres/postgres-adapter";
import { isGeneratorDefault } from "@schema/scalars/common";
import { nativeTypeFor } from "@schema/scalars/native-types";
import { idDomainOfState, idStorageOf } from "@schema/scalars/string/id-domain";
import type { IdDomain } from "@validation/primitives/id-codec";
import {
  arrayLiteralText,
  readArrayLiteralText,
} from "../../../adapters/databases/postgres/array-literal";
/**
 * PostgreSQL Migration Driver
 *
 * Implements the MigrationDriver interface for PostgreSQL databases.
 * Supports all DDL operations natively.
 */

import type { Scalar, ScalarState } from "@schema/scalars";
import { type Sql, sql } from "@sql";
import { encodePostgresTemporal } from "@validation/primitives/datetime-physical-codec";
import { hasIdPrefix } from "@validation/primitives/id-formats";
import type { AnyDriver } from "../../../drivers/driver";
import { MigrationError, VibORMErrorCode } from "../../../errors";
import { errorCause } from "../../../errors/diagnostic-safety";
import {
  autoViewBodyName,
  autoViewObjectName,
} from "../../../schema/view/auto-names";
import { renderQualifiedIdentifier } from "../../../sql/identifiers";
import { type LowLockContext, tableRewrites } from "../../compile";
import {
  decimalConversionConstraintName,
  decimalConversionRequired,
  postgresDecimalFitsCheck,
} from "../../decimal";
import { providerFacts } from "../../execute-dispatch";
import {
  isPostgresTextToUuid,
  postgresTextToUuidGuard,
} from "../../identifier-conversion";
import type { Sha256 } from "../../identity";
import { DEFAULT_MIGRATION_LIMITS } from "../../limits";
import {
  RAW_INDEX_MARKER_PREFIX,
  rawIndexMarker,
  refuseRawIndexStatement,
  renderRawIndex,
} from "../../raw-index";
import {
  type CatalogHazard,
  catalogCommitBoundaries,
  readExecutableStatements,
} from "../../statement-safety";
import type {
  AutoViewObject,
  AutoViewStorage,
  ColumnDef,
  DiffOperation,
  EnumDependentCheck,
  IndexDef,
  SchemaSnapshot,
  TableDef,
  ViewDef,
} from "../../types";
import { derivedMigrationName } from "../../utils";
import {
  autoViewObjects,
  type LiveRelation,
  refuseRelationCollision,
  viewMarker,
  viewRelationNames,
} from "../../view";
import type { BoundMigrationDriver } from "..";
import type {
  AddColumnOperation,
  AddForeignKeyOperation,
  AddPrimaryKeyOperation,
  AddUniqueConstraintOperation,
  AdoptionHazard,
  AlterColumnOperation,
  AlterEnumOperation,
  ControlTableNames,
  CreateEnumOperation,
  CreateIndexOperation,
  CreateTableOperation,
  DDLContext,
  DerivedRename,
  DropColumnOperation,
  DropEnumOperation,
  DropForeignKeyOperation,
  DropIndexOperation,
  DropPrimaryKeyOperation,
  DropTableOperation,
  DropUniqueConstraintOperation,
  RenameColumnOperation,
  RenameTableOperation,
  SqlViewWriter,
} from "../base";
import { SqlMigrationDriver } from "../sql";
import { getPostgresType, PG_TYPE_DEFAULTS } from "../type-mapping";

/** PostgreSQL key types with a B-tree opclass (so GROUP BY succeeds) but no hash opclass. */
const UNHASHABLE_PG_KEY =
  /^(?:bit(?:\s+varying)?|varbit|money|tsvector|tsquery)\b/i;

import type { MigrationCapabilities } from "../types";
import {
  type BatchExecutor,
  canonicalizeIndexPredicates,
} from "./canonicalize-index-predicate";
import {
  postgresCatalogDigest,
  postgresCatalogDigestQuery,
} from "./catalog-digest";
import {
  admittedExtensionTypes,
  introspectPostgresSchema,
  POSTGRES_MANAGED_TABLE_NAMES_QUERY,
} from "./introspect";

type RawExecutor = <T>(
  sql: string,
  params?: unknown[]
) => Promise<{ rows: T[] }>;

/**
 * One catalog existence proof for the estate's schema.
 *
 * Bound, never interpolated, and asking `pg_namespace` exactly one question:
 * does this schema exist. Privilege failures are deliberately NOT folded in —
 * a schema this role cannot use is a different fact with a different fix, and
 * it surfaces as the provider's own error from the statement that needed the
 * privilege.
 */
const VECTOR_TYPE_TOKEN = /^(vector|halfvec|sparsevec)(?:\(\d+\))?(?:\[\])?$/i;
const TEMPORAL_PRECISION_TOKEN = /\((\d+)\)/;
/** The planner's row estimate in a plan node's trailing `(cost=... rows=... width=...)` tuple. */
const PLAN_ROWS =
  /\(cost=\d+(?:\.\d+)?\.\.\d+(?:\.\d+)?\s+rows=(\d+)\s+width=\d+\)\s*$/;

/**
 * Reads the total row estimate from an `EXPLAIN SELECT 1 FROM ...` result.
 *
 * Standard PostgreSQL puts the root estimate on the first line (indent 0),
 * with child nodes indented beneath it. Sharded routers such as PlanetScale
 * Neki open with `Shard ...` header line(s) that carry no estimate, followed
 * by one top-level plan node per shard at the same indentation. Summing only
 * the shallowest lines that match `PLAN_ROWS` reads the exact root estimate on
 * standard PostgreSQL (without double-counting `Append`/`Gather` children) and
 * sums every shard's top-level estimate on sharded plans. A plan with no
 * `rows=` estimate anywhere returns `undefined` so the guard fails closed.
 */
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

const NAMESPACE_EXISTS_QUERY =
  "SELECT 1 AS present FROM pg_catalog.pg_namespace WHERE nspname = $1";

const POSTGIS_PREFLIGHT_QUERY = `WITH postgis AS (SELECT oid FROM pg_catalog.pg_extension WHERE extname = 'postgis'),required_objects(classid,objid) AS (VALUES ('pg_catalog.pg_type'::pg_catalog.regclass::pg_catalog.oid,pg_catalog.to_regtype('geometry')::pg_catalog.oid),('pg_catalog.pg_type'::pg_catalog.regclass::pg_catalog.oid,pg_catalog.to_regtype('geography')::pg_catalog.oid),('pg_catalog.pg_proc'::pg_catalog.regclass::pg_catalog.oid,pg_catalog.to_regprocedure('st_makepoint(double precision,double precision)')::pg_catalog.oid),('pg_catalog.pg_proc'::pg_catalog.regclass::pg_catalog.oid,pg_catalog.to_regprocedure('st_setsrid(geometry,integer)')::pg_catalog.oid),('pg_catalog.pg_proc'::pg_catalog.regclass::pg_catalog.oid,pg_catalog.to_regprocedure('st_x(geometry)')::pg_catalog.oid),('pg_catalog.pg_proc'::pg_catalog.regclass::pg_catalog.oid,pg_catalog.to_regprocedure('st_y(geometry)')::pg_catalog.oid),('pg_catalog.pg_proc'::pg_catalog.regclass::pg_catalog.oid,pg_catalog.to_regprocedure('st_geomfromgeojson(text)')::pg_catalog.oid),('pg_catalog.pg_proc'::pg_catalog.regclass::pg_catalog.oid,pg_catalog.to_regprocedure('st_intersects(geography,geography)')::pg_catalog.oid),('pg_catalog.pg_operator'::pg_catalog.regclass::pg_catalog.oid,pg_catalog.to_regoperator('&&(geography,geography)')::pg_catalog.oid)) SELECT (EXISTS (SELECT 1 FROM postgis) AND NOT EXISTS (SELECT 1 FROM required_objects required WHERE required.objid IS NULL OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend dependency CROSS JOIN postgis WHERE dependency.classid = required.classid AND dependency.objid = required.objid AND dependency.objsubid = 0 AND dependency.refclassid = 'pg_catalog.pg_extension'::pg_catalog.regclass AND dependency.refobjid = postgis.oid AND dependency.deptype = 'e'))) AS ready`;

/** The Neki fact a bound migration driver's lock protocol already read. */
const NEKI = new WeakMap<object, boolean>();

/**
 * Whether the server is PlanetScale's Neki (its `version()` names it): the
 * one read of that fact, asked once per command by the lock protocol
 * ({@link PostgresMigrationDriver.holdsSessionLock}), whose answer the
 * preflight of a program that would need a commit there reuses; a command
 * outside the lock protocol asks it there.
 */
async function serverIsNeki(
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

/**
 * The refusal of a program PlanetScale's Neki cannot run (V11021), before any
 * effect: one entry whose own statements need a commit between them
 * (`inside`), where no commit can be placed, or, for a command that runs its
 * program in one transaction, the first statement that needs one.
 */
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
  const physicalType = PG_TYPE_DEFAULTS.point.toLowerCase().replace(/\s+/g, "");
  return snapshot.tables.some((table) =>
    table.columns.some(
      (column) => column.type.toLowerCase().replace(/\s+/g, "") === physicalType
    )
  );
}

const QUOTED_LITERAL = /^'(.*)'$/s;

const storesEnum = (column: ColumnDef, enumName: string) =>
  column.type === enumName || column.type === `${enumName}[]`;

/** The labels a default of `enumName`, or of its array, spells. */
function enumDefaultLabels(
  column: ColumnDef,
  enumName: string
): readonly (string | null)[] {
  if (!storesEnum(column, enumName)) return [];
  const literal = column.default
    ?.match(QUOTED_LITERAL)?.[1]
    ?.replaceAll("''", "'");
  if (literal === undefined) return [];
  return column.type === enumName
    ? [literal]
    : (readArrayLiteralText(literal) ?? []);
}

const IDENTIFIER_PART = /[\w$]/;

/**
 * Whether SQL text may name `identifier`: bare in any case, or double-quoted.
 * Matches inside literals and comments count too; they only cost a type
 * recreation that was not needed.
 */
function mayName(sql: string, identifier: string): boolean {
  const text = sql.toLowerCase();
  const name = identifier.replaceAll('"', '""').toLowerCase();
  for (let at = text.indexOf(name); at >= 0; at = text.indexOf(name, at + 1))
    if (
      !(
        IDENTIFIER_PART.test(text[at - 1] ?? "") ||
        IDENTIFIER_PART.test(text[at + name.length] ?? "")
      )
    )
      return true;
  return false;
}

/**
 * Whether an operation after `ALTER TYPE … ADD VALUE` in the same transaction
 * may read an added label, which PostgreSQL refuses until commit (55P04): a
 * default naming one, a cast of stored data into the enum, or a partial-index
 * predicate naming the type or a column of it. No literal spelling is
 * trusted: `$$archived$$`, `E'archived'` and a function result compare the
 * same.
 */
function readsAddedValue(
  enumName: string,
  added: readonly string[],
  tables: readonly TableDef[],
  following: readonly DiffOperation[]
): boolean {
  const defaultNamesAdded = (column: ColumnDef) => {
    const labels = enumDefaultLabels(column, enumName);
    return added.some((value) => labels.includes(value));
  };
  // The type and every name the batch gives a column of it, on any table.
  const names = new Set([enumName]);
  const addEnumColumns = (columns: readonly ColumnDef[]) => {
    for (const column of columns)
      if (storesEnum(column, enumName)) names.add(column.name);
  };
  for (const table of tables) addEnumColumns(table.columns);
  const predicateNamesEnum = ({ where }: IndexDef) =>
    where !== undefined && [...names].some((name) => mayName(where, name));
  for (const operation of following) {
    switch (operation.type) {
      case "createTable":
        addEnumColumns(operation.table.columns);
        if (
          operation.table.columns.some(defaultNamesAdded) ||
          operation.table.indexes.some(predicateNamesEnum)
        )
          return true;
        break;
      case "addColumn":
        if (defaultNamesAdded(operation.column)) return true;
        addEnumColumns([operation.column]);
        break;
      // A column already of the enum is known; one cast into it may hold a label.
      case "alterColumn":
        if (
          defaultNamesAdded(operation.to) ||
          (storesEnum(operation.to, enumName) &&
            !storesEnum(operation.from, enumName))
        )
          return true;
        break;
      case "renameColumn":
        if (names.has(operation.from)) names.add(operation.to);
        break;
      case "createIndex":
        if (predicateNamesEnum(operation.index)) return true;
        break;
      // A view's body may compare a column of the type with an added label.
      case "createView":
        if ([...names].some((name) => mayName(operation.view.sql ?? "", name)))
          return true;
        break;
      default:
        break;
    }
  }
  return false;
}

const ADOPTION_HAZARDS_QUERY = `SELECT c.relname AS "table",c.relpersistence = 'u' AS unlogged,c.relrowsecurity OR c.relforcerowsecurity AS "rowSecurity",EXISTS (SELECT 1 FROM pg_catalog.pg_trigger g WHERE g.tgrelid = c.oid AND NOT g.tgisinternal) AS triggers,EXISTS (SELECT 1 FROM pg_catalog.pg_rewrite w WHERE w.ev_class = c.oid AND w.rulename <> '_RETURN') AS rules,EXISTS (SELECT 1 FROM pg_catalog.pg_constraint k WHERE k.conrelid = c.oid AND k.contype = 'c') AS checks,EXISTS (SELECT 1 FROM pg_catalog.pg_constraint k WHERE k.conrelid = c.oid AND k.condeferrable) AS deferrable,(SELECT string_agg('column "' || a.attname || '"',', ' ORDER BY a.attnum) FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_type t ON t.oid = a.atttypid WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped AND a.attcollation <> 0 AND a.attcollation <> t.typcollation) AS collated FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relname = ANY($2::text[]) AND c.relkind IN ('r','p') ORDER BY c.relname`;

const ENUM_DEPENDENT_CHECKS_QUERY = `SELECT t.typname AS "enumName",c.relname AS "tableName",con.conname AS name,pg_catalog.pg_get_constraintdef(con.oid) AS definition,pg_catalog.format_type(t.oid,NULL) AS type FROM pg_catalog.pg_type t JOIN pg_catalog.pg_namespace n ON n.oid = t.typnamespace JOIN pg_catalog.pg_class c ON c.relnamespace = n.oid JOIN pg_catalog.pg_constraint con ON con.conrelid = c.oid AND con.contype = 'c' WHERE n.nspname = $1 AND t.typtype = 'e' AND t.typname = ANY($2::text[]) AND EXISTS (SELECT 1 FROM pg_catalog.pg_attribute a WHERE a.attrelid = con.conrelid AND a.attnum = ANY(con.conkey) AND a.atttypid IN (t.oid,t.typarray)) ORDER BY t.typname,c.relname,con.conname`;

/**
 * The values of an enum a deparsed definition names as constants: PostgreSQL
 * writes each as `'label'::type`, or `'{…}'::type[]` for an array, with `'`
 * doubled and `type` spelled as `format_type` does in the same session. A
 * double-quoted identifier is skipped whole, so a quote inside one starts no
 * literal. An array literal this reader cannot read names nothing here; its
 * re-addition then fails inside the recreation's transaction.
 */
function enumValuesNamed(definition: string, type: string): string[] {
  const cast = `::${type}`;
  const values = new Set<string>();
  let cursor = 0;
  while (cursor < definition.length) {
    const quote = definition[cursor];
    if (quote !== "'" && quote !== '"') {
      cursor++;
      continue;
    }
    let body = "";
    for (cursor++; cursor < definition.length; cursor++) {
      if (definition[cursor] !== quote) body += definition[cursor];
      else if (definition[cursor + 1] === quote) body += definition[++cursor];
      else break;
    }
    cursor++;
    if (quote === '"' || !definition.startsWith(cast, cursor)) continue;
    const array = definition.startsWith("[]", cursor + cast.length);
    const end = cursor + cast.length + (array ? 2 : 0);
    if (IDENTIFIER_PART.test(definition[end] ?? "")) continue;
    for (const value of array ? (readArrayLiteralText(body) ?? []) : [body])
      if (value !== null) values.add(value);
    cursor = end;
  }
  return [...values];
}

const pgEstateNamespace = (
  driver: PostgresMigrationDriver
): string | undefined =>
  driver.target?.dialect === "postgresql" ? driver.target.namespace : undefined;

function pgRequireNamespace(driver: PostgresMigrationDriver): string {
  const namespace = pgEstateNamespace(driver);
  if (namespace !== undefined) return namespace;
  throw new MigrationError(
    "PostgreSQL migration driver not bound; use getMigrationDriver(driver).",
    VibORMErrorCode.MIGRATION_INVALID_STATE,
    { meta: { dialect: driver.dialect } }
  );
}

const pgQualify = (
  driver: PostgresMigrationDriver,
  objectName: string
): string =>
  renderQualifiedIdentifier(
    (name) => driver.escapeIdentifier(name),
    pgEstateNamespace(driver),
    objectName
  );

function pgManagedEnumNames(context: DDLContext): ReadonlySet<string> {
  const names = new Set<string>();
  for (const enumDef of context.currentSchema?.enums ?? []) {
    names.add(enumDef.name);
  }
  for (const operation of context.precedingOperations ?? []) {
    if (operation.type === "createEnum") names.add(operation.enumDef.name);
  }
  return names;
}

function pgRenderTypeToken(
  driver: PostgresMigrationDriver,
  type: string,
  context: DDLContext
): string {
  const isArray = type.endsWith("[]");
  const baseType = isArray ? type.slice(0, -2) : type;
  if (!pgManagedEnumNames(context).has(baseType)) return type;
  const qualified = pgQualify(driver, baseType);
  return isArray ? `${qualified}[]` : qualified;
}

const pgColList = (
  driver: PostgresMigrationDriver,
  columns: readonly string[]
): string => columns.map((c) => driver.escapeIdentifier(c)).join(", ");

const pgDropConstraint = (
  driver: PostgresMigrationDriver,
  tableName: string,
  constraintName: string
): string =>
  `ALTER TABLE ${pgQualify(driver, tableName)} DROP CONSTRAINT ${driver.escapeIdentifier(constraintName)}`;

const pgRawIndexComment = (
  driver: PostgresMigrationDriver,
  index: IndexDef
): string =>
  `COMMENT ON INDEX ${pgQualify(driver, index.name)} IS ${driver.escapeValue(RAW_INDEX_MARKER_PREFIX + rawIndexMarker(index))}`;

function pgRawIndexStatements(
  driver: PostgresMigrationDriver,
  tableName: string,
  index: IndexDef
): string[] {
  const rendered = renderRawIndex(index, {
    name: driver.escapeIdentifier(index.name),
    table: pgQualify(driver, tableName),
    column: (column) => driver.escapeIdentifier(column),
  });
  refuseRawIndexStatement(
    index,
    rendered,
    (text) => readExecutableStatements(text, "postgresql"),
    ["CONCURRENTLY"]
  );
  return [rendered, pgRawIndexComment(driver, index)];
}

function pgProvesLockFlag(rows: readonly unknown[], key: string): boolean {
  const row = rows[0];
  return (
    rows.length === 1 &&
    typeof row === "object" &&
    row !== null &&
    Reflect.get(row, key) === true
  );
}

function pgRecreatedEnumChecks(
  op: AlterEnumOperation,
  context: DDLContext
): readonly EnumDependentCheck[] {
  const checks = op.dependentChecks ?? [];
  for (const check of checks) {
    const removed = check.values.find((value) =>
      op.removeValues?.includes(value)
    );
    if (removed !== undefined)
      throw new MigrationError(
        `CHECK "${check.name}" on "${check.tableName}" references removed enum "${op.enumName}" value '${removed}'; update it first.`,
        VibORMErrorCode.MIGRATION_INVALID_STATE,
        {
          meta: {
            table: check.tableName,
            constraint: check.name,
            enum: op.enumName,
            value: removed,
          },
        }
      );
    const renamed = context.precedingOperations?.some(
      (preceding) =>
        (preceding.type === "renameTable" &&
          preceding.from === check.tableName) ||
        (preceding.type === "renameColumn" &&
          preceding.tableName === check.tableName)
    );
    if (renamed)
      throw new MigrationError(
        `CHECK "${check.name}" on "${check.tableName}" conflicts with enum "${op.enumName}" recreation after rename; push rename first.`,
        VibORMErrorCode.MIGRATION_INVALID_STATE,
        {
          meta: {
            table: check.tableName,
            constraint: check.name,
            enum: op.enumName,
          },
        }
      );
  }
  return checks;
}

export class PostgresMigrationDriver extends SqlMigrationDriver {
  readonly dialect = "postgresql" as const;

  /** In the estate's schema (a migration sets no search path), PostGIS and pgvector on. */
  override viewWriter(): SqlViewWriter {
    const adapter = new PostgresAdapter(this.namespace, true);
    adapter.capabilities.supportsVector = true;
    return { dialect: this.dialect, adapter, columns: this };
  }

  /**
   * A period as `groupBy` publishes it, `YYYY-MM-DD`: `to_char` for a day
   * of our era, and for one before it (a week of the year 0) the ISO year,
   * 0 for 1 BC and -1 for 2 BC, as the read's decoder writes it. Two periods
   * are never one text, so the text is a key.
   */
  viewDay(period: Sql): Sql {
    const day = sql`CAST(${period} AS TIMESTAMP)`;
    return sql`CASE WHEN ${period} < DATE '0001-01-01' THEN (CASE WHEN EXTRACT(YEAR FROM ${period}) = -1 THEN '0000' ELSE '-' || lpad(CAST(-1 - EXTRACT(YEAR FROM ${period}) AS TEXT), 4, '0') END) || to_char(${day}, '-MM-DD') ELSE to_char(${day}, 'YYYY-MM-DD') END`;
  }

  /** `CREATE MATERIALIZED VIEW`, on PostgreSQL and every server of its dialect. */
  override materializesViews(): boolean {
    return true;
  }

  /**
   * Its triggers call one function, which carries the marker, and that one
   * calls the function that computes a row or a group again (`_k`).
   */
  override autoViewObjects(
    view: string,
    storage: AutoViewStorage
  ): AutoViewObject[] {
    return autoViewObjects(view, storage, [
      { kind: "function", name: autoViewObjectName(view, "") },
      { kind: "function", name: autoViewObjectName(view, "_k") },
    ]);
  }

  /**
   * The marker is the table's comment (`COMMENT ON TABLE`), which a dump and
   * a restore keep with it.
   */
  protected override autoViewTable(
    table: TableDef,
    marker: string,
    context: DDLContext
  ): string[] {
    return [
      ...this.generateCreateTable({ type: "createTable", table }, context),
      `COMMENT ON TABLE ${pgQualify(this, table.name)} IS ${this.escapeValue(marker)}`,
    ];
  }

  /**
   * Two functions and three row triggers on the source.
   *
   * `<view>_viborm_k(old key…, new key…, has old, has new)`, a SQL function
   * parsed when it is created (`BEGIN ATOMIC`, PostgreSQL 14), computes again
   * the row or the group of the old key, then of the new one where there is
   * one and it moved: it deletes the view's row of that key and inserts its
   * body's. Its comparisons are resolved then, on the migration's search
   * path, so a key of an extension's type compares as the view's body groups
   * it (`citext`), and no caller's search path stands in for them. Its
   * arguments are positional (`$1`), which no column of the view shadows.
   * Only its owner may call it (`REVOKE … FROM PUBLIC`).
   *
   * `<view>_viborm()`, the plpgsql function the triggers call after each
   * insert, update and delete, carries the marker. It runs as its owner, the
   * migration's role (`SECURITY DEFINER`), as a MySQL trigger runs as its
   * definer: a role that writes the source needs no right on the view's
   * table nor on `_k`. Everything it names at run time is `pg_catalog`'s or
   * qualified, which no schema a caller puts first can shadow. A group is
   * computed under a lock of its key for the transaction
   * (`pg_advisory_xact_lock` of the view and the key's hash), the two of an
   * update taken in the order of their hashes: without it, two writes to one
   * group cross, the second inserting the row the first already inserted,
   * which refuses the user's write (measured on PostgreSQL 18). A row of a
   * view of rows is held by the source row's own lock.
   *
   * An update fires it where the row's final image of the columns the view
   * reads changed (`*=`, the record image comparison, operator bound when the
   * trigger is created): a `BEFORE UPDATE` trigger of the source may change
   * one the statement did not set, which `UPDATE OF` would miss; a value
   * comparison would need an equality `json` lacks, and a text rounds a
   * double. An update that changes none takes no lock, which two writers of
   * columns the view does not read would otherwise deadlock on.
   */
  protected override autoViewKeepers(
    view: ViewDef,
    storage: AutoViewStorage,
    context: DDLContext
  ): string[] {
    const quote = (name: string) => this.escapeIdentifier(name);
    const fn = pgQualify(this, autoViewObjectName(view.name, ""));
    const recompute = pgQualify(this, autoViewObjectName(view.name, "_k"));
    const source = pgQualify(this, storage.source);
    const table = pgQualify(this, view.name);
    const body = pgQualify(this, autoViewBodyName(view.name));
    const columns = this.autoViewColumns(storage);
    const width = storage.key.length;
    const types = storage.key.map((column) =>
      this.formatColumnType(
        storage.columns.find(({ name }) => name === column)!,
        context
      )
    );
    const signature = [...types, ...types, "boolean", "boolean"].join(", ");
    // `$1…` the old key, `$<width + 1>…` the new one, then whether each is:
    // positional, so no column of the view shadows them.
    const at = (offset: number) =>
      storage.key
        .map((column, index) => `${quote(column)} = $${offset + index + 1}`)
        .join(" AND ");
    const positions = (offset: number) =>
      storage.key.map((_, index) => `$${offset + index + 1}`).join(", ");
    const hasOld = `$${2 * width + 1}`;
    const hasNew = `$${2 * width + 2}`;
    const moved = `(NOT ${hasOld} OR ROW(${positions(width)}) IS DISTINCT FROM ROW(${positions(0)}))`;
    const key = (ref: string) =>
      storage.sourceKey.map((column) => `${ref}.${quote(column)}`).join(", ");
    const hash = (ref: string) => `pg_catalog.hash_record(ROW(${key(ref)}))`;
    // PostgreSQL types that have a B-tree opclass (so GROUP BY succeeds) but
    // no hash opclass (`pg_catalog.hash_record` fails at write time): serialize
    // writes on a view-wide lock instead of a per-group hash lock.
    const unhashable = types.some((type) =>
      UNHASHABLE_PG_KEY.test(type.trim())
    );
    const isNot = (op: string) => `TG_OP OPERATOR(pg_catalog.<>) '${op}'`;
    // The view's own lock space: two int4 keys, apart from the one bigint
    // key a migration command locks by.
    const space = Number.parseInt(view.hash.slice(0, 7), 16);
    const marker = viewMarker(view.hash);
    // A record, not a row constructor: two constructors compare field by
    // field, with each field's own operator.
    const image = (ref: string) =>
      `CAST(ROW(${storage.reads.map((column) => `${ref}.${quote(column)}`).join(", ")}) AS record)`;
    const trigger = (suffix: string, event: string, when = "") =>
      `CREATE TRIGGER ${quote(autoViewObjectName(view.name, suffix))} AFTER ${event} ON ${source} FOR EACH ROW${when} EXECUTE FUNCTION ${fn}()`;
    return [
      [
        `CREATE FUNCTION ${recompute}(${signature}) RETURNS void LANGUAGE sql`,
        "BEGIN ATOMIC",
        `  DELETE FROM ${table} WHERE ${hasOld} AND ${at(0)};`,
        `  INSERT INTO ${table} (${columns}) SELECT ${columns} FROM ${body} WHERE ${hasOld} AND ${at(0)};`,
        `  DELETE FROM ${table} WHERE ${hasNew} AND ${moved} AND ${at(width)};`,
        `  INSERT INTO ${table} (${columns}) SELECT ${columns} FROM ${body} WHERE ${hasNew} AND ${moved} AND ${at(width)};`,
        "END",
      ].join("\n"),
      `REVOKE ALL ON FUNCTION ${recompute}(${signature}) FROM PUBLIC`,
      `COMMENT ON FUNCTION ${recompute}(${signature}) IS ${this.escapeValue(marker)}`,
      [
        `CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $viborm$`,
        "DECLARE",
        "  o integer;",
        "  n integer;",
        `BEGIN -- ${marker}`,
        ...(storage.grouped
          ? unhashable
            ? [`  PERFORM pg_catalog.pg_advisory_xact_lock(${space}, 0);`]
            : [
                `  IF ${isNot("INSERT")} THEN o := ${hash("OLD")}; END IF;`,
                `  IF ${isNot("DELETE")} THEN n := ${hash("NEW")}; END IF;`,
                `  PERFORM pg_catalog.pg_advisory_xact_lock(${space}, LEAST(o, n));`,
                `  IF GREATEST(o, n) OPERATOR(pg_catalog.<>) LEAST(o, n) THEN PERFORM pg_catalog.pg_advisory_xact_lock(${space}, GREATEST(o, n)); END IF;`,
              ]
          : []),
        `  PERFORM ${recompute}(${key("OLD")}, ${key("NEW")}, ${isNot("INSERT")}, ${isNot("DELETE")});`,
        "  RETURN NULL;",
        "END $viborm$",
      ].join("\n"),
      `REVOKE ALL ON FUNCTION ${fn}() FROM PUBLIC`,
      trigger("_i", "INSERT"),
      trigger(
        "_u",
        "UPDATE",
        ` WHEN (NOT (${image("OLD")} *= ${image("NEW")}))`
      ),
      trigger("_d", "DELETE"),
    ];
  }

  protected override dropAutoViewObject(
    object: AutoViewObject,
    context: DDLContext
  ): string {
    if (object.kind === "trigger")
      return `DROP TRIGGER IF EXISTS ${this.escapeIdentifier(object.name)} ON ${pgQualify(this, object.table!)}`;
    if (object.kind === "function")
      return `DROP FUNCTION IF EXISTS ${pgQualify(this, object.name)}`;
    return super.dropAutoViewObject(object, context);
  }
  readonly driverName = "postgresql";

  readonly capabilities: MigrationCapabilities = {
    supportsNativeEnums: true,
    supportsAddEnumValueInTransaction: true,
    supportsIndexTypes: ["btree", "hash", "gin", "gist"],
    supportsNativeArrays: true,
    supportsAddForeignKeyViaAlter: true,
    // `pg_constraint.conname` is the name the DDL gave the constraint.
    introspectionReadsConstraintNames: true,
  };

  /** A table position is qualified like any object, whatever the destination. */
  protected override tableRef(tableName: string): string {
    return pgQualify(this, tableName);
  }

  async introspect(executeRaw: RawExecutor): Promise<SchemaSnapshot> {
    await this.proveNamespaceExists(executeRaw);
    return await introspectPostgresSchema(executeRaw, {
      namespace: pgRequireNamespace(this),
      tables: this.target?.tables,
      admittedExtensionTypes: admittedExtensionTypes(this.executionDriver),
    });
  }

  override catalogDigestQuery(
    this: BoundMigrationDriver,
    control: ControlTableNames,
    deparsedPredicates = false
  ) {
    return postgresCatalogDigestQuery(this, control, deparsedPredicates);
  }

  override catalogDigest(
    this: BoundMigrationDriver,
    producer: AnyDriver,
    control: ControlTableNames
  ): Promise<Sha256 | undefined> {
    return postgresCatalogDigest(producer, this, control);
  }

  /**
   * A trigger, a rule, row security, `UNLOGGED`, a CHECK, a DEFERRABLE key,
   * and a column collation other than its type's default — the declaration
   * writes no COLLATE, so the database default is what it states.
   */
  override async adoptionHazards(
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
      deferrable: boolean;
      collated: string | null;
    }>(ADOPTION_HAZARDS_QUERY, [
      pgRequireNamespace(this),
      arrayLiteralText(tables),
    ]);
    return rows.flatMap((row) =>
      [
        row.triggers && "triggers",
        row.rules && "rules",
        row.rowSecurity && "row-level security",
        row.unlogged && "UNLOGGED storage",
        row.checks && "CHECK constraints",
        row.deferrable && "DEFERRABLE keys",
        row.collated && `a collation on ${row.collated}`,
      ]
        .filter((feature): feature is string => typeof feature === "string")
        .map((feature) => ({ table: row.table, feature }))
    );
  }

  override async preflightSchemaRequirements(
    snapshots: readonly SchemaSnapshot[],
    executeRaw: RawExecutor,
    program: readonly string[],
    splits = false
  ): Promise<boolean> {
    try {
      // PlanetScale's Neki plans a statement against the schema committed
      // before its transaction (`catalogCommitBoundaries`). Asked of the
      // server only for a program that would need a commit there.
      const { boundaries, first, inside } = catalogCommitBoundaries(program);
      const neki =
        boundaries.length > 0 && (await serverIsNeki(this, executeRaw));
      const refused = neki
        ? (inside ?? (splits ? undefined : first))
        : undefined;
      if (refused) throw nekiRefusal(this.dialect, refused, refused === inside);
      // T5a: a statement that rewrites or scans a table holds a lock that
      // blocks it for as long as that takes, so above `largeTableRows` (the
      // planner's estimate, as EXPLAIN reports it) it is refused here, before
      // any effect. A table the program creates is not there yet: it is empty.
      const { largeTableRows } = this.limits ?? DEFAULT_MIGRATION_LIMITS;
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
        // A plan without an estimate is not admitted: it was not measured.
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
        // T5b: a validation alone has a step form that blocks no write.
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
        !this.executionDriver?.adapter.capabilities.supportsVector
      )
        throw new MigrationError(
          "pgvector required: enable pgvector: true.",
          VibORMErrorCode.DRIVER_NOT_SUPPORTED,
          { meta: { dialect: this.dialect, feature: "vector" } }
        );
      if (
        snapshots.some(snapshotUsesGeoPoint) &&
        !this.executionDriver?.adapter.geoPoint
      )
        throw new MigrationError(
          "PostGIS required: enable postgis: true.",
          VibORMErrorCode.DRIVER_NOT_SUPPORTED,
          { meta: { dialect: this.dialect, feature: "GeoPoint" } }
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
        const relations = await executeRaw<{
          name: string;
          kind: string;
          definition: string | null;
          comment: string | null;
        }>(
          `SELECT relation.relname AS name, relation.relkind AS kind, CASE WHEN relation.relkind IN ('v','m') THEN pg_catalog.pg_get_viewdef(relation.oid) END AS definition, pg_catalog.obj_description(relation.oid, 'pg_class') AS comment FROM pg_catalog.pg_class relation JOIN pg_catalog.pg_namespace namespace ON namespace.oid=relation.relnamespace WHERE namespace.nspname=$1 AND relation.relkind IN ('r','p','f','v','m') AND relation.relname=ANY($2::text[])`,
          [pgRequireNamespace(this), arrayLiteralText(declaredNames)]
        );
        refuseRelationCollision(
          "PostgreSQL",
          snapshots,
          relations.rows.map(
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
            { meta: { dialect: this.dialect, feature: "vector" } }
          );
      }
      const needsAuto = snapshots.some((snapshot) =>
        (snapshot.views ?? []).some((view) => view.auto !== undefined)
      );
      const needsEnum = snapshots.some(
        (snapshot) => (snapshot.enums?.length ?? 0) > 0
      );
      if (needsAuto || needsEnum) {
        const version = await executeRaw<{ version: string }>(
          "SELECT current_setting('server_version_num') AS version"
        );
        const number = Number(version.rows[0]?.version);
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
              dialect: this.dialect,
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
          { meta: { dialect: this.dialect, feature: "GeoPoint" } }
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
            dialect: this.dialect,
            feature: "schema catalog",
            ...providerFacts(failure),
          },
        }
      );
    }
  }

  /**
   * PostgreSQL reports a missing schema as SQLSTATE `3F000` only where the
   * statement names one; a catalog read filtered on a schema name that does not
   * exist just returns nothing. This proof is what makes that silence
   * impossible, and it runs before any missing-tracking-table translation can
   * be consulted, because PostgreSQL reports a missing schema and a missing
   * relation alike as `42P01`.
   */
  override async proveNamespaceExists(executeRaw: RawExecutor): Promise<void> {
    const namespace = pgRequireNamespace(this);
    const { rows } = await executeRaw<{ present: number }>(
      NAMESPACE_EXISTS_QUERY,
      [namespace]
    );
    if (rows.length === 0) {
      throw new MigrationError(
        `PostgreSQL schema "${namespace}" does not exist; create it or fix namespace.`,
        VibORMErrorCode.MIGRATION_INVALID_STATE,
        { meta: { dialect: this.dialect, driver: this.driverName, namespace } }
      );
    }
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

  // ===========================================================================
  // TYPE MAPPING
  // ===========================================================================

  mapScalarType(
    scalar: Scalar,
    scalarState: ScalarState,
    idDomain?: IdDomain
  ): string {
    const declaration = scalar["~"].nativeType;

    // An identifier column's type is the ONE storage owner's answer, override
    // included — which is also why the override is not read separately here: a
    // spelling this domain cannot live in was refused at the schema boundary,
    // and a text-family one keeps text storage with the domain still admitted.
    const idStorage =
      idDomain === undefined
        ? undefined
        : idStorageOf(idDomain, declaration, "pg");
    if (idStorage) return idStorage.columnType;

    // The declaration's PostgreSQL choice, if it makes one
    const nativeType = nativeTypeFor(declaration, "pg");
    if (nativeType) {
      return scalarState.array ? `${nativeType.type}[]` : nativeType.type;
    }

    // Use centralized type mapping
    return getPostgresType({
      type: scalarState.type,
      array: scalarState.array,
      withTimezone: scalarState.withTimezone,
      dimension: scalarState.dimension,
      decimal: scalarState.decimal,
    });
  }

  override finalizeTable(table: TableDef): TableDef {
    return {
      ...table,
      ...(table.primaryKey?.name
        ? {
            primaryKey: {
              ...table.primaryKey,
              name: derivedMigrationName(table.primaryKey.name),
            },
          }
        : {}),
      uniqueConstraints: table.uniqueConstraints.map((item) => ({
        ...item,
        name: derivedMigrationName(item.name),
      })),
      foreignKeys: table.foreignKeys.map((item) => ({
        ...item,
        name: derivedMigrationName(item.name),
      })),
      indexes: table.indexes.map((index) => ({
        ...index,
        name: derivedMigrationName(index.name),
        ...(index.type === "spatial" ? { type: "gist" as const } : {}),
      })),
    };
  }

  /**
   * The only generator PostgreSQL can run itself.
   *
   * `gen_random_uuid()` (PostgreSQL 13+) produces exactly what `.uuid()`
   * produces — but ONLY when no prefix is declared: a prefixed field's public
   * value is `prefix-payload`, and a column default that wrote the bare payload
   * would disagree with every row the application inserts. No other format has
   * a server-side equivalent: `uuidv7()` arrives in PostgreSQL 18, and ULID,
   * KSUID, NanoID and CUID2 have none at all, so those fields carry no DDL
   * default and the application's own generator remains their single owner.
   */
  override getDefaultExpression(
    scalar: Scalar,
    scalarState: ScalarState
  ): string | undefined {
    const literal =
      scalarState.hasDefault &&
      !scalarState.autoGenerate &&
      !scalarState.decimal &&
      (scalarState.array ||
        scalarState.type === "datetime" ||
        scalarState.type === "date")
        ? this.literalDefaultValue(scalarState)
        : undefined;
    if (
      scalarState.hasDefault &&
      !scalarState.autoGenerate &&
      scalarState.array &&
      Array.isArray(literal)
    ) {
      if (scalarState.decimal)
        return super.getDefaultExpression(scalar, scalarState);
      // A JSON field has no list form: members are scalars or temporals.
      const members = literal.map((value) =>
        (scalarState.type === "datetime" || scalarState.type === "date") &&
        typeof value === "string"
          ? encodePostgresTemporal(value)
          : value
      );
      return this.escapeValue(arrayLiteralText(members));
    }
    // `gen_random_uuid()` produces a `uuid`, so a column that does not hold one
    // cannot take it as a default. A `.uuid()` field whose native type override
    // makes it `bytea` is exactly that column: the value would be a type error
    // at DDL time, and the application generator is already its single owner.
    if (scalarState.hasDefault && scalarState.default === null)
      return undefined;
    if (
      scalarState.type === "datetime" &&
      scalarState.autoGenerate?.kind === "now"
    ) {
      const physical = this.mapScalarType(scalar, scalarState).toLowerCase();
      const clock =
        physical.includes("timestamptz") || physical.includes("with time zone")
          ? "CURRENT_TIMESTAMP"
          : "(CURRENT_TIMESTAMP AT TIME ZONE 'UTC')";
      // PostgreSQL's omitted precision is six. Our generated logical DateTime
      // must remain a millisecond value even when native storage is wider.
      const precision = Number(
        TEMPORAL_PRECISION_TOKEN.exec(physical)?.[1] ?? 6
      );
      return precision > 3 ? `date_trunc('milliseconds', ${clock})` : clock;
    }
    if (
      (scalarState.type === "datetime" || scalarState.type === "date") &&
      scalarState.autoGenerate === undefined &&
      scalarState.hasDefault &&
      typeof literal === "string"
    )
      return this.escapeValue(encodePostgresTemporal(literal));
    if (scalarState.autoGenerate?.kind === "now") {
      if (scalarState.type === "date")
        return "(CURRENT_TIMESTAMP AT TIME ZONE 'UTC')";
      if (scalarState.type === "time") {
        const physical = this.mapScalarType(scalar, scalarState).toLowerCase();
        if (Number(TEMPORAL_PRECISION_TOKEN.exec(physical)?.[1] ?? 6) > 3)
          return "timezone('UTC', CURRENT_TIME(3))";
        return physical.includes("timetz") ||
          physical.includes("with time zone")
          ? "timezone('UTC', CURRENT_TIME)"
          : "(CURRENT_TIMESTAMP AT TIME ZONE 'UTC')";
      }
    }
    const idDomain = idDomainOfState(scalarState);
    if (
      idDomain !== undefined &&
      idStorageOf(idDomain, scalar["~"].nativeType, "pg")?.representation ===
        "bytes"
    ) {
      return undefined;
    }
    // DDL follows the scalar's own generator rule (string/scalar.ts
    // `withIdentifier`): only a uuid generator the scalar INSTALLED becomes
    // `gen_random_uuid()`. A non-key `.uuid()` and a `generate: false` key are
    // caller-supplied, and a later `.default(...)` replaces the generator.
    if (
      scalarState.autoGenerate?.kind === "uuid" &&
      !isGeneratorDefault(scalarState.default)
    )
      return undefined;
    return super.getDefaultExpression(scalar, scalarState);
  }

  protected override getAutoGenerateExpression(
    autoGenerate: import("@schema/scalars").ScalarState["autoGenerate"]
  ): string | undefined {
    switch (autoGenerate?.kind) {
      case "uuid":
        // `.id()`'s implicit ULID never reaches here (its kind is `ulid`), and
        // a NAMED `.uuid()` gets the database default only unprefixed.
        return hasIdPrefix(autoGenerate.prefix)
          ? undefined
          : "gen_random_uuid()";
      case "now":
        // Use database-level NOW() for consistent timestamps
        return "NOW()";
      default:
        return undefined;
    }
  }

  getEnumColumnType(
    tableName: string,
    columnName: string,
    _values: string[]
  ): string {
    return derivedMigrationName(`${tableName}_${columnName}_enum`);
  }

  // ===========================================================================
  // OVERRIDES: Column Definition Helpers
  // ===========================================================================

  /**
   * PostgreSQL integer types that support SERIAL auto-increment.
   */
  private static readonly SERIAL_TYPE_MAP: Record<string, string> = {
    integer: "SERIAL",
    int4: "SERIAL",
    int: "SERIAL",
    bigint: "BIGSERIAL",
    int8: "BIGSERIAL",
    smallint: "SMALLSERIAL",
    int2: "SMALLSERIAL",
  };

  /**
   * Formats the column type for PostgreSQL.
   * Handles SERIAL types for auto-increment and managed-enum qualification.
   */
  protected override formatColumnType(
    column: ColumnDef,
    context: DDLContext
  ): string {
    // Handle auto-increment with SERIAL types
    if (column.autoIncrement) {
      const normalizedType = column.type.toLowerCase();
      const serialType =
        PostgresMigrationDriver.SERIAL_TYPE_MAP[normalizedType];

      if (!serialType) {
        throw new MigrationError(
          `PostgreSQL SERIAL requires INTEGER/BIGINT/SMALLINT; column "${column.name}" has type "${column.type}".`,
          VibORMErrorCode.INVALID_INPUT,
          {
            meta: {
              column: column.name,
              type: column.type,
              autoIncrement: true,
            },
          }
        );
      }

      return serialType;
    }

    // A managed enum is a persistent object of this estate and is qualified
    // exactly like a table; its array form takes the same prefix. Everything
    // else — built-ins and the adapter-supported extension spellings — is a
    // provider object and passes through.
    return pgRenderTypeToken(this, column.type, context);
  }

  generateCreateTable(
    op: CreateTableOperation,
    context: DDLContext
  ): readonly string[] {
    const { table } = op;
    const columnDefs = table.columns.map((col) =>
      this.generateColumnDef(col, context)
    );

    if (table.primaryKey) {
      const pkName = `CONSTRAINT ${this.escapeIdentifier(this.generatedPrimaryKeyName(table.name, table.primaryKey.name))} `;
      columnDefs.push(
        `${pkName}PRIMARY KEY (${pgColList(this, table.primaryKey.columns)})`
      );
    }

    for (const uq of table.uniqueConstraints) {
      columnDefs.push(
        `CONSTRAINT ${this.escapeIdentifier(uq.name)} UNIQUE (${pgColList(this, uq.columns)})`
      );
    }

    const statements = [
      `CREATE TABLE ${pgQualify(this, table.name)} (\n  ${columnDefs.join(",\n  ")}\n)`,
    ];

    for (const idx of table.indexes) {
      const created = this.generateCreateIndex(
        { type: "createIndex", tableName: table.name, index: idx },
        context
      );
      if (typeof created === "string") statements.push(created);
      else statements.push(...created);
    }

    for (const fk of table.foreignKeys) {
      statements.push(
        this.generateAddForeignKey(
          { type: "addForeignKey", tableName: table.name, fk },
          context
        )
      );
    }

    return statements;
  }

  generateDropTable(op: DropTableOperation, _context: DDLContext): string {
    return `DROP TABLE ${pgQualify(this, op.tableName)}`;
  }

  generateRenameTable(op: RenameTableOperation, _context: DDLContext): string {
    return `ALTER TABLE ${pgQualify(this, op.from)} RENAME TO ${this.escapeIdentifier(op.to)}`;
  }

  protected override renameDerivedNames(
    owner: string,
    renames: ReadonlyMap<string, DerivedRename>
  ): string[] {
    return [...renames].map(([from, { kind, to }]) =>
      kind === "constraint"
        ? `ALTER TABLE ${pgQualify(this, owner)} RENAME CONSTRAINT ${this.escapeIdentifier(from)} TO ${this.escapeIdentifier(to)}`
        : `ALTER ${kind === "type" ? "TYPE" : "INDEX"} ${pgQualify(this, from)} RENAME TO ${this.escapeIdentifier(to)}`
    );
  }

  /** Generated keys have an explicit bounded name; catalog omissions stay unknown. */
  override generatedPrimaryKeyName(tableName: string, name?: string): string {
    return name || derivedMigrationName(`${tableName}_pkey`);
  }

  generateAddColumn(op: AddColumnOperation, context: DDLContext): string {
    const colDef = this.generateColumnDef(op.column, context);
    return `ALTER TABLE ${pgQualify(this, op.tableName)} ADD COLUMN ${colDef}`;
  }

  generateDropColumn(op: DropColumnOperation, _context: DDLContext): string {
    return `ALTER TABLE ${pgQualify(this, op.tableName)} DROP COLUMN ${this.escapeIdentifier(op.columnName)}`;
  }

  generateRenameColumn(
    op: RenameColumnOperation,
    context: DDLContext
  ): string[] {
    return [
      `ALTER TABLE ${pgQualify(this, op.tableName)} RENAME COLUMN ${this.escapeIdentifier(op.from)} TO ${this.escapeIdentifier(op.to)}`,
      ...this.rawIndexesRenamedBy(op, context).map((index) =>
        pgRawIndexComment(this, index)
      ),
    ];
  }

  generateAlterColumn(
    op: AlterColumnOperation,
    context: DDLContext
  ): readonly string[] {
    const { tableName, columnName, from, to } = op;
    const statements: string[] = [];
    const table = pgQualify(this, tableName);
    const col = this.escapeIdentifier(columnName);
    const alter = `ALTER TABLE ${table} ALTER COLUMN ${col}`;

    const conversion = decimalConversionRequired(from, to);
    let decimalConstraint: string | undefined;
    if (conversion && to.decimal) {
      const targetType = pgRenderTypeToken(this, to.type, context);
      decimalConstraint = this.escapeIdentifier(
        decimalConversionConstraintName(
          targetType.endsWith("[]") ? "list" : "scalar",
          to.decimal
        )
      );
      statements.push(
        `LOCK TABLE ${table} IN ACCESS EXCLUSIVE MODE`,
        `ALTER TABLE ${table} ADD CONSTRAINT ${decimalConstraint} CHECK (${postgresDecimalFitsCheck(col, targetType)})`
      );
    }

    if (from.type !== to.type) {
      if (from.default !== undefined) statements.push(`${alter} DROP DEFAULT`);
      const newType = pgRenderTypeToken(this, to.type, context);
      if (isPostgresTextToUuid(from.type, newType)) {
        statements.push(postgresTextToUuidGuard(table, col));
      }
      const fromBase = from.type.endsWith("[]")
        ? from.type.slice(0, -2)
        : from.type;
      const throughText = pgManagedEnumNames(context).has(fromBase)
        ? `::text${from.type.endsWith("[]") ? "[]" : ""}`
        : "";
      statements.push(
        `${alter} TYPE ${newType} USING ${col}${throughText}::${newType}`
      );
    }

    if (from.nullable !== to.nullable) {
      statements.push(`${alter} ${to.nullable ? "DROP" : "SET"} NOT NULL`);
    }

    if (
      from.default !== to.default ||
      (from.type !== to.type && from.default !== undefined)
    ) {
      statements.push(
        to.default === undefined
          ? `${alter} DROP DEFAULT`
          : `${alter} SET DEFAULT ${to.default}`
      );
    }

    if (decimalConstraint) {
      statements.push(
        `ALTER TABLE ${table} DROP CONSTRAINT ${decimalConstraint}`
      );
    }

    return statements;
  }

  generateCreateIndex(
    op: CreateIndexOperation,
    context: LowLockContext
  ): string | string[] {
    const { tableName, index } = op;
    if (index.raw) return pgRawIndexStatements(this, tableName, index);
    const physicalType = index.type === "spatial" ? "gist" : index.type;
    this.validateIndexType(physicalType, index.name);

    const unique = index.unique ? "UNIQUE " : "";
    const indexType = physicalType ? `USING ${physicalType} ` : "";
    const where = index.where ? ` WHERE ${index.where}` : "";
    const concurrently = context.lowLock === "add" ? " CONCURRENTLY" : "";
    return `CREATE ${unique}INDEX${concurrently} ${this.escapeIdentifier(index.name)} ON ${pgQualify(this, tableName)} ${indexType}(${pgColList(this, index.columns)})${where}`;
  }

  generateDropIndex(op: DropIndexOperation, _context: DDLContext): string {
    return `DROP INDEX ${pgQualify(this, op.indexName)}`;
  }

  generateAddForeignKey(
    op: AddForeignKeyOperation,
    context: LowLockContext
  ): string {
    const { tableName, fk } = op;
    if (context.lowLock === "validate") {
      return `ALTER TABLE ${pgQualify(this, tableName)} VALIDATE CONSTRAINT ${this.escapeIdentifier(fk.name)}`;
    }
    const onDelete = fk.onDelete
      ? ` ON DELETE ${this.formatReferentialAction(fk.onDelete)}`
      : "";
    const onUpdate = fk.onUpdate
      ? ` ON UPDATE ${this.formatReferentialAction(fk.onUpdate)}`
      : "";
    const notValid = context.lowLock === "add" ? " NOT VALID" : "";
    return `ALTER TABLE ${pgQualify(this, tableName)} ADD CONSTRAINT ${this.escapeIdentifier(fk.name)} FOREIGN KEY (${pgColList(this, fk.columns)}) REFERENCES ${pgQualify(this, fk.referencedTable)} (${pgColList(this, fk.referencedColumns)})${onDelete}${onUpdate}${notValid}`;
  }

  generateDropForeignKey(
    op: DropForeignKeyOperation,
    _context: DDLContext
  ): string {
    return pgDropConstraint(this, op.tableName, op.fkName);
  }

  generateAddUniqueConstraint(
    op: AddUniqueConstraintOperation,
    _context: DDLContext
  ): string {
    const { tableName, constraint } = op;
    return `ALTER TABLE ${pgQualify(this, tableName)} ADD CONSTRAINT ${this.escapeIdentifier(constraint.name)} UNIQUE (${pgColList(this, constraint.columns)})`;
  }

  generateDropUniqueConstraint(
    op: DropUniqueConstraintOperation,
    _context: DDLContext
  ): string {
    return pgDropConstraint(this, op.tableName, op.constraintName);
  }

  generateAddPrimaryKey(
    op: AddPrimaryKeyOperation,
    _context: DDLContext
  ): string {
    const { tableName, primaryKey } = op;
    const name = this.escapeIdentifier(
      this.generatedPrimaryKeyName(tableName, primaryKey.name)
    );
    return `ALTER TABLE ${pgQualify(this, tableName)} ADD CONSTRAINT ${name} PRIMARY KEY (${pgColList(this, primaryKey.columns)})`;
  }

  generateDropPrimaryKey(
    op: DropPrimaryKeyOperation,
    _context: DDLContext
  ): string {
    return pgDropConstraint(this, op.tableName, op.constraintName);
  }

  generateCreateEnum(op: CreateEnumOperation, _context: DDLContext): string {
    const { enumDef } = op;
    const values = enumDef.values.map((v) => this.escapeValue(v)).join(", ");
    return `CREATE TYPE ${pgQualify(this, enumDef.name)} AS ENUM (${values})`;
  }

  generateDropEnum(op: DropEnumOperation, _context: DDLContext): string {
    return `DROP TYPE ${pgQualify(this, op.enumName)}`;
  }

  // ===========================================================================
  // MIGRATION LOCKING
  // ===========================================================================

  /**
   * The TRANSACTION lock a batch request takes after its limits (plans D1,
   * D7): it ends with the transaction, so nothing outlives the request. One
   * request cannot loop across requests, so it retries on the server until
   * the command's `lockWait` (default 10 s) passes, holding its snapshot that
   * long; the transaction's `statement_timeout` is longer by construction
   * (`resolveMigrationLimits`), so the loop is never cut short. A session
   * waits instead with one {@link generateLockFree} try per transaction,
   * holding no snapshot between them (`pinned-session.ts`). Stepwise work
   * adds the session lock on top ({@link generateSessionLock}), and releases
   * that one with {@link generateReleaseLock}.
   */
  generateAcquireLock(lockId: number): string | null {
    const { lockWait } = this.limits ?? DEFAULT_MIGRATION_LIMITS;
    return `WITH RECURSIVE lock_attempt AS (
      SELECT pg_try_advisory_xact_lock(${lockId}) AS acquired, clock_timestamp() + interval '${lockWait / 1000} seconds' AS deadline
      UNION ALL
      SELECT pg_try_advisory_xact_lock(${lockId}), previous.deadline
      FROM lock_attempt previous
      CROSS JOIN LATERAL (SELECT pg_sleep(CASE WHEN previous.acquired THEN 0 ELSE 0.05 END)) waiting
      WHERE NOT previous.acquired AND clock_timestamp() < previous.deadline
    ) SELECT acquired FROM lock_attempt ORDER BY acquired DESC LIMIT 1`;
  }

  generateReleaseLock(lockId: number): string | null {
    return `SELECT pg_advisory_unlock(${lockId}) AS released`;
  }

  /**
   * PlanetScale's Neki refuses a session advisory lock and a transaction one
   * in the same session (`NK013`, "Mixing session and transaction advisory
   * locks is unavailable"), so a command there holds only the session lock.
   */
  override holdsSessionLock(read: RawExecutor): Promise<boolean> {
    // Read afresh for each command: its answer is then the command's.
    NEKI.delete(this);
    return serverIsNeki(this, read);
  }

  /**
   * Neki's router plans every statement against the schema committed before
   * its transaction, and on some of its cells refuses any relation once the
   * transaction changed the schema: the answer the lock protocol read for
   * this command (or the command it views).
   */
  override commitsSchemaChangesAlone(): boolean {
    for (
      let owner: object | null = this;
      owner !== null;
      owner = Object.getPrototypeOf(owner)
    ) {
      const neki = NEKI.get(owner);
      if (neki !== undefined) return neki;
    }
    return false;
  }

  override generateSessionLock(lockId: number): string {
    return `SELECT pg_try_advisory_lock(${lockId}) AS acquired`;
  }

  /**
   * Takes the transaction lock: outside a transaction, it releases with the
   * statement that asks; inside one, it is that transaction's lock try.
   */
  override generateLockFree(lockId: number): string {
    return `pg_try_advisory_xact_lock(${lockId})`;
  }

  override provesLockAcquired(rows: readonly unknown[]): boolean {
    return pgProvesLockFlag(rows, "acquired");
  }

  override provesLockReleased(rows: readonly unknown[]): boolean {
    return pgProvesLockFlag(rows, "released");
  }

  generateInventoryTables(): { sql: string; params: unknown[] } {
    return {
      sql: POSTGRES_MANAGED_TABLE_NAMES_QUERY,
      params: [pgRequireNamespace(this)],
    };
  }

  generateInventoryEnums(): { sql: string; params: unknown[] } | null {
    return {
      sql: "SELECT t.typname AS name FROM pg_type t JOIN pg_catalog.pg_namespace n ON n.oid = t.typnamespace WHERE t.typtype = 'e' AND n.nspname = $1 ORDER BY t.typname",
      params: [pgRequireNamespace(this)],
    };
  }

  override async readEnumDependentChecks(
    enumNames: readonly string[],
    executeRaw: RawExecutor
  ): Promise<
    ReadonlyArray<EnumDependentCheck & { readonly enumName: string }>
  > {
    const result = await executeRaw<{
      enumName: string;
      tableName: string;
      name: string;
      definition: string;
      type: string;
    }>(ENUM_DEPENDENT_CHECKS_QUERY, [
      pgRequireNamespace(this),
      arrayLiteralText(enumNames),
    ]);
    return result.rows.map(({ type, ...check }) => ({
      ...check,
      values: enumValuesNamed(check.definition, type),
    }));
  }

  override generateDropEnumSQL(enumName: string): string | null {
    return `DROP TYPE IF EXISTS ${pgQualify(this, enumName)}`;
  }

  generateAlterEnum(
    op: AlterEnumOperation,
    context: DDLContext
  ): readonly string[] {
    const physicalContext = {
      ...context,
      currentSchema: this.schemaAtOperation(context),
    };
    const {
      enumName,
      addValues = [],
      removeValues,
      newValues,
      dependentColumns,
    } = op;
    const statements: string[] = [];
    const enumType = pgQualify(this, enumName);
    const before =
      physicalContext.currentSchema?.enums?.find(
        (item) => item.name === enumName
      )?.values ?? [];
    const reordered =
      newValues !== undefined &&
      before.filter((value) => newValues.includes(value)).join("\0") !==
        newValues.filter((value) => before.includes(value)).join("\0");
    const usesAddedValue = readsAddedValue(
      enumName,
      addValues,
      physicalContext.currentSchema?.tables ?? [],
      context.followingOperations ?? []
    );
    if (!(removeValues?.length || reordered || usesAddedValue)) {
      const available = new Set(before);
      for (const value of addValues) {
        const following = newValues
          ?.slice(newValues.indexOf(value) + 1)
          .find((candidate) => available.has(candidate));
        statements.push(
          `ALTER TYPE ${enumType} ADD VALUE ${this.escapeValue(value)}${following === undefined ? "" : ` BEFORE ${this.escapeValue(following)}`}`
        );
        available.add(value);
      }
      return statements;
    }
    if (!newValues?.length)
      throw new MigrationError(
        `Cannot alter enum "${enumName}" without its full destination values`,
        VibORMErrorCode.MIGRATION_INVALID_STATE
      );
    const checks = pgRecreatedEnumChecks(op, context);
    for (const { tableName, name } of checks)
      statements.push(pgDropConstraint(this, tableName, name));
    const depCols = (dependentColumns ?? []).map(
      ({ tableName, columnName }) => ({
        column: physicalContext.currentSchema?.tables
          .find((table) => table.name === tableName)
          ?.columns.find((item) => item.name === columnName),
        col: this.escapeIdentifier(columnName),
        reference: `ALTER TABLE ${pgQualify(this, tableName)} ALTER COLUMN ${this.escapeIdentifier(columnName)}`,
      })
    );
    for (const { column, col, reference } of depCols) {
      if (column?.default !== undefined)
        statements.push(`${reference} DROP DEFAULT`);
      const carrier = column?.type.endsWith("[]") ? "text[]" : "text";
      statements.push(`${reference} TYPE ${carrier} USING ${col}::${carrier}`);
    }
    statements.push(...this.buildEnumReplacementUpdates(op, physicalContext));
    statements.push(`DROP TYPE ${enumType}`);
    statements.push(
      `CREATE TYPE ${enumType} AS ENUM (${newValues.map((value) => this.escapeValue(value)).join(", ")})`
    );
    for (const { column, col, reference } of depCols) {
      const target = column?.type.endsWith("[]") ? `${enumType}[]` : enumType;
      statements.push(`${reference} TYPE ${target} USING ${col}::${target}`);
      if (
        column?.default !== undefined &&
        !enumDefaultLabels(column, enumName).some(
          (label) => label !== null && removeValues?.includes(label)
        )
      )
        statements.push(`${reference} SET DEFAULT ${column.default}`);
    }
    for (const { tableName, name, definition } of checks)
      statements.push(
        `ALTER TABLE ${pgQualify(this, tableName)} ADD CONSTRAINT ${this.escapeIdentifier(name)} ${definition}`
      );
    return statements;
  }

  protected override enumColumnReplacementUpdates(
    op: AlterEnumOperation,
    tableName: string,
    columnName: string,
    context: DDLContext
  ): string[] {
    const columnType = context.currentSchema?.tables
      .find((table) => table.name === tableName)
      ?.columns.find((column) => column.name === columnName)?.type;
    if (!columnType?.endsWith("[]")) {
      return super.enumColumnReplacementUpdates(
        op,
        tableName,
        columnName,
        context
      );
    }
    const cases = this.enumReplacementCases(op, tableName, columnName);
    if (cases.length === 0) return [];
    const column = this.escapeIdentifier(columnName);
    return [
      `UPDATE ${pgQualify(this, tableName)} SET ${column} = ARRAY(SELECT CASE value ${cases.join(" ")} ELSE value END FROM unnest(${column}) WITH ORDINALITY AS member(value, position) ORDER BY position) WHERE ${column} IS NOT NULL`,
    ];
  }
}

// Export singleton instance
export const postgresMigrationDriver = new PostgresMigrationDriver();
