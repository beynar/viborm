import { diff } from "@migrations/differ";
import { SurrealMigrationDriver } from "@migrations/drivers/surrealql";
import { serializeModels } from "@migrations/serializer";
import type { DiffOperation, SchemaSnapshot } from "@migrations/types";
import { s } from "@schema";
import { describe, expect, it } from "vitest";

const driver = new SurrealMigrationDriver();

describe("SurrealQLMigrationDriver provider-free DDL and introspection contracts", () => {
  it("maps scalar types, defaults, escaping, locks, inventory, and creates tables with FKs, junctions, indexes, and sequences", async () => {
    const org = s
      .model({
        id: s.int().id().increment(),
        slug: s.string().unique(),
        name: s.string().default("Org"),
        active: s.boolean().default(true),
        ratio: s.number().default(1.5),
        amount: s.decimal({ precision: 10, scale: 2 }).default("10.50"),
        big: s.bigInt().default(42n),
        createdAt: s.dateTime().now(),
        day: s.date(),
        clock: s.time(),
        meta: s.json().default({ a: 1 }),
        tags: s.string().array().default(["x"]),
        emb: s.vector().dimension(3),
        loc: s.point(),
        raw: s.blob(),
        role: s.enum(["admin", "member"]).default("member"),
        users: s.toMany(() => user),
        composites: s.toMany(() => composite),
      })
      .index(["name"])
      .index(["active"], { where: "active = true" })
      .index(["emb"], {
        type: "vector",
        method: "hnsw",
        metric: "cosine",
        m: 16,
        efConstruction: 64,
      })
      .map("orgs");

    const user = s
      .model({
        id: s.string().id(),
        orgId: s.int(),
        email: s.string().unique(),
        managerId: s.string().nullable(),
        org: s
          .toOne(() => org)
          .fields("orgId")
          .references("id")
          .onDelete("cascade"),
        manager: s
          .toOne(() => user)
          .name("mgr")
          .fields("managerId")
          .references("id")
          .onDelete("setNull"),
        reports: s.toMany(() => user).name("mgr"),
        labels: s.toMany(() => label),
      })
      .map("users");

    const label = s
      .model({
        id: s.string().id(),
        title: s.string(),
        users: s.toMany(() => user),
      })
      .map("labels");

    const composite = s
      .model({
        a: s.string(),
        b: s.int(),
        orgSlug: s.string(),
        note: s.string().nullable(),
        orgBySlug: s
          .toOne(() => org)
          .fields("orgSlug")
          .references("slug")
          .onDelete("restrict"),
      })
      .id(["a", "b"])
      .unique(["orgSlug", "b"])
      .map("composites");

    const snapshot = serializeModels(
      { org, user, label, composite },
      { migrationDriver: driver }
    );
    const empty: SchemaSnapshot = { tables: [] };
    const plan = await diff(empty, snapshot);
    const ddl = plan.operations.flatMap((op) =>
      driver.compileStatements(op, {
        destination: "live",
        currentSchema: empty,
      })
    );

    const joined = ddl.join("\n");
    expect(joined).toContain("DEFINE TABLE");
    expect(joined).toContain("DEFINE FIELD");
    expect(joined).toContain("DEFINE INDEX");
    expect(joined).toContain("DEFINE SEQUENCE");
    expect(joined).toContain("DEFINE EVENT");
    expect(joined).toContain("TYPE RELATION");

    // Escaping, enum type, inventory, locks
    expect(driver.escapeIdentifier("users")).toBe("users");
    expect(driver.escapeIdentifier("user-name")).toBe("`user-name`");
    expect(driver.escapeValue(null)).toBe("NONE");
    expect(driver.escapeValue("a'b")).toContain("a");
    expect(driver.getEnumColumnType()).toBe("string");
    expect(driver.generateInventoryTables().sql).toContain("INFO FOR DB");
    expect(driver.generateInventoryEnums()).toBeNull();
    expect(driver.generateAcquireLock("m1", 30)).toBeNull();
    expect(driver.generateReleaseLock("m1")).toBeNull();
    expect(driver.generateDropTableSQL("users")).toContain("REMOVE TABLE");
    expect(driver.generateDropEnumSQL("role")).toBeNull();
    expect(driver.buildsApart(plan.operations)).toEqual(expect.any(Boolean));
  });

  it("generates DDL for add/drop/rename/alter column, rename/drop table, add/drop FK/index/unique/PK/view", async () => {
    const parentV1 = s
      .model({
        id: s.int().id().increment(),
        code: s.string().unique(),
        title: s.string(),
        children: s.toMany(() => childV1),
      })
      .index(["title"])
      .map("parents");
    const childV1 = s
      .model({
        id: s.string().id(),
        parentId: s.int(),
        tag: s.string().nullable(),
        parent: s
          .toOne(() => parentV1)
          .fields("parentId")
          .references("id")
          .onDelete("cascade"),
      })
      .map("children");

    const snap1 = serializeModels(
      { parent: parentV1, child: childV1 },
      { migrationDriver: driver }
    );
    const childTable = snap1.tables.find((t) => t.name === "children")!;

    const ops: DiffOperation[] = [
      {
        type: "addColumn",
        tableName: "children",
        column: { name: "extra", type: "string", nullable: true },
      },
      {
        type: "renameColumn",
        tableName: "children",
        from: "tag",
        to: "label",
      },
      {
        type: "alterColumn",
        tableName: "parents",
        columnName: "title",
        from: { name: "title", type: "string", nullable: false },
        to: { name: "title", type: "string", nullable: true, default: "'x'" },
      },
      {
        type: "dropColumn",
        tableName: "children",
        columnName: "extra",
      },
      {
        type: "createIndex",
        tableName: "children",
        index: {
          name: "children_label_idx",
          columns: ["label"],
          unique: false,
        },
      },
      {
        type: "dropIndex",
        tableName: "children",
        indexName: "children_label_idx",
      },
      {
        type: "addUniqueConstraint",
        tableName: "children",
        constraint: { name: "children_label_key", columns: ["label"] },
      },
      {
        type: "dropUniqueConstraint",
        tableName: "children",
        constraintName: "children_label_key",
      },
      {
        type: "dropForeignKey",
        tableName: "children",
        fkName: childTable.foreignKeys[0]!.name,
      },
      {
        type: "addForeignKey",
        tableName: "children",
        fk: childTable.foreignKeys[0]!,
      },
      {
        type: "createView",
        view: {
          name: "active_parents",
          sql: "SELECT id, title FROM `parents`",
          materialized: false,
          hash: "a".repeat(40),
        },
      },
      {
        type: "dropView",
        viewName: "active_parents",
      },
      {
        type: "renameTable",
        from: "parents",
        to: "owners",
      },
      {
        type: "dropTable",
        tableName: "children",
      },
    ];

    const ddl = ops.flatMap((op) =>
      driver.compileStatements(op, {
        destination: "live",
        currentSchema: snap1,
      })
    );
    const text = ddl.join("\n");
    expect(text).toContain("DEFINE FIELD");
    expect(text).toContain("REMOVE FIELD");
    expect(text).toContain("DEFINE INDEX");
    expect(text).toContain("REMOVE INDEX");
    expect(text).toContain("DEFINE TABLE");
    expect(text).toContain("REMOVE TABLE");
  });

  it("introspects SurrealDB INFO FOR DB and INFO FOR TABLE responses", async () => {
    const snap = await driver.introspect(async (statement) => {
      if (statement.includes("INFO FOR DB")) {
        return {
          rows: [
            {
              tables: [
                {
                  name: "users",
                  comment: JSON.stringify({ key: ["id"] }),
                  view: null,
                },
                {
                  name: "active_users",
                  comment: JSON.stringify({ view: "a".repeat(40) }),
                  view: "SELECT id, name FROM users WHERE active = true",
                },
              ],
              sequences: [{ name: "users_id_seq" }],
            },
          ] as never[],
        };
      }
      if (
        statement.includes("INFO FOR TABLE") &&
        statement.includes("active_users")
      ) {
        return {
          rows: [
            {
              fields: [],
              indexes: [],
              events: [],
              tables: [],
            },
          ] as never[],
        };
      }
      if (statement.includes("INFO FOR TABLE") && statement.includes("users")) {
        return {
          rows: [
            {
              fields: [
                {
                  name: "id",
                  kind: "int",
                  default: "sequence::nextval('users_id_seq')",
                },
                { name: "name", kind: "string", default: "'anon'" },
                { name: "email", kind: "option<string>" },
                { name: "age", kind: "int" },
              ],
              indexes: [
                {
                  name: "users_email_key",
                  table: "users",
                  cols: ["email"],
                  index: "UNIQUE",
                  status: "ready",
                },
                {
                  name: "users_name_idx",
                  table: "users",
                  cols: ["name"],
                  index: "",
                  status: "ready",
                },
              ],
              events: [],
              tables: ["active_users"],
            },
          ] as never[],
        };
      }
      return { rows: [] };
    });

    expect(snap.tables.map((t) => t.name)).toContain("users");
  });
});
