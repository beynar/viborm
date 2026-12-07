/**
 * One hostile-input boundary for generation options and manual definitions.
 * It settles every caller-owned accessor before estate or provider access.
 */

import { Sql } from "@sql";
import { MigrationError, VibORMErrorCode } from "../errors";
import { errorCause } from "../errors/diagnostic-safety";
import { snapshotExactArray, snapshotExactRecord } from "./input-boundary";
import { parseExtensionProfile } from "./raw-index";
import type { ResolveCallback } from "./types";
import { ks } from "./v1-parse-shared";
import type {
  GenerateV1Options,
  ManualMigrationInput,
  ManualTransitionInput,
  MigrationCheckInput,
} from "./v1-types";

const GEN_KEYS = ks(
  "name from dryRun resolve skipValidation manualMigration lowLock adopt extensions"
);

export function normalizeGenerateOptions(options: unknown): GenerateV1Options {
  const record = snapshotExactRecord(
    options,
    GEN_KEYS,
    "generate options",
    refuseGenerateOptions
  );
  const { name, from, resolve, manualMigration, adopt, extensions } = record;
  if (name !== undefined && typeof name !== "string")
    refuseGenerateOptions("generate name must be string");
  if (from !== undefined && from !== null && typeof from !== "string")
    refuseGenerateOptions("generate from must be string or null");
  const optBool = (key: string): boolean | undefined => {
    const v = record[key];
    if (v === undefined || typeof v === "boolean") return v;
    refuseGenerateOptions(`generate ${key} must be boolean`);
  };
  const dryRun = optBool("dryRun");
  const skipValidation = optBool("skipValidation");
  const lowLock = optBool("lowLock");
  if (resolve !== undefined && !isResolveCallback(resolve))
    refuseGenerateOptions("generate resolve must be function");
  return Object.freeze({
    ...(adopt === undefined ? {} : { adopt: snapshotAdopt(adopt) }),
    ...(name === undefined ? {} : { name }),
    ...(from === undefined ? {} : { from }),
    ...(dryRun === undefined ? {} : { dryRun }),
    ...(resolve === undefined ? {} : { resolve }),
    ...(skipValidation === undefined ? {} : { skipValidation }),
    ...(lowLock === undefined ? {} : { lowLock }),
    ...(extensions === undefined
      ? {}
      : { extensions: snapshotExtensions(extensions) }),
    ...(manualMigration === undefined
      ? {}
      : { manualMigration: snapshotManualMigration(manualMigration) }),
  });
}

/** The extension specs `extensions` lists, detached and validated. */
function snapshotExtensions(value: unknown): readonly string[] {
  const entries = snapshotExactArray(
    value,
    "generate extensions",
    refuseGenerateOptions
  );
  for (const entry of entries) {
    if (typeof entry !== "string" || entry.trim().length === 0) {
      return refuseGenerateOptions(
        "generate extensions must contain non-empty extension specs"
      );
    }
  }
  try {
    parseExtensionProfile(entries as string[]);
  } catch (failure) {
    return refuseGenerateOptions(
      failure instanceof Error ? failure.message : "Invalid generate extensions"
    );
  }
  return Object.freeze([...(entries as string[])]);
}

/** The physical table names `adopt` lists, detached, sorted, unrepeated. */
function snapshotAdopt(value: unknown): readonly string[] {
  const names = snapshotExactArray(
    value,
    "generate adopt",
    refuseGenerateOptions
  );
  if (names.length === 0) {
    return refuseGenerateOptions("generate adopt must name at least one table");
  }
  for (const [index, name] of names.entries()) {
    if (typeof name !== "string" || name.length === 0) {
      return refuseGenerateOptions(
        "generate adopt must contain non-empty physical table names"
      );
    }
    if (names.indexOf(name) !== index) {
      return refuseGenerateOptions(`generate adopt repeats "${name}"`);
    }
  }
  return Object.freeze([...(names as string[])].sort());
}

function snapshotManualMigration(value: unknown): ManualMigrationInput {
  const record = snapshotExactRecord(
    value,
    ["transitions", "destinationChecks"],
    "manual migration",
    refuseManualDefinition
  );
  const transitions = snapshotExactArray(
    record.transitions,
    "manual migration transitions",
    refuseManualDefinition
  ).map((transition, index) =>
    snapshotManualTransition(transition, `manual transition ${index}`)
  );
  if (transitions.length === 0) {
    return refuseManualDefinition(
      "A manual migration must define at least one parent transition"
    );
  }
  const destinationChecks =
    record.destinationChecks === undefined
      ? undefined
      : snapshotExactArray(
          record.destinationChecks,
          "manual destination checks",
          refuseManualDefinition
        ).map((check, index) =>
          snapshotManualCheck(check, `manual destination check ${index}`)
        );
  return Object.freeze({
    transitions: Object.freeze(transitions),
    ...(destinationChecks === undefined
      ? {}
      : { destinationChecks: Object.freeze(destinationChecks) }),
  });
}

function snapshotManualTransition(
  value: unknown,
  label: string
): ManualTransitionInput {
  const record = snapshotExactRecord(
    value,
    ["from", "execution", "up", "originChecks", "rollback"],
    label,
    refuseManualDefinition
  );
  const { from, execution } = record;
  if (from !== null && typeof from !== "string") {
    return refuseManualDefinition(`${label}.from must be a state id or null`);
  }
  if (execution !== "transactional" && execution !== "stepwise") {
    return refuseManualDefinition(
      `${label}.execution must be transactional or stepwise`
    );
  }
  const up = snapshotSqlArray(record.up, `${label}.up`);
  const originChecks =
    record.originChecks === undefined
      ? undefined
      : snapshotExactArray(
          record.originChecks,
          `${label}.originChecks`,
          refuseManualDefinition
        ).map((check, index) =>
          snapshotManualCheck(check, `${label}.originChecks[${index}]`)
        );
  return Object.freeze({
    from,
    execution,
    up,
    ...(originChecks === undefined
      ? {}
      : { originChecks: Object.freeze(originChecks) }),
    rollback: snapshotManualRollback(record.rollback, `${label}.rollback`),
  });
}

function snapshotManualRollback(
  value: unknown,
  label: string
): ManualTransitionInput["rollback"] {
  const discriminant = snapshotExactRecord(
    value,
    ["kind", "execution", "sql", "reason"],
    label,
    refuseManualDefinition
  );
  if (discriminant.kind === "irreversible") {
    if (
      discriminant.execution !== undefined ||
      discriminant.sql !== undefined ||
      typeof discriminant.reason !== "string"
    ) {
      return refuseManualDefinition(
        `${label} has an invalid irreversible shape`
      );
    }
    return Object.freeze({
      kind: "irreversible",
      reason: discriminant.reason,
    });
  }
  if (discriminant.kind !== "manual") {
    return refuseManualDefinition(`${label}.kind is invalid`);
  }
  if (
    discriminant.reason !== undefined ||
    (discriminant.execution !== "transactional" &&
      discriminant.execution !== "stepwise")
  ) {
    return refuseManualDefinition(`${label} has an invalid manual shape`);
  }
  return Object.freeze({
    kind: "manual",
    execution: discriminant.execution,
    sql: snapshotSqlArray(discriminant.sql, `${label}.sql`),
  });
}

function snapshotManualCheck(
  value: unknown,
  label: string
): MigrationCheckInput {
  const record = snapshotExactRecord(
    value,
    ["kind", "query", "equals"],
    label,
    refuseManualDefinition
  );
  if (record.kind !== "trusted-read" || typeof record.equals !== "boolean") {
    return refuseManualDefinition(`${label} has an invalid check shape`);
  }
  return Object.freeze({
    kind: "trusted-read",
    query: snapshotSql(record.query, `${label}.query`),
    equals: record.equals,
  });
}

function snapshotSqlArray(value: unknown, label: string): readonly Sql[] {
  const entries = snapshotExactArray(value, label, refuseManualDefinition);
  const sql: Sql[] = [];
  for (let index = 0; index < entries.length; index++) {
    sql.push(snapshotSql(entries[index], `${label}[${index}]`));
  }
  return Object.freeze(sql);
}

function snapshotSql(value: unknown, label: string): Sql {
  try {
    if (!(value instanceof Sql)) {
      return refuseManualDefinition(`${label} must be a Sql value`);
    }
    const rawStrings: unknown = Reflect.get(value, "strings");
    const rawValues: unknown = Reflect.get(value, "values");
    if (!(Array.isArray(rawStrings) && Array.isArray(rawValues))) {
      return refuseManualDefinition(
        `${label}.strings and ${label}.values must be arrays`
      );
    }
    const strings = Array.from(rawStrings);
    const values = Array.from(rawValues);
    if (!strings.every((entry) => typeof entry === "string")) {
      return refuseManualDefinition(`${label}.strings must contain strings`);
    }
    if (strings.length !== values.length + 1) {
      return refuseManualDefinition(
        `${label} has an invalid strings and values shape`
      );
    }
    return new Sql(Object.freeze(strings), Object.freeze(values));
  } catch (failure) {
    return refuseManualDefinition(
      `${label} could not be read`,
      errorCause(failure)
    );
  }
}

function isResolveCallback(value: unknown): value is ResolveCallback {
  return typeof value === "function";
}

function refuseGenerateOptions(message: string, cause?: Error): never {
  throw new MigrationError(message, VibORMErrorCode.INVALID_INPUT, { cause });
}

function refuseManualDefinition(message: string, cause?: Error): never {
  throw new MigrationError(message, VibORMErrorCode.MIGRATION_INVALID_ESTATE, {
    cause,
  });
}
