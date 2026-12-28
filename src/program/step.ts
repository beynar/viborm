/** An operation of several, and what a later one names of the row it leaves. */

import type { PendingOperation } from "@query-engine/pending-operation";
import {
  canonicalizeMaterializedDecimal,
  toDecimal,
} from "@validation/primitives/decimal-codec";
import type { Decimal } from "@validation/primitives/decimal-value";
import { isDate, isUint8Array } from "@validation/value-guards";
import type { AnswerLayout, Asked } from "./compile";
import {
  Placeholder,
  placeholderMeta,
  type RowInput,
  unknownYet,
} from "./input";
import { refuse } from "./token";

/**
 * The result a step carries for `define` alone: no value has it, and no
 * program answers with it.
 */
declare const STEP_RESULT: unique symbol;
export interface StepTag<TResult> {
  readonly [STEP_RESULT]: TResult;
}

/** A value a later step may be passed, as {@link PASSED_ON} names their scalars. */
type PassedOn = string | number | bigint | boolean | Date | Decimal;

/**
 * A step of a program: returned, the program answers with it. Of a step that
 * leaves one row, the row's fields are there for the steps after it to name.
 */
export type StepHandle<TResult> = StepTag<TResult> &
  (null extends TResult
    ? unknown
    : TResult extends PassedOn | readonly unknown[]
      ? unknown
      : {
          readonly [TField in keyof TResult as NonNullable<
            TResult[TField]
          > extends PassedOn
            ? TField
            : never]: TResult[TField];
        });

/** Adds an operation to the program: they run in order, all of them or none. */
export type ProgramStep = <TResult>(
  operation: PendingOperation<TResult>
) => StepHandle<TResult>;

/** Opaque result of `when` or `match`: carries its arm union for `define` alone. */
declare const BRANCH_RESULT: unique symbol;
declare const BRANCH_LEAF: unique symbol;
export interface BranchAnswer<TResult> {
  readonly [BRANCH_RESULT]: TResult;
}
/** A `BranchAnswer` whose arms return only leaves or `void`, valid inside composites. */
export interface BranchLeafAnswer<TResult> extends BranchAnswer<TResult> {
  readonly [BRANCH_LEAF]: true;
}

/** One operation or step handle that can answer a program or composite entry. */
export type AnswerLeaf = PendingOperation<unknown> | StepTag<unknown>;

/** One member of a composite record or tuple answer (flat 1-level). */
export type CompositeMember = AnswerLeaf | BranchLeafAnswer<unknown>;

/** Non-empty plain object of answering operations or steps. */
export type CompositeRecord = {
  readonly [key: string]: CompositeMember;
  readonly [key: symbol]: never;
};

/** Non-empty tuple of answering operations or steps. */
export type CompositeTuple = readonly [CompositeMember, ...CompositeMember[]];

/** What `build` may return: an operation, step, branch, composite, or nothing. */
export type ProgramAnswer =
  | AnswerLeaf
  | BranchAnswer<unknown>
  | CompositeRecord
  | CompositeTuple
  | void;

/** Rejects `{}` and symbol-only records while passing valid `ProgramAnswer` forms. */
export type ValidAnswer<TAnswer> = TAnswer extends
  | void
  | AnswerLeaf
  | BranchAnswer<unknown>
  | CompositeTuple
  ? TAnswer
  : TAnswer extends CompositeRecord
    ? [Exclude<keyof TAnswer, symbol>] extends [never]
      ? never
      : TAnswer
    : never;

/** What a program whose `build` returns it answers. */
export type AnswerOf<TAnswer> =
  TAnswer extends BranchAnswer<infer TResult>
    ? TResult
    : TAnswer extends StepTag<infer TResult>
      ? TResult
      : TAnswer extends PendingOperation<infer TResult>
        ? TResult
        : TAnswer extends readonly [unknown, ...unknown[]]
          ? { -readonly [K in keyof TAnswer]: AnswerOf<TAnswer[K]> }
          : TAnswer extends Record<string, unknown>
            ? {
                -readonly [K in Exclude<keyof TAnswer, symbol>]: AnswerOf<
                  TAnswer[K]
                >;
              }
            : void;

type NormalizeBranch<T> = [T] extends [never]
  ? never
  : T extends void
    ? undefined
    : AnswerOf<T>;

type IsLeafBranch<T> = [T] extends [
  AnswerLeaf | BranchLeafAnswer<unknown> | void,
]
  ? true
  : false;

export type BranchResult<TAnswer> =
  IsLeafBranch<TAnswer> extends true
    ? BranchLeafAnswer<NormalizeBranch<TAnswer>>
    : BranchAnswer<NormalizeBranch<TAnswer>>;

/** Condition accepted by `when`: a required boolean or an optional/nullable input. */
export type NullishCondition<T> = [Extract<T, null | undefined>] extends [never]
  ? never
  : T;

/** Conditional execution over a boolean, optional, or nullable input/server value. */
export interface ProgramWhen {
  <TThen extends ProgramAnswer>(
    condition: boolean,
    thenBranch: () => TThen & ValidAnswer<TThen>
  ): BranchResult<TThen | void>;
  <TThen extends ProgramAnswer, TElse extends ProgramAnswer>(
    condition: boolean,
    thenBranch: () => TThen & ValidAnswer<TThen>,
    elseBranch: () => TElse & ValidAnswer<TElse>
  ): BranchResult<TThen | TElse>;
  <T, TThen extends ProgramAnswer>(
    condition: NullishCondition<T>,
    thenBranch: (value: NonNullable<T>) => TThen & ValidAnswer<TThen>
  ): BranchResult<TThen | void>;
  <T, TThen extends ProgramAnswer, TElse extends ProgramAnswer>(
    condition: NullishCondition<T>,
    thenBranch: (value: NonNullable<T>) => TThen & ValidAnswer<TThen>,
    elseBranch: () => TElse & ValidAnswer<TElse>
  ): BranchResult<TThen | TElse>;
}

/** Exhaustive branching over a required, non-nullable enum or `order` input/server value. */
export type ProgramMatch = <
  const TKey extends string,
  TCases extends { readonly [K in TKey]: () => ProgramAnswer } & {
    readonly [K in Exclude<keyof TCases, TKey>]: never;
  },
>(
  discriminant: string extends TKey ? never : TKey,
  cases: TCases & {
    readonly [K in TKey]: () => ValidAnswer<ReturnType<TCases[K]>>;
  }
) => BranchResult<ReturnType<TCases[TKey]>>;

/** Maps a declared `type: "rows"` input to a `createMany({ data })` payload. */
export type ProgramEach = <TRow, TOut extends Record<string, unknown>>(
  series: RowInput<TRow>,
  template: (row: Readonly<TRow>) => TOut
) => TOut[];

/** The steps that leave exactly one row, or none and the program stops. */
const LEAVES_A_ROW: ReadonlySet<string> = new Set([
  "create",
  "update",
  "upsert",
  "delete",
  "findUniqueOrThrow",
  "findFirstOrThrow",
]);

/** The scalars whose text names one value: what a database can pass on. */
const PASSED_ON: ReadonlySet<string> = new Set([
  "string",
  "int",
  "bigint",
  "decimal",
  "datetime",
  "date",
  "time",
  "boolean",
  "enum",
]);

/** A field of the row an earlier step leaves. */
export class StepRef extends Placeholder {
  readonly step: number;
  readonly field: string;

  constructor(
    step: number,
    field: string,
    owner: symbol,
    scope: readonly number[] = []
  ) {
    super(owner, scope);
    this.step = step;
    this.field = field;
    Object.freeze(this);
  }
  protected unknown(): never {
    return unknownYet(`Step ${this.step}'s '${this.field}'`);
  }
}

/** The step each handle stands for, its program, and its lexical scope path. */
const steps = new WeakMap<
  object,
  { index: number; owner: symbol; scope: readonly number[] }
>();
/** Metadata for opaque branch answers returned by `when` and `match`. */
const branches = new WeakMap<
  object,
  {
    owner: symbol;
    scope: readonly number[];
    layout: AnswerLayout;
    leafOnly: boolean;
  }
>();
/** Metadata for opaque row series returned by `each()`. */
const rowSeries = new WeakMap<
  object,
  {
    readonly owner: symbol;
    readonly scope: readonly number[];
    readonly slot: number;
    readonly name: string;
    readonly template: Readonly<Record<string, unknown>>;
  }
>();
// What is no object is no key, and none is found.
const handled = (value: unknown) => steps.get(value as object);
export const stepOf = (value: unknown): number | undefined =>
  handled(value)?.index;
export const branchOf = (value: unknown) => branches.get(value as object);
export const seriesOf = (value: unknown) => rowSeries.get(value as object);

/** Creates an opaque handle for the result of `when` or `match`. */
export function createBranchAnswer(
  owner: symbol,
  scope: readonly number[],
  layout: AnswerLayout,
  leafOnly: boolean
): object {
  const token = Object.freeze(new BranchTarget());
  branches.set(token, { owner, scope, layout, leafOnly });
  return token;
}

class BranchTarget {}

/** Creates an opaque handle for the result of `each()`. */
export function createRowSeries(
  owner: symbol,
  scope: readonly number[],
  slot: number,
  name: string,
  template: Readonly<Record<string, unknown>>
): object {
  const token = Object.freeze(new RowSeriesTarget());
  rowSeries.set(token, { owner, scope, slot, name, template });
  return token;
}

class RowSeriesTarget {}

/** The program `value` stands for something of, where it does. */
export const ownerOf = (value: unknown): symbol | undefined =>
  placeholderMeta(value)?.owner ??
  handled(value)?.owner ??
  branchOf(value)?.owner ??
  seriesOf(value)?.owner;

/** The lexical scope path where `value` was created, where it carries one. */
export const scopeOf = (value: unknown): readonly number[] | undefined =>
  placeholderMeta(value)?.scope ??
  handled(value)?.scope ??
  branchOf(value)?.scope ??
  seriesOf(value)?.scope;

/** Whether `ancestor` is a prefix of `descendant`. */
export const isAncestorScope = (
  ancestor: readonly number[],
  descendant: readonly number[]
): boolean =>
  ancestor.length <= descendant.length &&
  ancestor.every((id, index) => descendant[index] === id);

export interface AdmittedArgument {
  readonly name: string;
  readonly extension: string;
}

const typedArrayPrototype: object = Object.getPrototypeOf(Uint8Array.prototype);

const viewBuffer = (value: ArrayBufferView): ArrayBufferLike => {
  try {
    return Reflect.get(typedArrayPrototype, "buffer", value);
  } catch {
    return Reflect.get(DataView.prototype, "buffer", value);
  }
};

const opaqueMessage = ({ name, extension }: AdmittedArgument): string =>
  `Admitted argument '${name}' of extension '${extension}' cannot hold an accessor, opaque class instance, or function: return plain data from its schema.`;

/** Refuses any program placeholder or handle concealed inside an extension argument before admission. */
export function forbidPlaceholders(
  value: unknown,
  seen = new Set<object>()
): void {
  if (ownerOf(value) !== undefined)
    refuse(
      "A program input, step, or branch cannot be passed inside an extension argument."
    );
  if (value === null || typeof value !== "object" || seen.has(value)) return;
  seen.add(value);
  if (value instanceof Map) {
    let entries: Iterable<[unknown, unknown]>;
    try {
      entries = Map.prototype.entries.call(value);
    } catch {
      refuse(
        "An extension argument cannot hold a proxied or invalid collection."
      );
    }
    for (const [k, v] of entries) {
      forbidPlaceholders(k, seen);
      forbidPlaceholders(v, seen);
    }
  } else if (value instanceof Set) {
    let items: Iterable<unknown>;
    try {
      items = Set.prototype.values.call(value);
    } catch {
      refuse(
        "An extension argument cannot hold a proxied or invalid collection."
      );
    }
    for (const item of items) forbidPlaceholders(item, seen);
  } else if (ArrayBuffer.isView(value)) {
    forbidPlaceholders(viewBuffer(value), seen);
  }
  for (const key of Reflect.ownKeys(value)) {
    const desc = Object.getOwnPropertyDescriptor(value, key);
    if (desc && "value" in desc) forbidPlaceholders(desc.value, seen);
    forbidPlaceholders(Reflect.get(value, key), seen);
  }
}

function copyOwnDataProperties(
  source: object,
  target: object,
  admitted: AdmittedArgument,
  copies: Map<object, unknown>,
  skipKey?: string
): void {
  for (const key of Reflect.ownKeys(source)) {
    if (key === skipKey) continue;
    const desc = Object.getOwnPropertyDescriptor(source, key);
    if (!(desc && "value" in desc)) refuse(opaqueMessage(admitted));
    const member = Reflect.get(source, key);
    if (!Object.is(member, desc.value)) refuse(opaqueMessage(admitted));
    const materialized = materializeAdmitted(member, admitted, copies);
    Object.defineProperty(target, key, {
      configurable: true,
      enumerable: Boolean(desc.enumerable),
      value: materialized,
      writable: true,
    });
  }
}

/**
 * Materializes a fresh, inspectable representation of an admitted unbound
 * extension argument so static handlers and row-scope rules never touch a
 * user-supplied Proxy, tainted backing buffer, opaque class instance,
 * accessor, or closure.
 */
export function materializeAdmitted(
  value: unknown,
  admitted: AdmittedArgument,
  copies = new Map<object, unknown>()
): unknown {
  if (ownerOf(value) !== undefined)
    refuse(
      "A program input, step, or branch cannot be passed inside an extension argument."
    );
  if (typeof value === "function") refuse(opaqueMessage(admitted));
  if (value === null || typeof value !== "object") return value;
  if (copies.has(value)) return copies.get(value);
  const proto: object | null = Object.getPrototypeOf(value);
  if (proto === Object.prototype || proto === null) {
    const copy: object = proto === null ? Object.create(null) : {};
    copies.set(value, copy);
    copyOwnDataProperties(value, copy, admitted, copies);
    return copy;
  }
  if (Array.isArray(value) && proto === Array.prototype) {
    const lenDesc = Object.getOwnPropertyDescriptor(value, "length");
    const len = Reflect.get(value, "length");
    if (typeof len !== "number" || !Object.is(len, lenDesc?.value))
      refuse(opaqueMessage(admitted));
    let copy: unknown[];
    try {
      copy = new Array(len);
    } catch {
      refuse(opaqueMessage(admitted));
    }
    copies.set(value, copy);
    copyOwnDataProperties(value, copy, admitted, copies, "length");
    if (copy.length !== len) refuse(opaqueMessage(admitted));
    return copy;
  }
  if (value instanceof Map) {
    if (proto !== Map.prototype || Reflect.ownKeys(value).length > 0)
      refuse(opaqueMessage(admitted));
    let entries: Iterable<[unknown, unknown]>;
    try {
      entries = Map.prototype.entries.call(value);
    } catch {
      refuse(opaqueMessage(admitted));
    }
    const copy = new Map<unknown, unknown>();
    copies.set(value, copy);
    for (const [k, v] of entries)
      copy.set(
        materializeAdmitted(k, admitted, copies),
        materializeAdmitted(v, admitted, copies)
      );
    return copy;
  }
  if (value instanceof Set) {
    if (proto !== Set.prototype || Reflect.ownKeys(value).length > 0)
      refuse(opaqueMessage(admitted));
    let items: Iterable<unknown>;
    try {
      items = Set.prototype.values.call(value);
    } catch {
      refuse(opaqueMessage(admitted));
    }
    const copy = new Set<unknown>();
    copies.set(value, copy);
    for (const item of items)
      copy.add(materializeAdmitted(item, admitted, copies));
    return copy;
  }
  if (isDate(value) && proto === Date.prototype) {
    if (Reflect.ownKeys(value).length > 0) refuse(opaqueMessage(admitted));
    const copy = new Date(Date.prototype.getTime.call(value));
    copies.set(value, copy);
    return copy;
  }
  if (isUint8Array(value) && proto === Uint8Array.prototype) {
    const backing: object = Reflect.get(typedArrayPrototype, "buffer", value);
    const len: number = Reflect.get(typedArrayPrototype, "byteLength", value);
    if (
      Object.getPrototypeOf(backing) !== ArrayBuffer.prototype ||
      Reflect.ownKeys(backing).length > 0 ||
      Reflect.ownKeys(value).length !== len
    )
      refuse(opaqueMessage(admitted));
    try {
      const copy = new Uint8Array(len);
      Uint8Array.prototype.set.call(copy, value);
      copies.set(value, copy);
      return copy;
    } catch {
      refuse(opaqueMessage(admitted));
    }
  }
  const decimalText = canonicalizeMaterializedDecimal(value);
  if (
    decimalText !== undefined &&
    Object.getPrototypeOf(proto) === Object.prototype
  ) {
    if (Reflect.ownKeys(value).length !== 1) refuse(opaqueMessage(admitted));
    const copy = toDecimal(decimalText);
    copies.set(value, copy);
    return copy;
  }
  refuse(opaqueMessage(admitted));
}

/**
 * What stands for step `index` of the program `owner`, `asked`: each field of
 * its row, once.
 */
export function stepHandle(
  index: number,
  asked: Asked,
  owner: symbol,
  scope: readonly number[] = []
): object {
  const refs = new Map<string, StepRef>();
  const unknown = (): never => unknownYet(`Step ${index}`);
  const handle = new Proxy(Object.freeze(new StepTarget()), {
    ownKeys: unknown,
    get(_, name) {
      // A field first: one may have the name of what a protocol asks for.
      if (typeof name === "symbol" || !Object.hasOwn(asked.scalars, name)) {
        // Whoever awaits a value asks it for `then`, whoever prints it for its tag.
        if (name === "then" || name === Symbol.toStringTag) return undefined;
        if (typeof name === "symbol" || name === "toJSON") return unknown();
      }
      let ref = refs.get(name);
      if (!ref) {
        requireField(index, asked, name);
        ref = new StepRef(index, name, owner, scope);
        refs.set(name, ref);
      }
      return ref;
    },
  });
  steps.set(handle, { index, owner, scope });
  return handle;
}

/** Refuses step `index`, `asked`, in a sentence about it. */
export const refuseStep = (
  {
    index,
    asked: { model, operation },
  }: { readonly index: number; readonly asked: Asked },
  reason: string
): never => refuse(`Step ${index} ('${model}.${operation}') ${reason}.`);

/** No plain record: nothing takes a step apart. */
class StepTarget {}

function requireField(index: number, asked: Asked, field: string): void {
  const { operation, args, scalars } = asked;
  const cannot = (reason: string) => refuseStep({ index, asked }, reason);
  if (!LEAVES_A_ROW.has(operation))
    cannot(
      `has no '${field}' to pass on: it may leave no row, or several. Use an operation that leaves one`
    );
  const { select, omit } = args as Partial<
    Record<"select" | "omit", Record<string, unknown>>
  >;
  if (!Object.hasOwn(scalars, field)) cannot(`has no scalar field '${field}'`);
  if ((select && select[field] !== true) || omit?.[field] === true)
    cannot(`does not select '${field}'`);
  const { type, array } = scalars[field]!["~"].state;
  if (array || !PASSED_ON.has(type))
    cannot(
      `cannot pass on '${field}': no text names the value of ${array ? "a list" : `a ${type}`} exactly`
    );
}
