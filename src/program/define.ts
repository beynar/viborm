import type { ClientTypeState } from "@client/client";
import { TransactionBoundDriver } from "@drivers/driver";
import type { AnyDriver } from "@drivers/exports";
import {
  NotFoundError,
  QueryError,
  UnsupportedOperationError,
  ValidationError,
} from "@errors";
import type { PlacedArgument } from "@extensions/contract";
import { GatedFieldRefusal } from "@extensions/gates";
import type { ExtensionStateConstraint } from "@extensions/methods";
import { createFailureError } from "@query-engine/batch-error-attribution";
import {
  observePendingOperations,
  PendingOperation,
} from "@query-engine/pending-operation";
import type { QueryEngine } from "@query-engine/query-engine";
import type { Operation } from "@query-engine/raptor3/shared/schema";
import { scalarsOf } from "@query-engine/raptor3/shared/terms";
import {
  readTransactionOperation,
  transactionOperationOwner,
} from "@query-engine/transaction-operation";
import { isPlainRecord } from "@validation/value-guards";
import { type Asked, compileProgram } from "./compile";
import { driverSend } from "./driver-send";
import { isProgramError, type ProgramError } from "./error";
import {
  Hole,
  type InputShape,
  type ProgramBound,
  type ProgramInput,
  type ProgramValues,
  parseInputSpec,
} from "./input";
import { run } from "./run";
import type { Declared } from "./statement";
import {
  type AnswerOf,
  ownerOf,
  type ProgramAnswer,
  type ProgramStep,
  stepHandle,
  stepOf,
} from "./step";
import { refuse, rewrite } from "./token";
import type { CompiledPlan, ProgramArguments } from "./types";

/**
 * An operation compiled once: called with its inputs, and with what the server
 * gives where it takes any, it answers what the operation answers.
 */
export interface Program<TInput, TResult, TBound = Record<never, never>> {
  (...given: ProgramArguments<TInput, TBound>): Promise<TResult>;
  /** The plan as JSON data, for `run` of `viborm/program/run`. */
  compile(): CompiledPlan<TInput, TResult, TBound>;
}

/** What `db.$as(actor, scopes)` would bind, which each call of a program is given. */
type ActorOfClient<TDb> = TDb extends {
  $as(actor: infer TActor, scopes?: readonly (infer TScope)[]): unknown;
}
  ? { readonly actor: TActor; readonly scopes?: readonly TScope[] }
  : Record<never, never>;

/** The arguments `bound(schema)` declares: those no operation takes. */
type BoundArguments<TArguments> = {
  readonly [K in keyof TArguments as RequiredWhereBound<
    TArguments[K]
  > extends true
    ? K
    : never]: ValueOfArgument<TArguments[K]>;
} & {
  readonly [K in keyof TArguments as RequiredWhereBound<TArguments[K]> extends
    | true
    | undefined
    ? never
    : K]?: ValueOfArgument<TArguments[K]>;
};
type ValueOfArgument<TArgument> =
  TArgument extends PlacedArgument<infer TValue> ? TValue : never;
/** Whether a bound argument must be there; `undefined` for one a call passes. */
type RequiredWhereBound<TArgument> =
  TArgument extends PlacedArgument<
    unknown,
    unknown,
    infer TPlaced,
    infer TRequired
  >
    ? [TPlaced] extends [never]
      ? TRequired
      : undefined
    : undefined;

/** What a client's own extensions bind, and what its policy does. */
type BoundOfClient<TDb> = ActorOfClient<TDb> &
  (TDb extends ClientTypeState<
    infer _,
    infer X extends ExtensionStateConstraint
  >
    ? BoundArguments<X["args"]>
    : Record<never, never>);

/** Everything the server gives: what the client binds, and the `bound` inputs. */
type ServerValues<TDb, TShape extends InputShape> = BoundOfClient<TDb> &
  ProgramBound<TShape> extends infer TBound
  ? { [K in keyof TBound]: TBound[K] }
  : never;

/**
 * Compiles what `build` describes over `inputs`, where it takes any: the
 * operation it returns, or the ones it hands to `step`, which run in order, all
 * of them or none. What a program cannot hold is refused here, never at a call.
 */
export function define<
  TDb extends { readonly $driver: AnyDriver },
  TAnswer extends ProgramAnswer,
>(
  db: TDb,
  build: (step: ProgramStep) => TAnswer
): Program<
  Record<never, never>,
  AnswerOf<TAnswer>,
  ServerValues<TDb, Record<never, never>>
>;
export function define<
  TDb extends { readonly $driver: AnyDriver },
  const TShape extends InputShape,
  TAnswer extends ProgramAnswer,
>(
  db: TDb,
  inputs: TShape,
  build: (args: ProgramValues<TShape>, step: ProgramStep) => TAnswer
): Program<ProgramInput<TShape>, AnswerOf<TAnswer>, ServerValues<TDb, TShape>>;
export function define(
  db: object,
  ...described:
    | [build: (step: ProgramStep) => unknown]
    | [inputs: InputShape, build: (args: never, step: ProgramStep) => unknown]
): unknown {
  // Its operations would run as it answered with them: it is not called.
  if (Object.prototype.toString.call(described.at(-1)) === ASYNC)
    return refuse("A program builder must be synchronous, not async.");
  const [inputs, build] =
    described.length === 1
      ? [{}, (_: never, step: ProgramStep) => described[0](step)]
      : described;
  if (!isPlainRecord(inputs))
    return refuse(
      'A program names its inputs in a plain object: `define(db, { id: "string" }, (args) => ...)`.'
    );
  for (const key of Reflect.ownKeys(inputs))
    if (
      typeof key === "symbol" ||
      !Object.prototype.propertyIsEnumerable.call(inputs, key)
    )
      refuse(
        `Input '${String(key)}' is a symbol or not enumerable: name each input with an ordinary key.`
      );
  // In one order, whatever the one they are written in: a plan's hash holds it.
  const declared: Declared = Object.entries(inputs)
    .map(([name, spec]) => [name, parseInputSpec(name, spec)] as const)
    .sort(
      ([oneName, one], [otherName, other]) =>
        Number(one.bound === true) - Number(other.bound === true) ||
        (oneName < otherName ? -1 : 1)
    );
  const owner = Symbol("program");
  const holes = Object.fromEntries(
    declared.map(([name], index) => [name, new Hole(index, name, owner)])
  );
  const steps: Asked[] = [];
  const created: PendingOperation<unknown>[] = [];
  const added = new Set<unknown>();
  let engine: QueryEngine | undefined;
  const requireOwn = (value: unknown): unknown => {
    if ((ownerOf(value) ?? owner) !== owner)
      refuse(
        "An input or a step of another program has no value in this one: use only what its own function is given."
      );
    return value;
  };
  const add = (operation: unknown): number => {
    const owned = askedOf(db, operation);
    if (added.has(operation))
      return refuse(
        "An operation can only be added to a program once: return the handle `step` gave you."
      );
    rewrite(owned.asked.args, requireOwn);
    engine = owned.engine;
    added.add(operation);
    return steps.push(owned.asked) - 1;
  };
  // A hole stands where a value of its input will: `build` only places it.
  const answer: unknown = requireOwn(
    observePendingOperations(
      (operation) => created.push(operation),
      () =>
        build(
          holes as never,
          ((operation) => {
            const index = add(operation);
            return stepHandle(index, steps[index]!, owner);
          }) as ProgramStep
        )
    )
  );
  // Without a step, nothing returned is no operation at all.
  const answering =
    answer === undefined && steps.length > 0
      ? undefined
      : (stepOf(answer) ?? add(answer));
  for (const operation of created) {
    const { clientId, model, unit } = transactionOperationOwner(operation);
    if (clientId(operation) === engine!.clientId && !added.has(operation))
      refuse(
        `'${model(operation)}.${unit(operation).operation}' is created and left out of the program: pass it to \`step\`, or return it.`
      );
  }
  const { body, compile } = compileProgram<unknown, unknown, unknown>(
    engine!,
    declared,
    steps,
    answering
  );
  const asked = steps[answering ?? 0]!;
  const send = driverSend(engine!.driver, asked);
  const call = async (
    ...given: ProgramArguments<unknown, unknown>
  ): Promise<unknown> => {
    try {
      return await run(send, body, ...given);
    } catch (error) {
      throw isProgramError(error) ? asLibraryError(error, asked) : error;
    }
  };
  return Object.assign(call, { compile });
}

const ASYNC = "[object AsyncFunction]";

/** The engine of `db`, and what `operation`, one of its own, asks of it. */
function askedOf(
  db: object,
  operation: unknown
): { engine: QueryEngine; asked: Asked } {
  const owner =
    operation instanceof PendingOperation &&
    readTransactionOperation(operation);
  if (!owner)
    return refuse(
      "A program describes operations of a model: `define(db, inputs, (args, step) => db.user.findMany(...))`."
    );
  const engine: QueryEngine | undefined = Reflect.get(
    db,
    owner.scopeId(operation)
  );
  if (!engine)
    return refuse(
      "A program is described with the client it is defined on: `define(db, inputs, (args) => db...)`."
    );
  if (engine.driver instanceof TransactionBoundDriver)
    return refuse(
      "A program is defined on the root client, not inside $transaction."
    );
  // `$as` keeps the scope: an operation of the view it answers is told apart.
  if (engine.bound ?? owner.bound(operation))
    return refuse(
      "Define a program on the unbound client and pass server-bound values at each call."
    );
  const model = owner.model(operation);
  return {
    engine,
    asked: {
      model,
      verb: owner.operation(operation) as Operation,
      // The verb its caller wrote, `OrThrow` included.
      operation: owner.unit(operation).operation!,
      args: operation.getArgs(),
      scalars: scalarsOf(engine.route.queries.schema.schema[model]!),
    },
  };
}

/** What the library raises where the operation itself is asked. */
export function asLibraryError(
  error: ProgramError,
  { verb, ...asked }: Omit<Asked, "args" | "scalars">
): Error {
  // A guard names the model and the operation it stands for.
  const { code, message, path, meta } = error;
  const { model = asked.model, operation = asked.operation } = error;
  if (meta?.gatedField)
    return new GatedFieldRefusal(path!).refusal(verb, model);
  switch (code) {
    case "NOT_FOUND":
      return new NotFoundError(model, operation);
    case "FORBIDDEN":
    case "ASSERTION_FAILED": {
      const { kind, reason } = meta!;
      return createFailureError(
        { kind: kind!, message, relation: path, reason, raceable: false },
        model,
        operation
      );
    }
    case "INVALID_INPUT":
      return new ValidationError(verb, [{ path: path ?? "", message }], {
        meta: { model },
      });
    case "INVALID_RESULT":
      return new QueryError(message, { meta: { model, operation, ...meta } });
    default:
      return new UnsupportedOperationError(message, {
        meta: { model, operation, ...meta },
      });
  }
}
