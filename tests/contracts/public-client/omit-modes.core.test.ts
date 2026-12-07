/**
 * Phase 1: Unified OmitMode ("always" | "default") on ScalarChain.omit() and
 * model.omit(), plus PG.VECTOR.HALFVEC, metric: "ip", and read-gated _distance.
 */

import { PostgresAdapter } from "@adapters/databases/postgres/postgres-adapter";
import { createClient } from "@client/client";
import { defaultOmit } from "@client/default-omit-extension";
import type { InferDatabase } from "@client/types";
import { SQLite3Driver } from "@drivers/sqlite3";
import { extension } from "@extensions/extension";
import { gate, rule } from "@extensions/index";
import { s } from "@schema";
import { PG } from "@schema/scalars/native-types";
import {
  projectableScalarNames,
  schemaDefaultOmit,
} from "@validation/model/core/projection";
import Database from "better-sqlite3";
import { describe, expect, expectTypeOf, it } from "vitest";

const docModel = s.model({
  id: s.string().id(),
  title: s.string(),
  secret: s.string().omit("always"),
  embedding: s.vector(PG.VECTOR.HALFVEC).dimension(3).omit("default"),
});

const accountModel = s
  .model({
    id: s.string().id(),
    email: s.string(),
    passwordHash: s.string(),
    bio: s.string().nullable(),
  })
  .omit({
    passwordHash: "always",
    bio: "default",
  });

const legacyModel = s
  .model({
    id: s.string().id(),
    token: s.string(),
  })
  .omit({ token: true });

describe("Phase 1: unified OmitMode ('always' | 'default')", () => {
  it("classifies Layer 1 ('always'/true) vs Layer 2 ('default') accurately", () => {
    expect(projectableScalarNames(docModel)).toEqual([
      "id",
      "title",
      "embedding",
    ]);
    expect(schemaDefaultOmit(docModel)).toEqual({ embedding: true });

    expect(projectableScalarNames(accountModel)).toEqual([
      "id",
      "email",
      "bio",
    ]);
    expect(schemaDefaultOmit(accountModel)).toEqual({ bio: true });

    expect(projectableScalarNames(legacyModel)).toEqual(["id"]);
    expect(schemaDefaultOmit(legacyModel)).toBeUndefined();
  });

  it("refuses invalid omit mode on scalars at runtime", () => {
    expect(() =>
      (s.string() as unknown as { omit: (m: string) => unknown }).omit(
        "invalid"
      )
    ).toThrow('omit() requires "always" or "default"');
  });

  it("infers InferDatabase Row excluding both 'always' and 'default' omitted fields", () => {
    type Db = InferDatabase<{
      doc: typeof docModel;
      account: typeof accountModel;
      legacy: typeof legacyModel;
    }>;
    expectTypeOf<Db["doc"]["Row"]>().toEqualTypeOf<{
      id: string;
      title: string;
    }>();
    expectTypeOf<Db["account"]["Row"]>().toEqualTypeOf<{
      id: string;
      email: string;
    }>();
    expectTypeOf<Db["legacy"]["Row"]>().toEqualTypeOf<{
      id: string;
    }>();
  });

  it("enforces Layer 1 hard refusal and Layer 2 soft default overridable by select/omit on SQLite", async () => {
    const folder = s.model({
      id: s.string().id(),
      name: s.string(),
      items: s.toMany(() => item),
    });
    const item = s.model({
      id: s.string().id(),
      title: s.string(),
      secret: s.string().omit("always"),
      blobText: s.string().omit("default"),
      folderId: s.string(),
      folder: s
        .toOne(() => folder)
        .fields("folderId")
        .references("id"),
    });

    const sqlite = new Database(":memory:");
    sqlite.exec(`
      CREATE TABLE "folder" ("id" TEXT PRIMARY KEY, "name" TEXT NOT NULL);
      CREATE TABLE "item" ("id" TEXT PRIMARY KEY, "title" TEXT NOT NULL, "secret" TEXT NOT NULL, "blobText" TEXT NOT NULL, "folderId" TEXT NOT NULL);
      INSERT INTO "folder" VALUES ('f1', 'Root');
      INSERT INTO "item" VALUES ('i1', 'Alpha', 'top-secret', 'heavy-payload', 'f1');
    `);

    const driver = new SQLite3Driver({ client: sqlite });
    const client = createClient({ driver, schema: { folder, item } });

    // Default read omits both 'secret' (Layer 1) and 'blobText' (Layer 2)
    const defaultRows = await client.item.findMany();
    expect(defaultRows).toEqual([{ id: "i1", title: "Alpha", folderId: "f1" }]);
    expectTypeOf(defaultRows).toEqualTypeOf<
      { id: string; title: string; folderId: string }[]
    >();

    // Explicit select restores Layer 2 ('default') field
    const selectedRows = await client.item.findMany({
      select: { id: true, blobText: true },
    });
    expect(selectedRows).toEqual([{ id: "i1", blobText: "heavy-payload" }]);
    expectTypeOf(selectedRows).toEqualTypeOf<
      { id: string; blobText: string }[]
    >();

    // omit: { blobText: false } restores Layer 2 field
    const unomittedRows = await client.item.findMany({
      omit: { blobText: false },
    });
    expect(unomittedRows).toEqual([
      {
        id: "i1",
        title: "Alpha",
        blobText: "heavy-payload",
        folderId: "f1",
      },
    ]);
    expectTypeOf(unomittedRows).toEqualTypeOf<
      { id: string; title: string; blobText: string; folderId: string }[]
    >();

    // Layer 1 ('always') cannot be selected or unomitted
    await expect(
      client.item.findMany({
        select: { id: true, secret: true } as never,
      })
    ).rejects.toThrow();
    await expect(
      client.item.findMany({
        omit: { secret: false } as never,
      })
    ).rejects.toThrow();

    // Nested include also applies Layer 2 default omission and allows override
    const foldersDefault = await client.folder.findMany({
      include: { items: true },
    });
    expect(foldersDefault).toEqual([
      {
        id: "f1",
        name: "Root",
        items: [{ id: "i1", title: "Alpha", folderId: "f1" }],
      },
    ]);

    const foldersRestored = await client.folder.findMany({
      include: { items: { omit: { blobText: false } } },
    });
    expect(foldersRestored).toEqual([
      {
        id: "f1",
        name: "Root",
        items: [
          {
            id: "i1",
            title: "Alpha",
            blobText: "heavy-payload",
            folderId: "f1",
          },
        ],
      },
    ]);

    // Composes with client-level defaultOmit()
    const extended = client.$extends(defaultOmit({ item: { title: true } }));
    const bothOmitted = await extended.item.findMany();
    expect(bothOmitted).toEqual([{ id: "i1", folderId: "f1" }]);

    sqlite.close();
  });
});

describe("Phase 1: PG_VECTOR halfvec bounds and ip metric SQL", () => {
  const adapter = new PostgresAdapter();

  it("emits ::halfvec cast and enforces float16 finite bounds", () => {
    const ok = adapter.vector.literal([1, -2.5, 65_504], "halfvec");
    expect(ok.strings.join("?")).toBe("?::halfvec");
    expect(ok.values).toEqual(["[1,-2.5,65504]"]);

    expect(() => adapter.vector.literal([65_505], "halfvec")).toThrow(
      "halfvec requires finite float16"
    );
    expect(() => adapter.vector.literal([-70_000], "halfvec")).toThrow(
      "halfvec requires finite float16"
    );
    expect(() => adapter.vector.literal([Number.NaN], "halfvec")).toThrow(
      "halfvec requires finite float16"
    );
  });

  it("emits <#> for ip metric with exact (+ 0) and servable forms", () => {
    const col = adapter.identifiers.escape("embedding");
    const vec = adapter.vector.literal([1, 2], "vector");
    expect(adapter.vector.ip(col, vec).strings.join("?")).toBe(
      '"embedding" <#> ?::vector'
    );
    expect(adapter.vector.ip(col, vec, "servable").strings.join("?")).toBe(
      '"embedding" <#> ?::vector'
    );
    expect(adapter.vector.ip(col, vec, "exact").strings.join("?")).toBe(
      '("embedding" <#> ?::vector) + 0'
    );
  });

  it("exposes gate() compatibility smoke check on extensions", () => {
    expect(typeof extension).toBe("function");
    expect(typeof rule).toBe("function");
    expect(typeof gate).toBe("function");
  });
});
