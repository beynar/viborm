/**
 * What an author is told when a part is written wrong: a word in a key that
 * does not take it, a value where a word is wanted, a shape a part does not
 * read. Each refusal names the place, and comes where the extension is
 * applied (`$extends`) or, for an entry given lazily, where it is first read;
 * a builder handed no function refuses at once.
 *
 * The parts are written as plain JavaScript would write them (`as never`):
 * the types refuse most of these, and the runtime refusal is what is
 * checked.
 *
 * Runs on in-memory SQLite.
 */

import { createClient } from "@drivers/sqlite3";
import { ClientInitializationError } from "@errors";
import { s } from "@schema";
import {
  accepts,
  arg,
  args,
  around,
  call,
  check,
  defaults,
  extension,
  facts,
  gate,
  keep,
  lazy,
  now,
  omitted,
  oneOf,
  only,
  provided,
  rule,
  unless,
  when,
  within,
} from "@src/index";
import { syncLiveSchema } from "@tests/fixtures/sync-schema";
import { afterEach, describe, expect, test } from "vitest";

const user = s.model({
  id: s.string().id(),
  name: s.string(),
  posts: s.toMany(() => post),
});
const post = s.model({
  id: s.string().id(),
  title: s.string(),
  ownerId: s.string(),
  deletedAt: s.dateTime().nullable(),
  author: s
    .toOne(() => user)
    .fields("ownerId")
    .references("id"),
});
const schema = { user, post };

type Row = Record<string, unknown>;
interface Loose {
  post: { findMany(args?: object): Promise<Row[]> };
  $extends(definition: unknown): Loose;
  $disconnect(): Promise<void>;
}

const opened: Loose[] = [];
afterEach(async () => {
  for (const client of opened.splice(0)) await client.$disconnect();
});

function base(): Loose {
  const client = createClient({
    schema,
    dataDir: ":memory:",
  }) as never as Loose;
  opened.push(client);
  return client;
}

/** The refusal applying one extension made of `parts` meets. */
function applying(...parts: unknown[]): unknown {
  try {
    base().$extends(Reflect.apply(extension, undefined, ["x", ...parts]));
  } catch (error) {
    return error;
  }
  throw new Error("expected $extends to refuse");
}

/** A refusal's message where it is the client's refusal; else nothing. */
const refusal = (error: unknown): string =>
  error instanceof ClientInitializationError ? error.message : "";

/** A part from a builder handed values its types refuse. */
const loose = (build: (value: never) => unknown, value: unknown): unknown =>
  Reflect.apply(build, undefined, [value]);

describe("a builder handed no function refuses at once", () => {
  test("call() and around() take a function of the call", () => {
    expect(() => loose(call, "handler")).toThrow(
      new TypeError("call() takes a function of the call")
    );
    expect(() => loose(around, {})).toThrow(
      new TypeError("around() takes a function of the call")
    );
  });

  test("an argument is declared with oneOf, accepts or bound: a bare Standard Schema is refused", () => {
    expect(() => loose(args, { tenant: 3 })).toThrow(
      'Argument "tenant" is declared with oneOf'
    );
    expect(() => loose(args, { tenant: { spec: null } })).toThrow(TypeError);
    // A callable Standard Schema (ArkType's types are functions) is one.
    const callable = Object.assign(() => undefined, {
      "~standard": {
        version: 1,
        vendor: "test",
        validate: (value: unknown) => ({ value }),
      },
    });
    // One spelling (D1): bare, it is refused with the word to write.
    expect(() => loose(args, { tenant: callable })).toThrow(
      new TypeError(
        'Argument "tenant" is declared with oneOf(...), accepts(schema) or bound(schema); write a Standard Schema as accepts(schema)'
      )
    );
    expect(() =>
      base().$extends(
        extension(
          "x",
          loose(args, { tenant: loose(accepts, callable) }) as never
        )
      )
    ).not.toThrow();
  });

  test("when(), unless() and provided() test an argument written arg(name)", () => {
    expect(() => Reflect.apply(when, undefined, ["tenant", "a", {}])).toThrow(
      new TypeError("when() tests an argument written arg(name)")
    );
    // `now` is the call's instant, not an argument.
    expect(() => Reflect.apply(unless, undefined, [now, "a", {}])).toThrow(
      new TypeError("unless() tests an argument written arg(name)")
    );
  });
});

describe("defaults: an entry's shape", () => {
  test("an entry is an object of defaults keys", () => {
    expect(refusal(applying(loose(defaults, { post: "newest" })))).toContain(
      "defaults.post: an entry is an object"
    );
    expect(
      refusal(applying(loose(defaults, { post: { sort: { title: "asc" } } })))
    ).toContain('defaults.post: "sort" is not a defaults key');
  });

  test("data is an object of fields", () => {
    expect(
      refusal(applying(loose(defaults, { post: { create: "stamp" } })))
    ).toContain("defaults.post: data is an object of fields");
  });

  test("fields is an object whose values are written omitted", () => {
    expect(
      refusal(applying(loose(defaults, { post: { fields: ["title"] } })))
    ).toContain("defaults.post: fields is an object");
    expect(
      refusal(applying(loose(defaults, { post: { fields: { title: true } } })))
    ).toContain("defaults.post: fields.title is written omitted");
  });

  test("a field of defaults takes omitted and no other word", () => {
    // Beside a rule part, a judging word reaches the refusal.
    expect(
      refusal(
        applying(
          loose(rule, { user: { root: {} } }),
          loose(defaults, { post: { fields: { title: check({}) } } })
        )
      )
    ).toContain("defaults.post: fields.title is written omitted");
  });

  test("omitted is a default, never a rule", () => {
    expect(
      refusal(
        applying(
          loose(rule, { post: { read: { fields: { title: omitted } } } })
        )
      )
    ).toContain("read.fields.title does not take omitted");
  });
});

describe("rule: an entry's keys and the words they take", () => {
  test("an entry given as a function is written lazy(() => entry)", () => {
    expect(
      refusal(applying(loose(rule, { post: () => ({ root: {} }) })))
    ).toContain("an entry given as a function is written lazy(() => entry)");
    expect(refusal(applying(loose(rule, { post: "mine" })))).toContain(
      "an entry is an object"
    );
  });

  test("a key outside the rule's is refused", () => {
    expect(
      refusal(applying(loose(rule, { post: { sort: { title: "asc" } } })))
    ).toContain('"sort" is not a rule key');
  });

  test("a where a write takes is written only(where), any other key with its word", () => {
    expect(
      refusal(
        applying(loose(rule, { post: { update: { where: { title: "a" } } } }))
      )
    ).toContain("update.where is written only(where)");
    expect(
      refusal(
        applying(loose(rule, { post: { create: { check: { title: "a" } } } }))
      )
    ).toContain("create.check is written with a word");
  });

  test("each word is refused where it does not belong", () => {
    expect(
      refusal(applying(loose(rule, { post: { create: { check: only({}) } } })))
    ).toContain("create.check does not take only()");
    expect(
      refusal(applying(loose(rule, { post: { update: { where: check({}) } } })))
    ).toContain("update.where does not take check()");
    expect(
      refusal(
        applying(
          loose(rule, { post: { read: { select: { $seen: gate({}) } } } })
        )
      )
    ).toContain("read.select.$seen does not take gate()");
    expect(
      refusal(
        applying(
          loose(rule, {
            post: { read: { fields: { title: facts({ a: {} }) } } },
          })
        )
      )
    ).toContain("read.fields.title does not take facts()");
    expect(
      refusal(applying(loose(rule, { post: { update: { check: keep({}) } } })))
    ).toContain("update.check does not take keep()");
    expect(
      refusal(
        applying(
          loose(rule, {
            post: { read: { fields: { title: lazy(() => ({})) } } },
          })
        )
      )
    ).toContain("read.fields.title does not take lazy()");
  });

  test("read.select holds one projection key", () => {
    expect(
      refusal(
        applying(
          loose(rule, {
            post: {
              read: {
                select: { $a: facts({ x: {} }), $b: facts({ y: {} }) },
              },
            },
          })
        )
      )
    ).toContain("read.select holds one projection key");
  });

  test("a field's write slot is an object", () => {
    expect(
      refusal(
        applying(loose(rule, { post: { update: { fields: { title: true } } } }))
      )
    ).toContain("update.fields.title is an object");
  });

  test("acyclic lists relations, and is judged with a check beside it", () => {
    expect(
      refusal(
        applying(
          loose(rule, {
            post: { acyclic: "author", create: { check: check({}) } },
          })
        )
      )
    ).toContain(
      "rule.post.acyclic: lists relations, or is a function returning them"
    );
    expect(
      refusal(applying(loose(rule, { post: { acyclic: ["author"] } })))
    ).toContain("acyclic needs a check() beside it");
  });

  test("a confinement states the model's own columns", () => {
    expect(
      refusal(
        applying(
          loose(rule, {
            post: { confine: within({ author: { is: { name: "Ann" } } }) },
          })
        )
      )
    ).toContain(
      'rule.post: confine names "author", which is not a scalar field'
    );
    // A confinement is written with its word, and the word only there.
    expect(
      refusal(applying(loose(rule, { post: { confine: { title: "a" } } })))
    ).toContain("rule.post: confine is written with a word");
    expect(
      refusal(
        applying(
          loose(rule, { post: { update: { where: within({ title: "a" }) } } })
        )
      )
    ).toContain("update.where does not take within()");
  });

  test("two rule parts of one extension do not both judge a model", () => {
    const judged = () =>
      loose(rule, { post: { create: { check: check({}) } } });
    expect(refusal(applying(judged(), judged()))).toContain(
      "two rule parts of one extension judge the model"
    );
    // An entry given lazily judges the model too.
    expect(
      refusal(
        applying(
          judged(),
          loose(rule, { post: lazy(() => ({ create: { check: check({}) } })) })
        )
      )
    ).toContain("two rule parts of one extension judge the model");
  });

  test("a test of an argument is a value or one filter test", () => {
    expect(
      refusal(
        applying(
          args({ tenant: oneOf("a", "b") }),
          loose(rule, {
            post: {
              read: { where: when(arg("tenant"), { near: "a" } as never, {}) },
            },
          })
        )
      )
    ).toContain(
      "a test is a value or exactly one of exists, equals, in, has, hasSome"
    );
  });
});

describe("keep(): what a delete writes instead", () => {
  const kept = (data: unknown, ...more: unknown[]) =>
    applying(
      ...more,
      loose(rule, { post: { delete: { instead: keep(data) } } })
    );

  test("keep() takes the data the row is updated with", () => {
    expect(refusal(kept("deleted"))).toContain(
      "keep() takes the data the row is updated with"
    );
    // provided() is a filter of rows, not a condition on what keep() writes.
    expect(
      refusal(
        kept(
          provided(arg("trash"), "keep", { deletedAt: now }),
          args({ trash: oneOf("keep", "remove") })
        )
      )
    ).toContain("keep() takes the data the row is updated with");
  });

  test("a keep()'s when takes a value or one known test", () => {
    expect(
      refusal(
        kept(
          // An untyped author's test: the types refuse it where they are read.
          when(arg("trash"), { near: "keep" } as never, { deletedAt: now }),
          args({ trash: oneOf("keep", "remove") })
        )
      )
    ).toContain(
      "a test is a value or exactly one of exists, equals, in, has, hasSome"
    );
  });

  test("keep() writes constants and now, now in one field", () => {
    expect(
      refusal(
        kept(
          { deletedAt: arg("at") },
          args({
            at: accepts({
              "~standard": {
                version: 1,
                vendor: "t",
                validate: (value: unknown) => ({ value }),
              },
            }),
          })
        )
      )
    ).toContain("keep() writes constants, and now in one field");
    expect(refusal(kept({ deletedAt: now, title: now }))).toContain(
      "keep() writes constants, and now in one field"
    );
  });

  test("a keep()'s when or unless is its own test, whatever values its argument takes, one per model", async () => {
    const client = base();
    await syncLiveSchema(client as never);
    const db = client.$extends(
      extension(
        "x",
        args({ trash: oneOf("keep", "remove", "purge").default("keep") }),
        loose(rule, {
          post: {
            delete: {
              instead: keep(when(arg("trash"), "keep", { deletedAt: now })),
            },
          },
          user: {
            delete: {
              instead: keep(unless(arg("trash"), "purge", { name: "gone" })),
            },
          },
        }) as never
      )
    ) as never as {
      user: {
        create(args: object): Promise<Row>;
        delete(args: object): Promise<Row>;
      };
      post: {
        create(args: object): Promise<Row>;
        delete(args: object): Promise<Row>;
      };
    };
    const raw = client as never as {
      user: { findMany(args?: object): Promise<Row[]> };
      post: { findMany(args?: object): Promise<Row[]> };
    };
    await db.user.create({ data: { id: "u1", name: "ann" } });
    await db.user.create({ data: { id: "u2", name: "bob" } });
    for (const id of ["p1", "p2", "p3"])
      await db.post.create({ data: { id, title: id, ownerId: "u1" } });
    // `when(…, "keep", …)`: kept at its default, removed for both others.
    await db.post.delete({ where: { id: "p1" } });
    await db.post.delete({ where: { id: "p2" }, trash: "remove" });
    await db.post.delete({ where: { id: "p3" }, trash: "purge" });
    // `unless(…, "purge", …)` on the user: kept unless "purge".
    await db.user.delete({ where: { id: "u2" }, trash: "remove" });
    const posts = await raw.post.findMany({});
    expect(posts.map((row) => row.id)).toEqual(["p1"]);
    expect(posts[0]!.deletedAt).toBeInstanceOf(Date);
    expect(await raw.user.findMany({})).toEqual([
      { id: "u1", name: "ann" },
      { id: "u2", name: "gone" },
    ]);
  });
});

describe("an entry given lazily is checked where it is first read", () => {
  async function firstRead(entry: () => unknown): Promise<unknown> {
    const client = base();
    await syncLiveSchema(client as never);
    const extended = client.$extends(
      extension("x", loose(rule, { post: lazy(entry) }) as never)
    );
    return extended.post.findMany({}).then(
      () => undefined,
      (error: unknown) => error
    );
  }

  test("it holds no confine", async () => {
    expect(
      refusal(await firstRead(() => ({ confine: within({ title: "a" }) })))
    ).toContain("a lazy entry does not take within()");
  });

  test("it holds no keep(), and no lazy() of its own", async () => {
    expect(
      refusal(
        await firstRead(() => ({
          delete: { instead: keep({ deletedAt: now }) },
        }))
      )
    ).toContain("a lazy entry does not take keep()");
    expect(refusal(await firstRead(() => lazy(() => ({}))))).toContain(
      "the entry does not take lazy()"
    );
  });

  test("an extension declaring the reserved argument 'named' is refused", () => {
    expect(refusal(applying(args({ named: oneOf("a", "b") })))).toContain(
      'declares argument "named", which VibORM reserves'
    );
  });
});
