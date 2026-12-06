import { createClient } from "@client/client";
import { createMigrationClient } from "@migrations";
import { compileGeneratedTransition } from "@migrations/compile";
import { diff, isDestructiveOperation } from "@migrations/differ";
import { getMigrationDriver } from "@migrations/drivers";
import { libsqlMigrationDriver } from "@migrations/drivers/libsql";
import { mysqlMigrationDriver } from "@migrations/drivers/mysql";
import { introspect as introspectMySQL } from "@migrations/drivers/mysql/introspect";
import { postgresMigrationDriver } from "@migrations/drivers/postgres";
import { introspectPostgresSchema } from "@migrations/drivers/postgres/introspect";
import { sqlite3MigrationDriver } from "@migrations/drivers/sqlite";
import { introspect as introspectSQLite } from "@migrations/drivers/sqlite/introspect";
import { parseMySqlEnumValues } from "@migrations/drivers/type-mapping";
import { generateV1 } from "@migrations/generate-v1";
import { inlineEnumValues } from "@migrations/push/enum-removals";
import {
  fingerprintSnapshot,
  normalizeDefault,
  normalizeType,
} from "@migrations/push-fingerprint";
import { resolveAmbiguousChanges } from "@migrations/resolver";
import { serializeModels } from "@migrations/serializer";
import { SqlAssembly } from "@migrations/sql-assembly";
import { MemoryEstateStorage } from "@migrations/storage/memory";
import {
  assertEstateTargetMatches,
  normalizeManagedTables,
  selectManagedSnapshot,
} from "@migrations/target";
import type { SchemaSnapshot, TableDef } from "@migrations/types";
import { derivedMigrationName, sortOperations } from "@migrations/utils";
import {
  encodeEstateDescriptor,
  parseEstateDescriptor,
} from "@migrations/v1-parse";
import { s } from "@schema";
import { hydrateSchemaNames } from "@schema/hydration";
import { DbNull, JsonNull } from "@schema/json-null";
import { MYSQL, PG } from "@schema/scalars/native-types";
import type { StandardSchemaV1 } from "@standard-schema/spec";
import { PlanningDriver } from "@tests/fixtures/drivers/planning";
import { describe, expect, test } from "vitest";
import { ddlContext, pgEstateDriver } from "./_estate";

const MISSING_RESOLUTION_PATTERN = /Missing resolution/;
const SCOPE_PATTERN = /scope/;
const BOUNDARY_PATTERN = /boundary/;

const table = (name: string): TableDef => ({
  name,
  columns: [{ name: "id", type: "integer", nullable: false }],
  indexes: [],
  uniqueConstraints: [],
  foreignKeys: [],
});
const snapshot = (item: TableDef): SchemaSnapshot => ({ tables: [item] });

describe("adversarial migration regressions", () => {
  test("PostgreSQL spatial index rendering uses the native GiST method", () => {
    expect(
      postgresMigrationDriver.generateCreateIndex(
        {
          type: "createIndex",
          tableName: "places",
          index: {
            name: "places_location_idx",
            columns: ["location"],
            unique: false,
            type: "spatial",
          },
        },
        ddlContext("artifact")
      )
    ).toBe(
      'CREATE INDEX "places_location_idx" ON "places" USING gist ("location")'
    );
  });
  test("PostgreSQL generated clocks retain UTC and millisecond physical domains", () => {
    const cases = [
      [s.date().now(), "(CURRENT_TIMESTAMP AT TIME ZONE 'UTC')"],
      [s.dateTime(PG.DATETIME.TIMESTAMPTZ(3)).now(), "CURRENT_TIMESTAMP"],
      [
        s.dateTime(PG.DATETIME.TIMESTAMP(3)).withoutTimezone().now(),
        "(CURRENT_TIMESTAMP AT TIME ZONE 'UTC')",
      ],
      [
        s.dateTime(PG.DATETIME.TIMESTAMPTZ(6)).now(),
        "date_trunc('milliseconds', CURRENT_TIMESTAMP)",
      ],
      [
        s.dateTime(PG.DATETIME.TIMESTAMP(6)).withoutTimezone().now(),
        "date_trunc('milliseconds', (CURRENT_TIMESTAMP AT TIME ZONE 'UTC'))",
      ],
      [s.time(PG.DATETIME.TIMETZ(3)).now(), "timezone('UTC', CURRENT_TIME)"],
      [
        s.time(PG.DATETIME.TIME(3)).now(),
        "(CURRENT_TIMESTAMP AT TIME ZONE 'UTC')",
      ],
    ] as const;
    for (const [field, sql] of cases)
      expect(
        postgresMigrationDriver.getDefaultExpression(field, field["~"].state)
      ).toBe(sql);
    const birth = s.dateTime().default("0000-01-01T00:00:00.000Z");
    expect(
      postgresMigrationDriver.getDefaultExpression(birth, birth["~"].state)
    ).toContain("0001-01-01T00:00:00.000Z BC");
  });

  test("inline enum edits retain their values and accompanying nullability edits", async () => {
    const previous = {
      ...table("users"),
      columns: [{ name: "role", type: "ENUM('old','keep')", nullable: false }],
    };
    for (const nullable of [false, true]) {
      const next = {
        ...previous,
        columns: [{ name: "role", type: "ENUM('keep','new')", nullable }],
      };
      const result = await diff(snapshot(previous), snapshot(next));
      expect(result.ambiguousChanges).toEqual([]);
      expect(result.operations).toContainEqual(
        expect.objectContaining({
          type: "alterEnum",
          newValues: ["keep", "new"],
          addValues: ["new"],
          removeValues: ["old"],
          dependentColumns: [{ tableName: "users", columnName: "role" }],
        })
      );
      expect(
        result.operations.some((operation) => operation.type === "alterColumn")
      ).toBe(nullable);
    }
  });

  test("authored polymorphic history refuses changed meaning and permits member removal", async () => {
    const member = {
      publicType: "post",
      storedType: "post",
      targetTable: "posts",
    };
    const history = {
      ownerTable: "comments",
      relation: "subject",
      kind: "toOne",
      storageRef: "subject_type",
      members: [member],
    } as const;
    const before: SchemaSnapshot = {
      tables: [],
      polymorphicStorage: [history],
    };
    await expect(diff(before, before)).resolves.toMatchObject({
      operations: [],
    });
    for (const change of [
      { storedType: "article" },
      { targetTable: "articles" },
    ])
      await expect(
        diff(before, {
          tables: [],
          polymorphicStorage: [
            { ...history, members: [{ ...member, ...change }] },
          ],
        })
      ).rejects.toThrow("author manual transition");
    await expect(
      diff(before, {
        tables: [],
        polymorphicStorage: [{ ...history, members: [] }],
      })
    ).resolves.toMatchObject({ operations: [] });
    await expect(diff(before, { tables: [] })).resolves.toMatchObject({
      operations: [],
    });
  });

  test("enum-array removal preserves ordinal positions and nullable replacements", () => {
    const schema = snapshot({
      ...table("users"),
      columns: [
        {
          name: "roles",
          type: "Role[]",
          nullable: true,
          default: "ARRAY['keep']::Role[]",
        },
      ],
    });
    const sql = postgresMigrationDriver.compileStatements(
      {
        type: "alterEnum",
        enumName: "Role",
        removeValues: ["old", "obsolete", "unmapped"],
        newValues: ["keep", "new"],
        valueReplacements: { old: "new", obsolete: null },
        dependentColumns: [{ tableName: "users", columnName: "roles" }],
      },
      ddlContext("artifact", { currentSchema: schema })
    );
    expect(sql.join("\n")).toContain("WITH ORDINALITY");
    expect(sql.join("\n")).toContain("ORDER BY position");
    expect(sql.join("\n")).toContain("WHEN 'old' THEN 'new'");
    expect(sql.join("\n")).toContain("WHEN 'obsolete' THEN NULL");
    expect(sql.join("\n")).not.toContain("WHEN 'unmapped'");
    expect(sql[0]).toContain("DROP DEFAULT");
    expect(sql.at(-1)).toContain("SET DEFAULT");
  });

  test("managed table membership rejects malformed names and shared enum escapes", () => {
    for (const value of [42, [""], ["bad\0name"], ["users", "users"]])
      expect(() => normalizeManagedTables(value)).toThrow();
    const managed = {
      ...table("users"),
      columns: [{ name: "role", type: "Role[]", nullable: false }],
    };
    const foreign = {
      ...table("foreign"),
      columns: [{ name: "role", type: "Role", nullable: false }],
    };
    expect(() =>
      selectManagedSnapshot(
        {
          tables: [managed, foreign],
          enums: [{ name: "Role", values: ["one"] }],
        },
        { dialect: "postgresql", namespace: "public", tables: ["users"] }
      )
    ).toThrow("shares a managed enum");
    expect(() =>
      selectManagedSnapshot(
        snapshot(foreign),
        { dialect: "sqlite", tables: ["users"] },
        true
      )
    ).toThrow("outside");
  });

  test("catalog default normalization retains boolean, array and expression distinctions", () => {
    for (const value of ["false", "'f'", "0"])
      expect(normalizeDefault(value, "boolean")).toBe("false");
    expect(normalizeDefault("'CaseSensitive'")).toBe("'CaseSensitive'");
    expect(normalizeDefault("UUID_GENERATE_V4()", "uuid")).toBe(
      "uuid_generate_v4()"
    );
    expect(normalizeDefault("(1)+(2)", "integer")).toBe("(1)+(2)");
    expect(normalizeDefault("'{t,f,NULL}'", "boolean[]")).toBe(
      normalizeDefault("'{true,false,NULL}'", "boolean[]")
    );
    expect(normalizeDefault("'{NULL}'", "text[]")).not.toBe(
      normalizeDefault("'{\"NULL\"}'", "text[]")
    );
    expect(normalizeDefault("'{1,-2}'", "integer[]")).toBe(
      normalizeDefault('\'{"1","-2"}\'', "integer[]")
    );
  });

  test("PostgreSQL literal date and timestamp arrays preserve historical years", () => {
    const dates = s.date().array().default(["0000-01-01", "2024-02-29"]);
    const stamps = s.dateTime().array().default(["0000-01-01T00:00:00.000Z"]);
    expect(
      postgresMigrationDriver.getDefaultExpression(dates, dates["~"].state)
    ).toContain("0001-01-01 BC");
    expect(
      postgresMigrationDriver.getDefaultExpression(stamps, stamps["~"].state)
    ).toContain("0001-01-01T00:00:00.000Z BC");
  });

  test("nullable temporal defaults, native clocks, and ordinary type names retain their meaning", () => {
    const birth = s.date().default("0000-01-01");
    expect(
      postgresMigrationDriver.getDefaultExpression(birth, birth["~"].state)
    ).toBe("'0001-01-01 BC'");
    const absent = s.dateTime().nullable().default(null);
    expect(
      postgresMigrationDriver.getDefaultExpression(absent, absent["~"].state)
    ).toBeUndefined();
    const clock = s.dateTime(MYSQL.DATETIME.DATETIME()).now();
    expect(
      mysqlMigrationDriver.getDefaultExpression(clock, clock["~"].state)
    ).toBe("CURRENT_TIMESTAMP");
    expect(mysqlMigrationDriver.escapeValue(null)).toBe("NULL");
    expect(parseMySqlEnumValues("varchar(30)")).toBeNull();
  });

  test("optional primary-key names converge but foreign unique names refuse churn", async () => {
    const unnamed = { ...table("users"), primaryKey: { columns: ["id"] } };
    const named = {
      ...unnamed,
      primaryKey: { name: "users_pkey", columns: ["id"] },
    };
    const options = { refuseConstraintNameChurn: true };
    expect(
      (await diff(snapshot(unnamed), snapshot(named), options)).operations
    ).toEqual([]);
    expect(
      (await diff(snapshot(named), snapshot(unnamed), options)).operations
    ).toEqual([]);
    const source = {
      ...unnamed,
      uniqueConstraints: [{ name: "foreign_key", columns: ["id"] }],
    };
    const desired = {
      ...source,
      uniqueConstraints: [{ name: "desired_key", columns: ["id"] }],
    };
    await expect(
      diff(snapshot(source), snapshot(desired), options)
    ).rejects.toThrow("under different name");
    expect(
      (await diff(snapshot(source), snapshot(source), options)).operations
    ).toEqual([]);
  });

  test("managed enum arrays cannot leak into an excluded table", () => {
    const owned = {
      ...table("users"),
      columns: [{ name: "role", type: "Role[]", nullable: false }],
    };
    const foreign = { ...owned, name: "external" };
    expect(() =>
      selectManagedSnapshot(
        {
          tables: [owned, foreign],
          enums: [{ name: "Role", values: ["one"] }],
        },
        { dialect: "postgresql", namespace: "public", tables: ["users"] }
      )
    ).toThrow("shares a managed enum");
  });

  test("an enum addition without a requested ordering appends its value", () => {
    const statements = postgresMigrationDriver.compileStatements(
      { type: "alterEnum", enumName: "Role", addValues: ["new"] },
      ddlContext("artifact", {
        currentSchema: {
          tables: [],
          enums: [{ name: "Role", values: ["old"] }],
        },
      })
    );
    expect(statements).toEqual(["ALTER TYPE \"Role\" ADD VALUE 'new'"]);
  });

  test("a literal default is of its column's type, whatever the field's validator says, and never nonfinite", () => {
    // The field's own validator judges the default where a create takes it
    // (an extension's stamp may replace it); the column still holds it.
    const refused = s
      .string()
      .schema({
        "~standard": {
          version: 1,
          vendor: "fixture",
          validate: () => ({ issues: [{ message: "refused" }] }),
        },
      })
      .default("bad");
    const infinite = s
      .number()
      .schema({
        "~standard": {
          version: 1,
          vendor: "fixture",
          validate: () => ({ value: Number.POSITIVE_INFINITY }),
        },
      })
      .default(1);
    const mistyped = Reflect.apply(refused.default, refused, [42]);
    const bytes = s.blob().default(new Uint8Array([1, 2]));
    for (const driver of [
      postgresMigrationDriver,
      mysqlMigrationDriver,
      sqlite3MigrationDriver,
    ]) {
      expect(
        driver.getDefaultExpression(refused, refused["~"].state)
      ).toContain("bad");
      expect(() =>
        driver.getDefaultExpression(mistyped, mistyped["~"].state)
      ).toThrow("declared scalar schema refused");
      expect(() =>
        driver.getDefaultExpression(infinite, infinite["~"].state)
      ).toThrow("not a finite number");
      expect(
        driver.getDefaultExpression(bytes, bytes["~"].state)
      ).toBeUndefined();
    }
  });

  test("one PostgreSQL enum name cannot carry two declared value vocabularies", () => {
    const schema = {
      entry: s.model({
        id: s.int().id(),
        first: s.enum(["one", "two"]).name("Shared"),
        second: s.enum(["one", "three"]).name("Shared"),
      }),
    };
    expect(() =>
      serializeModels(schema, { migrationDriver: postgresMigrationDriver })
    ).toThrow("incompatible values");
  });

  test("named foreign constraints converge or refuse only an equivalent-name churn", async () => {
    const foreignKey = {
      name: "legacy_fk",
      columns: ["id"],
      referencedTable: "parent",
      referencedColumns: ["id"],
      onDelete: "cascade",
    } as const;
    const declaration = {
      ...foreignKey,
      columns: ["id"],
      referencedColumns: ["id"],
    };
    const source = {
      ...table("entry"),
      foreignKeys: [declaration],
    };
    const current: SchemaSnapshot = { tables: [source, table("parent")] };
    await expect(
      diff(current, current, { refuseConstraintNameChurn: true })
    ).resolves.toMatchObject({ operations: [] });
    const sameShape = {
      ...source,
      foreignKeys: [{ ...declaration, name: "desired_fk" }],
    };
    await expect(
      diff(
        current,
        { tables: [sameShape, table("parent")] },
        { refuseConstraintNameChurn: true }
      )
    ).rejects.toThrow("under different name");
    const changedShape = {
      ...source,
      foreignKeys: [
        {
          ...declaration,
          name: "desired_fk",
          onDelete: "restrict" as const,
        },
      ],
    };
    const changed = await diff(
      current,
      { tables: [changedShape, table("parent")] },
      { refuseConstraintNameChurn: true }
    );
    expect(changed.operations.map((operation) => operation.type)).toEqual([
      "dropForeignKey",
      "addForeignKey",
    ]);
  });

  test("renamed PostgreSQL enum arrays cross text arrays before adopting the new type", () => {
    const schema = {
      ...snapshot({
        ...table("users"),
        columns: [{ name: "roles", type: "Role[]", nullable: true }],
      }),
      enums: [{ name: "Role", values: ["one"] }],
    };
    const sql = postgresMigrationDriver.compileStatements(
      {
        type: "alterColumn",
        tableName: "users",
        columnName: "roles",
        from: { name: "roles", type: "Role[]", nullable: true },
        to: { name: "roles", type: "RenamedRole[]", nullable: true },
      },
      ddlContext("artifact", {
        currentSchema: schema,
        precedingOperations: [
          {
            type: "createEnum",
            enumDef: { name: "RenamedRole", values: ["one"] },
          },
        ],
      })
    );
    expect(sql.join("\n")).toContain('::text[]::"RenamedRole"[]');
    expect(
      isDestructiveOperation({
        type: "alterEnum",
        enumName: "Role",
        newValues: ["one"],
        removeValues: [],
      })
    ).toBe(false);
  });
  test("enum-only reorder records the full order without inventing additions or removals", async () => {
    const before: SchemaSnapshot = {
      tables: [],
      enums: [{ name: "Role", values: ["one", "two"] }],
    };
    const after: SchemaSnapshot = {
      tables: [],
      enums: [{ name: "Role", values: ["two", "one"] }],
    };
    const result = await diff(before, after);
    expect(result.operations).toEqual([
      {
        type: "alterEnum",
        enumName: "Role",
        addValues: undefined,
        removeValues: undefined,
        newValues: ["two", "one"],
        dependentColumns: undefined,
      },
    ]);
    for (const operation of result.operations)
      expect(isDestructiveOperation(operation)).toBe(false);
  });

  test("native precision-six Time clocks generate logical milliseconds", () => {
    for (const type of [PG.DATETIME.TIME(6), PG.DATETIME.TIMETZ(6)]) {
      const field = s.time(type).now();
      expect(
        postgresMigrationDriver.getDefaultExpression(field, field["~"].state)
      ).toBe("timezone('UTC', CURRENT_TIME(3))");
    }
    expect(
      normalizeDefault("timezone('UTC', CURRENT_TIME(3))", "timetz(6)")
    ).toBe(
      normalizeDefault("timezone('UTC'::text, CURRENT_TIME(3))", "timetz(6)")
    );
    expect(
      normalizeDefault("timezone('UTC', CURRENT_TIME(3))", "timetz(6)")
    ).not.toBe(normalizeDefault("timezone('UTC', CURRENT_TIME)", "timetz(6)"));
  });

  test("transformed JSON document-null defaults do not become SQL NULL", () => {
    const schema = {
      entry: s.model({
        id: s.int().id(),
        document: s
          .json()
          .schema({
            "~standard": {
              version: 1,
              vendor: "fixture",
              validate: () => ({ value: null }),
            },
          })
          .default({ input: true }),
        nullableDocument: s
          .json()
          .nullable()
          .schema({
            "~standard": {
              version: 1,
              vendor: "fixture",
              validate: () => ({ value: null }),
            },
          })
          .default({ input: true }),
        sqlNull: s.json().nullable().default(null),
        missing: s.json().nullable().default(DbNull),
      }),
    };
    hydrateSchemaNames(schema);
    for (const driver of [
      postgresMigrationDriver,
      mysqlMigrationDriver,
      sqlite3MigrationDriver,
    ]) {
      const table = serializeModels(schema, { migrationDriver: driver })
        .tables[0];
      const columns = new Map(
        table?.columns.map((column) => [column.name, column])
      );
      const documentNull = driver.dialect === "mysql" ? "('null')" : "'null'";
      expect(columns.get("document")?.default).toBe(documentNull);
      expect(columns.get("nullableDocument")?.default).toBe(documentNull);
      expect(columns.get("sqlNull")?.default).toBe(
        driver.dialect === "sqlite" ? "NULL" : undefined
      );
      expect(columns.get("missing")?.default).toBe(
        driver.dialect === "sqlite" ? "NULL" : undefined
      );
      if (!table) throw new Error("Expected serialized table");
      expect(
        driver.generateDDL(
          { type: "createTable", table },
          { destination: "artifact" }
        )
      ).not.toContain("NOT NULL DEFAULT NULL");
    }
  });

  test("literal defaults use scalar transforms exactly once and retain sentinel/function contracts", () => {
    let stringCalls = 0;
    let jsonCalls = 0;
    const stringSchema = {
      "~standard": {
        version: 1,
        vendor: "fixture",
        validate: () => {
          stringCalls++;
          return { value: "NORMALIZED" };
        },
      },
    } satisfies StandardSchemaV1<string>;
    const jsonSchema = {
      "~standard": {
        version: 1,
        vendor: "fixture",
        validate: () => {
          jsonCalls++;
          return { value: { normalized: true } };
        },
      },
    } satisfies StandardSchemaV1;
    const schema = {
      entry: s.model({
        id: s.int().id(),
        text: s.string().schema(stringSchema).default("input"),
        document: s.json().schema(jsonSchema).default({ input: true }),
        generated: s
          .string()
          .schema(stringSchema)
          .default(() => "input"),
      }),
    };
    hydrateSchemaNames(schema);
    for (const driver of [
      postgresMigrationDriver,
      mysqlMigrationDriver,
      sqlite3MigrationDriver,
    ]) {
      stringCalls = 0;
      jsonCalls = 0;
      const table = serializeModels(schema, { migrationDriver: driver })
        .tables[0];
      expect(
        table?.columns.find((column) => column.name === "text")?.default
      ).toContain("NORMALIZED");
      expect(
        table?.columns.find((column) => column.name === "document")?.default
      ).toContain('{"normalized":true}');
      expect(
        table?.columns.find((column) => column.name === "generated")?.default
      ).toBeUndefined();
      expect(stringCalls).toBe(1);
      expect(jsonCalls).toBe(1);
    }
    expect(
      mysqlMigrationDriver.finalizeTable({
        ...table("entry"),
        primaryKey: { columns: ["id"], name: "public_selector" },
      }).primaryKey?.name
    ).toBe("PRIMARY");
  });

  test("literal list, object, bigint and Date defaults have physical DDL on every dialect", () => {
    const schema = {
      entry: s.model({
        id: s.int().id(),
        names: s
          .string()
          .array()
          .default(["a,b", 'quoted"', "slash\\", "'apostrophe"]),
        numbers: s.int().array().default([1, -2]),
        payload: s.json().default({ a: 1, nested: [null, true] }),
        huge: s.bigInt().default(9007199254740993n),
        instant: s.dateTime().default(new Date("2024-01-15T10:30:00.123Z")),
        day: s.date().default(new Date("2024-01-15T10:30:00.123Z")),
      }),
    };
    hydrateSchemaNames(schema);
    for (const driver of [
      postgresMigrationDriver,
      mysqlMigrationDriver,
      sqlite3MigrationDriver,
    ]) {
      const columns = new Map(
        serializeModels(schema, {
          migrationDriver: driver,
        }).tables[0]?.columns.map((column) => [column.name, column])
      );
      for (const name of [
        "names",
        "numbers",
        "payload",
        "huge",
        "instant",
        "day",
      ])
        expect(columns.get(name)?.default).toBeDefined();
      expect(columns.get("huge")?.default).toBe("9007199254740993");
      expect(columns.get("instant")?.default).toContain(
        driver.dialect === "mysql"
          ? "2024-01-15 10:30:00.123"
          : "2024-01-15T10:30:00.123Z"
      );
    }
    expect(normalizeDefault(`'{1,-2}'`, "integer[]")).toBe(
      normalizeDefault(`'{"1","-2"}'`, "integer[]")
    );
    expect(
      normalizeDefault(`'{"a": 1, "nested": [null, true]}'`, "jsonb")
    ).toBe(normalizeDefault(`'{"nested":[null,true],"a":1}'`, "jsonb"));
  });

  test("JSON defaults distinguish document null, SQL NULL, and JSON string null", () => {
    const schema = {
      entry: s.model({
        id: s.int().id(),
        literal: s.json().default(null),
        explicit: s.json().nullable().default(JsonNull),
        missing: s.json().nullable().default(DbNull),
        nullable: s.json().nullable().default(null),
        text: s.json().default("null"),
        flag: s.json().default(true),
      }),
    };
    hydrateSchemaNames(schema);
    for (const driver of [
      postgresMigrationDriver,
      mysqlMigrationDriver,
      sqlite3MigrationDriver,
    ]) {
      const table = serializeModels(schema, { migrationDriver: driver })
        .tables[0]!;
      const columns = new Map(
        table.columns.map((column) => [column.name, column])
      );
      const jsonNull = driver.dialect === "mysql" ? "('null')" : "'null'";
      expect(columns.get("literal")?.default).toBe(jsonNull);
      expect(columns.get("explicit")?.default).toBe(jsonNull);
      const absent = driver.dialect === "sqlite" ? "NULL" : undefined;
      expect(columns.get("missing")?.default).toBe(absent);
      expect(columns.get("nullable")?.default).toBe(absent);
      expect(columns.get("text")?.default).toBe(
        driver.dialect === "mysql" ? `('"null"')` : `'"null"'`
      );
      expect(columns.get("flag")?.default).toBe(
        driver.dialect === "mysql" ? "('true')" : "'true'"
      );
      const ddl = driver.generateDDL(
        { type: "createTable", table },
        { destination: "artifact" }
      );
      expect(ddl).not.toContain("NOT NULL DEFAULT NULL");
    }
  });

  test("equivalent readable PK and unique physical names refuse adoption before effects", async () => {
    const desired = snapshot({
      ...table("entry"),
      primaryKey: { columns: ["id"], name: "entry_pkey" },
    });
    for (const current of [
      snapshot({
        ...table("entry"),
        primaryKey: { columns: ["id"], name: "legacy_pk" },
      }),
      snapshot({
        ...table("entry"),
        uniqueConstraints: [{ name: "legacy_unique", columns: ["id"] }],
      }),
    ]) {
      const wanted = current.tables[0]?.primaryKey
        ? desired
        : snapshot({
            ...table("entry"),
            uniqueConstraints: [{ name: "entry_id_key", columns: ["id"] }],
          });
      await expect(
        diff(current, wanted, { refuseConstraintNameChurn: true })
      ).rejects.toThrow("under different name");
    }
  });

  test("native microsecond DateTime now defaults canonicalize only the generated millisecond clock", () => {
    expect(
      normalizeDefault(
        "date_trunc('milliseconds', CURRENT_TIMESTAMP)",
        "timestamptz(6)"
      )
    ).toBe(
      normalizeDefault(
        "date_trunc('milliseconds'::text, CURRENT_TIMESTAMP)",
        "timestamptz(6)"
      )
    );
    expect(
      normalizeDefault(
        "date_trunc('milliseconds', (CURRENT_TIMESTAMP AT TIME ZONE 'UTC'))",
        "timestamp(6)"
      )
    ).toBe(
      normalizeDefault(
        "date_trunc('milliseconds'::text, (CURRENT_TIMESTAMP AT TIME ZONE 'UTC'::text))",
        "timestamp(6)"
      )
    );
    expect(
      normalizeDefault(
        "date_trunc('second', CURRENT_TIMESTAMP)",
        "timestamptz(6)"
      )
    ).not.toBe(
      normalizeDefault(
        "date_trunc('milliseconds', CURRENT_TIMESTAMP)",
        "timestamptz(6)"
      )
    );
  });

  test("PostgreSQL UTC current-time defaults compare with catalog casts without losing temporal intent", () => {
    expect(normalizeDefault("timezone('UTC', CURRENT_TIME)", "timetz(3)")).toBe(
      normalizeDefault(
        "timezone('UTC'::text, CURRENT_TIME)",
        "time(3) with time zone"
      )
    );
    expect(
      normalizeDefault("(CURRENT_TIMESTAMP AT TIME ZONE 'UTC')", "date")
    ).toBe(
      normalizeDefault("((CURRENT_TIMESTAMP AT TIME ZONE 'UTC'::text))", "date")
    );
    expect(
      normalizeDefault("timezone('Europe/Paris', CURRENT_TIME)", "timetz(3)")
    ).not.toBe(normalizeDefault("timezone('UTC', CURRENT_TIME)", "timetz(3)"));
  });

  test("vector preflight refuses missing driver attestation and missing extension proof", async () => {
    const desired = snapshot({
      ...table("entry"),
      columns: [{ name: "embedding", type: "vector(3)", nullable: false }],
    });
    const driver = pgEstateDriver("public");
    const migrations = getMigrationDriver(driver);
    await expect(
      migrations.preflightSchemaRequirements(
        [desired],
        (query, params) => driver._executeRaw(query, params),
        []
      )
    ).rejects.toThrow("pgvector: true");
    expect(driver.statements).toEqual([]);
    driver.adapter.capabilities.supportsVector = true;
    driver.respond = () => [{ ready: false }];
    await expect(
      migrations.preflightSchemaRequirements(
        [desired],
        (query, params) => driver._executeRaw(query, params),
        []
      )
    ).rejects.toThrow("install the vector extension");
    driver.respond = () => [{ ready: true }];
    await expect(
      migrations.preflightSchemaRequirements(
        [desired],
        (query, params) => driver._executeRaw(query, params),
        []
      )
    ).resolves.toBe(false);
    expect(
      driver.statements.every(
        (statement) =>
          statement === "<connect>" ||
          statement.trimStart().startsWith("SELECT")
      )
    ).toBe(true);
  });

  test("dialect key admission refuses illegal carriers and increment layouts", () => {
    for (const type of ["JSON", "LONGTEXT", "BLOB"])
      expect(() =>
        mysqlMigrationDriver.finalizeTable({
          ...table("keys"),
          columns: [{ name: "id", type, nullable: false }],
          primaryKey: { columns: ["id"] },
        })
      ).toThrow("cannot directly index");
    expect(() =>
      mysqlMigrationDriver.finalizeTable({
        ...table("keys"),
        columns: [
          { name: "id", type: "INTEGER", nullable: false, autoIncrement: true },
        ],
      })
    ).toThrow("first in an ordinary key");
    expect(() =>
      sqlite3MigrationDriver.finalizeTable({
        ...table("keys"),
        columns: [
          { name: "id", type: "INTEGER", nullable: false, autoIncrement: true },
        ],
      })
    ).toThrow("sole non-null INTEGER primary key");
    const valid = {
      ...table("keys"),
      columns: [
        { name: "id", type: "INTEGER", nullable: false, autoIncrement: true },
      ],
      primaryKey: { columns: ["id"] },
    };
    expect(
      sqlite3MigrationDriver
        .generateDDL(
          {
            type: "createTable",
            table: sqlite3MigrationDriver.finalizeTable(valid),
          },
          { destination: "artifact" }
        )
        .match(/PRIMARY KEY/g)
    ).toHaveLength(1);
    const keyed = mysqlMigrationDriver.finalizeTable({
      ...valid,
      primaryKey: undefined,
      indexes: [{ name: "counter_key", columns: ["id"], unique: false }],
    });
    const ddl = mysqlMigrationDriver.generateDDL(
      { type: "createTable", table: keyed },
      { destination: "artifact" }
    );
    expect(ddl).toContain("KEY `counter_key` (`id`)");
    expect(ddl).not.toContain("CREATE INDEX");
  });

  test("BC zoned defaults use the same instant parser as provider results", () => {
    expect(
      normalizeDefault("'0001-01-01 01:00:00+01 BC'", "timestamptz(3)")
    ).toBe("0000-01-01T00:00:00.000Z");
    expect(
      normalizeDefault(
        "'0001-01-01T00:00:00.000Z BC'",
        "timestamp(3) with time zone"
      )
    ).toBe("0000-01-01T00:00:00.000Z");
  });

  test("generates an authenticated initial estate", async () => {
    const client = createClient({
      schema: { user: s.model({ id: s.string().id() }) },
      driver: new PlanningDriver("sqlite"),
    });
    expect(
      await generateV1(client, new MemoryEstateStorage(), { dryRun: true })
    ).toMatchObject({ outcome: "preview" });
  });
  test.each([
    ["TIMESTAMP(3)", "timestamp(3) without time zone"],
    ["TIMESTAMPTZ(6)[]", "timestamp(6) with time zone[]"],
    ["TIME(4)", "time(4) without time zone"],
    ["TIMETZ(2)", "time(2) with time zone"],
    ["VARCHAR(8)[]", "character varying(8)[]"],
    ["CHAR(8)[]", "character(8)[]"],
    ["VARBIT(9)", "bit varying(9)"],
  ])("normalizes built-in typmods %s", (declared, live) =>
    expect(normalizeType(declared)).toBe(normalizeType(live)));
  test.each([
    ["-1", "'-1'", "integer"],
    ["-0.5", "'-0.5'", "double precision"],
    ["1e-7", "'0.0000001'", "double precision"],
    ["'12:30'", "'12:30:00'", "time"],
    ["'2024-01-15T10:30:00.000Z'", "'2024-01-15 10:30:00'", "timestamp(3)"],
    ["CURRENT_TIMESTAMP", "now()", "timestamp"],
  ])("compares typed default %s", (declared, live, type) =>
    expect(normalizeDefault(declared, type)).toBe(
      normalizeDefault(live, type)
    ));
  test("does not round distinct bigint default literals together", () =>
    expect(normalizeDefault("9007199254740993", "bigint")).not.toBe(
      normalizeDefault("9007199254740992", "bigint")
    ));
  test("a total unique index and matching unique constraint converge", async () => {
    const before = {
      ...table("sessions"),
      indexes: [{ name: "sessions_token_key", columns: ["id"], unique: true }],
    };
    const after = {
      ...table("sessions"),
      uniqueConstraints: [{ name: "sessions_token_key", columns: ["id"] }],
    };
    expect((await diff(snapshot(before), snapshot(after))).operations).toEqual(
      []
    );
    const driver = getMigrationDriver(pgEstateDriver("public"));
    expect(fingerprintSnapshot(snapshot(before), driver)).toBe(
      fingerprintSnapshot(snapshot(after), driver)
    );
  });
  test("missing rename decisions refuse", async () => {
    const old = table("old");
    const next = table("next");
    await expect(
      resolveAmbiguousChanges(
        {
          operations: [],
          ambiguousChanges: [
            {
              type: "ambiguousTable",
              droppedTable: "old",
              addedTable: "next",
              droppedTableDef: old,
              addedTableDef: next,
            },
          ],
        },
        { tables: [old] },
        { tables: [next] },
        async () => new Map()
      )
    ).rejects.toThrow(MISSING_RESOLUTION_PATTERN);
  });
  test("renaming a table with all columns renamed still asks", async () => {
    const next = {
      ...table("next"),
      columns: [{ name: "newId", type: "integer", nullable: false }],
    };
    const result = await diff(snapshot(table("old")), snapshot(next));
    expect(result.operations).toEqual([]);
    expect(result.ambiguousChanges).toHaveLength(1);
  });
  test("enum changes carry complete order and dependent columns", async () => {
    const before = {
      ...table("users"),
      columns: [{ name: "id", type: "status", nullable: true }],
    };
    const current = {
      ...snapshot(before),
      enums: [{ name: "status", values: ["a", "c"] }],
    };
    const desired = {
      ...current,
      enums: [{ name: "status", values: ["a", "b", "c"] }],
    };
    expect((await diff(current, desired)).operations).toContainEqual(
      expect.objectContaining({
        type: "alterEnum",
        newValues: ["a", "b", "c"],
        dependentColumns: [{ tableName: "users", columnName: "id" }],
      })
    );
  });
  test("required dropped columns have an explicit irreversible rollback", () => {
    const current = snapshot(table("users"));
    const result = compileGeneratedTransition(
      [{ type: "dropColumn", tableName: "users", columnName: "id" }],
      getMigrationDriver(pgEstateDriver("public")),
      "artifact",
      current,
      { tables: [{ ...table("users"), columns: [] }] },
      new SqlAssembly()
    );
    expect(result.rollback).toMatchObject({
      kind: "irreversible",
      reason: expect.stringContaining("without backfill"),
    });
  });
  test("derived names retain uniqueness within PostgreSQL byte limit", () => {
    const prefix = "é".repeat(50);
    const left = derivedMigrationName(`${prefix}_left_key`);
    const right = derivedMigrationName(`${prefix}_right_key`);
    expect(Buffer.byteLength(left)).toBeLessThanOrEqual(63);
    expect(left).not.toBe(right);
  });
  test("managed scope is detached and authenticated", () => {
    const input = ["users", "posts"];
    const tables = normalizeManagedTables(input)!;
    input.push("foreign");
    expect(tables).toEqual(["posts", "users"]);
    const target = { dialect: "sqlite" as const, tables };
    expect(
      parseEstateDescriptor(encodeEstateDescriptor(target).bytes).descriptor
        .target
    ).toEqual(target);
    expect(() =>
      assertEstateTargetMatches(target, { dialect: "sqlite" })
    ).toThrow(SCOPE_PATTERN);
    expect(
      selectManagedSnapshot(
        { tables: [table("users"), table("foreign")] },
        target
      ).tables.map((item) => item.name)
    ).toEqual(["users"]);
  });
  test("managed scope refuses foreign key crossings before effects", () => {
    const foreign = {
      ...table("foreign"),
      foreignKeys: [
        {
          name: "foreign_user",
          columns: ["id"],
          referencedTable: "users",
          referencedColumns: ["id"],
        },
      ],
    };
    expect(() =>
      selectManagedSnapshot(
        { tables: [table("users"), foreign] },
        { dialect: "sqlite", tables: ["users"] }
      )
    ).toThrow(BOUNDARY_PATTERN);
  });
  test("default-only alterations are safe and enum removals are destructive", () => {
    const from = { name: "x", type: "integer", nullable: false, default: "1" };
    expect(
      isDestructiveOperation({
        type: "alterColumn",
        tableName: "users",
        columnName: "x",
        from,
        to: { ...from, default: "2" },
      })
    ).toBe(false);
    expect(
      isDestructiveOperation({
        type: "alterEnum",
        enumName: "state",
        removeValues: ["x"],
      })
    ).toBe(true);
  });
  test("same-name unique replacement drops its occupied index first", () => {
    expect(
      sortOperations([
        { type: "dropIndex", tableName: "users", indexName: "same" },
        {
          type: "addUniqueConstraint",
          tableName: "users",
          constraint: { name: "same", columns: ["id"] },
        },
      ]).map((item) => item.type)
    ).toEqual(["dropIndex", "addUniqueConstraint"]);
  });
  test("PG casts drop a default before changing type and restore it", () => {
    const driver = getMigrationDriver(pgEstateDriver("public"));
    const sql = driver.compileStatements(
      {
        type: "alterColumn",
        tableName: "users",
        columnName: "id",
        from: { name: "id", type: "text", nullable: false, default: "'1'" },
        to: { name: "id", type: "integer", nullable: false, default: "1" },
      },
      ddlContext("artifact")
    );
    expect(sql[0]).toContain("DROP DEFAULT");
    expect(sql[1]).toContain("TYPE integer");
    expect(sql.at(-1)).toContain("SET DEFAULT 1");
  });
  test("a branch merge refuses an unchosen column rename before publication", async () => {
    const storage = new MemoryEstateStorage();
    const driver = new PlanningDriver("sqlite");
    const model = (renamed: boolean, flag: boolean) =>
      s.model({
        id: s.string().id(),
        ...(renamed
          ? { handle: s.string().nullable() }
          : { email: s.string().nullable() }),
        ...(flag ? { flag: s.boolean().nullable() } : {}),
      });
    const initial = await generateV1(
      createClient({ schema: { user: model(false, false) }, driver }),
      storage,
      { name: "base" }
    );
    const resolve = (change: import("@migrations/types").ResolveChange) =>
      change.type === "ambiguous" ? change.rename() : change.reject();
    await generateV1(
      createClient({ schema: { user: model(true, false) }, driver }),
      storage,
      { from: initial.stateId, name: "rename", resolve }
    );
    await generateV1(
      createClient({ schema: { user: model(false, true) }, driver }),
      storage,
      { from: initial.stateId, name: "add" }
    );
    const desired = createClient({
      schema: { user: model(true, true) },
      driver,
    });
    await expect(
      generateV1(desired, storage, { name: "merge" })
    ).rejects.toMatchObject({ code: "V11010" });
    expect(await storage.listStates()).toHaveLength(3);
    const result = await generateV1(desired, storage, {
      name: "merge",
      resolve,
    });
    expect(result.operationsByParent).toHaveLength(2);
    for (const parent of result.operationsByParent)
      expect(result.reviewSql).toContain(
        `-- Parent ${parent.fromState ?? "empty"}`
      );
    expect(result.reviewSql).toContain("FORWARD execute");
    expect(result.reviewSql).toContain("ROLLBACK execute");
    expect(result.sql).not.toContain("-- Parent");
    expect(result.operations).toContainEqual(
      expect.objectContaining({
        type: "renameColumn",
        from: "email",
        to: "handle",
      })
    );
  });
  test("live scope needs no storage and exposes no history operations", () => {
    const client = createClient({
      schema: { user: s.model({ id: s.string().id() }) },
      driver: new PlanningDriver("sqlite"),
    });
    const migrations = createMigrationClient(client, { tables: ["user"] });
    expect(Object.keys(migrations).sort()).toEqual(["log", "push"]);
  });
  test("text defaults preserve the case of quoted boolean-looking strings", () => {
    expect(normalizeDefault("'T'", "text")).not.toBe(
      normalizeDefault("'t'", "text")
    );
  });
  test("inline MySQL enum alterations consume logical escaped values once", () => {
    const members = [
      "plain",
      "a\\b",
      "line1\nline2",
      "it's",
      "café ☕",
      "end\\",
    ];
    const type = mysqlMigrationDriver.getEnumColumnType(
      "kinds",
      "kind",
      members
    );
    expect(inlineEnumValues(type)).toEqual(members);
    expect(
      inlineEnumValues(`TEXT CHECK("kind" IN ('a\\b', 'line1\nline2'))`)
    ).toEqual(["a\\b", "line1\nline2"]);
  });
  test("inline enum comparison preserves quoted values and column names", () => {
    expect(normalizeType(`TEXT CHECK("Status" IN ('ACTIVE'))`)).not.toBe(
      normalizeType(`TEXT CHECK("Status" IN ('active'))`)
    );
    expect(normalizeType(`TEXT CHECK("Status" IN ('character'))`)).toContain(
      "'character'"
    );
  });

  test("SQLite replays alterEnum and groups same-table multi-column enum updates", () => {
    const orders: TableDef = {
      name: "orders",
      columns: [
        { name: "id", type: "INTEGER", nullable: false },
        {
          name: "primary_status",
          type: `TEXT CHECK("primary_status" IN ('active', 'retired'))`,
          nullable: false,
        },
        {
          name: "fallback_status",
          type: `TEXT CHECK("fallback_status" IN ('active', 'retired'))`,
          nullable: true,
        },
        { name: "note", type: "TEXT", nullable: true },
      ],
      indexes: [],
      uniqueConstraints: [],
      foreignKeys: [],
    };
    const alterEnumOp = {
      type: "alterEnum" as const,
      enumName: "status",
      newValues: ["active", "archived"],
      removeValues: ["retired"],
      defaultReplacement: "archived",
      dependentColumns: [
        { tableName: "orders", columnName: "primary_status" },
        { tableName: "orders", columnName: "fallback_status" },
      ],
    };
    const enumSql = sqlite3MigrationDriver.generateDDL(
      alterEnumOp,
      ddlContext("artifact", { currentSchema: snapshot(orders) })
    );
    // Both columns updated in a single table recreation (never clobbering the first).
    expect(enumSql.match(/CREATE TABLE "__new_orders"/g)).toHaveLength(1);
    expect(enumSql).toContain(
      `TEXT CHECK("primary_status" IN ('active', 'archived'))`
    );
    expect(enumSql).toContain(
      `TEXT CHECK("fallback_status" IN ('active', 'archived'))`
    );

    // A later table-recreating op in the same batch must see the updated CHECK constraints.
    const laterSql = sqlite3MigrationDriver.generateDDL(
      {
        type: "alterColumn",
        tableName: "orders",
        columnName: "note",
        from: { name: "note", type: "TEXT", nullable: true },
        to: { name: "note", type: "TEXT", nullable: false, default: "''" },
      },
      ddlContext("artifact", {
        currentSchema: snapshot(orders),
        precedingOperations: [alterEnumOp],
      })
    );
    expect(laterSql).toContain(
      `TEXT CHECK("primary_status" IN ('active', 'archived'))`
    );
    expect(laterSql).toContain(
      `TEXT CHECK("fallback_status" IN ('active', 'archived'))`
    );
    expect(laterSql).not.toContain("'retired'");
  });

  test("MySQL alterEnum follows preceding renames and omits removed default values", () => {
    const orderTable: TableDef = {
      name: "order",
      columns: [
        { name: "id", type: "INT", nullable: false },
        {
          name: "status",
          type: "ENUM('draft', 'active')",
          nullable: false,
          default: "'draft'",
        },
      ],
      indexes: [],
      uniqueConstraints: [],
      foreignKeys: [],
    };
    const ddl = mysqlMigrationDriver.generateDDL(
      {
        type: "alterEnum",
        enumName: "status",
        newValues: ["active", "archived"],
        removeValues: ["draft"],
        defaultReplacement: "active",
        dependentColumns: [{ tableName: "orders", columnName: "state" }],
      },
      ddlContext("artifact", {
        currentSchema: snapshot(orderTable),
        precedingOperations: [
          { type: "renameTable", from: "order", to: "orders" },
          {
            type: "renameColumn",
            tableName: "orders",
            from: "status",
            to: "state",
          },
        ],
      })
    );
    expect(ddl).toContain(
      "ALTER TABLE `orders` MODIFY COLUMN `state` ENUM('active', 'archived') NOT NULL"
    );
    expect(ddl).not.toContain("DEFAULT 'draft'");
    expect(ddl).not.toContain("not found");
  });

  test("LibSQL falls back to recreation on decimal exit, GeoPoint upgrade, and inline constraints", () => {
    // 1. Decimal exit (scaled INTEGER -> plain INTEGER) must descale via recreation.
    const decimalTable: TableDef = {
      name: "ledger",
      columns: [
        {
          name: "amount",
          type: "INTEGER",
          nullable: false,
          decimal: { precision: 10, scale: 2 },
        },
      ],
      indexes: [],
      uniqueConstraints: [],
      foreignKeys: [],
    };
    const exitDdl = libsqlMigrationDriver.generateDDL(
      {
        type: "alterColumn",
        tableName: "ledger",
        columnName: "amount",
        from: decimalTable.columns[0]!,
        to: { name: "amount", type: "INTEGER", nullable: false },
      },
      ddlContext("artifact", { currentSchema: snapshot(decimalTable) })
    );
    expect(exitDdl).not.toContain("ALTER COLUMN");
    expect(exitDdl).toContain('CREATE TABLE "__new_ledger"');
    expect(exitDdl).toContain("/ 100");

    // 2. GeoPoint legacy -> binary64 upgrade must recreate and re-encode.
    const geoTable: TableDef = {
      name: "places",
      columns: [
        {
          name: "loc",
          type: "VIBORM_GEO_TEXT",
          nullable: false,
          geoPointEncoding: "legacy",
        },
      ],
      indexes: [],
      uniqueConstraints: [],
      foreignKeys: [],
    };
    const geoDdl = libsqlMigrationDriver.generateDDL(
      {
        type: "alterColumn",
        tableName: "places",
        columnName: "loc",
        from: geoTable.columns[0]!,
        to: {
          name: "loc",
          type: "VIBORM_GEO_TEXT",
          nullable: false,
          geoPointEncoding: "binary64",
        },
      },
      ddlContext("artifact", { currentSchema: snapshot(geoTable) })
    );
    expect(geoDdl).not.toContain("ALTER COLUMN");
    expect(geoDdl).toContain('CREATE TABLE "__new_places"');

    // 3. Altering a column with a single-column FK must recreate so REFERENCES is preserved.
    const fkTable: TableDef = {
      name: "posts",
      columns: [
        { name: "id", type: "INTEGER", nullable: false, autoIncrement: true },
        { name: "author_id", type: "INTEGER", nullable: false },
      ],
      primaryKey: { columns: ["id"] },
      indexes: [],
      uniqueConstraints: [],
      foreignKeys: [
        {
          name: "posts_author_fk",
          columns: ["author_id"],
          referencedTable: "users",
          referencedColumns: ["id"],
        },
      ],
    };
    const fkAlterDdl = libsqlMigrationDriver.generateDDL(
      {
        type: "alterColumn",
        tableName: "posts",
        columnName: "author_id",
        from: { name: "author_id", type: "INTEGER", nullable: false },
        to: { name: "author_id", type: "INTEGER", nullable: true },
      },
      ddlContext("artifact", { currentSchema: snapshot(fkTable) })
    );
    expect(fkAlterDdl).not.toContain("ALTER COLUMN");
    expect(fkAlterDdl).toContain('REFERENCES "users" ("id")');

    // 4. Adding a second single-column FK or adding an FK to an AUTOINCREMENT column must recreate.
    const secondFkDdl = libsqlMigrationDriver.generateDDL(
      {
        type: "addForeignKey",
        tableName: "posts",
        fk: {
          name: "posts_author_fk_2",
          columns: ["author_id"],
          referencedTable: "accounts",
          referencedColumns: ["id"],
        },
      },
      ddlContext("artifact", { currentSchema: snapshot(fkTable) })
    );
    expect(secondFkDdl).toContain('CREATE TABLE "__new_posts"');
    expect(secondFkDdl).toContain('REFERENCES "users" ("id")');
    expect(secondFkDdl).toContain('REFERENCES "accounts" ("id")');

    const autoIncFkDdl = libsqlMigrationDriver.generateDDL(
      {
        type: "addForeignKey",
        tableName: "posts",
        fk: {
          name: "posts_id_fk",
          columns: ["id"],
          referencedTable: "entities",
          referencedColumns: ["id"],
        },
      },
      ddlContext("artifact", { currentSchema: snapshot(fkTable) })
    );
    expect(autoIncFkDdl).toContain('CREATE TABLE "__new_posts"');
    expect(autoIncFkDdl).toContain("INTEGER PRIMARY KEY AUTOINCREMENT");
    expect(autoIncFkDdl).toContain('UPDATE "sqlite_sequence"');
    expect(autoIncFkDdl).toContain('INSERT INTO "sqlite_sequence"');
  });

  test("recreating alterEnum runs after drops and excludes dropped tables/columns from dependentColumns", async () => {
    const current: SchemaSnapshot = {
      enums: [{ name: "status", values: ["open", "closed", "legacy"] }],
      tables: [
        {
          name: "orders",
          columns: [
            { name: "id", type: "integer", nullable: false },
            { name: "status", type: "status", nullable: true },
          ],
          indexes: [
            {
              name: "orders_status_idx",
              columns: ["status"],
              unique: false,
              where: "status = 'legacy'",
            },
          ],
          uniqueConstraints: [],
          foreignKeys: [],
        },
        {
          name: "dropped_col_holder",
          columns: [
            { name: "id", type: "integer", nullable: false },
            { name: "status", type: "status", nullable: false },
          ],
          indexes: [],
          uniqueConstraints: [],
          foreignKeys: [],
        },
      ],
    };
    const desired: SchemaSnapshot = {
      enums: [{ name: "status", values: ["open", "closed"] }],
      tables: [
        {
          name: "orders",
          columns: [
            { name: "id", type: "integer", nullable: false },
            { name: "status", type: "status", nullable: true },
          ],
          indexes: [],
          uniqueConstraints: [],
          foreignKeys: [],
        },
        {
          name: "dropped_col_holder",
          columns: [{ name: "id", type: "integer", nullable: false }],
          indexes: [],
          uniqueConstraints: [],
          foreignKeys: [],
        },
      ],
    };
    const result = await diff(current, desired);
    const alterEnum = result.operations.find((op) => op.type === "alterEnum");
    const dropIndex = result.operations.find((op) => op.type === "dropIndex");
    const dropColumn = result.operations.find((op) => op.type === "dropColumn");
    expect(alterEnum).toMatchObject({
      type: "alterEnum",
      dependentColumns: [{ tableName: "orders", columnName: "status" }],
    });
    const sorted = sortOperations(result.operations);
    expect(sorted.indexOf(dropIndex!)).toBeLessThan(sorted.indexOf(alterEnum!));
    expect(sorted.indexOf(dropColumn!)).toBeLessThan(
      sorted.indexOf(alterEnum!)
    );
  });

  test("diff detects autoIncrement changes and PostgreSQL emits identity/owner-safe sequence DDL", async () => {
    const before = serializeModels(
      { item: s.model({ id: s.int().id() }) },
      { migrationDriver: postgresMigrationDriver }
    );
    const after = serializeModels(
      { item: s.model({ id: s.int().id().increment() }) },
      { migrationDriver: postgresMigrationDriver }
    );
    const result = await diff(before, after);
    expect(result.operations).toHaveLength(1);
    expect(result.operations[0]).toMatchObject({
      type: "alterColumn",
      tableName: "item",
      columnName: "id",
    });
    const ddl = postgresMigrationDriver.generateDDL(
      result.operations[0]!,
      ddlContext("artifact")
    );
    expect(ddl).toContain(
      'ALTER TABLE "item" ALTER COLUMN "id" ADD GENERATED BY DEFAULT AS IDENTITY'
    );
    expect(ddl).toContain("d.deptype = 'i'");
    expect(ddl).toContain("GREATEST(COALESCE((SELECT MAX(_viborm_src.");
    expect(ddl.indexOf("ADD GENERATED BY DEFAULT AS IDENTITY")).toBeLessThan(
      ddl.indexOf("pg_catalog.setval(")
    );

    // Direct nullable autoIncrement addition attaches an owner-matched sequence under ACCESS EXCLUSIVE.
    const nullableAddDdl = postgresMigrationDriver.generateDDL(
      {
        type: "alterColumn",
        tableName: "item",
        columnName: "next_val",
        from: {
          name: "next_val",
          type: "integer",
          nullable: true,
          autoIncrement: false,
        },
        to: {
          name: "next_val",
          type: "integer",
          nullable: true,
          autoIncrement: true,
        },
      },
      ddlContext("artifact")
    );
    expect(nullableAddDdl).toContain(
      'LOCK TABLE "item" IN ACCESS EXCLUSIVE MODE'
    );
    expect(nullableAddDdl).toContain('MAX(_viborm_src."next_val")');
    expect(nullableAddDdl).toContain("OWNER TO %I");
    expect(nullableAddDdl).toContain("OWNED BY %I.%I.%I");

    // Making an existing autoIncrement column nullable inspects attidentity under lock:
    // SERIAL columns only DROP NOT NULL; IDENTITY columns convert while preserving owner & counter.
    const nullableKeepDdl = postgresMigrationDriver.generateDDL(
      {
        type: "alterColumn",
        tableName: "item",
        columnName: "seq",
        from: {
          name: "seq",
          type: "integer",
          nullable: false,
          autoIncrement: true,
        },
        to: {
          name: "seq",
          type: "integer",
          nullable: true,
          autoIncrement: true,
        },
      },
      ddlContext("artifact")
    );
    expect(nullableKeepDdl).toContain(
      'LOCK TABLE "item" IN ACCESS EXCLUSIVE MODE'
    );
    expect(nullableKeepDdl).toContain("IF _viborm_id_kind IN ('a', 'd') THEN");
    expect(nullableKeepDdl).toContain("d.deptype = 'i'");
    expect(nullableKeepDdl).toContain("OWNER TO %I");
    expect(nullableKeepDdl).toContain(
      'ELSE ALTER TABLE "item" ALTER COLUMN "seq" DROP NOT NULL; END IF;'
    );

    const dropDdl = postgresMigrationDriver.generateDDL(
      {
        type: "alterColumn",
        tableName: "item",
        columnName: "id",
        from: {
          name: "id",
          type: "integer",
          nullable: false,
          autoIncrement: true,
        },
        to: {
          name: "id",
          type: "integer",
          nullable: true,
          autoIncrement: false,
        },
      },
      ddlContext("artifact")
    );
    expect(dropDdl).toContain("DROP IDENTITY IF EXISTS");
    expect(dropDdl).toContain("DROP NOT NULL");
    expect(dropDdl).toContain("DROP DEFAULT");
    expect(dropDdl.indexOf("DROP IDENTITY IF EXISTS")).toBeLessThan(
      dropDdl.indexOf("DROP NOT NULL")
    );
  });

  test("SQLite introspection ignores AUTOINCREMENT in string defaults and resolves shorthand REFERENCES parent", async () => {
    const executeRaw = async (query: string) => {
      if (query.includes("FROM sqlite_master") && !query.includes("pragma_")) {
        return {
          rows: [
            {
              type: "table",
              name: "parent",
              sql: "CREATE TABLE parent (id INTEGER PRIMARY KEY AUTOINCREMENT)",
            },
            {
              type: "table",
              name: "child",
              sql: "CREATE TABLE child (id TEXT NOT NULL PRIMARY KEY, parent_id INTEGER REFERENCES parent, note TEXT DEFAULT 'no autoincrement here')",
            },
          ],
        };
      }
      if (query.includes("pragma_table_info")) {
        return {
          rows: [
            {
              _tbl: "parent",
              cid: 0,
              name: "id",
              type: "INTEGER",
              notnull: 0,
              dflt_value: null,
              pk: 1,
            },
            {
              _tbl: "child",
              cid: 0,
              name: "id",
              type: "TEXT",
              notnull: 1,
              dflt_value: null,
              pk: 1,
            },
            {
              _tbl: "child",
              cid: 1,
              name: "parent_id",
              type: "INTEGER",
              notnull: 0,
              dflt_value: null,
              pk: 0,
            },
            {
              _tbl: "child",
              cid: 2,
              name: "note",
              type: "TEXT",
              notnull: 0,
              dflt_value: "'no autoincrement here'",
              pk: 0,
            },
          ],
        };
      }
      if (query.includes("pragma_foreign_key_list")) {
        return {
          rows: [
            {
              _tbl: "child",
              id: 0,
              seq: 0,
              table: "parent",
              from: "parent_id",
              to: null,
              on_update: "NO ACTION",
              on_delete: "NO ACTION",
              match: "NONE",
            },
          ],
        };
      }
      return { rows: [] };
    };
    const snap = await introspectSQLite(executeRaw as never);
    const child = snap.tables.find((t) => t.name === "child")!;
    const parent = snap.tables.find((t) => t.name === "parent")!;
    expect(parent.columns.find((c) => c.name === "id")?.autoIncrement).toBe(
      true
    );
    expect(child.columns.find((c) => c.name === "id")?.autoIncrement).toBe(
      false
    );
    expect(child.foreignKeys).toEqual([
      expect.objectContaining({
        columns: ["parent_id"],
        referencedTable: "parent",
        referencedColumns: ["id"],
      }),
    ]);
  });

  test("MySQL introspection rejects managed functional, prefix, and DESC indexes", async () => {
    const executeRaw = async (query: string) => {
      if (query.includes("information_schema.SCHEMATA"))
        return { rows: [{ SCHEMA_NAME: "app" }] };
      if (query.includes("information_schema.TABLES"))
        return { rows: [{ TABLE_NAME: "users", TABLE_COMMENT: "" }] };
      if (query.includes("information_schema.COLUMNS"))
        return {
          rows: [
            {
              TABLE_NAME: "users",
              COLUMN_NAME: "email",
              DATA_TYPE: "varchar",
              COLUMN_TYPE: "varchar(255)",
              IS_NULLABLE: "NO",
              COLUMN_DEFAULT: null,
              CHARACTER_MAXIMUM_LENGTH: 255,
              NUMERIC_PRECISION: null,
              NUMERIC_SCALE: null,
              EXTRA: "",
              COLUMN_COMMENT: "",
            },
          ],
        };
      if (query.includes("information_schema.STATISTICS"))
        return {
          rows: [
            {
              TABLE_NAME: "users",
              INDEX_NAME: "idx_lower_email",
              COLUMN_NAME: null,
              NON_UNIQUE: 1,
              INDEX_TYPE: "BTREE",
              INDEX_COMMENT: "",
              SEQ_IN_INDEX: 1,
              SUB_PART: null,
              COLLATION: "A",
              EXPRESSION: "lower(`email`)",
            },
          ],
        };
      return { rows: [] };
    };
    await expect(introspectMySQL(executeRaw as never, "app")).rejects.toThrow(
      "unsupported expression, prefix length, or descending"
    );
  });

  test("PostgreSQL introspection does not classify TEXT nextval() expressions as autoIncrement", async () => {
    const executeRaw = async (query: string) => {
      if (query.includes("AS tables")) {
        return {
          rows: [
            {
              tables: [
                {
                  table_name: "invoice",
                  relation_kind: "r",
                  is_partition: false,
                },
              ],
              columns: [
                {
                  table_name: "invoice",
                  column_name: "id",
                  data_type: "integer",
                  udt_schema: "pg_catalog",
                  udt_name: "int4",
                  is_nullable: "NO",
                  column_default: "nextval('invoice_id_seq'::regclass)",
                  generated_kind: "",
                  character_maximum_length: null,
                  numeric_precision: 32,
                  numeric_scale: 0,
                  formatted_type: "integer",
                  type_extension: null,
                  type_extension_schema: null,
                },
                {
                  table_name: "invoice",
                  column_name: "code",
                  data_type: "text",
                  udt_schema: "pg_catalog",
                  udt_name: "text",
                  is_nullable: "NO",
                  column_default:
                    "('INV-'::text || nextval('inv_seq'::regclass))",
                  generated_kind: "",
                  character_maximum_length: null,
                  numeric_precision: null,
                  numeric_scale: null,
                  formatted_type: "text",
                  type_extension: null,
                  type_extension_schema: null,
                },
              ],
              primary_keys: [
                {
                  table_name: "invoice",
                  constraint_name: "invoice_pkey",
                  column_name: "id",
                  ordinal_position: 1,
                },
              ],
              foreign_keys: [],
              crossing_foreign_keys: [],
              unique_constraints: [],
              enums: [],
              views: [],
            },
          ],
        };
      }
      return { rows: [] };
    };
    const snap = await introspectPostgresSchema(executeRaw as never, {
      namespace: "public",
      admittedExtensionTypes: new Set(),
    });
    const invoice = snap.tables.find((t) => t.name === "invoice")!;
    expect(invoice.columns.find((c) => c.name === "id")?.autoIncrement).toBe(
      true
    );
    const code = invoice.columns.find((c) => c.name === "code")!;
    expect(code.autoIncrement).toBe(false);
    expect(code.default).toContain("nextval");
  });

  test("SQLite scoped introspection resolves unmanaged shorthand FKs and table-level PRIMARY KEY AUTOINCREMENT", async () => {
    const executeRaw = async (query: string) => {
      if (query.includes("FROM sqlite_master WHERE")) {
        return {
          rows: [
            {
              name: "invoice",
              type: "table",
              tbl_name: "invoice",
              sql: "CREATE TABLE invoice (id INTEGER, note TEXT DEFAULT 'AUTOINCREMENT', /* AUTOINCREMENT */ PRIMARY KEY (id AUTOINCREMENT))",
            },
            {
              name: "parent",
              type: "table",
              tbl_name: "parent",
              sql: "CREATE TABLE parent (id INTEGER PRIMARY KEY)",
            },
            {
              name: "child",
              type: "table",
              tbl_name: "child",
              sql: "CREATE TABLE child (id INTEGER PRIMARY KEY, parent_id INTEGER REFERENCES parent)",
            },
          ],
        };
      }
      if (query.includes("pragma_table_info") && query.includes("c.pk > 0")) {
        return {
          rows: [
            {
              _tbl: "parent",
              cid: 0,
              name: "id",
              type: "INTEGER",
              notnull: 1,
              dflt_value: null,
              pk: 1,
            },
          ],
        };
      }
      if (query.includes("pragma_table_info")) {
        return {
          rows: [
            {
              _tbl: "invoice",
              cid: 0,
              name: "id",
              type: "INTEGER",
              notnull: 1,
              dflt_value: null,
              pk: 1,
            },
            {
              _tbl: "invoice",
              cid: 1,
              name: "note",
              type: "TEXT",
              notnull: 0,
              dflt_value: "'AUTOINCREMENT'",
              pk: 0,
            },
          ],
        };
      }
      if (query.includes("pragma_foreign_key_list")) {
        return {
          rows: [
            {
              _tbl: "child",
              id: 0,
              seq: 0,
              table: "parent",
              from: "parent_id",
              to: null,
              on_update: "NO ACTION",
              on_delete: "NO ACTION",
              match: "NONE",
            },
          ],
        };
      }
      return { rows: [] };
    };

    const snap = await introspectSQLite(executeRaw as never, ["invoice"]);
    const invoice = snap.tables.find((t) => t.name === "invoice")!;
    expect(invoice.columns.find((c) => c.name === "id")?.autoIncrement).toBe(
      true
    );
    expect(invoice.columns.find((c) => c.name === "note")?.autoIncrement).toBe(
      false
    );
    const child = snap.tables.find((t) => t.name === "child")!;
    expect(child.foreignKeys[0]?.referencedColumns).toEqual(["id"]);
  });

  test("MySQL introspection admits SPATIAL (RTREE) indexes with SUB_PART=32 while rejecting BTREE prefix indexes", async () => {
    const makeExecutor =
      (indexRow: Record<string, unknown>) => async (query: string) => {
        if (query.includes("information_schema.SCHEMATA"))
          return { rows: [{ SCHEMA_NAME: "app" }] };
        if (query.includes("information_schema.TABLES"))
          return { rows: [{ TABLE_NAME: "places", TABLE_COMMENT: "" }] };
        if (query.includes("information_schema.COLUMNS"))
          return {
            rows: [
              {
                TABLE_NAME: "places",
                COLUMN_NAME: "location",
                DATA_TYPE: "point",
                COLUMN_TYPE: "point",
                IS_NULLABLE: "NO",
                COLUMN_DEFAULT: null,
                CHARACTER_MAXIMUM_LENGTH: null,
                NUMERIC_PRECISION: null,
                NUMERIC_SCALE: null,
                EXTRA: "",
                COLUMN_COMMENT: "",
              },
            ],
          };
        if (query.includes("information_schema.STATISTICS"))
          return { rows: [indexRow] };
        return { rows: [] };
      };

    const spatialSnap = await introspectMySQL(
      makeExecutor({
        TABLE_NAME: "places",
        INDEX_NAME: "places_location_spatial",
        COLUMN_NAME: "location",
        NON_UNIQUE: 1,
        INDEX_TYPE: "SPATIAL",
        INDEX_COMMENT: "",
        SEQ_IN_INDEX: 1,
        SUB_PART: 32,
        COLLATION: "A",
        EXPRESSION: null,
      }) as never,
      "app"
    );
    expect(spatialSnap.tables[0]?.indexes).toEqual([
      {
        name: "places_location_spatial",
        columns: ["location"],
        unique: false,
        type: "spatial",
      },
    ]);

    await expect(
      introspectMySQL(
        makeExecutor({
          TABLE_NAME: "places",
          INDEX_NAME: "places_prefix_idx",
          COLUMN_NAME: "location",
          NON_UNIQUE: 1,
          INDEX_TYPE: "BTREE",
          INDEX_COMMENT: "",
          SEQ_IN_INDEX: 1,
          SUB_PART: 10,
          COLLATION: "A",
          EXPRESSION: null,
        }) as never,
        "app"
      )
    ).rejects.toThrow("unsupported expression, prefix length, or descending");
  });
});
