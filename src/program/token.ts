/** An input where an operation names it, and the operation admitted with it there. */
import { UnsupportedOperationError, ValidationError } from "@errors";
import type { Arguments } from "@query-engine/raptor3/shared/schema";
import type { Sql } from "@sql";
import { keepValueNode } from "@validation/primitives/parameter";
import { FILTER_WITHOUT_OPERATION } from "@validation/scalars/negatable-filter";
import type { InputFacts } from "./input";
import type { Column } from "./samples";
import type { GenKind, InputKind } from "./types";

export function refuse(message: string): never {
  throw new UnsupportedOperationError(message);
}

/** What refuses a token the engine read as itself, or never read. */
export const NO_VALUE =
  "cannot stand there: the operation needs it before its SQL is written";

/**
 * An input where the operation names it: each place has its own. Its one
 * public field is what a schema that keeps no value node refuses it for.
 */
export class Token {
  readonly input: number;
  readonly #name: string;
  readonly #facts: InputFacts;
  readonly #path: string;

  constructor(input: number, name: string, facts: InputFacts, path: string) {
    this.input = input;
    this.#name = name;
    this.#facts = facts;
    this.#path = path;
  }

  get facts(): InputFacts {
    return this.#facts;
  }
  get path(): string {
    return this.#path;
  }
  /** The argument it stands for. */
  get key(): string {
    return this.#path.slice(this.#path.lastIndexOf(".") + 1);
  }
  /** What it stands for, at another place. */
  at(path: string): Token {
    return new Token(this.input, this.#name, this.#facts, path);
  }
  /** The same place once its value is known to be given and not null. */
  settled(): Token {
    const { kind, list, enumValues } = this.#facts;
    return new Token(
      this.input,
      this.#name,
      { kind, list, enumValues },
      this.#path
    );
  }
  refuse(reason: string): never {
    const end = reason.endsWith(".") ? "" : ".";
    return refuse(`Input '${this.#name}' at '${this.#path}' ${reason}${end}`);
  }
  /** Refuses a value of `kind` where `column` takes another. */
  fits(
    { kinds, enumValues: declared }: Column,
    kind: InputKind,
    enumValues: readonly string[] = []
  ): void {
    if (!kinds.includes(kind))
      this.refuse(`is ${kind}, and its column takes ${kinds.join(" or ")}`);
    const unknown =
      declared && enumValues.find((value) => !declared.includes(value));
    if (unknown !== undefined)
      this.refuse(`declares '${unknown}', which its enum does not have`);
  }
  /**
   * The engine compares a window with zero, whose sign is read beside it, and
   * tells the rows a call names by the text of their keys.
   */
  [Symbol.toPrimitive](hint: string): number | string {
    return hint === "string" ? this.text : 1;
  }
  /** One text for one value, wherever it stands. */
  protected get text(): string {
    return `input ${this.input}`;
  }
}

/**
 * What a rule reads of a value the client binds: the server gives it to each
 * call. A list where a rule spreads one is one operand, as an input's is.
 */
export class Given extends Token {
  map<T>(as: (member: Token) => T): T[] {
    return [as(this)];
  }
}

/** What a program makes of itself while it runs: a value of `source`, no input. */
export abstract class Made extends Token {
  readonly #label: string;
  readonly #source: Column;

  constructor(label: string, source: Column, path: string, nullable = false) {
    super(
      -1,
      label,
      {
        kind: source.spec.type as InputKind,
        ...(nullable && { nullable }),
        ...(source.enumValues && { enumValues: source.enumValues }),
      },
      path
    );
    this.#label = label;
    this.#source = source;
  }

  protected get label(): string {
    return this.#label;
  }
  protected get source(): Column {
    return this.#source;
  }
  protected override get text(): string {
    return this.#label;
  }
  override settled(): Token {
    return this;
  }
  override refuse(reason: string): never {
    return refuse(`${this.#label} at '${this.path}' ${reason}.`);
  }
  /** Refuses a column that would hold the value it is read as otherwise. */
  meets(column: Column): void {
    const { spec, native, enumValues } = this.#source;
    const { type, id, decimal } = spec;
    this.fits(column, type as InputKind, enumValues);
    const [mine, theirs] = [id, column.spec.id].map((one) =>
      JSON.stringify(one)
    );
    const plain = theirs === undefined && id?.representation === "text";
    if (mine !== theirs && !plain)
      this.refuse("meets an identifier of another format or storage");
    const other = column.spec.decimal;
    if (
      decimal &&
      other &&
      (decimal.scale !== other.scale || decimal.precision > other.precision)
    )
      this.refuse("meets a decimal of another scale or a lower precision");
    if (TEMPORAL.has(type) && native !== column.native)
      this.refuse("meets a column of another native type");
  }
}

const TEMPORAL: ReadonlySet<string> = new Set(["datetime", "date", "time"]);

/** What a bind of the plan generates. */
export interface Generator {
  readonly g: GenKind;
  readonly prefix?: string;
  readonly length?: number;
}

/** A value each call generates: one, however many places take it. */
export class GenToken extends Made {
  readonly #gen: Generator;
  /** The binds that make it, by how its column stores it. */
  readonly #binds: Map<string, number>;

  constructor(
    label: string,
    source: Column,
    path: string,
    gen: Generator,
    binds = new Map<string, number>()
  ) {
    super(label, source, path);
    this.#gen = gen;
    this.#binds = binds;
  }
  get gen(): Generator {
    return this.#gen;
  }
  get binds(): Map<string, number> {
    return this.#binds;
  }
  override at(path: string): GenToken {
    return new GenToken(this.label, this.source, path, this.#gen, this.#binds);
  }
}

/** A field of a row an earlier step left, read back in the database. */
export class Ref extends Made {
  readonly #read: Sql;

  constructor(
    label: string,
    source: Column,
    path: string,
    read: Sql,
    nullable: boolean
  ) {
    super(label, source, path, nullable);
    this.#read = read;
  }
  get read(): Sql {
    return this.#read;
  }
  override at(path: string): Ref {
    const { label, source, facts } = this;
    return new Ref(label, source, path, this.#read, facts.nullable === true);
  }
}

/** What {@link rewrite} leaves a member out for. */
export const LEFT_OUT = Symbol("left out");

/** `value` with each member `replace` answers for put in its place. */
export function rewrite(
  value: unknown,
  replace: (member: unknown, path: string) => unknown,
  path = ""
): unknown {
  const at = replace(value, path);
  if (at !== value) return at;
  if (Array.isArray(value)) {
    const members = value.map((member, index) =>
      rewrite(member, replace, path ? `${path}.${index}` : String(index))
    );
    return members.some((member, index) => member !== value[index])
      ? members
      : value;
  }
  if (value === null || typeof value !== "object") return value;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return value;
  let changed = false;
  const members: [string, unknown][] = [];
  for (const [key, member] of Object.entries(value)) {
    const next = rewrite(member, replace, path ? `${path}.${key}` : key);
    changed ||= next !== member;
    if (next !== LEFT_OUT) members.push([key, next]);
  }
  return changed ? Object.fromEntries(members) : value;
}

/** The tokens in `value`, in the order they are written. */
export function tokensIn(value: unknown): Token[] {
  const found: Token[] = [];
  rewrite(value, (member) => {
    if (member instanceof Token) found.push(member);
    return member;
  });
  return found;
}

export type Admit = (raw: unknown) => Arguments;

/** The issue a schema answered with, or the error itself where it is no such refusal. */
function issueOf(error: unknown): { path: string; message: string } {
  if (!(error instanceof ValidationError)) throw error;
  return error.issues[0]!;
}

/**
 * The operation admitted with its tokens in place, and each token judged where
 * it stands for no value: the schemas say whether the operation may be asked
 * without it, or with a null, as they say it of a call.
 */
export function admitOperation(
  admit: Admit,
  planted: unknown,
  /** The tokens an admissible sample stands for in `planted`. */
  sampled: readonly Token[] = []
): Arguments {
  const tokens = tokensIn(planted);
  for (const token of tokens) keepValueNode(token);
  let admitted: Arguments;
  try {
    admitted = admit(planted);
  } catch (error) {
    const { path, message } = issueOf(error);
    // A schema may answer for what holds the token, or for what the token holds.
    const blamed = [...tokens, ...sampled].find(
      (token) =>
        `${token.path}.`.startsWith(`${path}.`) ||
        path.startsWith(`${token.path}.`)
    );
    if (!blamed) throw error;
    return blamed.refuse(`cannot stand there: ${message}`);
  }
  const judge = (
    judged: readonly Token[],
    value: null | undefined,
    said: string
  ): void => {
    let asked = rewrite(planted, (member) =>
      member instanceof Token && judged.includes(member) ? value : member
    );
    for (;;) {
      try {
        admit(asked);
        return;
      } catch (error) {
        const { path, message } = issueOf(error);
        // A filter left with no operation says nothing, and neither does it.
        if (value !== undefined || !message.includes(FILTER_WITHOUT_OPERATION))
          judged[0]!.refuse(`cannot be ${said}: ${message}`);
        asked = rewrite(asked, (member, at) =>
          at === path ? undefined : member
        );
      }
    }
  };
  const optional = tokens.filter((token) => token.facts.optional);
  for (const token of optional) judge([token], undefined, "optional");
  if (optional.length > 1) judge(optional, undefined, "optional");
  for (const token of tokens)
    if (token.facts.nullable) judge([token], null, "nullable");
  return admitted;
}
