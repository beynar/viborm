/** Full-text and vector searches, on PostgreSQL: the text and the vector are the program's own. */
import { createClient } from "@client/client";
import type { AnyDriver } from "@drivers/exports";
import { s } from "@schema";
import { type ProgramReads, readsOf } from "./corpus";

const TEXTS = [
  "quarterly budget forecast report",
  "engineering architecture diagram",
  "budget budget budget overview",
  "unrelated cooking recipe",
  "budget memo",
];
const kindOf = (index: number) => (index % 2 ? "note" : "memo");
const searched = {
  _relevance: { fields: ["body"], search: "budget", language: "english" },
} as const;
const orderBy = { id: "asc" } as const;

const article = s
  .model({ id: s.int().id(), kind: s.string(), body: s.string() })
  .index(["body"], { type: "fulltext", language: "english" })
  .map("program_articles");
const articles = (driver: AnyDriver) =>
  createClient({ schema: { article }, driver });

export const textReads: ProgramReads<ReturnType<typeof articles>> = {
  client: articles,
  seed: async (db) => {
    await db.article.createMany({
      data: TEXTS.map((body, index) => ({
        id: index + 1,
        kind: kindOf(index),
        body,
      })),
    });
  },
  corpus: (db) => {
    const { cases, read } = readsOf(db);
    const kinds = [{ kind: "memo" }, { kind: "note" }];
    read(
      "a full-text filter",
      { kind: "string?", take: "int" },
      ({ kind, take }) =>
        db.article.findMany({
          where: { kind, body: { search: "budget" } },
          orderBy,
          take,
        }),
      [{ take: 5 }, { take: -1 }, { take: 5, kind: "note" }]
    );
    read(
      "an order by relevance",
      { kind: "string", skip: "int?" },
      ({ kind, skip }) =>
        db.article.findMany({
          select: { id: true, _relevance: true },
          where: { kind },
          orderBy: [searched, orderBy],
          skip,
        }),
      [{ kind: "memo" }, { kind: "memo", skip: 1 }, { kind: "note" }]
    );
    read(
      "an order that fuses rankings, in a fixed window",
      { kind: "string" },
      ({ kind }) =>
        db.article.findMany({
          select: { id: true, _score: true, _relevance: true },
          where: { kind },
          orderBy: { _rank: { by: [searched, orderBy], candidates: 10 } },
          take: 3,
          skip: 1,
        }),
      kinds
    );
    return cases;
  },
};

const chunk = s
  .model({
    id: s.int().id(),
    kind: s.string(),
    body: s.string(),
    embedding: s.vector().dimension(3),
  })
  .index(["body"], { type: "fulltext", language: "english" })
  .index(["embedding"], { type: "vector", method: "hnsw", metric: "cosine" })
  .map("program_chunks");
const chunks = (driver: AnyDriver) =>
  createClient({ schema: { chunk }, driver });

export const vectorReads: ProgramReads<ReturnType<typeof chunks>> = {
  client: chunks,
  seed: async (db) => {
    const embeddings = [
      [1, 0, 0],
      [0.98, 0.2, 0],
      [0, 1, 0],
      [0, 0.5, 0.5],
      [0.25, 0, 1],
    ];
    await db.chunk.createMany({
      data: TEXTS.map((body, index) => ({
        id: index + 1,
        kind: kindOf(index),
        body,
        embedding: embeddings[index]!,
      })),
    });
  },
  corpus: (db) => {
    const { cases, read } = readsOf(db);
    const near = { to: [1, 0, 0], metric: "cosine" as const };
    read(
      "the vectors nearest a fixed one",
      { kind: "string?", take: "int" },
      ({ kind, take }) =>
        db.chunk.findMany({
          select: { id: true, body: true, embedding: { _distance: near } },
          where: { kind },
          orderBy: { embedding: { _distance: near } },
          take,
        }),
      [{ take: 2 }, { take: 5, kind: "note" }, { take: -2 }]
    );
    read(
      "whole vectors, found approximately",
      { skip: "int" },
      ({ skip }) =>
        db.chunk.findMany({
          orderBy: { embedding: { _distance: { ...near, approximate: true } } },
          take: 2,
          skip,
        }),
      [{ skip: 0 }, { skip: 3 }]
    );
    read(
      "a filtered search, its index tuned for it",
      { kind: "string" },
      ({ kind }) =>
        db.chunk.findMany({
          select: { id: true },
          where: { kind },
          orderBy: { embedding: { _distance: { ...near, approximate: true } } },
          take: 100,
        }),
      [{ kind: "memo" }, { kind: "note" }]
    );
    read(
      "text and vector fused, in a fixed window",
      { kind: "string" },
      ({ kind }) =>
        db.chunk.findMany({
          select: { id: true, _score: true, _distance: true, _relevance: true },
          where: { kind },
          orderBy: {
            _rank: {
              by: [{ embedding: { _distance: near } }, searched],
              candidates: 10,
            },
          },
          take: 3,
        }),
      [{ kind: "memo" }, { kind: "note" }]
    );
    return cases;
  },
};
