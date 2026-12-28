/** What each client library is asked to leave as text, and what it still parses. */
import {
  mysqlTextCast,
  pgliteTextTemporals,
  pgTextTemporals,
} from "@adapters/shared/wire-text";
import { expect, test } from "vitest";

const DATE = 1082;
const INT4 = 23;

test("PostgreSQL temporals stay text; the client parses the rest", () => {
  const own = (text: string) => `parsed ${text}`;
  const types = pgTextTemporals({ getTypeParser: () => own });
  expect(types.getTypeParser(DATE, "text")("x")).toBe("x");
  expect(types.getTypeParser(DATE, "binary")("x")).toBe("parsed x");
  expect(types.getTypeParser(INT4)("x")).toBe("parsed x");
  expect(pgliteTextTemporals[DATE]!("x")).toBe("x");
  expect(pgliteTextTemporals[INT4]).toBeUndefined();
});

test("MySQL temporals and exact numbers stay text; mysql2 casts the rest", () => {
  const cast = (type: string) =>
    mysqlTextCast({ type, string: () => "text" }, () => "cast");
  expect(cast("LONGLONG")).toBe("text");
  expect(cast("DATETIME")).toBe("text");
  expect(cast("LONG")).toBe("cast");
});
