import {
  boundNamespace,
  columnExistsProbe,
  indexExistsProbe,
  probeForGeneratedStatement,
  tableExistsProbe,
} from "@src/migrations/catalog-probes";
import { getMigrationDriver } from "@src/migrations/drivers";
import type { DiffOperation } from "@src/migrations/types";
import { describe, expect, test } from "vitest";
import {
  mysqlEstateDriver,
  pgEstateDriver,
  sqliteEstateDriver,
} from "./_estate";

const INDEX_STATEMENT = /INDEX/i;

const emailIndex = {
  name: "account_email_idx",
  columns: ["email"],
  unique: false,
};

function postgresCommand() {
  return getMigrationDriver(pgEstateDriver("reporting"));
}

function mysqlCommand() {
  return getMigrationDriver(mysqlEstateDriver({ namespace: "app" }));
}

function sqliteCommand() {
  return getMigrationDriver(sqliteEstateDriver());
}

const addColumn: DiffOperation = {
  type: "addColumn",
  tableName: "account",
  column: { name: "email", type: "TEXT", nullable: true },
};

const dropColumn: DiffOperation = {
  type: "dropColumn",
  tableName: "account",
  columnName: "email",
};

const createIndex: DiffOperation = {
  type: "createIndex",
  tableName: "account",
  index: emailIndex,
};

const dropIndex: DiffOperation = {
  type: "dropIndex",
  tableName: "account",
  indexName: emailIndex.name,
};

describe("catalog probes for column and index statements", () => {
  test("a PostgreSQL column statement is proven against the bound schema", () => {
    const probes = probeForGeneratedStatement(
      postgresCommand(),
      addColumn,
      'ALTER TABLE "reporting"."account" ADD COLUMN "email" TEXT'
    );

    expect(probes?.pre).toMatchObject({
      id: "column:absent:account.email",
      equals: false,
      parameters: [
        { kind: "string", value: "reporting" },
        { kind: "string", value: "account" },
        { kind: "string", value: "email" },
      ],
    });
    expect(probes?.pre.sql).toContain("pg_catalog.pg_attribute");
    expect(probes?.pre.sql).toContain("NOT a.attisdropped");
    expect(probes?.post).toMatchObject({
      id: "column:exists:account.email",
      equals: true,
    });
    expect(probes?.post.parameters).toEqual(probes?.pre.parameters);
  });

  test("a PostgreSQL index statement is proven against the bound schema", () => {
    const probes = probeForGeneratedStatement(
      postgresCommand(),
      createIndex,
      'CREATE INDEX "account_email_idx" ON "reporting"."account" ("email")'
    );

    expect(probes?.pre).toMatchObject({
      id: "index:absent:account_email_idx",
      equals: false,
      parameters: [
        { kind: "string", value: "reporting" },
        { kind: "string", value: "account_email_idx" },
      ],
    });
    expect(probes?.pre.sql).toContain("c.relkind = 'i'");
    expect(probes?.post).toMatchObject({
      id: "index:exists:account_email_idx",
      equals: true,
    });
  });

  test.each([
    {
      name: "drop column",
      operation: dropColumn,
      statement: 'ALTER TABLE "reporting"."account" DROP COLUMN "email"',
      before: true,
      after: false,
    },
    {
      name: "drop index",
      operation: dropIndex,
      statement: 'DROP INDEX "reporting"."account_email_idx"',
      before: true,
      after: false,
    },
  ])("a PostgreSQL $name proves presence before and absence after", ({
    operation,
    statement,
    before,
    after,
  }) => {
    const probes = probeForGeneratedStatement(
      postgresCommand(),
      operation,
      statement
    );

    expect(probes?.pre.equals).toBe(before);
    expect(probes?.post.equals).toBe(after);
    expect(probes?.pre.parameters[0]).toEqual({
      kind: "string",
      value: "reporting",
    });
  });

  test("a stored MySQL column probe carries the symbolic namespace, not a literal", () => {
    const probes = probeForGeneratedStatement(
      mysqlCommand(),
      dropColumn,
      "ALTER TABLE `account` DROP COLUMN `email`"
    );

    expect(probes?.pre).toMatchObject({
      id: "column:exists:account.email",
      equals: true,
      parameters: [
        { kind: "target-namespace" },
        { kind: "string", value: "account" },
        { kind: "string", value: "email" },
      ],
    });
    expect(probes?.pre.sql).toContain("information_schema.columns");
    expect(probes?.post).toMatchObject({
      id: "column:absent:account.email",
      equals: false,
      parameters: [
        { kind: "target-namespace" },
        { kind: "string", value: "account" },
        { kind: "string", value: "email" },
      ],
    });
  });

  test("a stored MySQL index probe carries the symbolic namespace, not a literal", () => {
    const probes = probeForGeneratedStatement(
      mysqlCommand(),
      createIndex,
      "CREATE INDEX `account_email_idx` ON `account` (`email`)"
    );

    expect(probes?.pre.parameters).toEqual([
      { kind: "target-namespace" },
      { kind: "string", value: "account" },
      { kind: "string", value: "account_email_idx" },
    ]);
    expect(probes?.pre.sql).toContain("information_schema.statistics");
  });

  test("a live MySQL probe binds the resolved database name", () => {
    const command = mysqlCommand();

    expect(
      columnExistsProbe(command, "account", "email", true).parameters
    ).toEqual([
      { kind: "string", value: "app" },
      { kind: "string", value: "account" },
      { kind: "string", value: "email" },
    ]);
    expect(
      indexExistsProbe(command, "account", "account_email_idx", true).parameters
    ).toEqual([
      { kind: "string", value: "app" },
      { kind: "string", value: "account" },
      { kind: "string", value: "account_email_idx" },
    ]);
    expect(boundNamespace(command)).toBe("app");
  });

  test("SQLite column and index probes are namespace-free pragma and master reads", () => {
    const command = sqliteCommand();
    const column = columnExistsProbe(command, "account", "email", true);
    const index = indexExistsProbe(
      command,
      "account",
      "account_email_idx",
      false
    );

    expect(column.sql).toContain("pragma_table_info(?)");
    expect(column.parameters).toEqual([
      { kind: "string", value: "account" },
      { kind: "string", value: "email" },
    ]);
    expect(index.sql).toContain("type = 'index'");
    expect(index.parameters).toEqual([
      { kind: "string", value: "account_email_idx" },
    ]);
    expect(index.id).toBe("index:absent:account_email_idx");
    expect(boundNamespace(command)).toBeUndefined();
  });

  test("a table probe still answers for every dialect", () => {
    expect(
      tableExistsProbe(postgresCommand(), "account", true).parameters
    ).toEqual([
      { kind: "string", value: "reporting" },
      { kind: "string", value: "account" },
    ]);
    expect(tableExistsProbe(sqliteCommand(), "account", false).sql).toContain(
      "sqlite_master"
    );
  });

  test.each([
    ["PostgreSQL", postgresCommand],
    ["MySQL", mysqlCommand],
    ["SQLite", sqliteCommand],
  ])("a created table's %s index statement is proven against its own index, not one whose name it extends or a column it indexes", (_label, command) => {
    // Matched by substring, `by_email_b`'s statement named `by_email`: its
    // postcheck then held once `by_email` existed, and a stepwise run (every
    // run on Neki) skipped creating it.
    const driver = command();
    const createTable: DiffOperation = {
      type: "createTable",
      table: {
        name: "account",
        columns: [
          { name: "id", type: "TEXT", nullable: false },
          { name: "email", type: "TEXT", nullable: true },
          { name: "backup", type: "TEXT", nullable: true },
        ],
        primaryKey: { columns: ["id"] },
        indexes: [
          { name: "by_email", columns: ["email"], unique: false },
          { name: "by_email_b", columns: ["backup"], unique: false },
          // An index named like a column another one indexes (Devin, #119).
          { name: "email", columns: ["id"], unique: false },
          { name: "by_backup", columns: ["email"], unique: false },
        ],
        foreignKeys: [],
        uniqueConstraints: [],
      },
    };
    const statements = driver.compileStatements(createTable, {
      currentSchema: { tables: [] },
      precedingOperations: [],
      followingOperations: [],
    } as never);
    const probed = statements
      .filter((statement) => INDEX_STATEMENT.test(statement))
      .map((statement) => {
        const probes = probeForGeneratedStatement(
          driver,
          createTable,
          statement
        );
        return probes?.post.parameters.at(-1);
      });
    expect(probed).toEqual([
      { kind: "string", value: "by_email" },
      { kind: "string", value: "by_email_b" },
      { kind: "string", value: "email" },
      { kind: "string", value: "by_backup" },
    ]);
  });

  test("a created table's MySQL FULLTEXT and SPATIAL index statements keep their probes", () => {
    const driver = mysqlCommand();
    const createTable: DiffOperation = {
      type: "createTable",
      table: {
        name: "place",
        columns: [
          { name: "id", type: "varchar(191)", nullable: false },
          { name: "body", type: "text", nullable: false },
          { name: "location", type: "point", nullable: false },
        ],
        primaryKey: { columns: ["id"] },
        indexes: [
          {
            name: "place_body",
            columns: ["body"],
            unique: false,
            type: "fulltext",
          },
          {
            name: "place_location",
            columns: ["location"],
            unique: false,
            type: "spatial",
          },
        ],
        foreignKeys: [],
        uniqueConstraints: [],
      },
    };
    const statements = driver
      .compileStatements(createTable, {
        currentSchema: { tables: [] },
        precedingOperations: [],
        followingOperations: [],
      } as never)
      .filter((statement) => INDEX_STATEMENT.test(statement));
    expect(
      statements.map((statement) => statement.split(" ").slice(0, 3).join(" "))
    ).toEqual(["CREATE FULLTEXT INDEX", "CREATE SPATIAL INDEX"]);
    expect(
      statements.map((statement) =>
        probeForGeneratedStatement(
          driver,
          createTable,
          statement
        )?.post.parameters.at(-1)
      )
    ).toEqual([
      { kind: "string", value: "place_body" },
      { kind: "string", value: "place_location" },
    ]);
  });
});

describe("catalog probes for foreign keys and enums", () => {
  const addForeignKey: DiffOperation = {
    type: "addForeignKey",
    tableName: "post",
    fk: {
      name: "post_authorId_fkey",
      columns: ["authorId"],
      referencedTable: "user",
      referencedColumns: ["id"],
    },
  };

  const dropForeignKey: DiffOperation = {
    type: "dropForeignKey",
    tableName: "post",
    fkName: "post_authorId_fkey",
  };

  const createEnum: DiffOperation = {
    type: "createEnum",
    enumDef: { name: "task_priority", values: ["low", "high"] },
  };

  const dropEnum: DiffOperation = {
    type: "dropEnum",
    enumName: "task_priority",
  };

  const alterEnumAdd: DiffOperation = {
    type: "alterEnum",
    enumName: "task_priority",
    addValues: ["Urgent", "Can'tWait"],
    newValues: ["low", "high", "Urgent", "Can'tWait"],
  };

  test("PostgreSQL foreign key add, NOT VALID, validate, and drop emit exact constraint probes", () => {
    const pg = postgresCommand();
    const ordinary = probeForGeneratedStatement(
      pg,
      addForeignKey,
      'ALTER TABLE "reporting"."post" ADD CONSTRAINT "post_authorId_fkey" FOREIGN KEY ("authorId") REFERENCES "reporting"."user" ("id")'
    );
    expect(ordinary?.pre).toMatchObject({
      id: "foreign-key:absent:post.post_authorId_fkey",
      equals: false,
      parameters: [
        { kind: "string", value: "reporting" },
        { kind: "string", value: "post" },
        { kind: "string", value: "post_authorId_fkey" },
      ],
    });
    expect(ordinary?.post).toMatchObject({
      id: "foreign-key:validated:exists:post.post_authorId_fkey",
      equals: true,
    });
    expect(ordinary?.post.sql).toContain("con.convalidated");

    const notValid = probeForGeneratedStatement(
      pg,
      addForeignKey,
      'ALTER TABLE "reporting"."post" ADD CONSTRAINT "post_authorId_fkey" FOREIGN KEY ("authorId") REFERENCES "reporting"."user" ("id") NOT VALID'
    );
    expect(notValid?.post).toMatchObject({
      id: "foreign-key:exists:post.post_authorId_fkey",
      equals: true,
    });
    expect(notValid?.post.sql).not.toContain("convalidated");

    const validate = probeForGeneratedStatement(
      pg,
      addForeignKey,
      'ALTER TABLE "reporting"."post" VALIDATE CONSTRAINT "post_authorId_fkey"'
    );
    expect(validate?.pre).toMatchObject({
      id: "foreign-key:unvalidated:exists:post.post_authorId_fkey",
      equals: true,
    });
    expect(validate?.pre.sql).toContain("NOT con.convalidated");
    expect(validate?.post).toMatchObject({
      id: "foreign-key:validated:exists:post.post_authorId_fkey",
      equals: true,
    });

    const dropped = probeForGeneratedStatement(
      pg,
      dropForeignKey,
      'ALTER TABLE "reporting"."post" DROP CONSTRAINT IF EXISTS "post_authorId_fkey"'
    );
    expect(dropped?.pre.equals).toBe(true);
    expect(dropped?.post.equals).toBe(false);

    // A table-creation FK whose quoted identifier contains "validate constraint"
    // must still be classified as a creation (pre: absent), never VALIDATE CONSTRAINT.
    const fkNamedValidate: DiffOperation = {
      type: "createTable",
      table: {
        name: "post",
        columns: [
          { name: "id", type: "TEXT", nullable: false },
          { name: "authorId", type: "TEXT", nullable: false },
        ],
        primaryKey: { name: "post_pkey", columns: ["id"] },
        indexes: [],
        uniqueConstraints: [],
        foreignKeys: [
          {
            name: "validate constraint",
            columns: ["authorId"],
            referencedTable: "user",
            referencedColumns: ["id"],
            onDelete: "cascade",
            onUpdate: "cascade",
          },
        ],
      },
    };
    const createdFk = probeForGeneratedStatement(
      pg,
      fkNamedValidate,
      'ALTER TABLE "reporting"."post" ADD CONSTRAINT "validate constraint" FOREIGN KEY ("authorId") REFERENCES "reporting"."user" ("id")'
    );
    expect(createdFk?.pre).toMatchObject({
      id: "foreign-key:absent:post.validate constraint",
      equals: false,
    });
    expect(createdFk?.post).toMatchObject({
      id: "foreign-key:validated:exists:post.validate constraint",
      equals: true,
    });
  });

  test("MySQL foreign key probes carry symbolic namespace and SQLite table rebuilds stay null", () => {
    const mysql = probeForGeneratedStatement(
      mysqlCommand(),
      addForeignKey,
      "ALTER TABLE `post` ADD CONSTRAINT `post_authorId_fkey` FOREIGN KEY (`authorId`) REFERENCES `user` (`id`)"
    );
    expect(mysql?.pre.parameters[0]).toEqual({ kind: "target-namespace" });
    expect(mysql?.post.sql).toContain("information_schema.table_constraints");

    expect(
      probeForGeneratedStatement(
        sqliteCommand(),
        addForeignKey,
        'CREATE TABLE "__new_post" ("id" TEXT PRIMARY KEY)'
      )
    ).toBeNull();
  });

  test("PostgreSQL enum create, drop, and ADD VALUE preserve exact label casing and ignore recreation statements", () => {
    const pg = postgresCommand();
    const created = probeForGeneratedStatement(
      pg,
      createEnum,
      `CREATE TYPE "reporting"."task_priority" AS ENUM ('low', 'high')`
    );
    expect(created?.pre).toMatchObject({
      id: "enum:absent:task_priority",
      equals: false,
    });
    expect(created?.post).toMatchObject({
      id: "enum:exists:task_priority",
      equals: true,
    });

    const dropped = probeForGeneratedStatement(
      pg,
      dropEnum,
      'DROP TYPE IF EXISTS "reporting"."task_priority"'
    );
    expect(dropped?.pre.equals).toBe(true);
    expect(dropped?.post.equals).toBe(false);

    const added = probeForGeneratedStatement(
      pg,
      alterEnumAdd,
      `ALTER TYPE "reporting"."task_priority" ADD VALUE 'Can''tWait' BEFORE 'high'`
    );
    expect(added?.pre).toMatchObject({
      id: "enum-value:absent:task_priority.Can'tWait",
      equals: false,
      parameters: [
        { kind: "string", value: "reporting" },
        { kind: "string", value: "task_priority" },
        { kind: "string", value: "Can'tWait" },
      ],
    });
    expect(added?.post).toMatchObject({
      id: "enum-value:exists:task_priority.Can'tWait",
      equals: true,
    });

    expect(
      probeForGeneratedStatement(
        pg,
        alterEnumAdd,
        'ALTER TABLE "reporting"."task" ALTER COLUMN "priority" TYPE text USING "priority"::text'
      )
    ).toBeNull();
  });
});
