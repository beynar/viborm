import {
  assertStatementBindParameterCapacity,
  normalizedBindParameterLimit,
} from "@drivers/bind-parameter-capacity";
import { attachCommitCertainty } from "@drivers/driver-error-context";
import {
  ASSERTION_MARKER,
  batchMayContainAssertionCollision,
} from "@drivers/error-mapping";
import {
  bindExecutionTransactionPhases,
  deriveStatementExecutionContext,
  getExecutionTransactionPhases,
} from "@drivers/execution-context";
import { normalizePostgresRowCount } from "@drivers/shared/postgres-result";
import {
  readSuppressedFailures,
  withSuppressedFailure,
} from "@drivers/shared/suppressed-failure";
import {
  nestedTransactionDispatchError,
  runSavepoint,
  unsupportedCallbackTransactionError,
} from "@drivers/shared/transactions";
import type { QueryExecutionContext } from "@drivers/types";

const BAD_PG_ROW_COUNT_RE = /Driver "fixture-postgres" (?:bad PG|returned)/;

import { QueryError, UnsupportedOperationError } from "@errors";
import { sql } from "@sql";
import { describe, expect, test, vi } from "vitest";

const SAVEPOINT_STATEMENT = /^SAVEPOINT sp_[0-9a-f]{32}$/;
const postgresContext = {
  correlationId: "postgres-result-correlation",
  model: "entry",
  operation: "executeRaw",
  provider: "fixture-postgres",
};

describe("driver bind parameter capacity", () => {
  test.each([
    [undefined, undefined],
    [null, undefined],
    [0, undefined],
    [-1, undefined],
    [1.5, undefined],
    [Number.NaN, undefined],
    [Number.POSITIVE_INFINITY, undefined],
    ["100", undefined],
    [1, 1],
    [65_535, 65_535],
  ])("normalizes %s to %s", (input, expected) => {
    expect(normalizedBindParameterLimit(input)).toBe(expected);
  });

  test("accepts an exact limit and refuses one indivisible excess before dispatch", () => {
    const statement = sql`SELECT ${1}, ${2}`;

    expect(() =>
      assertStatementBindParameterCapacity(
        statement,
        "fixture",
        undefined,
        "write"
      )
    ).not.toThrow();
    expect(() =>
      assertStatementBindParameterCapacity(statement, "fixture", 2, "write")
    ).not.toThrow();
    expect(() =>
      assertStatementBindParameterCapacity(statement, "fixture", 1, "write")
    ).toThrowError(
      expect.objectContaining({
        name: "UnsupportedOperationError",
        message:
          "Driver 'fixture' cannot run write: statement needs 2 bind params (limit 1).",
      })
    );
    expect(() =>
      assertStatementBindParameterCapacity(statement, "fixture", 1, "write")
    ).toThrow(UnsupportedOperationError);
  });
});

describe("PostgreSQL provider result metadata", () => {
  test.each([
    ["SELECT", 2, 2],
    ["select 2", 2, 2],
    ["UPDATE 7", 7, 7],
    ["COPY 3", 3, 3],
    ["CREATE TABLE", null, 2],
    ["BEGIN", null, 2],
    ["VACUUM", null, 2],
  ] as const)("normalizes %s count %s", (command, count, expected) => {
    expect(
      normalizePostgresRowCount(
        count,
        command,
        [{ id: 1 }, { id: 2 }],
        postgresContext
      )
    ).toBe(expected);
  });

  test.each([
    ["a non-array row payload", 0, "SELECT", {}],
    ["an absent command", 0, undefined, []],
    ["an empty command", 0, "  ", []],
    ["a non-word command", 0, "SELECT;", []],
    ["an unknown command", 0, "UPSERT", []],
    ["a null counted result", null, "SELECT", []],
    ["a malformed count", "01", "UPDATE", []],
  ])("refuses %s", (_label, count, command, rows) => {
    expect(() =>
      normalizePostgresRowCount(count, command, rows, postgresContext)
    ).toThrow(QueryError);
    expect(() =>
      normalizePostgresRowCount(count, command, rows, postgresContext)
    ).toThrow(BAD_PG_ROW_COUNT_RE);
  });
});

describe("batch assertion attribution", () => {
  test.each([
    ["postgresql", "SELECT total / divisor", true],
    ["postgresql", "SELECT total + divisor", false],
    ["mysql", "SELECT JSON_EXTRACT(value, '$.id')", true],
    ["mysql", "SELECT value + 1", false],
    ["sqlite", "SELECT value -> '$.id'", true],
    ["sqlite", "SELECT value + 1", false],
    // A bound `in` list reads JSON the adapter stringified (engine-09).
    [
      "sqlite",
      "DELETE FROM t WHERE id IN (SELECT value FROM json_each(?))",
      false,
    ],
    ["sqlite", "SELECT 1 FROM json_each(?) AS required", true],
  ] as const)("%s classifies %s with collision=%s", (dialect, statement, expected) => {
    expect(
      batchMayContainAssertionCollision([{ sql: statement }], dialect)
    ).toBe(expected);
  });

  test("ignores the assertion statement's own failure signature", () => {
    expect(
      batchMayContainAssertionCollision(
        [
          { sql: `SELECT 1 / 0 AS ${ASSERTION_MARKER}` },
          { sql: "SELECT id FROM entries" },
        ],
        "postgresql"
      )
    ).toBe(false);
  });
});

describe("transaction commit certainty", () => {
  test.each([
    "may-have-committed",
    "committed",
  ] as const)("clones a query failure with durable state %s", (commitCertainty) => {
    const cause = new Error("provider transport failed");
    const original = new QueryError("write failed", {
      cause,
      meta: {
        correlationId: "write-correlation",
        driver: "fixture",
        model: "entry",
        operation: "create",
      },
    });
    const secondary = new Error("rollback failed");
    withSuppressedFailure(original, secondary);

    const clone = attachCommitCertainty(original, commitCertainty);

    expect(clone).toBeInstanceOf(QueryError);
    expect(clone).not.toBe(original);
    expect(clone.originalCause).toMatchObject({
      message: "Underlying error details redacted",
      name: "Error",
    });
    expect(clone.meta).toEqual({
      commitCertainty,
      correlationId: "write-correlation",
      driver: "fixture",
      model: "entry",
      operation: "create",
    });
    expect(original.meta).not.toHaveProperty("commitCertainty");
    expect(readSuppressedFailures(clone)).toEqual([secondary]);
  });
});

describe("transaction capability failures", () => {
  test.each([
    [nestedTransactionDispatchError, "$transaction"],
    [unsupportedCallbackTransactionError, "$transaction(callback)"],
  ])("attributes the refusal to its public transaction form", (build, method) => {
    expect(build("fixture-driver")).toMatchObject({
      meta: { driver: "fixture-driver", method },
      name: "TransactionError",
    });
  });
});

describe("savepoint lifecycle", () => {
  test("creates and releases one private savepoint around success", async () => {
    const statements: string[] = [];
    const callback = vi.fn(async () => "done");

    await expect(
      runSavepoint((statement) => statements.push(statement), callback)
    ).resolves.toBe("done");

    expect(callback).toHaveBeenCalledOnce();
    expect(statements).toHaveLength(2);
    expect(statements[0]).toMatch(SAVEPOINT_STATEMENT);
    expect(statements[1]).toBe(
      statements[0]?.replace("SAVEPOINT ", "RELEASE SAVEPOINT ")
    );
  });

  test("keeps callback failure primary after rollback and release", async () => {
    const statements: string[] = [];
    const primary = new Error("callback failed");

    await expect(
      runSavepoint(
        (statement) => statements.push(statement),
        async () => Promise.reject(primary)
      )
    ).rejects.toBe(primary);

    const savepoint = statements[0]?.replace("SAVEPOINT ", "");
    expect(statements).toEqual([
      `SAVEPOINT ${savepoint}`,
      `ROLLBACK TO SAVEPOINT ${savepoint}`,
      `RELEASE SAVEPOINT ${savepoint}`,
    ]);
  });

  test("contains a failed release with rollback and one final release", async () => {
    const statements: string[] = [];
    const releaseFailure = new Error("release failed");
    let releases = 0;

    await expect(
      runSavepoint(
        (statement) => {
          statements.push(statement);
          if (statement.startsWith("RELEASE SAVEPOINT") && releases++ === 0) {
            throw releaseFailure;
          }
        },
        async () => "done"
      )
    ).rejects.toBe(releaseFailure);

    const savepoint = statements[0]?.replace("SAVEPOINT ", "");
    expect(statements).toEqual([
      `SAVEPOINT ${savepoint}`,
      `RELEASE SAVEPOINT ${savepoint}`,
      `ROLLBACK TO SAVEPOINT ${savepoint}`,
      `RELEASE SAVEPOINT ${savepoint}`,
    ]);
  });
});

/**
 * A caller's execution context is an ordinary object literal, not a context
 * this owner made: `client/array-transaction.ts` binds phases on
 * `context ?? {}`, and the raptor3 route derives a statement context from
 * whatever the caller passed. Neither can carry the private values, so an
 * untrusted context is SNAPSHOTTED — its public fields re-read as strings —
 * and the private ones start empty on the trusted context that replaces it.
 */
describe("execution context derived from an untrusted caller context", () => {
  const caller: QueryExecutionContext = {
    correlationId: "caller-correlation",
    model: "author",
    operation: "findMany",
  };

  test("a derived statement context re-attributes the model and keeps the rest", () => {
    const derived = deriveStatementExecutionContext(caller, "post");
    expect(derived).not.toBe(caller);
    expect({ ...derived }).toEqual({
      correlationId: "caller-correlation",
      model: "post",
      operation: "findMany",
    });
    expect(getExecutionTransactionPhases(derived)).toBeUndefined();
  });

  test("binding phases on an untrusted context attaches them privately", () => {
    const phases = { readyToCommit: vi.fn(), committed: vi.fn() };
    const bound = bindExecutionTransactionPhases(caller, phases);

    expect(bound).not.toBe(caller);
    expect({ ...bound }).toEqual({
      correlationId: "caller-correlation",
      model: "author",
      operation: "findMany",
    });
    // Readable only through the owner, never off the object, and never
    // retroactively attached to the caller's own context.
    expect(bound).not.toHaveProperty("transactionPhases");
    expect(getExecutionTransactionPhases(bound)).toBe(phases);
    expect(getExecutionTransactionPhases(caller)).toBeUndefined();
  });
});
