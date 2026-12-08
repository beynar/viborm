import { sqliteGeoPointEncoding } from "../adapters/databases/sqlite/storage/geo-point";

/**
 * Schema Differ
 *
 * Compares two SchemaSnapshots and produces a list of DiffOperations,
 * detecting ambiguous changes that require user input.
 */

import { sameDecimalDescriptor } from "@validation/primitives/decimal-codec";
import { MigrationError, VibORMErrorCode } from "../errors";
import {
  decimalChangeNarrows,
  describeDecimalDomain,
  migrationDecimalStorageKind,
} from "./decimal";
import type { applyNativeRename } from "./native-rename";
import { inlineEnumValues } from "./push/enum-removals";
import {
  canonicalUniqueEntities,
  normalizeDefault,
  normalizeType,
} from "./push-fingerprint";
import type {
  AmbiguousChange,
  ColumnDef,
  DiffOperation,
  DiffResult,
  EnumDef,
  ForeignKeyDef,
  IndexDef,
  ReferentialAction,
  SchemaSnapshot,
  TableDef,
  UniqueConstraintDef,
} from "./types";
import { sortOperations } from "./utils";
import { dropViewOperation, sameAutoViewObjects } from "./view";

// =============================================================================
// PARTIAL-INDEX PREDICATE CANONICALIZATION (Decision 7.4)
// =============================================================================

/**
 * Asks the database for its own spelling of each declared index predicate.
 *
 * The differ has no connection of its own; the push path owns one and hands
 * this in (`planPush`). One call carries every predicate of one table, so the
 * round trip is paid once per table that has a partial index whose two
 * spellings differ — usually never, at most once per push.
 *
 * The result is positional. `undefined` at a position means the database did
 * not answer for that predicate, and the differ then treats it as
 * uncomparable — never as equal.
 */
export type IndexPredicateCanonicalizer = (
  tableName: string,
  predicates: readonly string[]
) => Promise<ReadonlyArray<string | undefined>>;

export interface DiffOptions {
  /**
   * Compares the declared SQLite DateTime storage vocabulary carried by V1
   * snapshots. Enable only when both sides preserve that declaration. Live
   * SQLite introspection cannot recover it from TEXT, INTEGER, or REAL and
   * therefore leaves this off so an unchanged push does not drift forever.
   */
  compareDateTimeDeclarations?: boolean;

  /**
   * Canonicalizes partial-index predicates through the live database. Omitted
   * by callers with no connection (`generate`, which diffs two snapshots) and
   * by dialects whose catalog stores the declared statement verbatim; the
   * differ then compares the two texts raw, which is the fail-closed reading.
   */
  canonicalizeIndexPredicate?: IndexPredicateCanonicalizer;

  /**
   * Recognizes a foreign key and a unique constraint by its SHAPE instead of by
   * its name — see `foreignKeyShape` below for why, and for what breaks without
   * it. Set by `planPush` from the migration driver's
   * `introspectionReadsConstraintNames` capability; left off by `generate`,
   * which diffs two snapshots the serializer wrote and where every name is
   * therefore the declared one.
   */
  matchConstraintsByShape?: boolean;

  /** Effectful planning admission; diagnostic diffs must retain drift evidence. */
  refuseConstraintNameChurn?: boolean;

  /** The exact producer's additional physical effects of an accepted rename. */
  projectRename?: typeof applyNativeRename;
}

/** What holds indexes: a table, or a materialized view. */
interface IndexHolder {
  readonly indexes?: readonly IndexDef[] | undefined;
}

/** Canonical spellings, keyed by table and by the predicate as declared. */
type CanonicalPredicates = ReadonlyMap<string, string>;

const EMPTY_CANONICAL_PREDICATES: CanonicalPredicates = new Map();

/** NUL joins the halves: no table name and no SQL text can contain one. */
function predicateKey(tableName: string, predicate: string): string {
  return `${tableName}\u0000${predicate}`;
}

/**
 * Asks the database for its spelling of every predicate that a partial index
 * present in both snapshots spells two ways.
 *
 * Scoped on purpose. A predicate only one side carries, or that both sides
 * spell identically, is settled without a round trip — so a schema with no
 * partial index, or one that already converged, costs nothing.
 */
async function canonicalizeChangedPredicates(
  currentTables: ReadonlyMap<string, IndexHolder>,
  desiredTables: ReadonlyMap<string, IndexHolder>,
  canonicalize: IndexPredicateCanonicalizer | undefined
): Promise<CanonicalPredicates> {
  if (!canonicalize) return EMPTY_CANONICAL_PREDICATES;

  const canonical = new Map<string, string>();

  for (const [tableName, desiredTable] of desiredTables) {
    const currentTable = currentTables.get(tableName);
    if (!currentTable) continue;

    const currentIndexes = new Map(
      (currentTable.indexes ?? []).map((i) => [i.name, i])
    );
    const pending = new Set<string>();

    for (const desiredIndex of desiredTable.indexes ?? []) {
      const currentIndex = currentIndexes.get(desiredIndex.name);
      if (!currentIndex) continue;
      const left = normalizeIndexWhere(currentIndex.where);
      const right = normalizeIndexWhere(desiredIndex.where);
      if (left === undefined || right === undefined || left === right) continue;
      pending.add(left);
      pending.add(right);
    }

    if (pending.size === 0) continue;

    const predicates = [...pending];
    const spellings = await canonicalize(tableName, predicates);
    for (const [position, predicate] of predicates.entries()) {
      const spelling = spellings[position];
      if (spelling !== undefined) {
        canonical.set(predicateKey(tableName, predicate), spelling);
      }
    }
  }

  return canonical;
}

// =============================================================================
// HELPER FUNCTIONS
// =============================================================================

function generatedColumnEqual(
  a: ColumnDef["generated"],
  b: ColumnDef["generated"]
): boolean {
  if (a === b) return true;
  if (!(a && b)) return false;
  return a.stored === b.stored && a.hash === b.hash;
}

function columnPropertiesEqual(
  a: ColumnDef,
  b: ColumnDef,
  compareDateTimeDeclarations: boolean
): boolean {
  return (
    normalizeType(a.type) === normalizeType(b.type) &&
    a.nullable === b.nullable &&
    Boolean(a.autoIncrement) === Boolean(b.autoIncrement) &&
    normalizeDefault(a.default, a.type) ===
      normalizeDefault(b.default, b.type) &&
    generatedColumnEqual(a.generated, b.generated) &&
    // The declared domain is compared beside the physical type, not instead of
    // it, because the two carry different amounts of the fact per dialect: a
    // PostgreSQL `numeric(10,5)` spells its whole domain in the type, while a
    // SQLite decimal is `INTEGER` (or `TEXT` for a list) at every precision and
    // scale there is. Left out, a SQLite descriptor change plans NOTHING —
    // the type is byte-identical on both sides — and the column silently keeps
    // storing coefficients at the old scale.
    sqliteGeoPointEncoding(a) === sqliteGeoPointEncoding(b) &&
    sameDecimalDescriptor(a.decimal, b.decimal) &&
    (!compareDateTimeDeclarations || a.dateTime === b.dateTime)
  );
}

function columnsEqual(
  a: ColumnDef,
  b: ColumnDef,
  compareDateTimeDeclarations: boolean
): boolean {
  return (
    a.name === b.name &&
    columnPropertiesEqual(a, b, compareDateTimeDeclarations)
  );
}

function columnsCanBeRenamed(a: ColumnDef, b: ColumnDef): boolean {
  if (normalizeType(a.type) === normalizeType(b.type)) return true;
  const aDecimalKind = migrationDecimalStorageKind(a);
  return (
    aDecimalKind !== undefined &&
    aDecimalKind === migrationDecimalStorageKind(b)
  );
}

function normalizeIndexType(type: IndexDef["type"]): string {
  // An index with no declared type is a B-tree on every dialect. The two
  // snapshot producers spell that differently — introspection reads "btree"
  // back from the Postgres/MySQL catalog, SQLite reports no type at all, and
  // the serializer leaves an undeclared type undefined — so the same index
  // must not read as a change.
  return type ?? "btree";
}

function normalizeIndexUnique(unique: IndexDef["unique"]): boolean {
  // `type`'s twin (above): the serializer leaves a plain `.index()`'s `unique`
  // undefined while every introspection reads a boolean back from the catalog,
  // so the same index must not read as a change. Left raw, every push re-plans
  // drop+create forever — and on MySQL the drop is a hard 1553 abort when the
  // declared index is the one InnoDB bound the FK to.
  return unique ?? false;
}

function normalizeIndexWhere(where: IndexDef["where"]): string | undefined {
  // `type`'s and `unique`'s third twin, and the one place the partial index's
  // two spellings are reconciled. The serializer passes the declared predicate
  // through untouched; the emitter writes ` WHERE ${where}`, and SQLite stores
  // that statement verbatim, padding and all. Reading it back consumes the
  // whitespace run that separates `WHERE` from the predicate, so a declaration
  // written with padding comes back without its leading part — the same index
  // in two spellings. Left raw, every push re-plans drop+create forever.
  const trimmed = where?.trim();
  return trimmed ? trimmed : undefined;
}

/**
 * The one place the two snapshots' predicates are compared, and the reader of
 * the canonical spellings the database supplied (Decision 7.4).
 *
 * `normalizeIndexWhere` above reconciles the *padding* of one text; it cannot
 * reconcile two texts. PostgreSQL's catalog does not store the declared
 * statement — `pg_get_expr(indpred, indrelid)` deparses it, so a declared
 * `published = true` reads back as `(published = true)`, and every push drops
 * and re-creates every partial index. No client-side normalization closes that
 * while staying fail-closed: flatten whitespace and parentheses and
 * `a AND (b OR c)` starts comparing equal to `(a AND b) OR c`, so a real change
 * would stop being seen. So the database is asked, and `canonical` holds what
 * it answered. Two predicates are the same predicate only when BOTH were
 * canonicalized and the two canonical spellings are identical.
 */
function indexWhereEqual(
  tableName: string,
  a: IndexDef,
  b: IndexDef,
  canonical: CanonicalPredicates
): boolean {
  const left = normalizeIndexWhere(a.where);
  const right = normalizeIndexWhere(b.where);
  if (left === right) return true;
  // A predicate that appears or disappears is a real change on every dialect,
  // and no round trip can make a partial index equal to a total one.
  if (left === undefined || right === undefined) return false;

  const leftCanonical = canonical.get(predicateKey(tableName, left));
  const rightCanonical = canonical.get(predicateKey(tableName, right));
  // Fail closed. Without both spellings — no canonicalizer, a dialect that has
  // none, a connection that refused, a predicate the database could not parse —
  // two texts that do not read alike stay a change.
  return leftCanonical !== undefined && leftCanonical === rightCanonical;
}

function vectorIndexEqual(
  a: IndexDef["vector"],
  b: IndexDef["vector"]
): boolean {
  if (a === b) return true;
  if (!(a && b)) return false;
  return (
    a.method === b.method &&
    a.metric === b.metric &&
    a.m === b.m &&
    a.efConstruction === b.efConstruction &&
    a.lists === b.lists &&
    a.storage === b.storage
  );
}

function indexesEqual(
  tableName: string,
  a: IndexDef,
  b: IndexDef,
  canonical: CanonicalPredicates
): boolean {
  // A raw index equals only a raw index of the same text over the same
  // columns: a hand-made index under its name is replaced by it.
  if (a.raw || b.raw)
    return (
      a.name === b.name &&
      a.raw?.hash === b.raw?.hash &&
      arraysEqual(a.columns, b.columns)
    );
  return (
    a.name === b.name &&
    normalizeIndexUnique(a.unique) === normalizeIndexUnique(b.unique) &&
    arraysEqual(a.columns, b.columns) &&
    normalizeIndexType(a.type) === normalizeIndexType(b.type) &&
    (a.language ?? undefined) === (b.language ?? undefined) &&
    vectorIndexEqual(a.vector, b.vector) &&
    indexWhereEqual(tableName, a, b, canonical)
  );
}

function arraysEqual<T>(a: T[], b: T[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((val, idx) => val === b[idx]);
}

// =============================================================================
// CONSTRAINT IDENTITY
// =============================================================================

function normalizeReferentialAction(
  action: ReferentialAction | undefined
): ReferentialAction {
  // `normalizeIndexUnique`'s twin on the foreign-key side. Every introspection
  // reads a concrete action back from the catalog — "NO ACTION" when the DDL
  // declared none — while a snapshot may leave it undefined, and both spell the
  // same constraint: SQLite and MySQL omit the clause for `noAction`,
  // PostgreSQL writes `ON DELETE NO ACTION`, which is what omitting it means.
  // Left raw, the same key reads as a change and is dropped and re-added on
  // every push.
  return action ?? "noAction";
}

/**
 * What a foreign key IS, with the name left out: the columns it binds, what
 * they point at, and what happens on delete and on update. NUL joins the
 * columns and SOH the parts — no SQL identifier and no action name holds
 * either, so two shapes read alike only when every part does.
 *
 * The name is left out because on some dialects it is not readable. On
 * PostgreSQL and MySQL the catalog carries the name the DDL gave the
 * constraint, so a name IS an identity there and the differ matches on it.
 * SQLite carries no name for either constraint this file matches:
 * `PRAGMA foreign_key_list` has no name column at all, so introspection
 * synthesises `<table>_fk_<n>`, and an inline `CONSTRAINT x UNIQUE (...)` is
 * reported only under SQLite's own `sqlite_autoindex_<table>_<n>`. Matched by
 * name, the declared constraint is therefore missing and the read one extra on
 * every push of an unchanged schema, forever — and the two repairs the differ
 * plans are both wrong:
 *
 *   - the foreign key is dropped and re-added, and SQLite has no
 *     `ALTER TABLE ADD FOREIGN KEY`, so each of those rebuilds the whole table
 *     — copy included — twice per push, for a schema nobody edited;
 *   - the unique constraint's drop is `DROP INDEX "sqlite_autoindex_..."`,
 *     which SQLite refuses ("index associated with UNIQUE or PRIMARY KEY
 *     constraint cannot be dropped"), so the SECOND push of any SQLite schema
 *     carrying a compound unique fails outright.
 *
 * So where the name cannot be read, the shape is the identity: two constraints
 * of one shape are one constraint, whatever the reader called them.
 */
function foreignKeyShape(fk: ForeignKeyDef): string {
  return [
    fk.columns.join("\u0000"),
    fk.referencedTable,
    fk.referencedColumns.join("\u0000"),
    normalizeReferentialAction(fk.onDelete),
    normalizeReferentialAction(fk.onUpdate),
  ].join("\u0001");
}

/** `foreignKeyShape`'s twin: a unique constraint is its column list. */
function uniqueConstraintShape(constraint: UniqueConstraintDef): string {
  return constraint.columns.join("\u0000");
}

/**
 * Pairs each `current` constraint with the `desired` one it is, under whichever
 * identity the dialect supports, and reports what `desired` had left over.
 *
 * Multisets, not maps, on purpose. A database written before
 * `SQLite3MigrationDriver.getCurrentTable` learned to replay the batch can hold
 * several byte-identical foreign keys on one table — they accumulated, one per
 * push, without bound. Keying by identity alone would collapse those into one
 * entry and leave the extras attached forever; pairing k of n leaves n-k
 * unmatched, and unmatched is what gets dropped.
 */
function matchByIdentity<T>(
  current: readonly T[],
  desired: readonly T[],
  identityOf: (item: T) => string,
  equal?: (from: T, to: T) => boolean
): { matches: Array<T | undefined>; unmatchedDesired: T[] } {
  const availableByIdentity = new Map<string, number[]>();
  for (const [position, item] of desired.entries()) {
    const identity = identityOf(item);
    const positions = availableByIdentity.get(identity);
    if (positions) {
      positions.push(position);
    } else {
      availableByIdentity.set(identity, [position]);
    }
  }

  const consumed = new Set<number>();
  const matches: Array<T | undefined> = new Array(current.length).fill(
    undefined
  );
  // First pass: prefer exact structural matches when duplicate projected
  // identities exist (e.g. a renamed derived index colliding with an existing
  // explicitly named index of the same destination name).
  if (equal) {
    for (const [index, item] of current.entries()) {
      const positions = availableByIdentity.get(identityOf(item));
      if (!positions || positions.length === 0) continue;
      const hit = positions.findIndex((pos) => equal(item, desired[pos]!));
      if (hit === -1) continue;
      const [position] = positions.splice(hit, 1);
      consumed.add(position!);
      matches[index] = desired[position!];
    }
  }
  for (const [index, item] of current.entries()) {
    if (matches[index] !== undefined) continue;
    const position = availableByIdentity.get(identityOf(item))?.shift();
    if (position === undefined) continue;
    consumed.add(position);
    matches[index] = desired[position];
  }

  return {
    matches,
    unmatchedDesired: desired.filter(
      (_, position) => !consumed.has(position)
    ) as T[],
  };
}

/**
 * A table's keyed members: each current one is dropped when nothing desired
 * matches it, or dropped and re-added when its match differs; each unmatched
 * desired one is then added. Current order first, then desired order.
 */
function diffKeyed<T>(
  current: readonly T[],
  desired: readonly T[],
  identityOf: (item: T) => string,
  equal: (from: T, to: T) => boolean,
  drop: (item: T) => DiffOperation,
  add: (item: T) => DiffOperation
): DiffOperation[] {
  const { matches, unmatchedDesired } = matchByIdentity(
    current,
    desired,
    identityOf,
    equal
  );
  return [
    ...current.flatMap((item, position) => {
      const match = matches[position];
      if (match === undefined) return [drop(item)];
      return equal(item, match) ? [] : [drop(item), add(match)];
    }),
    ...unmatchedDesired.map(add),
  ];
}

/** The index operations of one table or materialized view, by name. */
function diffIndexes(
  relation: string,
  current: readonly IndexDef[],
  desired: readonly IndexDef[],
  canonical: CanonicalPredicates
): DiffOperation[] {
  return diffKeyed(
    current,
    desired,
    (index) => index.name,
    (from, to) => indexesEqual(relation, from, to, canonical),
    (index) => ({
      type: "dropIndex",
      tableName: relation,
      indexName: index.name,
      ...(index.raw ? { raw: true } : {}),
    }),
    (index) => ({ type: "createIndex", tableName: relation, index })
  );
}

function enumsEqual(a: EnumDef, b: EnumDef): boolean {
  return a.name === b.name && arraysEqual(a.values, b.values);
}

// =============================================================================
// TABLE DIFFER
// =============================================================================

interface TableDiffResult {
  operations: DiffOperation[];
  ambiguousChanges: AmbiguousChange[];
}

function refuseConstraintNameMismatch(
  table: string,
  actual: string,
  desired: string
): never {
  throw new MigrationError(
    `Constraint "${table}.${actual}" enforces "${desired}" under different name; rename or drop first.`,
    VibORMErrorCode.FEATURE_NOT_SUPPORTED,
    { meta: { table, constraint: actual } }
  );
}

function checkConstraintNameChurn<T extends { readonly name: string }>(
  tableName: string,
  currentList: readonly T[],
  desiredList: readonly T[],
  shapeOf: (item: T) => string
): void {
  for (const constraint of desiredList) {
    if (currentList.some((actual) => actual.name === constraint.name)) continue;
    const actual = currentList.find(
      (candidate) => shapeOf(candidate) === shapeOf(constraint)
    );
    if (actual)
      refuseConstraintNameMismatch(tableName, actual.name, constraint.name);
  }
}

function diffTable(
  tableName: string,
  current: TableDef,
  desired: TableDef,
  canonical: CanonicalPredicates,
  matchConstraintsByShape: boolean,
  compareDateTimeDeclarations: boolean,
  refuseConstraintNameChurn: boolean,
  projectRename: DiffOptions["projectRename"]
): TableDiffResult {
  const operations: DiffOperation[] = [];
  const ambiguousChanges: AmbiguousChange[] = [];

  if (!matchConstraintsByShape && refuseConstraintNameChurn) {
    checkConstraintNameChurn(
      tableName,
      current.foreignKeys,
      desired.foreignKeys,
      foreignKeyShape
    );
    checkConstraintNameChurn(
      tableName,
      current.uniqueConstraints,
      desired.uniqueConstraints,
      uniqueConstraintShape
    );
    const currentPk = current.primaryKey,
      desiredPk = desired.primaryKey;
    if (
      currentPk &&
      desiredPk &&
      arraysEqual(currentPk.columns, desiredPk.columns)
    ) {
      const actual = currentPk.name ?? `${tableName}_pkey`,
        wanted = desiredPk.name ?? `${tableName}_pkey`;
      if (actual !== wanted)
        refuseConstraintNameMismatch(tableName, actual, wanted);
    }
  }

  // Build column maps
  const currentColumns = new Map(current.columns.map((c) => [c.name, c]));
  const desiredColumns = new Map(desired.columns.map((c) => [c.name, c]));

  // Find dropped and added columns
  const droppedColumns: ColumnDef[] = [];
  const addedColumns: ColumnDef[] = [];

  for (const [name, col] of currentColumns) {
    if (!desiredColumns.has(name)) {
      droppedColumns.push(col);
    }
  }

  for (const [name, col] of desiredColumns) {
    if (!currentColumns.has(name)) {
      addedColumns.push(col);
    }
  }

  // Detect potential column renames (ambiguous changes)
  // A rename is suspected when a column is dropped and another is added
  // with compatible types
  const usedDropped = new Set<string>();
  const usedAdded = new Set<string>();

  // The dropped column as the rename would leave it: a type derived from its
  // name (a PostgreSQL per-column enum) follows the column.
  const asRenamed = (dropped: ColumnDef, added: ColumnDef): ColumnDef =>
    projectRename?.(
      { tables: [current] },
      { type: "renameColumn", tableName, from: dropped.name, to: added.name }
    ).tables[0]?.columns.find((column) => column.name === added.name) ??
    dropped;

  for (const dropped of droppedColumns) {
    for (const added of addedColumns) {
      if (usedDropped.has(dropped.name) || usedAdded.has(added.name)) continue;

      if (columnsCanBeRenamed(asRenamed(dropped, added), added)) {
        // This could be a rename - mark as ambiguous
        ambiguousChanges.push({
          type: "ambiguousColumn",
          tableName,
          droppedColumn: dropped,
          addedColumn: added,
        });
        usedDropped.add(dropped.name);
        usedAdded.add(added.name);
      }
    }
  }

  // Add operations for non-ambiguous drops and adds
  for (const dropped of droppedColumns) {
    if (!usedDropped.has(dropped.name)) {
      operations.push({
        type: "dropColumn",
        tableName,
        columnName: dropped.name,
      });
    }
  }

  for (const added of addedColumns) {
    if (!usedAdded.has(added.name)) {
      operations.push({
        type: "addColumn",
        tableName,
        column: added,
      });
    }
  }

  // Check for column modifications (same name, different properties)
  for (const [name, desiredCol] of desiredColumns) {
    const currentCol = currentColumns.get(name);
    if (
      currentCol &&
      !columnsEqual(currentCol, desiredCol, compareDateTimeDeclarations)
    ) {
      const previousValues = inlineEnumValues(currentCol.type);
      const nextValues = inlineEnumValues(desiredCol.type);
      if (
        previousValues &&
        nextValues &&
        normalizeType(currentCol.type) !== normalizeType(desiredCol.type)
      ) {
        operations.push({
          type: "alterEnum",
          enumName: desiredCol.type,
          newValues: nextValues,
          addValues: nextValues.filter(
            (value) => !previousValues.includes(value)
          ),
          removeValues: previousValues.filter(
            (value) => !nextValues.includes(value)
          ),
          dependentColumns: [{ tableName, columnName: name }],
        });
        const converted = { ...currentCol, type: desiredCol.type };
        if (
          !columnPropertiesEqual(
            converted,
            desiredCol,
            compareDateTimeDeclarations
          )
        )
          operations.push({
            type: "alterColumn",
            tableName,
            columnName: name,
            from: converted,
            to: desiredCol,
          });
      } else {
        operations.push({
          type: "alterColumn",
          tableName,
          columnName: name,
          from: currentCol,
          to: desiredCol,
        });
      }
    }
  }

  // Foreign keys and uniques match under whichever identity this dialect's
  // introspection supports (see `foreignKeyShape`). Under shape identity a
  // pair IS one shape, so a changed definition — a referential action, a
  // referenced column — is the name-identity dialects' drop and re-add.
  operations.push(
    ...diffIndexes(tableName, current.indexes, desired.indexes, canonical),
    ...diffKeyed(
      current.foreignKeys,
      desired.foreignKeys,
      matchConstraintsByShape ? foreignKeyShape : (fk) => fk.name,
      (from, to) => foreignKeyShape(from) === foreignKeyShape(to),
      (fk) => ({ type: "dropForeignKey", tableName, fkName: fk.name }),
      (fk) => ({ type: "addForeignKey", tableName, fk })
    ),
    ...diffKeyed(
      current.uniqueConstraints,
      desired.uniqueConstraints,
      matchConstraintsByShape ? uniqueConstraintShape : (uq) => uq.name,
      (from, to) => uniqueConstraintShape(from) === uniqueConstraintShape(to),
      (uq) => ({
        type: "dropUniqueConstraint",
        tableName,
        constraintName: uq.name,
      }),
      (constraint) => ({ type: "addUniqueConstraint", tableName, constraint })
    )
  );

  // Diff primary key
  const currentPk = current.primaryKey;
  const desiredPk = desired.primaryKey;

  if (currentPk && !desiredPk) {
    operations.push({
      type: "dropPrimaryKey",
      tableName,
      constraintName: currentPk.name || `${tableName}_pkey`,
    });
  } else if (!currentPk && desiredPk) {
    operations.push({
      type: "addPrimaryKey",
      tableName,
      primaryKey: desiredPk,
    });
  } else if (
    currentPk &&
    desiredPk &&
    (!arraysEqual(currentPk.columns, desiredPk.columns) ||
      currentPk.withoutRowid !== desiredPk.withoutRowid)
  ) {
    operations.push({
      type: "dropPrimaryKey",
      tableName,
      constraintName: currentPk.name || `${tableName}_pkey`,
    });
    operations.push({
      type: "addPrimaryKey",
      tableName,
      primaryKey: desiredPk,
    });
  }

  return { operations, ambiguousChanges };
}

// =============================================================================
// MAIN DIFFER
// =============================================================================

/**
 * Compares two schema snapshots and returns the operations needed to
 * transform the current schema into the desired schema.
 */
export async function diff(
  physicalCurrent: SchemaSnapshot,
  physicalDesired: SchemaSnapshot,
  options: DiffOptions = {}
): Promise<DiffResult> {
  const current = canonicalUniqueEntities(physicalCurrent);
  const desired = canonicalUniqueEntities(physicalDesired);
  const operations: DiffOperation[] = [];
  const ambiguousChanges: AmbiguousChange[] = [];

  // Logical polymorphic vocabulary is persisted only in authored snapshots.
  // Never publish an empty transition which changes the meaning of stored ids.
  for (const previous of current.polymorphicStorage ?? []) {
    const next = desired.polymorphicStorage?.find(
      (item) =>
        item.ownerTable === previous.ownerTable &&
        item.relation === previous.relation &&
        item.kind === previous.kind
    );
    if (!next) continue;
    for (const member of previous.members) {
      const destination = next.members.find(
        (item) => item.publicType === member.publicType
      );
      if (
        destination &&
        (destination.storedType !== member.storedType ||
          destination.targetTable !== member.targetTable)
      ) {
        throw new MigrationError(
          `Polymorphic "${previous.ownerTable}.${previous.relation}" changes "${member.publicType}" mapping; author manual transition.`,
          VibORMErrorCode.MIGRATION_DESTRUCTIVE_REJECTED
        );
      }
    }
  }

  // Build table maps
  const currentTables = new Map(current.tables.map((t) => [t.name, t]));
  const desiredTables = new Map(desired.tables.map((t) => [t.name, t]));
  const currentViews = new Map(
    (current.views ?? []).map((view) => [view.name, view])
  );
  const desiredViews = new Map(
    (desired.views ?? []).map((view) => [view.name, view])
  );
  // A view that keeps its hash keeps its rows; a materialized one has its
  // indexes compared as a table's are. A view kept by triggers keeps them
  // only with each of its keepers, as a hand can drop one.
  const keptViews = [...desiredViews.keys()].filter((name) => {
    const desiredView = desiredViews.get(name)!;
    const currentView = currentViews.get(name);
    return (
      currentView?.hash === desiredView.hash &&
      sameAutoViewObjects(currentView, desiredView)
    );
  });

  const canonicalPredicates = await canonicalizeChangedPredicates(
    new Map<string, IndexHolder>([
      ...currentTables,
      ...keptViews.map((name) => [name, currentViews.get(name)!] as const),
    ]),
    new Map<string, IndexHolder>([
      ...desiredTables,
      ...keptViews.map((name) => [name, desiredViews.get(name)!] as const),
    ]),
    options.canonicalizeIndexPredicate
  );

  // Find dropped and added tables
  const droppedTables: string[] = [];
  const addedTables: string[] = [];

  for (const [name] of currentTables) {
    if (!desiredTables.has(name)) {
      droppedTables.push(name);
    }
  }

  for (const [name] of desiredTables) {
    if (!currentTables.has(name)) {
      addedTables.push(name);
    }
  }

  // Detect potential table renames (ambiguous changes)
  const usedDropped = new Set<string>();
  const usedAdded = new Set<string>();

  // Similarity orders questions, never answers them: even a zero-overlap
  // drop/create pair still requires an explicit author decision. Present the
  // strongest matches first so an unrelated drop cannot consume a clear rename.
  const candidates = droppedTables
    .flatMap((droppedName) => {
      const droppedTable = currentTables.get(droppedName)!;
      return addedTables.map((addedName) => {
        const addedTable = desiredTables.get(addedName)!;
        const matchingColumns = droppedTable.columns.filter((column) =>
          addedTable.columns.some((other) => columnsEqual(column, other, true))
        ).length;
        const matchingNames = droppedTable.columns.filter((column) =>
          addedTable.columns.some((other) => column.name === other.name)
        ).length;
        return {
          droppedName,
          addedName,
          droppedTable,
          addedTable,
          matchingColumns,
          matchingNames,
        };
      });
    })
    .sort(
      (a, b) =>
        b.matchingNames - a.matchingNames ||
        b.matchingColumns - a.matchingColumns
    );
  for (const candidate of candidates) {
    const { droppedName, addedName, droppedTable, addedTable } = candidate;
    if (usedDropped.has(droppedName) || usedAdded.has(addedName)) continue;
    ambiguousChanges.push({
      type: "ambiguousTable",
      droppedTable: droppedName,
      addedTable: addedName,
      droppedTableDef: droppedTable,
      addedTableDef: addedTable,
    });
    usedDropped.add(droppedName);
    usedAdded.add(addedName);
  }

  // Add operations for non-ambiguous table drops and creates
  for (const name of droppedTables) {
    if (!usedDropped.has(name)) {
      operations.push({ type: "dropTable", tableName: name });
    }
  }

  for (const name of addedTables) {
    if (!usedAdded.has(name)) {
      const table = desiredTables.get(name)!;
      operations.push({ type: "createTable", table });
    }
  }

  // Diff existing tables
  for (const [name, desiredTable] of desiredTables) {
    const currentTable = currentTables.get(name);
    if (currentTable) {
      const tableDiff = diffTable(
        name,
        currentTable,
        desiredTable,
        canonicalPredicates,
        options.matchConstraintsByShape ?? false,
        options.compareDateTimeDeclarations ?? false,
        options.refuseConstraintNameChurn ?? false,
        options.projectRename
      );
      operations.push(...tableDiff.operations);
      ambiguousChanges.push(...tableDiff.ambiguousChanges);
    }
  }

  // Diff enums (PostgreSQL specific)
  if (current.enums || desired.enums) {
    const currentEnums = new Map((current.enums || []).map((e) => [e.name, e]));
    const desiredEnums = new Map((desired.enums || []).map((e) => [e.name, e]));
    const droppedTables = new Set(
      operations
        .filter((op) => op.type === "dropTable")
        .map((op) => op.tableName)
    );
    const droppedColumns = new Set(
      operations
        .filter((op) => op.type === "dropColumn")
        .map((op) => `${op.tableName}\0${op.columnName}`)
    );
    const dependentColumnsOf = (enumName: string, excludeDropped = false) => {
      const cols = current.tables.flatMap((table) =>
        excludeDropped && droppedTables.has(table.name)
          ? []
          : table.columns.flatMap((column) =>
              (column.type === enumName || column.type === `${enumName}[]`) &&
              !(
                excludeDropped &&
                droppedColumns.has(`${table.name}\0${column.name}`)
              )
                ? [{ tableName: table.name, columnName: column.name }]
                : []
            )
      );
      return cols.length > 0 ? cols : undefined;
    };

    // Dropped enums
    for (const [name] of currentEnums) {
      if (!desiredEnums.has(name)) {
        operations.push({
          type: "dropEnum",
          enumName: name,
          dependentColumns: dependentColumnsOf(name),
        });
      }
    }

    // Added enums
    for (const [name, enumDef] of desiredEnums) {
      if (!currentEnums.has(name)) {
        operations.push({ type: "createEnum", enumDef });
      }
    }

    // Modified enums
    for (const [name, desiredEnum] of desiredEnums) {
      const currentEnum = currentEnums.get(name);
      if (currentEnum && !enumsEqual(currentEnum, desiredEnum)) {
        const addValues = desiredEnum.values.filter(
          (v) => !currentEnum.values.includes(v)
        );
        const removeValues = currentEnum.values.filter(
          (v) => !desiredEnum.values.includes(v)
        );

        if (
          addValues.length > 0 ||
          removeValues.length > 0 ||
          !arraysEqual(currentEnum.values, desiredEnum.values)
        ) {
          operations.push({
            type: "alterEnum",
            enumName: name,
            addValues: addValues.length > 0 ? addValues : undefined,
            removeValues: removeValues.length > 0 ? removeValues : undefined,
            newValues: desiredEnum.values,
            dependentColumns: dependentColumnsOf(name, true),
          });
        }
      }
    }
  }

  // A view is its hash: a changed one is dropped and created again (with its
  // indexes), one side only is created or dropped, and one that keeps it has
  // its indexes diffed, so a new index does not compute a materialized view
  // again. What the program does under a view that keeps its hash is
  // `withViewReplacements`, once the program is resolved.
  for (const [name, view] of currentViews) {
    if (!keptViews.includes(name)) operations.push(dropViewOperation(view));
  }
  for (const [name, view] of desiredViews) {
    if (!keptViews.includes(name))
      operations.push({ type: "createView", view });
  }
  for (const name of keptViews)
    operations.push(
      ...diffIndexes(
        name,
        currentViews.get(name)!.indexes ?? [],
        desiredViews.get(name)!.indexes ?? [],
        canonicalPredicates
      )
    );

  // Sort operations for proper execution order
  return {
    operations: sortOperations(
      operations.map((operation): DiffOperation => {
        if (operation.type === "createTable")
          return {
            ...operation,
            table:
              physicalDesired.tables.find(
                (table) => table.name === operation.table.name
              ) ?? operation.table,
          };
        if (operation.type === "addUniqueConstraint") {
          const index = physicalDesired.tables
            .find((table) => table.name === operation.tableName)
            ?.indexes.find((item) => item.name === operation.constraint.name);
          if (index)
            return {
              type: "createIndex",
              tableName: operation.tableName,
              index,
            };
        }
        if (operation.type === "dropUniqueConstraint") {
          const index = physicalCurrent.tables
            .find((table) => table.name === operation.tableName)
            ?.indexes.find((item) => item.name === operation.constraintName);
          if (index)
            return {
              type: "dropIndex",
              tableName: operation.tableName,
              indexName: index.name,
            };
        }
        return operation;
      }),
      { currentSchema: physicalCurrent }
    ),
    ambiguousChanges,
  };
}

// =============================================================================
// DESTRUCTIVE OPERATION CHECKS
// =============================================================================

/** The one destructive-operation classification used by every consumer. */
export function isDestructiveOperation(operation: DiffOperation): boolean {
  if (operation.type === "alterEnum")
    return (operation.removeValues?.length ?? 0) > 0;
  if (operation.type === "addColumn")
    return (
      !operation.column.nullable &&
      operation.column.default === undefined &&
      operation.column.generated === undefined
    );
  if (operation.type === "dropTable" || operation.type === "dropColumn") {
    return true;
  }
  return (
    operation.type === "alterColumn" &&
    (normalizeType(operation.from.type) !== normalizeType(operation.to.type) ||
      (operation.from.nullable && !operation.to.nullable) ||
      Boolean(operation.from.generated) !== Boolean(operation.to.generated) ||
      decimalChangeNarrows(operation.from, operation.to))
  );
}

/** What each destructive column alteration risks, one sentence per risk. */
export function getDestructiveOperationDescriptions(
  operations: DiffOperation[]
): string[] {
  const descriptions: string[] = [];

  for (const op of operations) {
    if (op.type === "alterColumn") {
      const col = `"${op.tableName}"."${op.columnName}"`;
      if (normalizeType(op.from.type) !== normalizeType(op.to.type))
        descriptions.push(
          `Change type of ${col} from ${op.from.type} to ${op.to.type} (may lose data)`
        );
      if (op.from.nullable && !op.to.nullable)
        descriptions.push(`Make ${col} NOT NULL (fails if NULLs exist)`);
      if (Boolean(op.from.generated) !== Boolean(op.to.generated))
        descriptions.push(
          `Convert ${col} ${op.to.generated ? "to" : "from"} a generated column (may discard stored values)`
        );
      if (
        op.from.decimal &&
        op.to.decimal &&
        decimalChangeNarrows(op.from, op.to)
      )
        descriptions.push(
          `Narrow ${col} from ${describeDecimalDomain(op.from.decimal)} to ${describeDecimalDomain(op.to.decimal)}`
        );
    }
  }

  return descriptions;
}
