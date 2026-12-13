import { VibORMErrorCode } from "@errors";
import { diff } from "@migrations/differ";
import { mysqlMigrationDriver } from "@migrations/drivers/mysql";
import { proveMySQLExactValueSession } from "@migrations/drivers/mysql/pinned-session";
import { postgresMigrationDriver } from "@migrations/drivers/postgres";
import { ADOPTION_HAZARDS_QUERY } from "@migrations/drivers/postgres/runtime";
import { translatePostgresColumn } from "@migrations/introspect/columns";
import { detectEnumValueRemovals } from "@migrations/push/enum-removals";
import {
  callbackAsResolver,
  lenientResolver,
  resolveAmbiguousChanges,
} from "@migrations/resolver";
import {
  createEnumValueRemovalChange,
  type DiffOperation,
  type SchemaSnapshot,
} from "@migrations/types";
import {
  extractForwardReferenceForeignKeys,
  sortOperations,
} from "@migrations/utils";
import { describe, expect, test } from "vitest";

const AUTO_INCREMENT_RE = /AUTO_INCREMENT/;

const ddlContext = (
  extra: Partial<
    Parameters<typeof postgresMigrationDriver.compileStatements>[1]
  > = {}
) => ({
  destination: "artifact" as const,
  ...extra,
});

describe("upstream ORM audit — pure migration, DDL & introspection contracts (F-01..F-05, F-11, F-19, F-22, F-33)", () => {
  // F-01
  test("F-01: lifts child FK out of createTable when existing parent gains UNIQUE/column/index in same diff", () => {
    const ops: DiffOperation[] = [
      {
        type: "createTable",
        table: {
          name: "child",
          columns: [
            { name: "id", type: "integer", nullable: false },
            { name: "tenant_id", type: "integer", nullable: false },
            { name: "parent_id", type: "integer", nullable: false },
          ],
          primaryKey: { columns: ["id"] },
          indexes: [],
          uniqueConstraints: [],
          foreignKeys: [
            {
              name: "child_parent_fkey",
              columns: ["tenant_id", "parent_id"],
              referencedTable: "parent",
              referencedColumns: ["tenant_id", "id"],
            },
          ],
        },
      },
      {
        type: "addUniqueConstraint",
        tableName: "parent",
        constraint: {
          name: "parent_tenant_id_id_key",
          columns: ["tenant_id", "id"],
        },
      },
    ];

    for (const driver of [postgresMigrationDriver, mysqlMigrationDriver]) {
      const lifted = extractForwardReferenceForeignKeys(
        sortOperations(ops),
        driver
      );
      expect(lifted.map((op) => op.type)).toEqual([
        "createTable",
        "addUniqueConstraint",
        "addForeignKey",
      ]);
      const createOp = lifted[0];
      expect(
        createOp?.type === "createTable" && createOp.table.foreignKeys
      ).toEqual([]);
    }
  });

  // F-02
  test("F-02: sortOperations frees names before renames and vacates names before creates", () => {
    const dropB: DiffOperation = { type: "dropTable", tableName: "b" };
    const renameAB: DiffOperation = { type: "renameTable", from: "a", to: "b" };
    const createA: DiffOperation = {
      type: "createTable",
      table: {
        name: "a",
        columns: [{ name: "id", type: "integer", nullable: false }],
        indexes: [],
        uniqueConstraints: [],
        foreignKeys: [],
      },
    };
    expect(sortOperations([createA, renameAB, dropB])).toEqual([
      dropB,
      renameAB,
      createA,
    ]);

    const dropColB: DiffOperation = {
      type: "dropColumn",
      tableName: "items",
      columnName: "b",
    };
    const dropIdxB: DiffOperation = {
      type: "dropIndex",
      tableName: "items",
      indexName: "items_b_idx",
    };
    const renameColAB: DiffOperation = {
      type: "renameColumn",
      tableName: "items",
      from: "a",
      to: "b",
    };
    const addColA: DiffOperation = {
      type: "addColumn",
      tableName: "items",
      column: { name: "a", type: "text", nullable: true },
    };
    const sorted = sortOperations([addColA, renameColAB, dropIdxB, dropColB]);
    expect(sorted.indexOf(dropIdxB)).toBeLessThan(sorted.indexOf(renameColAB));
    expect(sorted.indexOf(dropColB)).toBeLessThan(sorted.indexOf(renameColAB));
    expect(sorted.indexOf(renameColAB)).toBeLessThan(sorted.indexOf(addColA));

    // When the target column is NOT dropped, a dropIndex naming the post-rename
    // derived index (`items_b_idx`) must run AFTER `renameColumn(a -> b)` renames it.
    const dropPostRenameIdx = sortOperations([
      renameColAB,
      dropIdxB,
      {
        type: "createIndex",
        tableName: "items",
        index: { name: "items_c_idx", columns: ["c"], unique: false },
      },
    ]);
    expect(dropPostRenameIdx.indexOf(renameColAB)).toBeLessThan(
      dropPostRenameIdx.indexOf(dropIdxB)
    );

    // MySQL table rename with pre-existing destination-named index on the source table:
    // dropIndex must target `old_items` (pre-rename name) before `RENAME TABLE old_items TO new_items`.
    const oldItemsSnapshot: SchemaSnapshot = {
      tables: [
        {
          name: "old_items",
          columns: [
            { name: "id", type: "INT", nullable: false },
            { name: "a", type: "VARCHAR(255)", nullable: false },
            { name: "c", type: "VARCHAR(255)", nullable: false },
          ],
          primaryKey: { columns: ["id"] },
          indexes: [
            { name: "old_items_a_idx", columns: ["a"], unique: false },
            { name: "new_items_a_idx", columns: ["c"], unique: false },
          ],
          uniqueConstraints: [],
          foreignKeys: [],
        },
      ],
      enums: [],
    };
    const mysqlRenameOps = sortOperations(
      [
        { type: "renameTable", from: "old_items", to: "new_items" },
        {
          type: "dropIndex",
          tableName: "new_items",
          indexName: "new_items_a_idx",
        },
      ],
      { currentSchema: oldItemsSnapshot }
    );
    const mysqlRenameSql = mysqlRenameOps.flatMap((op, i) =>
      mysqlMigrationDriver.compileStatements(
        op,
        ddlContext({
          currentSchema: oldItemsSnapshot,
          precedingOperations: mysqlRenameOps.slice(0, i),
          followingOperations: mysqlRenameOps.slice(i + 1),
        })
      )
    );
    expect(mysqlRenameSql[0]).toBe(
      "DROP INDEX `new_items_a_idx` ON `old_items`"
    );
    expect(mysqlRenameSql[1]).toBe("RENAME TABLE `old_items` TO `new_items`");

    // B3: unrelated column renames (including short target `id`) MUST NOT disable
    // superseded dropIndex deferral (prevents MySQL errno 1553 on FK-backing indexes).
    const dropFkIdx: DiffOperation = {
      type: "dropIndex",
      tableName: "post",
      indexName: "post_userId_idx",
    };
    const createWiderIdx: DiffOperation = {
      type: "createIndex",
      tableName: "post",
      index: {
        name: "post_userId_createdAt_idx",
        columns: ["userId", "createdAt"],
        unique: false,
      },
    };
    const unrelatedRename: DiffOperation = {
      type: "renameColumn",
      tableName: "post",
      from: "title",
      to: "headline",
    };
    const shortTargetRename: DiffOperation = {
      type: "renameColumn",
      tableName: "post",
      from: "old_id",
      to: "id",
    };
    for (const rename of [unrelatedRename, shortTargetRename]) {
      const ordered = sortOperations([rename, dropFkIdx, createWiderIdx]);
      expect(ordered.indexOf(createWiderIdx)).toBeLessThan(
        ordered.indexOf(dropFkIdx)
      );
    }
  });

  test("F-02: resolveAmbiguousChanges orders simultaneous B -> C before A -> B", async () => {
    const col = (name: string) => ({ name, type: "text", nullable: false });
    const current: SchemaSnapshot = {
      tables: [
        {
          name: "t",
          columns: [col("id"), col("a"), col("b")],
          primaryKey: { columns: ["id"] },
          indexes: [],
          uniqueConstraints: [],
          foreignKeys: [],
        },
      ],
      enums: [],
    };
    const desired: SchemaSnapshot = {
      tables: [
        {
          name: "t",
          columns: [col("id"), col("b"), col("c")],
          primaryKey: { columns: ["id"] },
          indexes: [],
          uniqueConstraints: [],
          foreignKeys: [],
        },
      ],
      enums: [],
    };
    const ops = await resolveAmbiguousChanges(
      {
        operations: [],
        ambiguousChanges: [
          {
            type: "ambiguousColumn",
            tableName: "t",
            droppedColumn: col("a"),
            addedColumn: col("b"),
          },
          {
            type: "ambiguousColumn",
            tableName: "t",
            droppedColumn: col("b"),
            addedColumn: col("c"),
          },
        ],
      },
      current,
      desired,
      async (changes) =>
        new Map(changes.map((c) => [c, { type: "rename" as const }]))
    );
    const renames = ops.filter((o) => o.type === "renameColumn");
    expect(renames).toEqual([
      { type: "renameColumn", tableName: "t", from: "b", to: "c" },
      { type: "renameColumn", tableName: "t", from: "a", to: "b" },
    ]);
  });

  test("a renamed AUTO_INCREMENT column releases its temporary key once, with its own replacement", async () => {
    const column = (name: string, autoIncrement: boolean) => ({
      name,
      type: "INT",
      nullable: false,
      autoIncrement,
    });
    const users = {
      name: "users",
      columns: [column("id", true), column("seq", false)],
      primaryKey: { columns: ["id"] },
      uniqueConstraints: [],
      indexes: [],
      foreignKeys: [],
    };
    const currentSchema = { tables: [users] };
    const desired = {
      tables: [
        {
          ...users,
          columns: [column("legacy", false), column("seq", true)],
          primaryKey: { columns: ["seq"] },
          uniqueConstraints: [
            { name: "users_legacy_key", columns: ["legacy"] },
          ],
        },
      ],
    };
    const operations = await resolveAmbiguousChanges(
      await diff(currentSchema, desired),
      currentSchema,
      desired,
      callbackAsResolver(lenientResolver)
    );
    const ddl = operations.flatMap((op, i) =>
      mysqlMigrationDriver.compileStatements(
        op,
        ddlContext({
          currentSchema,
          precedingOperations: operations.slice(0, i),
          followingOperations: operations.slice(i + 1),
        })
      )
    );
    expect(ddl).toEqual([
      "ALTER TABLE `users` ADD KEY `__viborm_ai_id` (`id`), DROP PRIMARY KEY",
      "ALTER TABLE `users` RENAME COLUMN `id` TO `legacy`",
      "ALTER TABLE `users` MODIFY COLUMN `legacy` INT NOT NULL",
      "ALTER TABLE `users` MODIFY COLUMN `seq` INT AUTO_INCREMENT NOT NULL, ADD PRIMARY KEY (`seq`)",
      "ALTER TABLE `users` ADD CONSTRAINT `users_legacy_key` UNIQUE (`legacy`), DROP KEY `__viborm_ai_id`",
    ]);
  });

  // F-03 (including B1 PK replacement preserving AUTO_INCREMENT & B2 Drizzle #6747)
  test("F-03: MySQL 8 coalesces AUTO_INCREMENT PK add, promote, replace, and drop without losing AUTO_INCREMENT", () => {
    const compileAll = (ops: DiffOperation[], currentSchema?: SchemaSnapshot) =>
      ops.flatMap((op, i) =>
        mysqlMigrationDriver.compileStatements(
          op,
          ddlContext({
            currentSchema,
            precedingOperations: ops.slice(0, i),
            followingOperations: ops.slice(i + 1),
          })
        )
      );

    // Add new AUTO_INCREMENT column + PK (including composite PK with another new column)
    const addCol: DiffOperation = {
      type: "addColumn",
      tableName: "users",
      column: {
        name: "seq_id",
        type: "INT",
        nullable: false,
        autoIncrement: true,
      },
    };
    const addTenant: DiffOperation = {
      type: "addColumn",
      tableName: "users",
      column: { name: "tenant_id", type: "INT", nullable: false },
    };
    const addPk: DiffOperation = {
      type: "addPrimaryKey",
      tableName: "users",
      primaryKey: { columns: ["seq_id", "tenant_id"] },
    };
    expect(compileAll([addCol, addTenant, addPk])).toEqual([
      "ALTER TABLE `users` ADD COLUMN `tenant_id` INT NOT NULL",
      "ALTER TABLE `users` ADD COLUMN `seq_id` INT AUTO_INCREMENT NOT NULL, ADD PRIMARY KEY (`seq_id`, `tenant_id`)",
    ]);

    // B2 (Drizzle #6747): promote existing column to AUTO_INCREMENT PK (with and without existing PK)
    const promoteCol: DiffOperation = {
      type: "alterColumn",
      tableName: "users",
      columnName: "id",
      from: { name: "id", type: "INT", nullable: false, autoIncrement: false },
      to: { name: "id", type: "INT", nullable: false, autoIncrement: true },
    };
    const addIdPk: DiffOperation = {
      type: "addPrimaryKey",
      tableName: "users",
      primaryKey: { columns: ["id"] },
    };
    const dropPk: DiffOperation = {
      type: "dropPrimaryKey",
      tableName: "users",
      constraintName: "PRIMARY",
    };
    expect(compileAll([promoteCol, addIdPk])).toEqual([
      "ALTER TABLE `users` MODIFY COLUMN `id` INT AUTO_INCREMENT NOT NULL, ADD PRIMARY KEY (`id`)",
    ]);
    // Replacing an existing non-auto PK with an AUTO_INCREMENT PK folds DROP + MODIFY/ADD + ADD PK
    // into one atomic ALTER TABLE so sql_require_primary_key=ON never rejects a PK-less gap.
    expect(compileAll([dropPk, promoteCol, addIdPk])).toEqual([
      "ALTER TABLE `users` DROP PRIMARY KEY, MODIFY COLUMN `id` INT AUTO_INCREMENT NOT NULL, ADD PRIMARY KEY (`id`)",
    ]);
    const codePkSnapshot: SchemaSnapshot = {
      tables: [
        {
          name: "users",
          columns: [{ name: "code", type: "VARCHAR(32)", nullable: false }],
          primaryKey: { columns: ["code"] },
          indexes: [],
          uniqueConstraints: [],
          foreignKeys: [],
        },
      ],
      enums: [],
    };
    const addAutoId: DiffOperation = {
      type: "addColumn",
      tableName: "users",
      column: { name: "id", type: "INT", nullable: false, autoIncrement: true },
    };
    expect(compileAll([dropPk, addAutoId, addIdPk], codePkSnapshot)).toEqual([
      "ALTER TABLE `users` DROP PRIMARY KEY, ADD COLUMN `id` INT AUTO_INCREMENT NOT NULL, ADD PRIMARY KEY (`id`)",
    ]);
    // Dropping the old PK column while adding a new AUTO_INCREMENT PK swaps the PK atomically first.
    expect(
      compileAll(
        [
          dropPk,
          addAutoId,
          { type: "dropColumn", tableName: "users", columnName: "code" },
          addIdPk,
        ],
        codePkSnapshot
      )
    ).toEqual([
      "ALTER TABLE `users` DROP PRIMARY KEY, ADD COLUMN `id` INT AUTO_INCREMENT NOT NULL, ADD PRIMARY KEY (`id`)",
      "ALTER TABLE `users` DROP COLUMN `code`",
    ]);

    // Non-AUTO_INCREMENT PK replacements MUST keep DROP PRIMARY KEY before intermediate
    // DROP COLUMN / MODIFY COLUMN to avoid MySQL 1091, 1062, and 1171 errors.
    const nonAutoSinglePk: SchemaSnapshot = {
      tables: [
        {
          name: "users",
          columns: [
            { name: "uid", type: "VARCHAR(36)", nullable: false },
            { name: "id", type: "INT", nullable: false },
          ],
          primaryKey: { columns: ["uid"] },
          indexes: [],
          uniqueConstraints: [],
          foreignKeys: [],
        },
      ],
      enums: [],
    };
    expect(
      compileAll(
        [
          dropPk,
          { type: "dropColumn", tableName: "users", columnName: "uid" },
          addIdPk,
        ],
        nonAutoSinglePk
      )
    ).toEqual([
      "ALTER TABLE `users` DROP PRIMARY KEY",
      "ALTER TABLE `users` DROP COLUMN `uid`",
      "ALTER TABLE `users` ADD PRIMARY KEY (`id`)",
    ]);

    const nonAutoCompositePk: SchemaSnapshot = {
      tables: [
        {
          name: "items",
          columns: [
            { name: "a", type: "INT", nullable: false },
            { name: "b", type: "INT", nullable: false },
            { name: "c", type: "INT", nullable: false },
          ],
          primaryKey: { columns: ["a", "b"] },
          indexes: [],
          uniqueConstraints: [],
          foreignKeys: [],
        },
      ],
      enums: [],
    };
    expect(
      compileAll(
        [
          {
            type: "dropPrimaryKey",
            tableName: "items",
            constraintName: "PRIMARY",
          },
          { type: "dropColumn", tableName: "items", columnName: "b" },
          {
            type: "addPrimaryKey",
            tableName: "items",
            primaryKey: { columns: ["a", "c"] },
          },
        ],
        nonAutoCompositePk
      )
    ).toEqual([
      "ALTER TABLE `items` DROP PRIMARY KEY",
      "ALTER TABLE `items` DROP COLUMN `b`",
      "ALTER TABLE `items` ADD PRIMARY KEY (`a`, `c`)",
    ]);

    expect(
      compileAll(
        [
          {
            type: "dropPrimaryKey",
            tableName: "items",
            constraintName: "PRIMARY",
          },
          {
            type: "alterColumn",
            tableName: "items",
            columnName: "b",
            from: { name: "b", type: "INT", nullable: false },
            to: { name: "b", type: "INT", nullable: true },
          },
          {
            type: "addPrimaryKey",
            tableName: "items",
            primaryKey: { columns: ["a"] },
          },
        ],
        nonAutoCompositePk
      )
    ).toEqual([
      "ALTER TABLE `items` DROP PRIMARY KEY",
      "ALTER TABLE `items` MODIFY COLUMN `b` INT",
      "ALTER TABLE `items` ADD PRIMARY KEY (`a`)",
    ]);

    // AUTO_INCREMENT composite PK(id, b) -> PK(id) + b nullable swaps PK before MODIFY COLUMN b NULL.
    const autoCompositePk: SchemaSnapshot = {
      tables: [
        {
          name: "items",
          columns: [
            { name: "id", type: "INT", nullable: false, autoIncrement: true },
            { name: "b", type: "INT", nullable: false },
          ],
          primaryKey: { columns: ["id", "b"] },
          indexes: [],
          uniqueConstraints: [],
          foreignKeys: [],
        },
      ],
      enums: [],
    };
    expect(
      compileAll(
        [
          {
            type: "dropPrimaryKey",
            tableName: "items",
            constraintName: "PRIMARY",
          },
          {
            type: "alterColumn",
            tableName: "items",
            columnName: "b",
            from: { name: "b", type: "INT", nullable: false },
            to: { name: "b", type: "INT", nullable: true },
          },
          {
            type: "addPrimaryKey",
            tableName: "items",
            primaryKey: { columns: ["id"] },
          },
        ],
        autoCompositePk
      )
    ).toEqual([
      "ALTER TABLE `items` DROP PRIMARY KEY, ADD PRIMARY KEY (`id`)",
      "ALTER TABLE `items` MODIFY COLUMN `b` INT",
    ]);

    const currentWithAutoPk: SchemaSnapshot = {
      tables: [
        {
          name: "users",
          columns: [
            {
              name: "id",
              type: "INT",
              nullable: false,
              autoIncrement: true,
            },
            { name: "tenant", type: "INT", nullable: false },
            { name: "uid", type: "VARCHAR(36)", nullable: false },
          ],
          primaryKey: { columns: ["id"] },
          indexes: [],
          uniqueConstraints: [],
          foreignKeys: [],
        },
      ],
      enums: [],
    };

    // B1: replacing PK(id) with PK(id, tenant) keeps AUTO_INCREMENT intact in one ALTER TABLE
    const replacePk: DiffOperation = {
      type: "addPrimaryKey",
      tableName: "users",
      primaryKey: { columns: ["id", "tenant"] },
    };
    expect(compileAll([dropPk, replacePk], currentWithAutoPk)).toEqual([
      "ALTER TABLE `users` DROP PRIMARY KEY, ADD PRIMARY KEY (`id`, `tenant`)",
    ]);

    // B1: dropping PK when UNIQUE(id) keeps id indexed does NOT strip AUTO_INCREMENT
    const currentWithUnique: SchemaSnapshot = {
      ...currentWithAutoPk,
      tables: [
        {
          ...currentWithAutoPk.tables[0]!,
          uniqueConstraints: [{ name: "users_id_key", columns: ["id"] }],
        },
      ],
    };
    expect(compileAll([dropPk], currentWithUnique)).toEqual([
      "ALTER TABLE `users` DROP PRIMARY KEY",
    ]);

    // Dropping PK + AUTO_INCREMENT column coalesces into DROP PRIMARY KEY, DROP COLUMN
    const dropCol: DiffOperation = {
      type: "dropColumn",
      tableName: "users",
      columnName: "id",
    };
    expect(compileAll([dropPk, dropCol], currentWithAutoPk)).toEqual([
      "ALTER TABLE `users` DROP PRIMARY KEY, DROP COLUMN `id`",
    ]);

    // Dropping PK + stripping AUTO_INCREMENT coalesces MODIFY + DROP PRIMARY KEY
    const stripAuto: DiffOperation = {
      type: "alterColumn",
      tableName: "users",
      columnName: "id",
      from: { name: "id", type: "INT", nullable: false, autoIncrement: true },
      to: { name: "id", type: "INT", nullable: false, autoIncrement: false },
    };
    expect(compileAll([dropPk, stripAuto], currentWithAutoPk)).toEqual([
      "ALTER TABLE `users` MODIFY COLUMN `id` INT NOT NULL, DROP PRIMARY KEY",
    ]);

    // Temporary key bridge preserves AUTO_INCREMENT across all 5 general MySQL 8.4 cases:
    // 1. PK(id AI) -> UNIQUE(id) without PK
    expect(
      compileAll(
        [
          dropPk,
          {
            type: "addUniqueConstraint",
            tableName: "users",
            constraint: { name: "users_id_key", columns: ["id"] },
          },
        ],
        currentWithAutoPk
      )
    ).toEqual([
      "ALTER TABLE `users` ADD KEY `__viborm_ai_id` (`id`), DROP PRIMARY KEY",
      "ALTER TABLE `users` ADD CONSTRAINT `users_id_key` UNIQUE (`id`), DROP KEY `__viborm_ai_id`",
    ]);

    // 2. PK(id AI) -> INDEX(id) without PK
    expect(
      compileAll(
        [
          dropPk,
          {
            type: "createIndex",
            tableName: "users",
            index: { name: "users_id_idx", columns: ["id"], unique: false },
          },
        ],
        currentWithAutoPk
      )
    ).toEqual([
      "ALTER TABLE `users` ADD KEY `__viborm_ai_id` (`id`), DROP PRIMARY KEY",
      "CREATE INDEX `users_id_idx` ON `users` (`id`)",
      "ALTER TABLE `users` DROP KEY `__viborm_ai_id`",
    ]);

    // 3. PK(id AI) -> PK(uid) + UNIQUE(id)
    expect(
      compileAll(
        [
          dropPk,
          {
            type: "addPrimaryKey",
            tableName: "users",
            primaryKey: { columns: ["uid"] },
          },
          {
            type: "addUniqueConstraint",
            tableName: "users",
            constraint: { name: "users_id_key", columns: ["id"] },
          },
        ],
        currentWithAutoPk
      )
    ).toEqual([
      "ALTER TABLE `users` ADD KEY `__viborm_ai_id` (`id`), DROP PRIMARY KEY",
      "ALTER TABLE `users` ADD PRIMARY KEY (`uid`)",
      "ALTER TABLE `users` ADD CONSTRAINT `users_id_key` UNIQUE (`id`), DROP KEY `__viborm_ai_id`",
    ]);

    // 4. PK(id AI, b) -> PK(b, id) + INDEX(id)
    expect(
      compileAll(
        [
          {
            type: "dropPrimaryKey",
            tableName: "items",
            constraintName: "PRIMARY",
          },
          {
            type: "addPrimaryKey",
            tableName: "items",
            primaryKey: { columns: ["b", "id"] },
          },
          {
            type: "createIndex",
            tableName: "items",
            index: { name: "items_id_idx", columns: ["id"], unique: false },
          },
        ],
        autoCompositePk
      )
    ).toEqual([
      "ALTER TABLE `items` ADD KEY `__viborm_ai_id` (`id`), DROP PRIMARY KEY",
      "ALTER TABLE `items` ADD PRIMARY KEY (`b`, `id`)",
      "CREATE INDEX `items_id_idx` ON `items` (`id`)",
      "ALTER TABLE `items` DROP KEY `__viborm_ai_id`",
    ]);

    // 5. PK(id AI, b) -> PK(id, c) + add c + drop b
    expect(
      compileAll(
        [
          {
            type: "dropPrimaryKey",
            tableName: "items",
            constraintName: "PRIMARY",
          },
          { type: "dropColumn", tableName: "items", columnName: "b" },
          {
            type: "addColumn",
            tableName: "items",
            column: { name: "c", type: "INT", nullable: false },
          },
          {
            type: "addPrimaryKey",
            tableName: "items",
            primaryKey: { columns: ["id", "c"] },
          },
        ],
        autoCompositePk
      )
    ).toEqual([
      "ALTER TABLE `items` ADD KEY `__viborm_ai_id` (`id`), DROP PRIMARY KEY",
      "ALTER TABLE `items` DROP COLUMN `b`",
      "ALTER TABLE `items` ADD COLUMN `c` INT NOT NULL",
      "ALTER TABLE `items` ADD PRIMARY KEY (`id`, `c`), DROP KEY `__viborm_ai_id`",
    ]);

    // Rollback sequence where createIndex(id) precedes dropPrimaryKey: `id` is
    // already covered before DROP PRIMARY KEY, so no error or temp key is needed.
    expect(
      compileAll(
        [
          {
            type: "createIndex",
            tableName: "users",
            index: { name: "users_id_old", columns: ["id"], unique: false },
          },
          {
            type: "dropIndex",
            tableName: "users",
            indexName: "users_tenant_idx",
          },
          dropPk,
          {
            type: "addPrimaryKey",
            tableName: "users",
            primaryKey: { columns: ["uid"] },
          },
        ],
        currentWithAutoPk
      )
    ).toEqual([
      "CREATE INDEX `users_id_old` ON `users` (`id`)",
      "DROP INDEX `users_tenant_idx` ON `users`",
      "ALTER TABLE `users` DROP PRIMARY KEY",
      "ALTER TABLE `users` ADD PRIMARY KEY (`uid`)",
    ]);

    // Standalone dropPrimaryKey on an AUTO_INCREMENT column with no covering key refuses loudly instead of silently stripping AUTO_INCREMENT
    expect(() => compileAll([dropPk], currentWithAutoPk)).toThrow(
      AUTO_INCREMENT_RE
    );
  });

  // F-04 identifier boundary guard
  test("F-04: Postgres ALTER COLUMN TYPE uses identifier boundaries when detecting dependent generated columns", () => {
    const snapshot: SchemaSnapshot = {
      tables: [
        {
          name: "orders",
          columns: [
            { name: "id", type: "integer", nullable: false },
            { name: "user_id", type: "integer", nullable: false },
            {
              name: "double_user",
              type: "bigint",
              nullable: false,
              generated: {
                stored: true,
                hash: "h1",
                expression: "user_id * 2",
              },
            },
            {
              name: "tag_lit",
              type: "text",
              nullable: false,
              generated: {
                stored: true,
                hash: "h2",
                expression: "'id' || user_id::text",
              },
            },
          ],
          primaryKey: { columns: ["id"] },
          indexes: [],
          uniqueConstraints: [],
          foreignKeys: [],
        },
      ],
      enums: [],
    };
    const alterId: DiffOperation = {
      type: "alterColumn",
      tableName: "orders",
      columnName: "id",
      from: { name: "id", type: "integer", nullable: false },
      to: { name: "id", type: "bigint", nullable: false },
    };
    const idStmts = postgresMigrationDriver.compileStatements(
      alterId,
      ddlContext({ currentSchema: snapshot })
    );
    expect(idStmts.some((s) => s.includes("DROP COLUMN"))).toBe(false);

    const alterUserId: DiffOperation = {
      type: "alterColumn",
      tableName: "orders",
      columnName: "user_id",
      from: { name: "user_id", type: "integer", nullable: false },
      to: { name: "user_id", type: "bigint", nullable: false },
    };
    const userIdStmts = postgresMigrationDriver.compileStatements(
      alterUserId,
      ddlContext({ currentSchema: snapshot })
    );
    expect(
      userIdStmts.some((s) => s.includes('DROP COLUMN "double_user"'))
    ).toBe(true);
    expect(userIdStmts.some((s) => s.includes('DROP COLUMN "tag_lit"'))).toBe(
      true
    );
  });

  // F-05 & F-22 query contract
  test("F-05 & F-22: adoption hazards SQL checks EXCLUDE constraints and INCLUDE key columns", () => {
    expect(ADOPTION_HAZARDS_QUERY).toContain("k.contype='x'");
    expect(ADOPTION_HAZARDS_QUERY).toContain("ix.indnkeyatts<>ix.indnatts");
  });

  // F-11 (migrations enum removals)
  test("F-11: enum removal handles Object.prototype keys and __proto__ safely", () => {
    const snapshot: SchemaSnapshot = {
      tables: [
        {
          name: "events",
          columns: [{ name: "kind", type: "event_kind", nullable: false }],
          indexes: [],
          uniqueConstraints: [],
          foreignKeys: [],
        },
      ],
      enums: [
        {
          name: "event_kind",
          values: ["toString", "constructor", "__proto__", "ok"],
        },
      ],
    };
    const op: DiffOperation = {
      type: "alterEnum",
      enumName: "event_kind",
      removeValues: ["toString", "constructor", "__proto__"],
      newValues: ["ok"],
      valueReplacements: {},
      dependentColumns: [{ tableName: "events", columnName: "kind" }],
    };
    const removals = detectEnumValueRemovals([op], snapshot);
    expect(removals).toHaveLength(1);
    expect(removals[0]!.removedValues).toEqual([
      "toString",
      "constructor",
      "__proto__",
    ]);

    const change = createEnumValueRemovalChange({
      enumName: "event_kind",
      tableName: "events",
      columnName: "kind",
      isNullable: false,
      removedValues: ["__proto__"],
      availableValues: ["ok"],
      description: "test",
    });
    const payload: Record<string, string | null> = Object.create(null);
    payload["__proto__"] = "ok";
    expect(change.mapValues(payload)).toBe("enumMapped");
  });

  // F-19
  test("F-19: MySQL preflight refuses NO_BACKSLASH_ESCAPES sql_mode", async () => {
    await expect(
      proveMySQLExactValueSession(
        async <T>() => ({
          rows: [
            {
              sql_mode: "STRICT_TRANS_TABLES,NO_BACKSLASH_ESCAPES",
              server_version: "8.4.0",
            },
          ] as T[],
        }),
        "app"
      )
    ).rejects.toMatchObject({
      code: VibORMErrorCode.DRIVER_NOT_SUPPORTED,
      meta: { type: "no-backslash-escapes" },
    });
  });

  // F-33
  test("F-33: pull QUOTED default parser rejects multi-literal SQL expressions like 'a'::text || 'b'", () => {
    const baseCtx = {
      enums: new Map(),
      identity: false,
      enumColumnType: () => "text",
      binaryKey: false,
      keyed: false,
    };
    const concatRes = translatePostgresColumn({
      ...baseCtx,
      column: {
        name: "concat_col",
        type: "text",
        nullable: false,
        default: "'a'::text || 'b'",
      },
    });
    const plainRes = translatePostgresColumn({
      ...baseCtx,
      column: {
        name: "plain_col",
        type: "text",
        nullable: false,
        default: "'it''s ok'",
      },
    });
    expect("field" in concatRes && concatRes.field.default).toBeUndefined();
    expect("field" in plainRes && plainRes.field.default).toBe("it's ok");
  });
});
