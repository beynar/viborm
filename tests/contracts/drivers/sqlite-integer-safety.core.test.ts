/**
 * SQLite-family integer safety.
 *
 * SQLite's INTEGER is 64-bit; JS numbers stop being exact at 2^53. Every
 * driver in the family therefore has to opt into a BigInt read mode, or the
 * value it hands back is quietly not the value that was stored.
 *
 * `sqlite3` opts in per statement (`safeIntegers(true)`), `libsql` forces
 * `intMode: "bigint"` on the connection, and `bun-sqlite` now opts in per
 * statement the same way `sqlite3` does. The shared scalar round-trip suite
 * pins the ORM-visible answer (9007199254740993n) on sqlite3 and libsql; this
 * file pins the DRIVER-level split those suites never reach — which statements
 * opt in, which deliberately do not, and what happens when the provider cannot
 * opt in at all.
 *
 * `bun-sqlite` cannot run under vitest (`bun:sqlite` only loads inside Bun), so
 * its provider is a controlled fake that reproduces the one behaviour that
 * matters: rounding unless `safeIntegers(true)` was called. That the real
 * `bun:sqlite` behaves exactly this way is pinned separately, on the real
 * runtime, by `bun-sqlite-runtime.test.ts`.
 */

import { SQLiteAdapter } from "@adapters/databases/sqlite/sqlite-adapter";
import { createClient } from "@client/client";
import type { AnyDriver, BatchQuery } from "@drivers";
import { BunSQLiteDriver } from "@drivers/bun-sqlite";
import { D1Driver } from "@drivers/d1";
import { createDurableObjectDriver } from "@drivers/durable-object";
import { FeatureNotSupportedError } from "@errors";
import { s } from "@schema";
import { sql } from "@sql";
import { readTestTransactionOperation } from "@tests/fixtures/transaction-operation";
import { describe, expect, test, vi } from "vitest";

type BunSQLiteOptions = NonNullable<
  ConstructorParameters<typeof BunSQLiteDriver>[0]
>;
type BunSQLiteClient = NonNullable<BunSQLiteOptions["client"]>;

// One past Number.MAX_SAFE_INTEGER — the value the shared scalar round-trip
// suite pins — and what it becomes if it ever travels as a JS number.
const EXACT = 9_007_199_254_740_993n;
const ROUNDED = 9_007_199_254_740_992;

const measurement = s
  .model({
    id: s.string().id(),
    views: s.bigInt(),
  })
  .map("measurements");

/**
 * A bun:sqlite stand-in that rounds exactly like the real one: INTEGER columns
 * come back as lossy numbers until `safeIntegers(true)` is called on the
 * statement. `supportsSafeIntegers: false` models a Bun older than 1.1.14,
 * whose statements have no such method.
 */
function createBunIntegerFixture({
  supportsSafeIntegers = true,
}: {
  supportsSafeIntegers?: boolean;
} = {}) {
  let safe = false;
  const safeIntegers = vi.fn((value: boolean) => {
    safe = value;
    return statement;
  });
  const all = vi.fn(() => [{ views: safe ? EXACT : ROUNDED }]);
  const statement = {
    columnNames: ["views"],
    all,
    get: vi.fn(() => null),
    run: vi.fn(() => ({ changes: 0, lastInsertRowid: 0 })),
    values: vi.fn(() => []),
    ...(supportsSafeIntegers ? { safeIntegers } : {}),
  };
  const database = {
    query: vi.fn((sql: string) =>
      sql === "PRAGMA foreign_keys"
        ? { get: () => ({ foreign_keys: 1 }) }
        : statement
    ),
    prepare: vi.fn(() => {
      // Each real prepare creates a fresh statement whose integer mode starts
      // in provider-native mode.
      safe = false;
      return statement;
    }),
    run: vi.fn(),
    exec: vi.fn(),
    close: vi.fn(),
    transaction:
      <T>(fn: () => T) =>
      () =>
        fn(),
  };

  return {
    all,
    driver: new BunSQLiteDriver({
      // The real provider contract is private to the driver. This controlled
      // fake implements only the statement surface execution exercises.
      client: database as unknown as BunSQLiteClient,
    }),
    safeIntegers,
  };
}

function prepareOperation(operation: unknown, driver: AnyDriver): BatchQuery {
  const capability = readTestTransactionOperation(operation);
  if (capability === undefined) {
    throw new Error("Expected a transaction operation");
  }
  const prepared = capability.prepare(driver);
  if (!prepared) {
    throw new Error("Expected one prepared statement");
  }
  return prepared;
}

/** A non-reader statement: no columns, so nothing is ever decoded. */
function createBunMutationFixture() {
  const safeIntegers = vi.fn(() => statement);
  const statement = {
    columnNames: [] as string[],
    all: vi.fn(() => []),
    get: vi.fn(() => null),
    run: vi.fn(() => ({ changes: 1, lastInsertRowid: 1 })),
    safeIntegers,
    values: vi.fn(() => []),
  };
  const database = {
    query: vi.fn((sql: string) =>
      sql === "PRAGMA foreign_keys"
        ? { get: () => ({ foreign_keys: 1 }) }
        : statement
    ),
    prepare: vi.fn(() => statement),
    run: vi.fn(),
    exec: vi.fn(),
    close: vi.fn(),
    transaction:
      <T>(fn: () => T) =>
      () =>
        fn(),
  };

  return {
    driver: new BunSQLiteDriver({
      client: database as unknown as BunSQLiteClient,
    }),
    safeIntegers,
  };
}

describe("Bun SQLite integer safety", () => {
  test("the typed execute path reads INTEGER columns exactly past 2^53", async () => {
    const { all, driver, safeIntegers } = createBunIntegerFixture();

    try {
      const result = await driver._execute<{ views: bigint }>(
        sql`SELECT "views" FROM "measurements"`
      );

      expect(safeIntegers).toHaveBeenCalledWith(true);
      expect(result.rows[0]?.views).toBe(EXACT);
      expect(all).toHaveBeenCalledOnce();
    } finally {
      await driver.disconnect();
    }
  });

  test("the raw path retains wide INTEGER values exactly, as sqlite3 does", async () => {
    const { driver, safeIntegers } = createBunIntegerFixture();

    try {
      const result = await driver._executeRaw<{ views: bigint }>(
        `SELECT "views" FROM "measurements"`
      );

      expect(safeIntegers).toHaveBeenCalledWith(true);
      expect(result.rows[0]?.views).toBe(EXACT);
    } finally {
      await driver.disconnect();
    }
  });

  test("safe and verbatim raw share exact INTEGER meaning in a fallback batch", async () => {
    const { driver } = createBunIntegerFixture();
    const client = createClient({ schema: { measurement }, driver });

    try {
      const typedDirect = await client.measurement.findMany({
        select: { views: true },
      });
      const taggedDirect = await client.$queryRaw<{
        views: bigint;
      }>(sql`SELECT "views"`);
      const unsafeDirect = await client.$queryRawUnsafe<{ views: bigint }>(
        `SELECT "views"`
      );

      expect(typedDirect[0]?.views).toBe(EXACT);
      expect(taggedDirect[0]?.views).toBe(EXACT);
      expect(unsafeDirect[0]?.views).toBe(EXACT);

      const batch = await driver._executeBatch<{ views: bigint | number }>([
        prepareOperation(
          client.measurement.findMany({ select: { views: true } }),
          driver
        ),
        prepareOperation(
          client.$queryRawUnsafe<{ views: bigint }>(`SELECT "views"`),
          driver
        ),
        prepareOperation(
          client.$queryRaw<{ views: bigint }>(sql`SELECT "views"`),
          driver
        ),
      ]);

      expect(batch.map((result) => result.rows[0]?.views)).toEqual([
        EXACT,
        EXACT,
        EXACT,
      ]);
    } finally {
      await client.$disconnect();
    }
  });

  test("a statement that decodes nothing is never switched", async () => {
    const { driver, safeIntegers } = createBunMutationFixture();

    try {
      const result = await driver._execute(
        sql`UPDATE "measurements" SET "views" = ${1}`
      );

      expect(result).toEqual({ rows: [], rowCount: 1 });
      expect(safeIntegers).not.toHaveBeenCalled();
    } finally {
      await driver.disconnect();
    }
  });

  test("a provider that cannot opt in is refused, not read", async () => {
    const { all, driver } = createBunIntegerFixture({
      supportsSafeIntegers: false,
    });

    try {
      await expect(
        driver._execute(sql`SELECT "views" FROM "measurements"`)
      ).rejects.toBeInstanceOf(FeatureNotSupportedError);
      // Fail closed: the rounded row is never even fetched, let alone returned.
      expect(all).not.toHaveBeenCalled();
    } finally {
      await driver.disconnect();
    }
  });
});

describe("Cloudflare SQLite bigint literal casting", () => {
  test("D1 and Durable Object adapters cast bigint literals as INTEGER while stock SQLite binds natively", () => {
    const stock = new SQLiteAdapter();
    const d1 = new D1Driver({
      database: {} as NonNullable<
        ConstructorParameters<typeof D1Driver>[0]
      >["database"],
    });
    const durableObject = createDurableObjectDriver({
      sql: {
        exec: () => ({ toArray: () => [], rowsWritten: 0 }),
      },
    } as never);

    const stockLiteral = stock.literals.value(100n);
    expect(stockLiteral.strings.join("?")).toBe("?");
    expect(stockLiteral.values).toEqual([100n]);

    for (const adapter of [d1.adapter, durableObject.adapter]) {
      const literal = adapter.literals.value(EXACT);
      expect(literal.strings.join("?")).toBe("CAST(? AS INTEGER)");
      expect(literal.values).toEqual([EXACT.toString()]);
    }
  });
});
