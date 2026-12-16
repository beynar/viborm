import type { Schema } from "@client/types";
import { createClient } from "@drivers/sqlite3";
import { ClientInitializationError } from "@errors";
import { admitLayer, type RuleLayer } from "@extensions/admission";
import { PredicateWord } from "@extensions/rule-words";
import { s } from "@schema";
import {
  arg,
  args,
  bound,
  exists,
  extension,
  now,
  oneOf,
  row,
  rule,
  unless,
  when,
  within,
} from "@src/index";
import { softDelete } from "@src/soft-delete";
import { appendExtension } from "@tests/fixtures/extension-chain";
import { syncLiveSchema } from "@tests/fixtures/sync-schema";
import { createSchemaRegistry, v } from "@validation";
import { validateSchema } from "@validation/primitives/helpers";
import {
  admittingDomainPredicate,
  type FilterWord,
} from "@validation/primitives/parameter";
import { expect, test } from "vitest";

/** The admitted rule layers `value` puts on a chain over `schema`. */
const rulesOf = (value: unknown, schema: Schema) =>
  appendExtension(undefined, value, schema).rules ?? [];

test("a rule is admitted once per schema: every application over it reuses the admitted layer", () => {
  const schema = { post: s.model({ id: s.string().id() }) };
  const value = extension("filter", rule({ post: { root: { id: "one" } } }));
  const [first] = rulesOf(value, schema);
  expect(first).toBeDefined();
  expect(rulesOf(value, schema)[0]).toBe(first);
});

test("a declaration changed after it was applied is not read again; a field's own schema reads it at each application", () => {
  const schema = { post: s.model({ id: s.string().id() }) };
  const predicate = { id: "one" };
  const value = extension("filter", rule({ post: { root: predicate } }));
  const [first] = rulesOf(value, schema);
  predicate.id = "two";
  const [second] = rulesOf(value, schema);
  expect(second).toBe(first);
  expect(second?.models.post?.root).toEqual({ id: { equals: "one" } });
  const custom = {
    post: s.model({
      id: s.string().id(),
      value: s.string().schema(v.string()),
    }),
  };
  const own = extension("custom", rule({ post: { root: { id: "one" } } }));
  const [once] = rulesOf(own, custom);
  expect(rulesOf(own, custom)[0]).not.toBe(once);
});

test("an edited schema, prepared again, and invalid predicates never inherit an earlier admission", () => {
  const schema: Schema = { post: s.model({ id: s.string().id() }) };
  const value = extension("filter", rule({ post: { root: { id: "one" } } }));
  const [first] = rulesOf(value, schema);
  schema.post = s.model({ id: s.string().id() });
  expect(rulesOf(value, schema)[0]).not.toBe(first);
  for (const name of ["first", "second"]) {
    const invalid = extension(
      name,
      // A field the types refuse: applied anyway, as JavaScript would.
      rule({ post: { root: { misspelled: true } } } as never)
    );
    expect(() => rulesOf(invalid, schema)).toThrow(ClientInitializationError);
    expect(() => rulesOf(invalid, schema)).toThrow(name);
  }
});

test("a client created per request applies one declaration without reading its predicates again", async () => {
  const schema = { post: s.model({ id: s.string().id() }) };
  let reads = 0;
  const predicate = {
    get id() {
      reads++;
      return "one";
    },
  };
  const definition = extension(
    "filter",
    args({ visibility: oneOf("visible").default("visible") }),
    rule({ post: { root: when(arg("visibility"), "visible", predicate) } })
  );
  const counts: number[] = [];
  for (let request = 0; request < 3; request++) {
    const client = createClient({ schema, dataDir: ":memory:" });
    try {
      client.$extends(definition);
    } finally {
      await client.$disconnect();
    }
    counts.push(reads);
  }
  expect(counts[0]).toBeGreaterThan(0);
  expect(counts).toEqual([counts[0], counts[0], counts[0]]);
});

test("cached row references are checked against each receiving chain", () => {
  const base = createClient({
    schema: { post: s.model({ id: s.string().id() }) },
    dataDir: ":memory:",
  });
  const tenant = arg("tenant");
  const definition = extension(
    "filter",
    rule({ post: { root: { id: tenant } } })
  );
  const scoped = base.$extends(
    extension("tenant", args({ tenant: bound(v.string()) }))
  );
  expect(() => scoped.$extends(definition)).not.toThrow();
  expect(() => scoped.$extends(definition)).not.toThrow();
  expect(() => base.$extends(definition)).toThrow(
    'references undeclared argument "tenant"'
  );
});

test("scalar fast-path admission skips core.where, matches full schema admission across all 14 scalar kinds, and keeps refusals eager", () => {
  const schema = {
    all: s.model({
      id: s.string().id(),
      strN: s.string().nullable(),
      strR: s.string(),
      strA: s.string().array(),
      strC: s.string().nullable().schema(v.string()),
      intN: s.int().nullable(),
      intR: s.int(),
      numN: s.number().nullable(),
      decN: s.decimal({ precision: 10, scale: 2 }).nullable(),
      boolN: s.boolean().nullable(),
      dtN: s.dateTime().nullable(),
      dateN: s.date().nullable(),
      timeN: s.time().nullable(),
      bigN: s.bigInt().nullable(),
      jsonN: s.json().nullable(),
      blobN: s.blob().nullable(),
      vecN: s.vector().dimension(3).nullable(),
      ptN: s.point().nullable(),
      enumN: s.enum(["a", "b"]).nullable(),
    }),
  };

  /** Validate a predicate through the full `core.where` schema as ground truth. */
  const fullRegistry = createSchemaRegistry(schema);
  const fullWhere = fullRegistry.getModelSchemas(schema.all).core.where;
  const admitFull = (predicate: unknown) => {
    const references = new Set<string | undefined>();
    const at = { references, schema, registry: fullRegistry };
    const value = (word: unknown): object | undefined =>
      word instanceof PredicateWord ? word.value?.(at) : undefined;
    const filter = (word: object): FilterWord | undefined =>
      word instanceof PredicateWord ? word.filter?.(at) : undefined;
    const res = admittingDomainPredicate({ value, filter }, () =>
      validateSchema(fullWhere, predicate)
    );
    if (res.issues) throw new Error(JSON.stringify(res.issues));
    return res.value;
  };

  /** Counting registry proving `admitFast` never asks for `core.where`. */
  const makeSpyRegistry = () => {
    const inner = createSchemaRegistry(schema);
    let whereLookups = 0;
    const spy: typeof inner = {
      ...inner,
      getModelSchemas(model) {
        whereLookups++;
        return inner.getModelSchemas(model);
      },
    };
    return { spy, getLookups: () => whereLookups };
  };

  // Every non-json nullable scalar fast-paths `null` and `{ not: null }` inside `when`/`unless`/`AND`
  // with zero `core.where` lookups and exact equivalence to full schema validation.
  const nullFields = [
    "strN",
    "intN",
    "numN",
    "decN",
    "boolN",
    "dtN",
    "dateN",
    "timeN",
    "bigN",
    "blobN",
    "vecN",
    "ptN",
    "enumN",
  ] as const;
  for (const field of nullFields) {
    const predicates = [
      when(arg("mode"), "a", { [field]: null }),
      unless(arg("mode"), "b", { [field]: { not: null } }),
    ];
    const { spy, getLookups } = makeSpyRegistry();
    const rawLayer: RuleLayer = {
      root: { all: predicates },
      related: {},
      rules: {},
    };
    const layer = admitLayer(rawLayer, schema, `null-${field}`, spy);
    expect(getLookups()).toBe(0);
    expect(layer.references).toContain("mode");
    expect(layer.reads).toBeDefined();
    expect(layer.models.all?.root).toEqual(admitFull({ AND: predicates }));
    // Re-admitting the fast-path output through full `core.where` succeeds (admitNodes registered conditions).
    expect(
      validateSchema(fullWhere, layer.models.all?.root).issues
    ).toBeUndefined();
  }

  // Every argument-admitting non-array scalar fast-paths `arg(...)` and `now` in root/related/confine.
  const argFields = [
    "strR",
    "intN",
    "numN",
    "decN",
    "boolN",
    "dtN",
    "dateN",
    "timeN",
    "bigN",
    "enumN",
  ] as const;
  for (const field of argFields) {
    const { spy, getLookups } = makeSpyRegistry();
    const rootPred = { [field]: arg("tenant") };
    const relatedPred = { [field]: now };
    const rawLayer: RuleLayer = {
      root: { all: [rootPred] },
      related: { all: [relatedPred] },
      rules: {},
    };
    const layer = admitLayer(rawLayer, schema, `arg-${field}`, spy);
    expect(getLookups()).toBe(0);
    expect(layer.references).toEqual(
      expect.arrayContaining(["tenant", undefined])
    );
    expect(layer.reads).toBeDefined();
    expect(layer.models.all?.root).toEqual(admitFull(rootPred));
    expect(layer.models.all?.related).toEqual(admitFull(relatedPred));
    expect(
      validateSchema(fullWhere, layer.models.all?.root).issues
    ).toBeUndefined();
    expect(
      validateSchema(fullWhere, layer.models.all?.related).issues
    ).toBeUndefined();

    // Also works through full extension application with `confine`.
    const ext = extension(
      `arg-${field}`,
      args({ tenant: bound(v.string()) }),
      rule({
        all: {
          root: rootPred,
          related: relatedPred,
          confine: within({ [field]: arg("tenant") }),
        },
      })
    );
    const [applied] = rulesOf(ext, schema);
    expect(applied?.confine?.all).toEqual(
      admitFull({ [field]: arg("tenant") })
    );
  }

  // Fallback cases: custom scalar, non-when/unless PredicateWord (`provided`, `row`),
  // non-array `AND`, sparse `AND`, getter properties, multi-key `{ not: null, ... }`,
  // `{ not: "literal" }`, non-null literal all fall back cleanly to full schema validation.
  const fallbackValid: unknown[] = [
    extension("custom-scalar", rule({ all: { root: { strC: null } } })),
    extension(
      "exists-word",
      rule({ all: { root: exists({ all: { strN: null } }) } })
    ),
    extension("row-word", rule({ all: { root: { strR: row("id") } } })),
    extension("and-object", rule({ all: { root: { AND: { strN: null } } } })),
    extension(
      "and-fallback-item",
      rule({ all: { root: { AND: [{ strR: "literal" }] } } })
    ),
    extension(
      "not-multi-key",
      rule({ all: { root: { strN: { not: null, equals: null } } } })
    ),
    extension("not-non-null", rule({ all: { root: { strN: { not: "x" } } } })),
    extension(
      "getter-not",
      rule({
        all: {
          root: {
            strN: {
              get not() {
                return null;
              },
            },
          },
        },
      })
    ),
    extension(
      "when-fallback-inner",
      args({ m: oneOf("a").default("a") }),
      rule({ all: { root: when(arg("m"), "a", { strR: "literal" }) } })
    ),
  ];
  for (const valid of fallbackValid) {
    expect(rulesOf(valid, schema)[0]?.models.all?.root).toBeDefined();
  }

  // Shared fast-path predicates reuse the exact same admitted Input object by identity.
  const sharedGate = { strR: arg("tenant") };
  const sharedExt = extension(
    "shared-gate",
    args({ tenant: bound(v.string()) }),
    rule({ all: { root: sharedGate, related: sharedGate } })
  );
  const [sharedLayer] = rulesOf(sharedExt, schema);
  expect(sharedLayer?.models.all?.root).toBe(sharedLayer?.models.all?.related);

  // Every invalid predicate still throws synchronously at application time.
  const sparseAnd: unknown[] = [];
  sparseAnd.length = 1;
  const invalidCases: unknown[] = [
    extension("non-record", rule({ all: { root: "bad" as never } })),
    extension("null-record", rule({ all: { root: null as never } })),
    extension("array-record", rule({ all: { root: [[]] as never } })),
    extension(
      "sparse-and",
      rule({ all: { root: { AND: sparseAnd } as never } })
    ),
    extension("non-null", rule({ all: { root: { strR: null } } as never })),
    extension(
      "non-null-not",
      rule({ all: { root: { intR: { not: null } } } as never })
    ),
    extension("json-null", rule({ all: { root: { jsonN: null } } as never })),
    extension(
      "json-arg",
      args({ t: bound(v.string()) }),
      rule({ all: { root: { jsonN: arg("t") } } as never })
    ),
    extension(
      "blob-arg",
      args({ t: bound(v.string()) }),
      rule({ all: { root: { blobN: arg("t") } } as never })
    ),
    extension(
      "point-arg",
      args({ t: bound(v.string()) }),
      rule({ all: { root: { ptN: arg("t") } } as never })
    ),
    extension(
      "vector-arg",
      args({ t: bound(v.string()) }),
      rule({ all: { root: { vecN: arg("t") } } as never })
    ),
    extension(
      "array-arg",
      args({ t: bound(v.string()) }),
      rule({ all: { root: { strA: arg("t") } } as never })
    ),
    extension(
      "confine-literal-mismatch",
      rule({ all: { confine: within({ strR: 55 } as never) } })
    ),
    extension(
      "bad-when-test",
      args({ m: oneOf("a") }),
      rule({
        all: {
          root: when(arg("m"), { bogus: true } as never, { strN: null }),
        },
      })
    ),
    extension(
      "undeclared-arg",
      rule({ all: { root: { strR: arg("missing") } } })
    ),
  ];
  for (const invalid of invalidCases) {
    expect(() => rulesOf(invalid, schema)).toThrow(ClientInitializationError);
  }

  // Post-application mutation of a fast-path filter object does not corrupt admission.
  const mutable: Record<string, unknown> = { strN: null };
  const ext = extension(
    "mutated",
    args({ m: oneOf("a").default("a") }),
    rule({ all: { root: when(arg("m"), "a", mutable) } })
  );
  const [layer] = rulesOf(ext, schema);
  mutable.strN = "mutated-invalid-later";
  mutable.unknown = 123;
  expect(layer?.models.all?.root).toBeDefined();
});

test("softDelete alone preserves without, with, and only filtering with fast-path admission", async () => {
  const schema = {
    post: s.model({
      id: s.string().id(),
      title: s.string(),
      deletedAt: s.dateTime().nullable(),
    }),
    untouched: s.model({
      id: s.string().id(),
      deletedAt: s.dateTime().nullable(),
    }),
  };
  const base = createClient({ schema, dataDir: ":memory:" });
  try {
    await syncLiveSchema(base);
    const db = base.$extends(
      softDelete({
        models: {
          post: { deletedAt: "deletedAt" },
          untouched: { deletedAt: "deletedAt" },
        },
      })
    );
    await db.post.create({ data: { id: "p1", title: "live" } });
    await db.post.create({ data: { id: "p2", title: "gone" } });
    await db.post.delete({ where: { id: "p2" } });

    expect(
      (await db.post.findMany({ orderBy: { id: "asc" } })).map((r) => r.id)
    ).toEqual(["p1"]);
    expect(
      (await db.post.findMany({ deleted: "with", orderBy: { id: "asc" } })).map(
        (r) => r.id
      )
    ).toEqual(["p1", "p2"]);
    expect(
      (await db.post.findMany({ deleted: "only", orderBy: { id: "asc" } })).map(
        (r) => r.id
      )
    ).toEqual(["p2"]);
  } finally {
    await base.$disconnect();
  }
});
