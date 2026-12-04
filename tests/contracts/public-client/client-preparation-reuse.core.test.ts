import { sharedAdapterFor } from "@adapters/adapter-internals";
import type { DatabaseAdapter } from "@adapters/database-adapter";
import { PostgresAdapter } from "@adapters/databases/postgres/postgres-adapter";
import { SQLiteAdapter } from "@adapters/databases/sqlite/sqlite-adapter";
import { createClient } from "@client/client";
import { type Dialect, Driver } from "@drivers";
import { SQLite3Driver } from "@drivers/sqlite3";
import { ClientInitializationError } from "@errors";
import { s } from "@schema";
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
});
