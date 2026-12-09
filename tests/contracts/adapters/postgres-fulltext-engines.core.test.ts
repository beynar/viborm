import { lakebaseFulltext } from "@adapters/databases/postgres/fulltext/lakebase";
import { paradeDbFulltext } from "@adapters/databases/postgres/fulltext/paradedb";
import { pgTextSearchFulltext } from "@adapters/databases/postgres/fulltext/pg-textsearch";
import {
  buildTinQuery,
  tinFulltext,
} from "@adapters/databases/postgres/fulltext/tin";
import { tsvectorFulltext } from "@adapters/databases/postgres/fulltext/tsvector";
import {
  assertPgTextConfig,
  pgColumnTsVector,
  pgRegclassLiteral,
  pgTsQuery,
} from "@adapters/databases/postgres/fulltext/tsvector-helpers";
import { FeatureNotSupportedError, QueryError } from "@errors";
import { sql } from "@sql";
import { describe, expect, it } from "vitest";

const render = (fragment: { toStatement(): string }) => fragment.toStatement();

const baseMigCtx = {
  indexName: "docs_body_idx",
  tableRef: '"docs"',
  columns: ["body"] as readonly string[],
  columnIsTsvector: [false] as readonly boolean[],
  quoteIdentifier: (id: string) => `"${id.replaceAll('"', '""')}"`,
  escapeValue: (val: string) => `'${val.replaceAll("'", "''")}'`,
};

const col = (fieldName: string, isPrecomputedTsvector = false) => ({
  fieldName,
  columnName: fieldName,
  column: sql.raw(`"q0"."${fieldName}"`),
  isPrecomputedTsvector,
});

describe("PostgreSQL fulltext helpers", () => {
  it("renders regclass literals safely and validates regconfig names", () => {
    expect(render(pgRegclassLiteral(undefined, "idx"))).toBe(
      "'\"idx\"'::regclass"
    );
    expect(render(pgRegclassLiteral("app", "idx"))).toBe(
      '\'"app"."idx"\'::regclass'
    );
    expect(render(pgRegclassLiteral(undefined, "a\\b'c"))).toBe(
      "E'\"a\\\\b''c\"'::regclass"
    );
    expect(() => pgRegclassLiteral(undefined, "bad\0idx")).toThrow(QueryError);

    expect(assertPgTextConfig("english")).toBe("english");
    expect(assertPgTextConfig("pg_catalog.simple")).toBe("pg_catalog.simple");
    expect(() => assertPgTextConfig("english; DROP TABLE x")).toThrow(
      QueryError
    );

    expect(render(pgTsQuery("hello", "plain", "english"))).toBe(
      "plainto_tsquery('english'::regconfig, ?)"
    );
    expect(render(pgTsQuery("hello", "phrase", "english"))).toBe(
      "phraseto_tsquery('english'::regconfig, ?)"
    );
    expect(render(pgTsQuery("hello", "websearch", "english"))).toBe(
      "websearch_to_tsquery('english'::regconfig, ?)"
    );

    expect(render(pgColumnTsVector(col("tsv", true), "english"))).toBe(
      '"q0"."tsv"'
    );
    expect(render(pgColumnTsVector(col("body", false), "english"))).toContain(
      "to_tsvector('english'::regconfig"
    );
  });
});

describe("tsvectorFulltext engine", () => {
  it("builds match, score, createIndex, and introspects GIN expressions", () => {
    const engine = tsvectorFulltext({ defaultLanguage: "english" });
    expect(
      render(
        engine.match({
          tableName: "docs",
          tableAlias: "q0",
          columns: [col("body")],
          query: "hello",
          mode: "plain",
        })
      )
    ).toContain("@@");

    const multiScore = engine.score({
      tableName: "docs",
      tableAlias: "q0",
      columns: [col("title"), col("tsv", true)],
      query: "hello",
      mode: "websearch",
      language: "french",
    });
    expect(render(multiScore.expr)).toContain("ts_rank_cd");
    expect(render(multiScore.match!)).toContain("||");

    // createIndex single text, single tsvector, multi mixed + where
    expect(engine.migration.createIndex(baseMigCtx)).toContain(
      "USING gin ((to_tsvector('english'::regconfig"
    );
    expect(
      engine.migration.createIndex({
        ...baseMigCtx,
        columnIsTsvector: [true],
        where: '"active" = true',
      })
    ).toContain('USING gin ("body") WHERE "active" = true');
    expect(
      engine.migration.createIndex({
        ...baseMigCtx,
        columns: ["title", "tsv"],
        columnIsTsvector: [false, true],
        language: "simple",
      })
    ).toContain("||");

    // introspectIndex: wrong method, missing def, no USING gin, unclosed parens
    expect(
      engine.migration.introspectIndex!({
        indexName: "i",
        columns: [],
        accessMethod: "btree",
        indexDef: "CREATE INDEX i ON t (a)",
      })
    ).toBeUndefined();
    expect(
      engine.migration.introspectIndex!({
        indexName: "i",
        columns: [],
        accessMethod: "gin",
        indexDef: undefined,
      })
    ).toBeUndefined();
    expect(
      engine.migration.introspectIndex!({
        indexName: "i",
        columns: [],
        accessMethod: "gin",
        indexDef: "CREATE INDEX i ON t (a)",
      })
    ).toBeUndefined();
    expect(
      engine.migration.introspectIndex!({
        indexName: "i",
        columns: [],
        accessMethod: "gin",
        indexDef: "CREATE INDEX i ON t USING gin (unclosed",
      })
    ).toBeUndefined();
    // Balanced non-wrapping parens + single/double escaped quotes + 3-way nested concat + bare column
    expect(
      engine.migration.introspectIndex!({
        indexName: "i",
        columns: [],
        accessMethod: "gin",
        indexDef:
          "CREATE INDEX i ON t USING gin ((((to_tsvector('english'::regconfig, COALESCE(\"a\"\"b\", '')) || to_tsvector('english'::regconfig, COALESCE(body, ''))) || \"tsv\")))",
      })
    ).toEqual({ columns: ['a"b', "body", "tsv"], language: "english" });
    // Multiple terms without outer parens wrapping whole: `(a) || (b)`
    expect(
      engine.migration.introspectIndex!({
        indexName: "i",
        columns: [],
        accessMethod: "gin",
        indexDef:
          "CREATE INDEX i ON t USING gin ((to_tsvector('english'::regconfig, COALESCE(\"a\", ''))) || (to_tsvector('english'::regconfig, COALESCE(\"b\", ''))))",
      })
    ).toEqual({ columns: ["a", "b"], language: "english" });
    // Mismatched languages, non-tsvector term, bare-only (no to_tsvector)
    expect(
      engine.migration.introspectIndex!({
        indexName: "i",
        columns: [],
        accessMethod: "gin",
        indexDef:
          "CREATE INDEX i ON t USING gin ((to_tsvector('english'::regconfig, a) || to_tsvector('french'::regconfig, b)))",
      })
    ).toBeUndefined();
    expect(
      engine.migration.introspectIndex!({
        indexName: "i",
        columns: [],
        accessMethod: "gin",
        indexDef: "CREATE INDEX i ON t USING gin (lower(body))",
      })
    ).toBeUndefined();
    expect(
      engine.migration.introspectIndex!({
        indexName: "i",
        columns: [],
        accessMethod: "gin",
        indexDef: 'CREATE INDEX i ON t USING gin ("body")',
      })
    ).toBeUndefined();
  });
});

describe("lakebaseFulltext engine", () => {
  it("builds match, score, websearch positive extraction, DDL, and introspection", () => {
    const engine = lakebaseFulltext();
    expect(
      render(
        engine.match({
          tableName: "docs",
          tableAlias: "q0",
          columns: [col("body")],
          query: "hello",
          mode: "plain",
        })
      )
    ).toContain("@@");
    expect(
      render(
        engine.match({
          tableName: "docs",
          tableAlias: "q0",
          columns: [col("title"), col("body")],
          query: "hello",
          mode: "plain",
        })
      )
    ).toContain("||");

    expect(() =>
      engine.score({
        tableName: "docs",
        tableAlias: "q0",
        columns: [col("title"), col("body")],
        query: "hello",
        mode: "plain",
      })
    ).toThrow(QueryError);

    const webScore = engine.score({
      tableName: "docs",
      tableAlias: "q0",
      columns: [col("body")],
      query: 'OR "good phrase" -excluded -"" OR "" "ok" OR',
      mode: "websearch",
      indexName: "custom_idx",
      namespace: "app",
    });
    expect(render(webScore.expr)).toContain("<@>");
    const blankWebScore = engine.score({
      tableName: "docs",
      tableAlias: "q0",
      columns: [col("body")],
      query: "   ",
      mode: "websearch",
    });
    expect(render(blankWebScore.expr)).toContain("to_bm25query");
    const plainScore = engine.score({
      tableName: "docs",
      tableAlias: "q0",
      columns: [col("body")],
      query: "plain text",
      mode: "plain",
    });
    expect(render(plainScore.expr)).toContain("to_bm25query");

    expect(() =>
      engine.migration.createIndex({ ...baseMigCtx, columns: ["a", "b"] })
    ).toThrow(QueryError);
    expect(engine.migration.createIndex(baseMigCtx)).toContain(
      "USING lakebase_bm25"
    );
    expect(
      engine.migration.createIndex({
        ...baseMigCtx,
        columnIsTsvector: [true],
        where: '"ok" = true',
      })
    ).toContain('USING lakebase_bm25 ("body") WHERE "ok" = true');

    expect(
      engine.migration.introspectIndex!({
        indexName: "i",
        columns: ["body"],
        accessMethod: "gin",
        indexDef: "x",
      })
    ).toBeUndefined();
    expect(
      engine.migration.introspectIndex!({
        indexName: "i",
        columns: ["body"],
        accessMethod: "lakebase_bm25",
        indexDef: undefined,
      })
    ).toBeUndefined();
    expect(
      engine.migration.introspectIndex!({
        indexName: "i",
        columns: ["body"],
        accessMethod: "lakebase_bm25",
        indexDef:
          "CREATE INDEX i ON t USING lakebase_bm25 ((to_tsvector('english'::regconfig, COALESCE(\"my\"\"col\", ''))))",
      })
    ).toEqual({ columns: ['my"col'], language: "english" });
    expect(
      engine.migration.introspectIndex!({
        indexName: "i",
        columns: ["body"],
        accessMethod: "lakebase_bm25",
        indexDef:
          "CREATE INDEX i ON t USING lakebase_bm25 ((to_tsvector('english'::regconfig, body)))",
      })
    ).toEqual({ columns: ["body"], language: "english" });
    expect(
      engine.migration.introspectIndex!({
        indexName: "i",
        columns: ["tsv"],
        accessMethod: "lakebase_bm25",
        indexDef: 'CREATE INDEX i ON t USING lakebase_bm25 ("tsv")',
      })
    ).toEqual({ columns: ["tsv"] });
    expect(
      engine.migration.introspectIndex!({
        indexName: "i",
        columns: ["a", "b"],
        accessMethod: "lakebase_bm25",
        indexDef: "CREATE INDEX i ON t USING lakebase_bm25 (a, b)",
      })
    ).toBeUndefined();
  });
});

describe("paradeDbFulltext engine", () => {
  it("builds match, score, websearch/phrase/plain queries, DDL, and introspection", () => {
    const engine = paradeDbFulltext({ keyField: "id" });
    for (const [query, mode] of [
      ["   ", "plain"],
      ["hello world", "plain"],
      ['exact "phrase"', "phrase"],
      ['OR "a b" OR -bad -"" "" OR', "websearch"],
      ["OR", "websearch"],
      ["foo OR", "websearch"],
    ] as const) {
      expect(
        render(
          engine.match({
            tableName: "docs",
            tableAlias: "q0",
            columns: [col("body")],
            query,
            mode,
          })
        )
      ).toContain("@@@");
    }
    expect(
      render(
        engine.match({
          tableName: "docs",
          tableAlias: "q0",
          columns: [col("title"), col("body")],
          query: "hello",
          mode: "plain",
        })
      )
    ).toContain(" OR ");

    expect(() =>
      engine.score({
        tableName: "v_docs",
        tableAlias: "q0",
        columns: [col("body")],
        query: "hello",
        mode: "plain",
        isView: true,
      })
    ).toThrow(FeatureNotSupportedError);
    expect(
      render(
        engine.score({
          tableName: "docs",
          tableAlias: "q0",
          columns: [col("body")],
          query: "hello",
          mode: "plain",
        }).expr
      )
    ).toContain('paradedb.score("q0"."id")');

    expect(() =>
      engine.migration.createIndex({ ...baseMigCtx, columns: [] })
    ).toThrow(QueryError);
    expect(engine.migration.createIndex(baseMigCtx)).toContain(
      'USING bm25 ("id", "body")'
    );
    expect(
      engine.migration.createIndex({
        ...baseMigCtx,
        columns: ["id", "body"],
        where: '"ok" = true',
      })
    ).toContain('USING bm25 ("id", "body") WITH (key_field=\'id\') WHERE');

    expect(
      engine.migration.introspectIndex!({
        indexName: "i",
        columns: ["id", "body"],
        accessMethod: "gin",
        indexDef: "key_field='id'",
      })
    ).toBeUndefined();
    expect(
      engine.migration.introspectIndex!({
        indexName: "i",
        columns: ["id", "body"],
        accessMethod: "bm25",
        indexDef: "CREATE INDEX i ON t USING bm25 (body)",
      })
    ).toBeUndefined();
    expect(
      engine.migration.introspectIndex!({
        indexName: "i",
        columns: ["id", "body"],
        accessMethod: "bm25",
        indexDef:
          "CREATE INDEX i ON t USING bm25 (id, body) WITH (key_field='id')",
      })
    ).toEqual({ columns: ["body"] });
    expect(
      engine.migration.introspectIndex!({
        indexName: "i",
        columns: ["id"],
        accessMethod: "bm25",
        indexDef: "CREATE INDEX i ON t USING bm25 (id) WITH (key_field='id')",
      })
    ).toEqual({ columns: ["id"] });
  });
});

describe("pgTextSearchFulltext engine", () => {
  it("validates BM25 options and builds match, score, DDL, and introspection", () => {
    expect(() => pgTextSearchFulltext({ k1: 0 })).toThrow(QueryError);
    expect(() => pgTextSearchFulltext({ b: -0.1 })).toThrow(QueryError);
    expect(() => pgTextSearchFulltext({ b: 1.5 })).toThrow(QueryError);

    const engine = pgTextSearchFulltext({
      defaultLanguage: "english",
      k1: 1.2,
      b: 0.75,
    });
    expect(() =>
      engine.match({
        tableName: "docs",
        tableAlias: "q0",
        columns: [col("title"), col("body")],
        query: "hello",
        mode: "plain",
      })
    ).toThrow(QueryError);
    expect(() =>
      engine.score({
        tableName: "docs",
        tableAlias: "q0",
        columns: [col("title"), col("body")],
        query: "hello",
        mode: "plain",
      })
    ).toThrow(QueryError);

    for (const [query, mode] of [
      ["  ", "plain"],
      ['hello "world"', "phrase"],
      ["hello", "websearch"],
    ] as const) {
      expect(
        render(
          engine.match({
            tableName: "docs",
            tableAlias: "q0",
            columns: [col("body")],
            query,
            mode,
          })
        )
      ).toContain("to_bm25query");
    }
    expect(
      render(
        engine.score({
          tableName: "docs",
          tableAlias: "q0",
          columns: [col("body")],
          query: "hello",
          mode: "plain",
          indexName: "idx",
          namespace: "public",
        }).expr
      )
    ).toContain("<@>");

    expect(() =>
      engine.migration.createIndex({ ...baseMigCtx, columns: ["a", "b"] })
    ).toThrow(QueryError);
    expect(
      engine.migration.createIndex({ ...baseMigCtx, where: '"ok" = true' })
    ).toContain("k1=1.2, b=0.75) WHERE");

    expect(
      engine.migration.introspectIndex!({
        indexName: "i",
        columns: ["body"],
        accessMethod: "gin",
        indexDef: "x",
      })
    ).toBeUndefined();
    expect(
      engine.migration.introspectIndex!({
        indexName: "i",
        columns: ["body"],
        accessMethod: "bm25",
        indexDef: undefined,
      })
    ).toBeUndefined();
    expect(
      engine.migration.introspectIndex!({
        indexName: "i",
        columns: ["body"],
        accessMethod: "bm25",
        indexDef:
          "CREATE INDEX i ON t USING bm25 (id, body) WITH (key_field='id')",
      })
    ).toBeUndefined();
    expect(
      engine.migration.introspectIndex!({
        indexName: "i",
        columns: ["body"],
        accessMethod: "bm25",
        indexDef:
          'CREATE INDEX i ON t USING bm25 ("my""col") WITH (text_config=\'pg_catalog.english\')',
      })
    ).toEqual({ columns: ['my"col'], language: "english" });
    expect(
      engine.migration.introspectIndex!({
        indexName: "i",
        columns: ["body"],
        accessMethod: "bm25",
        indexDef:
          "CREATE INDEX i ON t USING bm25 (body) WITH (text_config=french)",
      })
    ).toEqual({ columns: ["body"], language: "french" });
    expect(
      engine.migration.introspectIndex!({
        indexName: "i",
        columns: ["body"],
        accessMethod: "bm25",
        indexDef: "CREATE INDEX i ON t USING bm25 (body)",
      })
    ).toEqual({ columns: ["body"] });
    expect(
      engine.migration.introspectIndex!({
        indexName: "i",
        columns: ["body"],
        accessMethod: "bm25",
        indexDef: "CREATE INDEX i ON t USING bm25 ((lower(body)))",
      })
    ).toEqual({ columns: ["body"] });
    expect(
      engine.migration.introspectIndex!({
        indexName: "i",
        columns: ["a", "b"],
        accessMethod: "bm25",
        indexDef: "CREATE INDEX i ON t USING bm25 (a, b)",
      })
    ).toBeUndefined();
  });
});

describe("tinFulltext engine", () => {
  it("translates queries to TINQL and builds match, score, DDL, and introspection", () => {
    expect(buildTinQuery("   ", "plain")).toBe('""');
    expect(buildTinQuery('a "b" \\c', "phrase")).toBe('"a \\"b\\" \\\\c"');
    expect(buildTinQuery("alpha beta", "plain")).toBe('"alpha" "beta"');
    expect(buildTinQuery('OR "a b" OR -bad -"" "" OR', "websearch")).toBe(
      '"a b" OR -"bad"'
    );
    expect(buildTinQuery("OR", "websearch")).toBe('""');
    expect(buildTinQuery("foo OR", "websearch")).toBe('"foo"');

    const engine = tinFulltext();
    expect(
      render(
        engine.match({
          tableName: "docs",
          tableAlias: "q0",
          columns: [col("body")],
          query: "hello",
          mode: "plain",
        })
      )
    ).toContain("==>");
    expect(
      render(
        engine.match({
          tableName: "docs",
          tableAlias: "q0",
          columns: [col("title"), col("body")],
          query: "hello",
          mode: "plain",
        })
      )
    ).toContain(" OR ");

    expect(() =>
      engine.score({
        tableName: "v_docs",
        tableAlias: "q0",
        columns: [col("body")],
        query: "hello",
        mode: "plain",
        isView: true,
      })
    ).toThrow(FeatureNotSupportedError);
    expect(
      render(
        engine.score({
          tableName: "docs",
          tableAlias: "q0",
          columns: [col("body")],
          query: "hello",
          mode: "plain",
        }).expr
      )
    ).toContain('tin.score("q0"."ctid")');
    expect(
      render(
        engine.score({
          tableName: "docs",
          tableAlias: "q0",
          columns: [col("title"), col("body")],
          query: "hello",
          mode: "plain",
        }).match!
      )
    ).toContain(" OR ");

    expect(() =>
      engine.migration.createIndex({ ...baseMigCtx, columns: ["a", "b"] })
    ).toThrow(QueryError);
    expect(
      engine.migration.createIndex({ ...baseMigCtx, where: '"ok" = true' })
    ).toContain('USING tin ("body") WHERE "ok" = true');
    expect(engine.migration.createIndex(baseMigCtx)).toBe(
      'CREATE INDEX "docs_body_idx" ON "docs" USING tin ("body")'
    );

    expect(
      engine.migration.introspectIndex!({
        indexName: "i",
        columns: ["body"],
        accessMethod: "gin",
      })
    ).toBeUndefined();
    expect(
      engine.migration.introspectIndex!({
        indexName: "i",
        columns: ["a", "b"],
        accessMethod: "tin",
      })
    ).toBeUndefined();
    expect(
      engine.migration.introspectIndex!({
        indexName: "i",
        columns: ["body"],
        accessMethod: "tin",
      })
    ).toEqual({ columns: ["body"] });

    // Trailing OR after skipped empty quoted token
    expect(
      engine.match({
        tableName: "docs",
        tableAlias: "q0",
        columns: [col("body")],
        query: 'alpha OR ""',
        mode: "websearch",
      }).values
    ).toEqual(['"alpha"']);
  });

  it("covers remaining edge branches across ParadeDB, pg_textsearch, and tsvector", () => {
    const paradeDefault = paradeDbFulltext();
    expect(
      paradeDefault.match({
        tableName: "docs",
        tableAlias: "q0",
        columns: [col("body")],
        query: 'alpha OR ""',
        mode: "websearch",
      }).values
    ).toEqual(['"alpha"']);

    const pgTs = pgTextSearchFulltext({ k1: 1.5 });
    expect(
      pgTs.migration.createIndex({ ...baseMigCtx, where: '"active" = true' })
    ).toContain('k1=1.5) WHERE "active" = true');
    expect(pgTs.migration.createIndex(baseMigCtx)).not.toContain("WHERE");

    const ts = tsvectorFulltext();
    expect(
      ts.migration.introspectIndex!({
        indexName: "i",
        columns: [],
        accessMethod: "gin",
        indexDef:
          "CREATE INDEX i ON docs USING gin ((to_tsvector('eng''lish'::regconfig, COALESCE(title, ''::text)) || to_tsvector('eng''lish'::regconfig, COALESCE(body, ''::text))))",
      })
    ).toBeUndefined();
  });
});
