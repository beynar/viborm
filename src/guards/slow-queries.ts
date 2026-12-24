// `slowQueries(config)`: report the statements that took long.
//
// A handler around each `statement` unit, a query's or a raw one's: the core
// times the statement, and the handler reads its text and its driver only
// for one it reports.

import { extensionError } from "../extensions/chain";
import { extension } from "../extensions/extension";
import { unit } from "../extensions/unit";
import { driver, text } from "../extensions/unit-words";
// Types only from the root: a value imported from it would make this entry
// reach every module the root reaches.
import type { AnyTarget, EmptyFacts, Extension } from "../index";
import { isRecord } from "../validation/value-guards";

const NAME = "viborm.slowQueries";

/** One slow statement. */
export interface SlowQueryEvent {
  /** Milliseconds from the send to the driver's answer. */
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
  admit(config);
  // Its own copy: the caller's object may change after.
  const own = { ...config };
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

/** Refuse a configuration that is not one, when the extension is made. */
function admit(config: SlowQueriesConfig): void {
  const given: unknown = config;
  if (!isRecord(given)) extensionError("slowQueries: takes an object.", NAME);
  for (const member of Object.keys(given))
    if (!MEMBERS.includes(member))
      extensionError(`slowQueries: unknown option "${member}".`, NAME);
  const { over, report, onError } = given;
  if (!(Number.isFinite(over) && Number(over) >= 0))
    extensionError(
      "slowQueries: over must be a number of milliseconds, 0 or more.",
      NAME
    );
  if (typeof report !== "function")
    extensionError("slowQueries: report must be a function.", NAME);
  if (onError !== undefined && typeof onError !== "function")
    extensionError("slowQueries: onError must be a function.", NAME);
}
