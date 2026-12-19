import { createClient } from "@client/client";
import { PGliteDriver } from "@drivers/pglite";
import { s } from "@schema";
import { MemoryCache } from "@src/cache/drivers/memory";
import { cache } from "@src/cache/extension";
import { ordering } from "@src/ordering";
import { softDelete } from "@src/soft-delete";
import { expectTypeOf } from "vitest";

const base = s.model({ value: s.int(), label: s.string() });
const events = base
  .readOnly()
  .map("external_events")
  .index(["label"])
  .extends({ deletedAt: s.dateTime().nullable() });
const records = base.readOnly().id(["value", "label"]).map("records");
const labels = base.unique(["label", "value"]).readOnly();
const entries = s.model({
  id: s.int().id(),
  code: s.string(),
  items: s.toMany(() => items),
});
const items = s
  .model({
    id: s.int().id(),
    ownerId: s.int(),
    owner: s
      .toOne(() => entries)
      .fields("ownerId")
      .references("id"),
  })
  .readOnly();
const db = createClient({
  schema: { events, records, labels, entries, items },
  driver: new PGliteDriver(),
});
const cached = db.$extends(cache({ driver: new MemoryCache() })).$withCache();

type Reads =
  | "findMany"
  | "findFirst"
  | "findFirstOrThrow"
  | "count"
  | "exist"
  | "aggregate"
  | "groupBy";
type Delegate<T> = Exclude<keyof T, `$${string}`>;
expectTypeOf<Delegate<typeof db.events>>().toEqualTypeOf<Reads>();
expectTypeOf<Delegate<typeof db.items>>().toEqualTypeOf<
  Reads | "findUnique" | "findUniqueOrThrow"
>();
expectTypeOf<Delegate<typeof cached.events>>().toEqualTypeOf<Reads>();

export async function readOnlyCalls() {
  db.events.findMany({
    where: { value: 1 },
    orderBy: { label: "asc" },
    skip: 1,
    take: 2,
    distinct: ["label"],
  });
  db.labels.findUnique({ where: { label_value: { label: "x", value: 1 } } });
  db.records.findUniqueOrThrow({
    where: { value_label: { value: 1, label: "x" } },
  });
  db.items.findMany({ cursor: { id: 1 } });
  db.entries.findMany({ include: { items: true } });
  // @ts-expect-error No selector is available for this cursor.
  db.events.findMany({ cursor: { value: 1 } });
  // @ts-expect-error An empty object cannot supply the missing cursor.
  db.events.count({ cursor: {} });
  // @ts-expect-error No key to read through a cache.
  cached.events.findUnique({ where: { value: 1 } });
  db.entries.create({
    // @ts-expect-error Nested writes cannot reach a read-only model.
    data: { id: 1, code: "x", items: { create: { id: 2 } } },
  });
  db.entries.update({
    where: { id: 1 },
    // @ts-expect-error This relation is read-only on updates too.
    data: { items: { delete: { id: 2 } } },
  });
  const soft = db.$extends(
    softDelete({ models: { events: { deletedAt: "deletedAt" } } })
  );
  soft.events.findMany({ deleted: "with" });
  // @ts-expect-error No write methods from soft deletion.
  soft.events.restoreMany;
  const ordered = db.$extends(
    ordering({ models: { records: { key: "label" } } })
  );
  // @ts-expect-error No write methods from ordering.
  ordered.records.rekey;
  await db.$transaction(async (tx) => {
    // @ts-expect-error Transactions cannot restore writes.
    tx.records.create;
    // @ts-expect-error Transactions cannot restore unique reads.
    tx.events.findUniqueOrThrow;
  });
}
