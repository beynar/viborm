/**
 * Hostile parsers and hash owner for Migration V1 marker and ledger rows.
 *
 * Path identity lives next to the marker it authenticates. Reset-plan
 * admission lives next to the ledger event that carries it.
 */

import { isRecord, isString } from "../validation/value-guards";
import { canonicalizeJson } from "./canonical-json";
import { domainHash, HASH_DOMAIN, parseSha256, type Sha256 } from "./identity";
import { parseDispatch } from "./v1-parse-dispatch";
import {
  corrupt,
  exactKeys,
  ks,
  nullableField,
  parseArray,
  parseBoolean,
  parseFiniteInteger,
  parseFormat,
  parseItems,
  parseMember,
  parseRequiredString,
  refuse,
  reqStr,
} from "./v1-parse-shared";
import type {
  LedgerEffectStateV1,
  LedgerEventKindV1,
  LedgerEventV1,
  MarkerIndexPredicateV1,
  MarkerPathEdgeV1,
  MigrationMarkerV1,
  ResetPlanV1,
} from "./v1-types";

export function encodePathHash(path: readonly MarkerPathEdgeV1[]): Sha256 {
  return domainHash(HASH_DOMAIN.path, canonicalizeJson(path));
}

export function eventIdFor(event: Omit<LedgerEventV1, "eventId">): Sha256 {
  return domainHash(HASH_DOMAIN.event, canonicalizeJson(event));
}

const sha = (record: Record<string, unknown>, key: string, label: string) =>
  parseSha256(record[key], `${label}.${key}`);
const nullSha = (record: Record<string, unknown>, key: string, label: string) =>
  nullableField(record[key], parseSha256, `${label}.${key}`);
const nullStr = (record: Record<string, unknown>, key: string, label: string) =>
  nullableField(record[key], parseRequiredString, `${label}.${key}`);

const MARKER_KEYS = ks(
  "estateHash format path pathHash revision snapshotHash stateId updatedAt"
);
const PATH_EDGE_KEYS = ks("baselineBoundary stateId transitionHash");

export function parseMarkerRow(value: unknown): MigrationMarkerV1 {
  const record = exactKeys(value, MARKER_KEYS, "migration marker");
  const path = parseArray(record.path, "marker.path", (edge, edgeLabel) => {
    const item = exactKeys(edge, PATH_EDGE_KEYS, edgeLabel);
    return {
      stateId: sha(item, "stateId", edgeLabel),
      transitionHash: sha(item, "transitionHash", edgeLabel),
      baselineBoundary: parseBoolean(
        item.baselineBoundary,
        `${edgeLabel}.baselineBoundary`
      ),
    };
  });
  const pathHash = sha(record, "pathHash", "marker");
  if (pathHash !== encodePathHash(path)) corrupt("marker.pathHash mismatch");
  if (!isString(record.updatedAt) || record.updatedAt.length === 0)
    refuse("marker.updatedAt invalid");
  return {
    format: parseFormat(record.format, "marker"),
    estateHash: sha(record, "estateHash", "marker"),
    stateId: nullSha(record, "stateId", "marker"),
    snapshotHash: sha(record, "snapshotHash", "marker"),
    path,
    pathHash,
    revision: parseFiniteInteger(record.revision, "marker.revision"),
    updatedAt: record.updatedAt,
  };
}

const PREDICATE_KEYS = ks("deparsed index table");

/**
 * The marker row: the marker and, beside it, the partial-index predicates an
 * apply on PostgreSQL recorded as the server deparsed them (`casMarker`).
 */
export function parseMarkerPayload(value: unknown): {
  readonly marker: MigrationMarkerV1;
  readonly predicates: readonly MarkerIndexPredicateV1[];
} {
  if (!(isRecord(value) && "predicates" in value)) {
    return { marker: parseMarkerRow(value), predicates: [] };
  }
  const { predicates, ...marker } = value;
  return {
    marker: parseMarkerRow(marker),
    predicates: parseArray(predicates, "marker predicates", (item, label) => {
      const record = exactKeys(item, PREDICATE_KEYS, label);
      return {
        table: reqStr(record, "table", label),
        index: reqStr(record, "index", label),
        deparsed: reqStr(record, "deparsed", label),
      };
    }),
  };
}

const LEDGER_KINDS: readonly LedgerEventKindV1[] = [
  "started",
  "step-confirmed",
  "applied",
  "failed",
  "rolled-back",
  "baselined",
  "reanchored",
  "resolved",
  "reset-started",
  "reset-step-confirmed",
  "reset-applied",
];
const EFFECT_STATES: readonly LedgerEffectStateV1[] = [
  "none",
  "committed",
  "partial",
  "may-have-committed",
];
const DIRECTIONS: readonly LedgerEventV1["direction"][] = [
  "forward",
  "rollback",
  "reset",
  "baseline",
  "resolve",
];
const LEDGER_KEYS = ks(
  "attemptId direction dispatchId effectState estateHash eventId failure finishedAt format fromState kind operationId snapshotHash sqlHash startedAt toState toolVersion transitionHash"
);
const RESET_LEDGER_KEYS = [...LEDGER_KEYS, "resetPlan"];
const RESET_PLAN_KEYS = ks(
  "clearDispatches estateHash referencedStates replayPath resetPlanHash sourceFingerprint sourceRevision targetIdentity"
);

export function parseLedgerEvent(value: unknown): LedgerEventV1 {
  if (!isRecord(value)) refuse("ledger event must be an object");
  const kind = parseMember(
    value.kind,
    LEDGER_KINDS,
    "ledger event.kind invalid"
  );
  const record = exactKeys(
    value,
    kind === "reset-started" ? RESET_LEDGER_KEYS : LEDGER_KEYS,
    "ledger event"
  );
  const event = {
    format: parseFormat(record.format, "ledger event"),
    eventId: sha(record, "eventId", "ledger"),
    attemptId: sha(record, "attemptId", "ledger"),
    kind,
    estateHash: sha(record, "estateHash", "ledger"),
    snapshotHash: sha(record, "snapshotHash", "ledger"),
    sqlHash: nullSha(record, "sqlHash", "ledger"),
    fromState: nullSha(record, "fromState", "ledger"),
    toState: nullSha(record, "toState", "ledger"),
    transitionHash: nullSha(record, "transitionHash", "ledger"),
    direction: parseMember(
      record.direction,
      DIRECTIONS,
      "ledger event.direction invalid"
    ),
    operationId: nullStr(record, "operationId", "ledger"),
    dispatchId: nullSha(record, "dispatchId", "ledger"),
    effectState: parseMember(
      record.effectState,
      EFFECT_STATES,
      "ledger event.effectState invalid"
    ),
    startedAt: reqStr(record, "startedAt", "ledger"),
    finishedAt: nullStr(record, "finishedAt", "ledger"),
    toolVersion: reqStr(record, "toolVersion", "ledger"),
    failure: nullStr(record, "failure", "ledger"),
  };
  const admitted =
    kind === "reset-started"
      ? { ...event, resetPlan: parseResetPlan(record.resetPlan) }
      : event;
  const { eventId, ...body } = admitted;
  if (eventId !== eventIdFor(body)) corrupt("ledger eventId mismatch");
  return admitted;
}

function parseResetPlan(value: unknown): ResetPlanV1 {
  const record = exactKeys(value, RESET_PLAN_KEYS, "reset plan");
  if (
    !(
      Array.isArray(record.replayPath) &&
      Array.isArray(record.clearDispatches) &&
      Array.isArray(record.referencedStates)
    )
  )
    refuse("reset plan arrays malformed");
  const plan: ResetPlanV1 = {
    estateHash: sha(record, "estateHash", "resetPlan"),
    targetIdentity: reqStr(record, "targetIdentity", "resetPlan"),
    sourceRevision: parseFiniteInteger(
      record.sourceRevision,
      "resetPlan.sourceRevision"
    ),
    sourceFingerprint: sha(record, "sourceFingerprint", "resetPlan"),
    replayPath: parseItems(
      record.replayPath,
      "resetPlan.replayPath",
      parseSha256
    ),
    clearDispatches: parseItems(
      record.clearDispatches,
      "resetPlan.clearDispatches",
      parseDispatch
    ),
    referencedStates: parseItems(
      record.referencedStates,
      "resetPlan.referencedStates",
      parseSha256
    ),
    resetPlanHash: sha(record, "resetPlanHash", "resetPlan"),
  };
  const { resetPlanHash, ...body } = plan;
  if (
    resetPlanHash !== domainHash(HASH_DOMAIN.resetPlan, canonicalizeJson(body))
  )
    corrupt("resetPlanHash mismatch");
  return plan;
}
