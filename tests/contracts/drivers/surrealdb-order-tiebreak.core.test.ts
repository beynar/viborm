import { createClient } from "@client/client";
import { SurrealDriver } from "@drivers/surrealdb";
import { defaults, extension } from "@extensions";
import { s } from "@schema";
import { describe, expect, it } from "vitest";

const owner = s.model({
  id: s.int().id(),
  profile: s.toOne(() => post),
  posts: s.toMany(() => post).name("authorPosts"),
});

const post = s
  .model({
    id: s.int().id(),
    group: s.string(),
    title: s.string(),
    slug: s.string(),
    ownerId: s.int(),
    authorId: s.int(),
    createdAt: s.dateTime(),
    owner: s
      .toOne(() => owner)
      .fields("ownerId")
      .references("id"),
    author: s
      .toOne(() => owner)
      .name("authorPosts")
      .fields("authorId")
      .references("id"),
  })
  .index(["createdAt"])
  .index(["slug"], { unique: true })
  .index(["group", "createdAt"])
  .index(["authorId", "createdAt"]);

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
  return { db: createClient({ schema: { owner, post }, driver }), sent };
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

  it("walks a single-column descending index directly and keeps the cutoff for mixed or compound-index orders", async () => {
    const { db, sent } = scriptedSurreal();

    // Single-column index on createdAt: implicit createdAt DESC, id DESC walks
    // the index backward directly without a redundant cutoff pre-query.
    await db.post.findMany({
      select: { id: true },
      orderBy: { createdAt: "desc" },
      take: 2,
      skip: 3,
    });
    expect(sent[0]).not.toContain("LIMIT 1 START 4");
    expect(sent[0]).toMatch(DESC_TIE_RE);

    // Explicit mixed direction still needs the cutoff.
    await db.post.findMany({
      select: { id: true },
      orderBy: [{ createdAt: "desc" }, { id: "asc" }],
      take: 2,
      skip: 3,
    });
    expect(sent[1]).toContain("LIMIT 1 START 4");

    // Field covered only by a compound index (group, createdAt) keeps the cutoff.
    await db.post.findMany({
      select: { id: true },
      orderBy: { group: "desc" },
      take: 2,
      skip: 3,
    });
    expect(sent[2]).toContain("LIMIT 1 START 4");

    // Single-column UNIQUE index keeps the cutoff (SurrealDB 4.0.0 does not
    // walk a UNIQUE index directly for `slug DESC, id DESC`).
    await db.post.findMany({
      select: { id: true },
      orderBy: { slug: "desc" },
      take: 2,
      skip: 3,
    });
    expect(sent[3]).toContain("LIMIT 1 START 4");

    // 1:1 FK (unique index only) keeps the cutoff.
    await db.post.findMany({
      select: { id: true },
      orderBy: { ownerId: "desc" },
      take: 2,
      skip: 3,
    });
    expect(sent[4]).toContain("LIMIT 1 START 4");

    // FK covered by a compound index (authorId, createdAt) keeps the cutoff.
    await db.post.findMany({
      select: { id: true },
      orderBy: { authorId: "desc" },
      take: 2,
      skip: 3,
    });
    expect(sent[5]).toContain("LIMIT 1 START 4");
  });

  it("skips the table-wide descending cutoff on direct primary-key lookups", async () => {
    const { db, sent } = scriptedSurreal();

    await db.post.findFirst({
      select: { id: true },
      where: { id: 1 },
      orderBy: [{ createdAt: "desc" }, { id: "asc" }],
    });
    expect(sent[0]).not.toContain("START");

    await db.post.findFirst({
      select: { id: true },
      where: { id: 1 },
      orderBy: { group: "desc" },
    });
    expect(sent[1]).not.toContain("START");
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
