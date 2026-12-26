import type { FieldRef } from "@schema/field-ref";
import type { ScalarState } from "@schema/scalars/common";
import { isSql } from "@sql";
import { lazyScalarSchemas } from "../lazy";
import { boolean } from "../primitives/boolean";
import { decimal } from "../primitives/decimal";
import {
  createSchema,
  fail,
  issuesUnder,
  runValidate,
  validateSchema,
} from "../primitives/helpers";
import {
  type ObjectEntries,
  type ObjectSchema,
  object,
} from "../primitives/object";
import { comparisonOperand } from "../primitives/operand";
import { optional } from "../primitives/optional";
import { valueNodeOr } from "../primitives/parameter";
import { refused } from "../primitives/refused";
import { ok } from "../primitives/result";
import { shorthandArray, shorthandUpdate } from "../primitives/shorthand";
import { union } from "../primitives/union";
import type { V } from "../primitives/v";
import type { InferInput, InferOutput, VibSchema } from "../types";
import { isRecord } from "../value-guards";
import { type ArithmeticOperand, REFINED_ARITHMETIC_REFUSAL } from "./family";
import {
  buildNegatableFilterSchema,
  type NegatableFilterSchema,
} from "./negatable-filter";

// =============================================================================
// PER-FIELD OPERAND SCHEMAS
// =============================================================================
//
// Every decimal schema on this page is built from the FIELD's declared domain.
// There are no module-level shared bases: an operand that does not know the
// precision and scale it is being compared or added to cannot refuse a value
// outside them, and a filter that silently accepts `1.005` against a scale-2
// column is a query whose answer no provider agrees on.

// =============================================================================
// FILTER TYPES
// =============================================================================

/**
 * A decimal comparison operand: a literal, a field reference to another decimal
 * column, or a callback returning one — but NEVER a generic typed `Sql`
 * fragment.
 *
 * A fragment carries no trusted precision or scale, so on SQLite, where the
 * column holds an unscaled integer coefficient, `gt: sql\`100\`` would compare a
 * coefficient against a logical number and quietly answer a different question
 * per provider. Raw SQL remains the escape; every other scalar keeps fragments.
 */
interface DecimalComparisonOperandSchema<
  TSchema extends V.Schema,
  C extends V.Operand<any> = V.Operand<any>,
> extends VibSchema<
    | InferInput<TSchema>
    | FieldRef<string, "decimal">
    | ((ctx: C) => FieldRef<string, "decimal">),
    InferOutput<TSchema> | FieldRef<string, "decimal">
  > {
  readonly type: "comparison_operand";
  readonly fieldType: "decimal";
  readonly wrapped: TSchema;
  readonly acceptsUndefined: boolean;
}

type DecimalFilterBase<
  S extends V.Schema,
  O extends V.Schema,
  L extends V.Schema,
  C extends V.Operand<any>,
> = {
  equals: DecimalComparisonOperandSchema<S, C>;
  in: L;
  notIn: L;
  lt: DecimalComparisonOperandSchema<O, C>;
  lte: DecimalComparisonOperandSchema<O, C>;
  gt: DecimalComparisonOperandSchema<O, C>;
  gte: DecimalComparisonOperandSchema<O, C>;
};

type DecimalFilterSchema<
  S extends V.Schema,
  O extends V.Schema,
  L extends V.Schema,
  C extends V.Operand<any>,
> = NegatableFilterSchema<
  DecimalComparisonOperandSchema<S, C>,
  DecimalFilterBase<S, O, L, C>
>;

type DecimalListFilterBase<
  S extends V.Schema,
  O extends V.Schema,
  L extends V.Schema,
> = {
  equals: S;
  has: O;
  hasEvery: L;
  hasSome: L;
  isEmpty: V.Boolean;
  in: DecimalListRefusalSchema;
  notIn: DecimalListRefusalSchema;
  lt: DecimalListRefusalSchema;
  lte: DecimalListRefusalSchema;
  gt: DecimalListRefusalSchema;
  gte: DecimalListRefusalSchema;
};

type DecimalListRefusalSchema = VibSchema<never, never>;

type DecimalListFilterSchema<
  S extends V.Schema,
  O extends V.Schema,
  L extends V.Schema,
> = NegatableFilterSchema<S, DecimalListFilterBase<S, O, L>>;

// =============================================================================
// UPDATE TYPES
// =============================================================================

/**
 * EXACTLY one operation.
 *
 * `?: never` on the keys an arm does not carry is what makes a second DECLARED
 * key unrepresentable even when the payload is held in a variable —
 * excess-property checking only fires on a fresh object literal — and building
 * the union out of the arms rather than a partial bag is what makes `{}`
 * unrepresentable at all. The query engine therefore has no precedence to
 * arbitrate for decimals; the ladder in `set-builder.ts` still serves int,
 * number and bigint, whose bags this rule deliberately does not touch.
 */
type ExactlyOne<Allowed> = {
  [K in keyof Allowed]: { [P in K]-?: Allowed[P] } & {
    [P in Exclude<keyof Allowed, K>]?: never;
  };
}[keyof Allowed];

/** An object schema that admits exactly one of its entries. */
export interface ExactlyOneSchema<TEntries extends ObjectEntries>
  extends VibSchema<
    ExactlyOne<InferInput<ObjectSchema<TEntries>>>,
    ExactlyOne<InferOutput<ObjectSchema<TEntries>>>
  > {
  readonly type: "exact_one";
  readonly entries: TEntries;
}

/** The operations a decimal SCALAR update declares, named once. */
type DecimalOperations<S extends V.Schema, O extends V.Schema> = {
  set: S;
  increment: O;
  decrement: O;
  multiply: O;
  divide: O;
};

type DecimalUpdateSchema<S extends V.Schema, O extends V.Schema> = V.Union<
  readonly [V.ShorthandUpdate<S>, ExactlyOneSchema<DecimalOperations<S, O>>]
> extends infer Schema extends VibSchema
  ? VibSchema<
      InferInput<Schema>,
      ExactlyOne<{
        set: InferOutput<S>;
        increment: InferOutput<O>;
        decrement: InferOutput<O>;
        multiply: InferOutput<O>;
        divide: InferOutput<O>;
      }>
    > & {
      readonly type: "union";
      readonly options: readonly [
        V.ShorthandUpdate<S>,
        ExactlyOneSchema<DecimalOperations<S, O>>,
      ];
    }
  : never;

type DecimalPushSchema<O extends V.Schema, L extends V.Schema> = V.Union<
  readonly [V.ShorthandArray<O>, L]
>;

type DecimalListUpdateSchema<
  S extends V.Schema,
  O extends V.Schema,
  L extends V.Schema,
> = V.Union<
  readonly [
    V.ShorthandUpdate<S>,
    ExactlyOneSchema<DecimalListOperations<S, O, L>>,
  ]
> extends infer Schema extends VibSchema
  ? VibSchema<
      InferInput<Schema>,
      ExactlyOne<{
        set: InferOutput<S>;
        push: InferOutput<DecimalPushSchema<O, L>>;
        unshift: InferOutput<DecimalPushSchema<O, L>>;
        increment: never;
        decrement: never;
        multiply: never;
        divide: never;
      }>
    > & {
      readonly type: "union";
      readonly options: readonly [
        V.ShorthandUpdate<S>,
        ExactlyOneSchema<DecimalListOperations<S, O, L>>,
      ];
    }
  : never;

// =============================================================================
// SCHEMA BUILDERS
// =============================================================================

/**
 * `comparisonOperand`, closed to fragments.
 *
 * Wrapping is what keeps the accepted spellings — a value, a reference, a
 * callback returning one — and their exact messages, while refusing the one
 * kind the descriptor cannot vouch for. The validator is built inside this
 * factory, before the schema object exists, because every filter that holds it
 * is a union and a union captures each member's validate at construction.
 */
const decimalComparisonOperand = <
  TSchema extends V.Schema,
  C extends V.Operand<any> = V.Operand<any>,
>(
  wrapped: TSchema
): DecimalComparisonOperandSchema<TSchema, C> => {
  const operand = comparisonOperand("decimal", wrapped);
  const validateOperand = operand["~standard"].validate;
  const schema = createSchema<
    InferInput<DecimalComparisonOperandSchema<TSchema, C>>,
    InferOutput<DecimalComparisonOperandSchema<TSchema, C>>
  >("comparison_operand", (value) => {
    const result = runValidate(validateOperand, value);
    if (result.issues) return result;
    return isSql(result.value)
      ? fail("SQL fragment is not a decimal operand.")
      : ok(result.value);
  });
  return Object.assign(schema, {
    type: "comparison_operand" as const,
    fieldType: "decimal" as const,
    wrapped,
    acceptsUndefined: operand.acceptsUndefined,
  });
};

const OPERATION_REFUSAL = (keys: readonly string[]) =>
  `Decimal update requires one operation: ${keys.join(", ")}`;

const OBJECT_PROTOTYPE_KEYS: ReadonlySet<PropertyKey> = new Set(
  Reflect.ownKeys(Object.prototype)
);

type OperationName<TEntries extends ObjectEntries> = Extract<
  keyof TEntries,
  string
>;

/**
 * Exactly one operation, owned by one hostile-object preflight.
 *
 * `Reflect.ownKeys` sees symbols and non-enumerable declarations that an object
 * schema's string enumeration cannot. The prototype walk rejects every key on
 * a caller-supplied prototype. `Object.prototype` itself is the language
 * intrinsic, so only its fixed built-in surface is ignored. Only then is the
 * selected operand read once, by its own entry. An operand's issue is rooted
 * at its operation; a refused operation's reason stands alone, since it names
 * the operation itself. The output's null prototype prevents prototype
 * pollution from adding an operation downstream.
 */
const exactlyOneOperation = <TEntries extends Record<string, VibSchema>>(
  entries: TEntries
): ExactlyOneSchema<TEntries> => {
  const refusal = OPERATION_REFUSAL(Object.keys(entries));
  const isOperation = (
    operation: string
  ): operation is OperationName<TEntries> => Object.hasOwn(entries, operation);
  const schema = createSchema<
    InferInput<ExactlyOneSchema<TEntries>>,
    InferOutput<ExactlyOneSchema<TEntries>>
  >("exact_one", (value) => {
    let selected: {
      operation: OperationName<TEntries>;
      operand: unknown;
    };
    try {
      if (!isRecord(value)) return fail("Expected object");

      const ownKeys = Reflect.ownKeys(value);
      const [operation] = ownKeys;
      if (
        ownKeys.length !== 1 ||
        typeof operation !== "string" ||
        !isOperation(operation)
      ) {
        return fail(refusal);
      }

      const visited = new Set<object>();
      let prototype = Reflect.getPrototypeOf(value);
      while (prototype !== null) {
        if (visited.has(prototype)) return fail(refusal);
        visited.add(prototype);
        const isLanguageIntrinsic = prototype === Object.prototype;
        for (const inherited of Reflect.ownKeys(prototype)) {
          if (!(isLanguageIntrinsic && OBJECT_PROTOTYPE_KEYS.has(inherited))) {
            return fail(refusal);
          }
        }
        prototype = Reflect.getPrototypeOf(prototype);
      }

      const operand = Reflect.get(value, operation);
      if (operand === undefined) return fail(refusal);
      selected = { operation, operand };
    } catch {
      return fail(refusal);
    }
    // Carrier reflection is hostile input and is contained above. The selected
    // validator is a different trust boundary: an external `.schema()` failure
    // must reach SchemaRegistry so it can retain the sanitized cause instead of
    // being mislabeled as an exact-one carrier refusal.
    const { operation, operand } = selected;
    const entry = entries[operation]!;
    const result = validateSchema(entry, operand);
    if (result.issues) {
      return entry.type === "refused"
        ? result
        : { issues: issuesUnder(operation, result.issues) };
    }
    const output = Object.create(null);
    output[operation] = result.value;
    return ok(output);
  });
  return Object.assign(schema, { type: "exact_one" as const, entries });
};

type DecimalListOperations<
  S extends V.Schema,
  O extends V.Schema,
  L extends V.Schema,
> = {
  set: S;
  push: DecimalPushSchema<O, L>;
  unshift: DecimalPushSchema<O, L>;
  increment: DecimalListRefusalSchema;
  decrement: DecimalListRefusalSchema;
  multiply: DecimalListRefusalSchema;
  divide: DecimalListRefusalSchema;
};

/**
 * The operation names declared by the one exact-one decimal update owner.
 *
 * The public client uses this projection to seal only a direct decimal update
 * leaf after it has inferred the caller's concrete object keys. Keeping the
 * names derived from these maps prevents the type boundary from restating a
 * second decimal operation language.
 */
export type DecimalUpdateOperationKeys<State extends ScalarState<"decimal">> =
  State["array"] extends true
    ? keyof DecimalListOperations<V.Schema, V.Schema, V.Schema>
    : true extends State["array"]
      ?
          | keyof DecimalOperations<V.Schema, V.Schema>
          | keyof DecimalListOperations<V.Schema, V.Schema, V.Schema>
      : keyof DecimalOperations<V.Schema, V.Schema>;

// =============================================================================
// DECIMAL SCHEMA BUILDER
// =============================================================================

export interface DecimalSchemas<
  F extends ScalarState<"decimal">,
  C extends V.Operand<any> = V.Operand<any>,
> {
  base: F["base"];
  create: DecimalCreateSchema<F>;
  update: F["array"] extends true
    ? DecimalListUpdateSchema<F["base"], V.Decimal, V.Decimal<{ array: true }>>
    : DecimalUpdateSchema<F["base"], ArithmeticOperand<F, V.Decimal>>;
  filter: F["array"] extends true
    ? DecimalListFilterSchema<F["base"], V.Decimal, V.Decimal<{ array: true }>>
    : DecimalFilterSchema<F["base"], V.Decimal, V.Decimal<{ array: true }>, C>;
}

type DecimalCreateSchema<F extends ScalarState<"decimal">> =
  F["hasDefault"] extends true
    ? F["default"] extends (...args: never[]) => unknown
      ? V.Decimal<F>
      : F["array"] extends true
        ? V.Optional<F["base"], () => InferOutput<F["base"]>>
        : V.Optional<F["base"], F["default"]>
    : V.Decimal<F>;

const buildDecimalCreateSchema = (state: ScalarState<"decimal">) => {
  if (!state.hasDefault || typeof state.default === "function") {
    return decimal(state);
  }
  if (state.array && Array.isArray(state.default)) {
    const retained = state.default;
    return optional(state.base, () => retained.slice());
  }
  return optional(state.base, state.default);
};

const refusedListOps = (kind: "update" | "filter", ops: string) =>
  Object.fromEntries(
    ops
      .split(" ")
      .map((op) => [op, refused(`Decimal list ${kind} disallows '${op}'.`)])
  );

const DECIMAL_LIST_REFUSED_UPDATE = refusedListOps(
  "update",
  "increment decrement multiply divide"
);
const DECIMAL_LIST_REFUSED_FILTER = refusedListOps(
  "filter",
  "in notIn lt lte gt gte"
);

export function buildDecimalSchema<
  F extends ScalarState<"decimal">,
  C extends V.Operand<any> = V.Operand<any>,
>(state: F): DecimalSchemas<F, C>;
export function buildDecimalSchema(state: ScalarState<"decimal">) {
  const dec = (extra?: object) => decimal({ decimal: state.decimal, ...extra });
  const member = () => dec();
  const list = () => dec({ array: true });
  const filterBase = () =>
    dec({ nullable: state.nullable, array: state.array });

  return lazyScalarSchemas({
    base: state.base,
    create: () => buildDecimalCreateSchema(state),
    update: () => {
      if (state.array) {
        const push = union([
          shorthandArray(dec({ schema: state.schema })),
          dec({ array: true, schema: state.schema }),
        ]);
        return union([
          shorthandUpdate(state.base),
          exactlyOneOperation({
            set: state.base,
            push,
            unshift: push,
            ...DECIMAL_LIST_REFUSED_UPDATE,
          }),
        ]);
      }
      const arith =
        state.schema === undefined
          ? member()
          : refused(REFINED_ARITHMETIC_REFUSAL);
      return union([
        shorthandUpdate(state.base),
        exactlyOneOperation({
          set: state.base,
          increment: arith,
          decrement: arith,
          multiply: arith,
          divide: arith,
        }),
      ]);
    },
    filter: () => {
      const base = filterBase();
      const listOp = valueNodeOr(list());
      if (state.array) {
        return buildNegatableFilterSchema(
          object({
            equals: valueNodeOr(base),
            has: valueNodeOr(member()),
            hasEvery: listOp,
            hasSome: listOp,
            isEmpty: boolean(),
            ...DECIMAL_LIST_REFUSED_FILTER,
          }),
          base
        );
      }
      const operand = decimalComparisonOperand(base);
      const memberOp = decimalComparisonOperand(member());
      return buildNegatableFilterSchema(
        object({
          equals: operand,
          in: listOp,
          notIn: listOp,
          lt: memberOp,
          lte: memberOp,
          gt: memberOp,
          gte: memberOp,
        }),
        operand
      );
    },
  });
}
