import { createClient } from "@client/client";
import { SurrealDriver } from "@drivers/surrealdb";
import { defaults, extension } from "@extensions";
import { s } from "@schema";
import { describe, expect, it } from "vitest";

const post = s
  .model({
    id: s.int().id(),
    title: s.string(),
    createdAt: s.dateTime(),
  })
  .index(["createdAt"]);

function scriptedSurreal() {
  const sent: string[] = [];
  const query = async (sql: string) => {
    sent.push(sql);
    return sql.split(";").map(() => []);
  };
  const sdk = {
    query,
    beginTransaction: async () => ({
      query,
      commit: async () => undefined,
      cancel: async () => undefined,
    }),
  };
  const driver = new SurrealDriver({ client: sdk as never });
  return { db: createClient({ schema: { post }, driver }), sent };
}

const DESC_TIE_RE = /ORDER BY\s+`?createdAt`?\s+DESC,\s+`?id`?\s+DESC/i;
const MIXED_ASC_TIE_RE =
  /ORDER BY\s+`?createdAt`?\s+DESC,\s+`?title`?\s+ASC,\s+`?id`?\s+ASC/i;
const UNORDERED_ASC_RE = /ORDER BY\s+`?id`?\s+ASC/i;
const BACKWARD_ASC_TIE_RE = /ORDER BY\s+`?createdAt`?\s+ASC,\s+`?id`?\s+ASC/i;
const LIMITED_WRITE_ASC_RE = /ORDER BY\s+`?id`?\s+ASC\s+LIMIT\s+1\b/i;

describe("SurrealDB implicit PK tie-break direction", () => {
  it("aligns the implicit PK tie-breaker with the last orderBy term", async () => {
    const { db, sent } = scriptedSurreal();

    await db.post.findMany({
      select: { id: true },
      orderBy: { createdAt: "desc" },
      take: 5,
    });
    expect(sent[0]).toMatch(DESC_TIE_RE);

    await db.post.findMany({
      select: { id: true },
      orderBy: [{ createdAt: "desc" }, { title: "asc" }],
      take: 5,
    });
    expect(sent[1]).toMatch(MIXED_ASC_TIE_RE);

    await db.post.findMany({
      select: { id: true },
      take: 5,
    });
    expect(sent[2]).toMatch(UNORDERED_ASC_RE);

    await db.post.findMany({
      select: { id: true },
      orderBy: { createdAt: "desc" },
      take: -2,
    });
    expect(sent[3]).toMatch(BACKWARD_ASC_TIE_RE);
  });

  it("keeps the indexed range cutoff on descending pages over a single-column index", async () => {
    const { db, sent } = scriptedSurreal();

    await db.post.findMany({
      select: { id: true },
      orderBy: { createdAt: "desc" },
      take: 2,
      skip: 3,
    });
    expect(sent[0]).toContain("LIMIT 1 START 4");
    expect(sent[0]).toMatch(DESC_TIE_RE);
  });

  it("skips the table-wide descending cutoff on direct primary-key lookups", async () => {
    const { db, sent } = scriptedSurreal();

    await db.post.findFirst({
      select: { id: true },
      where: { id: 1 },
      orderBy: { createdAt: "desc" },
    });
    expect(sent[0]).not.toContain("START");
  });

  it("keeps ascending key order on limited writes even under a descending read default", async () => {
    const { db, sent } = scriptedSurreal();
    const withDefaultDesc = db.$extends(
      extension(
        "desc-default",
        defaults({ post: { orderBy: { createdAt: "desc" } } })
      )
    );

    await withDefaultDesc.post.deleteMany({ limit: 1 });
    expect(sent[0]).toMatch(LIMITED_WRITE_ASC_RE);
    expect(sent[0]).not.toMatch(DESC_TIE_RE);
  });
});
