import { sqlite3MigrationDriver } from "@migrations/drivers/sqlite";
import { serializeModels } from "@migrations/serializer";
import { s } from "@schema";
import { parseSchema, serializeSchema } from "@schema/json";
import { getModelKeyCatalog } from "@schema/model";
import { validateSchemaOrThrow } from "@schema/validation";
import { expect, test } from "vitest";

test("only external models may omit an ID, and withoutRowid still needs one", () => {
  const ordinary = s.model({ value: s.int() });
  const external = ordinary
    .readOnly()
    .index(["value"], { unique: true })
    .map("raw_events");
  validateSchemaOrThrow({ external });
  expect(getModelKeyCatalog(external).addressableKeys).toEqual([]);
  expect(() => validateSchemaOrThrow({ ordinary })).toThrow(
    "needs an ID field"
  );
  expect(() =>
    validateSchemaOrThrow({ external: external.withoutRowid() })
  ).toThrow("withoutRowid");
  expect(() =>
    validateSchemaOrThrow({
      external: external.id(["value"]).extends({ id: s.int().id() }),
    })
  ).toThrow("conflicting IDs");
  expect(() =>
    serializeSchema({
      ordinary,
      // @ts-expect-error Views cannot be declared external read-only models.
      derived: s.view(() => ordinary, {}).readOnly(),
    })
  ).toThrow("readOnly");
  expect(() =>
    serializeSchema({ external: external.rawIndex("raw", { pg: "index" }) })
  ).toThrow("Raw index");
});

test("a keyless external model cannot participate in relations", () => {
  const parent = s.model({ id: s.int().id(), children: s.toMany(() => child) });
  const child = s
    .model({
      parentId: s.int(),
      parent: s
        .toOne(() => parent)
        .fields("parentId")
        .references("id"),
    })
    .readOnly();
  expect(() => validateSchemaOrThrow({ parent, child })).toThrow(
    "needs a primary key for relations"
  );
  const keyless = s.model({ code: s.string().unique() }).readOnly();
  const poly = s.model({
    id: s.int().id(),
    subject: s.toOne({ keyless: () => keyless }),
  });
  expect(() => validateSchemaOrThrow({ poly, keyless })).toThrow();
});

test.each([
  true,
  false,
])("readOnly survives canonicalization, light=%s", (light) => {
  const base = s.model({ kind: s.string(), value: s.int() });
  const external = base.readOnly().map("external_events");
  const summary = base
    .readOnly()
    .id(["kind", "value"])
    .unique(["kind"], { name: "byKind" })
    .withoutRowid();
  const document = serializeSchema({ external, summary });
  if (light) document.light = true;
  expect(document.models.external?.readOnly).toBe(true);
  expect(document.models.summary?.readOnly).toBe(true);
  const schema = parseSchema(JSON.stringify(document), { validate: true });
  expect(serializeSchema(schema)).toEqual(document);
  expect(getModelKeyCatalog(schema.external!).rowKey).toBeUndefined();
  expect(getModelKeyCatalog(schema.summary!).rowKey?.fields).toEqual([
    "kind",
    "value",
  ]);
  expect(() =>
    serializeModels(schema, { migrationDriver: sqlite3MigrationDriver })
  ).toThrow(light ? "light schema" : "read-only model");
});

test.each([
  false,
  0,
  1,
  null,
  "true",
  {},
])("rejects readOnly=%j", (readOnly) => {
  const document = serializeSchema({ event: s.model({ id: s.int().id() }) });
  expect(() =>
    parseSchema({
      ...document,
      models: { event: { ...document.models.event, readOnly } },
    })
  ).toThrow("readOnly");
});
