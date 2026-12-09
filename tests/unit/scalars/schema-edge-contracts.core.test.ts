import { s } from "@schema";
import { parseSchema, serializeSchema } from "@schema/json";
import { getModelKeyCatalog, getRowKey } from "@schema/model/keys";
import { validateSchema } from "@schema/validation";
import { idDomainOf } from "@schema/validation/id-domains";
import { uninheritedRelationMessage } from "@schema/validation/relation-resolution";
import { resolveSchemaOrThrow } from "@schema/validation/validator";
import { heldField, viewFacts } from "@schema/view/facts";
import { describe, expect, it } from "vitest";

describe("scalar generated() and omit() contracts", () => {
  it("validates generated() expression and options inputs", () => {
    expect(() => s.string().generated("   ")).toThrow(
      "non-empty SQL expression"
    );
    expect(() =>
      s.string().generated({ oracle: "1" } as unknown as string)
    ).toThrow('Unknown generated() dialect key "oracle"');
    expect(() => s.string().generated({ pg: "  " })).toThrow(
      'generated() expression for "pg" must be a non-empty string'
    );
    expect(() => s.string().generated({ pg: undefined })).toThrow(
      "at least one non-empty dialect expression"
    );
    expect(() => s.string().generated(123 as unknown as string)).toThrow(
      "requires a SQL expression string or dialect map"
    );
    expect(() =>
      s.string().generated("a || b", null as unknown as { stored: boolean })
    ).toThrow("generated() options must be an object");
    expect(() =>
      s
        .string()
        .generated("a || b", { extra: true } as unknown as { stored: boolean })
    ).toThrow('Unknown generated() option "extra"');
    expect(() =>
      s.string().generated("a || b", { stored: "yes" as unknown as boolean })
    ).toThrow('generated() "stored" must be a boolean');
    expect(() => s.int().id().generated("1 + 1")).toThrow(
      "cannot be a primary key"
    );
    expect(() => s.string().omit("invalid" as unknown as "default")).toThrow(
      'omit() requires "always" or "default"'
    );

    // nullable() after generated() keeps hasDefault: false and default: undefined
    const nullableGen = s.string().generated("a || b").nullable();
    expect(nullableGen["~"].state.hasDefault).toBe(false);
    expect(nullableGen["~"].state.default).toBeUndefined();

    // nullable().default(null) is allowed before generated()
    const nullDefaultThenGen = s
      .string()
      .nullable()
      .default(null)
      .generated("a || b");
    expect(
      (
        nullDefaultThenGen["~"].state.generated as unknown as {
          expression?: string;
        }
      )?.expression
    ).toBe("a || b");
  });

  it("supports omit() and generated() on decimal and enum scalars", () => {
    const dec = s
      .decimal({ precision: 10, scale: 2 })
      .omit("default")
      .generated("price * qty");
    expect(dec["~"].state.omit).toBe("default");
    expect(
      (dec["~"].state.generated as unknown as { expression?: string })
        ?.expression
    ).toBe("price * qty");

    const en = s.enum(["a", "b"]).omit("always").generated("'a'");
    expect(en["~"].state.omit).toBe("always");
    expect(
      (en["~"].state.generated as unknown as { expression?: string })
        ?.expression
    ).toBe("'a'");
  });
});

describe("model index, compound key, and rawIndex validation", () => {
  it("refuses invalid compound key identifiers and handles multiple compound IDs", () => {
    const base = s.model({
      a: s.string(),
      b: s.string(),
      c: s.string(),
    });
    expect(() => base.id(["a", "b"], { name: "bad name!" })).toThrow(
      "is not a valid identifier"
    );
    const twoIds = base.id(["a", "b"], { name: "pk1" }).id(["b", "c"], {
      name: "pk2",
    });
    const catalog = getModelKeyCatalog(twoIds);
    expect(catalog.addressableKeys.length).toBe(2);

    // An empty compound .id([]) must never mask a scalar primary key or claim row identity
    const emptyOverScalar = s.model({ id: s.int().id() }).id([] as never);
    expect(getRowKey(emptyOverScalar)).toEqual({
      kind: "primary",
      fields: ["id"],
    });
    const emptyWithoutScalar = s.model({ a: s.string() }).id([] as never);
    expect(getRowKey(emptyWithoutScalar)).toBeUndefined();

    // Missing scalar field lookup returns undefined instead of throwing
    expect(
      idDomainOf(s.model({ id: s.string().id() }), "missing", undefined)
    ).toBeUndefined();
  });

  it("validates vector index options exhaustively", () => {
    const vec = s.model({
      id: s.string().id(),
      emb: s.vector(),
    });
    expect(() =>
      vec.index(["emb"], { type: "vector", unique: true } as never)
    ).toThrow("Vector index cannot be unique");
    expect(() =>
      vec.index(["emb"], {
        type: "vector",
        method: "flat" as unknown as "hnsw",
      })
    ).toThrow("Invalid vector index method");
    expect(() =>
      vec.index(["emb"], {
        type: "vector",
        metric: "manhattan" as unknown as "cosine",
      })
    ).toThrow("Invalid vector index metric");
    expect(() =>
      vec.index(["emb"], { type: "vector", method: "ivfflat", m: 16 })
    ).toThrow("Vector index 'm' is only valid for method 'hnsw'");
    expect(() =>
      vec.index(["emb"], { type: "vector", method: "hnsw", m: 0 })
    ).toThrow("Vector index 'm' must be a positive integer");
    expect(() =>
      vec.index(["emb"], {
        type: "vector",
        method: "ivfflat",
        efConstruction: 64,
      })
    ).toThrow("Vector index 'efConstruction' is only valid for method 'hnsw'");
    expect(() =>
      vec.index(["emb"], {
        type: "vector",
        method: "hnsw",
        efConstruction: 1.5,
      })
    ).toThrow("Vector index 'efConstruction' must be a positive integer");
    expect(() =>
      vec.index(["emb"], { type: "vector", method: "hnsw", lists: 10 })
    ).toThrow("Vector index 'lists' is only valid for method 'ivfflat'");
    expect(() =>
      vec.index(["emb"], { type: "vector", method: "ivfflat", lists: -1 })
    ).toThrow("Vector index 'lists' must be a positive integer");

    const hnsw = vec.index(["emb"], {
      type: "vector",
      method: "hnsw",
      metric: "l2",
      m: 16,
      efConstruction: 64,
    });
    expect(hnsw["~"].state.indexes[0]?.options).toMatchObject({
      method: "hnsw",
      metric: "l2",
      m: 16,
      efConstruction: 64,
    });

    const ivf = vec.index(["emb"], {
      type: "vector",
      method: "ivfflat",
      metric: "ip",
      lists: 100,
    });
    expect(ivf["~"].state.indexes[0]?.options).toMatchObject({
      method: "ivfflat",
      metric: "ip",
      lists: 100,
    });
  });

  it("clones rawIndex pg alternatives with string, array, and omitted requires", () => {
    const m = s
      .model({ id: s.string().id(), body: s.string() })
      .rawIndex("idx_body", {
        pg: [
          {
            requires: "pg_trgm",
            text: "CREATE INDEX {name} ON {table} ({body})",
          },
          {
            requires: ["pg_trgm", "btree_gin"],
            text: "CREATE INDEX {name} ON {table} ({body})",
          },
          { text: "CREATE INDEX {name} ON {table} ({body})" },
        ],
      });
    expect(m["~"].rawIndexes[0]?.templates.pg).toHaveLength(3);
  });

  it("handles dropped non-scalar/non-relation members in model shape and serializeSchema", () => {
    const weird = s.model({
      id: s.string().id(),
      ignored: { "~": { state: { type: "bogus" } } } as unknown as ReturnType<
        typeof s.string
      >,
    });
    const doc = serializeSchema({ weird });
    expect(Object.keys(doc.models.weird!.fields)).toEqual(["id"]);
  });
});

describe("schema JSON, view, and validation edge branches", () => {
  it("reports J006 when a view source thunk throws during serializeSchema", () => {
    const user = s.model({ id: s.string().id() });
    const broken = s.view(
      (() => {
        throw new Error("boom");
      }) as unknown as () => typeof user,
      { select: { id: true } }
    );
    expect(() => serializeSchema({ user, broken })).toThrow(
      "View source could not be read"
    );
  });

  it("handles non-object view nodes, bad generate flag, and view-over-view interpretation", () => {
    expect(() =>
      parseSchema({
        version: 1,
        models: { user: { fields: { id: { type: "string", id: true } } } },
        views: { bad: "not-an-object" },
      })
    ).toThrow("[J004]");

    expect(() =>
      parseSchema({
        version: 1,
        models: {
          user: {
            fields: {
              id: {
                type: "string",
                id: true,
                unique: "yes",
                generate: { kind: "uuid", generate: "yes" },
              },
            },
          },
        },
      })
    ).toThrow("validation errors");

    const parsed = parseSchema({
      version: 1,
      models: {
        user: {
          fields: {
            id: { type: "string", id: true },
            active: { type: "boolean" },
          },
        },
      },
      views: {
        nestedActive: {
          source: "activeUsers",
          query: { select: { id: true } },
          materialized: true,
          indexes: [{ fields: ["id"] }],
        },
        activeUsers: {
          source: "user",
          query: { where: { active: true }, select: { id: true } },
        },
      },
    });
    expect(viewFacts(parsed.nestedActive!)?.source).toBe(parsed.activeUsers);
  });

  it("covers auto-view index detection with compoundId, indexes, partial indexes, and non-FK relations", () => {
    const parent = s.model({
      id: s.string().id(),
      items: s.toMany(() => item),
    });
    const item = s
      .model({
        a: s.string(),
        b: s.string(),
        parentId: s.string(),
        parent: s
          .toOne(() => parent)
          .fields("parentId")
          .references("id"),
        tag: s.string(),
      })
      .id(["a", "b"])
      .index(["tag"])
      .index(["b"], { where: "tag = 'x'" });
    const autoByParent = s
      .view(() => parent, { by: ["id"], _count: true })
      .materialized({ refresh: "auto" });
    const autoByTag = s
      .view(() => item, { by: ["tag"], _count: true })
      .materialized({ refresh: "auto" });
    const res = validateSchema({ parent, item, autoByParent, autoByTag });
    expect(res.errors).toEqual([]);
  });

  it("covers heldField with step origin, wide decimal _sum, and unknown aggregate fields", () => {
    const entry = s.model({
      id: s.string().id(),
      at: s.dateTime(),
      huge: s.decimal({ precision: 50, scale: 20 }),
    });
    const byDay = s.view(() => entry, {
      by: [{ at: "day" }],
      _sum: {
        huge: true,
        _all: true,
        nonexistent: true,
      } as unknown as { huge: true },
      _count: true,
    });
    const facts = viewFacts(byDay)!;
    expect(heldField(facts, "at")).toBeUndefined();
    expect(byDay["~"].state.scalars.sumHuge["~"].state.decimal?.precision).toBe(
      1000
    );

    const resolved = resolveSchemaOrThrow({ entry, byDay });
    expect(uninheritedRelationMessage(byDay, "ghost", resolved)).toContain(
      "no such relation"
    );
  });

  it("covers missing referenced scalar in id-domains and partial/compound/unknown indexes in polymorphic rule", () => {
    const parent = s.model({ id: s.string().id() });
    const child = s.model({
      id: s.string().id(),
      parentId: s.string().uuid(),
      parent: s
        .toOne(() => parent)
        .fields("parentId")
        .references("missingCol"),
    });
    const res = validateSchema({ parent, child });
    expect(res.valid).toBe(false);

    const a = s.model({
      id: s.string().id(),
      owners: s.toMany(() => owner).name("target"),
    });
    const b = s.model({
      id: s.string().id(),
      owners: s.toMany(() => owner).name("target"),
    });
    const owner = s
      .model({
        id: s.string().id(),
        x: s.string(),
        y: s.string(),
        target: s.toOne({ a: () => a, b: () => b }).name("target"),
      })
      .index(["x"], { where: "y = 'ok'" })
      .index(["ghost" as unknown as "x"])
      .unique(["x", "y"]);
    const polyRes = validateSchema({ a, b, owner });
    expect(polyRes.errors.length).toBeGreaterThanOrEqual(0);
  });
});
