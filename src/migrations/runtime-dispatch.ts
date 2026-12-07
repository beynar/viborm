/**
 * Runtime dispatch planning and parameter decoding.
 *
 * Extracted from `compile.ts` so runtime commands (`apply`, `execute-dispatch`,
 * `status`, `verify`) never bundle offline DDL/transition compilation (`differ`,
 * `invert`, `catalog-probes`, `sql-assembly`).
 */

import { MigrationError, VibORMErrorCode } from "../errors";
import { decodeCanonicalBase64 } from "./base64";
import type { MigrationDriver } from "./drivers";
import { sliceDispatch } from "./sql-blob";
import {
  needsEnumAdditionCommitBoundary,
  runsConcurrently,
} from "./statement-safety";
import type {
  AtomicityClass,
  MigrationOperationV1,
  MigrationParameterV1,
} from "./v1-types";

const ALTER_TYPE_ADD_VALUE = /\bALTER\s+TYPE\b[\s\S]*\bADD\s+VALUE\b/i;
const VALIDATE_CONSTRAINT = /\bVALIDATE\s+CONSTRAINT\b/i;

function invalidEstate(message: string): MigrationError {
  return new MigrationError(message, VibORMErrorCode.MIGRATION_INVALID_ESTATE);
}

function unsupportedProvider(
  message: string,
  meta?: Record<string, unknown>
): MigrationError {
  return new MigrationError(
    message,
    VibORMErrorCode.MIGRATION_UNSUPPORTED_PROVIDER,
    meta ? { meta } : undefined
  );
}

/** The SQL each step of `operations` executes, in order. */
export function stepStatements(
  blob: Uint8Array,
  operations: readonly MigrationOperationV1[]
): string[] {
  return operations.flatMap((operation) =>
    operation.steps.map((step) => sliceDispatch(blob, step.execute))
  );
}

/**
 * Contiguous edges of one boundary share a commit, except that an edge adding
 * a PostgreSQL enum value ends its group: a later edge may use that value,
 * which PostgreSQL refuses until the addition commits (55P04). An edge that
 * validates a constraint commits alone (T5b): sharing a transaction with the
 * edge that added it `NOT VALID` would hold that addition's lock through the
 * scan the split exists to free.
 */
export function groupContiguousAtomicity<
  T extends { readonly boundary: string },
>(
  items: readonly T[],
  statementsOf: (item: T) => readonly string[]
): readonly {
  readonly boundary: T["boundary"];
  readonly items: readonly T[];
}[] {
  const groups: {
    boundary: T["boundary"];
    items: T[];
  }[] = [];
  let mustCommit = false;
  for (const item of items) {
    const statements = statementsOf(item);
    const alone = statements.some((text) => VALIDATE_CONSTRAINT.test(text));
    const current = groups.at(-1);
    if (current?.boundary === item.boundary && !(mustCommit || alone)) {
      current.items.push(item);
    } else {
      groups.push({ boundary: item.boundary, items: [item] });
    }
    mustCommit = alone || needsEnumAdditionCommitBoundary(statements);
  }
  return groups;
}

function isNonTransactionalSql(driver: MigrationDriver, sql: string): boolean {
  if (runsConcurrently(sql)) return true;
  return (
    ALTER_TYPE_ADD_VALUE.test(sql) &&
    !driver.capabilities.supportsAddEnumValueInTransaction
  );
}

export function assertTransactionalBoundaryHonored(
  supportsTransactions: boolean,
  requested: "transactional" | "stepwise" | null
): void {
  if (requested === "transactional" && !supportsTransactions) {
    throw unsupportedProvider("Producer cannot honor transactional boundary");
  }
}

export function refuseSqliteStepwise(
  driver: MigrationDriver,
  requested: "transactional" | "stepwise" | null,
  toState: string
): void {
  if (requested !== "stepwise" || driver.dialect !== "sqlite") return;
  throw unsupportedProvider(
    'SQLite does not support stepwise; use "transactional".',
    { dialect: "sqlite", toState, feature: "stepwise execution" }
  );
}

export function classifyStoredAtomicity(
  driver: MigrationDriver,
  requested: "transactional" | "stepwise" | null,
  operations: readonly MigrationOperationV1[],
  blob?: Uint8Array
): AtomicityClass {
  if (requested === "transactional" && driver.dialect === "mysql") {
    throw unsupportedProvider("Provider cannot honor transactional boundary");
  }
  // Neki refuses any statement after a schema change in its transaction, a
  // control write included: there every step commits alone, as before an
  // edge whose statements needed a commit was already cut into parts.
  if (driver.commitsSchemaChangesAlone()) return "stepwise";
  if (requested === "transactional") return "transactional";
  if (requested === "stepwise") return "stepwise";
  if (driver.dialect === "mysql") return "stepwise";
  if (
    blob &&
    stepStatements(blob, operations).some((text) =>
      isNonTransactionalSql(driver, text)
    )
  ) {
    return "stepwise";
  }
  return "transactional";
}

const IDENTIFIER = String.raw`(?:"(?:[^"]|"")+"|[A-Za-z_][\w$]*)`;
const QUALIFIED = String.raw`${IDENTIFIER}(?:\.${IDENTIFIER})?`;

/** `CREATE TABLE <name>` (group 1), or `ALTER TABLE <name>` (2) and its actions (3). */
const TABLE_STATEMENT = new RegExp(
  String.raw`\bCREATE\s+(?:(?:GLOBAL|LOCAL|TEMP|TEMPORARY|UNLOGGED)\s+)*TABLE\s+(?!IF\s+NOT\s+EXISTS\b)(${QUALIFIED})|\bALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?(${QUALIFIED})([^;]*)`,
  "gi"
);
/** `RENAME TO <name>`, the whole action of an `ALTER TABLE`. */
const RENAME_TO = new RegExp(
  String.raw`^\s*RENAME\s+TO\s+(${IDENTIFIER})\s*$`,
  "i"
);
const LAST_IDENTIFIER = new RegExp(`${IDENTIFIER}$`);
/** Each action that rewrites or scans the table, and how a refusal names it. */
const TABLE_REWRITES: readonly (readonly [RegExp, (name: string) => string])[] =
  [
    [
      new RegExp(
        String.raw`\bALTER\s+(?:COLUMN\s+)?(${IDENTIFIER})\s+(?:SET\s+DATA\s+)?TYPE\b`,
        "i"
      ),
      (column) => `column type change of ${column}`,
    ],
    [
      new RegExp(
        String.raw`\bALTER\s+(?:COLUMN\s+)?(${IDENTIFIER})\s+SET\s+NOT\s+NULL\b`,
        "i"
      ),
      (column) => `SET NOT NULL on ${column}`,
    ],
    [
      new RegExp(
        String.raw`\bALTER\s+(?:COLUMN\s+)?(${IDENTIFIER})\s+SET\s+EXPRESSION\b`,
        "i"
      ),
      (column) => `generated column expression rewrite of ${column}`,
    ],
    [
      new RegExp(
        String.raw`\bADD\s+(?:COLUMN\s+)?(?:IF\s+NOT\s+EXISTS\s+)?(?!(?:CONSTRAINT|PRIMARY|UNIQUE|FOREIGN|CHECK|EXCLUDE)\b)(${IDENTIFIER})[\s\S]*?\bGENERATED\s+ALWAYS\s+AS\s*\([\s\S]*?\)\s*STORED\b`,
        "i"
      ),
      (column) => `STORED generated column rewrite of ${column}`,
    ],
    [
      new RegExp(
        String.raw`\bADD\s+(?:COLUMN\s+)?(?:IF\s+NOT\s+EXISTS\s+)?(?!(?:CONSTRAINT|PRIMARY|UNIQUE|FOREIGN|CHECK|EXCLUDE)\b)(${IDENTIFIER})[\s\S]*?(?:\b(?:gen_random_uuid|uuidv[47]|uuid_generate_v[14]|random|clock_timestamp|timeofday|nextval)\s*\(|\b(?:SMALL|BIG)?SERIAL\b)`,
        "i"
      ),
      (column) => `volatile default on new column ${column}`,
    ],
    [
      // `NOT VALID` counts up to the next `, ADD` action, not past it.
      new RegExp(
        String.raw`\bADD\s+(?:CONSTRAINT\s+${IDENTIFIER}\s+)?(FOREIGN\s+KEY|CHECK)\b(?!(?:(?!,\s*ADD\b)[\s\S])*\bNOT\s+VALID\b)`,
        "i"
      ),
      (constraint) => `${constraint.toUpperCase()} validation`,
    ],
  ];

/**
 * The PostgreSQL statements of `program` that rewrite or scan an existing
 * table while holding a lock that blocks it (T5a).
 */
export function tableRewrites(
  program: readonly string[]
): { readonly table: string; readonly operation: string }[] {
  const created = new Set<string>();
  const before = new Map<string, string>();
  return program.flatMap((statement) =>
    [...statement.matchAll(TABLE_STATEMENT)].flatMap(
      ([, made, table, clause]) => {
        if (made) created.add(made);
        if (!table) return [];
        const renamedTo = RENAME_TO.exec(clause ?? "")?.[1];
        if (renamedTo) {
          const next = table.replace(LAST_IDENTIFIER, renamedTo);
          if (created.has(table)) created.add(next);
          else before.set(next, before.get(table) ?? table);
          return [];
        }
        if (created.has(table)) return [];
        for (const [pattern, name] of TABLE_REWRITES) {
          const action = pattern.exec(clause ?? "")?.[1];
          if (action) {
            return [
              { table: before.get(table) ?? table, operation: name(action) },
            ];
          }
        }
        return [];
      }
    )
  );
}

export function decodeParameter(
  parameter: MigrationParameterV1,
  targetNamespace?: string
): unknown {
  switch (parameter.kind) {
    case "null":
      return null;
    case "target-namespace":
      if (targetNamespace === undefined) {
        throw new MigrationError(
          "Stored target-namespace parameter requires resolved namespace",
          VibORMErrorCode.MIGRATION_INVALID_STATE
        );
      }
      return targetNamespace;
    case "boolean":
    case "string":
    case "number":
    case "json":
      return parameter.value;
    case "bigint":
      return BigInt(parameter.value);
    case "bytes": {
      const bytes = decodeCanonicalBase64(parameter.value);
      if (bytes === undefined) {
        throw invalidEstate("Stored bytes parameter is not canonical Base64");
      }
      return bytes;
    }
    case "date-time":
      return new Date(parameter.value);
    case "decimal":
      return parameter.value;
    default: {
      const kind: never = parameter;
      throw invalidEstate(
        `Unknown SQL parameter kind: ${JSON.stringify(kind)}`
      );
    }
  }
}
