/**
 * The program corpus on one database, answered three ways: by the client, by
 * the compiled program, and by the plan as JSON text in a Node process that
 * loads the built runner and the raw client, and no VibORM.
 */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { AnyDriver } from "@drivers/exports";
import {
  programReadClient,
  programReadCorpus,
  type SettledRead,
  seedProgramReads,
  settleRead,
} from "@tests/fixtures/program-read/corpus";
import { portable } from "@tests/fixtures/program-read/portable.mjs";
import { REPOSITORY_ROOT } from "@tests/fixtures/repo-paths";
import { syncLiveSchema } from "@tests/fixtures/sync-schema";
import { beforeAll, describe, expect, test } from "vitest";

const RUNNER = join(REPOSITORY_ROOT, "dist/program/run.mjs");
const CHILD = join(REPOSITORY_ROOT, "tests/fixtures/program-read/child.mjs");

interface ProgramReadDatabase {
  /** What the child opens at `location`. */
  readonly child: "sqlite" | "pglite" | "pg" | "mysql";
  readonly location: string;
  createDriver(): AnyDriver;
  /** Empties a database that outlives its tests. */
  reset?(): Promise<void>;
}

export function runProgramReads(
  name: string,
  { child, location, createDriver, reset }: ProgramReadDatabase
): void {
  describe(`program reads on ${name}`, () => {
    let direct: SettledRead[];
    let program: SettledRead[];
    let elsewhere: SettledRead[];

    beforeAll(async () => {
      if (!existsSync(RUNNER))
        throw new Error("Run `pnpm package:build` first: dist/ has no runner.");
      await reset?.();
      const db = programReadClient(createDriver());
      await syncLiveSchema(db);
      await seedProgramReads(db);
      const corpus = programReadCorpus(db);
      direct = [];
      program = [];
      for (const read of corpus) {
        direct.push(await settleRead(read.name, read.direct));
        program.push(await settleRead(read.name, read.program));
      }
      // An embedded database is opened by one process at a time.
      await db.$disconnect();
      const answers: Omit<SettledRead, "name">[] = JSON.parse(
        execFileSync(
          process.execPath,
          [CHILD, pathToFileURL(RUNNER).href, child, location],
          {
            encoding: "utf8",
            // Another zone than this process's: an instant is the one stored.
            env: { ...process.env, TZ: "America/Caracas" },
            input: JSON.stringify(
              corpus.map(({ plan, inputs }) => ({
                plan,
                inputs: portable(inputs),
              }))
            ),
            maxBuffer: 64 * 1024 * 1024,
          }
        )
      );
      elsewhere = corpus.map((read, index) => ({
        name: read.name,
        ...answers[index],
      }));
      await reset?.();
    }, 120_000);

    test("the client answers every read, but where it is asked for a row there is not", () => {
      expect(direct.filter((read) => read.error !== undefined)).toEqual([
        { name: "findUniqueOrThrow #1", error: "NOT_FOUND" },
        { name: "findFirstOrThrow #1", error: "NOT_FOUND" },
      ]);
    });
    test("a program answers what the client does", () => {
      expect(program).toEqual(direct);
    });
    test("its plan answers it where there is no VibORM", () => {
      expect(elsewhere).toEqual(direct);
    });
  });
}
