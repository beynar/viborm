/** What a program declares it takes: each input as data, and what it says. */
import type { Decimal } from "@validation/primitives/decimal-value";
import type { InputJsonValue } from "@validation/primitives/json";
import { isPlainRecord, isString } from "@validation/value-guards";
import { refuse } from "./token";
import type { InputKind, InputSlot } from "./types";

/** What a program says of an input, as the plan's slot states it. */
export type InputFacts = Pick<
  InputSlot,
  "kind" | "list" | "optional" | "nullable" | "enumValues"
> & {
  /** The server gives it, apart from what a caller chooses. */
  readonly bound?: true;
};

/** What each scalar input takes, by the name its field's scalar has in `s`. */
interface ScalarValues {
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

export type ScalarInputType = keyof ScalarValues;

/** A value the server gives, as one text: `"string"`, `"int[]?"`, `"string | null"`. */
export type ServerString =
  `${ScalarInputType}${"" | "[]"}${"" | " | null"}${"" | "?"}`;

/** An input as one text: a value, or the direction of an `orderBy`. */
export type InputString = ServerString | `order${"" | "?"}`;

/** A value the server gives, as an object. */
export type ServerObject =
  | {
      readonly type: ScalarInputType;
      readonly optional?: boolean;
      readonly nullable?: boolean;
      readonly list?: boolean;
      readonly values?: never;
    }
  | {
      readonly type: "enum";
      readonly values: readonly [string, ...string[]];
      readonly optional?: boolean;
      readonly nullable?: boolean;
      readonly list?: boolean;
    };

/** An input as an object: an enum, or what writes programs from data. */
export type InputObject =
  | ServerObject
  | {
      readonly type: "order";
      readonly optional?: boolean;
      readonly nullable?: never;
      readonly list?: never;
      readonly values?: never;
    };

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
  ?
      | (true extends Says<TSpec, "list"> ? MemberOf<TSpec>[] : never)
      | (false extends Says<TSpec, "list"> ? MemberOf<TSpec> : never)
      | (true extends Says<TSpec, "nullable"> ? null : never)
  : never;

/** The names a call may leave out. */
type Omissible<TShape> = Saying<TShape, "optional">;

/** What a call gives for `TShape`: a key for each name, `?` where it may be left out. */
export type ProgramValues<TShape extends InputShape | ServerShape> =
  TShape extends unknown
    ? {
        [K in Exclude<keyof TShape, symbol | Omissible<TShape>>]: ValueOf<
          TShape[K]
        >;
      } & {
        [K in Omissible<TShape>]?: ValueOf<TShape[K]> | undefined;
      } extends infer TValues
      ? { [K in keyof TValues]: TValues[K] }
      : never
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
};
const KINDS: ReadonlyMap<unknown, InputKind> = new Map([
  ...Object.entries(SCALAR_KINDS),
  ["enum", "enum"],
  ["order", "order"],
]);

const MODIFIERS = ["list", "optional", "nullable"] as const;
const SPELLED = /^(\w+)(\[\])?( \| null)?(\?)?$/;

/** `spec` as an object says it; what says nothing is of no type. */
function asObject(spec: unknown): Readonly<Record<string, unknown>> {
  if (isPlainRecord(spec)) return spec;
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
  bound = false
): InputFacts {
  const label = `${bound ? "Server input" : "Input"} '${name}'`;
  const no = (reason: string): never =>
    refuse(
      `${label}${typeof spec === "string" ? ` ('${spec}')` : ""} ${reason}.`
    );
  if (Array.isArray(spec))
    no('is a list: write an enum as { type: "enum", values: ["a", "b"] }');
  const said = asObject(spec);
  const types = [...KINDS.keys()].filter(
    (type) => !(bound && type === "order")
  );
  const kind =
    KINDS.get(said.type) ??
    no(
      `has no known type: write one of ${types.join(", ")}, as in "string[]?" or { type: "string" }`
    );
  if (bound && kind === "order")
    refuse(
      `${label} cannot be 'order': declare sort directions under 'input'.`
    );
  const keys: readonly unknown[] = [
    "type",
    ...(kind === "enum" ? ["values"] : []),
    ...(kind === "order" ? ["optional"] : MODIFIERS),
  ];
  for (const key of Reflect.ownKeys(said)) {
    if (!Object.prototype.propertyIsEnumerable.call(said, key))
      no(`has non-enumerable key '${String(key)}'`);
    if (!keys.includes(key)) no(`takes no '${String(key)}'`);
  }
  const facts: { -readonly [K in keyof InputFacts]: InputFacts[K] } = {
    kind,
    ...(bound && { bound }),
  };
  if (kind === "enum") {
    const values: unknown[] = Array.isArray(said.values)
      ? [...said.values]
      : [];
    if (values.length === 0 || !values.every(isString))
      return no("must list the values of its enum, each a string");
    facts.enumValues = values;
  }
  for (const modifier of MODIFIERS) {
    const value = said[modifier];
    if (value !== undefined && typeof value !== "boolean")
      no(`must say '${modifier}' with a boolean`);
    if (value) facts[modifier] = true;
  }
  return Object.freeze(facts);
}

/**
 * An input's place while the operation is described: it stands for a value
 * that is not known yet, so nothing may compute with it.
 */
export class Hole {
  readonly input: number;
  readonly name: string;
  /** The program it is of. */
  readonly owner: symbol;

  constructor(index: number, name: string, owner: symbol) {
    this.input = index;
    this.name = name;
    this.owner = owner;
  }

  [Symbol.toPrimitive](): never {
    return this.#unknown();
  }

  toJSON(): never {
    return this.#unknown();
  }

  #unknown(): never {
    throw new TypeError(
      `Input '${this.name}' has no value while a program is defined: pass it to the operation as it is.`
    );
  }
}
