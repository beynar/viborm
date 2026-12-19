/**
 * `introspectSchema`'s translation, provider-free: a snapshot as each dialect's
 * migration introspection writes it → a schema document, its skipped objects
 * and its warnings. Every document a case produces must also parse and
 * validate, because the document is the product.
 */

import { mysqlMigrationDriver } from "@migrations/drivers/mysql";
import { postgresMigrationDriver } from "@migrations/drivers/postgres";
import { snowflakeMigrationDriver } from "@migrations/drivers/snowflake";
import { sqlite3MigrationDriver } from "@migrations/drivers/sqlite";
import { relationNameFromColumn } from "@migrations/introspect/names";
import { translateSnapshot } from "@migrations/introspect/translate";
import type {
  ColumnDef,
  EnumDef,
  ForeignKeyDef,
  IndexDef,
  TableDef,
  UniqueConstraintDef,
} from "@migrations/types";
import { parseSchema } from "@schema/json";
import { describe, expect, it } from "vitest";

const column = (
  name: string,
  type: string,
  extra: Partial<ColumnDef> = {}
): ColumnDef => ({ name, type, nullable: false, ...extra });

function table(
  name: string,
  columns: ColumnDef[],
  extra: {
    pk?: string[] | null;
    fks?: ForeignKeyDef[];
    uniques?: UniqueConstraintDef[];
    indexes?: IndexDef[];
  } = {}
): TableDef {
  const pk = extra.pk === undefined ? [columns[0]!.name] : extra.pk;
  return {
    name,
    columns,
    primaryKey: pk === null ? undefined : { columns: pk, name: `${name}_pkey` },
    indexes: extra.indexes ?? [],
    foreignKeys: extra.fks ?? [],
    uniqueConstraints: extra.uniques ?? [],
  };
}

const fk = (
  tableName: string,
  columns: string[],
  referencedTable: string,
  referencedColumns: string[] = ["id"],
  extra: Partial<ForeignKeyDef> = {}
): ForeignKeyDef => ({
  name: `${tableName}_${columns.join("_")}_fkey`,
  columns,
  referencedTable,
  referencedColumns,
  onDelete: "noAction",
  onUpdate: "noAction",
  ...extra,
});

function translate(
  tables: TableDef[],
  options: {
    dialect?: "postgresql" | "sqlite" | "mysql" | "snowflake";
    enums?: EnumDef[];
    identity?: string[];
    junctionModels?: string[];
  } = {}
) {
  const dialect = options.dialect ?? "postgresql";
  const result = translateSnapshot({
    snapshot: { tables, enums: options.enums },
    dialect,
    migrationDriver: {
      postgresql: postgresMigrationDriver,
      sqlite: sqlite3MigrationDriver,
      mysql: mysqlMigrationDriver,
      snowflake: snowflakeMigrationDriver,
    }[dialect],
    identityColumns: new Set(options.identity ?? []),
    junctionModels: new Set(options.junctionModels ?? []),
  });
  parseSchema(result.document, { validate: true });
  return result;
}

/** One column of a one-table PostgreSQL database, as a field. */
function pgField(def: ColumnDef, enums?: EnumDef[]) {
  const result = translate([table("t", [column("id", "integer"), def])], {
    enums,
  });
  return {
    field: result.document.models.t?.fields[def.name],
    skipped: result.skipped,
    warnings: result.warnings,
    document: result.document,
  };
}

it.each([
  "postgresql",
  "sqlite",
  "mysql",
] as const)("still skips keyless tables on %s", (dialect) => {
  const result = translate(
    [table("events", [column("amount", "integer")], { pk: null })],
    { dialect }
  );
  expect(result.document.models).toEqual({});
  expect(result.skipped[0]?.reason).toContain("no primary key");
});

it("keeps a keyless catalog object scalar-only and reports lost constraints and empty objects", () => {
  const result = translate(
    [
      table("owners", [column("id", "varchar")]),
      table("events", [column("owner", "varchar")], {
        pk: null,
        fks: [fk("events", ["owner"], "owners")],
      }),
      table("empty", [column("unknown", "geometry")], { pk: null }),
    ],
    { dialect: "snowflake" }
  );
  expect(Object.keys(result.document.models.events!.fields)).toEqual(["owner"]);
  expect(result.document.models.empty).toBeUndefined();
  expect(result.skipped).toContainEqual(
    expect.objectContaining({ kind: "foreignKey", table: "events" })
  );
});

describe("PostgreSQL types", () => {
  it.each([
    ["text", { type: "string" }],
    [
      "character varying(80)",
      { type: "string", native: { db: "pg", type: "varchar(80)" } },
    ],
    ["character(2)", { type: "string", native: { db: "pg", type: "char(2)" } }],
    ["citext", { type: "string", native: { db: "pg", type: "citext" } }],
    ["inet", { type: "string", native: { db: "pg", type: "inet" } }],
    ["uuid", { type: "string", generate: { kind: "uuid", generate: false } }],
    [
      "uuid[]",
      { type: "string", native: { db: "pg", type: "uuid" }, array: true },
    ],
    ["integer", { type: "int" }],
    ["smallint", { type: "int", native: { db: "pg", type: "smallint" } }],
    ["bigint", { type: "bigint" }],
    ["real", { type: "number", native: { db: "pg", type: "real" } }],
    ["double precision", { type: "number" }],
    ["boolean", { type: "boolean" }],
    ["date", { type: "date" }],
    ["bytea", { type: "blob" }],
    ["jsonb", { type: "json" }],
    ["json", { type: "json", native: { db: "pg", type: "json" } }],
    ["timestamp(3) with time zone", { type: "datetime" }],
    [
      "timestamp with time zone",
      { type: "datetime", native: { db: "pg", type: "timestamptz" } },
    ],
    [
      "timestamp(3) without time zone",
      { type: "datetime", withoutTimezone: true },
    ],
    [
      "timestamp(6) without time zone",
      {
        type: "datetime",
        withoutTimezone: true,
        native: { db: "pg", type: "timestamp(6)" },
      },
    ],
    [
      "time without time zone",
      { type: "time", native: { db: "pg", type: "time" } },
    ],
    [
      "time(3) with time zone",
      { type: "time", native: { db: "pg", type: "timetz(3)" } },
    ],
    ["integer[]", { type: "int", array: true }],
  ])("%s", (type, expected) => {
    expect(pgField(column("c", type)).field).toMatchObject(expected);
  });

  it("reads a decimal from the column's own descriptor", () => {
    expect(
      pgField(
        column("c", "numeric(12,4)", {
          decimal: { precision: 12, scale: 4 } as never,
        })
      ).field
    ).toMatchObject({ type: "decimal", precision: 12, scale: 4 });
  });

  it.each([
    ["interval", "has no VibORM scalar"],
    ["money", "has no VibORM scalar"],
    ["numeric", "unconstrained `numeric`"],
    ["character varying", "without a length"],
    ["jsonb[]", "a list of json"],
  ])("skips a %s column, with the reason", (type, reason) => {
    const { field, skipped } = pgField(column("c", type));
    expect(field).toBeUndefined();
    expect(skipped).toEqual([
      expect.objectContaining({
        kind: "column",
        table: "t",
        name: "c",
        reason: expect.stringContaining(reason),
      }),
    ]);
  });

  it("keeps a nullable column nullable", () => {
    expect(pgField(column("c", "text", { nullable: true })).field).toEqual({
      type: "string",
      nullable: true,
    });
  });
});

describe("PostgreSQL defaults", () => {
  it.each([
    [column("c", "text", { default: "'it''s'" }), { default: "it's" }],
    [column("c", "integer", { default: "42" }), { default: 42 }],
    [column("c", "double precision", { default: "2.5" }), { default: 2.5 }],
    [
      column("c", "bigint", { default: "'9007199254740993'" }),
      { default: { $bigint: "9007199254740993" } },
    ],
    [column("c", "boolean", { default: "false" }), { default: false }],
    [column("c", "jsonb", { default: `'{"a": 1}'` }), { default: { a: 1 } }],
    [
      column("c", "jsonb", { default: `'{"$date": "x"}'` }),
      { default: { $raw: { $date: "x" } } },
    ],
    [column("c", "text[]", { default: "'{a,b}'" }), { default: ["a", "b"] }],
    [
      column("c", "timestamp(3) with time zone", {
        default: "CURRENT_TIMESTAMP",
      }),
      { generate: { kind: "now" } },
    ],
    [
      column("c", "timestamp(3) with time zone", {
        default: "'2020-01-02 03:04:05+00'",
      }),
      { default: "2020-01-02T03:04:05.000Z" },
    ],
    [
      column("c", "uuid", { default: "gen_random_uuid()" }),
      { generate: { kind: "uuid" } },
    ],
    [
      column("c", "integer", { autoIncrement: true }),
      { generate: { kind: "increment" } },
    ],
  ])("%o", (def, expected) => {
    const { field, skipped } = pgField(def);
    expect(field).toMatchObject(expected);
    expect(skipped).toEqual([]);
  });

  it("reads an identity column as an increment", () => {
    const result = translate(
      [table("t", [column("id", "bigint"), column("n", "integer")])],
      {
        identity: ["t\0id"],
      }
    );
    expect(result.document.models.t?.fields.id).toEqual({
      type: "bigint",
      id: true,
      generate: { kind: "increment" },
    });
  });

  it("skips a default it cannot read, and keeps the column", () => {
    const { field, skipped } = pgField(
      column("c", "text", { default: "lower('X'::text)" })
    );
    expect(field).toEqual({ type: "string" });
    expect(skipped).toEqual([
      expect.objectContaining({ kind: "default", table: "t", name: "c" }),
    ]);
  });

  it("keeps a year below 100 as written", () => {
    const { field } = pgField(
      column("c", "timestamp(3) with time zone", {
        default: "'0050-06-01 00:00:00+00'",
      })
    );
    expect(field).toMatchObject({ default: "0050-06-01T00:00:00.000Z" });
  });

  it("skips an impossible date rather than rolling it into another day", () => {
    for (const def of [
      column("c", "timestamp(3) with time zone", {
        default: "'2020-02-30 00:00:00+00'",
      }),
      column("c", "date", { default: "'2021-02-29'" }),
    ]) {
      const { field, skipped } = pgField(def);
      expect(field).not.toHaveProperty("default");
      expect(skipped.map((item) => item.kind)).toEqual(["default"]);
    }
  });

  it("skips an enum default that is not a member", () => {
    const enums = [{ name: "mood", values: ["sad", "ok"] }];
    const { skipped } = pgField(
      column("c", "mood", { default: "'happy'" }),
      enums
    );
    expect(skipped.map((item) => item.kind)).toEqual(["default"]);
  });
});

describe("keys and names", () => {
  it("keeps database names, maps a reserved one, and skips one `.map()` cannot take", () => {
    const result = translate([
      table("sales", [
        column("id", "integer"),
        column("first name", "text"),
        column("_count", "integer"),
      ]),
      table("2024 sales", [column("id", "integer")]),
    ]);
    expect(result.document.models).toEqual({
      sales: {
        fields: {
          id: { type: "int", id: true },
          _count_2: { type: "int", column: "_count" },
        },
      },
    });
    expect(result.skipped.map((item) => [item.kind, item.name])).toEqual([
      ["column", "first name"],
      ["table", "2024 sales"],
    ]);
  });

  it("claims no generator for a text key: the database cannot prove one", () => {
    const result = translate([table("t", [column("id", "text")])]);
    expect(result.document.models.t?.fields.id).toEqual({
      type: "string",
      id: true,
      generate: { kind: "ulid", generate: false, implicit: true },
    });
  });

  it("states a compound primary key as `ids`", () => {
    const result = translate([
      table("t", [column("a", "integer"), column("b", "integer")], {
        pk: ["a", "b"],
      }),
    ]);
    expect(result.document.models.t?.ids).toEqual([{ fields: ["a", "b"] }]);
  });

  it("names a relation from its foreign-key column", () => {
    expect(relationNameFromColumn("author_id")).toBe("author");
    expect(relationNameFromColumn("authorId")).toBe("author");
    expect(relationNameFromColumn("AUTHOR_ID")).toBe("AUTHOR");
    expect(relationNameFromColumn("paid")).toBeUndefined();
    expect(relationNameFromColumn("id")).toBeUndefined();
  });

  it("skips a table without a primary key, and one whose key cannot be read", () => {
    const result = translate([
      table("log", [column("at", "text")], { pk: null }),
      table("odd", [column("id", "interval")]),
      table("ok", [column("id", "integer")]),
    ]);
    expect(Object.keys(result.document.models)).toEqual(["ok"]);
    expect(result.skipped.map((item) => [item.kind, item.name])).toEqual([
      ["table", "log"],
      ["table", "odd"],
    ]);
  });
});

describe("unique constraints and indexes", () => {
  const users = (uniques: UniqueConstraintDef[], indexes: IndexDef[] = []) =>
    translate([
      table(
        "users",
        [
          column("id", "integer"),
          column("email", "text"),
          column("org", "integer"),
        ],
        {
          uniques,
          indexes,
        }
      ),
    ]);

  it("reads PostgreSQL's default names as `.unique()` and compound uniques", () => {
    const result = users([
      { name: "users_email_key", columns: ["email"] },
      { name: "users_org_email_key", columns: ["org", "email"] },
      { name: "users_by_org_key", columns: ["org", "id"] },
    ]);
    const model = result.document.models.users!;
    expect(model.fields.email).toMatchObject({ unique: true });
    expect(model.uniques).toEqual([
      { fields: ["org", "email"] },
      { fields: ["org", "id"], name: "by_org" },
    ]);
    expect(result.warnings).toEqual([]);
  });

  it("keeps any other constraint name as a unique index, and says so", () => {
    const result = users([{ name: "uq_email", columns: ["email"] }]);
    expect(result.document.models.users!.indexes).toEqual([
      { fields: ["email"], name: "uq_email", unique: true },
    ]);
    expect(result.warnings).toEqual([
      expect.objectContaining({ kind: "approximated", name: "uq_email" }),
    ]);
  });

  it("keeps indexes by name and type, and skips partial and raw ones", () => {
    const result = users(
      [],
      [
        {
          name: "users_org_idx",
          columns: ["org"],
          unique: false,
          type: "btree",
        },
        {
          name: "users_email_hash",
          columns: ["email"],
          unique: false,
          type: "hash",
        },
        {
          name: "users_live",
          columns: ["email"],
          unique: false,
          where: "org > 0",
        },
        {
          name: "users_raw",
          columns: ["email"],
          unique: false,
          raw: { hash: "x" },
        },
      ]
    );
    expect(result.document.models.users!.indexes).toEqual([
      { fields: ["org"], name: "users_org_idx" },
      { fields: ["email"], name: "users_email_hash", type: "hash" },
    ]);
    expect(result.skipped.map((item) => [item.kind, item.name])).toEqual([
      ["index", "users_live"],
      ["index", "users_raw"],
    ]);
  });
});

describe("relations", () => {
  const account = table("account", [column("id", "integer")]);

  it("pairs a foreign key's to-one with a to-many, keeping its actions", () => {
    const result = translate([
      account,
      table("post", [column("id", "integer"), column("author_id", "integer")], {
        fks: [
          fk("post", ["author_id"], "account", ["id"], { onDelete: "cascade" }),
        ],
        indexes: [
          { name: "post_author_id_idx", columns: ["author_id"], unique: false },
        ],
      }),
    ]);
    expect(result.document.models.post!.fields.author).toEqual({
      type: "toOne",
      target: "account",
      fields: ["author_id"],
      references: ["id"],
      onDelete: "cascade",
      onUpdate: "noAction",
    });
    expect(result.document.models.account!.fields.post).toEqual({
      type: "toMany",
      target: "post",
    });
  });

  it("names several foreign keys to one table apart, with a pairing label", () => {
    const result = translate([
      account,
      table(
        "post",
        [
          column("id", "integer"),
          column("author_id", "integer"),
          column("editor_id", "integer", { nullable: true }),
        ],
        {
          fks: [
            fk("post", ["author_id"], "account"),
            fk("post", ["editor_id"], "account"),
          ],
        }
      ),
    ]);
    const { post, account: target } = result.document.models;
    expect(post!.fields.author).toMatchObject({ name: "post_author_id_fkey" });
    expect(post!.fields.editor).toMatchObject({ name: "post_editor_id_fkey" });
    expect(target!.fields.post_by_author).toEqual({
      type: "toMany",
      target: "post",
      name: "post_author_id_fkey",
    });
    expect(target!.fields.post_by_editor).toEqual({
      type: "toMany",
      target: "post",
      name: "post_editor_id_fkey",
    });
  });

  it("names a self relation, and a one-to-one inverse is a to-one", () => {
    const result = translate([
      table(
        "node",
        [
          column("id", "integer"),
          column("parent_id", "integer", { nullable: true }),
        ],
        {
          fks: [fk("node", ["parent_id"], "node")],
          uniques: [{ name: "node_parent_id_key", columns: ["parent_id"] }],
        }
      ),
    ]);
    expect(result.document.models.node!.fields).toMatchObject({
      parent: { type: "toOne", target: "node", name: "node_parent_id_fkey" },
      node_by_parent: {
        type: "toOne",
        target: "node",
        name: "node_parent_id_fkey",
      },
    });
  });

  it("does not let a relation take a column's key", () => {
    const result = translate([
      account,
      table(
        "post",
        [
          column("id", "integer"),
          column("author_id", "integer"),
          column("author", "text"),
        ],
        {
          fks: [fk("post", ["author_id"], "account")],
        }
      ),
    ]);
    expect(result.document.models.post!.fields.author).toEqual({
      type: "string",
    });
    expect(result.document.models.post!.fields.author_2).toMatchObject({
      type: "toOne",
    });
  });

  it.each([
    [fk("post", ["author_id"], "missing"), "references undeclared"],
    [fk("post", ["author_id"], "account", ["code"]), "references non-key"],
    [
      fk("post", ["author_id"], "account", ["id"], { onDelete: "setDefault" }),
      "SET DEFAULT",
    ],
  ])("skips a foreign key it cannot state: %o", (foreignKey, reason) => {
    const result = translate([
      table("account", [column("id", "integer"), column("code", "integer")]),
      table("post", [column("id", "integer"), column("author_id", "integer")], {
        fks: [foreignKey],
      }),
    ]);
    expect(result.document.models.post!.fields.author).toBeUndefined();
    expect(result.skipped).toEqual([
      expect.objectContaining({
        kind: "foreignKey",
        reason: expect.stringContaining(reason),
      }),
    ]);
  });

  const joinTables = () => [
    table("post", [column("id", "integer")]),
    table("tag", [column("id", "integer")]),
    table(
      "post_tag",
      [column("post_id", "integer"), column("tag_id", "integer")],
      {
        pk: ["post_id", "tag_id"],
        fks: [
          fk("post_tag", ["post_id"], "post", ["id"], { onDelete: "cascade" }),
          fk("post_tag", ["tag_id"], "tag", ["id"], { onDelete: "cascade" }),
        ],
      }
    ),
  ];

  it("writes a pure join table as the generated junction of a many-to-many", () => {
    const result = translate(joinTables());
    expect(Object.keys(result.document.models)).toEqual(["post", "tag"]);
    expect(result.document.models.post!.fields.tag).toEqual({
      type: "toMany",
      target: "tag",
      junction: {
        table: "post_tag",
        source: "post_id",
        target: "tag_id",
        onDelete: "cascade",
        onUpdate: "noAction",
      },
    });
    expect(result.document.models.tag!.fields.post).toEqual({
      type: "toMany",
      target: "post",
    });
    expect([...result.generatedJunctions]).toEqual(["post_tag"]);
  });

  it("keeps a join table another foreign key references as a model", () => {
    const result = translate([
      ...joinTables(),
      table(
        "vote",
        [
          column("id", "integer"),
          column("post_id", "integer"),
          column("tag_id", "integer"),
        ],
        {
          fks: [
            fk("vote", ["post_id", "tag_id"], "post_tag", [
              "post_id",
              "tag_id",
            ]),
          ],
        }
      ),
    ]);
    expect(Object.keys(result.document.models)).toContain("post_tag");
    expect(result.document.models.vote!.fields.post_tag).toMatchObject({
      type: "toOne",
      target: "post_tag",
    });
    expect([...result.generatedJunctions]).toEqual([]);
  });

  it("keeps it as a junction model when the generated junction is another table", () => {
    const result = translate(joinTables(), { junctionModels: ["post_tag"] });
    const { post, post_tag: link } = result.document.models;
    expect(link!.fields).toMatchObject({
      post: { type: "toOne", target: "post", fields: ["post_id"] },
      tag: { type: "toOne", target: "tag", fields: ["tag_id"] },
    });
    expect(post!.fields.tag).toEqual({
      type: "toMany",
      target: "tag",
      junction: { model: "post_tag", source: "post", target: "tag" },
    });
    expect(post!.fields.post_tag).toEqual({
      type: "toMany",
      target: "post_tag",
    });
  });

  it("writes a composite-PK generated junction as a generated junction using its side token", () => {
    const result = translate([
      table("parent", [column("tenantId", "text"), column("code", "text")], {
        pk: ["tenantId", "code"],
      }),
      table("tag", [column("id", "text")]),
      table(
        "parent_tag",
        [
          column("parent_1", "text"),
          column("parent_2", "text"),
          column("tagId", "text"),
        ],
        {
          pk: ["parent_1", "parent_2", "tagId"],
          fks: [
            fk(
              "parent_tag",
              ["parent_1", "parent_2"],
              "parent",
              ["tenantId", "code"],
              {
                name: "parent_tag_parent_fkey",
                onDelete: "cascade",
                onUpdate: "cascade",
              }
            ),
            fk("parent_tag", ["tagId"], "tag", ["id"], {
              name: "parent_tag_tagId_fkey",
              onDelete: "cascade",
              onUpdate: "cascade",
            }),
          ],
          indexes: [
            {
              name: "parent_tag_tagId_idx",
              columns: ["tagId"],
              unique: false,
            },
          ],
        }
      ),
    ]);
    expect(Object.keys(result.document.models)).toEqual(["parent", "tag"]);
    expect(result.document.models.parent!.fields.tag).toEqual({
      type: "toMany",
      target: "tag",
      junction: {
        table: "parent_tag",
        source: "parent",
        target: "tagId",
        onDelete: "cascade",
        onUpdate: "cascade",
      },
    });
    expect(result.document.models.tag!.fields.parent).toEqual({
      type: "toMany",
      target: "parent",
    });
    expect([...result.generatedJunctions]).toEqual(["parent_tag"]);
  });

  it("keeps a composite-PK join table with custom column names as a junction model", () => {
    const result = translate([
      table("parent", [column("tenantId", "text"), column("code", "text")], {
        pk: ["tenantId", "code"],
      }),
      table("tag", [column("id", "text")]),
      table(
        "parent_tag",
        [
          column("tenant_ref", "text"),
          column("code_ref", "text"),
          column("tagId", "text"),
        ],
        {
          pk: ["tenant_ref", "code_ref", "tagId"],
          fks: [
            fk(
              "parent_tag",
              ["tenant_ref", "code_ref"],
              "parent",
              ["tenantId", "code"],
              { onDelete: "cascade" }
            ),
            fk("parent_tag", ["tagId"], "tag", ["id"], { onDelete: "cascade" }),
          ],
        }
      ),
    ]);
    expect(Object.keys(result.document.models)).toContain("parent_tag");
    expect([...result.generatedJunctions]).toEqual([]);
  });

  it("keeps a composite join table as a model when a synthesized constraint name exceeds 63 bytes", () => {
    const longTable = "organization_project_membership_association_history";
    const result = translate([
      table(
        "organization",
        [column("tenant_id", "integer"), column("code", "integer")],
        { pk: ["tenant_id", "code"] }
      ),
      table("project", [column("id", "integer")]),
      table(
        longTable,
        [
          column("organization_1", "integer"),
          column("organization_2", "integer"),
          column("projectId", "integer"),
        ],
        {
          pk: ["organization_1", "organization_2", "projectId"],
          fks: [
            fk(
              longTable,
              ["organization_1", "organization_2"],
              "organization",
              ["tenant_id", "code"],
              { name: "org_proj_org_fk", onDelete: "cascade" }
            ),
            fk(longTable, ["projectId"], "project", ["id"], {
              name: "org_proj_proj_fk",
              onDelete: "cascade",
            }),
          ],
        }
      ),
    ]);
    expect(Object.keys(result.document.models)).toContain(longTable);
    expect([...result.generatedJunctions]).toEqual([]);
  });

  it("keeps a composite join table as a model when expanded columns collide after case folding", () => {
    const result = translate([
      table("left_item", [column("a", "integer"), column("b", "integer")], {
        pk: ["a", "b"],
      }),
      table("right_item", [column("id", "integer")]),
      table(
        "item_link",
        [
          column("item_1", "integer"),
          column("item_2", "integer"),
          column("ITEM_1", "integer"),
        ],
        {
          pk: ["item_1", "item_2", "ITEM_1"],
          fks: [
            fk("item_link", ["item_1", "item_2"], "left_item", ["a", "b"], {
              name: "item_link_left_fk",
              onDelete: "cascade",
            }),
            fk("item_link", ["ITEM_1"], "right_item", ["id"], {
              name: "item_link_right_fk",
              onDelete: "cascade",
            }),
          ],
        }
      ),
    ]);
    expect(Object.keys(result.document.models)).toContain("item_link");
    expect([...result.generatedJunctions]).toEqual([]);
  });
});

describe("enums", () => {
  it("inlines a column's own derived enum, names a shared one, skips an unused one", () => {
    const result = translate(
      [
        table("t", [
          column("id", "integer"),
          column("status", "t_status_enum"),
          column("role", "member_role"),
          column("roles", "member_role[]"),
        ]),
      ],
      {
        enums: [
          { name: "t_status_enum", values: ["a", "b"] },
          { name: "member_role", values: ["owner", "member"] },
          { name: "orphan", values: ["x"] },
        ],
      }
    );
    expect(result.document.enums).toEqual({
      member_role: { values: ["owner", "member"], name: "member_role" },
    });
    expect(result.document.models.t!.fields).toMatchObject({
      status: { type: "enum", enum: ["a", "b"] },
      role: { type: "enum", enum: "member_role" },
      roles: { type: "enum", enum: "member_role", array: true },
    });
    expect(result.skipped).toEqual([
      expect.objectContaining({ kind: "enum", name: "orphan" }),
    ]);
  });
});

describe("SQLite", () => {
  const sqlite = (
    columns: ColumnDef[],
    extra: Parameters<typeof table>[2] = {}
  ) =>
    translate([table("t", [column("id", "INTEGER"), ...columns], extra)], {
      dialect: "sqlite",
    });

  it("reads VibORM's own spellings exactly", () => {
    const result = sqlite([
      column("name", "TEXT"),
      column("score", "REAL", { default: "1.5" }),
      column("data", "JSON", { nullable: true }),
      column("bytes", "BLOB", { nullable: true }),
      column("at", "TEXT", {
        default: "(strftime('%Y-%m-%dT%H:%M:%fZ','now'))",
      }),
      column("role", `TEXT CHECK("role" IN ('a', 'b'))`, { default: "'a'" }),
      column("price", "INTEGER", {
        default: "150",
        decimal: { precision: 10, scale: 2 } as never,
      }),
    ]);
    expect(result.document.models.t!.fields).toMatchObject({
      name: { type: "string" },
      score: { type: "number", default: 1.5 },
      data: { type: "json", nullable: true },
      bytes: { type: "blob", nullable: true },
      at: { type: "datetime", generate: { kind: "now" } },
      role: { type: "enum", enum: ["a", "b"], default: "a" },
      price: { type: "decimal", precision: 10, scale: 2, default: "1.50" },
    });
    expect(result.warnings).toEqual([]);
  });

  it("reads any other declared type by affinity, and says so", () => {
    const result = sqlite([
      column("name", "VARCHAR(20)"),
      column("flag", "BOOLEAN", { default: "0" }),
      column("at", "DATETIME", { nullable: true }),
    ]);
    expect(result.document.models.t!.fields).toMatchObject({
      name: { type: "string" },
      flag: { type: "boolean", default: false },
      at: { type: "datetime" },
    });
    expect(result.warnings.map((warning) => warning.name)).toEqual([
      "name",
      "flag",
      "at",
    ]);
  });

  it("reads a BLOB key, and a foreign key to it, as the uuid key VibORM stores there", () => {
    const result = translate(
      [
        table("a", [column("id", "BLOB")]),
        table("b", [column("id", "INTEGER"), column("a_id", "BLOB")], {
          fks: [fk("b", ["a_id"], "a")],
          indexes: [{ name: "b_a_id_idx", columns: ["a_id"], unique: false }],
        }),
      ],
      { dialect: "sqlite" }
    );
    expect(result.document.models.a!.fields.id).toMatchObject({
      type: "string",
      generate: { kind: "uuid", generate: false },
    });
    expect(result.document.models.b!.fields.a_id).toMatchObject({
      type: "string",
    });
    expect(
      result.warnings.map((warning) => `${warning.table}.${warning.name}`)
    ).toEqual(["a.id", "b.a_id"]);
  });
});

describe("MySQL", () => {
  const mysql = (
    columns: ColumnDef[],
    extra: Parameters<typeof table>[2] = {}
  ) =>
    translate([table("t", [column("id", "INT"), ...columns], extra)], {
      dialect: "mysql",
    });

  it.each([
    ["TEXT", { type: "string" }],
    [
      "varchar(80)",
      { type: "string", native: { db: "mysql", type: "VARCHAR(80)" } },
    ],
    ["LONGTEXT", { type: "string", native: { db: "mysql", type: "LONGTEXT" } }],
    ["tinyint(1)", { type: "boolean" }],
    ["INT", { type: "int" }],
    [
      "int unsigned",
      { type: "int", native: { db: "mysql", type: "INT UNSIGNED" } },
    ],
    ["BIGINT", { type: "bigint" }],
    [
      "bigint unsigned",
      { type: "bigint", native: { db: "mysql", type: "BIGINT UNSIGNED" } },
    ],
    ["DOUBLE", { type: "number" }],
    ["FLOAT", { type: "number", native: { db: "mysql", type: "FLOAT" } }],
    ["JSON", { type: "json" }],
    ["BLOB", { type: "blob" }],
    [
      "binary(16)",
      { type: "blob", native: { db: "mysql", type: "BINARY(16)" } },
    ],
    ["DATE", { type: "date" }],
    ["datetime(3)", { type: "datetime" }],
    [
      "TIMESTAMP",
      { type: "datetime", native: { db: "mysql", type: "TIMESTAMP" } },
    ],
    ["time(3)", { type: "time" }],
  ])("%s", (type, expected) => {
    expect(
      mysql([column("c", type)]).document.models.t!.fields.c
    ).toMatchObject(expected);
  });

  it("reads VARCHAR(191) as VibORM's keyed string only where the column is keyed", () => {
    const result = mysql(
      [column("keyed", "varchar(191)"), column("plain", "varchar(191)")],
      {
        indexes: [
          {
            name: "t_keyed_idx",
            columns: ["keyed"],
            unique: false,
            type: "btree",
          },
        ],
      }
    );
    expect(result.document.models.t!.fields).toMatchObject({
      keyed: { type: "string" },
      plain: { type: "string", native: { db: "mysql", type: "VARCHAR(191)" } },
    });
    expect(result.document.models.t!.fields.keyed).not.toHaveProperty("native");
  });

  it("reads an inline ENUM, a derived-name unique index as a key, and MySQL escapes", () => {
    const result = translate(
      [
        table(
          "t",
          [
            column("id", "INT"),
            column("role", "ENUM('a', 'b')", { default: "'a'" }),
            column("email", "varchar(191)"),
            column("note", "TEXT", { default: String.raw`'line\nbreak'` }),
            column("at", "datetime(3)", { default: "CURRENT_TIMESTAMP(3)" }),
            column("body", "TEXT", { default: "('it''s')" }),
            column("data", "JSON", { default: `('{"a": 1}')` }),
          ],
          {
            indexes: [
              {
                name: "t_email_key",
                columns: ["email"],
                unique: true,
                type: "btree",
              },
            ],
          }
        ),
      ],
      {
        dialect: "mysql",
        enums: [{ name: "ENUM('a', 'b')", values: ["a", "b"] }],
      }
    );
    expect(result.document.models.t!.fields).toMatchObject({
      role: { type: "enum", enum: ["a", "b"], default: "a" },
      email: { type: "string", unique: true },
      note: { type: "string", default: "line\nbreak" },
      body: { type: "string", default: "it's" },
      data: { type: "json", default: { a: 1 } },
      at: { type: "datetime", generate: { kind: "now" } },
    });
    expect(result.document.models.t!.indexes).toBeUndefined();
    expect(result.skipped).toEqual([]);
  });
});
