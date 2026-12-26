/**
 * Programs that meet on the same rows, each on a connection of its own: by the
 * library, and by the plan over a `send` where there is no VibORM.
 */
import type { AnyDriver } from "@drivers/exports";
import { NotFoundError } from "@errors";
import { define } from "@src/program";
import { run, type Send } from "@src/program/run-entry";
import {
  programWriteClient,
  transferProgram,
} from "@tests/fixtures/program-write/corpus";
import { syncLiveSchema } from "@tests/fixtures/sync-schema";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

const AT_ONCE = 8;
const ROUNDS = 5;

interface RacingDatabase {
  createDriver(): AnyDriver;
  /** A `send` over a pool of connections, and what closes it. */
  open(): { send: Send; close(): Promise<void> };
  drop(): Promise<void>;
}

export function runProgramRaces(
  name: string,
  { createDriver, open, drop }: RacingDatabase
): void {
  describe(`programs at once on ${name}`, () => {
    let db: ReturnType<typeof programWriteClient>;
    let pool: ReturnType<RacingDatabase["open"]>;

    beforeAll(async () => {
      await drop();
      db = programWriteClient(createDriver());
      pool = open();
      await syncLiveSchema(db);
    }, 120_000);
    afterAll(async () => {
      await pool.close();
      await db.$disconnect();
      await drop();
    });

    /** `call` as many times at once as there are connections. */
    const together = <T>(call: () => Promise<T>) =>
      Promise.all(Array.from({ length: AT_ONCE }, call));

    test("each claims an open row of its own", async () => {
      const claim = define(db, {}, (_, step) => {
        const { id } = step(
          db.policy.findFirstOrThrow({
            where: { open: true },
            orderBy: { id: "asc" },
          })
        );
        return db.policy.update({ where: { id }, data: { open: false } });
      });
      const plan = claim.compile();
      const rows = Array.from({ length: AT_ONCE }, (_, index) => ({
        id: index + 1,
        name: "p",
        open: true,
      }));
      for (const call of [() => claim(), () => run(pool.send, plan)])
        for (let round = 0; round < ROUNDS; round++) {
          await db.policy.deleteMany();
          await db.policy.createMany({ data: rows });
          const claimed = await together(call);
          expect(claimed.map(({ id }) => id).sort()).toEqual(
            rows.map(({ id }) => id)
          );
          expect(await db.policy.count({ where: { open: true } })).toBe(0);
        }
    });

    test("none loses its increment of one row", async () => {
      const increment = define(db, {}, (_, step) => {
        const { id } = step(
          db.account.findFirstOrThrow({ where: { ownerId: "ada" } })
        );
        return db.account.update({
          where: { id },
          data: { balance: { increment: 1 } },
        });
      });
      const plan = increment.compile();
      const expected = Array.from({ length: AT_ONCE }, (_, index) => index + 1);
      for (const call of [() => increment(), () => run(pool.send, plan)])
        for (let round = 0; round < ROUNDS; round++) {
          await db.account.deleteMany();
          await db.account.create({
            data: { id: "a", ownerId: "ada", email: "a", balance: 0 },
          });
          const left = await together(call);
          expect(left.map(({ balance }) => balance).sort()).toEqual(expected);
          const row = await db.account.findUniqueOrThrow({
            where: { id: "a" },
          });
          expect(row.balance).toBe(AT_ONCE);
        }
    });

    test("one of two transfers of one balance is refused", async () => {
      const transfer = transferProgram(db);
      const plan = JSON.parse(JSON.stringify(transfer.compile()));
      const inputs = { from: "a", to: "b", amount: 80 };
      const ways: [() => Promise<unknown>, object][] = [
        [() => transfer(inputs), { constructor: NotFoundError }],
        [() => run(pool.send, plan, inputs), { code: "NOT_FOUND" }],
      ];
      await db.transfer.deleteMany();
      for (const [call, refusal] of ways)
        for (let round = 0; round < ROUNDS; round++) {
          await db.account.deleteMany();
          await db.account.createMany({
            data: [
              { id: "a", ownerId: "ada", email: "a", balance: 100 },
              { id: "b", ownerId: "bob", email: "b", balance: 0 },
            ],
          });
          const settled = await Promise.allSettled([call(), call()]);
          const refused = settled.filter(({ status }) => status === "rejected");
          expect(refused).toMatchObject([{ reason: refusal }]);
          const rows = await db.account.findMany({ orderBy: { id: "asc" } });
          expect(rows.map(({ balance }) => balance)).toEqual([20, 80]);
        }
      expect(await db.transfer.count()).toBe(ways.length * ROUNDS);
    });
  });
}
