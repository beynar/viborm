import { MySQLAdapter } from "@adapters/databases/mysql/mysql-adapter";
import { lakebaseFulltext } from "@adapters/databases/postgres/fulltext/lakebase";
import {
  buildTinQuery,
  tinFulltext,
} from "@adapters/databases/postgres/fulltext/tin";
import { tsvectorFulltext } from "@adapters/databases/postgres/fulltext/tsvector";
import { MySQLMigrationDriver } from "@migrations/drivers/mysql";
import { PostgresMigrationDriver } from "@migrations/drivers/postgres";
import { SQLite3MigrationDriver } from "@migrations/drivers/sqlite";
import {
  formatGeneratedColumnMarker,
  generatedColumnHash,
  parseGeneratedColumnMarker,
} from "@migrations/generated-column";
import { tableRewrites } from "@migrations/runtime-dispatch";
import { serializeModels } from "@migrations/serializer";
import {
  encodeSnapshot,
  parseSnapshotDocument,
} from "@migrations/v1-parse-snapshot";
import { PG, s } from "@schema";
import { validateSchema } from "@schema/validation";
import { sql } from "@sql";
import { describe, expect, it } from "vitest";

const SELF_REF_RE = /cannot reference itself/i;
const UNKNOWN_SCALAR_RE = /unknown scalar/i;
const CTID_RE = /ctid/i;

describe("Phase 2: generated columns, F010 & full-text engines (unit)", () => {
  it("tracks {field} column renames in .generated() and round-trips through v1 snapshot parser", () => {
    const doc = s.model({
      id: s.string().id(),
      title: s.string().map("doc_title"),
      body: s.string().map("doc_body"),
      searchVec: s
        .string(PG.STRING.TSVECTOR)
        .generated(
          "setweight(to_tsvector('french', coalesce({title}, '')), 'A') || setweight(to_tsvector('french', coalesce({body}, '')), 'B')",
          { stored: true }
        )
        .omit("default"),
    });

    const pgDriver = new PostgresMigrationDriver();
    const snapshot = serializeModels({ doc }, { migrationDriver: pgDriver });
    const col = snapshot.tables[0]!.columns.find(
      (c) => c.name === "searchVec"
    )!;
    expect(col.generated).toBeDefined();
    expect(col.generated!.stored).toBe(true);
    expect(col.generated!.expression).toContain('"doc_title"');
    expect(col.generated!.expression).toContain('"doc_body"');
    expect(col.default).toBeUndefined();

    const encoded = encodeSnapshot(snapshot);
    const parsed = parseSnapshotDocument(encoded.bytes, encoded.snapshotHash);
    expect(
      parsed.tables[0]!.columns.find((c) => c.name === "searchVec")!.generated
    ).toEqual(col.generated);

    const createStmts = pgDriver.generateCreateTable(
      { type: "createTable", table: snapshot.tables[0]! },
      { destination: "live" }
    );
    expect(createStmts[0]).toContain("GENERATED ALWAYS AS (");
    expect(createStmts[0]).toContain("STORED");
    expect(createStmts.some((st) => st.includes("COMMENT ON COLUMN"))).toBe(
      true
    );
    expect(
      createStmts.some((st) =>
        st.includes(formatGeneratedColumnMarker(col.generated!))
      )
    ).toBe(true);
  });

  it("emits MySQL and SQLite generated column DDL with markers", () => {
    const item = s.model({
      id: s.string().id(),
      first: s.string(),
      last: s.string(),
      fullName: s.string().generated(
        {
          pg: "{first} || ' ' || {last}",
          mysql: "CONCAT({first}, ' ', {last})",
          sqlite: "{first} || ' ' || {last}",
        },
        { stored: false }
      ),
    });

    const mysqlDriver = new MySQLMigrationDriver();
    const mysqlSnap = serializeModels(
      { item },
      { migrationDriver: mysqlDriver }
    );
    const mysqlSql = mysqlDriver.generateCreateTable(
      { type: "createTable", table: mysqlSnap.tables[0]! },
      { destination: "live" }
    )[0]!;
    expect(mysqlSql).toContain(
      "GENERATED ALWAYS AS (CONCAT(`first`, ' ', `last`)) VIRTUAL"
    );
    expect(mysqlSql).toContain("viborm:gen:virtual:");

    const sqliteDriver = new SQLite3MigrationDriver();
    const sqliteSnap = serializeModels(
      { item },
      { migrationDriver: sqliteDriver }
    );
    const sqliteSql = sqliteDriver.generateCreateTable(
      { type: "createTable", table: sqliteSnap.tables[0]! },
      { destination: "live" }
    )[0]!;
    expect(sqliteSql).toContain(
      `GENERATED ALWAYS AS ("first" || ' ' || "last") VIRTUAL`
    );
    expect(sqliteSql).toContain("/* viborm:gen:virtual:");
    expect(parseGeneratedColumnMarker(sqliteSql)?.stored).toBe(false);
  });

  it("classifies ADD COLUMN ... GENERATED and ALTER COLUMN ... SET EXPRESSION as table rewrites", () => {
    const addRewrites = tableRewrites([
      `ALTER TABLE "public"."docs" ADD COLUMN "search_vec" tsvector GENERATED ALWAYS AS (to_tsvector('simple', "body")) STORED NOT NULL`,
    ]);
    expect(addRewrites).toHaveLength(1);

    const setExprRewrites = tableRewrites([
      `ALTER TABLE "public"."docs" ALTER COLUMN "search_vec" SET EXPRESSION AS (to_tsvector('french', "body"))`,
    ]);
    expect(setExprRewrites).toHaveLength(1);
    expect(setExprRewrites[0]!.operation).toContain(
      "generated column expression"
    );
  });

  it("refuses invalid .generated() combinations and self/chained references", () => {
    expect(() => s.string().default("x").generated("upper({a})")).toThrow();
    expect(() => s.string().generated("upper({a})").default("x")).toThrow();
    expect(() => s.string().id().generated("upper({a})")).toThrow();

    const selfRef = s.model({
      id: s.string().id(),
      a: s.string().generated("upper({a})"),
    });
    expect(() =>
      serializeModels(
        { selfRef },
        { migrationDriver: new PostgresMigrationDriver() }
      )
    ).toThrow(SELF_REF_RE);

    const unknownRef = s.model({
      id: s.string().id(),
      a: s.string().generated("upper({missing})"),
    });
    expect(() =>
      serializeModels(
        { unknownRef },
        { migrationDriver: new PostgresMigrationDriver() }
      )
    ).toThrow(UNKNOWN_SCALAR_RE);
  });

  it("reserves _score and _relevance under F010", () => {
    const bad = s.model({
      id: s.string().id(),
      // @ts-expect-error _score is reserved (F010)
      _score: s.number(),
      // @ts-expect-error _relevance is reserved (F010)
      _relevance: s.number(),
    });
    const res = validateSchema({ bad });
    expect(res.valid).toBe(false);
    expect(
      res.errors.some((e) => e.code === "F010" && e.field === "_score")
    ).toBe(true);
    expect(
      res.errors.some((e) => e.code === "F010" && e.field === "_relevance")
    ).toBe(true);
  });

  it("escapes hostile user input safely in PlanetScale TIN (TINQL), refuses views, and formats DDL", () => {
    expect(buildTinQuery('C++ (budget:2025) NOT "foo"*', "plain")).toBe(
      '"C++" "(budget:2025)" "NOT" "\\"foo\\"*"'
    );
    expect(buildTinQuery('exact "phrase" match', "phrase")).toBe(
      '"exact \\"phrase\\" match"'
    );
    expect(buildTinQuery('"budget q4" OR invoice -draft', "websearch")).toBe(
      '"budget q4" OR "invoice" -"draft"'
    );

    const tin = tinFulltext();
    const matchSql = tin.match({
      tableAlias: "t0",
      tableName: "docs",
      columns: [
        {
          column: sql.raw('"t0"."snippet"'),
          columnName: "snippet",
          fieldName: "snippet",
          isPrecomputedTsvector: false,
        },
      ],
      query: "budget q4",
      mode: "plain",
    });
    expect(matchSql.strings.join("?")).toContain("==>");
    expect(matchSql.values).toEqual(['"budget" "q4"']);

    const score = tin.score({
      tableAlias: "t0",
      tableName: "docs",
      columns: [
        {
          column: sql.raw('"t0"."snippet"'),
          columnName: "snippet",
          fieldName: "snippet",
          isPrecomputedTsvector: false,
        },
      ],
      query: "budget",
      mode: "plain",
    });
    expect(score.direction).toBe("desc");
    expect(score.expr.strings.join("")).toContain('tin.score("t0"."ctid")');

    expect(() =>
      tin.score({
        tableAlias: "t0",
        tableName: "docs_view",
        isView: true,
        columns: [
          {
            column: sql.raw('"t0"."snippet"'),
            columnName: "snippet",
            fieldName: "snippet",
            isPrecomputedTsvector: false,
          },
        ],
        query: "budget",
        mode: "plain",
      })
    ).toThrow(CTID_RE);

    const ddl = tin.migration.createIndex({
      tableRef: '"public"."docs"',
      indexName: "docs_snippet_idx",
      columns: ["snippet"],
      columnIsTsvector: [false],
      quoteIdentifier: (id) => `"${id}"`,
      escapeValue: (v) => `'${v}'`,
    });
    expect(ddl).toBe(
      'CREATE INDEX "docs_snippet_idx" ON "public"."docs" USING tin ("snippet")'
    );
  });

  it("passes tsvector to Lakebase to_bm25query, orders by raw <@> ASC for index scan, and negates only in SELECT expr", () => {
    const lakebase = lakebaseFulltext({ defaultLanguage: "english" });
    const score = lakebase.score({
      tableAlias: "t0",
      tableName: "docs",
      namespace: "public",
      indexName: "docs_body_idx",
      columns: [
        {
          column: sql.raw('"t0"."body"'),
          columnName: "body",
          fieldName: "body",
          isPrecomputedTsvector: false,
        },
      ],
      query: "neural search",
      mode: "plain",
    });
    const exprSql = score.expr.strings.join("?");
    const orderSql = score.orderExpr?.strings.join("?") ?? "";
    const matchSql = score.match?.strings.join("?") ?? "";
    expect(score.direction).toBe("desc");
    expect(score.orderDirection).toBe("asc");
    // to_bm25query MUST receive a tsvector (NOT plainto_tsquery) and a constant regclass literal!
    expect(orderSql).toContain(
      `to_bm25query(to_tsvector('english'::regconfig, ?), '"public"."docs_body_idx"'::regclass)`
    );
    expect(orderSql).not.toContain("plainto_tsquery");
    expect(orderSql).not.toContain("-(");
    // Projected _relevance negates the distance for higher-is-better
    expect(exprSql).toContain("-(");
    expect(exprSql).toContain("<@>");
    // Match filter preserves plain/phrase/websearch semantics via @@
    expect(matchSql).toContain("@@ plainto_tsquery('english'::regconfig, ?)");

    const ddl = lakebase.migration.createIndex({
      tableRef: '"public"."docs"',
      indexName: "docs_body_idx",
      columns: ["body"],
      columnIsTsvector: [false],
      language: "english",
      quoteIdentifier: (id) => `"${id}"`,
      escapeValue: (v) => `'${v}'`,
    });
    expect(ddl).toContain("USING lakebase_bm25");
  });

  it("generates MySQL FULLTEXT MATCH ... AGAINST queries for plain, phrase, and websearch modes", () => {
    const mysql = new MySQLAdapter();
    const cols = [
      {
        column: sql.raw("`t0`.`title`"),
        columnName: "title",
        fieldName: "title",
        isPrecomputedTsvector: false,
      },
      {
        column: sql.raw("`t0`.`body`"),
        columnName: "body",
        fieldName: "body",
        isPrecomputedTsvector: false,
      },
    ];
    const plain = mysql.fulltext.score({
      tableAlias: "t0",
      tableName: "docs",
      columns: cols,
      query: "budget report",
      mode: "plain",
    });
    expect(plain.expr.strings.join("?")).toBe(
      "MATCH (`t0`.`title`, `t0`.`body`) AGAINST (? IN NATURAL LANGUAGE MODE)"
    );
    expect(plain.direction).toBe("desc");

    const phrase = mysql.fulltext.match({
      tableAlias: "t0",
      tableName: "docs",
      columns: cols,
      query: "quarterly budget",
      mode: "phrase",
    });
    expect(phrase.strings.join("?")).toContain("IN BOOLEAN MODE");
    expect(phrase.values).toEqual(['"quarterly budget"']);

    const tsv = tsvectorFulltext();
    expect(tsv.migration.accessMethod).toBe("gin");
    expect(generatedColumnHash("a + b", true)).not.toBe(
      generatedColumnHash("a + b", false)
    );
  });
});
