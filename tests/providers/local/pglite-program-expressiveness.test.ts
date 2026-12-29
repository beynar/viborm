/**
 * Live PGlite (PostgreSQL 18.3) parity & regression suite for VibORM Programs v2:
 * - Phase 0: GEQO planner regression (`geqo_threshold = 2, geqo_seed = 0`),
 *            unified PG CTE for answering/capture/guard-only `readRow`, atomic rollback.
 * - Phase 1: composite record & tuple answers.
 * - Phase 2: `when` & `match` with `u: 1 | 2` scratch skipping & activation.
 * - Phase 3: `each()` bulk `createMany` with `permissions()` (`COALESCE` on row 0 of
 *            every chunk including trailing singletons), `select` (scalar + relation CTE),
 *            `skipDuplicates: true`, mixed `null` / non-`null` (`foldKnownNulls`), and
 *            atomic multi-chunk rollback when chunk 2 fails a guard or unique constraint.
 */
import { createClient } from "@client/client";
import { PGliteDriver } from "@drivers/pglite";
import { PGlite } from "@electric-sql/pglite";
import { citext } from "@electric-sql/pglite/contrib/citext";
import { ForbiddenError, NotFoundError } from "@errors";
import { s } from "@schema";
import { PG } from "@schema/scalars/native-types";
import { permissions } from "@src/permissions";
import { define } from "@src/program";
import { pgSend, run } from "@src/program/run-entry";
import { syncLiveSchema } from "@tests/fixtures/sync-schema";
import { v } from "@validation/primitives/v";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "vitest";

const org = s
  .model({
    id: s.string().id(),
    name: s.string(),
    orders: s.toMany(() => order),
    items: s.toMany(() => item),
  })
  .map("orgs");

const order = s
  .model({
    id: s.string().id().ulid(),
    orgId: s.string(),
    title: s.string(),
    status: s.enum(["draft", "live"]),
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
    sku: s.string().unique(),
    qty: s.int(),
    price: s.decimal({ precision: 10, scale: 2 }),
    note: s.string().nullable(),
    tags: s.string().array().nullable(),
    order: s
      .toOne(() => order)
      .fields("orderId")
      .references("id"),
    org: s
      .toOne(() => org)
      .fields("orgId")
      .references("id"),
  })
  .map("items");

const schema = { org, order, item };
const crossed = <T>(plan: T): T => JSON.parse(JSON.stringify(plan));

describe("PGlite Programs v2 live parity & regressions", () => {
  const client = new PGlite();
  const driver = new PGliteDriver({ client });
  const baseDb = createClient({ schema, driver });
  const actorSchema = v.object({ orgId: v.string() });
  const db = baseDb.$extends(
    permissions({
      actor: actorSchema,
      models: {
        org: { read: { id: { actor: "orgId" } } },
        order: {
          read: { orgId: { actor: "orgId" } },
          create: { orgId: { actor: "orgId" } },
          update: { orgId: { actor: "orgId" } },
          delete: { orgId: { actor: "orgId" } },
        },
        item: {
          read: { orgId: { actor: "orgId" } },
          create: {
            orgId: { actor: "orgId" },
            OR: [{ note: null }, { note: { not: "banned" } }],
          },
        },
      },
    })
  );
  const send = pgSend(client);

  beforeAll(async () => {
    await syncLiveSchema(baseDb);
  });

  afterAll(async () => {
    await baseDb.$disconnect();
    await client.close();
  });

  beforeEach(async () => {
    await client.exec(
      "DELETE FROM items; DELETE FROM orders; DELETE FROM orgs;"
    );
    await baseDb.org.createMany({
      data: [
        { id: "o1", name: "Acme" },
        { id: "o2", name: "Other" },
      ],
    });
  });

  test("GEQO planner regression (geqo_threshold = 2, geqo_seed = 0): answering findUniqueOrThrow raises NotFoundError and rolls back", async () => {
    const o1 = await baseDb.order.create({
      data: { orgId: "o1", title: "Mine", status: "draft" },
    });
    const o2 = await baseDb.order.create({
      data: { orgId: "o2", title: "Theirs", status: "draft" },
    });
    const prog = define(
      db,
      { input: { id: "string", nextTitle: "string" } },
      ({ db, input, step }) => {
        const prior = step(
          db.order.findUniqueOrThrow({
            where: { id: input.id },
            select: { id: true, title: true, org: { select: { name: true } } },
          })
        );
        step(
          db.order.update({
            where: { id: input.id },
            data: { title: input.nextTitle },
          })
        );
        return prior;
      }
    );

    await client.exec("SET geqo_threshold = 2; SET geqo_seed = 0;");
    try {
      // Authorized row succeeds and returns prior snapshot + nested org projection.
      const res = await prog(
        { id: o1.id, nextTitle: "Updated" },
        { actor: { orgId: "o1" } }
      );
      expect(res).toEqual({
        id: o1.id,
        title: "Mine",
        org: { name: "Acme" },
      });
      // Unauthorized row (belongs to o2) MUST raise NotFoundError even under GEQO!
      await expect(
        prog({ id: o2.id, nextTitle: "Hijacked" }, { actor: { orgId: "o1" } })
      ).rejects.toThrow(NotFoundError);
      // Missing row MUST raise NotFoundError under GEQO!
      await expect(
        prog(
          { id: "01ARZ3NDEKTSV4RRFFQ69G5FAV", nextTitle: "Nope" },
          { actor: { orgId: "o1" } }
        )
      ).rejects.toThrow(NotFoundError);
      // o2 remained untouched.
      expect(
        (await baseDb.order.findUnique({ where: { id: o2.id } }))?.title
      ).toBe("Theirs");
    } finally {
      await client.exec("RESET geqo_threshold; RESET geqo_seed;");
    }
  });

  test("composite + when + each() judged multi-chunk with PG COALESCE on trailing singleton, relation RETURNING CTE, skipDuplicates, null/non-null, and atomic rollback", async () => {
    const workflow = define(
      db,
      {
        input: {
          orgId: "string",
          title: "string",
          items: {
            type: "rows",
            optional: true,
            fields: {
              sku: "string",
              qty: { type: "int", default: 1 },
              price: "decimal",
              note: "string | null",
              tags: "string[] | null",
            },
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
        const inserted = when(input.items, (items) =>
          db.item.createMany({
            data: each(items, (row) => ({
              orderId: created.id,
              orgId: input.orgId,
              sku: row.sku,
              qty: row.qty,
              price: row.price,
              note: row.note,
              tags: row.tags,
            })),
            skipDuplicates: true,
            select: {
              id: true,
              sku: true,
              qty: true,
              price: true,
              note: true,
              tags: true,
            },
          })
        );
        return { order: created, items: inserted };
      }
    );

    // Force multi-chunk: 3 rows -> chunk 1 (2 rows) + chunk 2 (1 singleton row with COALESCE!)
    // 1 row = 8 params + 2 guard params = 10 -> mp = 20 gives 2 rows in chunk 1, 1 singleton row in chunk 2!
    const basePlan = crossed(workflow.plan);
    const chunkedPlan = {
      ...basePlan,
      statements: basePlan.statements.map((st) =>
        "r" in st ? { ...st, mp: 20 } : st
      ),
    };

    const out = await run(
      send,
      chunkedPlan,
      {
        orgId: "o1",
        title: "Order PG",
        items: [
          { sku: "SKU-1", price: "10.50", note: null, tags: ["a", "b"] },
          { sku: "SKU-2", qty: 3, price: "2.00", note: "ok", tags: null },
          { sku: "SKU-3", price: "99.99", note: null, tags: [] },
        ],
      },
      { actor: { orgId: "o1" } }
    );
    expect(out.order.title).toBe("Order PG");
    expect(out.items).toHaveLength(3);
    expect(
      out.items!.map((r) => [r.sku, r.qty, String(r.price), r.note, r.tags])
    ).toEqual([
      ["SKU-1", 1, "10.5", null, ["a", "b"]],
      ["SKU-2", 3, "2", "ok", null],
      ["SKU-3", 1, "99.99", null, []],
    ]);

    // Atomic rollback across chunks: chunk 1 valid (SKU-4, SKU-5), chunk 2 forbidden (note: "banned") -> ENTIRE transaction (including parent order!) rolls back!
    await expect(
      run(
        send,
        chunkedPlan,
        {
          orgId: "o1",
          title: "Should Rollback",
          items: [
            { sku: "SKU-4", price: "1.00", note: "ok", tags: null },
            { sku: "SKU-5", price: "2.00", note: null, tags: null },
            { sku: "SKU-6", price: "3.00", note: "banned", tags: null },
          ],
        },
        { actor: { orgId: "o1" } }
      )
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    // Also via `workflow(...)` direct call -> ForbiddenError!
    await expect(
      workflow(
        {
          orgId: "o1",
          title: "Also Rollback",
          items: [{ sku: "SKU-7", price: "1.00", note: "banned", tags: null }],
        },
        { actor: { orgId: "o1" } }
      )
    ).rejects.toThrow(ForbiddenError);

    // Only the 1 successful order & 3 items exist!
    expect(await baseDb.order.count()).toBe(1);
    expect(await baseDb.item.count()).toBe(3);

    // Omitting optional `items` skips `each()` cleanly and returns `items: undefined`.
    const withoutItems = await run(
      send,
      chunkedPlan,
      { orgId: "o1", title: "No Items" },
      { actor: { orgId: "o1" } }
    );
    expect(withoutItems.order.title).toBe("No Items");
    expect(withoutItems.items).toBeUndefined();
  });

  test("composite NOT_FOUND sets error.step and distinct match arms write once on PGlite", async () => {
    const created = await baseDb.order.create({
      data: { orgId: "o1", title: "Start", status: "draft" },
      select: { id: true, title: true },
    });

    const compMiss = define(baseDb, ({ db, step }) => ({
      total: step(db.order.count()),
      missing: db.order.findUniqueOrThrow({
        where: { id: "01ARZ3NDEKTSV4RRFFQ69G5FAV" },
      }),
    }));
    await expect(run(send, crossed(compMiss.plan))).rejects.toMatchObject({
      code: "NOT_FOUND",
      step: 1,
      model: "order",
      operation: "findUniqueOrThrow",
    });

    const inc = define(
      baseDb,
      { input: { action: { type: "enum", values: ["rename", "publish"] } } },
      ({ db, input, match }) =>
        match(input.action, {
          rename: () =>
            db.order.update({
              where: { id: created.id! },
              data: { title: "Renamed" },
              select: { title: true, status: true },
            }),
          publish: () =>
            db.order.update({
              where: { id: created.id! },
              data: { status: "live" },
              select: { title: true, status: true },
            }),
        })
    );
    expect(await run(send, crossed(inc.plan), { action: "rename" })).toEqual({
      title: "Renamed",
      status: "draft",
    });
    expect(
      await baseDb.order.findUnique({ where: { id: created.id! } })
    ).toMatchObject({ title: "Renamed", status: "draft" });
  });

  test("citext lookup forwards stored casing (not lookup spelling) into dependent writes", async () => {
    const ciPg = new PGlite({ extensions: { citext } });
    const ciAccount = s
      .model({
        id: s.int().id(),
        username: s.string(PG.STRING.CITEXT).unique(),
      })
      .map("ci_accounts");
    const ciAudit = s
      .model({
        id: s.int().id(),
        actor: s.string(),
      })
      .map("ci_audits");
    const ciDb = createClient({
      schema: { ciAccount, ciAudit },
      driver: new PGliteDriver({ client: ciPg }),
    });
    const ciSend = pgSend(ciPg);
    try {
      await ciPg.exec("CREATE EXTENSION IF NOT EXISTS citext");
      await syncLiveSchema(ciDb);
      await ciDb.ciAccount.create({ data: { id: 1, username: "Ada" } });

      const logLogin = define(
        ciDb,
        { input: { username: "string", auditId: "int" } },
        ({ db, input, step }) => {
          const found = step(
            db.ciAccount.findUniqueOrThrow({
              where: { username: input.username },
            })
          );
          return db.ciAudit.create({
            data: { id: input.auditId, actor: found.username },
          });
        }
      );

      expect(
        await run(ciSend, crossed(logLogin.plan), {
          username: "ada",
          auditId: 10,
        })
      ).toEqual({ id: 10, actor: "Ada" });
      expect(await ciDb.ciAudit.findUnique({ where: { id: 10 } })).toEqual({
        id: 10,
        actor: "Ada",
      });
    } finally {
      await ciDb.$disconnect();
      await ciPg.close();
    }
  });

  test("unnamed PostgreSQL enum lookup key forwards cleanly into a subsequent update", async () => {
    const enumPg = new PGlite();
    const doc = s
      .model({
        id: s.int().id(),
        kind: s.enum(["draft", "live"]),
        title: s.string(),
      })
      .unique(["kind"], { name: "byKind" })
      .map("unnamed_enum_docs");
    const enumDb = createClient({
      schema: { doc },
      driver: new PGliteDriver({ client: enumPg }),
    });
    const enumSend = pgSend(enumPg);
    try {
      await syncLiveSchema(enumDb);
      await enumDb.doc.create({
        data: { id: 1, kind: "draft", title: "Before" },
      });

      const rename = define(
        enumDb,
        { input: { kind: { type: "enum", values: ["draft", "live"] } } },
        ({ db, input, step }) => {
          const found = step(
            db.doc.findUniqueOrThrow({
              where: { byKind: { kind: input.kind } },
            })
          );
          return db.doc.update({
            where: { byKind: { kind: found.kind } },
            data: { title: "After" },
            select: { id: true, kind: true, title: true },
          });
        }
      );

      expect(
        await run(enumSend, crossed(rename.plan), { kind: "draft" })
      ).toEqual({
        id: 1,
        kind: "draft",
        title: "After",
      });
      expect(await enumDb.doc.findUnique({ where: { id: 1 } })).toEqual({
        id: 1,
        kind: "draft",
        title: "After",
      });
    } finally {
      await enumDb.$disconnect();
      await enumPg.close();
    }
  });

  test("omitted optional primary key in multi-key findUniqueOrThrow captures stored id and keeps dependent updateMany scoped", async () => {
    const optPg = new PGlite();
    const project = s
      .model({
        id: s.int().id(),
        slug: s.string().unique(),
      })
      .map("opt_projects");
    const task = s
      .model({
        id: s.int().id(),
        projectId: s.int(),
        archived: s.boolean(),
      })
      .map("opt_tasks");
    const optDb = createClient({
      schema: { project, task },
      driver: new PGliteDriver({ client: optPg }),
    });
    const optSend = pgSend(optPg);
    try {
      await syncLiveSchema(optDb);
      await optDb.project.createMany({
        data: [
          { id: 1, slug: "alpha" },
          { id: 2, slug: "beta" },
        ],
      });
      await optDb.task.createMany({
        data: [
          { id: 10, projectId: 1, archived: false },
          { id: 20, projectId: 2, archived: false },
        ],
      });

      const archiveProject = define(
        optDb,
        { input: { projectId: "int?", slug: "string" } },
        ({ db, input, step }) => {
          const found = step(
            db.project.findUniqueOrThrow({
              where: { id: input.projectId, slug: input.slug },
            })
          );
          const archived = step(
            db.task.updateMany({
              where: { projectId: found.id },
              data: { archived: true },
            })
          );
          const created = step(
            db.task.create({
              data: { id: 99, projectId: found.id, archived: false },
            })
          );
          return { archived, created };
        }
      );

      const res = await run(optSend, crossed(archiveProject.plan), {
        slug: "alpha",
      });
      expect(res).toEqual({
        archived: { count: 1 },
        created: { id: 99, projectId: 1, archived: false },
      });
      // Beta's task must remain unarchived
      expect(await optDb.task.findMany({ orderBy: { id: "asc" } })).toEqual([
        { id: 10, projectId: 1, archived: true },
        { id: 20, projectId: 2, archived: false },
        { id: 99, projectId: 1, archived: false },
      ]);
    } finally {
      await optDb.$disconnect();
      await optPg.close();
    }
  });

  test("guarded PostgreSQL findUniqueOrThrow treats operator-shaped named JSON keys literally", async () => {
    const jsonPg = new PGlite();
    const jsonDoc = s
      .model({
        key: s.json(),
        label: s.string(),
      })
      .id(["key"], { name: "docKey" })
      .map("json_docs");
    const jsonLog = s
      .model({
        id: s.int().id(),
        note: s.string(),
      })
      .map("json_logs");
    const jsonDb = createClient({
      schema: { jsonDoc, jsonLog },
      driver: new PGliteDriver({ client: jsonPg }),
    });
    const jsonSend = pgSend(jsonPg);
    try {
      await syncLiveSchema(jsonDb);
      const docKeyVal = { equals: 2 };
      await jsonDb.jsonDoc.create({ data: { key: 2, label: "number" } });

      // 1. Guard-only (void) path: rawSelect with keys only
      const guardOnly = define(jsonDb, ({ db, step }) => {
        step(
          db.jsonDoc.findUniqueOrThrow({
            where: { docKey: { key: docKeyVal } },
          })
        );
        step(db.jsonLog.create({ data: { id: 1, note: "guard-only" } }));
      });
      await expect(
        run(jsonSend, crossed(guardOnly.plan))
      ).rejects.toMatchObject({
        code: "NOT_FOUND",
        model: "jsonDoc",
        operation: "findUniqueOrThrow",
      });
      await expect(guardOnly()).rejects.toThrow(NotFoundError);
      expect(await jsonDb.jsonLog.count()).toBe(0);

      // 2. Answering-only path: reader.select with projection
      const answeringGuard = define(jsonDb, ({ db, step }) => {
        const found = step(
          db.jsonDoc.findUniqueOrThrow({
            where: { docKey: { key: docKeyVal } },
            select: { label: true },
          })
        );
        step(db.jsonLog.create({ data: { id: 2, note: "answering" } }));
        return found;
      });
      await expect(
        run(jsonSend, crossed(answeringGuard.plan))
      ).rejects.toMatchObject({
        code: "NOT_FOUND",
        model: "jsonDoc",
        operation: "findUniqueOrThrow",
      });
      expect(await jsonDb.jsonLog.count()).toBe(0);

      // 3. Capture/forwarding path: rawSelect with kept fields
      const forwardingGuard = define(jsonDb, ({ db, step }) => {
        const found = step(
          db.jsonDoc.findUniqueOrThrow({
            where: { docKey: { key: docKeyVal } },
          })
        );
        return db.jsonLog.create({ data: { id: 3, note: found.label } });
      });
      await expect(
        run(jsonSend, crossed(forwardingGuard.plan))
      ).rejects.toMatchObject({
        code: "NOT_FOUND",
        model: "jsonDoc",
        operation: "findUniqueOrThrow",
      });
      expect(await jsonDb.jsonLog.count()).toBe(0);

      // Once the literal `{ equals: 2 }` document exists alongside `2`, all three match only the document
      await jsonDb.jsonDoc.create({ data: { key: docKeyVal, label: "doc" } });
      expect(await run(jsonSend, crossed(guardOnly.plan))).toBeUndefined();
      expect(await run(jsonSend, crossed(answeringGuard.plan))).toEqual({
        label: "doc",
      });
      expect(await run(jsonSend, crossed(forwardingGuard.plan))).toEqual({
        id: 3,
        note: "doc",
      });
      expect(await jsonDb.jsonLog.findMany({ orderBy: { id: "asc" } })).toEqual(
        [
          { id: 1, note: "guard-only" },
          { id: 2, note: "answering" },
          { id: 3, note: "doc" },
        ]
      );
    } finally {
      await jsonDb.$disconnect();
      await jsonPg.close();
    }
  });
});
