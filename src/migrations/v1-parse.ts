import { isRecord, isString } from "../validation/value-guards";
import {
  assertCanonicalBytes,
  canonicalizeJson,
  parseJsonBytes,
} from "./canonical-json";
import {
  domainHash,
  HASH_ALGORITHM,
  HASH_DOMAIN,
  parseSha256,
  type Sha256,
} from "./identity";
import { normalizeManagedTables } from "./target";
import type { MigrationTarget } from "./types";
import { parseDispatch } from "./v1-parse-dispatch";
import {
  corrupt,
  exactKeys,
  exactObject,
  ks,
  parseArray,
  parseBoolean,
  parseFormat,
  parseMember,
  parseNonEmptyArray,
  parseRequiredString,
  refuse,
  reqStr,
} from "./v1-parse-shared";
import type {
  MigrationApprovalV1,
  MigrationBooleanCheckV1,
  MigrationEstateDescriptorV1,
  MigrationOperationV1,
  MigrationParentTransitionV1,
  MigrationRollbackV1,
  MigrationStateManifestV1,
  MigrationStepV1,
} from "./v1-types";

export {
  encodePathHash,
  eventIdFor,
  parseLedgerEvent,
  parseMarkerRow,
} from "./v1-parse-control";
export { encodeDispatchIdentity, parseDispatch } from "./v1-parse-dispatch";
export {
  encodeSnapshot,
  parseSnapshotDocument,
} from "./v1-parse-snapshot";

const ESTATE_KEYS = ks("format hash target");
const PG_TARGET_KEYS = ks("dialect namespace tables");
const DIALECT_ONLY_TARGET_KEYS = ks("dialect tables");
const CHECK_KEYS = ks("equals id kind query");
const PROVEN_STEP_KEYS = ks("execute postcheck precheck retry");
const OPAQUE_STEP_KEYS = ks("execute retry");
const OPERATION_KEYS = ks("id label origin risk steps");
const SCHEMA_ROLLBACK_KEYS = ks("kind operations");
const MANUAL_ROLLBACK_KEYS = ks("kind operations requestedBoundary");
const IRREVERSIBLE_KEYS = ks("kind reason");
const TRANSITION_HASH_KEYS = [
  "adopts",
  "approvals",
  "fromState",
  "operations",
  "originChecks",
  "requestedForwardBoundary",
  "rollback",
] as const;
const PARENT_KEYS = [...TRANSITION_HASH_KEYS, "transitionHash"];
const PARENT_REQUIRED_KEYS = PARENT_KEYS.filter(
  (key) => key !== "adopts" && key !== "approvals"
);
const STATE_HASH_KEYS = [
  "destinationChecks",
  "estateHash",
  "format",
  "name",
  "parents",
  "snapshotHash",
  "sqlHash",
] as const;
const STATE_KEYS = [...STATE_HASH_KEYS, "stateId"];
const STATE_ALLOWED_KEYS = [...STATE_KEYS, "snapshotArtifactHash"];
const APPROVAL_KEYS = ks("column operation table");
const APPROVAL_OPERATIONS: readonly MigrationApprovalV1["operation"][] = [
  "addColumn",
  "alterColumn",
  "dropColumn",
  "dropTable",
];

function parseManagedTables(
  value: unknown,
  label: string,
  dialect: string
): readonly string[] {
  try {
    const tables = normalizeManagedTables(value, dialect);
    if (tables !== undefined) return tables;
  } catch {
    refuse(`${label}.tables invalid`);
  }
  return refuse(`${label}.tables must be an array`);
}

export function parseMigrationTarget(
  value: unknown,
  label: string
): MigrationTarget {
  if (!isRecord(value)) refuse(`${label} must be an object`);
  const dialect = value.dialect;
  if (dialect === "postgresql") {
    const record = exactObject(
      value,
      PG_TARGET_KEYS,
      ks("dialect namespace"),
      label
    );
    return {
      dialect: "postgresql",
      namespace: reqStr(record, "namespace", label),
      ...(value.tables === undefined
        ? {}
        : { tables: parseManagedTables(value.tables, label, "postgresql") }),
    };
  }
  if (dialect === "mysql" || dialect === "sqlite" || dialect === "surrealql") {
    exactObject(value, DIALECT_ONLY_TARGET_KEYS, ["dialect"], label);
    return {
      dialect,
      ...(value.tables === undefined
        ? {}
        : { tables: parseManagedTables(value.tables, label, dialect) }),
    };
  }
  refuse(`${label}.dialect invalid`);
}

export function parseEstateDescriptor(bytes: Uint8Array): {
  descriptor: MigrationEstateDescriptorV1;
  estateHash: Sha256;
} {
  const parsed = parseJsonBytes(bytes, "estate.json");
  const record = exactKeys(parsed, ESTATE_KEYS, "estate.json");
  if (record.hash !== HASH_ALGORITHM)
    refuse('estate.json hash must be "sha256"');
  const descriptor: MigrationEstateDescriptorV1 = {
    format: parseFormat(record.format, "estate.json"),
    target: parseMigrationTarget(record.target, "estate.json.target"),
    hash: "sha256",
  };
  assertCanonicalBytes(bytes, descriptor, "estate.json");
  return { descriptor, estateHash: domainHash(HASH_DOMAIN.estate, bytes) };
}

export function encodeEstateDescriptor(target: MigrationTarget): {
  bytes: Uint8Array;
  estateHash: Sha256;
  descriptor: MigrationEstateDescriptorV1;
} {
  const descriptor: MigrationEstateDescriptorV1 = {
    format: "1",
    target,
    hash: "sha256",
  };
  const bytes = canonicalizeJson(descriptor);
  return {
    bytes,
    estateHash: domainHash(HASH_DOMAIN.estate, bytes),
    descriptor,
  };
}

function parseCheck(value: unknown, label: string): MigrationBooleanCheckV1 {
  const record = exactKeys(value, CHECK_KEYS, label);
  return {
    kind: parseMember(
      record.kind,
      ["driver", "trusted-read"] as const,
      `${label}.kind invalid`
    ),
    id: reqStr(record, "id", label),
    query: parseDispatch(record.query, `${label}.query`),
    equals: parseBoolean(record.equals, `${label}.equals`),
  };
}

function parseStep(value: unknown, label: string): MigrationStepV1 {
  if (
    !isRecord(value) ||
    (value.retry !== "proven" && value.retry !== "opaque")
  )
    refuse(`${label}.retry invalid`);
  if (value.retry === "proven") {
    const record = exactKeys(value, PROVEN_STEP_KEYS, label);
    return {
      retry: "proven",
      precheck: parseCheck(record.precheck, `${label}.precheck`),
      execute: parseDispatch(record.execute, `${label}.execute`),
      postcheck: parseCheck(record.postcheck, `${label}.postcheck`),
    };
  }
  const record = exactKeys(value, OPAQUE_STEP_KEYS, label);
  return {
    retry: "opaque",
    execute: parseDispatch(record.execute, `${label}.execute`),
  };
}

function parseOperation(value: unknown, label: string): MigrationOperationV1 {
  const record = exactKeys(value, OPERATION_KEYS, label);
  return {
    id: reqStr(record, "id", label),
    label: reqStr(record, "label", label),
    origin: parseMember(
      record.origin,
      ["generated", "manual"] as const,
      `${label}.origin invalid`
    ),
    risk: parseMember(
      record.risk,
      ["safe", "destructive", "opaque"] as const,
      `${label}.risk invalid`
    ),
    steps: parseNonEmptyArray(record.steps, `${label}.steps`, parseStep),
  };
}

function parseRollback(value: unknown, label: string): MigrationRollbackV1 {
  if (!(isRecord(value) && isString(value.kind)))
    refuse(`${label} invalid rollback`);
  if (value.kind === "schema") {
    const record = exactKeys(value, SCHEMA_ROLLBACK_KEYS, label);
    return {
      kind: "schema",
      operations: parseArray(
        record.operations,
        `${label}.operations`,
        parseOperation
      ),
    };
  }
  if (value.kind === "manual") {
    const record = exactKeys(value, MANUAL_ROLLBACK_KEYS, label);
    return {
      kind: "manual",
      requestedBoundary: parseMember(
        record.requestedBoundary,
        ["transactional", "stepwise"] as const,
        `${label}.requestedBoundary invalid`
      ),
      operations: parseArray(
        record.operations,
        `${label}.operations`,
        parseOperation
      ),
    };
  }
  if (value.kind === "irreversible") {
    const record = exactKeys(value, IRREVERSIBLE_KEYS, label);
    if (!isString(record.reason) || record.reason.trim().length === 0)
      refuse(`${label}.reason empty`);
    return { kind: "irreversible", reason: record.reason };
  }
  refuse(`${label}.kind invalid`);
}

function parseAdopts(value: unknown, label: string): readonly string[] {
  if (!Array.isArray(value) || value.length === 0)
    refuse(`${label} must be non-empty array`);
  return value.map((name: unknown, index) => {
    if (!isString(name) || name.length === 0 || name.includes("\0"))
      refuse(`${label}[${index}] invalid table name`);
    const previous: unknown = value[index - 1];
    if (index > 0 && !(isString(previous) && previous < name))
      refuse(`${label} not sorted/unique`);
    return name;
  });
}

function parseApprovals(
  value: unknown,
  label: string
): readonly MigrationApprovalV1[] {
  return parseNonEmptyArray(value, label, (entry, at) =>
    parseApproval(exactKeys(entry, APPROVAL_KEYS, at), at)
  );
}

export function parseApproval(
  fields: Readonly<Record<string, unknown>>,
  at: string,
  refuseWith: (message: string) => never = refuse
): MigrationApprovalV1 {
  const { column, operation, table } = fields;
  const known = APPROVAL_OPERATIONS.find((name) => name === operation);
  if (!known) refuseWith(`${at}.operation invalid`);
  if (!isString(table) || table.length === 0) refuseWith(`${at}.table invalid`);
  if (column !== null && !(isString(column) && column.length > 0))
    refuseWith(`${at}.column invalid`);
  return { operation: known, table, column };
}

export function encodeTransitionHash(
  transition: Omit<MigrationParentTransitionV1, "transitionHash">
): Sha256 {
  const body: Record<string, unknown> = {};
  for (const key of TRANSITION_HASH_KEYS) {
    if (transition[key] !== undefined) body[key] = transition[key];
  }
  return domainHash(HASH_DOMAIN.transition, canonicalizeJson(body));
}

function parseParent(
  value: unknown,
  label: string
): MigrationParentTransitionV1 {
  const record = exactObject(value, PARENT_KEYS, PARENT_REQUIRED_KEYS, label);
  const fromState =
    record.fromState === null
      ? null
      : parseSha256(record.fromState, `${label}.fromState`);
  if (
    record.requestedForwardBoundary !== null &&
    record.requestedForwardBoundary !== "transactional" &&
    record.requestedForwardBoundary !== "stepwise"
  )
    refuse(`${label}.requestedForwardBoundary invalid`);
  const operations = parseArray(
    record.operations,
    `${label}.operations`,
    parseOperation
  );
  const rollback = parseRollback(record.rollback, `${label}.rollback`);
  const origins = new Set(operations.map((operation) => operation.origin));
  if (origins.size > 1) refuse(`${label} mixes generated and manual`);
  if (record.requestedForwardBoundary !== null && origins.has("generated"))
    refuse(`${label}.requestedForwardBoundary requires manual`);
  if (rollback.kind === "manual" && origins.has("generated"))
    refuse(`${label}.rollback manual on generated`);
  const parsed: Omit<MigrationParentTransitionV1, "transitionHash"> = {
    fromState,
    originChecks: parseArray(
      record.originChecks,
      `${label}.originChecks`,
      parseCheck
    ),
    requestedForwardBoundary: record.requestedForwardBoundary,
    operations,
    rollback,
    ...(record.approvals === undefined
      ? {}
      : { approvals: parseApprovals(record.approvals, `${label}.approvals`) }),
    ...(record.adopts === undefined
      ? {}
      : { adopts: parseAdopts(record.adopts, `${label}.adopts`) }),
  };
  const transitionHash = parseSha256(
    record.transitionHash,
    `${label}.transitionHash`
  );
  if (transitionHash !== encodeTransitionHash(parsed))
    corrupt(`${label}.transitionHash mismatch`);
  return { ...parsed, transitionHash };
}

export function compareFromState(
  left: Sha256 | null,
  right: Sha256 | null
): number {
  if (left === right) return 0;
  if (left === null) return -1;
  if (right === null) return 1;
  return left < right ? -1 : 1;
}

export function sortParents(
  parents: readonly MigrationParentTransitionV1[]
): MigrationParentTransitionV1[] {
  return [...parents].sort((left, right) =>
    compareFromState(left.fromState, right.fromState)
  );
}

export function encodeStateId(
  manifest: Omit<MigrationStateManifestV1, "stateId">
): Sha256 {
  const body: Record<string, unknown> = {};
  for (const key of STATE_HASH_KEYS) {
    body[key] = manifest[key];
  }
  if (manifest.snapshotArtifactHash !== undefined) {
    body.snapshotArtifactHash = manifest.snapshotArtifactHash;
  }
  return domainHash(HASH_DOMAIN.state, canonicalizeJson(body));
}

export function parseStateManifest(
  bytes: Uint8Array,
  expectedId: Sha256
): MigrationStateManifestV1 {
  const parsed = parseJsonBytes(bytes, `states/${expectedId}.json`);
  const record = exactObject(
    parsed,
    STATE_ALLOWED_KEYS,
    STATE_KEYS,
    "state manifest"
  );
  const name = parseRequiredString(record.name, "state manifest.name");
  const parents = parseNonEmptyArray(
    record.parents,
    "state.parents",
    parseParent
  );
  for (let i = 1; i < parents.length; i++) {
    if (compareFromState(parents[i - 1]!.fromState, parents[i]!.fromState) >= 0)
      refuse("state.parents not sorted");
  }
  const withoutId: Omit<MigrationStateManifestV1, "stateId"> = {
    format: parseFormat(record.format, "state manifest"),
    estateHash: parseSha256(record.estateHash, "state.estateHash"),
    name,
    snapshotHash: parseSha256(record.snapshotHash, "state.snapshotHash"),
    ...("snapshotArtifactHash" in record
      ? {
          snapshotArtifactHash: parseSha256(
            record.snapshotArtifactHash,
            "state.snapshotArtifactHash"
          ),
        }
      : {}),
    sqlHash: parseSha256(record.sqlHash, "state.sqlHash"),
    destinationChecks: parseArray(
      record.destinationChecks,
      "state.destinationChecks",
      parseCheck
    ),
    parents,
  };
  assertCanonicalBytes(
    bytes,
    { ...withoutId, stateId: expectedId },
    `states/${expectedId}.json`
  );
  const stateId = parseSha256(record.stateId, "state.stateId");
  if (stateId !== encodeStateId(withoutId) || stateId !== expectedId)
    corrupt("stateId mismatch");
  return { ...withoutId, stateId };
}

export function encodeStateManifest(
  manifest: Omit<MigrationStateManifestV1, "stateId">
): { bytes: Uint8Array; stateId: Sha256; manifest: MigrationStateManifestV1 } {
  const parents = sortParents(manifest.parents);
  const sorted = { ...manifest, parents };
  const stateId = encodeStateId(sorted);
  const complete = { ...sorted, stateId };
  return { bytes: canonicalizeJson(complete), stateId, manifest: complete };
}

export function encodeSqlBlob(bytes: Uint8Array): Sha256 {
  return domainHash(HASH_DOMAIN.sql, bytes);
}
