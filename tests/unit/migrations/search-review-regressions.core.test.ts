/**
 * Targeted regression tests for dual adversarial review (Opus 5.5 + Neon)
 * across PostgreSQL driver factories, SurrealDB ReadBackend, SQLite FTS5,
 * PG/MySQL DDL, fulltext engines, and validation rules.
 */

import { MySQLAdapter } from "@adapters/databases/mysql/mysql-adapter";
import { lakebaseFulltext } from "@adapters/databases/postgres/fulltext/lakebase";
import { paradeDbFulltext } from "@adapters/databases/postgres/fulltext/paradedb";
import { pgTextSearchFulltext } from "@adapters/databases/postgres/fulltext/pg-textsearch";
import {
  buildTinQuery,
  tinFulltext,
} from "@adapters/databases/postgres/fulltext/tin";
import { tsvectorFulltext } from "@adapters/databases/postgres/fulltext/tsvector";
import { createClient } from "@client/client";
import { createClient as createBunSqlClient } from "@drivers/bun-sql";
import { createClient as createNeonHttpClient } from "@drivers/neon-http";
import { createClient as createPgClient } from "@drivers/pg";
import { createClient as createPgliteClient } from "@drivers/pglite";
import { createClient as createPostgresJsClient } from "@drivers/postgres";
import { SurrealDriver } from "@drivers/surrealdb";
import { extension, gate, rule } from "@extensions";
import "@migrations/dialects/mysql";
import "@migrations/dialects/postgres";
import "@migrations/dialects/sqlite";
import { MySQLMigrationDriver } from "@migrations/drivers/mysql";
import { PostgresMigrationDriver } from "@migrations/drivers/postgres";
import { SQLite3MigrationDriver } from "@migrations/drivers/sqlite";
import { extractRawIndexAccessMethod } from "@migrations/raw-index";
import { tableRewrites } from "@migrations/runtime-dispatch";
import { s } from "@schema";
import { parseSchema, serializeSchema } from "@schema/json";
import { sql } from "@sql";
import { ScriptedDriver } from "@tests/fixtures/drivers/scripted";
import { describe, expect, it } from "vitest";

const REGCLASS_LIT_RE = /'([^']+)'::regclass/;

const INVALID_SURREAL_PARAM_RE = /\$p\d+f\b/;
const GATED_BLOCK_AT_RE = /\}\s+@0@/;

describe("Dual adversarial review regressions (core + live SQLite)", () => {
  it("forwards fulltext config through all 5 PostgreSQL createClient() factories", () => {
    const schema = {
      doc: s.model({ id: s.string().id(), body: s.string() }),
    };
    const customFt = tinFulltext();
    const pgClient = createPgClient({
      schema,
      pool: {} as never,
      fulltext: customFt,
    });
    const postgresClient = createPostgresJsClient({
      schema,
      databaseUrl: "postgres://user:pass@localhost:5432/db",
      fulltext: customFt,
    });
    const neonClient = createNeonHttpClient({
      schema,
      databaseUrl: "postgres://user:pass@localhost:5432/db",
      fulltext: customFt,
    });
    const pgliteClient = createPgliteClient({
      schema,
      client: {} as never,
      fulltext: customFt,
    });
    const bunClient = createBunSqlClient({
      schema,
      client: {} as never,
      fulltext: customFt,
    });

    for (const c of [
      pgClient,
      postgresClient,
      neonClient,
      pgliteClient,
      bunClient,
    ]) {
      expect(c.$driver.adapter.fulltext?.engineId).toBe("pg-tin");
    }
  });

  it("emits valid SurrealQL for _rank (enumerate + <float> + array::group distinct), multi-field _relevance, and gated @ref@", async () => {
    const chunk = s
      .model({
        id: s.string().id(),
        fileId: s.string(),
        title: s.string(),
        body: s.string(),
        isPublic: s.boolean(),
        embedding: s.vector().dimension(3).omit("default"),
      })
      .map("sr_chunks");

    const captured: { query: string; vars: Record<string, unknown> }[] = [];
    const fakeSurreal = {
      query: async (q: string, vars?: Record<string, unknown>) => {
        captured.push({ query: q, vars: vars ?? {} });
        return [[]];
      },
      close: async () => {
        return;
      },
    };
    const driver = new SurrealDriver({ client: fakeSurreal as never });
    const baseClient = createClient({ driver, schema: { chunk } });

    // 1. Multi-field _relevance uses distinct @ref@ tokens and sums search::score
    await baseClient.chunk.findMany({
      orderBy: {
        _relevance: { fields: ["title", "body"], search: "budget" },
      },
      select: { id: true, _relevance: true },
    });
    const multiRel = captured[0]!.query;
    expect(multiRel).toContain("@0@");
    expect(multiRel).toContain("@1@");
    expect(multiRel).toContain("search::score(0)");
    expect(multiRel).toContain("search::score(1)");

    // 2. Hybrid _rank uses array::enumerate + <float> casts (never $p3f!) and array::group distinct
    await baseClient.chunk.findMany({
      distinct: ["fileId"],
      orderBy: {
        _rank: {
          by: [
            {
              embedding: {
                _distance: {
                  to: [1, 0, 0],
                  metric: "cosine",
                  approximate: true,
                },
              },
            },
            { _relevance: { fields: ["body"], search: "budget" } },
          ],
          weights: [2, 1],
          k: 60,
        },
      },
      select: { id: true, _score: true },
      take: 5,
    });
    const rankQ = captured[1]!.query;
    expect(rankQ).toContain("array::map($__rk_0, |$r, $idx|");
    expect(rankQ).not.toContain("array::enumerate");
    expect(rankQ).toContain("<float>");
    expect(rankQ).not.toMatch(INVALID_SURREAL_PARAM_RE);
    expect(rankQ).toContain(
      "array::sort::asc(array::group([[-_score, id]]))[0]"
    );
    expect(rankQ).toContain("_top[1] AS id, -_top[0] AS _score");

    // 3. Read-gated search keeps bare column on LHS of @ref@ with gate ANDed
    const gatedClient = baseClient.$extends(
      extension(
        "gate-body",
        rule({
          chunk: {
            read: {
              fields: {
                body: gate({ isPublic: true }),
              },
            },
          },
        })
      )
    );
    await gatedClient.chunk.findMany({
      where: { body: { search: "secret" } },
      select: { id: true },
    });
    const gatedQ = captured[2]!.query;
    expect(gatedQ).toContain("isPublic");
    expect(gatedQ).toContain("(body @0@");
    expect(gatedQ).not.toMatch(GATED_BLOCK_AT_RE);
  });

  it("handles SQLite FTS5 DDL regressions: WITHOUT ROWID on createTable, renameTable/renameColumn, and VIRTUAL generated addColumn", () => {
    const mig = new SQLite3MigrationDriver();
    expect(() =>
      mig.generateCreateTable(
        {
          type: "createTable",
          table: {
            name: "kv_new",
            columns: [
              { name: "k", type: "TEXT", nullable: false },
              { name: "v", type: "TEXT", nullable: false },
            ],
            primaryKey: {
              name: "kv_new_pkey",
              columns: ["k"],
              withoutRowid: true,
            },
            indexes: [
              {
                name: "kv_new_v_idx",
                columns: ["v"],
                unique: false,
                type: "fulltext",
              },
            ],
            foreignKeys: [],
            uniqueConstraints: [],
          },
        },
        { destination: "live" }
      )
    ).toThrow("WITHOUT ROWID");

    const ftsSnapshot = {
      tables: [
        {
          name: "docs",
          columns: [
            { name: "id", type: "TEXT", nullable: false },
            { name: "body", type: "TEXT", nullable: false },
          ],
          primaryKey: { name: "docs_pkey", columns: ["id"] },
          indexes: [
            {
              name: "docs_body_idx",
              columns: ["body"],
              unique: false,
              type: "fulltext" as const,
            },
          ],
          foreignKeys: [],
          uniqueConstraints: [],
        },
      ],
    };

    const renameTblSql = mig.generateRenameTable(
      { type: "renameTable", from: "docs", to: "articles" },
      { destination: "live", currentSchema: ftsSnapshot }
    );
    expect(Array.isArray(renameTblSql)).toBe(true);
    const renameTblArr = renameTblSql as readonly string[];
    expect(
      renameTblArr.some((stmt) => stmt.includes("DROP TABLE IF EXISTS"))
    ).toBe(true);
    expect(renameTblArr.some((stmt) => stmt.includes("RENAME TO"))).toBe(true);
    expect(
      renameTblArr.some((stmt) => stmt.includes("content='articles'"))
    ).toBe(true);

    const renameColSql = mig.generateRenameColumn(
      { type: "renameColumn", tableName: "docs", from: "body", to: "content" },
      { destination: "live", currentSchema: ftsSnapshot }
    );
    const renameColArr = Array.isArray(renameColSql)
      ? renameColSql
      : [renameColSql];
    expect(
      renameColArr.some((stmt) => stmt.includes("DROP TABLE IF EXISTS"))
    ).toBe(true);
    expect(
      renameColArr.some((stmt) =>
        stmt.includes('RENAME COLUMN "body" TO "content"')
      )
    ).toBe(true);
    expect(
      renameColArr.some((stmt) => stmt.includes('USING fts5("content"'))
    ).toBe(true);

    // VIRTUAL generated column add uses table recreation on SQLite
    const addVirtual = mig.generateAddColumn(
      {
        type: "addColumn",
        tableName: "docs",
        column: {
          name: "upper_body",
          type: "TEXT",
          nullable: true,
          generated: {
            stored: false,
            hash: "a".repeat(64),
            expression: "upper(body)",
          },
        },
      },
      { destination: "live", currentSchema: ftsSnapshot }
    );
    expect(Array.isArray(addVirtual)).toBe(true);
    expect(
      (addVirtual as readonly string[]).some((stmt) =>
        stmt.includes("CREATE TABLE")
      )
    ).toBe(true);
  });

  it("handles PG/MySQL generated column alters safely and splits tableRewrites accurately", () => {
    const pgMig = new PostgresMigrationDriver();
    const baseTable = {
      name: "articles",
      columns: [
        { name: "id", type: "text", nullable: false },
        { name: "title", type: "text", nullable: false },
        {
          name: "tsv",
          type: "tsvector",
          nullable: true,
          generated: {
            stored: true,
            hash: "1".repeat(64),
            expression: "to_tsvector('english', title)",
          },
        },
      ],
      primaryKey: { name: "articles_pkey", columns: ["id"] },
      indexes: [
        {
          name: "articles_tsv_idx",
          columns: ["tsv"],
          unique: false,
          type: "gin" as const,
        },
      ],
      foreignKeys: [],
      uniqueConstraints: [],
    };

    // 1. Expression change on PG uses DROP + ADD (not PG17-only SET EXPRESSION) AND recreates surviving index!
    const alteredExpr = pgMig.generateAlterColumn(
      {
        type: "alterColumn",
        tableName: "articles",
        columnName: "tsv",
        from: baseTable.columns[2]!,
        to: {
          ...baseTable.columns[2]!,
          generated: {
            stored: true,
            hash: "2".repeat(64),
            expression: "to_tsvector('simple', title)",
          },
        },
      },
      { destination: "artifact", currentSchema: { tables: [baseTable] } }
    );
    expect(alteredExpr.some((stmt) => stmt.includes("SET EXPRESSION"))).toBe(
      false
    );
    expect(alteredExpr.some((stmt) => stmt.includes('DROP COLUMN "tsv"'))).toBe(
      true
    );
    expect(alteredExpr.some((stmt) => stmt.includes('ADD COLUMN "tsv"'))).toBe(
      true
    );
    expect(
      alteredExpr.some((stmt) =>
        stmt.includes('CREATE INDEX "articles_tsv_idx"')
      )
    ).toBe(true);

    // 2. Converting STORED generated -> plain on PG emits DROP EXPRESSION (preserves data & indexes!)
    const droppedExpr = pgMig.generateAlterColumn(
      {
        type: "alterColumn",
        tableName: "articles",
        columnName: "tsv",
        from: baseTable.columns[2]!,
        to: { name: "tsv", type: "tsvector", nullable: true },
      },
      { destination: "artifact", currentSchema: { tables: [baseTable] } }
    );
    expect(droppedExpr.some((stmt) => stmt.includes("DROP EXPRESSION"))).toBe(
      true
    );
    expect(droppedExpr.some((stmt) => stmt.includes("DROP COLUMN"))).toBe(
      false
    );

    // 2b. Converting VIRTUAL generated -> plain on PG 18 MUST NOT emit DROP EXPRESSION (uses DROP + ADD + recreate index)
    const virtualCol = {
      name: "tsv",
      type: "tsvector",
      nullable: true,
      generated: {
        stored: false,
        hash: "1".repeat(64),
        expression: "to_tsvector('english', title)",
      },
    };
    const droppedVirtual = pgMig.generateAlterColumn(
      {
        type: "alterColumn",
        tableName: "articles",
        columnName: "tsv",
        from: virtualCol,
        to: { name: "tsv", type: "tsvector", nullable: true },
      },
      {
        destination: "artifact",
        currentSchema: {
          tables: [
            {
              ...baseTable,
              columns: [
                baseTable.columns[0]!,
                baseTable.columns[1]!,
                virtualCol,
              ],
            },
          ],
        },
      }
    );
    expect(
      droppedVirtual.some((stmt) => stmt.includes("DROP EXPRESSION"))
    ).toBe(false);
    expect(
      droppedVirtual.some((stmt) => stmt.includes('DROP COLUMN "tsv"'))
    ).toBe(true);
    expect(
      droppedVirtual.some((stmt) =>
        stmt.includes('CREATE INDEX "articles_tsv_idx"')
      )
    ).toBe(true);

    // 3. MySQL generated column alter drops composite surviving indexes BEFORE DROP COLUMN, then recreates them,
    //    and finalizeTable strips language on fulltext indexes
    const mysqlMig = new MySQLMigrationDriver();
    const mysqlGenTable = {
      name: "articles",
      columns: [
        { name: "id", type: "VARCHAR(191)", nullable: false },
        { name: "title", type: "VARCHAR(191)", nullable: false },
        {
          name: "slug",
          type: "VARCHAR(191)",
          nullable: true,
          generated: {
            stored: true,
            hash: "1".repeat(64),
            expression: "lower(title)",
          },
        },
      ],
      primaryKey: { name: "PRIMARY", columns: ["id"] },
      indexes: [
        {
          name: "articles_title_slug_idx",
          columns: ["title", "slug"],
          unique: false,
        },
      ],
      foreignKeys: [],
      uniqueConstraints: [],
    };
    const mysqlAltered = mysqlMig.generateAlterColumn(
      {
        type: "alterColumn",
        tableName: "articles",
        columnName: "slug",
        from: mysqlGenTable.columns[2]!,
        to: {
          ...mysqlGenTable.columns[2]!,
          generated: {
            stored: true,
            hash: "2".repeat(64),
            expression: "upper(title)",
          },
        },
      },
      { destination: "artifact", currentSchema: { tables: [mysqlGenTable] } }
    );
    const dropIdxPos = mysqlAltered.findIndex((stmt) =>
      stmt.includes("DROP INDEX")
    );
    const dropColPos = mysqlAltered.findIndex((stmt) =>
      stmt.includes("DROP COLUMN")
    );
    const addColPos = mysqlAltered.findIndex((stmt) =>
      stmt.includes("ADD COLUMN")
    );
    const createIdxPos = mysqlAltered.findIndex((stmt) =>
      stmt.includes("CREATE INDEX")
    );
    expect(dropIdxPos).toBeGreaterThanOrEqual(0);
    expect(dropColPos).toBeGreaterThan(dropIdxPos);
    expect(addColPos).toBeGreaterThan(dropColPos);
    expect(createIdxPos).toBeGreaterThan(addColPos);

    const mysqlFinalized = mysqlMig.finalizeTable({
      ...baseTable,
      columns: [
        { name: "id", type: "VARCHAR(191)", nullable: false },
        { name: "title", type: "TEXT", nullable: false },
      ],
      indexes: [
        {
          name: "articles_title_idx",
          columns: ["title"],
          unique: false,
          type: "fulltext",
          language: "english",
        },
      ],
    });
    expect(mysqlFinalized.indexes[0]!.language).toBeUndefined();

    // 4. tableRewrites flags STORED generated column but NOT VIRTUAL or IDENTITY
    const storedRewrite = tableRewrites([
      'ALTER TABLE "public"."t" ADD COLUMN "g" text GENERATED ALWAYS AS (lower("a")) STORED',
    ]);
    expect(storedRewrite).toHaveLength(1);
    expect(storedRewrite[0]!.operation).toContain("STORED generated column");

    const virtualNoRewrite = tableRewrites([
      'ALTER TABLE "public"."t" ADD COLUMN "g" text GENERATED ALWAYS AS (lower("a")) VIRTUAL',
    ]);
    expect(virtualNoRewrite).toHaveLength(0);

    const identityNoRewrite = tableRewrites([
      'ALTER TABLE "public"."t" ADD COLUMN "seq" integer GENERATED BY DEFAULT AS IDENTITY',
    ]);
    expect(identityNoRewrite).toHaveLength(0);
  });

  it("hardens fulltext engine escaping, options validation, introspection, and raw-index AM extraction", () => {
    // ParadeDB quoting & websearch edge cases
    const pdb = paradeDbFulltext();
    const pdbMatch = (query: string, mode: "plain" | "phrase" | "websearch") =>
      pdb.match({
        tableName: "docs",
        tableAlias: "q0",
        isView: false,
        columns: [
          {
            column: sql.raw('"q0"."body"'),
            fieldName: "body",
            columnName: "body",
            isPrecomputedTsvector: false,
          },
        ],
        query,
        mode,
      }).values[0];
    expect(pdbMatch("foo NOT bar", "plain")).toBe('"foo" AND "NOT" AND "bar"');
    expect(pdbMatch('OR budget -"dark matter" OR OR', "websearch")).toBe(
      '"budget" -"dark matter"'
    );
    expect(pdbMatch('""', "websearch")).toBe('""');
    expect(pdb.requiresBaseTableCtid).toBe(true);
    expect(pdb.migration.defaultLanguage).toBeUndefined();
    expect(
      pdb.migration.introspectIndex!({
        indexName: "idx",
        accessMethod: "bm25",
        columns: ["body"],
        indexDef:
          "CREATE INDEX idx ON docs USING bm25 (body) WITH (text_config='english')",
      })
    ).toBeUndefined();
    expect(
      pdb.migration.introspectIndex!({
        indexName: "idx",
        accessMethod: "bm25",
        columns: ["id", "body"],
        indexDef:
          "CREATE INDEX idx ON docs USING bm25 (id, body) WITH (key_field='id')",
      })
    ).toEqual({ columns: ["body"] });

    // TIN websearch OR boundary & empty quote
    expect(buildTinQuery('OR a OR OR b "" OR', "websearch")).toBe('"a" OR "b"');
    expect(buildTinQuery('""', "websearch")).toBe('""');

    // pg_textsearch options validation & ParadeDB non-collision & ::regclass
    expect(() => pgTextSearchFulltext({ k1: 0 })).toThrow("k1");
    expect(() => pgTextSearchFulltext({ k1: Number.NaN })).toThrow("k1");
    expect(() => pgTextSearchFulltext({ b: 1.5 })).toThrow("b");
    const pgTs = pgTextSearchFulltext();
    expect(
      pgTs.migration.introspectIndex!({
        indexName: "idx",
        accessMethod: "bm25",
        columns: ["id", "body"],
        indexDef:
          "CREATE INDEX idx ON docs USING bm25 (id, body) WITH (key_field='id')",
      })
    ).toBeUndefined();
    expect(
      pgTs.migration.introspectIndex!({
        indexName: "idx",
        accessMethod: "bm25",
        columns: ["My Body"],
        indexDef:
          "CREATE INDEX idx ON docs USING bm25 (\"My Body\") WITH (text_config='french')",
      })
    ).toEqual({ columns: ["My Body"], language: "french" });
    const pgTsSql = pgTs.match({
      tableName: "very_long_table_name_for_bm25_truncation_testing",
      tableAlias: "q0",
      isView: false,
      columns: [
        {
          column: sql.raw('"q0"."col"'),
          fieldName:
            "extremely_long_column_field_name_exceeding_sixty_three_bytes",
          columnName: "col",
          isPrecomputedTsvector: false,
        },
      ],
      query: "budget",
      mode: "plain",
    });
    const pgTsText = pgTsSql.strings.join("?");
    expect(pgTsText).toContain("::regclass");
    const regclassMatch = REGCLASS_LIT_RE.exec(pgTsText);
    expect(regclassMatch).not.toBeNull();
    expect(regclassMatch![1]!.length).toBeLessThanOrEqual(65);

    // Lakebase quoted identifier introspection + tsvector direct column finalizeTable parity (no language drift)
    const lb = lakebaseFulltext();
    expect(
      lb.migration.introspectIndex!({
        indexName: "idx",
        accessMethod: "lakebase_bm25",
        columns: [],
        indexDef:
          "CREATE INDEX idx ON docs USING lakebase_bm25 ((to_tsvector('english'::regconfig, COALESCE(\"My Body\", ''::text))))",
      })
    ).toEqual({ columns: ["My Body"], language: "english" });
    expect(
      lb.migration.introspectIndex!({
        indexName: "idx",
        accessMethod: "lakebase_bm25",
        columns: ["searchVec"],
        indexDef: 'CREATE INDEX idx ON docs USING lakebase_bm25 ("searchVec")',
      })
    ).toEqual({ columns: ["searchVec"] });
    const lbMigDriver = Object.assign(new PostgresMigrationDriver(), {
      executionDriver: { adapter: { fulltext: lb } },
    });
    const finalizedLb = lbMigDriver.finalizeTable({
      name: "docs",
      columns: [
        { name: "id", type: "text", nullable: false },
        { name: "searchVec", type: "tsvector", nullable: true },
      ],
      indexes: [
        {
          name: "docs_searchVec_idx",
          columns: ["searchVec"],
          unique: false,
          type: "fulltext",
          language: "english",
        },
      ],
      foreignKeys: [],
      uniqueConstraints: [],
    });
    expect(finalizedLb.indexes[0]).toEqual({
      name: "docs_searchVec_idx",
      columns: ["searchVec"],
      unique: false,
      type: "fulltext",
      language: undefined,
    });

    // tsvector multi-column, quoted identifier, and mixed-language rejection
    const tsv = tsvectorFulltext();
    expect(
      tsv.migration.introspectIndex!({
        indexName: "idx",
        accessMethod: "gin",
        columns: [],
        indexDef:
          "CREATE INDEX idx ON docs USING gin ((to_tsvector('english'::regconfig, COALESCE(\"Doc Title\", ''::text)) || to_tsvector('english'::regconfig, COALESCE(body, ''::text))))",
      })
    ).toEqual({ columns: ["Doc Title", "body"], language: "english" });
    expect(
      tsv.migration.introspectIndex!({
        indexName: "idx",
        accessMethod: "gin",
        columns: [],
        indexDef:
          "CREATE INDEX idx ON docs USING gin ((to_tsvector('english'::regconfig, COALESCE(title, ''::text)) || to_tsvector('french'::regconfig, COALESCE(body, ''::text))))",
      })
    ).toBeUndefined();

    // Lakebase websearch scoring strips `-excluded` terms so exclusions never boost BM25 score
    const lbWeb = lb.score({
      tableAlias: "q0",
      tableName: "docs",
      namespace: "public",
      indexName: "docs_body_idx",
      columns: [
        {
          column: sql.raw('"q0"."body"'),
          fieldName: "body",
          columnName: "body",
          isPrecomputedTsvector: false,
        },
      ],
      query: 'apple -draft -"internal note" OR pear',
      mode: "websearch",
      language: "english",
    });
    expect(lbWeb.orderExpr?.values).toEqual(["apple pear"]);
    expect(lbWeb.match?.values).toEqual([
      'apple -draft -"internal note" OR pear',
    ]);
    // Leading/trailing `OR` stays a literal search term (matches PG websearch_to_tsquery)
    const lbTrailingOr = lb.score({
      tableAlias: "q0",
      tableName: "docs",
      namespace: "public",
      indexName: "docs_body_idx",
      columns: [
        {
          column: sql.raw('"q0"."body"'),
          fieldName: "body",
          columnName: "body",
          isPrecomputedTsvector: false,
        },
      ],
      query: "apple OR",
      mode: "websearch",
      language: "simple",
    });
    expect(lbTrailingOr.orderExpr?.values).toEqual(["apple OR"]);

    // pg_textsearch introspects both bare `text_config=french` and quoted `text_config='pg_catalog.french'`
    expect(
      pgTs.migration.introspectIndex!({
        indexName: "idx",
        accessMethod: "bm25",
        columns: ["body"],
        indexDef:
          "CREATE INDEX idx ON public.docs USING bm25 (body) WITH (text_config=french)",
      })
    ).toEqual({ columns: ["body"], language: "french" });
    expect(
      pgTs.migration.introspectIndex!({
        indexName: "idx",
        accessMethod: "bm25",
        columns: ["body"],
        indexDef:
          "CREATE INDEX idx ON public.docs USING bm25 (body) WITH (text_config='pg_catalog.french')",
      })
    ).toEqual({ columns: ["body"], language: "french" });

    // Backslash + quote in explicit regclass index name uses E'...' escape string (safe under standard_conforming_strings=off)
    const injected = pgTs.match({
      tableAlias: "q0",
      tableName: "docs",
      indexName: "idx\\' ; DROP TABLE docs; --",
      columns: [
        {
          column: sql.raw('"q0"."body"'),
          fieldName: "body",
          columnName: "body",
          isPrecomputedTsvector: false,
        },
      ],
      query: "budget",
      mode: "plain",
    });
    expect(injected.strings.join("?")).toContain(
      `E'"idx\\\\'' ; DROP TABLE docs; --"'::regclass`
    );

    // Schema JSON serialize/parse preserves fulltext index language
    const ftModel = s
      .model({
        id: s.string().id(),
        body: s.string(),
      })
      .index(["body"], { type: "fulltext", language: "english" });
    const serialized = serializeSchema({ ftModel });
    expect(serialized.models.ftModel?.indexes?.[0]?.language).toBe("english");
    const restored = parseSchema(serialized);
    expect(restored.ftModel?.["~"].state.indexes[0]?.options.language).toBe(
      "english"
    );

    // MySQL fulltext escaping & AND semantics in websearch
    const mysql = new MySQLAdapter();
    const punctOnly = mysql.fulltext.match({
      tableName: "docs",
      tableAlias: "q0",
      isView: false,
      columns: [
        {
          column: sql.raw("`q0`.`body`"),
          fieldName: "body",
          columnName: "body",
          isPrecomputedTsvector: false,
        },
      ],
      query: "+-><()~*@",
      mode: "websearch",
    });
    expect(punctOnly.strings.join("")).toBe("(1 = 0)");

    const mysqlWeb = mysql.fulltext.match({
      tableName: "docs",
      tableAlias: "q0",
      isView: false,
      columns: [
        {
          column: sql.raw("`q0`.`body`"),
          fieldName: "body",
          columnName: "body",
          isPrecomputedTsvector: false,
        },
      ],
      query: 'budget forecast -"dark matter"',
      mode: "websearch",
    });
    expect(mysqlWeb.values[0]).toBe('+budget +forecast -"dark matter"');

    // raw-index CONCURRENTLY and IF NOT EXISTS
    expect(
      extractRawIndexAccessMethod(
        "CREATE INDEX CONCURRENTLY IF NOT EXISTS {name} ON {table} USING hnsw ({vec})"
      )
    ).toBe("hnsw");
  });

  it("refuses _rank in aggregate and nested relation orderBy, and excludes always-omitted fields from _relevance", async () => {
    const author = s.model({
      id: s.string().id(),
      posts: s.toMany(() => post),
    });
    const post = s.model({
      id: s.string().id(),
      authorId: s.string(),
      author: s
        .toOne(() => author)
        .fields("authorId")
        .references("id"),
      title: s.string(),
      secretHash: s.string().omit("always"),
    });

    const driver = new ScriptedDriver("postgresql");
    const client = createClient({ driver, schema: { author, post } });

    // _rank refused in aggregate
    await expect(
      client.post.aggregate({
        orderBy: { _rank: { by: [{ title: "asc" }] } } as never,
        _count: true,
      })
    ).rejects.toThrow("_rank");

    // _rank refused in nested relation include orderBy
    await expect(
      client.author.findMany({
        include: {
          posts: {
            orderBy: { _rank: { by: [{ title: "asc" }] } } as never,
          },
        },
      })
    ).rejects.toThrow("_rank");

    // Layer 1 omit("always") field refused in orderBy._relevance.fields
    await expect(
      client.post.findMany({
        orderBy: {
          _relevance: { fields: ["secretHash" as never], search: "abc" },
        },
      })
    ).rejects.toThrow();
  });
});
