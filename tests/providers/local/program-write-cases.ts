/**
 * Program writes on one database, made three ways: by the client, by the
 * compiled program, and by the plan as JSON text in a Node process that loads
 * the built runner and the raw client, and no VibORM.
 */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { AnyDriver } from "@drivers/exports";
import { portable } from "@tests/fixtures/program-read/portable.mjs";
import {
  comparable,
  programWriteClient,
  RESETS,
  seedPrograms,
  settleWrites,
  tablesOf,
  type WriteOutcome,
} from "@tests/fixtures/program-write/corpus";
import { REPOSITORY_ROOT } from "@tests/fixtures/repo-paths";
import { syncLiveSchema } from "@tests/fixtures/sync-schema";
import { beforeAll, describe, expect, test } from "vitest";

export const RUNNER = join(REPOSITORY_ROOT, "dist/program/run.mjs");
const CHILD = join(REPOSITORY_ROOT, "tests/fixtures/program-write/child.mjs");

interface ProgramWriteDatabase {
  readonly dialect: keyof typeof RESETS;
  /** What the child opens at `location`. */
  readonly child: "sqlite" | "pglite" | "pg" | "mysql";
  readonly location: string;
  createDriver(): AnyDriver;
  /** Drops the tables of a database that outlives its tests. */
  drop?(): Promise<void>;
}

export function runProgramWrites(
  name: string,
  { dialect, child, location, createDriver, drop }: ProgramWriteDatabase
): void {
  describe(`program writes on ${name}`, () => {
    let answered: Awaited<ReturnType<typeof settleWrites>>;
    let elsewhere: unknown[];

    beforeAll(async () => {
      if (!existsSync(RUNNER))
        throw new Error("Run `pnpm package:build` first: dist/ has no runner.");
      await drop?.();
      const db = programWriteClient(createDriver());
      await syncLiveSchema(db);
      const reset = RESETS[dialect];
      answered = await settleWrites({ db, reset });
      const [seed] = seedPrograms(db);
      const tables = tablesOf(db).map((table) => table.compile());
      // An embedded database is opened by one process at a time.
      await db.$disconnect();
      const outcomes: WriteOutcome[] = JSON.parse(
        execFileSync(
          process.execPath,
          [CHILD, pathToFileURL(RUNNER).href, child, location],
          {
            encoding: "utf8",
            // Another zone than this process's: an instant is the one stored.
            env: { ...process.env, TZ: "America/Caracas" },
            input: JSON.stringify({
              reset,
              seed: seed!.compile(),
              tables,
              cases: answered.cases.map(({ plan, inputs }) => ({
                plan,
                inputs: portable(inputs),
              })),
            }),
            maxBuffer: 64 * 1024 * 1024,
          }
        )
      );
      elsewhere = outcomes.map((outcome, index) => ({
        name: answered.cases[index]!.name,
        ...(comparable(outcome) as object),
      }));
      await drop?.();
    }, 120_000);

    test("the client refuses the cases that are to be, and no other", () => {
      const refused = answered.direct.flatMap((each) => {
        const { name: of, error } = each as { name: string; error?: unknown };
        return error ? [of] : [];
      });
      expect(refused).toEqual(
        answered.cases.flatMap((each) => (each.refused ? [each.name] : []))
      );
    });
    test("a program answers what the client does, and leaves the same rows", () => {
      expect(answered.program).toEqual(answered.direct);
    });
    test("so does its plan where there is no VibORM", () => {
      expect(elsewhere).toEqual(answered.direct);
    });
  });
}
