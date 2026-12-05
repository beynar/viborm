/**
 * MySQL sequential program runner (§6.2, §6.3): runs `programPreamble` and
 * records the last completed statement so a partway failure reports the exact
 * partial boundary without claiming rollback.
 */

import type { AnyDriver } from "../../../drivers/driver";
import { MigrationError, VibORMErrorCode } from "../../../errors";
import { errorCause } from "../../../errors/diagnostic-safety";
import { providerFacts } from "../../execute-dispatch";
import type { BoundMigrationDriver } from "..";

function partialProgramFailure(
  cause: unknown,
  committed: string | undefined
): MigrationError {
  return new MigrationError(
    `MySQL migration failed partway (not rolled back). Last completed: ${committed ?? "(none)"}.`,
    VibORMErrorCode.MIGRATION_PARTIAL_EFFECT,
    { cause: errorCause(cause), meta: providerFacts(cause) }
  );
}

export async function runSequentialProgram<T>(
  producer: AnyDriver,
  migrationDriver: BoundMigrationDriver,
  body: (recording: AnyDriver) => Promise<T>
): Promise<T> {
  const preamble = await migrationDriver.programPreamble(producer);
  let committed: string | undefined;
  const recording: AnyDriver = Object.create(producer);
  Object.defineProperty(recording, "_executeRaw", {
    value: async (sql: string, params?: unknown[]) => {
      const result = await producer._executeRaw(sql, params);
      committed = sql;
      return result;
    },
  });

  try {
    for (const statement of preamble) {
      await recording._executeRaw(statement);
    }
    return await body(recording);
  } catch (cause) {
    throw partialProgramFailure(cause, committed);
  }
}
