import {
  assembleAdapterSelect,
  getAdapterInternals,
  sharedAdapterFor,
} from "@adapters/adapter-internals";
import type { DatabaseAdapter } from "@adapters/database-adapter";
import { PostgresAdapter } from "@adapters/databases/postgres/postgres-adapter";
import { SQLiteAdapter } from "@adapters/databases/sqlite/sqlite-adapter";
import { createClient } from "@client/client";
import { type Dialect, Driver } from "@drivers";
import { SQLite3Driver } from "@drivers/sqlite3";
import { ClientInitializationError } from "@errors";
import { s } from "@schema";
import { sql } from "@sql";
import { softDelete } from "@src/soft-delete";
import { describe, expect, test } from "vitest";

class AdapterDriver extends Driver<null, null> {
  readonly adapter: DatabaseAdapter;

  constructor(adapter: DatabaseAdapter, dialect: Dialect = "postgresql") {
    super(dialect, "preparation-reuse-proof");
    this.adapter = adapter;
  }

  protected async initClient() {
    return null;
  }

  protected async closeClient() {
    return undefined;
  }

  protected async execute<T>() {
    return { rows: [] as T[], rowCount: 0 };
  }

  protected async executeRaw<T>() {
    return { rows: [] as T[], rowCount: 0 };
  }

  protected async transaction<T>(
    _client: null,
    run: (client: null) => Promise<T>
  ): Promise<T> {
    return run(null);
  }
}

const DUPLICATE_TABLE_PATTERN = /M004|user/;
const JUNCTION_REFUSAL_PATTERN = /junction/;

describe("client preparation reuse and adapter sharing", () => {
  test("fresh schema literals reuse preparation yet re-validate when models change", () => {
    const user = s.model({
      id: s.int().id(),
      name: s.string(),
      posts: s.toMany(() => post),
    });
    const post = s.model({
      id: s.int().id(),
      authorId: s.int(),
      author: s
        .toOne(() => user)
        .fields("authorId")
        .references("id"),
    });
    const duplicate = s.model({ id: s.int().id() }).map("user");

    const first = createClient({
      schema: { user, post },
      driver: new SQLite3Driver(),
    });
    const second = createClient({
      schema: { user, post },
      driver: new SQLite3Driver(),
    });

    expect(first.post.findMany().buildStatement()?.toStatement("?")).toBe(
      second.post.findMany().buildStatement()?.toStatement("?")
    );

    // Adding a conflicting model to a fresh literal with the same first model
    // must NOT blindly reuse the previous preparation.
    expect(() =>
      createClient({
        schema: { user, post, duplicate },
        driver: new SQLite3Driver(),
      })
    ).toThrow(DUPLICATE_TABLE_PATTERN);
  });

  test("memoized GeoPoint check still refuses on a subsequent non-PostGIS client", () => {
    const place = s.model({
      id: s.string().id(),
      location: s.point(),
    });
    const schema = { place };

    // First client supports PostGIS, so geoPointField is not scanned yet.
    expect(() =>
      createClient({
        schema,
        driver: new AdapterDriver(new PostgresAdapter("public", true)),
      })
    ).not.toThrow();

    // Warm reuse on a non-PostGIS adapter scans and refuses.
    expect(() =>
      createClient({
        schema,
        driver: new AdapterDriver(new PostgresAdapter("public", false)),
      })
    ).toThrow(ClientInitializationError);

    // Subsequent warm reuse on a non-PostGIS adapter still refuses from memo.
    expect(() =>
      createClient({
        schema: { ...schema },
        driver: new AdapterDriver(new PostgresAdapter("public", false)),
      })
    ).toThrow(ClientInitializationError);
  });

  test("SQLiteAdapter canonical sharing groups identical stock profiles and isolates mutations", () => {
    const a = new SQLiteAdapter({ temporaryObjects: false });
    const b = new SQLiteAdapter({ temporaryObjects: false });
    const c = new SQLiteAdapter({ temporaryObjects: true });
    const d = new SQLiteAdapter({
      temporaryObjects: false,
      deepExpressions: false,
    });

    expect(sharedAdapterFor(a)).toBe(sharedAdapterFor(b));
    expect(sharedAdapterFor(a)).not.toBe(sharedAdapterFor(c));
    expect(sharedAdapterFor(a)).not.toBe(sharedAdapterFor(d));

    // Mutating capabilities opts the instance out without affecting siblings.
    a.capabilities.supportsReturning = false;
    expect(sharedAdapterFor(a)).toBe(a);
    expect(sharedAdapterFor(b)).not.toBe(a);

    // Mutating result.parseField or installing a getter opts out without invoking the getter.
    const e = new SQLiteAdapter({ temporaryObjects: false });
    let getterCalls = 0;
    Object.defineProperty(e.result, "parseField", {
      configurable: true,
      get() {
        getterCalls++;
        return undefined;
      },
    });
    expect(sharedAdapterFor(e)).toBe(e);
    expect(getterCalls).toBe(0);
  });

  test("softDelete still refuses a declared junction model across repeated applications", () => {
    const user = s.model({
      id: s.string().id(),
      deletedAt: s.dateTime().nullable(),
      roles: s.toMany(() => role).through(() => userRole),
    });
    const role = s.model({
      id: s.string().id(),
      users: s.toMany(() => user),
    });
    const userRole = s
      .model({
        userId: s.string(),
        roleId: s.string(),
        deletedAt: s.dateTime().nullable(),
        user: s
          .toOne(() => user)
          .fields("userId")
          .references("id"),
        role: s
          .toOne(() => role)
          .fields("roleId")
          .references("id"),
      })
      .id(["userId", "roleId"]);

    const schema = { user, role, userRole };
    const base = createClient({ schema, driver: new SQLite3Driver() });

    expect(() =>
      base.$extends(
        softDelete({ models: { user: { deletedAt: "deletedAt" } } })
      )
    ).not.toThrow();

    expect(() =>
      base.$extends(
        softDelete({ models: { userRole: { deletedAt: "deletedAt" } } })
      )
    ).toThrow(JUNCTION_REFUSAL_PATTERN);
  });

  test("adapter method-group overrides stay isolated per instance on PG and SQLite", () => {
    const pg1 = new PostgresAdapter();
    const pg2 = new PostgresAdapter();
    pg1.identifiers.table = (name) => sql.raw(`"custom"."${name}"`);
    pg1.literals.true = () => sql.raw("1=1");
    pg1.json.extract = (col) => sql`CUSTOM(${col})`;

    expect(pg1.identifiers.table("user").toStatement()).toBe('"custom"."user"');
    expect(pg2.identifiers.table("user").toStatement()).toBe('"public"."user"');
    expect(pg2.literals.true().toStatement()).toBe("TRUE");
    expect(pg2.json.extract(sql.raw("c"), ["a"]).toStatement()).toContain(
      "::jsonb#>"
    );

    const sq1 = new SQLiteAdapter();
    const sq2 = new SQLiteAdapter();
    sq1.identifiers.escape = (name) => sql.raw(`[${name}]`);
    sq1.literals.true = () => sql.raw("TRUE");
    sq1.json.extract = (col) => sql`CUSTOM(${col})`;

    expect(sq1.identifiers.escape("user").toStatement()).toBe("[user]");
    expect(sq2.identifiers.escape("user").toStatement()).toBe('"user"');
    expect(sq2.literals.true().toStatement()).toBe("1");
    expect(sq2.json.extract(sql.raw("c"), ["a"]).toStatement()).toContain("->");
  });

  test("mutating an original schema object does not corrupt a client built from a shallow copy", () => {
    const user = s.model({
      id: s.int().id(),
      posts: s.toMany(() => post),
    });
    const post = s.model({
      id: s.int().id(),
      authorId: s.int(),
      author: s
        .toOne(() => user)
        .fields("authorId")
        .references("id"),
    });
    const schema1 = { user, post };
    const client1 = createClient({
      schema: schema1,
      driver: new SQLite3Driver(),
    });
    const client2 = createClient({
      schema: { ...schema1 },
      driver: new SQLite3Driver(),
    });

    Reflect.deleteProperty(schema1, "post");

    expect(client1.$schema).toBe(schema1);
    expect(
      client2.post
        .findMany({ include: { author: true } })
        .buildStatement()
        ?.toStatement("?")
    ).toContain('"post"');
    expect(client2.post.$sql.table().toStatement()).toBe('"post"');
  });

  test("SQLiteAdapter opts out of canonical sharing on any operator/group override or subclass", () => {
    const stock = new SQLiteAdapter();
    const mutated = new SQLiteAdapter();
    expect(sharedAdapterFor(mutated)).toBe(sharedAdapterFor(stock));

    mutated.operators.exactTextEq = (col, val) => sql`${col} = ${val}`;
    expect(sharedAdapterFor(mutated)).toBe(mutated);

    const customLastId = new SQLiteAdapter();
    customLastId.lastInsertId = () => sql.raw("custom_id()");
    expect(sharedAdapterFor(customLastId)).toBe(customLastId);

    class CustomSQLiteAdapter extends SQLiteAdapter {}
    const sub = new CustomSQLiteAdapter();
    expect(sharedAdapterFor(sub)).toBe(sub);
  });

  test("composite adapter helpers dispatch through instance overrides on PG and SQLite", () => {
    const pg = new PostgresAdapter();
    pg.operators.in = (col, vals) => sql`CUSTOM_IN(${col}, ${vals})`;
    pg.expressions.caseSensitiveText = (expr) => sql`CS(${expr})`;
    pg.json.extract = (col) => sql`EX(${col})`;
    pg.identifiers.escape = (name) => sql.raw(`«${name}»`);

    expect(
      pg.operators.exactTextIn(sql.raw("c"), sql.raw("(1)")).toStatement()
    ).toBe("CUSTOM_IN(CS(c), (1))");
    expect(pg.expressions.caseFold(sql.raw("c")).toStatement()).toBe(
      "LOWER(CS(c))"
    );
    expect(pg.json.stringAtPath(sql.raw("c"), ["k"]).toStatement()).toContain(
      "jsonb_typeof(EX(c))"
    );
    expect(
      assembleAdapterSelect(pg, {
        columns: sql.raw("a"),
        from: sql.raw("t"),
        distinct: sql.raw("a"),
        distinctColumnAliases: ["a"],
        orderBy: sql.raw("a ASC"),
      }).toStatement()
    ).toContain("«a»");

    const sq = new SQLiteAdapter();
    sq.json.extract = (col) => sql`SQ_EX(${col})`;
    sq.identifiers.escape = (name) => sql.raw(`«${name}»`);
    sq.lastInsertId = () => sql.raw("custom_rowid()");

    expect(sq.json.stringAtPath(sql.raw("c"), ["k"]).toStatement()).toContain(
      "json_type(SQ_EX(c))"
    );
    expect(
      assembleAdapterSelect(sq, {
        columns: sql.raw("a"),
        from: sql.raw("t"),
        distinct: sql.raw("a"),
        distinctColumnAliases: ["a"],
      }).toStatement()
    ).toContain("«a»");
    expect(
      getAdapterInternals(sq)
        .batchRefs.storeLastInsertId?.("b", "k")
        .toStatement()
    ).toContain("custom_rowid()");
  });
});
