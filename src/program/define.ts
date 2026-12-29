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
import { FIELD_REF_BRAND } from "@schema/field-ref";
import { AnyNull, DbNull, JsonNull } from "@schema/json-null";
import { Sql } from "@sql";
import {
  canonicalizeMaterializedDecimal,
  toDecimal,
} from "@validation/primitives/decimal-codec";
import {
  isDate,
  isPlainPrototype,
  isPlainRecord,
  isRecord,
  isUint8Array,
} from "@validation/value-guards";
import {
  type AnswerLayout,
  type Asked,
  compileProgram,
  type SymbolicCond,
} from "./compile";
import { driverSend } from "./driver-send";
import { isProgramError, type ProgramError } from "./error";
import {
  Hole,
  type InputShape,
  type ProgramParams,
  type ProgramPlaces,
  type ProgramValues,
  parseInputSpec,
  RowFieldHole,
  type RowInput,
  type ServerShape,
} from "./input";
import { run } from "./run";
import type { Declared } from "./statement";
import {
  type AnswerOf,
  type BranchResult,
  branchOf,
  createBranchAnswer,
  createRowSeries,
  forbidPlaceholders,
  isAncestorScope,
  type NullishCondition,
  ownerOf,
  type ProgramAnswer,
  type ProgramEach,
  type ProgramMatch,
  type ProgramStep,
  type ProgramWhen,
  type StepHandle,
  scopeOf,
  seriesOf,
  stepHandle,
  stepOf,
  type ValidAnswer,
} from "./step";
import { refuse } from "./token";
import type { CompiledPlan, ProgramArguments, ProgramCall } from "./types";

type Nothing = Record<never, never>;

/** What describes a program: its client, a place for each value, `step`, `when`, `match`, and `each`. */
export interface ProgramContext<TDb, TInput = Nothing, TServer = Nothing> {
  readonly db: TDb;
  /** What its caller passes. */
  readonly input: Readonly<TInput>;
  /** What the server that runs it gives. */
  readonly server: Readonly<TServer>;
  readonly step: ProgramStep;
  readonly when: ProgramWhen;
  readonly match: ProgramMatch;
  readonly each: ProgramEach;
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

/** Client-bound `define` shortcut exposed by `store(client)`. */
export interface BoundDefine<TDb extends { readonly $driver: AnyDriver }> {
  <TAnswer extends ProgramAnswer>(
    build: (context: ProgramContext<TDb>) => TAnswer & ValidAnswer<TAnswer>
  ): Program<Nothing, AnswerOf<TAnswer>, ServerValues<TDb, Nothing>>;
  <const TParams extends ProgramParams, TAnswer extends ProgramAnswer>(
    params: OnlySections<TParams>,
    build: (
      context: ProgramContext<
        TDb,
        ProgramPlaces<SectionOf<TParams, "input">>,
        ProgramPlaces<SectionOf<TParams, "server">>
      >
    ) => TAnswer & ValidAnswer<TAnswer>
  ): ProgramOf<TDb, TParams, TAnswer>;
}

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
  build: (context: ProgramContext<TDb>) => TAnswer & ValidAnswer<TAnswer>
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
  ) => TAnswer & ValidAnswer<TAnswer>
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
  const allDeclared = [...taken, ...given];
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
  const opScopes = new WeakMap<object, readonly number[]>();
  const opOrder = new WeakMap<object, number>();
  const scopeStack: number[] = [];
  const condStack: SymbolicCond[] = [];
  let nextScope = 1;
  let nextOrder = 0;
  let lastAddedOrder = 0;
  let branchArms = 0;
  let engine: QueryEngine | undefined;
  const requireOwn = (value: unknown): void => {
    if ((ownerOf(value) ?? owner) !== owner)
      refuse(
        "An input or a step of another program has no value in this one: use only what its own function is given."
      );
    const createdScope =
      scopeOf(value) ??
      (value instanceof PendingOperation ? opScopes.get(value) : undefined);
    if (createdScope && !isAncestorScope(createdScope, scopeStack))
      refuse(
        "A value or operation created inside a branch cannot be used outside that branch: return the result of `when` or `match` directly."
      );
  };
  const add = (operation: unknown, placed = false): number => {
    requireOwn(operation);
    const owned = askedOf(db, operation);
    if (added.has(owned.operation))
      return refuse(
        "An operation can only be added to a program once: return the handle `step` gave you."
      );
    // Capture an immutable snapshot of the argument graph so later mutation
    // cannot bypass ownership/scope checks or introduce forward references.
    const stepsBefore = steps.length;
    const rawArgs = owned.asked.args;
    const placedArgs = owned.engine.extensionChain?.args?.placed(
      owned.asked.model,
      owned.asked.operation
    );
    const rawKeys = placedArgs?.length
      ? new Set(placedArgs.filter((a) => !a.bound).map((a) => a.name))
      : undefined;
    const args =
      isRecord(rawArgs) && isPlainPrototype(rawArgs)
        ? cloneRecord(rawArgs, requireOwn, new Set(), rawKeys)
        : cloneValue(rawArgs, requireOwn);
    const order = placed ? ++nextOrder : (opOrder.get(owned.operation) ?? 0);
    if (steps.length !== stepsBefore || order < lastAddedOrder)
      return refuse(
        `'${owned.asked.model}.${owned.asked.operation}' was created before an earlier operation or branch: pass it to \`step()\` where it belongs so execution order matches.`
      );
    lastAddedOrder = order;
    engine = owned.engine;
    added.add(owned.operation);
    const asked: Asked =
      condStack.length > 0
        ? { ...owned.asked, args, conds: [...condStack] }
        : { ...owned.asked, args };
    return steps.push(asked) - 1;
  };
  const resolveCompositeMember = (value: unknown): AnswerLayout => {
    requireOwn(value);
    const branched = branchOf(value);
    if (branched) {
      if (!branched.leafOnly)
        refuse(
          "A composite record or tuple member cannot contain a branch that returns another composite."
        );
      return branched.layout;
    }
    const existing = stepOf(value);
    return { kind: "step", step: existing ?? add(value) };
  };
  const resolveAnswer = (
    value: unknown,
    allowEmptyVoid: boolean
  ): { readonly layout: AnswerLayout; readonly leafOnly: boolean } => {
    requireOwn(value);
    if (value === undefined && (allowEmptyVoid || steps.length > 0))
      return { layout: { kind: "void" }, leafOnly: true };
    const branched = branchOf(value);
    if (branched)
      return { layout: branched.layout, leafOnly: branched.leafOnly };
    if (stepOf(value) !== undefined || value instanceof PendingOperation)
      return {
        layout: {
          kind: "step",
          step: stepOf(value) ?? add(value, !allowEmptyVoid),
        },
        leafOnly: true,
      };
    if (Array.isArray(value)) {
      if (Object.getPrototypeOf(value) !== Array.prototype)
        return refuse("A tuple answer must be a plain array.");
      const len = value.length;
      if (!isArrayLength(len))
        return refuse("A tuple answer must be a plain array.");
      if (len === 0)
        return refuse(
          "A tuple answer must contain at least one step or operation."
        );
      const items: AnswerLayout[] = [];
      for (let index = 0; index < len; index++) {
        if (!Object.hasOwn(value, index))
          refuse("A tuple answer cannot contain sparse holes.");
        items.push(resolveCompositeMember(value[index]));
      }
      if (
        Reflect.ownKeys(value).length !== len + 1 ||
        Object.keys(value).length !== len
      )
        return refuse(
          "A tuple answer cannot have extra, symbol, or non-enumerable properties."
        );
      return { layout: { kind: "tuple", items }, leafOnly: false };
    }
    if (isPlainRecord(value)) {
      if (Object.getOwnPropertySymbols(value).length > 0)
        return refuse("A record answer cannot have symbol keys.");
      const keys = Object.keys(value);
      if (Reflect.ownKeys(value).length !== keys.length)
        return refuse("A record answer cannot have non-enumerable properties.");
      if (keys.length === 0)
        return refuse(
          "A record answer must contain at least one step or operation."
        );
      if (Object.hasOwn(value, "__proto__"))
        return refuse("A record answer cannot use '__proto__' as a key.");
      const entries = keys.map(
        (key) => [key, resolveCompositeMember(value[key])] as const
      );
      return { layout: { kind: "record", entries }, leafOnly: false };
    }
    return {
      layout: { kind: "step", step: add(value) },
      leafOnly: true,
    };
  };
  const runArm = (
    cond: SymbolicCond,
    callback: unknown,
    label: string,
    passHole?: Hole
  ): { readonly layout: AnswerLayout; readonly leafOnly: boolean } => {
    if (typeof callback !== "function")
      return refuse(`${label} expects a synchronous function.`);
    if (Object.prototype.toString.call(callback) === ASYNC)
      return refuse(`${label} must be synchronous, not async.`);
    if (++branchArms > MAX_BRANCH_ARMS)
      return refuse(
        `A program cannot define more than ${MAX_BRANCH_ARMS} branch arms.`
      );
    const armScope = nextScope++;
    const stepsBefore = steps.length;
    scopeStack.push(armScope);
    condStack.push(cond);
    try {
      const returned = passHole ? callback(passHole) : callback();
      const resolved = resolveAnswer(returned, true);
      if (steps.length === stepsBefore && resolved.layout.kind === "void")
        return refuse(`${label} performs no operation and returns no answer.`);
      return resolved;
    } finally {
      condStack.pop();
      scopeStack.pop();
    }
  };
  const effectiveFacts = (hole: Hole) => {
    const base = allDeclared[hole.input]![1];
    return hole.narrowed
      ? { ...base, optional: undefined, nullable: undefined }
      : base;
  };
  function step<TResult>(
    operation: PendingOperation<TResult>
  ): StepHandle<TResult>;
  function step(operation: unknown): object {
    const index = add(operation, true);
    return stepHandle(index, steps[index]!, owner, [...scopeStack]);
  }
  function when<TThen extends ProgramAnswer>(
    condition: boolean,
    thenBranch: () => TThen & ValidAnswer<TThen>
  ): BranchResult<TThen | void>;
  function when<TThen extends ProgramAnswer, TElse extends ProgramAnswer>(
    condition: boolean,
    thenBranch: () => TThen & ValidAnswer<TThen>,
    elseBranch: () => TElse & ValidAnswer<TElse>
  ): BranchResult<TThen | TElse>;
  function when<T, TThen extends ProgramAnswer>(
    condition: NullishCondition<T>,
    thenBranch: (value: NonNullable<T>) => TThen & ValidAnswer<TThen>
  ): BranchResult<TThen | void>;
  function when<T, TThen extends ProgramAnswer, TElse extends ProgramAnswer>(
    condition: NullishCondition<T>,
    thenBranch: (value: NonNullable<T>) => TThen & ValidAnswer<TThen>,
    elseBranch: () => TElse & ValidAnswer<TElse>
  ): BranchResult<TThen | TElse>;
  function when(
    condition: unknown,
    thenBranch: unknown,
    elseBranch?: unknown
  ): unknown {
    requireOwn(condition);
    if (!(condition instanceof Hole && ownerOf(condition) === owner))
      return refuse(
        "`when` requires a declared boolean, optional, or nullable input or server value."
      );
    const facts = effectiveFacts(condition);
    let thenCond: SymbolicCond;
    let elseCond: SymbolicCond;
    let narrow = false;
    if (
      facts.type === "boolean" &&
      !facts.optional &&
      !facts.nullable &&
      !facts.list
    ) {
      thenCond = { kind: "bool", slot: condition.input, expect: "t" };
      elseCond = { kind: "bool", slot: condition.input, expect: "f" };
    } else if (facts.optional || facts.nullable) {
      thenCond = { kind: "exists", slot: condition.input, expect: "t" };
      elseCond = { kind: "exists", slot: condition.input, expect: "f" };
      narrow = true;
    } else {
      return refuse(
        `Input '${condition.name}' is required and non-boolean: \`when\` takes a boolean, optional, or nullable input.`
      );
    }
    const thenHole = narrow
      ? new Hole(
          condition.input,
          condition.name,
          owner,
          [...scopeStack, nextScope],
          true
        )
      : undefined;
    const thenRes = runArm(thenCond, thenBranch, "`when` branch", thenHole);
    const arms: [readonly SymbolicCond[], AnswerLayout][] = [
      [[thenCond], thenRes.layout],
    ];
    let leafOnly = thenRes.leafOnly;
    if (elseBranch !== undefined) {
      const elseRes = runArm(elseCond, elseBranch, "`when` else branch");
      arms.push([[elseCond], elseRes.layout]);
      leafOnly &&= elseRes.leafOnly;
    }
    return createBranchAnswer(
      owner,
      [...scopeStack],
      { kind: "cases", exhaustive: elseBranch !== undefined, arms },
      leafOnly
    );
  }
  function match<
    const TKey extends string,
    TCases extends { readonly [K in TKey]: () => ProgramAnswer } & {
      readonly [K in Exclude<keyof TCases, TKey>]: never;
    },
  >(
    discriminant: string extends TKey ? never : TKey,
    cases: TCases & {
      readonly [K in TKey]: () => ValidAnswer<ReturnType<TCases[K]>>;
    }
  ): BranchResult<ReturnType<TCases[TKey]>>;
  function match(discriminant: unknown, cases: unknown): unknown {
    requireOwn(discriminant);
    if (!(discriminant instanceof Hole && ownerOf(discriminant) === owner))
      return refuse(
        "`match` requires a declared required enum or `order` input or server value."
      );
    const facts = effectiveFacts(discriminant);
    if (
      (facts.type !== "enum" && facts.type !== "order") ||
      facts.optional ||
      facts.nullable ||
      facts.list
    )
      return refuse(
        `Input '${discriminant.name}' cannot be matched directly: \`match\` requires a non-optional, non-nullable, non-list enum or 'order' input.`
      );
    if (
      !isPlainRecord(cases) ||
      Reflect.ownKeys(cases).length !== Object.keys(cases).length
    )
      return refuse(
        "`match` expects a plain object mapping every value to a synchronous function."
      );
    const expected =
      facts.type === "order" ? ["asc", "desc"] : facts.enumValues!;
    const givenKeys = Object.keys(cases);
    for (const key of expected)
      if (!Object.hasOwn(cases, key))
        refuse(`\`match\` on '${discriminant.name}' is missing case '${key}'.`);
    for (const key of givenKeys)
      if (!expected.includes(key))
        refuse(
          `\`match\` on '${discriminant.name}' has unknown case '${key}'.`
        );
    const arms: [readonly SymbolicCond[], AnswerLayout][] = [];
    let leafOnly = true;
    for (const key of expected) {
      const armCond: SymbolicCond = {
        kind: "eq",
        slot: discriminant.input,
        expect: key,
      };
      const res = runArm(armCond, cases[key], `\`match\` case '${key}'`);
      arms.push([[armCond], res.layout]);
      leafOnly &&= res.leafOnly;
    }
    return createBranchAnswer(
      owner,
      [...scopeStack],
      { kind: "cases", exhaustive: true, arms },
      leafOnly
    );
  }
  function each<TRow, TOut extends Record<string, unknown>>(
    series: RowInput<TRow>,
    template: (row: Readonly<TRow>) => TOut
  ): TOut[];
  function each(series: unknown, templateFn: unknown): unknown {
    requireOwn(series);
    if (!(series instanceof Hole && ownerOf(series) === owner))
      return refuse(
        '`each` requires a declared `type: "rows"` input or server value.'
      );
    const facts = effectiveFacts(series);
    if (facts.type !== "rows")
      return refuse(
        `Input '${series.name}' is not a 'rows' input: \`each\` takes a declared \`type: "rows"\` input.`
      );
    if (facts.optional)
      return refuse(
        `Input '${series.name}' is optional: narrow it with \`when\` before passing it to \`each\`.`
      );
    if (typeof templateFn !== "function")
      return refuse("`each` expects a synchronous template function.");
    if (Object.prototype.toString.call(templateFn) === ASYNC)
      return refuse("`each` template must be synchronous, not async.");
    const outerScope = [...scopeStack];
    const eachScope = nextScope++;
    const createdBefore = created.length;
    const stepsBefore = steps.length;
    const armsBefore = branchArms;
    scopeStack.push(eachScope);
    let captured: Record<string, unknown>;
    try {
      const rowPlace = Object.freeze(
        Object.fromEntries(
          facts.fields!.map(([fieldName], fieldIndex) => [
            fieldName,
            new RowFieldHole(
              series.input,
              fieldIndex,
              `${series.name}.${fieldName}`,
              owner,
              [...scopeStack]
            ),
          ])
        )
      );
      const raw: unknown = templateFn(rowPlace);
      if (
        !isPlainRecord(raw) ||
        Reflect.ownKeys(raw).length !== Object.keys(raw).length
      )
        return refuse(
          "`each` template must return a plain object describing one row."
        );
      if (Object.hasOwn(raw, "__proto__"))
        return refuse("`each` template cannot use '__proto__' as a key.");
      // Deep-clone the template once before checking side-effect counters so
      // getters at any depth cannot smuggle operations, steps, or branches.
      const copy = cloneRecord(raw, (item) => {
        requireOwn(item);
        if (branchOf(item) || seriesOf(item))
          refuse(
            "An `each` template cannot contain a branch result or another `each()` series."
          );
      });
      if (
        created.length !== createdBefore ||
        steps.length !== stepsBefore ||
        branchArms !== armsBefore
      )
        return refuse(
          "An `each` template cannot create operations, steps, or branches: return one plain row object."
        );
      captured = Object.freeze(copy);
    } finally {
      scopeStack.pop();
    }
    return createRowSeries(
      owner,
      outerScope,
      series.input,
      series.name,
      captured
    );
  }
  // A hole stands where a value of its input will: `build` only places it.
  // Keep observation active through `resolveAnswer` so getters evaluated on
  // the returned operation or composite cannot smuggle unobserved operations.
  const { layout } = observePendingOperations(
    (operation) => {
      created.push(operation);
      opScopes.set(operation, [...scopeStack]);
      opOrder.set(operation, ++nextOrder);
    },
    () => {
      const answer: unknown = build(
        Object.freeze({
          db,
          input: holesOf(taken, 0),
          server: holesOf(given, taken.length),
          step,
          when,
          match,
          each,
        })
      );
      // Without a step, nothing returned is no operation at all.
      return resolveAnswer(answer, false);
    }
  );
  for (const operation of created) {
    const { clientId, model, unit } = transactionOperationOwner(operation);
    if (clientId(operation) === engine!.clientId && !added.has(operation))
      refuse(
        `'${model(operation)}.${unit(operation).operation}' is created and left out of the program: pass it to \`step\`, or return it.`
      );
  }
  const { body, compile, stepAt } = compileProgram<Values, unknown, Values>(
    engine!,
    allDeclared,
    steps,
    layout
  );
  const firstAnswerStep = (node: AnswerLayout): number | undefined => {
    if (node.kind === "step") return node.step;
    if (node.kind === "record") return firstAnswerStep(node.entries[0]![1]);
    if (node.kind === "tuple") return firstAnswerStep(node.items[0]!);
    if (node.kind === "cases") {
      for (const [, child] of node.arms) {
        const found = firstAnswerStep(child);
        if (found !== undefined) return found;
      }
    }
    return undefined;
  };
  const asked = steps[firstAnswerStep(layout) ?? 0]!;
  const send = driverSend(engine!.driver, asked);
  const call = async (
    ...passed: ProgramArguments<Values, Values>
  ): Promise<unknown> => {
    try {
      return await run(send, body, ...passed);
    } catch (error) {
      throw isProgramError(error)
        ? asLibraryError(
            error,
            (error.step !== undefined && stepAt.get(error.step)) || asked
          )
        : error;
    }
  };
  // Hashed where it is first read: a program that only runs never is.
  Object.defineProperty(call, "plan", { enumerable: true, get: compile });
  if (!(body.bound || body.scopes || server)) return call;
  const vectorSpec = vectorServerSpec(given);
  return Object.assign(call, {
    // Snapshots the bound values once; `run` still refuses any non-object.
    with: (server: Values) => {
      const fixed = snapshotServer(server, vectorSpec) as Values;
      return (input?: Values) => call(input, fixed);
    },
  });
}

const JSON_NULL_SENTINELS: ReadonlySet<unknown> = new Set([
  DbNull,
  JsonNull,
  AnyNull,
]);

/** Valid JS array length: an integer in `[0, 2^32 - 1]`, never coercing objects. */
const isArrayLength = (len: unknown): len is number =>
  typeof len === "number" && Number.isInteger(len) && len >= 0 && len < 2 ** 32;

/** Copies a live `Uint8Array`, leaving a detached view for validation to refuse cleanly. */
function cloneBytes(value: Uint8Array): Uint8Array {
  try {
    return new Uint8Array(value);
  } catch {
    return value;
  }
}

function guardCycle<T>(node: object, visiting: Set<object>, work: () => T): T {
  if (visiting.has(node))
    return refuse("A program operation cannot contain circular references.");
  visiting.add(node);
  try {
    return work();
  } finally {
    visiting.delete(node);
  }
}

/** Clones plain objects, arrays, and known value objects once, checking every visited node. */
function cloneValue(
  value: unknown,
  check: (item: unknown) => void,
  visiting = new Set<object>()
): unknown {
  check(value);
  if (value === null || typeof value !== "object") return value;
  if (ownerOf(value) !== undefined) return value;
  const decimalText = canonicalizeMaterializedDecimal(value);
  if (decimalText !== undefined) return toDecimal(decimalText);
  if (isDate(value)) return new Date(Date.prototype.getTime.call(value));
  if (isUint8Array(value)) return cloneBytes(value);
  if (JSON_NULL_SENTINELS.has(value)) return value;
  const refDesc =
    Object.keys(value).length === 0
      ? Object.getOwnPropertyDescriptor(value, FIELD_REF_BRAND)
      : undefined;
  if (refDesc && "value" in refDesc && isRecord(refDesc.value)) {
    const { model, field, type, list } = refDesc.value;
    return Object.freeze({
      [FIELD_REF_BRAND]: Object.freeze({ model, field, type, list }),
    });
  }
  if (value instanceof Sql)
    return guardCycle(value, visiting, () => {
      let strings: string[];
      let values: unknown[];
      try {
        ({ strings, values } = Sql.peek(value));
      } catch {
        return refuse(
          "A program operation cannot contain circular references."
        );
      }
      return new Sql(
        [...strings],
        values.map((member) => cloneValue(member, check, visiting))
      );
    });
  if (Array.isArray(value)) {
    const len = value.length;
    if (!isArrayLength(len))
      return refuse(
        "An array in a program operation must have a valid length."
      );
    return guardCycle(value, visiting, () =>
      Array.from({ length: len }, (_, index) =>
        cloneValue(value[index], check, visiting)
      )
    );
  }
  if (isPlainPrototype(value)) return cloneRecord(value, check, visiting);
  return refuse(
    "A program operation cannot hold a class instance or custom-prototype object: pass plain objects, arrays, and scalar values."
  );
}

function cloneRecord(
  record: object,
  check: (item: unknown) => void,
  visiting = new Set<object>(),
  rawKeys?: ReadonlySet<string>
): Record<string, unknown> {
  if (Reflect.ownKeys(record).length !== Object.keys(record).length)
    return refuse(
      "A program operation cannot have symbol or non-enumerable properties."
    );
  return guardCycle(record, visiting, () => {
    const copy: Record<string, unknown> = {};
    for (const [key, member] of Object.entries(record)) {
      let cloned: unknown;
      if (
        rawKeys?.has(key) &&
        isRecord(member) &&
        !isPlainPrototype(member) &&
        ownerOf(member) === undefined
      ) {
        forbidPlaceholders(member);
        cloned = member;
      } else cloned = cloneValue(member, check, visiting);
      Object.defineProperty(copy, key, {
        configurable: true,
        enumerable: true,
        value: cloned,
        writable: true,
      });
    }
    return copy;
  });
}

const INVALID_VALUE = Symbol("invalid");

/** Top-level server slot names that are vectors (`true`) or `rows` with vector field names. */
type VectorServerSpec = ReadonlyMap<
  PropertyKey,
  true | ReadonlySet<PropertyKey>
>;

function vectorServerSpec(declared: Declared): VectorServerSpec | undefined {
  let spec: Map<PropertyKey, true | ReadonlySet<PropertyKey>> | undefined;
  for (const [name, facts] of declared) {
    if (facts.type === "vector") (spec ??= new Map()).set(name, true);
    else if (facts.fields) {
      const fields = new Set<PropertyKey>(
        facts.fields
          .filter(([, f]) => f.type === "vector")
          .map(([fieldName]) => fieldName)
      );
      if (fields.size > 0) (spec ??= new Map()).set(name, fields);
    }
  }
  return spec;
}

/** Snapshots a vector array strictly from own data descriptors without invoking indexed getters. */
function snapshotVector(value: unknown, copies: Map<unknown, object>): unknown {
  if (!Array.isArray(value)) return snapshot(value, copies);
  const len = value.length;
  if (!isArrayLength(len)) return INVALID_VALUE;
  const copy: unknown[] = new Array(len);
  for (let index = 0; index < len; index++) {
    const desc = Object.getOwnPropertyDescriptor(value, index);
    if (!desc) continue;
    if ("value" in desc) copy[index] = desc.value;
    else
      Object.defineProperty(copy, index, {
        get: undefined,
        enumerable: desc.enumerable,
        configurable: true,
      });
  }
  return copy;
}

/** Snapshots a `rows` array whose elements have vector fields, keeping row copies independent of non-vector slots. */
function snapshotVectorRows(
  value: unknown,
  vectorFields: ReadonlySet<PropertyKey>,
  copies: Map<unknown, object>
): unknown {
  if (!Array.isArray(value)) return snapshot(value, copies);
  const len = value.length;
  if (!isArrayLength(len)) return INVALID_VALUE;
  const copy: unknown[] = new Array(len);
  for (let index = 0; index < len; index++) {
    if (!Object.hasOwn(value, index)) continue;
    const row = Reflect.get(value, index);
    if (
      row === null ||
      typeof row !== "object" ||
      Array.isArray(row) ||
      isDate(row) ||
      isUint8Array(row) ||
      canonicalizeMaterializedDecimal(row) !== undefined
    ) {
      copy[index] = snapshot(row, copies);
      continue;
    }
    const rowCopy: Values = Object.create(
      isPlainPrototype(row) ? null : Object.getPrototypeOf(row)
    );
    for (const key of Reflect.ownKeys(row)) {
      const descriptor = Object.getOwnPropertyDescriptor(row, key);
      if (!descriptor) continue;
      const rawVal = Reflect.get(row, key);
      Object.defineProperty(rowCopy, key, {
        configurable: true,
        enumerable: descriptor.enumerable,
        value: vectorFields.has(key)
          ? snapshotVector(rawVal, copies)
          : snapshot(rawVal, copies),
        writable: true,
      });
    }
    copy[index] = rowCopy;
  }
  return copy;
}

function snapshotServer(
  server: unknown,
  spec: VectorServerSpec | undefined
): unknown {
  if (
    !spec ||
    server === null ||
    typeof server !== "object" ||
    Array.isArray(server) ||
    isDate(server) ||
    isUint8Array(server)
  )
    return snapshot(server);
  const copies = new Map<unknown, object>();
  const copy: Values = Object.create(
    isPlainPrototype(server) ? null : Object.getPrototypeOf(server)
  );
  copies.set(server, copy);
  for (const key of Reflect.ownKeys(server)) {
    const descriptor = Object.getOwnPropertyDescriptor(server, key);
    if (!descriptor) continue;
    const rawVal = Reflect.get(server, key);
    const slotSpec = spec.get(key);
    Object.defineProperty(copy, key, {
      configurable: true,
      enumerable: descriptor.enumerable,
      value:
        slotSpec === true
          ? snapshotVector(rawVal, copies)
          : slotSpec
            ? snapshotVectorRows(rawVal, slotSpec, copies)
            : snapshot(rawVal, copies),
      writable: true,
    });
  }
  return copy;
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
  if (isUint8Array(value)) return cloneBytes(value);
  const known = copies.get(value);
  if (known) return known;
  if (Array.isArray(value)) {
    // Only numeric indices are copied, reading length once: sparse holes stay holes and `__proto__` cannot hijack the array.
    const len = value.length;
    if (!isArrayLength(len)) return INVALID_VALUE;
    const copy: unknown[] = new Array(len);
    copies.set(value, copy);
    for (let index = 0; index < len; index++)
      if (Object.hasOwn(value, index))
        copy[index] = snapshot(Reflect.get(value, index), copies);
    return copy;
  }
  // Plain and foreign-realm records become null-prototype copies; class
  // instances keep their prototype so JSON validation still refuses them,
  // while all own properties (enumerable or not) are snapshotted once.
  const copy: Values = Object.create(
    isPlainPrototype(value) ? null : Object.getPrototypeOf(value)
  );
  copies.set(value, copy);
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor) continue;
    Object.defineProperty(copy, key, {
      configurable: true,
      enumerable: descriptor.enumerable,
      value: snapshot(Reflect.get(value, key), copies),
      writable: true,
    });
  }
  return copy;
}

type Values = Record<string, unknown>;
type Build = (context: ProgramContext<object>) => unknown;

const ASYNC = "[object AsyncFunction]";
const MAX_BRANCH_ARMS = 64;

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
): { engine: QueryEngine; asked: Asked; operation: PendingOperation<unknown> } {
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
    operation,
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
