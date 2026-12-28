/**
 * A stored plan that names the version of the policy it was compiled under, as
 * its first step: once the database holds another version, it writes nothing.
 */
import { createClient } from "@client/client";
import type { AnyDriver } from "@drivers/exports";
import { NotFoundError } from "@errors";
import { s } from "@schema";
import { permissions } from "@src/permissions";
import { type CompiledPlan, checkPrograms, define } from "@src/program";
import type { Outcome } from "@tests/fixtures/program-write/settle";
import { v } from "@validation/primitives/v";
import { beforeAll, describe, expect, test } from "vitest";

const policyVersion = s
  .model({ id: s.string().id(), version: s.int() })
  .map("pv_versions");
const account = s
  .model({ id: s.string().id(), orgId: s.string(), balance: s.int() })
  .map("pv_accounts");
const ledger = s
  .model({
    id: s.string().id(),
    fromId: s.string(),
    toId: s.string(),
    amount: s.int(),
  })
  .map("pv_ledger");

export const POLICY_TABLES = ["pv_versions", "pv_accounts", "pv_ledger"];

const baseOf = (driver: AnyDriver) =>
  createClient({ schema: { policyVersion, account, ledger }, driver });
type Base = ReturnType<typeof baseOf>;

const ofOrg = { orgId: { actor: "orgId" } } as const;

/** The client under a policy whose accounts may hold `least` and no less to be written. */
const governedBy = (db: Base, least: number) =>
  db.$extends(
    permissions({
      actor: v.object({ orgId: v.string() }),
      models: {
        policyVersion: { read: {} },
        account: {
          read: ofOrg,
          update: { AND: [ofOrg, { balance: { gte: least } }] },
        },
        ledger: { read: {}, create: {} },
      },
    })
  );
type Governed = ReturnType<typeof governedBy>;

const catalog = {
  transfer: (db: Governed) =>
    define(
      db,
      { input: { id: "string", from: "string", to: "string", amount: "int" } },
      ({ db, input, step }) => {
        step(
          db.policyVersion.findUniqueOrThrow({
            where: { id: "current", version: 1 },
          })
        );
        step(
          db.account.update({
            where: { id: input.from },
            data: { balance: { decrement: input.amount } },
          })
        );
        step(
          db.account.update({
            where: { id: input.to },
            data: { balance: { increment: input.amount } },
          })
        );
        return step(
          db.ledger.create({
            data: {
              id: input.id,
              fromId: input.from,
              toId: input.to,
              amount: input.amount,
            },
          })
        );
      }
    ),
  readOnly: (db: Governed) => define(db, ({ db }) => db.ledger.findMany()),
};

/** The stored transfer over four accounts, for calls made at once. */
export const versionedTransfers = (driver: AnyDriver) => {
  const db = baseOf(driver);
  return {
    db,
    transfer: catalog.transfer(governedBy(db, 0)),
    seed: async () => {
      await db.policyVersion.create({ data: { id: "current", version: 1 } });
      await db.account.createMany({
        data: ["a", "b", "c", "d"].map((id) => ({
          id,
          orgId: "o1",
          balance: 100,
        })),
      });
    },
  };
};

/** What one call of a plan is, and what is read after it, each as JSON holds it. */
export interface Asked {
  /** Run before the plan, for what it writes. */
  readonly seed: CompiledPlan;
  readonly plan: CompiledPlan<
    Record<string, unknown>,
    unknown,
    Record<string, unknown>
  >;
  readonly inputs: Record<string, unknown>;
  readonly server: Record<string, unknown>;
  readonly tables: readonly CompiledPlan[];
}

interface Ground {
  createDriver(): AnyDriver;
  sync(db: Base): Promise<unknown>;
  /** Runs a plan where there is no client. */
  away(asked: Asked): Promise<Outcome>;
}

export const runPolicyVersion = (
  name: string,
  { createDriver, sync, away }: Ground
): void => {
  describe(`a policy's version on ${name}`, () => {
    const db = baseOf(createDriver());
    const [governed, stricter] = [governedBy(db, 0), governedBy(db, 1)];
    const before = checkPrograms(governed, catalog);
    // What an application stored when it was built, before its policy changed.
    const [planV1, readPlanV1] = JSON.parse(
      JSON.stringify(
        before.entries.map((entry) => "plan" in entry && entry.plan)
      )
    );
    const server = { actor: { orgId: "o1" } };
    const inputs = { id: "l1", from: "a", to: "b", amount: 40 };
    const tables = [
      define(db, ({ db }) => db.account.findMany({ orderBy: { id: "asc" } })),
      define(db, ({ db }) => db.ledger.findMany()),
    ].map((table) => table.plan);
    const rows = (a: number, b: number) => [
      { id: "a", orgId: "o1", balance: a },
      { id: "b", orgId: "o1", balance: b },
    ];
    /** The rows a call starts from, under a policy of `version`. */
    const startingAt = (version: number) =>
      define(db, ({ db, step }) => {
        step(db.ledger.deleteMany());
        step(db.account.deleteMany());
        step(db.policyVersion.deleteMany());
        step(db.policyVersion.create({ data: { id: "current", version } }));
        step(db.account.createMany({ data: rows(100, 0) }));
      }).plan;
    const asked = { plan: planV1, inputs, server, tables };

    beforeAll(() => sync(db), 60_000);

    test("a check names the plans the new policy leaves behind", () => {
      expect(before.compiles).toBe(true);
      const { compiles, entries, changed } = checkPrograms(stricter, catalog, {
        transfer: planV1,
        readOnly: readPlanV1,
      });
      expect(compiles).toBe(true);
      expect(entries.map(({ name: of, status }) => [of, status])).toEqual([
        ["transfer", "changed"],
        ["readOnly", "unchanged"],
      ]);
      expect(changed[0]!.reasons).toContain("rules");
    });

    test("the plan runs while its version is the one there", async () => {
      const entry = { id: "l1", fromId: "a", toId: "b", amount: 40 };
      expect(await away({ ...asked, seed: startingAt(1) })).toEqual({
        value: entry,
        state: [rows(60, 40), [entry]],
      });
    });

    test("the plan writes nothing once the version is another", async () => {
      expect(await away({ ...asked, seed: startingAt(2) })).toEqual({
        error: {
          code: "NOT_FOUND",
          model: "policyVersion",
          operation: "findUniqueOrThrow",
        },
        state: [rows(100, 0), []],
      });
      // Nor does the program it was made from, over the same rows.
      await expect(
        catalog.transfer(governed)(inputs, server)
      ).rejects.toBeInstanceOf(NotFoundError);
      expect([
        await db.account.findMany({ orderBy: { id: "asc" } }),
        await db.ledger.findMany(),
      ]).toEqual([rows(100, 0), []]);
    });
  });
};
