// Fixture — `pg-representative` plus `viborm/postgres/stream`: the difference
// is what an application pays to read one findMany through a cursor.

import { createClient } from "../../dist/pg.mjs";
import { stream } from "../../dist/postgres/stream.mjs";
import { s } from "../../dist/schema.mjs";

const user = s.model({
  id: s.string().id(),
  email: s.string().unique(),
  posts: s.toMany(() => post),
});

const post = s.model({
  id: s.string().id(),
  title: s.string(),
  authorId: s.string(),
  author: s
    .toOne(() => user)
    .fields("authorId")
    .references("id"),
});

export const client = createClient({
  schema: { user, post },
  databaseUrl: "postgres://localhost:5432/app",
});

export async function run() {
  let posts = 0;
  for await (const row of stream(
    client.user.findMany({
      where: { email: { contains: "@example.com" } },
      include: { posts: true },
    })
  )) {
    posts += row.posts.length;
  }
  const created = await client.post.create({
    data: { title: "hello", authorId: String(posts) },
  });
  return created;
}
