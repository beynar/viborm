import type { DatabaseAdapter } from "@adapters/database-adapter";
import { MySQLAdapter } from "@adapters/databases/mysql/mysql-adapter";
import { PostgresAdapter } from "@adapters/databases/postgres/postgres-adapter";
import { SQLiteAdapter } from "@adapters/databases/sqlite/sqlite-adapter";
import { type Dialect, Driver } from "@drivers";
import { NestedWriteAssertionError, NestedWriteError } from "@errors";
import { attributeOperationBatchError } from "@query-engine/batch-error-attribution";
import type { PreparedBatchGuard } from "@query-engine/types";
import { hydrateSchemaNames, s } from "@schema";
import { sql } from "@sql";
import {
  createModelRegistry,
  TestQueryEngine,
} from "@tests/fixtures/query-engine";
import { createSchemaRegistry } from "@validation";
import { beforeAll, describe, expect, test } from "vitest";

/**
 * The dialect table that decides whether a native batch's assertion failure may
 * be blamed on a guard (`src/query-engine/batch-error-attribution.ts`),
 * measured against the SQL this ORM actually emits.
 *
 * A native batch is normalized against the JOINED SQL, so one assertion
 * statement arms the assertion detector for every statement in the batch. An
 * ORDINARY statement that can raise the executing dialect's assertion signature
 * therefore makes the failure un-attributable — blaming a guard would report
 * `NotFoundError` / P2025 for a row that is present. The table encodes which
 * shapes those are, per dialect. It is only as good as its agreement with the
 * adapters: the first version knew SQLite's assertion trick (`json_extract`)
 * but not SQLite's ordinary JSON access (the `->` / `->>` operators), and so
 * read a live path filter as harmless.
 *
 * Each case below builds BOTH hazard shapes through the engine on its own
 * adapter and pins the spelling, then drives the real attribution entry point:
 * the dialect's own trick must block attribution, the other dialect's must not
 * (MySQL's `x / 0` yields NULL or errno 1365, Postgres reports bad JSON as
 * 22P02 — neither is that dialect's assertion signature).
 *
 * Execution-backed proof that the SQLite row matters lives in
 * {@link file://../client/batch-transaction.test.ts} ("attribution on the
 * SQLite dialect"), on a batch-only SQLite driver.
 */

class SqlOnlyDriver extends Driver<null, null> {
  readonly adapter: DatabaseAdapter;
  probeExists = true;
  probeCalls = 0;

  constructor(adapter: DatabaseAdapter, dialect: Dialect) {
    super(dialect, `hazard-signature-${dialect}`);
    this.adapter = adapter;
  }

  protected async initClient() {
    return null;
  }

  protected async closeClient() {
    // No external client is allocated by this SQL-only driver.
  }

  /** Each case controls whether a guard re-probe finds its row. */
  protected async execute<T>(): Promise<{ rows: T[]; rowCount: number }> {
    this.probeCalls++;
    return this.probeExists
      ? { rows: [{ found: 1 } as T], rowCount: 1 }
      : { rows: [], rowCount: 0 };
  }

  protected async executeRaw<T>(): Promise<{ rows: T[]; rowCount: number }> {
    return { rows: [{ found: 1 } as T], rowCount: 1 };
  }

  protected async transaction<T>(
    _client: null,
    fn: (transaction: null) => Promise<T>
  ): Promise<T> {
    return fn(null);
  }
}

const Doc = s
  .model({
    id: s.string().id(),
    label: s.string(),
    n: s.int(),
    payload: s.json().nullable(),
  })
  .map("hazard_signature_docs");

const schema = { Doc };

beforeAll(() => hydrateSchemaNames(schema));

type DialectCase = {
  name: string;
  dialect: Dialect;
  createAdapter: () => DatabaseAdapter;
  /** Which ordinary shape can counterfeit THIS dialect's assertion trick. */
  hazard: "json" | "division";
  /** Spellings the signature owes its coverage to, as the adapter emits them. */
  jsonSpelling: string;
  divisionSpelling: string;
};

const dialectCases: DialectCase[] = [
  {
    name: "PostgreSQL",
    dialect: "postgresql",
    createAdapter: () => new PostgresAdapter(),
    hazard: "division",
    // `#>` path access: no `/`, no `%` — invisible to the division signature.
    jsonSpelling: '"payload"#>',
    divisionSpelling: '"n" / ',
  },
  {
    name: "MySQL",
    dialect: "mysql",
    createAdapter: () => new MySQLAdapter(),
    hazard: "json",
    jsonSpelling: "JSON_EXTRACT(",
    // TRUNCATE(n / ?, 0) does contain a `/` — which is Postgres's trick, not
    // MySQL's, and must not block attribution here.
    divisionSpelling: " / ",
  },
  {
    name: "SQLite",
    dialect: "sqlite",
    createAdapter: () => new SQLiteAdapter(),
    hazard: "json",
    // THE BLIND SPOT: an ordinary path filter chains bound `->` legs and never
    // spells "json" at all. If this pin ever fails because the adapter moved to
    // json_extract, re-derive FOREIGN_ASSERTION_SIGNATURE from the new SQL.
    jsonSpelling: " -> ",
    divisionSpelling: '"n" / ',
  },
];

function createEngine(dialectCase: DialectCase): {
  engine: TestQueryEngine;
  driver: SqlOnlyDriver;
  adapter: DatabaseAdapter;
} {
  const adapter = dialectCase.createAdapter();
  const driver = new SqlOnlyDriver(adapter, dialectCase.dialect);
  const registry = createModelRegistry(schema, createSchemaRegistry(schema));
  return { engine: new TestQueryEngine(driver, registry), driver, adapter };
}

/** One guard whose premise HOLDS on re-probe — the post-rollback shape. */
const cleanGuard = (): PreparedBatchGuard => ({
  queryIndex: 0,
  premise: "exists",
  probe: sql`SELECT 1`,
  failure: {
    kind: "notFound",
    message: "No Doc record found for update",
    raceable: false,
  },
  model: "Doc",
  operation: "update",
});

describe("batch guard attribution contracts", () => {
  function postgresDriver(): SqlOnlyDriver {
    const dialectCase = dialectCases[0];
    if (!dialectCase) throw new Error("PostgreSQL dialect case is missing.");
    return createEngine(dialectCase).driver;
  }

  function errorName(value: unknown): string | undefined {
    return value instanceof Error ? value.name : undefined;
  }

  test("leaves non-assertion and unmatched indexed failures authoritative", async () => {
    const driver = postgresDriver();
    const ordinary = new Error("provider failure");
    expect(
      await attributeOperationBatchError(ordinary, [cleanGuard()], driver)
    ).toBe(ordinary);

    const unmatched = new NestedWriteAssertionError("assertion failed", {
      meta: { statementIndex: 9 },
    });
    expect(
      await attributeOperationBatchError(unmatched, [cleanGuard()], driver)
    ).toBe(unmatched);
  });

  test("uses an exact provider statement index without re-probing", async () => {
    const driver = postgresDriver();
    const indexed = new NestedWriteAssertionError("assertion failed", {
      meta: { statementIndex: 0 },
    });

    const attributed = await attributeOperationBatchError(
      indexed,
      [cleanGuard()],
      driver
    );

    expect(errorName(attributed)).toBe("NotFoundError");
  });

  test("attributes both violated probe premise forms", async () => {
    const missing = postgresDriver();
    missing.probeExists = false;
    const existsFailure = await attributeOperationBatchError(
      new NestedWriteAssertionError("assertion failed"),
      [cleanGuard()],
      missing
    );

    const present = postgresDriver();
    const notExistsFailure = await attributeOperationBatchError(
      new NestedWriteAssertionError("assertion failed"),
      [{ ...cleanGuard(), premise: "notExists" }],
      present
    );

    expect(errorName(existsFailure)).toBe("NotFoundError");
    expect(errorName(notExistsFailure)).toBe("NotFoundError");
  });

  test("does not invent one attribution when guards disagree", async () => {
    const driver = postgresDriver();
    const error = new NestedWriteAssertionError("assertion failed");
    const attributed = await attributeOperationBatchError(
      error,
      [
        cleanGuard(),
        {
          ...cleanGuard(),
          queryIndex: 1,
          failure: {
            ...cleanGuard().failure,
            message: "A different precondition failed",
          },
        },
      ],
      driver
    );

    expect(attributed).toBe(error);
  });

  test("a guard subset cannot claim another owner's unindexed assertion", async () => {
    const driver = postgresDriver();
    const error = new NestedWriteAssertionError("assertion failed");
    const statement = {
      sql: driver.adapter.assertions.exists(sql`SELECT 1`).toStatement(),
    };
    // Both premises hold after rollback. Only the first belongs to this owner;
    // the second may have rejected a mutation in the same atomic batch.
    expect(
      await attributeOperationBatchError(error, [cleanGuard()], driver, [
        statement,
        statement,
      ])
    ).toBe(error);
    expect(
      errorName(
        await attributeOperationBatchError(
          error,
          [cleanGuard(), { ...cleanGuard(), queryIndex: 1 }],
          driver,
          [statement, statement]
        )
      )
    ).toBe("NotFoundError");
  });

  test.each([
    "exists",
    "notExists",
  ] as const)("a violated %s premise cannot identify an earlier foreign assertion", async (premise) => {
    const driver = postgresDriver();
    driver.probeExists = premise === "notExists";
    const error = new NestedWriteAssertionError("assertion failed");
    const statement = {
      sql: driver.adapter.assertions.exists(sql`SELECT 1`).toStatement(),
    };
    const guard: PreparedBatchGuard = {
      ...cleanGuard(),
      queryIndex: 1,
      premise,
    };
    expect(
      await attributeOperationBatchError(error, [guard], driver, [
        statement,
        statement,
      ])
    ).toBe(error);
    expect(driver.probeCalls).toBe(0);
    const indexed = new NestedWriteAssertionError("assertion failed", {
      meta: { statementIndex: 1 },
    });
    expect(
      errorName(
        await attributeOperationBatchError(indexed, [guard], driver, [
          statement,
          statement,
        ])
      )
    ).toBe("NotFoundError");
    expect(driver.probeCalls).toBe(0);
  });

  test("returns the assertion floor when no guard can own the failure", async () => {
    const error = new NestedWriteAssertionError("assertion failed");
    const attributed = await attributeOperationBatchError(
      error,
      [],
      postgresDriver()
    );

    expect(attributed).not.toBe(error);
    expect(errorName(attributed)).toBe("NestedWriteError");
    expect(attributed).toBeInstanceOf(NestedWriteError);
    // The redacted cause below is `VibORMError.originalCause`, which only the
    // ORM error class carries; narrowing to bare `Error` cannot see it.
    if (!(attributed instanceof NestedWriteError)) {
      throw new Error("Expected a nested-write error.");
    }
    expect(attributed.originalCause).toBeInstanceOf(Error);
    expect(attributed.originalCause).not.toBe(error);
    expect(attributed.originalCause?.message).toBe(
      "Underlying error details redacted"
    );
  });

  test("does not blame a post-write guard whose premise was satisfied by a rolled-back earlier write", async () => {
    const driver = postgresDriver();
    driver.probeExists = false;
    const error = new NestedWriteAssertionError("assertion failed");
    const assertSql = driver.adapter.assertions
      .exists(sql`SELECT 1`)
      .toStatement();
    const statements = [
      { sql: 'INSERT INTO "author" ("id") VALUES ($1)' },
      { sql: assertSql },
      { sql: 'UPDATE "author" SET "name" = $1 WHERE "id" = $2' },
      { sql: assertSql },
      { sql: 'UPDATE "post" SET "title" = $1 WHERE "id" = $2' },
    ];
    const authorGuard: PreparedBatchGuard = {
      ...cleanGuard(),
      queryIndex: 1,
      model: "author",
      operation: "update",
    };
    const postGuard: PreparedBatchGuard = {
      ...cleanGuard(),
      queryIndex: 3,
      model: "post",
      operation: "update",
    };

    // Without statementIndex, post-write guards disagree (`author` vs `post`):
    // post-rollback probing would falsely blame `author` because the rolled-back
    // INSERT removed the row. Must stay unattributed with 0 misleading probes.
    expect(
      await attributeOperationBatchError(
        error,
        [authorGuard, postGuard],
        driver,
        statements
      )
    ).toBe(error);
    expect(driver.probeCalls).toBe(0);

    // With statementIndex pointing to postGuard, attribution stays exact.
    const indexed = new NestedWriteAssertionError("assertion failed", {
      meta: { statementIndex: 3 },
    });
    const exact = await attributeOperationBatchError(
      indexed,
      [authorGuard, postGuard],
      driver,
      statements
    );
    expect(errorName(exact)).toBe("NotFoundError");
    expect((exact as { meta?: { model?: string } }).meta?.model).toBe("post");

    // When every post-write guard in the batch agrees on attribution, attribute cleanly.
    const agreedStatements = [
      { sql: 'INSERT INTO "author" ("id") VALUES ($1)' },
      { sql: assertSql },
      { sql: 'UPDATE "post" SET "title" = $1 WHERE "id" = $2' },
    ];
    const agreed = await attributeOperationBatchError(
      error,
      [{ ...postGuard, queryIndex: 1 }],
      driver,
      agreedStatements
    );
    expect(errorName(agreed)).toBe("NotFoundError");
    expect((agreed as { meta?: { model?: string } }).meta?.model).toBe("post");
  });
});
