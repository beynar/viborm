/**
 * Phase 4: Live SQLite3 FTS5 full-text search, hybrid `_rank`, sync triggers,
 * table recreation, shadow-table filtering, and WITHOUT ROWID refusal tests.
 */

import { createClient } from "@client/client";
import { SQLite3Driver } from "@drivers/sqlite3";
import { extension, gate, rule } from "@extensions";
import "@migrations/dialects/sqlite";
import { SQLite3MigrationDriver } from "@migrations/drivers/sqlite";
import {
  formatGeneratedColumnMarker,
  generatedColumnHash,
} from "@migrations/generated-column";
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

  it("rebuilds SQLite tables holding existing generated columns when adding a second generated column", async () => {
    const itemV1 = s
      .model({
        id: s.string().id(),
        name: s.string(),
        normalizedName: s.string().generated("lower({name})", { stored: true }),
      })
      .map("rev_sqlite_gen_rebuild");

    const driver = new SQLite3Driver();
    const clientV1 = createClient({ driver, schema: { item: itemV1 } });
    try {
      const first = await pushV1(clientV1);
      expect(first.outcome).toBe("applied");
      await clientV1.item.create({ data: { id: "i1", name: "Alpha" } });

      // Adding a second generated column forces a SQLite table rebuild from
      // the live introspected snapshot, which must carry `normalizedName`'s expression.
      const itemV2 = s
        .model({
          id: s.string().id(),
          name: s.string(),
          normalizedName: s
            .string()
            .generated("lower({name})", { stored: true }),
          nameLen: s.int().generated("length({name})", { stored: false }),
        })
        .map("rev_sqlite_gen_rebuild");

      const clientV2 = createClient({ driver, schema: { item: itemV2 } });
      const second = await pushV1(clientV2);
      expect(second.outcome).toBe("applied");
      const noop = await pushV1(clientV2, { dryRun: true });
      expect(noop.operations).toHaveLength(0);

      const row = await clientV2.item.findFirst({
        select: { id: true, normalizedName: true, nameLen: true },
      });
      expect(row).toEqual({
        id: "i1",
        normalizedName: "alpha",
        nameLen: 5,
      });
    } finally {
      await clientV1.$disconnect();
    }
  });

  it("refuses full-text index overrides that target restricted or undeclared fields on SQLite FTS5", async () => {
    const doc = s
      .model({
        id: s.string().id(),
        isPublic: s.boolean(),
        title: s.string(),
        secret: s.string(),
      })
      .index(["title"], { type: "fulltext", name: "sec_fts_title_idx" })
      .index(["secret"], { type: "fulltext", name: "sec_fts_secret_idx" })
      .map("rev_fts_gate_override");

    const driver = new SQLite3Driver();
    const base = createClient({ driver, schema: { doc } });
    const gated = base.$extends(
      extension(
        "gate-secret",
        rule({
          doc: {
            read: {
              fields: {
                secret: gate({ isPublic: true }),
              },
            },
          },
        })
      )
    );
    try {
      await pushV1(base);
      await base.doc.create({
        data: {
          id: "d1",
          isPublic: false,
          title: "public headline",
          secret: "topsecret launchcode",
        },
      });

      // Scoring readable `title` while naming the index over restricted `secret` MUST be refused!
      await expect(
        gated.doc.findMany({
          orderBy: {
            _relevance: {
              fields: ["title"],
              search: "launchcode",
              index: "sec_fts_secret_idx",
            },
          },
          select: { id: true, _relevance: true },
        })
      ).rejects.toThrow("covers fields outside");

      // Naming an undeclared index on a model with restricted fields MUST also be refused!
      await expect(
        gated.doc.findMany({
          orderBy: {
            _relevance: {
              fields: ["title"],
              search: "launchcode",
              index: "some_external_fts_idx",
            },
          },
          select: { id: true, _relevance: true },
        })
      ).rejects.toThrow("Undeclared full-text index");

      // Naming an undeclared index on a model with an `.omit("always")` field MUST also be refused!
      const omittedDoc = s
        .model({
          id: s.string().id(),
          title: s.string(),
          secretHash: s.string().omit("always"),
        })
        .index(["title"], { type: "fulltext", name: "omit_fts_title_idx" })
        .map("rev_fts_omit_override");
      const omitDriver = new SQLite3Driver();
      const omitClient = createClient({
        driver: omitDriver,
        schema: { doc: omittedDoc },
      });
      try {
        await pushV1(omitClient);
        await expect(
          omitClient.doc.findMany({
            orderBy: {
              _relevance: {
                fields: ["title"],
                search: "launchcode",
                index: "some_external_fts_idx",
              },
            },
            select: { id: true, _relevance: true },
          })
        ).rejects.toThrow("Undeclared full-text index");
      } finally {
        await omitClient.$disconnect();
      }
      // Naming an undeclared index on a model with model-level `.omit({ secretHash: true })` MUST also be refused!
      const modelOmitDoc = s
        .model({
          id: s.string().id(),
          title: s.string(),
          secretHash: s.string(),
        })
        .omit({ secretHash: true })
        .index(["title"], {
          type: "fulltext",
          name: "model_omit_fts_title_idx",
        })
        .map("rev_fts_model_omit_override");
      const modelOmitDriver = new SQLite3Driver();
      const modelOmitClient = createClient({
        driver: modelOmitDriver,
        schema: { doc: modelOmitDoc },
      });
      try {
        await pushV1(modelOmitClient);
        await expect(
          modelOmitClient.doc.findMany({
            orderBy: {
              _relevance: {
                fields: ["title"],
                search: "launchcode",
                index: "some_external_fts_idx",
              },
            },
            select: { id: true, _relevance: true },
          })
        ).rejects.toThrow("Undeclared full-text index");
      } finally {
        await modelOmitClient.$disconnect();
      }
    } finally {
      await base.$disconnect();
    }
  });

  it("extracts SQLite generated expressions cleanly even when a column name or comment contains 'AS ('", async () => {
    const driver = new SQLite3Driver();
    const client = createClient({ driver, schema: {} });
    const migDriver = new SQLite3MigrationDriver();
    const expr = 'lower("name")';
    const hash = generatedColumnHash(expr, true);
    const marker = formatGeneratedColumnMarker({ stored: true, hash });
    try {
      await client.$executeRawUnsafe(
        `CREATE TABLE "rev_sqlite_tricky_gen" (
          "id" TEXT PRIMARY KEY,
          "name" TEXT NOT NULL,
          "weird AS (1) col" TEXT /* AS (999) */ GENERATED ALWAYS AS (${expr}) STORED /* ${marker} */
        )`
      );

      const snapshot = await migDriver.introspect((sqlText, params) =>
        driver._executeRaw(sqlText, params)
      );
      const table = snapshot.tables.find(
        (t) => t.name === "rev_sqlite_tricky_gen"
      );
      const genCol = table?.columns.find((c) => c.name === "weird AS (1) col");
      expect(genCol?.generated).toEqual({
        expression: expr,
        stored: true,
        hash,
      });
    } finally {
      await client.$disconnect();
    }
  });
});
