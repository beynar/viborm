/** What a program declares it takes: each input as data, and what it says. */
import type { Decimal } from "@validation/primitives/decimal-value";
import type { InputJsonValue } from "@validation/primitives/json";
import { isPlainRecord, isString } from "@validation/value-guards";
import { refuse } from "./token";
import type { InputKind, Slot } from "./types";

/** What a program says of an input, as the plan's slot states it. */
export type InputFacts = Pick<
  Slot,
  "type" | "list" | "optional" | "nullable" | "enumValues" | "max" | "dimension"
> & {
  /** The server gives it, apart from what a caller chooses. */
  readonly bound?: true;
  /** What stands for it where it is left out, as it was declared. */
  readonly default?: unknown;
  /** Ordered field specs when `type === "rows"`. */
  readonly fields?: readonly (readonly [name: string, facts: InputFacts])[];
};

/** What each scalar input takes, by the name its field's scalar has in `s`. */
interface ListableScalarValues {
  readonly string: string;
  readonly int: number;
  readonly number: number;
  readonly boolean: boolean;
  readonly bigint: bigint;
  // Written out: another entry naming the library's own alias would have a
  // caller's declaration reach it through an unpublished file (TS2742).
  readonly decimal: Decimal | string;
  readonly dateTime: Date | string;
  readonly date: Date | string;
  readonly time: Date | string;
  readonly blob: Uint8Array;
  readonly json: InputJsonValue;
}

interface SingularScalarValues {
  readonly point: { readonly longitude: number; readonly latitude: number };
  readonly vector: number[];
}

interface ScalarValues extends ListableScalarValues, SingularScalarValues {}

export type ListableScalarInputType = keyof ListableScalarValues;
export type SingularScalarInputType = keyof SingularScalarValues;
export type ScalarInputType = keyof ScalarValues;

/** A value the server gives, as one text: `"string"`, `"int[]?"`, `"string | null"`, `"point?"`. */
export type ServerString =
  | `${ListableScalarInputType}${"" | "[]"}${"" | " | null"}${"" | "?"}`
  | `${SingularScalarInputType}${"" | " | null"}${"" | "?"}`;

/** An input as one text: a value, or the direction of an `orderBy`. */
export type InputString = ServerString | `order${"" | "?"}`;

/** One value or a list of them, `default` where a call leaves it out. */
type ValueObject<TType, TValue> =
  | {
      readonly type: TType;
      readonly optional?: boolean;
      readonly nullable?: boolean;
      readonly list?: boolean;
      readonly default?: never;
    }
  | {
      readonly type: TType;
      readonly optional?: false;
      readonly nullable?: false;
      readonly list?: false;
      readonly default?: TValue;
    }
  | {
      readonly type: TType;
      readonly optional?: false;
      readonly nullable: true;
      readonly list?: false;
      readonly default?: TValue | null;
    }
  | {
      readonly type: TType;
      readonly optional?: false;
      readonly nullable?: false;
      readonly list: true;
      readonly default?: readonly TValue[];
    }
  | {
      readonly type: TType;
      readonly optional?: false;
      readonly nullable: true;
      readonly list: true;
      readonly default?: readonly TValue[] | null;
    };

/** One singular value (never a list), `default` where a call leaves it out. */
type SingularValueObject<TType, TValue> =
  | {
      readonly type: TType;
      readonly optional?: boolean;
      readonly nullable?: boolean;
      readonly list?: false;
      readonly default?: never;
    }
  | {
      readonly type: TType;
      readonly optional?: false;
      readonly nullable?: false;
      readonly list?: false;
      readonly default?: TValue;
    }
  | {
      readonly type: TType;
      readonly optional?: false;
      readonly nullable: true;
      readonly list?: false;
      readonly default?: TValue | null;
    };

/** One field of a `rows` input as text: scalar, list, or nullable (no `?` or `order`). */
export type RowFieldString =
  | `${ListableScalarInputType}${"" | "[]"}${"" | " | null"}`
  | `${SingularScalarInputType}${"" | " | null"}`;

/** One singular field of a `rows` input as an object (no `?`, no `list`). */
type SingularRowValueObject<TType, TValue> =
  | {
      readonly type: TType;
      readonly optional?: false;
      readonly nullable?: false;
      readonly list?: false;
      readonly default?: TValue;
    }
  | {
      readonly type: TType;
      readonly optional?: false;
      readonly nullable: true;
      readonly list?: false;
      readonly default?: TValue | null;
    };

/** One field of a `rows` input as an object (no bare `optional: true`). */
type RowValueObject<TType, TValue> =
  | {
      readonly type: TType;
      readonly optional?: false;
      readonly nullable?: false;
      readonly list?: false;
      readonly default?: TValue;
    }
  | {
      readonly type: TType;
      readonly optional?: false;
      readonly nullable: true;
      readonly list?: false;
      readonly default?: TValue | null;
    }
  | {
      readonly type: TType;
      readonly optional?: false;
      readonly nullable?: false;
      readonly list: true;
      readonly default?: readonly TValue[];
    }
  | {
      readonly type: TType;
      readonly optional?: false;
      readonly nullable: true;
      readonly list: true;
      readonly default?: readonly TValue[] | null;
    };

export type RowFieldObject =
  | {
      [K in ListableScalarInputType]: RowValueObject<
        K,
        ListableScalarValues[K]
      > & {
        readonly values?: never;
        readonly dimension?: never;
      };
    }[ListableScalarInputType]
  | (SingularRowValueObject<"point", SingularScalarValues["point"]> & {
      readonly values?: never;
      readonly dimension?: never;
    })
  | (SingularRowValueObject<"vector", SingularScalarValues["vector"]> & {
      readonly values?: never;
      readonly dimension?: number;
    })
  | (RowValueObject<"enum", string> & {
      readonly values: readonly [string, ...string[]];
      readonly dimension?: never;
    });

export type RowFieldSpec = RowFieldString | RowFieldObject;

export type RowFieldsShape = Readonly<Record<string, RowFieldSpec>> & {
  readonly [name: symbol]: never;
};

/** A flat list of structured rows, for `each()` in `createMany`. */
export interface RowsInputObject {
  readonly type: "rows";
  readonly fields: RowFieldsShape;
  readonly optional?: boolean;
  readonly max?: number;
  readonly nullable?: never;
  readonly list?: never;
  readonly values?: never;
  readonly default?: never;
}

declare const ROW_INPUT: unique symbol;
/** A declared `type: "rows"` input as `build` receives it: pass to `each()` or `when()`. */
export interface RowInput<TRow> {
  readonly [ROW_INPUT]: TRow;
}

/** A value the server gives, as an object. */
export type ServerObject =
  | {
      [K in ListableScalarInputType]: ValueObject<
        K,
        ListableScalarValues[K]
      > & {
        readonly values?: never;
        readonly dimension?: never;
      };
    }[ListableScalarInputType]
  | (SingularValueObject<"point", SingularScalarValues["point"]> & {
      readonly values?: never;
      readonly dimension?: never;
    })
  | (SingularValueObject<"vector", SingularScalarValues["vector"]> & {
      readonly values?: never;
      readonly dimension?: number;
    })
  | (ValueObject<"enum", string> & {
      readonly values: readonly [string, ...string[]];
      readonly dimension?: never;
    })
  | RowsInputObject;

/** An input as an object: an enum, or what writes programs from data. */
export type InputObject =
  | ServerObject
  | ({
      readonly type: "order";
      readonly nullable?: never;
      readonly list?: never;
      readonly values?: never;
    } & (
      | { readonly optional?: boolean; readonly default?: never }
      | { readonly optional?: false; readonly default?: "asc" | "desc" }
    ));

/** One declared input. */
export type InputSpec = InputString | InputObject;
/** One declared value of the server: any input but a direction. */
export type ServerSpec = ServerString | ServerObject;

export type InputShape = Readonly<Record<string, InputSpec>> & {
  readonly [name: symbol]: never;
};
export type ServerShape = Readonly<Record<string, ServerSpec>> & {
  readonly [name: symbol]: never;
};

/** What a program takes: from its caller, and from the server that runs it. */
export interface ProgramParams {
  readonly input?: InputShape;
  readonly server?: ServerShape;
}

/** How a text spells each modifier. */
interface Marks {
  readonly optional: `${string}?`;
  readonly nullable: `${string} | null${string}`;
  readonly list: `${string}[]${string}`;
}

/** Whether `TSpec` says so; `boolean` of a spec, or a flag, that is not known. */
type Says<TSpec, TMark extends keyof Marks> = TSpec extends Marks[TMark]
  ? true
  : TSpec extends { readonly [K in TMark]?: infer TFlag }
    ?
        | (true extends TFlag ? true : never)
        | ([TFlag] extends [true] ? never : false)
    : false;

/** The names that say `TMark`, or may. */
type Saying<TShape, TMark extends keyof Marks> = {
  [K in keyof TShape]: true extends Says<TShape[K], TMark> ? K : never;
}[keyof TShape];

/** The type a text names, its modifiers aside. */
type NameIn<TText> = TText extends `${infer TName}[]${string}`
  ? TName
  : TText extends `${infer TName} | null${string}`
    ? TName
    : TText extends `${infer TName}?`
      ? TName
      : TText;

/** One value of `TSpec`, its modifiers aside. */
type MemberOf<TSpec> = TSpec extends {
  readonly values: readonly (infer TValue)[];
}
  ? TValue
  : (
        TSpec extends { readonly type: infer TName }
          ? TName
          : NameIn<TSpec>
      ) extends infer TName
    ? TName extends ScalarInputType
      ? ScalarValues[TName]
      : "asc" | "desc"
    : never;

type ValueOf<TSpec> = TSpec extends unknown
  ? TSpec extends {
      readonly type: "rows";
      readonly fields: infer TFields extends RowFieldsShape;
    }
    ? Values<TFields, Defaulted<TFields>>[]
    :
        | (true extends Says<TSpec, "list"> ? MemberOf<TSpec>[] : never)
        | (false extends Says<TSpec, "list"> ? MemberOf<TSpec> : never)
        | (true extends Says<TSpec, "nullable"> ? null : never)
  : never;

type PlaceOf<TSpec> = TSpec extends unknown
  ? TSpec extends {
      readonly type: "rows";
      readonly fields: infer TFields extends RowFieldsShape;
    }
    ? RowInput<Values<TFields, never>>
    : ValueOf<TSpec>
  : never;

/** The names definitely declared with a default. */
type Defaulted<TShape> = {
  [K in keyof TShape]: "default" extends keyof TShape[K]
    ? undefined extends TShape[K]["default"]
      ? never
      : K
    : never;
}[keyof TShape];

/** A key for each name of `TShape`, `?` where it is one of `TOmissible`. */
type Values<
  TShape,
  TOmissible extends keyof TShape,
  TPlace extends boolean = false,
> = {
  [K in Exclude<keyof TShape, symbol | TOmissible>]: TPlace extends true
    ? PlaceOf<TShape[K]>
    : ValueOf<TShape[K]>;
} & {
  -readonly [K in TOmissible]?:
    | (TPlace extends true ? PlaceOf<TShape[K]> : ValueOf<TShape[K]>)
    | undefined;
} extends infer TValues
  ? { [K in keyof TValues]: TValues[K] }
  : never;

/** What a call gives for `TShape`: what is optional or has a default may be left out. */
export type ProgramValues<TShape extends InputShape | ServerShape> =
  TShape extends unknown
    ? Values<TShape, Saying<TShape, "optional"> | Defaulted<TShape>>
    : never;

/** What a builder is given for `TShape`: a default leaves nothing out. */
export type ProgramPlaces<TShape extends InputShape | ServerShape> =
  TShape extends unknown
    ? Values<TShape, Saying<TShape, "optional">, true>
    : never;

const SCALAR_KINDS: Readonly<Record<ScalarInputType, InputKind>> = {
  string: "string",
  int: "int",
  number: "number",
  boolean: "boolean",
  bigint: "bigint",
  decimal: "decimal",
  dateTime: "datetime",
  date: "date",
  time: "time",
  blob: "blob",
  json: "json",
  point: "point",
  vector: "vector",
};
export const MAX_VECTOR_DIMENSION = 16_000;
const KINDS: ReadonlyMap<unknown, InputKind> = new Map([
  ...Object.entries(SCALAR_KINDS),
  ["enum", "enum"],
  ["order", "order"],
  ["rows", "rows"],
]);

const MODIFIERS = ["list", "optional", "nullable"];
const SPELLED = /^(\w+)(\[\])?( \| null)?(\?)?$/;

/** `spec` as an object says it; what says nothing is of no type. */
function asObject(spec: unknown): Readonly<Record<string, unknown>> {
  if (isPlainRecord(spec)) return { ...spec };
  const spelled = typeof spec === "string" && SPELLED.exec(spec);
  if (!spelled) return { type: spec };
  const [, type, list, nullable, optional] = spelled;
  return {
    type,
    ...(list && { list: true }),
    ...(optional && { optional: true }),
    ...(nullable && { nullable: true }),
  };
}

/**
 * What `spec` says of the input `name`, `bound` where the server gives it;
 * anything it cannot say is refused.
 */
export function parseInputSpec(
  name: string,
  spec: unknown,
  bound = false,
  inRow = false
): InputFacts {
  const label = `${bound ? "Server input" : "Input"} '${name}'`;
  const no: (reason: string) => never = (reason) =>
    refuse(
      `${label}${typeof spec === "string" ? ` ('${spec}')` : ""} ${reason}.`
    );
  if (Array.isArray(spec))
    no('is a list: write an enum as { type: "enum", values: ["a", "b"] }');
  const said = asObject(spec);
  const types = [...KINDS.keys()].filter(
    (type) =>
      !(
        (bound && type === "order") ||
        (inRow && (type === "order" || type === "rows"))
      )
  );
  const kind =
    KINDS.get(said.type) ??
    no(
      `has no known type: write one of ${types.join(", ")}, as in "string[]?" or { type: "string" }`
    );
  if (inRow && (kind === "order" || kind === "rows"))
    refuse(`${label} cannot be '${kind}' inside a 'rows' input.`);
  if (bound && kind === "order")
    refuse(
      `${label} cannot be 'order': declare sort directions under 'input'.`
    );
  if (kind === "rows") {
    if (typeof spec === "string")
      no('must be an object: { type: "rows", fields: { ... } }');
    let optional: true | undefined;
    let max: number | undefined;
    let fields:
      | readonly (readonly [name: string, facts: InputFacts])[]
      | undefined;
    for (const [key, value] of Object.entries(said)) {
      if (key === "type") continue;
      if (key === "optional") {
        if (value !== undefined && typeof value !== "boolean")
          no("must say 'optional' with a boolean");
        if (value) optional = true;
      } else if (key === "max") {
        if (value !== undefined) {
          if (
            typeof value !== "number" ||
            !Number.isSafeInteger(value) ||
            value < 1
          )
            no("must say 'max' with a positive safe integer");
          max = value;
        }
      } else if (key === "fields") {
        if (!isPlainRecord(value))
          return no("must declare 'fields' as a plain object");
        if (Object.getOwnPropertySymbols(value).length > 0)
          return no("must declare 'fields' as a plain object");
        if (Object.hasOwn(value, "__proto__"))
          return no("cannot declare a '__proto__' row field");
        const entries = Object.entries(value).sort(([a], [b]) =>
          a < b ? -1 : 1
        );
        if (entries.length === 0)
          return no("must declare at least one field in 'fields'");
        fields = entries.map(
          ([fieldName, fieldSpec]) =>
            [
              fieldName,
              parseInputSpec(`${name}.${fieldName}`, fieldSpec, bound, true),
            ] as const
        );
      } else no(`takes no '${key}'`);
    }
    if (!fields) return no("must declare 'fields'");
    return {
      type: "rows",
      ...(bound && { bound }),
      ...(optional && { optional }),
      ...(max !== undefined && { max }),
      fields,
    };
  }
  let enumValues: readonly string[] | undefined;
  if (kind === "enum") {
    const values: unknown[] = Array.isArray(said.values)
      ? [...said.values]
      : [];
    if (values.length === 0 || !values.every(isString))
      no("must list the values of its enum, each a string");
    if (new Set(values).size !== values.length)
      no("cannot repeat values in its enum");
    enumValues = values;
  }
  let dimension: number | undefined;
  if (kind === "vector" && said.dimension !== undefined) {
    if (
      typeof said.dimension !== "number" ||
      !Number.isSafeInteger(said.dimension) ||
      said.dimension < 1 ||
      said.dimension > MAX_VECTOR_DIMENSION
    )
      no(
        `must say 'dimension' with an integer between 1 and ${MAX_VECTOR_DIMENSION}`
      );
    dimension = said.dimension;
  }
  let optional: true | undefined;
  let nullable: true | undefined;
  let list: true | undefined;
  let hasDefault = false;
  let defaultValue: unknown;
  const singular = kind === "point" || kind === "vector";
  const modifiers =
    kind === "order"
      ? ["optional"]
      : singular
        ? ["optional", "nullable"]
        : MODIFIERS;
  for (const [key, value] of Object.entries(said)) {
    if (modifiers.includes(key)) {
      if (value !== undefined && typeof value !== "boolean")
        no(`must say '${key}' with a boolean`);
      if (value) {
        if (inRow && key === "optional")
          no("cannot be optional inside 'rows': use '| null' or 'default'");
        if (key === "optional") optional = true;
        else if (key === "nullable") nullable = true;
        else list = true;
      }
    } else if (singular && key === "list") {
      if (value !== undefined && typeof value !== "boolean")
        no("must say 'list' with a boolean");
      if (value) no("cannot be a list");
    } else if (key === "default") {
      if (value === undefined)
        no("cannot declare default `undefined`; use `optional: true` instead");
      hasDefault = true;
      defaultValue = value;
    } else if (
      key !== "type" &&
      !(key === "values" && kind === "enum") &&
      !(key === "dimension" && kind === "vector")
    )
      no(`takes no '${key}'`);
  }
  if (optional && hasDefault)
    no("cannot declare both 'optional' and 'default'");
  return {
    type: kind,
    ...(bound && { bound }),
    ...(enumValues && { enumValues }),
    ...(dimension !== undefined && { dimension }),
    ...(optional && { optional }),
    ...(nullable && { nullable }),
    ...(list && { list }),
    ...(hasDefault && { default: defaultValue }),
  };
}

/** Refuses to compute with `label`, which `taker` takes as it is. */
export const unknownYet = (label: string, taker = "a later step"): never => {
  throw new TypeError(
    `${label} has no value while a program is defined: pass it to ${taker} as it is.`
  );
};

const placeholders = new WeakMap<
  object,
  { readonly owner: symbol; readonly scope: readonly number[] }
>();

/** Program ownership & lexical scope of an unproxied placeholder token. */
export const placeholderMeta = (value: unknown) =>
  typeof value === "object" && value !== null
    ? placeholders.get(value)
    : undefined;

/** What stands for a value that is not known yet: nothing may compute with it. */
export abstract class Placeholder {
  constructor(owner: symbol, scope: readonly number[] = []) {
    placeholders.set(this, { owner, scope: Object.freeze([...scope]) });
  }
  protected abstract unknown(): never;
  [Symbol.toPrimitive](): never {
    return this.unknown();
  }
  toJSON(): never {
    return this.unknown();
  }
}

/** An input's place while the operation is described. */
export class Hole extends Placeholder {
  readonly input: number;
  readonly name: string;
  /** Narrowed to present and non-null inside a `when` branch. */
  readonly narrowed: boolean;

  constructor(
    input: number,
    name: string,
    owner: symbol,
    scope: readonly number[] = [],
    narrowed = false
  ) {
    super(owner, scope);
    this.input = input;
    this.name = name;
    this.narrowed = narrowed;
    Object.freeze(this);
  }
  protected unknown(): never {
    return unknownYet(`Input '${this.name}'`, "the operation");
  }
}

/** One field of a row inside an `each()` template callback. */
export class RowFieldHole extends Placeholder {
  readonly input: number;
  readonly field: number;
  readonly name: string;

  constructor(
    input: number,
    field: number,
    name: string,
    owner: symbol,
    scope: readonly number[]
  ) {
    super(owner, scope);
    this.input = input;
    this.field = field;
    this.name = name;
    Object.freeze(this);
  }
  protected unknown(): never {
    return unknownYet(`Row field '${this.name}'`, "the `each()` template");
  }
}
