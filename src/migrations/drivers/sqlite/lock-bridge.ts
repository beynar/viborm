/**
 * SQLite-specific locked-transaction hooks for `pinned-session.ts`:
 * single-connection session adapter, `BEGIN IMMEDIATE` / migration frames,
 * and `PRAGMA foreign_keys = ...` detection.
 */

import type {
  AnyDriver,
  MigrationFrame,
  MigrationFrameDriver,
} from "../../../drivers/driver";
import type { PinnedSessionReservation } from "../../../drivers/shared/pinned-session";
import { MigrationError, VibORMErrorCode } from "../../../errors";
import type { BoundMigrationDriver } from "..";

const FOREIGN_KEYS_SWITCH = /^\s*PRAGMA\s+foreign_keys\s*=/i;

const opensFrames = (
  driver: AnyDriver
): driver is AnyDriver & MigrationFrameDriver =>
  typeof Reflect.get(driver, "openMigrationFrame") === "function";

function openFrame(driver: AnyDriver): Promise<MigrationFrame> {
  if (!opensFrames(driver))
    throw new MigrationError(
      `SQLite driver "${driver.driverName}" declares exclusion "frame" without openMigrationFrame().`,
      VibORMErrorCode.DRIVER_NOT_SUPPORTED,
      { meta: { driver: driver.driverName } }
    );
  return driver.openMigrationFrame();
}

export interface SqliteLockBridge {
  session(driver: AnyDriver): () => Promise<PinnedSessionReservation<unknown>>;
  beginImmediate(
    direct: AnyDriver,
    migrationDriver: BoundMigrationDriver,
    run: <T = Record<string, unknown>>(sql: string) => Promise<{ rows: T[] }>
  ): Promise<MigrationFrame | undefined>;
  isForeignKeysSwitch(sql: string): boolean;
}

export const sqliteLockBridge: SqliteLockBridge = {
  session: (driver) => async () => ({
    session: await driver["getClient"]({ operation: "pinnedSession" }),
    release: () => Promise.resolve(),
  }),
  async beginImmediate(direct, migrationDriver, run) {
    if (migrationDriver.sqliteMigrationCapability?.exclusion === "frame") {
      return await openFrame(direct);
    }
    const [own] = (await run<{ timeout: unknown }>("PRAGMA busy_timeout")).rows;
    await run(`PRAGMA busy_timeout = ${migrationDriver.limits.lockWait}`);
    try {
      await run("BEGIN IMMEDIATE");
    } finally {
      if (Number.isInteger(own?.timeout)) {
        await run(`PRAGMA busy_timeout = ${own?.timeout}`);
      }
    }
    return undefined;
  },
  isForeignKeysSwitch: (sql) => FOREIGN_KEYS_SWITCH.test(sql),
};
