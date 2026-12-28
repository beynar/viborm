/**
 * Three reads of a page under permissions, grouped: each answers what it does
 * alone, and the client is asked once.
 */
import { createClient } from "@client/client";
import type { AnyDriver } from "@drivers/exports";
import { s } from "@schema";
import { permissions } from "@src/permissions";
import { define } from "@src/program";
import { run, runMany, type Send } from "@src/program/run-entry";
import { v } from "@validation/primitives/v";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";

const author = s
  .model({
    id: s.string().id(),
    joinedAt: s.dateTime(),
    posts: s.toMany(() => post),
  })
  .map("rm_authors");
const post = s
  .model({
    id: s.string().id(),
    title: s.string(),
    published: s.boolean(),
    authorId: s.string(),
    author: s
      .toOne(() => author)
      .fields("authorId")
      .references("id"),
  })
  .map("rm_posts");

export const RUN_MANY_TABLES = ["rm_authors", "rm_posts"];

const baseOf = (driver: AnyDriver) =>
  createClient({ schema: { author, post }, driver });

const catalogOf = (db: ReturnType<typeof baseOf>) => {
  const governed = db.$extends(
    permissions({
      actor: v.object({ userId: v.string() }),
      models: {
        author: { read: {} },
        post: {
          read: {
            OR: [{ published: true }, { authorId: { actor: "userId" } }],
          },
        },
      },
    })
  );
  const plans = {
    feed: define(governed, { input: { take: "int" } }, ({ db, input }) =>
      db.author.findMany({
        orderBy: { id: "asc" },
        take: input.take,
        include: {
          posts: {
            orderBy: { id: "asc" },
            select: { id: true, published: true },
          },
        },
      })
    ).plan,
    count: define(
      governed,
      { input: { title: { type: "string", default: "post" } } },
      ({ db, input }) => db.post.count({ where: { title: input.title } })
    ).plan,
    unique: define(db, { input: { id: "string" } }, ({ db, input }) =>
      db.author.findUnique({ where: { id: input.id } })
    ).plan,
  };
  return JSON.parse(JSON.stringify(plans)) as typeof plans;
};

interface Ground {
  createDriver(): AnyDriver;
  sync(db: ReturnType<typeof baseOf>): Promise<unknown>;
  open(): {
    readonly send: Send;
    /** What the client itself takes several statements by, where it has one. */
    readonly batch?: { readonly mock: { readonly calls: readonly unknown[] } };
    readonly close?: () => Promise<unknown>;
  };
}

export const runManyParity = (
  name: string,
  { createDriver, sync, open }: Ground
): void => {
  describe(`plans of one group on ${name}`, () => {
    const db = baseOf(createDriver());
    const { feed, count, unique } = catalogOf(db);
    const { send: sent, batch, close } = open();
    const send = vi.fn(sent);
    const joinedAt = new Date("2024-01-02T03:04:05.678Z");

    beforeAll(async () => {
      await sync(db);
      await db.author.createMany({
        data: ["a", "b", "c"].map((id) => ({ id, joinedAt })),
      });
      await db.post.createMany({
        data: [
          { id: "p1", authorId: "a", published: true, title: "post" },
          { id: "p2", authorId: "a", published: false, title: "post" },
          { id: "p3", authorId: "b", published: false, title: "post" },
        ],
      });
    }, 60_000);
    afterAll(async () => {
      await close?.();
      await db.$disconnect();
    });

    test.each([
      ["a", ["p1", "p2"], [], 2],
      ["b", ["p1"], ["p3"], 2],
      ["c", ["p1"], [], 1],
    ])("answers as each alone does, in one send, for %s", async (userId, ofA, ofB, seen) => {
      const server = { actor: { userId } };
      const alone = [
        await run(send, feed, { take: 2 }, server),
        await run(send, count, {}, server),
        await run(send, unique, { id: "missing" }),
      ];
      send.mockClear();
      const before = batch?.mock.calls.length ?? 0;
      const grouped = await runMany(send, [
        [feed, { take: 2 }, server],
        [count, {}, server],
        [unique, { id: "missing" }],
      ]);
      const posts = (ids: string[]) =>
        ids.map((id) => ({ id, published: id === "p1" }));
      expect(grouped).toEqual([
        [
          { id: "a", joinedAt, posts: posts(ofA) },
          { id: "b", joinedAt, posts: posts(ofB) },
        ],
        seen,
        null,
      ]);
      expect(grouped).toEqual(alone);
      expect(send).toHaveBeenCalledTimes(1);
      if (batch) expect(batch.mock.calls.length - before).toBe(1);
    });
  });
};
