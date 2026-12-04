import type { StandardSchemaV1 } from "@standard-schema/spec";
import v, { type InferInput, parse } from "@validation";
import { parseProviding } from "@validation/primitives/object";
import type { Prettify } from "@validation/types";
import { describe, expect, expectTypeOf, test } from "vitest";

describe("object schema", () => {
  describe("basic validation", () => {
    const schema = v.object({
      name: v.string(),
      age: v.number(),
    });

    test("validates objects", () => {
      const result = parse(schema, { name: "Alice", age: 30 });
      expect(result.issues).toBeUndefined();
      expect(
        (result as { value: { name: string; age: number } }).value
      ).toEqual({
        name: "Alice",
        age: 30,
      });
    });

    test("rejects non-objects", () => {
      expect(parse(schema, null).issues).toBeDefined();
      expect(parse(schema, undefined).issues).toBeDefined();
      expect(parse(schema, []).issues).toBeDefined();
      expect(parse(schema, "string").issues).toBeDefined();
    });

    test("type inference", () => {
      type Output = StandardSchemaV1.InferOutput<typeof schema>;
      expectTypeOf<Output>().toMatchTypeOf<{ name?: string; age?: number }>();
    });
  });

  describe("strict option (default: true)", () => {
    const schema = v.object({
      name: v.string(),
      age: v.number(),
    });

    test("rejects unknown keys by default", () => {
      const result = parse(schema, {
        name: "Alice",
        age: 30,
        extra: true,
      });
      expect(result.issues).toBeDefined();
      expect(result.issues?.[0]?.message).toContain("Unknown key");
      expect(result.issues?.[0]?.path).toEqual(["extra"]);
    });

    test("allows unknown keys with strict: false", () => {
      const looseSchema = v.object(
        { name: v.string(), age: v.number() },
        { strict: false }
      );
      const result = parse(looseSchema, {
        name: "Alice",
        age: 30,
        extra: true,
      });
      expect(result.issues).toBeUndefined();
      expect(
        (result as { value: { name: string; age: number } }).value
      ).toEqual({
        name: "Alice",
        age: 30,
      });
    });
  });

  describe("partial option (default: true)", () => {
    test("allows missing fields by default", () => {
      const schema = v.object({
        name: v.string(),
        age: v.number(),
      });
      const result = parse(schema, { name: "Alice" });
      expect(result.issues).toBeUndefined();
      expect(
        (result as { value: { name?: string; age?: number } }).value
      ).toEqual({
        name: "Alice",
        age: undefined,
      });
    });

    test("allows empty object by default", () => {
      const schema = v.object({
        name: v.string(),
        age: v.number(),
      });
      const result = parse(schema, {});
      expect(result.issues).toBeUndefined();
    });

    test("requires all fields with partial: false", () => {
      const schema = v.object(
        {
          name: v.string(),
          age: v.number(),
        },
        { partial: false }
      );
      const result = parse(schema, { name: "Alice" });
      expect(result.issues).toBeDefined();
      expect(result.issues?.[0]?.message).toContain("age");
    });
  });

  describe("optional fields", () => {
    test("handles optional wrapper", () => {
      const schema = v.object({
        name: v.string(),
        age: v.optional(v.number()),
      });
      const result = parse(schema, { name: "Alice" });
      expect(result.issues).toBeUndefined();
      expect(
        (result as { value: { name: string; age?: number } }).value
      ).toEqual({
        name: "Alice",
        age: undefined,
      });
    });

    test("handles optional option on field", () => {
      const schema = v.object({
        name: v.string(),
        age: v.number({ optional: true }),
      });
      const result = parse(schema, { name: "Alice" });
      expect(result.issues).toBeUndefined();
    });

    test.each([
      undefined,
      { partial: false },
    ] as const)("surfaces a missing field's rejected default with its field path (%j)", (options) => {
      const acceptsExpected: StandardSchemaV1<string, string> = {
        "~standard": {
          version: 1,
          vendor: "object-default-test",
          validate: (value) =>
            value === "expected"
              ? { value }
              : { issues: [{ message: "default rejected" }] },
        },
      };
      const schema = v.object(
        {
          label: v.string({
            default: () => "generated",
            schema: acceptsExpected,
          }),
        },
        options
      );

      expect(parse(schema, {})).toEqual({
        issues: [{ message: "default rejected", path: ["label"] }],
      });
    });
  });

  describe("object options", () => {
    test("optional object", () => {
      const schema = v.object({ name: v.string() }, { optional: true });
      expect(parse(schema, undefined).issues).toBeUndefined();
      expect(parse(schema, { name: "A" }).issues).toBeUndefined();
    });

    test("nullable object", () => {
      const schema = v.object({ name: v.string() }, { nullable: true });
      expect(parse(schema, null).issues).toBeUndefined();
    });

    test("array of objects", () => {
      const schema = v.object({ name: v.string() }, { array: true });
      const result = parse(schema, [{ name: "A" }, { name: "B" }]);
      expect(result.issues).toBeUndefined();
      expect((result as { value: { name: string }[] }).value).toEqual([
        { name: "A" },
        { name: "B" },
      ]);
      expect(
        parse(schema, [{ name: "A" }, { name: 2 }]).issues?.[0]?.path
      ).toEqual([1, "name"]);
    });

    test("object with default", () => {
      const schema = v.object(
        { name: v.string() },
        { optional: true, default: { name: "Unknown" } }
      );
      const result = parse(schema, undefined);
      expect((result as { value: { name: string } }).value).toEqual({
        name: "Unknown",
      });
    });

    test("object with transform", () => {
      const schema = v.object(
        { name: v.string() },
        {
          transform: (u) => {
            const user = u as { name: string };
            return { ...user, name: user.name.toUpperCase() };
          },
        }
      );
      const result = parse(schema, { name: "alice" });
      expect((result as { value: { name: string } }).value).toEqual({
        name: "ALICE",
      });
      expect(parse(schema, { name: 1 }).issues).toBeDefined();
    });
  });

  describe("nested objects", () => {
    test("validates nested objects", () => {
      const schema = v.object({
        user: v.object({
          name: v.string(),
          age: v.number(),
        }),
      });
      const result = parse(schema, {
        user: { name: "Alice", age: 30 },
      });
      expect(result.issues).toBeUndefined();
    });

    test("reports correct path for nested errors", () => {
      const schema = v.object({
        user: v.object({
          name: v.string(),
          age: v.number(),
        }),
      });
      const result = parse(schema, {
        user: { name: "Alice", age: "30" },
      });
      expect(result.issues).toBeDefined();
      expect(result.issues?.[0]?.path).toEqual(["user", "age"]);
    });
  });

  describe("error paths", () => {
    test("reports correct path for missing field", () => {
      const schema = v.object(
        {
          name: v.string(),
          age: v.number(),
        },
        { partial: false }
      );
      const result = parse(schema, { name: "Alice" });
      expect(result.issues?.[0]?.path).toEqual(["age"]);
    });

    test("reports correct path for invalid field", () => {
      const schema = v.object({
        name: v.string(),
        age: v.number(),
      });
      const result = parse(schema, { name: "Alice", age: "30" });
      expect(result.issues?.[0]?.path).toEqual(["age"]);
    });
  });

  describe("extend method", () => {
    const baseSchema = v.object({
      name: v.string(),
    });

    test("creates extended schema with new fields", () => {
      const extendedSchema = baseSchema.extend({
        age: v.number(),
      });

      const result = parse(extendedSchema, {
        name: "Alice",
        age: 30,
      });
      expect(result.issues).toBeUndefined();
      expect((result as { value: any }).value).toEqual({
        name: "Alice",
        age: 30,
      });
    });

    test("extended schema validates new fields", () => {
      const extendedSchema = baseSchema.extend({
        age: v.number(),
      });

      // Should fail if age is wrong type
      const result = parse(extendedSchema, {
        name: "Alice",
        age: "30",
      });
      expect(result.issues).toBeDefined();
    });

    test("extended schema type inference", () => {
      const extendedSchema = baseSchema.extend({
        age: v.number(),
      });

      type Output = StandardSchemaV1.InferOutput<typeof extendedSchema>;
      expectTypeOf<Output>().toMatchTypeOf<{ name?: string; age?: number }>();
    });

    test("original schema is unchanged", () => {
      baseSchema.extend({ age: v.number() });

      // Original should not have age field validation
      const result = parse(baseSchema, { name: "Alice" });
      expect(result.issues).toBeUndefined();
    });

    test("chaining multiple extends", () => {
      const step1 = baseSchema.extend({ age: v.number() });
      const step2 = step1.extend({ email: v.string() });

      const result = parse(step2, {
        name: "Alice",
        age: 30,
        email: "alice@test.com",
      });
      expect(result.issues).toBeUndefined();
      expect((result as { value: any }).value).toEqual({
        name: "Alice",
        age: 30,
        email: "alice@test.com",
      });

      // Type inference for chained extends
      type Output = StandardSchemaV1.InferOutput<typeof step2>;
      expectTypeOf<Output>().toMatchTypeOf<{
        name?: string;
        age?: number;
        email?: string;
      }>();
    });

    test("overriding existing fields", () => {
      // Override name from string to number
      const overridden = baseSchema.extend({
        name: v.number(),
      });

      // Should now accept number for name
      const result = parse(overridden, { name: 123 });
      expect(result.issues).toBeUndefined();
      expect((result as { value: any }).value).toEqual({ name: 123 });

      // Should reject string for name now
      const invalidResult = parse(overridden, { name: "Alice" });
      expect(invalidResult.issues).toBeDefined();
    });

    test("preserves options from parent schema", () => {
      const strictSchema = v.object(
        { name: v.string() },
        { strict: true, partial: false }
      );

      const extended = strictSchema.extend({ age: v.number() });

      // Should still reject unknown keys (strict: true preserved)
      const result = parse(extended, {
        name: "Alice",
        age: 30,
        extra: true,
      });
      expect(result.issues).toBeDefined();
      expect(result.issues?.[0]?.message).toContain("Unknown key");
    });

    test("extending with optional fields", () => {
      const extended = baseSchema.extend({
        nickname: v.optional(v.string()),
      });

      // Should work without nickname
      const result1 = parse(extended, { name: "Alice" });
      expect(result1.issues).toBeUndefined();

      // Should work with nickname
      const result2 = parse(extended, {
        name: "Alice",
        nickname: "Ali",
      });
      expect(result2.issues).toBeUndefined();
    });

    test("extending with nested objects", () => {
      const address = v.object({
        city: v.string(),
        zip: v.string(),
      });

      const extended = baseSchema.extend({
        address,
      });

      const result = parse(extended, {
        name: "Alice",
        address: { city: "NYC", zip: "10001" },
      });
      expect(result.issues).toBeUndefined();
      expect((result as { value: any }).value).toEqual({
        name: "Alice",
        address: { city: "NYC", zip: "10001" },
      });
    });

    test("extended schema has correct entries property", () => {
      const extended = baseSchema.extend({ age: v.number() });

      expect(extended.entries).toHaveProperty("name");
      expect(extended.entries).toHaveProperty("age");
    });
  });

  describe("non-partial with optional fields and defaults", () => {
    test("applies defaults for optional fields not provided in input", () => {
      const schema = v.object(
        {
          name: v.string(),
          age: v.number({ optional: true, default: 18 }),
          active: v.boolean({ optional: true, default: true }),
        },
        { partial: false }
      );

      // Provide only required field, optional fields should get defaults
      const result = parse(schema, { name: "Alice" });
      expect(result.issues).toBeUndefined();
      expect((result as { value: any }).value).toEqual({
        name: "Alice",
        age: 18,
        active: true,
      });
    });

    test("uses provided values over defaults", () => {
      const schema = v.object(
        {
          name: v.string(),
          age: v.number({ optional: true, default: 18 }),
          active: v.boolean({ optional: true, default: true }),
        },
        { partial: false }
      );

      const result = parse(schema, {
        name: "Bob",
        age: 25,
        active: false,
      });
      expect(result.issues).toBeUndefined();
      expect((result as { value: any }).value).toEqual({
        name: "Bob",
        age: 25,
        active: false,
      });
    });

    test("applies function defaults", () => {
      let callCount = 0;
      const schema = v.object(
        {
          name: v.string(),
          createdAt: v.string({
            optional: true,
            default: () => {
              callCount++;
              return "2024-01-01";
            },
          }),
        },
        { partial: false }
      );

      const result = parse(schema, { name: "Test" });
      expect(result.issues).toBeUndefined();
      expect((result as { value: any }).value).toEqual({
        name: "Test",
        createdAt: "2024-01-01",
      });
      expect(callCount).toBe(1);
    });

    test("rejects missing required field even with optional fields having defaults", () => {
      const schema = v.object(
        {
          name: v.string(),
          age: v.number({ optional: true, default: 18 }),
        },
        { partial: false }
      );

      // Missing required 'name' field
      const result = parse(schema, { age: 25 });
      expect(result.issues).toBeDefined();
      expect(result.issues?.[0]?.message).toContain("name");
    });

    test("type inference includes defaults in output type", () => {
      const schema = v.object(
        {
          name: v.string(),
          age: v.number({ optional: true, default: 18 }),
        },
        { partial: false }
      );

      type Output = StandardSchemaV1.InferOutput<typeof schema>;
      // With partial: false, all fields should be required in output
      expectTypeOf<Output>().toMatchTypeOf<{ name: string; age: number }>();
    });
  });

  describe("atLeast option", () => {
    test("requires only specified keys in partial object", () => {
      const schema = v.object(
        {
          id: v.string(),
          name: v.string(),
          email: v.string(),
          age: v.number(),
        },
        { atLeast: ["id", "name"] }
      );

      // Valid: has required keys, missing optional keys
      const result = parse(schema, { id: "1", name: "Alice" });
      expect(result.issues).toBeUndefined();
      expect((result as { value: any }).value).toEqual({
        id: "1",
        name: "Alice",
        email: undefined,
        age: undefined,
      });
    });

    test("accepts all fields when provided", () => {
      const schema = v.object(
        {
          id: v.string(),
          name: v.string(),
          email: v.string(),
        },
        { atLeast: ["id"] }
      );

      const result = parse(schema, {
        id: "1",
        name: "Alice",
        email: "alice@test.com",
      });
      expect(result.issues).toBeUndefined();
      expect((result as { value: any }).value).toEqual({
        id: "1",
        name: "Alice",
        email: "alice@test.com",
      });
    });

    test("rejects when atLeast key is missing", () => {
      const schema = v.object(
        {
          id: v.string(),
          name: v.string(),
          email: v.string(),
        },
        { atLeast: ["id", "name"] }
      );

      // Missing required 'id' key
      const result = parse(schema, { name: "Alice" });
      expect(result.issues).toBeDefined();
      expect(result.issues?.[0]?.message).toContain("id");
    });

    test("type inference makes atLeast keys required", () => {
      const schema = v.object(
        {
          id: v.string(),
          name: v.string(),
          email: v.string(),
        },
        { atLeast: ["id", "name"] as const }
      );

      type Output = Prettify<StandardSchemaV1.InferOutput<typeof schema>>;
      // id and name should be required, email should be optional
      expectTypeOf<Output>().toMatchTypeOf<{
        id: string;
        name: string;
        email?: string;
      }>();
    });

    test("atLeast with empty array behaves like partial", () => {
      const schema = v.object(
        {
          name: v.string(),
          age: v.number(),
        },
        { atLeast: [] }
      );

      const result = parse(schema, {});
      expect(result.issues).toBeUndefined();
    });

    test("atLeast overridden by partial: false", () => {
      // When partial: false, all fields are required regardless of atLeast
      const schema = v.object(
        {
          id: v.string(),
          name: v.string(),
          email: v.string(),
        },
        { partial: false, atLeast: ["id"] }
      );

      // Should fail because all fields are required with partial: false
      const result = parse(schema, { id: "1" });
      expect(result.issues).toBeDefined();
    });
  });

  describe("requiresOneOfKeySets option", () => {
    const schema = v.object(
      {
        authorId: v.string(),
        authorOrgId: v.string(),
        author: v.string(),
      },
      {
        requiresOneOfKeySets: [[["authorId", "authorOrgId"], ["author"]]],
      }
    );

    test("rejects missing alternatives", () => {
      const result = parse(schema, {});

      expect(result.issues).toBeDefined();
    });

    test("rejects partial key-set alternatives", () => {
      const result = parse(schema, { authorId: "author-1" });

      expect(result.issues).toBeDefined();
    });

    test("accepts a complete key-set alternative", () => {
      const result = parse(schema, {
        authorId: "author-1",
        authorOrgId: "org-1",
      });

      expect(result.issues).toBeUndefined();
    });

    test("accepts a single-key alternative", () => {
      const result = parse(schema, { author: "author-1" });

      expect(result.issues).toBeUndefined();
    });

    test("settles constraint and default accessors once without publishing scratch state", () => {
      let authorReads = 0;
      let labelReads = 0;
      const accessorSchema = v.object(
        {
          authorId: v.string(),
          label: v.string({ default: "fallback" }),
        },
        { requiresOneOfKeySets: [[["authorId"]]] }
      );
      const input = Object.defineProperties(
        {},
        {
          authorId: {
            enumerable: true,
            get: () => {
              authorReads += 1;
              return "author-1";
            },
          },
          label: {
            enumerable: true,
            get: () => {
              labelReads += 1;
              return undefined;
            },
          },
        }
      );

      const result = parse(accessorSchema, input);

      expect(result).toEqual({
        value: { authorId: "author-1", label: "fallback" },
      });
      expect(authorReads).toBe(1);
      expect(labelReads).toBe(1);
      expect(Reflect.ownKeys((result as { value: object }).value)).toEqual([
        "authorId",
        "label",
      ]);
    });

    test("settles a duplicate constraint-only dependency once without publishing it", () => {
      let dependencyReads = 0;
      const dependencySchema = v.object(
        { title: v.string() },
        {
          strict: false,
          requiresOneOf: [["external"], ["external"]],
        }
      );
      const input = Object.defineProperties(
        { title: "entry" },
        {
          external: {
            enumerable: true,
            get: () => {
              dependencyReads += 1;
              return "available";
            },
          },
        }
      );

      const result = parse(dependencySchema, input);

      expect(result).toEqual({ value: { title: "entry" } });
      expect(dependencyReads).toBe(1);
      expect(Reflect.ownKeys((result as { value: object }).value)).toEqual([
        "title",
      ]);
    });

    test("contains a throwing constraint accessor and invokes it once", () => {
      const refusal = new Error("constraint accessor refused");
      let dependencyReads = 0;
      const accessorSchema = v.object(
        { title: v.string() },
        { requiresOneOf: [["title"], ["title"]] }
      );
      const input = Object.defineProperty({}, "title", {
        enumerable: true,
        get: () => {
          dependencyReads += 1;
          throw refusal;
        },
      });

      expect(parse(accessorSchema, input)).toEqual({
        issues: [{ message: "Schema validation failed unexpectedly" }],
      });
      expect(dependencyReads).toBe(1);
    });

    test("does not observe inherited numeric accessors while settling a slot", () => {
      let titleReads = 0;
      let inheritedGets = 0;
      let inheritedSets = 0;
      const accessorSchema = v.object(
        { title: v.string() },
        { requiresOneOf: [["title"]] }
      );
      const input = Object.defineProperty({}, "title", {
        enumerable: true,
        get: () => {
          titleReads += 1;
          return "entry";
        },
      });
      parse(accessorSchema, { title: "warmup" });
      const previousDescriptor = Object.getOwnPropertyDescriptor(
        Array.prototype,
        "0"
      );
      let result: ReturnType<typeof parse> | undefined;

      try {
        Object.defineProperty(Array.prototype, "0", {
          configurable: true,
          get: () => {
            inheritedGets += 1;
            return "poisoned";
          },
          set: () => {
            inheritedSets += 1;
          },
        });
        result = parse(accessorSchema, input);
      } finally {
        if (previousDescriptor === undefined) {
          Reflect.deleteProperty(Array.prototype, "0");
        } else {
          Object.defineProperty(Array.prototype, "0", previousDescriptor);
        }
      }

      expect(result).toEqual({ value: { title: "entry" } });
      expect(titleReads).toBe(1);
      expect(inheritedGets).toBe(0);
      expect(inheritedSets).toBe(0);
    });

    test("type inference requires a complete key-set alternative", () => {
      type Input = Prettify<InferInput<typeof schema>>;

      expectTypeOf<{ authorId: string }>().not.toMatchTypeOf({} as Input);
      expectTypeOf<{
        authorId: string;
        authorOrgId: string;
      }>().toMatchTypeOf<Input>();
      expectTypeOf<{ author: string }>().toMatchTypeOf<Input>();
    });

    const multiGroupSchema = v.object(
      {
        authorId: v.string(),
        authorOrgId: v.string(),
        author: v.string(),
        categoryId: v.string(),
        category: v.string(),
      },
      {
        requiresOneOfKeySets: [
          [["authorId", "authorOrgId"], ["author"]],
          [["categoryId"], ["category"]],
        ],
      }
    );

    test("rejects when any key-set group is unsatisfied", () => {
      const result = parse(multiGroupSchema, {
        authorId: "author-1",
        authorOrgId: "org-1",
      });

      expect(result.issues).toBeDefined();
    });

    test("accepts one complete alternative from every group", () => {
      const result = parse(multiGroupSchema, {
        authorId: "author-1",
        authorOrgId: "org-1",
        category: "category-1",
      });

      expect(result.issues).toBeUndefined();
    });

    test("type inference requires every key-set group", () => {
      type Input = Prettify<InferInput<typeof multiGroupSchema>>;

      expectTypeOf<{
        authorId: string;
        authorOrgId: string;
      }>().not.toMatchTypeOf({} as Input);
      expectTypeOf<{
        authorId: string;
        authorOrgId: string;
        category: string;
      }>().toMatchTypeOf<Input>();
    });
  });

  describe("nonEmpty option", () => {
    test("rejects empty object when nonEmpty: true", () => {
      const schema = v.object(
        { name: v.string(), age: v.number() },
        { nonEmpty: true, partial: true }
      );
      const result = parse(schema, {});
      expect(result.issues).toBeDefined();
      expect(result.issues?.[0]?.message).toContain("empty");
    });

    test("accepts object with at least one key when nonEmpty: true", () => {
      const schema = v.object(
        { name: v.string(), age: v.number() },
        { nonEmpty: true, partial: true }
      );
      const result = parse(schema, { name: "Alice" });
      expect(result.issues).toBeUndefined();
    });

    test("nonEmpty works with strict: false", () => {
      const schema = v.object(
        { name: v.string() },
        { nonEmpty: true, strict: false, partial: true }
      );

      // Empty object should fail
      const emptyResult = parse(schema, {});
      expect(emptyResult.issues).toBeDefined();

      // Unknown key should pass (strict: false allows it)
      const unknownResult = parse(schema, { other: "value" });
      expect(unknownResult.issues).toBeUndefined();
    });

    test("nonEmpty: false allows empty objects", () => {
      const schema = v.object(
        { name: v.string() },
        { nonEmpty: false, partial: true }
      );
      const result = parse(schema, {});
      expect(result.issues).toBeUndefined();
    });

    test("nonEmpty works with array wrapper", () => {
      const schema = v.object(
        { name: v.string() },
        { nonEmpty: true, array: true, partial: true }
      );

      // Array with empty object should fail
      const result = parse(schema, [{}]);
      expect(result.issues).toBeDefined();

      // Array with non-empty object should pass
      const validResult = parse(schema, [{ name: "Alice" }]);
      expect(validResult.issues).toBeUndefined();
    });

    test("default behavior allows empty objects", () => {
      const schema = v.object({ name: v.string() }, { partial: true });
      const result = parse(schema, {});
      expect(result.issues).toBeUndefined();
    });

    test("nonEmpty with partial: false is redundant but works", () => {
      // With partial: false, all fields are required, so object can't be empty anyway
      const schema = v.object(
        { name: v.string() },
        { nonEmpty: true, partial: false }
      );

      // Empty object fails because name is required (not because of nonEmpty)
      const result = parse(schema, {});
      expect(result.issues).toBeDefined();
    });
  });

  describe("explicit undefined keys (Prisma parity)", () => {
    test("partial: { f: undefined } behaves exactly like {}", () => {
      const schema = v.object({ name: v.string(), age: v.number() });

      const explicit = parse(schema, { name: undefined });
      const absent = parse(schema, {});

      expect(explicit.issues).toBeUndefined();
      expect((explicit as { value: unknown }).value).toEqual(
        (absent as { value: unknown }).value
      );
      expect("name" in (explicit as { value: object }).value).toBe(false);
    });

    test("partial: explicit undefined key is not materialized in output", () => {
      const schema = v.object({ name: v.string(), age: v.number() });
      const result = parse(schema, { name: undefined, age: 5 });

      expect(result.issues).toBeUndefined();
      const value = (result as { value: Record<string, unknown> }).value;
      expect(value).toEqual({ age: 5 });
      expect("name" in value).toBe(false);
    });

    test("partial: absent keys are not materialized in output", () => {
      const schema = v.object({ name: v.string(), age: v.number() });
      const result = parse(schema, { age: 5 });

      const value = (result as { value: Record<string, unknown> }).value;
      expect(Object.keys(value)).toEqual(["age"]);
    });

    test("partial: default still fires for explicitly-undefined key", () => {
      const schema = v.object({
        name: v.string({ default: "anon" }),
        age: v.number(),
      });
      const result = parse(schema, { name: undefined, age: 5 });

      expect(result.issues).toBeUndefined();
      expect((result as { value: unknown }).value).toEqual({
        name: "anon",
        age: 5,
      });
    });

    test("slow path (partial: false) keeps dense output", () => {
      // Documented contract: non-fully-partial schemas materialize all keys
      const schema = v.object(
        { name: v.string(), nickname: v.string({ optional: true }) },
        { partial: false }
      );
      const result = parse(schema, { name: "Alice" });

      expect(result.issues).toBeUndefined();
      const value = (result as { value: Record<string, unknown> }).value;
      expect("nickname" in value).toBe(true);
      expect(value.nickname).toBeUndefined();
    });

    // The DENSE half of the same rule. It used to be the fast path's rule only:
    // on `partial: false` / `atLeast` schemas a key present with an explicit
    // `undefined` was validated AGAINST its schema, so the spread-an-optional
    // idiom (`{ select: maybeSelect }`) failed with the schema's own type error
    // ("Expected object") on every args schema built with `atLeast` —
    // `createMany`, `updateMany`, `create`, `update`, `upsert` — while the
    // identical call on a fully-partial schema (`deleteMany`, `findMany`)
    // succeeded. Same rule, both paths, no surface can disagree with another.

    test("atLeast: an optional key spelled undefined parses like an absent key", () => {
      const schema = v.object(
        {
          data: v.object({ name: v.string() }),
          select: v.object({ name: v.boolean() }),
        },
        { atLeast: ["data"] }
      );

      const absent = parse(schema, { data: { name: "Alice" } });
      const explicit = parse(schema, {
        data: { name: "Alice" },
        select: undefined,
      });

      expect(absent.issues).toBeUndefined();
      expect(explicit.issues).toBeUndefined();
      // Byte-identical outputs: nothing downstream can tell the two apart.
      expect((explicit as { value: unknown }).value).toEqual(
        (absent as { value: unknown }).value
      );
    });

    test("atLeast: a required key spelled undefined is the missing-field error", () => {
      const schema = v.object(
        {
          data: v.object({ name: v.string() }),
          select: v.object({ name: v.boolean() }),
        },
        { atLeast: ["data"] }
      );

      const result = parse(schema, { data: undefined, select: { name: true } });
      expect(result.issues).toBeDefined();
      // Names the key that is missing rather than reporting its type.
      expect(result.issues?.[0]?.message).toBe("Missing required field: data");
    });

    test("atLeast: a default still fires for a key spelled undefined", () => {
      const schema = v.object(
        { id: v.string(), qty: v.number({ default: 7 }) },
        { atLeast: ["id"] }
      );

      const result = parse(schema, { id: "1", qty: undefined });
      expect(result.issues).toBeUndefined();
      expect((result as { value: { qty: number } }).value.qty).toBe(7);
    });

    test("partial: false honors the same rule", () => {
      const schema = v.object(
        { name: v.string(), age: v.number() },
        { partial: false }
      );

      const result = parse(schema, { name: "Alice", age: undefined });
      expect(result.issues).toBeDefined();
      expect(result.issues?.[0]?.message).toBe("Missing required field: age");
    });

    test("atLeast: a real value on the dense path is still validated", () => {
      const schema = v.object(
        {
          data: v.object({ name: v.string() }),
          select: v.object({ name: v.boolean() }),
        },
        { atLeast: ["data"] }
      );

      // The rule is about `undefined` only — a malformed present value must
      // still reject, or the fix would be an accept-and-ignore.
      const result = parse(schema, {
        data: { name: "Alice" },
        select: "nope",
      });
      expect(result.issues).toBeDefined();
    });
  });
});

describe("object wrapper combinations", () => {
  const entries = { name: v.string() };

  test("composes optional, nullable, array, and a static default", () => {
    const schema = v.object(entries, {
      optional: true,
      nullable: true,
      array: true,
      default: [{ name: "fallback" }],
    });

    expect(parse(schema, undefined)).toEqual({
      value: [{ name: "fallback" }],
    });
    expect(parse(schema, null)).toEqual({ value: null });
    expect(parse(schema, [{ name: "Ada" }])).toEqual({
      value: [{ name: "Ada" }],
    });
  });

  test("covers optional-array and nullable-array boundaries independently", () => {
    const optionalArray = v.object(entries, {
      optional: true,
      array: true,
    });
    const nullableArray = v.object(entries, {
      nullable: true,
      array: true,
    });

    expect(parse(optionalArray, undefined)).toEqual({ value: undefined });
    expect(parse(optionalArray, [{ name: "Ada" }]).issues).toBeUndefined();
    expect(parse(nullableArray, null)).toEqual({ value: null });
    expect(parse(nullableArray, [{ name: "Ada" }]).issues).toBeUndefined();
  });

  test("composes optional and nullable single-object defaults", () => {
    const withoutDefault = v.object(entries, {
      optional: true,
      nullable: true,
    });
    const withFactory = v.object(entries, {
      optional: true,
      nullable: true,
      default: () => ({ name: "fallback" }),
    });

    expect(parse(withoutDefault, undefined)).toEqual({ value: undefined });
    expect(parse(withoutDefault, null)).toEqual({ value: null });
    expect(parse(withoutDefault, { name: "Ada" }).issues).toBeUndefined();
    expect(parse(withFactory, undefined)).toEqual({
      value: { name: "fallback" },
    });
    expect(parse(withFactory, null)).toEqual({ value: null });
  });

  test("turns object transform throws into validation issues", () => {
    const errorThrow = v.object(entries, {
      transform: () => {
        throw new Error("object transform exploded");
      },
    });
    const valueThrow = v.object(entries, {
      transform: () => {
        // biome-ignore lint/style/useThrowOnlyError: validates the non-Error failure boundary.
        throw "object transform refused";
      },
    });

    expect(parse(errorThrow, { name: "Ada" }).issues?.[0]?.message).toBe(
      "Transform failed: object transform exploded"
    );
    expect(parse(valueThrow, { name: "Ada" }).issues?.[0]?.message).toBe(
      "Transform failed: object transform refused"
    );
  });

  test("omit preserves source options and removes owned entries", () => {
    const plain = v.omit(v.object(entries), ["name"]);
    const strict = v.omit(v.object(entries, { partial: false }), ["name"]);

    expect(plain.entries).toEqual(entries);
    expect(parse(plain, { name: "Ada" }).issues).toBeDefined();
    expect(strict.options.partial).toBe(false);
    expect(parse(strict, {})).toEqual({ value: {} });
  });

  describe("provides option: required fields the caller's context provides", () => {
    // `tenantId` is required both ways: by `atLeast` and as the column half
    // of a required edge (`requiresOneOfKeySets`); `title` only by `atLeast`.
    const post = v.object(
      { title: v.string(), tenantId: v.string(), tenant: v.string() },
      {
        atLeast: ["title"],
        requiresOneOfKeySets: [[["tenantId"], ["tenant"]]],
        provides: "post",
      }
    );
    const row = v.object(
      { title: v.string(), tenantId: v.string() },
      { partial: false, provides: "post" }
    );
    const unnamed = v.object(
      { title: v.string(), tenantId: v.string() },
      { partial: false }
    );
    const tenantOfPost = (name: string, field: string) =>
      name === "post" && field === "tenantId";
    const nothing = () => false;

    test("outside parseProviding nothing is provided: today's refusals, byte for byte", () => {
      expect(parse(post, { title: "a" }).issues).toEqual([
        { message: "Missing required fields: one of tenantId or tenant" },
      ]);
      expect(parse(row, { title: "a" }).issues).toEqual([
        { message: "Missing required field: tenantId", path: ["tenantId"] },
      ]);
    });

    test("a provided field may be absent: the key-set check and the required-field check count it as given", () => {
      expect(
        parseProviding(tenantOfPost, () => parse(post, { title: "a" }))
      ).toEqual({ value: { title: "a" } });
      expect(
        parseProviding(tenantOfPost, () => parse(row, { title: "a" }))
      ).toEqual({ value: { title: "a", tenantId: undefined } });
    });

    test("only what the context lists, under this object's name, is provided", () => {
      expect(
        parseProviding(tenantOfPost, () => parse(row, { tenantId: "t" })).issues
      ).toEqual([
        { message: "Missing required field: title", path: ["title"] },
      ]);
      expect(
        parseProviding(tenantOfPost, () => parse(unnamed, { title: "a" }))
          .issues
      ).toEqual([
        { message: "Missing required field: tenantId", path: ["tenantId"] },
      ]);
      expect(
        parseProviding(
          (name, field) => name === "comment" && field === "tenantId",
          () => parse(row, { title: "a" })
        ).issues
      ).toBeDefined();
    });

    test("a nested parseProviding adds its fields to the enclosing ones, which alone come back after it", () => {
      const titled = (name: string, field: string) =>
        name === "post" && field === "title";
      const seen = parseProviding(tenantOfPost, () => {
        const inner = parseProviding(nothing, () => parse(row, { title: "a" }));
        const both = parseProviding(titled, () => parse(row, {}));
        return { inner, both, outer: parse(row, {}) };
      });
      expect(seen.inner.issues).toBeUndefined();
      expect(seen.both).toEqual({
        value: { title: undefined, tenantId: undefined },
      });
      expect(seen.outer.issues).toEqual([
        { message: "Missing required field: title", path: ["title"] },
      ]);
      expect(parse(row, { title: "a" }).issues).toBeDefined();
    });

    test("a key the context adds to a strict object is admitted by its validator, and refused outside", () => {
      const select = v.object({ title: v.boolean() }, { provides: "post" });
      const access = (name: string, key: string) =>
        name === "post" && key === "$access"
          ? (value: unknown) =>
              value === true
                ? { value: "seen" }
                : { issues: [{ message: "expected true" }] }
          : undefined;
      expect(
        parseProviding(access, () => parse(select, { $access: true }))
      ).toEqual({ value: { $access: "seen" } });
      expect(
        parseProviding(access, () => parse(select, { $access: 1 })).issues
      ).toEqual([{ message: "expected true", path: ["$access"] }]);
      expect(parse(select, { $access: true }).issues).toEqual([
        { message: "Unknown key: $access", path: ["$access"] },
      ]);
      expect(
        parseProviding(access, () => parse(unnamed, { $access: true })).issues
      ).toEqual([{ message: "Unknown key: $access", path: ["$access"] }]);
    });

    test("a parse that throws leaves no provided field behind", () => {
      const thrown = new Error("refused mid-parse");
      expect(() =>
        parseProviding(tenantOfPost, () => {
          parseProviding(tenantOfPost, () => {
            throw thrown;
          });
        })
      ).toThrow(thrown);
      expect(parse(row, { title: "a" }).issues).toEqual([
        { message: "Missing required field: tenantId", path: ["tenantId"] },
      ]);
    });

    test("omit keeps the name, so a nested copy of a create is provided too", () => {
      const nested = v.omit(row, ["title"]);
      expect(parseProviding(tenantOfPost, () => parse(nested, {}))).toEqual({
        value: { tenantId: undefined },
      });
      expect(parse(nested, {}).issues).toBeDefined();
    });
  });

  describe("single-pass partial object precedence", () => {
    test("strict partial still prefers a later unknown key over an earlier field refusal", () => {
      const schema = v.object({ name: v.string(), age: v.number() });
      expect(parse(schema, { name: 123, extra: true }).issues).toEqual([
        { message: "Unknown key: extra", path: ["extra"] },
      ]);
      expect(parse(schema, { name: 123 }).issues).toEqual([
        { message: "Expected string", path: ["name"] },
      ]);
    });

    test("strict partial with requiresOneOf reports unknown keys before missing requirements", () => {
      const schema = v.object(
        { id: v.string(), email: v.string() },
        { nonEmpty: true, requiresOneOf: [["id", "email"]] }
      );
      expect(parse(schema, { bogus: 1 }).issues).toEqual([
        { message: "Unknown key: bogus", path: ["bogus"] },
      ]);
    });

    test("non-strict partial ignores unknown keys and reports field errors directly", () => {
      const schema = v.object(
        { name: v.string() },
        { strict: false, nonEmpty: true }
      );
      expect(parse(schema, { bogus: 1, name: "ok" })).toEqual({
        value: { name: "ok" },
      });
      expect(parse(schema, { name: 123, bogus: 1 }).issues).toEqual([
        { message: "Expected string", path: ["name"] },
      ]);
      expect(parse(schema, {}).issues).toEqual([
        { message: "Object cannot be empty" },
      ]);
    });
  });
});
