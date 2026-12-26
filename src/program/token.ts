/** An input where an operation names it, and the operation admitted with it there. */
import { UnsupportedOperationError, ValidationError } from "@errors";
import type { Arguments } from "@query-engine/raptor3/shared/schema";
import { keepValueNode } from "@validation/primitives/parameter";
import { FILTER_WITHOUT_OPERATION } from "@validation/scalars/negatable-filter";
import type { InputFacts } from "./input";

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
  /** The engine compares a window with zero: its sign is read beside it. */
  [Symbol.toPrimitive](): number {
    return 1;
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
export function admitOperation(admit: Admit, planted: unknown): Arguments {
  const tokens = tokensIn(planted);
  for (const token of tokens) keepValueNode(token);
  let admitted: Arguments;
  try {
    admitted = admit(planted);
  } catch (error) {
    const { path, message } = issueOf(error);
    // A schema may answer for what holds the token, or for what the token holds.
    const blamed = tokens.find(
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
