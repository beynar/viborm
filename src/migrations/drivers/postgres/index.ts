import { tsvectorFulltext } from "@adapters/databases/postgres/fulltext/tsvector";
import type { PostgresFulltextEngine } from "@adapters/databases/postgres/fulltext/types";
import { PostgresAdapter } from "@adapters/databases/postgres/postgres-adapter";
import { isGeneratorDefault } from "@schema/scalars/common";
import { nativeTypeFor } from "@schema/scalars/native-types";
import { idDomainOfState, idStorageOf } from "@schema/scalars/string/id-domain";
import type { IdDomain } from "@validation/primitives/id-codec";
import {
  arrayLiteralText,
  readArrayLiteralText,
} from "../../../adapters/databases/postgres/array-literal";

const REGEXP_ESCAPE = /[.*+?^${}()|[\]\\]/g;

/**
 * Whether a SQL expression references `columnName` as an identifier rather than
 * as a substring of another identifier (e.g. `id` inside `user_id`) or inside a
 * string literal.
 */
function expressionReferencesColumn(
  expression: string,
  columnName: string
): boolean {
  const stripped = expression.replace(/'(?:''|[^'])*'/g, "''");
  const quoted = `"${columnName.replaceAll('"', '""')}"`;
  if (stripped.includes(quoted)) return true;
  const escaped = columnName.replace(REGEXP_ESCAPE, "\\$&");
  return new RegExp(`(?<![A-Za-z0-9_$])${escaped}(?![A-Za-z0-9_$])`).test(
    stripped
  );
}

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
import {
  autoViewBodyName,
  autoViewObjectName,
} from "../../../schema/view/auto-names";
import type { LowLockContext } from "../../compile";
import {
  decimalConversionConstraintName,
  decimalConversionRequired,
  postgresDecimalFitsCheck,
} from "../../decimal";
import { formatGeneratedColumnMarker } from "../../generated-column";
import {
  isPostgresTextToUuid,
  postgresTextToUuidGuard,
} from "../../identifier-conversion";
import { domainHash, HASH_DOMAIN, type Sha256 } from "../../identity";
import {
  RAW_INDEX_MARKER_PREFIX,
  rawIndexMarker,
  refuseRawIndexStatement,
  renderRawIndex,
} from "../../raw-index";
import { readExecutableStatements } from "../../statement-safety";
import type {
  AutoViewObject,
  AutoViewStorage,
  ColumnDef,
  DiffOperation,
  EnumDependentCheck,
  IndexDef,
  SchemaSnapshot,
  TableDef,
  UniqueConstraintDef,
  ViewDef,
} from "../../types";
import { derivedMigrationName } from "../../utils";
import { autoViewObjects, viewMarker } from "../../view";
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
import type { MigrationCapabilities } from "../types";
import {
  type BatchExecutor,
  canonicalizeIndexPredicates,
} from "./canonicalize-index-predicate";
import {
  postgresCatalogDigest,
  postgresCatalogDigestQuery,
} from "./catalog-digest";
import { postgresControlDialect } from "./control";
import {
  admittedExtensionTypes,
  introspectPostgresSchema,
  POSTGRES_MANAGED_TABLE_NAMES_QUERY,
} from "./introspect";
import {
  ensurePostgresExtensions,
  NEKI,
  PG_CAPABILITIES,
  pgAdoptionHazards,
  pgCommitsSchemaChangesAlone,
  pgGenerateAcquireLock,
  pgPreflightSchemaRequirements,
  pgProveNamespaceExists,
  pgProvesLockFlag,
  pgQualify,
  pgRequireNamespace,
  readInstalledPostgresExtensions,
  serverIsNeki,
} from "./runtime";
import { getPostgresType } from "./type-mapping";

/** PostgreSQL key types with a B-tree opclass (so GROUP BY succeeds) but no hash opclass. */
const UNHASHABLE_PG_KEY =
  /^(?:bit(?:\s+varying)?|varbit|money|tsvector|tsquery)\b/i;

type RawExecutor = <T>(
  sql: string,
  params?: unknown[]
) => Promise<{ rows: T[] }>;

const TEMPORAL_PRECISION_TOKEN = /\((\d+)\)/;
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

const ENUM_DEPENDENT_CHECKS_QUERY = `SELECT t.typname AS "enumName",c.relname AS "tableName",con.conname AS name,pg_catalog.pg_get_constraintdef(con.oid) AS definition,pg_catalog.format_type(t.oid,NULL) AS type,ARRAY(SELECT a.attname::text FROM pg_catalog.pg_attribute a WHERE a.attrelid = con.conrelid AND a.attnum = ANY(con.conkey)) AS columns FROM pg_catalog.pg_type t JOIN pg_catalog.pg_namespace n ON n.oid = t.typnamespace JOIN pg_catalog.pg_class c ON c.relnamespace = n.oid JOIN pg_catalog.pg_constraint con ON con.conrelid = c.oid AND con.contype = 'c' WHERE n.nspname = $1 AND t.typtype = 'e' AND t.typname = ANY($2::text[]) AND EXISTS (SELECT 1 FROM pg_catalog.pg_attribute a WHERE a.attrelid = con.conrelid AND a.attnum = ANY(con.conkey) AND a.atttypid IN (t.oid,t.typarray)) ORDER BY t.typname,c.relname,con.conname`;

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

const PG_SEQUENCE_TYPE_MAP: Record<string, "smallint" | "integer" | "bigint"> =
  {
    smallint: "smallint",
    int2: "smallint",
    integer: "integer",
    int4: "integer",
    int: "integer",
    bigint: "bigint",
    int8: "bigint",
  };

function pgSequenceIntegerType(
  column: ColumnDef
): "smallint" | "integer" | "bigint" {
  const mapped = PG_SEQUENCE_TYPE_MAP[column.type.toLowerCase()];
  if (mapped) return mapped;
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

function pgDollarBlock(body: string): string {
  let tag = "$viborm$";
  for (let n = 1; body.includes(tag); n++) {
    tag = `$viborm_${n}$`;
  }
  return `DO ${tag} ${body} ${tag}`;
}

function pgIdentitySequenceSubquery(
  tableLiteral: string,
  columnNameLiteral: string,
  projection: string
): string {
  return (
    `SELECT ${projection} FROM pg_catalog.pg_depend d ` +
    "JOIN pg_catalog.pg_class s ON s.oid = d.objid AND s.relkind = 'S' " +
    "JOIN pg_catalog.pg_namespace sn ON sn.oid = s.relnamespace " +
    "JOIN pg_catalog.pg_attribute a ON a.attrelid = d.refobjid AND a.attnum = d.refobjsubid " +
    "WHERE d.classid = 'pg_catalog.pg_class'::pg_catalog.regclass " +
    "AND d.refclassid = 'pg_catalog.pg_class'::pg_catalog.regclass " +
    `AND d.refobjid = ${tableLiteral}::pg_catalog.regclass ` +
    `AND a.attname = ${columnNameLiteral} ` +
    "AND NOT a.attisdropped AND d.deptype = 'i'"
  );
}

function pgSequenceAttachBody(params: {
  readonly baseSeqNameLiteral: string;
  readonly tableNameLiteral: string;
  readonly columnNameLiteral: string;
  readonly seqType: "smallint" | "integer" | "bigint";
}): string {
  return [
    `_viborm_seq_name := ${params.baseSeqNameLiteral};`,
    `WHILE pg_catalog.to_regclass(pg_catalog.format('%I.%I', _viborm_tbl_schema, _viborm_seq_name)) IS NOT NULL LOOP`,
    "  _viborm_seq_n := _viborm_seq_n + 1;",
    `  _viborm_seq_name := ${params.baseSeqNameLiteral} || '_' || _viborm_seq_n;`,
    "END LOOP;",
    `EXECUTE pg_catalog.format('CREATE SEQUENCE %I.%I AS ${params.seqType}', _viborm_tbl_schema, _viborm_seq_name);`,
    "IF _viborm_tbl_owner IS NOT NULL AND _viborm_tbl_owner <> current_user THEN",
    `  EXECUTE pg_catalog.format('ALTER SEQUENCE %I.%I OWNER TO %I', _viborm_tbl_schema, _viborm_seq_name, _viborm_tbl_owner);`,
    "END IF;",
    `EXECUTE pg_catalog.format('ALTER SEQUENCE %I.%I OWNED BY %I.%I.%I', _viborm_tbl_schema, _viborm_seq_name, _viborm_tbl_schema, ${params.tableNameLiteral}, ${params.columnNameLiteral});`,
    `PERFORM pg_catalog.setval(pg_catalog.format('%I.%I', _viborm_tbl_schema, _viborm_seq_name)::pg_catalog.regclass, _viborm_next_val, false);`,
    `EXECUTE pg_catalog.format('ALTER TABLE %I.%I ALTER COLUMN %I SET DEFAULT nextval(%L::pg_catalog.regclass)', _viborm_tbl_schema, ${params.tableNameLiteral}, ${params.columnNameLiteral}, pg_catalog.format('%I.%I', _viborm_tbl_schema, _viborm_seq_name));`,
  ].join(" ");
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

const CREATE_INDEX_PREFIX_RE = /^CREATE INDEX\b/i;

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

  readonly capabilities: MigrationCapabilities = PG_CAPABILITIES;
  override readonly controlDialect = postgresControlDialect;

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
      executionDriver: this.executionDriver,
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
      const base =
        scalarState.type === "vector" &&
        scalarState.dimension !== undefined &&
        !nativeType.type.includes("(")
          ? `${nativeType.type}(${scalarState.dimension})`
          : nativeType.type;
      return scalarState.array ? `${base}[]` : base;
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

  private get fulltextEngine(): PostgresFulltextEngine {
    const adapterFt = this.executionDriver?.adapter.fulltext as
      | PostgresFulltextEngine
      | undefined;
    return adapterFt?.migration ? adapterFt : tsvectorFulltext();
  }

  override finalizeTable(table: TableDef): TableDef {
    const defaultFtLang = this.fulltextEngine.migration.defaultLanguage;
    const tsvectorCols = new Set(
      table.columns
        .filter((col) => col.type.toLowerCase() === "tsvector")
        .map((col) => col.name)
    );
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
      indexes: table.indexes.map((index) => {
        const isFulltext = index.type === "fulltext";
        const allTsvector =
          isFulltext &&
          index.columns.length > 0 &&
          index.columns.every((col) => tsvectorCols.has(col));
        if (
          allTsvector &&
          this.fulltextEngine.migration.accessMethod === "gin"
        ) {
          // A GIN index directly over `tsvector` column(s) is physically
          // indistinguishable from `{ type: "gin" }` in `pg_catalog`; normalize
          // like `spatial -> gist` so both spellings round-trip without drift.
          return {
            ...index,
            name: derivedMigrationName(index.name),
            type: "gin" as const,
            language: undefined,
          };
        }
        const stripLanguage =
          isFulltext &&
          (defaultFtLang === undefined ||
            (allTsvector &&
              this.fulltextEngine.migration.accessMethod === "lakebase_bm25"));
        const rawLang =
          index.language ?? (isFulltext ? defaultFtLang : undefined);
        const lowerLang = rawLang?.toLowerCase();
        const normalizedLang = lowerLang?.startsWith("pg_catalog.")
          ? lowerLang.slice("pg_catalog.".length)
          : lowerLang;
        return {
          ...index,
          name: derivedMigrationName(index.name),
          ...(index.type === "spatial" ? { type: "gist" as const } : {}),
          ...(stripLanguage
            ? { language: undefined }
            : isFulltext && normalizedLang !== undefined
              ? { language: normalizedLang }
              : {}),
        };
      }),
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

    for (const col of table.columns) {
      if (col.generated) {
        statements.push(
          `COMMENT ON COLUMN ${pgQualify(this, table.name)}.${this.escapeIdentifier(col.name)} IS ${this.escapeValue(formatGeneratedColumnMarker(col.generated))}`
        );
      }
    }

    if (table.indexes.length > 0) {
      const existing = this.schemaAtOperation(context);
      const tableContext: DDLContext = {
        ...context,
        currentSchema: {
          ...(existing ?? { tables: [] }),
          tables: [
            ...(existing?.tables.filter((t) => t.name !== table.name) ?? []),
            table,
          ],
        },
        precedingOperations: undefined,
      };
      for (const idx of table.indexes) {
        const created = this.generateCreateIndex(
          { type: "createIndex", tableName: table.name, index: idx },
          tableContext
        );
        if (typeof created === "string") statements.push(created);
        else statements.push(...created);
      }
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

  generateAddColumn(
    op: AddColumnOperation,
    context: DDLContext
  ): string | readonly string[] {
    const colDef = this.generateColumnDef(op.column, context);
    const addSql = `ALTER TABLE ${pgQualify(this, op.tableName)} ADD COLUMN ${colDef}`;
    if (!op.column.generated) return addSql;
    return [
      addSql,
      `COMMENT ON COLUMN ${pgQualify(this, op.tableName)}.${this.escapeIdentifier(op.column.name)} IS ${this.escapeValue(formatGeneratedColumnMarker(op.column.generated))}`,
    ];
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

    const generatedChanged =
      Boolean(from.generated) !== Boolean(to.generated) ||
      (from.generated !== undefined &&
        to.generated !== undefined &&
        (from.generated.stored !== to.generated.stored ||
          from.generated.hash !== to.generated.hash));
    if (generatedChanged) {
      if (from.generated?.stored && !to.generated) {
        // PostgreSQL 13+ supports DROP EXPRESSION in place for STORED columns,
        // preserving existing column data and dependent indexes. VIRTUAL columns
        // (PG 18+) do not support DROP EXPRESSION and take the DROP + ADD path.
        statements.push(
          `${alter} DROP EXPRESSION`,
          `COMMENT ON COLUMN ${table}.${col} IS NULL`
        );
      } else {
        const snapshotBefore = this.schemaAtOperation(context);
        const currentTable = snapshotBefore?.tables.find(
          (t) => t.name === tableName
        );
        let activeIndexes = currentTable?.indexes ?? [];
        let activeUniques = currentTable?.uniqueConstraints ?? [];
        for (const prior of context.precedingOperations ?? []) {
          if (prior.type === "dropIndex" && prior.tableName === tableName) {
            activeIndexes = activeIndexes.filter(
              (idx) => idx.name !== prior.indexName
            );
          } else if (
            prior.type === "createIndex" &&
            prior.tableName === tableName
          ) {
            activeIndexes = [...activeIndexes, prior.index];
          } else if (
            prior.type === "dropUniqueConstraint" &&
            prior.tableName === tableName
          ) {
            activeUniques = activeUniques.filter(
              (uq) => uq.name !== prior.constraintName
            );
          } else if (
            prior.type === "addUniqueConstraint" &&
            prior.tableName === tableName
          ) {
            activeUniques = [...activeUniques, prior.constraint];
          }
        }
        const handledIndexes = new Set(
          (context.followingOperations ?? []).flatMap((next) =>
            next.type === "dropIndex" && next.tableName === tableName
              ? [next.indexName]
              : next.type === "createIndex" && next.tableName === tableName
                ? [next.index.name]
                : []
          )
        );
        const handledUniques = new Set(
          (context.followingOperations ?? []).flatMap((next) =>
            next.type === "dropUniqueConstraint" && next.tableName === tableName
              ? [next.constraintName]
              : next.type === "addUniqueConstraint" &&
                  next.tableName === tableName
                ? [next.constraint.name]
                : []
          )
        );
        const survivingIndexes = activeIndexes.filter(
          (idx) =>
            idx.columns.includes(columnName) && !handledIndexes.has(idx.name)
        );
        const survivingUniques = activeUniques.filter(
          (uq) =>
            uq.columns.includes(columnName) && !handledUniques.has(uq.name)
        );
        statements.push(`ALTER TABLE ${table} DROP COLUMN ${col}`);
        const added = this.generateAddColumn(
          { type: "addColumn", tableName, column: to },
          context
        );
        if (typeof added === "string") statements.push(added);
        else statements.push(...added);
        const postAlterContext: DDLContext =
          snapshotBefore !== undefined
            ? {
                ...context,
                currentSchema: {
                  ...snapshotBefore,
                  tables: snapshotBefore.tables.map((t) =>
                    t.name === tableName
                      ? {
                          ...t,
                          columns: t.columns.map((c) =>
                            c.name === columnName ? to : c
                          ),
                        }
                      : t
                  ),
                },
                precedingOperations: undefined,
              }
            : context;
        for (const uq of survivingUniques) {
          statements.push(
            this.generateAddUniqueConstraint(
              { type: "addUniqueConstraint", tableName, constraint: uq },
              postAlterContext
            )
          );
        }
        for (const idx of survivingIndexes) {
          const recreated = this.generateCreateIndex(
            { type: "createIndex", tableName, index: idx },
            postAlterContext
          );
          if (typeof recreated === "string") statements.push(recreated);
          else statements.push(...recreated);
        }
        return statements;
      }
    }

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

    const droppingAutoIncrement =
      Boolean(from.autoIncrement) && !to.autoIncrement;
    const enablingAutoIncrement =
      !from.autoIncrement && Boolean(to.autoIncrement);
    const makingAutoIncrementNullable =
      Boolean(from.autoIncrement) &&
      Boolean(to.autoIncrement) &&
      !from.nullable &&
      to.nullable;

    // Drop any existing IDENTITY generator (and SERIAL nextval default when no
    // explicit default was tracked) before type, nullability, or default changes
    // so PostgreSQL does not refuse DROP NOT NULL, SET DEFAULT, or type casts.
    if (droppingAutoIncrement) {
      statements.push(`${alter} DROP IDENTITY IF EXISTS`);
      if (from.default === undefined) {
        statements.push(`${alter} DROP DEFAULT`);
      }
    }

    let recreatedGenerated:
      | {
          readonly columns: readonly ColumnDef[];
          readonly uniques: readonly UniqueConstraintDef[];
          readonly indexes: readonly IndexDef[];
        }
      | undefined;

    if (from.type !== to.type) {
      // PostgreSQL refuses `ALTER COLUMN TYPE` on any column referenced by a
      // generated column (0A000). Drop surviving dependent generated columns
      // first, then recreate them with their markers and surviving keys/indexes.
      const liveTable = this.schemaAtOperation(context)?.tables.find(
        (item) => item.name === tableName
      );
      if (liveTable) {
        const following = context.followingOperations ?? [];
        const droppedLater = new Set(
          following
            .filter(
              (next): next is DropColumnOperation =>
                next.type === "dropColumn" && next.tableName === tableName
            )
            .map((next) => next.columnName)
        );
        const dependent = liveTable.columns.filter(
          (candidate) =>
            candidate.name !== columnName &&
            candidate.generated?.expression !== undefined &&
            expressionReferencesColumn(
              candidate.generated.expression,
              columnName
            ) &&
            !droppedLater.has(candidate.name)
        );
        if (dependent.length > 0) {
          const depNames = new Set(dependent.map((dep) => dep.name));
          const handledIndexes = new Set<string>();
          const handledUniques = new Set<string>();
          for (const next of following) {
            if (next.type === "dropIndex" && next.tableName === tableName) {
              handledIndexes.add(next.indexName);
            } else if (
              next.type === "createIndex" &&
              next.tableName === tableName
            ) {
              handledIndexes.add(next.index.name);
            } else if (
              next.type === "dropUniqueConstraint" &&
              next.tableName === tableName
            ) {
              handledUniques.add(next.constraintName);
            } else if (
              next.type === "addUniqueConstraint" &&
              next.tableName === tableName
            ) {
              handledUniques.add(next.constraint.name);
            }
          }
          const uniques = liveTable.uniqueConstraints.filter(
            (uq) =>
              uq.columns.some((c) => depNames.has(c)) &&
              !handledUniques.has(uq.name)
          );
          const indexes = liveTable.indexes.filter(
            (idx) =>
              (idx.columns.some((c) => depNames.has(c)) ||
                Boolean(
                  idx.raw?.template &&
                    [...depNames].some((dep) =>
                      expressionReferencesColumn(idx.raw!.template!, dep)
                    )
                )) &&
              !handledIndexes.has(idx.name)
          );
          // Refuse before DROP COLUMN if any unmanaged CHECK or EXCLUDE
          // constraint depends on a generated column being rebuilt, since
          // PostgreSQL would silently cascade-drop table-local constraints.
          const depColLiterals = dependent
            .map((dep) => this.escapeValue(dep.name))
            .join(", ");
          const tableLiteral = this.escapeValue(table);
          statements.push(
            pgDollarBlock(
              "DECLARE _viborm_dep text; BEGIN " +
                `LOCK TABLE ${table} IN ACCESS EXCLUSIVE MODE; ` +
                "SELECT string_agg(DISTINCT c.conname, ', ' ORDER BY c.conname) INTO _viborm_dep " +
                "FROM pg_catalog.pg_constraint c " +
                `JOIN pg_catalog.pg_attribute a ON a.attrelid = c.conrelid AND a.attname IN (${depColLiterals}) AND NOT a.attisdropped ` +
                `WHERE c.conrelid = ${tableLiteral}::pg_catalog.regclass ` +
                "AND c.contype IN ('c', 'x') " +
                "AND (a.attnum = ANY(c.conkey) OR EXISTS (" +
                "SELECT 1 FROM pg_catalog.pg_depend d " +
                "WHERE d.classid = 'pg_catalog.pg_constraint'::pg_catalog.regclass " +
                "AND d.objid = c.oid " +
                "AND d.refclassid = 'pg_catalog.pg_class'::pg_catalog.regclass " +
                "AND d.refobjid = c.conrelid " +
                "AND d.refobjsubid = a.attnum)); " +
                "IF _viborm_dep IS NOT NULL THEN " +
                `RAISE EXCEPTION 'Cannot rebuild generated column(s) on % because dependent unmanaged CHECK/EXCLUDE constraint(s) would be dropped: %. Use a manual migration to preserve them.', ${tableLiteral}, _viborm_dep; ` +
                "END IF; END"
            )
          );
          for (const dep of dependent) {
            statements.push(
              `ALTER TABLE ${table} DROP COLUMN ${this.escapeIdentifier(dep.name)}`
            );
          }
          recreatedGenerated = { columns: dependent, uniques, indexes };
        }
      }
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

    if (from.nullable !== to.nullable && !makingAutoIncrementNullable) {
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

    if (recreatedGenerated) {
      for (const dep of recreatedGenerated.columns) {
        const added = this.generateAddColumn(
          { type: "addColumn", tableName, column: dep },
          context
        );
        if (typeof added === "string") statements.push(added);
        else statements.push(...added);
      }
      for (const uq of recreatedGenerated.uniques) {
        statements.push(
          this.generateAddUniqueConstraint(
            { type: "addUniqueConstraint", tableName, constraint: uq },
            context
          )
        );
      }
      for (const idx of recreatedGenerated.indexes) {
        const created = this.generateCreateIndex(
          { type: "createIndex", tableName, index: idx },
          context
        );
        if (typeof created === "string") statements.push(created);
        else statements.push(...created);
      }
    }

    if (enablingAutoIncrement) {
      const tableLiteral = this.escapeValue(table);
      const columnNameLiteral = this.escapeValue(columnName);
      if (to.nullable) {
        // PostgreSQL forbids nullable IDENTITY columns, so attach a
        // collision-free sequence owned by the table's actual owner under
        // ACCESS EXCLUSIVE lock.
        const seqType = pgSequenceIntegerType(to);
        const seqHash = domainHash(
          HASH_DOMAIN.plan,
          new TextEncoder().encode(`${tableName}\0${columnName}`)
        ).slice(0, 16);
        const baseSeqNameLiteral = this.escapeValue(`viborm_seq_${seqHash}`);
        const tableNameLiteral = this.escapeValue(tableName);
        const attach = pgSequenceAttachBody({
          baseSeqNameLiteral,
          tableNameLiteral,
          columnNameLiteral,
          seqType,
        });
        statements.push(
          pgDollarBlock(
            "DECLARE _viborm_tbl_schema name; _viborm_tbl_owner name; _viborm_next_val bigint; _viborm_seq_name text; _viborm_seq_n integer := 0; BEGIN " +
              `LOCK TABLE ${table} IN ACCESS EXCLUSIVE MODE; ` +
              "SELECT n.nspname, pg_catalog.pg_get_userbyid(c.relowner) INTO _viborm_tbl_schema, _viborm_tbl_owner " +
              "FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace " +
              `WHERE c.oid = ${tableLiteral}::pg_catalog.regclass; ` +
              `SELECT GREATEST(COALESCE(MAX(_viborm_src.${col}), 0), 0) + 1 INTO _viborm_next_val FROM ${table} AS _viborm_src; ` +
              `${attach} END`
          )
        );
      } else {
        // Non-null additions use native IDENTITY DDL: PostgreSQL assigns a
        // collision-free sequence owned by the table's owner (supporting
        // delegated ownership), requires no separate sequence USAGE grant for
        // existing writers, and holds ACCESS EXCLUSIVE from ALTER TABLE through
        // setval. Target the internal (deptype = 'i') identity sequence
        // explicitly so a leftover owned SERIAL sequence (deptype = 'a') is
        // never seeded instead.
        const identitySeq = pgIdentitySequenceSubquery(
          tableLiteral,
          columnNameLiteral,
          "s.oid::pg_catalog.regclass"
        );
        const nextSeed = `GREATEST(COALESCE((SELECT MAX(_viborm_src.${col}) FROM ${table} AS _viborm_src), 0), 0) + 1`;
        statements.push(
          `${alter} ADD GENERATED BY DEFAULT AS IDENTITY`,
          `SELECT pg_catalog.setval((${identitySeq}), ${nextSeed}, false)`
        );
      }
    } else if (makingAutoIncrementNullable) {
      // A SERIAL column only needs DROP NOT NULL (preserving its sequence and
      // any role USAGE grants). An IDENTITY column cannot be nullable in
      // PostgreSQL, so convert it under ACCESS EXCLUSIVE lock while preserving
      // the counter and matching the table's owner.
      const seqType = pgSequenceIntegerType(to);
      const seqHash = domainHash(
        HASH_DOMAIN.plan,
        new TextEncoder().encode(`${tableName}\0${columnName}`)
      ).slice(0, 16);
      const baseSeqNameLiteral = this.escapeValue(`viborm_seq_${seqHash}`);
      const tableLiteral = this.escapeValue(table);
      const tableNameLiteral = this.escapeValue(tableName);
      const columnNameLiteral = this.escapeValue(columnName);
      const attach = pgSequenceAttachBody({
        baseSeqNameLiteral,
        tableNameLiteral,
        columnNameLiteral,
        seqType,
      });
      const identitySeqFormatted = pgIdentitySequenceSubquery(
        tableLiteral,
        columnNameLiteral,
        "pg_catalog.format('%I.%I', sn.nspname, s.relname)"
      );
      statements.push(
        pgDollarBlock(
          `DECLARE _viborm_id_kind "char"; _viborm_tbl_schema name; _viborm_tbl_owner name; _viborm_old_seq text; _viborm_max_val bigint; _viborm_seq_val bigint; _viborm_seq_called boolean; _viborm_next_val bigint; _viborm_seq_name text; _viborm_seq_n integer := 0; BEGIN ` +
            `LOCK TABLE ${table} IN ACCESS EXCLUSIVE MODE; ` +
            "SELECT a.attidentity, n.nspname, pg_catalog.pg_get_userbyid(c.relowner) INTO _viborm_id_kind, _viborm_tbl_schema, _viborm_tbl_owner " +
            "FROM pg_catalog.pg_class c " +
            "JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace " +
            `JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attname = ${columnNameLiteral} AND NOT a.attisdropped ` +
            `WHERE c.oid = ${tableLiteral}::pg_catalog.regclass; ` +
            `IF _viborm_id_kind IN ('a', 'd') THEN ` +
            `_viborm_old_seq := (${identitySeqFormatted}); ` +
            `SELECT MAX(_viborm_src.${col}) INTO _viborm_max_val FROM ${table} AS _viborm_src; ` +
            "IF _viborm_old_seq IS NOT NULL THEN " +
            "EXECUTE pg_catalog.format('SELECT last_value, is_called FROM %s', _viborm_old_seq) INTO _viborm_seq_val, _viborm_seq_called; " +
            "END IF; " +
            "_viborm_next_val := GREATEST(COALESCE(_viborm_max_val, 0) + 1, CASE WHEN _viborm_seq_val IS NULL THEN 1 WHEN _viborm_seq_called THEN _viborm_seq_val + 1 ELSE _viborm_seq_val END, 1); " +
            `${alter} DROP IDENTITY; ` +
            `${alter} DROP NOT NULL; ` +
            `${attach} ` +
            `ELSE ${alter} DROP NOT NULL; END IF; END`
        )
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
    if (index.type === "vector") {
      const vec = index.vector ?? { method: "hnsw", metric: "cosine" };
      const opPrefix = vec.storage === "halfvec" ? "halfvec" : "vector";
      const opclass = `${opPrefix}_${vec.metric}_ops`;
      const withParts: string[] = [];
      if (vec.method === "hnsw") {
        if (vec.m !== undefined) withParts.push(`m = ${vec.m}`);
        if (vec.efConstruction !== undefined)
          withParts.push(`ef_construction = ${vec.efConstruction}`);
      } else if (vec.lists !== undefined) {
        withParts.push(`lists = ${vec.lists}`);
      }
      const withClause =
        withParts.length > 0 ? ` WITH (${withParts.join(", ")})` : "";
      const where = index.where ? ` WHERE ${index.where}` : "";
      const concurrently = context.lowLock === "add" ? " CONCURRENTLY" : "";
      const column = this.escapeIdentifier(index.columns[0]!);
      return `CREATE INDEX${concurrently} ${this.escapeIdentifier(index.name)} ON ${pgQualify(this, tableName)} USING ${vec.method} (${column} ${opclass})${withClause}${where}`;
    }
    if (index.type === "fulltext") {
      const targetTable = this.schemaAtOperation(context)?.tables.find(
        (t) => t.name === tableName
      );
      const colTypes = new Map(
        (targetTable?.columns ?? []).map((c) => [c.name, c.type.toLowerCase()])
      );
      const columnIsTsvector = index.columns.map(
        (c) => colTypes.get(c) === "tsvector"
      );
      let sqlStmt = this.fulltextEngine.migration.createIndex({
        tableRef: pgQualify(this, tableName),
        indexName: index.name,
        columns: index.columns,
        columnIsTsvector,
        language: index.language,
        where: index.where,
        quoteIdentifier: (id) => this.escapeIdentifier(id),
        escapeValue: (val) => this.escapeValue(val),
      });
      if (context.lowLock === "add") {
        sqlStmt = sqlStmt.replace(
          CREATE_INDEX_PREFIX_RE,
          "CREATE INDEX CONCURRENTLY"
        );
      }
      return sqlStmt;
    }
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
    return pgGenerateAcquireLock(this, lockId);
  }

  generateReleaseLock(lockId: number): string | null {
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
    ReadonlyArray<
      EnumDependentCheck & {
        readonly enumName: string;
        readonly columns?: readonly string[];
      }
    >
  > {
    const result = await executeRaw<{
      enumName: string;
      tableName: string;
      name: string;
      definition: string;
      type: string;
      columns?: string | readonly string[] | null;
    }>(ENUM_DEPENDENT_CHECKS_QUERY, [
      pgRequireNamespace(this),
      arrayLiteralText(enumNames),
    ]);
    return result.rows.map(({ type, columns, ...check }) => ({
      ...check,
      values: enumValuesNamed(check.definition, type),
      ...(Array.isArray(columns)
        ? { columns }
        : typeof columns === "string"
          ? {
              columns:
                readArrayLiteralText(columns)?.filter(
                  (c): c is string => c !== null
                ) ?? [],
            }
          : {}),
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
