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

// This runs inside each runtime, including key generation and the token exchange.
async function read(BigQueryDriver, createClient, createMigrationClient, s) {
  const keys = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    false,
    ["sign", "verify"]
  );
  const options = {
    projectId: "test-project",
    dataset: "sales",
    location: "EU",
    maximumBytesBilled: 12n,
    credentials: {
      client_email: "reader@example.com",
      private_key: keys.privateKey,
    },
    async fetch(url, init) {
      // Construct a real Request in both Node and workerd so runtime-invalid
      // RequestInit values (such as redirect: "error" on Cloudflare Workers) fail here.
      new Request(url, init);
      if (url === "https://oauth2.googleapis.com/token") {
        const assertion = new URLSearchParams(init.body).get("assertion");
        const [header, payload, signature] = assertion.split(".");
        const decode = (part) =>
          atob(part.replaceAll("-", "+").replaceAll("_", "/"));
        const verified = await crypto.subtle.verify(
          "RSASSA-PKCS1-v1_5",
          keys.publicKey,
          Uint8Array.from(decode(signature), (char) => char.charCodeAt(0)),
          new TextEncoder().encode(`${header}.${payload}`)
        );
        if (
          !verified ||
          JSON.parse(decode(header)).alg !== "RS256" ||
          JSON.parse(decode(payload)).iss !== "reader@example.com"
        )
          throw new Error("Invalid service account JWT");
        return Response.json({ access_token: "token", expires_in: 3600 });
      }
      const q = JSON.parse(init.body);
      if (
        init.headers.Authorization !== "Bearer token" ||
        !q.query.includes("@p0") ||
        q.defaultDataset.datasetId !== "sales" ||
        !q.formatOptions.useInt64Timestamp ||
        !q.timeoutMs ||
        q.jobTimeoutMs !== String(q.timeoutMs) ||
        q.queryParameters[0].parameterType.type !== "INT64" ||
        q.maximumBytesBilled !== "12"
      )
        throw new Error("Invalid BigQuery request");
      return Response.json({
        jobComplete: true,
        schema: { fields: [{ name: "id", type: "INTEGER" }] },
        rows: [{ f: [{ v: "42" }] }],
      });
    },
  };
  if (new BigQueryDriver(options).adapter.namespace !== "sales")
    throw new Error("Unexpected BigQuery namespace");
  const schema = { item: s.model({ id: s.int().id() }) };
  const db = createClient({ ...options, schema });
  const item = await db.item.findUnique({ where: { id: 42 } });
  if (item.id !== 42) throw new Error("Unexpected BigQuery response");
  try {
    createMigrationClient(db);
  } catch (error) {
    if (error.message.includes("BigQuery has no migrations")) return;
    throw error;
  }
  throw new Error("BigQuery allowed migrations");
}

const root = mkdtempSync(join(tmpdir(), "viborm-bigquery-"));
let miniflare;
try {
  createPackedConsumer(root, packedArchive(root), "bigquery-consumer", []);
  const entry = join(root, "consumer.mjs");
  writeFileSync(
    entry,
    `
import { BigQueryDriver, createClient } from "viborm/bigquery";
import { createMigrationClient } from "viborm/migrations/bigquery";
import { s } from "viborm/schema";

${read}
export default {
  async fetch() {
    await read(BigQueryDriver, createClient, createMigrationClient, s);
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
    throw new Error(`BigQuery in workerd failed (${response.status}): ${body}`);
  console.log("Packed BigQuery query passed in Node and workerd without flags");
} finally {
  await miniflare?.dispose();
  esbuild.stop();
  rmSync(root, { recursive: true, force: true });
}
