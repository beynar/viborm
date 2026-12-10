import { s } from "@schema";
import { createSchemaRegistry } from "@validation/builder";
import {
  defaultProjectionNames,
  schemaDefaultOmit,
  schemaHasDefaultOmit,
} from "@validation/model/core/projection";
import { describe, expect, it } from "vitest";

const parse = (
  schema: {
    "~standard": {
      validate(v: unknown): {
        value?: unknown;
        issues?: readonly { message: string }[];
      };
    };
  },
  input: unknown
) => schema["~standard"].validate(input);

describe("operation-schema coverage contracts", () => {
  it("validates _relevance, _rank, _score, _distance, and nested _rank refusals", () => {
    const doc = s
      .model({
        id: s.string().uuid().id(),
        title: s.string(),
        body: s.string(),
        emb: s.vector(),
        authorId: s.string(),
        author: s
          .toOne(() => author)
          .fields("authorId")
          .references("id"),
      })
      .index(["title", "body"], { type: "fulltext" });
    const author = s.model({
      id: s.string().id(),
      name: s.string(),
      docs: s.toMany(() => doc),
    });
    const keyless = s.model({ title: s.string() });

    const reg = createSchemaRegistry({ doc, author, keyless });
    const docArgs = reg.getModelSchemas(doc).args;
    const authorArgs = reg.getModelSchemas(author).args;
    const keylessArgs = reg.getModelSchemas(keyless).args;

    // _relevance validation
    expect(
      parse(docArgs.findMany, {
        orderBy: { _relevance: { fields: [], search: "a", sort: "desc" } },
      }).issues
    ).toBeDefined();
    expect(
      parse(docArgs.findMany, {
        orderBy: {
          _relevance: { fields: ["title"], search: "   ", sort: "desc" },
        },
      }).issues
    ).toBeDefined();
    expect(
      parse(docArgs.findMany, {
        orderBy: [
          { _relevance: { fields: ["title"], search: "hi", sort: "desc" } },
        ],
        select: { id: true, _relevance: true },
      }).issues
    ).toBeUndefined();

    // _rank validation errors
    for (const badRank of [
      { by: [] },
      { by: [{}] },
      { by: [{ id: "asc", title: "desc" }] },
      { by: [{ _rank: { by: [{ id: "asc" }] } }] },
      { by: [{ id: "asc" }], k: 0 },
      { by: [{ id: "asc" }], candidates: 0 },
      { by: [{ id: "asc" }], weights: [1, 2] },
      { by: [{ id: "asc" }], weights: [0] },
    ]) {
      expect(
        parse(docArgs.findMany, { orderBy: { _rank: badRank } }).issues,
        JSON.stringify(badRank)
      ).toBeDefined();
    }

    // Valid _rank with k, candidates, weights + select._score, _relevance, _distance
    const validRank = {
      by: [
        { _relevance: { fields: ["title"], search: "hi", sort: "desc" } },
        { emb: { _distance: { to: [1, 0], metric: "cosine" } } },
      ],
      k: 60,
      candidates: 50,
      weights: [1, 2],
    };
    expect(
      parse(docArgs.findMany, {
        orderBy: { _rank: validRank },
        select: { id: true, _score: true, _relevance: true, _distance: true },
      }).issues
    ).toBeUndefined();
    expect(
      parse(docArgs.findMany, {
        orderBy: [{ _rank: validRank }],
      }).issues
    ).toBeUndefined();

    // _rank incompatibilities in findMany
    expect(
      parse(docArgs.findMany, {
        orderBy: [{ _rank: validRank }, { id: "asc" }],
      }).issues
    ).toBeDefined();
    expect(
      parse(docArgs.findMany, {
        orderBy: [{ _rank: validRank, id: "asc" }],
      }).issues
    ).toBeDefined();
    expect(
      parse(docArgs.findMany, {
        orderBy: { _rank: validRank, id: "asc" },
      }).issues
    ).toBeDefined();
    expect(
      parse(docArgs.findMany, {
        orderBy: { _rank: validRank },
        cursor: { id: "00000000-0000-4000-8000-000000000001" },
      }).issues
    ).toBeDefined();
    expect(
      parse(docArgs.findMany, {
        orderBy: { _rank: validRank },
        take: -1,
      }).issues
    ).toBeDefined();
    expect(
      parse(keylessArgs.findMany, {
        orderBy: { _rank: { by: [{ title: "asc" }] } },
      }).issues
    ).toBeDefined();

    // select._score / _relevance / _distance refusals
    expect(
      parse(docArgs.findMany, { select: { id: true, _score: true } }).issues
    ).toBeDefined();
    expect(
      parse(docArgs.findMany, { select: { id: true, _relevance: true } }).issues
    ).toBeDefined();
    expect(
      parse(docArgs.findMany, { select: { id: true, _distance: true } }).issues
    ).toBeDefined();
    expect(
      parse(docArgs.findMany, {
        orderBy: { emb: { _distance: { to: [1, 0], metric: "cosine" } } },
        select: { id: true, _distance: true },
      }).issues
    ).toBeUndefined();
    expect(
      parse(docArgs.findMany, {
        orderBy: [{ emb: { _distance: { to: [1, 0], metric: "cosine" } } }],
        select: { id: true, _distance: true },
      }).issues
    ).toBeUndefined();

    // Nested _rank refusal (object and array) via include orderBy
    expect(
      parse(authorArgs.findMany, {
        include: { docs: { orderBy: { _rank: validRank } } },
      }).issues
    ).toBeDefined();
    expect(
      parse(authorArgs.findMany, {
        include: { docs: { orderBy: [{ _rank: validRank }] } },
      }).issues
    ).toBeDefined();
  });

  it("covers bulk-write-where logical combinations (AND, OR, NOT, every)", () => {
    const author = s.model({
      id: s.string().id(),
      name: s.string(),
      posts: s.toMany(() => post),
    });
    const post = s.model({
      id: s.string().id(),
      title: s.string(),
      authorId: s.string(),
      author: s
        .toOne(() => author)
        .fields("authorId")
        .references("id"),
    });
    const reg = createSchemaRegistry({ author, post });
    const deleteMany = reg.getModelSchemas(author).args.deleteMany;

    // Refused: emptied to match every row by undefined members
    expect(
      parse(deleteMany, {
        where: { AND: [{ name: undefined }, { id: undefined }] },
      }).issues
    ).toBeDefined();
    expect(
      parse(deleteMany, {
        where: { AND: { name: undefined } },
      }).issues
    ).toBeDefined();
    expect(
      parse(deleteMany, {
        where: {
          OR: [{ posts: { every: { title: undefined } } }, { name: undefined }],
        },
      }).issues
    ).toBeDefined();
    expect(
      parse(deleteMany, {
        where: { NOT: { OR: [{ name: undefined }] } },
      }).issues
    ).toBeDefined();
    expect(
      parse(deleteMany, {
        where: { posts: { every: { title: undefined }, some: undefined } },
      }).issues
    ).toBeDefined();

    // Allowed: evaluates to FALSE or CONDITION even after dropping undefined
    expect(parse(deleteMany, undefined).issues).toBeUndefined();
    expect(
      parse(deleteMany, {
        where: { AND: [{ name: "a" }, { id: undefined }] },
      }).issues
    ).toBeUndefined();
    expect(
      parse(deleteMany, {
        where: { OR: [{ name: undefined }, { id: undefined }] },
      }).issues
    ).toBeUndefined();
    expect(
      parse(deleteMany, {
        where: { OR: [{ name: "a" }, { id: undefined }] },
      }).issues
    ).toBeUndefined();
    expect(
      parse(deleteMany, {
        where: { NOT: { posts: { every: { title: undefined } } } },
      }).issues
    ).toBeUndefined();
    expect(
      parse(deleteMany, {
        where: {
          posts: { every: { title: undefined }, some: { title: "ok" } },
        },
      }).issues
    ).toBeUndefined();
    expect(
      parse(deleteMany, {
        where: { posts: { every: { title: "ok" } } },
      }).issues
    ).toBeUndefined();
  });

  it("covers views (uninherited ordinary + polymorphic relations, stored _count, defaultProjectionNames), omit, generated, shared FKs, aggregates, and non-nullable json null default", () => {
    const targetA = s.model({
      id: s.string().id(),
      items: s.toMany(() => item).name("subject"),
    });
    const targetB = s.model({
      id: s.string().id(),
      items: s.toMany(() => item).name("subject"),
    });
    const org = s
      .model({
        tenantId: s.string(),
        id: s.string(),
        items: s.toMany(() => item),
      })
      .id(["tenantId", "id"]);
    const team = s
      .model({
        tenantId: s.string(),
        id: s.string(),
        items: s.toMany(() => item),
      })
      .id(["tenantId", "id"]);

    const item = s
      .model({
        id: s.string().id(),
        tenantId: s.string(),
        orgId: s.string(),
        teamId: s.string(),
        views: s.int(),
        likes: s.int(),
        meta: s.json().default(() => null),
        secret: s.string().omit("always"),
        hidden: s.string().omit("default"),
        modelHidden: s.string(),
        computed: s.string().generated("tenantId || id"),
        org: s
          .toOne(() => org)
          .fields("tenantId", "orgId")
          .references("tenantId", "id"),
        team: s
          .toOne(() => team)
          .fields("tenantId", "teamId")
          .references("tenantId", "id"),
        subject: s
          .toOne({ a: () => targetA, b: () => targetB })
          .name("subject"),
      })
      .omit({ modelHidden: "default" });

    // View omitting org/team/subject keys → uninherited ordinary & polymorphic relations
    const slimItem = s.view(() => item, { select: { id: true, views: true } });
    // View carrying _count document column
    const orgCounts = s.view(() => org, {
      select: { tenantId: true, id: true, _count: { select: { items: true } } },
    });

    const schema = { targetA, targetB, org, team, item, slimItem, orgCounts };
    const reg = createSchemaRegistry(schema);

    // Uninherited ordinary & polymorphic relation refusals on view
    expect(
      parse(reg.getModelSchemas(slimItem).args.findMany, {
        where: { org: { id: "1" } },
      }).issues
    ).toBeDefined();
    expect(
      parse(reg.getModelSchemas(slimItem).args.findMany, {
        where: { subject: { a: { id: "1" } } },
      }).issues
    ).toBeDefined();

    // View with stored _count document column + defaultProjectionNames cache hit/miss
    expect(defaultProjectionNames(orgCounts)).toContain("_count");
    expect(defaultProjectionNames(orgCounts)).toContain("_count");
    expect(
      parse(reg.getModelSchemas(orgCounts).args.findMany, {
        include: { _count: true },
      }).issues
    ).toBeUndefined();

    // schemaDefaultOmit (cache miss + hit) and schemaHasDefaultOmit (true + false)
    expect(schemaDefaultOmit(item)).toEqual({
      hidden: true,
      modelHidden: true,
    });
    expect(schemaDefaultOmit(item)).toEqual({
      hidden: true,
      modelHidden: true,
    });
    expect(schemaHasDefaultOmit({ item })).toBe(true);
    expect(schemaHasDefaultOmit({ targetA })).toBe(false);

    // Generated column is read-only on create; shared composite FK + non-nullable JSON default(() => null)
    expect(
      parse(reg.getModelSchemas(item).args.create, {
        data: {
          id: "i1",
          tenantId: "t1",
          orgId: "o1",
          teamId: "tm1",
          views: 1,
          likes: 2,
          secret: "s",
          hidden: "h",
          modelHidden: "m",
          computed: "nope",
        },
      }).issues
    ).toBeDefined();
    // Non-nullable json default(() => null) runs validate(JsonNull) when omitted
    const jsonOnly = s.model({
      id: s.string().id(),
      meta: s.json().default(() => null),
    });
    const jsonReg = createSchemaRegistry({ jsonOnly });
    expect(
      parse(jsonReg.getModelSchemas(jsonOnly).args.create, {
        data: { id: "j1" },
      }).issues
    ).toBeUndefined();

    // Self-referential object in operand scan hits `value === first` cycle guard
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(
      parse(jsonReg.getModelSchemas(jsonOnly).args.update, {
        where: { id: "j1" },
        data: { meta: cyclic },
      }).issues
    ).toBeDefined();

    // groupBy unordered extreme in orderBy + undefined in having
    expect(
      parse(reg.getModelSchemas(item).args.groupBy, {
        by: ["tenantId"],
        orderBy: { _min: { meta: "asc" } },
      }).issues
    ).toBeDefined();
    expect(
      parse(reg.getModelSchemas(item).args.groupBy, {
        by: ["tenantId"],
        having: { views: undefined, tenantId: { equals: "t1" } },
      }).issues
    ).toBeUndefined();

    // select._aggregate empty + relation aggregate empty / valid + multi-key to-many orderBy
    expect(
      parse(reg.getModelSchemas(org).args.findMany, {
        select: { id: true, _aggregate: {} },
      }).issues
    ).toBeDefined();
    expect(
      parse(reg.getModelSchemas(org).args.findMany, {
        select: { id: true, _aggregate: { items: {} } },
      }).issues
    ).toBeDefined();
    expect(
      parse(reg.getModelSchemas(org).args.findMany, {
        select: {
          id: true,
          _aggregate: { items: { where: { views: 1 }, _count: true } },
        },
      }).issues
    ).toBeUndefined();
    expect(
      parse(reg.getModelSchemas(org).args.findMany, {
        select: {
          id: true,
          _aggregate: { items: { _sum: { views: true } } },
        },
      }).issues
    ).toBeUndefined();
    expect(
      parse(reg.getModelSchemas(org).args.findMany, {
        orderBy: { items: { _sum: { views: "asc", likes: "desc" } } },
      }).issues
    ).toBeDefined();
  });
});
