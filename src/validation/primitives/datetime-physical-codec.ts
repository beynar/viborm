/**
 * The ONE physical datetime codec.
 *
 * A datetime's LOGICAL value is an instant, and every layer above this one
 * spells it as a validated ISO-8601 string or a `Date`. Its PHYSICAL value is
 * whatever the column it lands in actually holds, and SQLite makes that a
 * DECLARED choice with three answers: timestamp TEXT, an INTEGER count of epoch
 * milliseconds, or a REAL Julian day. This module owns the conversion between
 * the two, so value lowering and result decoding cannot disagree about what a
 * column holds.
 *
 * The form is declared and never inferred, because a physical value cannot name
 * its own vocabulary: `2460324.9375` is 2024-01-15T10:30:00Z as a Julian day and
 * an instant in 1970 as milliseconds, and `1705314600000` is that same instant
 * as milliseconds and a date no calendar reaches as a Julian day.
 */

import { isBigInt, isNumber } from "../value-guards";
import { civilDateTimeToDate, isDateTimeInstant } from "./datetime-values";

/**
 * The three physical spellings a datetime column can hold.
 *
 * `text` is the timestamp text every dialect stores by default, and its
 * conversion is the identity — the ISO string IS the physical value. The other
 * two are numbers, and each has an exact arithmetic.
 */
export type DateTimePhysicalForm = "text" | "epochMillis" | "julianDay";

/**
 * The two forms whose physical value is a NUMBER rather than timestamp text.
 *
 * Named separately because the decode entry accepts only these: the textual
 * grammar a provider timestamp is held to belongs to the result boundary that
 * already owns it for every dialect, and duplicating it here would give one
 * spelling two readers.
 */
export type DateTimeNumericForm = Exclude<DateTimePhysicalForm, "text">;

const MILLISECONDS_PER_DAY = 86_400_000;

/** The Julian day of 1970-01-01T00:00:00Z, where the Unix epoch begins. */
const UNIX_EPOCH_JULIAN_DAY = 2_440_587.5;

/** PostgreSQL uses historical years: the admitted ISO year 0000 is 1 BC. */
export function encodePostgresTemporal(iso: string): string {
  return iso.startsWith("0000-") ? `0001${iso.slice(4)} BC` : iso;
}

/**
 * The number a provider returned for a numeric datetime column, or `undefined`
 * when it returned something else.
 *
 * `bigint` is admitted because the SQLite family reads INTEGER columns in a
 * BigInt mode so values past 2^53 survive — an epoch-millisecond column is read
 * through that same mode. Every public DateTime instant is a safe integer, so a
 * bigint that does not survive the round trip is already outside the domain and
 * is refused here rather than rounded into it.
 */
function physicalNumber(value: unknown): number | undefined {
  if (isNumber(value)) return Number.isFinite(value) ? value : undefined;
  if (isBigInt(value)) {
    // `Number(bigint)` is exact for every magnitude below 2^53, so the safe
    // test alone decides survival — an unsafe result is already outside the
    // public DateTime domain and there is no second case to check.
    const asNumber = Number(value);
    return Number.isSafeInteger(asNumber) ? asNumber : undefined;
  }
  return undefined;
}

/**
 * The physical value one VALIDATED ISO-8601 timestamp lands in a column as.
 *
 * The ISO boundary (`validateIsoTimestamp`) already owns "this string names an
 * instant", and every value lowered here has crossed it. REAL/Julian storage
 * needs no second admission branch: every millisecond in the four-digit public
 * DateTime domain survives its Julian-day double round trip. Behavior on any
 * other string is unspecified rather than re-guarded — one guard per invariant.
 */
export function encodePhysicalDateTime(
  iso: string,
  form: DateTimePhysicalForm
): string | number {
  if (form === "text") return iso;
  const epochMilliseconds = Date.parse(iso);
  return form === "epochMillis"
    ? epochMilliseconds
    : epochMilliseconds / MILLISECONDS_PER_DAY + UNIX_EPOCH_JULIAN_DAY;
}

/**
 * The instant one physical number holds, or `undefined` when the provider
 * returned a value this column's declared form cannot hold.
 *
 * A Julian day is a COUNT OF DAYS in a double, so its resolution near the
 * present is about fifty microseconds and a millisecond is not exactly
 * representable in it. The instant is therefore rounded to the nearest
 * millisecond — the same precision the logical value has — and then held to the
 * public four-digit instant range, so a day number outside the DateTime domain
 * is a malformed row rather than an extended-year `Date`.
 */
export function decodePhysicalDateTime(
  value: unknown,
  form: DateTimeNumericForm
): Date | undefined {
  const physical = physicalNumber(value);
  if (physical === undefined) return undefined;
  const epochMilliseconds =
    form === "epochMillis"
      ? physical
      : Math.round((physical - UNIX_EPOCH_JULIAN_DAY) * MILLISECONDS_PER_DAY);
  if (!isDateTimeInstant(epochMilliseconds)) return undefined;
  return new Date(epochMilliseconds);
}

const YEAR_OPT = "(\\d{4}|10000)";
const TZ_OPT =
  "(?: ?(?:Z|UTC|GMT)| ?([+-])(\\d{2})(?::?(\\d{2}))?(?::?(\\d{2}))?)?(?: (BC))?$";
const HMS_OPT = "(\\d{2}):(\\d{2}):(\\d{2})(?:\\.(\\d{1,6}))?";
const TIMESTAMP_TEXT = new RegExp(
  `^${YEAR_OPT}-(\\d{2})-(\\d{2})[T ]${HMS_OPT}${TZ_OPT}`
);
const GERMAN_TIMESTAMP_TEXT = new RegExp(
  `^(\\d{2})\\.(\\d{2})\\.${YEAR_OPT} ${HMS_OPT}${TZ_OPT}`
);
const POSTGRES_STYLE_TIMESTAMP_TEXT = new RegExp(
  `^(?:[A-Z][a-z]{2} )?(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\\d{2}) ${HMS_OPT} ${YEAR_OPT}${TZ_OPT}`
);
const MONTHS_INDEX = "JanFebMarAprMayJunJulAugSepOctNovDec";

/** Two ASCII decimal digits at `[at, at + 2)`, or -1 when out of range or non-digit. */
function twoDigitsAt(value: string, at: number): number {
  const tens = value.charCodeAt(at) - 48;
  const ones = value.charCodeAt(at + 1) - 48;
  return tens >= 0 && tens <= 9 && ones >= 0 && ones <= 9
    ? tens * 10 + ones
    : -1;
}

/**
 * Standard provider timestamps (`YYYY-MM-DD[T ]HH:MM:SS[.ffffff][Z|[+-]HH[:MM[:SS]]]`)
 * read by character without regex allocations: `false` for `BC` eras or any
 * spelling outside this grammar. Both paths delegate calendar, clock, and epoch
 * bounds to {@link civilDateTimeToDate}.
 */
function decodeFastTimestamp(value: string): Date | undefined | false {
  const len = value.length;
  if (len < 19) return false;
  const sep = value.charCodeAt(10);
  if (
    value.charCodeAt(4) !== 45 || // -
    value.charCodeAt(7) !== 45 || // -
    (sep !== 84 && sep !== 32) || // T or space
    value.charCodeAt(13) !== 58 || // :
    value.charCodeAt(16) !== 58 // :
  )
    return false;
  const yHi = twoDigitsAt(value, 0);
  const yLo = twoDigitsAt(value, 2);
  const year = yHi < 0 || yLo < 0 ? -1 : yHi * 100 + yLo;
  const month = twoDigitsAt(value, 5);
  const day = twoDigitsAt(value, 8);
  const hour = twoDigitsAt(value, 11);
  const minute = twoDigitsAt(value, 14);
  const second = twoDigitsAt(value, 17);
  if (year < 0 || month < 0 || day < 0 || hour < 0 || minute < 0 || second < 0)
    return false;
  let pos = 19;
  let millisecond = 0;
  if (pos < len && value.charCodeAt(pos) === 46 /* . */) {
    pos += 1;
    let frac = 0;
    while (pos < len) {
      const digit = value.charCodeAt(pos) - 48;
      if (digit < 0 || digit > 9) break;
      if (frac === 0) millisecond += digit * 100;
      else if (frac === 1) millisecond += digit * 10;
      else if (frac === 2) millisecond += digit;
      frac += 1;
      pos += 1;
    }
    if (frac === 0 || frac > 6) return false;
  }
  let offsetMs = 0;
  if (pos < len) {
    const tz = value.charCodeAt(pos);
    if (tz === 90 /* Z */) {
      if (pos + 1 !== len) return false;
    } else if (
      tz === 43 /* + */ &&
      pos + 3 === len &&
      value.charCodeAt(pos + 1) === 48 &&
      value.charCodeAt(pos + 2) === 48
    ) {
      // Common PostgreSQL UTC timestamptz suffix "+00".
    } else if (tz === 43 /* + */ || tz === 45 /* - */) {
      pos += 1;
      if (pos + 2 > len) return false;
      const offsetHour = twoDigitsAt(value, pos);
      if (offsetHour < 0 || offsetHour > 23) return false;
      pos += 2;
      let offsetMinute = 0;
      let offsetSecond = 0;
      if (pos < len && value.charCodeAt(pos) !== 32) {
        if (value.charCodeAt(pos) === 58 /* : */) pos += 1;
        if (pos + 2 > len) return false;
        offsetMinute = twoDigitsAt(value, pos);
        if (offsetMinute < 0 || offsetMinute > 59) return false;
        pos += 2;
        if (pos < len && value.charCodeAt(pos) !== 32) {
          if (value.charCodeAt(pos) === 58 /* : */) pos += 1;
          if (pos + 2 > len) return false;
          offsetSecond = twoDigitsAt(value, pos);
          if (offsetSecond < 0 || offsetSecond > 59) return false;
          pos += 2;
        }
      }
      if (pos !== len) return false;
      offsetMs =
        (tz === 45 ? -1 : 1) *
        (offsetHour * 3600 + offsetMinute * 60 + offsetSecond) *
        1000;
    } else {
      return false;
    }
  }
  return civilDateTimeToDate(
    year,
    month,
    day,
    hour,
    minute,
    second,
    millisecond,
    offsetMs
  );
}

function buildMatchedTimestamp(
  match: RegExpExecArray,
  year: number,
  month: number,
  day: number,
  hmsAt: number,
  tzAt: number
): Date | undefined {
  const n = (i: number) => Number(match[i] ?? 0);
  const offsetHour = n(tzAt + 1);
  const offsetMinute = n(tzAt + 2);
  const offsetSecond = n(tzAt + 3);
  if (offsetHour > 23 || offsetMinute > 59 || offsetSecond > 59)
    return undefined;
  const millisecond = Number(
    (match[hmsAt + 3] ?? "").padEnd(3, "0").slice(0, 3)
  );
  const offset = (offsetHour * 3600 + offsetMinute * 60 + offsetSecond) * 1000;
  return civilDateTimeToDate(
    match[tzAt + 4] ? 1 - year : year,
    month,
    day,
    n(hmsAt),
    n(hmsAt + 1),
    n(hmsAt + 2),
    millisecond,
    match[tzAt] === "-" ? -offset : offset
  );
}

/** The provider timestamp grammar; the domain rules are the codec's. */
export function decodeProviderTimestamp(value: string): Date | undefined {
  const fast = decodeFastTimestamp(value);
  if (fast !== false) return fast;
  const iso = TIMESTAMP_TEXT.exec(value);
  if (iso)
    return buildMatchedTimestamp(
      iso,
      Number(iso[1]),
      Number(iso[2]),
      Number(iso[3]),
      4,
      8
    );
  const german = GERMAN_TIMESTAMP_TEXT.exec(value);
  if (german)
    return buildMatchedTimestamp(
      german,
      Number(german[3]),
      Number(german[2]),
      Number(german[1]),
      4,
      8
    );
  const pg = POSTGRES_STYLE_TIMESTAMP_TEXT.exec(value);
  if (pg) {
    const pos = MONTHS_INDEX.indexOf(pg[1]!);
    if (pos < 0 || pos % 3 !== 0) return undefined;
    return buildMatchedTimestamp(
      pg,
      Number(pg[7]),
      pos / 3 + 1,
      Number(pg[2]),
      3,
      8
    );
  }
  return undefined;
}

/** MySQL DATETIME stores the admitted instant as a naive UTC wall clock. */
export const encodeMySqlDateTime = (iso: string): string =>
  new Date(iso).toISOString().slice(0, 23).replace("T", " ");
