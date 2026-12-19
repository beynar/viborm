import { BigQueryDriver, createClient } from "@drivers/bigquery";
import { MigrationError } from "@errors";
import { createMigrationClient } from "@migrations";
import { getMigrationDriver } from "@migrations/drivers";
import { bigqueryMigrationDriver } from "@migrations/drivers/bigquery";
import { introspectSchema } from "@migrations/introspect";
import { s } from "@schema";
import { parseSchema, serializeSchema } from "@schema/json";
import { expect, it } from "vitest";

const options = { projectId: "my-project", dataset: "sales", token: "t" };
function rows(names: string[], values: (string | null)[][], type = "STRING") {
  return Response.json({
    jobComplete: true,
    schema: { fields: names.map((name) => ({ name, type })) },
    rows: values.map((row) => ({ f: row.map((v) => ({ v })) })),
  });
}
function catalog(noKeys = false) {
  const queries: string[] = [];
  const fetch = async (_: string, init: RequestInit) => {
    const query: string = JSON.parse(String(init.body)).query;
    queries.push(query);
    if (query.includes("INFORMATION_SCHEMA.TABLES"))
      return rows(["name"], [["Buyer"], ["Orders"], ["Totals"], ["Missing"]]);
    if (query.includes("INFORMATION_SCHEMA.VIEWS"))
      return rows(["name"], [["Totals"], ["Missing"]]);
    if (query.includes("INFORMATION_SCHEMA.COLUMNS"))
      return rows(
        [
          "table_name",
          "column_name",
          "data_type",
          "is_nullable",
          "column_default",
        ],
        [
          ["Buyer", "id", "INT64", "NO", null],
          ["Buyer", "name", "STRING(32)", "NO", "'new'"],
          ["Orders", "id", "INT64", "NO", null],
          ["Orders", "buyerId", "INT64", "NO", null],
          ["Orders", "amount", "NUMERIC(15, 2)", "YES", null],
          ["Orders", "maxAmount", "BIGNUMERIC", "NO", null],
          ["Orders", "amounts", "ARRAY<BIGNUMERIC(50, 20)>", "NO", null],
          ["Orders", "data", "STRUCT<id INT64, label STRING>", "YES", null],
          ["Orders", "details", "ARRAY<STRUCT<x INT64>>", "NO", null],
          ["Orders", "tags", "ARRAY<STRING>", "NO", null],
          ["Orders", "raw", "BYTES(80)", "NO", null],
          ["Orders", "rawList", "ARRAY<BYTES>", "NO", null],
          ["Orders", "period", "INTERVAL", "YES", null],
          ["Orders", "span", "RANGE<DATE>", "YES", null],
          ["Orders", "created", "TIMESTAMP", "NO", null],
          ["Orders", "local", "DATETIME", "YES", null],
          ["Orders", "locals", "ARRAY<DATETIME>", "NO", null],
          ["Orders", "start", "TIME", "YES", null],
          ["Orders", "day", "DATE", "YES", null],
          ["Orders", "cost", "NUMERIC", "YES", null],
          ["Orders", "discount", "FLOAT64", "YES", null],
          ["Orders", "paid", "BOOL", "NO", null],
          ["Orders", "metadata", "JSON", "YES", null],
          ["Orders", "place", "GEOGRAPHY", "YES", null],
          ["Orders", "places", "ARRAY<GEOGRAPHY>", "NO", null],
          ["Totals", "total", "INT64", "NO", null],
        ]
      );
    if (query.includes("INFORMATION_SCHEMA.TABLE_CONSTRAINTS"))
      return rows(
        [
          "table_name",
          "constraint_name",
          "constraint_type",
          "column_name",
          "referenced_table",
          "referenced_column",
        ],
        noKeys
          ? []
          : [
              ["Buyer", "Buyer.pk", "PRIMARY KEY", "id", null, null],
              ["Orders", "Orders.pk", "PRIMARY KEY", "id", null, null],
              [
                "Orders",
                "Orders.buyer",
                "FOREIGN KEY",
                "buyerId",
                "Buyer",
                "id",
              ],
            ]
      );
    if (query.includes("`Totals`"))
      return rows(["total"], [["9007199254740993"]], "INTEGER");
    throw new Error(query);
  };
  return { queries, fetch, driver: new BigQueryDriver({ ...options, fetch }) };
}

it("translates declared keys, skipped types, nested schemas and keyless views and executes the document", async () => {
  const { driver, fetch, queries } = catalog();
  const { document, skipped, warnings } = await introspectSchema({ driver });
  expect(queries).toHaveLength(4);
  for (const query of queries)
    expect(query).toContain("`my-project`.`sales`.INFORMATION_SCHEMA.");
  expect(queries[2]).toContain("KEY_COLUMN_USAGE");
  expect(queries[2]).toContain("CONSTRAINT_COLUMN_USAGE");
  expect(queries[2]).toContain("position_in_unique_constraint");
  expect(warnings).toContainEqual(
    expect.objectContaining({
      kind: "approximated",
      message: expect.stringContaining("PRIMARY KEY"),
    })
  );
  expect(skipped.map((x) => x.name)).toEqual(
    expect.arrayContaining(["places", "period", "span", "rawList"])
  );
  expect(skipped.filter(({ name }) => name === "Missing")).toEqual([
    { kind: "view", name: "Missing", reason: "no catalog columns" },
  ]);
  expect(document.models.Buyer).toMatchObject({
    readOnly: true,
    fields: {
      id: { type: "bigint", id: true },
      name: { type: "string", default: "new" },
    },
  });
  const civil = {
    type: "datetime",
    native: { db: "bigquery", type: "DATETIME" },
  };
  expect(document.models.Orders).toMatchObject({
    readOnly: true,
    fields: {
      local: { ...civil, nullable: true },
      locals: { ...civil, array: true },
      amount: { type: "decimal", precision: 15, scale: 2, nullable: true },
      maxAmount: { type: "decimal", precision: 77, scale: 38 },
      amounts: { type: "decimal", array: true, precision: 50, scale: 20 },
      tags: { type: "string", array: true },
      details: { type: "json" },
      data: { type: "json" },
      raw: { type: "blob" },
      place: { type: "point" },
    },
  });
  expect(JSON.stringify(document.models.Orders)).toContain("Buyer");
  expect(document.models.Totals).toMatchObject({
    readOnly: true,
    fields: { total: { type: "bigint" } },
  });
  const schema = parseSchema(document, { validate: true });
  expect(serializeSchema(schema).models.Orders?.fields).toMatchObject({
    local: civil,
    locals: { ...civil, array: true },
  });
  const db = createClient({ ...options, fetch, schema });
  expect(await db.Totals!.findMany()).toEqual([{ total: 9007199254740993n }]);
});
it("accepts empty constraints and emits a scoped light document", async () => {
  const { driver } = catalog(true);
  const { document } = await introspectSchema({
    driver,
    light: true,
    tables: ["Totals"],
  });
  expect(document.light).toBe(true);
  expect(Object.keys(document.models)).toEqual(["Totals"]);
  expect(() => parseSchema(document, { validate: true })).not.toThrow();
});
it("refuses URL-only access, migration commands, locks and pushes", async () => {
  await expect(introspectSchema({ url: "bigquery://p/d" })).rejects.toThrow(
    "new BigQueryDriver"
  );
  const { driver, fetch, queries } = catalog();
  const db = createClient({
    ...options,
    fetch,
    schema: { item: s.model({ id: s.int().id() }) },
  });
  expect(() => createMigrationClient(db)).toThrow("BigQuery has no migrations");
  expect(() => bigqueryMigrationDriver.generateInventoryTables()).toThrow(
    MigrationError
  );
  const bound = getMigrationDriver(driver);
  expect(() => bigqueryMigrationDriver.generateAcquireLock()).toThrow(
    MigrationError
  );
  expect(() => bigqueryMigrationDriver.generateCreateTable()).toThrow(
    MigrationError
  );
  await expect(bound.tableHoldsRows(driver, "item")).rejects.toThrow(
    MigrationError
  );
  expect(queries).toEqual([]);
});

it("describes catalog scalar types without enabling DDL", () => {
  const driver = bigqueryMigrationDriver;
  expect(driver.generateInventoryEnums()).toBeNull();
  expect(driver.getEnumColumnType()).toBe("STRING");
  expect(driver.getDefaultExpression()).toBeUndefined();
  expect(driver.escapeIdentifier("key")).toBe("`key`");
  const scalars = [
    s.int(),
    s.bigInt(),
    s.number(),
    s.string().array(),
    s.boolean(),
    s.decimal({ precision: 20, scale: 3 }),
    s.decimal({ precision: 44, scale: 10 }),
    s.decimal({ precision: 77, scale: 38 }),
    s.dateTime(),
    s.dateTime({ db: "bigquery", type: "DATETIME" }).array(),
    s.date(),
    s.time(),
    s.json(),
    s.point(),
    s.blob(),
  ];
  expect(
    scalars.map((scalar) => driver.mapScalarType(scalar, scalar["~"].state))
  ).toEqual([
    "INT64",
    "INT64",
    "FLOAT64",
    "ARRAY<STRING>",
    "BOOL",
    "NUMERIC(20, 3)",
    "BIGNUMERIC(44, 10)",
    "BIGNUMERIC",
    "TIMESTAMP",
    "ARRAY<DATETIME>",
    "DATE",
    "TIME",
    "JSON",
    "GEOGRAPHY",
    "BYTES",
  ]);
});
