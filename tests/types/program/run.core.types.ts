/**
 * What a caller writes: `run(send, plan, inputs)` with nothing annotated, over
 * the clients their libraries declare.
 */
import type { D1Database } from "@cloudflare/workers-types";
import type { PGlite } from "@electric-sql/pglite";
import { neon, types } from "@neondatabase/serverless";
import {
  type CompiledPlan,
  d1Send,
  mysqlSend,
  neonHttpSend,
  pgSend,
  run,
  sqliteSend,
} from "@src/program/run-entry";
import type Database from "better-sqlite3";
import type { Connection, Pool as MySQLPool } from "mysql2/promise";
import type { Client, Pool, PoolClient } from "pg";

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
    ? true
    : false;

declare const db: {
  readonly d1: D1Database;
  readonly pool: Pool;
  readonly client: Client;
  readonly lent: PoolClient;
  readonly pglite: PGlite;
  readonly sqlite: Database.Database;
  readonly mysqlPool: MySQLPool;
  readonly mysql: Connection;
};
declare const feed: CompiledPlan<
  { ownerId: string; take?: number },
  { id: string; at: Date }[]
>;
declare const all: CompiledPlan<{ take?: number }, { id: string }[]>;
declare const none: CompiledPlan<Record<string, never>, number>;

export const senders = () => [
  d1Send(db.d1),
  d1Send(db.d1.withSession()),
  pgSend(db.pool),
  pgSend(db.client),
  pgSend(db.lent),
  pgSend(db.pglite),
  neonHttpSend(neon("postgresql://"), types),
  sqliteSend(db.sqlite),
  mysqlSend(db.mysqlPool),
  mysqlSend(db.mysql),
];

/** A plan of whatever a store holds takes what its caller says it does. */
export async function aPlanThatIsNotKnown(stored: string) {
  const send = pgSend(db.pool);
  const actor = { userId: "u" };
  const inputs = { ownerId: "a" };
  const plan: CompiledPlan = JSON.parse(stored);
  await run(send, plan);
  await run(send, plan, inputs);
  await run(send, plan, {}, { actor });
  await run(send, plan, inputs, { actor });
  await run(send, JSON.parse(stored));
  await run(send, JSON.parse(stored), inputs);
  await run(send, JSON.parse(stored), {}, { actor });
  // @ts-expect-error inputs that are none
  await run(send, plan, null);
}

export async function answers() {
  const rows = await run(pgSend(db.pool), feed, { ownerId: "a" });
  const exact: Equal<typeof rows, { id: string; at: Date }[]> = true;
  const opt = await run(pgSend(db.pool), all);
  const exactOpt: Equal<typeof opt, { id: string }[]> = true;
  const zero = await run(pgSend(db.pool), none);
  const exactZero: Equal<typeof zero, number> = true;
  // @ts-expect-error `ownerId` is required
  await run(pgSend(db.pool), feed);
  // @ts-expect-error `ownerId` is required
  await run(pgSend(db.pool), feed, { take: 1 });
  // @ts-expect-error `take` is a number
  await run(pgSend(db.pool), feed, { ownerId: "a", take: "1" });
  // @ts-expect-error `skip` is no input of this program
  await run(pgSend(db.pool), feed, { ownerId: "a", skip: 1 });
  return [exact, exactOpt, exactZero];
}
