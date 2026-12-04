/**
 * T5a at the layer the migration coverage gate measures: the PostgreSQL
 * preflight that refuses a rewrite or scan of a table the planner estimates
 * above `limits.largeTableRows`, before any effect.
 *
 * `large-table-refusal.test.ts` proves it on a seeded PGlite table; here the
 * two catalog answers it decides on (`to_regclass` and the `EXPLAIN` estimate)
 * are given directly, so each arm of the decision is pinned by what was asked
 * and what was refused.
 */

import { readArrayLiteralText } from "@adapters/databases/postgres/array-literal";
import { VibORMErrorCode } from "@errors";
import { getMigrationDriver } from "@src/migrations/drivers";
import {
  DEFAULT_MIGRATION_LIMITS,
  type ResolvedMigrationLimits,
} from "@src/migrations/limits";
import { describe, expect, it } from "vitest";
import { pgEstateDriver } from "./_estate";

const ACCOUNTS = '"public"."accounts"';
const TEAMS = '"public"."teams"';
const TYPE_CHANGE = `ALTER TABLE ${ACCOUNTS} ALTER COLUMN "age" TYPE bigint USING "age"::bigint`;
const FOREIGN_KEY = `ALTER TABLE ${ACCOUNTS} ADD CONSTRAINT "accounts_teamId_fkey" FOREIGN KEY ("teamId") REFERENCES ${TEAMS} ("id")`;
const CHECK = `ALTER TABLE ${ACCOUNTS} ADD CONSTRAINT "viborm_decimal" CHECK ("price" = "price"::numeric(12,4))`;
const NOT_NULL = `ALTER TABLE ${TEAMS} ALTER COLUMN "name" SET NOT NULL`;
const STEP_FORM = "Or use generate({ lowLock: true }).";

type PlanSpec = number | null | readonly string[];

/**
 * One catalog: the relations that exist and the planner's row estimate for
 * each (`null`: a plan line without one; `string[]`: custom multi-row EXPLAIN).
 */
function catalog(estimates: Readonly<Record<string, PlanSpec>>) {
  const asked: string[] = [];
  const executeRaw = <T>(sql: string, params?: unknown[]) => {
    asked.push(sql);
    if (sql.includes("pg_catalog.to_regclass")) {
      const names = readArrayLiteralText(String(params?.[0])) ?? [];
      return Promise.resolve({
        rows: names.map((name) => ({
          relation: name !== null && name in estimates ? name : null,
        })) as T[],
        rowCount: names.length,
      });
    }
    const explained = sql.startsWith("EXPLAIN SELECT 1 FROM ")
      ? sql.slice("EXPLAIN SELECT 1 FROM ".length)
      : undefined;
    if (explained !== undefined) {
      const spec = estimates[explained];
      if (Array.isArray(spec)) {
        return Promise.resolve({
          rows: spec.map((line) => ({ "QUERY PLAN": line })) as T[],
          rowCount: spec.length,
        });
      }
      const size = spec === null ? "" : ` rows=${spec}`;
      return Promise.resolve({
        rows: [
          {
            "QUERY PLAN": `Seq Scan on accounts  (cost=0.00..1.00${size} width=0)`,
          },
        ] as T[],
        rowCount: 1,
      });
    }
    return Promise.resolve({ rows: [] as T[], rowCount: 0 });
  };
  return { asked, executeRaw };
}

function preflight(
  program: readonly string[],
  estimates: Readonly<Record<string, PlanSpec>>,
  limits: Partial<ResolvedMigrationLimits> = {}
) {
  const driver = getMigrationDriver(pgEstateDriver("public"), undefined, {
    ...DEFAULT_MIGRATION_LIMITS,
    ...limits,
  });
  const live = catalog(estimates);
  return {
    asked: live.asked,
    run: driver.preflightSchemaRequirements([], live.executeRaw, program),
  };
}

describe("a rewrite or scan above limits.largeTableRows", () => {
  it("is refused naming the operation, the table and the estimate", async () => {
    const { run, asked } = preflight([TYPE_CHANGE], { [ACCOUNTS]: 2_000_000 });

    await expect(run).rejects.toMatchObject({
      code: VibORMErrorCode.MIGRATION_INVALID_STATE,
      message: expect.stringContaining(
        `Blocked column type change of "age" on ${ACCOUNTS} (~2000000 rows > largeTableRows 1000000)`
      ),
      meta: {
        table: ACCOUNTS,
        operation: 'column type change of "age"',
        feature: "large table rewrite",
      },
    });
    await expect(run).rejects.not.toThrow(STEP_FORM);
    // One relation lookup and one estimate: the refusal reads nothing else.
    expect(asked).toEqual([
      expect.stringContaining("pg_catalog.to_regclass"),
      `EXPLAIN SELECT 1 FROM ${ACCOUNTS}`,
    ]);
  });

  it("joins every operation on that table, and offers the step form only for validations", async () => {
    const validations = preflight(
      [FOREIGN_KEY, CHECK],
      {
        [ACCOUNTS]: 5000,
      },
      { largeTableRows: 4999 }
    );
    await expect(validations.run).rejects.toMatchObject({
      meta: { operation: "FOREIGN KEY validation and CHECK validation" },
      message: expect.stringContaining(STEP_FORM),
    });

    const mixed = preflight(
      [FOREIGN_KEY, TYPE_CHANGE],
      { [ACCOUNTS]: 5000 },
      {
        largeTableRows: 4999,
      }
    );
    await expect(mixed.run).rejects.toMatchObject({
      meta: {
        operation: 'FOREIGN KEY validation and column type change of "age"',
      },
    });
    await expect(mixed.run).rejects.not.toThrow(STEP_FORM);
  });

  it("is decided per table, in program order", async () => {
    const { run, asked } = preflight([NOT_NULL, TYPE_CHANGE], {
      [TEAMS]: 10,
      [ACCOUNTS]: 2_000_000,
    });

    await expect(run).rejects.toMatchObject({ meta: { table: ACCOUNTS } });
    expect(asked).toEqual([
      expect.stringContaining("pg_catalog.to_regclass"),
      `EXPLAIN SELECT 1 FROM ${TEAMS}`,
      `EXPLAIN SELECT 1 FROM ${ACCOUNTS}`,
    ]);
  });

  it("is refused when the plan reports no row estimate: what is not measured is not admitted", async () => {
    const { run } = preflight([TYPE_CHANGE], { [ACCOUNTS]: null });

    await expect(run).rejects.toMatchObject({
      code: VibORMErrorCode.MIGRATION_INVALID_STATE,
      message: expect.stringContaining(
        `Blocked column type change of "age" on ${ACCOUNTS} (unestimated ("Seq Scan on accounts  (cost=0.00..1.00 width=0)") > largeTableRows 1000000)`
      ),
      meta: { table: ACCOUNTS, feature: "large table rewrite" },
    });
  });
});

describe("what the preflight admits", () => {
  it("admits a rewrite at or below the limit", async () => {
    const { run, asked } = preflight([TYPE_CHANGE], { [ACCOUNTS]: 1_000_000 });

    await expect(run).resolves.toBe(false);
    expect(asked).toContain(`EXPLAIN SELECT 1 FROM ${ACCOUNTS}`);
  });

  it("admits a table that does not exist yet without estimating it", async () => {
    const { run, asked } = preflight([TYPE_CHANGE], {});

    await expect(run).resolves.toBe(false);
    expect(asked.some((sql) => sql.startsWith("EXPLAIN"))).toBe(false);
  });

  it("reads no catalog for a program with no rewrite", async () => {
    const { run, asked } = preflight(
      [`ALTER TABLE ${ACCOUNTS} ADD COLUMN "nickname" text`],
      { [ACCOUNTS]: 2_000_000 }
    );

    await expect(run).resolves.toBe(false);
    expect(asked).toEqual([]);
  });

  it("largeTableRows: 0 is no limit: nothing is classified or read", async () => {
    const { run, asked } = preflight(
      [TYPE_CHANGE],
      { [ACCOUNTS]: 2_000_000 },
      { largeTableRows: 0 }
    );

    await expect(run).resolves.toBe(false);
    expect(asked).toEqual([]);
  });
});

describe("multi-row and sharded EXPLAIN plans (PlanetScale Neki)", () => {
  it("reads the row estimate after a leading shard header line", async () => {
    const { run } = preflight([FOREIGN_KEY], {
      [ACCOUNTS]: [
        "Shard shnk9bb5n1y144 (sh1)",
        "  ->  Seq Scan on accounts  (cost=0.00..1.10 rows=10 width=4)",
      ],
    });
    await expect(run).resolves.toBe(false);

    const tooLarge = preflight(
      [FOREIGN_KEY],
      {
        [ACCOUNTS]: [
          "Shard shnk9bb5n1y144 (sh1)",
          "  ->  Seq Scan on accounts  (cost=0.00..9999.00 rows=1500000 width=4)",
        ],
      },
      { largeTableRows: 1_000_000 }
    );
    await expect(tooLarge.run).rejects.toMatchObject({
      code: VibORMErrorCode.MIGRATION_INVALID_STATE,
      message: expect.stringContaining(
        `Blocked FOREIGN KEY validation on ${ACCOUNTS} (~1500000 rows > largeTableRows 1000000)`
      ),
    });
  });

  it("sums only top-level shard estimates without double-counting nested parallel scans", async () => {
    const belowLimit = preflight(
      [FOREIGN_KEY],
      {
        [ACCOUNTS]: [
          "Shard shnk9bb5n1y144 (sh1)",
          "  ->  Gather  (cost=0.00..100.00 rows=400000 width=4)",
          "        ->  Parallel Seq Scan on accounts  (cost=0.00..50.00 rows=200000 width=4)",
          "Shard shnk9bb5n1y144 (sh2)",
          "  ->  Gather  (cost=0.00..110.00 rows=400000 width=4)",
          "        ->  Parallel Seq Scan on accounts  (cost=0.00..55.00 rows=200000 width=4)",
        ],
      },
      { largeTableRows: 1_000_000 }
    );
    await expect(belowLimit.run).resolves.toBe(false);

    const aboveLimit = preflight(
      [FOREIGN_KEY],
      {
        [ACCOUNTS]: [
          "Shard shnk9bb5n1y144 (sh1)",
          "  ->  Gather  (cost=0.00..100.00 rows=600000 width=4)",
          "        ->  Parallel Seq Scan on accounts  (cost=0.00..50.00 rows=300000 width=4)",
          "Shard shnk9bb5n1y144 (sh2)",
          "  ->  Gather  (cost=0.00..110.00 rows=500000 width=4)",
          "        ->  Parallel Seq Scan on accounts  (cost=0.00..55.00 rows=250000 width=4)",
        ],
      },
      { largeTableRows: 1_000_000 }
    );
    await expect(aboveLimit.run).rejects.toMatchObject({
      code: VibORMErrorCode.MIGRATION_INVALID_STATE,
      message: expect.stringContaining(
        `Blocked FOREIGN KEY validation on ${ACCOUNTS} (~1100000 rows > largeTableRows 1000000)`
      ),
    });
  });

  it("reads only the root row of a standard PostgreSQL Append plan", async () => {
    const { run } = preflight(
      [FOREIGN_KEY],
      {
        [ACCOUNTS]: [
          "Append  (cost=0.00..40.00 rows=600000 width=4)",
          "  ->  Seq Scan on accounts_p1  (cost=0.00..20.00 rows=300000 width=4)",
          "  ->  Seq Scan on accounts_p2  (cost=0.00..20.00 rows=300000 width=4)",
        ],
      },
      { largeTableRows: 1_000_000 }
    );
    await expect(run).resolves.toBe(false);
  });

  it("still fails closed when a sharded or empty plan reports no row estimate anywhere", async () => {
    const shardOnly = preflight([FOREIGN_KEY], {
      [ACCOUNTS]: ["Shard shnk9bb5n1y144 (sh1)"],
    });
    await expect(shardOnly.run).rejects.toMatchObject({
      code: VibORMErrorCode.MIGRATION_INVALID_STATE,
      message: expect.stringContaining(
        `unestimated ("Shard shnk9bb5n1y144 (sh1)")`
      ),
    });

    const empty = preflight([FOREIGN_KEY], { [ACCOUNTS]: [] });
    await expect(empty.run).rejects.toMatchObject({
      code: VibORMErrorCode.MIGRATION_INVALID_STATE,
      message: expect.stringContaining('unestimated ("")'),
    });
  });

  it("ignores rows= tokens inside quoted table names and reads only the trailing cost tuple", async () => {
    const quoted = preflight(
      [FOREIGN_KEY],
      {
        [ACCOUNTS]: [
          "Shard shnk9bb5n1y144 (sh1)",
          '  ->  Seq Scan on "events rows=1"  (cost=0.00..50000.00 rows=2000000 width=0)',
        ],
      },
      { largeTableRows: 1_000_000 }
    );
    await expect(quoted.run).rejects.toMatchObject({
      code: VibORMErrorCode.MIGRATION_INVALID_STATE,
      message: expect.stringContaining(
        `Blocked FOREIGN KEY validation on ${ACCOUNTS} (~2000000 rows > largeTableRows 1000000)`
      ),
    });
  });
});
