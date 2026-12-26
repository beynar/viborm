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
} from "@tests/fixtures/program-write/corpus";
import type {
  Case,
  Outcome,
  settleCases,
} from "@tests/fixtures/program-write/settle";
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

/** The writes proven, over tables of their own. */
interface Corpus<TClient> {
  readonly resets: typeof RESETS;
  client(driver: AnyDriver): TClient;
  /** The client its tables are made with. */
  base(db: TClient): Parameters<typeof syncLiveSchema>[0];
  settle(asked: {
    db: TClient;
    reset: readonly string[];
  }): Promise<
    { cases: readonly Omit<Case, "direct">[] } & Awaited<
      ReturnType<typeof settleCases>
    >
  >;
  seeds(db: TClient): readonly { compile(): unknown }[];
  tables(db: TClient): readonly { compile(): unknown }[];
  comparable(outcome: Outcome): unknown;
}

const WRITES: Corpus<ReturnType<typeof programWriteClient>> = {
  resets: RESETS,
  client: programWriteClient,
  base: (db) => db,
  settle: settleWrites,
  seeds: seedPrograms,
  tables: tablesOf,
  comparable,
};

/** The outcome of each case in a process that holds no VibORM. */
export function runElsewhere(
  child: ProgramWriteDatabase["child"],
  location: string,
  asked: {
    readonly reset: readonly string[];
    readonly seed: unknown;
    readonly tables: readonly unknown[];
    readonly cases: readonly {
      readonly plan: unknown;
      readonly inputs: Record<string, unknown>;
      readonly server?: Record<string, unknown>;
    }[];
  }
): Outcome[] {
  if (!existsSync(RUNNER))
    throw new Error("Run `pnpm package:build` first: dist/ has no runner.");
  return JSON.parse(
    execFileSync(
      process.execPath,
      [CHILD, pathToFileURL(RUNNER).href, child, location],
      {
        encoding: "utf8",
        // Another zone than this process's: an instant is the one stored.
        env: { ...process.env, TZ: "America/Caracas" },
        input: JSON.stringify({
          ...asked,
          cases: asked.cases.map(({ plan, inputs, server }) => ({
            plan,
            inputs: portable(inputs),
            server: server && portable(server),
          })),
        }),
        maxBuffer: 64 * 1024 * 1024,
      }
    )
  );
}

export const runProgramWrites = (
  name: string,
  database: ProgramWriteDatabase
): void => runCorpus(`program writes on ${name}`, WRITES, database);

export function runCorpus<TClient extends { $disconnect(): Promise<unknown> }>(
  name: string,
  corpus: Corpus<TClient>,
  { dialect, child, location, createDriver, drop }: ProgramWriteDatabase
): void {
  describe(name, () => {
    let answered: Awaited<ReturnType<typeof corpus.settle>>;
    let elsewhere: unknown[];

    beforeAll(async () => {
      await drop?.();
      const db = corpus.client(createDriver());
      await syncLiveSchema(corpus.base(db));
      const reset = corpus.resets[dialect];
      answered = await corpus.settle({ db, reset });
      const [seed] = corpus.seeds(db);
      const tables = corpus.tables(db).map((table) => table.compile());
      // An embedded database is opened by one process at a time.
      await db.$disconnect();
      const outcomes = runElsewhere(child, location, {
        reset,
        seed: seed!.compile(),
        tables,
        cases: answered.cases,
      });
      elsewhere = outcomes.map((outcome, index) => ({
        name: answered.cases[index]!.name,
        ...(corpus.comparable(outcome) as object),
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
