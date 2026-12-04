/**
 * Dispatch identity and hostile parameter admission.
 * Reset-plan and state parsers share this owner; they do not import each other.
 */

import { canonicalizeDecimal } from "../validation/primitives/decimal-codec";
import { isNumber, isRecord, isString } from "../validation/value-guards";
import { decodeCanonicalBase64 } from "./base64";
import { canonicalizeJson } from "./canonical-json";
import { domainHash, HASH_DOMAIN, parseSha256, type Sha256 } from "./identity";
import {
  corrupt,
  exactKeys,
  ks,
  parseArray,
  parseBoolean,
  parseFiniteInteger,
  parseString,
  refuse,
} from "./v1-parse-shared";
import type { MigrationDispatchV1, MigrationParameterV1 } from "./v1-types";

const DISPATCH_KEYS = ks("dispatchId length offset parameters sqlHash");
const KIND_ONLY = ["kind"];
const KIND_VALUE = ks("kind value");

const CANONICAL_BIGINT = /^(?:0|-?[1-9]\d*)$/;

export function encodeDispatchIdentity(
  sqlHash: Sha256,
  offset: number,
  length: number,
  parameters: readonly MigrationParameterV1[]
): Sha256 {
  return domainHash(
    HASH_DOMAIN.dispatch,
    canonicalizeJson({ sqlHash, offset, length, parameters })
  );
}

export function parseDispatch(
  value: unknown,
  label: string
): MigrationDispatchV1 {
  const record = exactKeys(value, DISPATCH_KEYS, label);
  const offset = parseFiniteInteger(record.offset, `${label}.offset`);
  const length = parseFiniteInteger(record.length, `${label}.length`);
  if (offset < 0 || length < 0) refuse(`${label} range must be non-negative`);
  const parameters = parseArray(
    record.parameters,
    `${label}.parameters`,
    parseParameter
  );
  const sqlHash = parseSha256(record.sqlHash, `${label}.sqlHash`);
  const dispatchId = parseSha256(record.dispatchId, `${label}.dispatchId`);
  if (
    dispatchId !== encodeDispatchIdentity(sqlHash, offset, length, parameters)
  )
    corrupt(`${label}.dispatchId mismatch`);
  return { dispatchId, sqlHash, offset, length, parameters };
}

const VALUE_PARAM_KINDS = new Set(
  "boolean string number bigint bytes date-time decimal json".split(" ")
);

function parseParameter(value: unknown, label: string): MigrationParameterV1 {
  if (!(isRecord(value) && isString(value.kind)))
    refuse(`${label} invalid parameter`);
  const { kind } = value;
  if (kind === "null" || kind === "target-namespace") {
    exactKeys(value, KIND_ONLY, label);
    return { kind };
  }
  if (!VALUE_PARAM_KINDS.has(kind)) refuse(`${label}.kind invalid`);
  const v = exactKeys(value, KIND_VALUE, label).value;
  switch (kind) {
    case "boolean":
      return { kind, value: parseBoolean(v, `${label}.value`) };
    case "string":
      return { kind, value: parseString(v, `${label}.value`) };
    case "number":
      if (!(isNumber(v) && Number.isFinite(v)))
        refuse(`${label}.value must be finite number`);
      return { kind, value: v };
    case "bigint":
    case "bytes":
    case "date-time":
    case "decimal":
      if (!(isString(v) && isCanonicalParameterText(kind, v)))
        refuse(`${label}.value invalid ${kind}`);
      return { kind, value: v };
    case "json":
      return { kind, value: v };
    default:
      refuse(`${label}.kind invalid`);
  }
}

function isCanonicalParameterText(
  kind: "bigint" | "bytes" | "date-time" | "decimal",
  value: string
): boolean {
  if (kind === "bigint") return CANONICAL_BIGINT.test(value);
  if (kind === "bytes") return decodeCanonicalBase64(value) !== undefined;
  if (kind === "decimal") return canonicalizeDecimal(value) === value;
  try {
    return new Date(value).toISOString() === value;
  } catch {
    return false;
  }
}
