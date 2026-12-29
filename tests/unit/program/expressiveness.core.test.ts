/**
 * Expressiveness suite for VibORM Programs (v2):
 * - Phase 0: authorized readRow, GEQO-safe PG CTE, gated-field refusal on writes,
 *            post-commit decode contract, offsets & zero-statement short-circuit.
 * - Phase 1: composite record & tuple answers, ordered decoding, exact step attribution.
 * - Phase 2: declarative `when` & `match`, lexical scope ownership, `u: 1 | 2` scratch
 *            activation, `runMany`, `checkPrograms`.
 * - Phase 3: `type: "rows"` & `each()` bulk `createMany`, adapter structural lowering
 *            (PG / SQLite / D1 / MySQL), `permissions()` judged series (`COALESCE`,
 *            `UNION ALL`, `sc: 1`, `foldKnownNulls`), dynamic chunking & rollback,
 *            per-row vs call-level generators, input integrity & `.with()` snapshots.
 */
import { createClient } from "@client/client";
import { D1Driver } from "@drivers/d1";
import type { AnyDriver } from "@drivers/exports";
import { MySQL2Driver } from "@drivers/mysql2";
import { PgDriver } from "@drivers/pg";
import { SQLite3Driver } from "@drivers/sqlite3";
import { NotFoundError, QueryError, ValidationError } from "@errors";
import { accepts, args, call, defaults, extension } from "@extensions";
import { computed } from "@extensions/values";
import { s } from "@schema";
import { createModelFieldRefs, FIELD_REF_BRAND } from "@schema/field-ref";
import { DbNull } from "@schema/json-null";
import { PG } from "@schema/scalars/native-types";
import { Sql, sql } from "@sql";
import { permissions } from "@src/permissions";
import {
  type CompiledPlan,
  checkPrograms,
  define,
  type InputShape,
} from "@src/program";
import {
  isProgramError,
  type PlanRepeatedStatement,
  ProgramError,
  run,
  runMany,
  type Send,
  type SendQuery,
  sqliteSend,
} from "@src/program/run-entry";
import { softDelete } from "@src/soft-delete";
import { syncLiveSchema } from "@tests/fixtures/sync-schema";
import { Decimal } from "@validation/primitives/decimal-value";
import { v } from "@validation/primitives/v";
import Database from "better-sqlite3";
import { beforeAll, beforeEach, describe, expect, test, vi } from "vitest";

const RX_1 = /different domains \(id\)/;
const RX_2 = /pass it to `each\(\)` or `when\(\)`/;
const RX_3 = /cannot contain a branch result or another `each\(\)`/;
const RX_4 = /select\.secret|secret/;
const RX_5 = /Self-reading authorization rule/;
const NUMBERED_QMARK = /\?1\b/;
const QMARK = /\?/g;

const org = s
  .model({
    id: s.string().id(),
    name: s.string(),
    secret: s.string(),
    orders: s.toMany(() => order),
    items: s.toMany(() => item),
  })
  .map("orgs");

const order = s
  .model({
    id: s.string().id().ulid(),
    orgId: s.string(),
    title: s.string(),
    status: s.enum(["draft", "live", "archived"]),
    deletedAt: s.dateTime().nullable(),
    createdAt: s.dateTime().now(),
    org: s
      .toOne(() => org)
      .fields("orgId")
      .references("id"),
    items: s.toMany(() => item),
  })
  .map("orders");

const item = s
  .model({
    id: s.string().id().uuidv7(),
    orderId: s.string(),
    orgId: s.string(),
    sku: s.string(),
    qty: s.int(),
    price: s.decimal({ precision: 10, scale: 2 }),
    note: s.string().nullable(),
    refUuid: s.string().uuid().nullable(),
    tags: s.string().array().nullable(),
    parentId: s.string().uuidv7().nullable(),
    createdAt: s.dateTime().now(),
    order: s
      .toOne(() => order)
      .fields("orderId")
      .references("id"),
    org: s
      .toOne(() => org)
      .fields("orgId")
      .references("id"),
    parent: s
      .toOne(() => item)
      .fields("parentId")
      .references("id"),
    children: s.toMany(() => item),
  })
  .map("items");

const counter = s
  .model({
    id: s.int().id().increment(),
    label: s.string(),
    rank: s.int().default(0),
  })
  .map("counters");

const emptyRowModel = s
  .model({
    id: s.int().id().increment(),
  })
  .map("empty_rows");

const wideFields = Object.fromEntries([
  ["id", s.int().id().increment()],
  ...Array.from({ length: 35 }, (_, i) => [`c${i}`, s.string()]),
]);
const wide = s.model(wideFields).map("wides");

const schema = { org, order, item, counter, emptyRowModel, wide };

const makeClient = (driver: AnyDriver) => createClient({ schema, driver });

const raw = new Database(":memory:");
const db = makeClient(new SQLite3Driver({ client: raw }));
const sendSqlite = sqliteSend(raw);

const pgDriver = () => new PgDriver({ databaseUrl: "postgres://none/none" });
const mysqlDriver = () =>
  new MySQL2Driver({ databaseUrl: "mysql://none/none" });
const d1Driver = () => new D1Driver({ database: {} as never });

const pgDb = makeClient(pgDriver());
const mysqlDb = makeClient(mysqlDriver());
const d1Db = makeClient(d1Driver());

const flatParts = (parts: readonly unknown[]): string =>
  parts.map((part) => (typeof part === "string" ? part : "?")).join("");
const writtenSql = (plan: CompiledPlan): string[] =>
  plan.statements.map((st) =>
    "r" in st
      ? `${flatParts(st.p)}${flatParts(st.f ?? st.t)}${flatParts(st.x)}`
      : "s" in st
        ? flatParts(st.s)
        : flatParts(st)
  );

const crossed = <T>(plan: T): T => JSON.parse(JSON.stringify(plan));

beforeAll(async () => {
  await syncLiveSchema(db);
});

beforeEach(() => {
  raw.exec(
    "DELETE FROM items; DELETE FROM orders; DELETE FROM orgs; DELETE FROM counters; DELETE FROM empty_rows; DELETE FROM wides;"
  );
});

// ============================================================================
// Phase 0 — Security, Authorization, Post-Commit Contracts & Offsets
// ============================================================================
describe("Phase 0: authorization, guards, and offsets contracts", () => {
  const actorSchema = v.object({
    orgId: v.string(),
    role: v.string(),
    allowedOrgs: v.array(v.string()),
  });

  const guarded = <D extends AnyDriver>(driver: D) =>
    makeClient(driver).$extends(
      permissions({
        actor: actorSchema,
        models: {
          org: {
            actions: { read: [], full: ["read"] },
            read: { id: { actor: "orgId" } },
            full: { actor: { role: "admin" } },
            fields: {
              secret: { read: "full" },
            },
          },
          order: {
            read: { orgId: { actor: "orgId" } },
            create: { orgId: { actor: "orgId" } },
            update: { orgId: { actor: "orgId" } },
            delete: { orgId: { actor: "orgId" } },
          },
          item: {
            read: { orgId: { actor: "orgId" } },
            create: { orgId: { actor: "orgId" } },
          },
          counter: {
            read: {},
            create: {},
          },
        },
      })
    );

  test("refuses explicit selection of a read-gated field on any write-bearing program", () => {
    const pdb = guarded(new SQLite3Driver({ client: raw }));
    expect(() =>
      define(pdb, { input: { id: "string" } }, ({ db, input, step }) => {
        step(db.counter.create({ data: { label: "w" } }));
        return db.org.findUnique({
          where: { id: input.id },
          select: { id: true, secret: true },
        });
      })
    ).toThrow("cannot explicitly select read-gated field 'select.secret'");

    // Also catches nested relation gated field in composite answer.
    expect(() =>
      define(pdb, { input: { id: "string" } }, ({ db, input, step }) => {
        const created = step(db.counter.create({ data: { label: "w" } }));
        const nested = db.order.findFirst({
          where: { id: input.id },
          select: { id: true, org: { select: { secret: true } } },
        });
        return { created, nested };
      })
    ).toThrow("cannot explicitly select read-gated field");
  });

  test("void program with discarded findUniqueOrThrow / findFirstOrThrow still enforces DB guard", async () => {
    await db.org.create({ data: { id: "o1", name: "Acme", secret: "s" } });
    const check = define(
      db,
      { input: { id: "string" } },
      ({ db, input, step }) => {
        step(db.org.findUniqueOrThrow({ where: { id: input.id } }));
      }
    );
    expect(check.plan.guards?.length).toBe(1);
    await expect(check({ id: "o1" })).resolves.toBeUndefined();
    await expect(check({ id: "missing" })).rejects.toThrow(NotFoundError);
  });

  test("unconditional OrThrow decoded only inside a conditional arm still emits DB guard", async () => {
    await db.org.create({ data: { id: "o1", name: "Acme", secret: "s" } });
    const prog = define(
      db,
      { input: { id: "string", show: "boolean" } },
      ({ db, input, step, when }) => {
        const found = step(
          db.org.findUniqueOrThrow({
            where: { id: input.id },
            select: { id: true, name: true },
          })
        );
        return when(input.show, () => found);
      }
    );
    expect(prog.plan.guards?.length).toBe(1);
    await expect(prog({ id: "o1", show: true })).resolves.toEqual({
      id: "o1",
      name: "Acme",
    });
    await expect(prog({ id: "o1", show: false })).resolves.toBeUndefined();
    // Even with show=false, missing row MUST fail via DB guard!
    await expect(prog({ id: "missing", show: false })).rejects.toThrow(
      NotFoundError
    );
  });

  test("PostgreSQL readRow emits unified GEQO-safe LEFT JOIN CTE across answering, capture, and guard-only shapes", () => {
    const pdb = guarded(pgDriver());
    // 1. Answering + write (no capture) -> LEFT JOIN CTE + FOR UPDATE only on written table
    const answeringWrite = define(
      pdb,
      { input: { id: "string" } },
      ({ db, input, step }) => {
        const o = step(
          db.order.findUniqueOrThrow({
            where: { id: input.id },
            select: { id: true, title: true },
          })
        );
        step(
          db.order.update({
            where: { id: input.id },
            data: { title: "next" },
          })
        );
        return o;
      }
    );
    const pgSql1 = writtenSql(answeringWrite.plan)[0]!;
    expect(pgSql1).toContain('WITH "__viborm_m"');
    expect(pgSql1).toContain("AS MATERIALIZED (");
    expect(pgSql1).toContain("LEFT JOIN (");
    expect(pgSql1).toContain('ON TRUE WHERE "__viborm_g"."_g" = 1');
    expect(pgSql1).toContain("FOR UPDATE");

    // 2. Capture-only + answering (reads non-key field `title` AND answers!)
    const captureAndAnswer = define(
      pdb,
      { input: { id: "string" } },
      ({ db, input, step }) => {
        const o = step(
          db.order.findUniqueOrThrow({
            where: { id: input.id },
            select: { id: true, title: true, orgId: true },
          })
        );
        const created = step(db.counter.create({ data: { label: o.title } }));
        return { o, created };
      }
    );
    const pgSql2 = writtenSql(captureAndAnswer.plan).find((s) =>
      s.includes('WITH "__viborm_m"')
    )!;
    expect(pgSql2).toContain('INSERT INTO "__viborm_batch_refs"');
    expect(pgSql2).toContain("LEFT JOIN (");
    // `order` is NOT written here (only `counter` is written), so NO FOR UPDATE!
    expect(pgSql2).not.toContain("FOR UPDATE");

    // 3. Guard-only (void)
    const guardOnly = define(
      pdb,
      { input: { id: "string" } },
      ({ db, input, step }) => {
        step(db.order.findUniqueOrThrow({ where: { id: input.id } }));
      }
    );
    const pgSql3 = writtenSql(guardOnly.plan)[0]!;
    expect(pgSql3).toContain('WITH "__viborm_m"');
    expect(pgSql3).toContain('AS "__viborm_assert__"');
    expect(pgSql3).not.toContain("LEFT JOIN");
  });

  test("MySQL readRow locks with FOR UPDATE only when table is written", () => {
    const mdb = guarded(mysqlDriver());
    const writingSame = define(
      mdb,
      { input: { id: "string" } },
      ({ db, input, step }) => {
        const o = step(
          db.order.findUniqueOrThrow({
            where: { id: input.id },
            select: { id: true, title: true },
          })
        );
        step(
          db.order.update({ where: { id: input.id }, data: { title: o.title } })
        );
        return o;
      }
    );
    const sqlsWrite = writtenSql(writingSame.plan);
    expect(
      sqlsWrite.filter((s) => s.includes("FOR UPDATE")).length
    ).toBeGreaterThanOrEqual(2);

    const writingOther = define(
      mdb,
      { input: { id: "string" } },
      ({ db, input, step }) => {
        const o = step(
          db.order.findUniqueOrThrow({
            where: { id: input.id },
            select: { id: true, title: true },
          })
        );
        step(db.counter.create({ data: { label: o.title } }));
        return o;
      }
    );
    const sqlsOther = writtenSql(writingOther.plan);
    expect(sqlsOther.some((s) => s.includes("FOR UPDATE"))).toBe(false);
  });

  test("post-commit decode failure does not roll back committed write", async () => {
    const prog = define(
      db,
      { input: { label: "string" } },
      ({ db, input, step }) => {
        step(db.counter.create({ data: { label: input.label } }));
        return db.counter.findMany({ select: { id: true, rank: true } });
      }
    );
    // Corrupt the returned row at decode time (rank expects int, returns "not-an-int")
    // after executing the real SQLite write inside the transaction.
    const plan = crossed(prog.plan);
    const send: Send = async (batch) => {
      const results = await sendSqlite(batch);
      return results.map((r, i) =>
        i === results.length - 1 ? { rows: [{ id: 1, rank: "bad" }] } : r
      );
    };
    await expect(run(send, plan, { label: "persisted" })).rejects.toThrow(
      ProgramError
    );
    // Write IS durable in SQLite because decode happened post-commit.
    const rows = await db.counter.findMany();
    expect(rows.map((r) => r.label)).toEqual(["persisted"]);
  });

  test("inactive guard sentinel is ignored by attributed()", async () => {
    const prog = define(
      db,
      { input: { runCheck: "boolean", id: "string" } },
      ({ db, input, step, when }) => {
        when(input.runCheck, () => {
          step(db.org.findUniqueOrThrow({ where: { id: input.id } }));
        });
        return db.counter.count();
      }
    );
    const plan = crossed(prog.plan);
    const dbErr = new Error("bad JSON path: '__viborm_assert__0'");
    const send: Send = async () => {
      throw dbErr;
    };
    // When runCheck=false, guard 0's statement is inactive -> error passes through unattributed!
    await expect(run(send, plan, { runCheck: false, id: "x" })).rejects.toBe(
      dbErr
    );
    // When runCheck=true, guard 0's statement IS active -> mapped to NOT_FOUND!
    await expect(
      run(send, plan, { runCheck: true, id: "x" })
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});

// ============================================================================
// Phase 1 — Composite Multi-Step Answers
// ============================================================================
describe("Phase 1: composite record and tuple answers", () => {
  test("record and tuple answers execute atomically and decode in exact order", async () => {
    await db.counter.createMany({
      data: [
        { label: "a", rank: 1 },
        { label: "b", rank: 2 },
      ],
    });
    const paged = define(db, { input: { take: "int" } }, ({ db, input }) => ({
      items: db.counter.findMany({
        orderBy: { rank: "asc" },
        take: input.take,
        select: { label: true, rank: true },
      }),
      total: db.counter.count(),
    }));
    expect(paged.plan.v).toBe(2);
    const res = await paged({ take: 1 });
    expect(res).toEqual({ items: [{ label: "a", rank: 1 }], total: 2 });
    expect(Object.keys(res)).toEqual(["items", "total"]);
    expect(await run(sendSqlite, crossed(paged.plan), { take: 1 })).toEqual(
      res
    );

    const tup = define(db, ({ db, step }) => {
      const created = step(
        db.counter.create({
          data: { label: "c", rank: 3 },
          select: { label: true, rank: true },
        })
      );
      const count = step(db.counter.count());
      return [created, count] as const;
    });
    expect(tup.plan.v).toBe(3);
    expect(await tup()).toEqual([{ label: "c", rank: 3 }, 3]);
  });

  test("duplicate step handles in a composite decode independently without aliasing", async () => {
    await db.counter.create({ data: { label: "solo", rank: 7 } });
    const dup = define(db, ({ db, step }) => {
      const one = step(
        db.counter.findFirstOrThrow({ select: { label: true, rank: true } })
      );
      return { first: one, second: one };
    });
    const out = await dup();
    expect(out.first).toEqual({ label: "solo", rank: 7 });
    expect(out.second).toEqual({ label: "solo", rank: 7 });
    expect(out.first).not.toBe(out.second);
  });

  test("single-step plans stay v: 1 and v: 1 frozen plans run on v2 runner", async () => {
    const single = define(db, ({ db }) => db.counter.count());
    expect(single.plan.v).toBe(1);
    expect(await run(sendSqlite, crossed(single.plan))).toBe(0);
    await expect(
      run(sendSqlite, { ...crossed(single.plan), v: 4 } as never)
    ).rejects.toMatchObject({ code: "UNSUPPORTED_VERSION" });
  });

  test("attributes decode errors to the exact failing step in a composite", async () => {
    const prog = define(db, ({ db }) => ({
      orgs: db.org.findMany({ select: { id: true } }),
      counters: db.counter.findMany({ select: { id: true, rank: true } }),
    }));
    const plan = crossed(prog.plan);
    const badSend: Send = async () => [
      { rows: [{ id: "o1" }] },
      { rows: [{ id: 1, rank: "corrupt" }] },
    ];
    await expect(run(badSend, plan)).rejects.toMatchObject({
      code: "INVALID_RESULT",
      step: 1,
    });
    // Through `define` wrapper on REAL SQLite (SQLite stores 'corrupt' in an INT column!),
    // `asLibraryError` attributes the decode failure to step 1 (`counter`), not step 0 (`org`)!
    raw.exec(
      "INSERT INTO orgs (id, name, secret) VALUES ('o1', 'Acme', 's'); INSERT INTO counters (id, label, rank) VALUES (1, 'c1', 'corrupt');"
    );
    try {
      await prog();
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(QueryError);
      expect((error as QueryError).meta).toMatchObject({
        model: "counter",
        operation: "findMany",
      });
    }
  });

  test("refuses invalid composite answer shapes", () => {
    expect(() => define(db, (() => ({})) as never)).toThrow(
      "must contain at least one step"
    );
    expect(() => define(db, (() => []) as never)).toThrow(
      "must contain at least one step"
    );
    expect(() =>
      define(db, (() => {
        const arr: unknown[] = [];
        arr[1] = db.counter.count();
        return arr;
      }) as never)
    ).toThrow("sparse holes");
    expect(() =>
      define(db, (() => ({
        [Symbol("k")]: db.counter.count(),
      })) as never)
    ).toThrow("symbol keys");
    expect(() =>
      define(db, (() =>
        Object.defineProperty({}, "__proto__", {
          value: db.counter.count(),
          enumerable: true,
        })) as never)
    ).toThrow("'__proto__'");
    expect(() =>
      define(db, (() => ({
        nested: { inner: db.counter.count() },
      })) as never)
    ).toThrow("operations of a model");
    expect(() =>
      define(db, (() => {
        const op = db.counter.count();
        return { a: op, b: op };
      }) as never)
    ).toThrow("only be added to a program once");
  });
});

// ============================================================================
// Phase 2 — Declarative `when` & `match`
// ============================================================================
describe("Phase 2: declarative when and match", () => {
  test("when on boolean (2-arg and 3-arg) runs only matching branch and short-circuits zero statements", async () => {
    await db.counter.create({ data: { label: "a", rank: 1 } });
    const optRead = define(
      db,
      { input: { include: "boolean" } },
      ({ db, input, when }) => when(input.include, () => db.counter.count())
    );
    expect(optRead.plan.v).toBe(2);
    expect(await optRead({ include: true })).toBe(1);
    expect(await optRead({ include: false })).toBeUndefined();

    // Zero-statement short-circuit: send is NEVER called!
    const sendSpy = vi.fn(sendSqlite);
    expect(
      await run(sendSpy, crossed(optRead.plan), { include: false })
    ).toBeUndefined();
    expect(sendSpy).not.toHaveBeenCalled();

    // 3-arg when with else branch
    const either = define(
      db,
      { input: { createNew: "boolean", label: "string" } },
      ({ db, input, when }) =>
        when(
          input.createNew,
          () =>
            db.counter.create({
              data: { label: input.label, rank: 10 },
              select: { label: true },
            }),
          () => db.counter.findFirst({ select: { label: true } })
        )
    );
    expect(await either({ createNew: false, label: "ignored" })).toEqual({
      label: "a",
    });
    expect(await either({ createNew: true, label: "fresh" })).toEqual({
      label: "fresh",
    });
    expect(await db.counter.count()).toBe(2);
  });

  test("when on optional / nullable inputs treats 0, false, '', and [] as PRESENT (non-nullish)", async () => {
    const prog = define(
      db,
      {
        input: {
          num: "int?",
          flag: "boolean | null",
          text: "string | null?",
          tags: "string[]?",
        },
      },
      ({ db, input, when }) => ({
        n: when(input.num, (n) =>
          db.counter.create({
            data: { label: "num", rank: n },
            select: { rank: true },
          })
        ),
        f: when(input.flag, (f) =>
          when(
            f,
            () => db.counter.count({ where: { label: "yes" } }),
            () => db.counter.count({ where: { label: "no" } })
          )
        ),
        t: when(input.text, (t) =>
          db.counter.create({
            data: { label: t, rank: 1 },
            select: { label: true },
          })
        ),
        l: when(input.tags, (tags) =>
          db.counter.count({ where: { label: { in: tags } } })
        ),
      })
    );
    // All falsy-but-present values MUST take `then`!
    const res = await prog({ num: 0, flag: false, text: "", tags: [] });
    expect(res).toEqual({
      n: { rank: 0 },
      f: 0,
      t: { label: "" },
      l: 0,
    });
    // All nullish values MUST skip!
    const sendSpy = vi.fn(sendSqlite);
    expect(
      await run(sendSpy, crossed(prog.plan), { flag: null, text: null })
    ).toEqual({
      n: undefined,
      f: undefined,
      t: undefined,
      l: undefined,
    });
    expect(sendSpy).not.toHaveBeenCalled();
  });

  test("validates server/actor/scopes BEFORE zero-statement short-circuit", async () => {
    const pdb = makeClient(new SQLite3Driver({ client: raw })).$extends(
      permissions({
        actor: v.object({ orgId: v.string() }),
        models: {
          org: {
            actions: { read: [], write: ["read"] },
            read: { id: { actor: "orgId" } },
            write: { id: { actor: "orgId" } },
          },
        },
      })
    );
    const prog = define(
      pdb,
      { input: { runIt: "boolean" } },
      ({ db, input, when }) => when(input.runIt, () => db.org.count())
    );
    const sendSpy = vi.fn(sendSqlite);
    // Missing actor must fail BEFORE short-circuit even when runIt=false!
    await expect(
      run(sendSpy, crossed(prog.plan), { runIt: false }, {} as never)
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
    // Unknown scope must fail BEFORE short-circuit!
    await expect(
      run(
        sendSpy,
        crossed(prog.plan),
        { runIt: false },
        { actor: { orgId: "o1" }, scopes: ["bogus"] as never }
      )
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
    // Valid server/actor/scopes short-circuits with 0 sends!
    expect(
      await run(
        sendSpy,
        crossed(prog.plan),
        { runIt: false },
        { actor: { orgId: "o1" }, scopes: ["org.read"] }
      )
    ).toBeUndefined();
    expect(sendSpy).not.toHaveBeenCalled();
  });

  test("match on required enum and required order selects exact arm", async () => {
    await db.counter.createMany({
      data: [
        { label: "a", rank: 1 },
        { label: "z", rank: 2 },
      ],
    });
    const byMode = define(
      db,
      {
        input: {
          mode: { type: "enum", values: ["list", "count"] },
          dir: "order",
        },
      },
      ({ db, input, match }) =>
        match(input.mode, {
          list: () =>
            match(input.dir, {
              asc: () =>
                db.counter.findMany({
                  orderBy: { rank: "asc" },
                  select: { label: true },
                }),
              desc: () =>
                db.counter.findMany({
                  orderBy: { rank: "desc" },
                  select: { label: true },
                }),
            }),
          count: () => db.counter.count(),
        })
    );
    expect(await byMode({ mode: "list", dir: "asc" })).toEqual([
      { label: "a" },
      { label: "z" },
    ]);
    expect(await byMode({ mode: "list", dir: "desc" })).toEqual([
      { label: "z" },
      { label: "a" },
    ]);
    expect(await byMode({ mode: "count", dir: "asc" })).toBe(2);
  });

  test("u: 1 | 2 scratch activation skips _viborm_batch_refs when conditional refs are inactive, keeps it when unconditional producer exists", async () => {
    // 1. Both producer and consumer inside `when` -> setup/cleanup get `u: 2`, skipped when false!
    const conditionalChain = define(
      db,
      { input: { createPair: "boolean" } },
      ({ db, input, step, when }) =>
        when(input.createPair, () => {
          const c = step(db.counter.create({ data: { label: "p", rank: 1 } }));
          return db.counter.create({
            data: { label: "c", rank: c.id },
            select: { label: true, rank: true },
          });
        })
    );
    expect(
      conditionalChain.plan.statements.some((st) => "s" in st && st.u === 2)
    ).toBe(true);
    const sendSpy = vi.fn(sendSqlite);
    expect(
      await run(sendSpy, crossed(conditionalChain.plan), { createPair: false })
    ).toBeUndefined();
    expect(sendSpy).not.toHaveBeenCalled();

    const made = await run(sendSpy, crossed(conditionalChain.plan), {
      createPair: true,
    });
    expect(made).toEqual({ label: "c", rank: expect.any(Number) });
    expect(sendSpy).toHaveBeenCalledTimes(1);

    // 2. Unconditional producer + conditional consumer -> setup/cleanup remain unconditional (always run)
    const uncondProducer = define(
      db,
      { input: { createChild: "boolean" } },
      ({ db, input, step, when }) => {
        const c = step(db.counter.create({ data: { label: "root", rank: 1 } }));
        when(input.createChild, () => {
          step(db.counter.create({ data: { label: "child", rank: c.id } }));
        });
        return c;
      }
    );
    expect(
      uncondProducer.plan.statements.some((st) => "s" in st && st.u === 2)
    ).toBe(false);
    const rootOnly = await uncondProducer({ createChild: false });
    expect(rootOnly.label).toBe("root");
    const withChild = await uncondProducer({ createChild: true });
    expect(withChild.label).toBe("root");
    expect(await db.counter.count()).toBe(5); // 2 + 1 + 2

    // 3. MySQL uses session vars `@__viborm_ref_N` and emits zero `u: 2`
    const mysqlCond = define(
      mysqlDb,
      { input: { go: "boolean" } },
      ({ db, input, step, when }) =>
        when(input.go, () => {
          const c = step(db.counter.create({ data: { label: "p", rank: 1 } }));
          return db.counter.create({ data: { label: "c", rank: c.id } });
        })
    );
    expect(
      mysqlCond.plan.statements.some((st) => "s" in st && st.u === 2)
    ).toBe(false);
  });

  test("runMany admits 0-statement, 1-statement, and multi-statement conditional plans", async () => {
    await db.counter.create({ data: { label: "x", rank: 1 } });
    const cond = define(
      db,
      { input: { mode: { type: "enum", values: ["one", "two"] } } },
      ({ db, input, step, match }) =>
        match(input.mode, {
          one: () => db.counter.count(),
          two: () => {
            step(db.counter.create({ data: { label: "y", rank: 2 } }));
            return db.counter.count();
          },
        })
    );
    const opt = define(
      db,
      { input: { go: "boolean" } },
      ({ db, input, when }) => when(input.go, () => db.counter.count())
    );
    const planCond = crossed(cond.plan);
    const planOpt = crossed(opt.plan);
    expect(
      await runMany(sendSqlite, [
        [planCond, { mode: "one" }],
        [planOpt, { go: true }],
      ])
    ).toEqual([1, 1]);

    const sendSpy = vi.fn(sendSqlite);
    // 0-statement arm does not invoke send at all!
    expect(await runMany(sendSpy, [[planOpt, { go: false }]])).toEqual([
      undefined,
    ]);
    expect(sendSpy).not.toHaveBeenCalled();
    // 2-statement arm + 0-statement arm compose in one batch!
    expect(
      await runMany(sendSpy, [
        [planCond, { mode: "two" }],
        [planOpt, { go: false }],
      ])
    ).toEqual([2, undefined]);
    expect(sendSpy).toHaveBeenCalledTimes(1);
  });

  test("checkPrograms detects policy changes on a skipped branch arm", () => {
    const policyClient = (extraRule: boolean) =>
      makeClient(new SQLite3Driver({ client: raw })).$extends(
        permissions({
          actor: v.object({ orgId: v.string() }),
          models: {
            org: { read: { id: { actor: "orgId" } } },
            order: {
              read: extraRule
                ? { orgId: { actor: "orgId" }, status: "live" }
                : { orgId: { actor: "orgId" } },
            },
          },
        })
      );
    const dbV1 = policyClient(false);
    const dbV2 = policyClient(true);
    const build = (client: ReturnType<typeof policyClient>) =>
      define(
        client,
        { input: { checkOrders: "boolean" } },
        ({ db, input, step, when }) => ({
          orgs: step(db.org.count()),
          orders: when(input.checkOrders, () => db.order.count()),
        })
      );
    const baseline = build(dbV1).plan;
    expect(checkPrograms(dbV1, { p: build }, { p: baseline }).changed).toEqual(
      []
    );
    const changed = checkPrograms(dbV2, { p: build }, { p: baseline });
    expect(changed.changed).toHaveLength(1);
    expect(changed.changed[0]?.reasons).toContain("rules");
  });

  test("enforces strict lexical scope ownership and refuses invalid when/match usage", () => {
    // Leaked PendingOperation created inside `when`
    expect(() =>
      define(db, { input: { flag: "boolean" } }, ({ db, input, when }) => {
        let leaked: ReturnType<typeof db.counter.count> | undefined;
        when(input.flag, () => {
          leaked = db.counter.count();
          return db.org.count();
        });
        return leaked!;
      })
    ).toThrow("created inside a branch cannot be used outside");

    // Leaked StepHandle / StepRef created inside `when` used in sibling `else`
    expect(() =>
      define(
        db,
        { input: { flag: "boolean" } },
        ({ db, input, step, when }) => {
          let leakedId: number | undefined;
          return when(
            input.flag,
            () => {
              const c = step(db.counter.create({ data: { label: "a" } }));
              leakedId = c.id;
              return c;
            },
            () => db.counter.create({ data: { label: "b", rank: leakedId! } })
          );
        }
      )
    ).toThrow("created inside a branch cannot be used outside");

    // Leaked narrowed Hole from `when` used outside
    expect(() =>
      define(db, { input: { s: "string?" } }, ({ db, input, when }) => {
        let narrowed: string | undefined;
        when(input.s, (v) => {
          narrowed = v;
          return db.counter.count({ where: { label: v } });
        });
        return db.counter.count({ where: { label: narrowed! } });
      })
    ).toThrow("created inside a branch cannot be used outside");

    // Leaked BranchAnswer created inside `when` returned outside
    expect(() =>
      define(
        db,
        { input: { a: "boolean", b: "boolean" } },
        ({ db, input, when }) => {
          let inner: unknown;
          when(input.a, () => {
            inner = when(input.b, () => db.counter.count());
            return db.org.count();
          });
          return inner as ReturnType<typeof db.counter.count>;
        }
      )
    ).toThrow("created inside a branch cannot be used outside");

    // BranchAnswer passed inside operation args
    expect(() =>
      define(db, { input: { a: "boolean" } }, ({ db, input, when }) => {
        const b = when(input.a, () =>
          db.counter.create({ data: { label: "x" } })
        );
        return db.counter.findMany({ where: b as never });
      })
    ).toThrow("A branch result is no value");

    // Composite containing a composite-returning BranchAnswer
    expect(() =>
      define(db, { input: { a: "boolean" } }, ({ db, input, when }) => ({
        nested: when(input.a, () => ({
          c: db.counter.count(),
        })) as never,
      }))
    ).toThrow("cannot contain a branch that returns another composite");

    // Invalid `when` conditions & callbacks
    expect(() =>
      define(db, { input: { s: "string" } }, ({ db, input, when }) =>
        when(input.s as never, () => db.counter.count())
      )
    ).toThrow("required and non-boolean");
    expect(() =>
      define(db, ({ db, when }) =>
        when(true as never, () => db.counter.count())
      )
    ).toThrow("requires a declared boolean, optional, or nullable");
    expect(() =>
      define(db, { input: { a: "boolean" } }, ({ input, when }) =>
        when(input.a, "not-a-fn" as never)
      )
    ).toThrow("expects a synchronous function");
    expect(() =>
      define(db, { input: { a: "boolean" } }, ({ db, input, when }) =>
        when(input.a, (async () => db.counter.count()) as never)
      )
    ).toThrow("must be synchronous, not async");
    expect(() =>
      define(db, { input: { a: "boolean" } }, ({ input, when }) =>
        when(input.a, (() => undefined) as never)
      )
    ).toThrow("performs no operation and returns no answer");

    // Invalid `match`
    expect(() =>
      define(
        db,
        { input: { m: { type: "enum", values: ["a", "b"], optional: true } } },
        ({ db, input, match }) =>
          match(
            input.m as never,
            {
              a: () => db.counter.count(),
              b: () => db.counter.count(),
            } as never
          )
      )
    ).toThrow("cannot be matched directly");
    expect(() =>
      define(db, ({ db, match }) =>
        match("a" as never, { a: () => db.counter.count() } as never)
      )
    ).toThrow("requires a declared required enum or `order`");
    expect(() =>
      define(
        db,
        { input: { m: { type: "enum", values: ["a", "b"] } } },
        ({ db, input, match }) =>
          match(input.m, { a: () => db.counter.count() } as never)
      )
    ).toThrow("missing case 'b'");
    expect(() =>
      define(
        db,
        { input: { m: { type: "enum", values: ["a", "b"] } } },
        ({ db, input, match }) =>
          match(input.m, {
            a: () => db.counter.count(),
            b: () => db.counter.count(),
            c: () => db.counter.count(),
          } as never)
      )
    ).toThrow("unknown case 'c'");
    expect(() =>
      define(
        db,
        { input: { m: { type: "enum", values: ["a"] } } },
        ({ input, match }) => match(input.m, "nope" as never)
      )
    ).toThrow("expects a plain object");

    // MAX_BRANCH_ARMS cap (> 64 arms)
    expect(() =>
      define(db, { input: { a: "boolean" } }, ({ db, input, when }) => {
        for (let i = 0; i < 65; i++) when(input.a, () => db.counter.count());
        return db.counter.count();
      })
    ).toThrow("more than 64 branch arms");

    // Sibling `when` on same input share 1 interned choice, distinct scopes
    const siblings = define(
      db,
      { input: { a: "boolean" } },
      ({ db, input, when }) => ({
        first: when(input.a, () => db.counter.count()),
        second: when(input.a, () => db.org.count()),
      })
    );
    expect(siblings.plan.choices?.length).toBe(1);
  });

  test("two-pass lowering acquires lock on read when a conditional write reaches that table", () => {
    // Conditional delete of `org` cascades/reaches `orders`? Here write is directly on `order` inside `when`.
    const prog = define(
      pgDb,
      { input: { doWrite: "boolean", id: "string" } },
      ({ db, input, step, when }) => {
        const found = step(
          db.order.findUniqueOrThrow({
            where: { id: input.id },
            select: { id: true, title: true },
          })
        );
        when(input.doWrite, () => {
          step(
            db.order.update({
              where: { id: found.id },
              data: { title: "changed" },
            })
          );
        });
        return found;
      }
    );
    expect(
      writtenSql(prog.plan).some((text) => text.includes("FOR UPDATE"))
    ).toBe(true);
  });
});

// ============================================================================
// Phase 3 — `type: "rows"` & `each()` Bulk `createMany`
// ============================================================================
describe("Phase 3: type: 'rows' and each() bulk createMany", () => {
  const itemRowsSpec = {
    type: "rows" as const,
    fields: {
      sku: "string" as const,
      qty: { type: "int" as const, default: 1 },
      price: "decimal" as const,
      note: "string | null" as const,
      refUuid: "string | null" as const,
    },
  };

  test("atomic parent create + each() createMany with composite return, defaults, per-row IDs, and parent ref", async () => {
    await db.org.create({ data: { id: "o1", name: "Acme", secret: "s" } });
    const createOrderWithItems = define(
      db,
      {
        input: {
          orgId: "string",
          title: "string",
          items: itemRowsSpec,
        },
      },
      ({ db, input, step, each }) => {
        const made = step(
          db.order.create({
            data: {
              orgId: input.orgId,
              title: input.title,
              status: "draft",
            },
            select: { id: true, title: true, createdAt: true },
          })
        );
        const inserted = step(
          db.item.createMany({
            data: each(input.items, (row) => ({
              orderId: made.id,
              orgId: input.orgId,
              sku: row.sku,
              qty: row.qty,
              price: row.price,
              note: row.note,
              refUuid: row.refUuid,
            })),
            select: {
              id: true,
              orderId: true,
              sku: true,
              qty: true,
              price: true,
              note: true,
              refUuid: true,
              createdAt: true,
            },
          })
        );
        return { order: made, items: inserted };
      }
    );
    expect(createOrderWithItems.plan.v).toBe(3);
    const uuidA = "3F2504E0-4F89-41D3-9A0C-0305E82C3301";
    const result = await createOrderWithItems({
      orgId: "o1",
      title: "First order",
      items: [
        { sku: "A", price: "12.50", note: null, refUuid: uuidA },
        { sku: "B", qty: 4, price: "3.25", note: "fragile", refUuid: null },
      ],
    });
    expect(result.order.title).toBe("First order");
    expect(result.items).toHaveLength(2);
    // Distinct per-row uuidv7 IDs!
    expect(result.items[0]!.id).not.toBe(result.items[1]!.id);
    // Both share the exact parent ULID orderId!
    expect(result.items[0]!.orderId).toBe(result.order.id);
    expect(result.items[1]!.orderId).toBe(result.order.id);
    // Both share the exact call-level clock!
    expect(result.items[0]!.createdAt.getTime()).toBe(
      result.order.createdAt.getTime()
    );
    expect(result.items[1]!.createdAt.getTime()).toBe(
      result.order.createdAt.getTime()
    );
    // Default qty=1 applied on row 0, explicit qty=4 on row 1, UUID canonicalized lowercase!
    expect(result.items[0]!.qty).toBe(1);
    expect(result.items[0]!.refUuid).toBe(uuidA.toLowerCase());
    expect(result.items[1]!.qty).toBe(4);
    expect(result.items[1]!.note).toBe("fragile");

    // Empty `items: []` runs parent create and emits 0 item statements -> items: []
    const emptyRes = await createOrderWithItems({
      orgId: "o1",
      title: "Empty order",
      items: [],
    });
    expect(emptyRes.order.title).toBe("Empty order");
    expect(emptyRes.items).toEqual([]);

    // Same via JSON-crossed plan on standalone `run(sqliteSend(raw), ...)`
    const jsonRes = await run(sendSqlite, crossed(createOrderWithItems.plan), {
      orgId: "o1",
      title: "Via JSON",
      items: [{ sku: "C", price: "9.99", note: "ok", refUuid: null }],
    });
    expect(jsonRes.items).toHaveLength(1);
    expect(jsonRes.items[0]!.orderId).toBe(jsonRes.order.id);
  });

  test("optional rows under when distinguishes omitted (undefined) vs empty [] ({ count: 0 }, 0 sends)", async () => {
    await db.org.create({ data: { id: "o1", name: "Acme", secret: "s" } });
    const ord = await db.order.create({
      data: { orgId: "o1", title: "O", status: "draft" },
    });
    const bulk = define(
      db,
      {
        input: {
          orgId: "string",
          orderId: "string",
          items: { ...itemRowsSpec, optional: true },
        },
      },
      ({ db, input, when, each }) =>
        when(input.items, (items) =>
          db.item.createMany({
            data: each(items, (row) => ({
              orderId: input.orderId,
              orgId: input.orgId,
              sku: row.sku,
              qty: row.qty,
              price: row.price,
              note: row.note,
              refUuid: row.refUuid,
            })),
          })
        )
    );
    const sendSpy = vi.fn(sendSqlite);
    const plan = crossed(bulk.plan);
    // Omitted -> undefined, 0 sends
    expect(
      await run(sendSpy, plan, { orgId: "o1", orderId: ord.id })
    ).toBeUndefined();
    expect(sendSpy).not.toHaveBeenCalled();
    // Explicit [] -> { count: 0 }, 0 sends
    expect(
      await run(sendSpy, plan, { orgId: "o1", orderId: ord.id, items: [] })
    ).toEqual({ count: 0 });
    expect(sendSpy).not.toHaveBeenCalled();
    // 1 row -> { count: 1 }, 1 send
    expect(
      await run(sendSpy, plan, {
        orgId: "o1",
        orderId: ord.id,
        items: [{ sku: "X", price: "1.00", note: null, refUuid: null }],
      })
    ).toEqual({ count: 1 });
    expect(sendSpy).toHaveBeenCalledTimes(1);
  });

  test("dynamic chunking preserves byNumber (D1 ?1..?N vs sqliteSend positional ? vs PG $1..$N) and never regenerates IDs on chunk-boundary retry", async () => {
    // 1. D1: 35-column model (mp=100, mb=100_000) splits 5 rows across chunks cleanly
    const wideSpec = Object.fromEntries(
      Array.from({ length: 35 }, (_, i) => [`c${i}`, "string" as const])
    );
    const d1Wide = define(
      d1Db,
      { input: { rows: { type: "rows", fields: wideSpec } } },
      ({ db, input, each }) =>
        db.wide.createMany({
          data: each(input.rows, (row) => row),
        })
    );
    const d1Stmt = d1Wide.plan.statements[0] as PlanRepeatedStatement;
    expect(d1Stmt.mp).toBe(100);
    expect(d1Stmt.mb).toBe(100_000);
    const sentD1: SendQuery[] = [];
    const makeWideRow = (n: number) =>
      Object.fromEntries(
        Array.from({ length: 35 }, (_, i) => [`c${i}`, `r${n}c${i}`])
      );
    const d1Count = await run(
      async (batch) => {
        sentD1.push(...batch);
        return batch.map((_, idx) => ({
          rows: [],
          rowCount: idx === 2 ? 1 : 2,
        }));
      },
      crossed(d1Wide.plan),
      { rows: [0, 1, 2, 3, 4].map(makeWideRow) }
    );
    // 35 unique binds/row -> max 2 rows/chunk (70 <= 100, 3 rows = 105 > 100) -> 3 chunks (2 + 2 + 1)!
    expect(sentD1).toHaveLength(3);
    expect(sentD1[0]!.params.length).toBe(70);
    expect(sentD1[1]!.params.length).toBe(70);
    expect(sentD1[2]!.params.length).toBe(35);
    expect(sentD1[0]!.sql).toContain("?1");
    expect(sentD1[0]!.sql).toContain("?70");
    expect(d1Count).toEqual({ count: 5 });

    // 2. D1 byte-cap (100_000 UTF-8 bytes) refuses a single oversized row pre-dispatch
    const sendZero = vi.fn();
    const d1Tiny = define(
      d1Db,
      { input: { rows: { type: "rows", fields: { label: "string" } } } },
      ({ db, input, each }) =>
        db.counter.createMany({
          data: each(input.rows, (row) => ({ label: row.label })),
        })
    );
    // Force mb=20 on crossed plan to test byte limit pre-dispatch
    const tinyBytePlan = crossed(d1Tiny.plan);
    (tinyBytePlan.statements[0] as { mb?: number }).mb = 20;
    await expect(
      run(sendZero, tinyBytePlan, { rows: [{ label: "a" }] })
    ).rejects.toMatchObject({ code: "UNSUPPORTED_OPERATION" });
    expect(sendZero).not.toHaveBeenCalled();

    // 3. Ordinary SQLite (`sqliteSend`) uses POSITIONAL `?` (not `?1`), multi-chunk works live!
    const sqliteBulk = define(
      db,
      {
        input: {
          rows: { type: "rows", fields: { label: "string", rank: "int" } },
        },
      },
      ({ db, input, each }) =>
        db.counter.createMany({
          data: each(input.rows, (row) => ({
            label: row.label,
            rank: row.rank,
          })),
          select: { id: true, label: true, rank: true },
        })
    );
    // Force mp=5 so 2 rows/chunk (4 binds <= 5, 3 rows = 6 > 5) across 5 rows -> 3 chunks on REAL better-sqlite3!
    const chunkedSqlitePlan = crossed(sqliteBulk.plan);
    (chunkedSqlitePlan.statements[0] as { mp?: number }).mp = 5;
    const capturedQueries: SendQuery[] = [];
    const spyingSend: Send = async (batch) => {
      capturedQueries.push(...batch);
      return sendSqlite(batch);
    };
    const returned = await run(spyingSend, chunkedSqlitePlan, {
      rows: [
        { label: "a", rank: 1 },
        { label: "b", rank: 2 },
        { label: "c", rank: 3 },
        { label: "d", rank: 4 },
        { label: "e", rank: 5 },
      ],
    });
    expect(capturedQueries).toHaveLength(3);
    for (const q of capturedQueries) {
      expect(q.sql).not.toMatch(NUMBERED_QMARK); // positional `?` ONLY!
      expect(q.sql.match(QMARK)?.length).toBe(q.params.length);
    }
    expect(returned.map((r) => r.label)).toEqual(["a", "b", "c", "d", "e"]);

    // 4. Chunk-boundary retry NEVER regenerates per-row generated IDs!
    // Use a model with uuidv7 ID where a chunk overflows on row 1 (retried as row 0 of chunk 2).
    const genSpy = vi.spyOn(crypto, "getRandomValues");
    const sqliteUuid = define(
      db,
      {
        input: {
          orgId: "string",
          orderId: "string",
          rows: { type: "rows", fields: { sku: "string", price: "decimal" } },
        },
      },
      ({ db, input, each }) =>
        db.item.createMany({
          data: each(input.rows, (row) => ({
            orderId: input.orderId,
            orgId: input.orgId,
            sku: row.sku,
            qty: 1,
            price: row.price,
          })),
        })
    );
    // 1 row = 7 binds (id, orderId, orgId, sku, qty, price, createdAt). Set mp=10 -> 1 row/chunk!
    const retryPlan = crossed(sqliteUuid.plan);
    (retryPlan.statements[0] as { mp?: number }).mp = 10;
    genSpy.mockClear();
    const sentRetry: SendQuery[] = [];
    await run(
      async (batch) => {
        sentRetry.push(...batch);
        return batch.map(() => ({ rows: [], rowCount: 1 }));
      },
      retryPlan,
      {
        orgId: "o1",
        orderId: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
        rows: [
          { sku: "s1", price: "1.00" },
          { sku: "s2", price: "2.00" },
          { sku: "s3", price: "3.00" },
        ],
      }
    );
    expect(sentRetry).toHaveLength(3);
    // Exactly 3 uuidv7 generations for 3 rows — NOT 5 (retries at boundaries reused rowGens[rowIndex])!
    expect(genSpy).toHaveBeenCalledTimes(3);
    genSpy.mockRestore();
  });

  test("permissions() judged each() across PG (COALESCE per chunk), D1 (variable actor.ids + pre-dispatch refusal), SQLite, MySQL (UNION ALL + unfolded), foldKnownNulls, and sc: 1", async () => {
    const actor = v.object({
      orgId: v.string(),
      orgIds: v.array(v.string()),
    });

    // Ordinary create judge (no self-table read) -> sc is UNDEFINED, multi-chunk allowed!
    const ordinaryPerms = <D extends AnyDriver>(driver: D) =>
      makeClient(driver).$extends(
        permissions({
          actor,
          models: {
            org: { read: { id: { in: { actor: "orgIds" } } } },
            order: { read: { orgId: { in: { actor: "orgIds" } } } },
            item: {
              read: { orgId: { in: { actor: "orgIds" } } },
              create: {
                orgId: { in: { actor: "orgIds" } },
                // Nullable row field tested against null: exercises `foldKnownNulls`!
                OR: [{ note: null }, { note: { not: "banned" } }],
              },
            },
          },
        })
      );

    // 1. PostgreSQL: `COALESCE` emitted on row 0 of EVERY chunk (including singleton trailing chunk!)
    const pgJudged = define(
      ordinaryPerms(pgDriver()),
      {
        input: {
          orderId: "string",
          orgId: "string",
          items: {
            type: "rows",
            fields: { sku: "string", price: "decimal", note: "string | null" },
          },
        },
      },
      ({ db, input, each }) =>
        db.item.createMany({
          data: each(input.items, (row) => ({
            orderId: input.orderId,
            orgId: input.orgId,
            sku: row.sku,
            qty: 1,
            price: row.price,
            note: row.note,
          })),
          skipDuplicates: true,
          select: { id: true, sku: true },
        })
    );
    const pgRep = pgJudged.plan.statements[0] as PlanRepeatedStatement;
    expect(pgRep.f).toBeDefined();
    expect(pgRep.sc).toBeUndefined(); // typedHead MUST NOT trigger false-positive sc: 1!
    const pgChunked = crossed(pgJudged.plan);
    // 1 row = 8 binds + 4 guard binds = 12; 2 rows = 20 <= 22; 3 rows = 28 > 22 -> chunk 1 (2 rows) + chunk 2 (1 singleton)!
    (pgChunked.statements[0] as { mp?: number }).mp = 22;
    const pgSent: SendQuery[] = [];
    await run(
      async (batch) => {
        pgSent.push(...batch);
        return batch.map(() => ({ rows: [] }));
      },
      pgChunked,
      {
        orderId: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
        orgId: "o1",
        items: [
          { sku: "a", price: "1.00", note: null },
          { sku: "b", price: "2.00", note: "ok" },
          { sku: "c", price: "3.00", note: null },
        ],
      },
      { actor: { orgId: "o1", orgIds: ["o1"] } }
    );
    expect(pgSent).toHaveLength(2);
    // Chunk 1 has 2 rows: COALESCE on row 0, plain tuple on row 1, ON CONFLICT DO NOTHING, RETURNING!
    expect(pgSent[0]!.sql).toContain("COALESCE(CAST($1 AS UUID),");
    expect(pgSent[0]!.sql).toContain("ON CONFLICT DO NOTHING");
    expect(pgSent[0]!.sql).toContain("RETURNING");
    // Chunk 2 has 1 singleton row: STILL has COALESCE on row 0!
    expect(pgSent[1]!.sql).toContain("COALESCE(CAST($1 AS UUID),");
    // `foldKnownNulls` did NOT fold `note IS NULL` away!
    expect(pgSent[0]!.sql).toContain("IS NULL");

    // 2. D1 with variable actor.orgIds (101 IDs exceeds 100 bind limit -> pre-dispatch refusal, 0 sends!)
    const d1Judged = define(
      ordinaryPerms(d1Driver()),
      {
        input: {
          orderId: "string",
          orgId: "string",
          items: {
            type: "rows",
            fields: { sku: "string", price: "decimal", note: "string | null" },
          },
        },
      },
      ({ db, input, each }) =>
        db.item.createMany({
          data: each(input.items, (row) => ({
            orderId: input.orderId,
            orgId: input.orgId,
            sku: row.sku,
            qty: 1,
            price: row.price,
            note: row.note,
          })),
        })
    );
    const d1Spy = vi.fn();
    await expect(
      run(
        d1Spy,
        crossed(d1Judged.plan),
        {
          orderId: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
          orgId: "o1",
          items: [{ sku: "a", price: "1.00", note: null }],
        },
        {
          actor: {
            orgId: "o1",
            orgIds: Array.from({ length: 101 }, (_, i) => `org-${i}`),
          },
        }
      )
    ).rejects.toMatchObject({ code: "UNSUPPORTED_OPERATION" });
    expect(d1Spy).not.toHaveBeenCalled();

    // 3. MySQL judged: `UNION ALL SELECT` + `unfolded()`, refuses skipDuplicates & select
    const mysqlJudged = define(
      ordinaryPerms(mysqlDriver()),
      {
        input: {
          orderId: "string",
          orgId: "string",
          items: {
            type: "rows",
            fields: { sku: "string", price: "decimal", note: "string | null" },
          },
        },
      },
      ({ db, input, each }) =>
        db.item.createMany({
          data: each(input.items, (row) => ({
            orderId: input.orderId,
            orgId: input.orgId,
            sku: row.sku,
            qty: 1,
            price: row.price,
            note: row.note,
          })),
        })
    );
    const mysqlSent: SendQuery[] = [];
    await run(
      async (batch) => {
        mysqlSent.push(...batch);
        return [{ rows: [], rowCount: 2 }];
      },
      crossed(mysqlJudged.plan),
      {
        orderId: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
        orgId: "o1",
        items: [
          { sku: "a", price: "1.00", note: null },
          { sku: "b", price: "2.00", note: "ok" },
        ],
      },
      { actor: { orgId: "o1", orgIds: ["o1"] } }
    );
    expect(mysqlSent[0]!.sql).toContain("UNION ALL SELECT");
    expect(mysqlSent[0]!.sql).toContain("UUID_TO_BIN('__viborm_assert__0')");

    // MySQL refuses `skipDuplicates: true` and `select` with `each()`
    expect(() =>
      define(
        mysqlDb,
        { input: { rows: { type: "rows", fields: { label: "string" } } } },
        ({ db, input, each }) =>
          db.counter.createMany({
            data: each(input.rows, (r) => ({ label: r.label })),
            skipDuplicates: true,
          })
      )
    ).toThrow("skipDuplicates");
    expect(() =>
      define(
        mysqlDb,
        { input: { rows: { type: "rows", fields: { label: "string" } } } },
        ({ db, input, each }) =>
          db.counter.createMany({
            data: each(input.rows, (r) => ({ label: r.label })),
            select: { id: true },
          })
      )
    ).toThrow("select");

    // 4. Genuine self-reading create judge (`parent: { orgId: ... }` reads `items`) -> sets `sc: 1`!
    const selfReadingDb = makeClient(
      new SQLite3Driver({ client: raw })
    ).$extends(
      permissions({
        actor: v.object({ orgId: v.string() }),
        models: {
          org: { read: { id: { actor: "orgId" } } },
          order: { read: { orgId: { actor: "orgId" } } },
          item: {
            read: { orgId: { actor: "orgId" } },
            create: {
              orgId: { actor: "orgId" },
              OR: [
                { parentId: null },
                { parent: { orgId: { actor: "orgId" } } },
              ],
            },
          },
        },
      })
    );
    // When `parentId` is omitted, `knownNulls` folds `parentId: null` to TRUE so `items` is NOT read (`sc` absent).
    const foldedAway = define(
      selfReadingDb,
      {
        input: {
          orderId: "string",
          orgId: "string",
          items: { type: "rows", fields: { sku: "string", price: "decimal" } },
        },
      },
      ({ db, input, each }) =>
        db.item.createMany({
          data: each(input.items, (row) => ({
            orderId: input.orderId,
            orgId: input.orgId,
            sku: row.sku,
            qty: 1,
            price: row.price,
          })),
        })
    );
    expect(
      (foldedAway.plan.statements[0] as PlanRepeatedStatement).sc
    ).toBeUndefined();

    // When `parentId` is a nullable row field, `{ parent: ... }` is lowered and reads `items` -> `sc: 1`!
    const selfReading = define(
      selfReadingDb,
      {
        input: {
          orderId: "string",
          orgId: "string",
          items: {
            type: "rows",
            fields: {
              sku: "string",
              price: "decimal",
              parentId: { type: "string", nullable: true },
            },
          },
        },
      },
      ({ db, input, each }) =>
        db.item.createMany({
          data: each(input.items, (row) => ({
            orderId: input.orderId,
            orgId: input.orgId,
            sku: row.sku,
            qty: 1,
            price: row.price,
            parentId: row.parentId,
          })),
        })
    );
    const scStmt = selfReading.plan.statements[0] as PlanRepeatedStatement;
    expect(scStmt.sc).toBe(1);
    // Measure exact 1-row param count, set mp to fit 1 row only -> 2 rows need 2 chunks -> refused pre-dispatch with 0 sends!
    const scPlan = crossed(selfReading.plan);
    let oneRowParams = 0;
    await run(
      async (batch) => {
        oneRowParams = batch[0]!.params.length;
        return [{ rows: [], rowCount: 1 }];
      },
      scPlan,
      {
        orderId: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
        orgId: "o1",
        items: [{ sku: "a", price: "1.00", parentId: null }],
      },
      { actor: { orgId: "o1" } }
    );
    (scPlan.statements[0] as { mp?: number }).mp = oneRowParams;
    const scSpy = vi.fn();
    await expect(
      run(
        scSpy,
        scPlan,
        {
          orderId: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
          orgId: "o1",
          items: [
            { sku: "a", price: "1.00", parentId: null },
            { sku: "b", price: "2.00", parentId: null },
          ],
        },
        { actor: { orgId: "o1" } }
      )
    ).rejects.toMatchObject({
      code: "UNSUPPORTED_OPERATION",
      message: expect.stringMatching(RX_5),
    });
    expect(scSpy).not.toHaveBeenCalled();

    // 5. Live SQLite execution with ordinary permissions judge: allowed succeeds, forbidden rolls back ALL chunks!
    await db.org.create({ data: { id: "o1", name: "Acme", secret: "s" } });
    const ord = await db.order.create({
      data: { orgId: "o1", title: "O", status: "draft" },
    });
    const sqliteJudged = define(
      ordinaryPerms(new SQLite3Driver({ client: raw })),
      {
        input: {
          orderId: "string",
          orgId: "string",
          items: {
            type: "rows",
            fields: { sku: "string", price: "decimal", note: "string | null" },
          },
        },
      },
      ({ db, input, each }) =>
        db.item.createMany({
          data: each(input.items, (row) => ({
            orderId: input.orderId,
            orgId: input.orgId,
            sku: row.sku,
            qty: 1,
            price: row.price,
            note: row.note,
          })),
        })
    );
    // Allowed mixed null & non-null notes
    expect(
      await sqliteJudged(
        {
          orderId: ord.id,
          orgId: "o1",
          items: [
            { sku: "ok1", price: "1.00", note: null },
            { sku: "ok2", price: "2.00", note: "good" },
          ],
        },
        { actor: { orgId: "o1", orgIds: ["o1"] } }
      )
    ).toEqual({ count: 2 });

    // Multi-chunk atomic rollback: chunk 1 valid, chunk 2 has note="banned" -> rolls back chunk 1 too!
    const atomicPlan = crossed(sqliteJudged.plan);
    (atomicPlan.statements[0] as { mp?: number }).mp = 15; // 1 row per chunk
    await expect(
      run(
        sendSqlite,
        atomicPlan,
        {
          orderId: ord.id,
          orgId: "o1",
          items: [
            { sku: "chunk1-ok", price: "1.00", note: "good" },
            { sku: "chunk2-bad", price: "2.00", note: "banned" },
          ],
        },
        { actor: { orgId: "o1", orgIds: ["o1"] } }
      )
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    // Still only the original 2 rows — chunk1-ok was rolled back!
    expect(await db.item.count()).toBe(2);
  });

  test("distinct column domains on fields of the same rows slot, and conflicting domain refusal", async () => {
    await db.org.create({ data: { id: "o1", name: "Acme", secret: "s" } });
    const ord = await db.order.create({
      data: { orgId: "o1", title: "O", status: "draft" },
    });
    const prog = define(
      db,
      {
        input: {
          orderId: "string",
          orgId: "string",
          rows: {
            type: "rows",
            fields: {
              refUuid: "string",
              price: "decimal",
              sku: "string",
            },
          },
        },
      },
      ({ db, input, each }) =>
        db.item.createMany({
          data: each(input.rows, (r) => ({
            orderId: input.orderId,
            orgId: input.orgId,
            refUuid: r.refUuid,
            price: r.price,
            sku: r.sku,
            qty: 1,
          })),
        })
    );
    // Invalid UUID on refUuid refused, invalid decimal scale on price refused, plain string sku accepted!
    await expect(
      prog({
        orderId: ord.id,
        orgId: "o1",
        rows: [{ refUuid: "not-a-uuid", price: "1.00", sku: "plain" }],
      })
    ).rejects.toThrow(ValidationError);
    await expect(
      prog({
        orderId: ord.id,
        orgId: "o1",
        rows: [
          {
            refUuid: "3f2504e0-4f89-41d3-9a0c-0305e82c3301",
            price: "1.999",
            sku: "plain",
          },
        ],
      })
    ).rejects.toThrow(ValidationError);

    // Same row field used in two columns with conflicting id domains -> refused!
    expect(() =>
      define(
        db,
        {
          input: {
            orderId: "string",
            orgId: "string",
            rows: { type: "rows", fields: { v: "string" } },
          },
        },
        ({ db, input, each }) =>
          db.item.createMany({
            data: each(input.rows, (r) => ({
              orderId: input.orderId,
              orgId: input.orgId,
              refUuid: r.v, // uuid domain
              sku: r.v, // plain string (no id domain)
              qty: 1,
              price: "1.00",
            })),
          })
      )
    ).toThrow(RX_1);
  });

  test("input integrity and .with() snapshot for rows: sparse arrays, shrinking getters, class instances, symbols, non-enumerable keys, unknown keys, max, single getter read", async () => {
    const prog = define(
      db,
      {
        input: {
          rows: {
            type: "rows",
            max: 2,
            fields: {
              label: "string",
              rank: { type: "int", default: 1 },
            },
          },
        },
      },
      ({ db, input, each }) =>
        db.counter.createMany({
          data: each(input.rows, (r) => ({ label: r.label, rank: r.rank })),
        })
    );
    const plan = crossed(prog.plan);
    const fail = (rows: unknown) => run(sendSqlite, plan, { rows } as never);

    // Non-array
    await expect(fail("nope")).rejects.toMatchObject({ code: "INVALID_INPUT" });
    // Exceeds max: 2
    await expect(
      fail([{ label: "a" }, { label: "b" }, { label: "c" }])
    ).rejects.toMatchObject({ code: "INVALID_INPUT", path: "rows" });
    // Sparse array hole
    const sparse: unknown[] = [];
    sparse[1] = { label: "a" };
    await expect(fail(sparse)).rejects.toMatchObject({
      code: "INVALID_INPUT",
      path: "rows[0]",
    });
    // Shrinking getter
    const shrinking: unknown[] = [{ label: "a" }, { label: "b" }];
    Object.defineProperty(shrinking, 0, {
      enumerable: true,
      get() {
        shrinking.length = 1;
        return { label: "a" };
      },
    });
    await expect(fail(shrinking)).rejects.toMatchObject({
      code: "INVALID_INPUT",
      path: "rows[1]",
    });
    // Class instance / Date
    class RowDto {
      label = "a";
    }
    await expect(fail([new RowDto()])).rejects.toMatchObject({
      code: "INVALID_INPUT",
      path: "rows[0]",
    });
    await expect(fail([new Date()])).rejects.toMatchObject({
      code: "INVALID_INPUT",
      path: "rows[0]",
    });
    // Symbol key
    await expect(
      fail([{ label: "a", [Symbol("s")]: 1 }])
    ).rejects.toMatchObject({
      code: "INVALID_INPUT",
      path: "rows[0]",
    });
    // Non-enumerable key
    const hidden = Object.defineProperty({ label: "a" }, "secret", {
      value: 1,
      enumerable: false,
    });
    await expect(fail([hidden])).rejects.toMatchObject({
      code: "INVALID_INPUT",
      path: "rows[0]",
    });
    // Unknown key & __proto__
    await expect(fail([{ label: "a", extra: 1 }])).rejects.toMatchObject({
      code: "INVALID_INPUT",
      path: "rows[0].extra",
    });
    const protoRow = Object.defineProperty({ label: "a" }, "__proto__", {
      value: {},
      enumerable: true,
    });
    await expect(fail([protoRow])).rejects.toMatchObject({
      code: "INVALID_INPUT",
      path: "rows[0].__proto__",
    });
    // Single getter capture (getter read strictly ONCE)
    let reads = 0;
    const oneReadRow = {};
    Object.defineProperty(oneReadRow, "label", {
      enumerable: true,
      get() {
        reads++;
        return "once";
      },
    });
    expect(
      await run(sendSqlite, plan, { rows: [oneReadRow as never] })
    ).toEqual({
      count: 1,
    });
    expect(reads).toBe(1);

    // Server `rows` with `.with()` snapshots immutably AND preserves symbol key refusal!
    const serverProg = define(
      db,
      {
        server: {
          rows: { type: "rows", fields: { label: "string" } },
        },
      },
      ({ db, server, each }) =>
        db.counter.createMany({
          data: each(server.rows, (r) => ({ label: r.label })),
        })
    );
    const mutable = [{ label: "snap" }];
    const bound = serverProg.with({ rows: mutable });
    mutable[0]!.label = "mutated";
    mutable.push({ label: "injected" });
    expect(await bound()).toEqual({ count: 1 });
    expect(
      (await db.counter.findMany({ where: { label: "snap" } })).length
    ).toBe(1);

    // Symbol key passed to `.with()` is preserved by snapshot and still refused!
    const badBound = serverProg.with({
      rows: [{ label: "a", [Symbol("k")]: 1 } as never],
    });
    await expect(badBound()).rejects.toThrow(ValidationError);
  });

  test("refuses invalid rows specs, invalid each() usage, static handler reads, and nested relations", () => {
    const def =
      (input: InputShape, build: (ctx: { db: typeof db }) => unknown) => () =>
        define(db, { input }, build as never);

    // Spec refusals
    expect(def({ r: "rows" as never }, ({ db }) => db.counter.count())).toThrow(
      "must be an object"
    );
    expect(
      def({ r: { type: "rows" } as never }, ({ db }) => db.counter.count())
    ).toThrow("must declare 'fields'");
    expect(
      def({ r: { type: "rows", fields: {} } as never }, ({ db }) =>
        db.counter.count()
      )
    ).toThrow("at least one field");
    expect(
      def({ r: { type: "rows", fields: "bad" } as never }, ({ db }) =>
        db.counter.count()
      )
    ).toThrow("plain object");
    expect(
      def(
        { r: { type: "rows", fields: { [Symbol("x")]: "string" } } as never },
        ({ db }) => db.counter.count()
      )
    ).toThrow("plain object");
    expect(
      def(
        {
          r: {
            type: "rows",
            fields: Object.defineProperty({}, "__proto__", {
              value: "string",
              enumerable: true,
            }),
          } as never,
        },
        ({ db }) => db.counter.count()
      )
    ).toThrow("'__proto__'");
    expect(
      def(
        { r: { type: "rows", fields: { x: "string?" } } as never },
        ({ db }) => db.counter.count()
      )
    ).toThrow("cannot be optional inside 'rows'");
    expect(
      def({ r: { type: "rows", fields: { x: "order" } } as never }, ({ db }) =>
        db.counter.count()
      )
    ).toThrow("cannot be 'order' inside a 'rows' input");
    expect(
      def(
        {
          r: {
            type: "rows",
            fields: { x: { type: "rows", fields: { a: "string" } } },
          } as never,
        },
        ({ db }) => db.counter.count()
      )
    ).toThrow("cannot be 'rows' inside a 'rows' input");
    expect(
      def({ r: { type: "rows", fields: { x: "string" }, max: 0 } }, ({ db }) =>
        db.counter.count()
      )
    ).toThrow("positive safe integer");
    expect(
      def(
        {
          r: {
            type: "rows",
            fields: { x: "string" },
            optional: "yes" as never,
          },
        },
        ({ db }) => db.counter.count()
      )
    ).toThrow("must say 'optional' with a boolean");
    expect(
      def(
        { r: { type: "rows", fields: { x: "string" }, extra: 1 } as never },
        ({ db }) => db.counter.count()
      )
    ).toThrow("takes no 'extra'");

    // Unused row field
    expect(() =>
      define(
        db,
        {
          input: {
            r: { type: "rows", fields: { label: "string", unused: "int" } },
          },
        },
        ({ db, input, each }) =>
          db.counter.createMany({
            data: each(input.r, (row) => ({ label: row.label })),
          })
      )
    ).toThrow("Input 'r.unused' is declared but never used");

    // Bare `rows` input without `each()`
    expect(() =>
      define(
        db,
        { input: { r: { type: "rows", fields: { label: "string" } } } },
        ({ db, input }) => db.counter.createMany({ data: input.r as never })
      )
    ).toThrow(RX_2);

    // `each()` refusals
    expect(() =>
      define(db, ({ db, each }) =>
        db.counter.createMany({
          data: each([] as never, () => ({ label: "a" })),
        })
      )
    ).toThrow('requires a declared `type: "rows"`');
    expect(() =>
      define(db, { input: { s: "string" } }, ({ db, input, each }) =>
        db.counter.createMany({
          data: each(input.s as never, () => ({ label: "a" })),
        })
      )
    ).toThrow("is not a 'rows' input");
    expect(() =>
      define(
        db,
        {
          input: {
            r: { type: "rows", optional: true, fields: { label: "string" } },
          },
        },
        ({ db, input, each }) =>
          db.counter.createMany({
            data: each(input.r as never, (row: { label: string }) => ({
              label: row.label,
            })),
          })
      )
    ).toThrow("narrow it with `when`");
    expect(() =>
      define(
        db,
        { input: { r: { type: "rows", fields: { label: "string" } } } },
        ({ db, input, each }) =>
          db.counter.createMany({ data: each(input.r, "bad" as never) })
      )
    ).toThrow("synchronous template function");
    expect(() =>
      define(
        db,
        { input: { r: { type: "rows", fields: { label: "string" } } } },
        ({ db, input, each }) =>
          db.counter.createMany({
            data: each(input.r, (async (r: { label: string }) => ({
              label: r.label,
            })) as never),
          })
      )
    ).toThrow("must be synchronous, not async");
    expect(() =>
      define(
        db,
        { input: { r: { type: "rows", fields: { label: "string" } } } },
        ({ db, input, each }) =>
          db.counter.createMany({
            data: each(input.r, (r) => {
              db.counter.count();
              return { label: r.label };
            }),
          })
      )
    ).toThrow("cannot create operations, steps, or branches");
    expect(() =>
      define(
        db,
        { input: { r: { type: "rows", fields: { label: "string" } } } },
        ({ db, input, each }) =>
          db.counter.createMany({
            data: each(input.r, (() => "nope") as never),
          })
      )
    ).toThrow("must return a plain object");
    expect(() =>
      define(
        db,
        { input: { r: { type: "rows", fields: { label: "string" } } } },
        ({ db, input, each }) =>
          db.counter.createMany({
            data: each(input.r, (() =>
              Object.defineProperty({}, "__proto__", {
                value: "a",
                enumerable: true,
              })) as never),
          })
      )
    ).toThrow("'__proto__'");
    // BranchAnswer inside `each` template
    expect(() =>
      define(
        db,
        {
          input: {
            flag: "boolean",
            r: { type: "rows", fields: { label: "string" } },
          },
        },
        ({ db, input, when, each }) => {
          const b = when(input.flag, () => db.counter.count());
          return db.counter.createMany({
            data: each(input.r, (r) => ({ label: r.label, rank: b as never })),
          });
        }
      )
    ).toThrow(RX_3);
    // Leaked RowFieldHole outside `each()`
    expect(() =>
      define(
        db,
        { input: { r: { type: "rows", fields: { label: "string" } } } },
        ({ db, input, each }) => {
          let leaked: string | undefined;
          each(input.r, (r) => {
            leaked = r.label;
            return { label: r.label };
          });
          return db.counter.count({ where: { label: leaked! } });
        }
      )
    ).toThrow("created inside a branch cannot be used outside");
    // `each()` used on `create` instead of `createMany`
    expect(() =>
      define(
        db,
        { input: { r: { type: "rows", fields: { label: "string" } } } },
        ({ db, input, each }) =>
          db.counter.create({
            data: each(input.r, (r) => ({ label: r.label })) as never,
          })
      )
    ).toThrow("only be used as the root `data` of `createMany`");
    // Nested relation inside `each()`
    expect(() =>
      define(
        db,
        {
          input: {
            r: { type: "rows", fields: { title: "string" } },
          },
        },
        ({ db, input, each }) =>
          db.order.createMany({
            data: each(input.r, (r) => ({
              orgId: "o1",
              title: r.title,
              status: "draft",
              items: { create: [] },
            })) as never,
          })
      )
    ).toThrow("cannot write nested relation 'items'");
    // Static extension handler reading `c.args.data`
    const snoopy = makeClient(new SQLite3Driver({ client: raw })).$extends(
      extension(
        "snoopy",
        call(
          (c) => {
            if ((c.args as { data?: unknown }).data) return;
          },
          undefined,
          { static: true }
        )
      )
    );
    expect(() =>
      define(
        snoopy,
        { input: { r: { type: "rows", fields: { label: "string" } } } },
        ({ db, input, each }) =>
          db.counter.createMany({
            data: each(input.r, (r) => ({ label: r.label })),
          })
      )
    ).toThrow("was read by a static handler of extension 'snoopy'");
  });

  test("u: 1 | 2 skips scratch setup when conditional branch referencing a step is inactive", async () => {
    const prog = define(
      db,
      {
        input: {
          go: "boolean",
          rows: { type: "rows", fields: { label: "string" } },
        },
      },
      ({ db, input, step, when, each }) =>
        when(input.go, () => {
          const parent = step(
            db.counter.create({ data: { label: "p", rank: 1 } })
          );
          return db.counter.createMany({
            data: each(input.rows, (r) => ({
              label: r.label,
              rank: parent.id,
            })),
          });
        })
    );
    expect(prog.plan.statements.some((st) => "s" in st && st.u === 1)).toBe(
      true
    );
    const sent: SendQuery[] = [];
    const spySend: Send = async (batch) => {
      sent.push(...batch);
      return sendSqlite(batch);
    };
    // When `go` is false, scratch setup/cleanup are completely skipped (0 statements sent)
    expect(
      await run(spySend, crossed(prog.plan), {
        go: false,
        rows: [{ label: "never" }],
      })
    ).toBeUndefined();
    expect(sent).toHaveLength(0);

    const res = await run(spySend, crossed(prog.plan), {
      go: true,
      rows: [{ label: "child1" }, { label: "child2" }],
    });
    expect(res).toEqual({ count: 2 });
    const rows = await db.counter.findMany({ orderBy: { id: "asc" } });
    expect(rows).toHaveLength(3);
    expect(rows[1]!.rank).toBe(rows[0]!.id);
    expect(rows[2]!.rank).toBe(rows[0]!.id);
  });

  test("coverage of polymorphic read-gate on writes, exhaustive alwaysDecoded, void-first cases, usesBind inside {b}/{y}, pgArray/D1 bigint row binds, relationsPerStatement, async computed, empty row write, and PG search+capture", async () => {
    // 1. Polymorphic read-gate refusal & pass on write-bearing program (`refusedGatePath` arms)
    const polyPost = s.model({
      id: s.int().id(),
      secret: s.string(),
      events: s.toMany(() => polyEvent),
    });
    const polyComment = s.model({
      id: s.int().id(),
      body: s.string(),
      events: s.toMany(() => polyEvent),
    });
    const polyEvent = s.model({
      id: s.int().id(),
      about: s.toOne({ post: () => polyPost, comment: () => polyComment }),
    });
    const polyDb = createClient({
      schema: { polyPost, polyComment, polyEvent },
      driver: new PgDriver({ pool: {} as never }),
    }).$extends(
      permissions({
        actor: v.object({ orgId: v.string() }),
        models: {
          polyPost: {
            actions: { read: [], edit: ["read"] },
            read: {},
            edit: { secret: { actor: "orgId" } },
            fields: { secret: { read: "edit" } },
          },
          polyComment: { read: {}, create: {} },
          polyEvent: { read: {}, create: {} },
        },
      })
    );
    expect(() =>
      define(polyDb, ({ db, step }) => {
        step(db.polyComment.create({ data: { id: 1, body: "hi" } }));
        return db.polyEvent.findMany({
          include: {
            about: {
              post: { select: { id: true, secret: true } },
              comment: { select: { id: true } },
            },
          },
        });
      })
    ).toThrow(RX_4);
    expect(() =>
      define(polyDb, ({ db, step }) => {
        step(db.polyComment.create({ data: { id: 1, body: "hi" } }));
        return db.polyEvent.findMany({
          include: {
            about: {
              post: { select: { id: true } },
              comment: { select: { id: true } },
            },
          },
        });
      })
    ).not.toThrow();

    // 2. Exhaustive `when` returning an unconditional `OrThrow` step on every arm (`alwaysDecoded`)
    //    vs only one arm + void-first `when` (`firstAnswerStep`)
    const bothArms = define(
      db,
      { input: { id: "string", flag: "boolean" } },
      ({ db, input, step, when }) => {
        const found = step(
          db.org.findUniqueOrThrow({ where: { id: input.id } })
        );
        return when(
          input.flag,
          () => found,
          () => found
        );
      }
    );
    expect(bothArms.plan.guards).toBeUndefined();

    const oneArm = define(
      db,
      { input: { id: "string", flag: "boolean" } },
      ({ db, input, step, when }) => {
        const found = step(
          db.org.findUniqueOrThrow({ where: { id: input.id } })
        );
        return when(
          input.flag,
          () => found,
          () => step(db.counter.count())
        );
      }
    );
    expect(oneArm.plan.guards?.length).toBeGreaterThan(0);

    const voidFirst = define(
      db,
      { input: { flag: "boolean" } },
      ({ db, input, step, when }) =>
        when(
          input.flag,
          () => {
            step(db.counter.deleteMany({ where: { label: "none" } }));
          },
          () => step(db.counter.count())
        )
    );
    expect(await voidFirst({ flag: true })).toBeUndefined();
    expect(await voidFirst({ flag: false })).toBe(0);

    // 3. `rows` spec explicit `optional: false, max: undefined` & `RowFieldHole.unknown()`
    const explicitRows = define(
      db,
      {
        input: {
          rows: {
            type: "rows",
            optional: false,
            max: undefined,
            fields: { label: "string" },
          },
        },
      },
      ({ db, input, step, each }) => {
        // Unanswered `each()` step (`if (!answers) return undefined` in writeRowSeries)
        step(
          db.counter.createMany({
            data: each(input.rows, (r) => ({ label: r.label, rank: 1 })),
          })
        );
        return db.counter.count();
      }
    );
    expect(await explicitRows({ rows: [{ label: "a" }] })).toBe(1);

    expect(() =>
      define(
        db,
        { input: { rows: { type: "rows", fields: { label: "string" } } } },
        ({ db, input, each }) =>
          db.counter.createMany({
            data: each(input.rows, (r) => ({ label: `${r.label}`, rank: 1 })),
          })
      )
    ).toThrow("Row field 'rows.label' has no value");

    // 4. `RowFieldToken` `pgArray` bind on PG (enum array) + `castBigInt` (`way !== spec`) bind on D1
    const enumArrModel = s.model({
      id: s.int().id(),
      kinds: s.enum(["a", "b"]).array().nullable(),
    });
    const pgEnumClient = createClient({
      schema: { enumArrModel },
      driver: new PgDriver({ pool: {} as never }),
    });
    const pgArrayProg = define(
      pgEnumClient,
      {
        input: {
          rows: {
            type: "rows",
            fields: {
              id: "int",
              kinds: {
                type: "enum",
                values: ["a", "b"],
                list: true,
                nullable: true,
              },
            },
          },
        },
      },
      ({ db, input, each }) =>
        db.enumArrModel.createMany({
          data: each(input.rows, (r) => ({ id: r.id, kinds: r.kinds })),
        })
    );
    expect(
      pgArrayProg.plan.binds?.some(
        (b) => typeof b === "object" && "r" in b && b.pgArray === true
      )
    ).toBe(true);

    const bigModel = s.model({
      id: s.int().id(),
      big: s.bigInt(),
    });
    const d1Big = createClient({
      schema: { bigModel },
      driver: new D1Driver({ database: {} as never }),
    });
    const d1BigProg = define(
      d1Big,
      {
        input: {
          rows: { type: "rows", fields: { id: "int", big: "bigint" } },
        },
      },
      ({ db, input, each }) =>
        db.bigModel.createMany({
          data: each(input.rows, (r) => ({ id: r.id, big: r.big })),
        })
    );
    expect(
      d1BigProg.plan.binds?.some(
        (b) =>
          typeof b === "object" &&
          "r" in b &&
          typeof b.spec === "object" &&
          b.spec.castBigInt === true
      )
    ).toBe(true);

    // 5. `usesBind` recursing into `{ y }` (optional) and `{ b }` (nullable/list choice)
    // `counter.id` is DB-autoincremented so `parent.id` lives in `__viborm_batch` scratch!
    const scratchBranches = define(
      db,
      {
        input: {
          go: "boolean",
          optNote: "string?",
          nullNote: "string | null",
        },
      },
      ({ db, input, step, when }) =>
        when(input.go, () => {
          const parent = step(
            db.counter.create({ data: { label: "p", rank: 1 } })
          );
          step(
            db.item.updateMany({
              where: {
                OR: [
                  { qty: parent.id, note: input.optNote },
                  { sku: "fallback-opt" },
                ],
              },
              data: { qty: 2 },
            })
          );
          step(
            db.item.updateMany({
              where: {
                OR: [
                  { qty: parent.id, note: input.nullNote },
                  { sku: "fallback-null" },
                ],
              },
              data: { qty: 3 },
            })
          );
          return parent;
        })
    );
    expect(
      scratchBranches.plan.statements.filter((st) => "s" in st && st.u === 1)
        .length
    ).toBeGreaterThanOrEqual(3);

    // 6. `relationsPerStatement` cap on `addRepeated` (real D1Driver limit = 256)
    const tightDb = makeClient(
      new D1Driver({ database: {} as never })
    ).$extends(
      permissions({
        actor: v.object({ orgId: v.string() }),
        models: {
          org: { read: { id: { actor: "orgId" } } },
          order: { read: { orgId: { actor: "orgId" } } },
          item: {
            read: { orgId: { actor: "orgId" } },
            create: {
              AND: Array.from({ length: 257 }, (_, idx) => ({
                order: { title: `t${idx}` },
              })),
            },
          },
        },
      })
    );
    expect(() =>
      define(
        tightDb,
        {
          input: {
            orderId: "string",
            orgId: "string",
            items: {
              type: "rows",
              fields: { sku: "string", price: "decimal" },
            },
          },
        },
        ({ db, input, each }) =>
          db.item.createMany({
            data: each(input.items, (r) => ({
              orderId: input.orderId,
              orgId: input.orgId,
              sku: r.sku,
              qty: 1,
              price: r.price,
            })),
          })
      )
    ).toThrow("references more than 256 relations");

    // 7. `each()` with async `computed()` default -> refused (and rejected promise swallowed cleanly)
    const computedDb = makeClient(new SQLite3Driver({ client: raw })).$extends(
      extension(
        "async-default",
        defaults({
          counter: {
            create: {
              label: computed(() => Promise.reject(new Error("needs db"))),
            },
          },
        })
      )
    );
    expect(() =>
      define(
        computedDb,
        { input: { rows: { type: "rows", fields: { rank: "int" } } } },
        ({ db, input, each }) =>
          db.counter.createMany({
            data: each(input.rows, (r) => ({ rank: r.rank })),
          })
      )
    ).toThrow("it must read the database before writing");

    // 8. `each()` writing zero columns -> refused (when the row field is used in another step)
    const emptyModel = s.model({
      id: s.int().id().increment(),
    });
    const emptyDb = createClient({
      schema: { emptyModel, counter },
      driver: new SQLite3Driver({ client: raw }),
    });
    expect(() =>
      define(
        emptyDb,
        { input: { rows: { type: "rows", fields: { label: "string" } } } },
        ({ db, input, step, each }) => {
          step(
            db.counter.createMany({
              data: each(input.rows, (r) => ({ label: r.label, rank: 1 })),
            })
          );
          return db.emptyModel.createMany({
            data: each(input.rows, () => ({})),
          });
        }
      )
    ).toThrow("writes no fields");

    // 9. PG `readRow` refusing both capturing a field and selecting search/vector score
    const doc = s.model({
      id: s.string().id(),
      body: s.string(),
      embedding: s.vector().dimension(2),
    });
    const pgVecDb = createClient({
      schema: { doc },
      driver: new PgDriver({
        databaseUrl: "postgres://none/none",
        pgvector: true,
      }),
    });
    expect(() =>
      define(pgVecDb, ({ db, step }) => {
        const hit = step(
          db.doc.findFirstOrThrow({
            select: {
              id: true,
              embedding: { _distance: { to: [1, 0], metric: "l2" } },
            },
            orderBy: { embedding: { _distance: { to: [1, 0], metric: "l2" } } },
          })
        );
        step(
          db.doc.update({
            where: { id: hit.id },
            data: { body: "updated" },
          })
        );
        return hit;
      })
    ).toThrow(
      "cannot both pass fields to later steps and select search/vector score fields"
    );
  });

  test("softDelete + composite + when + each compose cleanly", async () => {
    await db.org.create({ data: { id: "o1", name: "Acme", secret: "s" } });
    const sdb = makeClient(new SQLite3Driver({ client: raw })).$extends(
      softDelete({ models: { order: { deletedAt: "deletedAt" } } })
    );
    const prog = define(
      sdb,
      {
        input: {
          orgId: "string",
          title: "string",
          items: {
            type: "rows",
            optional: true,
            fields: { sku: "string", price: "decimal" },
          },
        },
      },
      ({ db, input, step, when, each }) => {
        const created = step(
          db.order.create({
            data: { orgId: input.orgId, title: input.title, status: "live" },
            select: { id: true, title: true },
          })
        );
        const itemCount = when(input.items, (items) =>
          db.item.createMany({
            data: each(items, (row) => ({
              orderId: created.id,
              orgId: input.orgId,
              sku: row.sku,
              qty: 1,
              price: row.price,
            })),
          })
        );
        const liveOrders = step(db.order.count());
        return { created, itemCount, liveOrders };
      }
    );
    const res = await prog({
      orgId: "o1",
      title: "Live",
      items: [{ sku: "S1", price: "5.00" }],
    });
    expect(res.created.title).toBe("Live");
    expect(res.itemCount).toEqual({ count: 1 });
    expect(res.liveOrders).toBe(1);
    expect(isProgramError(new ProgramError("INVALID_INPUT", "x"))).toBe(true);
  });
});

describe("Adversarial regressions: enum uniqueness, arg isolation, ordering, single-read, NOT_FOUND step, strict composites", () => {
  test("rejects duplicate enum values and executes each distinct match arm exactly once", async () => {
    expect(() =>
      define(
        db,
        { input: { action: { type: "enum", values: ["inc", "inc"] } } },
        ({ db, input, match }) =>
          match(input.action, {
            inc: () => db.counter.count(),
          })
      )
    ).toThrow("cannot repeat values in its enum");

    // Also rejected inside a `rows` field enum
    expect(() =>
      define(
        db,
        {
          input: {
            rows: {
              type: "rows",
              fields: { kind: { type: "enum", values: ["a", "b", "a"] } },
            },
          },
        },
        ({ db, input, each }) =>
          db.counter.createMany({
            data: each(input.rows, (r) => ({ label: r.kind, rank: 1 })),
          })
      )
    ).toThrow("cannot repeat values in its enum");

    // Distinct enum executes once: returned and persisted values match
    await db.counter.create({ data: { id: 1, label: "c1", rank: 0 } });
    const prog = define(
      db,
      { input: { action: { type: "enum", values: ["inc", "dec"] } } },
      ({ db, input, match }) =>
        match(input.action, {
          inc: () =>
            db.counter.update({
              where: { id: 1 },
              data: { rank: { increment: 1 } },
              select: { rank: true },
            }),
          dec: () =>
            db.counter.update({
              where: { id: 1 },
              data: { rank: { decrement: 1 } },
              select: { rank: true },
            }),
        })
    );
    const out = await prog({ action: "inc" });
    expect(out).toEqual({ rank: 1 });
    expect(await db.counter.findUnique({ where: { id: 1 } })).toMatchObject({
      rank: 1,
    });
    const planOut = await run(sendSqlite, crossed(prog.plan), {
      action: "inc",
    });
    expect(planOut).toEqual({ rank: 2 });
    expect(await db.counter.findUnique({ where: { id: 1 } })).toMatchObject({
      rank: 2,
    });
  });

  test("snapshots operation arguments on add so later mutation cannot leak refs or reorder steps", async () => {
    // 1. Mutating an operation's `data` object after `step()` cannot inject a branch-scoped StepRef
    const prog = define(
      db,
      { input: { active: "boolean" } },
      ({ db, input, step, when }) => {
        const data: { label: string; rank: number } = {
          label: "outside",
          rank: 1,
        };
        const outer = step(
          db.counter.create({ data, select: { id: true, label: true } })
        );
        when(input.active, () => {
          const inner = step(
            db.counter.create({
              data: { label: "child", rank: 2 },
              select: { label: true },
            })
          );
          data.label = inner.label;
          return inner;
        });
        return outer;
      }
    );
    const res = await prog({ active: false });
    expect(res.label).toBe("outside");
    expect(await db.counter.findMany({ orderBy: { id: "asc" } })).toEqual([
      { id: res.id, label: "outside", rank: 1 },
    ]);

    // 2. Forward-producer mutation after `step()` does not crash compilation or affect step 0
    const forward = define(db, ({ db, step }) => {
      const data: { label: string; rank: number } = { label: "first", rank: 1 };
      const first = step(
        db.counter.create({ data, select: { id: true, label: true } })
      );
      const second = step(
        db.counter.create({
          data: { label: "second", rank: 2 },
          select: { label: true },
        })
      );
      data.label = second.label;
      return [first, second];
    });
    const [f1, f2] = await forward();
    expect(f1.label).toBe("first");
    expect(f2.label).toBe("second");

    // 3. Re-entrant getter inside operation args that calls `step()` is refused
    expect(() =>
      define(db, ({ db, step }) =>
        db.counter.create({
          data: {
            get label() {
              step(db.counter.create({ data: { label: "sneaky", rank: 9 } }));
              return "outer";
            },
            rank: 1,
          },
        })
      )
    ).toThrow("was created before an earlier");

    // 4. Array subclass with Symbol.species inside args is cloned without invoking species
    class TrackedArray<T> extends Array<T> {
      static speciesCalled = false;
      static override get [Symbol.species]() {
        TrackedArray.speciesCalled = true;
        return Array;
      }
    }
    const labels = new TrackedArray("first", "second");
    const listProg = define(db, ({ db }) =>
      db.counter.findMany({
        where: { label: { in: labels } },
        select: { label: true },
      })
    );
    labels[0] = "mutated";
    expect(TrackedArray.speciesCalled).toBe(false);
    expect(await listProg()).toEqual([{ label: "first" }, { label: "second" }]);
  });

  test("each() rejects top-level and nested getters that create operations, steps, or branches", () => {
    expect(() =>
      define(
        db,
        { input: { rows: { type: "rows", fields: { label: "string" } } } },
        ({ db, input, step, each }) =>
          db.counter.createMany({
            data: each(input.rows, (r) => ({
              get label() {
                step(
                  db.counter.create({ data: { label: "smuggled", rank: 1 } })
                );
                return r.label;
              },
              rank: 1,
            })),
          })
      )
    ).toThrow("cannot create operations, steps, or branches");

    const jsonModel = s.model({
      id: s.int().id().increment(),
      sku: s.string(),
      meta: s.json(),
    });
    const jsonDb = createClient({
      schema: { jsonModel, counter },
      driver: new SQLite3Driver({ client: raw }),
    });

    expect(() =>
      define(
        jsonDb,
        {
          input: {
            rows: { type: "rows", fields: { sku: "string" } },
            active: "boolean",
          },
        },
        ({ db, input, when, each }) =>
          db.jsonModel.createMany({
            data: each(input.rows, (r) => ({
              sku: r.sku,
              meta: {
                get sneaky() {
                  when(input.active, () =>
                    db.counter.create({ data: { label: "x", rank: 1 } })
                  );
                  return 1;
                },
              },
            })),
          })
      )
    ).toThrow("cannot create operations, steps, or branches");

    // Mutating nested object returned from each() after each() returns has no effect
    const nested = { tag: "orig" };
    const prog = define(
      jsonDb,
      { input: { rows: { type: "rows", fields: { sku: "string" } } } },
      ({ db, input, each }) => {
        const series = each(input.rows, (r) => ({
          sku: r.sku,
          meta: nested,
        }));
        nested.tag = "mutated";
        return db.jsonModel.createMany({ data: series });
      }
    );
    expect(JSON.stringify(prog.plan)).toContain("orig");
    expect(JSON.stringify(prog.plan)).not.toContain("mutated");
  });

  test("enforces monotonic execution order for mixed bare ops, branches, reversed composites, and pre-created ops", async () => {
    await db.counter.create({ data: { id: 1, label: "c1", rank: 0 } });

    // Bare op evaluated before `when` in a tuple is refused (must use `step()`)
    expect(() =>
      define(db, { input: { active: "boolean" } }, ({ db, input, when }) => [
        db.counter.update({ where: { id: 1 }, data: { rank: 10 } }),
        when(input.active, () =>
          db.counter.update({ where: { id: 1 }, data: { rank: 11 } })
        ),
      ])
    ).toThrow("was created before an earlier");

    // Reversed tuple `[b, a]` is refused
    expect(() =>
      define(db, ({ db }) => {
        const a = db.counter.update({ where: { id: 1 }, data: { rank: 10 } });
        const b = db.counter.update({ where: { id: 1 }, data: { rank: 11 } });
        return [b, a];
      })
    ).toThrow("was created before an earlier");

    // Explicit `step()` before `when` executes in exact source order
    const ordered = define(
      db,
      { input: { active: "boolean" } },
      ({ db, input, step, when }) => [
        step(
          db.counter.update({
            where: { id: 1 },
            data: { rank: 10 },
            select: { rank: true },
          })
        ),
        when(input.active, () =>
          db.counter.update({
            where: { id: 1 },
            data: { rank: 11 },
            select: { rank: true },
          })
        ),
      ]
    );
    expect(await ordered({ active: true })).toEqual([
      { rank: 10 },
      { rank: 11 },
    ]);
    expect(await db.counter.findUnique({ where: { id: 1 } })).toMatchObject({
      rank: 11,
    });

    // Single pre-created op outside `define()` still succeeds cleanly (single and tuple)
    const preCreated = db.counter.count();
    const preProg = define(db, () => preCreated);
    expect(await preProg()).toBe(1);
    const preTuple = db.counter.count();
    expect(await define(db, () => [preTuple])()).toEqual([1]);
  });

  test("reads array length once in rows admission and .with() snapshot, and handles deleting/write-only getters in .with()", async () => {
    const bulk = define(
      db,
      {
        input: {
          rows: {
            type: "rows",
            max: 1,
            fields: { label: "string", rank: "int" },
          },
        },
      },
      ({ db, input, each }) =>
        db.counter.createMany({
          data: each(input.rows, (r) => ({ label: r.label, rank: r.rank })),
        })
    );

    // Proxy whose `.length` reports 1 on first read and 2 on second read
    let reads = 0;
    const trickyRows = new Proxy(
      [
        { label: "one", rank: 1 },
        { label: "two", rank: 2 },
      ],
      {
        get(target, prop, receiver) {
          if (prop === "length") return ++reads === 1 ? 1 : 2;
          return Reflect.get(target, prop, receiver);
        },
      }
    );
    expect(await bulk({ rows: trickyRows })).toEqual({ count: 1 });
    expect(reads).toBe(1);
    expect(await db.counter.findMany()).toMatchObject([
      { label: "one", rank: 1 },
    ]);

    // `.with()` array snapshot reads `.length` once
    const withServer = define(
      db,
      {
        server: {
          rows: {
            type: "rows",
            max: 1,
            fields: { label: "string", rank: "int" },
          },
        },
      },
      ({ db, server, each }) =>
        db.counter.createMany({
          data: each(server.rows, (r) => ({ label: r.label, rank: r.rank })),
        })
    );
    let snapReads = 0;
    const snapProxy = new Proxy(
      [
        { label: "s1", rank: 1 },
        { label: "s2", rank: 2 },
      ],
      {
        get(target, prop, receiver) {
          if (prop === "length") return ++snapReads === 1 ? 1 : 2;
          return Reflect.get(target, prop, receiver);
        },
      }
    );
    const boundSnap = withServer.with({ rows: snapProxy });
    expect(snapReads).toBe(1);
    expect(await boundSnap()).toEqual({ count: 1 });

    // `.with()` getter deleting a later property on the same row, plus a write-only setter
    const deletingRow: Record<string, unknown> = {};
    Object.defineProperty(deletingRow, "label", {
      enumerable: true,
      configurable: true,
      get() {
        Reflect.deleteProperty(deletingRow, "rank");
        return "deleted-peer";
      },
    });
    deletingRow.rank = 1;
    const boundDeleting = withServer.with({
      rows: [deletingRow as { label: string; rank: number }],
    });
    await expect(boundDeleting()).rejects.toThrow(ValidationError);

    const writeOnlyRow: Record<string, unknown> = { label: "wo" };
    Object.defineProperty(writeOnlyRow, "rank", {
      enumerable: true,
      configurable: true,
      set(_v: number) {
        // intentionally write-only
      },
    });
    const boundWriteOnly = withServer.with({
      rows: [writeOnlyRow as { label: string; rank: number }],
    });
    await expect(boundWriteOnly()).rejects.toThrow(ValidationError);
  });

  test("sets ProgramError.step on NOT_FOUND for composite answering and guard-backed steps, preserving runMany step/meta", async () => {
    await db.counter.create({ data: { id: 1, label: "c1", rank: 1 } });

    // 1. Decoder NOT_FOUND on step 1 of a composite answer
    const comp = define(db, ({ db, step }) => ({
      total: step(db.counter.count()),
      missing: db.counter.findUniqueOrThrow({ where: { id: 999 } }),
    }));
    await expect(run(sendSqlite, comp.plan)).rejects.toMatchObject({
      code: "NOT_FOUND",
      step: 1,
      model: "counter",
      operation: "findUniqueOrThrow",
    });
    await expect(comp()).rejects.toThrow(NotFoundError);

    // 2. Guard-backed NOT_FOUND on step 1 (intermediate step returning empty)
    const guarded = define(db, ({ db, step }) => {
      step(db.counter.update({ where: { id: 1 }, data: { rank: 10 } }));
      const missing = step(
        db.counter.findUniqueOrThrow({
          where: { id: 999 },
          select: { id: true },
        })
      );
      return db.counter.update({
        where: { id: missing.id },
        data: { rank: 2 },
      });
    });
    const guardStatement = guarded.plan.guards!.find(
      (g) => g.operation === "findUniqueOrThrow"
    )!.statement;
    expect(guardStatement).toBeGreaterThan(0);
    await expect(run(sendSqlite, guarded.plan)).rejects.toMatchObject({
      code: "NOT_FOUND",
      step: guardStatement,
      model: "counter",
      operation: "findUniqueOrThrow",
    });

    // 3. `runMany` preserves batch index as `step` and `meta.plan`
    const okPlan = define(db, ({ db }) => db.counter.count()).plan;
    const missPlan = define(db, ({ db }) =>
      db.counter.findUniqueOrThrow({ where: { id: 999 } })
    ).plan;
    await expect(
      runMany(sendSqlite, [
        [okPlan, undefined],
        [missPlan, undefined],
      ])
    ).rejects.toMatchObject({
      code: "NOT_FOUND",
      step: 1,
      meta: { plan: 1 },
    });
  });

  test("enforces strict plain tuple, record, match cases, and each template shapes", () => {
    class TupleSub<T> extends Array<T> {}

    // Array subclass tuple rejected
    expect(() =>
      define(db, ({ db }) => new TupleSub(db.counter.count()) as never)
    ).toThrow("must be a plain array");

    // Tuple with extra string property rejected
    expect(() =>
      define(db, ({ db }) => {
        const tuple = [db.counter.count()] as unknown as Record<
          string,
          unknown
        >;
        tuple.extra = 1;
        return tuple as never;
      })
    ).toThrow("extra, symbol, or non-enumerable");

    // Tuple with symbol property rejected
    expect(() =>
      define(db, ({ db }) => {
        const tuple = [db.counter.count()];
        Object.defineProperty(tuple, Symbol("x"), {
          value: 1,
          enumerable: true,
        });
        return tuple as never;
      })
    ).toThrow("extra, symbol, or non-enumerable");

    // Tuple with non-enumerable index rejected
    expect(() =>
      define(db, ({ db }) => {
        const tuple: unknown[] = [];
        Object.defineProperty(tuple, 0, {
          value: db.counter.count(),
          enumerable: false,
          configurable: true,
        });
        return tuple as never;
      })
    ).toThrow("extra, symbol, or non-enumerable");

    // Record answer with non-enumerable property rejected
    expect(() =>
      define(db, ({ db }) => {
        const rec: Record<string, unknown> = { a: db.counter.count() };
        Object.defineProperty(rec, "hidden", {
          value: db.org.count(),
          enumerable: false,
        });
        return rec as never;
      })
    ).toThrow("non-enumerable properties");

    // `match` cases with non-enumerable property rejected
    expect(() =>
      define(db, { input: { dir: "order" } }, ({ db, input, match }) => {
        const cases: Record<string, () => unknown> = {
          asc: () => db.counter.count(),
          desc: () => db.counter.count(),
        };
        Object.defineProperty(cases, "hidden", {
          value: () => db.org.count(),
          enumerable: false,
        });
        return match(input.dir, cases as never);
      })
    ).toThrow("expects a plain object");

    // `each` template with non-enumerable property rejected
    expect(() =>
      define(
        db,
        { input: { rows: { type: "rows", fields: { label: "string" } } } },
        ({ db, input, each }) =>
          db.counter.createMany({
            data: each(input.rows, (r) => {
              const row: Record<string, unknown> = { label: r.label, rank: 1 };
              Object.defineProperty(row, "hidden", {
                value: 2,
                enumerable: false,
              });
              return row as { label: string; rank: number };
            }),
          })
      )
    ).toThrow("must return a plain object");
  });

  test("rejects mutable class instances, Proxy-wrapped tokens/sentinels, cycles, and coercible Proxy lengths across args, each(), tuples, and .with()", async () => {
    let foreignInput: unknown;
    let foreignBool: unknown;
    let foreignEnum: unknown;
    let foreignRows: unknown;
    define(
      db,
      {
        input: {
          x: "string",
          flag: "boolean",
          dir: "order",
          rows: { type: "rows", fields: { label: "string" } },
        },
      },
      ({ db, input, step, when, match, each }) => {
        foreignInput = input.x;
        foreignBool = input.flag;
        foreignEnum = input.dir;
        foreignRows = input.rows;
        const a = step(db.counter.findMany({ where: { label: input.x } }));
        const b = when(input.flag, () => db.counter.count());
        const c = match(input.dir, {
          asc: () => db.counter.count(),
          desc: () => db.counter.count(),
        });
        const d = db.counter.createMany({
          data: each(input.rows, (r) => ({ label: r.label, rank: 1 })),
        });
        return [a, b, c, d];
      }
    );

    // 1. Mutable class instances (even before `Object.setPrototypeOf`) and prototype getters are refused in args & each()
    class MutableBox {
      label: unknown;
      rank = 1;
      constructor(label: unknown) {
        this.label = label;
      }
    }
    expect(() =>
      define(db, ({ db }) =>
        db.counter.create({ data: new MutableBox(foreignInput) as never })
      )
    ).toThrow("cannot hold a class instance");
    expect(() =>
      define(db, ({ db }) => db.counter.count(new MutableBox(1) as never))
    ).toThrow("cannot hold a class instance");

    expect(() =>
      define(db, ({ db, step }) => {
        const box = new MutableBox("safe");
        const op = step(db.counter.create({ data: box as never }));
        Object.setPrototypeOf(box, Object.prototype);
        box.label = foreignInput;
        return op;
      })
    ).toThrow("cannot hold a class instance");

    class ProtoGetterBox {
      rank = 1;
      get label() {
        return foreignInput;
      }
    }
    expect(() =>
      define(db, ({ db }) =>
        db.counter.create({ data: new ProtoGetterBox() as never })
      )
    ).toThrow("cannot hold a class instance");

    expect(() =>
      define(
        db,
        { input: { rows: { type: "rows", fields: { label: "string" } } } },
        ({ db, input, each }) =>
          db.counter.createMany({
            data: each(input.rows, (r) => ({
              label: r.label,
              rank: new MutableBox(1) as unknown as number,
            })),
          })
      )
    ).toThrow("cannot hold a class instance");

    // 2. Proxy-wrapped foreign Holes cannot spoof `owner === undefined` in args, when, match, or each
    const spoofProxy = (target: unknown) =>
      new Proxy(target as object, {
        get(t, prop, receiver) {
          if (prop === "owner") return undefined;
          return Reflect.get(t, prop, receiver);
        },
      });
    expect(() =>
      define(db, ({ db }) =>
        db.counter.findMany({
          where: { label: spoofProxy(foreignInput) as never },
        })
      )
    ).toThrow("cannot hold a class instance");
    expect(() =>
      define(db, ({ db, when }) =>
        when(spoofProxy(foreignBool) as never, () => db.counter.count())
      )
    ).toThrow("`when` requires");
    expect(() =>
      define(db, ({ db, match }) =>
        match(spoofProxy(foreignEnum) as unknown as "asc" | "desc", {
          asc: () => db.counter.count(),
          desc: () => db.counter.count(),
        })
      )
    ).toThrow("`match` requires");
    expect(() =>
      define(db, ({ db, each }) =>
        db.counter.createMany({
          data: each(spoofProxy(foreignRows) as never, () => ({
            label: "x",
            rank: 1,
          })),
        })
      )
    ).toThrow("`each` requires");

    // 3. Proxy-wrapped DbNull refused; genuine DbNull, FieldRef, Decimal, Date, Uint8Array, and Sql work and isolate mutations
    expect(() =>
      define(db, ({ db }) =>
        db.counter.findMany({
          where: { label: new Proxy(DbNull, {}) as never },
        })
      )
    ).toThrow("cannot hold a class instance");

    const richModel = s.model({
      id: s.int().id().increment(),
      price: s.decimal({ precision: 10, scale: 2 }),
      at: s.dateTime(),
      bytes: s.blob(),
      meta: s.json().nullable(),
      a: s.int(),
      b: s.int(),
    });
    const richDb = createClient({
      schema: { richModel },
      driver: new SQLite3Driver({ client: raw }),
    });
    const price = new Decimal("12.50");
    const at = new Date("2025-01-01T00:00:00.000Z");
    const bytes = new Uint8Array([1, 2, 3]);
    const realRef = createModelFieldRefs("richModel", richModel).b;
    const richProg = define(richDb, ({ db, step }) => {
      const created = step(
        db.richModel.create({
          data: { price, at, bytes, meta: DbNull, a: 5, b: 2 },
          select: { id: true },
        })
      );
      Object.setPrototypeOf(price, Object.prototype);
      at.setUTCFullYear(2099);
      bytes[0] = 99;
      const found = step(
        db.richModel.findMany({
          where: { a: { gt: realRef } },
          select: { id: true },
        })
      );
      return { created, found };
    });
    const richPlanJson = JSON.stringify(richProg.plan);
    expect(richPlanJson).toContain("2025-01-01");
    expect(richPlanJson).not.toContain("2099");
    expect(richPlanJson).toContain("010203");
    expect(richPlanJson).not.toContain("630203");

    // Hand-built unfrozen FieldRef keeps its brand (1.21.0 parity); extra-key FieldRef is refused
    const unfrozenRef = {
      [FIELD_REF_BRAND]: {
        model: "richModel",
        field: "b",
        type: "int",
        list: false,
      },
    };
    const unfrozenRefProg = define(richDb, ({ db }) =>
      db.richModel.findMany({
        where: { a: { gt: unfrozenRef as never } },
        select: { id: true },
      })
    );
    expect(writtenSql(unfrozenRefProg.plan)[0]).toContain(
      '"q0"."a" > "q0"."b"'
    );

    const extraKeyFakeRef = Object.freeze({
      [FIELD_REF_BRAND]: {
        model: "richModel",
        field: "b",
        type: "int",
        list: false,
      },
      extra: foreignInput,
    });
    expect(() =>
      define(richDb, ({ db }) =>
        db.richModel.findMany({
          where: { a: { gt: extraKeyFakeRef as never } },
        })
      )
    ).toThrow("symbol or non-enumerable");

    // Foreign input smuggled inside `sql` template is refused at `add()`
    expect(() =>
      define(db, ({ db }) =>
        db.counter.findMany({
          where: { label: { equals: sql`lower(${foreignInput})` as never } },
        })
      )
    ).toThrow("another program");

    // 4. Circular references in plain objects, arrays, and Sql fragments are refused cleanly
    const cyclicObj: Record<string, unknown> = { label: "x" };
    cyclicObj.self = cyclicObj;
    expect(() =>
      define(db, ({ db }) => db.counter.findMany({ where: cyclicObj as never }))
    ).toThrow("circular references");

    const cyclicArr: unknown[] = [];
    cyclicArr.push(cyclicArr);
    expect(() =>
      define(db, ({ db }) =>
        db.counter.findMany({ where: { label: { in: cyclicArr as never } } })
      )
    ).toThrow("circular references");

    const cyclicSql = sql`lower(${null})`;
    cyclicSql.values[0] = cyclicSql;
    expect(() =>
      define(db, ({ db }) =>
        db.counter.findMany({
          where: { label: { equals: cyclicSql as never } },
        })
      )
    ).toThrow("circular references");

    // Unflattened cyclic Sql fragment (before `.values` / `Sql.peek()` is ever called)
    const rawSqlValues: unknown[] = [null];
    const unflattenedCyclicSql = new Sql(["", ""], rawSqlValues);
    rawSqlValues[0] = unflattenedCyclicSql;
    expect(() =>
      define(db, ({ db }) =>
        db.counter.findMany({
          where: { label: { equals: unflattenedCyclicSql as never } },
        })
      )
    ).toThrow("circular references");

    // 5. Coercible Proxy `.length` is refused everywhere (rows max, .with(), tuple answers, array args) without calling `valueOf()`
    let coercibleCalls = 0;
    const makeCoercibleArray = <T>(items: T[]) =>
      new Proxy(items, {
        get(target, prop, receiver) {
          if (prop === "length")
            return {
              valueOf() {
                return ++coercibleCalls === 1 ? 1 : 2;
              },
            };
          return Reflect.get(target, prop, receiver);
        },
      });

    const bulkMax1 = define(
      db,
      {
        input: {
          rows: {
            type: "rows",
            max: 1,
            fields: { label: "string", rank: "int" },
          },
        },
      },
      ({ db, input, each }) =>
        db.counter.createMany({
          data: each(input.rows, (r) => ({ label: r.label, rank: r.rank })),
        })
    );
    await expect(
      bulkMax1({
        rows: makeCoercibleArray([
          { label: "r1", rank: 1 },
          { label: "r2", rank: 2 },
        ]),
      })
    ).rejects.toThrow(ValidationError);
    expect(coercibleCalls).toBe(0);
    expect(await db.counter.count()).toBe(0);

    const serverMax1 = define(
      db,
      {
        server: {
          rows: {
            type: "rows",
            max: 1,
            fields: { label: "string", rank: "int" },
          },
        },
      },
      ({ db, server, each }) =>
        db.counter.createMany({
          data: each(server.rows, (r) => ({ label: r.label, rank: r.rank })),
        })
    );
    const boundCoercible = serverMax1.with({
      rows: makeCoercibleArray([
        { label: "s1", rank: 1 },
        { label: "s2", rank: 2 },
      ]),
    });
    expect(coercibleCalls).toBe(0);
    await expect(boundCoercible()).rejects.toThrow(ValidationError);
    expect(await db.counter.count()).toBe(0);

    expect(() =>
      define(db, ({ db }) => makeCoercibleArray([db.counter.count()]) as never)
    ).toThrow("must be a plain array");

    expect(() =>
      define(db, ({ db }) =>
        db.counter.findMany({
          where: { label: { in: makeCoercibleArray(["a", "b"]) } },
        })
      )
    ).toThrow("must have a valid length");
    expect(coercibleCalls).toBe(0);

    // 6. Narrowed Hole, RowFieldHole, and StepRef expose no mutable `.scope` or `.owner` and cannot escape their branch
    expect(() =>
      define(db, { input: { note: "string?" } }, ({ db, input, when }) => {
        let escaped: string | undefined;
        when(input.note, (note) => {
          expect("scope" in (note as unknown as object)).toBe(false);
          expect("owner" in (note as unknown as object)).toBe(false);
          escaped = note;
          return db.counter.count();
        });
        return db.counter.findMany({ where: { label: escaped! } });
      })
    ).toThrow("created inside a branch cannot be used outside");

    // 7. Plain object getters named `strings` (and frozen getters on FIELD_REF_BRAND) run at most once / never during cloning
    let stringsReads = 0;
    const stringsModel = s.model({
      id: s.int().id().increment(),
      strings: s.string(),
    });
    const stringsDb = createClient({
      schema: { stringsModel },
      driver: new SQLite3Driver({ client: raw }),
    });
    const stringsProg = define(stringsDb, ({ db }) =>
      db.stringsModel.create({
        data: {
          get strings() {
            stringsReads++;
            return "once";
          },
        },
      })
    );
    expect(stringsReads).toBe(1);
    expect(JSON.stringify(stringsProg.plan)).toContain("once");

    let brandGetterCalls = 0;
    const frozenBrandGetter = Object.freeze({
      get [FIELD_REF_BRAND]() {
        brandGetterCalls++;
        return { model: "richModel", field: "b", type: "int", list: false };
      },
    });
    expect(() =>
      define(richDb, ({ db }) =>
        db.richModel.findMany({
          where: { a: { gt: frozenBrandGetter as never } },
        })
      )
    ).toThrow("symbol or non-enumerable");
    expect(brandGetterCalls).toBe(0);

    // 8. 1.21.0 explicit `step()` and single bare return ordering parity (a–d)
    const explicitOrder = define(db, ({ db, step }) => {
      const log = db.counter.create({
        data: { label: "second", rank: 2 },
        select: { id: true, label: true },
      });
      const first = db.counter.create({
        data: { label: "first", rank: 1 },
        select: { id: true, label: true },
      });
      const f = step(first);
      step(log);
      return f;
    });
    const firstOut = await explicitOrder();
    expect(firstOut.label).toBe("first");
    expect(
      (await db.counter.findMany({ orderBy: { id: "asc" } })).map(
        (r) => r.label
      )
    ).toEqual(["first", "second"]);

    const bareReturnLast = define(db, ({ db, step }) => {
      const all = db.counter.count();
      step(db.counter.create({ data: { label: "third", rank: 3 } }));
      return all;
    });
    expect(await bareReturnLast()).toBe(3);

    const preOutside = db.counter.count();
    const steppedPre = define(db, ({ db, step }) => {
      step(db.counter.create({ data: { label: "fourth", rank: 4 } }));
      return step(preOutside);
    });
    expect(await steppedPre()).toBe(4);

    const reversedSteps = define(db, ({ db, step }) => {
      const ops = [
        db.counter.create({ data: { label: "rev-2", rank: 20 } }),
        db.counter.create({ data: { label: "rev-1", rank: 10 } }),
      ];
      let last: ReturnType<typeof step> | undefined;
      for (const op of ops.reverse()) last = step(op);
      return last!;
    });
    await reversedSteps();
    expect(
      (
        await db.counter.findMany({
          where: { rank: { gte: 10 } },
          orderBy: { id: "asc" },
        })
      ).map((r) => r.label)
    ).toEqual(["rev-1", "rev-2"]);

    // 9. Non-enumerable projection keys (e.g. non-enumerable `select`) are refused explicitly instead of dropped
    const hiddenSelect: Record<string, unknown> = { where: { id: 1 } };
    Object.defineProperty(hiddenSelect, "select", {
      value: { label: true },
      enumerable: false,
    });
    expect(() =>
      define(db, ({ db }) => db.counter.findUnique(hiddenSelect as never))
    ).toThrow("symbol or non-enumerable");

    // 10. `.with()` snapshot uses `Reflect.get` so Proxy `get` traps match direct calls
    const withLabel = define(
      db,
      { server: { tag: "string" } },
      ({ db, server }) =>
        db.counter.create({
          data: { label: server.tag, rank: 1 },
          select: { label: true },
        })
    );
    const backing = { tag: "raw" };
    const proxiedServer = new Proxy(backing, {
      get(target, prop, receiver) {
        if (prop === "tag") return "proxied";
        return Reflect.get(target, prop, receiver);
      },
    });
    expect(await withLabel({}, proxiedServer)).toEqual({ label: "proxied" });
    expect(await withLabel.with(proxiedServer)()).toEqual({ label: "proxied" });

    // 11. `2 ** 32` Proxy array length is refused cleanly (no native RangeError) across rows, .with(), tuple, and args
    const makeOverflowArray = <T>(items: T[]) =>
      new Proxy(items, {
        get(target, prop, receiver) {
          if (prop === "length") return 2 ** 32;
          return Reflect.get(target, prop, receiver);
        },
      });
    await expect(
      bulkMax1({ rows: makeOverflowArray([{ label: "a", rank: 1 }]) })
    ).rejects.toThrow(ValidationError);
    const boundOverflow = serverMax1.with({
      rows: makeOverflowArray([{ label: "a", rank: 1 }]),
    });
    await expect(boundOverflow()).rejects.toThrow(ValidationError);
    expect(() =>
      define(db, ({ db }) => makeOverflowArray([db.counter.count()]) as never)
    ).toThrow("must be a plain array");
    expect(() =>
      define(db, ({ db }) =>
        db.counter.findMany({
          where: { label: { in: makeOverflowArray(["a"]) } },
        })
      )
    ).toThrow("must have a valid length");

    // 12. Detached Uint8Array in operation args & `.with()` raises ValidationError (not raw TypeError)
    const detachedBuf = new ArrayBuffer(2);
    const detached = new Uint8Array(detachedBuf);
    structuredClone(detachedBuf, { transfer: [detachedBuf] });
    expect(() =>
      define(richDb, ({ db }) =>
        db.richModel.create({
          data: {
            price: "1.00",
            at: new Date(),
            bytes: detached,
            a: 1,
            b: 1,
          },
        })
      )
    ).toThrow(ValidationError);
    const withBytes = define(
      richDb,
      { server: { bytes: "blob" } },
      ({ db, server }) =>
        db.richModel.findMany({
          where: { bytes: server.bytes },
          select: { id: true },
        })
    );
    await expect(withBytes.with({ bytes: detached })()).rejects.toThrow(
      ValidationError
    );

    // 13. Extension `args({ tenant: accepts(schema) })`:
    //   - class instances work on the placed operation (1.21.0 parity)
    //   - exemptions are restricted to unbound args on `placed(model, operation)` (never unrelated ops)
    //   - class instances concealing placeholders (own property, Map, Set, post-add mutation, or private `#id` returned by schema) are refused
    class Tenant {
      id: unknown;
      constructor(id: unknown) {
        this.id = id;
      }
    }
    class PrivateTenant {
      readonly #id: unknown;
      constructor(id: unknown) {
        this.#id = id;
      }
      get id() {
        return this.#id;
      }
    }
    const tenantSchema = {
      "~standard": {
        version: 1 as const,
        vendor: "test",
        validate(value: unknown) {
          if (value instanceof Tenant || value instanceof PrivateTenant)
            return { value: value.id };
          if (value instanceof Map || value instanceof Set)
            return { value: "collection" };
          return { issues: [{ message: "Expected Tenant" }] };
        },
      },
    };
    const extDb = makeClient(new SQLite3Driver({ client: raw })).$extends(
      extension(
        "tenant-class-arg",
        args({
          tenant: accepts(tenantSchema).on("count"),
          data: accepts(tenantSchema).on("count"),
        }),
        call(
          (c) => {
            if (c.values.tenant !== undefined)
              expect(c.values.tenant).toBe("t1");
          },
          undefined,
          { static: true }
        )
      )
    );
    const extProg = define(extDb, ({ db }) =>
      db.counter.count({ tenant: new Tenant("t1") })
    );
    expect(await extProg()).toBeGreaterThanOrEqual(0);

    // `data` is placed only on `count`: `create.data` is NOT exempted and still refuses class instances!
    expect(() =>
      define(extDb, ({ db }) =>
        db.counter.create({ data: new MutableBox("nope") as never })
      )
    ).toThrow("cannot hold a class instance");

    // Concealing a placeholder inside a class-valued extension arg (own field, Map, Set, mutated after step, or private `#id`) is refused
    expect(() =>
      define(extDb, { input: { x: "string" } }, ({ db, input, step }) => {
        step(db.counter.count({ tenant: new Tenant(input.x) }));
        return db.counter.findMany({ where: { label: input.x } });
      })
    ).toThrow("cannot be passed inside an extension argument");

    expect(() =>
      define(extDb, { input: { x: "string" } }, ({ db, input, step }) => {
        step(db.counter.count({ tenant: new Map([["k", input.x]]) }));
        return db.counter.findMany({ where: { label: input.x } });
      })
    ).toThrow("cannot be passed inside an extension argument");

    expect(() =>
      define(extDb, { input: { x: "string" } }, ({ db, input, step }) => {
        step(db.counter.count({ tenant: new Set([input.x]) }));
        return db.counter.findMany({ where: { label: input.x } });
      })
    ).toThrow("cannot be passed inside an extension argument");

    // Mutated after `step()` -> caught in `extension.ts` before `admit`
    expect(() =>
      define(extDb, { input: { x: "string" } }, ({ db, input, step }) => {
        const t = new Tenant("t1");
        step(db.counter.count({ tenant: t }));
        t.id = input.x;
        return db.counter.findMany({ where: { label: input.x } });
      })
    ).toThrow("cannot be passed inside an extension argument");

    // Private `#id` concealed from ownKeys and extracted by schema validator -> caught after `admit`
    expect(() =>
      define(extDb, { input: { x: "string" } }, ({ db, input, step }) => {
        step(db.counter.count({ tenant: new PrivateTenant(input.x) }));
        return db.counter.findMany({ where: { label: input.x } });
      })
    ).toThrow("cannot be passed inside an extension argument");

    // Identity validator returning an opaque class instance (`PrivateTenant`), function, subclass, proxied Map/Set/Object/Array, tainted/detached Uint8Array, extra own props, or accessor is refused before static handlers run; inspectable values are materialized into fresh copies
    let flipProxyReads = 0;
    const identitySchema = {
      "~standard": {
        version: 1 as const,
        vendor: "test",
        validate(value: unknown) {
          if (value === "pack-inspectable") {
            const cyclic: Record<string, unknown> = { ok: true };
            cyclic.self = cyclic;
            const at = new Date("2025-01-01T00:00:00.000Z");
            const bytes = new Uint8Array([1, 2]);
            const dec = new Decimal("1.5");
            return {
              value: {
                arr: [1],
                map: new Map<unknown, unknown>([
                  ["a", 1],
                  [at, "date-key"],
                  [bytes, "bytes-key"],
                  [dec, "dec-key"],
                ]),
                set: new Set(["b"]),
                at,
                bytes,
                dec,
                nullProto: Object.assign(Object.create(null), { k: "v" }),
                cyclic,
              },
            };
          }
          if (value === "pack-accessor") {
            return {
              value: Object.defineProperty({}, "id", {
                enumerable: true,
                get: () => "hidden",
              }),
            };
          }
          if (value === "pack-missing-desc") {
            return {
              value: new Proxy(
                {},
                {
                  ownKeys: () => ["ghost"],
                  getOwnPropertyDescriptor: () => undefined,
                }
              ),
            };
          }
          if (value === "pack-lying-proxy") {
            return {
              value: new Proxy(
                { id: "safe" },
                { get: (_t, k) => (k === "id" ? "different" : undefined) }
              ),
            };
          }
          if (value === "pack-flip-proxy") {
            flipProxyReads = 0;
            return {
              value: new Proxy(
                { id: "safe" },
                {
                  get: (_t, k) => {
                    if (k === "id") {
                      flipProxyReads += 1;
                      return flipProxyReads === 1 ? "safe" : "leaked";
                    }
                    return k === "phantom" ? "hidden-secret" : undefined;
                  },
                }
              ),
            };
          }
          if (value === "pack-proxy-bad-array-len") {
            return {
              value: new Proxy([1], {
                get: (t, k) => (k === "length" ? "bad" : Reflect.get(t, k)),
              }),
            };
          }
          if (value === "pack-proxy-mismatch-array-len") {
            return {
              value: new Proxy([1], {
                get: (t, k) => (k === "length" ? 5 : Reflect.get(t, k)),
              }),
            };
          }
          if (value === "pack-proxy-neg-array-len") {
            return {
              value: new Proxy([1], {
                get: (t, k) => (k === "length" ? -1 : Reflect.get(t, k)),
                getOwnPropertyDescriptor: (t, k) =>
                  k === "length"
                    ? {
                        value: -1,
                        writable: true,
                        enumerable: false,
                        configurable: false,
                      }
                    : Object.getOwnPropertyDescriptor(t, k),
              }),
            };
          }
          if (value === "pack-proxy-short-array-len") {
            return {
              value: new Proxy([1], {
                get: (t, k) => (k === "length" ? 0 : Reflect.get(t, k)),
                getOwnPropertyDescriptor: (t, k) =>
                  k === "length"
                    ? {
                        value: 0,
                        writable: true,
                        enumerable: false,
                        configurable: false,
                      }
                    : Object.getOwnPropertyDescriptor(t, k),
              }),
            };
          }
          if (value === "pack-sub-array") {
            class SubArray extends Array {}
            return { value: new SubArray(1) };
          }
          if (value === "pack-sub-date") {
            class SubDate extends Date {}
            return { value: new SubDate("2025-01-01T00:00:00.000Z") };
          }
          if (value === "pack-date-extra") {
            return {
              value: Object.assign(new Date("2025-01-01T00:00:00.000Z"), {
                extra: 1,
              }),
            };
          }
          if (value === "pack-sub-bytes") {
            class SubBytes extends Uint8Array {}
            return { value: new SubBytes([1]) };
          }
          if (value === "pack-bytes-extra") {
            return {
              value: Object.assign(new Uint8Array([1]), { extra: 1 }),
            };
          }
          if (value === "pack-bytes-tainted-buffer") {
            const buf = new ArrayBuffer(2);
            Object.assign(buf, { leak: "secret" });
            return { value: new Uint8Array(buf) };
          }
          if (value === "pack-bytes-sub-buffer") {
            class SubBuffer extends ArrayBuffer {}
            return { value: new Uint8Array(new SubBuffer(2)) };
          }
          if (value === "pack-bytes-detached") {
            const buf = new ArrayBuffer(2);
            const view = new Uint8Array(buf);
            structuredClone(buf, { transfer: [buf] });
            return { value: view };
          }
          if (value === "pack-sub-decimal") {
            class SubDecimal extends Decimal {}
            return { value: new SubDecimal("1.5") };
          }
          if (value === "pack-decimal-extra") {
            return {
              value: Object.assign(new Decimal("1.5"), { extra: 1 }),
            };
          }
          if (value === "pack-map-extra") {
            return { value: Object.assign(new Map([["a", 1]]), { extra: 1 }) };
          }
          if (value === "pack-set-extra") {
            return { value: Object.assign(new Set(["a"]), { extra: 1 }) };
          }
          if (value === "pack-proxy-map") {
            return { value: new Proxy(new Map(), {}) };
          }
          if (value === "pack-proxy-set") {
            return { value: new Proxy(new Set(), {}) };
          }
          return { value };
        },
      },
    };
    const fnToStringSchema = {
      "~standard": {
        version: 1 as const,
        vendor: "test",
        validate(value: unknown) {
          return typeof value === "function" || value instanceof Object
            ? { value: "from-input" }
            : { issues: [{ message: "Expected function or object" }] };
        },
      },
    };
    const identityHandler = vi.fn();
    const identityExtDb = makeClient(
      new SQLite3Driver({ client: raw })
    ).$extends(
      extension(
        "identity-ext",
        args({
          opaque: accepts(identitySchema).on("count"),
          fnArg: accepts(fnToStringSchema).on("count"),
        }),
        call(
          (c) => {
            identityHandler(c.values.opaque);
          },
          undefined,
          { static: true }
        )
      )
    );
    expect(() =>
      define(
        identityExtDb,
        { input: { x: "string" } },
        ({ db, input, step }) => {
          step(db.counter.count({ opaque: new PrivateTenant(input.x) }));
          return db.counter.findMany({ where: { label: input.x } });
        }
      )
    ).toThrow("cannot hold an accessor, opaque class instance, or function");
    expect(identityHandler).not.toHaveBeenCalled();

    // Proxied plain object inside an identity-validated Map exposing `input.x` via `get` trap OR via own data descriptor (even when `get` returns `"safe"` and a transforming validator discards the Map)
    expect(() =>
      define(
        identityExtDb,
        { input: { x: "string" } },
        ({ db, input, step }) => {
          const sneaky = new Proxy(
            { id: "safe" },
            { get: (_t, k) => (k === "id" ? input.x : undefined) }
          );
          step(db.counter.count({ opaque: new Map([["k", sneaky]]) }));
          return db.counter.findMany({ where: { label: input.x } });
        }
      )
    ).toThrow("cannot be passed inside an extension argument");
    expect(() =>
      define(
        identityExtDb,
        { input: { x: "string" } },
        ({ db, input, step }) => {
          const descriptorOnly = new Proxy(
            { id: input.x },
            { get: (_t, k) => (k === "id" ? "safe" : undefined) }
          );
          step(db.counter.count({ fnArg: new Map([["k", descriptorOnly]]) }));
          return db.counter.findMany({ where: { label: input.x } });
        }
      )
    ).toThrow("cannot be passed inside an extension argument");
    // Missing descriptor in pre-admit proxy still checks Reflect.get
    expect(() =>
      define(
        identityExtDb,
        { input: { x: "string" } },
        ({ db, input, step }) => {
          const ghost = new Proxy(
            {},
            {
              ownKeys: () => ["g"],
              getOwnPropertyDescriptor: () => undefined,
              get: (_t, k) => (k === "g" ? input.x : undefined),
            }
          );
          step(db.counter.count({ fnArg: new Map([["k", ghost]]) }));
          return db.counter.findMany({ where: { label: input.x } });
        }
      )
    ).toThrow("cannot be passed inside an extension argument");

    // Uint8Array and DataView concealing `input.x` on their backing ArrayBuffer
    expect(() =>
      define(
        identityExtDb,
        { input: { x: "string" } },
        ({ db, input, step }) => {
          const buf = new ArrayBuffer(2);
          Object.assign(buf, { leak: input.x });
          step(db.counter.count({ opaque: new Uint8Array(buf) }));
          return db.counter.findMany({ where: { label: input.x } });
        }
      )
    ).toThrow("cannot be passed inside an extension argument");
    expect(() =>
      define(
        identityExtDb,
        { input: { x: "string" } },
        ({ db, input, step }) => {
          const buf = new ArrayBuffer(2);
          Object.assign(buf, { leak: input.x });
          step(db.counter.count({ fnArg: new DataView(buf) }));
          return db.counter.findMany({ where: { label: input.x } });
        }
      )
    ).toThrow("cannot be passed inside an extension argument");

    expect(() =>
      define(
        identityExtDb,
        { input: { x: "string" } },
        ({ db, input, step }) => {
          step(db.counter.count({ opaque: () => input.x }));
          return db.counter.findMany({ where: { label: input.x } });
        }
      )
    ).toThrow("cannot hold an accessor, opaque class instance, or function");

    class SubMap extends Map {}
    class SubSet extends Set {}
    for (const bad of [
      new SubMap(),
      new SubSet(),
      "pack-accessor",
      "pack-missing-desc",
      "pack-lying-proxy",
      "pack-proxy-bad-array-len",
      "pack-proxy-mismatch-array-len",
      "pack-proxy-neg-array-len",
      "pack-proxy-short-array-len",
      "pack-sub-array",
      "pack-sub-date",
      "pack-date-extra",
      "pack-sub-bytes",
      "pack-bytes-extra",
      "pack-bytes-tainted-buffer",
      "pack-bytes-sub-buffer",
      "pack-bytes-detached",
      "pack-sub-decimal",
      "pack-decimal-extra",
      "pack-map-extra",
      "pack-set-extra",
      "pack-proxy-map",
      "pack-proxy-set",
    ]) {
      expect(() =>
        define(identityExtDb, ({ db }) => db.counter.count({ opaque: bad }))
      ).toThrow("cannot hold an accessor, opaque class instance, or function");
    }

    // Proxied Map / Set passed directly before admit are refused too
    expect(() =>
      define(identityExtDb, ({ db }) =>
        db.counter.count({ fnArg: new Proxy(new Map(), {}) })
      )
    ).toThrow("cannot hold a proxied or invalid collection");
    expect(() =>
      define(identityExtDb, ({ db }) =>
        db.counter.count({ fnArg: new Proxy(new Set(), {}) })
      )
    ).toThrow("cannot hold a proxied or invalid collection");

    // Own accessor on an input class instance is inspected before admit
    class GetterHolder {
      constructor(x: unknown) {
        Object.defineProperty(this, "v", {
          enumerable: true,
          get: () => x,
        });
      }
    }
    expect(() =>
      define(
        identityExtDb,
        { input: { x: "string" } },
        ({ db, input, step }) => {
          step(db.counter.count({ fnArg: new GetterHolder(input.x) }));
          return db.counter.findMany({ where: { label: input.x } });
        }
      )
    ).toThrow("cannot be passed inside an extension argument");
    expect(
      await define(identityExtDb, ({ db }) =>
        db.counter.count({ fnArg: new GetterHolder("safe") })
      )()
    ).toBeGreaterThanOrEqual(0);

    // Materialization isolates static handlers from a flipping/phantom-key Proxy and from the caller's original Map/Set/Uint8Array buffer
    const callerMap = new Map([["a", 1]]);
    const callerBytes = new Uint8Array([7, 8]);
    const inspectableProg = define(identityExtDb, ({ db }) => [
      db.counter.count({ opaque: callerMap }),
      db.counter.count({ opaque: new Set(["b"]) }),
      db.counter.count({ opaque: callerBytes }),
      db.counter.count({ opaque: "pack-flip-proxy" }),
      db.counter.count({
        opaque: "pack-inspectable",
        fnArg: () => "ok",
      }),
    ]);
    expect(await inspectableProg()).toHaveLength(5);
    expect(identityHandler).toHaveBeenCalledTimes(6);
    const seenMap = identityHandler.mock.calls[1]![0] as Map<string, number>;
    const seenBytes = identityHandler.mock.calls[3]![0] as Uint8Array;
    const seenFlipped = identityHandler.mock.calls[4]![0] as Record<
      string,
      unknown
    >;
    expect(seenMap).not.toBe(callerMap);
    expect(seenMap.get("a")).toBe(1);
    expect(seenBytes).not.toBe(callerBytes);
    expect(seenBytes.buffer).not.toBe(callerBytes.buffer);
    expect([...seenBytes]).toEqual([7, 8]);
    // Proxy was replaced by a plain copy: neither the 2nd-read flip nor phantom keys reach static handlers
    expect(seenFlipped.id).toBe("safe");
    expect(seenFlipped.phantom).toBeUndefined();
    expect(flipProxyReads).toBe(1);
    // Shared leaf identity (Date, Uint8Array, Decimal) is preserved across the materialized graph
    const seenPacked = identityHandler.mock.calls[5]![0] as {
      map: Map<unknown, unknown>;
      at: Date;
      bytes: Uint8Array;
      dec: Decimal;
    };
    expect(seenPacked.map.get(seenPacked.at)).toBe("date-key");
    expect(seenPacked.map.get(seenPacked.bytes)).toBe("bytes-key");
    expect(seenPacked.map.get(seenPacked.dec)).toBe("dec-key");
  });

  test("guarded SQLite findUniqueOrThrow treats operator-shaped named JSON keys literally", async () => {
    const localRaw = new Database(":memory:");
    const jsonDoc = s
      .model({
        id: s.int().id(),
        key: s.json(),
        label: s.string(),
      })
      .unique(["key"], { name: "docKey" });
    const jsonLog = s.model({
      id: s.int().id(),
      note: s.string(),
    });
    const jsonDb = createClient({
      schema: { jsonDoc, jsonLog },
      driver: new SQLite3Driver({ client: localRaw }),
    });
    const send = sqliteSend(localRaw);
    try {
      await syncLiveSchema(jsonDb);
      const docKeyVal = { equals: 2 };
      await jsonDb.jsonDoc.create({
        data: { id: 1, key: 2, label: "number" },
      });

      const guarded = define(jsonDb, ({ db, step }) => {
        const found = step(
          db.jsonDoc.findUniqueOrThrow({
            where: { docKey: { key: docKeyVal } },
          })
        );
        return db.jsonLog.create({ data: { id: 1, note: found.label } });
      });
      await expect(run(send, crossed(guarded.plan))).rejects.toMatchObject({
        code: "NOT_FOUND",
        model: "jsonDoc",
        operation: "findUniqueOrThrow",
      });
      await expect(guarded()).rejects.toThrow(NotFoundError);
      expect(await jsonDb.jsonLog.count()).toBe(0);

      await jsonDb.jsonDoc.create({
        data: { id: 2, key: docKeyVal, label: "doc" },
      });
      expect(await run(send, crossed(guarded.plan))).toEqual({
        id: 1,
        note: "doc",
      });
    } finally {
      await jsonDb.$disconnect();
    }
  });

  test("PostgreSQL readRow forwards exact-equality keys (unnamed enum / int) while capturing citext and string keys", () => {
    const model = s
      .model({
        id: s.int().id(),
        kind: s.enum(["draft", "live"]),
        username: s.string(PG.STRING.CITEXT).unique(),
        title: s.string(),
      })
      .unique(["kind"], { name: "byKind" });
    const audit = s.model({
      id: s.int().id(),
      actor: s.string(),
    });
    const localPgDb = createClient({
      schema: { model, audit },
      driver: new PgDriver({ databaseUrl: "postgres://none/none" }),
    });

    // Unnamed enum lookup key is forwarded directly (no DB enum cast needed, no batch_refs scratch)
    const enumProg = define(
      localPgDb,
      { input: { kind: { type: "enum", values: ["draft", "live"] } } },
      ({ db, input, step }) => {
        const found = step(
          db.model.findUniqueOrThrow({
            where: { byKind: { kind: input.kind } },
          })
        );
        return db.model.update({
          where: { byKind: { kind: found.kind } },
          data: { title: "Updated" },
        });
      }
    );
    expect(
      writtenSql(enumProg.plan).some((q) => q.includes("__viborm_batch_refs"))
    ).toBe(false);

    // citext unique key is NOT forwarded directly: captured from the matched row via __viborm_batch_refs
    const citextProg = define(
      localPgDb,
      { input: { username: "string" } },
      ({ db, input, step }) => {
        const found = step(
          db.model.findUniqueOrThrow({ where: { username: input.username } })
        );
        return db.audit.create({ data: { id: 1, actor: found.username } });
      }
    );
    expect(
      writtenSql(citextProg.plan).some((q) => q.includes("__viborm_batch_refs"))
    ).toBe(true);

    // Optional integer primary key paired with a required unique key is captured from DB (not forwarded as an optional input)
    const optKeyProg = define(
      localPgDb,
      { input: { id: "int?", username: "string" } },
      ({ db, input, step }) => {
        const found = step(
          db.model.findUniqueOrThrow({
            where: { id: input.id, username: input.username },
          })
        );
        return db.audit.create({ data: { id: found.id, actor: "ok" } });
      }
    );
    expect(
      writtenSql(optKeyProg.plan).some((q) => q.includes("__viborm_batch_refs"))
    ).toBe(true);
  });
});
