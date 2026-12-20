import { createClient } from "../../dist/clickhouse.mjs";
import { s } from "../../dist/schema.mjs";

const events = s.model({ name: s.string(), created: s.dateTime() }).readOnly();
export default {
  async fetch(_request, env) {
    const db = createClient({
      url: env.URL,
      database: env.DATABASE,
      username: env.USERNAME,
      password: env.PASSWORD,
      schema: { events },
    });
    return Response.json(
      await db.events.findMany({
        where: { name: { contains: "view" } },
        orderBy: { created: "desc" },
        take: 20,
      })
    );
  },
};
