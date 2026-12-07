import { lakebaseFulltext } from "@adapters/databases/postgres/fulltext/lakebase";
import { tinFulltext } from "@adapters/databases/postgres/fulltext/tin";
import { createClient } from "@client/client";
import { PGliteDriver } from "@drivers/pglite";
import { extension } from "@extensions/extension";
import { accepts, arg, args, gate, rule } from "@extensions/index";
import "@migrations/dialects/postgres";
import { PG, s } from "@schema";
import { pushV1 } from "@src/migrations/push-v1";
import v from "@validation/primitives/v";
import { describe, expect, it } from "vitest";

const INDEX_SCAN_RE = /Bitmap Index Scan|Index Scan/i;
const TIN_RE = /tin/i;
const LAKEBASE_RE = /lakebase_text/i;

describe("Phase 2: generated columns & full-text search (live PGlite)", () => {
  it("pushes .generated() STORED tsvector + GIN index, idempotently round-trips, plans GIN scan, and enforces read-only writes", async () => {
    const article = s
      .model({
        id: s.string().id(),
        title: s.string(),
        body: s.string(),
        searchVec: s
          .string(PG.STRING.TSVECTOR)
          .generated(
            "setweight(to_tsvector('english', coalesce({title}, '')), 'A') || setweight(to_tsvector('english', coalesce({body}, '')), 'B')",
            { stored: true }
          )
          .omit("default"),
      })
      .index(["searchVec"], { type: "gin" })
      .map("p2_articles");

    const driver = new PGliteDriver();
    const client = createClient({ schema: { article }, driver });
    try {
      await pushV1(client);

      // Idempotent second push
      const second = await pushV1(client, { dryRun: true });
      expect(second.operations).toHaveLength(0);

      // Generated column is refused on create & update at runtime
      await expect(
        client.article.create({
          data: {
            id: "bad",
            title: "x",
            body: "y",
            // @ts-expect-error generated column is read-only
            searchVec: "nope",
          },
        })
      ).rejects.toThrow();

      await client.article.create({
        data: {
          id: "a1",
          title: "Quarterly Budget Forecast",
          body: "Detailed revenue and expense projections for Q4.",
        },
      });
      await client.article.create({
        data: {
          id: "a2",
          title: "Engineering Roadmap",
          body: "Notes mentioning budget briefly in passing.",
        },
      });
      await client.article.create({
        data: {
          id: "a3",
          title: "Cooking Recipes",
          body: "Pasta and tomato sauce instructions.",
        },
      });

      // Default projection omits searchVec (omit("default"))
      const plainRow = await client.article.findUnique({ where: { id: "a1" } });
      expect(plainRow).toEqual({
        id: "a1",
        title: "Quarterly Budget Forecast",
        body: "Detailed revenue and expense projections for Q4.",
      });
      expect("searchVec" in plainRow!).toBe(false);

      // where.<col>.search on stored tsvector
      const matched = await client.article.findMany({
        where: {
          searchVec: {
            search: { query: "budget", mode: "plain", language: "english" },
          },
        },
        orderBy: {
          _relevance: {
            fields: ["searchVec"],
            search: "budget",
            language: "english",
          },
        },
        select: { id: true, title: true, _relevance: true },
      });
      // Title has weight A, body has weight B -> a1 must outrank a2; a3 excluded
      expect(matched.map((r) => r.id)).toEqual(["a1", "a2"]);
      expect(matched[0]!._relevance).toBeGreaterThan(matched[1]!._relevance);
      expect(matched[1]!._relevance).toBeGreaterThan(0);

      // Phrase search matches exact sequence only
      const phrase = await client.article.findMany({
        where: {
          body: {
            search: {
              query: "tomato sauce",
              mode: "phrase",
              language: "english",
            },
          },
        },
        select: { id: true },
      });
      expect(phrase.map((r) => r.id)).toEqual(["a3"]);

      // Websearch mode supports -exclusion
      const web = await client.article.findMany({
        where: {
          searchVec: {
            search: {
              query: "budget -roadmap",
              mode: "websearch",
              language: "english",
            },
          },
        },
        select: { id: true },
      });
      expect(web.map((r) => r.id)).toEqual(["a1"]);

      // select._relevance without orderBy._relevance is refused
      await expect(
        client.article.findMany({
          // @ts-expect-error select._relevance requires orderBy._relevance
          select: { id: true, _relevance: true },
        })
      ).rejects.toThrow("_relevance");

      // EXPLAIN with enable_seqscan=off confirms GIN index is usable on searchVec
      await driver._executeRaw("SET enable_seqscan = off");
      const explain = await driver._executeRaw<{ "QUERY PLAN": string }>(
        `EXPLAIN SELECT "id" FROM "public"."p2_articles" WHERE "searchVec" @@ plainto_tsquery('english'::regconfig, 'budget')`
      );
      await driver._executeRaw("SET enable_seqscan = on");
      const planText = explain.rows.map((r) => r["QUERY PLAN"]).join("\n");
      expect(planText).toMatch(INDEX_SCAN_RE);
    } finally {
      await client.$disconnect();
    }
  });

  it("pushes typed .index({ type: 'fulltext', language }) round-trip and enforces read-gated non-oracle on search and _relevance", async () => {
    const note = s
      .model({
        id: s.string().id(),
        ownerId: s.string(),
        secretText: s.string(),
      })
      .index(["secretText"], { type: "fulltext", language: "english" })
      .map("p2_notes");

    const driver = new PGliteDriver();
    const baseClient = createClient({ schema: { note }, driver });
    try {
      await pushV1(baseClient);

      // Idempotent round-trip for typed fulltext expression index
      const noop = await pushV1(baseClient, { dryRun: true });
      expect(noop.operations).toHaveLength(0);

      await baseClient.note.createMany({
        data: [
          {
            id: "n1",
            ownerId: "alice",
            secretText: "confidential merger merger merger blueprint",
          },
          {
            id: "n2",
            ownerId: "bob",
            secretText: "confidential merger notes",
          },
        ],
      });

      const secured = baseClient.$extends(
        extension(
          "test.gatedSearch",
          args({ userId: accepts(v.string()) }),
          rule({
            note: {
              read: {
                where: {},
                fields: {
                  secretText: gate({ ownerId: arg("userId") }),
                },
              },
            },
          } as never)
        )
      );

      // Bob searches for "merger": must NOT match or score Alice's row!
      const bobHits = await (
        secured.note.findMany as unknown as (
          args: Record<string, unknown>
        ) => Promise<{ id: string }[]>
      )({
        userId: "bob",
        where: { secretText: { search: "merger" } },
        orderBy: { _relevance: { fields: ["secretText"], search: "merger" } },
        select: { id: true, _relevance: true },
      });
      expect(bobHits.map((r: { id: string }) => r.id)).toEqual(["n2"]);

      // Charlie owns no rows -> zero hits, zero oracle leak
      const charlieHits = await (
        secured.note.findMany as unknown as (
          args: Record<string, unknown>
        ) => Promise<{ id: string }[]>
      )({
        userId: "charlie",
        orderBy: { _relevance: { fields: ["secretText"], search: "merger" } },
        select: { id: true, _relevance: true },
      });
      expect(charlieHits).toEqual([]);
    } finally {
      await baseClient.$disconnect();
    }
  });

  it("refuses tinFulltext() and lakebaseFulltext() typed fulltext indexes in preflight when extensions are missing", async () => {
    const doc = s
      .model({
        id: s.string().id(),
        body: s.string(),
      })
      .index(["body"], { type: "fulltext" })
      .map("p2_ext_docs");

    const tinClient = createClient({
      schema: { doc },
      driver: new PGliteDriver({ fulltext: tinFulltext() }),
    });
    try {
      await expect(pushV1(tinClient, { forceReset: true })).rejects.toThrow(
        TIN_RE
      );
    } finally {
      await tinClient.$disconnect();
    }

    const lbClient = createClient({
      schema: { doc },
      driver: new PGliteDriver({ fulltext: lakebaseFulltext() }),
    });
    try {
      await expect(pushV1(lbClient, { forceReset: true })).rejects.toThrow(
        LAKEBASE_RE
      );
    } finally {
      await lbClient.$disconnect();
    }
  });
});
