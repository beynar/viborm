import { MigrationError } from "@errors";
import { postgresMigrationDriver } from "@migrations/drivers/postgres";
import {
  SnowflakeMigrationDriver,
  snowflakeColumnType,
} from "@migrations/drivers/snowflake";
import { verifyDocument } from "@migrations/introspect/verify";
import { s } from "@schema";
import { serializeSchema } from "@schema/json";
import { describe, expect, it } from "vitest";

describe("SnowflakeMigrationDriver unit contracts", () => {
  it("formats Snowflake column types across numeric, text, binary, temporal, and other kinds", () => {
    const base = {
      TABLE_NAME: "T",
      COLUMN_NAME: "C",
      IS_NULLABLE: "NO",
      COLUMN_DEFAULT: null,
      NUMERIC_PRECISION: null,
      NUMERIC_SCALE: null,
      CHARACTER_MAXIMUM_LENGTH: null,
      DATETIME_PRECISION: null,
      IS_IDENTITY: null,
    };
    expect(snowflakeColumnType({ ...base, DATA_TYPE: "NUMBER" })).toBe(
      "number(38,0)"
    );
    expect(
      snowflakeColumnType({
        ...base,
        DATA_TYPE: "NUMBER",
        NUMERIC_PRECISION: 10,
        NUMERIC_SCALE: 2,
      })
    ).toBe("number(10,2)");
    expect(snowflakeColumnType({ ...base, DATA_TYPE: "TEXT" })).toBe("varchar");
    expect(
      snowflakeColumnType({
        ...base,
        DATA_TYPE: "TEXT",
        CHARACTER_MAXIMUM_LENGTH: 120,
      })
    ).toBe("varchar(120)");
    expect(snowflakeColumnType({ ...base, DATA_TYPE: "BINARY" })).toBe(
      "binary"
    );
    expect(
      snowflakeColumnType({
        ...base,
        DATA_TYPE: "BINARY",
        CHARACTER_MAXIMUM_LENGTH: 32,
      })
    ).toBe("binary(32)");
    expect(snowflakeColumnType({ ...base, DATA_TYPE: "TIME" })).toBe("time");
    expect(
      snowflakeColumnType({
        ...base,
        DATA_TYPE: "TIMESTAMP_TZ",
        DATETIME_PRECISION: 6,
      })
    ).toBe("timestamp_tz(6)");
    expect(snowflakeColumnType({ ...base, DATA_TYPE: "VARIANT" })).toBe(
      "variant"
    );
  });

  it("introspects tables, columns, vectors, primary/unique/imported keys and rejects missing db/schema", async () => {
    const driver = new SnowflakeMigrationDriver();
    await expect(
      driver.introspect(async () => ({
        rows: [{ database: null, schema: null }] as never[],
      }))
    ).rejects.toThrow(MigrationError);

    const snapshot = await driver.introspect(async (sqlText) => {
      if (sqlText.includes("CURRENT_DATABASE()")) {
        return {
          rows: [{ database: "WAREHOUSE", schema: "PUBLIC" }] as never[],
        };
      }
      if (sqlText.includes("INFORMATION_SCHEMA.TABLES")) {
        return {
          rows: [{ TABLE_NAME: "ORDERS" }, { TABLE_NAME: "USERS" }] as never[],
        };
      }
      if (sqlText.includes("INFORMATION_SCHEMA.COLUMNS")) {
        return {
          rows: [
            {
              TABLE_NAME: "USERS",
              COLUMN_NAME: "ID",
              DATA_TYPE: "NUMBER",
              IS_NULLABLE: "NO",
              COLUMN_DEFAULT: "SEQ.NEXTVAL",
              NUMERIC_PRECISION: 38,
              NUMERIC_SCALE: 0,
              CHARACTER_MAXIMUM_LENGTH: null,
              DATETIME_PRECISION: null,
              IS_IDENTITY: "NO",
            },
            {
              TABLE_NAME: "USERS",
              COLUMN_NAME: "EMAIL",
              DATA_TYPE: "TEXT",
              IS_NULLABLE: "NO",
              COLUMN_DEFAULT: null,
              NUMERIC_PRECISION: null,
              NUMERIC_SCALE: null,
              CHARACTER_MAXIMUM_LENGTH: 255,
              DATETIME_PRECISION: null,
              IS_IDENTITY: null,
            },
            {
              TABLE_NAME: "ORDERS",
              COLUMN_NAME: "ID",
              DATA_TYPE: "NUMBER",
              IS_NULLABLE: "NO",
              COLUMN_DEFAULT: null,
              NUMERIC_PRECISION: 38,
              NUMERIC_SCALE: 0,
              CHARACTER_MAXIMUM_LENGTH: null,
              DATETIME_PRECISION: null,
              IS_IDENTITY: "YES",
            },
            {
              TABLE_NAME: "ORDERS",
              COLUMN_NAME: "USER_ID",
              DATA_TYPE: "NUMBER",
              IS_NULLABLE: "NO",
              COLUMN_DEFAULT: null,
              NUMERIC_PRECISION: 38,
              NUMERIC_SCALE: 0,
              CHARACTER_MAXIMUM_LENGTH: null,
              DATETIME_PRECISION: null,
              IS_IDENTITY: null,
            },
            {
              TABLE_NAME: "ORDERS",
              COLUMN_NAME: "AMOUNT",
              DATA_TYPE: "NUMBER",
              IS_NULLABLE: "YES",
              COLUMN_DEFAULT: "0",
              NUMERIC_PRECISION: 12,
              NUMERIC_SCALE: 2,
              CHARACTER_MAXIMUM_LENGTH: null,
              DATETIME_PRECISION: null,
              IS_IDENTITY: null,
            },
            {
              TABLE_NAME: "ORDERS",
              COLUMN_NAME: "EMB",
              DATA_TYPE: "VECTOR",
              IS_NULLABLE: "YES",
              COLUMN_DEFAULT: null,
              NUMERIC_PRECISION: null,
              NUMERIC_SCALE: null,
              CHARACTER_MAXIMUM_LENGTH: null,
              DATETIME_PRECISION: null,
              IS_IDENTITY: null,
            },
            {
              TABLE_NAME: "ORDERS",
              COLUMN_NAME: "EMB_INT",
              DATA_TYPE: "VECTOR",
              IS_NULLABLE: "YES",
              COLUMN_DEFAULT: null,
              NUMERIC_PRECISION: null,
              NUMERIC_SCALE: null,
              CHARACTER_MAXIMUM_LENGTH: null,
              DATETIME_PRECISION: null,
              IS_IDENTITY: null,
            },
            {
              TABLE_NAME: "ORDERS",
              COLUMN_NAME: "EMB_BAD",
              DATA_TYPE: "VECTOR",
              IS_NULLABLE: "YES",
              COLUMN_DEFAULT: null,
              NUMERIC_PRECISION: null,
              NUMERIC_SCALE: null,
              CHARACTER_MAXIMUM_LENGTH: null,
              DATETIME_PRECISION: null,
              IS_IDENTITY: null,
            },
            {
              TABLE_NAME: "ORPHAN",
              COLUMN_NAME: "X",
              DATA_TYPE: "TEXT",
              IS_NULLABLE: "YES",
              COLUMN_DEFAULT: null,
              NUMERIC_PRECISION: null,
              NUMERIC_SCALE: null,
              CHARACTER_MAXIMUM_LENGTH: null,
              DATETIME_PRECISION: null,
              IS_IDENTITY: null,
            },
          ] as never[],
        };
      }
      if (sqlText.startsWith("SHOW PRIMARY KEYS")) {
        return {
          rows: [
            {
              schema_name: "PUBLIC",
              table_name: "ORDERS",
              column_name: "ID",
              key_sequence: 1,
              constraint_name: "ORDERS_PK",
            },
            {
              schema_name: "PUBLIC",
              table_name: "USERS",
              column_name: "ID",
              key_sequence: 1,
              constraint_name: "USERS_PK",
            },
          ] as never[],
        };
      }
      if (sqlText.startsWith("SHOW UNIQUE KEYS")) {
        return {
          rows: [
            {
              schema_name: "PUBLIC",
              table_name: "USERS",
              column_name: "EMAIL",
              key_sequence: 1,
              constraint_name: "USERS_EMAIL_UQ",
            },
          ] as never[],
        };
      }
      if (sqlText.startsWith("SHOW IMPORTED KEYS")) {
        return {
          rows: [
            {
              pk_database_name: "WAREHOUSE",
              pk_schema_name: "PUBLIC",
              pk_table_name: "USERS",
              pk_column_name: "ID",
              fk_table_name: "ORDERS",
              fk_column_name: "USER_ID",
              key_sequence: 1,
              fk_name: "ORDERS_USER_FK",
              update_rule: "NO ACTION",
              delete_rule: "CASCADE",
            },
            {
              pk_database_name: "OTHER_DB",
              pk_schema_name: "OTHER_SCH",
              pk_table_name: "EXT",
              pk_column_name: "ID",
              fk_table_name: "ORDERS",
              fk_column_name: "USER_ID",
              key_sequence: 1,
              fk_name: "ORDERS_EXT_FK",
              update_rule: null,
              delete_rule: null,
            },
          ] as never[],
        };
      }
      if (sqlText.startsWith("SHOW COLUMNS IN TABLE")) {
        return {
          rows: [
            {
              table_name: "ORDERS",
              column_name: "EMB",
              data_type: JSON.stringify({
                type: "VECTOR",
                dimension: 3,
                vectorElementType: { type: "REAL" },
              }),
            },
            {
              table_name: "ORDERS",
              column_name: "EMB_INT",
              data_type: JSON.stringify({
                type: "VECTOR",
                dimension: 4,
                vectorElementType: { type: "FIXED" },
              }),
            },
            {
              table_name: "ORDERS",
              column_name: "EMB_BAD",
              data_type: "not-json",
            },
          ] as never[],
        };
      }
      return { rows: [] };
    });

    expect(snapshot.tables.map((t) => t.name)).toEqual(["ORDERS", "USERS"]);
    const orders = snapshot.tables.find((t) => t.name === "ORDERS")!;
    expect(orders.columns.find((c) => c.name === "EMB")?.type).toBe(
      "vector(float, 3)"
    );
    expect(orders.columns.find((c) => c.name === "EMB_INT")?.type).toBe(
      "vector(int, 4)"
    );
    expect(orders.foreignKeys).toHaveLength(2);
    expect(orders.foreignKeys[1]?.referencedTable).toBe(
      "OTHER_DB.OTHER_SCH.EXT"
    );
  });

  it("maps scalar types, inventory queries, and refuses all write/DDL methods", async () => {
    const bare = new SnowflakeMigrationDriver();
    const scoped: SnowflakeMigrationDriver = Object.assign(
      Object.create(bare),
      { namespace: "ANALYTICS" }
    );

    for (const driver of [bare, scoped])
      expect(driver.generateInventoryTables().sql).toContain("'VIEW'");
    expect(bare.generateInventoryTables().params).toEqual([]);
    expect(scoped.generateInventoryTables().params).toEqual(["ANALYTICS"]);
    expect(bare.generateInventoryEnums()).toBeNull();
    expect(bare.escapeIdentifier('a"b')).toBe('"a""b"');
    expect(bare.getDefaultExpression()).toBeUndefined();
    expect(bare.getEnumColumnType()).toBe("varchar");

    const scalars = [
      s.string(),
      s.string().array(),
      s.enum(["a"]),
      s.int(),
      s.bigInt(),
      s.number(),
      s.decimal({ precision: 10, scale: 2 }),
      s.boolean(),
      s.dateTime(),
      s.date(),
      s.time(),
      s.json(),
      s.vector().dimension(3),
      s.vector(),
      s.point(),
      s.blob(),
    ];
    for (const sc of scalars) {
      expect(bare.mapScalarType(sc, sc["~"].state)).toBeTruthy();
    }
    expect(bare.mapScalarType(s.string(), { type: "decimal" } as never)).toBe(
      "number(38,0)"
    );
    expect(bare.mapScalarType(s.string(), { type: "unknown" } as never)).toBe(
      "variant"
    );

    await expect(bare.tableHoldsRows({} as never, "T")).rejects.toThrow(
      MigrationError
    );
    await expect(bare.undeclaredValue()).rejects.toThrow(MigrationError);

    const writeMethods: (() => unknown)[] = [
      () => bare.generateAcquireLock(),
      () => bare.generateReleaseLock(),
      () => bare.generateDropTableSQL(),
      () => bare.generateDropEnumSQL(),
      () => bare.generateCreateTable(),
      () => bare.generateDropTable(),
      () => bare.generateRenameTable(),
      () => bare.generateAddColumn(),
      () => bare.generateDropColumn(),
      () => bare.generateRenameColumn(),
      () => bare.generateAlterColumn(),
      () => bare.generateCreateIndex(),
      () => bare.generateDropIndex(),
      () => bare.generateAddForeignKey(),
      () => bare.generateDropForeignKey(),
      () => bare.generateAddUniqueConstraint(),
      () => bare.generateDropUniqueConstraint(),
      () => bare.generateAddPrimaryKey(),
      () => bare.generateDropPrimaryKey(),
      () => bare.generateCreateView(),
      () => bare.generateDropView(),
      () => bare.generateCreateEnum(),
      () => bare.generateDropEnum(),
      () => bare.generateAlterEnum(),
    ];
    for (const fn of writeMethods) {
      expect(fn).toThrow(MigrationError);
    }
  });

  it("verifies drift warnings across renamed constraints, enums, views, indexes, and column changes", async () => {
    const users = s
      .model({
        id: s.int().id(),
        email: s.string().unique(),
        role: s.enum(["admin", "user"]),
        posts: s.toMany(() => posts),
      })
      .index(["role"]);
    const posts = s.model({
      id: s.int().id(),
      userId: s.int(),
      author: s
        .toOne(() => users)
        .fields("userId")
        .references("id"),
    });
    const activeUsers = s.view(() => users, { select: { id: true } });
    const doc = serializeSchema({ users, posts, activeUsers });
    const res = await verifyDocument(
      doc,
      {
        tables: [
          {
            name: "users",
            columns: [
              { name: "id", type: "integer", nullable: false },
              {
                name: "email",
                type: "varchar(50)",
                nullable: true,
                default: "'a'",
              },
              { name: "legacy", type: "text", nullable: true },
            ],
            primaryKey: { columns: ["id"], name: "users_pkey" },
            uniqueConstraints: [
              { name: "custom_email_uq", columns: ["email"] },
            ],
            indexes: [{ name: "old_idx", columns: ["legacy"], unique: false }],
            foreignKeys: [],
          },
          {
            name: "posts",
            columns: [
              { name: "id", type: "integer", nullable: false },
              { name: "userId", type: "integer", nullable: false },
            ],
            primaryKey: { columns: ["id"], name: "posts_pkey" },
            uniqueConstraints: [],
            indexes: [],
            foreignKeys: [
              {
                name: "custom_posts_fk",
                columns: ["userId"],
                referencedTable: "users",
                referencedColumns: ["id"],
              },
            ],
          },
          {
            name: "extra_table",
            columns: [{ name: "id", type: "integer", nullable: false }],
            primaryKey: { columns: ["id"], name: "extra_pkey" },
            uniqueConstraints: [],
            indexes: [],
            foreignKeys: [],
          },
        ],
        enums: [{ name: "old_enum", values: ["x"] }],
        views: [
          {
            name: "old_view",
            sql: "SELECT 1",
            hash: "0".repeat(40),
            dependsOn: [],
          },
        ],
      },
      postgresMigrationDriver
    );
    expect(res.warnings.length).toBeGreaterThan(5);
    expect(res.drifted.has("users")).toBe(true);
    expect(res.drifted.has("posts")).toBe(true);
  });
});
