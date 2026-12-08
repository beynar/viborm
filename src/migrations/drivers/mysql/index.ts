import { MySQLAdapter } from "@adapters/databases/mysql/mysql-adapter";
import { nativeTypeFor } from "@schema/scalars/native-types";
import { idStorageOf } from "@schema/scalars/string/id-domain";
import { encodeMySqlDateTime } from "@validation/primitives/datetime-physical-codec";
import type { IdDomain } from "@validation/primitives/id-codec";
/**
 * MySQL Migration Driver
 *
 * Implements the MigrationDriver interface for MySQL databases.
 * Supports all DDL operations natively with MySQL-specific syntax.
 */

import type { Scalar, ScalarState } from "@schema/scalars";
import { type Sql, sql } from "@sql";
import {
  MigrationError,
  UnsupportedOperationError,
  VibORMErrorCode,
} from "../../../errors";
import { renderQualifiedIdentifier } from "../../../sql/identifiers";
import {
  decimalConversionConstraintName,
  decimalConversionRequired,
  describeDecimalDomain,
  describeDecimalStorageKind,
  mysqlDecimalFitsCheck,
  mysqlDecimalListFitsCheck,
  mysqlDecimalListMarker,
  mysqlDecimalStorageKind,
} from "../../decimal";
import { formatGeneratedColumnMarker } from "../../generated-column";
import type {
  AutoViewCascade,
  AutoViewObject,
  AutoViewStorage,
  ColumnDef,
  DiffOperation,
  ForeignKeyDef,
  SchemaSnapshot,
  TableDef,
  ViewDef,
} from "../../types";

// Regex patterns for spatial type detection
const SPATIAL_TYPE_PATTERNS = [
  /^GEOMETRY\b/,
  /^POINT\b/,
  /^LINESTRING\b/,
  /^POLYGON\b/,
  /^MULTIPOINT\b/,
  /^MULTILINESTRING\b/,
  /^MULTIPOLYGON\b/,
  /^GEOMETRYCOLLECTION\b/,
] as const;

// Regex pattern for extracting base type from column type string
// e.g., "INT UNSIGNED" -> "int", "BIGINT(20)" -> "bigint"
const UNINDEXABLE_ORDINARY_TYPE =
  /^(?:(?:TINY|MEDIUM|LONG)?(?:TEXT|BLOB)|JSON|GEOMETRY|POINT|LINESTRING|POLYGON|MULTI(?:POINT|LINESTRING|POLYGON)|GEOMETRYCOLLECTION)\b/i;
const BASE_TYPE_PATTERN = /[\s(]/;

function classifyDecimalListDescriptorChange(
  source: NonNullable<ColumnDef["decimal"]>,
  target: NonNullable<ColumnDef["decimal"]>
): "same" | "widening" | "narrowing" | "rescaling" {
  if (source.scale !== target.scale) return "rescaling";
  if (source.precision < target.precision) return "widening";
  if (source.precision > target.precision) return "narrowing";
  return "same";
}

import { mysqlStringLiteral } from "../../../adapters/databases/mysql/string-literal";
import {
  autoViewBodyName,
  autoViewObjectName,
} from "../../../schema/view/auto-names";
import {
  RAW_INDEX_MARKER_PREFIX,
  rawIndexMarker,
  refuseRawIndexStatement,
  renderRawIndex,
} from "../../raw-index";
import { readExecutableStatements } from "../../statement-safety";
import type { CatalogRead, CommandNamespaceResolver } from "../../target";
import {
  AUTO_VIEW_PENDING_HASH,
  autoViewObjects,
  declaredViewSql,
  viewMarker,
} from "../../view";
import type {
  AddColumnOperation,
  AddForeignKeyOperation,
  AddPrimaryKeyOperation,
  AddUniqueConstraintOperation,
  AdoptionHazard,
  AlterColumnOperation,
  AlterEnumOperation,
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
import { type CatalogReader, resolveCatalogNamespace } from "./catalog";
import { mysqlControlDialect } from "./control";
import { introspect as introspectMySQL } from "./introspect";
import {
  mysqlAcquireLockStatement,
  mysqlLockAnswer,
  mysqlReleaseLockStatement,
  mysqlSelectTargetStatement,
} from "./pinned-session";
import {
  MYSQL_CAPABILITIES,
  MYSQL_LOCK_TIMEOUT_SECONDS,
  MYSQL_TABLE_COLLATION,
  MYSQL_TABLE_ENGINE,
  mysqlAdoptionHazards,
  mysqlPreflightSchemaRequirements,
  mysqlProveSession,
  mysqlRequireLockScope,
  mysqlUnboundProgramPreamble,
} from "./runtime";
import { runSequentialProgram } from "./sequential-program";
import {
  getMySQLType,
  MYSQL_TYPE_DEFAULTS,
  mysqlEnumType,
} from "./type-mapping";

const MYSQL_POINT_ATTRIBUTE_START = MYSQL_TYPE_DEFAULTS.point.indexOf(" ");
const MYSQL_POINT_BASE_TYPE = MYSQL_TYPE_DEFAULTS.point.slice(
  0,
  MYSQL_POINT_ATTRIBUTE_START
);
const MYSQL_POINT_SRID_ATTRIBUTE = MYSQL_TYPE_DEFAULTS.point.slice(
  MYSQL_POINT_ATTRIBUTE_START + 1
);

/**
 * The storage classes MySQL refuses a literal `DEFAULT` on. Its own error names
 * them: "BLOB, TEXT, GEOMETRY or JSON column can't have a default value"
 * (errno 1101, measured on MySQL 8.4 under `STRICT_TRANS_TABLES`). MySQL 8.0.13
 * gave exactly those four an EXPRESSION default instead — `DEFAULT ('value')` —
 * which is the spelling the JSON decimal-list container already used, so it is
 * the one spelling for all four.
 */
function mysqlRefusesLiteralDefault(columnType: string): boolean {
  const upper = columnType.toUpperCase();
  return (
    upper.includes("TEXT") ||
    upper.includes("BLOB") ||
    upper.includes("JSON") ||
    SPATIAL_TYPE_PATTERNS.some((pattern) => pattern.test(upper))
  );
}

/**
 * A MySQL temporal type, with the fractional-seconds precision it declares.
 */
const MYSQL_TIMESTAMP_TYPE = /^(?:DATETIME|TIMESTAMP)\s*(?:\((\d+)\))?$/i;

/**
 * `CURRENT_TIMESTAMP` as the RESOLVED column type takes it, or `undefined` for
 * a type that takes no such default at all.
 *
 * MySQL requires the expression's precision to AGREE with the column's:
 * `DATETIME(3) DEFAULT CURRENT_TIMESTAMP` is errno 1067, ER_INVALID_DEFAULT
 * (measured on 8.4.11), and `DATETIME(3)` is what `.dateTime()` resolves to
 * unless a native type says otherwise — so a declared `.now()` could not be
 * pushed to MySQL at all. The precision is READ OFF the type this driver just
 * mapped instead of being restated as a constant here, which is the same
 * reason a resolved DATE or TIME carries no database default rather than an
 * expression MySQL refuses.
 */
function mysqlNowExpression(columnType: string): string | undefined {
  const precision = MYSQL_TIMESTAMP_TYPE.exec(columnType.trim());
  if (precision === null) {
    return undefined;
  }
  return precision[1] === undefined
    ? "CURRENT_TIMESTAMP"
    : `CURRENT_TIMESTAMP(${precision[1]})`;
}

/**
 * One column, as MySQL will hold and report it.
 *
 * Both rewrites belong to the same moment — after this, the desired snapshot
 * and the live one are comparable — and both are MySQL facts, not schema
 * decisions: a keyed TEXT column has to carry a key length, and a default on a
 * storage class that refuses a literal is carried as an expression. Leaving
 * the second one to the DDL emitter is what silently DROPPED the declared
 * default: the estate asked for one, the emitter wrote none, and the final
 * push attestation reported the column it did not get.
 */
function finalizeMySQLColumn(column: ColumnDef, keyed: boolean): ColumnDef {
  const type =
    column.type.toUpperCase() === "TEXT" && keyed
      ? "VARCHAR(191)"
      : column.type;
  const spelled =
    column.default !== undefined && mysqlRefusesLiteralDefault(type)
      ? `(${column.default})`
      : column.default;
  return type === column.type && spelled === column.default
    ? column
    : { ...column, type, default: spelled };
}

/** Exact integer storage that can be adopted without inventing a source scale. */
function isMySQLExactIntegerType(type: string): boolean {
  const base = type.trim().toUpperCase().split(BASE_TYPE_PATTERN, 1)[0];
  return base === "INT" || base === "INTEGER" || base === "BIGINT";
}

export class MySQLMigrationDriver
  extends SqlMigrationDriver
  implements CommandNamespaceResolver
{
  readonly dialect = "mysql" as const;

  /** Relative to the database a session selects, as every MySQL artifact is. */
  override viewWriter(): SqlViewWriter {
    return {
      dialect: this.dialect,
      adapter: new MySQLAdapter(),
      columns: this,
    };
  }
  readonly driverName = "mysql";

  /** Its triggers, and a trigger on each parent whose cascade reaches its source. */
  override autoViewObjects(
    view: string,
    storage: AutoViewStorage
  ): AutoViewObject[] {
    return autoViewObjects(
      view,
      storage,
      (storage.cascades ?? []).map(({ table, trigger }) => ({
        kind: "trigger",
        name: trigger,
        table,
      }))
    );
  }

  /**
   * A cascade fires no trigger on MySQL (measured on 8.4: a view kept current
   * by triggers kept the rows of a deleted parent's children). So each
   * foreign key whose deletion reaches the source does its action itself, in
   * a trigger before each delete of its parent: a cascade deletes the
   * children and a `setNull` of the source's column the view reads sets it,
   * which fires their triggers, and the native key then finds nothing to
   * do (measured: a cascade, a `setNull`, two levels). The parent of a
   * cascade is reached in turn. A cascade that comes back to a table it left
   * (a self-reference) is refused: MySQL refuses a trigger that changes a
   * table its statement is changing (error 1442). So is an `onUpdate` that
   * changes a column of the source the view reads: it fires no trigger
   * either, and is rare (the default is `noAction`).
   */
  override autoViewCascades(
    view: string,
    storage: AutoViewStorage,
    tables: readonly TableDef[]
  ): AutoViewCascade[] {
    const refuse = (reason: string): never => {
      throw new UnsupportedOperationError(
        `View '${view}' cannot be kept current by triggers on MySQL: ${reason}.`,
        { meta: { model: view, feature: "auto view", dialect: "mysql" } }
      );
    };
    if (storage.grouped) refuse("aggregated auto views unsupported on MySQL");
    const reads = new Set(storage.reads);
    const keys = (table: string) =>
      tables.find(({ name }) => name === table)?.foreignKeys ?? [];
    for (const key of keys(storage.source)) {
      const read = key.columns.find((column) => reads.has(column));
      if (
        read !== undefined &&
        (key.onUpdate === "cascade" || key.onUpdate === "setNull")
      )
        refuse(
          `FK '${key.name}' on '${storage.source}.${read}' onUpdate "${key.onUpdate}" fires no trigger`
        );
    }
    const parents = new Map<string, AutoViewCascade>();
    const reached = new Set([storage.source]);
    for (const child of reached)
      for (const key of keys(child)) {
        const action = key.onDelete;
        const emulated =
          action === "cascade" ||
          (action === "setNull" &&
            child === storage.source &&
            key.columns.some((column) => reads.has(column)));
        if (!emulated) continue;
        const parent = key.referencedTable;
        let cascade = parents.get(parent);
        if (cascade === undefined) {
          cascade = {
            table: parent,
            trigger: autoViewObjectName(view, `_on_${parent}`),
            children: [],
          };
          parents.set(parent, cascade);
        }
        cascade.children.push({
          table: child,
          columns: key.columns,
          referencedColumns: key.referencedColumns,
          action: action === "cascade" ? "cascade" : "setNull",
        });
        reached.add(parent);
      }
    // A trigger that changes a table its own chain is changing: a cycle of
    // the parents' triggers, a self-reference the shortest.
    const visit = (table: string, path: readonly string[]): void => {
      for (const { table: child } of parents.get(table)?.children ?? []) {
        if (path.includes(child))
          refuse(
            `cascade cycle '${table}' -> '${child}' hits MySQL error 1442 in triggers`
          );
        visit(child, [...path, child]);
      }
    };
    for (const parent of parents.keys()) visit(parent, [parent]);
    return [...parents.values()].sort((a, b) =>
      a.table < b.table ? -1 : Number(a.table > b.table)
    );
  }

  /**
   * The table opens with the pending sentinel marker; {@link autoViewFill}
   * switches its comment to the view's hash only after the initial fill
   * finishes, so an interrupted fill is repaired on the next push.
   */
  protected override autoViewTable(
    table: TableDef,
    _marker: string,
    context: DDLContext
  ): string[] {
    const [create, ...rest] = this.generateCreateTable(
      { type: "createTable", table },
      context
    );
    return [
      `${create} COMMENT=${this.escapeValue(viewMarker(AUTO_VIEW_PENDING_HASH))}`,
      ...rest,
    ];
  }

  /**
   * Three triggers on the source, each `BEGIN`, the marker in a comment,
   * then its statements; then a trigger on each parent of a cascade
   * (`autoViewCascades`). Row-level views read `<view>_viborm_body` directly
   * and upsert without a leading `DELETE` on insert, avoiding REPEATABLE READ
   * gap-lock deadlocks on concurrent inserts into the view's primary key
   * (measured on 8.4: 0 deadlocks across concurrent inserts, mixed writes and
   * hot-row updates). An update runs only when a column the view reads
   * changed (`<=>`), deletes the old key if the primary key moved, upserts
   * `NEW`, and deletes `NEW` only if the body no longer keeps it.
   */
  protected override autoViewKeepers(
    view: ViewDef,
    storage: AutoViewStorage,
    context: DDLContext
  ): string[] {
    const quote = (name: string) => this.escapeIdentifier(name);
    const at = (name: string) => this.tableRef(name, context.destination);
    const table = at(view.name);
    const body = at(autoViewBodyName(view.name));
    const columns = this.autoViewColumns(storage);
    const marker = `/* ${viewMarker(view.hash)} */`;
    const same = (cols: readonly string[]) =>
      cols
        .map((column) => `NEW.${quote(column)} <=> OLD.${quote(column)}`)
        .join(" AND ");
    const match = (ref: "OLD" | "NEW") =>
      storage.key
        .map(
          (column, index) =>
            `${quote(column)} = ${ref}.${quote(storage.sourceKey[index]!)}`
        )
        .join(" AND ");
    const nonKey = storage.columns.filter(
      (column) => !storage.key.includes(column.name)
    );
    const updated =
      nonKey.length > 0
        ? nonKey
            .map(({ name }) => `${quote(name)} = VALUES(${quote(name)})`)
            .join(", ")
        : `${table}.${quote(storage.key[0]!)} = ${table}.${quote(storage.key[0]!)}`;
    const upsert = (ref: "OLD" | "NEW") =>
      `INSERT INTO ${table} (${columns}) SELECT ${columns} FROM ${body} WHERE ${match(ref)} ON DUPLICATE KEY UPDATE ${updated}`;
    const remove = (ref: "OLD" | "NEW") =>
      `DELETE FROM ${table} WHERE ${match(ref)}`;
    const block = (statements: readonly string[], indent: string) =>
      statements.map((statement) => `${indent}${statement};\n`).join("");
    const trigger = (
      name: string,
      timing: string,
      target: string,
      statements: string
    ) =>
      `CREATE TRIGGER ${at(name)} ${timing} ON ${at(target)} FOR EACH ROW BEGIN\n  ${marker}\n${statements}END`;
    return [
      // Install cascade, delete and update triggers before the insert trigger:
      // MySQL commits each CREATE TRIGGER separately, so installing `_i` last
      // ensures no row enters the view before every trigger that maintains it
      // is already active.
      ...(storage.cascades ?? []).map(
        ({ table: parent, trigger: name, children }) =>
          trigger(
            name,
            "BEFORE DELETE",
            parent,
            block(
              children.map(
                ({
                  table: child,
                  columns: cols,
                  referencedColumns,
                  action,
                }) => {
                  const join = cols
                    .map(
                      (column, index) =>
                        `${quote(column)} = OLD.${quote(referencedColumns[index]!)}`
                    )
                    .join(" AND ");
                  return action === "cascade"
                    ? `DELETE FROM ${at(child)} WHERE ${join}`
                    : `UPDATE ${at(child)} SET ${cols.map((column) => `${quote(column)} = NULL`).join(", ")} WHERE ${join}`;
                }
              ),
              "  "
            )
          )
      ),
      trigger(
        autoViewObjectName(view.name, "_d"),
        "AFTER DELETE",
        storage.source,
        block([remove("OLD")], "  ")
      ),
      trigger(
        autoViewObjectName(view.name, "_u"),
        "AFTER UPDATE",
        storage.source,
        [
          `  IF NOT (${same(storage.reads)}) THEN`,
          `    IF NOT (${same(storage.sourceKey)}) THEN`,
          `      ${remove("OLD")};`,
          "    END IF;",
          `    ${upsert("NEW")};`,
          `    IF NOT EXISTS (SELECT 1 FROM ${body} WHERE ${match("NEW")}) THEN`,
          `      ${remove("NEW")};`,
          "    END IF;",
          "  END IF;",
          "",
        ].join("\n")
      ),
      trigger(
        autoViewObjectName(view.name, "_i"),
        "AFTER INSERT",
        storage.source,
        block([upsert("NEW")], "  ")
      ),
    ];
  }

  /**
   * Computed after the triggers, since each DDL statement commits on its own
   * here. `FOR SHARE` holds existing rows while filling, and the duplicate
   * branch is a no-op so a fresher row a concurrent trigger wrote is never
   * overwritten under READ COMMITTED. Only after the fill finishes does
   * `ALTER TABLE … COMMENT=` stamp the view's hash.
   */
  protected override autoViewFill(
    view: ViewDef,
    storage: AutoViewStorage,
    context: DDLContext
  ): string[] {
    const quote = (name: string) => this.escapeIdentifier(name);
    const table = this.tableRef(view.name, context.destination);
    const pk = quote(storage.key[0]!);
    const columns = this.autoViewColumns(storage);
    return [
      `INSERT INTO ${table} (${columns}) SELECT ${columns} FROM (${declaredViewSql(view)} FOR SHARE) AS ${quote("b")} ON DUPLICATE KEY UPDATE ${table}.${pk} = ${table}.${pk}`,
      `ALTER TABLE ${table} COMMENT=${this.escapeValue(viewMarker(view.hash))}`,
    ];
  }

  /** A trigger is named in its database. */
  protected override dropAutoViewObject(
    object: AutoViewObject,
    context: DDLContext
  ): string {
    return object.kind === "trigger"
      ? `DROP TRIGGER IF EXISTS ${this.tableRef(object.name, context.destination)}`
      : super.dropAutoViewObject(object, context);
  }

  readonly capabilities: MigrationCapabilities = MYSQL_CAPABILITIES;
  override readonly controlDialect = mysqlControlDialect;
  override readonly runSequentialProgram = runSequentialProgram;

  override getIrreversibleRollbackReason(
    operation: DiffOperation
  ): string | undefined {
    if (operation.type !== "alterColumn") return undefined;
    const source = operation.from.decimal;
    const target = operation.to.decimal;
    if (
      source === undefined ||
      target === undefined ||
      mysqlDecimalStorageKind(operation.from) !== "list" ||
      mysqlDecimalStorageKind(operation.to) !== "list" ||
      classifyDecimalListDescriptorChange(source, target) !== "narrowing"
    ) {
      return undefined;
    }
    return (
      `MySQL cannot automatically roll back decimal-list widening of "${operation.tableName}"."${operation.columnName}" ` +
      `(${describeDecimalDomain(source)} -> ${describeDecimalDomain(target)}).`
    );
  }

  // ===========================================================================
  // INTROSPECTION
  // ===========================================================================

  /**
   * Reads the live catalog for the database THIS driver is bound to.
   *
   * The namespace travels as an argument rather than being read from the
   * connection, so an ambient default database — a pooled session, a proxy, a
   * URL path nobody re-read — can never decide which estate is introspected.
   */
  override preflightSchemaRequirements(
    snapshots: readonly SchemaSnapshot[],
    executeRaw: CatalogReader
  ): Promise<boolean> {
    return mysqlPreflightSchemaRequirements(this, snapshots, executeRaw);
  }

  introspect(executeRaw: CatalogReader): Promise<SchemaSnapshot> {
    return introspectMySQL(executeRaw, this.namespace, this.target?.tables);
  }

  /**
   * A trigger, a CHECK, an engine other than InnoDB, and a table or column
   * collation other than the one VibORM's CREATE TABLE writes.
   */
  override adoptionHazards(
    tables: readonly string[],
    executeRaw: CatalogReader
  ): Promise<readonly AdoptionHazard[]> {
    return mysqlAdoptionHazards(this, tables, executeRaw);
  }

  // ===========================================================================
  // IDENTIFIER ESCAPING (MySQL uses backticks)
  // ===========================================================================

  /**
   * A string value, spelled the way MySQL reads it back.
   *
   * The base doubles `'` and leaves everything else alone, which is right
   * where a backslash is an ordinary character. MySQL reads it as an escape
   * introducer, so that spelling silently changed the value it carried —
   * `DEFAULT ('a\b')` created a column holding a BACKSPACE, measured. One
   * spelling serves both snapshot producers (`mysqlStringLiteral`).
   */
  override escapeValue(value: string | null | undefined): string {
    return value == null ? "NULL" : mysqlStringLiteral(String(value));
  }

  override escapeIdentifier(name: string): string {
    if (name == null) {
      throw new MigrationError(
        "Cannot escape null or undefined identifier",
        VibORMErrorCode.INVALID_INPUT
      );
    }
    return `\`${String(name).replace(/`/g, "``")}\``;
  }

  /**
   * THE table-position renderer (§5.1).
   *
   * A `"live"` statement names `` `database`.`table` `` so it reaches the bound
   * database whatever the connection's own default is; an `"artifact"`
   * statement names the table relative so ONE generated MySQL estate deploys to
   * `app_dev`, `app_test` and `app_prod` unchanged (§13 rejects embedded
   * database names in stored artifacts).
   *
   * An unbound driver has no database to name, so both destinations render the
   * bare table and unbound MySQL output stays byte-identical (§12.21). The
   * database and the object are quoted SEPARATELY, through the one
   * qualification primitive: handing `database.table` to `escapeIdentifier`
   * would silently produce one identifier naming a table with a dot in it.
   */
  protected override tableRef(
    tableName: string,
    destination: DDLContext["destination"]
  ): string {
    return renderQualifiedIdentifier(
      (name) => this.escapeIdentifier(name),
      destination === "live" ? this.namespace : undefined,
      tableName
    );
  }

  // ===========================================================================
  // TYPE MAPPING
  // ===========================================================================

  /**
   * Only an aggregate a double holds is cast. A `CAST` to an integer or a
   * fixed decimal clamps a value past its range to the range's end, with a
   * warning, in a SELECT whatever the SQL mode (measured on 8.4: a bigint sum
   * past 2^63 read 9223372036854775807). MySQL's own count is a `BIGINT`, and
   * its sum or average of integers or decimals a `DECIMAL` at the column's
   * scale and of a wider range. The view's column is declared as wide as
   * MySQL stores a decimal of that scale (`aggregateScalar`, `s.view`), so
   * its decoder reads every sum the field's rows can add up to; a sum past
   * what the column's scalar holds (a bigint's past 2^63) is refused by that
   * decoder, never read as another number.
   *
   * A double is cast from the aggregate plus a decimal zero. `CAST(AVG(x) AS
   * DOUBLE)` of integers is not one value: the `DECIMAL` average `groupBy`
   * answers (`1.333333333` for 1, 1 and 2) where the grouped rows are
   * materialized, the double quotient (`1.3333333333333333`) where a read's
   * filter on the key is pushed into them (measured on 8.4: `findMany` read
   * the one, `findUnique` the other). A `DECIMAL` plus `0.0` is that
   * `DECIMAL`, whichever way it is read; a double plus `0.0` is the double,
   * and one past the double range is still refused.
   */
  override viewCast(expression: Sql, scalar: Scalar): Sql {
    return scalar["~"].state.type === "number"
      ? super.viewCast(sql`(${expression} + 0.0)`, scalar)
      : expression;
  }

  mapScalarType(
    scalar: Scalar,
    scalarState: ScalarState,
    idDomain?: IdDomain
  ): string {
    const declaration = scalar["~"].nativeType;

    // See the PostgreSQL driver: one storage owner, override included.
    const idStorage =
      idDomain === undefined || scalarState.array === true
        ? undefined
        : idStorageOf(idDomain, declaration, "mysql");
    if (idStorage) return idStorage.columnType;

    // MySQL has no native list type. A native declaration can describe one
    // scalar member only; every list keeps the JSON container below.
    const nativeType = nativeTypeFor(declaration, "mysql");
    if (nativeType && !scalarState.array) {
      return nativeType.type;
    }

    // Use centralized type mapping
    return getMySQLType({
      type: scalarState.type,
      array: scalarState.array,
      decimal: scalarState.decimal,
    });
  }

  override getDefaultExpression(
    scalar: Scalar,
    scalarState: ScalarState
  ): string | undefined {
    const literal =
      scalarState.type === "datetime" &&
      !scalarState.array &&
      scalarState.hasDefault &&
      !scalarState.autoGenerate
        ? this.literalDefaultValue(scalarState)
        : undefined;
    if (
      scalarState.type === "datetime" &&
      !scalarState.array &&
      scalarState.hasDefault &&
      !scalarState.autoGenerate &&
      typeof literal === "string"
    )
      return this.escapeValue(encodeMySqlDateTime(literal));
    // information_schema.COLUMNS reports both an omitted default and an
    // explicit DEFAULT NULL as catalog NULL. They have the same behavior for a
    // nullable column, so serialize the one representation MySQL can read back
    // instead of manufacturing an alterColumn on every later push.
    if (scalarState.hasDefault && scalarState.default === null) {
      return undefined;
    }
    // `now` is the one generator MySQL spells natively, and it is spelled from
    // the RESOLVED column type, so it is answered here — where that type is —
    // rather than by the generator hook, which is handed the declaration only.
    // (`uuid` stays application-level: MySQL 8 has `UUID()`, but not as a
    // column default.)
    if (scalarState.autoGenerate?.kind === "now") {
      return mysqlNowExpression(this.mapScalarType(scalar, scalarState));
    }
    return super.getDefaultExpression(scalar, scalarState);
  }

  /**
   * TWO canonicalizations, both required before the differ compares anything.
   *
   * 1. MySQL cannot index TEXT columns without an explicit key length.
   *    Rewrite TEXT columns that participate in the primary key, a unique
   *    constraint, an index, or a foreign key to VARCHAR(191) (Prisma's
   *    default: 191 * 4 bytes fits the 767-byte InnoDB key limit).
   *
   * 2. MySQL HAS ONE UNIQUE NAMESPACE. A `UNIQUE` constraint and a unique
   *    index are the same object: `information_schema.TABLE_CONSTRAINTS`
   *    reports it as a UNIQUE constraint and `information_schema.STATISTICS`
   *    reports its backing index, so introspection sees ONE database object
   *    under TWO buckets. Whichever bucket the desired schema did not use then
   *    looks like a stray object and the differ plans a drop for it — measured
   *    on docker MySQL 8 as a spurious `dropIndex` for every declared unique
   *    CONSTRAINT and a spurious `dropUniqueConstraint` for every declared
   *    unique INDEX, on every push, forever.
   *
   *    So MySQL picks ONE bucket and both sides speak it: every unique becomes
   *    a unique INDEX here, and introspection (`introspect.ts`) files uniques
   *    only under `indexes` to match. Indexes are the right survivor because
   *    they carry the strictly larger vocabulary — a unique index can express
   *    a unique constraint, not the reverse.
   *
   *    Existing databases need no migration: the object already exists under
   *    the name the desired side now spells as an index, so the two sides
   *    simply agree. `generateCreateTable` emits nothing for the (now empty)
   *    unique-constraint bucket and the index bucket is created as usual.
   */
  override finalizeTable(table: TableDef): TableDef {
    // A raw index is its author's text: its columns are not keyed for it (a
    // prefix or an expression may be what it indexes), nor is it a key.
    const keyedColumns = new Set<string>([
      ...(table.primaryKey?.columns ?? []),
      ...table.uniqueConstraints.flatMap((uq) => uq.columns),
      ...table.indexes.flatMap((index) => (index.raw ? [] : index.columns)),
      ...table.foreignKeys.flatMap((fk) => fk.columns),
    ]);

    const declaredIndexNames = new Set(
      table.indexes.map((index) => index.name)
    );
    const uniquesAsIndexes = table.uniqueConstraints
      // A name already spelled as an index is the SAME object; keeping both
      // would put two entries under one name into the snapshot.
      .filter((unique) => !declaredIndexNames.has(unique.name))
      .map((unique) => ({
        name: unique.name,
        columns: unique.columns,
        unique: true,
      }));

    const finalized: TableDef = {
      ...table,
      primaryKey: table.primaryKey
        ? { ...table.primaryKey, name: "PRIMARY" }
        : undefined,
      columns: table.columns.map((column) =>
        finalizeMySQLColumn(column, keyedColumns.has(column.name))
      ),
      indexes: [
        ...table.indexes.map((index) =>
          index.type === "fulltext" && index.language !== undefined
            ? { ...index, language: undefined }
            : index
        ),
        ...uniquesAsIndexes,
      ],
      uniqueConstraints: [],
    };
    const ordinary = finalized.indexes.filter(
      (index) => !(index.raw || (index.type && index.type !== "btree"))
    );
    const keys = [
      { name: "PRIMARY", columns: finalized.primaryKey?.columns ?? [] },
      ...ordinary.map((index) => ({
        name: index.name,
        columns: index.columns,
      })),
      ...finalized.foreignKeys.map((key) => ({
        name: key.name,
        columns: key.columns,
      })),
    ];
    for (const { name, columns } of keys) {
      for (const nameOfColumn of columns) {
        const column = finalized.columns.find(
          (column) => column.name === nameOfColumn
        );
        if (column && UNINDEXABLE_ORDINARY_TYPE.test(column.type)) {
          throw new MigrationError(
            `MySQL key "${table.name}.${name}" cannot directly index ${column.type} column "${column.name}".`,
            VibORMErrorCode.FEATURE_NOT_SUPPORTED,
            { meta: { table: table.name, column: column.name } }
          );
        }
      }
    }
    const increments = finalized.columns.filter(
      (column) => column.autoIncrement
    );
    if (
      increments.length > 1 ||
      increments.some(
        (column) =>
          finalized.primaryKey?.columns[0] !== column.name &&
          !ordinary.some(
            (index) => index.columns[0] === column.name && !index.where
          ) &&
          !finalized.foreignKeys.some((key) => key.columns[0] === column.name)
      )
    ) {
      throw new MigrationError(
        `MySQL table "${table.name}" allows at most one AUTO_INCREMENT column, first in an ordinary key.`,
        VibORMErrorCode.INVALID_INPUT,
        { meta: { table: table.name } }
      );
    }
    return finalized;
  }

  /**
   * MySQL uses 1/0 for boolean values (TINYINT(1)).
   */
  protected override formatBooleanDefault(value: boolean): string {
    return value ? "1" : "0";
  }

  /**
   * MySQL enum values are part of the column definition.
   * Returns ENUM('val1', 'val2', ...) syntax.
   */
  getEnumColumnType(
    _tableName: string,
    _columnName: string,
    values: string[]
  ): string {
    return mysqlEnumType(values);
  }

  // ===========================================================================
  // HELPER METHODS
  // ===========================================================================

  /**
   * MySQL integer types that support AUTO_INCREMENT.
   * Includes variations with UNSIGNED modifier.
   */
  private static readonly AUTO_INCREMENT_TYPES = new Set([
    "tinyint",
    "smallint",
    "mediumint",
    "int",
    "integer",
    "bigint",
  ]);

  /**
   * Validates that a column type is compatible with AUTO_INCREMENT.
   * Returns true if valid, throws MigrationError if invalid.
   */
  private validateAutoIncrementType(column: ColumnDef): void {
    // Extract base type (e.g., "INT UNSIGNED" -> "int", "BIGINT(20)" -> "bigint")
    const baseType = column.type.toLowerCase().split(BASE_TYPE_PATTERN)[0]!;

    if (!MySQLMigrationDriver.AUTO_INCREMENT_TYPES.has(baseType)) {
      throw new MigrationError(
        `MySQL AUTO_INCREMENT requires an integer type; column "${column.name}" has "${column.type}".`,
        VibORMErrorCode.INVALID_INPUT,
        {
          meta: { column: column.name, type: column.type, autoIncrement: true },
        }
      );
    }
  }

  /**
   * Generates a column definition string for MySQL.
   */
  protected override generateColumnDef(
    column: ColumnDef,
    _context: DDLContext
  ): string {
    const parts: string[] = [this.escapeIdentifier(column.name)];
    const isGeoPoint = column.type.toUpperCase() === MYSQL_TYPE_DEFAULTS.point;

    // Handle auto-increment (MySQL uses AUTO_INCREMENT keyword)
    if (column.autoIncrement) {
      // Validate that the column type supports AUTO_INCREMENT
      this.validateAutoIncrementType(column);
      // Preserve the original type (including modifiers like UNSIGNED)
      parts.push(column.type);
      parts.push("AUTO_INCREMENT");
    } else {
      parts.push(isGeoPoint ? MYSQL_POINT_BASE_TYPE : column.type);
    }

    if (column.generated) {
      if (!column.generated.expression) {
        throw new MigrationError(
          `Generated column "${column.name}" has no SQL expression to emit.`,
          VibORMErrorCode.MIGRATION_INVALID_STATE,
          { meta: { column: column.name } }
        );
      }
      parts.push(
        `GENERATED ALWAYS AS (${column.generated.expression}) ${column.generated.stored ? "STORED" : "VIRTUAL"}`
      );
    }

    // NOT NULL constraint
    if (!column.nullable) {
      parts.push("NOT NULL");
    }

    // MySQL's grammar places the SRID attribute after nullability:
    // `POINT NOT NULL SRID 4326`, not `POINT SRID 4326 NOT NULL`.
    if (isGeoPoint) {
      parts.push(MYSQL_POINT_SRID_ATTRIBUTE);
    }

    // DEFAULT clause (an auto-increment or generated column has no default to spell).
    // `finalizeMySQLColumn` already spelled a default whose storage class
    // refuses a literal as MySQL's expression default, so every default that
    // reaches here is one MySQL can take.
    if (
      column.default !== undefined &&
      !column.autoIncrement &&
      !column.generated
    ) {
      parts.push(`DEFAULT ${column.default}`);
    }

    if (column.generated) {
      parts.push(
        `COMMENT ${this.escapeValue(formatGeneratedColumnMarker(column.generated))}`
      );
    } else if (column.decimal && mysqlDecimalStorageKind(column) === "list") {
      parts.push(
        `COMMENT ${this.escapeValue(mysqlDecimalListMarker(column.decimal))}`
      );
    }

    return parts.join(" ");
  }

  // ===========================================================================
  // DDL GENERATION - Table Operations
  // ===========================================================================

  generateCreateTable(
    op: CreateTableOperation,
    context: DDLContext
  ): readonly string[] {
    const { table } = op;
    const columnDefs = table.columns.map((col) =>
      this.generateColumnDef(col, context)
    );

    const increment = table.columns.find((column) => column.autoIncrement);
    const inlineIndex =
      increment && table.primaryKey?.columns[0] !== increment.name
        ? table.indexes.find(
            (index) =>
              (!index.type || index.type === "btree") &&
              !index.where &&
              !index.raw &&
              index.columns[0] === increment.name
          )
        : undefined;
    if (inlineIndex)
      columnDefs.push(
        `${inlineIndex.unique ? "UNIQUE " : ""}KEY ${this.escapeIdentifier(inlineIndex.name)} (${inlineIndex.columns.map((column) => this.escapeIdentifier(column)).join(", ")})`
      );

    // Primary key
    if (table.primaryKey) {
      const pkCols = table.primaryKey.columns
        .map((c) => this.escapeIdentifier(c))
        .join(", ");
      columnDefs.push(`PRIMARY KEY (${pkCols})`);
    }

    // Unique constraints
    for (const uq of table.uniqueConstraints) {
      const uqCols = uq.columns.map((c) => this.escapeIdentifier(c)).join(", ");
      columnDefs.push(
        `CONSTRAINT ${this.escapeIdentifier(uq.name)} UNIQUE (${uqCols})`
      );
    }

    // Foreign keys (inline in CREATE TABLE for MySQL)
    for (const fk of table.foreignKeys) {
      columnDefs.push(this.foreignKeyClause(fk, context));
    }

    const sql = `CREATE TABLE ${this.tableRef(table.name, context.destination)} (\n  ${columnDefs.join(",\n  ")}\n) ENGINE=${MYSQL_TABLE_ENGINE} DEFAULT CHARSET=utf8mb4 COLLATE=${MYSQL_TABLE_COLLATION}`;

    const statements = [sql];

    // Indexes are created separately
    for (const idx of table.indexes) {
      if (idx === inlineIndex) continue;
      statements.push(
        this.renderCreateIndex(
          {
            type: "createIndex",
            tableName: table.name,
            index: idx,
          },
          context
        )
      );
    }

    return statements;
  }

  generateDropTable(op: DropTableOperation, context: DDLContext): string {
    // MySQL doesn't have CASCADE for DROP TABLE in the same way
    // Foreign key checks need to be disabled or FKs dropped first
    return `DROP TABLE IF EXISTS ${this.tableRef(op.tableName, context.destination)}`;
  }

  generateRenameTable(op: RenameTableOperation, context: DDLContext): string {
    // BOTH sides carry the database (§5.1): `RENAME TABLE a TO b` names two
    // independent tables, and an unqualified destination would move the table
    // into the connection's default database instead of renaming it in place.
    return `RENAME TABLE ${this.tableRef(op.from, context.destination)} TO ${this.tableRef(op.to, context.destination)}`;
  }

  // An index or unique (one object here) is renamed in place. A foreign key
  // cannot be: it is dropped and added under its new name in the same
  // statement, so the key is never absent.
  protected override renameDerivedNames(
    owner: string,
    renames: ReadonlyMap<string, DerivedRename>,
    table: TableDef,
    context: DDLContext
  ): string[] {
    const clauses = [...renames].map(([from, { to }]) => {
      const key = table.foreignKeys.find((item) => item.name === from);
      return key
        ? `DROP FOREIGN KEY ${this.escapeIdentifier(from)}, ADD ${this.foreignKeyClause({ ...key, name: to }, context)}`
        : `RENAME INDEX ${this.escapeIdentifier(from)} TO ${this.escapeIdentifier(to)}`;
    });
    return [
      `ALTER TABLE ${this.tableRef(owner, context.destination)} ${clauses.join(", ")}`,
    ];
  }

  // ===========================================================================
  // DDL GENERATION - Column Operations
  // ===========================================================================

  /**
   * Single owner of MySQL's `AUTO_INCREMENT` + `PRIMARY KEY` operation
   * coalescing for one table across a migration batch (ER_WRONG_AUTO_KEY 1075
   * and `sql_require_primary_key`). Returns the exact statement override for
   * `current`, or `undefined` when `current` emits normally.
   */
  private mysqlPkRewriteFor(
    tableName: string,
    current:
      | AddColumnOperation
      | AlterColumnOperation
      | DropColumnOperation
      | AddPrimaryKeyOperation
      | DropPrimaryKeyOperation
      | AddUniqueConstraintOperation
      | CreateIndexOperation,
    context: DDLContext
  ): readonly string[] | undefined {
    const preceding = context.precedingOperations ?? [];
    const following = context.followingOperations ?? [];
    if (
      preceding.length === 0 &&
      following.length === 0 &&
      current.type !== "dropPrimaryKey"
    )
      return undefined;
    const ops: DiffOperation[] = [...preceding, current, ...following];
    const currentIndex = preceding.length;

    let dropPkIdx: number | undefined;
    let addPkIdx: number | undefined;
    let addAutoIdx: number | undefined;
    let alterAutoOnIdx: number | undefined;
    let alterAutoOffIdx: number | undefined;
    const droppedCols = new Map<string, number>();
    const droppedKeys = new Set<string>();
    const renamedCols = new Map<string, string>();

    for (let i = 0; i < ops.length; i += 1) {
      const op = ops[i]!;
      if (op.type === "dropPrimaryKey" && op.tableName === tableName) {
        dropPkIdx = i;
      } else if (op.type === "addPrimaryKey" && op.tableName === tableName) {
        addPkIdx = i;
      } else if (
        op.type === "addColumn" &&
        op.tableName === tableName &&
        op.column.autoIncrement
      ) {
        addAutoIdx = i;
      } else if (
        op.type === "alterColumn" &&
        op.tableName === tableName &&
        !op.from.generated &&
        !op.to.generated
      ) {
        if (op.from.name !== op.to.name) {
          renamedCols.set(op.from.name, op.to.name);
        }
        if (!op.from.autoIncrement && op.to.autoIncrement) alterAutoOnIdx = i;
        else if (op.from.autoIncrement && !op.to.autoIncrement)
          alterAutoOffIdx = i;
      } else if (op.type === "dropColumn" && op.tableName === tableName) {
        droppedCols.set(op.columnName, i);
      } else if (op.type === "renameColumn" && op.tableName === tableName) {
        renamedCols.set(op.from, op.to);
      } else if (op.type === "dropIndex" && op.tableName === tableName) {
        droppedKeys.add(op.indexName);
      } else if (
        op.type === "dropUniqueConstraint" &&
        op.tableName === tableName
      ) {
        droppedKeys.add(op.constraintName);
      }
    }

    let autoColBeforeDrop: ColumnDef | undefined;
    let coveredByOtherKey = false;
    const oldPkCols = new Set<string>();
    const existingColsBeforeDrop = new Set<string>();
    const existingKeyNames = new Set<string>();
    if (dropPkIdx !== undefined) {
      const table = this.schemaAtOperation({
        ...context,
        precedingOperations: ops.slice(0, dropPkIdx),
      })?.tables.find((item) => item.name === tableName);
      if (table) {
        for (const col of table.columns) existingColsBeforeDrop.add(col.name);
        for (const u of table.uniqueConstraints) existingKeyNames.add(u.name);
        for (const idx of table.indexes) existingKeyNames.add(idx.name);
      }
      if (table?.primaryKey) {
        for (const col of table.primaryKey.columns) oldPkCols.add(col);
        autoColBeforeDrop = table.columns.find(
          (col) => col.autoIncrement && oldPkCols.has(col.name)
        );
        if (autoColBeforeDrop) {
          const colName = autoColBeforeDrop.name;
          const droppedAfter = (afterIdx: number, name: string): boolean => {
            for (let j = afterIdx + 1; j < ops.length; j += 1) {
              const later = ops[j]!;
              if (
                (later.type === "dropIndex" &&
                  later.tableName === tableName &&
                  later.indexName === name) ||
                (later.type === "dropUniqueConstraint" &&
                  later.tableName === tableName &&
                  later.constraintName === name)
              ) {
                return true;
              }
            }
            return false;
          };
          coveredByOtherKey =
            table.uniqueConstraints.some(
              (u) => u.columns[0] === colName && !droppedKeys.has(u.name)
            ) ||
            table.indexes.some(
              (idx) => idx.columns[0] === colName && !droppedKeys.has(idx.name)
            ) ||
            ops.slice(0, dropPkIdx).some((prior, priorIdx) => {
              if (
                prior.type === "addUniqueConstraint" &&
                prior.tableName === tableName
              ) {
                existingKeyNames.add(prior.constraint.name);
                return (
                  prior.constraint.columns[0] === colName &&
                  !droppedAfter(priorIdx, prior.constraint.name)
                );
              }
              if (
                prior.type === "createIndex" &&
                prior.tableName === tableName
              ) {
                existingKeyNames.add(prior.index.name);
                return (
                  !prior.index.raw &&
                  prior.index.type !== "fulltext" &&
                  prior.index.type !== "spatial" &&
                  prior.index.columns[0] === colName &&
                  !droppedAfter(priorIdx, prior.index.name)
                );
              }
              return false;
            });
        }
      }
    }

    const dropAutoColIdx = autoColBeforeDrop
      ? droppedCols.get(autoColBeforeDrop.name)
      : undefined;
    const coalesceAutoOffWithDropPk =
      dropPkIdx !== undefined &&
      dropAutoColIdx === undefined &&
      autoColBeforeDrop !== undefined &&
      alterAutoOffIdx !== undefined &&
      (ops[alterAutoOffIdx] as AlterColumnOperation).columnName ===
        autoColBeforeDrop.name;

    const addPkOp =
      addPkIdx !== undefined
        ? (ops[addPkIdx] as AddPrimaryKeyOperation)
        : undefined;
    const addPkLead = addPkOp?.primaryKey.columns[0];
    const deferAddAuto =
      addPkOp !== undefined &&
      addAutoIdx !== undefined &&
      (ops[addAutoIdx] as AddColumnOperation).column.name === addPkLead;
    const deferAlterAutoOn =
      addPkOp !== undefined &&
      alterAutoOnIdx !== undefined &&
      (ops[alterAutoOnIdx] as AlterColumnOperation).to.name === addPkLead;

    const finalAutoColName = autoColBeforeDrop
      ? (renamedCols.get(autoColBeforeDrop.name) ?? autoColBeforeDrop.name)
      : undefined;
    const betweenDropAndAdd =
      dropPkIdx !== undefined && addPkIdx !== undefined && addPkIdx > dropPkIdx
        ? ops
            .map((op, index) => ({ op, index }))
            .slice(dropPkIdx + 1, addPkIdx)
            .filter(
              ({ index }) =>
                !(
                  (deferAddAuto && index === addAutoIdx) ||
                  (deferAlterAutoOn && index === alterAutoOnIdx)
                )
            )
            .map(({ op }) => op)
        : [];
    const intermediateTouchesOldPk = betweenDropAndAdd.some(
      (op) =>
        (op.type === "dropColumn" &&
          op.tableName === tableName &&
          oldPkCols.has(op.columnName)) ||
        (op.type === "renameColumn" &&
          op.tableName === tableName &&
          oldPkCols.has(op.from)) ||
        (op.type === "alterColumn" &&
          op.tableName === tableName &&
          oldPkCols.has(op.columnName))
    );
    const betweenTouchedCols = new Set<string>();
    for (const op of betweenDropAndAdd) {
      if (
        (op.type === "dropColumn" || op.type === "alterColumn") &&
        op.tableName === tableName
      ) {
        betweenTouchedCols.add(op.columnName);
      } else if (op.type === "renameColumn" && op.tableName === tableName) {
        betweenTouchedCols.add(op.from);
        betweenTouchedCols.add(op.to);
      }
    }
    const needsAutoPreserve =
      dropPkIdx !== undefined &&
      dropAutoColIdx === undefined &&
      !coalesceAutoOffWithDropPk &&
      autoColBeforeDrop !== undefined &&
      !coveredByOtherKey;
    const needsAtomicAutoPkReplace =
      needsAutoPreserve &&
      autoColBeforeDrop !== undefined &&
      addPkOp !== undefined &&
      addPkLead === finalAutoColName &&
      finalAutoColName === autoColBeforeDrop.name;
    const atomicAutoPromotion =
      !needsAutoPreserve &&
      dropPkIdx !== undefined &&
      addPkOp !== undefined &&
      dropAutoColIdx === undefined &&
      !coalesceAutoOffWithDropPk &&
      (deferAddAuto || deferAlterAutoOn);
    const canEarlyAutoPromotion =
      atomicAutoPromotion &&
      intermediateTouchesOldPk &&
      addPkOp.primaryKey.columns.every((c) => {
        if (
          deferAddAuto &&
          addAutoIdx !== undefined &&
          (ops[addAutoIdx] as AddColumnOperation).column.name === c
        ) {
          return !(existingColsBeforeDrop.has(c) || betweenTouchedCols.has(c));
        }
        if (
          deferAlterAutoOn &&
          alterAutoOnIdx !== undefined &&
          (ops[alterAutoOnIdx] as AlterColumnOperation).to.name === c
        ) {
          const alterOp = ops[alterAutoOnIdx] as AlterColumnOperation;
          return (
            existingColsBeforeDrop.has(alterOp.columnName) &&
            !betweenTouchedCols.has(alterOp.columnName) &&
            (alterOp.columnName === c ||
              !(existingColsBeforeDrop.has(c) || betweenTouchedCols.has(c)))
          );
        }
        return existingColsBeforeDrop.has(c) && !betweenTouchedCols.has(c);
      });
    // When an intermediate op drops/alters/renames another column of the old PK
    // (e.g. PK(id AUTO_INCREMENT, b) -> PK(id) + b nullable, or PK(code) ->
    // drop code + add AUTO_INCREMENT PK(id)) and the new PK columns are ready,
    // swap the PK atomically at dropPkIdx so sql_require_primary_key=ON holds.
    const earlyReplacePk =
      (needsAtomicAutoPkReplace &&
        intermediateTouchesOldPk &&
        !deferAddAuto &&
        !deferAlterAutoOn &&
        addPkOp.primaryKey.columns.every((c) =>
          existingColsBeforeDrop.has(c)
        )) ||
      canEarlyAutoPromotion;
    const deferDropPk =
      (needsAtomicAutoPkReplace || atomicAutoPromotion) &&
      !intermediateTouchesOldPk &&
      !earlyReplacePk;

    // General AUTO_INCREMENT preservation: if neither early nor deferred atomic
    // PK replacement applies (e.g. PK(id) -> UNIQUE(id), PK(id) -> INDEX(id),
    // PK(id) -> PK(uid)+UNIQUE(id), or PK(id,b) -> PK(id,c) + add c + drop b),
    // bridge the gap with a temporary non-unique KEY on `autoColBeforeDrop` and
    // drop it as soon as the new leading key is created. Never strip AUTO_INCREMENT.
    let tempKeyDropAt: number | undefined;
    let tempKeyName: string | undefined;
    if (
      needsAutoPreserve &&
      autoColBeforeDrop !== undefined &&
      !earlyReplacePk &&
      !deferDropPk &&
      dropPkIdx !== undefined &&
      finalAutoColName !== undefined
    ) {
      for (let i = dropPkIdx + 1; i < ops.length; i += 1) {
        const op = ops[i]!;
        if (
          (op.type === "addPrimaryKey" &&
            op.tableName === tableName &&
            op.primaryKey.columns[0] === finalAutoColName) ||
          (op.type === "addUniqueConstraint" &&
            op.tableName === tableName &&
            op.constraint.columns[0] === finalAutoColName) ||
          (op.type === "createIndex" &&
            op.tableName === tableName &&
            !op.index.raw &&
            op.index.type !== "fulltext" &&
            op.index.type !== "spatial" &&
            op.index.columns[0] === finalAutoColName)
        ) {
          tempKeyDropAt = i;
          const base = `__viborm_ai_${autoColBeforeDrop.name.slice(0, 48)}`;
          let candidate = base;
          for (let n = 2; existingKeyNames.has(candidate); n += 1) {
            candidate = `${base}_${n}`;
          }
          tempKeyName = candidate;
          break;
        }
      }
    }

    const tableRef = this.tableRef(tableName, context.destination);

    if (currentIndex === dropPkIdx) {
      if (dropAutoColIdx !== undefined && autoColBeforeDrop) {
        return [
          `ALTER TABLE ${tableRef} DROP PRIMARY KEY, DROP COLUMN ${this.escapeIdentifier(autoColBeforeDrop.name)}`,
        ];
      }
      if (earlyReplacePk && addPkOp) {
        const clauses: string[] = ["DROP PRIMARY KEY"];
        if (canEarlyAutoPromotion && deferAddAuto && addAutoIdx !== undefined) {
          const addOp = ops[addAutoIdx] as AddColumnOperation;
          clauses.push(
            `ADD COLUMN ${this.generateColumnDef(addOp.column, context)}`
          );
        }
        if (
          canEarlyAutoPromotion &&
          deferAlterAutoOn &&
          alterAutoOnIdx !== undefined
        ) {
          const alterOp = ops[alterAutoOnIdx] as AlterColumnOperation;
          const colDef = this.generateColumnDef(alterOp.to, context);
          clauses.push(
            alterOp.columnName === alterOp.to.name
              ? `MODIFY COLUMN ${colDef}`
              : `CHANGE COLUMN ${this.escapeIdentifier(alterOp.columnName)} ${colDef}`
          );
        }
        const cols = addPkOp.primaryKey.columns
          .map((c) => this.escapeIdentifier(c))
          .join(", ");
        clauses.push(`ADD PRIMARY KEY (${cols})`);
        return [`ALTER TABLE ${tableRef} ${clauses.join(", ")}`];
      }
      if (deferDropPk) return [];
      if (coalesceAutoOffWithDropPk && alterAutoOffIdx !== undefined) {
        const alterOp = ops[alterAutoOffIdx] as AlterColumnOperation;
        const colDef = this.generateColumnDef(alterOp.to, context);
        const modify =
          alterOp.columnName === alterOp.to.name
            ? `MODIFY COLUMN ${colDef}`
            : `CHANGE COLUMN ${this.escapeIdentifier(alterOp.columnName)} ${colDef}`;
        return [`ALTER TABLE ${tableRef} ${modify}, DROP PRIMARY KEY`];
      }
      if (tempKeyName && autoColBeforeDrop) {
        return [
          `ALTER TABLE ${tableRef} ADD KEY ${this.escapeIdentifier(tempKeyName)} (${this.escapeIdentifier(autoColBeforeDrop.name)}), DROP PRIMARY KEY`,
        ];
      }
      if (needsAutoPreserve && autoColBeforeDrop) {
        throw new MigrationError(
          `Cannot drop PRIMARY KEY on MySQL table "${tableName}" while AUTO_INCREMENT column "${autoColBeforeDrop.name}" has no surviving or replacement leading key.`,
          VibORMErrorCode.MIGRATION_INVALID_STATE
        );
      }
      return undefined;
    }

    if (dropAutoColIdx !== undefined && currentIndex === dropAutoColIdx) {
      return [];
    }
    if (coalesceAutoOffWithDropPk && currentIndex === alterAutoOffIdx) {
      return [];
    }
    if (deferAddAuto && currentIndex === addAutoIdx) {
      return [];
    }
    if (deferAlterAutoOn && currentIndex === alterAutoOnIdx) {
      return [];
    }
    if (earlyReplacePk && currentIndex === addPkIdx) {
      return [];
    }

    if (
      currentIndex === addPkIdx &&
      addPkOp &&
      (deferDropPk ||
        deferAddAuto ||
        deferAlterAutoOn ||
        tempKeyDropAt === addPkIdx)
    ) {
      const clauses: string[] = [];
      if (deferDropPk) clauses.push("DROP PRIMARY KEY");
      if (deferAddAuto && addAutoIdx !== undefined) {
        const addOp = ops[addAutoIdx] as AddColumnOperation;
        clauses.push(
          `ADD COLUMN ${this.generateColumnDef(addOp.column, context)}`
        );
      }
      if (deferAlterAutoOn && alterAutoOnIdx !== undefined) {
        const alterOp = ops[alterAutoOnIdx] as AlterColumnOperation;
        const colDef = this.generateColumnDef(alterOp.to, context);
        clauses.push(
          alterOp.columnName === alterOp.to.name
            ? `MODIFY COLUMN ${colDef}`
            : `CHANGE COLUMN ${this.escapeIdentifier(alterOp.columnName)} ${colDef}`
        );
      }
      const cols = addPkOp.primaryKey.columns
        .map((c) => this.escapeIdentifier(c))
        .join(", ");
      clauses.push(`ADD PRIMARY KEY (${cols})`);
      if (tempKeyDropAt === addPkIdx && tempKeyName) {
        clauses.push(`DROP KEY ${this.escapeIdentifier(tempKeyName)}`);
      }
      return [`ALTER TABLE ${tableRef} ${clauses.join(", ")}`];
    }

    if (
      tempKeyDropAt !== undefined &&
      tempKeyName &&
      currentIndex === tempKeyDropAt
    ) {
      if (current.type === "addUniqueConstraint") {
        const cols = current.constraint.columns
          .map((c) => this.escapeIdentifier(c))
          .join(", ");
        return [
          `ALTER TABLE ${tableRef} ADD CONSTRAINT ${this.escapeIdentifier(current.constraint.name)} UNIQUE (${cols}), DROP KEY ${this.escapeIdentifier(tempKeyName)}`,
        ];
      }
      if (current.type === "createIndex") {
        return [
          this.renderCreateIndex(current, context),
          `ALTER TABLE ${tableRef} DROP KEY ${this.escapeIdentifier(tempKeyName)}`,
        ];
      }
    }

    return undefined;
  }

  generateAddColumn(
    op: AddColumnOperation,
    context: DDLContext
  ): string | readonly string[] {
    const rewritten = this.mysqlPkRewriteFor(op.tableName, op, context);
    if (rewritten !== undefined) return rewritten;
    const colDef = this.generateColumnDef(op.column, context);
    return `ALTER TABLE ${this.tableRef(op.tableName, context.destination)} ADD COLUMN ${colDef}`;
  }

  generateDropColumn(
    op: DropColumnOperation,
    context: DDLContext
  ): string | readonly string[] {
    const rewritten = this.mysqlPkRewriteFor(op.tableName, op, context);
    if (rewritten !== undefined) return rewritten;
    return `ALTER TABLE ${this.tableRef(op.tableName, context.destination)} DROP COLUMN ${this.escapeIdentifier(op.columnName)}`;
  }

  generateRenameColumn(
    op: RenameColumnOperation,
    context: DDLContext
  ): string[] {
    // MySQL 8.0+ supports RENAME COLUMN. Column names stay ONE identifier —
    // only the table position carries the database (§5.1).
    return [
      `ALTER TABLE ${this.tableRef(op.tableName, context.destination)} RENAME COLUMN ${this.escapeIdentifier(op.from)} TO ${this.escapeIdentifier(op.to)}`,
      // An index's comment is changed only by re-creating it.
      ...this.rawIndexesRenamedBy(op, context).flatMap((index) => [
        this.generateDropIndex(
          { type: "dropIndex", tableName: op.tableName, indexName: index.name },
          context
        ),
        this.renderCreateIndex(
          { type: "createIndex", tableName: op.tableName, index },
          context
        ),
      ]),
    ];
  }

  generateAlterColumn(
    op: AlterColumnOperation,
    context: DDLContext
  ): readonly string[] {
    const rewritten = this.mysqlPkRewriteFor(op.tableName, op, context);
    if (rewritten !== undefined) return rewritten;
    const { tableName, columnName, from, to } = op;
    const table = this.tableRef(tableName, context.destination);

    // Build the new column definition
    const colDef = this.generateColumnDef(to, context);

    const generatedChanged =
      Boolean(from.generated) !== Boolean(to.generated) ||
      (from.generated !== undefined &&
        to.generated !== undefined &&
        (from.generated.stored !== to.generated.stored ||
          from.generated.hash !== to.generated.hash));
    if (generatedChanged) {
      const snapshotBefore = this.schemaAtOperation(context);
      let activeIndexes =
        snapshotBefore?.tables.find((t) => t.name === tableName)?.indexes ?? [];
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
      const survivingIndexes = activeIndexes.filter(
        (idx) =>
          idx.columns.includes(columnName) && !handledIndexes.has(idx.name)
      );
      const stmts: string[] = [];
      // MySQL DROP COLUMN only drops single-column indexes; composite indexes
      // survive with the dropped column removed and would fail CREATE INDEX
      // with ER_DUP_KEYNAME (1061). Drop surviving indexes explicitly first.
      for (const idx of survivingIndexes) {
        stmts.push(
          this.generateDropIndex(
            { type: "dropIndex", tableName, indexName: idx.name },
            context
          )
        );
      }
      stmts.push(
        `ALTER TABLE ${table} DROP COLUMN ${this.escapeIdentifier(columnName)}`,
        `ALTER TABLE ${table} ADD COLUMN ${colDef}`
      );
      for (const idx of survivingIndexes) {
        stmts.push(
          this.renderCreateIndex(
            { type: "createIndex", tableName, index: idx },
            context
          )
        );
      }
      return stmts;
    }

    const alter =
      // If column name changed, use CHANGE COLUMN (which handles rename + alter)
      columnName === to.name
        ? `ALTER TABLE ${table} MODIFY COLUMN ${colDef}`
        : `ALTER TABLE ${table} CHANGE COLUMN ${this.escapeIdentifier(columnName)} ${colDef}`;

    const bracket = this.decimalConversionBracket(op, table, context);
    return bracket === null
      ? [alter]
      : [bracket.validate, alter, bracket.release];
  }

  /**
   * The proof a decimal conversion runs inside, or `null` when the alteration
   * moves no stored decimal value.
   *
   * MySQL commits each DDL statement as it runs, so there is no transaction to
   * take a bad conversion back — the refusal has to happen BEFORE the column
   * moves. The CHECK constraint is that proof: adding it fails the ALTER when
   * any existing row would not survive the target domain, and it does so
   * whatever `sql_mode` is set to, which a bare `MODIFY COLUMN` does not — in a
   * non-strict mode MySQL answers an out-of-range or over-scaled conversion
   * with a warning and a truncated value, silently rewriting stored data.
   * That mode-independence is the constraint's whole reason to exist beside the
   * MODIFY that would also refuse in strict mode.
   *
   * It is DROPPED only after the alteration, not before it: while it stands, no
   * concurrent write can land a value the target domain would have to round.
   * That is how §7.4's "while writes are excluded" is spelled here, because the
   * obvious spelling — `LOCK TABLES` — is a transaction leader the artifact
   * classifier refuses, and growing that enumeration is forbidden.
   */
  private decimalConversionBracket(
    op: AlterColumnOperation,
    table: string,
    context: DDLContext
  ): { validate: string; release: string } | null {
    const { from, to } = op;
    const source = from.decimal;
    const target = to.decimal;
    if (target === undefined) return null;
    if (!decimalConversionRequired(from, to)) return null;
    if (op.columnName !== to.name) {
      throw new MigrationError(
        `MySQL decimal conversion on "${op.tableName}"."${op.columnName}" cannot also rename to "${to.name}"; rename first.`,
        VibORMErrorCode.MIGRATION_INVALID_STATE,
        {
          meta: {
            dialect: "mysql",
            table: op.tableName,
            column: op.columnName,
            type: "decimal-conversion-with-rename",
          },
        }
      );
    }

    const targetKind = mysqlDecimalStorageKind(to);
    if (source === undefined) {
      if (targetKind !== "scalar" || !isMySQLExactIntegerType(from.type)) {
        this.refuseDecimalAdoption(op, context, targetKind);
      }
      return this.decimalCheckBracket(op, table, "scalar", target, (col) =>
        mysqlDecimalFitsCheck(col, to.type)
      );
    }

    const sourceKind = mysqlDecimalStorageKind(from);
    if (targetKind === undefined || sourceKind !== targetKind) {
      this.refuseDecimalConversion(
        op,
        context,
        `changes ${describeDecimalStorageKind(sourceKind)} -> ${describeDecimalStorageKind(targetKind)}`
      );
    }
    if (targetKind === "list") {
      const change = classifyDecimalListDescriptorChange(source, target);
      if (change === "rescaling" || change === "narrowing") {
        this.refuseDecimalConversion(
          op,
          context,
          `${change === "rescaling" ? "rescales" : "narrows"} JSON list ${describeDecimalDomain(source)} -> ${describeDecimalDomain(target)}`
        );
      }
      return this.decimalCheckBracket(op, table, "list", source, (col) =>
        mysqlDecimalListFitsCheck(col, source)
      );
    }
    return this.decimalCheckBracket(op, table, "scalar", target, (col) =>
      mysqlDecimalFitsCheck(col, to.type)
    );
  }

  private decimalCheckBracket(
    op: AlterColumnOperation,
    table: string,
    kind: "scalar" | "list",
    descriptor: NonNullable<ColumnDef["decimal"]>,
    check: (col: string) => string
  ): { validate: string; release: string } {
    const constraint = this.escapeIdentifier(
      decimalConversionConstraintName(kind, descriptor)
    );
    return {
      validate: `ALTER TABLE ${table} ADD CONSTRAINT ${constraint} CHECK (${check(this.escapeIdentifier(op.columnName))})`,
      release: `ALTER TABLE ${table} DROP CHECK ${constraint}`,
    };
  }

  private refuseDecimalAdoption(
    op: AlterColumnOperation,
    context: DDLContext,
    targetKind: ReturnType<typeof mysqlDecimalStorageKind>
  ): never {
    throw new MigrationError(
      `Cannot adopt ${op.from.type} on "${op.tableName}"."${op.columnName}" as fixed-decimal ${describeDecimalStorageKind(targetKind)}; only INT/BIGINT adopts automatically.`,
      VibORMErrorCode.FEATURE_NOT_SUPPORTED,
      {
        meta: {
          table: op.tableName,
          column: op.columnName,
          feature: "decimal storage adoption",
          dialect: "mysql",
          target: context.destination,
        },
      }
    );
  }

  private refuseDecimalConversion(
    op: AlterColumnOperation,
    context: DDLContext,
    reason: string
  ): never {
    throw new MigrationError(
      `Cannot ${reason} on "${op.tableName}"."${op.columnName}": requires rewrite under MySQL implicit DDL commits.`,
      VibORMErrorCode.FEATURE_NOT_SUPPORTED,
      {
        meta: {
          table: op.tableName,
          column: op.columnName,
          feature: "decimal descriptor conversion",
          dialect: "mysql",
          target: context.destination,
        },
      }
    );
  }

  // ===========================================================================
  // DDL GENERATION - Index Operations
  // ===========================================================================

  generateCreateIndex(
    op: CreateIndexOperation,
    context: DDLContext
  ): string | readonly string[] {
    const rewritten = this.mysqlPkRewriteFor(op.tableName, op, context);
    if (rewritten !== undefined) return rewritten;
    return this.renderCreateIndex(op, context);
  }

  private renderCreateIndex(
    op: CreateIndexOperation,
    context: DDLContext
  ): string {
    const { tableName, index } = op;
    if (index.raw) {
      const rendered = renderRawIndex(index, {
        name: this.escapeIdentifier(index.name),
        table: this.tableRef(tableName, context.destination),
        column: (column) => this.escapeIdentifier(column),
      });
      refuseRawIndexStatement(
        index,
        rendered,
        (text) => readExecutableStatements(text, "mysql"),
        ["COMMENT", "ALGORITHM", "LOCK"]
      );
      const marker = RAW_INDEX_MARKER_PREFIX + rawIndexMarker(index);
      // MySQL in strict mode refuses an index comment over 1024 bytes, mid-migration.
      if (new TextEncoder().encode(marker).length > 1024)
        throw new MigrationError(
          `Raw index "${index.name}" exceeds MySQL's 1024-byte index comment limit.`,
          VibORMErrorCode.FEATURE_NOT_SUPPORTED,
          { meta: { indexName: index.name } }
        );
      // Its marker is the index's own comment, on a line of its own so that a
      // line comment ending the text does not swallow it.
      return `${rendered}\nCOMMENT ${this.escapeValue(marker)}`;
    }

    // Validate index type
    this.validateIndexType(index.type, index.name);

    // MySQL has no partial index. Emitting the index without its predicate
    // would build a different index from the declared one and would index rows
    // the schema excluded, so refuse the declaration instead of dropping it.
    if (index.where) {
      throw new MigrationError(
        `Index "${index.name}" partial predicate unsupported on MySQL.`,
        VibORMErrorCode.FEATURE_NOT_SUPPORTED,
        { meta: { indexName: index.name, indexWhere: index.where } }
      );
    }

    const cols = index.columns.map((c) => this.escapeIdentifier(c)).join(", ");

    // MySQL index type syntax varies by type:
    // - FULLTEXT and SPATIAL are prefixes: CREATE FULLTEXT INDEX ...
    // - BTREE is default, no clause needed
    // Note: HASH indexes are not supported by InnoDB (only MEMORY engine supports them)
    let indexPrefix = "";

    if (index.type === "fulltext") {
      indexPrefix = "FULLTEXT ";
    } else if (index.type === "spatial") {
      indexPrefix = "SPATIAL ";
    }
    // btree is default, no prefix needed

    // UNIQUE cannot be combined with FULLTEXT or SPATIAL in MySQL
    if (index.unique && indexPrefix) {
      throw new MigrationError(
        `Cannot combine UNIQUE with ${index.type?.toUpperCase()} index "${index.name}".`,
        VibORMErrorCode.MIGRATION_FAILED,
        { meta: { indexName: index.name, indexType: index.type } }
      );
    }
    const unique = index.unique ? "UNIQUE " : "";

    // The index NAME stays one identifier; the table it is built on carries the
    // database (§5.1).
    return `CREATE ${unique}${indexPrefix}INDEX ${this.escapeIdentifier(index.name)} ON ${this.tableRef(tableName, context.destination)} (${cols})`;
  }

  generateDropIndex(op: DropIndexOperation, context: DDLContext): string {
    // MySQL DROP INDEX requires ON tableName syntax, and that table position is
    // the one that carries the database — the index name stays bare (§5.1).
    return `DROP INDEX ${this.escapeIdentifier(op.indexName)} ON ${this.tableRef(op.tableName, context.destination)}`;
  }

  // ===========================================================================
  // DDL GENERATION - Foreign Key Operations
  // ===========================================================================

  generateAddForeignKey(
    op: AddForeignKeyOperation,
    context: DDLContext
  ): string {
    return `ALTER TABLE ${this.tableRef(op.tableName, context.destination)} ADD ${this.foreignKeyClause(op.fk, context)}`;
  }

  private foreignKeyClause(fk: ForeignKeyDef, context: DDLContext): string {
    const cols = fk.columns.map((c) => this.escapeIdentifier(c)).join(", ");
    const refCols = fk.referencedColumns
      .map((c) => this.escapeIdentifier(c))
      .join(", ");
    let sql = `CONSTRAINT ${this.escapeIdentifier(fk.name)} `;
    sql += `FOREIGN KEY (${cols}) `;
    sql += `REFERENCES ${this.tableRef(fk.referencedTable, context.destination)} (${refCols})`;
    if (fk.onDelete && fk.onDelete !== "noAction") {
      sql += ` ON DELETE ${this.formatReferentialAction(fk.onDelete)}`;
    }
    if (fk.onUpdate && fk.onUpdate !== "noAction") {
      sql += ` ON UPDATE ${this.formatReferentialAction(fk.onUpdate)}`;
    }
    return sql;
  }

  generateDropForeignKey(
    op: DropForeignKeyOperation,
    context: DDLContext
  ): string {
    return `ALTER TABLE ${this.tableRef(op.tableName, context.destination)} DROP FOREIGN KEY ${this.escapeIdentifier(op.fkName)}`;
  }

  // ===========================================================================
  // DDL GENERATION - Unique Constraint Operations
  // ===========================================================================

  generateAddUniqueConstraint(
    op: AddUniqueConstraintOperation,
    context: DDLContext
  ): string | readonly string[] {
    const rewritten = this.mysqlPkRewriteFor(op.tableName, op, context);
    if (rewritten !== undefined) return rewritten;
    const { tableName, constraint } = op;
    const cols = constraint.columns
      .map((c) => this.escapeIdentifier(c))
      .join(", ");
    return `ALTER TABLE ${this.tableRef(tableName, context.destination)} ADD CONSTRAINT ${this.escapeIdentifier(constraint.name)} UNIQUE (${cols})`;
  }

  generateDropUniqueConstraint(
    op: DropUniqueConstraintOperation,
    context: DDLContext
  ): string {
    // MySQL uses DROP INDEX for unique constraints
    return `ALTER TABLE ${this.tableRef(op.tableName, context.destination)} DROP INDEX ${this.escapeIdentifier(op.constraintName)}`;
  }

  // ===========================================================================
  // DDL GENERATION - Primary Key Operations
  // ===========================================================================

  generateAddPrimaryKey(
    op: AddPrimaryKeyOperation,
    context: DDLContext
  ): string | readonly string[] {
    const rewritten = this.mysqlPkRewriteFor(op.tableName, op, context);
    if (rewritten !== undefined) return rewritten;
    const { tableName, primaryKey } = op;
    const cols = primaryKey.columns
      .map((c) => this.escapeIdentifier(c))
      .join(", ");
    return `ALTER TABLE ${this.tableRef(tableName, context.destination)} ADD PRIMARY KEY (${cols})`;
  }

  generateDropPrimaryKey(
    op: DropPrimaryKeyOperation,
    context: DDLContext
  ): string | readonly string[] {
    const rewritten = this.mysqlPkRewriteFor(op.tableName, op, context);
    if (rewritten !== undefined) return rewritten;
    // MySQL doesn't name primary keys in DROP
    return `ALTER TABLE ${this.tableRef(op.tableName, context.destination)} DROP PRIMARY KEY`;
  }

  // ===========================================================================
  // DDL GENERATION - Enum Operations
  // MySQL doesn't have standalone enum types - they're part of column defs
  // ===========================================================================

  generateCreateEnum(_op: CreateEnumOperation, _context: DDLContext): string {
    // MySQL enums are inline with column definitions
    return "-- MySQL: ENUM type is part of column definition";
  }

  generateDropEnum(_op: DropEnumOperation, _context: DDLContext): string {
    // No standalone enum to drop
    return "-- MySQL: ENUM type is part of column definition";
  }

  generateAlterEnum(
    op: AlterEnumOperation,
    context: DDLContext
  ): readonly string[] {
    // To alter an enum in MySQL, we need to MODIFY COLUMN for each dependent column
    const { enumName, newValues, dependentColumns } = op;

    if (!newValues || newValues.length === 0) {
      return [`-- MySQL: no new values provided for enum "${enumName}"`];
    }

    if (!dependentColumns || dependentColumns.length === 0) {
      return [`-- MySQL: no dependent columns found for enum "${enumName}"`];
    }

    const physicalContext = {
      ...context,
      currentSchema: this.schemaAtOperation(context),
    };
    const statements: string[] = [];
    const enumType = this.getEnumColumnType("", "", newValues);
    const allowedDefaults = new Set(
      newValues.map((value) => mysqlStringLiteral(value))
    );
    const removedDefaults = new Set(
      (op.removeValues ?? []).map((value) => mysqlStringLiteral(value))
    );

    // Migrate rows off removed values before MODIFY COLUMN — with rows still
    // holding a removed value, MODIFY errors in strict mode. Replacement
    // targets must already exist in the old enum (surviving values or NULL);
    // mapping to a value added in the same alter is not supported.
    statements.push(...this.buildEnumReplacementUpdates(op, physicalContext));

    for (const dep of dependentColumns) {
      const currentTable = physicalContext.currentSchema?.tables.find(
        (t) => t.name === dep.tableName
      );
      const column = currentTable?.columns.find(
        (c) => c.name === dep.columnName
      );

      if (!column) {
        statements.push(
          `-- MySQL: column "${dep.columnName}" not found in table "${dep.tableName}"`
        );
        continue;
      }

      const table = this.tableRef(dep.tableName, context.destination);
      const col = this.escapeIdentifier(dep.columnName);
      const nullable = column.nullable ? "" : " NOT NULL";
      const keepDefault =
        column.default !== undefined &&
        !removedDefaults.has(column.default) &&
        (column.default.toUpperCase() === "NULL" ||
          allowedDefaults.has(column.default));
      const defaultVal = keepDefault ? ` DEFAULT ${column.default}` : "";

      statements.push(
        `ALTER TABLE ${table} MODIFY COLUMN ${col} ${enumType}${nullable}${defaultVal}`
      );
    }

    return statements;
  }

  /**
   * Proves the configured database exists (§5.2).
   *
   * The proof IS the resolution ({@link resolveCommandNamespace}), and no
   * migration command reaches this arm: the shared owner asks a dialect that
   * answers a spelling for that spelling instead, so `status()`, `log()`
   * and a dry push all keep the answer rather than discarding it here. The
   * override remains because the base class's proof is part of the dialect
   * contract and its default answers "nothing to prove", which is false for a
   * dialect whose estates are database-relative — an unlocked caller that only
   * wants the fact must not get a silent yes.
   */
  override async proveNamespaceExists(
    executeRaw: CatalogReader
  ): Promise<void> {
    await this.resolveCommandNamespace(executeRaw);
  }

  /**
   * Proves the configured database exists and answers the SERVER's spelling of
   * it, for the length of one command (§5.2).
   *
   * ONE `information_schema.SCHEMATA` read, with the configured name BOUND as
   * data. `DATABASE()` would answer with the connection's ambient default, and
   * an inference is exactly what this proof exists to remove: it would report
   * an existing sibling database as proof that the configured one is there.
   *
   * The answer matters because the read is deliberately case-insensitive:
   * `lower_case_table_names` can make a differently cased configured value name
   * the same physical database, so one case-folded candidate is accepted (see
   * `catalog.ts`). Under that acceptance the configured spelling is NOT what
   * the server has — `USE` fails on it, `TABLE_SCHEMA = ?` matches nothing, and
   * a reset inventory that binds it reports an existing database as empty. The
   * command-driver owner therefore binds this spelling onto the command's
   * driver view — for locked and read-only commands alike — and every statement
   * below renders from it.
   */
  async resolveCommandNamespace(read: CatalogRead): Promise<string> {
    return await resolveCatalogNamespace(read, this.namespace);
  }

  // ===========================================================================
  // MIGRATION LOCKING
  // ===========================================================================

  /**
   * MySQL named locks are per-SERVER, not per-database, so a single global name
   * would serialize every database on the instance and a per-connection name
   * would serialize none. The name is derived from the configured database
   * (`mysqlMigrationLockName`), which is also why an unbound driver has no lock
   * to take: there is no scope to name.
   *
   * `lockId` is deliberately unused. It was the whole identity before; keeping
   * it in the name would only add a constant, and the scope that matters is the
   * database.
   */
  generateAcquireLock(_lockId: number): string | null {
    return mysqlAcquireLockStatement(
      mysqlRequireLockScope(this),
      MYSQL_LOCK_TIMEOUT_SECONDS,
      (value) => this.escapeValue(value)
    );
  }

  generateReleaseLock(_lockId: number): string | null {
    return mysqlReleaseLockStatement(mysqlRequireLockScope(this), (value) =>
      this.escapeValue(value)
    );
  }

  override provesLockAcquired(rows: readonly unknown[]): boolean {
    return mysqlLockAnswer(rows, "acquired");
  }

  override provesLockReleased(rows: readonly unknown[]): boolean {
    return mysqlLockAnswer(rows, "released");
  }

  /**
   * The one admitted `USE`, spelled by the pinned-session owner (§13). It is
   * reachable only from a pinned migration session, which destroys its
   * connection afterwards, so the selection cannot leak into pooled traffic.
   *
   * On the command's own driver view `this.namespace` is the spelling the
   * SERVER answered with, which is the only one `USE` is guaranteed to accept:
   * on a case-sensitive server the configured `ProbeCase` is not the existing
   * `probecase`, and selecting it is a raw `Unknown database` error after a
   * proof that just admitted the database.
   */
  override generateSelectTarget(): string | null {
    if (this.namespace === undefined) {
      return null;
    }
    return mysqlSelectTargetStatement(this.namespace, (name) =>
      this.escapeIdentifier(name)
    );
  }

  /**
   * Proves the session's strict exact-value mode, then binds the command to
   * its ONE interrupted decimal-conversion recovery: planned by its first
   * sequential program (after apply has read its journal), empty for later
   * ones, and left untaken when the plan's own proof fails.
   */
  override proveSession(read: CatalogRead): Promise<this> {
    return mysqlProveSession(this, read);
  }

  /** A program no locked command bound has no recovery scope to run under. */
  override programPreamble(): Promise<readonly string[]> {
    return mysqlUnboundProgramPreamble();
  }

  generateInventoryTables(): { sql: string; params: unknown[] } {
    return {
      sql: "SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_TYPE = 'BASE TABLE' ORDER BY TABLE_NAME",
      params: [mysqlRequireLockScope(this)],
    };
  }

  generateInventoryEnums(): { sql: string; params: unknown[] } | null {
    // MySQL doesn't have standalone enum types
    return null;
  }
}

// Export singleton instance
export const mysqlMigrationDriver = new MySQLMigrationDriver();
