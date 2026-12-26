/** An operation of several, and what a later one names of the row it leaves. */

import type { PendingOperation } from "@query-engine/pending-operation";
import type { Decimal } from "@validation/primitives/decimal-value";
import type { Asked } from "./compile";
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

/** What `build` may return: the operation or the step that answers, or nothing. */
export type ProgramAnswer = PendingOperation<unknown> | StepTag<unknown> | void;

/** What a program whose `build` returns it answers. */
export type AnswerOf<TAnswer> =
  TAnswer extends StepTag<infer TResult>
    ? TResult
    : TAnswer extends PendingOperation<infer TResult>
      ? TResult
      : void;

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

const unknownYet = (label: string): never => {
  throw new TypeError(
    `${label} has no value while a program is defined: pass it to a later step as it is.`
  );
};

/** A field of the row an earlier step leaves. */
export class StepRef {
  readonly step: number;
  readonly field: string;

  constructor(step: number, field: string) {
    this.step = step;
    this.field = field;
  }
  [Symbol.toPrimitive](): never {
    return unknownYet(`Step ${this.step}'s '${this.field}'`);
  }
  toJSON(): never {
    return unknownYet(`Step ${this.step}'s '${this.field}'`);
  }
}

/** The step each handle stands for. */
const steps = new WeakMap<object, number>();
export const stepOf = (value: unknown): number | undefined =>
  typeof value === "object" && value !== null ? steps.get(value) : undefined;

/** What stands for step `index`, `asked`: each field of its row, once. */
export function stepHandle(index: number, asked: Asked): object {
  const refs = new Map<string, StepRef>();
  const unknown = (): never => unknownYet(`Step ${index}`);
  const handle = new Proxy(new StepTarget(), {
    ownKeys: unknown,
    get(_, name) {
      // Whoever awaits a value asks it for `then`, whoever prints it for its tag.
      if (name === "then" || name === Symbol.toStringTag) return undefined;
      if (typeof name === "symbol" || name === "toJSON") return unknown();
      let ref = refs.get(name);
      if (!ref) {
        requireField(index, asked, name);
        ref = new StepRef(index, name);
        refs.set(name, ref);
      }
      return ref;
    },
  });
  steps.set(handle, index);
  return handle;
}

/** No plain record: nothing takes a step apart. */
class StepTarget {}

function requireField(
  index: number,
  { model, operation, args, scalars }: Asked,
  field: string
): void {
  const cannot: (reason: string) => never = (reason) =>
    refuse(`Step ${index} ('${model}.${operation}') ${reason}.`);
  if (!LEAVES_A_ROW.has(operation))
    cannot(
      `has no '${field}' to pass on: it may leave no row, or several. Use an operation that leaves one`
    );
  const { select, omit } = args as {
    select?: Record<string, unknown>;
    omit?: Record<string, unknown>;
  };
  const scalar = scalars[field];
  if (!scalar) cannot(`has no scalar field '${field}'`);
  if ((select && select[field] !== true) || omit?.[field] === true)
    cannot(`does not select '${field}'`);
  const { type, array } = scalar["~"].state;
  if (array || !PASSED_ON.has(type))
    cannot(
      `cannot pass on '${field}': no text names the value of ${array ? "a list" : `a ${type}`} exactly`
    );
}
