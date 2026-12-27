// `slowQueries(config)`: report the statements that took long.
//
// A handler around each `statement` unit, a query's or a raw one's: the core
// times the statement, and the handler reads its text and its driver only
// for one it reports.

import { ClientInitializationError } from "../errors";
import { extension } from "../extensions/extension";
import { unit } from "../extensions/unit";
import { driver, text } from "../extensions/unit-words";
// Types only from the root: a value imported from it would make this entry
// reach every module the root reaches.
import type { AnyTarget, EmptyFacts, Extension } from "../index";
import { isRecord } from "./where";

const NAME = "viborm.slowQueries";

/** One slow statement. */
export interface SlowQueryEvent {
  /** Milliseconds from request dispatch to the driver's answer (includes connection-pool wait on pooled drivers). */
  readonly durationMs: number;
  /** The text sent, with placeholders: never the parameters. A native batch's texts are joined by `"; "`. */
  readonly sql: string | undefined;
  /** The driver's name (`"pg"`, `"d1"`, …). */
  readonly driver: string | undefined;
  /** The model and operation of the call that sent it; `"$raw"` for a raw query's model. */
  readonly model: string | undefined;
  readonly operation: string | undefined;
  /** Whether the statement failed. */
  readonly failed: boolean;
}

export interface SlowQueriesConfig {
  /** Report a statement that took this many milliseconds or more. */
  readonly over: number;
  /** Told of each slow statement. The call never waits for what it returns, nor fails with it. */
  readonly report: (event: SlowQueryEvent) => unknown | Promise<unknown>;
  /** Told what `report` threw or rejected with. */
  readonly onError?: (error: unknown, event: SlowQueryEvent) => void;
}

/**
 * Report the slow statements of a client: `client.$extends(slowQueries({
 * over: 200, report: (event) => console.warn(event) }))`.
 */
export function slowQueries(
  config: SlowQueriesConfig
): Extension<AnyTarget, EmptyFacts> {
  // Its own validated snapshot: caller mutations after this call have no effect,
  // and class-instance configs keep their prototype methods bound.
  const own = admit(config);
  return extension(
    NAME,
    unit(
      async (u, next) => {
        const { duration, status } = await next();
        if (duration < own.over) return;
        // Not awaited: a reporter that hangs or is slow holds no query.
        tell(
          own,
          Object.freeze({
            durationMs: duration,
            sql: text(u),
            driver: driver(u)?.driverName,
            model: u.model,
            operation: u.operation,
            failed: status === "failure",
          })
        );
      },
      ["statement"]
    )
  );
}

/** Hand `event` to the reporter. Never throws, and its promise never rejects. */
async function tell(
  { report, onError }: SlowQueriesConfig,
  event: SlowQueryEvent
): Promise<void> {
  try {
    await report(event);
  } catch (error) {
    try {
      await onError?.(error, event);
    } catch {
      // Nobody is left to tell, and the query is not the reporter's to fail.
    }
  }
}

const MEMBERS: readonly string[] = ["over", "report", "onError"];

function initError(message: string): never {
  throw new ClientInitializationError(message, { meta: { extension: NAME } });
}

/** Refuse a configuration that is not one, when the extension is made. */
function admit(config: SlowQueriesConfig): SlowQueriesConfig {
  const given: unknown = config;
  if (!isRecord(given)) initError("slowQueries: takes an object.");
  for (const member of Reflect.ownKeys(given))
    if (typeof member !== "string" || !MEMBERS.includes(member))
      initError(`slowQueries: unknown option "${String(member)}".`);
  const { over, report, onError } = given;
  if (!(typeof over === "number" && Number.isFinite(over) && over >= 0))
    initError("slowQueries: over must be a number of milliseconds, 0 or more.");
  if (typeof report !== "function")
    initError("slowQueries: report must be a function.");
  if (onError !== undefined && typeof onError !== "function")
    initError("slowQueries: onError must be a function.");
  return {
    over,
    report: (event) => Reflect.apply(report, given, [event]),
    ...(onError !== undefined && {
      onError: (error, event) => Reflect.apply(onError, given, [error, event]),
    }),
  };
}
