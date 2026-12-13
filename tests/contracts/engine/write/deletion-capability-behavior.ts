import { createClient } from "@client/client";
import type { AnyDriver } from "@drivers";
import {
  ForeignKeyError,
  NestedWriteAssertionError,
  NestedWriteError,
  NotFoundError,
} from "@errors";
import { s } from "@schema";
import {
  arg,
  args,
  around,
  deletes,
  extension,
  statement as extStatement,
  keep,
  now,
  oneOf,
  rule,
  target,
  unit,
  unless,
  when,
} from "@src/index";
import { instrumentation } from "@src/instrumentation/exports";
import { failure } from "@tests/fixtures/failure";
import { syncLiveSchema } from "@tests/fixtures/sync-schema";
import { v } from "@validation";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

/**
 * The `deletion` capability on a real database (extension-capabilities plan
 * v3.1 §2.3, Appendix deletion sites), through public entry points only.
 *
 * Where core deletes a row of a model the chain manages — root `delete` and
 * `deleteMany`, nested `delete` and `deleteMany`, the members a series
 * captures — it writes the declaration's tombstone instead: the call's one
 * instant in `at`, the constant `assign`, admitted as update data (so
 * `updatedAt` is refreshed and a custom transform runs once per occurrence).
 * A soft delete takes only rows of the model's default domain, keeps every
 * link, fires no cascade, and is refused while a live row still references
 * the candidate through a restricting foreign key — the parent's own link
 * excepted for a nested delete. `mode: "hard"` (`removeWhen`) is today's
 * physical delete over the call's domain.
 *
 * Fixture (hand-computed oracles below): `author` <- `post.author` (required
 * FK, default RESTRICT); `post` <- `comment.post` (RESTRICT), `note.post`
 * (optional, RESTRICT), `vote.post` (CASCADE), `pin.post` (optional, default
 * SET NULL), and the `post`/`tag` junction whose post-side key RESTRICTs.
 * `shelf`, keyed by `(b, a)` and key-ordered by `(a, b)`, <- `book.shelf`
 * (RESTRICT, both columns); `folder` <- `file.folder` (RESTRICT); `entry`,
 * referenced by nothing. `author`, `post`, `comment`, `shelf`, `entry` and
 * `folder` are managed. Rows: authors 1-3; posts 10, 11, 14 (author 1), 12
 * (tombstone), 13 (author 2), 15, 16 (author 3); comments 100 (post 10), 101
 * and 102 (tombstones, posts 10 and 12); tag 1 links post 13; vote 1 and pin 1
 * on post 11; notes 1 (post 15), 2 and 4 (post 16), 3 (none); entries and
 * folders "1"-"5", inserted "5", "3", "1", "4", "2"; file 1 (folder "3").
 */

const T = new Date("2026-01-01T00:00:00.000Z");
const DELETE_STATEMENT = /^\s*DELETE\b/i;
const UPDATE_STATEMENT = /^\s*UPDATE\b/i;
const POST_READ =
  /^\s*SELECT\b[\s\S]*\bFROM\s+(?:["`]?\w+["`]?\.)?["`]?post["`]?/i;
const COUNTED_LOCK = /COUNT\(\*\)[\s\S]*\bFOR UPDATE\b/i;
const LIMITED = /\bLIMIT\b/i;
const TITLE_FILTER = /["`]?title["`]?(?:\s+COLLATE\s+\w+)?\s*=\s*\?/gi;
/** A window's own read; a bound `in` list read by `json_each` is not one. */
const WINDOW_READ = /\bIN\s*\(\s*SELECT\b(?!\s+value\s+FROM\s+json_each\()/gi;
/** An UPDATE whose SET starts with the marker: a tombstone write. */
const TOMBSTONE_WRITE = /^\s*UPDATE\s+\S+\s+SET\s+["`]?deletedAt\b/i;
const ACTOR = "actor-1";
const QUOTED_NAME = /'[^']+'/g;
/** Entry and folder keys, in insertion order. */
const KEYS_OUT_OF_ORDER = ["5", "3", "1", "4", "2"] as const;

function deletionSchema(ledger: string[]) {
  const author = s.model({
    id: s.int().id(),
    name: s.string(),
    deletedAt: s.dateTime().nullable(),
    posts: s.toMany(() => post),
  });
  const post = s.model({
    id: s.int().id(),
    title: s.string(),
    authorId: s.int(),
    author: s
      .toOne(() => author)
      .fields("authorId")
      .references("id"),
    deletedAt: s.dateTime().nullable(),
    // Every admission of the actor runs this transform once: the ledger.
    deletedById: s
      .string()
      .schema(
        v.string({
          transform(input) {
            ledger.push(input);
            return input;
          },
        })
      )
      .nullable(),
    updatedAt: s.dateTime().updatedAt(),
    comments: s.toMany(() => comment),
    tags: s
      .toMany(() => tag)
      .onDelete({ source: "restrict", target: "cascade" }),
    votes: s.toMany(() => vote),
    notes: s.toMany(() => note),
    pins: s.toMany(() => pin),
  });
  const comment = s.model({
    id: s.int().id(),
    body: s.string(),
    postId: s.int(),
    post: s
      .toOne(() => post)
      .fields("postId")
      .references("id")
      .onDelete("restrict"),
    deletedAt: s.dateTime().nullable(),
  });
  const tag = s.model({
    id: s.int().id(),
    name: s.string(),
    posts: s.toMany(() => post),
  });
  const vote = s.model({
    id: s.int().id(),
    postId: s.int(),
    post: s
      .toOne(() => post)
      .fields("postId")
      .references("id")
      .onDelete("cascade"),
  });
  const note = s.model({
    id: s.int().id(),
    postId: s.int().nullable(),
    post: s
      .toOne(() => post)
      .fields("postId")
      .references("id")
      .onDelete("restrict"),
  });
  const pin = s.model({
    id: s.int().id(),
    postId: s.int().nullable(),
    post: s
      .toOne(() => post)
      .fields("postId")
      .references("id"),
  });
  // A composite key, and a child that RESTRICTs through both of its columns.
  // The constraint lists `b` first; key order is the declaration order, `a`
  // then `b`, as a read's `take` completes with.
  const shelf = s
    .model({
      a: s.int(),
      b: s.int(),
      deletedAt: s.dateTime().nullable(),
      books: s.toMany(() => book),
    })
    .id(["b", "a"]);
  const book = s.model({
    id: s.int().id(),
    shelfA: s.int(),
    shelfB: s.int(),
    shelf: s
      .toOne(() => shelf)
      .fields("shelfA", "shelfB")
      .references("a", "b")
      .onDelete("restrict"),
  });
  // String keys, inserted out of key order: storage order is not key order.
  // `entry` has no restricting child; `folder` is restricted by `file`.
  const entry = s.model({
    id: s.string().id(),
    body: s.string(),
    deletedAt: s.dateTime().nullable(),
  });
  const folder = s.model({
    id: s.string().id(),
    deletedAt: s.dateTime().nullable(),
    files: s.toMany(() => file),
  });
  const file = s.model({
    id: s.int().id(),
    folderId: s.string(),
    folder: s
      .toOne(() => folder)
      .fields("folderId")
      .references("id")
      .onDelete("restrict"),
  });
  return {
    author,
    post,
    comment,
    tag,
    vote,
    note,
    pin,
    shelf,
    book,
    entry,
    folder,
    file,
  };
}

/** §1.1's step A, over the three managed models. */
const softDelete = extension(
  "test.softDelete",
  args({
    mode: oneOf("soft", "hard")
      .on(deletes)
      .models(["author", "post", "comment", "shelf", "entry", "folder"]),
    deleted: oneOf("without", "with", "only").default("without"),
  }),
  rule({
    author: {
      root: [
        when(arg("deleted"), "without", { deletedAt: null }),
        when(arg("deleted"), "only", { deletedAt: { not: null } }),
      ],
      related: [
        when(arg("deleted"), "without", { deletedAt: null }),
        when(arg("deleted"), "only", { deletedAt: null }),
      ],
      delete: {
        instead: keep(unless(arg("mode"), "hard", { deletedAt: now })),
      },
    },
    post: {
      root: [
        when(arg("deleted"), "without", { deletedAt: null }),
        when(arg("deleted"), "only", { deletedAt: { not: null } }),
      ],
      related: [
        when(arg("deleted"), "without", { deletedAt: null }),
        when(arg("deleted"), "only", { deletedAt: null }),
      ],
      delete: {
        instead: keep(
          unless(arg("mode"), "hard", { deletedAt: now, deletedById: ACTOR })
        ),
      },
    },
    comment: {
      root: [
        when(arg("deleted"), "without", { deletedAt: null }),
        when(arg("deleted"), "only", { deletedAt: { not: null } }),
      ],
      related: [
        when(arg("deleted"), "without", { deletedAt: null }),
        when(arg("deleted"), "only", { deletedAt: null }),
      ],
      delete: {
        instead: keep(unless(arg("mode"), "hard", { deletedAt: now })),
      },
    },
    shelf: {
      root: [
        when(arg("deleted"), "without", { deletedAt: null }),
        when(arg("deleted"), "only", { deletedAt: { not: null } }),
      ],
      related: [
        when(arg("deleted"), "without", { deletedAt: null }),
        when(arg("deleted"), "only", { deletedAt: null }),
      ],
      delete: {
        instead: keep(unless(arg("mode"), "hard", { deletedAt: now })),
      },
    },
    entry: {
      root: [
        when(arg("deleted"), "without", { deletedAt: null }),
        when(arg("deleted"), "only", { deletedAt: { not: null } }),
      ],
      related: [
        when(arg("deleted"), "without", { deletedAt: null }),
        when(arg("deleted"), "only", { deletedAt: null }),
      ],
      delete: {
        instead: keep(unless(arg("mode"), "hard", { deletedAt: now })),
      },
    },
    folder: {
      root: [
        when(arg("deleted"), "without", { deletedAt: null }),
        when(arg("deleted"), "only", { deletedAt: { not: null } }),
      ],
      related: [
        when(arg("deleted"), "without", { deletedAt: null }),
        when(arg("deleted"), "only", { deletedAt: null }),
      ],
      delete: {
        instead: keep(unless(arg("mode"), "hard", { deletedAt: now })),
      },
    },
  })
);

/** One statement a transform saw: the SQL and the attribution it ran under. */
export interface SeenStatement {
  readonly model: string | undefined;
  readonly operation: string | undefined;
  readonly sql: string;
  readonly values: readonly unknown[];
}

/**
 * The seeded database and its soft-delete client, behind a statement log:
 * `ledger` holds every admission of the actor, `statements` every statement.
 */
export async function openDeletionFixture(driver: AnyDriver) {
  const ledger: string[] = [];
  const statements: SeenStatement[] = [];
  const base = createClient({ schema: deletionSchema(ledger), driver });
  await syncLiveSchema(base);
  await base.author.createMany({
    data: [1, 2, 3].map((id) => ({ id, name: `a${id}` })),
  });
  await base.post.createMany({
    data: (
      [
        [10, 1, null],
        [11, 1, null],
        [12, 2, T],
        [13, 2, null],
        [14, 1, null],
        [15, 3, null],
        [16, 3, null],
      ] as const
    ).map(([id, authorId, deletedAt]) => ({
      id,
      authorId,
      title: `p${id}`,
      deletedAt,
    })),
  });
  await base.comment.createMany({
    data: (
      [
        [100, 10, null],
        [101, 10, T],
        [102, 12, T],
      ] as const
    ).map(([id, postId, deletedAt]) => ({
      id,
      postId,
      body: `c${id}`,
      deletedAt,
    })),
  });
  await base.tag.create({
    data: { id: 1, name: "t1", posts: { connect: [{ id: 13 }] } },
  });
  await base.tag.create({ data: { id: 2, name: "t2" } });
  await base.vote.create({ data: { id: 1, postId: 11 } });
  await base.pin.create({ data: { id: 1, postId: 11 } });
  await base.note.createMany({
    data: (
      [
        [1, 15],
        [2, 16],
        [3, null],
        [4, 16],
      ] as const
    ).map(([id, postId]) => ({ id, postId })),
  });
  await base.entry.createMany({
    data: KEYS_OUT_OF_ORDER.map((id) => ({ id, body: `e${id}` })),
  });
  await base.folder.createMany({
    data: KEYS_OUT_OF_ORDER.map((id) => ({ id })),
  });
  await base.file.create({ data: { id: 1, folderId: "3" } });
  const db = base
    .$extends(
      extension(
        "test.statements",
        unit(
          (u, next) => {
            statements.push({
              model: u.model,
              operation: u.operation,
              sql: extStatement(u).toStatement("?"),
              values: extStatement(u).values,
            });
            return next(extStatement(u));
          },
          ["statement"],
          { rewrites: true }
        )
      )
    )
    .$extends(softDelete);
  ledger.length = 0;
  return { base, db, driver, ledger, statements };
}

export interface DeletionCapabilityProvider {
  readonly name: string;
  readonly createDriver: () => AnyDriver;
  /**
   * The statements a soft delete of a post (restrict children, none live)
   * sends: where rows lock, the lock, then the live-child check, then the
   * tombstone; without RETURNING the lock is the capture of the rows' keys,
   * and the result is read after the tombstone.
   */
  readonly restrictedDelete?: number;
}

export function runDeletionCapabilityBehavior(
  provider: DeletionCapabilityProvider
): void {
  describe(`${provider.name}: the deletion capability`, () => {
    let context: Awaited<ReturnType<typeof openDeletionFixture>>;
    let ledger: string[];
    let statements: SeenStatement[];

    beforeEach(async () => {
      context = await openDeletionFixture(provider.createDriver());
      ({ ledger, statements } = context);
    });
    afterEach(async () => {
      await context.base.$disconnect();
    });

    const pause = () => new Promise((resolve) => setTimeout(resolve, 5));
    const physicalDeletes = () =>
      statements.filter((statement) => DELETE_STATEMENT.test(statement.sql));

    test("a soft delete behind restrict children: the lock, the check, the tombstone, in that order, nothing locked twice", async () => {
      const { db } = context;
      statements.length = 0;
      expect(
        await db.post.delete({ where: { id: 14 }, select: { id: true } })
      ).toEqual({ id: 14 });
      // SurrealQL states the check and the tombstone in one statement, and no lock.
      if (provider.restrictedDelete === undefined) return;
      // No more statements than the lock, the check, the tombstone and the
      // answer take on this provider.
      expect(statements.length).toBeLessThanOrEqual(provider.restrictedDelete);
      const tombstone = statements.findIndex((statement) =>
        UPDATE_STATEMENT.test(statement.sql)
      );
      const check = statements.findIndex((statement) =>
        statement.sql.includes("EXISTS")
      );
      expect(check).toBeGreaterThanOrEqual(0);
      expect(check).toBeLessThan(tombstone);
      expect(
        statements.filter((statement) => statement.sql.includes("FOR UPDATE"))
          .length
      ).toBeLessThanOrEqual(2);
    });

    test("a root delete tombstones the row and returns its post-image; a repeat is NotFound", async () => {
      const { base, db } = context;
      const before = await base.post.findUniqueOrThrow({ where: { id: 11 } });
      await pause();
      const deleted = await db.post.delete({ where: { id: 11 } });
      expect(deleted).toMatchObject({
        id: 11,
        title: "p11",
        deletedById: ACTOR,
      });
      expect(deleted.deletedAt).toBeInstanceOf(Date);
      // `updatedAt` is admitted as update data: refreshed, its own sample.
      expect(deleted.updatedAt.getTime()).toBeGreaterThan(
        before.updatedAt.getTime()
      );
      // Nothing is removed and nothing cascades: the vote and the pin stay.
      expect(await base.post.findUnique({ where: { id: 11 } })).toMatchObject({
        id: 11,
        deletedById: ACTOR,
      });
      expect(await base.vote.findMany()).toEqual([{ id: 1, postId: 11 }]);
      expect(await base.pin.findMany()).toEqual([{ id: 1, postId: 11 }]);
      expect(physicalDeletes()).toEqual([]);
      // The UPDATE runs under the caller's attribution: a delete.
      expect(
        statements.filter((statement) => UPDATE_STATEMENT.test(statement.sql))
      ).toEqual([
        expect.objectContaining({ model: "post", operation: "delete" }),
      ]);
      // One admission of the actor per occurrence.
      expect(ledger).toEqual([ACTOR]);
      const repeat = await failure(db.post.delete({ where: { id: 11 } }));
      expect(repeat).toBeInstanceOf(NotFoundError);
      expect((repeat as NotFoundError).meta).toMatchObject({
        model: "post",
        operation: "delete",
      });
      // A soft delete takes the default domain whatever `deleted` says.
      expect(
        await failure(db.post.delete({ where: { id: 12 }, deleted: "with" }))
      ).toBeInstanceOf(NotFoundError);
      expect(physicalDeletes()).toEqual([]);
    });

    test("a root delete with a relation projection takes the record route and publishes the post-image", async () => {
      const { db } = context;
      const deleted = await db.post.delete({
        where: { id: 14 },
        select: {
          id: true,
          deletedById: true,
          author: { select: { id: true } },
        },
      });
      expect(deleted).toEqual({
        id: 14,
        deletedById: ACTOR,
        author: { id: 1 },
      });
      expect(physicalDeletes()).toEqual([]);
    });

    test("a root delete including to-many relations keeps the row and publishes them; a repeat is NotFound", async () => {
      const { base, db } = context;
      // Post 11 has vote 1 and no comment; its author is 1.
      const deleted = await db.post.delete({
        where: { id: 11 },
        include: { votes: true, author: true, comments: true },
      });
      expect(deleted).toMatchObject({
        id: 11,
        title: "p11",
        deletedById: ACTOR,
        votes: [{ id: 1, postId: 11 }],
        author: { id: 1, name: "a1" },
        comments: [],
      });
      expect(deleted.deletedAt).toBeInstanceOf(Date);
      expect(
        (await base.post.findUniqueOrThrow({ where: { id: 11 } })).deletedAt
      ).toEqual(deleted.deletedAt);
      expect(await base.vote.findMany()).toEqual([{ id: 1, postId: 11 }]);
      expect(physicalDeletes()).toEqual([]);
      expect(
        await failure(
          db.post.delete({ where: { id: 11 }, include: { votes: true } })
        )
      ).toBeInstanceOf(NotFoundError);
    });

    test("a root delete with a relation projection over a restricted candidate is refused and leaves the row live", async () => {
      const { base, db } = context;
      // Post 10 has the live comment 100.
      expect(
        await failure(
          db.post.delete({ where: { id: 10 }, include: { comments: true } })
        )
      ).toBeInstanceOf(ForeignKeyError);
      expect(
        await base.post.findUniqueOrThrow({
          where: { id: 10 },
          select: { deletedAt: true, deletedById: true },
        })
      ).toEqual({ deletedAt: null, deletedById: null });
    });

    test("a root deleteMany counts the live rows it tombstones, then none", async () => {
      const { base, db } = context;
      // 11 and 14 are live and unreferenced; 12 is already a tombstone.
      expect(
        await db.post.deleteMany({ where: { id: { in: [11, 12, 14] } } })
      ).toEqual({ count: 2 });
      expect(
        await db.post.deleteMany({ where: { id: { in: [11, 12, 14] } } })
      ).toEqual({ count: 0 });
      const rows = await base.post.findMany({
        where: { id: { in: [11, 12, 14] } },
        orderBy: { id: "asc" },
      });
      expect(rows.map((row) => row.deletedById)).toEqual([ACTOR, null, ACTOR]);
      // The tombstone written first keeps its own instant.
      expect(rows[1]!.deletedAt).toEqual(T);
      expect(rows[0]!.deletedAt).toEqual(rows[2]!.deletedAt);
      expect(physicalDeletes()).toEqual([]);
      expect(
        await db.post.deleteMany({
          where: { id: 12 },
          deleted: "only",
          select: { id: true },
        })
      ).toEqual([]);
    });

    test("mode: 'hard' deletes physically over the call's domain: without `deleted: \"only\"` it keeps the tombstones", async () => {
      const { base, db } = context;
      // The purge hazard, documented: the live default applies, so this
      // deletes the live 11 and keeps the tombstone 12.
      expect(
        await db.post.deleteMany({
          where: { id: { in: [11, 12] } },
          mode: "hard",
        })
      ).toEqual({ count: 1 });
      expect(
        (await base.post.findMany({ orderBy: { id: "asc" } })).map(
          (row) => row.id
        )
      ).toEqual([10, 12, 13, 14, 15, 16]);
      // The database's own referential actions run: 11's vote cascaded, its
      // pin was set null.
      expect(await base.vote.findMany()).toEqual([]);
      expect(await base.pin.findMany()).toEqual([{ id: 1, postId: null }]);
      // A purge says `deleted: "only"`, and the database still refuses one
      // whose tombstoned child restricts it: purge the children first.
      const purge = () =>
        db.post.delete({
          where: { id: 12 },
          deleted: "only",
          mode: "hard",
          select: { id: true },
        });
      expect(await failure(purge())).toBeInstanceOf(ForeignKeyError);
      expect(
        await db.comment.deleteMany({ deleted: "only", mode: "hard" })
      ).toEqual({ count: 2 });
      expect(await purge()).toEqual({ id: 12 });
      expect((await base.comment.findMany()).map((row) => row.id)).toEqual([
        100,
      ]);
    });

    test("a live child through a restricting key refuses the soft delete; a tombstoned one does not", async () => {
      const { base, db } = context;
      const refused = await failure(db.post.delete({ where: { id: 10 } }));
      expect(refused).toBeInstanceOf(ForeignKeyError);
      // Core's message (plan §2.3): the delete refused, naming every relation
      // listed at binding as restricting it, in no particular order.
      const { message } = refused as ForeignKeyError;
      expect(message).toContain("Cannot delete 'post' record");
      const named = message.slice(message.indexOf(":")).match(QUOTED_NAME);
      expect(named?.sort()).toEqual(["'comments'", "'notes'", "'tags'"]);
      // The refusal carries the context's attribution, as the database's does.
      expect((refused as ForeignKeyError).meta).toMatchObject({
        model: "post",
        operation: "delete",
      });
      // One blocked row fails the whole bulk call; nothing is tombstoned.
      const bulk = await failure(
        db.post.deleteMany({ where: { id: { in: [10, 11] } } })
      );
      expect(bulk).toBeInstanceOf(ForeignKeyError);
      expect((bulk as ForeignKeyError).meta).toMatchObject({
        model: "post",
        operation: "deleteMany",
      });
      expect(
        (await base.post.findMany({ where: { deletedAt: { not: null } } })).map(
          (row) => row.id
        )
      ).toEqual([12]);
      // The junction key restricts too: post 13 is linked to tag 1.
      expect(
        await failure(db.post.delete({ where: { id: 13 } }))
      ).toBeInstanceOf(ForeignKeyError);
      // Author 2's live post 13 blocks it; its tombstone 12 would not.
      expect(
        await failure(db.author.delete({ where: { id: 2 } }))
      ).toBeInstanceOf(ForeignKeyError);
      // Tombstone the live comment 100 (101 is one already): 10 is free.
      await db.comment.delete({ where: { id: 100 } });
      expect(
        await db.post.delete({ where: { id: 10 }, select: { id: true } })
      ).toEqual({ id: 10 });
      expect(physicalDeletes()).toEqual([]);
    });

    test("the requirement reads the child's default domain whatever the call's `deleted` says", async () => {
      const { db } = context;
      // Tombstone the live comment 100; 101 is one already. The call sees
      // both under `deleted: "with"`; the requirement sees neither.
      await db.comment.delete({ where: { id: 100 } });
      expect(
        await db.post.delete({
          where: { id: 10 },
          deleted: "with",
          select: { id: true, deletedById: true },
        })
      ).toEqual({ id: 10, deletedById: ACTOR });
      expect(physicalDeletes()).toEqual([]);
    });

    test("a nested delete tombstones the target and keeps its link", async () => {
      const { base, db } = context;
      await db.post.update({
        where: { id: 10 },
        data: { comments: { delete: { id: 100 } } },
      });
      expect(
        await base.comment.findUniqueOrThrow({ where: { id: 100 } })
      ).toMatchObject({ postId: 10, deletedAt: expect.any(Date) });
      // A tombstone is outside the default domain: deleting it again is the
      // nested missing-target refusal.
      expect(
        await failure(
          db.post.update({
            where: { id: 10 },
            data: { comments: { delete: { id: 101 } } },
          })
        )
      ).toBeInstanceOf(NestedWriteError);
      // A lax `delete: true` over a to-one the parent holds the key of: post
      // 15 is tombstoned and note 1 keeps its key, the very link that would
      // otherwise restrict the delete.
      await db.note.update({
        where: { id: 1 },
        data: { post: { delete: true } },
      });
      expect(
        await base.post.findUniqueOrThrow({ where: { id: 15 } })
      ).toMatchObject({ deletedById: ACTOR, deletedAt: expect.any(Date) });
      expect(await base.note.findUniqueOrThrow({ where: { id: 1 } })).toEqual({
        id: 1,
        postId: 15,
      });
      // Over an empty slot it stays a no-op.
      await db.note.update({
        where: { id: 3 },
        data: { post: { delete: true } },
      });
      expect(
        (await base.post.findMany({ where: { deletedAt: { not: null } } })).map(
          (row) => row.id
        )
      ).toEqual([12, 15]);
      expect(physicalDeletes()).toEqual([]);
    });

    test("a nested delete through a restricting slot is refused, the parent's own link excepted", async () => {
      const { base, db } = context;
      // Note 4 still references post 16 besides note 2 itself: refused, under
      // the attribution a physical nested DELETE's refusal carries.
      const refused = await failure(
        db.note.update({
          where: { id: 2 },
          data: { post: { delete: true } },
        })
      );
      expect(refused).toBeInstanceOf(ForeignKeyError);
      expect((refused as ForeignKeyError).meta).toMatchObject({
        model: "post",
        operation: "update",
      });
      // Post 10 has the live comment 100.
      expect(
        await failure(
          db.author.update({
            where: { id: 1 },
            data: { posts: { delete: { id: 10 } } },
          })
        )
      ).toBeInstanceOf(ForeignKeyError);
      // Post 13's only junction link is tag 1's own: tag 1 keeps it and the
      // post is tombstoned (a hard delete would have removed the link first).
      await db.tag.update({
        where: { id: 1 },
        data: { posts: { delete: { id: 13 } } },
      });
      expect(
        await base.post.findUniqueOrThrow({
          where: { id: 13 },
          include: { tags: true },
        })
      ).toMatchObject({
        deletedById: ACTOR,
        tags: [{ id: 1, name: "t1" }],
      });
      // A second link from another tag blocks it.
      await base.post.update({
        where: { id: 11 },
        data: { tags: { connect: [{ id: 1 }, { id: 2 }] } },
      });
      expect(
        await failure(
          db.tag.update({
            where: { id: 1 },
            data: { posts: { delete: { id: 11 } } },
          })
        )
      ).toBeInstanceOf(ForeignKeyError);
    });

    test("a nested deleteMany tombstones the parent's live members at one instant, set-oriented and through a captured series", async () => {
      const { base, db } = context;
      // Author 1's live posts 11 and 14 are free; 10 has the live comment 100.
      await db.comment.delete({ where: { id: 100 } });
      await pause();
      await db.author.update({
        where: { id: 1 },
        data: { posts: { deleteMany: {} } },
      });
      const posts = await base.post.findMany({
        where: { authorId: 1 },
        orderBy: { id: "asc" },
      });
      expect(posts.map((row) => row.deletedById)).toEqual([
        ACTOR,
        ACTOR,
        ACTOR,
      ]);
      const [first, ...rest] = posts.map((row) => row.deletedAt!.getTime());
      for (const instant of rest) expect(instant).toBe(first);
      // The comment deleted by the earlier call has its own instant.
      const comment = await base.comment.findUniqueOrThrow({
        where: { id: 100 },
      });
      expect(comment.deletedAt!.getTime()).not.toBe(first);
      // A junction deleteMany captures its members and writes each one's
      // tombstone, re-admitted per member from the same instant; links kept.
      await base.post.update({
        where: { id: 13 },
        data: { tags: { disconnect: [{ id: 1 }] } },
      });
      await base.post.create({
        data: {
          id: 17,
          title: "p17",
          authorId: 2,
          tags: { connect: [{ id: 2 }] },
        },
      });
      await base.post.create({
        data: {
          id: 18,
          title: "p18",
          authorId: 2,
          tags: { connect: [{ id: 2 }] },
        },
      });
      ledger.length = 0;
      await db.tag.update({
        where: { id: 2 },
        data: { posts: { deleteMany: {} } },
      });
      const series = await base.post.findMany({
        where: { id: { in: [17, 18] } },
        orderBy: { id: "asc" },
        include: { tags: true },
      });
      expect(series.map((row) => row.tags.map((tag) => tag.id))).toEqual([
        [2],
        [2],
      ]);
      expect(series[0]!.deletedAt!.getTime()).toBe(
        series[1]!.deletedAt!.getTime()
      );
      // However many times the tombstone is admitted, it is the actor's.
      expect(new Set(ledger)).toEqual(new Set([ACTOR]));
      expect(physicalDeletes()).toEqual([]);
    });

    test("one call shares one instant across its nested occurrences; separate calls in one transaction do not", async () => {
      const { base, db } = context;
      await db.post.update({
        where: { id: 10 },
        data: {
          comments: { delete: { id: 100 } },
          author: { update: { posts: { deleteMany: { id: 14 } } } },
        },
      });
      const comment = await base.comment.findUniqueOrThrow({
        where: { id: 100 },
      });
      const post = await base.post.findUniqueOrThrow({ where: { id: 14 } });
      expect(comment.deletedAt!.getTime()).toBe(post.deletedAt!.getTime());
      // A batch-only substrate has no callback transaction to hold two calls.
      if (!base.$driver.supportsTransactions) return;
      await db.$transaction(async (tx) => {
        await tx.post.delete({ where: { id: 11 } });
        await pause();
        await tx.post.delete({ where: { id: 10 } });
      });
      const [ten, eleven] = await base.post.findMany({
        where: { id: { in: [10, 11] } },
        orderBy: { id: "asc" },
      });
      expect(ten!.deletedAt!.getTime()).not.toBe(eleven!.deletedAt!.getTime());
    });

    test("an array transaction carries soft deletes atomically; a restricted member rolls every member back", async () => {
      const { base, db, driver } = context;
      expect(
        await db.$transaction([
          db.post.delete({
            where: { id: 11 },
            select: { id: true, deletedById: true },
          }),
          db.post.deleteMany({ where: { id: 14 } }),
          db.comment.delete({ where: { id: 100 }, select: { id: true } }),
        ])
      ).toEqual([{ id: 11, deletedById: ACTOR }, { count: 1 }, { id: 100 }]);
      // Post 10's comments are tombstones now; post 13 is linked to tag 1.
      const refused = await failure(
        db.$transaction([
          db.post.delete({ where: { id: 10 }, select: { id: true } }),
          db.post.deleteMany({ where: { id: { in: [13] } } }),
        ])
      );
      if (driver.supportsTransactions) {
        expect(refused).toBeInstanceOf(ForeignKeyError);
        expect((refused as ForeignKeyError).meta).toMatchObject({
          model: "post",
          operation: "deleteMany",
        });
      } else {
        // Unindexed batch-only drivers never re-probe across disagreeing
        // member guards after rollback; a single agreeing guard still types.
        expect(refused).toBeInstanceOf(NestedWriteAssertionError);
        const single = await failure(
          db.$transaction([db.post.deleteMany({ where: { id: { in: [13] } } })])
        );
        expect(single).toBeInstanceOf(ForeignKeyError);
        expect((single as ForeignKeyError).meta).toMatchObject({
          model: "post",
          operation: "deleteMany",
        });
      }
      expect(
        (await base.post.findMany({ where: { deletedAt: { not: null } } }))
          .map((row) => row.id)
          .sort((left, right) => left - right)
      ).toEqual([11, 12, 14]);
      expect(physicalDeletes()).toEqual([]);
    });

    test("a limited deleteMany's premise reads the window its effect tombstones: the first `limit` candidates in key order, as the hard delete removes", async () => {
      const { base, db } = context;
      const tombstoned = async () =>
        (await base.post.findMany({ where: { deletedAt: { not: null } } }))
          .map((row) => row.id)
          .sort((left, right) => left - right);
      // Post 10 has the live comment 100 and 13 tag 1's junction row, both
      // restricting; 11 is free. A restricted row INSIDE the window refuses.
      expect(
        await failure(
          db.post.deleteMany({ where: { id: { in: [10, 11] } }, limit: 1 })
        )
      ).toBeInstanceOf(ForeignKeyError);
      // A window that covers both, and no limit at all, take 13 too.
      for (const limit of [2, undefined])
        expect(
          await failure(
            db.post.deleteMany({ where: { id: { in: [11, 13] } }, limit })
          )
        ).toBeInstanceOf(ForeignKeyError);
      expect(await tombstoned()).toEqual([12]);
      expect(physicalDeletes()).toEqual([]);
      // The hard delete of the same windows over fresh rows: the database
      // refuses 10's, and removes 11 and keeps 13.
      expect(
        await failure(
          db.post.deleteMany({
            where: { id: { in: [10, 11] } },
            limit: 1,
            mode: "hard",
          })
        )
      ).toBeInstanceOf(ForeignKeyError);
      expect(
        await db.post.deleteMany({
          where: { id: { in: [11, 13] } },
          limit: 1,
          mode: "hard",
          select: { id: true },
        })
      ).toEqual([{ id: 11 }]);
      await base.post.create({ data: { id: 11, authorId: 1, title: "p11" } });
      const removed = physicalDeletes().length;
      // The same window, tombstoned: 13 is referenced outside it.
      expect(
        await db.post.deleteMany({
          where: { id: { in: [11, 13] } },
          limit: 1,
          select: { id: true, deletedById: true },
        })
      ).toEqual([{ id: 11, deletedById: ACTOR }]);
      expect(await tombstoned()).toEqual([11, 12]);
      // Inside an array transaction (a packaged premise on a batch-only
      // substrate): 15 is referenced by note 1 outside the window of 14.
      expect(
        await db.$transaction([
          db.post.deleteMany({ where: { id: { in: [14, 15] } }, limit: 1 }),
        ])
      ).toEqual([{ count: 1 }]);
      expect(
        await failure(
          db.$transaction([
            db.post.deleteMany({ where: { id: { in: [13, 16] } }, limit: 1 }),
          ])
        )
      ).toBeInstanceOf(ForeignKeyError);
      expect(await tombstoned()).toEqual([11, 12, 14]);
      expect(physicalDeletes()).toHaveLength(removed);
    });

    // A window read by an interactive session is stated in the premise and
    // the effect at a constant cost in bound values, however long it is: a
    // `limit` of 1000 is the chunked-delete idiom.
    test("a limited deleteMany's window costs the same bound values however long it is", async () => {
      const { base, db } = context;
      // Posts 1000-3099 are free but 3050, which comment 200 references.
      await base.post.createMany({
        data: Array.from({ length: 2100 }, (_, index) => ({
          id: 1000 + index,
          authorId: 2,
          title: `w${index}`,
        })),
      });
      await base.comment.create({ data: { id: 200, postId: 3050, body: "w" } });
      const window = { where: { id: { gte: 1000 } }, limit: 1000 } as const;
      const tombstoned = async () =>
        (
          await base.post.findMany({
            where: { id: { gte: 1000 }, deletedAt: { not: null } },
            select: { id: true },
            orderBy: { id: "asc" },
          })
        ).map((row) => row.id);
      expect(await db.post.deleteMany(window)).toEqual({ count: 1000 });
      expect(await db.$transaction([db.post.deleteMany(window)])).toEqual([
        { count: 1000 },
      ]);
      // The third window, 3000-3099, holds 3050.
      expect(await failure(db.post.deleteMany(window))).toBeInstanceOf(
        ForeignKeyError
      );
      const ids = await tombstoned();
      expect(ids).toHaveLength(2000);
      expect([ids[0], ids.at(-1)]).toEqual([1000, 2999]);
      // An empty window matches nothing, in the premise as in the effect.
      expect(
        await db.post.deleteMany({ where: { id: { gte: 5000 } }, limit: 10 })
      ).toEqual({ count: 0 });
      // A composite key: shelves (1, 1-300) and (2, 1-300); book 1 holds
      // (2, 250). Key order, `a` then `b` though the constraint lists `b`
      // first, puts (1, *) and (2, 1-200) in a window of 500.
      await base.shelf.createMany({
        data: [1, 2].flatMap((a) =>
          Array.from({ length: 300 }, (_, index) => ({ a, b: index + 1 }))
        ),
      });
      await base.book.create({ data: { id: 1, shelfA: 2, shelfB: 250 } });
      expect(await db.shelf.deleteMany({ limit: 500 })).toEqual({
        count: 500,
      });
      expect(await failure(db.shelf.deleteMany({ limit: 100 }))).toBeInstanceOf(
        ForeignKeyError
      );
      expect(
        await base.shelf.findMany({
          where: { deletedAt: null },
          select: { a: true, b: true },
          orderBy: [{ a: "asc" }, { b: "asc" }],
          take: 1,
        })
      ).toEqual([{ a: 2, b: 201 }]);
      expect(physicalDeletes()).toEqual([]);
    });

    // The lock an unlimited delete takes before its premise needs no key: it
    // is one counted row where the provider locks rows, and no read at all
    // where it cannot (SQLite) or where a batch states the premise in SQL.
    test("an unlimited deleteMany locks its candidates with one row back, or reads nothing to lock", async () => {
      const { base, db } = context;
      statements.length = 0;
      expect(await db.post.deleteMany({ where: { id: { in: [14] } } })).toEqual(
        { count: 1 }
      );
      const reads = statements.filter((statement) =>
        POST_READ.test(statement.sql)
      );
      const locks = reads.filter((read) => COUNTED_LOCK.test(read.sql));
      const locking =
        base.$driver.supportsTransactions &&
        base.$driver.adapter.capabilities.supportsRowLocks;
      expect(locks).toHaveLength(locking ? 1 : 0);
      // Every other read is the premise, which asks for one row.
      for (const read of reads)
        if (!COUNTED_LOCK.test(read.sql)) expect(read.sql).toMatch(LIMITED);
    });

    // A batch states its window in SQL. The write keeps the caller's filter
    // beside it, outside the window's own read: under READ COMMITTED a
    // row a concurrent writer changed is re-checked against the outer
    // predicates only, so the window alone would take a row that no longer
    // matches.
    test("a batched limited deleteMany keeps its filter beside the window", async () => {
      const { db } = context;
      // How the dialect spells the filter once: MySQL adds `BINARY` beside
      // its case-insensitive `=`, so one filter names the column twice.
      statements.length = 0;
      await db.post.findMany({ where: { title: "p14" }, select: { id: true } });
      const once = statements[0]!.sql.match(TITLE_FILTER)!.length;
      statements.length = 0;
      expect(
        await db.$transaction([
          db.post.deleteMany({ where: { title: "p14" }, limit: 1 }),
        ])
      ).toEqual([{ count: 1 }]);
      const [write] = statements.filter((statement) =>
        TOMBSTONE_WRITE.test(statement.sql)
      );
      // Once outside, and once inside each window read. An interactive
      // transport names the keys it holds instead: nothing changes them, so
      // the filter beside them is the writer's to keep or leave.
      const windows = write!.sql.match(WINDOW_READ)?.length ?? 0;
      const filters = write!.sql.match(TITLE_FILTER)?.length ?? 0;
      if (windows === 0) expect(filters).toBeLessThanOrEqual(once);
      else expect(filters).toBe(once * (windows + 1));
    });

    // The 800-value selector and its limited window fit the concrete SQLite,
    // PostgreSQL and MySQL driver capacities on both transaction substrates.
    test("a limited deleteMany over a long `in` list fits the provider bind budget", async () => {
      const { base, db } = context;
      await base.post.createMany({
        data: Array.from({ length: 800 }, (_, index) => ({
          id: 4000 + index,
          authorId: 2,
          title: `l${index}`,
        })),
      });
      const where = {
        id: { in: Array.from({ length: 800 }, (_, index) => 4000 + index) },
      };
      expect(await db.post.deleteMany({ where, limit: 400 })).toEqual({
        count: 400,
      });
      expect(await db.post.deleteMany({ where, limit: 400 })).toEqual({
        count: 400,
      });
      expect(await db.post.deleteMany({ where, limit: 400 })).toEqual({
        count: 0,
      });
      expect(physicalDeletes()).toEqual([]);
    });

    // Without RETURNING a selected result is re-read by key. Both the write
    // and re-read must retain every captured identity within provider capacity.
    test("a selected limited deleteMany counts the keys its re-read binds", async () => {
      const { base, db } = context;
      await base.post.createMany({
        data: Array.from({ length: 700 }, (_, index) => ({
          id: 4000 + index,
          authorId: 2,
          title: `l${index}`,
        })),
      });
      const deleted = await db.post.deleteMany({
        where: { id: { gte: 4000 } },
        limit: 499,
        select: { id: true },
      });
      expect(deleted.map((row) => row.id)).toEqual(
        Array.from({ length: 499 }, (_, index) => 4000 + index)
      );
      expect(
        await base.post.count({
          where: { id: { gte: 4000 }, deletedAt: null },
        })
      ).toBe(201);
    });

    // Owner ruling (2026-10-02): a limited deleteMany takes the first `limit`
    // rows the call may take ordered by key, as findMany's `take` does; for a
    // soft delete, the rows not tombstoned already. Entries and folders were
    // inserted "5", "3", "1", "4", "2", so storage order is not key order.
    test("a limited deleteMany or updateMany takes the first `limit` rows by key, hard or soft, with or without a restricting child", async () => {
      const { base, db } = context;
      const sorted = (rows: readonly { id: string }[]) =>
        rows.map((row) => row.id).sort();
      const state = async (model: "entry" | "folder") =>
        (
          await (model === "entry"
            ? base.entry.findMany({ orderBy: { id: "asc" } })
            : base.folder.findMany({ orderBy: { id: "asc" } }))
        ).map((row) => `${row.id}${row.deletedAt ? " tombstone" : ""}`);
      // No restricting child. Hard: "1" and "2" go.
      expect(await db.entry.deleteMany({ limit: 2, mode: "hard" })).toEqual({
        count: 2,
      });
      expect(await state("entry")).toEqual(["3", "4", "5"]);
      // The same data again, "1" and "2" now stored last; soft: the same two.
      for (const id of ["1", "2"])
        await base.entry.create({ data: { id, body: `e${id}` } });
      expect(
        sorted(await db.entry.deleteMany({ limit: 2, select: { id: true } }))
      ).toEqual(["1", "2"]);
      // A tombstone is not a candidate: the next live rows by key, "3" for
      // the delete, "4" for the update, then "4" inside an array transaction.
      expect(await db.entry.deleteMany({ limit: 1 })).toEqual({ count: 1 });
      expect(
        await db.entry.updateMany({ data: { body: "picked" }, limit: 1 })
      ).toEqual({ count: 1 });
      expect(
        (await base.entry.findMany({ where: { body: "picked" } })).map(
          (row) => row.id
        )
      ).toEqual(["4"]);
      expect(
        await db.$transaction([db.entry.deleteMany({ limit: 1 })])
      ).toEqual([{ count: 1 }]);
      expect(await state("entry")).toEqual([
        "1 tombstone",
        "2 tombstone",
        "3 tombstone",
        "4 tombstone",
        "5",
      ]);
      // A restricting child: file 1 holds folder "3", outside a window of two.
      expect(await db.folder.deleteMany({ limit: 2, mode: "hard" })).toEqual({
        count: 2,
      });
      expect(await state("folder")).toEqual(["3", "4", "5"]);
      for (const id of ["1", "2"]) await base.folder.create({ data: { id } });
      expect(
        sorted(await db.folder.deleteMany({ limit: 2, select: { id: true } }))
      ).toEqual(["1", "2"]);
      // The next window is "3" and "4": the soft and the hard delete are both
      // refused, alone and inside an array transaction.
      for (const mode of ["soft", "hard"] as const) {
        expect(
          await failure(db.folder.deleteMany({ limit: 2, mode }))
        ).toBeInstanceOf(ForeignKeyError);
        expect(
          await failure(
            db.$transaction([db.folder.deleteMany({ limit: 1, mode })])
          )
        ).toBeInstanceOf(ForeignKeyError);
      }
      await base.file.deleteMany({});
      expect(await db.folder.deleteMany({ limit: 2 })).toEqual({ count: 2 });
      expect(await state("folder")).toEqual([
        "1 tombstone",
        "2 tombstone",
        "3 tombstone",
        "4 tombstone",
        "5",
      ]);
    });

    test("set over a required foreign key keeps today's refusal, and removes no target row", async () => {
      const { base, db } = context;
      const refused = await failure(
        db.author.update({
          where: { id: 2 },
          data: { posts: { set: [] } },
        })
      );
      expect(refused).toBeInstanceOf(NestedWriteError);
      expect((refused as Error).message).toContain(
        "Cannot set 'posts': required FK authorId cannot be cleared."
      );
      expect(
        (await base.post.findMany({ where: { authorId: 2 } })).length
      ).toBe(2);
    });

    test("observers see a delete: its hook proceeds once, no update hook runs, and each tombstone UPDATE carries the attribution its DELETE would", async () => {
      const { base } = context;
      const hooks: string[] = [];
      const transformed: string[] = [];
      const logged: string[] = [];
      const observed = base
        .$extends(
          extension(
            "test.tombstoneStatements",
            unit(
              (u, next) => {
                if (TOMBSTONE_WRITE.test(extStatement(u).toStatement("?")))
                  transformed.push(`${u.model}.${u.operation}`);
                return next(extStatement(u));
              },
              ["statement"],
              { rewrites: true }
            )
          )
        )
        .$extends(
          instrumentation({
            logging: {
              query: (event) => {
                if (TOMBSTONE_WRITE.test(event.sql ?? ""))
                  logged.push(`${event.model}.${event.operation}`);
              },
              includeSql: true,
            },
          })
        )
        .$extends(softDelete)
        .$extends(
          extension(
            "test.hooks",
            around(
              () => async (run) => {
                hooks.push(`post.delete ${JSON.stringify(run.input)}`);
                const result = await run();
                const { deletedById } = result as { deletedById: unknown };
                hooks.push(`post.delete -> ${deletedById}`);
                return result;
              },
              target("post", "delete")
            ),
            around(
              () => async (run) => {
                hooks.push("post.deleteMany");
                return run();
              },
              target("post", "deleteMany")
            ),
            around(
              () => async (run) => {
                hooks.push("post.update");
                return run();
              },
              target("post", "update")
            ),
            around(
              () => async (run) => {
                hooks.push("post.updateMany");
                return run();
              },
              target("post", "updateMany")
            ),
            around(
              () => async (run) => {
                hooks.push("comment.delete");
                return run();
              },
              target("comment", "delete")
            ),
            around(
              () => async (run) => {
                hooks.push("comment.update");
                return run();
              },
              target("comment", "update")
            ),
            around(
              () => async (run) => {
                hooks.push("tag.update");
                return run();
              },
              target("tag", "update")
            )
          )
        );
      await observed.post.delete({ where: { id: 11 } });
      await observed.post.deleteMany({ where: { id: 14 } });
      // Nested: the root's hook alone; the UPDATE of the managed target
      // carries the caller's attribution, as the physical nested DELETE does.
      await observed.post.update({
        where: { id: 10 },
        data: { comments: { delete: { id: 100 } } },
      });
      // Captured: post 13's only link is tag 1's own.
      await observed.tag.update({
        where: { id: 1 },
        data: { posts: { deleteMany: {} } },
      });
      expect(hooks).toEqual([
        'post.delete {"where":{"id":11}}',
        `post.delete -> ${ACTOR}`,
        "post.deleteMany",
        "post.update",
        "tag.update",
      ]);
      const attributions = [
        "post.delete",
        "post.deleteMany",
        "comment.update",
        "post.update",
      ];
      expect(transformed).toEqual(attributions);
      // Instrumentation logs a request as it runs; a substrate that sends a
      // whole unit as one batch logs it once, under its root.
      if (!base.$driver.supportsBatch) expect(logged).toEqual(attributions);
    });
  });
}
