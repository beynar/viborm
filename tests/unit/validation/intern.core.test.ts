import { s } from "@schema";
import { hydrateSchemaNames } from "@schema/hydration";
import { createSchemaRegistry, parse, toJsonSchema } from "@validation";
// biome-ignore lint/performance/noNamespaceImport: vi.spyOn requires module namespace
import * as shorthand from "@validation/primitives/shorthand";
import { describe, expect, test, vi } from "vitest";
import { z } from "zod";

describe("scalar schema interning", () => {
  const A = s
    .model({
      id: s.string().id(),
      name: s.string(),
      nick: s.string().nullable(),
      age: s.int().nullable(),
      tags: s.string().array(),
    })
    .map("intern_a");

  const B = s
    .model({
      id: s.string().id(),
      title: s.string(),
      subtitle: s.string().nullable(),
      count: s.int().nullable(),
      labels: s.string().array(),
    })
    .map("intern_b");

  const custom = z.string().email();
  const C = s
    .model({
      id: s.string().id(),
      email: s.string().schema(custom),
      plain: s.string(),
    })
    .map("intern_c");

  const schema = { A, B, C };
  hydrateSchemaNames(schema);
  const registry = createSchemaRegistry(schema);
  const a = registry.getModelSchemas(A) as any;
  const b = registry.getModelSchemas(B) as any;
  const c = registry.getModelSchemas(C) as any;

  test("same-shape fields share one filter instance across models", () => {
    // plain string
    expect(a.scalars.name.filter).toBe(b.scalars.title.filter);
    // nullable string
    expect(a.scalars.nick.filter).toBe(b.scalars.subtitle.filter);
    // nullable int
    expect(a.scalars.age.filter).toBe(b.scalars.count.filter);
    // string array
    expect(a.scalars.tags.filter).toBe(b.scalars.labels.filter);
    // update schemas too
    expect(a.scalars.name.update).toBe(b.scalars.title.update);
  });

  test("different shapes do not share", () => {
    // plain vs nullable string
    expect(a.scalars.name.filter).not.toBe(a.scalars.nick.filter);
    // string vs int
    expect(a.scalars.age.filter).not.toBe(a.scalars.nick.filter);
  });

  test("custom standard-schema fields are never interned", () => {
    expect(c.scalars.email.filter).not.toBe(c.scalars.plain.filter);
    expect(c.scalars.email.filter).not.toBe(a.scalars.name.filter);
    // but the plain sibling still interns with other models
    expect(c.scalars.plain.filter).toBe(a.scalars.name.filter);
  });

  test("builds create, update, and filter variants independently", () => {
    const customValidation = vi.fn((value: string) => value);
    const isolated = s.model({
      value: s.string().schema(z.string().transform(customValidation)),
    });
    const isolatedRegistry = createSchemaRegistry({ isolated });
    const updateSpy = vi.spyOn(shorthand, "shorthandUpdate");

    try {
      const value = isolatedRegistry.getModelSchemas(isolated).scalars.value;
      if (!value) throw new Error("Expected the value scalar schema");

      expect(Object.keys(value)).toEqual([
        "base",
        "create",
        "update",
        "filter",
      ]);
      expect(value.filter).toBeDefined();
      expect(customValidation).not.toHaveBeenCalled();
      expect(updateSpy).not.toHaveBeenCalled();

      expect(value.create).toBeDefined();
      if (!value.create) throw new Error("Expected a create schema");
      expect(customValidation).not.toHaveBeenCalled();
      expect(parse(value.create, "first")).toMatchObject({ value: "first" });
      expect(customValidation).toHaveBeenCalledOnce();
      expect(updateSpy).not.toHaveBeenCalled();

      expect(value.update).toBeDefined();
      if (!value.update) throw new Error("Expected an update schema");
      expect(updateSpy).toHaveBeenCalledOnce();
      expect(parse(value.update, { set: "second" })).toMatchObject({
        value: { set: "second" },
      });
      expect(customValidation).toHaveBeenCalledTimes(2);
    } finally {
      updateSpy.mockRestore();
    }
  });

  /**
   * The saving interning buys, and the one OUTPUT that would change without it.
   *
   * Two same-shape fields share one filter tree, so a converted document names
   * that tree once and points both properties at it. Un-interned they would be
   * two structurally identical `$defs` with two names — a public
   * `toJsonSchema` difference, on top of the roughly 7.5 KB each retained
   * filter tree costs. Whoever removes interning owes this test a replacement,
   * not a deletion.
   */
  test("one definition serves every field that shares a filter", () => {
    const where = registry.getModelSchemas(A).core.where;
    const document = toJsonSchema(where) as {
      $defs?: Record<string, unknown>;
      properties?: Record<string, { $ref?: string; anyOf?: unknown[] }>;
    };

    const name = document.properties?.name;
    const nick = document.properties?.nick;
    expect(name).toBeDefined();
    // `name` and `id` are both plain strings, `nick` is nullable: two shapes,
    // and exactly one definition each rather than one per field.
    expect(document.properties?.id).toEqual(name);
    expect(nick).not.toEqual(name);
    expect(JSON.stringify(name)).toContain("$defs");
  });

  test("shared filter validates identically for both models", () => {
    const where = registry.getModelSchemas(A).core.where as any;
    const whereB = registry.getModelSchemas(B).core.where as any;

    const rA = parse(where, { name: { contains: "x" }, nick: null });
    expect(rA.issues).toBeUndefined();

    const rB = parse(whereB, { title: "exact", subtitle: { not: null } });
    expect(rB.issues).toBeUndefined();

    // error paths still carry the right field name despite the shared instance
    const bad = parse(where, { name: { contains: 5 } });
    expect(bad.issues?.[0]?.path?.[0]).toBe("name");
    const badB = parse(whereB, { title: { contains: 5 } });
    expect(badB.issues?.[0]?.path?.[0]).toBe("title");
  });

  test("filters accept the stored physical domain independently of write refinement", () => {
    const whereC = registry.getModelSchemas(C).core.where as any;
    expect(parse(whereC, { email: "a@x.com" }).issues).toBeUndefined();
    expect(parse(whereC, { email: "not-an-email" }).issues).toBeUndefined();
    expect(parse(whereC, { email: 42 }).issues).toBeDefined();
    expect(parse(c.scalars.email.create, "not-an-email").issues).toBeDefined();
  });
});
