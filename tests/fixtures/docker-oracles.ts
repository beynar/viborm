import { randomBytes } from "node:crypto";
import net from "node:net";
import { MySQL2Driver } from "@drivers/mysql2";
import { PgDriver } from "@drivers/pg";
import { createConnection } from "mysql2/promise";
import pg from "pg";

/**
 * Shared Docker oracle harness:
 * - Isolated PostgreSQL schema namespaces (`CREATE SCHEMA` / `DROP SCHEMA CASCADE`)
 * - Isolated MySQL databases (`CREATE DATABASE` / `DROP DATABASE`)
 * - Pure Node `net` faulty TCP proxy (`createFaultyTcpProxy`) for deterministic
 *   mid-transaction drops and post-COMMIT ambiguous-commit disconnects.
 */

export const PG_DOCKER_URL = process.env.PG_TEST_CONNECTION_STRING || "";
export const MYSQL_DOCKER_URL = process.env.MYSQL_TEST_CONNECTION_STRING || "";
export const PGBOUNCER_DOCKER_URL =
  process.env.PGBOUNCER_TEST_CONNECTION_STRING || "";

function randomSuffix(): string {
  return randomBytes(5).toString("hex");
}

export async function pgAdminExec(
  connectionString: string,
  sql: string
): Promise<void> {
  const client = new pg.Client({ connectionString });
  await client.connect();
  try {
    await client.query(sql);
  } finally {
    await client.end();
  }
}

export async function mysqlAdminExec(
  connectionString: string,
  sql: string
): Promise<void> {
  const conn = await createConnection(connectionString);
  try {
    await conn.query(sql);
  } finally {
    await conn.end();
  }
}

export function withMysqlDatabase(
  baseConnectionString: string,
  database: string
): string {
  const url = new URL(baseConnectionString);
  url.pathname = `/${database}`;
  return url.toString();
}

export function withPgJitOff(connectionString: string): string {
  const url = new URL(connectionString);
  const options = url.searchParams.get("options");
  url.searchParams.set(
    "options",
    options ? `${options} -c jit=off` : "-c jit=off"
  );
  return url.href;
}

export interface IsolatedPgContext {
  readonly driver: PgDriver;
  readonly namespace: string;
  readonly connectionString: string;
}

export async function withIsolatedPgNamespace<T>(
  fn: (ctx: IsolatedPgContext) => Promise<T>,
  options?: {
    readonly connectionString?: string;
    readonly adminConnectionString?: string;
    readonly prefix?: string;
    readonly maxConnections?: number;
    readonly jitOff?: boolean;
  }
): Promise<T> {
  const rawConnStr = options?.connectionString ?? PG_DOCKER_URL;
  const adminStr = options?.adminConnectionString ?? PG_DOCKER_URL;
  if (!rawConnStr) {
    throw new Error("PG_TEST_CONNECTION_STRING is not configured");
  }
  const connStr =
    options?.jitOff === false ? rawConnStr : withPgJitOff(rawConnStr);
  const namespace = `${options?.prefix ?? "viborm_od"}_${randomSuffix()}`;
  await pgAdminExec(adminStr, `CREATE SCHEMA "${namespace}"`);
  const driver = new PgDriver({
    databaseUrl: connStr,
    namespace,
    ...(options?.maxConnections !== undefined
      ? { options: { max: options.maxConnections } }
      : {}),
  });
  try {
    return await fn({ driver, namespace, connectionString: connStr });
  } finally {
    try {
      await driver.disconnect();
    } finally {
      await pgAdminExec(
        adminStr,
        `DROP SCHEMA IF EXISTS "${namespace}" CASCADE`
      );
    }
  }
}

export interface IsolatedMysqlContext {
  readonly driver: MySQL2Driver;
  readonly database: string;
  readonly connectionString: string;
}

export async function withIsolatedMysqlDatabase<T>(
  fn: (ctx: IsolatedMysqlContext) => Promise<T>,
  options?: {
    readonly connectionString?: string;
    readonly prefix?: string;
    readonly connectionLimit?: number;
  }
): Promise<T> {
  const baseStr = options?.connectionString ?? MYSQL_DOCKER_URL;
  if (!baseStr) {
    throw new Error("MYSQL_TEST_CONNECTION_STRING is not configured");
  }
  const database = `${options?.prefix ?? "viborm_od"}_${randomSuffix()}`;
  await mysqlAdminExec(baseStr, `CREATE DATABASE \`${database}\``);
  const databaseUrl = withMysqlDatabase(baseStr, database);
  const driver = new MySQL2Driver({
    databaseUrl,
    migrationNamespaceAttestation: "non-redirecting",
    ...(options?.connectionLimit !== undefined
      ? { options: { connectionLimit: options.connectionLimit } }
      : {}),
  });
  try {
    return await fn({ driver, database, connectionString: databaseUrl });
  } finally {
    try {
      await driver.disconnect();
    } finally {
      await mysqlAdminExec(baseStr, `DROP DATABASE IF EXISTS \`${database}\``);
    }
  }
}

export function replaceHostPort(
  connectionString: string,
  host: string,
  port: number
): string {
  const url = new URL(connectionString);
  url.hostname = host;
  url.port = String(port);
  return url.toString();
}

// =============================================================================
// Faulty TCP Proxy (pure Node `node:net`, zero external dependencies)
// =============================================================================

export type TcpFaultMode =
  | { readonly kind: "none" }
  | {
      /** Drop client & upstream immediately when client sends matching UTF-8 text (never reaches DB). */
      readonly kind: "dropBeforeUpstream";
      readonly pattern: RegExp;
    }
  | {
      /** Forward client payload to DB, then drop client socket on the DB's reply (ambiguous commit!). */
      readonly kind: "dropOnServerReply";
      readonly pattern: RegExp;
    };

export interface FaultyTcpProxy {
  readonly host: string;
  readonly port: number;
  /** Arm a one-shot fault (automatically resets to `"none"` after firing once). */
  arm(mode: TcpFaultMode): void;
  /** Clear any armed fault. */
  disarm(): void;
  /** Number of times a fault has fired. */
  firedCount(): number;
  /** Close listener and destroy all live sockets. */
  close(): Promise<void>;
}

export async function createFaultyTcpProxy(
  targetHost: string,
  targetPort: number
): Promise<FaultyTcpProxy> {
  let armed: TcpFaultMode = { kind: "none" };
  let fired = 0;
  const liveSockets = new Set<net.Socket>();

  const server = net.createServer((clientSocket) => {
    liveSockets.add(clientSocket);
    let dropNextServerReply = false;

    const upstream = net.createConnection({
      host: targetHost,
      port: targetPort,
    });
    liveSockets.add(upstream);

    const tearDown = () => {
      liveSockets.delete(clientSocket);
      liveSockets.delete(upstream);
      if (!clientSocket.destroyed) clientSocket.destroy();
      if (!upstream.destroyed) upstream.destroy();
    };

    clientSocket.on("data", (chunk: Buffer) => {
      if (armed.kind !== "none") {
        const text = chunk.toString("latin1");
        if (armed.pattern.test(text)) {
          const mode = armed;
          armed = { kind: "none" };
          if (mode.kind === "dropBeforeUpstream") {
            fired += 1;
            tearDown();
            return;
          }
          // dropOnServerReply: let COMMIT reach DB, drop client when DB replies!
          dropNextServerReply = true;
        }
      }
      if (!upstream.destroyed) {
        upstream.write(chunk);
      }
    });

    upstream.on("data", (chunk: Buffer) => {
      if (dropNextServerReply) {
        dropNextServerReply = false;
        fired += 1;
        // Destroy client socket before delivering the reply; let upstream finish cleanly.
        if (!clientSocket.destroyed) clientSocket.destroy();
        if (!upstream.destroyed) upstream.end();
        liveSockets.delete(clientSocket);
        liveSockets.delete(upstream);
        return;
      }
      if (!clientSocket.destroyed) {
        clientSocket.write(chunk);
      }
    });

    clientSocket.on("error", tearDown);
    upstream.on("error", tearDown);
    clientSocket.on("close", () => {
      liveSockets.delete(clientSocket);
      if (!upstream.destroyed) upstream.end();
    });
    upstream.on("close", () => {
      liveSockets.delete(upstream);
      if (!clientSocket.destroyed) clientSocket.end();
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("FaultyTcpProxy failed to bind an ephemeral port");
  }

  return {
    host: "127.0.0.1",
    port: addr.port,
    arm(mode) {
      armed = mode;
    },
    disarm() {
      armed = { kind: "none" };
    },
    firedCount() {
      return fired;
    },
    async close() {
      for (const s of liveSockets) {
        if (!s.destroyed) s.destroy();
      }
      liveSockets.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
