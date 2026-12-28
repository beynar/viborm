import { empty, isSql, join, raw, Sql, sql } from "@src/index";
import { derivedIdentifierName } from "@src/sql/derived-identifier";

const DERIVED_ASCII_RE = /^[a-z_]+_[0-9a-f]{8}$/;
const DERIVED_SUFFIX_RE = /_[0-9a-f]{8}$/;

describe("SQL fragment contracts", () => {
  test("rejects malformed string and value cardinalities", () => {
    expect(() => new Sql([], [])).toThrowError("Expected at least 1 string");
    expect(() => new Sql(["SELECT ", " WHERE ", ""], [1])).toThrowError(
      "Expected 3 strings to have 2 values"
    );
  });

  test("flattens nested fragments lazily and caches both projections", () => {
    const predicate = sql`name = ${"Ada"}`;
    const query = sql`SELECT * FROM users WHERE ${predicate} AND active = ${true}`;

    expect(query.values).toEqual(["Ada", true]);
    expect(query.values).toBe(query.values);
    expect(query.strings).toEqual([
      "SELECT * FROM users WHERE name = ",
      " AND active = ",
      "",
    ]);

    const stringsFirst = sql`SELECT ${1}`;
    expect(stringsFirst.strings).toEqual(["SELECT ", ""]);
    expect(stringsFirst.strings).toBe(stringsFirst.strings);
    expect(stringsFirst.values).toEqual([1]);
  });

  test("composes a child whose flat representation is already canonical", () => {
    const child = sql`name = ${"Ada"}`;
    expect(child.toStatement("$n")).toBe("name = $1");

    const query = sql`SELECT * FROM users WHERE ${child} AND active = ${true}`;

    expect(query.toStatement("$n")).toBe(
      "SELECT * FROM users WHERE name = $1 AND active = $2"
    );
    expect(query.values).toEqual(["Ada", true]);
    expect(child.toStatement("?")).toBe("name = ?");
  });

  test("renders and caches every placeholder convention", () => {
    const query = sql`a = ${1} AND b = ${2}`;

    expect(query.toStatement("$n")).toBe("a = $1 AND b = $2");
    expect(query.toStatement("$n")).toBe("a = $1 AND b = $2");
    expect(query.toStatement(":n")).toBe("a = :1 AND b = :2");
    expect(query.toStatement(":n")).toBe("a = :1 AND b = :2");
    expect(query.toStatement()).toBe("a = ? AND b = ?");
    expect(query.toStatement()).toBe("a = ? AND b = ?");

    const wide = sql`VALUES (${1}, ${2}, ${3}, ${4}, ${5}, ${6}, ${7}, ${8}, ${9})`;
    expect(wide.toStatement("$n")).toBe(
      "VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)"
    );
    expect(wide.toStatement(":n")).toBe(
      "VALUES (:1, :2, :3, :4, :5, :6, :7, :8, :9)"
    );
    expect(wide.toStatement()).toBe("VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
  });

  test("shares a placeholder-free statement across every convention", () => {
    const statement = raw("SELECT 1");

    expect(statement.toStatement()).toBe("SELECT 1");
    expect(statement.toStatement("$n")).toBe("SELECT 1");
    expect(statement.toStatement(":n")).toBe("SELECT 1");
  });

  test("raw tagged templates refuse interpolations instead of silently splicing", () => {
    // @ts-expect-error Raw templates cannot interpolate even trusted values.
    expect(() => raw`ORDER BY ${"name"} ${"DESC"}`).toThrow(
      "cannot interpolate"
    );
    expect(raw`ORDER BY name DESC`.strings).toEqual(["ORDER BY name DESC"]);
    expect(raw("ORDER BY name DESC").values).toEqual([]);
    expect(sql.raw).toBe(raw);
  });

  test("joins bound values and nested fragments", () => {
    const defaultJoin = join([1, 2]);
    expect(defaultJoin.toStatement()).toBe("?,?");
    expect(defaultJoin.values).toEqual([1, 2]);

    const fragment = sql.join(
      [1, sql`COALESCE(${2}, ${3})`, 4],
      ", ",
      "(",
      ")"
    );
    expect(fragment.toStatement("$n")).toBe("($1, COALESCE($2, $3), $4)");
    expect(fragment.values).toEqual([1, 2, 3, 4]);
  });

  test("returns prefix and suffix for an empty join", () => {
    const fragment = join([], ", ", "(", ")");

    expect(fragment.toStatement()).toBe("()");
    expect(fragment.values).toEqual([]);
  });

  test("exposes only the supported helpers on the callable tag", () => {
    expect(sql.raw).toBe(raw);
    expect(sql.empty).toBe(empty);
    expect(sql.join).toBe(join);
    expect(sql`SELECT ${1}`).toBeInstanceOf(Sql);
  });

  test("recognizes local and structurally compatible SQL fragments", () => {
    expect(isSql(sql`SELECT ${1}`)).toBe(true);
    expect(isSql({ strings: ["SELECT ", ""], values: [1] })).toBe(false);
    expect(
      isSql({
        strings: ["SELECT ", ""],
        values: [1],
        toStatement: () => "SELECT ?",
      })
    ).toBe(true);

    expect(isSql(null)).toBe(false);
    expect(isSql(1)).toBe(false);
    expect(isSql({})).toBe(false);
    expect(isSql({ strings: [] })).toBe(false);
    expect(isSql({ strings: "SELECT 1", values: [] })).toBe(false);
    expect(isSql({ strings: ["SELECT 1"], values: "not-an-array" })).toBe(
      false
    );
  });

  test("recognizes a local fragment without reading its projections", () => {
    class ProjectionTrapSql extends Sql {
      override get strings(): never {
        throw new Error("strings projection was read");
      }

      override get values(): never {
        throw new Error("values projection was read");
      }
    }

    expect(isSql(new ProjectionTrapSql(["SELECT 1"], []))).toBe(true);
  });

  test("bounds derived identifiers to 63 UTF-8 bytes with a deterministic hash suffix", () => {
    expect(derivedIdentifierName("short_index_name")).toBe("short_index_name");
    const exact63 = "a".repeat(63);
    expect(derivedIdentifierName(exact63)).toBe(exact63);

    const longAscii =
      "organization_project_membership_association_history_organization_fkey";
    const bounded = derivedIdentifierName(longAscii);
    expect(Buffer.byteLength(bounded, "utf8")).toBe(63);
    expect(bounded).toMatch(DERIVED_ASCII_RE);
    expect(derivedIdentifierName(longAscii)).toBe(bounded);

    const longUtf8 = "é".repeat(40);
    const boundedUtf8 = derivedIdentifierName(longUtf8);
    expect(Buffer.byteLength(boundedUtf8, "utf8")).toBeLessThanOrEqual(63);
    expect(boundedUtf8).toMatch(DERIVED_SUFFIX_RE);
  });

  test("splits runs around opaque fragments with peekRuns and traverses trees with each", () => {
    const opaqueChild = sql`secret = ${"tok"}`;
    const nested = sql`a = ${1} AND ${opaqueChild} AND ${sql`b = ${2}`}`;

    const { runs, values } = Sql.peekRuns(
      nested,
      (fragment) => fragment === opaqueChild
    );
    expect(values).toEqual([1, "tok", 2]);
    expect(
      runs.some((run) => run.opaque && run.text.includes("secret = "))
    ).toBe(true);
    expect(runs.some((run) => !run.opaque && run.text.includes("a = "))).toBe(
      true
    );

    const visited: Sql[] = [];
    Sql.each(nested, (node) => visited.push(node));
    expect(visited).toHaveLength(3);
    expect(visited[0]).toBe(nested);
    expect(visited).toContain(opaqueChild);
  });

  test("refuses circular unflattened Sql fragments while allowing shared DAG reuse", () => {
    const shared = sql`x = ${1}`;
    const dag = sql`${shared} AND ${shared}`;
    expect(Sql.peek(dag)).toEqual({
      strings: ["x = ", " AND x = ", ""],
      values: [1, 1],
    });

    const rawValues: unknown[] = [null];
    const cyclic = new Sql(["", ""], rawValues);
    rawValues[0] = cyclic;
    expect(() => Sql.peek(cyclic)).toThrow(RangeError);
  });
});

describe("coverage low value", () => {
  test("pins incidental callable-function metadata", () => {
    expect(sql.name).toBe("sql");
    expect(sql.length).toBe(1);
    expect(typeof sql.toString()).toBe("string");
  });
});
