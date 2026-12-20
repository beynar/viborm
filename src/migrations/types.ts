import type { DateTimePhysicalForm } from "@validation/primitives/datetime-physical-codec";
import type { DecimalDescriptor } from "@validation/primitives/decimal-codec";

// =============================================================================
// SCHEMA SNAPSHOT (database-agnostic representation)
// =============================================================================

export interface SchemaSnapshot {
  tables: TableDef[];
  enums?: EnumDef[] | undefined;
  /**
   * Generated-file history for polymorphic discriminator members.
   * This is descriptive metadata only; the structural differ ignores it.
   */
  polymorphicStorage?: readonly PolymorphicSnapshotStorage[] | undefined;
  /**
   * The views the schema declares (`s.view`), sorted by name. The key is
   * absent when there is none, so a snapshot without a view keeps its bytes,
   * its hash and every state id built on it.
   */
  views?: ViewDef[] | undefined;
}

/**
 * One view: a read of the schema's tables that the database keeps under
 * `name`. Its identity is `hash` (40 lowercase hex characters), never `sql`:
 * a catalog rewrites the text it is given.
 */
export interface ViewDef {
  name: string;
  hash: string;
  /**
   * The body, a parameter-free SELECT in the dialect's own SQL, without the
   * wrapper that carries the marker. A stored snapshot always has it; only an
   * introspected one lacks it, since a database holds the text it rewrote.
   */
  sql?: string | undefined;
  /** The tables and views the body reads, by physical name, sorted, each once. */
  dependsOn: string[];
  /**
   * The database stores the view's rows (PostgreSQL's materialized view),
   * computed by its `CREATE` and again by each refresh. Set only for a view
   * declared `.materialized()` on a dialect whose driver materializes views:
   * elsewhere such a view is an ordinary one, and its snapshot says nothing of
   * it. Absent on an ordinary view, so its bytes and hash stay as they were.
   */
  materialized?: true | undefined;
  /**
   * A materialized view's indexes, in a table's form: a unique index for each
   * key the view derives from its source (what `findUnique` can name, and
   * what a concurrent refresh needs), then each one declared with `.index()`.
   * Never set without {@link materialized}; absent when there is none.
   */
  indexes?: IndexDef[] | undefined;
  /**
   * Declared `.materialized({ refresh: "auto" })` on a dialect whose
   * triggers keep it: a table holding the view's rows, which triggers on its
   * source keep current at each write. Absent on every other view.
   */
  auto?: AutoViewDef | undefined;
}

/**
 * What keeps a view declared `refresh: "auto"` current, beside the table that
 * holds its rows (named as the view, its marker beside it).
 */
export interface AutoViewDef {
  /**
   * Every object the view needs beside its table, each carrying the view's
   * marker, sorted by kind then name: the triggers (on its source, and on
   * MySQL on the parents whose cascades reach it), PostgreSQL's trigger
   * function, and the ordinary view that holds its body. What introspection
   * finds of them; one missing or changed replaces the view.
   */
  objects: AutoViewObject[];
  /**
   * How to create it, from the declared view: a stored snapshot always has
   * it, an introspected one never, as {@link ViewDef.sql}.
   */
  storage?: AutoViewStorage | undefined;
  /**
   * Introspected only: what is left of such a view whose table a hand
   * dropped. Its drop drops its objects and no table.
   */
  tableless?: true | undefined;
}

/** One object a view declared `refresh: "auto"` needs beside its table. */
export interface AutoViewObject {
  kind: "function" | "trigger" | "view";
  name: string;
  /** The table a trigger fires on. */
  table?: string | undefined;
}

/** How a view declared `refresh: "auto"` is stored and kept. */
export interface AutoViewStorage {
  /** The table whose writes it follows. */
  source: string;
  /** Its table's columns, in the order of its body's. */
  columns: ColumnDef[];
  /** Its key, its table's primary key: its source's key, or its grouped columns, by the view's column names. */
  key: string[];
  /** The source's column of each member of {@link key}, in order: what a trigger reads of its row. */
  sourceKey: string[];
  /** Whether its rows are groups of its source's rows. */
  grouped: boolean;
  /** The source's columns its body reads, sorted: an update that changes none of them leaves it as it is. */
  reads: string[];
  /**
   * MySQL's cascades that reach its source, which fire no trigger there: a
   * trigger before each delete of a parent does what each foreign key would.
   */
  cascades?: AutoViewCascade[] | undefined;
}

/** One parent's trigger, on MySQL, for the foreign keys of `refresh: "auto"` views' cascades. */
export interface AutoViewCascade {
  /** The parent table, whose row deletions it follows. */
  table: string;
  /** The trigger's name. */
  trigger: string;
  /** What a deletion of a parent row does to each child, in order. */
  children: {
    table: string;
    columns: string[];
    referencedColumns: string[];
    action: "cascade" | "setNull";
  }[];
}

export interface PolymorphicToOneSnapshotMember {
  readonly publicType: string;
  readonly storedType: string;
  readonly targetTable: string;
}

/**
 * Logical-only history for a to-one polymorphic relation. The physical
 * facts (columns, index) live in the owner's {@link TableDef} where the
 * structural differ owns them; `storageRef` is the join key into the owner
 * table's `relationStorage` registry — the physical type-column name at
 * serialization time, opaque to every reader and normalized through accepted
 * rename operations before history joins.
 */
export interface PolymorphicToOneSnapshot {
  readonly ownerTable: string;
  readonly relation: string;
  readonly kind: "toOne";
  readonly storageRef: string;
  readonly members: readonly PolymorphicToOneSnapshotMember[];
}

export interface PolymorphicToManySnapshotMember {
  readonly publicType: string;
  readonly storedType: string;
  readonly targetTable: string;
  readonly memberJunctionTable: string;
  readonly inverseCardinality: "one" | "many";
}

/**
 * Logical-only history for a collection polymorphic relation: nothing
 * physical (no side columns, constraint names, or referential actions) — each
 * member names its junction table and the structural differ owns that table's
 * shape entirely.
 */
export interface PolymorphicToManySnapshot {
  readonly ownerTable: string;
  readonly relation: string;
  readonly kind: "toMany";
  readonly members: readonly PolymorphicToManySnapshotMember[];
}

export type PolymorphicSnapshotStorage =
  | PolymorphicToOneSnapshot
  | PolymorphicToManySnapshot;

/**
 * One relation-owned physical storage annotation on the table that carries it,
 * keyed in {@link TableDef.relationStorage} by the storage ref (the physical
 * type-column name at serialization time).
 */
export interface PolymorphicToOneStorageRegistryEntry {
  readonly kind: "polymorphicToOne";
  readonly typeColumn: string;
  readonly idColumn: string;
  readonly index: string;
}

export interface TableDef {
  name: string;
  columns: ColumnDef[];
  primaryKey?: PrimaryKeyDef | undefined;
  indexes: IndexDef[];
  foreignKeys: ForeignKeyDef[];
  uniqueConstraints: UniqueConstraintDef[];
  /**
   * Relation-owned storage registry, annotation ONLY: the structural differ
   * ignores it, drivers pass it through `finalizeTable` untouched, no DDL
   * reads it, and introspected snapshots never carry it. Its sole reader is
   * polymorphic member history, which joins
   * {@link PolymorphicToOneSnapshot.storageRef} into it.
   */
  relationStorage?:
    | Readonly<Record<string, PolymorphicToOneStorageRegistryEntry>>
    | undefined;
  /**
   * A generated junction, where a driver stores one differently from a table:
   * {@link MigrationDriver.markJunction} says so. No SQL driver sets it.
   */
  junction?: true | undefined;
}

export interface GeneratedColumnDef {
  /** Rendered SQL expression with physical column names (present in desired/stored snapshots). */
  readonly expression?: string | undefined;
  /** `true` = `STORED`, `false` = `VIRTUAL`. */
  readonly stored: boolean;
  /** Content hash of `(stored, expression)` carried by catalog markers. */
  readonly hash: string;
}

export interface ColumnDef {
  name: string;
  type: string; // Normalized type (e.g., "varchar(255)", "integer", "boolean")
  nullable: boolean;
  default?: string | undefined; // SQL expression for default value
  autoIncrement?: boolean | undefined;
  /** Generated column declaration (`GENERATED ALWAYS AS (...) STORED|VIRTUAL`). */
  generated?: GeneratedColumnDef | undefined;
  /**
   * The declared fixed-decimal domain this column stores, when it stores one.
   *
   * `type` is the ACTIVE PHYSICAL representation and this is the ONE logical
   * descriptor beside it — the pair every consumer reads (serializer, snapshot,
   * differ, DDL, introspection, defaults, table reconstruction). They are not
   * redundant: on PostgreSQL and MySQL the physical type spells the domain, but
   * on SQLite the class is `INTEGER` (scalar) or `TEXT` (list) whatever the
   * precision and scale are, so a descriptor change is invisible in `type`
   * alone and the differ would plan nothing for it.
   *
   * Every snapshot producer carries it — the serializer from
   * `ScalarState["decimal"]`, and each introspection from the fact its dialect
   * can prove (a PostgreSQL typmod, a MySQL `DECIMAL(p,s)` or column-comment
   * marker, a SQLite reserved CHECK constraint name) — because a side that
   * cannot recover it would read as a change on every push, forever.
   *
   * There is no parallel decimal metadata map on `Model`, adapter, or
   * migration driver (plan §7.2): this field is the migration layer's only
   * copy, and it is a copy of the frozen descriptor the resolved scalar owns.
   */
  decimal?: DecimalDescriptor | undefined;
  /**
   * The declared SQLite storage vocabulary for one scalar DateTime column.
   *
   * SQLite's three physical types do not identify the logical domain: TEXT,
   * INTEGER, and REAL also store unrelated scalar families. The serializer
   * therefore carries the declaration beside the physical type so an explicit
   * migration can translate an existing DateTime instead of reinterpreting its
   * bytes. Live introspection cannot recover this logical fact and omits it.
   */
  dateTime?: DateTimePhysicalForm | undefined;
  /** SQLite writer CHECK version; physical metadata, never a public point language. */
  geoPointEncoding?: "legacy" | "binary64" | undefined;
}

export interface PrimaryKeyDef {
  columns: string[];
  name?: string | undefined;
  /**
   * SQLite only: the table is `WITHOUT ROWID`, clustered by this key
   * (`Model.withoutRowid`). It lives on the key because it is a property of
   * how the key stores rows: a table without one cannot carry it, and a
   * change of it is the key's change (`dropPrimaryKey` + `addPrimaryKey`, a
   * recreation on SQLite). Absent on every other table and dialect, so their
   * snapshots and hashes are unchanged.
   */
  withoutRowid?: true | undefined;
}

export interface VectorIndexDef {
  readonly method: "hnsw" | "ivfflat";
  readonly metric: "cosine" | "l2" | "ip";
  readonly m?: number | undefined;
  readonly efConstruction?: number | undefined;
  readonly lists?: number | undefined;
  /** Physical pgvector opclass family; omitted for default `vector`, `"halfvec"` for `halfvec`. */
  readonly storage?: "halfvec" | undefined;
}

export interface IndexDef {
  name: string;
  columns: string[];
  unique: boolean;
  type?:
    | "btree"
    | "hash"
    | "gin"
    | "gist"
    | "fulltext"
    | "spatial"
    | "vector"
    | undefined;
  where?: string | undefined; // For partial indexes
  /** Vector ANN index configuration when `type === "vector"`. */
  vector?: VectorIndexDef | undefined;
  /** Text search language/config when `type === "fulltext"`. */
  language?: string | undefined;
  /**
   * An index in the database's own language (`Model.rawIndex`). `columns` are
   * the columns its template names, in the order they first appear, and it is
   * never unique, typed or partial whatever the text says. `hash` is
   * `rawIndexHash(template)`; only an introspected snapshot lacks `template`,
   * since a database holds the rendered text and VibORM's marker beside it.
   */
  raw?: RawIndexDef | undefined;
}

export interface RawIndexDef {
  readonly hash: string;
  readonly template?: string | undefined;
  readonly requires?: readonly string[] | undefined;
}

export interface ForeignKeyDef {
  name: string;
  columns: string[];
  referencedTable: string;
  referencedColumns: string[];
  onDelete?: ReferentialAction | undefined;
  onUpdate?: ReferentialAction | undefined;
}

export type ReferentialAction =
  | "cascade"
  | "setNull"
  | "restrict"
  | "noAction"
  | "setDefault";

export interface UniqueConstraintDef {
  name: string;
  columns: string[];
}

export interface EnumDef {
  name: string;
  values: string[];
}

/**
 * A CHECK constraint on a column a PostgreSQL enum recreation converts.
 *
 * A schema snapshot models no CHECK, so only `push` knows one: it reads it from
 * the live catalog while planning. The recreation drops it before its columns
 * become text, where PostgreSQL would re-parse it against the wrong type, and
 * adds it back under the same name once they are the enum again.
 */
export interface EnumDependentCheck {
  tableName: string;
  name: string;
  /** `pg_get_constraintdef`: `NOT VALID` included when it was never validated. */
  definition: string;
  /** The enum values its definition names as constants. */
  values: string[];
}

// =============================================================================
// DIFF OPERATIONS (resolved, ready to execute)
// =============================================================================

export type DiffOperation =
  | { type: "createTable"; table: TableDef }
  | { type: "dropTable"; tableName: string }
  | { type: "renameTable"; from: string; to: string }
  | { type: "addColumn"; tableName: string; column: ColumnDef }
  | { type: "dropColumn"; tableName: string; columnName: string }
  | { type: "renameColumn"; tableName: string; from: string; to: string }
  | {
      type: "alterColumn";
      tableName: string;
      columnName: string;
      from: ColumnDef;
      to: ColumnDef;
    }
  | { type: "createIndex"; tableName: string; index: IndexDef }
  | {
      type: "dropIndex";
      tableName: string;
      indexName: string;
      /**
       * A raw index's drop: its name never follows a column, so it need not
       * wait for a column rename (and a rollback then restores it after the
       * rename back, rendered with the column it names).
       */
      raw?: true | undefined;
    }
  | { type: "addForeignKey"; tableName: string; fk: ForeignKeyDef }
  | { type: "dropForeignKey"; tableName: string; fkName: string }
  | {
      type: "addUniqueConstraint";
      tableName: string;
      constraint: UniqueConstraintDef;
    }
  | { type: "dropUniqueConstraint"; tableName: string; constraintName: string }
  | { type: "addPrimaryKey"; tableName: string; primaryKey: PrimaryKeyDef }
  | { type: "dropPrimaryKey"; tableName: string; constraintName: string }
  | { type: "createView"; view: ViewDef }
  | {
      type: "dropView";
      viewName: string;
      /**
       * The view is a materialized one, as the snapshot holding it says:
       * PostgreSQL drops each kind with its own statement.
       */
      materialized?: true | undefined;
      /** A view declared `refresh: "auto"`: what the snapshot holding it says keeps it. */
      auto?: AutoViewDef | undefined;
    }
  | { type: "createEnum"; enumDef: EnumDef }
  | {
      type: "dropEnum";
      enumName: string;
      /**
       * Columns that depend on this enum.
       * Required for SQLite to know which columns need CHECK constraint removal.
       */
      dependentColumns?: Array<{ tableName: string; columnName: string }>;
    }
  | {
      type: "alterEnum";
      enumName: string;
      addValues?: string[] | undefined;
      removeValues?: string[] | undefined;
      /**
       * Full list of desired enum values (required when removing values)
       * Used to recreate the enum type in PostgreSQL
       */
      newValues?: string[] | undefined;
      /**
       * Columns that depend on this enum (required when removing values)
       * Each entry is { tableName, columnName }
       */
      dependentColumns?:
        | Array<{ tableName: string; columnName: string }>
        | undefined;
      /**
       * The live CHECK constraints on those columns (PostgreSQL push only;
       * offline generation cannot see them and leaves this unset).
       */
      dependentChecks?: EnumDependentCheck[] | undefined;
      /**
       * Global replacement values for removed enum values.
       * Used as fallback when no column-specific mapping exists.
       * Maps old value -> new value for data migration.
       *
       * Example: { "pending": "inactive" } - rows with "pending" become "inactive"
       * Use null to set rows to NULL: { "pending": null }
       */
      valueReplacements?: Record<string, string | null> | undefined;
      /**
       * Per-column replacement values for removed enum values.
       * Allows different columns to have different mappings.
       * Key is "tableName.columnName", value is the replacement map.
       *
       * Example: { "users.status": { "pending": "inactive" }, "orders.status": { "pending": "cancelled" } }
       */
      columnValueReplacements?:
        | Record<string, Record<string, string | null>>
        | undefined;
      /**
       * Default replacement for any removed values without explicit mapping.
       * Useful when the enum field has a default value - use that here.
       * Use null to set rows to NULL.
       *
       * Example: If your field has `.default("active")`, set defaultReplacement: "active"
       */
      defaultReplacement?: string | null | undefined;
    };

// =============================================================================
// AMBIGUOUS CHANGES (require user input to resolve)
// =============================================================================

/** Detected when columns are added AND dropped in the same table */
export type AmbiguousColumnChange = {
  type: "ambiguousColumn";
  tableName: string;
  droppedColumn: ColumnDef;
  addedColumn: ColumnDef;
};

/** Detected when tables are added AND dropped */
export type AmbiguousTableChange = {
  type: "ambiguousTable";
  droppedTable: string;
  addedTable: string;
  droppedTableDef: TableDef;
  addedTableDef: TableDef;
};

export type AmbiguousChange = AmbiguousColumnChange | AmbiguousTableChange;

/** User's resolution for an ambiguous change */
export type ChangeResolution =
  | { type: "rename" } // Treat as rename (preserve data)
  | { type: "addAndDrop" }; // Treat as separate add + drop (data loss)

// =============================================================================
// DIFF RESULT (output of differ, before resolution)
// =============================================================================

export interface DiffResult {
  /** Operations that are unambiguous and ready to execute */
  operations: DiffOperation[];
  /** Changes that need user input to resolve */
  ambiguousChanges: AmbiguousChange[];
}

// =============================================================================
// RESOLVER (handles ambiguous changes)
// =============================================================================

/** Callback to resolve ambiguous changes (used by CLI or programmatic API) */
export type Resolver = (
  changes: AmbiguousChange[]
) => Promise<Map<AmbiguousChange, ChangeResolution>>;

// =============================================================================
// UNIFIED RESOLVE CALLBACK
// =============================================================================

/**
 * Valid resolution results.
 * - "proceed": Accept the change (for destructive)
 * - "reject": Reject the change and abort
 * - "rename": Treat as a rename (for ambiguous)
 * - "addAndDrop": Treat as separate add + drop (for ambiguous)
 * - "enumMapped": Enum values have been mapped (for enumValueRemoval)
 */
export type ResolveResult =
  | "proceed"
  | "reject"
  | "rename"
  | "addAndDrop"
  | "enumMapped";

/**
 * Base properties shared by destructive and ambiguous changes.
 */
interface BaseResolveChange {
  /** The specific operation type */
  operation:
    | "dropTable"
    | "dropColumn"
    | "addColumn"
    | "alterColumn"
    | "renameTable"
    | "renameColumn";

  /** The table involved */
  table: string;

  /** The column involved (if applicable) */
  column?: string;

  /** Human-readable description of the change */
  description: string;

  /** Reject this change and abort the operation */
  reject(): "reject";
}

/**
 * A destructive change that will cause data loss.
 * Available methods: `proceed()`, `reject()`
 */
export interface DestructiveResolveChange extends BaseResolveChange {
  type: "destructive";

  /** Accept the destructive change (causes data loss) */
  proceed(): "proceed";
}

/**
 * An ambiguous change that could be a rename or add+drop.
 * Available methods: `rename()`, `addAndDrop()`, `reject()`
 */
export interface AmbiguousResolveChange extends BaseResolveChange {
  type: "ambiguous";

  /** The old name (for renames) */
  oldName?: string;

  /** The new name (for renames) */
  newName?: string;

  /** The old type (for alterColumn) */
  oldType?: string;

  /** The new type (for alterColumn) */
  newType?: string;

  /** Treat as a rename (preserves data) */
  rename(): "rename";

  /** Treat as separate add + drop (causes data loss) */
  addAndDrop(): "addAndDrop";
}

/**
 * An enum value removal that needs replacement mappings for a specific column.
 * Called once per column that uses the enum, allowing different mappings per column.
 * Available methods: `mapValues()`, `useNull()`, `reject()`
 */
export interface EnumValueRemovalChange {
  type: "enumValueRemoval";

  /** The enum name */
  enumName: string;

  /** The table containing the column */
  tableName: string;

  /** The column using this enum */
  columnName: string;

  /** Whether this column is nullable (if true, useNull() is safe) */
  isNullable: boolean;

  /** Values being removed */
  removedValues: string[];

  /** Available values to map to */
  availableValues: string[];

  /** Human-readable description */
  description: string;

  /**
   * Map removed values to replacement values.
   * @param replacements - Map of old value → new value (or null for NULL)
   */
  mapValues(replacements: Record<string, string | null>): "enumMapped";

  /**
   * Set all removed values to NULL.
   * This is a shorthand for mapValues where all values map to null.
   * Note: Only safe if the column is nullable.
   */
  useNull(): "enumMapped";

  /** Reject this change and abort the operation */
  reject(): "reject";
}

/**
 * A change that requires user resolution.
 * Use the type discriminant to determine which methods are available:
 * - `destructive`: `proceed()`, `reject()`
 * - `ambiguous`: `rename()`, `addAndDrop()`, `reject()`
 * - `enumValueRemoval`: `mapValues()`, `reject()`
 */
export type ResolveChange =
  | DestructiveResolveChange
  | AmbiguousResolveChange
  | EnumValueRemovalChange;

export type EnumResolutionDecision =
  | {
      readonly kind: "mapValues";
      readonly mappings: Record<string, string | null>;
    }
  | { readonly kind: "useNull" }
  | { readonly kind: "mixed" };

const enumResolutionDecisions = new WeakMap<
  ResolveChange,
  EnumResolutionDecision
>();

/** Internal authoritative decision made through an enum change's own methods. */
export function readEnumResolutionDecision(
  change: ResolveChange
): EnumResolutionDecision | undefined {
  return enumResolutionDecisions.get(change);
}

function recordEnumResolutionDecision(
  change: EnumValueRemovalChange,
  decision: Exclude<EnumResolutionDecision, { readonly kind: "mixed" }>
): void {
  const previous = enumResolutionDecisions.get(change);
  enumResolutionDecisions.set(
    change,
    previous !== undefined && previous.kind !== decision.kind
      ? { kind: "mixed" }
      : decision
  );
}

/**
 * Unified callback for resolving changes that need user input.
 * Called once per change, allowing granular control over each decision.
 *
 * @param change - The change requiring resolution
 * @returns The resolution decision (call a method on change to get this)
 *
 * @example
 * ```ts
 * resolve: async (change) => {
 *   console.log(change.description);
 *
 *   if (change.type === "destructive") {
 *     return confirm("Accept data loss?") ? change.proceed() : change.reject();
 *   }
 *
 *   if (change.type === "ambiguous") {
 *     return change.rename();
 *   }
 *
 *   if (change.type === "enumValueRemoval") {
 *     // Map removed enum values to new values
 *     return change.mapValues({
 *       'PENDING': 'INACTIVE',
 *       'OLD_VALUE': null,  // Set to NULL
 *     });
 *   }
 * }
 * ```
 */
export type ResolveCallback = (
  change: ResolveChange
) =>
  | Promise<ResolveResult | undefined | void>
  | ResolveResult
  | undefined
  | void;

/**
 * Create a destructive change object with resolution methods.
 */
export function createDestructiveChange(props: {
  operation: "dropTable" | "dropColumn" | "addColumn" | "alterColumn";
  table: string;
  column?: string;
  description: string;
}): DestructiveResolveChange {
  return {
    type: "destructive",
    ...props,
    proceed: () => "proceed",
    reject: () => "reject",
  };
}

/**
 * Create an ambiguous change object with resolution methods.
 */
export function createAmbiguousChange(props: {
  operation: "renameTable" | "renameColumn";
  table: string;
  column?: string;
  oldName?: string;
  newName?: string;
  oldType?: string;
  newType?: string;
  description: string;
}): AmbiguousResolveChange {
  return {
    type: "ambiguous",
    ...props,
    rename: () => "rename",
    addAndDrop: () => "addAndDrop",
    reject: () => "reject",
  };
}

/**
 * Create an enum value removal change object with resolution methods.
 */
export function createEnumValueRemovalChange(props: {
  enumName: string;
  tableName: string;
  columnName: string;
  isNullable: boolean;
  removedValues: string[];
  availableValues: string[];
  description: string;
}): EnumValueRemovalChange {
  const change: EnumValueRemovalChange = {
    type: "enumValueRemoval",
    ...props,
    mapValues: (replacements: Record<string, string | null>) => {
      const mappings: Record<string, string | null> = Object.create(null);
      for (const [value, replacement] of Object.entries(replacements)) {
        mappings[value] = replacement;
      }
      Object.freeze(mappings);
      recordEnumResolutionDecision(change, { kind: "mapValues", mappings });
      return "enumMapped";
    },
    useNull: () => {
      recordEnumResolutionDecision(change, { kind: "useNull" });
      return "enumMapped";
    },
    reject: () => "reject",
  };
  return change;
}

export type Dialect =
  | "postgresql"
  | "sqlite"
  | "mysql"
  | "surrealql"
  | "snowflake"
  | "bigquery"
  | "clickhouse";

/**
 * The durable estate target a migration history is generated for.
 *
 * PostgreSQL carries its schema because generated artifacts are
 * schema-qualified: a history generated for `billing` cannot be replayed as a
 * `public` estate. MySQL and SQLite arms carry ONLY their dialect — MySQL
 * artifacts are database-relative on purpose, so one estate deploys to
 * `app_dev`, `app_test` and `app_prod`, and SQLite has no namespace concept.
 *
 * This is the DURABLE compatibility claim, not the live execution destination.
 * The live destination is the adapter's namespace, which MySQL reads at its
 * live boundary and never persists here.
 */
export type MigrationTarget = (
  | { readonly dialect: "postgresql"; readonly namespace: string }
  | { readonly dialect: "mysql" }
  | { readonly dialect: "sqlite" }
  | { readonly dialect: "surrealql" }
  | { readonly dialect: "snowflake" }
  | { readonly dialect: "bigquery" }
  | { readonly dialect: "clickhouse" }
) & { readonly tables?: readonly string[] };
