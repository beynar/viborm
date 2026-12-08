/**
 * MigrationDriver Base Class
 *
 * Abstract base class for database-specific migration drivers.
 * Each driver implements DDL generation and introspection for its database.
 */

import type { DatabaseAdapter } from "@adapters/database-adapter";
import type { SqlDialect } from "@drivers/types";
import type { Schema } from "@schema/hydration";
import { jsonNullKindOf } from "@schema/json-null";
import type { AnyModel } from "@schema/model";
import type { Scalar, ScalarState } from "@schema/scalars";
import { refinedStringDefault } from "@schema/validation/rules/model";
import type { IdDomain } from "@validation/primitives/id-codec";
import type { AnyDriver } from "../../drivers/driver";
import { MigrationError, VibORMErrorCode } from "../../errors";
import type { ResolvedSchemaViews } from "../../query-engine/raptor3/shared/schema";
import type { ViewColumnSql } from "../../query-engine/raptor3/view-body";
import { refuseBinaryReencoding } from "../binary-conversion";
import {
  applyNativeRename,
  type NativeRenameOperation,
} from "../native-rename";
import type {
  AutoViewCascade,
  AutoViewObject,
  AutoViewStorage,
  DiffOperation,
  EnumDependentCheck,
  IndexDef,
  SchemaSnapshot,
  TableDef,
} from "../types";
import { defaultGeneratedPrimaryKeyName, derivedMigrationName } from "../utils";
import type { PushTargetIdentity } from "../v1-types";
import { RuntimeMigrationDriver } from "./runtime-base";

export type { AdoptionHazard, ControlTableNames } from "./runtime-base";

const ARRAY_TYPE = /\[\]$/;

/** How the serializer ends an index, unique or foreign key name it derives. */
const DERIVED_TAIL = /_(?:idx|f?key)$/;

/** A name a native rename carries along, and the statement kind that does. */
export interface DerivedRename {
  readonly kind: "constraint" | "index" | "type";
  readonly to: string;
}

/**
 * Context passed to DDL generation methods.
 * Contains information needed for operations that require knowledge of the current schema.
 */
export interface DDLContext {
  /**
   * Where the rendered statement is going.
   *
   * REQUIRED, and deliberately not defaulted anywhere: an artifact is durable
   * and a live statement is not, and the two differ for MySQL (relative
   * artifacts, qualified live SQL). A dispatcher default would reintroduce
   * exactly the implicit mode this fact replaces, so every caller states it.
   * Generation and generated rollback pass `"artifact"`; push, live reset and
   * every immediate DDL path pass `"live"`. SQLite ignores the distinction.
   */
  readonly destination: "artifact" | "live";

  /**
   * Current database schema snapshot.
   * Required for SQLite table recreation operations.
   */
  currentSchema?: SchemaSnapshot;

  /**
   * The operations of this batch that run *before* the one being generated.
   *
   * `currentSchema` is introspected once, before the batch starts, so on its
   * own it describes the database as it was — not as the statements already
   * emitted have left it. A SQLite table recreation has to name the indexes the
   * table holds at the moment it runs, because `DROP TABLE` takes them with it;
   * see `SQLite3MigrationDriver.getCurrentTable`.
   */
  precedingOperations?: DiffOperation[];
  /** Remaining intent in this same compilation batch, for physical coalescing. */
  followingOperations?: readonly DiffOperation[];
}

// Extract individual operation types from the DiffOperation union
export type CreateTableOperation = Extract<
  DiffOperation,
  { type: "createTable" }
>;
export type DropTableOperation = Extract<DiffOperation, { type: "dropTable" }>;
export type RenameTableOperation = Extract<
  DiffOperation,
  { type: "renameTable" }
>;
export type AddColumnOperation = Extract<DiffOperation, { type: "addColumn" }>;
export type DropColumnOperation = Extract<
  DiffOperation,
  { type: "dropColumn" }
>;
export type RenameColumnOperation = Extract<
  DiffOperation,
  { type: "renameColumn" }
>;
export type AlterColumnOperation = Extract<
  DiffOperation,
  { type: "alterColumn" }
>;
export type CreateIndexOperation = Extract<
  DiffOperation,
  { type: "createIndex" }
>;
export type DropIndexOperation = Extract<DiffOperation, { type: "dropIndex" }>;
export type AddForeignKeyOperation = Extract<
  DiffOperation,
  { type: "addForeignKey" }
>;
export type DropForeignKeyOperation = Extract<
  DiffOperation,
  { type: "dropForeignKey" }
>;
export type AddUniqueConstraintOperation = Extract<
  DiffOperation,
  { type: "addUniqueConstraint" }
>;
export type DropUniqueConstraintOperation = Extract<
  DiffOperation,
  { type: "dropUniqueConstraint" }
>;
export type AddPrimaryKeyOperation = Extract<
  DiffOperation,
  { type: "addPrimaryKey" }
>;
export type DropPrimaryKeyOperation = Extract<
  DiffOperation,
  { type: "dropPrimaryKey" }
>;
export type CreateViewOperation = Extract<
  DiffOperation,
  { type: "createView" }
>;
export type DropViewOperation = Extract<DiffOperation, { type: "dropView" }>;
export type CreateEnumOperation = Extract<
  DiffOperation,
  { type: "createEnum" }
>;
export type DropEnumOperation = Extract<DiffOperation, { type: "dropEnum" }>;
export type AlterEnumOperation = Extract<DiffOperation, { type: "alterEnum" }>;

/**
 * What a dialect states one operation compiles to: one statement, or the
 * ordered statements it needs. {@link MigrationDriver.compileStatements}
 * filters blanks once for every operation.
 */
type GeneratedStatements = string | readonly string[];

/**
 * Abstract base class for migration drivers.
 *
 * Each database (PostgreSQL, SQLite, LibSQL, etc.) extends this class
 * to provide database-specific DDL generation and schema introspection.
 */
/** The schema a view's body is written over. */
export interface ViewWriteContext {
  /** The schema the view and every model its query reads belong to. */
  readonly schema: Schema;
  /** The schema's resolved views, where the caller already holds them. */
  readonly resolved?: ResolvedSchemaViews;
}

/** A view's body as its database takes it. */
export interface WrittenView {
  /** The body in the driver's language, without parameter, wrapper or marker. */
  readonly sql: string;
  /** The decoder shape of a view row, as JSON data: part of the view's identity. */
  readonly shape: unknown;
  /** Physical names of every table and view the body reads, each once. */
  readonly reads: readonly string[];
}

/**
 * A SQL dialect's view writer, as data: the read compiler writes the body on
 * `adapter`, and its values as `dialect`'s literals (`writeView`,
 * `view-definition.ts`). Data and not a function, so that a migration driver
 * imports no compiler: whatever registers a driver would load the engine.
 */
export interface SqlViewWriter {
  readonly dialect: SqlDialect;
  /** Made for one body: its table renderer is wrapped to note what the body reads. */
  readonly adapter: DatabaseAdapter;
  /** How the dialect spells an aggregated view's columns: its migration driver. */
  readonly columns: ViewColumnSql;
}

/** A driver that writes a view's body in its own language (SurrealDB). */
export interface ViewBodyWriter {
  /**
   * The body of `view`, a view of `context.schema`: refused, with the view
   * named, where its query says what a view cannot hold on this database.
   */
  write(context: ViewWriteContext, view: AnyModel): WrittenView;
}

/** See {@link MigrationDriver.viewWriter}. */
export type ViewWriter = SqlViewWriter | ViewBodyWriter;

export abstract class MigrationDriver extends RuntimeMigrationDriver {
  /**
   * Who writes a view's body, made for one body, or nothing where VibORM
   * creates no view. A SQL dialect answers with its own adapter, so a bundle
   * of one dialect's migrations carries one, under one fixed configuration
   * of the dialect, so that two drivers of it write one text (no shared
   * relation bodies, no bound a transport puts on a statement: D1's
   * expression depth and compound terms, Neki's relations; every tier a
   * column of the schema may need). SurrealDB answers with a writer of its
   * own language.
   */
  viewWriter(): ViewWriter | undefined {
    return;
  }

  /**
   * Whether a view declared `.materialized()` is a materialized view here:
   * stored, indexed and refreshed (PostgreSQL). Everywhere else it is an
   * ordinary view, by the maintainer's choice, and `.materialized()` and its
   * indexes change nothing a migration writes: not the snapshot, not the
   * view's identity, not the program.
   */
  materializesViews(): boolean {
    return false;
  }

  /**
   * Whether a view declared `.materialized({ refresh: "auto" })` is a table
   * here, which triggers on its source keep current at each write (every SQL
   * dialect VibORM creates views on). Elsewhere it is what `.materialized()`
   * makes it: SurrealDB keeps every view current itself.
   */
  keepsViewsByTriggers(): boolean {
    return false;
  }

  /**
   * The objects beside its table that keep a `refresh: "auto"` view named
   * `view` current here, sorted by kind then name: what a snapshot records
   * and introspection finds of it.
   */
  autoViewObjects(_view: string, _storage: AutoViewStorage): AutoViewObject[] {
    return [];
  }

  /**
   * What a `refresh: "auto"` view named `view` needs where a cascade fires no
   * trigger (MySQL): a trigger before each delete of a parent whose cascade
   * reaches the view's source, refusing what such triggers cannot do. None
   * where a cascade fires the triggers of the rows it changes.
   */
  autoViewCascades(
    _view: string,
    _storage: AutoViewStorage,
    _tables: readonly TableDef[]
  ): AutoViewCascade[] | undefined {
    return;
  }

  /**
   * The CHECK constraints on the columns of each named enum, read from the
   * live catalog for `push`: a schema snapshot models none, and an enum
   * recreation must drop and re-add them around its text conversion. Optional,
   * and implemented only by PostgreSQL, the one dialect that recreates a type
   * under its columns.
   */
  readEnumDependentChecks?(
    enumNames: readonly string[],
    executeRaw: <T>(sql: string, params?: unknown[]) => Promise<{ rows: T[] }>
  ): Promise<
    ReadonlyArray<
      EnumDependentCheck & {
        readonly enumName: string;
        readonly columns?: readonly string[];
      }
    >
  >;

  /**
   * Explains why one inverted operation cannot be rendered as an automatic
   * rollback on this dialect. Generation owns the persisted rollback policy;
   * the driver owns the physical boundary that makes an inverse unsafe.
   */
  getIrreversibleRollbackReason(_operation: DiffOperation): string | undefined {
    return undefined;
  }

  // ===========================================================================
  // TYPE MAPPING
  // ===========================================================================

  /**
   * Maps a VibORM scalar type to the native database column type.
   *
   * @param scalar - The scalar definition
   * @param scalarState - The scalar state with type info
   * @returns The native column type string
   */
  /**
   * `idDomain` is the identifier domain this column holds, which a foreign key
   * DERIVES from the key it references and therefore cannot be read off the
   * scalar. The physical type comes from the one storage owner
   * ({@link idStorageOf}), so the column this creates and the parameter the
   * engine binds into it are one decision.
   */
  abstract mapScalarType(
    scalar: Scalar,
    scalarState: ScalarState,
    idDomain?: IdDomain
  ): string;

  /**
   * Final pass over a serialized table before diffing/DDL generation.
   * Lets drivers apply table-aware type adjustments (e.g. MySQL rewrites
   * keyed TEXT columns to VARCHAR, since TEXT cannot be indexed without a
   * key length). Default: identity.
   */
  finalizeTable(table: TableDef): TableDef {
    return table;
  }

  /** A generated junction, before {@link finalizeTable}. */
  markJunction?(table: TableDef): TableDef;

  /** Whether these operations, after a reset or not, cannot share a transaction. */
  buildsApart?(operations: readonly DiffOperation[], reset?: boolean): boolean;

  /** A driver's own answer to what a push targets, where it has one. */
  pushTarget?(
    executeRaw: <T>(sql: string, params?: unknown[]) => Promise<{ rows: T[] }>
  ): Promise<PushTargetIdentity>;

  /**
   * What a committed program of `statements` left running, waited for before
   * the command goes on (SurrealDB's indexes built in the background).
   */
  awaitIndexBuilds?(
    producer: AnyDriver,
    statements: readonly string[]
  ): Promise<void>;

  /** A driver's own hold on a command, where no pinned session can take one. */
  holdLock?<T>(
    driver: AnyDriver,
    lockWait: number,
    run: () => Promise<T>
  ): Promise<T>;

  /** The exact generated PK name used by this driver's DDL and its inverse. */
  generatedPrimaryKeyName(tableName: string, name?: string): string {
    return defaultGeneratedPrimaryKeyName(tableName, name);
  }

  /** Project exactly this driver's compiled rename before diffing or inversion. */
  projectNativeRename(
    snapshot: SchemaSnapshot,
    operation: NativeRenameOperation
  ): SchemaSnapshot {
    const projected = applyNativeRename(snapshot, operation);
    const renames = derivedRenamesOf(this, operation, snapshot);
    if (renames.size === 0) return projected;
    const name = (from: string) => renames.get(from)?.to ?? from;
    const renamed = <T extends { readonly name: string }>(
      items: readonly T[]
    ) => items.map((item) => ({ ...item, name: name(item.name) }));
    const owner =
      operation.type === "renameTable" ? operation.to : operation.tableName;
    return {
      ...projected,
      ...(projected.enums ? { enums: renamed(projected.enums) } : {}),
      tables: projected.tables.map((table) => {
        if (table.name !== owner) return table;
        const { primaryKey } = table;
        return {
          ...table,
          columns: table.columns.map((column) => {
            const element = column.type.replace(ARRAY_TYPE, "");
            const type = name(element) + column.type.slice(element.length);
            return { ...column, type };
          }),
          ...(primaryKey?.name
            ? { primaryKey: { ...primaryKey, name: name(primaryKey.name) } }
            : {}),
          indexes: renamed(table.indexes),
          uniqueConstraints: renamed(table.uniqueConstraints),
          foreignKeys: renamed(table.foreignKeys),
        };
      }),
    };
  }

  /**
   * The statements that move `renames`, the names a native rename of `owner`
   * carries along, on a dialect whose renames carry them (PostgreSQL,
   * MySQL). `table` is the owner as the rename leaves it, still holding the
   * old names. Absent where a rename leaves every name as it is (SQLite).
   */
  protected renameDerivedNames?(
    owner: string,
    renames: ReadonlyMap<string, DerivedRename>,
    table: TableDef,
    context: DDLContext
  ): string[];

  /**
   * The raw indexes a column rename leaves with a stale marker, as the rename
   * leaves them: the database's index follows the column, but the marker
   * beside it still names the old one, so each driver writes it again (a
   * comment, or the index re-created). One the program drops anyway is left
   * to that drop.
   */
  protected rawIndexesRenamedBy(
    op: RenameColumnOperation,
    context: DDLContext
  ): IndexDef[] {
    let indexes =
      this.schemaAtOperation(context)?.tables.find(
        ({ name }) => name === op.tableName
      )?.indexes ?? [];
    // The indexes the program already dropped or created on the table (a
    // rollback restores the old index before it renames its column back).
    for (const operation of context.precedingOperations ?? []) {
      if (
        operation.type === "dropIndex" &&
        operation.tableName === op.tableName
      )
        indexes = indexes.filter(({ name }) => name !== operation.indexName);
      if (
        operation.type === "createIndex" &&
        operation.tableName === op.tableName
      )
        indexes = [...indexes, operation.index];
    }
    const dropped = new Set(
      (context.followingOperations ?? []).flatMap((operation) =>
        operation.type === "dropIndex" && operation.tableName === op.tableName
          ? [operation.indexName]
          : []
      )
    );
    return indexes.flatMap((index) =>
      index.raw && index.columns.includes(op.from) && !dropped.has(index.name)
        ? [
            {
              ...index,
              columns: index.columns.map((column) =>
                column === op.from ? op.to : column
              ),
            },
          ]
        : []
    );
  }

  /** Native identity and PK effects needed by rename and enum DDL at this prefix. */
  protected schemaAtOperation(context: DDLContext): SchemaSnapshot | undefined {
    let snapshot = context.currentSchema;
    if (!snapshot) return undefined;
    for (const operation of context.precedingOperations ?? []) {
      if (
        operation.type === "renameTable" ||
        operation.type === "renameColumn"
      ) {
        snapshot = this.projectNativeRename(snapshot, operation);
      } else if (operation.type === "createTable") {
        const table = operation.table;
        snapshot = {
          ...snapshot,
          tables: [
            ...snapshot.tables,
            table.primaryKey
              ? {
                  ...table,
                  primaryKey: {
                    ...table.primaryKey,
                    name: this.generatedPrimaryKeyName(
                      table.name,
                      table.primaryKey.name
                    ),
                  },
                }
              : table,
          ],
        };
      } else if (operation.type === "dropTable") {
        snapshot = {
          ...snapshot,
          tables: snapshot.tables.filter(
            (table) => table.name !== operation.tableName
          ),
        };
      } else if (operation.type === "addColumn") {
        snapshot = {
          ...snapshot,
          tables: snapshot.tables.map((table) =>
            table.name === operation.tableName
              ? { ...table, columns: [...table.columns, operation.column] }
              : table
          ),
        };
      } else if (operation.type === "dropColumn") {
        snapshot = {
          ...snapshot,
          tables: snapshot.tables.map((table) =>
            table.name === operation.tableName
              ? {
                  ...table,
                  columns: table.columns.filter(
                    (col) => col.name !== operation.columnName
                  ),
                }
              : table
          ),
        };
      } else if (operation.type === "alterColumn") {
        snapshot = {
          ...snapshot,
          tables: snapshot.tables.map((table) =>
            table.name === operation.tableName
              ? {
                  ...table,
                  columns: table.columns.map((col) =>
                    col.name === operation.columnName ? operation.to : col
                  ),
                }
              : table
          ),
        };
      } else if (
        operation.type === "addPrimaryKey" ||
        operation.type === "dropPrimaryKey"
      ) {
        snapshot = {
          ...snapshot,
          tables: snapshot.tables.map((table) =>
            table.name === operation.tableName
              ? {
                  ...table,
                  primaryKey:
                    operation.type === "addPrimaryKey"
                      ? {
                          ...operation.primaryKey,
                          name: this.generatedPrimaryKeyName(
                            operation.tableName,
                            operation.primaryKey.name
                          ),
                        }
                      : undefined,
                }
              : table
          ),
        };
      } else if (operation.type === "createIndex") {
        snapshot = {
          ...snapshot,
          tables: snapshot.tables.map((table) =>
            table.name === operation.tableName
              ? {
                  ...table,
                  indexes: [
                    ...table.indexes.filter(
                      (idx) => idx.name !== operation.index.name
                    ),
                    operation.index,
                  ],
                }
              : table
          ),
        };
      } else if (operation.type === "dropIndex") {
        snapshot = {
          ...snapshot,
          tables: snapshot.tables.map((table) =>
            table.name === operation.tableName
              ? {
                  ...table,
                  indexes: table.indexes.filter(
                    (idx) => idx.name !== operation.indexName
                  ),
                }
              : table
          ),
        };
      } else if (operation.type === "addUniqueConstraint") {
        snapshot = {
          ...snapshot,
          tables: snapshot.tables.map((table) =>
            table.name === operation.tableName
              ? {
                  ...table,
                  uniqueConstraints: [
                    ...table.uniqueConstraints.filter(
                      (uq) => uq.name !== operation.constraint.name
                    ),
                    operation.constraint,
                  ],
                }
              : table
          ),
        };
      } else if (operation.type === "dropUniqueConstraint") {
        snapshot = {
          ...snapshot,
          tables: snapshot.tables.map((table) =>
            table.name === operation.tableName
              ? {
                  ...table,
                  uniqueConstraints: table.uniqueConstraints.filter(
                    (uq) => uq.name !== operation.constraintName
                  ),
                }
              : table
          ),
        };
      }
    }
    return snapshot;
  }

  // Note: getDefaultExpression is implemented below as a common method
  // Override it in subclasses only if database-specific behavior is needed

  /**
   * Gets the column type for an enum field.
   *
   * @param tableName - The table name
   * @param columnName - The column name
   * @param values - The enum values
   * @returns The column type (e.g., "users_status_enum" for PG, "TEXT" for SQLite)
   */
  abstract getEnumColumnType(
    tableName: string,
    columnName: string,
    values: string[]
  ): string;

  // ===========================================================================
  // DDL GENERATION - Table Operations
  // ===========================================================================

  abstract generateCreateTable(
    op: CreateTableOperation,
    context: DDLContext
  ): GeneratedStatements;
  abstract generateDropTable(
    op: DropTableOperation,
    context: DDLContext
  ): GeneratedStatements;
  abstract generateRenameTable(
    op: RenameTableOperation,
    context: DDLContext
  ): GeneratedStatements;

  // ===========================================================================
  // DDL GENERATION - Column Operations
  // ===========================================================================

  abstract generateAddColumn(
    op: AddColumnOperation,
    context: DDLContext
  ): GeneratedStatements;
  abstract generateDropColumn(
    op: DropColumnOperation,
    context: DDLContext
  ): GeneratedStatements;
  abstract generateRenameColumn(
    op: RenameColumnOperation,
    context: DDLContext
  ): GeneratedStatements;
  abstract generateAlterColumn(
    op: AlterColumnOperation,
    context: DDLContext
  ): GeneratedStatements;

  // ===========================================================================
  // DDL GENERATION - Index Operations
  // ===========================================================================

  abstract generateCreateIndex(
    op: CreateIndexOperation,
    context: DDLContext
  ): GeneratedStatements;
  abstract generateDropIndex(
    op: DropIndexOperation,
    context: DDLContext
  ): GeneratedStatements;

  // ===========================================================================
  // DDL GENERATION - Foreign Key Operations
  // ===========================================================================

  abstract generateAddForeignKey(
    op: AddForeignKeyOperation,
    context: DDLContext
  ): GeneratedStatements;
  abstract generateDropForeignKey(
    op: DropForeignKeyOperation,
    context: DDLContext
  ): GeneratedStatements;

  // ===========================================================================
  // DDL GENERATION - Unique Constraint Operations
  // ===========================================================================

  abstract generateAddUniqueConstraint(
    op: AddUniqueConstraintOperation,
    context: DDLContext
  ): GeneratedStatements;
  abstract generateDropUniqueConstraint(
    op: DropUniqueConstraintOperation,
    context: DDLContext
  ): GeneratedStatements;

  // ===========================================================================
  // DDL GENERATION - Primary Key Operations
  // ===========================================================================

  abstract generateAddPrimaryKey(
    op: AddPrimaryKeyOperation,
    context: DDLContext
  ): GeneratedStatements;
  abstract generateDropPrimaryKey(
    op: DropPrimaryKeyOperation,
    context: DDLContext
  ): GeneratedStatements;

  // ===========================================================================
  // DDL GENERATION - View Operations
  // ===========================================================================

  /**
   * `CREATE VIEW`, its body wrapped by `wrappedViewBody` so it carries its
   * marker; a materialized view's creation is followed by its indexes.
   */
  abstract generateCreateView(
    op: CreateViewOperation,
    context: DDLContext
  ): GeneratedStatements;
  abstract generateDropView(
    op: DropViewOperation,
    context: DDLContext
  ): GeneratedStatements;

  // ===========================================================================
  // DDL GENERATION - Enum Operations
  // ===========================================================================

  abstract generateCreateEnum(
    op: CreateEnumOperation,
    context: DDLContext
  ): GeneratedStatements;
  abstract generateDropEnum(
    op: DropEnumOperation,
    context: DDLContext
  ): GeneratedStatements;
  abstract generateAlterEnum(
    op: AlterEnumOperation,
    context: DDLContext
  ): GeneratedStatements;

  // ===========================================================================
  // DDL COMPILATION
  // ===========================================================================

  protected filterStatements(
    statements: readonly (string | null | undefined)[]
  ): string[] {
    return statements.filter(
      (statement): statement is string =>
        statement !== null &&
        statement !== undefined &&
        statement.trim().length > 0
    );
  }
  abstract getDefaultExpression(
    _scalar: Scalar,
    scalarState: ScalarState
  ): string | undefined;

  /** Literal defaults cross the scalar's authoritative write admission once. */
  protected literalDefaultValue(state: ScalarState): unknown {
    const value = state.default;
    if (
      value == null ||
      typeof value === "function" ||
      state.autoGenerate ||
      jsonNullKindOf(value) ||
      state.decimal !== undefined
    )
      return value;
    if (typeof value === "number" && !Number.isFinite(value))
      throw new MigrationError(
        `Invalid default value: ${value} is not a finite number`,
        VibORMErrorCode.INVALID_INPUT
      );
    const result = state.base["~standard"].validate(value);
    // A string's own validator judges its default where a create takes it;
    // the column still holds one it refuses (`refinedStringDefault`).
    if (!("value" in result) && refinedStringDefault(state)) return value;
    if (!("value" in result))
      throw new MigrationError(
        `Invalid ${state.type} literal default; the declared scalar schema refused it before DDL.`,
        VibORMErrorCode.MIGRATION_INVALID_STATE
      );
    return result.value;
  }

  // ===========================================================================
  // PUSH PROBES
  // ===========================================================================

  /** Whether a table holds any row, which `push` reads before adding a required field. */
  abstract tableHoldsRows(producer: AnyDriver, table: string): Promise<boolean>;
  /** A stored value of `column` that `declared` does not hold, if a row has one. */
  abstract undeclaredValue(
    producer: AnyDriver,
    table: string,
    column: string,
    declared: readonly string[]
  ): Promise<{ readonly stored: unknown } | undefined>;

  // ===========================================================================
  // SCHEMA INTROSPECTION HELPERS
  // ===========================================================================

  /**
   * The live-namespace table inventory: the exact set of tables a reset may
   * drop, as a BOUND read.
   *
   * `{ sql, params }` rather than a bare string because §4.2/§5.2 require the
   * namespace to reach a catalog predicate through the parameter channel: a
   * bare-string seam has nothing to bind through, so it can only splice the
   * name into the statement as an escaped literal.
   *
   * @returns Bound SELECT returning rows with a `name` column
   */
  abstract generateInventoryTables(): { sql: string; params: unknown[] };

  /**
   * The live-namespace enum inventory, or null for dialects with no standalone
   * enum types.
   */
  abstract generateInventoryEnums(): {
    sql: string;
    params: unknown[];
  } | null;
  abstract generateDropTableSQL(tableName: string): string;
  abstract generateDropEnumSQL(enumName: string): string | null;

  // ===========================================================================
  // DISPATCH (final - not meant to be overridden)
  // ===========================================================================

  /**
   * The one owner of provider statement boundaries for generated DDL.
   */
  compileStatements(
    operation: DiffOperation,
    context: DDLContext
  ): readonly string[] {
    const generated = generateOperationOf(this, operation, context);
    const statements = typeof generated === "string" ? [generated] : generated;
    return this.filterStatements(
      operation.type === "renameTable" || operation.type === "renameColumn"
        ? [...statements, ...compileDerivedRenamesOf(this, operation, context)]
        : statements
    );
  }

  /**
   * Generates display DDL for a diff operation.
   */
  generateDDL(operation: DiffOperation, context: DDLContext): string {
    return this.compileStatements(operation, context).join(";\n");
  }
}

function derivedRenamesOf(
  driver: MigrationDriver,
  operation: NativeRenameOperation,
  snapshot: SchemaSnapshot | undefined
): Map<string, DerivedRename> {
  const [from, to] =
    operation.type === "renameTable"
      ? [operation.from, operation.to]
      : [operation.tableName, operation.tableName];
  const renamed = (column: string) =>
    operation.type === "renameColumn" && column === operation.from
      ? operation.to
      : column;
  const renames = new Map<string, DerivedRename>();
  const follow = (
    kind: DerivedRename["kind"],
    name: string | undefined,
    derive: (table: string, column: (name: string) => string) => string,
    tailed = false
  ) => {
    if (name === undefined) return;
    const tail = name.slice(from.length);
    const next =
      name === derive(from, (column) => column)
        ? derive(to, renamed)
        : tailed &&
            name.startsWith(`${from}_`) &&
            DERIVED_TAIL.test(tail) &&
            derivedMigrationName(to + tail) === to + tail
          ? to + tail
          : name;
    if (next !== name) renames.set(name, { kind, to: next });
  };
  const named =
    (columns: readonly string[], suffix: string) =>
    (owner: string, column: (name: string) => string) =>
      derivedMigrationName(
        `${owner}_${columns.map(column).join("_")}_${suffix}`
      );
  const table = snapshot?.tables.find((item) => item.name === from);
  if (!(table && driver["renameDerivedNames"])) return renames;
  follow("constraint", table.primaryKey?.name, (owner) =>
    driver.generatedPrimaryKeyName(owner)
  );
  for (const column of table.columns) {
    follow("type", column.type.replace(ARRAY_TYPE, ""), (owner, renamedTo) =>
      driver.getEnumColumnType(owner, renamedTo(column.name), [])
    );
  }
  for (const index of table.indexes) {
    if (index.raw) continue;
    follow("index", index.name, named(index.columns, "idx"), true);
  }
  for (const unique of table.uniqueConstraints) {
    follow("index", unique.name, named(unique.columns, "key"), true);
  }
  for (const key of table.foreignKeys) {
    follow("constraint", key.name, named(key.columns, "fkey"), true);
  }
  if (renames.size <= 1) return renames;
  // Topologically order renames so `Y -> Z` frees `Y` before `X -> Y` claims it.
  const ordered = new Map<string, DerivedRename>();
  const visited = new Set<string>();
  const active = new Set<string>();
  const visit = (name: string): void => {
    if (visited.has(name)) return;
    const rename = renames.get(name);
    if (!rename) return;
    if (active.has(name)) {
      throw new MigrationError(
        `Derived rename cycle involving "${name}"`,
        VibORMErrorCode.MIGRATION_INVALID_STATE
      );
    }
    active.add(name);
    if (renames.has(rename.to)) visit(rename.to);
    active.delete(name);
    visited.add(name);
    ordered.set(name, rename);
  };
  for (const name of renames.keys()) visit(name);
  return ordered;
}

function compileDerivedRenamesOf(
  driver: MigrationDriver,
  operation: NativeRenameOperation,
  context: DDLContext
): string[] {
  const snapshot = driver["schemaAtOperation"](context);
  const renames = derivedRenamesOf(driver, operation, snapshot);
  if (renames.size === 0) return [];
  const owner =
    operation.type === "renameTable" ? operation.to : operation.tableName;
  const table = applyNativeRename(snapshot!, operation).tables.find(
    (item) => item.name === owner
  )!;
  return driver["renameDerivedNames"]!(owner, renames, table, context);
}

function generateOperationOf(
  driver: MigrationDriver,
  operation: DiffOperation,
  context: DDLContext
): GeneratedStatements {
  switch (operation.type) {
    case "createTable":
      return driver.generateCreateTable(operation, context);
    case "dropTable":
      return driver.generateDropTable(operation, context);
    case "renameTable":
      return driver.generateRenameTable(operation, context);
    case "addColumn":
      return driver.generateAddColumn(operation, context);
    case "dropColumn":
      return driver.generateDropColumn(operation, context);
    case "renameColumn":
      return driver.generateRenameColumn(operation, context);
    case "alterColumn":
      refuseBinaryReencoding(
        operation.tableName,
        operation.columnName,
        operation.from.type,
        operation.to.type,
        driver.dialect
      );
      return driver.generateAlterColumn(operation, context);
    case "createIndex":
      return driver.generateCreateIndex(operation, context);
    case "dropIndex":
      return driver.generateDropIndex(operation, context);
    case "addForeignKey":
      return driver.generateAddForeignKey(operation, context);
    case "dropForeignKey":
      return driver.generateDropForeignKey(operation, context);
    case "addUniqueConstraint":
      return driver.generateAddUniqueConstraint(operation, context);
    case "dropUniqueConstraint":
      return driver.generateDropUniqueConstraint(operation, context);
    case "addPrimaryKey":
      return driver.generateAddPrimaryKey(operation, context);
    case "dropPrimaryKey":
      return driver.generateDropPrimaryKey(operation, context);
    case "createView":
      return driver.generateCreateView(operation, context);
    case "dropView":
      return driver.generateDropView(operation, context);
    case "createEnum":
      return driver.generateCreateEnum(operation, context);
    case "dropEnum":
      return driver.generateDropEnum(operation, context);
    case "alterEnum":
      return driver.generateAlterEnum(operation, context);
    default:
      throw new MigrationError(
        `Unknown operation type: ${(operation as any).type}`,
        VibORMErrorCode.INTERNAL_ERROR
      );
  }
}
