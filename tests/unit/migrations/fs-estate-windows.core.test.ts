import { mkdtempSync, type PathLike, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { VibORMErrorCode } from "@src/errors";
import { utf8Bytes } from "@src/migrations/identity";
import { createFsStorageWriter } from "@src/migrations/storage/fs-estate";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

/**
 * The writer as Windows runs it, provable from any platform. `node:path` is its
 * own Windows half, the platform reads `win32`, and every path under the estate
 * reaches the real syscalls inside a temporary directory. A directory opens and
 * then refuses its fsync with EPERM, which is what Windows answers.
 */
const windows = vi.hoisted(() => ({ estate: "C:\\estate", directory: "" }));

vi.mock("node:path", async (importOriginal) => {
  const { win32 } = await importOriginal<typeof import("node:path")>();
  return { ...win32, default: win32 };
});

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const real = (path: PathLike): PathLike =>
    typeof path === "string" && path.startsWith(windows.estate)
      ? windows.directory +
        path.slice(windows.estate.length).replaceAll("\\", "/")
      : path;
  return {
    ...actual,
    default: actual,
    existsSync: (path: PathLike) => actual.existsSync(real(path)),
    fsyncSync: (fd: number) => {
      if (actual.fstatSync(fd).isDirectory()) {
        throw Object.assign(new Error("EPERM: operation not permitted"), {
          code: "EPERM",
        });
      }
      actual.fsyncSync(fd);
    },
    linkSync: (existing: PathLike, next: PathLike) =>
      actual.linkSync(real(existing), real(next)),
    lstatSync: (path: PathLike) => actual.lstatSync(real(path)),
    mkdirSync: (path: PathLike, options: { recursive: true }) =>
      actual.mkdirSync(real(path), options),
    openSync: (path: PathLike, flags: number, mode?: number) =>
      actual.openSync(real(path), flags, mode),
    readdirSync: (path: PathLike) => actual.readdirSync(real(path)),
    readFileSync: (path: PathLike) => actual.readFileSync(real(path)),
    unlinkSync: (path: PathLike) => actual.unlinkSync(real(path)),
  };
});

const PAYLOAD = utf8Bytes("estate payload");
const HASH = "a".repeat(64);

beforeEach(() => {
  windows.directory = mkdtempSync(`${tmpdir()}/viborm-fs-windows-`);
  vi.stubGlobal(
    "process",
    Object.create(process, { platform: { value: "win32" } })
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  rmSync(windows.directory, { recursive: true, force: true });
});

describe("filesystem estate publication on Windows", () => {
  test("publishes once, then answers identical", async () => {
    const storage = createFsStorageWriter(windows.estate);

    await expect(storage.publishEstate(PAYLOAD)).resolves.toEqual({
      outcome: "created",
    });
    await expect(storage.publishSql(HASH, PAYLOAD)).resolves.toEqual({
      outcome: "created",
    });
    await expect(storage.publishSql(HASH, PAYLOAD)).resolves.toEqual({
      outcome: "identical",
    });
    await expect(storage.readSql(HASH)).resolves.toEqual(PAYLOAD);
    await expect(storage.listSql()).resolves.toEqual([HASH]);
  });

  test("refuses an id that reaches a sibling sharing the root's prefix", async () => {
    const storage = createFsStorageWriter(windows.estate);

    await expect(
      storage.publishSql("..\\..\\estate-other\\file", PAYLOAD)
    ).rejects.toMatchObject({
      code: VibORMErrorCode.MIGRATION_INVALID_ESTATE,
      message: expect.stringContaining("escapes the storage root"),
    });
    expect(readdirSync(windows.directory)).toEqual([]);
  });
});
