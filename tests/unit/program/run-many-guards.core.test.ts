/**
 * Programs v3 — Brick 2:
 * - Multi-statement & guarded plans in `runMany` with structural `{ g }` sentinel offsets
 * - Preamble `BatchGuard` (`{ check }` declarative and `{ sql, isFailure }` raw)
 * - Private per-dispatch guard provenance (`guardProofOf` + `runManyWithProof`)
 * - `COMMIT`-phase error isolation (`commitPhaseErrors`)
 * - Conditional PG vector tuning `restore` epilogue
 * - Compiler-authoritative `writes` / `deferredRefusal` rollback safety
 * - Sender/target compatibility (`d1Send` vs `sqliteSend`, cross-dialect)
 */
import { createClient } from "@client/client";
import { D1Driver } from "@drivers/d1";
import { MySQL2Driver } from "@drivers/mysql2";
import { PgDriver } from "@drivers/pg";
import { SQLite3Driver } from "@drivers/sqlite3";
import { check, extension, rule } from "@extensions";
import { s } from "@schema";
import { permissions } from "@src/permissions";
import { define } from "@src/program";
import { guardProofOf, runManyWithProof } from "@src/program/run";
import {
  type BatchGuard,
  d1Send,
  isProgramError,
  mysqlSend,
  type PlanBody as Plan,
  ProgramError,
  pgSend,
  run,
  runMany,
  type Send,
  type SendQuery,
  sqliteSend,
} from "@src/program/run-entry";
import { syncLiveSchema } from "@tests/fixtures/sync-schema";
import { v } from "@validation/primitives/v";
import Database from "better-sqlite3";
import { beforeAll, beforeEach, describe, expect, test } from "vitest";

const account = s
  .model({
    id: s.string().id(),
    name: s.string(),
    balance: s.int(),
    secret: s.string().default("top-secret"),
  })
  .map("rm_accounts");

const doc = s
  .model({
    id: s.string().id(),
    embedding: s.vector().dimension(3),
  })
  .map("rm_docs");

const sqliteRaw = new Database(":memory:");
const sqliteDb = createClient({
  schema: { account },
  driver: new SQLite3Driver({ client: sqliteRaw }),
});
const sqliteSender = sqliteSend(sqliteRaw);

const d1Db = createClient({
  schema: { account },
  driver: new D1Driver({ database: {} as never }),
});

const pgDb = createClient({
  schema: { account, doc },
  driver: new PgDriver({
    databaseUrl: "postgres://none/none",
    pgvector: true,
  }),
});

const mysqlDb = createClient({
  schema: { account },
  driver: new MySQL2Driver({ databaseUrl: "mysql://none/none" }),
});

beforeAll(async () => {
  await syncLiveSchema(sqliteDb);
});

beforeEach(() => {
  sqliteRaw.exec('DELETE FROM "rm_accounts"');
});

describe("structural { g } guards and multi-statement runMany", () => {
  test("executes multi-statement + multi-guarded write plans atomically and rolls back on later guard failure", async () => {
    await sqliteDb.account.createMany({
      data: [
        { id: "a1", name: "Alice", balance: 100 },
        { id: "a2", name: "Bob", balance: 20 },
      ],
    });

    const debit = define(
      sqliteDb,
      { input: { id: "string", amount: "int" } },
      ({ db, input, step }) => {
        const row = step(
          db.account.findFirstOrThrow({
            where: { id: input.id, balance: { gte: input.amount } },
            select: { id: true },
          })
        );
        return db.account.update({
          where: { id: row.id },
          data: { balance: { decrement: input.amount } },
          select: { id: true, balance: true },
        });
      }
    );

    // Every guard sentinel in v3 is structural `{ g: n }`
    expect(debit.plan.v).toBe(3);
    expect(debit.plan.writes).toBe(true);
    expect(debit.plan.deferredRefusal).toBeUndefined();
    expect(JSON.stringify(debit.plan.statements)).toContain('{"g":0}');

    // Succeeding multi-plan batch
    const ok = await runMany(sqliteSender, [
      [debit.plan, { id: "a1", amount: 30 }],
      [debit.plan, { id: "a2", amount: 10 }],
    ]);
    expect(ok).toEqual([
      { id: "a1", balance: 70 },
      { id: "a2", balance: 10 },
    ]);

    // Second plan's guard fails -> rolls back Plan 0's debit and attributes step=1, meta.plan=1
    const err = await runMany(sqliteSender, [
      [debit.plan, { id: "a1", amount: 50 }],
      [debit.plan, { id: "a2", amount: 999 }],
    ]).catch((e) => e);
    expect(isProgramError(err)).toBe(true);
    expect(err.code).toBe("NOT_FOUND");
    expect(err.step).toBe(1);
    expect(err.meta).toMatchObject({ plan: 1 });

    // Balance of a1 is STILL 70 (atomic rollback!)
    const after = await sqliteDb.account.findUnique({
      where: { id: "a1" },
      select: { balance: true },
    });
    expect(after).toEqual({ balance: 70 });
  });

  test("0-statement plans (when false / each []) and inactive conditional guards", async () => {
    const conditional = define(
      sqliteDb,
      { input: { active: "boolean", id: "string" } },
      ({ db, input, when }) =>
        when(input.active, () =>
          db.account.findUniqueOrThrow({
            where: { id: input.id },
            select: { id: true },
          })
        )
    );

    let sent = 0;
    const countingSend: Send = async (batch) => {
      sent++;
      return sqliteSender(batch);
    };

    // Empty entries -> no send
    expect(await runMany(countingSend, [])).toEqual([]);
    expect(sent).toBe(0);

    // 0-statement plan with no guard -> no send
    expect(
      await runMany(countingSend, [
        [conditional.plan, { active: false, id: "missing" }],
      ])
    ).toEqual([undefined]);
    expect(sent).toBe(0);

    // 0-statement plan WITH preamble guard -> guard still executes!
    const guardedErr = await runMany(
      countingSend,
      [[conditional.plan, { active: false, id: "missing" }]],
      { guard: { check: "1 = 0", message: "blocked" } }
    ).catch((e) => e);
    expect(sent).toBe(1);
    expect(isProgramError(guardedErr)).toBe(true);
    expect(guardedErr.code).toBe("GUARD_FAILED");
    expect(guardedErr.message).toBe("blocked");
  });

  test("preamble BatchGuard: declarative { check } (TRUE/FALSE/NULL), raw { sql, isFailure }, and multi-guard shifting", async () => {
    await sqliteDb.account.create({
      data: { id: "g1", name: "Guard", balance: 50 },
    });

    const read = define(
      sqliteDb,
      { input: { id: "string" } },
      ({ db, input }) =>
        db.account.findUnique({
          where: { id: input.id },
          select: { id: true, balance: true },
        })
    );

    const write = define(
      sqliteDb,
      { input: { id: "string", n: "int" } },
      ({ db, input, step }) => {
        step(
          db.account.findFirstOrThrow({
            where: { id: input.id, balance: { gte: input.n } },
            select: { id: true },
          })
        );
        return db.account.update({
          where: { id: input.id },
          data: { balance: { decrement: input.n } },
          select: { id: true, balance: true },
        });
      }
    );

    // Passing declarative guard
    const ok = await runMany(sqliteSender, [[read.plan, { id: "g1" }]], {
      guard: {
        check: 'EXISTS (SELECT 1 FROM "rm_accounts" WHERE "id" = ?)',
        params: ["g1"],
        tag: "exists",
      },
    });
    expect(ok).toEqual([{ id: "g1", balance: 50 }]);

    // Failing declarative guard (FALSE and NULL both fail!)
    for (const check of ["1 = 0", "NULL"]) {
      const err = await runMany(sqliteSender, [[read.plan, { id: "g1" }]], {
        guard: { check, message: "stale revision", tag: "rev" },
      }).catch((e) => e);
      expect(isProgramError(err)).toBe(true);
      expect(err.code).toBe("GUARD_FAILED");
      expect(err.message).toBe("stale revision");
      expect(err.meta).toEqual({ batchGuard: 0, guardTag: "rev" });
    }

    // Multiple guards shift plan guards cleanly: guard 0 passes, guard 1 passes, plan guard (shifted to 2) fails!
    const shiftedErr = await runMany(
      sqliteSender,
      [[write.plan, { id: "g1", n: 999 }]],
      {
        guard: [
          { check: "1 = 1", tag: "g0" },
          { check: "2 = 2", tag: "g1" },
        ],
      }
    ).catch((e) => e);
    expect(isProgramError(shiftedErr)).toBe(true);
    expect(shiftedErr.code).toBe("NOT_FOUND");
    expect(shiftedErr.step).toBe(0);

    // Raw { sql, isFailure } guard
    const rawErr = await runMany(sqliteSender, [[read.plan, { id: "g1" }]], {
      guard: {
        sql: "SELECT json_extract('{}', 'custom_raw_sentinel')",
        message: "custom raw failed",
        tag: "custom",
        isFailure: (e) => String(e).includes("custom_raw_sentinel"),
      },
    }).catch((e) => e);
    expect(isProgramError(rawErr)).toBe(true);
    expect(rawErr.code).toBe("GUARD_FAILED");
    expect(rawErr.message).toBe("custom raw failed");
    expect(rawErr.meta).toEqual({
      batchGuard: 0,
      guardTag: "custom",
      rawGuard: true,
    });
  });

  test("guard validation rejects malformed BatchGuard shapes", async () => {
    const read = define(sqliteDb, ({ db }) => db.account.count());
    const badGuards: unknown[] = [
      null,
      {},
      { check: "1 = 1", sql: "SELECT 1" },
      { check: "   " },
      { sql: "" },
      { check: "1 = 1", params: "nope" },
      { check: "1 = 1", message: 123 },
      { check: "1 = 1", tag: 42 },
      { check: "1 = 1", isFailure: () => true },
      { sql: "SELECT 1", isFailure: "not-a-fn" },
    ];
    for (const guard of badGuards) {
      const err = await runMany(sqliteSender, [[read.plan]], {
        guard: guard as BatchGuard,
      }).catch((e) => e);
      expect(isProgramError(err)).toBe(true);
      expect(err.code).toBe("INVALID_INPUT");
    }
  });

  test("private per-dispatch guard provenance rejects forged ProgramError", async () => {
    const read = define(sqliteDb, ({ db }) => db.account.count());
    const guard: BatchGuard = { check: "1 = 0", tag: "verifyActive" };

    // Genuine declarative guard failure carries matching dispatch proof
    const dispatch = {};
    const genuine = await runManyWithProof(
      sqliteSender,
      [[read.plan]],
      { guard },
      dispatch
    ).catch((e) => e);
    expect(isProgramError(genuine)).toBe(true);
    expect(guardProofOf(genuine)).toEqual({ dispatch, guard, index: 0 });

    // Forged ProgramError thrown by custom Send carries NO guardProofOf
    const forgedSend: Send = async () => {
      throw new ProgramError("GUARD_FAILED", "forged", {
        meta: { batchGuard: 0, guardTag: "verifyActive" },
      });
    };
    const forged = await runManyWithProof(
      forgedSend,
      [[read.plan]],
      { guard },
      {}
    ).catch((e) => e);
    expect(isProgramError(forged)).toBe(true);
    expect(guardProofOf(forged)).toBeUndefined();
  });

  test("COMMIT-phase errors are never attributed to a guard", async () => {
    const read = define(pgDb, ({ db }) => db.account.count());
    const conn = {
      async query(text: string | { text: string }) {
        const sqlText = typeof text === "string" ? text : text.text;
        if (sqlText === "COMMIT") {
          throw new Error(
            'invalid input syntax for type integer: "__viborm_assert__0"'
          );
        }
        return { rows: [{ _count: "0" }], rowCount: 1 };
      },
      on() {
        return undefined;
      },
      off() {
        return undefined;
      },
      release() {
        return undefined;
      },
    };
    const fakePgPool = {
      async connect() {
        return conn;
      },
    };
    const sender = pgSend(fakePgPool as never);
    const err = await runMany(sender, [[read.plan]], {
      guard: { check: "1 = 1", tag: "rev" },
    }).catch((e) => e);
    // Must NOT be attributed as GUARD_FAILED because it failed during COMMIT!
    expect(isProgramError(err)).toBe(false);
    expect(String(err)).toContain("__viborm_assert__0");

    // PGlite client.transaction COMMIT-phase error isolation (covers send.ts:218-219)
    const fakePglite = {
      async query() {
        return { rows: [{ _count: "0" }], affectedRows: 1 };
      },
      async transaction<T>(
        fn: (tx: {
          query(): Promise<{ rows: unknown[]; affectedRows: number }>;
        }) => Promise<T>
      ) {
        await fn({
          query: async () => ({ rows: [{ _count: "0" }], affectedRows: 1 }),
        });
        throw new Error(
          'invalid input syntax for type integer: "__viborm_assert__0"'
        );
      },
    };
    const pgliteErr = await runMany(
      pgSend(fakePglite as never),
      [[read.plan]],
      {
        guard: { check: "1 = 1" },
      }
    ).catch((e) => e);
    expect(isProgramError(pgliteErr)).toBe(false);
    expect(String(pgliteErr)).toContain("__viborm_assert__0");

    // PGlite statement failure (before COMMIT) IS still attributed to guard (covers send.ts:219 false branch)
    const fakePgliteStmtFail = {
      async query() {
        return { rows: [{ _count: "0" }], affectedRows: 1 };
      },
      async transaction<T>(
        fn: (tx: { query(): Promise<never> }) => Promise<T>
      ) {
        return fn({
          query: async () => {
            throw new Error(
              'invalid input syntax for type integer: "__viborm_assert__0"'
            );
          },
        });
      },
    };
    const pgliteGuardErr = await runMany(
      pgSend(fakePgliteStmtFail as never),
      [[read.plan]],
      { guard: { check: "1 = 0" } }
    ).catch((e) => e);
    expect(isProgramError(pgliteGuardErr)).toBe(true);
    expect(pgliteGuardErr.code).toBe("GUARD_FAILED");

    // sqliteSend COMMIT-phase error isolation (covers send.ts:324)
    const sqliteRead = define(sqliteDb, ({ db }) => db.account.count());
    const fakeSqliteCommitErr = {
      prepare: () => ({
        safeIntegers() {
          return this;
        },
        all: () => [{ _count: 0 }],
        run: () => ({ changes: 0 }),
        reader: true,
      }),
      transaction: (fn: () => unknown) => ({
        immediate: () => {
          fn();
          throw new Error("bad JSON path: '__viborm_assert__0'");
        },
      }),
    };
    const sqliteCommitErr = await runMany(
      sqliteSend(fakeSqliteCommitErr as never),
      [[sqliteRead.plan]],
      { guard: { check: "1 = 1" } }
    ).catch((e) => e);
    expect(isProgramError(sqliteCommitErr)).toBe(false);

    // Non-object thrown during COMMIT (covers send.ts:40 false branch)
    const fakeSqliteStringCommitErr = {
      ...fakeSqliteCommitErr,
      transaction: (fn: () => unknown) => ({
        immediate: () => {
          fn();
          // biome-ignore lint/style/useThrowOnlyError: testing non-Error primitive rejection during COMMIT
          throw "commit-string-failure";
        },
      }),
    };
    expect(
      await runMany(
        sqliteSend(fakeSqliteStringCommitErr as never),
        [[sqliteRead.plan]],
        { guard: { check: "1 = 1" } }
      ).catch((e) => e)
    ).toBe("commit-string-failure");

    // Raw guard whose isFailure returns false passes original error through (covers run.ts:1374 false branch)
    const rawPassThrough = await runMany(sqliteSender, [[sqliteRead.plan]], {
      guard: {
        sql: "SELECT json_extract('{}', 'unmatched_raw')",
        isFailure: () => false,
      },
    }).catch((e) => e);
    expect(isProgramError(rawPassThrough)).toBe(false);

    // MySQL preamble BatchGuard formatting (covers run.ts:278 mysql branch)
    const mysqlRead = define(mysqlDb, ({ db }) => db.account.count());
    const mysqlBatches: SendQuery[][] = [];
    await runMany(
      async (batch) => {
        mysqlBatches.push([...batch]);
        return [
          { rows: [{ __viborm_assert__: 1 }] },
          { rows: [{ _count: 0 }] },
        ];
      },
      [[mysqlRead.plan]],
      { guard: { check: "1 = 1" } }
    );
    expect(mysqlBatches[0]![0]!.sql).toContain("`__viborm_assert__`");

    // Inactive conditional plan guard in runMany is not attributed (covers run.ts:1361)
    const condWrite = define(
      sqliteDb,
      { input: { runIt: "boolean" } },
      ({ db, input, when }) =>
        when(input.runIt, () =>
          db.account.update({
            where: { id: "missing" },
            data: { balance: 1 },
          })
        )
    );
    const inactiveErr = await runMany(async () => {
      throw new Error("bad JSON path: '__viborm_assert__0'");
    }, [[condWrite.plan, { runIt: false }], [sqliteRead.plan]]).catch((e) => e);
    expect(isProgramError(inactiveErr)).toBe(false);

    // Default BatchGuard messages (no explicit message/tag)
    const defaultCheckErr = await runMany(sqliteSender, [[sqliteRead.plan]], {
      guard: { check: "1 = 0" },
    }).catch((e) => e);
    expect(defaultCheckErr.message).toBe("Batch guard failed.");
    const defaultRawErr = await runMany(sqliteSender, [[sqliteRead.plan]], {
      guard: {
        sql: "SELECT json_extract('{}', 'bad_raw')",
        isFailure: () => true,
      },
    }).catch((e) => e);
    expect(defaultRawErr.message).toBe("Batch guard failed.");
  });
});

describe("conditional PG vector restore, rollback safety, and sender compatibility", () => {
  test("PG vector tuning restore fires between plans only when tuned branch runs", async () => {
    const tuned = define(
      pgDb,
      { input: { approx: "boolean" } },
      ({ db, input, when }) =>
        when(input.approx, () =>
          db.doc.findMany({
            where: { id: { not: "skip" } },
            select: { id: true },
            orderBy: {
              embedding: {
                _distance: {
                  to: [1, 0, 0],
                  metric: "cosine",
                  approximate: true,
                },
              },
            },
            take: 5,
          })
        )
    );
    const plain = define(pgDb, ({ db }) => db.account.count());

    const batches: SendQuery[][] = [];
    const send: Send = async (batch) => {
      batches.push([...batch]);
      return batch.map((q) => ({
        rows: q.sql.includes("COUNT(") ? [{ _count: "0" }] : [],
        rowCount: 0,
      }));
    };

    // When tuned branch runs before plain plan -> restore statements inserted between them
    await runMany(send, [[tuned.plan, { approx: true }], [plain.plan]]);
    const withRestore = batches[0]!.map((q) => q.sql);
    expect(withRestore[0]).toContain("set_config");
    expect(withRestore.slice(2, -1).some((s) => s.includes("set_config"))).toBe(
      true
    );

    // When tuned branch is NOT taken -> zero restore statements emitted
    batches.length = 0;
    await runMany(send, [[tuned.plan, { approx: false }], [plain.plan]]);
    expect(batches[0]!.length).toBe(1);
    expect(batches[0]![0]!.sql).not.toContain("set_config");

    // Standalone run() does not emit restore statements
    batches.length = 0;
    await run(send, tuned.plan, { approx: true });
    expect(batches[0]!.length).toBe(2);
  });

  test("refuses combining write plans with decoder-only required or read-gated read plans", async () => {
    const writePlan = define(sqliteDb, ({ db }) =>
      db.account.updateMany({ data: { balance: 0 } })
    ).plan;
    const reqRead = define(
      sqliteDb,
      { input: { id: "string" } },
      ({ db, input }) =>
        db.account.findUniqueOrThrow({
          where: { id: input.id },
          select: { id: true },
        })
    ).plan;
    expect(writePlan.writes).toBe(true);
    expect(reqRead.deferredRefusal).toBe(true);

    // Write + decoder-only required read -> refused preflight
    const err = await runMany(sqliteSender, [
      [writePlan],
      [reqRead, { id: "a1" }],
    ]).catch((e) => e);
    expect(isProgramError(err)).toBe(true);
    expect(err.code).toBe("UNSUPPORTED_OPERATION");

    // Read-only runMany with decoder-only required read -> allowed
    await sqliteDb.account.create({
      data: { id: "r1", name: "R", balance: 1 },
    });
    expect(
      await runMany(sqliteSender, [
        [reqRead, { id: "r1" }],
        [reqRead, { id: "r1" }],
      ])
    ).toEqual([{ id: "r1" }, { id: "r1" }]);

    // Write + read-gated plan -> refused preflight
    const permDb = sqliteDb.$extends(
      permissions({
        actor: v.object({ role: v.string() }),
        models: {
          account: {
            actions: { read: [], full: ["read"] },
            read: true,
            full: { actor: { role: "admin" } },
            fields: {
              secret: { read: "full" },
            },
          },
        },
      })
    );
    const gatedRead = define(permDb, ({ db }) =>
      db.account.findMany({
        select: { id: true, secret: true },
      })
    ).plan;
    expect(gatedRead.deferredRefusal).toBe(true);
    const gatedErr = await runMany(sqliteSender, [
      [writePlan],
      [gatedRead, {}, { actor: { role: "guest" } }],
    ]).catch((e) => e);
    expect(isProgramError(gatedErr)).toBe(true);
    expect(gatedErr.code).toBe("UNSUPPORTED_OPERATION");

    // Legacy v2 guarded plan at offset > 0 is refused
    const legacyGuarded: Plan = {
      ...define(sqliteDb, ({ db, step }) => {
        step(db.account.findFirstOrThrow({ select: { id: true } }));
        return db.account.count();
      }).plan,
      v: 2,
    };
    const legacyGuardErr = await runMany(sqliteSender, [[legacyGuarded]], {
      guard: { check: "1 = 1" },
    }).catch((e) => e);
    expect(isProgramError(legacyGuardErr)).toBe(true);
    expect(legacyGuardErr.code).toBe("UNSUPPORTED_OPERATION");

    // Legacy v2 WITH CTE + required read is conservatively refused
    const legacyCte: Plan = {
      v: 2,
      target: "sqlite",
      statements: [["WITH x AS (SELECT 1) SELECT * FROM x"]],
      answer: { as: "many", shape: { fields: {} } },
    };
    const legacyReq: Plan = {
      ...reqRead,
      v: 2,
      deferredRefusal: undefined,
    };
    const legacyCteErr = await runMany(sqliteSender, [
      [legacyCte],
      [legacyReq, { id: "r1" }],
    ]).catch((e) => e);
    expect(isProgramError(legacyCteErr)).toBe(true);
    expect(legacyCteErr.code).toBe("UNSUPPORTED_OPERATION");

    // Legacy v2 conditional READ (`when(flag, () => count())`) batched with decoder-only required read succeeds!
    const legacyCondRead: Plan = {
      ...define(
        sqliteDb,
        { input: { active: "boolean" } },
        ({ db, input, when }) => when(input.active, () => db.account.count())
      ).plan,
      v: 2,
    };
    expect(
      await runMany(sqliteSender, [
        [legacyCondRead, { active: true }],
        [legacyReq, { id: "r1" }],
      ])
    ).toEqual([1, { id: "r1" }]);

    // Legacy v2 conditional WRITE (`when(flag, () => deleteMany())`) is still conservatively classified as write!
    const legacyCondWrite: Plan = {
      ...define(
        sqliteDb,
        { input: { drop: "boolean" } },
        ({ db, input, when }) =>
          when(input.drop, () =>
            db.account.deleteMany({ where: { id: "never" } })
          )
      ).plan,
      v: 2,
      writes: undefined,
    };
    const legacyCondWriteErr = await runMany(sqliteSender, [
      [legacyCondWrite, { drop: false }],
      [legacyReq, { id: "r1" }],
    ]).catch((e) => e);
    expect(isProgramError(legacyCondWriteErr)).toBe(true);
    expect(legacyCondWriteErr.code).toBe("UNSUPPORTED_OPERATION");

    // Legacy v2 shapes with arms, row, record, tuple, cases + write refusal (covers run.ts:216-225)
    for (const answer of [
      {
        as: "many",
        shape: {
          fields: {
            v: {
              relation: "rel",
              arms: {
                a: {
                  fields: { x: "string" },
                  gated: { x: { gate: 0, refused: "no" } },
                },
              },
            },
          },
        },
      },
      {
        as: "many",
        shape: {
          fields: {
            items: {
              row: {
                fields: { x: "string" },
                gated: { x: { gate: 0, refused: "no" } },
              },
            },
          },
        },
      },
      {
        as: "record",
        entries: [
          [
            "a",
            {
              as: "first",
              required: { model: "account", operation: "findUniqueOrThrow" },
              shape: { fields: { id: "string" } },
            },
          ],
        ],
      },
      {
        as: "tuple",
        items: [
          {
            as: "first",
            required: { model: "account", operation: "findUniqueOrThrow" },
            shape: { fields: { id: "string" } },
          },
        ],
      },
      {
        as: "cases",
        arms: [
          [
            [],
            {
              as: "first",
              required: { model: "account", operation: "findUniqueOrThrow" },
              shape: { fields: { id: "string" } },
            },
          ],
        ],
      },
    ]) {
      const legacyShaped: Plan = {
        v: 2,
        target: "sqlite",
        statements: [["SELECT 1"]],
        answer: answer as Plan["answer"],
      };
      const shapeErr = await runMany(sqliteSender, [
        [writePlan],
        [legacyShaped],
      ]).catch((e) => e);
      expect(isProgramError(shapeErr)).toBe(true);
      expect(shapeErr.code).toBe("UNSUPPORTED_OPERATION");
    }

    // Legacy v2 non-refused gated shape + write succeeds (covers run.ts:213 false branch)
    const legacyNonRefused: Plan = {
      v: 2,
      target: "sqlite",
      statements: [["SELECT 1"]],
      answer: {
        as: "many",
        shape: {
          fields: { id: "string" },
          gated: { id: { gate: "__g0" } },
        },
      },
    };
    const [okNonRefused] = await runMany(
      async () => [{ rows: [] }, { rows: [{ id: "1" }] }],
      [[writePlan], [legacyNonRefused]]
    );
    expect(okNonRefused).toEqual({ count: 0 });

    // Legacy v2 tuned PG vector plan followed by another plan is refused (covers run.ts:415)
    const legacyTunedPg: Plan = {
      v: 2,
      target: "pg",
      statements: [
        ["SELECT set_config('hnsw.iterative_scan', 'strict_order', true)"],
        ["SELECT 1"],
      ],
      answer: { as: "void" },
    };
    const pgCount = define(pgDb, ({ db }) => db.account.count()).plan;
    const tunedErr = await runMany(
      async () => [{ rows: [] }, { rows: [] }, { rows: [{ _count: "0" }] }],
      [[legacyTunedPg], [pgCount]]
    ).catch((e) => e);
    expect(isProgramError(tunedErr)).toBe(true);
    expect(tunedErr.code).toBe("UNSUPPORTED_OPERATION");
  });

  test("d1Send refuses target:sqlite plans; sqliteSend admits both; cross-dialect refused", async () => {
    const sqlitePlan = define(sqliteDb, ({ db }) => db.account.count()).plan;
    const d1Plan = define(d1Db, ({ db }) => db.account.count()).plan;
    const pgPlan = define(pgDb, ({ db }) => db.account.count()).plan;
    const mysqlPlan = define(mysqlDb, ({ db }) => db.account.count()).plan;

    const fakeD1 = d1Send({
      prepare: () => ({
        bind: () => ({ all: async () => ({ results: [{ _count: 0 }] }) }),
      }),
      batch: async () => [{ results: [{ _count: 0 }] }],
    } as never);
    const fakeMysql = mysqlSend({
      query: async () => [[], []],
    } as never);

    // d1Send refuses target:"sqlite"
    const d1Err = await run(fakeD1, sqlitePlan).catch((e) => e);
    expect(isProgramError(d1Err)).toBe(true);
    expect(d1Err.code).toBe("UNSUPPORTED_OPERATION");
    expect(d1Err.message).toContain("target 'd1'");

    // d1Send admits target:"d1"
    expect(await run(fakeD1, d1Plan)).toBe(0);

    // sqliteSend admits target:"d1" including parameterized & repeated-param queries (renders positional `?`!)
    expect(await run(sqliteSender, d1Plan)).toBe(0);
    await sqliteDb.account.create({
      data: { id: "d1-a", name: "d1-a", balance: 42 },
    });
    const d1Repeated = define(
      d1Db,
      { input: { q: "string" } },
      ({ db, input }) =>
        db.account.findMany({
          where: { OR: [{ id: input.q }, { name: input.q }] },
          select: { id: true, balance: true },
        })
    ).plan;
    expect(await run(sqliteSender, d1Repeated, { q: "d1-a" })).toEqual([
      { id: "d1-a", balance: 42 },
    ]);
    expect(await runMany(sqliteSender, [[d1Repeated, { q: "d1-a" }]])).toEqual([
      [{ id: "d1-a", balance: 42 }],
    ]);

    // Cross-dialect refusals
    for (const [sender, plan] of [
      [sqliteSender, pgPlan],
      [sqliteSender, mysqlPlan],
      [fakeMysql, sqlitePlan],
    ] as const) {
      const err = await run(sender, plan).catch((e) => e);
      expect(isProgramError(err)).toBe(true);
      expect(err.code).toBe("UNSUPPORTED_OPERATION");
    }
  });

  test("single-row update/delete runs solo in runMany, but policy-checked update still sets deferredRefusal and blocks unsafe multi-write batches", async () => {
    await sqliteDb.account.create({
      data: { id: "u-solo", name: "Solo", balance: 100 },
    });

    // Plain single-row update & delete work solo in runMany
    const plainUpdate = define(
      sqliteDb,
      { input: { id: "string", balance: "int" } },
      ({ db, input }) =>
        db.account.update({
          where: { id: input.id },
          data: { balance: input.balance },
          select: { id: true, balance: true },
        })
    ).plan;
    const plainDelete = define(
      sqliteDb,
      { input: { id: "string" } },
      ({ db, input }) =>
        db.account.delete({
          where: { id: input.id },
          select: { id: true },
        })
    ).plan;

    expect(plainUpdate.writes).toBe(true);
    expect(plainUpdate.deferredRefusal).toBe(true);
    expect(
      await runMany(sqliteSender, [
        [plainUpdate, { id: "u-solo", balance: 250 }],
      ])
    ).toEqual([{ id: "u-solo", balance: 250 }]);

    // Missing row on solo update throws NOT_FOUND cleanly without modifying anything
    const missingSoloErr = await runMany(sqliteSender, [
      [plainUpdate, { id: "nope", balance: 1 }],
    ]).catch((e) => e);
    expect(isProgramError(missingSoloErr)).toBe(true);
    if (isProgramError(missingSoloErr))
      expect(missingSoloErr.code).toBe("NOT_FOUND");

    // Solo delete succeeds
    expect(
      await runMany(sqliteSender, [[plainDelete, { id: "u-solo" }]])
    ).toEqual([{ id: "u-solo" }]);

    // P0 regression: policy `check` adds a `forbidden` guard, NOT a `notFound` guard.
    // The compiler must STILL mark `deferredRefusal: true` so batching [create, updateMissing]
    // is refused BEFORE dispatch and the create NEVER persists!
    const policyDb = sqliteDb.$extends(
      extension(
        "balance-policy",
        rule({
          account: {
            update: {
              check: check({ balance: { gte: 0 } }),
            },
          },
        })
      )
    );
    const createAcc = define(
      policyDb,
      { input: { id: "string", name: "string", balance: "int" } },
      ({ db, input }) =>
        db.account.create({
          data: { id: input.id, name: input.name, balance: input.balance },
          select: { id: true },
        })
    ).plan;
    const checkedUpdate = define(
      policyDb,
      { input: { id: "string", balance: "int" } },
      ({ db, input }) =>
        db.account.update({
          where: { id: input.id },
          data: { balance: input.balance },
          select: { id: true, balance: true },
        })
    ).plan;

    // Must have policy guard (`forbidden`, NOT `notFound`) AND still carry deferredRefusal: true!
    expect(checkedUpdate.guards?.map((g) => g.kind)).toEqual(["forbidden"]);
    expect(checkedUpdate.deferredRefusal).toBe(true);

    const batchErr = await runMany(sqliteSender, [
      [createAcc, { id: "must-not-persist", name: "Ghost", balance: 50 }],
      [checkedUpdate, { id: "nonexistent", balance: 10 }],
    ]).catch((e) => e);
    expect(isProgramError(batchErr)).toBe(true);
    if (isProgramError(batchErr))
      expect(batchErr.code).toBe("UNSUPPORTED_OPERATION");

    // Verify the create NEVER persisted!
    expect(
      await sqliteDb.account.findUnique({ where: { id: "must-not-persist" } })
    ).toBeNull();

    // Inherited `sql` on a declarative `{ check: "0" }` guard must NEVER override own `check`
    const inheritedSqlGuard = Object.assign(
      Object.create({ sql: "SELECT 1" }),
      { check: "0", message: "own-check-failed" }
    ) as BatchGuard;
    const inheritedErr = await runMany(
      sqliteSender,
      [[define(sqliteDb, ({ db }) => db.account.count()).plan]],
      { guard: inheritedSqlGuard }
    ).catch((e) => e);
    expect(isProgramError(inheritedErr)).toBe(true);
    if (isProgramError(inheritedErr)) {
      expect(inheritedErr.code).toBe("GUARD_FAILED");
      expect(inheritedErr.message).toBe("own-check-failed");
    }

    // Even Object.prototype.sql pollution cannot hijack normalized null-prototype guards
    Object.defineProperty(Object.prototype, "sql", {
      value: "SELECT 1",
      configurable: true,
      writable: true,
    });
    try {
      const protoPollutedErr = await runMany(
        sqliteSender,
        [[define(sqliteDb, ({ db }) => db.account.count()).plan]],
        { guard: { check: "0", message: "proto-safe-check" } }
      ).catch((e) => e);
      expect(isProgramError(protoPollutedErr)).toBe(true);
      if (isProgramError(protoPollutedErr)) {
        expect(protoPollutedErr.code).toBe("GUARD_FAILED");
        expect(protoPollutedErr.message).toBe("proto-safe-check");
      }
    } finally {
      Reflect.deleteProperty(Object.prototype, "sql");
    }
  });
});
