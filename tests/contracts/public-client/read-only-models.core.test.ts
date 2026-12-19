import { SQLiteAdapter } from "@adapters/databases/sqlite/sqlite-adapter";
import { createClient } from "@client/client";
import {
  getOperationPayloadSchema,
  validateOperationPayload,
} from "@client/schema-introspection";
import { SurrealDriver } from "@drivers/surrealdb";
import { UnsupportedOperationError, ValidationError } from "@errors";
import { s } from "@schema";
import { MemoryCache } from "@src/cache/drivers/memory";
import { cache } from "@src/cache/extension";
import { ordering } from "@src/ordering";
import { softDelete } from "@src/soft-delete";
import { SqlOnlyDriver } from "@tests/fixtures/drivers/sql-only";
import { createSchemaRegistry, parse } from "@validation";
import { expect, test, vi } from "vitest";

const events = s
  .model({ kind: s.string(), deletedAt: s.dateTime().nullable() })
  .readOnly();
const owner = s.model({ id: s.int().id(), reports: s.toMany(() => report) });
const report = s
  .model({
    id: s.int().id(),
    name: s.string(),
    ownerId: s.int(),
    owner: s
      .toOne(() => owner)
      .fields("ownerId")
      .references("id"),
  })
  .readOnly();
const schema = { events, owner, report };
const driver = new SqlOnlyDriver(new SQLiteAdapter(), "sqlite");
const db = createClient({ schema, driver });

test("no write reaches the driver, including dynamic delegates and nested mutations", async () => {
  const execute = vi.spyOn(driver, "_execute");
  for (const model of [db.events, db.report]) {
    for (const verb of [
      "create",
      "createMany",
      "update",
      "updateMany",
      "upsert",
      "delete",
      "deleteMany",
    ]) {
      await expect(Reflect.get(model, verb)({})).rejects.toThrow(
        UnsupportedOperationError
      );
    }
    for (const retired of ["createManyAndReturn", "updateManyAndReturn"])
      expect(Reflect.get(model, retired)).toBeUndefined();
  }
  for (const reports of [
    { create: { id: 2, name: "x" } },
    { update: { where: { id: 2 }, data: { name: "x" } } },
    { delete: { id: 2 } },
    { connect: { id: 2 } },
  ]) {
    await expect(
      // @ts-expect-error Exercise untyped update input.
      db.owner.update({ where: { id: 1 }, data: { reports } })
    ).rejects.toThrow("read-only");
  }
  await expect(
    db.owner.create({
      // @ts-expect-error Exercise untyped create input.
      data: { id: 1, reports: { create: { id: 2, name: "x" } } },
    })
  ).rejects.toThrow("read-only");
  expect(
    db.owner.findMany({ include: { reports: true } }).buildStatement()
  ).toBeDefined();
  expect(execute).not.toHaveBeenCalled();
  execute.mockRestore();
});

test("operation schemas refuse unavailable writes and unique reads before parsing", () => {
  const ids = s.view(() => owner, { select: { id: true } });
  const models = { ...schema, ids };
  for (const model of ["events", "report", "ids"] as const) {
    for (const operation of [
      "create",
      "createMany",
      "update",
      "updateMany",
      "upsert",
      "delete",
      "deleteMany",
    ] as const) {
      expect(() => getOperationPayloadSchema(models, model, operation)).toThrow(
        ValidationError
      );
      expect(() =>
        validateOperationPayload(models, model, operation, {})
      ).toThrow("read-only");
    }
    expect(validateOperationPayload(models, model, "findMany", {})).toEqual({});
  }
  for (const operation of ["findUnique", "findUniqueOrThrow"] as const) {
    expect(() =>
      getOperationPayloadSchema(models, "events", operation)
    ).toThrow("has no key");
    expect(() =>
      validateOperationPayload(models, "events", operation, { where: {} })
    ).toThrow(ValidationError);
    const payload = { where: { id: 1 } };
    expect(
      validateOperationPayload(models, "report", operation, payload)
    ).toEqual(payload);
    expect(
      parse(getOperationPayloadSchema(models, "report", operation), payload)
        .issues
    ).toBeUndefined();
  }
});

test("keyless selectors fail through direct and cached delegates", async () => {
  const cached = db.$extends(cache({ driver: new MemoryCache() })).$withCache();
  for (const delegate of [db.events, cached.events]) {
    for (const op of ["findUnique", "findUniqueOrThrow"])
      await expect(
        Reflect.get(delegate, op)({ where: { kind: "book" } })
      ).rejects.toThrow("has no key");
    for (const op of ["findMany", "findFirst", "count", "aggregate"])
      for (const cursor of [{}, { kind: "book" }])
        await expect(Reflect.get(delegate, op)({ cursor })).rejects.toThrow(
          ValidationError
        );
  }
});

test("extensions preserve read filters and cannot write", async () => {
  const soft = db.$extends(
    softDelete({ models: { events: { deletedAt: "deletedAt" } } })
  );
  expect(soft.events.findMany().buildStatement()?.toStatement()).toContain(
    "IS NULL"
  );
  await expect(Reflect.get(soft.events, "restoreMany")({})).rejects.toThrow(
    "read-only"
  );
  expect(() =>
    db.$extends(ordering({ models: { events: { key: "kind" } } }))
  ).toThrow("needs a primary");
  const ordered = db.$extends(
    ordering({ models: { report: { key: "name" } } })
  );
  await expect(Reflect.get(ordered.report, "rekey")()).rejects.toThrow(
    "read-only"
  );
});

test("a tagged mutation admits only writable variants", () => {
  const local = s.model({ id: s.int().id() });
  const external = s.model({ id: s.int().id() }).readOnly();
  const log = s.model({
    id: s.int().id(),
    subject: s.toOne({ local: () => local, external: () => external }),
  });
  const registry = createSchemaRegistry({ local, external, log });
  const create = registry.proxy.log.core.create;
  const row = (type: string) => ({
    id: 1,
    subject: { create: { type, data: { id: 2 } } },
  });
  expect(parse(create, row("local")).issues).toBeUndefined();
  expect(parse(create, row("external")).issues).toBeDefined();
});

test("SurrealDB reads ordinary columns without inferring an empty record id", () => {
  const client = createClient({
    schema: {
      events,
      codes: s.model({ code: s.string().unique() }).readOnly(),
    },
    driver: new SurrealDriver({ client: {} as never }),
  });
  for (const read of [
    client.events.findFirst(),
    client.events.findMany(),
    client.events.findMany({ distinct: ["kind"] }),
  ]) {
    const sql = read.buildStatement()?.toStatement();
    expect(sql).toContain("SELECT");
    expect(sql).not.toContain("ORDER BY");
  }
  const statement = client.events
    .findMany({ where: { kind: "book" }, orderBy: { kind: "asc" }, take: 1 })
    .buildStatement()
    ?.toStatement();
  expect(statement).toContain("kind");
  expect(statement).not.toContain("events:[]");
  const uniqueRead = client.codes
    .findUnique({ where: { code: "x" } })
    .buildStatement()
    ?.toStatement();
  expect(uniqueRead).toContain("WHERE");
  expect(uniqueRead).not.toContain("codes:[]");
  expect(
    client.codes
      .findMany({ cursor: { code: "x" } })
      .buildStatement()
      ?.toStatement()
  ).toContain("ORDER BY");
});
