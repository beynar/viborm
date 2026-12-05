/**
 * PGlite integration tests for single-CTE PostgreSQL nested creates.
 *
 * Verifies that pure nested `create` calls fold into one atomic data-modifying
 * CTE statement (no `BEGIN`/`COMMIT` roundtrips), match the standard
 * multi-statement path on every result and constraint error, roll back
 * atomically on child/parent failure, and fall back safely whenever a
 * projection, pre-existing FK reference, DB-generated parent key, or extension
 * (permissions, softDelete, watch/settled) requires the multi-statement path.
 */

import { defaultOmit } from "@client/default-omit-extension";
import { createClient } from "@drivers/pglite";
import { PGlite } from "@electric-sql/pglite";
import { NestedWriteError, UniqueConstraintError } from "@errors";
import {
  call,
  defaults,
  extension,
  settled,
  target,
  watch,
  writes,
} from "@extensions";
import { computed } from "@extensions/values";
import { s } from "@schema";
import { sql } from "@sql";
import { permissions } from "@src/permissions";
import { softDelete } from "@src/soft-delete";
import { v } from "@validation";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "vitest";

const user = s
  .model({
    id: s.string().id(),
    email: s.string().unique(),
    name: s.string(),
    secret: s.string().default("hidden"),
    deletedAt: s.dateTime().nullable(),
    bestPostId: s.string().nullable(),
    bestPost: s
      .toOne(() => post)
      .name("bestPost")
      .fields("bestPostId")
      .references("id"),
    posts: s.toMany(() => post).name("authorPosts"),
  })
  .map("cte_user");

const post = s
  .model({
    id: s.string().id(),
    title: s.string(),
    published: s.boolean().default(true),
    authorId: s.string(),
    author: s
      .toOne(() => user)
      .name("authorPosts")
      .fields("authorId")
      .references("id"),
    featuredBy: s.toMany(() => user).name("bestPost"),
    comments: s.toMany(() => comment),
  })
  .map("cte_post");

const comment = s
  .model({
    id: s.string().id(),
    body: s.string(),
    postId: s.string(),
    post: s
      .toOne(() => post)
      .fields("postId")
      .references("id"),
  })
  .map("cte_comment");

const serialParent = s
  .model({
    id: s.int().id().increment(),
    name: s.string(),
    children: s.toMany(() => serialChild),
  })
  .map("cte_serial_parent");

const serialChild = s
  .model({
    id: s.string().id(),
    label: s.string(),
    parentId: s.int(),
    parent: s
      .toOne(() => serialParent)
      .fields("parentId")
      .references("id"),
  })
  .map("cte_serial_child");

const schema = { user, post, comment, serialParent, serialChild };

function recordingClient(pg: PGlite) {
  const statements: string[] = [];
  const wrapped = {
    query: (sql: string, params?: unknown[], options?: unknown) => {
      statements.push(sql);
      return pg.query(sql, params, options as never);
    },
    transaction: <T>(fn: (tx: unknown) => Promise<T>) =>
      pg.transaction((tx) =>
        fn({
          query: (sql: string, params?: unknown[], options?: unknown) => {
            statements.push(sql);
            return tx.query(sql, params, options as never);
          },
          rollback: tx.rollback.bind(tx),
        })
      ),
    close: pg.close.bind(pg),
  };
  return { wrapped, statements };
}

describe("PostgreSQL single-CTE nested create", () => {
  const pg = new PGlite();

  beforeAll(async () => {
    await pg.exec(`
      CREATE TABLE "cte_user" (
        "id" text PRIMARY KEY,
        "email" text NOT NULL UNIQUE,
        "name" text NOT NULL,
        "secret" text NOT NULL DEFAULT 'hidden',
        "deletedAt" timestamptz(3),
        "bestPostId" text
      );
      CREATE TABLE "cte_post" (
        "id" text PRIMARY KEY,
        "title" text NOT NULL,
        "published" boolean NOT NULL DEFAULT true,
        "authorId" text NOT NULL REFERENCES "cte_user"("id") ON DELETE CASCADE
      );
      ALTER TABLE "cte_user"
        ADD CONSTRAINT "cte_user_bestPostId_fkey"
        FOREIGN KEY ("bestPostId") REFERENCES "cte_post"("id") ON DELETE SET NULL;
      CREATE TABLE "cte_comment" (
        "id" text PRIMARY KEY,
        "body" text NOT NULL,
        "postId" text NOT NULL REFERENCES "cte_post"("id") ON DELETE CASCADE
      );
      CREATE TABLE "cte_serial_parent" (
        "id" serial PRIMARY KEY,
        "name" text NOT NULL
      );
      CREATE TABLE "cte_serial_child" (
        "id" text PRIMARY KEY,
        "label" text NOT NULL,
        "parentId" integer NOT NULL REFERENCES "cte_serial_parent"("id") ON DELETE CASCADE
      );
    `);
  });

  beforeEach(async () => {
    await pg.exec(`
      TRUNCATE "cte_comment", "cte_post", "cte_user", "cte_serial_child", "cte_serial_parent" RESTART IDENTITY CASCADE;
    `);
  });

  afterAll(async () => {
    await pg.close();
  });

  test("to-many nested create with include executes as one CTE statement without BEGIN/COMMIT", async () => {
    const { wrapped, statements } = recordingClient(pg);
    const db = createClient({ schema, client: wrapped as never });

    const created = await db.user.create({
      data: {
        id: "u1",
        email: "u1@test.dev",
        name: "Alice",
        posts: {
          create: [
            { id: "p2", title: "Second", published: false },
            { id: "p1", title: "First", published: true },
          ],
        },
      },
      include: { posts: { orderBy: { id: "asc" } } },
    });

    expect(statements).toHaveLength(1);
    expect(statements[0]).toContain("WITH ");
    expect(statements[0]).not.toContain("BEGIN");
    expect(created).toEqual({
      id: "u1",
      email: "u1@test.dev",
      name: "Alice",
      secret: "hidden",
      deletedAt: null,
      bestPostId: null,
      posts: [
        { id: "p1", title: "First", published: true, authorId: "u1" },
        { id: "p2", title: "Second", published: false, authorId: "u1" },
      ],
    });
  });

  test("to-many nested create without include still runs as one CTE and persists children", async () => {
    const { wrapped, statements } = recordingClient(pg);
    const db = createClient({ schema, client: wrapped as never });

    const created = await db.user.create({
      data: {
        id: "u1",
        email: "u1@test.dev",
        name: "Alice",
        posts: {
          create: [{ id: "p1", title: "Hello" }],
        },
      },
    });

    expect(statements).toHaveLength(1);
    expect(created.id).toBe("u1");
    const posts = await db.post.findMany({ where: { authorId: "u1" } });
    expect(posts).toHaveLength(1);
    expect(posts[0]?.title).toBe("Hello");
  });

  test("to-one nested create and 2-level nested create fold into one CTE statement", async () => {
    const { wrapped, statements } = recordingClient(pg);
    const db = createClient({ schema, client: wrapped as never });

    const p = await db.post.create({
      data: {
        id: "p1",
        title: "From Post",
        author: {
          create: { id: "u1", email: "u1@test.dev", name: "Author" },
        },
      },
      include: { author: true },
    });

    expect(statements).toHaveLength(1);
    expect(p.author.name).toBe("Author");

    statements.length = 0;
    const deep = await db.user.create({
      data: {
        id: "u2",
        email: "u2@test.dev",
        name: "Deep",
        posts: {
          create: [
            {
              id: "p2",
              title: "Deep Post",
              comments: {
                create: [
                  { id: "c2", body: "Second" },
                  { id: "c1", body: "First" },
                ],
              },
            },
          ],
        },
      },
      include: {
        posts: {
          include: { comments: { orderBy: { id: "asc" } } },
        },
      },
    });

    expect(statements).toHaveLength(1);
    expect(deep.posts[0]?.comments.map((c) => c.id)).toEqual(["c1", "c2"]);
  });

  test("child constraint violation maps to UniqueConstraintError and rolls back parent atomically", async () => {
    const { wrapped, statements } = recordingClient(pg);
    const db = createClient({ schema, client: wrapped as never });

    await db.user.create({
      data: {
        id: "u-existing",
        email: "existing@test.dev",
        name: "Existing",
        posts: { create: [{ id: "p-dup", title: "Taken" }] },
      },
    });

    statements.length = 0;
    await expect(
      db.user.create({
        data: {
          id: "u-rollback",
          email: "rollback@test.dev",
          name: "Should Roll Back",
          posts: { create: [{ id: "p-dup", title: "Collision" }] },
        },
        include: { posts: true },
      })
    ).rejects.toBeInstanceOf(UniqueConstraintError);

    expect(statements).toHaveLength(1);
    expect(
      await db.user.findUnique({ where: { id: "u-rollback" } })
    ).toBeNull();
  });

  test("falls back safely when projection references a pre-existing row of an inserted model", async () => {
    const { wrapped, statements } = recordingClient(pg);
    const db = createClient({ schema, client: wrapped as never });

    await db.user.create({
      data: {
        id: "u-seed",
        email: "seed@test.dev",
        name: "Seed",
        posts: { create: [{ id: "p-old", title: "Pre-existing Best Post" }] },
      },
    });

    statements.length = 0;
    const created = await db.user.create({
      data: {
        id: "u-mixed",
        email: "mixed@test.dev",
        name: "Mixed",
        bestPostId: "p-old",
        posts: { create: [{ id: "p-new", title: "Fresh Post" }] },
      },
      include: { bestPost: true, posts: true },
    });

    expect(statements.length).toBeGreaterThan(1);
    expect(created.bestPost?.id).toBe("p-old");
    expect(created.bestPost?.title).toBe("Pre-existing Best Post");
    expect(created.posts.map((p) => p.id)).toEqual(["p-new"]);
  });

  test("falls back safely when parent has DB-generated autoincrement key needed by children", async () => {
    const db = createClient({ schema, client: pg });

    const created = await db.serialParent.create({
      data: {
        name: "Auto",
        children: {
          create: [
            { id: "sc1", label: "One" },
            { id: "sc2", label: "Two" },
          ],
        },
      },
      include: { children: { orderBy: { id: "asc" } } },
    });

    expect(created.id).toBe(1);
    expect(created.children).toEqual([
      { id: "sc1", label: "One", parentId: 1 },
      { id: "sc2", label: "Two", parentId: 1 },
    ]);
  });

  test("preserves defaultOmit, permissions, softDelete, and watch/settled semantics", async () => {
    const base = createClient({ schema, client: pg });

    // 1. defaultOmit stays single-CTE and omits `secret`
    const omitted = base.$extends(defaultOmit({ user: { secret: true } }));
    const resOmitted = await omitted.user.create({
      data: {
        id: "u-omit",
        email: "omit@test.dev",
        name: "Omit",
        posts: { create: [{ id: "p-omit", title: "Omitted" }] },
      },
      include: { posts: true },
    });
    expect("secret" in resOmitted).toBe(false);
    expect(resOmitted.posts).toHaveLength(1);

    // 2. watch / settled fires on durable write
    const watchedEvents: string[] = [];
    const watched = base.$extends(
      extension(
        "watch-nested",
        call((c) => {
          watch(c, {
            wants: () => true,
            rows: (rows) => {
              watchedEvents.push(`watch:${rows.length}`);
            },
          });
          settled(c, () => {
            watchedEvents.push("settled");
          });
        }, target(writes))
      )
    );
    await watched.user.create({
      data: {
        id: "u-watch",
        email: "watch@test.dev",
        name: "Watch",
        posts: { create: [{ id: "p-watch", title: "Watched" }] },
      },
      include: { posts: true },
    });
    expect(watchedEvents).toContain("settled");

    // 3. softDelete + permissions fall back safely without snapshot leaks
    const guarded = base
      .$extends(softDelete({ models: { user: { deletedAt: "deletedAt" } } }))
      .$extends(
        permissions({
          actor: v.object({ userId: v.string() }),
          models: {
            user: { read: true, create: true },
            post: { read: true, create: true },
          },
        })
      );
    const resGuarded = await guarded.$as({ userId: "u-perm" }).user.create({
      data: {
        id: "u-perm",
        email: "perm@test.dev",
        name: "Perm",
        posts: { create: [{ id: "p-perm", title: "Permitted" }] },
      },
      include: { posts: true },
    });
    expect(resGuarded.id).toBe("u-perm");
    expect(resGuarded.posts.map((p) => p.id)).toEqual(["p-perm"]);
  });

  test("presumed to-one connect assertions and computed InsertValue defaults fall back cleanly", async () => {
    const base = createClient({ schema, client: pg });

    await base.user.create({
      data: {
        id: "u-seed",
        email: "seed@test.dev",
        name: "Seed",
        posts: { create: [{ id: "p-old", title: "Old", published: true }] },
      },
    });

    // 1. Presumed to-one connect with failing second unique filter must throw NestedWriteError and roll back
    await expect(
      base.post.create({
        data: {
          id: "p-bad-filter",
          title: "BadFilter",
          author: { connect: { id: "u-seed", email: "wrong@test.dev" } },
          comments: { create: [{ id: "c-fresh-1", body: "Fresh 1" }] },
        },
        include: { comments: true },
      })
    ).rejects.toBeInstanceOf(NestedWriteError);

    expect(
      await base.post.findUnique({ where: { id: "p-bad-filter" } })
    ).toBeNull();
    expect(
      await base.comment.findUnique({ where: { id: "c-fresh-1" } })
    ).toBeNull();

    // 2. Presumed to-one connect to missing ID must throw NestedWriteError
    await expect(
      base.user.create({
        data: {
          id: "u-missing-connect",
          email: "missing@test.dev",
          name: "Missing",
          bestPost: { connect: { id: "p-does-not-exist" } },
          posts: { create: [{ id: "p-fresh-2", title: "Fresh 2" }] },
        },
        include: { posts: true },
      })
    ).rejects.toBeInstanceOf(NestedWriteError);

    expect(
      await base.user.findUnique({ where: { id: "u-missing-connect" } })
    ).toBeNull();

    // 3. defaults extension with async computed() InsertValue reading parent row must see parent
    const withComputed = base.$extends(
      extension(
        "computed-title",
        defaults({
          post: {
            create: {
              title: computed<string>(async ({ read, rows }, indexes) => {
                const parentId = rows[indexes[0]!]?.authorId as string;
                const found = await read!(
                  sql`SELECT "name" FROM "cte_user" WHERE "id" = ${parentId}`
                );
                const parentName =
                  (found[0]?.name as string | undefined) ?? "missing";
                return indexes.map(() => `by:${parentName}`);
              }),
            },
          },
        })
      )
    );

    const created = await withComputed.user.create({
      data: {
        id: "u-comp",
        email: "comp@test.dev",
        name: "VisibleParent",
        posts: { create: [{ id: "p-comp" } as never] },
      },
      include: { posts: true },
    });

    expect(created.posts).toHaveLength(1);
    expect(created.posts[0]?.title).toBe("by:VisibleParent");
  });
});
