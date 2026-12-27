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
import { canonicalizeMaterializedDecimal } from "@validation/primitives/decimal-codec";
import {
  isDate,
  isPlainPrototype,
  isPlainRecord,
  isUint8Array,
} from "@validation/value-guards";
import { type Asked, compileProgram } from "./compile";
import { driverSend } from "./driver-send";
import { isProgramError, type ProgramError } from "./error";
import {
  Hole,
  type InputShape,
  type ProgramParams,
  type ProgramPlaces,
  type ProgramValues,
  parseInputSpec,
  type ServerShape,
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
import type { CompiledPlan, ProgramArguments, ProgramCall } from "./types";

type Nothing = Record<never, never>;

/** What describes a program: its client, a place for each value, and `step`. */
export interface ProgramContext<TDb, TInput = Nothing, TServer = Nothing> {
  readonly db: TDb;
  /** What its caller passes. */
  readonly input: Readonly<TInput>;
  /** What the server that runs it gives. */
  readonly server: Readonly<TServer>;
  readonly step: ProgramStep;
}

/** What every program is: a call, and the plan it makes. */
type Planned<TInput, TResult, TBound> = ProgramCall<TInput, TResult, TBound> & {
  /** The compiled plan as JSON data, for `run` of `viborm/program/run`. */
  readonly plan: CompiledPlan<TInput, TResult, TBound>;
};
interface Fixed<TInput, TResult, TBound> {
  /** Fixes the server values once; each call then passes only caller inputs. */
  with(server: TBound): ProgramCall<TInput, TResult, Nothing>;
}

/**
 * An operation compiled once: called with its inputs, and with what the server
 * gives where it takes any, it answers what the operation answers.
 */
export type Program<TInput, TResult, TBound = Nothing> = Planned<
  TInput,
  TResult,
  TBound
> &
  ([keyof TBound] extends [never] ? unknown : Fixed<TInput, TResult, TBound>);

/** What `db.$as(actor, scopes)` would bind, which each call of a program is given. */
type ActorOfClient<TDb> = TDb extends {
  $as(actor: infer TActor, scopes?: readonly (infer TScope)[]): unknown;
}
  ? { readonly actor: TActor; readonly scopes?: readonly TScope[] }
  : Nothing;

/** The arguments `bound(schema)` declares, which no operation takes: the required ones, or the others. */
type BoundArguments<TArguments, TRequired extends boolean> = {
  readonly [K in keyof TArguments as TArguments[K] extends PlacedArgument<
    unknown,
    unknown,
    infer TPlaced,
    infer TMust
  >
    ? [TPlaced, TMust] extends [never, TRequired]
      ? K
      : never
    : never]: TArguments[K] extends PlacedArgument<infer TValue>
    ? TValue
    : never;
};

/** What a client's own extensions bind, and what its policy does. */
type BoundOfClient<TDb> = ActorOfClient<TDb> &
  (TDb extends ClientTypeState<
    infer _,
    infer X extends ExtensionStateConstraint
  >
    ? BoundArguments<X["args"], true> &
        Partial<BoundArguments<X["args"], false>>
    : Nothing);

/** Everything the server gives: what the client binds, and what is declared. */
type ServerValues<
  TDb,
  TShape extends InputShape | ServerShape,
> = BoundOfClient<TDb> & ProgramValues<TShape> extends infer TBound
  ? { [K in keyof TBound]: TBound[K] }
  : never;

type Section = "input" | "server";

/** Every key of `T`, distributed across union members. */
type KeysOf<T> = T extends unknown ? keyof T : never;

/** What `TParams` declares under `TKey`: nothing, where it is left out. */
type SectionOf<
  TParams extends ProgramParams,
  TKey extends Section,
> = TParams extends unknown
  ? TKey extends keyof TParams
    ? [TParams[TKey]] extends [undefined]
      ? Nothing
      : NonNullable<TParams[TKey]>
    : Nothing
  : never;

/**
 * What `define` answers for `TParams`, each member of a union apart. `with` is
 * there where the server gives anything, and may not be where `server` itself
 * may be left out (as in a `ProgramParams` that is not known).
 */
type ProgramOf<
  TDb,
  TParams extends ProgramParams,
  TAnswer,
> = TParams extends unknown
  ? Answering<
      ProgramValues<SectionOf<TParams, "input">>,
      AnswerOf<TAnswer>,
      ServerValues<TDb, SectionOf<TParams, "server">>,
      [keyof BoundOfClient<TDb>] extends [never]
        ? TParams extends { readonly server: object }
          ? true
          : false
        : true
    >
  : never;
type Answering<TInput, TResult, TBound, TFixes> = TFixes extends true
  ? Program<TInput, TResult, TBound>
  : Planned<TInput, TResult, TBound> &
      ([keyof TBound] extends [never]
        ? unknown
        : Partial<Fixed<TInput, TResult, TBound>>);

/**
 * `TParams` when it names no key outside `input` / `server`, otherwise
 * `ProgramParams` so an excess key on a literal is rejected. Intersecting with
 * `ProgramParams` keeps nested excess-property checks on spec objects.
 */
type OnlySections<TParams extends ProgramParams> = [TParams] extends [never]
  ? TParams
  : [Exclude<KeysOf<TParams>, Section>] extends [never]
    ? TParams & ProgramParams
    : ProgramParams;

/**
 * Compiles what `build` describes over `params`, where it takes any: the
 * operation it returns, or the ones it hands to `step`, which run in order, all
 * of them or none. What a program cannot hold is refused here, never at a call.
 */
export function define<
  TDb extends { readonly $driver: AnyDriver },
  TAnswer extends ProgramAnswer,
>(
  db: TDb,
  build: (context: ProgramContext<TDb>) => TAnswer
): Program<Nothing, AnswerOf<TAnswer>, ServerValues<TDb, Nothing>>;
export function define<
  TDb extends { readonly $driver: AnyDriver },
  const TParams extends ProgramParams,
  TAnswer extends ProgramAnswer,
>(
  db: TDb,
  params: OnlySections<TParams>,
  build: (
    context: ProgramContext<
      TDb,
      ProgramPlaces<SectionOf<TParams, "input">>,
      ProgramPlaces<SectionOf<TParams, "server">>
    >
  ) => TAnswer
): ProgramOf<TDb, TParams, TAnswer>;
export function define(
  db: object,
  ...described: [build: Build] | [params: ProgramParams, build: Build]
): unknown {
  const [params, build] =
    described.length === 1 ? [{}, described[0]] : described;
  // Its operations would run as it answered with them: it is not called.
  if (Object.prototype.toString.call(build) === ASYNC)
    return refuse("A program builder must be synchronous, not async.");
  if (!isPlainRecord(params))
    return refuse(
      'A program declares its parameters in a plain object: `define(db, { input: { id: "string" } }, ({ db, input }) => ...)`.'
    );
  const { input, server, ...others } = { ...params };
  for (const key of Reflect.ownKeys(others))
    refuse(
      `A program declares parameters under \`input\` and \`server\`, not '${String(key)}'.`
    );
  const owner = Symbol("program");
  const taken = declaredIn("input", input);
  const given = declaredIn("server", server);
  const holesOf = (names: Declared, first: number) =>
    Object.freeze(
      Object.fromEntries(
        names.map(([name], index) => [
          name,
          new Hole(first + index, name, owner),
        ])
      )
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
          Object.freeze({
            db,
            input: holesOf(taken, 0),
            server: holesOf(given, taken.length),
            step: ((operation) => {
              const index = add(operation);
              return stepHandle(index, steps[index]!, owner);
            }) as ProgramStep,
          })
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
  const { body, compile } = compileProgram<Values, unknown, Values>(
    engine!,
    [...taken, ...given],
    steps,
    answering
  );
  const asked = steps[answering ?? 0]!;
  const send = driverSend(engine!.driver, asked);
  const call = async (
    ...passed: ProgramArguments<Values, Values>
  ): Promise<unknown> => {
    try {
      return await run(send, body, ...passed);
    } catch (error) {
      throw isProgramError(error) ? asLibraryError(error, asked) : error;
    }
  };
  // Hashed where it is first read: a program that only runs never is.
  Object.defineProperty(call, "plan", { enumerable: true, get: compile });
  if (!(body.bound || body.scopes || server)) return call;
  return Object.assign(call, {
    // Snapshots the bound values once; `run` still refuses any non-object.
    with: (server: Values) => {
      const fixed = snapshot(server) as Values;
      return (input?: Values) => call(input, fixed);
    },
  });
}

/** A copy of what the server gives, which no later mutation reaches: one of each object, wherever it stands. */
function snapshot(
  value: unknown,
  copies = new Map<unknown, object>()
): unknown {
  if (
    value === null ||
    typeof value !== "object" ||
    canonicalizeMaterializedDecimal(value) !== undefined
  )
    return value;
  if (isDate(value)) return new Date(Date.prototype.getTime.call(value));
  if (isUint8Array(value)) return new Uint8Array(value);
  const known = copies.get(value);
  if (known) return known;
  if (Array.isArray(value)) {
    // Only numeric indices are copied: sparse holes stay holes and `__proto__` cannot hijack the array.
    const copy: unknown[] = new Array(value.length);
    copies.set(value, copy);
    for (let index = 0; index < value.length; index++)
      if (Object.hasOwn(value, index))
        copy[index] = snapshot(value[index], copies);
    return copy;
  }
  // Plain and foreign-realm records become null-prototype copies; class
  // instances keep their prototype so JSON validation still refuses them,
  // while all own string properties (enumerable or not) are snapshotted once.
  const copy: Values = Object.create(
    isPlainPrototype(value) ? null : Object.getPrototypeOf(value)
  );
  copies.set(value, copy);
  for (const key of Object.getOwnPropertyNames(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
    Object.defineProperty(copy, key, {
      configurable: true,
      enumerable: descriptor.enumerable,
      value: snapshot(value[key as keyof typeof value], copies),
      writable: true,
    });
  }
  return copy;
}

type Values = Record<string, unknown>;
type Build = (context: ProgramContext<object>) => unknown;

const ASYNC = "[object AsyncFunction]";

/**
 * What `shape` declares under `section`, by name and in the order of the names,
 * whatever the one they are written in: a plan's hash holds it.
 */
function declaredIn(section: Section, shape: unknown): Declared {
  if (shape === undefined) return [];
  if (!isPlainRecord(shape))
    return refuse(
      `A program names what it takes under '${section}' in a plain object: \`{ ${section}: { id: "string" } }\`.`
    );
  return Object.entries(shape)
    .map(
      ([name, spec]) =>
        [name, parseInputSpec(name, spec, section === "server")] as const
    )
    .sort(([one], [other]) => (one < other ? -1 : 1));
}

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
      "A program describes operations of a model: `define(db, { input }, ({ db, input }) => db.user.findMany(...))`."
    );
  const engine: QueryEngine | undefined = Reflect.get(
    db,
    owner.scopeId(operation)
  );
  if (!engine)
    return refuse(
      "A program is described with the client it is defined on: `define(db, ({ db }) => db...)`."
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
