/**
 * What a program declares it takes. A definition is immutable: each modifier
 * answers another one, so a shared definition never changes under its readers.
 */
import type { Decimal } from "@validation/primitives/decimal-value";
import type { InputJsonValue } from "@validation/primitives/json";
import type { InputKind, InputSlot } from "./types";

/** What a definition says of its input, as the plan's slot states it. */
export type InputFacts = Pick<
  InputSlot,
  "kind" | "list" | "optional" | "nullable" | "enumValues"
> & {
  /** The server gives it, apart from what a caller chooses. */
  readonly bound?: true;
};

/** One declared input: the type of its value, and whether it may be left out. */
export class InputDef<
  TValue,
  TOptional extends boolean = false,
  TBound extends boolean = false,
> {
  readonly "~": InputFacts;
  declare readonly "~types": {
    readonly value: TValue;
    readonly optional: TOptional;
    readonly bound: TBound;
  };

  constructor(facts: InputFacts) {
    this["~"] = Object.freeze(facts);
    Object.freeze(this);
  }

  /** May be left out; where it stands then says nothing. */
  optional(): InputDef<TValue, true, TBound> {
    return new InputDef({ ...this["~"], optional: true });
  }

  /** May be `null`, wherever the operation itself takes a `null`. */
  nullable(): InputDef<TValue | null, TOptional, TBound> {
    return new InputDef({ ...this["~"], nullable: true });
  }

  /** A list of it. No member is `null`: `nullable` is the list's own. */
  list(): InputDef<
    NonNullable<TValue>[] | Extract<TValue, null>,
    TOptional,
    TBound
  > {
    return new InputDef({ ...this["~"], list: true });
  }

  /**
   * Given by the server that runs the program, beside its inputs and never
   * among them: what a caller must not choose, such as whose rows it reads.
   */
  bound(): InputDef<TValue, TOptional, true> {
    return new InputDef({ ...this["~"], bound: true });
  }
}

const scalar =
  <TValue>(kind: InputKind) =>
  (): InputDef<TValue> =>
    new InputDef<TValue>({ kind });

/** The inputs a program can declare. */
export const input = {
  string: scalar<string>("string"),
  int: scalar<number>("int"),
  number: scalar<number>("number"),
  boolean: scalar<boolean>("boolean"),
  bigint: scalar<bigint>("bigint"),
  // Written out: another entry naming the library's own alias would have a
  // caller's declaration reach it through an unpublished file (TS2742).
  decimal: scalar<Decimal | string>("decimal"),
  dateTime: scalar<Date | string>("datetime"),
  date: scalar<Date | string>("date"),
  time: scalar<Date | string>("time"),
  blob: scalar<Uint8Array>("blob"),
  json: scalar<InputJsonValue>("json"),
  /** One of `values`. */
  enum: <const TValues extends readonly string[]>(
    values: TValues
  ): InputDef<TValues[number]> =>
    new InputDef({ kind: "enum", enumValues: [...values] }),
  /** The direction of an `orderBy`. */
  order: scalar<"asc" | "desc">("order"),
};

export type InputShape = Readonly<
  Record<string, InputDef<unknown, boolean, boolean>>
>;

type BoundName<TShape extends InputShape> = {
  [K in keyof TShape]: TShape[K]["~types"]["bound"] extends true ? K : never;
}[keyof TShape];

type OptionalName<TShape extends InputShape> = {
  [K in keyof TShape]: TShape[K]["~types"]["optional"] extends true ? K : never;
}[keyof TShape];

/** One key an input, `?` where it may be left out. */
export type ProgramValues<TShape extends InputShape> = {
  [K in Exclude<
    keyof TShape,
    OptionalName<TShape>
  >]: TShape[K]["~types"]["value"];
} & {
  [K in OptionalName<TShape>]?: TShape[K]["~types"]["value"] | undefined;
} extends infer TInput
  ? { [K in keyof TInput]: TInput[K] }
  : never;

/** What a caller passes: every input but those its server gives. */
export type ProgramInput<TShape extends InputShape> = ProgramValues<
  Omit<TShape, BoundName<TShape>>
>;

/** What the server that runs the program passes: its `.bound()` inputs. */
export type ProgramBound<TShape extends InputShape> = ProgramValues<
  Pick<TShape, BoundName<TShape>>
>;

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
