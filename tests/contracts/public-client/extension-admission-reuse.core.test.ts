import type { Schema } from "@client/types";
import { createClient } from "@drivers/sqlite3";
import { ClientInitializationError } from "@errors";
import { admitLayer, type RuleLayer } from "@extensions/admission";
import { PredicateWord } from "@extensions/rule-words";
import { s } from "@schema";
import { createModelFieldRefs } from "@schema/field-ref";
import { sql } from "@sql";
import {
  arg,
  args,
  bound,
  exists,
  extension,
  methods,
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
    expect(getLookups()).toBe(field === "strN" ? 1 : 0);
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

test("scalar fast-path handles field collisions, hidden not keys, DAG sharing, bidirectional cache, getter count, reference order, and null-proto arrays", () => {
  const schema = {
    all: s.model({
      id: s.string().id(),
      strN: s.string().nullable(),
      strR: s.string(),
    }),
  };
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
    return { value: res.value, references: [...references] };
  };

  // 1. Field-name collisions with synthesized OR / NOT and relation named AND fall back to full admission.
  const collisionNot = {
    item: s.model({
      id: s.string().id(),
      NOT: s.string(),
      x: s.string().nullable(),
    }),
  };
  expect(() =>
    rulesOf(
      extension(
        "collide-not",
        args({ mode: oneOf("a").default("a") }),
        rule({ item: { root: when(arg("mode"), "a", { x: null }) } })
      ),
      collisionNot
    )
  ).toThrow(ClientInitializationError);
  // `unless` only synthesizes `OR`, so a `NOT` field does not collide with `unless`.
  expect(
    rulesOf(
      extension(
        "unless-no-collide-not",
        args({ mode: oneOf("a").default("a") }),
        rule({ item: { root: unless(arg("mode"), "a", { x: null }) } })
      ),
      collisionNot
    )[0]?.models.item?.root
  ).toBeDefined();

  const collisionOr = {
    item: s.model({
      id: s.string().id(),
      OR: s.string(),
      x: s.string().nullable(),
    }),
  };
  expect(() =>
    rulesOf(
      extension(
        "collide-or",
        args({ mode: oneOf("a").default("a") }),
        rule({ item: { root: unless(arg("mode"), "a", { x: null }) } })
      ),
      collisionOr
    )
  ).toThrow(ClientInitializationError);

  const otherModel = s.model({
    id: s.string().id(),
    items: s.toMany(() => itemAndModel),
  });
  const itemAndModel = s.model({
    id: s.string().id(),
    otherId: s.string().nullable(),
    AND: s
      .toOne(() => otherModel)
      .fields("otherId")
      .references("id"),
    x: s.string().nullable(),
  });
  const collisionAndRel = { other: otherModel, item: itemAndModel };
  expect(() =>
    rulesOf(
      extension(
        "collide-and-rel",
        rule({ item: { root: { AND: [{ x: null }] } as never } })
      ),
      collisionAndRel
    )
  ).toThrow(ClientInitializationError);

  // 2. Hidden non-enumerable `not: null` does not masquerade as `{ not: null }`.
  const hiddenNotValid = Object.defineProperty({ equals: "visible" }, "not", {
    value: null,
  });
  const [hiddenLayer] = rulesOf(
    extension("hidden-not", rule({ all: { root: { strN: hiddenNotValid } } })),
    schema
  );
  expect(hiddenLayer?.models.all?.root).toEqual(
    admitFull({ strN: hiddenNotValid }).value
  );
  const hiddenNotBogus = Object.defineProperty({ bogus: "x" }, "not", {
    value: null,
  });
  expect(() =>
    rulesOf(
      extension(
        "hidden-not-bogus",
        rule({ all: { root: { strN: hiddenNotBogus } } as never })
      ),
      schema
    )
  ).toThrow(ClientInitializationError);

  // 3. Shared DAG sub-predicates stay O(unique nodes) and preserve reference identity across fast <-> full.
  let dag: Record<string, unknown> = { strR: arg("tenant") };
  for (let i = 0; i < 14; i++) dag = { AND: [dag, dag] };
  const [dagLayer] = rulesOf(
    extension(
      "dag",
      args({ tenant: bound(v.string()) }),
      rule({ all: { root: dag } })
    ),
    schema
  );
  const distinctNodes = new Set<object>();
  const walkAnd = (node: unknown): void => {
    if (!node || typeof node !== "object" || distinctNodes.has(node)) return;
    distinctNodes.add(node);
    const and = (node as { AND?: unknown[] }).AND;
    if (Array.isArray(and)) for (const item of and) walkAnd(item);
  };
  walkAnd(dagLayer?.models.all?.root);
  expect(distinctNodes.size).toBe(15);

  // Cyclic AND falls back cleanly instead of infinite-looping.
  const cyclic: Record<string, unknown> = {};
  cyclic.AND = [cyclic];
  expect(() =>
    rulesOf(
      extension("cyclic", rule({ all: { root: cyclic as never } })),
      schema
    )
  ).toThrow();

  // Bidirectional sharing: fast -> full AND full -> fast -> full.
  const sharedA = { strR: arg("tenant") };
  const [fastToFull] = rulesOf(
    extension(
      "fast-to-full",
      args({ tenant: bound(v.string()) }),
      rule({
        all: {
          root: sharedA,
          related: { OR: [sharedA, { strR: "literal" }] },
        },
      })
    ),
    schema
  );
  expect((fastToFull?.models.all?.related as { OR: unknown[] }).OR[0]).toBe(
    fastToFull?.models.all?.root
  );

  const sharedB = { strR: arg("tenant") };
  const sharedC = { strN: null };
  const [fullToFast] = rulesOf(
    extension(
      "full-to-fast",
      args({ tenant: bound(v.string()) }),
      rule({
        all: {
          root: { OR: [sharedB, { strR: "literal" }] },
          related: sharedB,
          confine: within(sharedC),
        },
      })
    ),
    schema
  );
  expect(fullToFast?.models.all?.related).toBe(
    (fullToFast?.models.all?.root as { OR: unknown[] }).OR[0]
  );
  // Also test full -> fast -> full under the same `of` via `admitLayer` directly.
  const fullFastFull = admitLayer(
    {
      root: { all: [{ OR: [sharedB, { strR: "lit" }] }] },
      related: { all: [sharedC, { OR: [sharedC, { strR: "lit2" }] }] },
      rules: {},
    },
    schema,
    "full-fast-full"
  );
  const relAnd = (fullFastFull.models.all?.related as { AND: unknown[] }).AND;
  expect((relAnd[1] as { OR: unknown[] }).OR[0]).toBe(relAnd[0]);

  // 4. Getter-bearing `when` test on fallback runs the same count as full admission (zero speculative reads).
  const makeGetterPred = () => {
    let reads = 0;
    const testObj = {
      get equals() {
        reads++;
        return "a";
      },
    };
    const pred = {
      AND: [
        when(arg("mode"), testObj as never, { strN: null }),
        { strR: "lit" },
      ],
    };
    return { pred, getReads: () => reads };
  };
  const gFull = makeGetterPred();
  admitFull(gFull.pred);
  const gFast = makeGetterPred();
  rulesOf(
    extension(
      "getter-test",
      args({ mode: oneOf("a").default("a") }),
      rule({ all: { root: gFast.pred } })
    ),
    schema
  );
  expect(gFast.getReads()).toBe(gFull.getReads());

  // 5. Reference order matches full admission (`["mode", "tenant"]`, outer before inner).
  const orderedPred = when(arg("mode"), true, { strR: arg("tenant") });
  const [orderedLayer] = rulesOf(
    extension(
      "ref-order",
      args({ mode: oneOf(true).default(true), tenant: bound(v.string()) }),
      rule({ all: { root: orderedPred } })
    ),
    schema
  );
  expect(orderedLayer?.references).toEqual(admitFull(orderedPred).references);

  // Nested invalid `when` test inside `when` and inside `AND` falls back cleanly and refuses.
  expect(() =>
    rulesOf(
      extension(
        "nested-bad-when",
        args({ m: oneOf("a").default("a") }),
        rule({
          all: {
            root: when(
              arg("m"),
              "a",
              when(arg("m"), { bogus: true } as never, { strN: null }) as never
            ),
          },
        })
      ),
      schema
    )
  ).toThrow(ClientInitializationError);
  expect(() =>
    rulesOf(
      extension(
        "and-bad-when",
        args({ m: oneOf("a").default("a") }),
        rule({
          all: {
            root: {
              AND: [when(arg("m"), { bogus: true } as never, { strN: null })],
            },
          },
        })
      ),
      schema
    )
  ).toThrow(ClientInitializationError);

  // 6. Null-prototype arrays and non-object `when.then` are refused identically to full admission.
  const nullProtoArr = Object.setPrototypeOf([], null);
  expect(() =>
    rulesOf(
      extension(
        "null-proto-arr",
        rule({ all: { root: { AND: [nullProtoArr] } as never } })
      ),
      schema
    )
  ).toThrow(ClientInitializationError);
  expect(() =>
    rulesOf(
      extension(
        "when-non-obj-then",
        args({ m: oneOf("a").default("a") }),
        rule({ all: { root: when(arg("m"), "a", null as never) } })
      ),
      schema
    )
  ).toThrow(ClientInitializationError);

  // 7. Proxy predicates whose `get` disagrees with `getOwnPropertyDescriptor` fall back cleanly.
  const tenantArg = arg("tenant");
  const proxyPred = new Proxy(
    { strN: null as unknown },
    {
      get(target, prop, receiver) {
        return prop === "strN"
          ? tenantArg
          : Reflect.get(target, prop, receiver);
      },
    }
  );
  const [proxyLayer] = rulesOf(
    extension(
      "proxy-pred",
      args({ tenant: bound(v.string()) }),
      rule({ all: { root: proxyPred as never } })
    ),
    schema
  );
  expect(proxyLayer?.references).toEqual(["tenant"]);
  expect(proxyLayer?.models.all?.root).toEqual(admitFull(proxyPred).value);

  // One-shot Proxy returning `arg("tenant")` on first read and `undefined` thereafter
  // preserves the tenant restriction (never double-reads on fallback).
  const makeOneShotArgProxy = () => {
    let seen = 0;
    return new Proxy(
      { strN: null as unknown },
      {
        get(target, prop, receiver) {
          if (prop === "strN") return seen++ === 0 ? tenantArg : undefined;
          return Reflect.get(target, prop, receiver);
        },
      }
    );
  };
  const [oneShotArgLayer] = rulesOf(
    extension(
      "one-shot-arg-proxy",
      args({ tenant: bound(v.string()) }),
      rule({ all: { root: makeOneShotArgProxy() as never } })
    ),
    schema
  );
  expect(oneShotArgLayer?.references).toEqual(["tenant"]);
  expect(oneShotArgLayer?.models.all?.root).toEqual(
    admitFull(makeOneShotArgProxy()).value
  );

  // One-shot Proxy returning a non-fast-path literal (and a Date) on first read
  // and `undefined` thereafter replays read #1 cleanly on fallback.
  const makeOneShotLitProxy = () => {
    let seen = 0;
    let seenR = 0;
    return {
      AND: [
        new Proxy(
          { strN: null as unknown, strR: null as unknown },
          {
            get(target, prop, receiver) {
              if (prop === "strN") return seen++ === 0 ? "visible" : undefined;
              if (prop === "strR") return seenR++ === 0 ? "kept" : undefined;
              return Reflect.get(target, prop, receiver);
            },
          }
        ),
        { strR: "other" },
      ],
    };
  };
  const [oneShotLitLayer] = rulesOf(
    extension(
      "one-shot-lit-proxy",
      rule({ all: { root: makeOneShotLitProxy() as never } })
    ),
    schema
  );
  expect(oneShotLitLayer?.models.all?.root).toEqual(
    admitFull(makeOneShotLitProxy()).value
  );

  // One-shot Proxy returning a Date (non-plain object with internal slot) on fallback.
  const dateSchema = {
    ev: s.model({ id: s.string().id(), at: s.dateTime().nullable() }),
  };
  const makeDateProxy = () => {
    let seen = 0;
    return new Proxy(
      { at: null as unknown },
      {
        get(target, prop, receiver) {
          if (prop === "at") return seen++ === 0 ? new Date(0) : undefined;
          return Reflect.get(target, prop, receiver);
        },
      }
    );
  };
  const [dateProxyLayer] = rulesOf(
    extension("date-proxy", rule({ ev: { root: makeDateProxy() as never } })),
    dateSchema
  );
  expect(dateProxyLayer?.models.ev?.root).toEqual({
    at: { equals: "1970-01-01T00:00:00.000Z" },
  });

  // One-shot Proxy whose first read matches `desc.value` (`null`) inside frozen `AND` + `when`,
  // plus one-shot Proxy array and shared DAG fallback identity reuse.
  const makeFrozenOneShot = () => {
    let seenNull = 0;
    const oneShotNull = new Proxy(
      { strN: null as unknown },
      {
        get(target, prop, receiver) {
          if (prop === "strN") return seenNull++ === 0 ? null : undefined;
          return Reflect.get(target, prop, receiver);
        },
      }
    );
    const sharedSub = { strR: "shared" };
    return Object.freeze({
      AND: Object.freeze([
        when(arg("mode"), "a", oneShotNull),
        sharedSub,
        sharedSub,
      ]),
    });
  };
  const [frozenOneShotLayer] = rulesOf(
    extension(
      "frozen-one-shot",
      args({ mode: oneOf("a", "b").default("a") }),
      rule({ all: { root: makeFrozenOneShot() as never } })
    ),
    schema
  );
  expect(frozenOneShotLayer?.models.all?.root).toEqual(
    admitFull(makeFrozenOneShot()).value
  );
  const frozenAnd = (frozenOneShotLayer?.models.all?.root as { AND: unknown[] })
    .AND;
  expect(frozenAnd[1]).toBe(frozenAnd[2]);

  // One-shot Proxy array as `AND` value.
  const makeOneShotArr = () => {
    let seen0 = 0;
    return {
      AND: new Proxy([{ strR: "kept" }] as unknown[], {
        get(target, prop, receiver) {
          if (prop === "0")
            return seen0++ === 0 ? { strR: "kept" } : { strR: "lost" };
          return Reflect.get(target, prop, receiver);
        },
      }),
    };
  };
  const [arrProxyLayer] = rulesOf(
    extension("arr-proxy", rule({ all: { root: makeOneShotArr() as never } })),
    schema
  );
  expect(arrProxyLayer?.models.all?.root).toEqual(
    admitFull(makeOneShotArr()).value
  );

  // Proxy-wrapped structural `Sql` operand (including `toStatement` and one-shot `strings`)
  // hiding `strings`/`values` via `ownKeys`.
  const sqlFragment = sql`1`;
  const makeProxiedSql = () => {
    let seenStrings = 0;
    return new Proxy(
      {
        strings: sqlFragment.strings,
        values: sqlFragment.values,
        toStatement: sqlFragment.toStatement.bind(sqlFragment),
        not: null,
      },
      {
        ownKeys: () => ["not"],
        get(target, prop, receiver) {
          if (prop === "strings")
            return seenStrings++ === 0 ? target.strings : undefined;
          return Reflect.get(target, prop, receiver);
        },
      }
    );
  };
  const [proxiedSqlLayer] = rulesOf(
    extension(
      "proxied-sql-not",
      rule({ all: { root: { strN: makeProxiedSql() } as never } })
    ),
    schema
  );
  const proxiedSqlResult = proxiedSqlLayer?.models.all?.root as {
    strN: { equals: unknown };
  };
  expect(proxiedSqlResult.strN.equals).toBeDefined();
  expect((proxiedSqlResult.strN as { not?: unknown }).not).toBeUndefined();

  // Fake structural Sql whose `strings` returns non-array on read #1 and array on read #2
  // stays rejected instead of turning into a valid Sql on a second read.
  const makeFakeSql = () => {
    let seenStrings = 0;
    return {
      get strings() {
        return seenStrings++ === 0 ? "not-array" : ["1"];
      },
      values: [],
      toStatement: sqlFragment.toStatement.bind(sqlFragment),
    };
  };
  expect(() =>
    rulesOf(
      extension(
        "fake-sql-oneshot",
        rule({ all: { root: { strN: makeFakeSql() } as never } })
      ),
      schema
    )
  ).toThrow(ClientInitializationError);

  // One-shot `AND` array length Proxy (`2` then `0`), one-shot `ownKeys` Proxy,
  // and one-shot Proxy around `when(...).then` preserve tenant restrictions.
  const makeOneShotLen = () => {
    let reads = 0;
    return {
      AND: new Proxy([{ id: "lit" }, { strN: tenantArg }] as unknown[], {
        get(target, key, receiver) {
          return key === "length"
            ? reads++ === 0
              ? 2
              : 0
            : Reflect.get(target, key, receiver);
        },
      }),
    };
  };
  const [oneShotLenLayer] = rulesOf(
    extension(
      "one-shot-len",
      args({ tenant: bound(v.string()) }),
      rule({ all: { root: makeOneShotLen() as never } })
    ),
    schema
  );
  expect(oneShotLenLayer?.references).toEqual(["tenant"]);
  expect(oneShotLenLayer?.models.all?.root).toEqual(
    admitFull(makeOneShotLen()).value
  );

  const makeOneShotKeys = () => {
    let reads = 0;
    return new Proxy(
      { strN: tenantArg, id: "lit" },
      { ownKeys: () => (reads++ === 0 ? ["strN", "id"] : []) }
    );
  };
  const [oneShotKeysLayer] = rulesOf(
    extension(
      "one-shot-keys",
      args({ tenant: bound(v.string()) }),
      rule({ all: { root: makeOneShotKeys() as never } })
    ),
    schema
  );
  expect(oneShotKeysLayer?.references).toEqual(["tenant"]);
  expect(oneShotKeysLayer?.models.all?.root).toEqual(
    admitFull(makeOneShotKeys()).value
  );

  const makeOneShotWhen = () => {
    let reads = 0;
    return new Proxy(when(arg("mode"), "a", { strN: tenantArg }), {
      get(target, prop, receiver) {
        if (prop === "then")
          return reads++ === 0 ? Reflect.get(target, prop, receiver) : {};
        return Reflect.get(target, prop, receiver);
      },
    });
  };
  const [oneShotWhenLayer] = rulesOf(
    extension(
      "one-shot-when",
      args({
        mode: oneOf("a", "b").default("a"),
        tenant: bound(v.string()),
      }),
      rule({ all: { root: makeOneShotWhen() as never } })
    ),
    schema
  );
  expect(oneShotWhenLayer?.references).toEqual(["mode", "tenant"]);
  expect(oneShotWhenLayer?.models.all?.root).toEqual(
    admitFull(makeOneShotWhen()).value
  );

  // Ordinary getter reading `this` from a WeakMap preserves exact receiver identity.
  const makeWeakMapGetter = () => {
    const values = new WeakMap<object, unknown>();
    const pred = {
      id: "lit",
      get strN() {
        return values.get(this);
      },
    };
    values.set(pred, tenantArg);
    return pred;
  };
  const [weakMapLayer] = rulesOf(
    extension(
      "weakmap-getter",
      args({ tenant: bound(v.string()) }),
      rule({ all: { root: makeWeakMapGetter() as never } })
    ),
    schema
  );
  expect(weakMapLayer?.references).toEqual(["tenant"]);
  expect(weakMapLayer?.models.all?.root).toEqual(
    admitFull(makeWeakMapGetter()).value
  );

  // Shared `{ not: null }` Proxy reused across two nullable fields preserves distinct reads.
  const sharedNotSchema = {
    pair: s.model({
      id: s.string().id(),
      a: s.string().nullable(),
      b: s.string().nullable(),
    }),
  };
  const makeSharedNotPair = () => {
    let reads = 0;
    const shared = new Proxy(
      { not: null as unknown },
      {
        get(target, prop, receiver) {
          if (prop === "not") return reads++ === 0 ? null : "other";
          return Reflect.get(target, prop, receiver);
        },
      }
    );
    return { a: shared, b: shared };
  };
  const [sharedNotLayer] = rulesOf(
    extension(
      "shared-not-proxy",
      rule({ pair: { root: makeSharedNotPair() as never } })
    ),
    sharedNotSchema
  );
  expect(sharedNotLayer?.models.pair?.root).toEqual({
    a: { not: { equals: null } },
    b: { not: { equals: "other" } },
  });

  // Non-writable, non-configurable `when(...).then` without `Object.freeze` works on literal fallback.
  const lockedWhen = when(arg("mode"), "a", { id: "lit" });
  Object.defineProperty(lockedWhen, "then", {
    value: { id: "lit" },
    writable: false,
    configurable: false,
    enumerable: true,
  });
  const [lockedWhenLayer] = rulesOf(
    extension(
      "locked-when",
      args({ mode: oneOf("a", "b").default("a") }),
      rule({ all: { root: lockedWhen } })
    ),
    schema
  );
  expect(lockedWhenLayer?.models.all?.root).toEqual(
    admitFull(lockedWhen).value
  );

  // Revoked Proxy in `AND` throws `TypeError` (matching `union`), `{ AND: exists({}) }`
  // keeps union diagnostics, and non-object/non-array `AND` + unknown-key precedence match full validation.
  const revocable = Proxy.revocable([] as unknown[], {});
  revocable.revoke();
  expect(() =>
    rulesOf(
      extension(
        "revoked-and",
        rule({ all: { root: { AND: revocable.proxy } as never } })
      ),
      schema
    )
  ).toThrow(TypeError);
  expect(() =>
    rulesOf(
      extension(
        "and-empty-exists",
        rule({ all: { root: { AND: exists({} as never) } as never } })
      ),
      schema
    )
  ).toThrow("Expected array");
  expect(() =>
    rulesOf(
      extension(
        "primitive-and",
        rule({ all: { root: { AND: 123 } as never } })
      ),
      schema
    )
  ).toThrow(ClientInitializationError);
  expect(() =>
    rulesOf(
      extension(
        "later-unknown-key",
        rule({ all: { root: { strR: 123, bogus: 1 } as never } })
      ),
      schema
    )
  ).toThrow("Unknown key: bogus");
  expect(() =>
    rulesOf(
      extension(
        "later-known-key",
        rule({ all: { root: { strR: 123, strN: null } as never } })
      ),
      schema
    )
  ).toThrow(ClientInitializationError);
  // Inherited enumerable field on custom-prototype record matches `for..in` validation,
  // explicit `undefined` field is omitted, and polymorphic relation filters validate cleanly.
  const inheritedField = Object.create({ strN: null });
  const [protoLayer] = rulesOf(
    extension(
      "inherited-proto-key",
      rule({ all: { root: inheritedField as never } })
    ),
    schema
  );
  expect(protoLayer?.models.all?.root).toEqual(admitFull(inheritedField).value);

  const [undefLayer] = rulesOf(
    extension(
      "explicit-undefined-field",
      rule({ all: { root: { strN: undefined } as never } })
    ),
    schema
  );
  expect(undefLayer?.models.all?.root).toEqual({});

  const polyA = s.model({ id: s.string().id() });
  const polyB = s.model({ id: s.string().id() });
  const polyNote = s.model({
    id: s.string().id(),
    subject: s.toOne({ a: () => polyA, b: () => polyB }),
  });
  const polySchema = { polyA, polyB, polyNote };
  const [polyLayer] = rulesOf(
    extension(
      "poly-rule-rel",
      rule({ polyNote: { root: { subject: { type: "a", is: { id: "a1" } } } } })
    ),
    polySchema
  );
  expect(polyLayer?.models.polyNote?.root).toEqual({
    subject: { type: "a", is: { id: { equals: "a1" } } },
  });

  // 10. Interleaved enumeration/read Proxy (Round 5 #1), forbidden Sql on nullable decimal (#2),
  // non-enumerable point coordinates (#3), exact 2-read FieldRef brand budget (#4), and
  // interleaved scalar-filter Proxy all match full validation exactly.
  const r5Schema = {
    item: s.model({
      id: s.string().id(),
      strR: s.string(),
      strN: s.string().nullable(),
      intN: s.int().nullable(),
      decN: s.decimal({ precision: 10, scale: 2 }).nullable(),
      ptN: s.point().nullable(),
    }),
  };
  const r5Registry = createSchemaRegistry(r5Schema);
  const r5Where = r5Registry.getModelSchemas(r5Schema.item).core.where;
  const admitR5Full = (predicate: unknown) => {
    const references = new Set<string | undefined>();
    const at = { references, schema: r5Schema, registry: r5Registry };
    const value = (word: unknown): object | undefined =>
      word instanceof PredicateWord ? word.value?.(at) : undefined;
    const filter = (word: object): FilterWord | undefined =>
      word instanceof PredicateWord ? word.filter?.(at) : undefined;
    const res = admittingDomainPredicate({ value, filter }, () =>
      validateSchema(r5Where, predicate)
    );
    if (res.issues) throw new Error(JSON.stringify(res.issues));
    return res.value;
  };

  const makeInterleavedRoot = () => {
    let entered = false;
    return new Proxy(
      { strR: "live", strN: tenantArg },
      {
        get(target, key, receiver) {
          if (key === "strR") entered = true;
          return Reflect.get(target, key, receiver);
        },
        getOwnPropertyDescriptor(target, key) {
          if (key === "strN" && !entered) return undefined;
          return Reflect.getOwnPropertyDescriptor(target, key);
        },
      }
    );
  };
  const [interleavedLayer] = rulesOf(
    extension(
      "interleaved-root",
      args({ tenant: bound(v.string()) }),
      rule({ item: { root: makeInterleavedRoot() as never } })
    ),
    r5Schema
  );
  expect(interleavedLayer?.references).toEqual(["tenant"]);
  expect(interleavedLayer?.models.item?.root).toEqual(
    admitR5Full(makeInterleavedRoot())
  );

  // Interleaved enumeration/read inside a nullable scalar filter object.
  const makeInterleavedFilter = () => {
    let entered = false;
    return {
      intN: new Proxy(
        { gte: 1, lte: 10 },
        {
          get(target, key, receiver) {
            if (key === "gte") entered = true;
            return Reflect.get(target, key, receiver);
          },
          getOwnPropertyDescriptor(target, key) {
            if (key === "lte" && !entered) return undefined;
            return Reflect.getOwnPropertyDescriptor(target, key);
          },
        }
      ),
    };
  };
  const [interleavedFilterLayer] = rulesOf(
    extension(
      "interleaved-filter",
      rule({ item: { root: makeInterleavedFilter() as never } })
    ),
    r5Schema
  );
  expect(interleavedFilterLayer?.models.item?.root).toEqual(
    admitR5Full(makeInterleavedFilter())
  );

  // Structural Sql on nullable decimal AND a ValueWord whose `value()` returns a Sql
  // fragment are both rejected by `decimalComparisonOperand`.
  const decSql = {
    strings: sqlFragment.strings,
    values: sqlFragment.values,
    toStatement: sqlFragment.toStatement.bind(sqlFragment),
  };
  expect(() =>
    rulesOf(
      extension(
        "decimal-sql-forbidden",
        rule({ item: { root: { decN: decSql } as never } })
      ),
      r5Schema
    )
  ).toThrow(ClientInitializationError);
  const sqlReturningWord = arg("tenant") as unknown as {
    value: () => unknown;
  };
  Object.defineProperty(sqlReturningWord, "value", {
    value: () => sqlFragment,
  });
  expect(() =>
    rulesOf(
      extension(
        "decimal-sql-word-forbidden",
        args({ tenant: bound(v.string()) }),
        rule({ item: { root: { decN: sqlReturningWord } as never } })
      ),
      r5Schema
    )
  ).toThrow(ClientInitializationError);

  // Non-enumerable point coordinates on nullable point are admitted.
  const nonEnumPoint = Object.defineProperties(
    {},
    { longitude: { value: 1 }, latitude: { value: 2 } }
  );
  const [nonEnumPointLayer] = rulesOf(
    extension(
      "non-enum-point",
      rule({ item: { root: { ptN: nonEnumPoint } as never } })
    ),
    r5Schema
  );
  expect(nonEnumPointLayer?.models.item?.root).toEqual(
    admitR5Full({ ptN: nonEnumPoint })
  );

  // Branded FieldRef operand is observed at most twice (matching `operand.ts`).
  const r5Fields = createModelFieldRefs("item", r5Schema.item);
  const makeTwoReadBrand = () => {
    let brandReads = 0;
    return new Proxy(
      { ...r5Fields.id, not: null },
      {
        get(target, key, receiver) {
          if (typeof key === "symbol" && ++brandReads > 2) return undefined;
          return Reflect.get(target, key, receiver);
        },
      }
    );
  };
  const twoReadProxy = makeTwoReadBrand();
  const [twoReadBrandLayer] = rulesOf(
    extension(
      "two-read-brand",
      rule({ item: { root: { strN: twoReadProxy } as never } })
    ),
    r5Schema
  );
  expect(
    (twoReadBrandLayer?.models.item?.root as { strN: { equals: unknown } }).strN
      .equals
  ).toBe(twoReadProxy);

  // 8. Branded operands (`{ ...fields.id, not: null }`), including Proxy with `ownKeys: Object.keys`,
  // and non-enumerable `not: null` fall back cleanly.
  const fields = createModelFieldRefs("all", schema.all);
  const branded = { ...fields.id, not: null };
  const [brandedLayer] = rulesOf(
    extension(
      "branded-not",
      rule({ all: { root: { strN: branded } as never } })
    ),
    schema
  );
  expect(brandedLayer?.models.all?.root).toEqual(
    admitFull({ strN: branded }).value
  );
  const proxiedBranded = new Proxy(branded, {
    ownKeys: (target) => Object.keys(target),
  });
  const [proxiedBrandedLayer] = rulesOf(
    extension(
      "proxied-branded-not",
      rule({ all: { root: { strN: proxiedBranded } as never } })
    ),
    schema
  );
  expect(proxiedBrandedLayer?.models.all?.root).toEqual(
    admitFull({ strN: proxiedBranded }).value
  );
  const nonEnumNot = Object.defineProperty({}, "not", { value: null });
  expect(() =>
    rulesOf(
      extension(
        "non-enum-not",
        rule({ all: { root: { strN: nonEnumNot } as never } })
      ),
      schema
    )
  ).toThrow(ClientInitializationError);

  // 9. Enumerable symbol getter on `when` test does not execute speculatively on fallback.
  const sym = Symbol("side");
  const makeSymTestPred = () => {
    let reads = 0;
    const testObj: Record<PropertyKey, unknown> = { equals: "a" };
    Object.defineProperty(testObj, sym, {
      enumerable: true,
      get() {
        reads++;
        testObj.equals = "b";
        return 1;
      },
    });
    const pred = {
      AND: [
        when(arg("mode"), testObj as never, { strN: null }),
        { strR: "lit" },
      ],
    };
    return { pred, getReads: () => reads };
  };
  const symFull = makeSymTestPred();
  const symFullResult = admitFull(symFull.pred);
  const symFast = makeSymTestPred();
  const [symLayer] = rulesOf(
    extension(
      "sym-getter-test",
      args({ mode: oneOf("a", "b").default("a") }),
      rule({ all: { root: symFast.pred } })
    ),
    schema
  );
  expect(symFast.getReads()).toBe(symFull.getReads());
  expect(symLayer?.models.all?.root).toEqual(symFullResult.value);

  // 11. Filter word (`exists`) in scalar value position is refused cleanly, and a genuine
  // `arg("tenant")` with a one-shot `value` getter is read only once (while `value: undefined` falls through).
  expect(() =>
    rulesOf(
      extension(
        "filter-word-in-scalar",
        rule({
          all: { root: { strN: exists({ all: { strN: null } }) } as never },
        })
      ),
      schema
    )
  ).toThrow(ClientInitializationError);

  const makeOneShotValueWord = () => {
    const word = arg("tenant") as unknown as { value?: unknown };
    const orig = Object.getPrototypeOf(word).value;
    let reads = 0;
    Object.defineProperty(word, "value", {
      get() {
        return reads++ === 0 ? orig : undefined;
      },
    });
    return word;
  };
  const [oneShotValLayer] = rulesOf(
    extension(
      "one-shot-value-word",
      args({ tenant: bound(v.string()) }),
      rule({ all: { root: { strN: makeOneShotValueWord() } as never } })
    ),
    schema
  );
  expect(oneShotValLayer?.references).toEqual(["tenant"]);
  expect(oneShotValLayer?.models.all?.root).toEqual(
    admitFull({ strN: makeOneShotValueWord() }).value
  );

  // `arg("tenant")` whose `value` getter returns `undefined` on read #1 and the original
  // method on read #2 stays rejected (never re-reads `value` during scalar fallback).
  const flippingWord = arg("tenant") as unknown as { value?: unknown };
  const origValueMethod = Object.getPrototypeOf(flippingWord).value;
  let flipReads = 0;
  Object.defineProperty(flippingWord, "value", {
    get() {
      return flipReads++ === 0 ? undefined : origValueMethod;
    },
  });
  expect(() =>
    rulesOf(
      extension(
        "flipping-value-word",
        args({ tenant: bound(v.string()) }),
        rule({ all: { root: { strN: flippingWord } as never } })
      ),
      schema
    )
  ).toThrow(ClientInitializationError);
  expect(flipReads).toBe(1);

  // Non-record array Proxy inside `{ OR: [proxy] }` whose second `getPrototypeOf` throws
  // refuses with `ClientInitializationError` at `OR.0` without re-entering condition admission.
  let arrProtoReads = 0;
  const arrayProtoTrap = new Proxy([] as unknown[], {
    getPrototypeOf(target) {
      if (++arrProtoReads > 1) throw new Error("unexpected second proto read");
      return Reflect.getPrototypeOf(target);
    },
  });
  expect(() =>
    rulesOf(
      extension(
        "or-array-proto-trap",
        rule({ all: { root: { OR: [arrayProtoTrap] } as never } })
      ),
      schema
    )
  ).toThrow(ClientInitializationError);
  expect(arrProtoReads).toBe(1);
});

test("scalar admission preserves tenant equality on a Proxy sensitive to getPrototypeOf count end-to-end on SQLite", async () => {
  const item = s.model({
    id: s.string().id(),
    tenant: s.string().nullable(),
  });
  const schema = { item };
  const makePredicate = () => {
    let reads = 0;
    let started = false;
    return {
      tenant: new Proxy(
        { not: null, equals: arg("tenant") },
        {
          getPrototypeOf(target) {
            if (!started) reads++;
            return Reflect.getPrototypeOf(target);
          },
          get(target, key, receiver) {
            started = true;
            if (key === "equals" && reads > 1) return undefined;
            return Reflect.get(target, key, receiver);
          },
        }
      ),
    };
  };

  const base = createClient({ schema, dataDir: ":memory:" });
  try {
    await syncLiveSchema(base);
    await base.item.create({ data: { id: "a", tenant: "A" } });
    await base.item.create({ data: { id: "b", tenant: "B" } });

    const governed = base.$extends(
      extension(
        "proto-sensitive-tenant",
        args({ tenant: bound(v.string()) }),
        rule({ item: { root: makePredicate() as never } }),
        methods((scope) => ({
          $forTenant: (tenant: string) => scope.$bind({ tenant }),
        }))
      )
    );
    const rows = await (
      governed.$forTenant("A") as typeof base
    ).item.findMany();
    expect(rows.map((r) => r.tenant)).toEqual(["A"]);
  } finally {
    await base.$disconnect();
  }
});
