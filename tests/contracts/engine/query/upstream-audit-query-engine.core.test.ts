import { tinFulltext } from "@adapters/databases/postgres/fulltext/tin";
import { PostgresAdapter } from "@adapters/databases/postgres/postgres-adapter";
import { SQLiteAdapter } from "@adapters/databases/sqlite/sqlite-adapter";
import { readArrayLiteralText } from "@adapters/shared/array-literal";
import { hydrateSchemaNames, s } from "@schema";
import { sql } from "@sql";
import { PlanningDriver } from "@tests/fixtures/drivers/planning";
import {
  createModelRegistry,
  TestQueryEngine,
} from "@tests/fixtures/query-engine";
import { createSchemaRegistry } from "@validation";
import { decodeProviderTimestamp } from "@validation/primitives/datetime-physical-codec";
import v from "@validation/primitives/v";
import { describe, expect, test } from "vitest";
import {
  aliasesOf,
  schemasOf,
} from "../../../../packages/studio/src/plan-catalog";

const DERIVED_FROM_SELECT_RE = /FROM\s*\(\s*SELECT\b/i;

describe("upstream ORM audit — pure query, adapter, codec & Studio contracts (F-11, F-13, F-15, F-36)", () => {
  // F-11 (schema, v.object, Studio)
  test("F-11: compound keys reject Object.prototype/__proto__ names, v.object ignores inherited props, Studio catalog uses null-proto", () => {
    const base = s.model({ id: s.int().id(), a: s.string(), b: s.string() });
    expect(() => base.unique(["a", "b"], { name: "__proto__" })).toThrow();
    expect(() => base.unique(["a", "b"], { name: "constructor" })).toThrow();
    expect(() => base.id(["a", "b"], { name: "toString" })).toThrow();

    const schema = v.object({ toString: v.string() }, { partial: true });
    const parsed = schema["~standard"].validate({});
    expect("value" in parsed && parsed.value).toEqual({});

    const aliases = aliasesOf(
      'SELECT * FROM "public"."constructor" AS "toString"'
    );
    expect(Object.getPrototypeOf(aliases)).toBeNull();
    expect(aliases.toString).toBe("constructor");
    const schemas = schemasOf('SELECT * FROM "public"."__proto__" AS "q0"');
    expect(Object.getPrototypeOf(schemas)).toBeNull();
    expect(schemas["__proto__"]).toBe("public");
  });

  // F-13
  test("F-13: SQLite json_object (>50 pairs) and json_array (>100 items) chunk below SQLITE_MAX_FUNCTION_ARG", () => {
    const adapter = new SQLiteAdapter();
    const pairs: [string, ReturnType<typeof sql>][] = Array.from(
      { length: 65 },
      (_, i) => [`k${i}`, sql`${i}`]
    );
    const objSql = adapter.json.object(pairs).toStatement();
    expect(objSql).toContain("json_set(json_object(");

    const items = Array.from({ length: 125 }, (_, i) => sql`${i}`);
    const arrSql = adapter.json.array(items).toStatement();
    expect(arrSql).toContain("json_insert(json_array(");
  });

  // F-15
  test("F-15: readArrayLiteralText preserves escaped NULL and unquoted escaped commas, rejects trailing backslash", () => {
    expect(readArrayLiteralText('{NUL\\L,"NULL",NULL,a\\,b,null}')).toEqual([
      "NULL",
      "NULL",
      null,
      "a,b",
      null,
    ]);
    expect(readArrayLiteralText("{\\NULL}")).toEqual(["NULL"]);
    expect(readArrayLiteralText("{abc\\}")).toBeUndefined();
  });

  // F-07 (multi-dialect SQL shape: PG DISTINCT ON, MySQL & SQLite window wrap before include)
  test("F-07: distinct + include wraps base deduplication before include subqueries on PostgreSQL, MySQL and SQLite", () => {
    const author = s.model({
      id: s.int().id(),
      name: s.string(),
      posts: s.toMany(() => post),
    });
    const post = s.model({
      id: s.int().id(),
      category: s.string(),
      authorId: s.int(),
      author: s
        .toOne(() => author)
        .fields("authorId")
        .references("id"),
    });
    const schema = { author, post };
    hydrateSchemaNames(schema);
    const registry = createModelRegistry(schema, createSchemaRegistry(schema));
    for (const dialect of ["postgresql", "mysql", "sqlite"] as const) {
      const engine = new TestQueryEngine(new PlanningDriver(dialect), registry);
      const stmt = engine
        .build(post, "findMany", {
          distinct: ["category"],
          orderBy: { id: "asc" },
          include: { author: true },
        })
        .toStatement();
      // Base table must be wrapped inside a derived FROM subquery so deduplication runs
      // before include subqueries/laterals.
      expect(stmt).toMatch(DERIVED_FROM_SELECT_RE);
      expect(stmt).toContain("_distinct_subquery");
      if (dialect === "postgresql") {
        expect(stmt.indexOf("_distinct_subquery")).toBeLessThan(
          stmt.indexOf("LEFT JOIN LATERAL")
        );
      }
    }
  });

  // F-36
  test("F-36: decodeProviderTimestamp supports unambiguous PG German and Postgres DateStyles while refusing ambiguous SQL MDY/DMY", () => {
    expect(
      decodeProviderTimestamp("15.01.2024 10:30:00+01")?.toISOString()
    ).toBe("2024-01-15T09:30:00.000Z");
    expect(
      decodeProviderTimestamp("Mon Jan 15 10:30:00.123 2024 UTC")?.toISOString()
    ).toBe("2024-01-15T10:30:00.123Z");
    expect(decodeProviderTimestamp("03/04/2024 10:30:00")).toBeUndefined();
  });

  test("F-07: nested distinct + TIN _relevance ordering + deeper include keeps ctid on physical base table", () => {
    const author = s.model({
      id: s.int().id(),
      name: s.string(),
      posts: s.toMany(() => post),
    });
    const post = s
      .model({
        id: s.int().id(),
        category: s.string(),
        title: s.string(),
        authorId: s.int(),
        author: s
          .toOne(() => author)
          .fields("authorId")
          .references("id"),
        comments: s.toMany(() => comment),
      })
      .index(["title"], { type: "fulltext" });
    const comment = s.model({
      id: s.int().id(),
      body: s.string(),
      postId: s.int(),
      post: s
        .toOne(() => post)
        .fields("postId")
        .references("id"),
    });
    const schema = { author, post, comment };
    hydrateSchemaNames(schema);
    const registry = createModelRegistry(schema, createSchemaRegistry(schema));
    class TinPlanningDriver extends PlanningDriver {
      override readonly adapter = new PostgresAdapter(
        "public",
        false,
        tinFulltext()
      );
      constructor() {
        super("postgresql");
      }
    }
    const engine = new TestQueryEngine(new TinPlanningDriver(), registry);
    const stmt = engine
      .build(author, "findMany", {
        include: {
          posts: {
            distinct: ["category"],
            orderBy: {
              _relevance: { fields: ["title"], search: "hello", sort: "desc" },
            },
            include: { comments: true },
          },
        },
      })
      .toStatement();
    // TIN scoring must stay inside the inner physical-table query (never re-evaluated
    // after `_distinct_subquery`, where the derived table has no `ctid`).
    expect(stmt).toContain("tin.score(");
    const afterDistinct = stmt.slice(stmt.indexOf('"_distinct_subquery"'));
    expect(afterDistinct).not.toContain("tin.score(");
  });
});
