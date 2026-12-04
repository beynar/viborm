import { renderQualifiedIdentifier } from "../sql/identifiers";
/**
 * Driver catalog probes. These are the only checks the ORM proves read-only.
 * Manual trusted-read checks are a different arm.
 */

import type { AnyDriver } from "../drivers/driver";
import { MigrationError, VibORMErrorCode } from "../errors";
import type { BoundMigrationDriver, MigrationDriver } from "./drivers";
import { RAW_INDEX_MARKER_PREFIX, rawIndexMarker } from "./raw-index";
import type {
  AutoViewObject,
  DiffOperation,
  ForeignKeyDef,
  IndexDef,
} from "./types";
import type { MigrationParameterV1 } from "./v1-types";

export interface CatalogProbe {
  readonly id: string;
  readonly sql: string;
  readonly parameters: readonly MigrationParameterV1[];
  readonly equals: boolean;
}

type CatalogProbeLifetime = "live-command" | "stored-artifact";

function namespace(driver: MigrationDriver): string | undefined {
  return (
    driver.namespace ??
    (driver.target?.dialect === "postgresql"
      ? driver.target.namespace
      : undefined)
  );
}

function boundCatalogNamespace(driver: MigrationDriver): string {
  const value = namespace(driver);
  if (value) return value;
  throw new MigrationError(
    "Catalog probe requires a bound migration namespace",
    VibORMErrorCode.MIGRATION_INVALID_STATE,
    { meta: { driver: driver.dialect } }
  );
}

function stringParam(value: string): MigrationParameterV1 {
  return { kind: "string", value };
}

function mysqlNamespaceParam(
  driver: MigrationDriver,
  lifetime: CatalogProbeLifetime
): MigrationParameterV1 {
  return lifetime === "stored-artifact"
    ? { kind: "target-namespace" }
    : stringParam(boundCatalogNamespace(driver));
}

const PG_CLASS_NS =
  "pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace";
const existsSql = (from: string, where: string) =>
  `SELECT EXISTS (SELECT 1 FROM ${from} WHERE ${where})`;
const strParams = (...values: string[]) => values.map(stringParam);
const pgParams = (driver: MigrationDriver, ...names: string[]) =>
  strParams(boundCatalogNamespace(driver), ...names);
const myParams = (
  driver: MigrationDriver,
  lifetime: CatalogProbeLifetime,
  ...names: string[]
) => [mysqlNamespaceParam(driver, lifetime), ...strParams(...names)];
const sqliteMaster = (type: string) =>
  existsSql("sqlite_master", `type = '${type}' AND name = ?`);

const existsProbe = (
  kind: string,
  name: string,
  exists: boolean,
  sql: string,
  parameters: readonly MigrationParameterV1[]
): CatalogProbe => ({
  id: `${kind}:${exists ? "exists" : "absent"}:${name}`,
  sql,
  parameters,
  equals: exists,
});

const probePair = (
  creating: boolean,
  make: (exists: boolean) => CatalogProbe
): { pre: CatalogProbe; post: CatalogProbe } => ({
  pre: make(!creating),
  post: make(creating),
});

export function tableExistsProbe(
  driver: MigrationDriver,
  tableName: string,
  exists: boolean,
  lifetime: CatalogProbeLifetime = "live-command"
): CatalogProbe {
  const d = driver.dialect;
  const [sql, params] =
    d === "surrealql"
      ? [
          "RETURN [{ present: (INFO FOR DB STRUCTURE).tables.name CONTAINS $p1 }]",
          strParams(tableName),
        ]
      : d === "postgresql"
        ? [
            existsSql(
              PG_CLASS_NS,
              "n.nspname = $1 AND c.relname = $2 AND c.relkind IN ('r', 'p')"
            ),
            pgParams(driver, tableName),
          ]
        : d === "mysql"
          ? [
              existsSql(
                "information_schema.tables",
                "table_schema = ? AND table_name = ?"
              ),
              myParams(driver, lifetime, tableName),
            ]
          : [sqliteMaster("table"), strParams(tableName)];
  return existsProbe("table", tableName, exists, sql, params);
}

export function viewExistsProbe(
  driver: MigrationDriver,
  viewName: string,
  exists: boolean,
  lifetime: CatalogProbeLifetime = "live-command",
  materialized = false
): CatalogProbe {
  const kind = materialized ? "materialized-view" : "view";
  const d = driver.dialect;
  const [sql, params] =
    d === "surrealql"
      ? [
          "RETURN [{ present: (INFO FOR DB STRUCTURE).tables.filter(|$t| $t.view != NONE).name CONTAINS $p1 }]",
          strParams(viewName),
        ]
      : d === "postgresql"
        ? [
            existsSql(
              PG_CLASS_NS,
              `n.nspname = $1 AND c.relname = $2 AND c.relkind = '${materialized ? "m" : "v"}'`
            ),
            pgParams(driver, viewName),
          ]
        : d === "mysql"
          ? [
              existsSql(
                "information_schema.views",
                "table_schema = ? AND table_name = ?"
              ),
              myParams(driver, lifetime, viewName),
            ]
          : [sqliteMaster("view"), strParams(viewName)];
  return existsProbe(kind, viewName, exists, sql, params);
}

export function triggerExistsProbe(
  driver: MigrationDriver,
  table: string,
  triggerName: string,
  exists: boolean,
  lifetime: CatalogProbeLifetime = "live-command"
): CatalogProbe {
  const d = driver.dialect;
  const [sql, params] =
    d === "postgresql"
      ? [
          existsSql(
            `pg_catalog.pg_trigger t JOIN ${PG_CLASS_NS} ON c.oid = t.tgrelid`,
            "n.nspname = $1 AND c.relname = $2 AND t.tgname = $3"
          ),
          pgParams(driver, table, triggerName),
        ]
      : d === "mysql"
        ? [
            existsSql(
              "information_schema.triggers",
              "trigger_schema = ? AND trigger_name = ?"
            ),
            myParams(driver, lifetime, triggerName),
          ]
        : [sqliteMaster("trigger"), strParams(triggerName)];
  return existsProbe("trigger", `${table}.${triggerName}`, exists, sql, params);
}

export function columnExistsProbe(
  driver: MigrationDriver,
  tableName: string,
  columnName: string,
  exists: boolean,
  lifetime: CatalogProbeLifetime = "live-command"
): CatalogProbe {
  const d = driver.dialect;
  const [sql, params] =
    d === "postgresql"
      ? [
          existsSql(
            `pg_catalog.pg_attribute a JOIN ${PG_CLASS_NS} ON c.oid = a.attrelid`,
            "n.nspname = $1 AND c.relname = $2 AND a.attname = $3 AND a.attnum > 0 AND NOT a.attisdropped"
          ),
          pgParams(driver, tableName, columnName),
        ]
      : d === "mysql"
        ? [
            existsSql(
              "information_schema.columns",
              "table_schema = ? AND table_name = ? AND column_name = ?"
            ),
            myParams(driver, lifetime, tableName, columnName),
          ]
        : [
            existsSql("pragma_table_info(?)", "name = ?"),
            strParams(tableName, columnName),
          ];
  return existsProbe(
    "column",
    `${tableName}.${columnName}`,
    exists,
    sql,
    params
  );
}

export function indexExistsProbe(
  driver: MigrationDriver,
  tableName: string,
  indexName: string,
  exists: boolean,
  lifetime: CatalogProbeLifetime = "live-command"
): CatalogProbe {
  const d = driver.dialect;
  const [sql, params] =
    d === "postgresql"
      ? [
          existsSql(
            `${PG_CLASS_NS}${exists ? " JOIN pg_catalog.pg_index x ON x.indexrelid = c.oid AND x.indisvalid" : ""}`,
            "n.nspname = $1 AND c.relname = $2 AND c.relkind = 'i'"
          ),
          pgParams(driver, indexName),
        ]
      : d === "mysql"
        ? [
            existsSql(
              "information_schema.statistics",
              "table_schema = ? AND table_name = ? AND index_name = ?"
            ),
            myParams(driver, lifetime, tableName, indexName),
          ]
        : [sqliteMaster("index"), strParams(indexName)];
  return existsProbe("index", indexName, exists, sql, params);
}

export function foreignKeyExistsProbe(
  driver: MigrationDriver,
  tableName: string,
  fkName: string,
  exists: boolean,
  lifetime: CatalogProbeLifetime = "live-command",
  validation?: "validated" | "unvalidated"
): CatalogProbe {
  const d = driver.dialect;
  const suffix = validation ? `:${validation}` : "";
  const [sql, params] =
    d === "postgresql"
      ? [
          existsSql(
            `pg_catalog.pg_constraint con JOIN ${PG_CLASS_NS} ON c.oid = con.conrelid`,
            `n.nspname = $1 AND c.relname = $2 AND con.conname = $3 AND con.contype = 'f'${
              validation === "validated"
                ? " AND con.convalidated"
                : validation === "unvalidated"
                  ? " AND NOT con.convalidated"
                  : ""
            }`
          ),
          pgParams(driver, tableName, fkName),
        ]
      : [
          existsSql(
            "information_schema.table_constraints",
            "table_schema = ? AND table_name = ? AND constraint_name = ? AND constraint_type = 'FOREIGN KEY'"
          ),
          myParams(driver, lifetime, tableName, fkName),
        ];
  return existsProbe(
    `foreign-key${suffix}`,
    `${tableName}.${fkName}`,
    exists,
    sql,
    params
  );
}

export function enumExistsProbe(
  driver: MigrationDriver,
  enumName: string,
  exists: boolean
): CatalogProbe {
  return existsProbe(
    "enum",
    enumName,
    exists,
    existsSql(
      "pg_catalog.pg_type t JOIN pg_catalog.pg_namespace n ON n.oid = t.typnamespace",
      "n.nspname = $1 AND t.typname = $2 AND t.typtype = 'e'"
    ),
    pgParams(driver, enumName)
  );
}

export function enumValueExistsProbe(
  driver: MigrationDriver,
  enumName: string,
  value: string,
  exists: boolean
): CatalogProbe {
  return existsProbe(
    "enum-value",
    `${enumName}.${value}`,
    exists,
    existsSql(
      "pg_catalog.pg_enum e JOIN pg_catalog.pg_type t ON t.oid = e.enumtypid JOIN pg_catalog.pg_namespace n ON n.oid = t.typnamespace",
      "n.nspname = $1 AND t.typname = $2 AND t.typtype = 'e' AND e.enumlabel = $3"
    ),
    pgParams(driver, enumName, value)
  );
}

const ADD_ENUM_VALUE = /\bADD\s+VALUE\s+'((?:[^']|'')*)'/i;

function rawIndexMarkerProbe(
  driver: MigrationDriver,
  index: IndexDef,
  present: boolean
): CatalogProbe {
  return {
    id: `index-marker:${present ? "present" : "absent"}:${index.name}`,
    sql: existsSql(
      PG_CLASS_NS,
      "n.nspname = $1 AND c.relname = $2 AND c.relkind = 'i' AND pg_catalog.obj_description(c.oid, 'pg_class') IS NOT DISTINCT FROM $3"
    ),
    parameters: pgParams(
      driver,
      index.name,
      RAW_INDEX_MARKER_PREFIX + rawIndexMarker(index)
    ),
    equals: present,
  };
}

/** The raw index whose marker a `COMMENT ON INDEX` statement writes. */
function commentedRawIndex(
  operation: DiffOperation,
  statement: string
): IndexDef | undefined {
  const indexes =
    operation.type === "createIndex"
      ? [operation.index]
      : operation.type === "createTable"
        ? operation.table.indexes
        : [];
  return indexes.find(
    (index) =>
      index.raw !== undefined &&
      statement.includes(
        (RAW_INDEX_MARKER_PREFIX + rawIndexMarker(index)).replaceAll("'", "''")
      )
  );
}

const CREATE_INDEX_HEADER =
  /^\s*CREATE\s+(?:UNIQUE\s+|SPATIAL\s+|FULLTEXT\s+)?INDEX\s+(?:CONCURRENTLY\s+)?(?:IF\s+NOT\s+EXISTS\s+)?("(?:[^"]|"")+"|`(?:[^`]|``)+`|[\w$]+)\s+ON\b/i;

/** The trigger a `CREATE TRIGGER` or `DROP TRIGGER` statement names, unquoted. */
const TRIGGER_HEADER =
  /^(?:CREATE|DROP) TRIGGER (?:IF EXISTS )?(?:(?:"(?:[^"]|"")+"|`(?:[^`]|``)+`)\.)?("(?:[^"]|"")+"|`(?:[^`]|``)+`)/;

/**
 * The probes of one statement of a view kept by triggers, created or
 * dropped: its table's, its body view's, each trigger's, and each index its
 * creation carries. Its function, its marker and its rows have none: they
 * stand with the table on a transactional dialect, and MySQL's filling is
 * written again whole by its next run.
 */
function autoViewProbes(
  driver: MigrationDriver,
  view: string,
  objects: readonly AutoViewObject[],
  indexes: readonly IndexDef[],
  statement: string,
  creating: boolean
): { pre: CatalogProbe; post: CatalogProbe } | null {
  const text = statement.trimStart();
  // A creation's drops are of what a hand left: none is proven.
  if (creating && text.startsWith("DROP ")) return null;
  const pair = (probe: (exists: boolean) => CatalogProbe) =>
    probePair(creating, probe);
  if (text.startsWith("CREATE TABLE ") || text.startsWith("DROP TABLE "))
    return pair((exists) =>
      tableExistsProbe(driver, view, exists, "stored-artifact")
    );
  const trigger = TRIGGER_HEADER.exec(text)?.[1];
  if (trigger !== undefined) {
    const name = trigger
      .slice(1, -1)
      .replaceAll(trigger[0]! + trigger[0], trigger[0]!);
    const object = objects.find(
      (candidate) => candidate.kind === "trigger" && candidate.name === name
    );
    return object
      ? pair((exists) =>
          triggerExistsProbe(
            driver,
            object.table!,
            name,
            exists,
            "stored-artifact"
          )
        )
      : null;
  }
  const body = objects.find((object) => object.kind === "view");
  if (
    body &&
    (text.startsWith("CREATE VIEW ") || text.startsWith("DROP VIEW "))
  )
    return pair((exists) =>
      viewExistsProbe(driver, body.name, exists, "stored-artifact")
    );
  return creating ? createdIndexProbes(driver, view, indexes, statement) : null;
}

/** A view's own creation, materialized or not, as the SQL drivers write it. */
const VIEW_CREATION = /^CREATE (?:MATERIALIZED )?VIEW /;

/** The name a `CREATE INDEX` statement gives its index, unquoted. */
function createdIndexName(statement: string): string | undefined {
  const name = CREATE_INDEX_HEADER.exec(statement)?.[1];
  if (name === undefined) return undefined;
  const quote = name[0];
  return quote === '"' || quote === "`"
    ? name.slice(1, -1).replaceAll(quote + quote, quote)
    : name;
}

/**
 * The probes of a `CREATE INDEX` statement that an operation creating a
 * relation runs after it (a table, a materialized view): the index named in
 * its header, neither one whose name it extends (`by_email_b`) nor a column
 * it indexes.
 */
const ADD_FOREIGN_KEY_HEADER =
  /^\s*ALTER\s+TABLE\s+[\s\S]*?\bADD\s+CONSTRAINT\s+("(?:[^"]|"")+"|`(?:[^`]|``)+`|[\w$]+)\s+FOREIGN\s+KEY\b/i;

function unquoteHeaderIdentifier(token: string): string {
  const quote = token[0];
  if (quote === '"' || quote === "`") {
    return token.slice(1, -1).replaceAll(quote + quote, quote);
  }
  return token;
}

function createdForeignKeyProbes(
  driver: MigrationDriver,
  tableName: string,
  foreignKeys: readonly ForeignKeyDef[],
  statement: string
): { pre: CatalogProbe; post: CatalogProbe } | null {
  if (driver.dialect !== "postgresql" && driver.dialect !== "mysql") {
    return null;
  }
  const match = ADD_FOREIGN_KEY_HEADER.exec(statement);
  if (!match) return null;
  const name = unquoteHeaderIdentifier(match[1]!);
  const fk = foreignKeys.find((item) => item.name === name);
  if (!fk) return null;
  if (driver.dialect === "postgresql") {
    const notValid = statement.trim().toUpperCase().endsWith("NOT VALID");
    return {
      pre: foreignKeyExistsProbe(
        driver,
        tableName,
        fk.name,
        false,
        "stored-artifact"
      ),
      post: foreignKeyExistsProbe(
        driver,
        tableName,
        fk.name,
        true,
        "stored-artifact",
        notValid ? undefined : "validated"
      ),
    };
  }
  return probePair(true, (exists) =>
    foreignKeyExistsProbe(driver, tableName, fk.name, exists, "stored-artifact")
  );
}

function createdIndexProbes(
  driver: MigrationDriver,
  relation: string,
  indexes: readonly IndexDef[],
  statement: string
): { pre: CatalogProbe; post: CatalogProbe } | null {
  const text = statement.trim().toUpperCase();
  if (!(text.startsWith("CREATE ") && text.includes("INDEX"))) return null;
  const created = createdIndexName(statement);
  const index = indexes.find((item) => item.name === created);
  return index
    ? probePair(true, (exists) =>
        indexExistsProbe(
          driver,
          relation,
          index.name,
          exists,
          "stored-artifact"
        )
      )
    : null;
}

export function probeForGeneratedStatement(
  driver: MigrationDriver,
  operation: DiffOperation,
  statement: string
): { pre: CatalogProbe; post: CatalogProbe } | null {
  // An operation here is several statements, and they run in the one transaction.
  if (driver.dialect === "surrealql") return null;
  if (
    (driver.dialect === "postgresql" || driver.dialect === "mysql") &&
    namespace(driver) === undefined
  ) {
    return null;
  }
  const text = statement.trim().toUpperCase();
  if (
    text.startsWith("PRAGMA") ||
    text.startsWith("INSERT ") ||
    text.startsWith("--")
  ) {
    return null;
  }
  if (text.startsWith("COMMENT ON INDEX")) {
    const index = commentedRawIndex(operation, statement);
    return index === undefined
      ? null
      : probePair(true, (present) =>
          rawIndexMarkerProbe(driver, index, present)
        );
  }
  switch (operation.type) {
    case "createTable":
      return text.startsWith("CREATE TABLE")
        ? probePair(true, (exists) =>
            tableExistsProbe(
              driver,
              operation.table.name,
              exists,
              "stored-artifact"
            )
          )
        : (createdIndexProbes(
            driver,
            operation.table.name,
            operation.table.indexes,
            statement
          ) ??
            createdForeignKeyProbes(
              driver,
              operation.table.name,
              operation.table.foreignKeys,
              statement
            ));
    case "dropTable":
      return probePair(false, (exists) =>
        tableExistsProbe(driver, operation.tableName, exists, "stored-artifact")
      );
    case "addColumn": {
      const pre = columnExistsProbe(
        driver,
        operation.tableName,
        operation.column.name,
        false,
        "stored-artifact"
      );
      const required =
        !operation.column.nullable &&
        operation.column.default === undefined &&
        !operation.column.autoIncrement;
      const table = renderQualifiedIdentifier(
        (name) => driver.escapeIdentifier(name),
        driver.dialect === "postgresql" ? namespace(driver) : undefined,
        operation.tableName
      );
      return {
        pre: required
          ? {
              ...pre,
              id: `column:absent-and-empty-table:${operation.tableName}.${operation.column.name}`,
              sql: `SELECT (${pre.sql.slice("SELECT ".length)}) OR EXISTS (SELECT 1 FROM ${table} LIMIT 1)`,
            }
          : pre,
        post: columnExistsProbe(
          driver,
          operation.tableName,
          operation.column.name,
          true,
          "stored-artifact"
        ),
      };
    }
    case "dropColumn":
      return probePair(false, (exists) =>
        columnExistsProbe(
          driver,
          operation.tableName,
          operation.columnName,
          exists,
          "stored-artifact"
        )
      );
    case "createIndex":
      return probePair(true, (exists) =>
        indexExistsProbe(
          driver,
          operation.tableName,
          operation.index.name,
          exists,
          "stored-artifact"
        )
      );
    case "dropIndex":
      return probePair(false, (exists) =>
        indexExistsProbe(
          driver,
          operation.tableName,
          operation.indexName,
          exists,
          "stored-artifact"
        )
      );
    case "addForeignKey": {
      if (
        (driver.dialect !== "postgresql" && driver.dialect !== "mysql") ||
        !text.startsWith("ALTER TABLE")
      ) {
        return null;
      }
      if (driver.dialect === "postgresql") {
        if (text.includes("VALIDATE CONSTRAINT")) {
          return {
            pre: foreignKeyExistsProbe(
              driver,
              operation.tableName,
              operation.fk.name,
              true,
              "stored-artifact",
              "unvalidated"
            ),
            post: foreignKeyExistsProbe(
              driver,
              operation.tableName,
              operation.fk.name,
              true,
              "stored-artifact",
              "validated"
            ),
          };
        }
        return {
          pre: foreignKeyExistsProbe(
            driver,
            operation.tableName,
            operation.fk.name,
            false,
            "stored-artifact"
          ),
          post: foreignKeyExistsProbe(
            driver,
            operation.tableName,
            operation.fk.name,
            true,
            "stored-artifact",
            text.endsWith("NOT VALID") ? undefined : "validated"
          ),
        };
      }
      return probePair(true, (exists) =>
        foreignKeyExistsProbe(
          driver,
          operation.tableName,
          operation.fk.name,
          exists,
          "stored-artifact"
        )
      );
    }
    case "dropForeignKey":
      if (
        (driver.dialect !== "postgresql" && driver.dialect !== "mysql") ||
        !text.startsWith("ALTER TABLE")
      ) {
        return null;
      }
      return probePair(false, (exists) =>
        foreignKeyExistsProbe(
          driver,
          operation.tableName,
          operation.fkName,
          exists,
          "stored-artifact"
        )
      );
    case "createEnum":
      if (driver.dialect !== "postgresql" || !text.startsWith("CREATE TYPE")) {
        return null;
      }
      return probePair(true, (exists) =>
        enumExistsProbe(driver, operation.enumDef.name, exists)
      );
    case "dropEnum":
      if (driver.dialect !== "postgresql" || !text.startsWith("DROP TYPE")) {
        return null;
      }
      return probePair(false, (exists) =>
        enumExistsProbe(driver, operation.enumName, exists)
      );
    case "alterEnum": {
      if (driver.dialect !== "postgresql" || !text.startsWith("ALTER TYPE")) {
        return null;
      }
      const match = ADD_ENUM_VALUE.exec(statement);
      if (!match) return null;
      const value = match[1]!.replaceAll("''", "'");
      if (!operation.addValues?.includes(value)) return null;
      return probePair(true, (exists) =>
        enumValueExistsProbe(driver, operation.enumName, value, exists)
      );
    }
    case "createView":
      if (operation.view.auto)
        return autoViewProbes(
          driver,
          operation.view.name,
          operation.view.auto.objects,
          operation.view.indexes ?? [],
          statement,
          true
        );
      // A materialized view's creation is followed by its indexes.
      if (!VIEW_CREATION.test(text))
        return createdIndexProbes(
          driver,
          operation.view.name,
          operation.view.indexes ?? [],
          statement
        );
      return probePair(true, (exists) =>
        viewExistsProbe(
          driver,
          operation.view.name,
          exists,
          "stored-artifact",
          operation.view.materialized
        )
      );
    case "dropView":
      if (operation.auto)
        return autoViewProbes(
          driver,
          operation.viewName,
          operation.auto.objects,
          [],
          statement,
          false
        );
      return probePair(false, (exists) =>
        viewExistsProbe(
          driver,
          operation.viewName,
          exists,
          "stored-artifact",
          operation.materialized
        )
      );
    default:
      return null;
  }
}

/** One index an interrupted CONCURRENTLY build left INVALID. */
export interface InvalidIndex {
  readonly table: string;
  readonly index: string;
}

/**
 * The INVALID indexes on the estate's managed tables. Only PostgreSQL has the
 * state: MySQL and SQLite build an index or fail without leaving one behind.
 */
export async function readInvalidIndexes(
  producer: AnyDriver,
  driver: BoundMigrationDriver
): Promise<readonly InvalidIndex[]> {
  if (driver.dialect !== "postgresql") return [];
  const result = await producer._executeRaw<InvalidIndex>(
    `SELECT t.relname AS "table", i.relname AS "index" FROM pg_catalog.pg_index x JOIN pg_catalog.pg_class i ON i.oid = x.indexrelid JOIN pg_catalog.pg_class t ON t.oid = x.indrelid JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace WHERE n.nspname = $1 AND t.relkind = 'r' AND NOT (x.indisvalid AND x.indisready) ORDER BY t.relname, i.relname`,
    [boundCatalogNamespace(driver)]
  );
  const managed = driver.target.tables;
  return result.rows.filter(
    (row) => managed === undefined || managed.includes(row.table)
  );
}

export function boundNamespace(
  driver: BoundMigrationDriver
): string | undefined {
  return namespace(driver);
}

/**
 * One object's name as a live statement spells it: qualified with the bound
 * namespace, or bare on SQLite and on unbound MySQL.
 */
export function qualifiedName(
  driver: BoundMigrationDriver,
  name: string
): string {
  return renderQualifiedIdentifier(
    (part) => driver.escapeIdentifier(part),
    driver.target.dialect === "sqlite" || driver.target.dialect === "surrealql"
      ? undefined
      : namespace(driver),
    name
  );
}
