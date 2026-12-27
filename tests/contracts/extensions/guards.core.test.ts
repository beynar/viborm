/**
 * `guards()` on a client, on in-memory SQLite. Every refused call is also
 * run without the guards, in a transaction rolled back, so a test never
 * refuses a call the language does not have.
 */

import { createClient } from "@client/client";
import { QueryError } from "@errors";
import { s } from "@schema";
import { defaultOmit } from "@src/client/default-omit-extension";
import { type GuardsConfig, guards, slowQueries } from "@src/guards";
import { call, extension, sql, target } from "@src/index";
import { permissions } from "@src/permissions";
import { softDelete } from "@src/soft-delete";
import { createInMemorySQLite3Driver } from "@tests/fixtures/drivers/sqlite3";
import { failure } from "@tests/fixtures/failure";
import { syncLiveSchema } from "@tests/fixtures/sync-schema";
import { v } from "@validation";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

const user = s.model({
  id: s.string().id(),
  name: s.string(),
  // A field named as an update's envelope is.
  data: s.json().nullable(),
  posts: s.toMany(() => post),
});
const post = s.model({
  id: s.string().id(),
  title: s.string(),
  labels: s.string().array().default([]),
  optLabels: s.string().array().nullable(),
  deletedAt: s.dateTime().nullable(),
  authorId: s.string().nullable(),
  author: s
    .toOne(() => user)
    .fields("authorId")
    .references("id"),
  comments: s.toMany(() => comment),
  tags: s.toMany(() => tag),
});
const comment = s.model({
  id: s.string().id(),
  body: s.string(),
  postId: s.string().nullable(),
  post: s
    .toOne(() => post)
    .fields("postId")
    .references("id"),
});
const tag = s.model({ id: s.string().id(), posts: s.toMany(() => post) });
const folder = s.model({
  id: s.string().id(),
  parentId: s.string().nullable(),
  parent: s
    .toOne(() => folder)
    .fields("parentId")
    .references("id"),
  children: s.toMany(() => folder),
});
/** A polymorphic to-one, and a polymorphic collection. */
const board = s.model({
  id: s.string().id(),
  cover: s.toOne({ post: () => post, tag: () => tag }).optional(),
  items: s.toMany({ post: () => post, tag: () => tag }),
});
const schema = { user, post, comment, tag, folder, board };

const createBase = () =>
  createClient({ schema, driver: createInMemorySQLite3Driver() });
type Base = ReturnType<typeof createBase>;

let base: Base;
beforeAll(async () => {
  base = createBase();
  await syncLiveSchema(base);
  await base.user.create({
    data: {
      id: "u1",
      name: "Ada",
      posts: {
        create: {
          id: "p1",
          title: "one",
          comments: { create: { id: "c1", body: "first" } },
          tags: { create: { id: "t1" } },
        },
      },
    },
  });
  await base.folder.create({ data: { id: "f1" } });
  await base.board.create({
    data: {
      id: "b1",
      cover: { connect: { type: "post", where: { id: "p1" } } },
      items: { connect: { type: "post", where: { id: "p1" } } },
    },
  });
});
afterAll(() => base.$disconnect());

/** A call, made on whichever client it is given. */
type Call = (db: Pick<Base, keyof typeof schema>) => PromiseLike<unknown>;

const undo = new Error("undo");

/** Rethrows what a transaction failed with, but for the `undo` it ends with. */
async function undone(transaction: PromiseLike<unknown>): Promise<void> {
  const error = await failure(transaction);
  if (error !== undo) throw error;
}

/** `make` is a call of the language, and `config` refuses it: how. */
async function refusal(config: GuardsConfig, make: Call) {
  await undone(
    base.$transaction(async (tx) => {
      await make(tx);
      throw undo;
    })
  );
  const error = await failure(make(base.$extends(guards(config))));
  if (!(error instanceof QueryError)) throw error;
  return error;
}

/** `make` runs under `config`. */
async function passes(config: GuardsConfig, make: Call): Promise<void> {
  await undone(
    base.$extends(guards(config)).$transaction(async (tx) => {
      await make(tx);
      throw undo;
    })
  );
}

const requireTake = { requireTake: true };
const maxTake = { maxTake: 500 };
const requireWhere = { requireWhere: true };

describe("root calls", () => {
  test("requireTake: a findMany without take, named in the error", async () => {
    const error = await refusal(requireTake, (db) => db.user.findMany());
    expect(error.message).toBe(
      "guards: user.findMany refused by requireTake: take is missing."
    );
    expect(error.meta).toMatchObject({
      model: "user",
      operation: "findMany",
      reason: "requireTake",
      field: "take",
    });
    await refusal(requireTake, (db) => db.user.findMany({ take: undefined }));
    await passes(requireTake, (db) => db.user.findMany({ take: 10_000 }));
  });

  test("requireTake: no other read", async () => {
    await passes(requireTake, (db) => db.user.findFirst());
    await passes(requireTake, (db) =>
      db.user.findUnique({ where: { id: "" } })
    );
    await passes(requireTake, (db) => db.user.count());
    await passes(requireTake, (db) => db.user.aggregate({ _count: true }));
    await passes(requireTake, (db) => db.user.groupBy({ by: ["name"] }));
  });

  test("maxTake: more rows in either direction, never a clamp", async () => {
    const error = await refusal(maxTake, (db) =>
      db.user.findMany({ take: 501 })
    );
    expect(error.message).toBe(
      "guards: user.findMany refused by maxTake: take is 501, over the 500 allowed."
    );
    expect(error.meta).toMatchObject({ reason: "maxTake", field: "take" });
    await refusal(maxTake, (db) => db.user.findMany({ take: -1000 }));
    for (const take of [500, -500, 0, undefined])
      await passes(maxTake, (db) => db.user.findMany({ take }));
  });

  test("requireWhere: updateMany and deleteMany that state no condition", async () => {
    const error = await refusal(requireWhere, (db) => db.post.deleteMany());
    expect(error.message).toBe(
      "guards: post.deleteMany refused by requireWhere: where states no condition, so it could reach every row."
    );
    expect(error.meta).toMatchObject({
      model: "post",
      operation: "deleteMany",
      reason: "requireWhere",
      field: "where",
    });
    await refusal(requireWhere, (db) => db.post.deleteMany({ where: {} }));
    await refusal(requireWhere, (db) =>
      db.post.deleteMany({ where: { AND: [{}, { NOT: [] }] } })
    );
    await refusal(requireWhere, (db) =>
      db.post.updateMany({ data: { title: "x" } })
    );
    await refusal(requireWhere, (db) =>
      db.user.deleteMany({
        where: { OR: [{ posts: { every: {} } }, { id: "u1" }] },
      })
    );
    await refusal(requireWhere, (db) =>
      db.user.deleteMany({ where: { NOT: { OR: [] } } })
    );
    await refusal(requireWhere, (db) =>
      db.post.deleteMany({ where: { author: { is: { name: undefined } } } })
    );
    await refusal(requireWhere, (db) =>
      db.post.deleteMany({ where: { author: { AND: [] } } })
    );
    await refusal(requireWhere, (db) =>
      db.post.deleteMany({ where: { author: { posts: { every: {} } } } })
    );
    await refusal(requireWhere, (db) =>
      db.post.deleteMany({
        where: { OR: [{ author: { name: undefined } }, { id: "p1" }] },
      })
    );
    await refusal(requireWhere, (db) =>
      db.folder.deleteMany({ where: { parent: { recurse: true, every: {} } } })
    );
    await refusal(requireWhere, (db) =>
      db.folder.deleteMany({
        where: { children: { recurse: true, self: true, some: {} } },
      })
    );
    await refusal(requireWhere, (db) =>
      db.folder.deleteMany({
        where: { parent: { recurse: true, self: true, some: {} } },
      })
    );
    await refusal(requireWhere, (db) =>
      db.user.deleteMany({ where: { posts: { none: { OR: [] } } } })
    );
    await refusal(requireWhere, (db) =>
      db.post.deleteMany({ where: { author: { isNot: { OR: [] } } } })
    );
    await refusal(requireWhere, (db) =>
      db.post.deleteMany({ where: { NOT: { author: { is: { OR: [] } } } } })
    );
    await refusal(requireWhere, (db) =>
      db.user.deleteMany({ where: { NOT: { posts: { some: { OR: [] } } } } })
    );
    await refusal(requireWhere, (db) =>
      db.post.deleteMany({ where: { id: { notIn: [] } } })
    );
    await refusal(requireWhere, (db) =>
      db.post.deleteMany({
        where: { title: { notIn: [], mode: "insensitive" } },
      })
    );
    await refusal(requireWhere, (db) =>
      db.post.deleteMany({
        where: { title: { mode: "insensitive", not: { in: [] } } },
      })
    );
    await refusal(requireWhere, (db) =>
      db.post.deleteMany({ where: { NOT: { id: { in: [] } } } })
    );
    await refusal(requireWhere, (db) =>
      db.board.deleteMany({
        where: {
          items: { none: { type: "post", isNot: { title: undefined } } },
        },
      })
    );
    await refusal(requireWhere, (db) =>
      db.board.deleteMany({
        where: { NOT: { items: { some: { type: "post", isNot: {} } } } },
      })
    );
    await refusal(requireWhere, (db) =>
      db.board.deleteMany({
        where: {
          NOT: { cover: { type: "post", isNot: { title: undefined } } },
        },
      })
    );
    class Dto {}
    await refusal(requireWhere, (db) =>
      db.user.deleteMany({
        where: { posts: Object.assign(new Dto(), { every: {} }) },
      })
    );
    await refusal(requireWhere, (db) =>
      db.post.deleteMany({
        where: { id: Object.assign(new Dto(), { notIn: [] }) },
      })
    );
    await refusal(requireWhere, (db) =>
      db.post.deleteMany({
        where: { author: Object.assign(new Dto(), { name: undefined }) },
      })
    );
    await refusal(requireWhere, (db) =>
      db.post.deleteMany({ where: { labels: { hasEvery: [] } } })
    );
    await passes(requireWhere, (db) =>
      db.post.deleteMany({ where: { optLabels: { hasEvery: [] } } })
    );
    await passes(requireWhere, (db) =>
      db.board.deleteMany({ where: { cover: { type: "post", is: {} } } })
    );
    await passes(requireWhere, (db) =>
      db.post.deleteMany({ where: { OR: [] } })
    );
    await passes(requireWhere, (db) =>
      db.post.deleteMany({ where: { authorId: null } })
    );
    await passes(requireWhere, (db) =>
      db.post.updateMany({ where: { id: "p1" }, data: { title: "x" } })
    );
    await passes(requireWhere, (db) => db.post.findMany());
  });

  test("maxTake caps take on groupBy, findFirst, count, and aggregate", async () => {
    await refusal({ maxTake: 5 }, (db) =>
      db.post.groupBy({ by: ["authorId"], take: 10 })
    );
    await refusal({ maxTake: 5 }, (db) => db.post.findFirst({ take: 10 }));
    await refusal({ maxTake: 5 }, (db) => db.post.count({ take: 10 }));
    await refusal({ maxTake: 5 }, (db) =>
      db.post.aggregate({ _count: true, take: 10 })
    );
    await passes({ maxTake: 5 }, (db) =>
      db.post.groupBy({ by: ["authorId"], take: 5 })
    );
    await passes({ maxTake: 5 }, (db) => db.post.findFirst({ take: 5 }));
  });

  test("a guard left off refuses nothing", async () => {
    await passes({ maxTake: 500, requireTake: false }, (db) =>
      db.user.findMany({ include: { posts: true } })
    );
    await passes(requireTake, (db) => db.comment.deleteMany());
  });

  test("the configuration read when it was made, not later", async () => {
    const config = { requireTake: true };
    const db = base.$extends(guards(config));
    config.requireTake = false;
    await expect(db.user.findMany()).rejects.toThrow("requireTake");
  });

  test("what is no argument at all is validation's to refuse", async () => {
    const db = base.$extends(
      guards({ requireTake: true, maxTake: 500, requireWhere: true })
    );
    const untyped = (
      operation: "findMany" | "deleteMany" | "update" | "create",
      args: unknown
    ) => failure(Reflect.apply(db.user[operation], db.user, [args]));
    for (const error of [
      await untyped("findMany", 5),
      await untyped("deleteMany", 5),
      await untyped("findMany", { take: "1000" }),
      await untyped("findMany", { take: 5, include: { posts: 5 } }),
      await untyped("findMany", { take: 5, include: 5 }),
      await untyped("create", { data: 5 }),
      await untyped("update", { where: { id: "u1" }, data: { posts: 5 } }),
      await untyped("update", {
        where: { id: "u1" },
        data: { posts: { deleteMany: 5 } },
      }),
      await untyped("update", {
        where: { id: "u1" },
        data: { posts: { updateMany: 5 } },
      }),
      await failure(
        Reflect.apply(db.board.findMany, db.board, [
          { take: 5, include: { cover: { post: 5 } } },
        ])
      ),
    ])
      expect(error).toMatchObject({ name: "ValidationError" });
  });

  test("a raw statement is not read", async () => {
    const db = base.$extends(guards({ requireTake: true, requireWhere: true }));
    expect(await db.$queryRaw(sql`SELECT 1 AS one`)).toEqual([{ one: 1 }]);
  });
});

describe("nested reads", () => {
  test.each<[string, Call, string]>([
    [
      "include: true",
      (db) => db.user.findFirst({ include: { posts: true } }),
      "include.posts.take",
    ],
    [
      "a node without take",
      (db) =>
        db.user.findFirst({ include: { posts: { where: { title: "x" } } } }),
      "include.posts.take",
    ],
    [
      "select",
      (db) =>
        db.user.findFirst({ select: { posts: { select: { id: true } } } }),
      "select.posts.take",
    ],
    [
      "inside a to-many",
      (db) =>
        db.user.findFirst({
          include: { posts: { take: 5, include: { comments: true } } },
        }),
      "include.posts.include.comments.take",
    ],
    [
      "inside a to-one",
      (db) =>
        db.comment.findFirst({
          select: { post: { select: { tags: { select: { id: true } } } } },
        }),
      "select.post.select.tags.take",
    ],
    [
      "in what a write returns",
      (db) =>
        db.user.update({
          where: { id: "u1" },
          data: { name: "x" },
          include: { posts: true },
        }),
      "include.posts.take",
    ],
    [
      "a polymorphic collection, whole",
      (db) => db.board.findFirst({ include: { items: true } }),
      "include.items.variants.post.take",
    ],
    [
      "a variant that is read and not named",
      (db) =>
        db.board.findFirst({
          include: { items: { variants: { post: { take: 5 } } } },
        }),
      "include.items.variants.tag.take",
    ],
    [
      "inside one variant of a collection",
      (db) =>
        db.board.findFirst({
          include: {
            items: {
              only: ["tag"],
              variants: { tag: { take: 5, include: { posts: true } } },
            },
          },
        }),
      "include.items.variants.tag.include.posts.take",
    ],
    [
      "inside one variant of a polymorphic to-one",
      (db) =>
        db.board.findFirst({
          include: { cover: { post: { include: { comments: true } } } },
        }),
      "include.cover.post.include.comments.take",
    ],
    [
      "a recursive read without its budget",
      (db) => db.folder.findFirst({ include: { children: { recurse: true } } }),
      "include.children.recurse.maxOccurrences",
    ],
    [
      "a recursive read with other options",
      (db) =>
        db.folder.findFirst({
          include: { children: { recurse: { depth: 3 } } },
        }),
      "include.children.recurse.maxOccurrences",
    ],
  ])("requireTake: %s", async (_, make, path) => {
    const { meta, message } = await refusal(requireTake, make);
    expect(meta).toMatchObject({ reason: "requireTake", field: path });
    expect(message).toContain(`${path} is missing`);
  });

  test.each<[string, Call, string]>([
    [
      "forwards",
      (db) => db.user.findFirst({ include: { posts: { take: 1000 } } }),
      "include.posts.take",
    ],
    [
      "backwards",
      (db) => db.user.findFirst({ include: { posts: { take: -1000 } } }),
      "include.posts.take",
    ],
    [
      "in a variant",
      (db) =>
        db.board.findFirst({
          include: { items: { variants: { tag: { take: 501 } } } },
        }),
      "include.items.variants.tag.take",
    ],
    [
      "a recursive read's budget",
      (db) =>
        db.folder.findFirst({
          include: { children: { recurse: { maxOccurrences: 501 } } },
        }),
      "include.children.recurse.maxOccurrences",
    ],
  ])("maxTake: %s", async (_, make, path) => {
    const { meta } = await refusal(maxTake, make);
    expect(meta).toMatchObject({ reason: "maxTake", field: path });
  });

  test("a bounded read, a to-one, a count and a relation turned off pass", async () => {
    const both = { requireTake: true, maxTake: 500 };
    for (const make of [
      (db) =>
        db.user.findMany({
          take: 5,
          include: {
            posts: { take: 500, include: { author: true, comments: false } },
          },
        }),
      (db) => db.comment.findFirst({ include: { post: true } }),
      (db) =>
        db.user.findFirst({
          select: { id: true, _count: true, posts: undefined },
        }),
      (db) =>
        db.board.findFirst({
          include: {
            cover: true,
            items: { only: ["tag"], variants: { tag: { take: 5 } } },
          },
        }),
      (db) => db.board.findFirst({ include: { cover: { post: true } } }),
      (db) => db.board.findFirst({ include: { items: { only: [] } } }),
      (db) => db.folder.findFirst({ include: { parent: { recurse: true } } }),
      (db) =>
        db.folder.findFirst({
          include: { children: { recurse: { maxOccurrences: 500 } } },
        }),
    ] satisfies Call[])
      await passes(both, make);
  });

  test("one selection used in two places is read in both", async () => {
    // Bounded for the to-one it is read under first, not for the list.
    const shared = { include: { comments: { take: 5 }, tags: true } } as const;
    const { meta } = await refusal({ requireTake: true }, (db) =>
      db.board.findFirst({
        include: {
          cover: { post: { include: { comments: { take: 5 } } } },
          items: { only: ["post"], variants: { post: { take: 1, ...shared } } },
        },
      })
    );
    expect(meta.field).toBe("include.items.variants.post.include.tags.take");

    const id = { select: { id: true } } as const;
    const { meta: second } = await refusal({ requireTake: true }, (db) =>
      db.comment.findFirst({
        select: { post: { select: { author: id, comments: id } } },
      })
    );
    expect(second.field).toBe("select.post.select.comments.take");
  });

  test("arguments that contain themselves end", async () => {
    const include: Record<string, unknown> = {};
    include.author = { include: { posts: { take: 1, include } } };
    const db = base.$extends(guards({ requireTake: true }));
    const error = await failure(
      Reflect.apply(db.post.findFirst, db.post, [{ include }])
    );
    // The walk ended, and what follows it refuses them.
    expect(String(error)).not.toContain("guards:");
  });

  test("a variant the schema does not have is validation's to refuse", async () => {
    const db = base.$extends(guards({ requireTake: true }));
    const error = await failure(
      Reflect.apply(db.board.findFirst, db.board, [
        { include: { items: { only: ["film", 5] } } },
      ])
    );
    expect(error).toMatchObject({ name: "ValidationError" });
  });
});

describe("nested writes", () => {
  const where = { id: "u1" };
  test.each<[string, Call, string]>([
    [
      "deleteMany: {}",
      (db) => db.user.update({ where, data: { posts: { deleteMany: {} } } }),
      "data.posts.deleteMany",
    ],
    [
      "deleteMany: [{}]",
      (db) =>
        db.user.update({
          where,
          data: { posts: { deleteMany: [{ id: "p1" }, {}] } },
        }),
      "data.posts.deleteMany[1]",
    ],
    [
      "updateMany without where",
      (db) =>
        db.user.update({
          where,
          data: { posts: { updateMany: { data: { title: "x" } } } },
        }),
      "data.posts.updateMany.where",
    ],
    [
      "updateMany in a list",
      (db) =>
        db.user.update({
          where,
          data: {
            posts: { updateMany: [{ where: {}, data: { title: "x" } }] },
          },
        }),
      "data.posts.updateMany[0].where",
    ],
    [
      "inside a nested update of a list",
      (db) =>
        db.user.update({
          where,
          data: {
            posts: {
              update: {
                where: { id: "p1" },
                data: { comments: { deleteMany: {} } },
              },
            },
          },
        }),
      "data.posts.update.data.comments.deleteMany",
    ],
    [
      "inside a nested updateMany that has a where",
      (db) =>
        db.user.update({
          where,
          data: {
            posts: {
              updateMany: {
                where: { id: "p1" },
                data: { comments: { deleteMany: {} } },
              },
            },
          },
        }),
      "data.posts.updateMany.data.comments.deleteMany",
    ],
    [
      "inside a to-one update",
      (db) =>
        db.comment.update({
          where: { id: "c1" },
          data: { post: { update: { tags: { deleteMany: {} } } } },
        }),
      "data.post.update.tags.deleteMany",
    ],
    [
      "inside a to-one update's envelope",
      (db) =>
        db.comment.update({
          where: { id: "c1" },
          data: {
            post: { update: { data: { tags: { deleteMany: {} } } } },
          },
        }),
      "data.post.update.data.tags.deleteMany",
    ],
    [
      "inside the envelope of a target that has a field named data",
      (db) =>
        db.post.update({
          where: { id: "p1" },
          data: {
            author: {
              update: {
                where: {},
                data: { posts: { updateMany: { data: { title: "x" } } } },
              },
            },
          },
        }),
      "data.author.update.data.posts.updateMany.where",
    ],
    [
      "inside a bare to-one update setting a field named data to a primitive",
      (db) =>
        db.post.update({
          where: { id: "p1" },
          data: {
            author: {
              update: {
                data: "hello",
                posts: { updateMany: { data: { title: "x" } } },
              },
            },
          },
        }),
      "data.author.update.posts.updateMany.where",
    ],
    [
      "inside a nested upsert",
      (db) =>
        db.user.update({
          where,
          data: {
            posts: {
              upsert: {
                where: { id: "p1" },
                create: { id: "p9", title: "x" },
                update: { tags: { deleteMany: {} } },
              },
            },
          },
        }),
      "data.posts.upsert.update.tags.deleteMany",
    ],
    [
      "inside an upsert under a create",
      (db) =>
        db.user.create({
          data: {
            id: "u9",
            name: "x",
            posts: {
              upsert: {
                where: { id: "p1" },
                create: { id: "p9", title: "x" },
                update: { comments: { deleteMany: {} } },
              },
            },
          },
        }),
      "data.posts.upsert.update.comments.deleteMany",
    ],
    [
      "in the update arm of an upsert",
      (db) =>
        db.user.upsert({
          where,
          create: { id: "u9", name: "x" },
          update: { posts: { deleteMany: {} } },
        }),
      "update.posts.deleteMany",
    ],
    [
      "in a row of createMany",
      (db) =>
        db.user.createMany({
          data: [
            { id: "u8", name: "x" },
            {
              id: "u9",
              name: "y",
              posts: {
                create: [
                  {
                    id: "p9",
                    title: "x",
                    comments: {
                      upsert: {
                        where: { id: "c1" },
                        create: { id: "c9", body: "x" },
                        update: {
                          post: { update: { tags: { deleteMany: {} } } },
                        },
                      },
                    },
                  },
                ],
              },
            },
          ],
        }),
      "data[1].posts.create[0].comments.upsert.update.post.update.tags.deleteMany",
    ],
    [
      "a polymorphic collection's deleteMany",
      (db) =>
        db.board.update({
          where: { id: "b1" },
          data: { items: { deleteMany: { type: "post", where: {} } } },
        }),
      "data.items.deleteMany.where",
    ],
    [
      "a polymorphic collection's updateMany",
      (db) =>
        db.board.update({
          where: { id: "b1" },
          data: {
            items: { updateMany: [{ type: "post", data: { title: "x" } }] },
          },
        }),
      "data.items.updateMany[0].where",
    ],
    [
      "inside a polymorphic to-one",
      (db) =>
        db.board.update({
          where: { id: "b1" },
          data: {
            cover: {
              update: { type: "post", data: { comments: { deleteMany: {} } } },
            },
          },
        }),
      "data.cover.update.data.comments.deleteMany",
    ],
  ])("requireWhere: %s", async (_, make, path) => {
    const { meta, message } = await refusal(requireWhere, make);
    expect(meta).toMatchObject({ reason: "requireWhere", field: path });
    expect(message).toContain("every related row");
  });

  test("a bulk write with a condition, and every other nested write, pass", async () => {
    for (const make of [
      (db) =>
        db.user.update({
          where,
          data: {
            posts: {
              deleteMany: [{ title: "none" }],
              updateMany: { where: { id: "p1" }, data: { title: "x" } },
              create: { id: "p9", title: "x" },
              set: undefined,
            },
          },
        }),
      (db) => db.user.update({ where, data: { posts: { deleteMany: [] } } }),
      (db) => db.user.update({ where, data: { posts: { set: [] } } }),
      (db) =>
        db.user.create({
          data: {
            id: "u9",
            name: "x",
            posts: {
              createMany: { data: [{ id: "p9", title: "x" }] },
              connectOrCreate: {
                where: { id: "p1" },
                create: { id: "p1", title: "x" },
              },
              connect: { id: "p1" },
            },
          },
        }),
      // A bare update of a target whose own field is named `data`.
      (db) =>
        db.post.update({
          where: { id: "p1" },
          data: {
            author: {
              update: {
                where: {},
                data: { data: { posts: { deleteMany: {} } } },
              },
            },
          },
        }),
      (db) =>
        db.board.update({
          where: { id: "b1" },
          data: {
            cover: { disconnect: true },
            items: {
              create: { type: "tag", data: { id: "t9" } },
              deleteMany: { type: "post", where: { id: "none" } },
            },
          },
        }),
    ] satisfies Call[])
      await passes(requireWhere, make);
  });
});

describe("with the other extensions", () => {
  const all = { requireTake: true, maxTake: 500, requireWhere: true };

  test("applied last, it reads the arguments an earlier call() left", async () => {
    const paged = extension(
      "paged",
      call(
        (c) => {
          c.set({ take: c.args.take ?? 1000 });
        },
        target("user", "findMany")
      )
    );
    await expect(
      base.$extends(paged).$extends(guards(all)).user.findMany()
    ).rejects.toThrow("take is 1000, over the 500 allowed");
    await expect(
      base.$extends(guards(all)).$extends(paged).user.findMany()
    ).rejects.toThrow("take is missing");
  });

  test("a soft delete's own arguments and methods", async () => {
    const db = base
      .$extends(softDelete({ models: { post: { deletedAt: "deletedAt" } } }))
      .$extends(guards(all));
    expect(await db.post.findMany({ take: 5, deleted: "with" })).toHaveLength(
      1
    );
    // The rows a rule keeps are not a condition the caller stated.
    await expect(db.post.deleteMany()).rejects.toThrow("requireWhere");
    await expect(db.post.purgeMany()).rejects.toThrow("requireWhere");
    expect(await db.post.purgeMany({ where: { id: "none" } })).toEqual({
      count: 0,
    });
  });

  test("permissions, defaultOmit and slowQueries", async () => {
    const db = base
      .$extends(defaultOmit({ user: { data: true } }))
      .$extends(
        permissions({
          actor: v.object({ userId: v.string() }),
          models: {
            user: { read: { id: { actor: "userId" } } },
            post: { read: true },
          },
        })
      )
      .$extends(slowQueries({ over: 60_000, report: () => undefined }))
      .$extends(guards(all))
      .$as({ userId: "u1" });
    expect(
      await db.user.findMany({
        take: 5,
        include: { posts: { take: 5, select: { id: true } } },
      })
    ).toEqual([{ id: "u1", name: "Ada", posts: [{ id: "p1" }] }]);
    await expect(
      db.user.findMany({ take: 5, include: { posts: true } })
    ).rejects.toThrow("include.posts.take is missing");
  });
});
