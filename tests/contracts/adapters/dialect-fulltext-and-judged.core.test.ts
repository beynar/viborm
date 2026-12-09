import {
  adapterConstraints,
  adapterPinnedTable,
  sharedAdapterFor,
} from "@adapters/adapter-internals";
import { MySQLAdapter } from "@adapters/databases/mysql/mysql-adapter";
import { PostgresAdapter } from "@adapters/databases/postgres/postgres-adapter";
import { SQLiteAdapter } from "@adapters/databases/sqlite/sqlite-adapter";
import {
  defaultSqliteFts5IndexName,
  formatSqliteFts5Query,
  isSqliteFts5ShadowTable,
  isSqliteFts5TriggerName,
  parseSqliteFts5VirtualTable,
  sqliteFts5TableName,
  sqliteFts5TriggerNames,
} from "@adapters/databases/sqlite/storage/fts5";
import { JUDGED } from "@adapters/judged";
import { QueryError, UnsupportedOperationError } from "@errors";
import { PG } from "@schema";
import { sql } from "@sql";
import { describe, expect, it } from "vitest";

const render = (fragment: { toStatement(): string }) => fragment.toStatement();

describe("SQLite FTS5 storage helpers", () => {
  it("builds names, detects triggers/shadow tables, parses DDL, and formats queries", () => {
    expect(sqliteFts5TableName("docs_body_idx")).toBe(
      "__viborm_fts_docs_body_idx"
    );
    expect(sqliteFts5TriggerNames("docs_body_idx")).toEqual({
      ai: "__viborm_fts_tr_docs_body_idx_ai",
      ad: "__viborm_fts_tr_docs_body_idx_ad",
      au: "__viborm_fts_tr_docs_body_idx_au",
    });
    expect(defaultSqliteFts5IndexName("docs", ["title", "body"])).toBe(
      "docs_title_body_idx"
    );
    expect(isSqliteFts5TriggerName("__viborm_fts_tr_x_ai")).toBe(true);
    expect(isSqliteFts5TriggerName("other_tr")).toBe(false);

    const ftsSet = new Set(["__viborm_fts_docs_body_idx"]);
    expect(
      isSqliteFts5ShadowTable("__viborm_fts_docs_body_idx_data", ftsSet)
    ).toBe(true);
    expect(isSqliteFts5ShadowTable("users", ftsSet)).toBe(false);

    // parseSqliteFts5VirtualTable
    expect(
      parseSqliteFts5VirtualTable("other", "CREATE VIRTUAL TABLE ...")
    ).toBeUndefined();
    expect(parseSqliteFts5VirtualTable("__viborm_fts_x", null)).toBeUndefined();
    expect(
      parseSqliteFts5VirtualTable("__viborm_fts_x", "CREATE TABLE x (a)")
    ).toBeUndefined();
    expect(
      parseSqliteFts5VirtualTable(
        "__viborm_fts_docs_idx",
        'CREATE VIRTUAL TABLE "__viborm_fts_docs_idx" USING fts5("a""b", body, content=\'do\'\'cs\', content_rowid="rowid", tokenize=unicode61)'
      )
    ).toEqual({
      ftsTableName: "__viborm_fts_docs_idx",
      indexName: "docs_idx",
      tableName: "do'cs",
      columns: ['a"b', "body"],
    });
    expect(
      parseSqliteFts5VirtualTable(
        "__viborm_fts_docs_idx",
        'CREATE VIRTUAL TABLE "__viborm_fts_docs_idx" USING fts5(title, content="docs")'
      )
    ).toEqual({
      ftsTableName: "__viborm_fts_docs_idx",
      indexName: "docs_idx",
      tableName: "docs",
      columns: ["title"],
    });
    expect(
      parseSqliteFts5VirtualTable(
        "__viborm_fts_docs_idx",
        "CREATE VIRTUAL TABLE __viborm_fts_docs_idx USING fts5(content=docs)"
      )
    ).toBeUndefined();
    expect(
      parseSqliteFts5VirtualTable(
        "__viborm_fts_docs_idx",
        "CREATE VIRTUAL TABLE __viborm_fts_docs_idx USING fts5(title)"
      )
    ).toBeUndefined();

    // formatSqliteFts5Query
    expect(formatSqliteFts5Query("   ", "plain")).toBeUndefined();
    expect(formatSqliteFts5Query('hello "world"', "phrase")).toBe(
      '"hello ""world"""'
    );
    expect(formatSqliteFts5Query("alpha beta", "plain")).toBe('"alpha" "beta"');
    expect(formatSqliteFts5Query("-onlyneg", "websearch")).toBeUndefined();
    expect(
      formatSqliteFts5Query(
        'OR "good phrase" OR "alt phrase" OR bare -bad -"bad phrase" -"" ""',
        "websearch"
      )
    ).toBe(
      '(("good phrase" OR "alt phrase") OR "bare") NOT "bad" NOT "bad phrase"'
    );
    expect(formatSqliteFts5Query('foo "bar"', "websearch")).toBe('"foo" "bar"');
  });
});

describe("SQLite, MySQL, PostgreSQL adapter fulltext, refreshAuto, judged, and edge SQL", () => {
  it("covers SQLiteAdapter fulltext, refreshAuto, large JSON chunks, bigint casting, and canonicalAdapter", () => {
    const adapter = new SQLiteAdapter();
    const col = sql.raw('"c"');
    const bodyCol = {
      fieldName: "body",
      columnName: "body",
      column: sql.raw('"q0"."body"'),
      isPrecomputedTsvector: false,
    };

    expect(() =>
      adapter.fulltext.match({
        tableName: "v",
        tableAlias: "q0",
        columns: [bodyCol],
        query: "hi",
        mode: "plain",
        isView: true,
      })
    ).toThrow(UnsupportedOperationError);
    expect(() =>
      adapter.fulltext.score({
        tableName: "v",
        tableAlias: "q0",
        columns: [bodyCol],
        query: "hi",
        mode: "plain",
        isView: true,
      })
    ).toThrow(UnsupportedOperationError);
    expect(
      render(
        adapter.fulltext.match({
          tableName: "docs",
          tableAlias: "q0",
          columns: [bodyCol],
          query: "   ",
          mode: "plain",
        })
      )
    ).toBe("(1 = 0)");
    expect(
      render(
        adapter.fulltext.match({
          tableName: "docs",
          tableAlias: "q0",
          columns: [bodyCol],
          query: "hello",
          mode: "plain",
        })
      )
    ).toContain("__viborm_fts_docs_body_idx");
    expect(
      render(
        adapter.fulltext.score({
          tableName: "docs",
          tableAlias: "q0",
          columns: [bodyCol],
          query: "  ",
          mode: "plain",
        }).expr
      )
    ).toBe("0.0");
    expect(
      render(
        adapter.fulltext.score({
          tableName: "docs",
          tableAlias: "q0",
          columns: [bodyCol],
          query: "hello",
          mode: "plain",
          indexName: "custom_fts",
        }).expr
      )
    ).toContain("__viborm_fts_custom_fts");

    expect(adapter.refreshAuto("v_auto", "v_auto_body")).toHaveLength(2);
    expect(render(adapter.json.foldableStringAtPath(col, ["a"]))).toContain(
      "json_type"
    );

    // Chunked json_object (>63 pairs) and json_array (>127 items)
    const manyPairs: [string, ReturnType<typeof sql.raw>][] = Array.from(
      { length: 70 },
      (_, i) => [`k${i}`, sql.raw(`${i}`)]
    );
    expect(render(adapter.json.object(manyPairs))).toContain("json_set(");
    const manyItems = Array.from({ length: 135 }, (_, i) => sql.raw(`${i}`));
    expect(render(adapter.json.array(manyItems))).toContain("json_insert(");

    // BigInt cast adapter option
    const castAdapter = new SQLiteAdapter({ castBigIntLiterals: true });
    expect(render(castAdapter.literals.value(42n))).toContain("CAST(");
    expect(render(castAdapter.literals.value("plain"))).toBe("?");
    expect(() => castAdapter.literals.value(10n ** 30n)).toThrow(
      UnsupportedOperationError
    );

    // Mutated SQLiteAdapter drops out of sharedAdapterFor
    const mutated = new SQLiteAdapter();
    mutated.literals = { ...mutated.literals, true: () => sql.raw("1") };
    expect(sharedAdapterFor(mutated)).toBe(mutated);
    expect(
      render(
        adapter.subqueries.rows(sql.raw('"t"'), "t", undefined, "sub", true)
      )
    ).toContain('"rowid" AS rowid');
    expect(render(adapter.subqueries.isolated(col))).toBe('"c"');
    expect(
      render(
        adapter.cte.with([
          { name: "c1", query: sql.raw("SELECT 1"), materialized: true },
        ])
      )
    ).toContain("MATERIALIZED");
    expect(render(adapter.expressions.rowNumber(col))).toContain(
      "ROW_NUMBER()"
    );
    expect(render(adapter.expressions.isNotNaN(col))).toContain("IS NOT NULL");
  });

  it("covers MySQLAdapter fulltext, foldableStringAtPath, insertAbsent, updateFrom, and refreshAuto", () => {
    const adapter = new MySQLAdapter("mydb");
    const col = sql.raw("`c`");
    const bodyCol = {
      fieldName: "body",
      columnName: "body",
      column: sql.raw("`q0`.`body`"),
      isPrecomputedTsvector: false,
    };

    // Plain empty & non-empty
    expect(
      render(
        adapter.fulltext.match({
          tableName: "docs",
          tableAlias: "q0",
          columns: [bodyCol],
          query: "  ",
          mode: "plain",
        })
      )
    ).toBe("(1 = 0)");
    expect(
      render(
        adapter.fulltext.match({
          tableName: "docs",
          tableAlias: "q0",
          columns: [bodyCol],
          query: "hello",
          mode: "plain",
        })
      )
    ).toContain("IN NATURAL LANGUAGE MODE");

    // Phrase empty, punctuation/quotes-only, valid
    expect(
      render(
        adapter.fulltext.score({
          tableName: "docs",
          tableAlias: "q0",
          columns: [bodyCol],
          query: '""',
          mode: "phrase",
        }).expr
      )
    ).toBe("0.0");
    expect(
      render(
        adapter.fulltext.score({
          tableName: "docs",
          tableAlias: "q0",
          columns: [bodyCol],
          query: "exact phrase",
          mode: "phrase",
        }).expr
      )
    ).toContain("IN BOOLEAN MODE");

    // Websearch with OR, negation, phrases, empty-after-cleaning
    expect(
      render(
        adapter.fulltext.match({
          tableName: "docs",
          tableAlias: "q0",
          columns: [bodyCol],
          query: 'alpha OR beta -gamma "good phrase" "" +++ a+b',
          mode: "websearch",
        })
      )
    ).toContain("IN BOOLEAN MODE");
    expect(
      render(
        adapter.fulltext.match({
          tableName: "docs",
          tableAlias: "q0",
          columns: [bodyCol],
          query: "+++",
          mode: "websearch",
        })
      )
    ).toBe("(1 = 0)");

    expect(render(adapter.json.foldableStringAtPath(col, ["a"]))).toContain(
      "JSON_UNQUOTE"
    );
    expect(
      adapter.mutations.insertAbsent(
        sql.raw("`t`"),
        ["id", "name"],
        [[sql.raw("1"), sql.raw("'a'")]],
        ["id"],
        sql.raw("`name` = 'a'"),
        sql.raw("`locked` = 1")
      )
    ).toHaveLength(2);
    expect(
      adapter.mutations.insertAbsent(
        sql.raw("`t`"),
        ["id"],
        [[sql.raw("1")]],
        ["id"]
      )
    ).toHaveLength(1);
    expect(
      render(
        adapter.mutations.updateFrom(
          sql.raw("`t`"),
          sql.raw("`a` = 1"),
          sql.raw("`s`"),
          sql.raw("`t`.`id` = `s`.`id`"),
          sql.raw("`t`.`ok` = 1")
        )
      )
    ).toContain("WHERE `t`.`ok` = 1");
    expect(
      render(
        adapter.mutations.updateFrom(
          sql.raw("`t`"),
          sql.raw("`a` = 1"),
          sql.raw("`s`"),
          sql.raw("`t`.`id` = `s`.`id`"),
          undefined
        )
      )
    ).not.toContain("WHERE");
    expect(adapter.refreshAuto("v", "v_body", "src", "id")).toHaveLength(2);
    expect(
      render(
        adapter.mutations.insert(
          sql.raw("`t`"),
          ["id"],
          [[sql.raw("1")]],
          sql.raw("INSERT IGNORE")
        )
      )
    ).toContain("INSERT IGNORE INTO");
  });

  it("covers PostgresAdapter fulltext, refresh, timetz, vector tuning, halfvec, and internals", () => {
    const adapter = new PostgresAdapter("app", false, undefined, {
      efSearch: 80,
      iterativeScan: "relaxed_order",
      maxScanTuples: 5000,
    });
    const col = sql.raw('"c"');
    const timetz = PG.DATETIME.TIMETZ();

    expect(render(adapter.refresh("mv", false))).toBe(
      'REFRESH MATERIALIZED VIEW "app"."mv"'
    );
    expect(render(adapter.refresh("mv", true))).toBe(
      'REFRESH MATERIALIZED VIEW CONCURRENTLY "app"."mv"'
    );
    expect(adapter.refreshAuto("v", "v_body", "src")).toHaveLength(3);
    expect(adapter.literals.time!("12:00:00", timetz).values).toEqual([
      "12:00:00+00",
    ]);
    expect(adapter.literals.time!("12:00:00").values).toEqual(["12:00:00"]);
    expect(render(adapter.expressions.normalizeTime!(col, timetz))).toContain(
      "AT TIME ZONE 'UTC'"
    );
    expect(render(adapter.expressions.normalizeTime!(col))).toBe('"c"');
    expect(render(adapter.expressions.isNotNaN(col))).toContain("'NaN'");
    expect(
      adapter.arrays.value(["12:00:00", 1], "time", timetz).values
    ).toEqual([["12:00:00+00", 1]]);
    expect(adapter.arrays.value(["12:00:00"], "time").values).toEqual([
      ["12:00:00"],
    ]);
    expect(render(adapter.arrays.ofRows!(sql.raw("SELECT 1")))).toBe(
      "ARRAY(SELECT 1)"
    );

    // Fulltext wrapper with & without namespace
    const bodyCol = {
      fieldName: "body",
      columnName: "body",
      column: sql.raw('"q0"."body"'),
      isPrecomputedTsvector: false,
    };
    expect(
      render(
        adapter.fulltext.match({
          tableName: "docs",
          tableAlias: "q0",
          columns: [bodyCol],
          query: "hello",
          mode: "plain",
        })
      )
    ).toContain("@@");
    expect(
      render(
        adapter.fulltext.score({
          tableName: "docs",
          tableAlias: "q0",
          columns: [bodyCol],
          query: "hello",
          mode: "plain",
          namespace: "custom",
        }).expr
      )
    ).toContain("ts_rank_cd");

    // Vector halfvec + ip exact + searchTuning
    expect(render(adapter.vector.literal([1, 2], "halfvec"))).toBe(
      "?::halfvec"
    );
    expect(() => adapter.vector.literal([100_000], "halfvec")).toThrow(
      QueryError
    );
    expect(render(adapter.vector.ip(col, sql.raw("v"), "exact"))).toContain(
      "+ 0"
    );
    const tuning = adapter.vector.searchTuning!;
    expect(render(tuning.readCurrent())).toContain("hnsw.ef_search");
    expect(
      tuning.applyStatements(
        { efSearch: 100, iterativeScan: "relaxed_order" },
        { ef: "40", iter: "off", max_tuples: "2000" }
      )
    ).toHaveLength(1);
    expect(
      tuning.applyStatements(
        { efSearch: 40, iterativeScan: "relaxed_order" },
        { ef: "100", iter: "relaxed_order", max_tuples: "5000" }
      )
    ).toEqual([]);
    expect(
      tuning.restoreStatements({
        ef: "40",
        iter: "off",
        max_tuples: "2000",
      })
    ).toHaveLength(1);
    expect(tuning.restoreStatements({})).toHaveLength(1);

    // Internals + updateFrom
    expect(adapterConstraints(adapter)?.primaryKey("t", ["id"]).name).toBe(
      "t_pkey"
    );
    expect(adapterConstraints({} as never)).toBeUndefined();
    expect(render(adapterPinnedTable(adapter)!("users", "u"))).toBe(
      '"app"."users" AS "u"'
    );
    expect(adapterPinnedTable({} as never)).toBeUndefined();
    expect(
      render(
        adapter.mutations.updateFrom(
          sql.raw('"t"'),
          sql.raw('"a" = 1'),
          sql.raw('"s"'),
          sql.raw('"t"."id" = "s"."id"'),
          sql.raw('"t"."ok" = true')
        )
      )
    ).toContain("AND");
    expect(
      render(
        adapter.mutations.updateFrom(
          sql.raw('"t"'),
          sql.raw('"a" = 1'),
          sql.raw('"s"'),
          sql.raw('"t"."id" = "s"."id"')
        )
      )
    ).not.toContain("AND");
  });

  it("covers JUDGED typedRows for PostgreSQL, MySQL, and SQLite", () => {
    const pg = new PostgresAdapter();
    const mysql = new MySQLAdapter();
    const sqlite = new SQLiteAdapter();
    const typed = {
      table: sql.raw('"t"'),
      from: sql.raw('"t"'),
      alias: "h",
      head: sql.raw('SELECT "id", "name" FROM "t" WHERE FALSE'),
      columns: ["id", "name"],
    };
    const rows = [[sql.raw("1"), sql.raw("'a'")]];

    expect(
      render(JUDGED.postgresql!.typedRows(pg, typed, rows, "p"))
    ).toContain("CROSS JOIN LATERAL (VALUES");
    expect(render(JUDGED.mysql!.typedRows(mysql, typed, rows, "p"))).toContain(
      "UNION ALL SELECT"
    );
    expect(
      render(JUDGED.sqlite!.typedRows(sqlite, typed, rows, "p"))
    ).toContain("UNION ALL VALUES");
  });

  it("covers remaining SQLite, MySQL, Postgres, FTS5, and standard-sql edge branches", () => {
    const col = sql.raw('"c"');
    const val = sql.raw('"v"');

    // sharedAdapterFor on foreign adapter
    const foreign = {} as never;
    expect(sharedAdapterFor(foreign)).toBe(foreign);

    // SQLiteAdapter options + canonicalAdapter guards + fulltext default indexName
    const constrainedSqlite = new SQLiteAdapter({
      deepExpressions: false,
      compoundSelectTerms: 100,
      relationsPerStatement: 5,
      countsCascadedChanges: true,
    });
    expect(render(constrainedSqlite.subqueries.isolated!(col))).toContain(
      "EXISTS (SELECT 1 FROM (SELECT 1 WHERE"
    );
    const canonical = sharedAdapterFor(new SQLiteAdapter());
    expect(sharedAdapterFor(canonical)).toBe(canonical);

    class SubSQLiteAdapter extends SQLiteAdapter {}
    const sub = new SubSQLiteAdapter();
    expect(sharedAdapterFor(sub)).toBe(sub);

    const deletedRaw = new SQLiteAdapter();
    Reflect.deleteProperty(deletedRaw, "raw");
    expect(sharedAdapterFor(deletedRaw)).toBe(deletedRaw);

    const extraKey = new SQLiteAdapter();
    (extraKey.literals as Record<string, unknown>).extra = 1;
    expect(sharedAdapterFor(extraKey)).toBe(extraKey);

    expect(
      render(
        constrainedSqlite.fulltext.score({
          tableName: "docs",
          tableAlias: "q0",
          columns: [
            {
              fieldName: "body",
              columnName: "body",
              column: sql.raw('"q0"."body"'),
              isPrecomputedTsvector: false,
            },
          ],
          query: "hello",
          mode: "plain",
        }).expr
      )
    ).toContain("__viborm_fts_docs_body_idx");

    // FTS5 trailing comma & empty arg
    expect(
      parseSqliteFts5VirtualTable(
        "__viborm_fts_docs_body_idx",
        'CREATE VIRTUAL TABLE "__viborm_fts_docs_body_idx" USING fts5("body", , content="docs", )'
      )
    ).toEqual({
      ftsTableName: "__viborm_fts_docs_body_idx",
      indexName: "docs_body_idx",
      tableName: "docs",
      columns: ["body"],
    });

    // MySQL JSON root index, blank websearch, insertAbsent without unless, numberSum without infinity
    const mysql = new MySQLAdapter();
    expect(render(mysql.json.extract(col, ["0"]))).toContain(
      "JSON_TYPE(\"c\") = 'ARRAY'"
    );
    expect(
      render(
        mysql.fulltext.match({
          tableName: "docs",
          tableAlias: "q0",
          columns: [
            {
              fieldName: "body",
              columnName: "body",
              column: sql.raw("`q0`.`body`"),
              isPrecomputedTsvector: false,
            },
          ],
          query: "   ",
          mode: "websearch",
        })
      )
    ).toBe("(1 = 0)");
    expect(
      render(
        mysql.mutations.insertAbsent(
          sql.raw("`t`"),
          ["id"],
          [[sql.raw("1")]],
          ["id"],
          sql.raw("`id` = 1")
        )[1]!
      )
    ).not.toContain("AND NOT");
    expect(mysql.aggregates.numberSum(col).order).toHaveLength(2);

    // Postgres endsWith non-literal, time with time zone, json array/negative root index,
    // vector searchTuning branches, vector order keys, fulltext namespace combinations
    const pg = new PostgresAdapter("app", false, undefined, {
      efSearch: 80,
      iterativeScan: "relaxed_order",
      maxScanTuples: 5000,
    });
    expect(render(pg.operators.endsWithText(col, val))).toContain("LIKE");
    expect(
      pg.literals.time!("12:00:00", { db: "pg", type: "time with time zone" })
        .values
    ).toEqual(["12:00:00+00"]);
    expect(render(pg.json.extract(col, ["0"]))).toContain(
      "jsonb_typeof((\"c\")::jsonb) = 'array'"
    );
    expect(render(pg.json.extract(col, ["-1"]))).toContain(
      "jsonb_typeof((\"c\")::jsonb) = 'object'"
    );
    const tuning = pg.vector.searchTuning!;
    expect(
      tuning.applyStatements(
        { efSearch: 100, iterativeScan: "relaxed_order" },
        { ef: "not-digits", iter: "off", max_tuples: "1000" }
      )
    ).toHaveLength(1);
    expect(
      tuning.applyStatements(
        { efSearch: 100, iterativeScan: "relaxed_order" },
        { ef: "100", iter: "relaxed_order", max_tuples: "5000" }
      )
    ).toEqual([]);
    expect(tuning.restoreStatements({ ef: "40", iter: "off" })).toHaveLength(1);
    const defaultPgTuning = new PostgresAdapter().vector.searchTuning!;
    expect(
      defaultPgTuning.applyStatements(
        { efSearch: 100, iterativeScan: "relaxed_order" },
        { ef: "40", iter: "off" }
      )
    ).toHaveLength(1);
    expect(
      defaultPgTuning.restoreStatements({ ef: "40", iter: "off" })
    ).toHaveLength(1);

    expect(render(pg.vector.l2(col, val, "exact"))).toContain("+ 0");
    expect(render(pg.vector.cosine(col, val, "servable"))).toBe('"c" <=> "v"');
    expect(render(pg.vector.ip(col, val))).toBe('"c" <#> "v"');

    const bodyCol = {
      fieldName: "body",
      columnName: "body",
      column: sql.raw('"q0"."body"'),
      isPrecomputedTsvector: false,
    };
    expect(
      render(
        pg.fulltext.match({
          tableName: "docs",
          tableAlias: "q0",
          columns: [bodyCol],
          query: "hello",
          mode: "plain",
          namespace: "custom",
        })
      )
    ).toContain("@@");
    expect(
      render(
        pg.fulltext.score({
          tableName: "docs",
          tableAlias: "q0",
          columns: [bodyCol],
          query: "hello",
          mode: "plain",
        }).expr
      )
    ).toContain("ts_rank_cd");

    // standard-sql remaining branches: rows without implicitRowid, cte inlined:false & recursive:true,
    // insert select with prefix & empty prefix, insertAbsent with sets & unless
    expect(
      render(
        constrainedSqlite.subqueries.rows(
          sql.raw('"t"'),
          "t",
          undefined,
          "sub",
          false
        )
      )
    ).not.toContain("rowid");
    expect(
      render(
        pg.cte.with([
          { name: "c", query: sql.raw("SELECT 1"), inlined: false },
          { name: "r", query: sql.raw("SELECT 1"), recursive: true },
        ])
      )
    ).toContain("WITH RECURSIVE");
    expect(
      render(
        pg.mutations.insert(
          sql.raw('"t"'),
          ["a"],
          { select: sql.raw("SELECT 1") },
          sql.raw("/*hint*/")
        )
      )
    ).toContain("INSERT /*hint*/ INTO");
    expect(
      render(
        pg.mutations.insert(sql.raw('"t"'), ["a"], {
          select: sql.raw("SELECT 1"),
        })
      )
    ).toBe('INSERT INTO "t" ("a") SELECT 1');
    expect(
      render(
        constrainedSqlite.mutations.insert(
          sql.raw('"t"'),
          ["a"],
          [[sql.raw("1")]],
          sql.raw("")
        )
      )
    ).toBe('INSERT INTO "t" ("a") VALUES (1)');
    expect(
      render(
        pg.mutations.insertAbsent(
          sql.raw('"t"'),
          ["id"],
          [[sql.raw("1")]],
          ["id"],
          sql.raw('"id" = 1'),
          sql.raw('"id" > 0')
        )[0]!
      )
    ).toContain("DO UPDATE SET");
  });
});
