// Common Scalar Utilities
// Shared types and helpers for all scalar classes

import { ValidationError } from "@errors";
import type { StandardSchemaV1 } from "@standard-schema/spec";
import type { InferInput, VibSchema } from "@validation";
import type { DecimalDescriptor } from "@validation/primitives/decimal-codec";
import type { Scalar } from "./base";
import type { NativeTypeDeclaration } from "./native-types";

// =============================================================================
// SCHEMA NAMES (hydrated by client at initialization)
// =============================================================================

/**
 * Name slots for models, scalars, and relations.
 * These are hydrated by the client at initialization time when the full
 * schema context is available.
 *
 * - ts: TypeScript/schema key name (e.g., "email", "User")
 * - sql: Resolved database name (e.g., "email_column", "users")
 */
export interface SchemaNames {
  /** TypeScript key name in the schema */
  ts?: string;
  /** Resolved SQL name (column/table) */
  sql?: string;
}

/**
 * Hydrated schema names - guaranteed to have both ts and sql defined.
 * Returned by model["~"].getFieldName() for scalar keys.
 */
export interface HydratedSchemaNames {
  /** TypeScript key name in the schema */
  ts: string;
  /** Resolved SQL name (column/table) */
  sql: string;
}

// =============================================================================
// SCALAR TYPES
// =============================================================================

export type ScalarType =
  | "string"
  | "int"
  | "number"
  | "decimal"
  | "boolean"
  | "datetime"
  | "date"
  | "time"
  | "bigint"
  | "json"
  | "blob"
  | "vector"
  | "point"
  | "enum";

export type AutoGenerateType =
  | "uuid"
  | "uuidv7"
  | "ulid"
  | "ksuid"
  | "nanoid"
  | "cuid"
  | "increment"
  | "now"
  | "updatedAt";

/**
 * A generator declaration.
 *
 * `kind` is the only statement of which generator runs. `prefix` and `length`
 * are declaration facts the string generators otherwise bake into their default
 * closure, where nothing can read them back; state is their durable home so a
 * serializer can restate the declaration that produced the closure.
 * `increment`/`now`/`updatedAt` take neither.
 */
export interface AutoGenerate {
  kind: AutoGenerateType;
  prefix?: string | undefined;
  length?: number | undefined;
  /**
   * The caller did not NAME this format; `.id()` installed it.
   *
   * The distinction is what separates a key from a domain. `.ulid()` is an
   * assertion about every value the field will ever hold — which is what lets
   * VibORM admit those values, normalize their aliases and store them as
   * sixteen bytes. `.id()` is an assertion about the KEY, carrying a generator
   * so a caller need not supply one; the values it accepts are still whatever
   * a string column accepts, and it stores them as text. `.ulid().id()` says
   * both, and is a ULID key.
   *
   * It lives on the declaration record, beside `kind`, because it IS a fact
   * about how this generator came to be declared — not a second scalar state.
   */
  implicit?: boolean | undefined;
  /** Explicit generation choice; absent formats acquire a default only as IDs. */
  generate?: boolean | undefined;
}

/**
 * The closures the generator modifiers installed.
 *
 * A generator writes TWO facts: `autoGenerate`, which is the declaration, and
 * `default`, which is the closure that produces the value. A later
 * `.default(fn)` replaces only the second, so `autoGenerate !== undefined` is
 * not evidence that the closure standing in `default` is the generator's — and
 * a consumer that restates a declaration from state (the JSON serializer) would
 * otherwise silently substitute a random generator for a caller's own function.
 *
 * Identity is the only thing that distinguishes them, so identity is what is
 * recorded. One owner, beside the declaration it belongs to; nothing outside
 * the eight modifier writers may add to it.
 */
const GENERATOR_DEFAULTS = new WeakSet<object>();

/** Mark a closure as the default a generator modifier installed. */
declare const GENERATED_DEFAULT: unique symbol;
export interface GeneratorDefaultBrand {
  readonly [GENERATED_DEFAULT]: true;
}
export function generatorDefault<F extends () => unknown>(
  closure: F
): F & GeneratorDefaultBrand;
export function generatorDefault<F extends () => unknown>(closure: F) {
  GENERATOR_DEFAULTS.add(closure);
  return closure;
}

/** Shared construction-time refusal for schema builders. */
export function refuseBuilder(
  builder: string,
  path: string,
  message: string,
  cause?: Error
): never {
  throw new ValidationError(
    { kind: "schema-builder", builder, path },
    [{ path, message }],
    cause === undefined ? undefined : { cause }
  );
}

/** A scalar generator cannot produce a complete list default. */
export function refuseListGenerator(builder: string): never {
  refuseBuilder(builder, "array", "Scalar generation unsupported on lists");
}

/** Shared rebase options for keyed/temporal scalars. */
export const rebaseOpts = <S extends ScalarState>(s: S) => ({
  nullable: s.nullable,
  array: s.array,
  schema: s.schema,
});

/** Shared state patch for `.increment()` on int and bigInt scalars. */
export const INCREMENT_STATE: {
  readonly hasDefault: true;
  readonly autoGenerate: { readonly kind: "increment" };
  readonly default: undefined;
  readonly disallowZero: true;
  readonly optional: true;
} = {
  hasDefault: true,
  autoGenerate: { kind: "increment" },
  default: undefined,
  disallowZero: true,
  optional: true,
};

/** Nullable admission supplies null only when no default was already declared. */
export function nullableDefault<State extends ScalarState>(
  state: State
): State["hasDefault"] extends true ? State["default"] : null;
export function nullableDefault(state: ScalarState) {
  return state.hasDefault ? state.default : null;
}

/** Whether this default value IS a generator's own installed closure. */
export function isGeneratorDefault(value: unknown): boolean {
  return typeof value === "function" && GENERATOR_DEFAULTS.has(value);
}

// =============================================================================
// SCALAR STATE
// =============================================================================

/**
 * Complete state for a scalar instance.
 * This is the single generic that flows through the scalar class.
 */

/**
 * How a scalar is omitted from query results:
 * - `"always"` (Layer 1, hard): never leaves the database — excluded from
 *   `select`, `omit`, `aggregate`, and default projections.
 * - `"default"` (Layer 2, soft): excluded from default projections, but
 *   selectable via explicit `select: { f: true }` or `omit: { f: false }`.
 */
export type OmitMode = "always" | "default";

export interface DialectGeneratedExpression {
  readonly pg?: string | undefined;
  readonly mysql?: string | undefined;
  readonly sqlite?: string | undefined;
}

export type GeneratedExpressionInput = string | DialectGeneratedExpression;

export interface GeneratedOptions {
  readonly stored?: boolean | undefined;
}

export interface GeneratedColumnSpec {
  readonly expression: GeneratedExpressionInput;
  readonly stored: boolean;
}

const GENERATED_DIALECT_KEYS = new Set(["pg", "mysql", "sqlite"]);

function normalizeGeneratedSpec(
  expression: GeneratedExpressionInput,
  options?: GeneratedOptions
): GeneratedColumnSpec {
  if (typeof expression === "string") {
    if (expression.trim().length === 0) {
      refuseBuilder(
        "scalar",
        "generated",
        "generated() expression must be a non-empty SQL expression"
      );
    }
  } else if (
    expression !== null &&
    typeof expression === "object" &&
    !Array.isArray(expression)
  ) {
    const entries = Object.entries(expression);
    let hasOne = false;
    for (const [key, value] of entries) {
      if (!GENERATED_DIALECT_KEYS.has(key)) {
        refuseBuilder(
          "scalar",
          "generated",
          `Unknown generated() dialect key "${key}"; expected "pg", "mysql", or "sqlite"`
        );
      }
      if (value !== undefined) {
        if (typeof value !== "string" || value.trim().length === 0) {
          refuseBuilder(
            "scalar",
            "generated",
            `generated() expression for "${key}" must be a non-empty string`
          );
        }
        hasOne = true;
      }
    }
    if (!hasOne) {
      refuseBuilder(
        "scalar",
        "generated",
        "generated() requires at least one non-empty dialect expression"
      );
    }
  } else {
    refuseBuilder(
      "scalar",
      "generated",
      "generated() requires a SQL expression string or dialect map"
    );
  }
  if (options !== undefined) {
    if (
      options === null ||
      typeof options !== "object" ||
      Array.isArray(options)
    ) {
      refuseBuilder(
        "scalar",
        "generated",
        "generated() options must be an object"
      );
    }
    for (const key of Object.keys(options)) {
      if (key !== "stored") {
        refuseBuilder(
          "scalar",
          "generated",
          `Unknown generated() option "${key}"; expected "stored"`
        );
      }
    }
    if (options.stored !== undefined && typeof options.stored !== "boolean") {
      refuseBuilder(
        "scalar",
        "generated",
        'generated() "stored" must be a boolean'
      );
    }
  }
  return {
    expression:
      typeof expression === "string"
        ? expression
        : Object.freeze({ ...expression }),
    stored: options?.stored ?? true,
  };
}

export interface ScalarState<T extends ScalarType = ScalarType> {
  type: T;
  nullable: boolean;
  array: boolean;
  hasDefault: boolean;
  isId: boolean;
  isUnique: boolean;
  default: DefaultValue<any> | undefined;
  autoGenerate: AutoGenerate | undefined;
  /** Runtime create validation for portable auto-increment semantics. */
  disallowZero?: boolean;
  schema: StandardSchemaV1<any, any> | undefined;
  optional: boolean;
  /** Custom column name in the database (set via .map()) */
  columnName: string | undefined;
  base: VibSchema;
  withTimezone?: boolean | undefined;
  /**
   * The declared fixed-decimal domain, frozen at `s.decimal({...})`.
   *
   * It is the ONE source of truth for input validation, physical DDL, literal
   * encoding, result decoding, comparison and aggregate lowering, arithmetic
   * rounding and overflow, list-member encoding, and migration compatibility.
   * No adapter, driver, result parser, or migration component stores a second
   * precision or scale decision, and every modifier carries THIS object by
   * reference rather than rebuilding one.
   */
  decimal?: DecimalDescriptor | undefined;
  /** Fixed vector length for pgvector-backed vector scalars. */
  dimension?: number | undefined;
  /** Custom enum type name in the database (set via .name() on enum scalars) */
  enumName?: string | undefined;
  /** Schema-level omission mode declared via `.omit("always" | "default")`. */
  omit?: OmitMode | undefined;
  /** Database-generated column marker/spec (set via `.generated(...)`). */
  generated?: boolean | GeneratedColumnSpec | undefined;
}

export interface GeneratedStateUpdate {
  readonly generated: true;
  readonly hasDefault: false;
  readonly default: undefined;
  readonly optional: true;
}

// =============================================================================
// STATE UPDATE HELPER
// =============================================================================

/**
 * Computes the new state type after applying an update.
 * Used by chainable methods to derive the return type.
 *
 * @example
 * nullable(): StringScalar<UpdateState<State, { nullable: true }>>
 */
export type UpdateState<
  State extends ScalarState,
  Update extends Partial<ScalarState>,
> = Omit<State, keyof Update> & Update;

export const updateState = <
  F extends Scalar,
  const Update extends Partial<ScalarState>,
>(
  scalar: F,
  update: Update
) => {
  return { ...scalar["~"].state, ...update } as UpdateState<
    F["~"]["state"],
    Update
  >;
};

// =============================================================================
// TYPE HELPERS
// =============================================================================

/**
 * Conditionally wraps a type with null
 */
export type MaybeNullable<
  T,
  Nullable extends boolean = false,
> = Nullable extends true ? T | null : T;

/**
 * Conditionally wraps a type as array
 */
export type MaybeArray<
  T,
  IsArray extends boolean = false,
> = IsArray extends true ? T[] : T;

/**
 * Type for default value - can be direct value or factory function
 */
export type DefaultValue<T> = T | (() => T);

/**
 * The input accepted by the scalar's current base schema, or a factory for it.
 *
 * The base schema already owns the scalar's nullable and array wrappers. Adding
 * them again here turns a list default into a list of lists at the type level
 * (`string[][]` for `s.string().array()`), while runtime validation correctly
 * expects `string[]`. Read the one trusted shape instead of reconstructing it.
 */
export type DefaultValueInput<S extends ScalarState> = DefaultValue<
  InferInput<S["base"]>
>;

// =============================================================================
// DEFAULT STATE FACTORY
// =============================================================================

/** The factory's existing initial state stays named in exported model graphs. */
export interface InitialScalarState<T extends ScalarType, B extends VibSchema> {
  type: T;
  nullable: boolean;
  array: boolean;
  hasDefault: boolean;
  isId: boolean;
  isUnique: boolean;
  default: undefined;
  autoGenerate: undefined;
  disallowZero: boolean;
  schema: undefined;
  columnName: undefined;
  optional: boolean;
  withTimezone: boolean;
  base: B;
}

/**
 * Creates a default initial state for a scalar type
 */
export const createDefaultState = <T extends ScalarType, B extends VibSchema>(
  type: T,
  base: B
): InitialScalarState<T, B> => ({
  type,
  nullable: false,
  array: false,
  hasDefault: false,
  isId: false,
  isUnique: false,
  default: undefined,
  autoGenerate: undefined,
  disallowZero: false,
  schema: undefined,
  columnName: undefined,
  optional: false,
  withTimezone: false,
  base,
});

// =============================================================================
// INFER HELPERS (for type-level inference from state)
// =============================================================================

/**
 * Infers the base TypeScript type from a scalar state
 */
export type InferBaseType<
  BaseType,
  State extends ScalarState,
> = State["array"] extends true
  ? State["nullable"] extends true
    ? (BaseType | null)[]
    : BaseType[]
  : State["nullable"] extends true
    ? BaseType | null
    : BaseType;

/**
 * Infers the create input type from a scalar state
 */
export type InferCreateType<
  BaseType,
  State extends ScalarState,
> = State["hasDefault"] extends true
  ? State["nullable"] extends true
    ? BaseType | null | undefined
    : BaseType | undefined
  : State["nullable"] extends true
    ? BaseType | null
    : BaseType;

// =============================================================================
// SCHEMA SHORTHANDS (re-exported from validation primitives)
// =============================================================================

export {
  shorthandArray,
  shorthandFilter,
  shorthandUpdate,
} from "@validation/primitives/shorthand";

// =============================================================================
// THE CHAIN EVERY SCALAR SHARES
// =============================================================================

/** The scalar a modifier answers: this one's state with what the modifier changes. */
export const next = (
  scalar: ScalarChain,
  update: Partial<ScalarState>,
  rebuilt = false
) => {
  const state = { ...scalar.state, ...update };
  // The base validator follows from the state: no modifier builds it itself.
  if (rebuilt) state.base = scalar.rebase(state);
  // The scalar a modifier answers is of the class that says how its base is
  // built, whatever the receiver is an instance of: a subclass's constructor
  // is not asked to carry a state it may not take.
  let concrete = Object.getPrototypeOf(scalar);
  while (!Object.hasOwn(concrete, "rebase"))
    concrete = Object.getPrototypeOf(concrete);
  return new concrete.constructor(state, scalar._nativeType);
};

/**
 * The modifiers every scalar has, written once. Each scalar class types them
 * for its own state and says how its base validator is built from a state.
 */
abstract class ScalarChain {
  readonly state: ScalarState;
  readonly _nativeType?: NativeTypeDeclaration | undefined;
  #internal?: {
    state: ScalarState;
    nativeType: NativeTypeDeclaration | undefined;
  };

  constructor(state: ScalarState, _nativeType?: NativeTypeDeclaration) {
    this.state = state;
    this._nativeType = _nativeType;
  }
  abstract rebase(state: ScalarState): VibSchema;
  nullable() {
    const generated = Boolean(this.state.generated);
    return next(
      this,
      {
        nullable: true,
        hasDefault: !generated,
        default: generated ? undefined : nullableDefault(this.state),
        optional: true,
      },
      true
    );
  }
  default(value: unknown) {
    if (this.state.generated) {
      refuseBuilder(
        "scalar",
        "default",
        "A generated column cannot declare a default value"
      );
    }
    return next(this, { hasDefault: true, default: value, optional: true });
  }
  map(columnName: string) {
    return next(this, { columnName });
  }
  omit(mode: OmitMode) {
    if (mode !== "always" && mode !== "default") {
      refuseBuilder("scalar", "omit", 'omit() requires "always" or "default"');
    }
    return next(this, { omit: mode });
  }
  generated(expression: GeneratedExpressionInput, options?: GeneratedOptions) {
    if (
      this.state.autoGenerate !== undefined ||
      (this.state.hasDefault &&
        !(this.state.nullable && this.state.default === null))
    ) {
      refuseBuilder(
        "scalar",
        "generated",
        "A generated column cannot also declare a default or generator"
      );
    }
    if (this.state.isId) {
      refuseBuilder(
        "scalar",
        "generated",
        "A generated column cannot be a primary key"
      );
    }
    return next(this, {
      generated: normalizeGeneratedSpec(expression, options),
      hasDefault: false,
      default: undefined,
      optional: true,
    });
  }
  get ["~"]() {
    return (this.#internal ??= {
      state: this.state,
      nativeType: this._nativeType,
    });
  }
}

/** The chain of a scalar that can be a list. */
abstract class ListScalarChain extends ScalarChain {
  array() {
    return next(this, { array: true }, true);
  }
}

/** The chain of a scalar that can be a key and can carry a custom schema. */
export abstract class KeyedScalarChain extends ListScalarChain {
  id() {
    return next(this, { isId: true, isUnique: true });
  }
  unique() {
    return next(this, { isUnique: true });
  }
  schema(schema: StandardSchemaV1<any, any>) {
    return next(this, { schema }, true);
  }
}

/**
 * A chain as a scalar class extends it. The class types the members for its
 * own state; what it inherits here is one type for every scalar and state,
 * so a schema's fields cost a consumer's compiler nothing more.
 */
export declare abstract class TypedScalarChain {
  /** The base validator of a scalar in this state. */
  protected abstract rebase(state: any): VibSchema;
}
type Chain = abstract new <State>(
  state: State,
  nativeType?: NativeTypeDeclaration
) => TypedScalarChain;
/**
 * The list chain with its members left untyped, for a class that types them
 * as methods of its own and hands their work back with `super`.
 */
export declare abstract class UntypedScalarChain extends TypedScalarChain {
  nullable(): unknown;
  array(): unknown;
  default(value: unknown): unknown;
  map(columnName: string): unknown;
  omit(mode: OmitMode): unknown;
  generated(
    expression: GeneratedExpressionInput,
    options?: GeneratedOptions
  ): unknown;
}
export const untypedListScalarChain =
  ListScalarChain as unknown as abstract new <State>(
    state: State,
    nativeType?: NativeTypeDeclaration
  ) => UntypedScalarChain;
/** The keyed chain, untyped in the same way. */
export declare abstract class UntypedKeyedScalarChain extends UntypedScalarChain {
  id(): unknown;
  unique(): unknown;
  schema(schema: StandardSchemaV1<any, any>): unknown;
}
export const untypedKeyedScalarChain =
  KeyedScalarChain as unknown as abstract new <State>(
    state: State,
    nativeType?: NativeTypeDeclaration
  ) => UntypedKeyedScalarChain;
export const scalarChain = ScalarChain as unknown as Chain;
export const listScalarChain = ListScalarChain as unknown as Chain;
export const keyedScalarChain = KeyedScalarChain as unknown as Chain;

/**
 * A scalar of `scalar`'s class, in its state with `update` applied and its
 * base validator rebuilt: a column a schema object derives from a declared
 * one (an aggregated view's, `s.view`), built as a modifier builds one.
 */
export const derivedScalar = (
  scalar: Scalar,
  update: Partial<ScalarState>
): Scalar => next(scalar as unknown as ScalarChain, update, true);
