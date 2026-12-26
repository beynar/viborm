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

/** An input as one text: `"string"`, `"int[]?"`, `"bound:string | null"`. */
export type InputString =
  | `${"" | "bound:"}${ScalarInputType}${"" | "[]"}${"" | " | null"}${"" | "?"}`
  | `order${"" | "?"}`;

/** An input as an object, for what writes programs from data. */
export type InputObject =
  | {
      readonly type: ScalarInputType;
      readonly optional?: boolean;
      readonly nullable?: boolean;
      readonly list?: boolean;
      readonly bound?: boolean;
    }
  | { readonly type: "order"; readonly optional?: boolean }
  | {
      readonly type: "enum";
      readonly values: readonly [string, ...string[]];
      readonly optional?: boolean;
      readonly nullable?: boolean;
      readonly list?: boolean;
      readonly bound?: boolean;
    };

/** One declared input; a list of texts is an enum of them. */
export type InputSpec =
  | InputString
  | readonly [string, ...string[]]
  | InputObject;

export type InputShape = Readonly<Record<string, InputSpec>>;

/** What spells each modifier: a text's own mark, or an object's `true`. */
interface Marks {
  readonly optional: `${string}?` | { readonly optional: true };
  readonly nullable: `${string} | null${string}` | { readonly nullable: true };
  readonly list: `${string}[]${string}` | { readonly list: true };
  readonly bound: `bound:${string}` | { readonly bound: true };
}

/** Whether `TSpec` says so; `boolean` of a spec that is not known. */
type Says<TSpec, TMark extends keyof Marks> = TSpec extends Marks[TMark]
  ? true
  : false;

/** The inputs that do, or do not, say `TMark`: both, of a name not known. */
type Saying<
  TShape extends InputShape,
  TMark extends keyof Marks,
  TSaid extends boolean = true,
> = {
  [K in keyof TShape]: TSaid extends Says<TShape[K], TMark> ? K : never;
}[keyof TShape];

/** The type a text names, its modifiers aside. */
type NameIn<TText> = TText extends `bound:${infer TRest}`
  ? NameIn<TRest>
  : TText extends `${infer TName}[]${string}`
    ? TName
    : TText extends `${infer TName} | null${string}`
      ? TName
      : TText extends `${infer TName}?`
        ? TName
        : TText;

/** One value of `TSpec`, its modifiers aside. */
type MemberOf<TSpec> = TSpec extends
  | readonly (infer TValue)[]
  | { readonly values: readonly (infer TValue)[] }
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
      | (Says<TSpec, "list"> extends true ? MemberOf<TSpec>[] : MemberOf<TSpec>)
      | (Says<TSpec, "nullable"> extends true ? null : never)
  : never;

/** One key an input, `?` where it may be left out. */
export type ProgramValues<TShape extends InputShape> = {
  [K in Exclude<keyof TShape, Saying<TShape, "optional">>]: ValueOf<TShape[K]>;
} & {
  [K in Saying<TShape, "optional">]?: ValueOf<TShape[K]> | undefined;
} extends infer TInput
  ? { [K in keyof TInput]: TInput[K] }
  : never;

/** What a caller passes: every input but those its server gives. */
export type ProgramInput<TShape extends InputShape> = ProgramValues<
  Pick<TShape, Saying<TShape, "bound", false>>
>;

/** What the server that runs the program passes: its `bound` inputs. */
export type ProgramBound<TShape extends InputShape> = ProgramValues<
  Pick<TShape, Saying<TShape, "bound">>
>;

/** Every key an object that says `TSpec` may have. */
type KeyFor<TSpec, TForm = InputObject> = TForm extends unknown
  ? TSpec extends TForm
    ? keyof TForm
    : never
  : never;

/** Refuses a key no input has, which an inferred shape would otherwise keep. */
export type ExactShape<TShape extends InputShape> = {
  readonly [K in keyof TShape]: TShape[K] extends InputObject
    ? { readonly [TKey in Exclude<keyof TShape[K], KeyFor<TShape[K]>>]: never }
    : unknown;
};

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

const MODIFIERS = ["list", "optional", "nullable", "bound"] as const;
const SPELLED = /^(bound:)?(\w+)(\[\])?( \| null)?(\?)?$/;

/** `spec` as an object says it; what says nothing is of no type. */
function asObject(spec: unknown): Readonly<Record<string, unknown>> {
  if (Array.isArray(spec)) return { type: "enum", values: spec };
  if (isPlainRecord(spec)) return spec;
  const spelled = typeof spec === "string" && SPELLED.exec(spec);
  if (!spelled) return { type: spec };
  const [, bound, type, list, nullable, optional] = spelled;
  return {
    type,
    ...(list && { list: true }),
    ...(optional && { optional: true }),
    ...(nullable && { nullable: true }),
    ...(bound && { bound: true }),
  };
}

/** What `spec` says of input `name`; anything it cannot say is refused. */
export function parseInputSpec(name: string, spec: unknown): InputFacts {
  const no = (reason: string): never =>
    refuse(
      `Input '${name}'${typeof spec === "string" ? ` ('${spec}')` : ""} ${reason}.`
    );
  const said = asObject(spec);
  const kind =
    KINDS.get(said.type) ??
    no(
      `has no known type: write one of ${[...KINDS.keys()].join(", ")}, as in "string[]?" or { type: "string" }`
    );
  const keys: readonly unknown[] = [
    "type",
    ...(kind === "enum" ? ["values"] : []),
    ...(kind === "order" ? ["optional"] : MODIFIERS),
  ];
  for (const key of Reflect.ownKeys(said))
    if (!keys.includes(key)) no(`takes no '${String(key)}'`);
  const facts: { -readonly [K in keyof InputFacts]: InputFacts[K] } = { kind };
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

  constructor(index: number, name: string) {
    this.input = index;
    this.name = name;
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
