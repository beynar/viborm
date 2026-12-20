import { ClickHouseDriver } from "@drivers/clickhouse";
import { getMigrationDriver } from "@migrations/drivers";
import { introspectSchema } from "@migrations/introspect";
import { parseSchema } from "@schema/json";
import { expect, it } from "vitest";

const SCOPED_COLUMNS =
  /default_kind != 'EPHEMERAL'.*has\(\{p1:Array\(String\)\}, table\)/;

it("introspects escaped enums and exact scalar arrays without a key", async () => {
  const queries: string[] = [];
  const driver = new ClickHouseDriver({
    url: "https://db.invalid",
    database: "sales",
    fetch: async (_, init) => {
      if (!(init.body instanceof FormData)) throw new Error("missing form");
      const sql = String(init.body.get("query"));
      queries.push(sql);
      expect(sql).toContain("database = {p0:String}");
      expect(init.body.get("param_p0")).toBe("sales");
      expect(init.body.has("param_p1")).toBe(false);
      expect(sql).not.toContain("{p1:");
      const table = sql.includes("system.tables");
      const names = table
        ? ["name"]
        : ["table", "name", "type", "default_kind", "default_expression"];
      return Response.json({
        meta: names.map((name) => ({ name, type: "String" })),
        data: table
          ? [["event"]]
          : Object.entries({
              id: "UInt32",
              f: "Float32",
              g: "Float64",
              amount: "Decimal128(4)",
              labels: "Array(String)",
              comment: "LowCardinality(Nullable(String))",
              status: String.raw`Enum8('one,=' = -1, 'it\'s' = 2)`,
              time: "DateTime64(6, 'America/New_York')",
              detail: "Map(Int64, String)",
              nested: "Array(Array(Int8))",
              partial: "Array(Nullable(Int8))",
              wide: "Int128",
            }).map(([name, type]) => ["event", name, type, "", ""]),
      });
    },
  });
  const { document, skipped, warnings } = await introspectSchema({ driver });
  expect(queries).toHaveLength(2);
  expect(queries[1]).toContain("default_kind != 'EPHEMERAL'");
  expect(document.models.event).toMatchObject({
    readOnly: true,
    fields: {
      id: { type: "bigint" },
      f: { type: "number" },
      g: { type: "number" },
      amount: { type: "decimal", precision: 38, scale: 4 },
      labels: { type: "string", array: true },
      comment: { type: "string", nullable: true },
      status: { type: "enum", enum: ["one,=", "it's"] },
      time: { type: "datetime" },
    },
  });
  expect(document.models.event?.fields.id).not.toHaveProperty("id");
  expect(skipped.filter((x) => x.kind === "column")).toHaveLength(4);
  expect(warnings.some((x) => x.kind === "approximated")).toBe(true);
  expect(() => parseSchema(document, { validate: true })).not.toThrow();
});
it("binds table names in both catalog queries and skips columns for missing tables", async () => {
  const requests: FormData[] = [];
  const driver = new ClickHouseDriver({
    url: "https://db.invalid",
    database: "sales",
    fetch: async (_, init) => {
      if (!(init.body instanceof FormData)) throw new Error("missing form");
      requests.push(init.body);
      const found = init.body.get("param_p1") === "['event','other']";
      const inventory = String(init.body.get("query")).includes(
        "system.tables"
      );
      return Response.json({
        meta: [{ name: "name", type: "String" }],
        data: inventory && found ? [["event"]] : [],
      });
    },
  });
  await introspectSchema({ driver, tables: ["event", "other"] });
  expect(requests.map((form) => form.get("query"))).toEqual([
    expect.stringContaining("has({p1:Array(String)}, name)"),
    expect.stringMatching(SCOPED_COLUMNS),
  ]);
  for (const form of requests) {
    expect(form.get("param_p0")).toBe("sales");
    expect(form.get("param_p1")).toBe("['event','other']");
  }
  await introspectSchema({ driver, tables: ["missing"] });
  expect(requests).toHaveLength(3);
});
it("makes no requests for an empty table scope", async () => {
  const driver = new ClickHouseDriver({
    url: "https://db.invalid",
    database: "sales",
    fetch: async () => {
      throw new Error("unexpected request");
    },
  });
  expect(getMigrationDriver(driver, []).generateInventoryTables()).toEqual({
    sql: expect.stringContaining("AND 1 = 0"),
    params: ["sales"],
  });
  const { document } = await introspectSchema({ driver, tables: [] });
  expect(document.models).toEqual({});
});
it("requires a configured driver", async () => {
  await expect(
    introspectSchema({ url: "clickhouse://host/db" })
  ).rejects.toThrow("new ClickHouseDriver");
});
