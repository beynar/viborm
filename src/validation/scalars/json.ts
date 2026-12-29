import { JsonNull, type JsonNullKind, jsonNullKindOf } from "@schema/json-null";
import type { ScalarState } from "@schema/scalars/common";
import { lazyScalarSchemas } from "../lazy";
import { array } from "../primitives/array";
import { enum_ } from "../primitives/enum";
import {
  createSchema,
  fail,
  issuesUnder,
  patchValidate,
  validateSchema,
} from "../primitives/helpers";
import { json } from "../primitives/json";
import { jsonNullOr, jsonWrite } from "../primitives/json-null";
import { number } from "../primitives/number";
import { object } from "../primitives/object";
import { noFieldRef } from "../primitives/operand";
import { valueNodeOr } from "../primitives/parameter";
import { ok } from "../primitives/result";
import { shorthandUpdate } from "../primitives/shorthand";
import { string } from "../primitives/string";
import { union } from "../primitives/union";
import type { V } from "../primitives/v";
import type { VibSchema } from "../types";
import { isRecord } from "../value-guards";
import { requireFilterOperation } from "./negatable-filter";

// =============================================================================
// FILTER TYPES
// =============================================================================

/**
 * lt/lte/gt/gte take a number OR a string operand; the operand's class picks
 * numeric vs lexicographic comparison at the path (see json-filter-builder).
 */
type JsonComparisonOperand = V.Union<readonly [V.Number, V.String]>;

/**
 * Prisma spells a JSON path two ways: the portable array form and
 * Prisma-MySQL's '$.a.b' string form. ADMISSION parses the string form into
 * the array form, so a prepared filter carries segments and nothing else —
 * the one place the two spellings become one fact.
 */
type JsonPathOperand = VibSchema<readonly string[] | string, string[]>;

/**
 * A whole-document JSON operand, re-closed to field references.
 *
 * JSON is the only surface in the schema layer that accepts an ARBITRARY
 * object, so it is the only one where a field-reference token type-checks as a
 * legal value: `{ [FIELD_REF_BRAND]: true, model, field, type, list }` is a
 * perfectly ordinary JSON document as far as `v.json` is concerned. Left
 * unguarded, `where: { data: { equals: <a field reference> } }` bound the ORM's
 * internal token as a parameter and quietly matched nothing, and
 * `create({ data: { data: ref } })` PERSISTED it as user data.
 *
 * References are not opened here for a reason, so the wrapper is a closure and
 * not a gap: an operand of `equals`/`array_*` is compared as a whole JSON
 * VALUE (`@>`, `#>`, `JSON_CONTAINS`), not as a column expression, so there is
 * nothing for a column reference to mean. Failing closed is the doctrine;
 * silently binding an ORM-internal object is the opposite of it.
 */
type JsonOperand<S extends V.Schema> = V.NoFieldRef<S>;

/**
 * Every JSON null sentinel is legal in a filter operand: `equals: DbNull`
 * asks for the SQL NULL, `equals: JsonNull` for the JSON null document, and
 * `equals: AnyNull` for either. `not` takes the same three, spelled on the
 * `not` key itself (`not: DbNull`) exactly as Prisma spells it.
 */
type JsonFilterNullOperand<S extends V.Schema> = V.JsonNullOr<
  JsonNullKind,
  JsonOperand<S>
>;

type JsonFilterBase<S extends V.Schema> = {
  equals: JsonFilterNullOperand<S>;
  path: JsonPathOperand;
  mode: V.Enum<["default", "insensitive"]>;
  lt: JsonComparisonOperand;
  lte: JsonComparisonOperand;
  gt: JsonComparisonOperand;
  gte: JsonComparisonOperand;
  string_contains: V.String;
  string_starts_with: V.String;
  string_ends_with: V.String;
  array_contains: JsonOperand<S>;
  array_starts_with: JsonOperand<S>;
  array_ends_with: JsonOperand<S>;
};

/** Where a refused reference is reported from, in the filter and write paths. */
const JSON_FILTER_SITE = "a JSON filter operand";
const JSON_DATA_SITE = "JSON write data";

/** Every sentinel is a legal filter question. */
const FILTER_SENTINELS: readonly JsonNullKind[] = [
  "DbNull",
  "JsonNull",
  "AnyNull",
];

/**
 * `AnyNull` is FILTER-ONLY, as in Prisma: "either null" is a question, not a
 * value, so a write has nothing to store for it. `DbNull` additionally needs a
 * column that can hold the SQL NULL, so a non-nullable JSON field accepts only
 * `JsonNull` — the refusal names the reason instead of deferring to a NOT NULL
 * constraint violation from the database.
 */
const NULLABLE_WRITE_SENTINELS: readonly JsonNullKind[] = [
  "DbNull",
  "JsonNull",
];
const NON_NULLABLE_WRITE_SENTINELS: readonly JsonNullKind[] = ["JsonNull"];

type JsonWriteSentinels<F extends ScalarState<"json">> =
  F["nullable"] extends true ? "DbNull" | "JsonNull" : "JsonNull";

type JsonFilterSchema<S extends V.Schema> = V.Object<
  JsonFilterBase<S> & {
    not: V.JsonNullOr<JsonNullKind, V.Object<JsonFilterBase<S>>>;
  }
>;

// =============================================================================
// UPDATE TYPES
// =============================================================================

type JsonWriteOperand<
  F extends ScalarState<"json">,
  S extends V.Schema,
> = V.JsonWrite<JsonWriteSentinels<F>, V.NoFieldRef<S>>;

type JsonUpdateSchema<
  F extends ScalarState<"json">,
  S extends V.Schema,
> = V.Union<
  readonly [
    V.Object<{ set: JsonWriteOperand<F, S> }, { partial: false }>,
    V.Coerce<
      JsonWriteOperand<F, S>,
      { set: JsonWriteOperand<F, S>[" vibInferred"]["1"] }
    >,
  ]
>;

/**
 * The create schema reads the same envelope (see {@link isSetEnvelope}), so it
 * takes what an update takes and yields the value it stores.
 */
type JsonCreateSchema<
  F extends ScalarState<"json">,
  S extends V.Schema,
> = VibSchema<
  | V.Input<JsonWriteOperand<F, S>>
  | { set: Exclude<V.Input<JsonWriteOperand<F, S>>, undefined> },
  V.Output<JsonWriteOperand<F, S>>
>;

// =============================================================================
// JSON PATH GRAMMAR (admission owns both spellings)
// =============================================================================

const JSON_PATH_ARRAY_INDEX = /^\d+$/;

const parseJsonStringPath = (raw: string): string[] | string => {
  const err = (reason: string) => `Invalid JSON path '${raw}': ${reason}.`;
  if (!raw.startsWith("$")) return err("must start with '$'");
  const segments: string[] = [];
  let index = 1;
  while (index < raw.length) {
    const char = raw[index];
    if (char === ".") {
      const start = ++index;
      while (index < raw.length && raw[index] !== "." && raw[index] !== "[") {
        index += 1;
      }
      const key = raw.slice(start, index);
      if (key.length === 0) return err("empty key");
      if (key.includes("*")) return err("wildcards unsupported");
      segments.push(key);
    } else if (char === "[") {
      const close = raw.indexOf("]", index);
      if (close === -1) return err("unclosed '['");
      const digits = raw.slice(index + 1, close);
      if (!JSON_PATH_ARRAY_INDEX.test(digits)) {
        return err(`invalid index '[${digits}]'`);
      }
      segments.push(digits);
      index = close + 1;
    } else {
      return err(`unexpected '${char}'`);
    }
  }
  return segments;
};

/**
 * ONE portability rule for BOTH spellings, asked on every dialect.
 *
 * A segment carrying '"' or '\\' cannot be addressed portably: SQLite's
 * `json_extract` path grammar has no escape syntax inside a quoted label, so
 * the key is unaddressable there and binding it silently on PostgreSQL and
 * MySQL would make one question answer three ways. The SQLite adapter's own
 * throw stays what it says it is — a defensive backstop.
 */
const checkPortablePath = (segments: string[]) =>
  segments.some((s) => s.includes('"') || s.includes("\\"))
    ? fail("JSON path cannot contain '\"' or '\\'.")
    : ok(segments);

const jsonPathSchema: JsonPathOperand = Object.assign(
  createSchema<readonly string[] | string, string[]>("union", (value) => {
    if (Array.isArray(value)) return checkPortablePath(value.map(String));
    if (typeof value !== "string") return fail("Expected string or string[]");
    const parsed = parseJsonStringPath(value);
    return typeof parsed === "string"
      ? fail(parsed)
      : checkPortablePath(parsed);
  }),
  { options: [array(string()), string()] }
);

const MODE_GOVERNED_OPERATORS = [
  "string_contains",
  "string_starts_with",
  "string_ends_with",
] as const;

const inertModeRefusal = (
  value: Record<string, unknown>
): string | undefined =>
  value.mode === "insensitive" &&
  (value.not === undefined || jsonNullKindOf(value.not) !== undefined) &&
  !MODE_GOVERNED_OPERATORS.some((op) => value[op] !== undefined)
    ? "JSON mode 'insensitive' requires string_* operator."
    : undefined;

const pathSentinelRefusal = (
  value: Record<string, unknown>
): string | undefined => {
  if (value.path === undefined) return undefined;
  const { equals, not } = value;
  const sentinel =
    jsonNullKindOf(equals) ??
    jsonNullKindOf(not) ??
    (isRecord(not) ? jsonNullKindOf(not.equals) : undefined);
  return (
    sentinel &&
    `JSON filter cannot combine 'path' with ${sentinel}; use 'equals: null'.`
  );
};

// =============================================================================
// SCHEMA BUILDERS
// =============================================================================

const buildJsonFilterSchema = <S extends V.Schema>(
  schema: S
): JsonFilterSchema<S> => {
  const comparisonOperand = valueNodeOr(union([number(), string()]), true);
  const str = valueNodeOr(string(), true);
  const operand = noFieldRef(schema, JSON_FILTER_SITE);
  const arrayOperand = valueNodeOr(operand, true);
  const nullOperand = jsonNullOr(FILTER_SENTINELS, operand, JSON_FILTER_SITE);
  const entries = {
    equals: valueNodeOr(nullOperand),
    path: jsonPathSchema,
    mode: enum_(["default", "insensitive"]),
    lt: comparisonOperand,
    lte: comparisonOperand,
    gt: comparisonOperand,
    gte: comparisonOperand,
    string_contains: str,
    string_starts_with: str,
    string_ends_with: str,
    array_contains: arrayOperand,
    array_starts_with: arrayOperand,
    array_ends_with: arrayOperand,
  };
  const refuse = (value: Record<string, unknown>): string | undefined =>
    requireFilterOperation(value) ??
    inertModeRefusal(value) ??
    pathSentinelRefusal(value);
  const filter = object(entries, { refuse });
  const jsonFilter = object(
    {
      ...entries,
      not: jsonNullOr(FILTER_SENTINELS, filter, JSON_FILTER_SITE),
    },
    { refuse }
  );
  patchValidate(jsonFilter, (validate) => (value) => {
    const sentinel = jsonNullKindOf(value);
    return sentinel
      ? fail(`${sentinel} is not a JSON filter; use { equals: ${sentinel} }.`)
      : validate(value);
  });
  return jsonFilter as unknown as JsonFilterSchema<S>;
};

const nullWriteRefusal = (nullable: boolean): string =>
  `Pass ${nullable ? "DbNull or JsonNull" : "JsonNull"} instead of null in JSON write.`;

const buildJsonWriteOperand = <
  F extends ScalarState<"json">,
  S extends V.Schema,
>(
  state: F,
  schema: S
): JsonWriteOperand<F, S> =>
  jsonWrite(
    state.nullable ? NULLABLE_WRITE_SENTINELS : NON_NULLABLE_WRITE_SENTINELS,
    noFieldRef(schema, JSON_DATA_SITE),
    JSON_DATA_SITE,
    nullWriteRefusal(state.nullable)
  ) as JsonWriteOperand<F, S>;

const isSetEnvelope = (value: unknown): value is { set: unknown } =>
  isRecord(value) &&
  Object.hasOwn(value, "set") &&
  Object.keys(value).length === 1;

const buildJsonUpdateSchema = <
  F extends ScalarState<"json">,
  S extends V.Schema,
>(
  state: F,
  schema: S
): JsonUpdateSchema<F, S> => {
  const operand = buildJsonWriteOperand(state, schema);
  const explicit = object({ set: operand }, { partial: false });
  const direct = shorthandUpdate(operand);
  return patchValidate(
    union([explicit, direct]),
    () => (value) =>
      isSetEnvelope(value)
        ? validateSchema(explicit, value)
        : validateSchema(direct, value)
  );
};

export interface JsonSchemas<F extends ScalarState<"json">> {
  base: F["base"];
  create: JsonCreateSchema<F, V.Json<F>>;
  update: JsonUpdateSchema<F, F["base"]>;
  filter: JsonFilterSchema<V.Json>;
}

export const buildJsonSchema = <F extends ScalarState<"json">>(
  state: F
): JsonSchemas<F> => {
  return lazyScalarSchemas<JsonSchemas<F>>({
    base: state.base,
    create: () => {
      const operand = buildJsonWriteOperand(state, json(state));
      patchValidate(operand, (validate) => {
        const admit = (value: unknown) => {
          if (value !== undefined || !state.hasDefault) return validate(value);
          let defaultValue: unknown;
          try {
            defaultValue =
              typeof state.default === "function"
                ? state.default()
                : state.default;
          } catch {
            return fail("JSON default failed");
          }
          if (defaultValue === undefined)
            return fail("JSON default must resolve to a value");
          if (defaultValue === null)
            return state.nullable ? ok(null) : validate(JsonNull);
          return validate(defaultValue);
        };
        return (value) => {
          if (!isSetEnvelope(value)) return admit(value);
          const result = admit(value.set);
          return result.issues
            ? { issues: issuesUnder("set", result.issues) }
            : result;
        };
      });
      return operand as JsonCreateSchema<F, V.Json<F>>;
    },
    update: () => buildJsonUpdateSchema<F, F["base"]>(state, state.base),
    filter: () => buildJsonFilterSchema(json()),
  });
};
