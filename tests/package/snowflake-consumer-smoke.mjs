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

// Runs inside each runtime, including key-pair JWT signing and RequestInit validation.
async function read(SnowflakeDriver, createClient, createMigrationClient, s) {
  const keys = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"]
  );
  const options = {
    account: "myorg-acct",
    username: "reader",
    privateKey: keys.privateKey,
    namespace: "SALES",
    async fetch(url, init) {
      // Construct a real Request in both Node and workerd so runtime-invalid
      // RequestInit values fail here.
      new Request(url, init);
      if (init.redirect !== "manual")
        throw new Error("Snowflake must disable automatic redirects");
      const auth = init.headers.Authorization ?? "";
      const tokenType = init.headers["X-Snowflake-Authorization-Token-Type"];
      if (!auth.startsWith("Bearer ") || tokenType !== "KEYPAIR_JWT")
        throw new Error("Invalid Snowflake auth headers");
      const [header, payload, signature] = auth.slice(7).split(".");
      const decode = (part) =>
        atob(part.replaceAll("-", "+").replaceAll("_", "/"));
      const verified = await crypto.subtle.verify(
        "RSASSA-PKCS1-v1_5",
        keys.publicKey,
        Uint8Array.from(decode(signature), (char) => char.charCodeAt(0)),
        new TextEncoder().encode(`${header}.${payload}`)
      );
      const claims = JSON.parse(decode(payload));
      if (
        !verified ||
        JSON.parse(decode(header)).alg !== "RS256" ||
        claims.sub !== "MYORG-ACCT.READER" ||
        !claims.iss.startsWith("MYORG-ACCT.READER.SHA256:")
      )
        throw new Error("Invalid Snowflake key-pair JWT");
      const body = JSON.parse(init.body);
      if (body.bindings?.["1"]?.value !== "42")
        throw new Error("Invalid Snowflake bindings");
      return Response.json({
        statementHandle: "handle-1",
        resultSetMetaData: {
          numRows: 1,
          rowType: [
            {
              name: "id",
              type: "fixed",
              scale: 0,
              precision: 38,
              nullable: false,
            },
          ],
        },
        data: [["42"]],
      });
    },
  };
  if (new SnowflakeDriver(options).adapter.namespace !== "SALES")
    throw new Error("Unexpected Snowflake namespace");
  const schema = { item: s.model({ id: s.int().id() }) };
  const db = createClient({ ...options, schema });
  const item = await db.item.findUnique({ where: { id: 42 } });
  if (item.id !== 42) throw new Error("Unexpected Snowflake response");
  try {
    createMigrationClient(db);
  } catch (error) {
    if (error.message.includes("Snowflake has no migrations")) return;
    throw error;
  }
  throw new Error("Snowflake allowed migrations");
}

const root = mkdtempSync(join(tmpdir(), "viborm-snowflake-"));
let miniflare;
try {
  createPackedConsumer(root, packedArchive(root), "snowflake-consumer", []);
  const entry = join(root, "consumer.mjs");
  writeFileSync(
    entry,
    `
import { SnowflakeDriver, createClient } from "viborm/snowflake";
import { createMigrationClient } from "viborm/migrations/snowflake";
import { s } from "viborm/schema";

${read}
export default {
  async fetch() {
    await read(SnowflakeDriver, createClient, createMigrationClient, s);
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
      `Snowflake in workerd failed (${response.status}): ${body}`
    );
  console.log(
    "Packed Snowflake query passed in Node and workerd without flags"
  );
} finally {
  await miniflare?.dispose();
  esbuild.stop();
  rmSync(root, { recursive: true, force: true });
}
