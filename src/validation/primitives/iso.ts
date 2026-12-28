import type {
  ComputeInput,
  ComputeOutput,
  ScalarOptions,
  VibSchema,
} from "../types";
import { buildSchema } from "./helpers";
import {
  validateIsoDate,
  validateIsoTime,
  validateIsoTimestamp,
} from "./iso-core";

// =============================================================================
// ISO Timestamp Schema
// =============================================================================

export interface BaseIsoTimestampSchema<
  Opts extends ScalarOptions<string, any> | undefined = undefined,
> extends VibSchema<
    ComputeInput<string | Date, Opts>,
    ComputeOutput<string, Opts>
  > {}

export interface IsoTimestampSchema<TInput = string | Date, TOutput = string>
  extends VibSchema<TInput, TOutput> {
  readonly type: "iso_timestamp";
}

/**
 * Create an ISO timestamp schema.
 * Accepts strings in format: 2023-12-15T10:30:00.000Z or Date objects.
 * Date objects are automatically converted to ISO strings.
 *
 * @example
 * const timestamp = v.isoTimestamp();
 * parse(timestamp, new Date()) // Returns ISO string
 */
export function isoTimestamp<
  const Opts extends ScalarOptions<string, any> | undefined = undefined,
>(
  options?: Opts
): IsoTimestampSchema<
  ComputeInput<string | Date, Opts>,
  ComputeOutput<string, Opts>
> {
  return buildSchema(
    "iso_timestamp",
    validateIsoTimestamp,
    options
  ) as IsoTimestampSchema<
    ComputeInput<string | Date, Opts>,
    ComputeOutput<string, Opts>
  >;
}

// =============================================================================
// ISO Date Schema
// =============================================================================

export interface BaseIsoDateSchema<
  Opts extends ScalarOptions<string, any> | undefined = undefined,
> extends VibSchema<
    ComputeInput<string | Date, Opts>,
    ComputeOutput<string, Opts>
  > {}

export interface IsoDateSchema<TInput = string | Date, TOutput = string>
  extends VibSchema<TInput, TOutput> {
  readonly type: "iso_date";
}

/**
 * Create an ISO date schema.
 * Accepts strings in format: 2023-12-15 or Date objects.
 * Date objects are automatically converted to ISO date strings (YYYY-MM-DD).
 *
 * @example
 * const birthDate = v.isoDate();
 * parse(birthDate, new Date()) // Returns "2023-12-15"
 */
export function isoDate<
  const Opts extends ScalarOptions<string, any> | undefined = undefined,
>(
  options?: Opts
): IsoDateSchema<
  ComputeInput<string | Date, Opts>,
  ComputeOutput<string, Opts>
> {
  return buildSchema("iso_date", validateIsoDate, options) as IsoDateSchema<
    ComputeInput<string | Date, Opts>,
    ComputeOutput<string, Opts>
  >;
}

// =============================================================================
// ISO Time Schema
// =============================================================================

export interface BaseIsoTimeSchema<
  Opts extends ScalarOptions<string, any> | undefined = undefined,
> extends VibSchema<
    ComputeInput<string | Date, Opts>,
    ComputeOutput<string, Opts>
  > {}

export interface IsoTimeSchema<TInput = string | Date, TOutput = string>
  extends VibSchema<TInput, TOutput> {
  readonly type: "iso_time";
}

/**
 * Create an ISO time schema.
 * Accepts strings in format: 10:30:00 or Date objects.
 * Date objects are automatically converted to time strings (HH:mm:ss.sss).
 *
 * @example
 * const startTime = v.isoTime();
 * parse(startTime, new Date()) // Returns "10:30:00.000"
 */
export function isoTime<
  const Opts extends ScalarOptions<string, any> | undefined = undefined,
>(
  options?: Opts
): IsoTimeSchema<
  ComputeInput<string | Date, Opts>,
  ComputeOutput<string, Opts>
> {
  return buildSchema("iso_time", validateIsoTime, options) as IsoTimeSchema<
    ComputeInput<string | Date, Opts>,
    ComputeOutput<string, Opts>
  >;
}
