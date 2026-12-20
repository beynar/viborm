import { ClickHouseDriver } from "@drivers/clickhouse";
import { introspectSchema } from "@migrations/introspect";
import { parseSchema } from "@schema/json";
import { expect, it } from "vitest";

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
  expect(document.models.event).toMatchObject({
    readOnly: true,
    fields: {
      id: { type: "bigint" },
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
it("requires a configured driver", async () => {
  await expect(
    introspectSchema({ url: "clickhouse://host/db" })
  ).rejects.toThrow("new ClickHouseDriver");
});
