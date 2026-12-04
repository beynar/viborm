import { PostgresAdapter } from "@adapters/databases/postgres/postgres-adapter";
import { createClient } from "@client/client";
import { hydrateSchemaNames, s } from "@schema";
import { extension, statement, unit } from "@src/index";
import { PlanningDriver } from "@tests/fixtures/drivers/planning";
import { SqlOnlyDriver } from "@tests/fixtures/drivers/sql-only";
import {
  createModelRegistry,
  TestQueryEngine,
} from "@tests/fixtures/query-engine";
import { createSchemaRegistry } from "@validation";
import { describe, expect, test } from "vitest";

const post = s
  .model({
    tenant: s.string(),
    local: s.int(),
    title: s.string(),
    tags: s.toMany(() => tag),
  })
  .id(["tenant", "local"]);
const tag = s.model({
  id: s.int().id(),
  name: s.string().nullable(),
  posts: s.toMany(() => post),
});
const schema = { post, tag };
hydrateSchemaNames(schema);
const engineFor = (dialect: "postgresql" | "sqlite") =>
  new TestQueryEngine(
    new PlanningDriver(dialect),
    createModelRegistry(schema, createSchemaRegistry(schema))
  );

describe("a many-to-many relation filter", () => {
  // SQLite walks the junction from its key per parent row; the membership
  // form rebuilt the junction subquery for every target row it tested.
  test("is the junction joined to its target on SQLite", () => {
    const sqlite = engineFor("sqlite");
    expect(
      sqlite
        .build(post, "findMany", {
          where: { tags: { some: { name: "orm" } } },
          select: { title: true },
        })
        .toStatement("?")
    ).toBe(
      'SELECT "q0"."title" AS "title" FROM "post" AS "q0" WHERE EXISTS (SELECT 1 FROM "post_tag" AS "q2" INNER JOIN "tag" AS "q1" ON "q1"."id" = "q2"."tagId" WHERE (("q2"."post_1" = "q0"."tenant" AND "q2"."post_2" = "q0"."local") AND "q1"."name" COLLATE BINARY = ?)) ORDER BY "q0"."tenant" ASC, "q0"."local" ASC'
    );
    expect(
      sqlite
        .build(tag, "count", { where: { posts: { every: { local: 1 } } } })
        .toStatement("?")
    ).toBe(
      'SELECT COUNT(*) AS "_count" FROM "tag" AS "q0" WHERE NOT EXISTS (SELECT 1 FROM "post_tag" AS "q2" INNER JOIN "post" AS "q1" ON ("q1"."tenant" = "q2"."post_1" AND "q1"."local" = "q2"."post_2") WHERE ("q2"."tagId" = "q0"."id" AND NOT ("q1"."local" = ?)))'
    );
  });

  // PostgreSQL hashes the join into a semijoin, which wins a scan, but plans
  // it more slowly than a bounded read can win back.
  test("is the junction joined to its target in an unbounded PostgreSQL read", () => {
    const postgres = engineFor("postgresql");
    expect(
      postgres
        .build(post, "findMany", {
          where: { tags: { some: { name: "orm" } } },
          select: { title: true },
        })
        .toStatement("$n")
    ).toBe(
      'SELECT "q0"."title" FROM "public"."post" AS "q0" WHERE EXISTS (SELECT 1 FROM "public"."post_tag" AS "q2" INNER JOIN "public"."tag" AS "q1" ON "q1"."id" = "q2"."tagId" WHERE (("q2"."post_1" = "q0"."tenant" AND "q2"."post_2" = "q0"."local") AND "q1"."name" = $1)) ORDER BY "q0"."tenant" ASC, "q0"."local" ASC'
    );
    expect(
      postgres
        .build(tag, "count", { where: { posts: { every: { local: 1 } } } })
        .toStatement("$n")
    ).toBe(
      'SELECT COUNT(*) AS "_count" FROM "public"."tag" AS "q0" WHERE NOT EXISTS (SELECT 1 FROM "public"."post_tag" AS "q2" INNER JOIN "public"."post" AS "q1" ON ("q1"."tenant" = "q2"."post_1" AND "q1"."local" = "q2"."post_2") WHERE ("q2"."tagId" = "q0"."id" AND NOT ("q1"."local" = $1)))'
    );
  });

  test("is the junction joined to its target in a PostgreSQL write", async () => {
    const statements: string[] = [];
    const db = createClient({
      schema,
      driver: new SqlOnlyDriver(new PostgresAdapter(), "postgresql"),
    }).$extends(
      extension(
        "statements",
        unit(
          (u, next) => {
            statements.push(statement(u).toStatement());
            return next(statement(u));
          },
          ["statement"],
          { rewrites: true }
        )
      )
    );
    const where = { tags: { some: { name: "orm" } } };
    await db.post.deleteMany({ where });
    expect(statements).toEqual([
      'DELETE FROM "public"."post" WHERE EXISTS (SELECT 1 FROM "public"."post_tag" AS "q1" INNER JOIN "public"."tag" AS "q0" ON "q0"."id" = "q1"."tagId" WHERE (("q1"."post_1" = "post"."tenant" AND "q1"."post_2" = "post"."local") AND "q0"."name" = ?))',
    ]);
  });

  test("keeps the target's membership in a bounded PostgreSQL read", () => {
    const postgres = engineFor("postgresql");
    const where = { tags: { some: { name: "orm" } } };
    const membership =
      'EXISTS (SELECT 1 FROM "public"."tag" AS "q1" WHERE ("q1"."id" IN (SELECT "q2"."tagId" FROM "public"."post_tag" AS "q2" WHERE ("q2"."post_1" = "q0"."tenant" AND "q2"."post_2" = "q0"."local")) AND "q1"."name" = $';
    for (const [operation, args] of [
      ["findMany", { where, take: 20 }],
      ["findFirst", { where }],
      [
        "findUnique",
        { where: { tenant_local: { tenant: "a", local: 1 }, ...where } },
      ],
      ["exist", { where }],
    ] as const)
      expect(postgres.build(post, operation, args).toStatement("$n")).toContain(
        membership
      );
  });

  test("joins the junction inside a nested relation filter even on a bounded PostgreSQL read", () => {
    const postgres = engineFor("postgresql");
    const statement = postgres.build(tag, "findMany", {
      where: {
        posts: {
          some: {
            tags: { some: { name: "orm" } },
          },
        },
      },
      take: 20,
    });
    expect(statement.toStatement("$n")).toContain(
      'EXISTS (SELECT 1 FROM "public"."post_tag" AS "q3" INNER JOIN "public"."tag" AS "q2" ON "q2"."id" = "q3"."tagId" WHERE (("q3"."post_1" = "q1"."tenant" AND "q3"."post_2" = "q1"."local") AND "q2"."name" = $1))'
    );
  });
});
