import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createPackedConsumer,
  packedArchive,
  repositoryRoot,
} from "./packed-consumer.mjs";

const fromWrangler = createRequire(
  createRequire(join(repositoryRoot, "package.json")).resolve(
    "wrangler/package.json"
  )
);
const esbuild = fromWrangler("esbuild");
const { Miniflare } = fromWrangler("miniflare");

async function read(ClickHouseDriver, createClient, createMigrationClient, s) {
  const options = {
    url: "https://clickhouse.invalid",
    database: "sales",
    username: "reader",
    password: "secret",
    fetch: async (input, init) => {
      const request = new Request(input, init);
      const form = await request.formData();
      const query = form.get("query");
      if (
        !query.includes("{p0:Int64}") ||
        form.get("param_p0") !== "42" ||
        init.headers["X-ClickHouse-Database"] !== "sales" ||
        new URL(input).searchParams.get("readonly") !== "1"
      )
        throw new Error("Invalid ClickHouse request");
      return Response.json({
        meta: [{ name: "id", type: "Int32" }],
        data: [[42]],
      });
    },
  };
  if (new ClickHouseDriver(options).adapter.namespace !== "sales")
    throw new Error("Unexpected ClickHouse namespace");
  const schema = { item: s.model({ id: s.int().id() }) };
  const db = createClient({ ...options, schema });
  const item = await db.item.findUnique({ where: { id: 42 } });
  if (item.id !== 42) throw new Error("Unexpected ClickHouse response");
  try {
    createMigrationClient(db);
  } catch (error) {
    if (error.message.includes("ClickHouse has no migrations")) return;
    throw error;
  }
  throw new Error("ClickHouse allowed migrations");
}

const root = mkdtempSync(join(tmpdir(), "viborm-clickhouse-"));
let miniflare;
try {
  createPackedConsumer(root, packedArchive(root), "clickhouse-consumer", []);
  const entry = join(root, "consumer.mjs");
  writeFileSync(
    entry,
    `
import { ClickHouseDriver, createClient } from "viborm/clickhouse";
import { createMigrationClient } from "viborm/migrations/clickhouse";
import { s } from "viborm/schema";

${read}
export default {
  async fetch() {
    await read(ClickHouseDriver, createClient, createMigrationClient, s);
    return new Response("ok");
  },
};
`
  );
  const node = join(root, "node.mjs");
  writeFileSync(
    node,
    'import consumer from "./consumer.mjs"; await consumer.fetch();'
  );
  execFileSync(process.execPath, [node], { cwd: root, stdio: "inherit" });

  const result = await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    format: "esm",
    platform: "neutral",
    conditions: ["workerd", "worker", "browser"],
    external: ["node:*", "cloudflare:*"],
    write: false,
  });
  miniflare = new Miniflare({
    modules: [
      {
        type: "ESModule",
        path: join(root, "worker.mjs"),
        contents: result.outputFiles[0].text,
      },
    ],
    modulesRoot: root,
    compatibilityDate: "2024-01-01",
    compatibilityFlags: [],
  });
  const response = await miniflare.dispatchFetch("http://smoke.invalid/");
  const body = await response.text();
  if (response.status !== 200 || body !== "ok")
    throw new Error(
      `ClickHouse in workerd failed (${response.status}): ${body}`
    );
  console.log(
    "Packed ClickHouse query passed in Node and workerd without flags"
  );
} finally {
  await miniflare?.dispose();
  esbuild.stop();
  rmSync(root, { recursive: true, force: true });
}
