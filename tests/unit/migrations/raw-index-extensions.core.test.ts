/**
 * Phase 0: Extension preflight (pg_extension + extversion + pg_am) and
 * extension-conditioned `.rawIndex()` alternatives (`requires`).
 */

import { createClient } from "@client/client";
import { s } from "@schema";
import { getMigrationDriver } from "@src/migrations/drivers";
import { postgresMigrationDriver } from "@src/migrations/drivers/postgres";
import { pgPreflightSchemaRequirements } from "@src/migrations/drivers/postgres/runtime";
import { generateV1 } from "@src/migrations/generate-v1";
import {
  compareExtensionVersions,
  extractRawIndexAccessMethod,
  parseExtensionProfile,
  parseExtensionRequirement,
  rawIndexHash,
} from "@src/migrations/raw-index";
import { serializeModels } from "@src/migrations/serializer";
import { MemoryEstateStorage } from "@src/migrations/storage/memory";
import type { SchemaSnapshot } from "@src/migrations/types";
import {
  encodeSnapshot,
  parseSnapshotDocument,
} from "@src/migrations/v1-parse-snapshot";
import { describe, expect, it } from "vitest";

const TIN_ONLY_RE = /chunk\.chunk_tin_only.*tin.*vector >= 0\.8\.0/;

import { pgEstateDriver } from "./_estate";

const TIN_SQL = "CREATE INDEX {name} ON {table} USING tin ({snippet})";
const GIN_SQL =
  "CREATE INDEX {name} ON {table} USING gin ((to_tsvector('simple', {snippet})))";
const HNSW_SQL =
  "CREATE INDEX {name} ON {table} USING hnsw ({embedding} vector_cosine_ops)";
const BTREE_SQL = "CREATE INDEX {name} ON {table} ({title})";

const chunkWithFallback = () =>
  s
    .model({
      id: s.string().id(),
      snippet: s.string(),
    })
    .rawIndex("chunk_search_idx", {
      pg: [{ requires: "tin >= 0.2.0", text: TIN_SQL }, { text: GIN_SQL }],
    })
    .map("chunks");

const chunkWithoutFallback = () =>
  s
    .model({
      id: s.string().id(),
      snippet: s.string(),
    })
    .rawIndex("chunk_tin_only", {
      pg: [{ requires: ["tin", "vector >= 0.8.0"], text: TIN_SQL }],
    })
    .map("chunks");

describe("Phase 0: extension requirement & access method helpers", () => {
  it("parses extension specs with and without minimum versions", () => {
    expect(parseExtensionRequirement("tin")).toEqual({ name: "tin" });
    expect(parseExtensionRequirement("vector >= 0.8.0")).toEqual({
      name: "vector",
      minVersion: "0.8.0",
    });
    expect(() => parseExtensionRequirement("bad spec!")).toThrow("invalid");
    expect(() => parseExtensionRequirement("")).toThrow("invalid");
  });

  it("compares dotted extension versions accurately", () => {
    expect(compareExtensionVersions("0.8.0", "0.8.0")).toBe(0);
    expect(compareExtensionVersions("0.8.1", "0.8.0")).toBe(1);
    expect(compareExtensionVersions("0.7.4", "0.8.0")).toBe(-1);
    expect(compareExtensionVersions("1.0", "0.9.9")).toBe(1);
    expect(compareExtensionVersions("0.8.0-rc1", "0.8.0")).toBe(-1);
    expect(compareExtensionVersions("0.8.0", "0.8.0-rc1")).toBe(1);
    expect(compareExtensionVersions("0.8.0-rc1", "0.8.0-rc2")).toBe(-1);
  });

  it("parses offline extension profiles", () => {
    const profile = parseExtensionProfile(["tin", "vector@0.8.0"]);
    expect(profile.get("tin")).toBe("*");
    expect(profile.get("vector")).toBe("0.8.0");
    expect(() => parseExtensionProfile(["tin", "tin"])).toThrow("repeats");
    expect(() => parseExtensionProfile(["vector@bad"])).toThrow("Invalid");
  });

  it("extracts PostgreSQL access methods from raw index templates", () => {
    expect(extractRawIndexAccessMethod(TIN_SQL)).toBe("tin");
    expect(extractRawIndexAccessMethod(HNSW_SQL)).toBe("hnsw");
    expect(
      extractRawIndexAccessMethod(
        'CREATE UNIQUE INDEX {name} ON {table} USING "lakebase_bm25" ({snippet})'
      )
    ).toBe("lakebase_bm25");
    expect(extractRawIndexAccessMethod(BTREE_SQL)).toBeUndefined();
  });
});

describe("Phase 0: extension-conditioned .rawIndex() serialization & generate", () => {
  it("picks the first satisfied alternative and falls back when missing or too old", () => {
    const withTin = serializeModels(
      { chunk: chunkWithFallback() },
      {
        migrationDriver: postgresMigrationDriver,
        installedExtensions: new Map([["tin", "0.2.1"]]),
      }
    );
    expect(withTin.tables[0]!.indexes).toEqual([
      {
        name: "chunk_search_idx",
        columns: ["snippet"],
        unique: false,
        raw: {
          hash: rawIndexHash(TIN_SQL),
          template: TIN_SQL,
          requires: ["tin >= 0.2.0"],
        },
      },
    ]);

    const withOldTin = serializeModels(
      { chunk: chunkWithFallback() },
      {
        migrationDriver: postgresMigrationDriver,
        installedExtensions: new Map([["tin", "0.1.9"]]),
      }
    );
    expect(withOldTin.tables[0]!.indexes).toEqual([
      {
        name: "chunk_search_idx",
        columns: ["snippet"],
        unique: false,
        raw: {
          hash: rawIndexHash(GIN_SQL),
          template: GIN_SQL,
        },
      },
    ]);

    const withoutTin = serializeModels(
      { chunk: chunkWithFallback() },
      {
        migrationDriver: postgresMigrationDriver,
        installedExtensions: new Map(),
      }
    );
    expect(withoutTin.tables[0]!.indexes[0]!.raw!.hash).toBe(
      rawIndexHash(GIN_SQL)
    );
  });

  it("fails closed when no alternative matches and names missing extensions", () => {
    expect(() =>
      serializeModels(
        { chunk: chunkWithoutFallback() },
        {
          migrationDriver: postgresMigrationDriver,
          installedExtensions: new Map([["vector", "0.7.4"]]),
        }
      )
    ).toThrow(TIN_ONLY_RE);
  });

  it("validates unpicked fallback templates eagerly", () => {
    const brokenFallback = s
      .model({ id: s.string().id(), snippet: s.string() })
      .rawIndex("bad_fb", {
        pg: [
          { requires: "tin", text: TIN_SQL },
          { text: "CREATE INDEX {name} ON {table} ({nonexistent})" },
        ],
      });
    expect(() =>
      serializeModels(
        { chunk: brokenFallback },
        {
          migrationDriver: postgresMigrationDriver,
          installedExtensions: new Map([["tin", "1.0.0"]]),
        }
      )
    ).toThrow("nonexistent");
  });

  it("round-trips raw.requires through snapshot encode/parse", () => {
    const snapshot = serializeModels(
      { chunk: chunkWithFallback() },
      {
        migrationDriver: postgresMigrationDriver,
        installedExtensions: new Map([["tin", "0.2.0"]]),
      }
    );
    const { bytes, snapshotHash } = encodeSnapshot(snapshot);
    const parsed = parseSnapshotDocument(bytes, snapshotHash);
    expect(parsed.tables[0]!.indexes[0]!.raw?.requires).toEqual([
      "tin >= 0.2.0",
    ]);
  });

  it("refuses offline generate() without extensions profile and succeeds deterministically with one", async () => {
    const schema = { chunk: chunkWithFallback() };
    const client = createClient({
      driver: pgEstateDriver("public"),
      schema,
    });
    const storage = new MemoryEstateStorage();

    await expect(generateV1(client, storage)).rejects.toThrow(
      "cannot be resolved offline without an explicit extensions profile"
    );

    const withTin = await generateV1(client, storage, {
      dryRun: true,
      extensions: ["tin@0.3.0"],
    });
    expect(withTin.outcome).toBe("preview");
    expect(withTin.sql).toContain("USING tin");

    const withoutTin = await generateV1(client, storage, {
      dryRun: true,
      extensions: [],
    });
    expect(withoutTin.outcome).toBe("preview");
    expect(withoutTin.sql).toContain("USING gin");
  });
});

describe("Phase 0: PostgreSQL preflight (pg_extension, extversion, pg_am)", () => {
  const boundDriver = getMigrationDriver(pgEstateDriver("public"));

  function snapshotWithRaw(
    template: string,
    requires?: readonly string[]
  ): SchemaSnapshot {
    return {
      tables: [
        {
          name: "chunks",
          columns: [
            { name: "id", type: "text", nullable: false },
            { name: "snippet", type: "text", nullable: false },
          ],
          primaryKey: { columns: ["id"], name: "chunks_pkey" },
          indexes: [
            {
              name: "chunk_search_idx",
              columns: ["snippet"],
              unique: false,
              raw: {
                hash: rawIndexHash(template),
                template,
                ...(requires ? { requires } : {}),
              },
            },
          ],
          foreignKeys: [],
          uniqueConstraints: [],
        },
      ],
    };
  }

  it("refuses missing required extension before any DDL", async () => {
    const snap = snapshotWithRaw(TIN_SQL, ["tin >= 0.2.0"]);
    await expect(
      pgPreflightSchemaRequirements(
        boundDriver,
        [snap],
        async (sql) => {
          if (sql.includes("pg_extension")) return { rows: [] };
          return { rows: [] };
        },
        []
      )
    ).rejects.toThrow(
      'Raw index "chunks.chunk_search_idx" requires PostgreSQL extension "tin", which is not installed'
    );
  });

  it("refuses insufficient extension version before any DDL", async () => {
    const snap = snapshotWithRaw(TIN_SQL, ["tin >= 0.2.0"]);
    await expect(
      pgPreflightSchemaRequirements(
        boundDriver,
        [snap],
        async <T>(sql: string): Promise<{ rows: T[] }> => {
          if (sql.includes("pg_extension"))
            return {
              rows: [{ extname: "tin", extversion: "0.1.5" }] as unknown as T[],
            };
          return { rows: [] };
        },
        []
      )
    ).rejects.toThrow(
      'Raw index "chunks.chunk_search_idx" requires PostgreSQL extension "tin" >= 0.2.0 (installed: 0.1.5)'
    );
  });

  it("refuses missing raw index access method in pg_am before any DDL", async () => {
    const lakebaseSql =
      "CREATE INDEX {name} ON {table} USING lakebase_bm25 ({snippet})";
    const snap = snapshotWithRaw(lakebaseSql);
    await expect(
      pgPreflightSchemaRequirements(
        boundDriver,
        [snap],
        async (sql) => {
          if (sql.includes("pg_am")) return { rows: [] };
          return { rows: [] };
        },
        []
      )
    ).rejects.toThrow(
      'Raw index "chunks.chunk_search_idx" uses access method "lakebase_bm25", which is not installed in pg_am'
    );
  });

  it("passes when extension version and pg_am both satisfy requirements", async () => {
    const snap = snapshotWithRaw(TIN_SQL, ["tin >= 0.2.0"]);
    await expect(
      pgPreflightSchemaRequirements(
        boundDriver,
        [snap],
        async <T>(sql: string): Promise<{ rows: T[] }> => {
          if (sql.includes("pg_extension"))
            return {
              rows: [{ extname: "tin", extversion: "0.2.4" }] as unknown as T[],
            };
          if (sql.includes("pg_am"))
            return { rows: [{ amname: "tin" }] as unknown as T[] };
          return { rows: [] };
        },
        []
      )
    ).resolves.toBe(false);
  });
});
