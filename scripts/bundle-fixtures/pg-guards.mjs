// Fixture — pg-representative with `guards()` of `viborm/guards` applied, every
// guard on: its difference from (c) is what refusing unbounded reads and
// unconditional bulk writes costs an application.

import { guards } from "../../dist/guards.mjs";
import { createClient } from "../../dist/pg.mjs";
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
}).$extends(guards({ requireTake: true, maxTake: 500, requireWhere: true }));

export async function run() {
  const users = await client.user.findMany({
    where: { email: { contains: "@example.com" } },
    include: { posts: { take: 10 } },
    take: 100,
  });
  const created = await client.post.create({
    data: { title: "hello", authorId: users[0].id },
  });
  return created;
}
