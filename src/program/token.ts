/** An input where an operation names it, and the operation admitted with it there. */
import { UnsupportedOperationError, ValidationError } from "@errors";
import type { Arguments } from "@query-engine/raptor3/shared/schema";
import type { Sql } from "@sql";
import { keepValueNode } from "@validation/primitives/parameter";
import { FILTER_WITHOUT_OPERATION } from "@validation/scalars/negatable-filter";
import { isPlainRecord } from "@validation/value-guards";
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
  readonly meridian?: "n" | "a";

  constructor(
    input: number,
    name: string,
    facts: InputFacts,
    path: string,
    meridian?: "n" | "a"
  ) {
    this.input = input;
    this.#name = name;
    this.#facts = facts;
    this.#path = path;
    if (meridian !== undefined) this.meridian = meridian;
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
    return new Token(this.input, this.#name, this.#facts, path, this.meridian);
  }
  /** The same place once its value is known to be given and not null. */
  settled(meridian?: "n" | "a"): Token {
    const { type, list, enumValues, dimension } = this.#facts;
    return new Token(
      this.input,
      this.#name,
      { type, list, enumValues, dimension },
      this.#path,
      meridian ?? this.meridian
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

/** One field of the current row inside an `each()` row series. */
export class RowFieldToken extends Token {
  readonly field: number;

  constructor(
    input: number,
    field: number,
    name: string,
    facts: InputFacts,
    path: string
  ) {
    super(input, name, facts, path);
    this.field = field;
  }
}

/** Rewritten `each()` row series carried as `data` of a `createMany` step. */
export class CompiledRowSeries {
  readonly slot: number;
  readonly name: string;
  readonly template: Record<string, unknown>;
  readonly row?: Record<string, unknown>;

  constructor(
    slot: number,
    name: string,
    template: Record<string, unknown>,
    row?: Record<string, unknown>
  ) {
    this.slot = slot;
    this.name = name;
    this.template = template;
    this.row = row;
  }
  withRow(row: Record<string, unknown>): CompiledRowSeries {
    return new CompiledRowSeries(this.slot, this.name, this.template, row);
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
  readonly label: string;
  readonly source: Column;

  constructor(label: string, source: Column, path: string, nullable = false) {
    super(
      -1,
      label,
      {
        type: source.spec.type as InputKind,
        ...(nullable && { nullable }),
        ...(source.enumValues && { enumValues: source.enumValues }),
      },
      path
    );
    this.label = label;
    this.source = source;
  }
  protected override get text(): string {
    return this.label;
  }
  override settled(): Token {
    return this;
  }
  override refuse(reason: string): never {
    return refuse(`${this.label} at '${this.path}' ${reason}.`);
  }
  /** Refuses a column that would hold the value it is read as otherwise. */
  meets(column: Column): void {
    const { spec, native, enumValues } = this.source;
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

/** A value each call (or each row in `each()`) generates: one, however many places take it. */
export class GenToken extends Made {
  readonly gen: Generator;
  /** True when generated fresh per row inside a `createMany({ data: each(...) })` series. */
  readonly perRow: boolean;
  /** The binds that make it, by how its column stores it. */
  readonly binds: Map<string, number>;

  constructor(
    label: string,
    source: Column,
    path: string,
    gen: Generator,
    binds = new Map<string, number>(),
    perRow = false
  ) {
    super(label, source, path);
    this.gen = gen;
    this.binds = binds;
    this.perRow = perRow;
  }
  override at(path: string): GenToken {
    return new GenToken(
      this.label,
      this.source,
      path,
      this.gen,
      this.binds,
      this.perRow
    );
  }
}

/** A field of a row an earlier step left, read back in the database. */
export class Ref extends Made {
  readonly read: Sql;

  constructor(
    label: string,
    source: Column,
    path: string,
    read: Sql,
    nullable = false
  ) {
    super(label, source, path, nullable);
    this.read = read;
  }
  override at(path: string): Ref {
    const { label, source, read, facts } = this;
    return new Ref(label, source, path, read, facts.nullable);
  }
}

/** `record`, each of its values as `of` answers it. */
export const mapValues = <T, R>(
  record: Readonly<Record<string, T>>,
  of: (value: T, key: string) => R
): Record<string, R> =>
  Object.fromEntries(
    Object.entries(record).map(([key, value]) => [key, of(value, key)])
  );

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
  if (!isPlainRecord(value)) return value;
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
  const visit = (member: unknown): unknown => {
    if (member instanceof Token) found.push(member);
    else if (member instanceof CompiledRowSeries)
      rewrite(member.template, visit);
    return member;
  };
  rewrite(value, visit);
  return found;
}

export type Admit = (raw: unknown) => Arguments;

/** The issue a schema answered with, or the error itself where it is no such refusal. */
const issueOf = (error: unknown): { path: string; message: string } => {
  if (error instanceof ValidationError) return error.issues[0]!;
  throw error;
};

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
        if (
          value === undefined &&
          message.includes(
            "JSON mode 'insensitive' requires string_* operator."
          )
        ) {
          asked = rewrite(asked, (member, at) =>
            at === `${path}.mode` ? undefined : member
          );
          continue;
        }
        // A point filter `{ equals: undefined }` fails the point shorthand arm with
        // "Unknown key: equals" before the filter object's FILTER_WITHOUT_OPERATION.
        if (
          value === undefined &&
          !message.includes(FILTER_WITHOUT_OPERATION)
        ) {
          const dot = path.lastIndexOf(".");
          const parent = dot > 0 ? path.slice(0, dot) : "";
          if (parent.startsWith("where.") || parent.includes(".where.")) {
            let parentObj: unknown;
            rewrite(asked, (member, at) => {
              if (at === parent) parentObj = member;
              return member;
            });
            if (
              isPlainRecord(parentObj) &&
              Object.values(parentObj).every((entry) => entry === undefined)
            ) {
              asked = rewrite(asked, (member, at) =>
                at === parent ? undefined : member
              );
              continue;
            }
          }
        }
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
