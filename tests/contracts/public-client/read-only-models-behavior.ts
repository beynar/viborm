import { createClient } from "@client/client";
import { defaultOmit } from "@client/default-omit-extension";
import type { AnyDriver } from "@drivers";
import { s } from "@schema";
import { permissions } from "@src/permissions";
import { v } from "@validation";
import { expect, test } from "vitest";

export function readOnlyModels(createDriver: () => AnyDriver) {
  test("reads duplicate rows from an external view and addresses only declared keys", async () => {
    const driver = createDriver();
    const events = s
      .model({ kind: s.string(), amount: s.int() })
      .readOnly()
      .map("event_log");
    const orders = s
      .model({ id: s.int().id(), code: s.string() })
      .map("purchases")
      .readOnly();
    const codes = s.model({ code: s.string().unique() }).readOnly();
    const db = createClient({ schema: { events, orders, codes }, driver });
    try {
      for (const statement of [
        "CREATE TABLE purchases(id INTEGER PRIMARY KEY, code TEXT UNIQUE, kind TEXT, amount INTEGER)",
        "INSERT INTO purchases VALUES (1,'a','book',10),(2,'b','book',10),(3,'c','pen',5)",
        "CREATE VIEW event_log AS SELECT kind, amount FROM purchases",
        "CREATE VIEW codes AS SELECT code FROM purchases",
      ])
        await driver._executeRaw(statement);
      const book = { kind: "book", amount: 10 };
      const pen = { kind: "pen", amount: 5 };
      expect(await db.events.findMany({ orderBy: { amount: "asc" } })).toEqual([
        pen,
        book,
        book,
      ]);
      expect(
        await db.events.findMany({
          where: { amount: { gte: 5 } },
          orderBy: { amount: "desc" },
          skip: 1,
          take: 1,
        })
      ).toEqual([book]);
      expect(
        await db.events.findMany({
          distinct: ["kind"],
          orderBy: { kind: "asc" },
        })
      ).toEqual([book, pen]);
      expect(await db.events.findFirst({ where: { kind: "pen" } })).toEqual(
        pen
      );
      expect(
        await db.events.findFirstOrThrow({ orderBy: { amount: "desc" } })
      ).toEqual(book);
      expect(await db.events.findFirst({ where: { amount: 0 } })).toBeNull();
      expect(await db.events.count()).toBe(3);
      expect(await db.events.exist({ where: { kind: "pen" } })).toBe(true);
      expect(await db.events.aggregate({ _sum: { amount: true } })).toEqual({
        _sum: { amount: 25 },
      });
      expect(
        await db.events.groupBy({
          by: "kind",
          _sum: { amount: true },
          orderBy: { kind: "asc" },
        })
      ).toEqual([
        { kind: "book", _sum: { amount: 20 } },
        { kind: "pen", _sum: { amount: 5 } },
      ]);
      expect(await db.orders.findUnique({ where: { id: 2 } })).toEqual({
        id: 2,
        code: "b",
      });
      expect(await db.orders.findMany({ cursor: { id: 2 }, skip: 1 })).toEqual([
        { id: 3, code: "c" },
      ]);
      expect(
        await db.codes.findUniqueOrThrow({ where: { code: "b" } })
      ).toEqual({ code: "b" });
      expect(
        await db.codes.findMany({ cursor: { code: "b" }, skip: 1 })
      ).toEqual([{ code: "c" }]);
      const scoped = db
        .$extends(
          permissions({
            actor: v.object({ id: v.number() }),
            models: { events: { read: { kind: "book" } } },
          })
        )
        .$as({ id: 1 });
      expect(await scoped.events.count()).toBe(2);
      expect(
        await db
          .$extends(defaultOmit({ events: { amount: true } }))
          .events.findFirst({ where: { kind: "book" } })
      ).toEqual({ kind: "book" });
    } finally {
      await db.$disconnect();
    }
  });
}
