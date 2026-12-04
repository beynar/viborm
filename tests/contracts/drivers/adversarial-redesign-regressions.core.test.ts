/**
 * Regression tests for the adversarial review findings across PostgresDriver
 * positional transport, custom reentrant field readers, reentrant JSON getters,
 * hardened Object.prototype properties, and SQLite raw row copy isolation.
 */

import { PostgresAdapter } from "@adapters";
import { createClient } from "@client/client";
import { resolvePositionalResultDriver } from "@drivers/positional-result";
import { PostgresDriver, vibormTypes } from "@drivers/postgres";
import { normalizeSQLiteRawRows } from "@drivers/shared/sqlite-utils";
import { around, codec, extension, reads, target } from "@extensions";
import { EngineSchema } from "@query-engine/raptor3/shared/schema";
import { SqlQueries } from "@query-engine/raptor3/shared/sql-queries";
import { s } from "@schema";
import { describe, expect, test } from "vitest";

const item = s
  .model({
    id: s.int().id(),
    qty: s.int(),
    doc: s.json().nullable(),
  })
  .map("items");

const schema = { item };

describe("adversarial redesign regressions", () => {
  test("PostgresDriver disables positional transport when transform.row is configured", () => {
    const stock = new PostgresDriver({
      databaseUrl: "postgres://user:pass@localhost:5432/db",
    });
    expect(resolvePositionalResultDriver(stock)).toBeTypeOf("function");

    const fnTransform = new PostgresDriver({
      databaseUrl: "postgres://user:pass@localhost:5432/db",
      options: {
        transform: {
          row: (row) => row,
        },
      },
    });
    expect(resolvePositionalResultDriver(fnTransform)).toBeUndefined();

    const fromTransform = new PostgresDriver({
      databaseUrl: "postgres://user:pass@localhost:5432/db",
      options: {
        transform: {
          row: { from: (row) => row },
        },
      },
    });
    expect(resolvePositionalResultDriver(fromTransform)).toBeUndefined();

    const suppliedWithTransform = new PostgresDriver({
      client: {
        options: {
          parsers: {
            1082: vibormTypes.timestamp?.parse,
            1114: vibormTypes.timestamp?.parse,
            1184: vibormTypes.timestamp?.parse,
          },
          transform: {
            row: { from: (row: unknown) => row },
          },
        },
        unsafe: () => Promise.resolve([]),
      } as never,
    });
    expect(
      resolvePositionalResultDriver(suppliedWithTransform)
    ).toBeUndefined();
  });

  test("PostgresDriver positional path rejects negative count and missing columns on nonempty array rows", async () => {
    const makeSupplied = (result: unknown) =>
      new PostgresDriver({
        client: {
          parameters: { server_version: "16.0" },
          options: {
            parsers: {
              1082: vibormTypes.timestamp?.parse,
              1114: vibormTypes.timestamp?.parse,
              1184: vibormTypes.timestamp?.parse,
            },
            transform: { row: {} },
          },
          unsafe: () => {
            const p = Promise.resolve(result) as Promise<unknown> & {
              values: () => Promise<unknown>;
            };
            p.values = () => Promise.resolve(result);
            return p;
          },
        } as never,
      });

    const negRows = Object.assign([[1, 7]], {
      count: -1,
      command: "SELECT",
      columns: [{ name: "id" }, { name: "qty" }],
    });
    const negClient = createClient({
      schema,
      driver: makeSupplied(negRows),
    });
    await expect(
      negClient.item.findMany({ select: { id: true, qty: true } })
    ).rejects.toThrow("malformed rowCount");

    const noColsRows = Object.assign([[1, 7]], {
      count: 1,
      command: "SELECT",
    });
    const noColsClient = createClient({
      schema,
      driver: makeSupplied(noColsRows),
    });
    await expect(
      noColsClient.item.findMany({ select: { id: true, qty: true } })
    ).rejects.toThrow("malformed positional");
  });

  test("reentrant custom adapter parseField preserves each invocation's own input", () => {
    const adapter = new PostgresAdapter();
    let reentered = false;
    let reader: ((value: unknown) => unknown) | undefined;
    adapter.result.parseField = function (_value, type, next) {
      expect(this).toBe(adapter.result);
      if (!reentered && type === "int") {
        reentered = true;
        expect(reader?.(99)).toBe(99);
      }
      return next();
    };
    const queries = new SqlQueries(new EngineSchema(schema), adapter);
    reader = queries.compileReader(
      { kind: "scalar", type: "int", nullable: false },
      false,
      false
    );
    expect(reader(7)).toBe(7);
    expect(reentered).toBe(true);
  });

  test("reentrant JSON getter cannot clear an outer decode's cycle detection stack", () => {
    const queries = new SqlQueries(
      new EngineSchema(schema),
      new PostgresAdapter()
    );
    const readJson = queries.compileReader(
      { kind: "scalar", type: "json", nullable: false },
      false,
      false
    );
    let accesses = 0;
    const outer: Record<string, unknown> = {};
    Object.defineProperty(outer, "next", {
      enumerable: true,
      get() {
        accesses += 1;
        if (accesses === 1) {
          expect(readJson({ valid: true })).toEqual({ valid: true });
          return outer;
        }
        return null;
      },
    });
    expect(() => readJson(outer)).toThrow(
      expect.objectContaining({ reason: "cyclic JSON" })
    );
  });

  test("JSON decoding, cache codec materialization, and SQLite raw normalization survive non-writable Object.prototype.toString", async () => {
    const original = Object.getOwnPropertyDescriptor(
      Object.prototype,
      "toString"
    )!;
    Object.defineProperty(Object.prototype, "toString", {
      ...original,
      writable: false,
    });
    try {
      // 1. JSON decoder
      const queries = new SqlQueries(
        new EngineSchema(schema),
        new PostgresAdapter()
      );
      const readJson = queries.compileReader(
        { kind: "scalar", type: "json", nullable: false },
        false,
        false
      );
      const decoded = readJson(JSON.parse('{"toString":"value"}')) as Record<
        string,
        unknown
      >;
      expect(Object.hasOwn(decoded, "toString")).toBe(true);
      expect(decoded.toString).toBe("value");

      // 2. Cache codec materialize
      const driver = new PostgresDriver({
        client: {
          parameters: { server_version: "16.0" },
          options: {
            parsers: {
              1082: vibormTypes.timestamp?.parse,
              1114: vibormTypes.timestamp?.parse,
              1184: vibormTypes.timestamp?.parse,
            },
            transform: { row: {} },
          },
          unsafe: () => Promise.resolve([]),
        } as never,
      });
      const db = createClient({ schema, driver }).$extends(
        extension(
          "materialize-toString",
          around(
            (_c) => async (run) =>
              codec(run).materialize([
                { id: 1, qty: 7, doc: JSON.parse('{"toString":"value"}') },
              ]),
            target(reads)
          )
        )
      );
      const materialized = (await db.item.findMany({
        select: { id: true, qty: true, doc: true },
      })) as Array<{ doc: Record<string, unknown> }>;
      expect(materialized[0]?.doc.toString).toBe("value");

      // 3. SQLite raw normalization
      const rawRow = JSON.parse('{"toString":"value"}') as Record<
        string,
        unknown
      >;
      const normalized = normalizeSQLiteRawRows([rawRow]);
      expect(normalized[0]).not.toBe(rawRow);
      expect(normalized[0]?.toString).toBe("value");
    } finally {
      Object.defineProperty(Object.prototype, "toString", original);
    }
  });

  test("normalizeSQLiteRawRows always returns a fresh shallow copy for row isolation", () => {
    const row = { n: 9_007_199_254_740_993n, label: "keep" };
    const [copied] = normalizeSQLiteRawRows([row]);
    expect(copied).not.toBe(row);
    expect(copied).toEqual(row);
    if (copied) copied.label = "mutated";
    expect(row.label).toBe("keep");
  });
});
