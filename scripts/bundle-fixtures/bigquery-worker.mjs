// BigQuery in a Worker, reading a page with a related collection.
import { createClient } from "../../dist/bigquery.mjs";
import { s } from "../../dist/schema.mjs";

const role = s.enum(["MEMBER", "ADMIN"]);

const user = s.model({
  id: s.string().id().ulid(),
  email: s.string().unique(),
  name: s.string().nullable(),
  role: role.default("MEMBER"),
  createdAt: s.dateTime().now(),
  posts: s.toMany(() => post),
});

const post = s.model({
  id: s.string().id().ulid(),
  title: s.string(),
  published: s.boolean().default(false),
  views: s.int().default(0),
  metadata: s.json().nullable(),
  authorId: s.string(),
  author: s
    .toOne(() => user)
    .fields("authorId")
    .references("id"),
  createdAt: s.dateTime().now(),
  updatedAt: s.dateTime().updatedAt(),
});

export default {
  async fetch(_request, env) {
    const db = createClient({
      projectId: env.PROJECT,
      dataset: env.DATASET,
      credentials: JSON.parse(env.GCP_SA_JSON),
      schema: { user, post },
    });
    const users = await db.user.findMany({
      where: { role: "ADMIN", posts: { some: { published: true } } },
      select: {
        id: true,
        email: true,
        posts: {
          where: { views: { gte: 10 } },
          orderBy: { createdAt: "desc" },
          take: 5,
        },
      },
      take: 20,
    });
    return Response.json(users);
  },
};
