/**
 * Hostile admission for push options and inert consent.
 *
 * Consent is not authority. A forged or stale value can only refuse
 * execution. Apply replans under the lock and compares this closed shape.
 */

import { MigrationError, VibORMErrorCode } from "../errors";
import { canonicalizeJsonText } from "./canonical-json";
import { isSha256, type Sha256 } from "./identity";
import { snapshotExactArray, snapshotExactRecord } from "./input-boundary";
import { freezeDeep } from "./push-fingerprint";
import type { ResolveCallback } from "./types";
import { ks } from "./v1-parse-shared";
import type {
  PushConsent,
  PushResolution,
  PushTargetIdentity,
} from "./v1-types";

interface ConsentedPlan {
  readonly mode: PushConsent["mode"];
  readonly validation: PushConsent["validation"];
  readonly target: PushTargetIdentity;
  readonly sourceFingerprint: Sha256;
  readonly planHash: Sha256;
  readonly resolutions: readonly PushResolution[];
}

export interface ParsedInstallExtensions {
  readonly enabled: true;
  readonly schema?: string | undefined;
}

export interface ParsedPlanningOptions {
  readonly forceReset: boolean;
  readonly skipValidation: boolean;
  readonly resolve: ResolveCallback | undefined;
  readonly dryRun: boolean;
  readonly installExtensions?: ParsedInstallExtensions | undefined;
}

const PLAN_KEYS = ks(
  "dryRun forceReset installExtensions resolve skipValidation"
);
const INSTALL_EXTENSIONS_KEYS = ks("schema");
const PUSH_KEYS = ["consent", ...PLAN_KEYS];
const CONSENT_KEYS = ks("format mode planHash resolutions target validation");
const TARGET_KEYS = ks("database dialect location namespace");

export function snapshotPushOptions(
  value: unknown
): Readonly<Record<string, unknown>> {
  return snapshotExactRecord(value, PUSH_KEYS, "push options", invalidOptions);
}

export function parsePlanningOptions(
  value: unknown,
  dryRun: boolean
): ParsedPlanningOptions {
  return parseSnapshottedPlanningOptions(
    snapshotExactRecord(value, PLAN_KEYS, "push options", invalidOptions),
    dryRun
  );
}

export function parseSnapshottedPlanningOptions(
  record: Readonly<Record<string, unknown>>,
  dryRun: boolean
): ParsedPlanningOptions {
  for (const key of ks("dryRun forceReset skipValidation")) {
    if (record[key] !== undefined && typeof record[key] !== "boolean")
      invalidOptions(`push options.${key} must be boolean`);
  }
  const candidate = record.resolve;
  if (candidate !== undefined && typeof candidate !== "function")
    invalidOptions("push options.resolve must be a function");
  const resolve: ResolveCallback | undefined =
    typeof candidate === "function"
      ? (change) => Reflect.apply(candidate, undefined, [change])
      : undefined;
  let installExtensions: ParsedInstallExtensions | undefined;
  const rawInstall = record.installExtensions;
  if (rawInstall !== undefined) {
    if (typeof rawInstall === "boolean") {
      if (rawInstall) installExtensions = { enabled: true };
    } else if (typeof rawInstall === "object" && rawInstall !== null) {
      const obj = snapshotExactRecord(
        rawInstall,
        INSTALL_EXTENSIONS_KEYS,
        "push options.installExtensions",
        invalidOptions
      );
      if (
        obj.schema !== undefined &&
        (typeof obj.schema !== "string" || obj.schema.trim().length === 0)
      ) {
        invalidOptions(
          "push options.installExtensions.schema must be a non-empty string"
        );
      }
      installExtensions = {
        enabled: true,
        ...(typeof obj.schema === "string" ? { schema: obj.schema } : {}),
      };
    } else {
      invalidOptions(
        "push options.installExtensions must be a boolean or { schema?: string }"
      );
    }
  }
  return {
    dryRun: dryRun || record.dryRun === true,
    forceReset: record.forceReset === true,
    skipValidation: record.skipValidation === true,
    resolve,
    ...(installExtensions ? { installExtensions } : {}),
  };
}

export function parseConsent(value: unknown): PushConsent {
  const record = snapshotExactRecord(
    value,
    CONSENT_KEYS,
    "push consent",
    consentMismatch
  );
  if (record.format !== "1") consentMismatch("consent.format must be 1");
  if (record.mode !== "diff" && record.mode !== "force-reset")
    consentMismatch("consent.mode invalid");
  if (record.validation !== "full" && record.validation !== "structural-only")
    consentMismatch("consent.validation invalid");
  if (!isSha256(record.planHash)) consentMismatch("consent.planHash invalid");
  const resolutionEntries = snapshotExactArray(
    record.resolutions,
    "consent.resolutions",
    consentMismatch
  );
  const resolutions = resolutionEntries.map((resolution, index) => {
    const item = snapshotExactRecord(
      resolution,
      ks("decision id"),
      `consent.resolutions[${index}]`,
      consentMismatch
    );
    if (typeof item.id !== "string" || typeof item.decision !== "string")
      consentMismatch(`consent.resolutions[${index}] invalid`);
    return { id: item.id, decision: item.decision };
  });
  return freezeDeep({
    format: "1",
    target: parseTarget(record.target),
    planHash: record.planHash,
    mode: record.mode,
    validation: record.validation,
    resolutions,
  });
}

export function assertAcceptedPlan(
  accepted: ConsentedPlan,
  locked: ConsentedPlan
): void {
  if (
    accepted.sourceFingerprint !== locked.sourceFingerprint ||
    accepted.planHash !== locked.planHash
  ) {
    throw new MigrationError(
      "The live push plan changed before the locked replan",
      VibORMErrorCode.MIGRATION_CONSENT_MISMATCH,
      {
        meta: {
          expectedChecksum: accepted.planHash,
          actualChecksum: locked.planHash,
          planHash: locked.planHash,
          expectedFingerprint: accepted.sourceFingerprint,
          actualFingerprint: locked.sourceFingerprint,
        },
      }
    );
  }
}

export function assertConsent(consent: PushConsent, plan: ConsentedPlan): void {
  const targetMatches =
    canonicalizeJsonText(consent.target) === canonicalizeJsonText(plan.target);
  const resolutionsMatch =
    canonicalizeJsonText(consent.resolutions) ===
    canonicalizeJsonText(plan.resolutions);
  if (
    consent.mode !== plan.mode ||
    consent.validation !== plan.validation ||
    !targetMatches ||
    !resolutionsMatch ||
    consent.planHash !== plan.planHash
  ) {
    throw new MigrationError(
      "Push consent does not match the locked live plan",
      VibORMErrorCode.MIGRATION_CONSENT_MISMATCH,
      {
        meta: {
          expectedChecksum: consent.planHash,
          actualChecksum: plan.planHash,
          planHash: plan.planHash,
          fingerprint: plan.sourceFingerprint,
        },
      }
    );
  }
}

export function hasConsent(
  options: Readonly<Record<string, unknown>>
): options is Readonly<Record<string, unknown>> & {
  readonly consent: unknown;
} {
  return "consent" in options;
}

function parseTarget(value: unknown): PushTargetIdentity {
  const record = snapshotExactRecord(
    value,
    TARGET_KEYS,
    "consent.target",
    consentMismatch
  );
  if (record.dialect === "postgresql") {
    refuseTargetKeys(record, ks("database dialect namespace"));
    return {
      dialect: "postgresql",
      database: requiredString(record.database, "consent.target.database"),
      namespace: requiredString(record.namespace, "consent.target.namespace"),
    };
  }
  if (record.dialect === "mysql" || record.dialect === "surrealql") {
    refuseTargetKeys(record, ks("database dialect"));
    return {
      dialect: record.dialect,
      database: requiredString(record.database, "consent.target.database"),
    };
  }
  if (record.dialect === "sqlite") {
    refuseTargetKeys(record, ks("dialect location"));
    if (record.location !== null && typeof record.location !== "string")
      consentMismatch("consent.target.location invalid");
    return { dialect: "sqlite", location: record.location };
  }
  consentMismatch("consent.target.dialect invalid");
}

function refuseTargetKeys(
  target: Readonly<Record<string, unknown>>,
  allowed: readonly string[]
): void {
  for (const key of Object.keys(target)) {
    if (!allowed.includes(key)) {
      consentMismatch(`consent.target contains unknown key ${key}`);
    }
  }
}

function requiredString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0) {
    consentMismatch(`${label} must be a non-empty string`);
  }
  return value;
}

function invalidOptions(message: string, cause?: Error): never {
  throw new MigrationError(message, VibORMErrorCode.INVALID_INPUT, { cause });
}

function consentMismatch(message: string, cause?: Error): never {
  throw new MigrationError(
    message,
    VibORMErrorCode.MIGRATION_CONSENT_MISMATCH,
    {
      cause,
    }
  );
}
