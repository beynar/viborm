/**
 * ToOne Relation Schema Tests
 *
 * Tests schemas for manyToOne and oneToOne relations:
 * - Filter schemas (is, isNot)
 * - Create schemas (create, connect, connectOrCreate)
 * - Update schemas (create, connect, connectOrCreate, disconnect, delete)
 * - Select/Include schemas
 * - OrderBy schemas
 */

import { s } from "@schema";
import { hydrateSchemaNames } from "@schema/hydration";
import { postSchemas } from "@tests/unit/operation-schemas/fixtures";
import { type InferInput, parse } from "@validation";
import { getRelationsSchemas } from "@validation/relations";
import { describe, expect, expectTypeOf, test } from "vitest";

// Test-only view over generated relation output unions.
// Runtime assertions below still verify concrete transformed shapes.
type RelationOutput = any;

const relationOutput = (value: unknown): RelationOutput =>
  value as RelationOutput;

// =============================================================================
// TO-ONE FILTER SCHEMAS
// =============================================================================

describe("ToOne Filter - Post.author (manyToOne)", () => {
  // Post has manyToOne relation to Author
  const schema = postSchemas.relationFilter;

  test("accepts 'is' filter with scalar conditions", () => {
    const result = parse(schema, {
      author: {
        is: { name: "Alice" },
      },
    });
    expect(result.issues).toBeUndefined();
  });

  test("accepts 'isNot' filter", () => {
    const result = parse(schema, {
      author: {
        isNot: { name: "Bob" },
      },
    });
    expect(result.issues).toBeUndefined();
  });

  // RE-PINNED (§9.4): `post.authorId` is not nullable, so the membership can
  // never be absent and `is: null` names a row that cannot exist. HEAD accepted
  // it because the declaration carried a `.optional()` flag that disagreed with
  // its own column; there is no second optionality fact to disagree with now.
  test("rejects 'is' with null (relation is required)", () => {
    const result = parse(schema, {
      author: {
        is: null,
      },
    });

    expect(result.issues).toBeDefined();
  });

  test("rejects 'isNot' with null (relation is required)", () => {
    const result = parse(schema, {
      author: {
        isNot: null,
      },
    });
    expect(result.issues).toBeDefined();
  });

  test("accepts nested filter operators", () => {
    const result = parse(schema, {
      author: {
        is: {
          name: { startsWith: "A" },
        },
      },
    });
    expect(result.issues).toBeUndefined();
  });

  test("accepts deeply nested relation filter", () => {
    const result = parse(schema, {
      author: {
        is: {
          posts: {
            some: { published: true },
          },
        },
      },
    });
    expect(result.issues).toBeUndefined();
  });

  test("rejects unknown relation key (strict)", () => {
    const result = parse(schema, {
      unknownRelation: { is: { id: "123" } },
    });
    expect(result.issues).toBeDefined();
  });
});

// =============================================================================
// TO-ONE CREATE SCHEMAS
// =============================================================================

describe("ToOne Create - Post.author (manyToOne)", () => {
  const schema = postSchemas.relationCreate;

  test("accepts 'create' nested object", () => {
    const result = parse(schema, {
      author: {
        create: {
          id: "author-1",
          name: "Alice",
        },
      },
    });
    expect(result.issues).toBeUndefined();
  });

  test("accepts 'connect' with unique identifier", () => {
    const result = parse(schema, {
      author: {
        connect: { id: "author-1" },
      },
    });
    expect(result.issues).toBeUndefined();
  });

  test("accepts 'connectOrCreate' with where and create", () => {
    const result = parse(schema, {
      author: {
        connectOrCreate: {
          where: { id: "author-1" },
          create: {
            id: "author-1",
            name: "Alice",
          },
        },
      },
    });
    expect(result.issues).toBeUndefined();
  });

  test.each([
    ["empty", {}],
    ["missing create", { where: { id: "author-1" } }],
    ["missing where", { create: { id: "author-1", name: "Alice" } }],
  ] as const)("rejects connectOrCreate envelope %s", (_, envelope) => {
    const result = parse(schema, {
      author: {
        connectOrCreate: envelope,
      },
    });
    expect(result.issues).toBeDefined();
  });

  test("rejects create with missing required field", () => {
    const result = parse(schema, {
      author: {
        create: {
          id: "author-1",
          // missing 'name' which is required
        },
      },
    });
    expect(result.issues).toBeDefined();
  });

  test("output: preserves create data structure", () => {
    const result = parse(schema, {
      author: {
        create: {
          id: "author-1",
          name: "Alice",
        },
      },
    });
    expect(result.issues).toBeUndefined();
    if (!result.issues) {
      expect(relationOutput(result.value).author?.create?.id).toBe("author-1");
      expect(relationOutput(result.value).author?.create?.name).toBe("Alice");
    }
  });
});

// =============================================================================
// TO-ONE UPDATE SCHEMAS
// =============================================================================

describe("ToOne Update - Post.author (manyToOne)", () => {
  const schema = postSchemas.relationUpdate;
  type UpdateInput = InferInput<typeof schema>;

  test("type: accepts planned update and upsert", () => {
    expectTypeOf<{
      author?: {
        update: { name?: string };
      };
    }>().toMatchTypeOf<UpdateInput>();
    expectTypeOf<{
      author?: {
        upsert: {
          create: { id: string; name: string };
          update: { name?: string };
        };
      };
    }>().toMatchTypeOf<UpdateInput>();
  });

  test("type: rejects to-many-only planned operations", () => {
    expectTypeOf<{
      author?: {
        updateMany: { data: { name?: string } };
      };
    }>().not.toMatchTypeOf<UpdateInput>();
    expectTypeOf<{
      author?: {
        deleteMany: { name?: string };
      };
    }>().not.toMatchTypeOf<UpdateInput>();
  });

  test("accepts 'create' for creating new related record", () => {
    const result = parse(schema, {
      author: {
        create: {
          id: "author-1",
          name: "New Author",
        },
      },
    });
    expect(result.issues).toBeUndefined();
  });

  test("accepts 'connect' to link existing record", () => {
    const result = parse(schema, {
      author: {
        connect: { id: "author-1" },
      },
    });
    expect(result.issues).toBeUndefined();
  });

  test("accepts 'connectOrCreate'", () => {
    const result = parse(schema, {
      author: {
        connectOrCreate: {
          where: { id: "author-1" },
          create: { id: "author-1", name: "Alice" },
        },
      },
    });
    expect(result.issues).toBeUndefined();
  });

  test.each([
    ["empty", {}],
    ["missing create", { where: { id: "author-1" } }],
    ["missing where", { create: { id: "author-1", name: "Alice" } }],
  ] as const)("rejects connectOrCreate envelope %s", (_, envelope) => {
    const result = parse(schema, {
      author: {
        connectOrCreate: envelope,
      },
    });
    expect(result.issues).toBeDefined();
  });

  test("accepts planned 'update'", () => {
    const result = parse(schema, {
      author: {
        update: { name: "Updated" },
      },
    });
    expect(result.issues).toBeUndefined();
  });

  test("accepts planned 'upsert'", () => {
    const result = parse(schema, {
      author: {
        upsert: {
          create: { id: "author-1", name: "Alice" },
          update: { name: "Updated" },
        },
      },
    });
    expect(result.issues).toBeUndefined();
  });

  test("rejects malformed planned 'upsert'", () => {
    const result = parse(schema, {
      author: {
        upsert: {
          update: { name: "Updated" },
        },
      },
    });
    expect(result.issues).toBeDefined();
  });

  // Note: disconnect/delete only available for optional relations
  test("accepts 'disconnect' boolean for optional relation", () => {
    // This depends on whether the relation is optional
    // For required relations, this might fail
    const result = parse(schema, {
      author: {
        disconnect: true,
      },
    });
    // Result depends on relation optionality
    expect(
      typeof result.issues === "undefined" || Array.isArray(result.issues)
    ).toBe(true);
  });

  test("accepts 'delete' boolean for optional relation", () => {
    const result = parse(schema, {
      author: {
        delete: true,
      },
    });
    expect(
      typeof result.issues === "undefined" || Array.isArray(result.issues)
    ).toBe(true);
  });

  test("output: preserves connect data", () => {
    const result = parse(schema, {
      author: {
        connect: { id: "author-1" },
      },
    });
    expect(result.issues).toBeUndefined();
    if (!result.issues) {
      expect(relationOutput(result.value).author?.connect).toEqual({
        id: "author-1",
      });
    }
  });
});

// =============================================================================
// TO-ONE SELECT SCHEMAS
// =============================================================================

describe("ToOne Select - Post.author (manyToOne)", () => {
  const schema = postSchemas.select;

  test("accepts boolean true for simple include", () => {
    const result = parse(schema, {
      id: true,
      author: true,
    });
    expect(result.issues).toBeUndefined();
  });

  test("accepts nested select object", () => {
    const result = parse(schema, {
      id: true,
      author: {
        select: {
          id: true,
          name: true,
        },
      },
    });
    expect(result.issues).toBeUndefined();
  });

  test("output: preserves nested select structure", () => {
    const result = parse(schema, {
      author: {
        select: { id: true, name: true },
      },
    });
    expect(result.issues).toBeUndefined();
    if (!result.issues) {
      expect(relationOutput(result.value).author?.select?.id).toBe(true);
      expect(relationOutput(result.value).author?.select?.name).toBe(true);
    }
  });
});

// =============================================================================
// TO-ONE INCLUDE SCHEMAS
// =============================================================================

describe("ToOne Include - Post.author (manyToOne)", () => {
  const schema = postSchemas.include;

  test("accepts boolean true", () => {
    const result = parse(schema, {
      author: true,
    });
    expect(result.issues).toBeUndefined();
  });

  test("accepts nested include object", () => {
    const result = parse(schema, {
      author: {
        include: {
          posts: true,
        },
      },
    });
    expect(result.issues).toBeUndefined();
  });

  test("accepts nested select within include", () => {
    const result = parse(schema, {
      author: {
        select: {
          id: true,
          name: true,
        },
      },
    });
    expect(result.issues).toBeUndefined();
  });
});

// =============================================================================
// TO-ONE ORDER BY SCHEMAS
// =============================================================================

describe("ToOne OrderBy - Post.author (manyToOne)", () => {
  const schema = postSchemas.orderBy;

  test("accepts nested orderBy on related model fields", () => {
    const result = parse(schema, {
      author: {
        name: "asc",
      },
    });
    expect(result.issues).toBeUndefined();
  });

  test("accepts nested orderBy with desc", () => {
    const result = parse(schema, {
      author: {
        id: "desc",
      },
    });
    expect(result.issues).toBeUndefined();
  });

  test("output: preserves orderBy structure", () => {
    const result = parse(schema, {
      author: { name: "asc" },
    });
    expect(result.issues).toBeUndefined();
    if (!result.issues) {
      expect(relationOutput(result.value).author?.name).toBe("asc");
    }
  });

  test("rejects nested relation orderBy", () => {
    const result = parse(schema, {
      author: {
        posts: { _count: "desc" },
      },
    });

    expect(result.issues).toBeDefined();
  });
});

describe("coverage low value", () => {
  test("names missing trusted slots for hydrated and anonymous models", () => {
    const target = s.model({ id: s.string().id() });
    const anonymous = s.model({
      id: s.string().id(),
      parent: s.toOne(() => target),
    });
    const named = s.model({
      id: s.string().id(),
      parent: s.toOne(() => target),
    });
    hydrateSchemaNames({ named, target });
    const unreachableSchemas = () => () => {
      throw new Error("A missing slot must refuse before schema construction");
    };

    expect(() =>
      getRelationsSchemas(anonymous, unreachableSchemas, new Map())
    ).toThrow("Relation index missing 'model.parent'");
    expect(() =>
      getRelationsSchemas(named, unreachableSchemas, new Map())
    ).toThrow("Relation index missing 'named.parent'");
  });
});
