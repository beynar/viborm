import {
  MySQLAdapter as ExportedMySQLAdapter,
  PostgresAdapter as ExportedPostgresAdapter,
  SQLiteAdapter as ExportedSQLiteAdapter,
  mysqlAdapter,
  postgresAdapter,
  sqliteAdapter,
} from "@adapters";
import type { DatabaseAdapter } from "@adapters/database-adapter";
import { MySQLAdapter } from "@adapters/databases/mysql/mysql-adapter";
import { PostgresAdapter } from "@adapters/databases/postgres/postgres-adapter";
import { SQLiteAdapter } from "@adapters/databases/sqlite/sqlite-adapter";
import { createNumericSetOperations } from "@adapters/shared/standard-sql";
import { Sql, sql } from "@sql";
import { recursiveTermCounts } from "@tests/fixtures/sql-shape";

const decimal = { precision: 6, scale: 2 };
const INSERT_STATEMENT = /^INSERT\s+INTO/;

const adapters: { name: string; adapter: DatabaseAdapter }[] = [
  { name: "postgres", adapter: new PostgresAdapter() },
  { name: "mysql", adapter: new MySQLAdapter() },
  { name: "sqlite", adapter: new SQLiteAdapter() },
];

function expectSql(
  fragment: Sql,
  statement: string,
  values: readonly unknown[] = []
): void {
  // biome-ignore lint/suspicious/noMisplacedAssertion: This assertion helper is called only inside Vitest tests.
  expect(fragment.toStatement()).toBe(statement);
  // biome-ignore lint/suspicious/noMisplacedAssertion: This assertion helper is called only inside Vitest tests.
  expect(fragment.values).toEqual(values);
}

function expectComposable(fragments: Sql[]): void {
  for (const fragment of fragments) {
    // biome-ignore lint/suspicious/noMisplacedAssertion: This assertion helper is called only inside Vitest tests.
    expect(fragment).toBeInstanceOf(Sql);
    // biome-ignore lint/suspicious/noMisplacedAssertion: This assertion helper is called only inside Vitest tests.
    expect(fragment.toStatement().length).toBeGreaterThan(0);
    // biome-ignore lint/suspicious/noMisplacedAssertion: This assertion helper is called only inside Vitest tests.
    expect(Array.isArray(fragment.values)).toBe(true);
  }
}

describe("adapter public surface", () => {
  test("reexports each canonical dialect constructor and instance", () => {
    expect(ExportedMySQLAdapter).toBe(MySQLAdapter);
    expect(ExportedPostgresAdapter).toBe(PostgresAdapter);
    expect(ExportedSQLiteAdapter).toBe(SQLiteAdapter);
    expect(mysqlAdapter).toBeInstanceOf(MySQLAdapter);
    expect(postgresAdapter).toBeInstanceOf(PostgresAdapter);
    expect(sqliteAdapter).toBeInstanceOf(SQLiteAdapter);
  });
});

describe("shared adapter SQL vocabulary", () => {
  for (const { name, adapter } of adapters) {
    describe(name, () => {
      test("comparison, membership, range, and existence operators compose parameters", () => {
        const left = sql.raw`left_col`;
        const right = sql`${7}`;
        const values = sql`(${1}, ${2})`;

        expectSql(adapter.operators.eq(left, right), "left_col = ?", [7]);
        expectSql(adapter.operators.neq(left, right), "left_col <> ?", [7]);
        expectSql(adapter.operators.lt(left, right), "left_col < ?", [7]);
        expectSql(adapter.operators.lte(left, right), "left_col <= ?", [7]);
        expectSql(adapter.operators.gt(left, right), "left_col > ?", [7]);
        expectSql(adapter.operators.gte(left, right), "left_col >= ?", [7]);
        expectSql(
          adapter.operators.in(left, values),
          "left_col IN (?, ?)",
          [1, 2]
        );
        expectSql(
          adapter.operators.notIn(left, values),
          "left_col NOT IN (?, ?)",
          [1, 2]
        );
        expectSql(adapter.operators.isNull(left), "left_col IS NULL");
        expectSql(adapter.operators.isNotNull(left), "left_col IS NOT NULL");
        expectSql(
          adapter.operators.between(left, sql`${1}`, sql`${9}`),
          "left_col BETWEEN ? AND ?",
          [1, 9]
        );
        expectSql(
          adapter.operators.notBetween(left, sql`${1}`, sql`${9}`),
          "left_col NOT BETWEEN ? AND ?",
          [1, 9]
        );
        expectSql(
          adapter.operators.exists(sql`SELECT ${1}`),
          "EXISTS (SELECT ?)",
          [1]
        );
        expectSql(
          adapter.operators.notExists(sql`SELECT ${1}`),
          "NOT EXISTS (SELECT ?)",
          [1]
        );
      });

      test("logical operators own their empty, singleton, and plural cases", () => {
        const one = sql`a = ${1}`;
        const two = sql`b = ${2}`;

        expect(adapter.operators.and().toStatement()).toBe(
          name === "sqlite" ? "1" : "TRUE"
        );
        expect(adapter.operators.or().toStatement()).toBe(
          name === "sqlite" ? "0" : "FALSE"
        );
        expect(adapter.operators.and(one)).toBe(one);
        expect(adapter.operators.or(one)).toBe(one);
        expectSql(adapter.operators.and(one, two), "(a = ? AND b = ?)", [1, 2]);
        expectSql(adapter.operators.or(one, two), "(a = ? OR b = ?)", [1, 2]);
        expectSql(adapter.operators.not(one), "NOT (a = ?)", [1]);
      });

      test("portable expressions and aggregates preserve their operands", () => {
        const left = sql`${2}`;
        const right = sql`${3}`;

        expectSql(adapter.expressions.caseWhen([], left), "?", [2]);
        expectSql(
          adapter.expressions.caseWhen(
            [{ when: sql`flag = ${true}`, then: left }],
            right
          ),
          "CASE WHEN flag = ? THEN ? ELSE ? END",
          [true, 2, 3]
        );
        expectSql(adapter.expressions.add(left, right), "(? + ?)", [2, 3]);
        expectSql(adapter.expressions.subtract(left, right), "(? - ?)", [2, 3]);
        expectSql(adapter.expressions.multiply(left, right), "(? * ?)", [2, 3]);
        expectSql(adapter.expressions.divide(left, right), "(? / ?)", [2, 3]);
        // The integer quotient is the one arithmetic spelling `/` cannot carry
        // portably: it must truncate toward zero, which each dialect states in
        // its own way (the same fact `set.divide`'s `target.integer` carries).
        expectSql(
          adapter.expressions.integerDivide(left, right),
          name === "mysql"
            ? "TRUNCATE(? / ?, 0)"
            : name === "sqlite"
              ? "(? / CAST(? AS INTEGER))"
              : "(? / ?)",
          [2, 3]
        );
        expectSql(adapter.expressions.upper(left), "UPPER(?)", [2]);
        expectSql(adapter.expressions.lower(left), "LOWER(?)", [2]);
        expectSql(
          adapter.expressions.coalesce(left, right),
          "COALESCE(?, ?)",
          [2, 3]
        );

        expectSql(adapter.aggregates.count(), "COUNT(*)");
        expectSql(adapter.aggregates.count(left), "COUNT(?)", [2]);
        expectSql(
          adapter.aggregates.countDistinct(left),
          "COUNT(DISTINCT ?)",
          [2]
        );
        expectSql(adapter.aggregates.sum(left), "SUM(?)", [2]);
        expectSql(adapter.aggregates.avg(left), "AVG(?)", [2]);
        expectSql(adapter.aggregates.min(left), "MIN(?)", [2]);
        expectSql(adapter.aggregates.max(left), "MAX(?)", [2]);
      });

      test("clauses, relation filters, subqueries, and set operations remain fragments", () => {
        const columns = sql.raw`id, name`;
        const table = sql.raw`users`;
        const predicate = sql`id = ${1}`;

        expectSql(adapter.clauses.select(columns), "SELECT id, name");
        expectSql(
          adapter.clauses.selectDistinct(columns),
          "SELECT DISTINCT id, name"
        );
        expectSql(adapter.clauses.from(table), "FROM users");
        expectSql(adapter.clauses.where(predicate), "WHERE id = ?", [1]);
        expectSql(adapter.clauses.orderBy(columns), "ORDER BY id, name");
        expectComposable([
          adapter.clauses.limit(sql`${3}`),
          adapter.clauses.offset(sql`${4}`),
        ]);
        expectSql(adapter.clauses.groupBy(columns), "GROUP BY id, name");
        expectSql(adapter.clauses.having(predicate), "HAVING id = ?", [1]);

        const subquery = sql`SELECT ${1}`;
        expectSql(adapter.filters.some(subquery), "EXISTS (SELECT ?)", [1]);
        expectSql(adapter.filters.none(subquery), "NOT EXISTS (SELECT ?)", [1]);
        expectSql(adapter.subqueries.scalar(subquery), "(SELECT ?)", [1]);
        expect(adapter.subqueries.correlate(subquery, "q").values).toEqual([1]);
        expectSql(
          adapter.subqueries.existsCheck(table, predicate),
          "SELECT 1 FROM users WHERE id = ?",
          [1]
        );

        expectSql(
          adapter.setOperations.union(sql`SELECT ${1}`, sql`SELECT ${2}`),
          "SELECT ? UNION SELECT ?",
          [1, 2]
        );
        expectSql(
          adapter.setOperations.unionAll(sql`SELECT ${1}`, sql`SELECT ${2}`),
          "SELECT ? UNION ALL SELECT ?",
          [1, 2]
        );
        expectSql(
          adapter.setOperations.intersect(sql`SELECT ${1}`, sql`SELECT ${2}`),
          "SELECT ? INTERSECT SELECT ?",
          [1, 2]
        );
        expectSql(
          adapter.setOperations.except(sql`SELECT ${1}`, sql`SELECT ${2}`),
          "SELECT ? EXCEPT SELECT ?",
          [1, 2]
        );
      });

      test("CTEs preserve names, union choice, and bound values", () => {
        const ordinary = adapter.cte.with([
          { name: "first", query: sql`SELECT ${1}` },
          { name: "second", query: sql`SELECT ${2}` },
        ]);
        expect(ordinary.toStatement()).toContain("WITH");
        expect(ordinary.values).toEqual([1, 2]);

        const all = adapter.cte.recursive(
          "tree",
          sql`SELECT ${1}`,
          sql`SELECT ${2}`
        );
        const distinct = adapter.cte.recursive(
          "tree",
          sql`SELECT ${1}`,
          sql`SELECT ${2}`,
          "distinct"
        );
        expect(all.toStatement()).toContain("UNION ALL");
        expect(distinct.toStatement()).toContain("UNION\n");
        expect(all.values).toEqual([1, 2]);
        expect(distinct.values).toEqual([1, 2]);
        // One non-recursive and one recursive term: PlanetScale's Neki cannot
        // resolve the CTE from the recursive member of a third.
        expect(
          [all, distinct].flatMap((cte) =>
            recursiveTermCounts(`${cte.toStatement()} SELECT 1`)
          )
        ).toEqual([2, 2]);
      });

      test("a column without a table alias remains one quoted identifier", () => {
        expect(adapter.identifiers.column("", "field").toStatement()).toBe(
          name === "mysql" ? "`field`" : '"field"'
        );
      });

      test("a column and a table are one kept fragment per pair of names, up to a bound", () => {
        const quoted = (text: string) =>
          name === "mysql" ? `\`${text}\`` : `"${text}"`;
        const { identifiers } = adapter;
        const column = identifiers.column("kept_alias", "kept_field");
        expect(column.toStatement()).toBe(
          `${quoted("kept_alias")}.${quoted("kept_field")}`
        );
        expect(identifiers.column("kept_alias", "kept_field")).toBe(column);
        // Another alias or another field is another fragment.
        expect(identifiers.column("kept_other", "kept_field")).not.toBe(column);
        expect(identifiers.column("kept_alias", "kept_else")).not.toBe(column);
        // A table with its alias is kept the same way, and without one.
        const table = identifiers.table("kept_table", "kept_alias");
        expect(table.toStatement()).toContain(
          `${quoted("kept_table")} AS ${quoted("kept_alias")}`
        );
        expect(identifiers.table("kept_table", "kept_alias")).toBe(table);
        const bare = identifiers.table("kept_table");
        expect(bare).not.toBe(table);
        expect(identifiers.table("kept_table")).toBe(bare);
        // A column and a table of the same two names are two fragments.
        expect(identifiers.column("kept_table", "kept_alias")).not.toBe(table);
        // Past the bound a reference is made anew, with the same text: the
        // names a process may meet are not bounded, what it keeps is.
        for (let index = 0; index < 5000; index++)
          identifiers.column("kept_filler", `f${index}`);
        const late = identifiers.column("kept_late", "kept_field");
        expect(identifiers.column("kept_late", "kept_field")).not.toBe(late);
        expect(late.toStatement()).toBe(
          `${quoted("kept_late")}.${quoted("kept_field")}`
        );
        expect(identifiers.column("kept_alias", "kept_field")).toBe(column);
      });

      test("ordinary assignments and mutations cover optional clauses", () => {
        const table = sql.raw`users`;
        const column = sql.raw`score`;
        const value = sql`${2}`;
        const where = sql`id = ${1}`;

        expectSql(adapter.set.assign(column, value), "score = ?", [2]);
        expectSql(
          adapter.set.increment(column, value),
          "score = score + ?",
          [2]
        );
        expectSql(
          adapter.set.decrement(column, value),
          "score = score - ?",
          [2]
        );
        expectSql(
          adapter.set.multiply(column, value),
          "score = score * ?",
          [2]
        );
        expectSql(adapter.set.divide(column, value), "score = score / ?", [2]);

        expectSql(
          adapter.mutations.update(table, column),
          "UPDATE users SET score"
        );
        expectSql(
          adapter.mutations.update(table, column, where),
          "UPDATE users SET score WHERE id = ?",
          [1]
        );
        expectSql(adapter.mutations.delete(table), "DELETE FROM users");
        expectSql(
          adapter.mutations.delete(table, where),
          "DELETE FROM users WHERE id = ?",
          [1]
        );
      });
    });
  }
});

describe("dialect physical SQL vocabulary", () => {
  // A member read once per outer row through its own columns: PostgreSQL
  // would materialize it (read twice) and scan it once per row unindexed.
  test("an inlined CTE member is NOT MATERIALIZED on PostgreSQL only", () => {
    const definitions = [
      { name: "kept", query: sql`SELECT ${1}` },
      { name: "inlined", query: sql`SELECT ${2}`, inlined: true },
    ];
    expect(new PostgresAdapter().cte.with(definitions).toStatement()).toBe(
      'WITH "kept" AS (SELECT ?), "inlined" AS NOT MATERIALIZED (SELECT ?)'
    );
    expect(new SQLiteAdapter().cte.with(definitions).toStatement()).toBe(
      'WITH "kept" AS (SELECT ?), "inlined" AS (SELECT ?)'
    );
    expect(new MySQLAdapter().cte.with(definitions).toStatement()).toBe(
      "WITH `kept` AS (SELECT ?), `inlined` AS (SELECT ?)"
    );
  });

  const postgres = new PostgresAdapter();
  const mysql = new MySQLAdapter();
  const sqlite = new SQLiteAdapter();

  test("literals retain each provider's physical representation", () => {
    expectSql(postgres.literals.null(), "NULL");
    expectSql(postgres.literals.list([]), "()");
    // A list of parameters is ONE parameter (engine-09): PostgreSQL's array
    // text, SQLite's JSON array past 25 members; anything else keeps a
    // parameter per member.
    expectSql(postgres.literals.list([sql`${1}`, sql`${2}`]), "?", [
      '{"1","2"}',
    ]);
    expectSql(
      postgres.literals.list([sql`${1}`, sql.raw("NULL")]),
      "(?, NULL)",
      [1]
    );
    expectSql(sqlite.literals.list([sql`${1}`, sql`${"a"}`]), "(?, ?)", [
      1,
      "a",
    ]);
    expectSql(mysql.literals.list([sql`${1}`, sql`${2}`]), "(?, ?)", [1, 2]);
    expectSql(postgres.literals.value("x"), "?", ["x"]);
    expect(postgres.literals.json({ a: 1 }).values).toHaveLength(1);
    expectSql(mysql.literals.json({ a: 1 }), "?", ['{"a":1}']);
    expectSql(sqlite.literals.json({ a: 1 }), "?", ['{"a":1}']);

    const iso = "2024-01-02T03:04:05.006Z";
    expectSql(postgres.literals.dateTime(iso), "?", [iso]);
    expectSql(mysql.literals.dateTime(iso), "?", ["2024-01-02 03:04:05.006"]);
    expectSql(sqlite.literals.dateTime(iso), "?", [iso]);
    expectSql(mysql.literals.dateTime("2024-01-02"), "?", ["2024-01-02"]);
    expectSql(mysql.literals.dateTime(iso, undefined, true), "?", [iso]);
    expectSql(sqlite.literals.value(9_007_199_254_740_993n), "?", [
      9_007_199_254_740_993n,
    ]);
    expectSql(sqlite.literals.value("ordinary"), "?", ["ordinary"]);
    expect(() => sqlite.literals.value(9_223_372_036_854_775_808n)).toThrow(
      "signed 64-bit"
    );

    expect(postgres.literals.decimal("12.30", decimal).toStatement()).toBe(
      "CAST(? AS NUMERIC(6,2))"
    );
    expect(mysql.literals.decimal("12.30", decimal).toStatement()).toBe(
      "CAST(? AS DECIMAL(6,2))"
    );
    expectSql(sqlite.literals.decimal("12.30", decimal), "CAST(? AS INTEGER)", [
      "1230",
    ]);
  });

  // engine-09: every member spelling the array and JSON lists read back, and
  // every member that keeps the list a parameter per member.
  test("a bound list reads each member back as it was bound, or binds one per member", () => {
    const bytes = new Uint8Array([0, 255]);
    expectSql(
      postgres.literals.list([sql`${bytes}`, sql`${9n}`, sql`${true}`]),
      "?",
      ['{"\\\\x00ff","9","true"}']
    );
    expectSql(
      postgres.literals.list([
        postgres.literals.decimal("12.30", decimal),
        postgres.literals.decimal("1.00", decimal),
      ]),
      "CAST(? AS NUMERIC(6,2)[])",
      ['{"12.30","1.00"}']
    );
    const date = new Date(0);
    expectSql(postgres.literals.list([sql`${date}`]), "(?)", [date]);
    expectSql(
      postgres.literals.list([
        postgres.literals.decimal("12.30", decimal),
        sql`${1}`,
      ]),
      "(CAST(? AS NUMERIC(6,2)), ?)",
      ["12.30", 1]
    );
    const column = sql.raw`col`;
    const list = postgres.literals.list([sql`${1}`, sql`${2}`]);
    expectSql(postgres.operators.in(column, list), "col = ANY(?)", [
      '{"1","2"}',
    ]);
    expectSql(postgres.operators.notIn(column, list), "col <> ALL(?)", [
      '{"1","2"}',
    ]);

    // SQLite: past 25 members, the length its planner gives a subquery.
    const past = (...cycle: Sql[]) =>
      Array.from({ length: 26 }, (_, index) => cycle[index % cycle.length]!);
    expectSql(
      sqlite.literals.list(past(sql`${9n}`, sql`${false}`)),
      "(SELECT value FROM json_each(?))",
      [`[${past(sql.raw("9"), sql.raw("false")).map((m) => m.toStatement())}]`]
    );
    expectSql(
      sqlite.literals.list(past(sql`${bytes}`)),
      "(SELECT unhex(value) FROM json_each(?))",
      [`[${past(sql.raw('"00ff"')).map((m) => m.toStatement())}]`]
    );
    expectSql(
      sqlite.literals.list(
        past(
          sqlite.literals.decimal("12.30", decimal),
          sqlite.literals.decimal("1.00", decimal)
        )
      ),
      "(SELECT CAST(value AS INTEGER) FROM json_each(?))",
      [
        `[${past(sql.raw('"1230"'), sql.raw('"100"')).map((m) => m.toStatement())}]`,
      ]
    );
    expectSql(sqlite.literals.list([]), "()");
    for (const members of [
      past(sql`${bytes}`, sql`${1}`),
      past(sql`${1.5}`),
      past(sql`${"\ud800"}`),
      past(sql`${1}`, sqlite.literals.decimal("1.00", decimal)),
      // NM-03: up to 25 members, bytes bind as bytes — no `unhex` (3.41).
      Array.from({ length: 25 }, () => sql`${bytes}`),
    ]) {
      expect(sqlite.literals.list(members).toStatement()).toBe(
        `(${members.map((member) => member.toStatement()).join(", ")})`
      );
    }
  });

  test("text predicates pin case, wildcard, and prefix semantics", () => {
    const column = sql.raw`name`;
    const value = sql`${"A%_\\"}`;

    for (const adapter of [postgres, mysql, sqlite]) {
      expectComposable([
        adapter.operators.containsText(column, value),
        adapter.operators.startsWithText(column, value),
        adapter.operators.endsWithText(column, value),
        adapter.operators.insensitiveText("contains", column, value),
        adapter.operators.insensitiveText("startsWith", column, value),
        adapter.operators.insensitiveText("endsWith", column, value),
        adapter.operators.startsWithPrefix(column, "A%_\\"),
        adapter.operators.exactTextEq(column, value),
        adapter.operators.exactTextIn(column, sql`(${"A"}, ${"B"})`),
      ]);
    }

    // PostgreSQL escapes a plain string here and binds the finished pattern;
    // only an operand the server computes is escaped in SQL.
    const contains = postgres.operators.containsText(column, value);
    expect(contains.toStatement()).toBe("name LIKE ? ESCAPE '\\'");
    expect(contains.values).toEqual(["%A\\%\\_\\\\%"]);
    const folded = postgres.operators.insensitiveText(
      "endsWith",
      column,
      value
    );
    expect(folded.toStatement()).toBe("name ILIKE ? ESCAPE '\\'");
    expect(folded.values).toEqual(["%A\\%\\_\\\\"]);
    expect(
      postgres.operators
        .insensitiveText("startsWith", column, sql.raw`other`)
        .toStatement()
    ).toContain("REPLACE(REPLACE(REPLACE(CAST(other AS TEXT)");
    expect(
      mysql.operators.insensitiveText("contains", column, value).toStatement()
    ).toBe("LOCATE(BINARY LOWER(?), BINARY LOWER(name)) > 0");
    expect(
      sqlite.operators.insensitiveText("contains", column, value).toStatement()
    ).toBe("instr(lower(name), lower(?)) > 0");

    expect(postgres.operators.startsWithPrefix(column, "A%_\\").values).toEqual(
      ["A\\%\\_\\\\%"]
    );
    expect(
      mysql.operators.startsWithPrefix(column, "A%_\\").toStatement()
    ).toContain("LEFT(BINARY name");
    expect(sqlite.operators.startsWithPrefix(column, "a*?[").values).toEqual([
      "a[*][?][[]*",
    ]);
  });

  test("dialect expressions cover concatenation, folding, casts, and decimal domains", () => {
    for (const adapter of [postgres, mysql, sqlite]) {
      const only = sql`${1}`;
      expectSql(adapter.expressions.concat(), "''");
      expect(adapter.expressions.concat(only)).toBe(only);
      expectComposable([
        adapter.expressions.concat(sql`${1}`, sql`${2}`),
        adapter.expressions.caseFold(sql.raw`name`),
        adapter.expressions.caseSensitiveText(sql.raw`name`),
        adapter.expressions.greatest(sql`${1}`, sql`${2}`),
        adapter.expressions.least(sql`${1}`, sql`${2}`),
        adapter.expressions.decimalCast(sql`${"12.30"}`, decimal),
        adapter.expressions.cast(sql`${1}`, "text"),
        adapter.expressions.cast(sql`${1}`, "integer"),
        adapter.expressions.cast(sql`${1}`, "bigint"),
        adapter.expressions.cast(sql`${1}`, "boolean"),
        adapter.expressions.cast(sql`${1}`, "numeric"),
        adapter.expressions.blobToHex(sql.raw`payload`),
      ]);
    }

    expect(
      postgres.expressions.concat(sql.raw`a`, sql.raw`b`).toStatement()
    ).toBe("(a || b)");
    // A 64-bit key read back from a TEXT scratch keeps its width: PostgreSQL
    // INTEGER is 32-bit, so the logical cast names BIGINT there; SQLite and
    // MySQL integer casts are already 64-bit.
    expect(postgres.expressions.cast(sql.raw`a`, "bigint").toStatement()).toBe(
      "CAST(a AS BIGINT)"
    );
    expect(mysql.expressions.cast(sql.raw`a`, "bigint").toStatement()).toBe(
      mysql.expressions.cast(sql.raw`a`, "integer").toStatement()
    );
    expect(sqlite.expressions.cast(sql.raw`a`, "bigint").toStatement()).toBe(
      sqlite.expressions.cast(sql.raw`a`, "integer").toStatement()
    );
    expect(mysql.expressions.concat(sql.raw`a`, sql.raw`b`).toStatement()).toBe(
      "CONCAT(a, b)"
    );
    expect(
      sqlite.expressions.greatest(sql.raw`a`, sql.raw`b`).toStatement()
    ).toBe("MAX(a, b)");
  });

  test("exact decimal aggregate and assignment SQL receives the descriptor", () => {
    const wholeDecimal = { precision: 6, scale: 0 };
    for (const adapter of [postgres, mysql, sqlite]) {
      expectComposable([
        adapter.aggregates.decimalAvg(sql.raw`amount`, decimal),
        adapter.aggregates.decimalAvg(sql.raw`amount`, wholeDecimal),
        adapter.set.increment(sql.raw`amount`, sql`${"1.20"}`, { decimal }),
        adapter.set.increment(sql.raw`amount`, sql`${"1"}`, {
          decimal: wholeDecimal,
        }),
        adapter.set.decrement(sql.raw`amount`, sql`${"1.20"}`, { decimal }),
        adapter.set.decrement(sql.raw`amount`, sql`${"1"}`, {
          decimal: wholeDecimal,
        }),
        adapter.set.multiply(sql.raw`amount`, sql`${"1.20"}`, { decimal }),
        adapter.set.multiply(sql.raw`amount`, sql`${"1"}`, {
          decimal: wholeDecimal,
        }),
        adapter.set.divide(sql.raw`amount`, sql`${"1.20"}`, { decimal }),
        adapter.set.divide(sql.raw`amount`, sql`${"1"}`, {
          decimal: wholeDecimal,
        }),
      ]);
    }

    expect(postgres.aggregates.decimalSumOperandPrecision("-123")).toBe(3);
    expect(
      postgres.aggregates.decimalSumOperandPrecision("1".repeat(1001))
    ).toBeUndefined();
    expect(mysql.aggregates.decimalSumOperandPrecision("1".repeat(65))).toBe(
      65
    );
    expect(
      mysql.aggregates.decimalSumOperandPrecision("1".repeat(66))
    ).toBeUndefined();
    expect(
      sqlite.aggregates.decimalSumOperandPrecision("9223372036854775807")
    ).toBe(19);
    expect(
      sqlite.aggregates.decimalSumOperandPrecision("-9223372036854775808")
    ).toBe(19);
    expect(
      sqlite.aggregates.decimalSumOperandPrecision("9223372036854775808")
    ).toBeUndefined();
    expect(
      sqlite.aggregates.decimalSumOperandPrecision("-9223372036854775809")
    ).toBeUndefined();
    expect(
      sqlite.aggregates.decimalSumOperandPrecision("1".repeat(20))
    ).toBeUndefined();
    expect(sqlite.aggregates.decimalSumOperandPrecision("123")).toBe(3);
  });

  test("arithmetic assignment targets cover domain, nativeType, integer, and source options", () => {
    const col = sql.raw`score`;
    const src = sql.raw`prev_score`;
    const by = sql`${2}`;

    // PostgreSQL native integer guard vs plain arithmetic & explicit source
    expectSql(
      postgres.set.increment(col, by, {
        domain: "int",
        nativeType: { db: "pg", type: "smallint" },
        source: src,
      }),
      "score = CASE WHEN prev_score IS NULL THEN NULL WHEN (CAST(prev_score AS BIGINT) + ?) BETWEEN -9007199254740991 AND 9007199254740991 THEN (CAST(prev_score AS BIGINT) + ?) ELSE CAST((CAST(prev_score AS BIGINT) + ?) AS INT) END",
      [2, 2, 2]
    );
    expectSql(
      postgres.set.decrement(col, by, {
        domain: "int",
        nativeType: { db: "mysql", type: "smallint" },
      }),
      "score = score - ?",
      [2]
    );
    expectSql(
      postgres.set.multiply(col, by, { domain: "bigint", source: src }),
      "score = prev_score * ?",
      [2]
    );
    expectSql(
      postgres.set.divide(col, by, { domain: "number" }),
      "score = score / ?",
      [2]
    );

    // MySQL deltaOp with explicit source vs column default
    expectSql(
      mysql.set.increment(col, by, { source: src }),
      "score = prev_score + ?",
      [2]
    );
    expectSql(
      mysql.set.divide(col, by, { source: src, integer: true }),
      "score = TRUNCATE(prev_score / ?, 0)",
      [2]
    );

    for (const op of [
      "increment",
      "decrement",
      "multiply",
      "divide",
    ] as const) {
      for (const domain of ["int", "bigint", "number"] as const) {
        const statement = mysql.set[op](col, by, {
          domain,
          source: src,
        }).toStatement();
        expect(statement).toContain("CASE WHEN prev_score IS NULL THEN NULL");
        expect(statement).toContain(
          "ELSE ABS(CAST('-9223372036854775808' AS SIGNED)) END"
        );
        expect(statement).toContain(
          {
            int: "BETWEEN -2147483648 AND 2147483647",
            bigint: "BETWEEN -9223372036854775808 AND 9223372036854775807",
            number:
              "BETWEEN -1.7976931348623157e308 AND 1.7976931348623157e308",
          }[domain]
        );
        if (domain !== "number")
          expect(statement).toContain("CAST(? AS DECIMAL(20,0))");
        if (op === "divide") expect(statement).toContain("NULLIF(");
      }
    }

    for (const [type, bounds] of [
      ["TINYINT", "-128 AND 127"],
      ["TINYINT UNSIGNED", "0 AND 255"],
      ["tinyint(3) unsigned", "0 AND 255"],
      [" TINYINT (3)\tZEROFILL", "0 AND 255"],
      ["INT1", "-128 AND 127"],
      ["BOOLEAN", "-128 AND 127"],
      ["BOOL", "-128 AND 127"],
      ["SMALLINT", "-32768 AND 32767"],
      ["INT2(5)", "-32768 AND 32767"],
      ["SMALLINT UNSIGNED", "0 AND 65535"],
      ["MEDIUMINT", "-8388608 AND 8388607"],
      ["MEDIUMINT UNSIGNED", "0 AND 16777215"],
      ["INT3", "-8388608 AND 8388607"],
      ["MIDDLEINT", "-8388608 AND 8388607"],
      ["INT UNSIGNED", "0 AND 4294967295"],
      ["INT", "-2147483648 AND 2147483647"],
      ["INTEGER", "-2147483648 AND 2147483647"],
      ["INT4", "-2147483648 AND 2147483647"],
      ["DECIMAL(20,0)", "-9007199254740991 AND 9007199254740991"],
      ["DECIMAL(5, 5)", "0 AND 0"],
      ["DECIMAL(19, 0)", "-9007199254740991 AND 9007199254740991"],
      ["DECIMAL(5, 2)", "-999 AND 999"],
      ["DECIMAL(5, 0) UNSIGNED", "0 AND 99999"],
      ["NUMERIC", "-9999999999 AND 9999999999"],
      ["DOUBLE(10,0)", "-9999999999 AND 9999999999"],
      ["DOUBLE PRECISION(8, 2) UNSIGNED", "0 AND 999999"],
      ["FLOAT(6, 2)", "-9999 AND 9999"],
      ["FLOAT4(6, 2)", "-9999 AND 9999"],
      ["FLOAT8", "-9007199254740991 AND 9007199254740991"],
      ["DOUBLE", "-9007199254740991 AND 9007199254740991"],
      ["BIT(8)", "0 AND 255"],
      ["BIT", "0 AND 1"],
      ["CUSTOM_INT", "-2147483648 AND 2147483647"],
      ["BIGINT", "-9007199254740991 AND 9007199254740991"],
      ["BIGINT(20)", "-9007199254740991 AND 9007199254740991"],
      ["INT8(20)", "-9007199254740991 AND 9007199254740991"],
      ["SERIAL", "0 AND 9007199254740991"],
      ["BIGINT UNSIGNED", "0 AND 9007199254740991"],
    ] as const) {
      expect(
        mysql.set
          .increment(col, by, {
            domain: "int",
            nativeType: { db: "mysql", type },
          })
          .toStatement()
      ).toContain(`BETWEEN ${bounds}`);
    }
    for (const type of ["YEAR", "year(4)"]) {
      expectSql(
        mysql.set.increment(col, by, {
          domain: "int",
          source: src,
          nativeType: { mysql: { db: "mysql", type } },
        }),
        "score = CASE WHEN prev_score IS NULL THEN NULL WHEN (prev_score + CAST(? AS DECIMAL(20,0))) = 0 OR (prev_score + CAST(? AS DECIMAL(20,0))) BETWEEN 1901 AND 2155 THEN (prev_score + CAST(? AS DECIMAL(20,0))) ELSE ABS(CAST('-9223372036854775808' AS SIGNED)) END",
        [2, 2, 2]
      );
    }
    expect(
      mysql.set
        .increment(col, by, {
          domain: "bigint",
          nativeType: { mysql: { db: "mysql", type: "BIGINT UNSIGNED" } },
        })
        .toStatement()
    ).toContain("BETWEEN 0 AND 9223372036854775807");

    expect(
      mysql.set
        .increment(col, by, {
          domain: "bigint",
          nativeType: { db: "mysql", type: "CUSTOM_INT" },
        })
        .toStatement()
    ).toContain("BETWEEN -9223372036854775808 AND 9223372036854775807");

    // SQLite domain-guarded arithmetic across number, int, bigint, and unguarded integer division
    expect(
      sqlite.set
        .increment(col, by, { domain: "number", source: src })
        .toStatement()
    ).toContain("ABS(CAST(prev_score + ? AS REAL)) < 9e999");
    expect(
      sqlite.set.decrement(col, by, { domain: "int" }).toStatement()
    ).toContain("BETWEEN -9007199254740991 AND 9007199254740991");
    expect(
      sqlite.set.multiply(col, by, { domain: "bigint" }).toStatement()
    ).toContain("typeof(score * CAST(? AS INTEGER)) = 'integer'");
    expectSql(
      sqlite.set.divide(col, by, { integer: true }),
      "score = score / CAST(? AS INTEGER)",
      [2]
    );

    // Shared standard-sql deltaOp with and without explicit source
    const standardNumeric = createNumericSetOperations();
    expectSql(standardNumeric.increment(col, by), "score = score + ?", [2]);
    expectSql(
      standardNumeric.increment(col, by, { source: src }),
      "score = prev_score + ?",
      [2]
    );
  });

  test("JSON builders cover empty and populated documents and portable paths", () => {
    expectSql(
      postgres.json.equals(sql`${"{}"}`, sql`${"{}"}`),
      "(?)::jsonb = (?)::jsonb",
      ["{}", "{}"]
    );
    expectSql(mysql.json.equals(sql`${"{}"}`, sql`${"{}"}`), "? = ?", [
      "{}",
      "{}",
    ]);
    expectSql(mysql.json.number(sql.raw`amount`), "amount");
    // An aggregate over no rows is the empty array on every dialect, so no
    // caller adds its own COALESCE; SQLite's json_group_array already is one
    // and aggregates a JSON-subtyped value without re-parsing it.
    expectSql(
      postgres.json.agg(sql.raw`row_value`),
      "COALESCE(json_agg(row_value), '[]'::json)"
    );
    expectSql(
      mysql.json.agg(sql.raw`row_value`),
      "COALESCE(JSON_ARRAYAGG(row_value), JSON_ARRAY())"
    );
    expectSql(
      sqlite.json.agg(sql.raw`row_value`),
      "json_group_array(row_value)"
    );
    for (const adapter of [postgres, mysql, sqlite]) {
      expectComposable([
        adapter.json.boolean(sql`active = ${true}`),
        adapter.json.document(sql`document_value`),
        adapter.json.object([]),
        adapter.json.object([["id", sql`${1}`]]),
        adapter.json.array([]),
        adapter.json.array([sql`${1}`]),
        adapter.json.emptyArray(),
        adapter.json.agg(sql.raw`row_value`),
        adapter.json.objectFromColumns([]),
        adapter.json.objectFromColumns([["id", sql`${1}`]]),
        adapter.json.extract(sql.raw`document_value`, []),
        adapter.json.extract(sql.raw`document_value`, ["items", "0", "a.b"]),
        adapter.json.extractText(sql.raw`document_value`, []),
        adapter.json.extractText(sql.raw`document_value`, ["items", "0"]),
        adapter.json.numberAtPath(sql.raw`document_value`, ["score"]),
        adapter.json.stringAtPath(sql.raw`document_value`, ["name"]),
        adapter.json.contains(sql.raw`document_value`, sql`${"[1]"}`),
        adapter.json.lastElement(sql.raw`document_value`),
        adapter.json.value({ id: 1 }),
      ]);
    }

    expect(
      mysql.json.extract(sql.raw`doc`, ["items", "0", "a.b"]).values
    ).toEqual(['$."items"', '$."items"[0]."a.b"']);
    expect(sqlite.json.extract(sql.raw`doc`, ["items", "0"]).values).toEqual([
      '$."items"',
      "$[0]",
    ]);
    expect(postgres.json.extract(sql.raw`doc`, ["items", "0"]).values).toEqual([
      ["items"],
      ["items", "0"],
    ]);
    expect(() => sqlite.json.extract(sql.raw`doc`, ['a"b'])).toThrow(
      'SQLite JSON path cannot contain " or \\.'
    );
    expect(() => sqlite.json.extractText(sql.raw`doc`, ["a\\b"])).toThrow(
      'SQLite JSON path cannot contain " or \\.'
    );
  });

  test("array vocabulary covers native and JSON containers", () => {
    for (const adapter of [postgres, mysql, sqlite]) {
      expectComposable([
        adapter.arrays.literal([]),
        adapter.arrays.literal([sql`${1}`, sql`${2}`]),
        adapter.arrays.value([1, 2]),
        adapter.arrays.enumValue(["ADMIN", "USER"]),
        adapter.arrays.has(sql.raw`roles`, sql`${"ADMIN"}`),
        adapter.arrays.hasEvery(sql.raw`roles`, sql`${["ADMIN"]}`),
        adapter.arrays.hasSome(sql.raw`roles`, sql`${["ADMIN"]}`),
        adapter.arrays.isEmpty(sql.raw`roles`),
        adapter.arrays.exactNumericProjection(sql.raw`amounts`),
        adapter.set.push(sql.raw`roles`, adapter.arrays.value(["ADMIN"])),
        adapter.set.unshift(sql.raw`roles`, adapter.arrays.value(["ADMIN"])),
      ]);
    }

    expect(
      postgres.arrays.enumValue(["", "NULL", 'a"b', "c\\d", "x,y"]).values
    ).toEqual(['{"","NULL","a\\"b","c\\\\d","x,y"}']);
    expect(mysql.arrays.value([1n]).values).toEqual(['["1"]']);
    expect(sqlite.arrays.value([1n]).values).toEqual(['["1"]']);
    expect(mysql.arrays.value).toBe(mysql.arrays.enumValue);
    expect(sqlite.arrays.value).toBe(sqlite.arrays.enumValue);
  });

  test("ordering and integer division keep dialect semantics", () => {
    for (const adapter of [postgres, mysql, sqlite]) {
      expectSql(adapter.orderBy.asc(sql.raw`name`), "name ASC");
      expectSql(adapter.orderBy.desc(sql.raw`name`), "name DESC");
      expectComposable([
        adapter.orderBy.nullsFirst(sql.raw`name`, "asc"),
        adapter.orderBy.nullsFirst(sql.raw`name`, "desc"),
        adapter.orderBy.nullsLast(sql.raw`name`, "asc"),
        adapter.orderBy.nullsLast(sql.raw`name`, "desc"),
      ]);
    }

    expectSql(
      mysql.set.divide(sql.raw`count`, sql`${2}`, { integer: true }),
      "count = TRUNCATE(count / ?, 0)",
      [2]
    );
    expectSql(
      sqlite.set.divide(sql.raw`count`, sql`${2}`, { integer: true }),
      "count = count / CAST(? AS INTEGER)",
      [2]
    );
  });

  test("insert, conflict, returning, assertions, and identities stay dialect-correct", () => {
    for (const adapter of [postgres, mysql, sqlite]) {
      const table = adapter.identifiers.escape("users");
      const rows = [[sql`${1}`, sql`${"Ada"}`]];
      const insert = adapter.mutations.insert(table, ["id", "name"], rows);
      const insertSelect = adapter.mutations.insert(
        table,
        ["id"],
        { select: sql`SELECT ${1}` },
        sql.empty
      );
      expect(insert.toStatement()).toContain("INSERT INTO");
      expect(insert.values).toEqual([1, "Ada"]);
      expect(insertSelect.toStatement()).toMatch(INSERT_STATEMENT);
      expect(insertSelect.values).toEqual([1]);
      expectComposable([
        adapter.mutations.insertDefault(table),
        adapter.mutations.onConflict(sql.raw`id`, sql.raw`NOTHING`),
        adapter.mutations.onConflictUpdate(sql`name = ${"Ada"}`),
        adapter.assertions.exists(sql`SELECT ${1}`),
        adapter.assertions.notExists(sql`SELECT ${1}`),
        adapter.lastInsertId(),
      ]);
    }

    expectComposable([
      postgres.mutations.onConflict(null, sql.raw`NOTHING`),
      postgres.mutations.onConflict(
        sql.raw`id`,
        sql.raw`NOTHING`,
        sql`active = ${true}`
      ),
      postgres.mutations.onConflictUpdate(
        sql`name = ${"Ada"}`,
        sql`active = ${true}`
      ),
      sqlite.mutations.onConflict(null, sql.raw`NOTHING`),
      sqlite.mutations.onConflict(
        sql.raw`id`,
        sql.raw`NOTHING`,
        sql`active = ${true}`
      ),
      sqlite.mutations.onConflictUpdate(
        sql`name = ${"Ada"}`,
        sql`active = ${true}`
      ),
    ]);

    for (const adapter of [postgres, sqlite]) {
      expect(adapter.mutations.onConflictNothing!().toStatement()).toBe(
        "NOTHING"
      );
    }
    expect("onConflictNothing" in mysql.mutations).toBe(false);
    for (const adapter of [postgres, mysql, sqlite]) {
      const member = [{ name: "m", query: sql`SELECT ${1}` }];
      const opened = sql`${adapter.cte.with(member)} SELECT ${2}`;
      expect(adapter.cte.opens(opened)).toBe(true);
      expect(adapter.cte.opens(sql`  ${opened}`)).toBe(true);
      expect(adapter.cte.opens(sql`SELECT ${1}`)).toBe(false);
    }

    expect(mysql.mutations.returning(sql.raw`id`).toStatement()).toBe("");
    expect(postgres.mutations.returning(sql.raw`id`).toStatement()).toBe(
      "RETURNING id"
    );
    expect(sqlite.mutations.returning(sql.raw`id`).toStatement()).toBe(
      "RETURNING id"
    );
    expect(
      mysql.mutations.onConflictUpdate(sql.raw`name = VALUES(name)`)
    ).toBeDefined();
    expect(
      mysql.mutations
        .onConflict(sql.raw`id`, sql.raw`name = VALUES(name)`)
        .toStatement()
    ).toBe("ON DUPLICATE KEY UPDATE name = VALUES(name)");
    expect(postgres.mutations.skipDuplicates("id").suffix.toStatement()).toBe(
      "ON CONFLICT DO NOTHING"
    );
    expect(sqlite.mutations.skipDuplicates("id").suffix.toStatement()).toBe(
      "ON CONFLICT DO NOTHING"
    );
    expect(mysql.mutations.skipDuplicates("i`d").suffix.toStatement()).toBe(
      "ON DUPLICATE KEY UPDATE `i``d` = `i``d`"
    );
  });

  test("join support fails closed where the capability is absent", () => {
    const table = sql.raw`posts`;
    const condition = sql.raw`posts.user_id = users.id`;

    for (const adapter of [postgres, mysql, sqlite]) {
      expectComposable([
        adapter.joins.inner(table, condition),
        adapter.joins.left(table, condition),
        adapter.joins.cross(table),
      ]);
    }
    expectComposable([
      postgres.joins.right(table, condition),
      postgres.joins.full(table, condition),
      postgres.joins.lateral(sql`SELECT ${1}`, "p"),
      postgres.joins.lateralLeft(sql`SELECT ${1}`, "p"),
      mysql.joins.right(table, condition),
      mysql.joins.lateral(sql`SELECT ${1}`, "p"),
      mysql.joins.lateralLeft(sql`SELECT ${1}`, "p"),
    ]);

    expect(() => mysql.joins.full(table, condition)).toThrow(
      "MySQL does not support FULL OUTER JOIN"
    );
    expect(() => sqlite.joins.right(table, condition)).toThrow(
      "SQLite does not support RIGHT JOIN"
    );
    expect(() => sqlite.joins.full(table, condition)).toThrow(
      "SQLite does not support FULL OUTER JOIN"
    );
    expect(() => sqlite.joins.lateral(sql`SELECT ${1}`, "p")).toThrow(
      "SQLite does not support LATERAL joins"
    );
    expect(() => sqlite.joins.lateralLeft(sql`SELECT ${1}`, "p")).toThrow(
      "SQLite does not support LATERAL joins"
    );
  });

  test("capability flags describe the grammar each adapter exposes", () => {
    expect(postgres.capabilities).toEqual({
      namesQualifiedColumns: true,
      supportsReturning: true,
      supportsCteWithMutations: true,
      supportsFullOuterJoin: true,
      supportsLateralJoins: true,
      supportsVector: false,
      supportsUpsertWhere: true,
      supportsTargetedUpsert: true,
      supportsMutationTargetInSubquery: true,
      supportsMutationRowLimit: false,
      supportsRowLocks: true,
      joinsJunctionFilters: "unbounded",
      readsNodesByKey: true,
      joinsToOneLaterally: true,
      carriesDocumentsAsArrays: true,
    });
    expect(mysql.capabilities).toEqual({
      namesQualifiedColumns: true,
      supportsReturning: false,
      supportsCteWithMutations: false,
      supportsFullOuterJoin: false,
      supportsLateralJoins: true,
      supportsVector: false,
      supportsUpsertWhere: false,
      supportsTargetedUpsert: false,
      supportsMutationTargetInSubquery: false,
      supportsMutationRowLimit: true,
      supportsRowLocks: true,
      locksMissingKeys: true,
      boundsRecursionIterations: true,
      boundsCursor: true,
      carriesDocumentsAsArrays: true,
    });
    expect(sqlite.capabilities).toEqual({
      jsonTextKeys: true,
      supportsReturning: true,
      supportsCteWithMutations: false,
      supportsFullOuterJoin: false,
      supportsLateralJoins: false,
      supportsVector: false,
      supportsUpsertWhere: true,
      supportsTargetedUpsert: true,
      supportsMutationTargetInSubquery: true,
      supportsMutationRowLimit: false,
      supportsRowLocks: false,
      joinsJunctionFilters: true,
      carriesDocumentsAsArrays: true,
    });
  });
});

describe("coverage low value", () => {
  test("PostgreSQL projection keeps wide objects within its function argument limit", () => {
    const adapter = new PostgresAdapter();
    const pairs: [string, Sql][] = Array.from({ length: 101 }, (_, index) => [
      `field${index}`,
      sql`${index}`,
    ]);
    const projection = adapter.json.object(pairs);
    expect(projection.toStatement().match(/jsonb_build_object/g)).toHaveLength(
      3
    );
    expect(projection.values).toEqual(
      pairs.flatMap(([key], index) => [key, index])
    );
    // An array of 100 members is one call; one more is two chunks joined.
    const members = (count: number): Sql[] =>
      Array.from({ length: count }, (_, index) => sql`${index}`);
    const marks = (count: number): string =>
      Array.from({ length: count }, () => "?").join(", ");
    expect(adapter.json.array(members(100)).toStatement()).toBe(
      `json_build_array(${marks(100)})`
    );
    const wide = adapter.json.array(members(101));
    expect(wide.toStatement()).toBe(
      `(jsonb_build_array(${marks(100)}) || jsonb_build_array(?))::json`
    );
    expect(wide.values).toEqual(members(101).map((_, index) => index));
    expectSql(
      adapter.aggregates.min(sql.raw`active`, true),
      "BOOL_AND(active)"
    );
    expectSql(adapter.aggregates.max(sql.raw`active`, true), "BOOL_OR(active)");
    expectSql(adapter.json.number(sql.raw`amount`), "amount");
    expect(
      adapter.arrays.value(["2024-01-02T03:04:05.006Z", null], "datetime")
        .values
    ).toEqual([["2024-01-02T03:04:05.006Z", null]]);
  });

  test("reserved expression and array members still return composable SQL", () => {
    for (const { adapter } of adapters) {
      expectComposable([
        adapter.arrays.length(sql.raw`items`),
        adapter.arrays.get(sql.raw`items`, sql`${0}`),
        adapter.arrays.push(sql.raw`items`, sql`${1}`),
        adapter.arrays.set(sql.raw`items`, sql`${0}`, sql`${1}`),
        adapter.expressions.greatest(sql`${1}`, sql`${2}`),
        adapter.expressions.least(sql`${1}`, sql`${2}`),
      ]);
    }
  });

  test("PostgreSQL's reserved vector primitives remain renderable", () => {
    const adapter = new PostgresAdapter();
    expectComposable([
      adapter.vector.literal([1, 2, 3]),
      adapter.vector.l2(sql.raw`embedding`, sql`${"[1,2,3]"}`),
      adapter.vector.cosine(sql.raw`embedding`, sql`${"[1,2,3]"}`),
    ]);
    expect(() => adapter.vector.literal([Number.MAX_VALUE])).toThrow(
      "finite float32"
    );
  });
});
