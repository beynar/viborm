/**
 * K4, the produced row (permissions plan §4.4, R4, OD-13), on in-memory SQLite: the
 * interactive route, the batch-only substrate (every statement of a write in
 * one batch, a database-generated key carried to the rows after it by the
 * batch scratch) and a driver without RETURNING (MySQL's shape: the key read
 * back as the insert id). The behaviour is
 * tests/contracts/engine/query/produced-row-behavior.ts; PGlite, PostgreSQL,
 * MySQL and D1 run it in their provider projects.
 */

import { createClient } from "@client/client";
import { ClickHouseDriver } from "@drivers/clickhouse";
import { ClientInitializationError, UnsupportedOperationError } from "@errors";
import { s } from "@schema";
import { arg, args, check, extension, oneOf, rule, when } from "@src/index";
import { permissions } from "@src/permissions";
import { define } from "@src/program";
import {
  createProducedRowClient,
  policyArgs,
  policyRules,
  runProducedRowBehavior,
} from "@tests/contracts/engine/query/produced-row-behavior";
import { createInMemorySQLite3Driver } from "@tests/fixtures/drivers/sqlite3";
import {
  createBatchOnlySQLite3Driver,
  createNonReturningSQLite3Driver,
} from "@tests/providers/local/sqlite3-fixtures";
import { v } from "@validation/primitives/v";
import { afterEach, describe, expect, test } from "vitest";

runProducedRowBehavior({
  name: "SQLite3",
  createDriver: createInMemorySQLite3Driver,
});
runProducedRowBehavior({
  name: "SQLite3, rules declared lazily",
  createDriver: createInMemorySQLite3Driver,
  lazy: true,
});
runProducedRowBehavior({
  name: "SQLite3 batch-only",
  createDriver: createBatchOnlySQLite3Driver,
});
runProducedRowBehavior({
  name: "SQLite3 without RETURNING",
  createDriver: createNonReturningSQLite3Driver,
  generatedKeys: false,
});

describe("rule moves and acyclic relations: admitted when the extension is applied", () => {
  const client = () =>
    createProducedRowClient(createInMemorySQLite3Driver()) as unknown as {
      $extends(definition: object): unknown;
      $disconnect(): Promise<void>;
    };
  const opened: { $disconnect(): Promise<void> }[] = [];
  afterEach(async () => {
    for (const base of opened.splice(0)) await base.$disconnect();
  });
  /** The policy with `item`'s entry changed by `change`, applied: its refusal. */
  const refusal = (change: (entry: typeof policyRules.item) => object) => {
    const base = client();
    // Each changed entry is one the types refuse: the refusal tested is the runtime's.
    const rules = { ...policyRules, item: change(policyRules.item) } as never;
    try {
      base.$extends(extension("policy", policyArgs, rule(rules)));
    } catch (error) {
      return error as ClientInitializationError;
    } finally {
      opened.push(base);
    }
    throw new Error("expected the definition to be refused");
  };

  test("a move names one of the model's fields", () => {
    const moved = refusal((item) => ({
      ...item,
      update: { ...item.update, fields: { shelf: { check: check({}) } } },
    }));
    expect(moved).toBeInstanceOf(ClientInitializationError);
    expect(moved.message).toBe(
      'Extension "policy" rule.item: update.fields names unknown field "shelf".'
    );
  });

  test("an acyclic relation is a to-one relation of the model to itself that holds its key", () => {
    for (const relation of ["folder", "missing"])
      expect(
        refusal((item) => ({ ...item, acyclic: [relation] })).message
      ).toBe(
        `Extension "policy" rule.item.acyclic.${relation}: names no to-one relation of the model to itself holding its key.`
      );
  });
});

describe("structural judged row series and guarded array fields", () => {
  test("insertedSeries and producedRowSeries cover unjudged, folded-away, and active judged each() inserts", async () => {
    const entry = s.model({
      id: s.int().id().increment(),
      ownerId: s.string(),
      note: s.string().nullable(),
    });
    const plain = s.model({
      id: s.int().id(),
      label: s.string(),
    });
    const folded = s.model({
      id: s.int().id(),
      ownerId: s.string(),
      note: s.string().nullable(),
    });
    const driver = createInMemorySQLite3Driver();
    try {
      const foldedCheck = check(when(arg("mode"), "a", { ownerId: "o1" }));
      const db = createClient({
        schema: { entry, plain, folded },
        driver,
      }).$extends(
        extension(
          "series-rules",
          args({ mode: oneOf("a", "b") }),
          rule({
            entry: { create: { check: check({ ownerId: "o1" }) } },
            plain: { read: {} },
            folded: {
              create: {
                check: foldedCheck,
              },
            },
          })
        )
      );
      // 1. Active create judge with written (`ownerId`) & omitted (`id`, DB-increment) columns
      const active = define(
        db,
        {
          input: {
            rows: {
              type: "rows",
              fields: { ownerId: "string" },
            },
          },
        },
        ({ db, input, each }) =>
          db.entry.createMany({
            data: each(input.rows, (r) => ({ ownerId: r.ownerId })),
          })
      );
      expect(active.plan.guards?.length).toBe(1);

      // 2. Unjudged create (`judge.produced(model)` returns undefined)
      const unjudged = define(
        db,
        {
          input: {
            rows: { type: "rows", fields: { id: "int", label: "string" } },
          },
        },
        ({ db, input, each }) =>
          db.plain.createMany({
            data: each(input.rows, (r) => ({ id: r.id, label: r.label })),
          })
      );
      expect(unjudged.plan.guards).toBeUndefined();

      // 3. Create judge that folds away statically (`knownNulls` sees omitted `note` is always null)
      const foldedOut = define(
        db,
        {
          input: {
            rows: {
              type: "rows",
              fields: { id: "int", ownerId: "string" },
            },
          },
        },
        ({ db, input, each }) =>
          db.folded.createMany({
            data: each(input.rows, (r) => ({ id: r.id, ownerId: r.ownerId })),
          })
      );
      expect(foldedOut.plan.guards).toBeUndefined();
    } finally {
      await driver.disconnect();
    }
  });

  test("refuses guarding an array field in a SQL expression when the adapter disallows nullable arrays", async () => {
    const doc = s.model({
      id: s.string().id(),
      ownerId: s.string(),
      tags: s.string().array(),
    });
    const driver = new ClickHouseDriver({
      url: "http://127.0.0.1:8123",
      fetch: async () => {
        throw new Error("should not dispatch");
      },
    });
    const db = createClient({ schema: { doc }, driver }).$extends(
      permissions({
        actor: v.object({ userId: v.string() }),
        models: {
          doc: {
            actions: { read: [], secret: ["read"] },
            read: {},
            secret: { ownerId: { actor: "userId" } },
            fields: { tags: { read: "secret" } },
          },
        },
      })
    );
    await expect(
      db
        .$as({ userId: "u1" })
        .doc.findMany({ where: { tags: { has: "x" } }, select: { id: true } })
    ).rejects.toThrow(UnsupportedOperationError);
  });
});
