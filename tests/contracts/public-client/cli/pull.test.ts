import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createPullCommand, formatPullReport } from "@src/cli/commands/pull";
import {
  makeTempProject,
  type TempProject,
} from "@tests/contracts/public-client/cli/_harness";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";

class ExitSentinel extends Error {
  readonly code: number;

  constructor(code: number) {
    super(`exit ${code}`);
    this.code = code;
  }
}

let project: TempProject | undefined;
const originalCwd = process.cwd();
const originalDatabaseUrl = process.env.DATABASE_URL;

afterEach(() => {
  process.chdir(originalCwd);
  if (originalDatabaseUrl === undefined)
    Reflect.deleteProperty(process.env, "DATABASE_URL");
  else process.env.DATABASE_URL = originalDatabaseUrl;
  project?.cleanup();
  project = undefined;
  process.exitCode = undefined;
  vi.restoreAllMocks();
});

function createSqliteFixture(filename = "app.db"): string {
  project = makeTempProject();
  const dbPath = join(project.dir, filename);
  const db = new Database(dbPath);
  try {
    db.exec(`
      CREATE TABLE users (
        id INTEGER PRIMARY KEY,
        email TEXT NOT NULL UNIQUE
      );
      CREATE TABLE posts (
        id INTEGER PRIMARY KEY,
        title TEXT NOT NULL
      );
    `);
  } finally {
    db.close();
  }
  return dbPath;
}

async function runPullArgs(args: string[]) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    stdout.push(String(chunk));
    return true;
  });
  vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    stderr.push(String(chunk));
    return true;
  });
  vi.spyOn(process, "exit").mockImplementation((code) => {
    throw new ExitSentinel(Number(code ?? 0));
  });
  await createPullCommand().parseAsync(args, { from: "user" });
  return { stdout: stdout.join(""), stderr: stderr.join("") };
}

describe("formatPullReport", () => {
  it("reports a clean schema when nothing is skipped or warned", () => {
    expect(formatPullReport([], [])).toBe(
      "The document states the whole database; a push of it plans nothing.\n"
    );
  });

  it("formats skipped objects and warnings with located table/name pairs", () => {
    const report = formatPullReport(
      [
        {
          kind: "trigger",
          table: "users",
          name: "audit_ins",
          reason: "triggers are not represented",
        },
        {
          kind: "view",
          name: "active_users",
          reason: "unmanaged view",
        },
      ],
      [
        {
          kind: "narrowed-type",
          table: "users",
          name: "bio",
          message: "custom SQL type mapped to string",
        },
      ]
    );
    expect(report).toBe(
      [
        "Not in the document (2):",
        "  - trigger users.audit_ins: triggers are not represented",
        "  - view active_users: unmanaged view",
        "Warnings (1):",
        "  - [narrowed-type] users.bio: custom SQL type mapped to string",
        "",
      ].join("\n")
    );
  });
});

describe("viborm pull", () => {
  it("refuses to run without --json", async () => {
    await expect(runPullArgs([])).rejects.toThrow("exit 1");
  });

  it("refuses when neither --url nor DATABASE_URL is provided", async () => {
    project = makeTempProject();
    process.chdir(project.dir);
    Reflect.deleteProperty(process.env, "DATABASE_URL");
    await expect(runPullArgs(["--json"])).rejects.toThrow("exit 1");
  });

  it("writes the introspected JSON document to stdout with --url", async () => {
    const dbPath = createSqliteFixture();
    process.chdir(project!.dir);
    const { stdout, stderr } = await runPullArgs([
      "--json",
      "--url",
      `file:${dbPath}`,
    ]);
    const doc = JSON.parse(stdout);
    expect(Object.keys(doc.models).sort()).toEqual(["posts", "users"]);
    expect(stderr).toContain("The document states the whole database");
  });

  it("loads DATABASE_URL from .env and supports --tables, --light and --out", async () => {
    const dbPath = createSqliteFixture();
    process.chdir(project!.dir);
    Reflect.deleteProperty(process.env, "DATABASE_URL");
    writeFileSync(join(project!.dir, ".env"), `DATABASE_URL=file:${dbPath}\n`);

    const { stdout, stderr } = await runPullArgs([
      "--json",
      "--tables",
      "users, ",
      "posts",
      "--light",
      "--out",
      "schema.json",
    ]);

    expect(stdout).toBe("");
    const written = JSON.parse(
      readFileSync(join(project!.dir, "schema.json"), "utf8")
    );
    expect(written.light).toBe(true);
    expect(Object.keys(written.models).sort()).toEqual(["posts", "users"]);
    expect(stderr).toContain("The document states the whole database");
  });
});
