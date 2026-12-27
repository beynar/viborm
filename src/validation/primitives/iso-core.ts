/**
 * The ISO text VibORM admits for a timestamp, a date and a time, and the one
 * canonical spelling of each. Apart from the schemas built on it (`iso.ts`), so
 * an executor without a schema admits the same texts (`viborm/program/run`).
 */
import type { ValidationResult } from "../types";
import { isDate } from "../value-guards";
import { decodeProviderTimestamp } from "./datetime-physical-codec";
import {
  instantAt,
  isGregorianCalendarDate,
  matchedSeconds,
} from "./datetime-values";
import { frozenFail, ok } from "./result";

// ISO timestamp regex: 2023-12-15T10:30:00.000Z
const ISO_TIMESTAMP_REGEX =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;

/** The length of a canonical timestamp, and of no other the regex admits. */
const CANONICAL_LENGTH = 24;

// ISO date regex: 2023-12-15
const ISO_DATE_REGEX = /^(\d{4})-(\d{2})-(\d{2})$/;

// ISO time regex: 10:30:00 or 10:30:00.000
const ISO_TIME_REGEX = /^(\d{2}):(\d{2}):(\d{2})(\.\d{1,3})?$/;

const getDateTime = (value: Date) => Date.prototype.getTime.call(value);
const dateIso = (value: Date) => instantAt(getDateTime(value))?.toISOString();

// Pre-computed errors
const NOT_STRING_OR_DATE_ERROR = /* @__PURE__ */ frozenFail(
  "Expected string or Date"
);

// Pre-computed errors
const INVALID_TIMESTAMP_FORMAT = /* @__PURE__ */ frozenFail(
  "Invalid ISO timestamp"
);
const INVALID_TIMESTAMP_DATE = /* @__PURE__ */ frozenFail(
  "Invalid date in ISO timestamp"
);

/**
 * Validate ISO timestamp format.
 * Accepts Date objects and converts them to ISO strings.
 */
export function validateIsoTimestamp(value: unknown): ValidationResult<string> {
  if (isDate(value)) {
    const iso = dateIso(value);
    return iso ? ok(iso) : INVALID_TIMESTAMP_DATE;
  }

  if (typeof value !== "string") return NOT_STRING_OR_DATE_ERROR;
  if (!ISO_TIMESTAMP_REGEX.test(value)) return INVALID_TIMESTAMP_FORMAT;
  // The one reading of a timestamp's calendar, clock, offset and domain.
  const instant = decodeProviderTimestamp(value);
  if (!instant) return INVALID_TIMESTAMP_DATE;
  return ok(value.length === CANONICAL_LENGTH ? value : instant.toISOString());
}

// Pre-computed errors
const INVALID_DATE_FORMAT = /* @__PURE__ */ frozenFail(
  "Expected ISO date (YYYY-MM-DD)"
);
const INVALID_DATE = /* @__PURE__ */ frozenFail("Invalid date");

/**
 * Validate ISO date format.
 * Accepts Date objects and converts them to ISO date strings (YYYY-MM-DD).
 */
export function validateIsoDate(value: unknown): ValidationResult<string> {
  if (isDate(value)) {
    const iso = dateIso(value);
    return iso ? ok(iso.slice(0, 10)) : INVALID_DATE;
  }

  if (typeof value !== "string") return NOT_STRING_OR_DATE_ERROR;
  const match = ISO_DATE_REGEX.exec(value);
  if (!match) return INVALID_DATE_FORMAT;
  const [, year, month, day] = match;
  return isGregorianCalendarDate(Number(year), Number(month), Number(day))
    ? ok(value)
    : INVALID_DATE;
}

// Pre-computed errors
const INVALID_TIME_FORMAT = /* @__PURE__ */ frozenFail(
  "Expected ISO time (HH:mm:ss)"
);
const INVALID_TIME = /* @__PURE__ */ frozenFail("Invalid time");

export function validateIsoTime(value: unknown): ValidationResult<string> {
  if (isDate(value)) {
    const epoch = getDateTime(value);
    return Number.isNaN(epoch)
      ? INVALID_TIME
      : ok(new Date(epoch).toISOString().slice(-13, -1));
  }

  if (typeof value !== "string") return NOT_STRING_OR_DATE_ERROR;
  const match = ISO_TIME_REGEX.exec(value);
  if (!match) return INVALID_TIME_FORMAT;
  if (matchedSeconds(match, 1) === undefined) return INVALID_TIME;
  return ok(value.padEnd(12, match[4] ? "0" : ".000"));
}
