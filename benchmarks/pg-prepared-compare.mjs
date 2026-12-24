// biome-ignore-all lint/suspicious/noMisplacedAssertion: this standalone benchmark uses Node assertions to reject invalid evidence.
/**
 * VibORM against Drizzle on one PostgreSQL, each with and without prepared
 * statements, so a prepared arm is only ever read against another prepared arm:
 *
 *   viborm            the default: every statement unnamed
 *   viborm-named      `namedStatements: true`, the same calls
 *   drizzle           relational queries, built and sent unnamed at each call
 *   drizzle-prepared  the same queries, built once with `.prepare(name)`
 *
 *   pnpm package:build
 *   PG_URL=postgresql://postgres:password@127.0.0.1:5434/viborm \
 *     node benchmarks/pg-prepared-compare.mjs
 *
 * ROUNDS (5) and ITERATIONS (2000) lengthen a run. Each arm of each round is a
 * fresh process with one connection, and the arms' order rotates. An arm
 * is refused unless `pg_prepared_statements`, read on its own connection, shows
 * what the arm claims: one named statement per workload, or none. Every arm must
 * return the same rows. Exploratory: not an operation-pipeline keep gate.
 *
 * PG_URL names a disposable database: the run creates one schema and drops it.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import pg from "pg";

const ARMS = ["viborm", "viborm-named", "drizzle", "drizzle-prepared"];
const PREPARED = new Set(["viborm-named", "drizzle-prepared"]);
const WORKLOADS = ["findUnique", "findMany 20", "findMany 20 + to-one"];
const USERS = 100;
const POSTS = 1000;
const ROUNDS = Number(process.env.ROUNDS ?? 5);
const ITERATIONS = Number(process.env.ITERATIONS ?? 2000);
const { PG_URL } = process.env;
assert(PG_URL, "PG_URL must name a disposable PostgreSQL database");
assert(Number.isInteger(ROUNDS) && ROUNDS > 0, "ROUNDS");
assert(Number.isInteger(ITERATIONS) && ITERATIONS > 0, "ITERATIONS");

/** Each workload as a function of the call's number, so its values vary. */
const vibormQueries = async (pool, namespace, namedStatements) => {
  const { s } = await import("../dist/schema.mjs");
  const { createClient } = await import("../dist/pg.mjs");
  const user = s
    .model({
      id: s.string().id(),
      name: s.string(),
      posts: s.toMany(() => post),
    })
    .map("users");
  const post = s
    .model({
      id: s.string().id(),
      title: s.string(),
      views: s.int(),
      authorId: s.string(),
      author: s
        .toOne(() => user)
        .fields("authorId")
        .references("id"),
    })
    .map("posts");
  const db = createClient({
    pool,
    namespace,
    schema: { user, post },
    namedStatements,
  });
  return {
    findUnique: (at) => db.user.findUnique({ where: { id: `u${at % USERS}` } }),
    "findMany 20": (at) =>
      db.post.findMany({
        where: { views: { gte: at % 500 } },
        orderBy: { id: "asc" },
        take: 20,
      }),
    "findMany 20 + to-one": (at) =>
      db.post.findMany({
        where: { views: { gte: at % 500 } },
        orderBy: { id: "asc" },
        take: 20,
        include: { author: true },
      }),
  };
};

const drizzleQueries = async (pool, namespace, prepared) => {
  const { asc, eq, gte, relations, sql } = await import("drizzle-orm");
  const { drizzle } = await import("drizzle-orm/node-postgres");
  const { integer, pgSchema, text } = await import("drizzle-orm/pg-core");
  const tables = pgSchema(namespace);
  const users = tables.table("users", {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
  });
  const posts = tables.table("posts", {
    id: text("id").primaryKey(),
    title: text("title").notNull(),
    views: integer("views").notNull(),
    authorId: text("authorId").notNull(),
  });
  const postAuthor = relations(posts, ({ one }) => ({
    author: one(users, { fields: [posts.authorId], references: [users.id] }),
  }));
  const db = drizzle(pool, { schema: { users, posts, postAuthor } });
  const byId = (id) => db.query.users.findFirst({ where: eq(users.id, id) });
  const page = (views, more) =>
    db.query.posts.findMany({
      where: gte(posts.views, views),
      orderBy: [asc(posts.id)],
      limit: 20,
      ...more,
    });
  const author = { with: { author: true } };
  if (!prepared) {
    return {
      findUnique: (at) => byId(`u${at % USERS}`),
      "findMany 20": (at) => page(at % 500),
      "findMany 20 + to-one": (at) => page(at % 500, author),
    };
  }
  const one = byId(sql.placeholder("id")).prepare("one");
  const list = page(sql.placeholder("views")).prepare("list");
  const joined = page(sql.placeholder("views"), author).prepare("joined");
  return {
    findUnique: (at) => one.execute({ id: `u${at % USERS}` }),
    "findMany 20": (at) => list.execute({ views: at % 500 }),
    "findMany 20 + to-one": (at) => joined.execute({ views: at % 500 }),
  };
};

/** One arm in its own process: microseconds per call, and what it returned. */
async function measure(arm, namespace) {
  const pool = new pg.Pool({ connectionString: PG_URL, max: 1 });
  try {
    const queries = arm.startsWith("viborm")
      ? await vibormQueries(pool, namespace, PREPARED.has(arm))
      : await drizzleQueries(pool, namespace, PREPARED.has(arm));
    const results = {};
    for (const workload of WORKLOADS) {
      const query = queries[workload];
      const answer = JSON.stringify(sorted(await query(1)));
      const warmup = Math.max(2, Math.floor(ITERATIONS / 4));
      for (let at = 0; at < warmup; at++) await query(at);
      const begin = performance.now();
      for (let at = 0; at < ITERATIONS; at++) await query(at);
      results[workload] = {
        microseconds: ((performance.now() - begin) * 1000) / ITERATIONS,
        digest: createHash("sha256").update(answer).digest("hex"),
      };
    }
    const held = await pool.query(
      "SELECT count(*)::int AS count FROM pg_prepared_statements"
    );
    assert.equal(
      held.rows[0].count,
      PREPARED.has(arm) ? WORKLOADS.length : 0,
      `${arm}: named statements its connection holds`
    );
    return results;
  } finally {
    await pool.end();
  }
}

/** The same value with its keys in one order, whichever ORM built it. */
const sorted = (value) => {
  if (Array.isArray(value)) return value.map(sorted);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, sorted(value[key])])
  );
};

const median = (values) =>
  [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];

async function compare() {
  const namespace = `bench_${randomBytes(4).toString("hex")}`;
  const admin = new pg.Client({ connectionString: PG_URL });
  await admin.connect();
  const samples = [];
  try {
    await admin.query(`
      CREATE SCHEMA ${namespace};
      CREATE TABLE ${namespace}.users (id text PRIMARY KEY, name text NOT NULL);
      CREATE TABLE ${namespace}.posts (id text PRIMARY KEY, title text NOT NULL,
        views integer NOT NULL, "authorId" text NOT NULL REFERENCES ${namespace}.users);
      INSERT INTO ${namespace}.users
        SELECT 'u' || n, 'User ' || n FROM generate_series(0, ${USERS - 1}) n;
      INSERT INTO ${namespace}.posts
        SELECT 'p' || n, 'Post ' || n, n, 'u' || n % ${USERS}
        FROM generate_series(0, ${POSTS - 1}) n;
      ANALYZE ${namespace}.users, ${namespace}.posts;`);
    for (let round = 0; round < ROUNDS; round++) {
      for (let at = 0; at < ARMS.length; at++) {
        const arm = ARMS[(round + at) % ARMS.length];
        const output = execFileSync(
          process.execPath,
          [fileURLToPath(import.meta.url), arm, namespace],
          { encoding: "utf8" }
        );
        samples.push({ arm, results: JSON.parse(output) });
      }
    }
  } finally {
    await admin.query(`DROP SCHEMA IF EXISTS ${namespace} CASCADE`);
    await admin.end();
  }
  const rows = WORKLOADS.map((workload) => {
    const digests = samples.map(({ results }) => results[workload].digest);
    assert.equal(new Set(digests).size, 1, `${workload}: the arms disagree`);
    const row = { workload };
    for (const arm of ARMS) {
      const times = samples
        .filter((sample) => sample.arm === arm)
        .map(({ results }) => results[workload].microseconds);
      row[`${arm} µs`] = Number(median(times).toFixed(1));
    }
    return row;
  });
  console.table(rows);
  process.stdout.write(`${JSON.stringify(rows)}\n`);
}

const [arm, namespace] = process.argv.slice(2);
if (arm === undefined) await compare();
else process.stdout.write(JSON.stringify(await measure(arm, namespace)));
