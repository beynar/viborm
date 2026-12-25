/**
 * The ISO text VibORM admits for a timestamp, a date and a time, and the one
 * canonical spelling of each. Apart from the schemas built on it (`iso.ts`), so
 * an executor without a schema admits the same texts (`viborm/program/run`).
 */
import type { ValidationResult } from "../types";
import { isDate, isString } from "../value-guards";
import {
  isDateTimeClock,
  isDateTimeInstant,
  isGregorianCalendarDate,
} from "./datetime-values";
import { frozenFail, ok } from "./result";

// ISO timestamp regex: 2023-12-15T10:30:00.000Z
const ISO_TIMESTAMP_REGEX =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,3})?(?:Z|[+-](\d{2}):(\d{2}))$/;

// ISO date regex: 2023-12-15
const ISO_DATE_REGEX = /^(\d{4})-(\d{2})-(\d{2})$/;

// ISO time regex: 10:30:00 or 10:30:00.000
const ISO_TIME_REGEX = /^\d{2}:\d{2}:\d{2}(\.\d{1,3})?$/;

const getDateTime = (value: Date) => Date.prototype.getTime.call(value);
const toDateIso = (value: Date) => Date.prototype.toISOString.call(value);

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
  // Handle Date objects - convert to ISO string
  if (isDate(value)) {
    return isDateTimeInstant(getDateTime(value))
      ? ok(toDateIso(value))
      : INVALID_TIMESTAMP_DATE;
  }

  if (!isString(value)) return NOT_STRING_OR_DATE_ERROR;
  const match = ISO_TIMESTAMP_REGEX.exec(value);
  if (!match) return INVALID_TIMESTAMP_FORMAT;
  const hasValidCalendarAndClock =
    isGregorianCalendarDate(
      Number(match[1]),
      Number(match[2]),
      Number(match[3])
    ) && isDateTimeClock(Number(match[4]), Number(match[5]), Number(match[6]));
  if (
    !hasValidCalendarAndClock ||
    Number(match[7] ?? 0) > 23 ||
    Number(match[8] ?? 0) > 59
  ) {
    return INVALID_TIMESTAMP_DATE;
  }
  if (
    value.length === 24 &&
    value.charCodeAt(23) === 90 &&
    value.charCodeAt(19) === 46
  ) {
    return ok(value);
  }
  const epoch = Date.parse(value);
  if (!isDateTimeInstant(epoch)) {
    return INVALID_TIMESTAMP_DATE;
  }
  return ok(new Date(epoch).toISOString());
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
  // Handle Date objects - convert to ISO date string
  if (isDate(value)) {
    return isDateTimeInstant(getDateTime(value))
      ? ok(toDateIso(value).slice(0, 10))
      : INVALID_DATE;
  }

  if (!isString(value)) return NOT_STRING_OR_DATE_ERROR;
  const match = ISO_DATE_REGEX.exec(value);
  if (!match) return INVALID_DATE_FORMAT;
  if (
    !isGregorianCalendarDate(
      Number(match[1]),
      Number(match[2]),
      Number(match[3])
    )
  ) {
    return INVALID_DATE;
  }
  return ok(value);
}

// Pre-computed errors
const INVALID_TIME_FORMAT = /* @__PURE__ */ frozenFail(
  "Expected ISO time (HH:mm:ss)"
);
const INVALID_TIME = /* @__PURE__ */ frozenFail("Invalid time");

export function validateIsoTime(value: unknown): ValidationResult<string> {
  if (isDate(value)) {
    return Number.isNaN(getDateTime(value))
      ? INVALID_TIME
      : ok(toDateIso(value).split("T")[1]!.slice(0, -1));
  }

  if (!isString(value)) return NOT_STRING_OR_DATE_ERROR;
  if (!ISO_TIME_REGEX.test(value)) return INVALID_TIME_FORMAT;

  const parts = value.split(":");
  if (
    !isDateTimeClock(
      Number(parts[0]),
      Number(parts[1]),
      Math.trunc(Number(parts[2]))
    )
  ) {
    return INVALID_TIME;
  }
  return ok(value.padEnd(12, value.includes(".") ? "0" : ".000"));
}
