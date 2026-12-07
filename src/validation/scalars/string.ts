import type { ScalarState } from "@schema/scalars/common";
import {
  idDomainOfState,
  idMemberDomainOfState,
} from "@schema/scalars/string/id-domain";
import { enum_ } from "../primitives/enum";
import { type IdDomain, isCompactIdFormat } from "../primitives/id-codec";
import { object } from "../primitives/object";
import { comparisonOperand, fieldRefOr } from "../primitives/operand";
import { valueNodeOr } from "../primitives/parameter";
import { string } from "../primitives/string";
import { union } from "../primitives/union";
import type { V } from "../primitives/v";
import {
  buildSetUpdate,
  createScalarInterners,
  internedScalarSchemas,
  type ListFilterSchema,
  type ListUpdateSchema,
  listFilterFamily,
  listUpdateFamily,
  once,
  type SetUpdateSchema,
  withScalarOutputDomain,
} from "./family";
import { scalarInternKey } from "./intern";
import {
  buildNegatableFilterSchema,
  type NegatableFilterSchema,
} from "./negatable-filter";

// Base schemas
const stringBase = once(() => string());
const stringList = once(() => string({ array: true }));

export type StringSearchFilterInput =
  | string
  | {
      readonly query: string;
      readonly mode?: "plain" | "websearch" | "phrase" | undefined;
      readonly language?: string | undefined;
    };

type StringSearchFilterSchema = V.Schema<
  StringSearchFilterInput,
  StringSearchFilterInput
>;

const fulltextModeSchema = once(() => enum_(["plain", "websearch", "phrase"]));
const fulltextSearchObjectSchema = once(() =>
  object(
    {
      query: stringBase(),
      mode: fulltextModeSchema(),
      language: stringBase(),
    },
    { atLeast: ["query"] }
  )
);
const stringSearchFilterSchema = once(
  () =>
    union([
      stringBase(),
      fulltextSearchObjectSchema(),
    ]) as unknown as StringSearchFilterSchema
);

// Internal filter base
const stringFilterBase = once(() => {
  const list = stringList();
  const text = fieldRefOr("string", stringBase());
  return object({
    in: list,
    notIn: list,
    contains: text,
    startsWith: text,
    endsWith: text,
    mode: enum_(["default", "insensitive"]),
    search: stringSearchFilterSchema(),
  });
});

const compactIdFilterBase = once(() => {
  const list = stringList();
  return object({ in: list, notIn: list });
});

/**
 * Comparison operand: a literal, a field reference to another string column, an
 * SQL fragment, or a callback returning one of the latter two.
 */
type StringOperand<
  S extends V.Schema,
  C extends V.Operand<any>,
> = V.ComparisonOperand<"string", S, C>;

/**
 * The text-predicate operand: a literal or a field reference, and nothing else.
 *
 * `contains` / `startsWith` / `endsWith` compile a referenced column fine (the
 * builder uses exact substring predicates, never LIKE patterns), so the
 * reference stays. The fragment — and with it the callback that returns one —
 * is drawn at the comparison operators only, where the builder's operand
 * handling is uniform. Acceptance that outran the builder would be
 * accept-and-ignore with extra steps.
 */
type StringTextOperand = V.FieldRefOr<"string", V.String>;

type StringFilterBase<S extends V.Schema, C extends V.Operand<any>> = {
  equals: StringOperand<S, C>;
  lt: StringOperand<S, C>;
  lte: StringOperand<S, C>;
  gt: StringOperand<S, C>;
  gte: StringOperand<S, C>;
  in: V.String<{ array: true }>;
  notIn: V.String<{ array: true }>;
  contains: StringTextOperand;
  startsWith: StringTextOperand;
  endsWith: StringTextOperand;
  mode: V.Enum<["default", "insensitive"]>;
  search: StringSearchFilterSchema;
};

type StringFilterSchema<
  S extends V.Schema,
  C extends V.Operand<any>,
> = NegatableFilterSchema<StringOperand<S, C>, StringFilterBase<S, C>>;

/** {@link StringFilterBase} without the four text predicates. */
type CompactIdFilterBase<S extends V.Schema, C extends V.Operand<any>> = {
  equals: StringOperand<S, C>;
  lt: StringOperand<S, C>;
  lte: StringOperand<S, C>;
  gt: StringOperand<S, C>;
  gte: StringOperand<S, C>;
  in: V.String<{ array: true }>;
  notIn: V.String<{ array: true }>;
};

type CompactIdFilterSchema<
  S extends V.Schema,
  C extends V.Operand<any>,
> = NegatableFilterSchema<StringOperand<S, C>, CompactIdFilterBase<S, C>>;

/** The four formats a column stores compactly, and therefore cannot search. */
type CompactIdKind = "uuid" | "uuidv7" | "ulid" | "ksuid";

/**
 * Whether this state NAMES one of the four compact identifier formats.
 *
 * Three arms, and each one is a real case:
 *
 *  - No generator at all. `NonNullable<undefined>` is `never`, and `never`
 *    vacuously extends everything, so a plain `s.string()` would otherwise be
 *    handed the narrowed filter its column has no reason for.
 *  - `.id()`'s implicit ULID. It declares a KEY, not a format, so the field
 *    keeps text storage and every string operator; narrowing here would offer
 *    a type the runtime schema does not enforce.
 *  - A named format, which is the only `true`.
 *
 * Each check is wrapped in a tuple so it cannot distribute: an undeclared field
 * carries the whole `AutoGenerateType` union, and a distributing conditional
 * answers `boolean` for it — neither arm.
 */
type DeclaresCompactId<F extends ScalarState<"string">> = [
  NonNullable<F["autoGenerate"]>,
] extends [never]
  ? false
  : [NonNullable<F["autoGenerate"]>["implicit"]] extends [true]
    ? false
    : [NonNullable<F["autoGenerate"]>["kind"]] extends [CompactIdKind]
      ? true
      : false;

const buildStringFilter = <S extends V.Schema, B extends V.Object<any>>(
  base: B,
  schema: S,
  members: V.String<{ array: true }>
) => {
  const operand = comparisonOperand("string", schema);
  const set = valueNodeOr(members);
  return buildNegatableFilterSchema(
    base.extend({
      equals: operand,
      lt: operand,
      lte: operand,
      gt: operand,
      gte: operand,
      in: set,
      notIn: set,
    }),
    operand
  );
};

/**
 * An unformatted string list uses the shared family. A named member domain
 * supplies the same family with canonicalizing primitives, keeping plain string
 * physical storage and the ordinary list operator language.
 */
const buildStringListFilterSchema = listFilterFamily(stringBase, stringList);
const buildStringListUpdateSchema = listUpdateFamily(stringBase, stringList);

export interface StringSchemas<
  F extends ScalarState<"string">,
  C extends V.Operand<any> = V.Operand<any>,
> {
  base: F["base"];
  create: V.String<F>;
  update: F["array"] extends true
    ? ListUpdateSchema<F["base"], V.String, V.String<{ array: true }>>
    : SetUpdateSchema<F["base"]>;
  filter: F["array"] extends true
    ? ListFilterSchema<F["base"], V.String, V.String<{ array: true }>>
    : DeclaresCompactId<F> extends true
      ? CompactIdFilterSchema<F["base"], C>
      : StringFilterSchema<F["base"], C>;
}

const interners = createScalarInterners();

/**
 * The field's base schema, with its identifier domain admitted.
 *
 * A domain field's base is the schema EVERY operand is built from — filter
 * comparisons, `set`, list members, the compound-key member schemas — so
 * admitting and normalizing here is what makes one policy cover create,
 * update, where, cursors, unique selectors and nested-write keys at once. A
 * field without a domain keeps the base the scalar already froze: no domain,
 * no second schema.
 */
const domainBaseOf = <F extends ScalarState<"string">>(
  state: F,
  idDomain: IdDomain | undefined
): F["base"] => {
  if (idDomain === undefined) return state.base;
  return string({
    nullable: state.nullable,
    array: state.array,
    schema: state.schema,
    idDomain,
  });
};

const domainMembersOf = (
  idDomain: IdDomain | undefined
): V.String<{ array: true }> =>
  idDomain === undefined ? stringList() : string({ array: true, idDomain });

const domainStateOf = <F extends ScalarState<"string">>(
  state: F,
  idDomain: IdDomain | undefined
): F => (idDomain === undefined ? state : { ...state, idDomain });

export const buildStringSchema = <
  F extends ScalarState<"string">,
  C extends V.Operand<any> = V.Operand<any>,
>(
  state: F,
  derived?: IdDomain
): StringSchemas<F, C> => {
  const idDomain =
    state.array === true
      ? idMemberDomainOfState(state)
      : (idDomainOfState(state) ?? derived);
  const filterBase = () =>
    string({ nullable: state.nullable, array: state.array, idDomain });
  const guardOutput = <S extends V.Schema>(schema: S): S =>
    state.schema === undefined || idDomain !== undefined
      ? schema
      : withScalarOutputDomain(schema, filterBase());
  const base = guardOutput(domainBaseOf(state, idDomain));
  const refinedListUpdate = () => {
    const arm = (array: boolean, fallback: () => V.Schema) =>
      idDomain === undefined
        ? withScalarOutputDomain(
            string({ array, schema: state.schema }),
            fallback()
          )
        : string({ array, schema: state.schema, idDomain });
    return listUpdateFamily(
      () => arm(false, stringBase),
      () => arm(true, stringList)
    )(base);
  };
  return internedScalarSchemas<StringSchemas<F, C>>(
    interners,
    scalarInternKey(state, idDomain),
    {
      base,
      create: () => guardOutput(string(domainStateOf(state, idDomain))),
      update: () =>
        state.array
          ? state.schema === undefined && idDomain === undefined
            ? buildStringListUpdateSchema(base)
            : refinedListUpdate()
          : buildSetUpdate(base),
      filter: () =>
        state.array
          ? idDomain === undefined
            ? buildStringListFilterSchema(filterBase())
            : listFilterFamily(
                () => string({ idDomain }),
                () => domainMembersOf(idDomain)
              )(filterBase())
          : buildStringFilter(
              idDomain !== undefined && isCompactIdFormat(idDomain.format)
                ? compactIdFilterBase()
                : stringFilterBase(),
              filterBase(),
              domainMembersOf(idDomain)
            ),
    }
  );
};
