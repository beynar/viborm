/**
 * Phase 4: Live SQLite3 FTS5 full-text search, hybrid `_rank`, sync triggers,
 * table recreation, shadow-table filtering, and WITHOUT ROWID refusal tests.
 */

import { createClient } from "@client/client";
import { SQLite3Driver } from "@drivers/sqlite3";
import "@migrations/dialects/sqlite";
import { SQLite3MigrationDriver } from "@migrations/drivers/sqlite";
import { s } from "@schema";
import { pushV1 } from "@src/migrations/push-v1";
import { describe, expect, it } from "vitest";

describe("Phase 4: SQLite FTS5 fulltext search, sync triggers, introspection & hybrid _rank", () => {
  it("pushes FTS5 virtual table + sync triggers, round-trips idempotently without dropping shadow tables, syncs INSERT/UPDATE/DELETE, and runs search/_relevance/_rank", async () => {
    const article = s
      .model({
        id: s.string().id(),
        category: s.string(),
        title: s.string(),
        body: s.string(),
        priority: s.int(),
      })
      .index(["title", "body"], { type: "fulltext" })
      .index(["body"], { type: "fulltext" })
      .map("p4_fts_articles");

    const driver = new SQLite3Driver();
    const client = createClient({ driver, schema: { article } });
    try {
      const first = await pushV1(client);
      expect(first.outcome).toBe("applied");

      // Second push MUST be a clean noop (5 FTS5 shadow tables filtered out!)
      const second = await pushV1(client, { dryRun: true });
      expect(second.operations).toHaveLength(0);

      // Seed rows via ORM (triggers populate FTS5 automatically!)
      await client.article.createMany({
        data: [
          {
            id: "a1",
            category: "finance",
            title: "Quarterly Budget Forecast",
            body: "Detailed revenue and budget projections for Q4.",
            priority: 10,
          },
          {
            id: "a2",
            category: "finance",
            title: "Budget Policy",
            body: "budget budget budget guidelines for every department.",
            priority: 5,
          },
          {
            id: "a3",
            category: "cooking",
            title: "Italian Pasta Guide",
            body: "Fresh tomato sauce and basil recipe.",
            priority: 100,
          },
        ],
      });

      // 1. Plain search via where.<col>.search
      const plainHits = await client.article.findMany({
        where: { body: { search: "budget" } },
        orderBy: { id: "asc" },
        select: { id: true },
      });
      expect(plainHits.map((r) => r.id)).toEqual(["a1", "a2"]);

      // 2. Phrase search
      const phraseHits = await client.article.findMany({
        where: {
          body: { search: { query: "tomato sauce", mode: "phrase" } },
        },
        select: { id: true },
      });
      expect(phraseHits.map((r) => r.id)).toEqual(["a3"]);

      // 3. Websearch with -negation
      const webHits = await client.article.findMany({
        where: {
          body: { search: { query: "budget -guidelines", mode: "websearch" } },
        },
        select: { id: true },
      });
      expect(webHits.map((r) => r.id)).toEqual(["a1"]);

      // 4. Empty search and special FTS5 syntax chars must not throw syntax error
      const emptyHits = await client.article.findMany({
        where: { body: { search: "   " } },
        select: { id: true },
      });
      expect(emptyHits).toEqual([]);

      const specialHits = await client.article.findMany({
        where: { body: { search: 'NEAR(budget, 5) OR NOT "foo:bar*"' } },
        select: { id: true },
      });
      expect(specialHits).toEqual([]);

      // 5. orderBy._relevance + select._relevance: true (negated bm25 -> positive higher-is-better!)
      const rankedRel = await client.article.findMany({
        orderBy: {
          _relevance: { fields: ["title", "body"], search: "budget" },
        },
        select: { id: true, _relevance: true },
      });
      expect(rankedRel.map((r) => r.id)).toHaveLength(2);
      expect(rankedRel[0]!._relevance).toBeGreaterThan(0);
      expect(rankedRel[0]!._relevance).toBeGreaterThanOrEqual(
        rankedRel[1]!._relevance
      );

      // 6. Hybrid orderBy._rank combining FTS5 _relevance + priority + distinct
      const hybrid = await client.article.findMany({
        distinct: ["category"],
        orderBy: {
          _rank: {
            by: [
              { _relevance: { fields: ["title", "body"], search: "budget" } },
              { priority: "desc" },
            ],
            k: 60,
          },
        },
        select: { id: true, category: true, _score: true, _relevance: true },
      });
      // finance (matched both arms!) + cooking (matched priority arm!)
      expect(hybrid.map((r) => r.category)).toEqual(["finance", "cooking"]);
      expect(hybrid[0]!._score).toBeGreaterThan(hybrid[1]!._score);
      expect(hybrid[0]!._score).toBeGreaterThan(0);
      expect(hybrid[0]!._score).toBeLessThan(1);

      // 7. UPDATE sync trigger: updating a3's body makes it searchable immediately!
      await client.article.update({
        where: { id: "a3" },
        data: { body: "Budget friendly pasta sauce recipe." },
      });
      const afterUpdate = await client.article.findMany({
        where: { body: { search: "budget" } },
        orderBy: { id: "asc" },
        select: { id: true },
      });
      expect(afterUpdate.map((r) => r.id)).toEqual(["a1", "a2", "a3"]);

      // 8. DELETE sync trigger: deleting a2 removes it from FTS5 immediately!
      await client.article.delete({ where: { id: "a2" } });
      const afterDelete = await client.article.findMany({
        where: { body: { search: "budget" } },
        orderBy: { id: "asc" },
        select: { id: true },
      });
      expect(afterDelete.map((r) => r.id)).toEqual(["a1", "a3"]);

      // 9. Table recreation (altering column nullability) preserves FTS5 intact!
      const articleV2 = s
        .model({
          id: s.string().id(),
          category: s.string(),
          title: s.string(),
          body: s.string(),
          priority: s.int().nullable(),
        })
        .index(["title", "body"], { type: "fulltext" })
        .index(["body"], { type: "fulltext" })
        .map("p4_fts_articles");
      const clientV2 = createClient({ driver, schema: { article: articleV2 } });
      const rebuilt = await pushV1(clientV2);
      expect(rebuilt.outcome).toBe("applied");

      const afterRebuild = await clientV2.article.findMany({
        where: { body: { search: "budget" } },
        orderBy: { id: "asc" },
        select: { id: true },
      });
      expect(afterRebuild.map((r) => r.id)).toEqual(["a1", "a3"]);

      // 10. Dropping one fulltext index cleans up virtual table + shadow tables + triggers!
      const articleV3 = s
        .model({
          id: s.string().id(),
          category: s.string(),
          title: s.string(),
          body: s.string(),
          priority: s.int().nullable(),
        })
        .index(["body"], { type: "fulltext" })
        .map("p4_fts_articles");
      const clientV3 = createClient({ driver, schema: { article: articleV3 } });
      const dropped = await pushV1(clientV3);
      expect(dropped.outcome).toBe("applied");
      const noopV3 = await pushV1(clientV3, { dryRun: true });
      expect(noopV3.operations).toHaveLength(0);
    } finally {
      await client.$disconnect();
    }
  });

  it("refuses creating a SQLite FTS5 fulltext index on a WITHOUT ROWID table", () => {
    const mig = new SQLite3MigrationDriver();
    expect(() =>
      mig.generateCreateIndex(
        {
          type: "createIndex",
          tableName: "kv",
          index: {
            name: "kv_val_idx",
            columns: ["val"],
            unique: false,
            type: "fulltext",
          },
        },
        {
          destination: "live",
          currentSchema: {
            tables: [
              {
                name: "kv",
                columns: [
                  { name: "k", type: "TEXT", nullable: false },
                  { name: "val", type: "TEXT", nullable: false },
                ],
                primaryKey: {
                  name: "kv_pkey",
                  columns: ["k"],
                  withoutRowid: true,
                },
                indexes: [],
                foreignKeys: [],
                uniqueConstraints: [],
              },
            ],
          },
        }
      )
    ).toThrow("WITHOUT ROWID");
  });

  it('handles mapped column, portable language, -"phrase", and include+take without rowid breakage', async () => {
    const author = s
      .model({
        id: s.string().id(),
        name: s.string(),
        articles: s.toMany(() => article),
      })
      .map("rev_fts_authors");
    const article = s
      .model({
        id: s.string().id(),
        authorId: s.string(),
        author: s
          .toOne(() => author)
          .fields("authorId")
          .references("id"),
        body: s.string().map("article_body"),
      })
      .index(["body"], { type: "fulltext", language: "english" })
      .map("rev_fts_articles");

    const driver = new SQLite3Driver();
    const client = createClient({ driver, schema: { author, article } });
    try {
      const pushed = await pushV1(client);
      expect(pushed.outcome).toBe("applied");

      // Portable language: "english" must NOT drift on SQLite
      const noop = await pushV1(client, { dryRun: true });
      expect(noop.operations).toHaveLength(0);

      await client.author.create({ data: { id: "u1", name: "Ada" } });
      await client.article.createMany({
        data: [
          {
            id: "a1",
            authorId: "u1",
            body: "quarterly budget forecast report",
          },
          { id: "a2", authorId: "u1", body: "quarterly budget dark matter" },
        ],
      });

      // Negated quoted phrase in websearch mode
      const negPhrase = await client.article.findMany({
        where: {
          body: {
            search: { query: 'budget -"dark matter"', mode: "websearch" },
          },
        },
        select: { id: true },
      });
      expect(negPhrase.map((r) => r.id)).toEqual(["a1"]);

      // Mapped column + orderBy._relevance + take + include (wrapBase must NOT break rowid!)
      const withInclude = await client.article.findMany({
        orderBy: { _relevance: { fields: ["body"], search: "budget" } },
        take: 1,
        include: { author: true },
      });
      expect(withInclude).toHaveLength(1);
      expect(withInclude[0]!.author.name).toBe("Ada");
    } finally {
      await client.$disconnect();
    }
  });
});
