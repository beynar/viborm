import { DbNull } from "@schema/json-null";
import { convertWhere } from "@src/better-auth/where";
import type { CleanedWhere } from "better-auth/adapters";
import { describe, expect, test } from "vitest";

const where = (
  condition: Partial<CleanedWhere> & Pick<CleanedWhere, "field" | "value">
): CleanedWhere => ({
  operator: "eq",
  connector: "AND",
  mode: "sensitive",
  ...condition,
});

const nullable = (column: string) => column === "image" || column === "meta";
const one = (condition: CleanedWhere) => convertWhere([condition], nullable);

const NO_ROW = { OR: [] };
const EVERY_ROW = { NOT: NO_ROW };

describe("better-auth convertWhere", () => {
  test("empty or undefined conditions match every row", () => {
    expect(convertWhere(undefined, nullable)).toEqual({});
    expect(convertWhere([], nullable)).toEqual({});
  });

  test("maps single-clause comparison operators directly without an AND wrapper", () => {
    expect(one(where({ field: "email", value: "a@x" }))).toEqual({
      email: { equals: "a@x" },
    });
    expect(one(where({ field: "name", value: "a", operator: "ne" }))).toEqual({
      name: { not: { equals: "a" } },
    });
    expect(one(where({ field: "n", value: 1, operator: "lt" }))).toEqual({
      n: { lt: 1 },
    });
    expect(one(where({ field: "n", value: 1, operator: "lte" }))).toEqual({
      n: { lte: 1 },
    });
    expect(one(where({ field: "n", value: 1, operator: "gt" }))).toEqual({
      n: { gt: 1 },
    });
    expect(one(where({ field: "n", value: 1, operator: "gte" }))).toEqual({
      n: { gte: 1 },
    });
    expect(
      one(where({ field: "name", value: "a", operator: "contains" }))
    ).toEqual({
      name: { contains: "a" },
    });
    expect(
      one(where({ field: "name", value: "a", operator: "starts_with" }))
    ).toEqual({
      name: { startsWith: "a" },
    });
    expect(
      one(where({ field: "name", value: "a", operator: "ends_with" }))
    ).toEqual({
      name: { endsWith: "a" },
    });
  });

  test("applies mode: insensitive only to text operands on foldable columns", () => {
    const insensitive = { mode: "insensitive" } as const;
    expect(
      one(where({ field: "email", value: "A@x", ...insensitive }))
    ).toEqual({
      email: { equals: "A@x", mode: "insensitive" },
    });
    expect(
      one(
        where({ field: "email", value: "A@x", operator: "ne", ...insensitive })
      )
    ).toEqual({
      email: { not: { equals: "A@x", mode: "insensitive" } },
    });
    expect(
      one(
        where({
          field: "email",
          value: ["A@x", null as never],
          operator: "in",
          ...insensitive,
        })
      )
    ).toEqual({
      email: { in: ["A@x"], mode: "insensitive" },
    });
    expect(
      one(
        where({
          field: "name",
          value: "A",
          operator: "contains",
          ...insensitive,
        })
      )
    ).toEqual({
      name: { contains: "A", mode: "insensitive" },
    });
    expect(
      one(where({ field: "emailVerified", value: true, ...insensitive }))
    ).toEqual({
      emailVerified: { equals: true },
    });

    // Non-foldable column (e.g., enum or compact uuid) omits `mode`.
    expect(
      convertWhere(
        [
          where({ field: "status", value: "active", ...insensitive }),
          where({
            field: "status",
            value: ["active"],
            operator: "in",
            ...insensitive,
          }),
        ],
        {
          nullable: () => false,
          supportsInsensitive: (col) => col !== "status",
        }
      )
    ).toEqual({
      AND: [{ status: { equals: "active" } }, { status: { in: ["active"] } }],
    });
  });

  test("handles null and DbNull for nullable and NOT NULL columns", () => {
    expect(one(where({ field: "image", value: null }))).toEqual({
      image: { equals: null },
    });
    expect(one(where({ field: "image", value: null, operator: "ne" }))).toEqual(
      {
        image: { not: null },
      }
    );
    expect(one(where({ field: "meta", value: DbNull as never }))).toEqual({
      meta: { equals: DbNull },
    });
    expect(
      one(where({ field: "meta", value: DbNull as never, operator: "ne" }))
    ).toEqual({
      meta: { not: DbNull },
    });
    expect(one(where({ field: "email", value: null }))).toEqual(NO_ROW);
    expect(one(where({ field: "email", value: null, operator: "ne" }))).toEqual(
      EVERY_ROW
    );
    expect(one(where({ field: "email", value: DbNull as never }))).toEqual(
      NO_ROW
    );
    expect(
      one(where({ field: "email", value: DbNull as never, operator: "ne" }))
    ).toEqual(EVERY_ROW);
    expect(
      convertWhere(
        [
          where({
            field: "email",
            value: null,
            operator: "ne",
            connector: "OR",
          }),
        ],
        nullable
      )
    ).toEqual(EVERY_ROW);
  });

  test("handles null operands on ordering and pattern comparisons as NO_ROW", () => {
    for (const operator of [
      "lt",
      "lte",
      "gt",
      "gte",
      "contains",
      "starts_with",
      "ends_with",
    ] as const) {
      expect(one(where({ field: "image", value: null, operator }))).toEqual(
        NO_ROW
      );
    }
  });

  test("preserves SQL IN and NOT IN semantics for empty lists, scalar coercion, and null members", () => {
    expect(
      one(
        where({
          field: "id",
          value: ["a", null as never, DbNull as never, "b"],
          operator: "in",
        })
      )
    ).toEqual({
      id: { in: ["a", "b"] },
    });
    expect(
      one(where({ field: "id", value: "single" as never, operator: "in" }))
    ).toEqual({
      id: { in: ["single"] },
    });
    expect(
      one(where({ field: "id", value: ["a", "b"], operator: "not_in" }))
    ).toEqual({
      id: { notIn: ["a", "b"] },
    });
    expect(
      one(
        where({ field: "id", value: ["a", null as never], operator: "not_in" })
      )
    ).toEqual(NO_ROW);
    expect(
      one(where({ field: "id", value: [null as never], operator: "not_in" }))
    ).toEqual(NO_ROW);
    expect(one(where({ field: "id", value: [], operator: "in" }))).toEqual(
      NO_ROW
    );
    expect(
      one(where({ field: "id", value: [null as never], operator: "in" }))
    ).toEqual(NO_ROW);
    expect(one(where({ field: "id", value: [], operator: "not_in" }))).toEqual(
      EVERY_ROW
    );
  });

  test("treats undefined values as matching no row across every operator", () => {
    for (const operator of [
      "eq",
      "ne",
      "in",
      "not_in",
      "lt",
      "contains",
    ] as const) {
      expect(
        one(where({ field: "email", value: undefined as never, operator }))
      ).toEqual(NO_ROW);
    }
  });

  test("groups multi-clause AND and OR conditions", () => {
    const converted = convertWhere(
      [
        where({ field: "userId", value: "u" }),
        where({ field: "name", value: "a", connector: "OR" }),
        where({ field: "name", value: "b", connector: "OR" }),
        where({ field: "n", value: 3, operator: "gt" }),
      ],
      nullable
    );
    expect(converted).toEqual({
      AND: [{ userId: { equals: "u" } }, { n: { gt: 3 } }],
      OR: [{ name: { equals: "a" } }, { name: { equals: "b" } }],
    });
    expect(
      convertWhere(
        [
          where({ field: "name", value: "a", connector: "OR" }),
          where({ field: "name", value: "b", connector: "OR" }),
        ],
        nullable
      )
    ).toEqual({
      OR: [{ name: { equals: "a" } }, { name: { equals: "b" } }],
    });
  });
});
