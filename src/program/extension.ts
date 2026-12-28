/**
 * What the extensions of a client make of a program's operations. A chain is
 * asked as the client asks it, once for every call the program will run: what
 * the client binds stands as {@link Given} tokens, and a rule that reads one is
 * a choice the plan takes at each call. An extension that runs code of its own
 * at each call has no place in a plan, and is refused.
 */
import type { ConditionTest } from "@adapters/shared/condition-holds";
import { applyClientOmit, createClientOmitResolver } from "@client/omit";
import type { AdmittedArgs, ResolvedArg } from "@extensions/arguments";
import type {
  ResolvedArgs,
  ResolvedExtensionChain,
} from "@extensions/chain-state";
import { callReads, fold, itemsOf } from "@extensions/layers";
import type { QueryEngine } from "@query-engine/query-engine";
import type { PreparedPredicate } from "@query-engine/raptor3/shared/query";
import {
  type CallRows,
  type CallScope,
  type CallValues,
  type Condition,
  type ModelStamps,
  type Parameter,
  parseStamped,
  type RowDomain,
} from "@query-engine/raptor3/shared/row-scope";
import { type Input, memo } from "@query-engine/raptor3/shared/schema";
import type { AnyModel } from "@schema/model";
import { schemaHasDefaultOmit } from "@validation/model/core/projection";
import { isPlainRecord } from "@validation/value-guards";
import type { Asked } from "./compile";
import type { InputFacts } from "./input";
import { sampleOf } from "./payload";
import { CALL_INSTANT, FALSE, type ProgramQueries, TRUE } from "./queries";
import type { PlanState } from "./statement";
import { forbidPlaceholders, materializeAdmitted } from "./step";
import {
  type Admit,
  CompiledRowSeries,
  type Given,
  mapValues,
  refuse,
  Token,
  tokensIn,
} from "./token";
import type { InputKind, Slot } from "./types";

/** One operation as its client's extensions leave it. */
export interface Extended {
  /** Its arguments without the extensions', and with what they leave out of rows. */
  readonly said: Input;
  readonly admit: Admit;
  /** What lowers it, under the rows it may take. */
  readonly reader: ProgramQueries;
  readonly scope?: CallScope;
  /** What its rows take of the extensions, tokens in it; `scope` holds samples. */
  readonly stamps?: CallRows["stamps"];
}

/** The most tests of what the server gives one rule may combine where it may be absent. */
const MAX_TESTS = 4;

/**
 * What the extensions of `engine`'s client make of each of `steps`: of `asked`,
 * its tokens planted in what it is given. Asked `again`, the static handlers
 * said what they say already.
 */
export function extending(
  { extensionChain: chain }: QueryEngine,
  plan: PlanState,
  reader: ProgramQueries,
  steps: readonly Asked[],
  again: boolean
): (asked: Asked, model: AnyModel, given: Input) => Extended {
  const { schema } = reader;
  const bare = ({ verb }: Asked, model: AnyModel, said: Input): Extended => ({
    said,
    admit: (raw) => schema.admit(model, verb, raw),
    reader,
  });
  if (!chain) return bare;
  requireStatic(chain);
  const omit =
    chain.omit || schemaHasDefaultOmit(schema.schema)
      ? createClientOmitResolver(
          schema.schema,
          chain.omit?.config,
          schema.index
        )
      : undefined;
  const server = serverValues(
    plan,
    chain.args?.all.filter(({ bound }) => bound) ?? [],
    new Set(steps.map(({ model }) => model))
  );
  const domains = new WeakMap<RowDomain, RowDomain>();

  const layer =
    (atDefaults: boolean): NonNullable<RowDomain["layered"]> =>
    (layer, model, predicate) => ({
      kind: "layer",
      layer,
      model,
      predicate,
      resolve: (queries, alias) =>
        stated(
          predicate,
          plan,
          server.settled,
          queries as ProgramQueries,
          (atDefaults && queries.values?.defaults) || queries.values!,
          model,
          alias
        ),
    });
  /** `domain`, its rules decided by the plan where they read the call. */
  const decided = (domain: RowDomain): RowDomain =>
    domain.layered
      ? memo(domains, domain, () => ({
          ...domain,
          layered: layer(false),
          ...(domain.defaults && {
            defaults: { ...domain.defaults, layered: layer(true) },
          }),
        }))
      : domain;
  /** `stamps`, a value the schemas admit where a token stands. */
  const sampled = (stamps: ReadonlyMap<string, ModelStamps>) => {
    const of = (model: AnyModel, stamp: Input | undefined) =>
      stamp &&
      mapValues(stamp, (value, field) =>
        value instanceof Token ? sampleOf(reader, model, field, value) : value
      );
    return new Map(
      [...stamps].map(([name, { create, update }]): [string, ModelStamps] => {
        const model = schema.schema[name]!;
        return [name, { create: of(model, create), update: of(model, update) }];
      })
    );
  };

  return (asked, model, given) => {
    const { model: name, verb, operation } = asked;
    const placed = chain.args?.placed(name, operation) ?? [];
    for (const argument of placed)
      if (!argument.bound) {
        for (const token of tokensIn(given[argument.name]))
          token.refuse(
            `cannot be the argument '${argument.name}' of extension '${argument.extension}', which decides the operation`
          );
        forbidPlaceholders(given[argument.name]);
      }
    const { args, values } = chain.args?.admit(
      name,
      operation,
      verb,
      given,
      server.values
    ) ?? { args: given, values: undefined };
    const admittedValues = values && { ...values };
    if (admittedValues)
      for (const argument of placed)
        if (!argument.bound && Object.hasOwn(admittedValues, argument.name))
          admittedValues[argument.name] = materializeAdmitted(
            admittedValues[argument.name],
            {
              name: argument.name,
              extension: argument.extension,
            }
          );
    // Each says once what it says of every call, and sets no argument.
    const handlers = again ? [] : chain.call?.handlers(name, operation);
    for (const handler of handlers ?? [])
      chain.call!.apply(
        operation,
        shownTo(handler.extension, args) as Input,
        [handler],
        {},
        name,
        chain.args && staticArgs(chain.args),
        admittedValues
      );
    const said = omit ? applyClientOmit(model, operation, args, omit) : args;
    const plain = bare(asked, model, said);
    const rows = chain.callRows?.call(name, admittedValues);
    if (!rows) return plain;
    const { stamps } = rows;
    const scope: CallScope = {
      ...rows,
      domain: decided(rows.domain),
      ...(stamps && { stamps: sampled(stamps) }),
    }.prepare(reader, () => CALL_INSTANT);
    const { domain } = scope;
    const admit: Admit = (raw) =>
      domain.project?.admit(schema, model, verb, raw) ?? plain.admit(raw);
    return {
      said,
      admit: stamps ? (raw) => parseStamped(stamps, () => admit(raw)) : admit,
      reader: domain.reads(scope) as ProgramQueries,
      scope,
      stamps,
    };
  };
}

/**
 * `value` as a static handler of `extension` sees it: one that reads an input
 * would decide for every call by what stands for its value.
 */
function shownTo(extension: string, value: unknown): unknown {
  if (!(Array.isArray(value) || isPlainRecord(value))) return value;
  const shown = Array.isArray(value) ? [] : {};
  for (const [key, member] of Object.entries(value)) {
    const seen = shownTo(extension, member);
    Object.defineProperty(shown, key, {
      enumerable: true,
      get: () => {
        if (seen instanceof Token)
          seen.refuse(
            `was read by a static handler of extension '${extension}': it varies per call, and cannot be decided when a program is defined`
          );
        if (seen instanceof CompiledRowSeries)
          refuse(
            `Row series '${seen.name}' at '${key}' was read by a static handler of extension '${extension}': it varies per call, and cannot be decided when a program is defined.`
          );
        return seen;
      },
    });
  }
  return Object.freeze(shown);
}

/**
 * `declared`, whose handlers find no bound value among their own: neither what
 * it is nor whether it is there, which each call says for itself.
 */
const staticArgs = (declared: ResolvedArgs): ResolvedArgs => ({
  ...declared,
  owned: (admitted, names) => {
    const own = declared.all.filter(({ name }) => names.includes(name));
    const varying = own.filter(({ bound }) => bound);
    const read = (key: PropertyKey) => {
      const argument = varying.find(({ name }) => name === key);
      if (argument)
        refuse(
          `Static handler of extension '${argument.extension}' read bound argument '${argument.name}', which varies per call and cannot be decided when a program is defined.`
        );
    };
    const closed = declared.owned(
      admitted,
      own.flatMap(({ name, bound }) => (bound ? [] : [name]))
    );
    const trap =
      (name: "get" | "has" | "getOwnPropertyDescriptor") =>
      (target: Input, key: PropertyKey) => {
        read(key);
        return Reflect[name](target, key);
      };
    return new Proxy(closed, {
      get: trap("get"),
      has: trap("has") as () => boolean,
      getOwnPropertyDescriptor: trap("getOwnPropertyDescriptor"),
      ownKeys(target) {
        for (const { name } of varying) read(name);
        return Reflect.ownKeys(target);
      },
    });
  },
});

/** Refuses what would run at each call, and names who brings it. */
function requireStatic(chain: ResolvedExtensionChain): void {
  const cannot = (extension: string, reason: string) =>
    refuse(
      `Extension '${extension}' ${reason}, which a program cannot: define it on a client without that extension.`
    );
  const runs = [
    ...(chain.call?.placed.filter((handler) => !handler.static) ?? []),
    ...(chain.observation?.handlers ?? []),
    ...(chain.rewrites?.handlers ?? []),
  ];
  for (const { extension } of runs)
    cannot(extension, "runs code of its own at each call");
  for (const [model, fields] of Object.entries(chain.fields?.fields ?? {}))
    for (const { name } of fields)
      refuse(
        `The computed field '${model}.${name}' runs code of its own on each row, which a program cannot: define it on a client without that field.`
      );
  if (chain.disclosure)
    refuse(
      "A disclosure says what the errors of a client carry, and a program raises its own: define it on a client without one."
    );
  const bound = new Set(
    chain.args?.all.filter((each) => each.bound).map(({ name }) => name)
  );
  for (const { extension, test } of chain.kept?.values() ?? [])
    if (test && bound.has(test.parameter.arg!))
      cannot(extension, "keeps deleted rows by what its client binds");
}

/** The members of a validation schema a value is read by. */
interface Walked {
  readonly type?: string;
  /** It may be left out of the object that holds it. */
  readonly acceptsUndefined?: boolean;
  readonly entries?: Readonly<Record<string, Walked>>;
  readonly options?: {
    readonly omit?: readonly string[];
    readonly atLeast?: readonly string[];
    readonly [option: string]: unknown;
  };
  /** The options are the library's own: no code of who wrote the schema. */
  readonly plain?: true;
  readonly wrapped?: Walked;
  readonly default?: unknown;
  readonly item?: Walked;
  readonly value?: unknown;
  readonly values?: readonly string[];
}

/** The scalars a plan checks a server's value as. */
const KINDS: Readonly<Record<string, InputKind>> = {
  string: "string",
  number: "number",
  integer: "int",
  boolean: "boolean",
  bigint: "bigint",
  decimal: "decimal",
  enum: "enum",
  date: "datetime",
  iso_timestamp: "datetime",
  iso_date: "date",
  iso_time: "time",
  blob: "blob",
};

/** The kinds whose values a test compares as JSON holds them. */
const TESTED: ReadonlySet<InputKind> = new Set([
  "string",
  "int",
  "number",
  "boolean",
  "enum",
]);

type SlotFacts = Omit<Slot, "name" | "path">;
const NULLABLE = { nullable: true } as const;

/**
 * What the client would bind, as rules read it: each member is a slot of the
 * plan, read or not, so a call is refused what the client refuses to bind.
 * `settled` is what a parameter read, the token of an object it read whole.
 */
function serverValues(
  plan: PlanState,
  bound: readonly ResolvedArg[],
  models: ReadonlySet<string>
) {
  const values: Input = {};
  const wholes = new WeakMap<object, Given>();

  /** `schema`'s value at `path`. What holds it says whether it may be absent. */
  function member(
    schema: Walked,
    path: readonly string[],
    absent: Pick<InputFacts, "optional" | "nullable">
  ): unknown {
    const at = path.join(".");
    const { type, options = {} } = schema;
    if (type === "optional" || type === "nullable") {
      if (schema.default !== undefined) custom(at);
      return member(schema.wrapped!, path, {
        ...absent,
        ...(type === "nullable" && NULLABLE),
      });
    }
    requirePlain(schema, at);
    const facts = { ...absent, ...(options.nullable ? NULLABLE : {}) };
    if (type === "object" && !options.array) {
      if (
        options.nonEmpty ||
        options.requiresOneOf ||
        options.requiresOneOfKeySets
      )
        refuse(
          `The schema of '${at}' judges its keys together, which a program cannot: say of each whether it is optional.`
        );
      const { partial, strict, omit, atLeast } = options;
      const entries = schema.entries!;
      const keys = Object.keys(entries).filter((key) => !omit?.includes(key));
      const asked = keys.filter(
        (key) =>
          !entries[key]!.acceptsUndefined &&
          (partial === false || atLeast?.includes(key))
      );
      // Without the object there is no member, whatever is required of one.
      const sure = !(facts.optional || facts.nullable);
      const whole = plan.given(path, {
        type: "object",
        ...facts,
        ...(strict !== false && { keys }),
        ...(!sure && asked.length > 0 && { required: asked }),
      });
      const object = Object.fromEntries(
        keys.map((key) => [
          key,
          member(
            entries[key]!,
            [...path, key],
            sure && asked.includes(key) ? {} : { optional: true }
          ),
        ])
      );
      wholes.set(object, whole);
      return object;
    }
    const listed = type === "array";
    const item = listed ? schema.item! : schema;
    if (listed) requirePlain(item, at);
    const { options: each = {} } = item;
    const literal = item.type === "literal" && typeof item.value === "string";
    const kind = literal ? "enum" : KINDS[item.type!];
    if (
      !kind ||
      each.idDomain ||
      (listed && (each.array || each.optional || each.nullable))
    )
      return refuse(
        `A program cannot take '${at}' from its server: its rules may read scalars, lists of them and the members of objects.`
      );
    const enumValues = literal ? [item.value as string] : item.values;
    return plan.given(path, {
      type: kind,
      ...facts,
      ...(listed || options.array ? { list: true } : {}),
      ...(enumValues && { enumValues }),
    });
  }

  for (const argument of bound) {
    const { name, extension, required } = argument;
    // Its caller's names are apart, and may be the same.
    if (plan.slots.slice(plan.inputCount).some((slot) => slot.name === name))
      refuse(
        `Server input '${name}' has the name of what extension '${extension}' binds: rename it.`
      );
    if (argument.default !== undefined) custom(name);
    const schema = argument.schema as Walked & {
      readonly implications?: Readonly<Record<string, readonly string[]>>;
    };
    if (schema.implications) {
      plan.scopes = schema.implications;
      // No slot but where a rule reads one: the runner judges the scopes itself.
      const scope = (key: string, facts: SlotFacts) => {
        let token: Given | undefined;
        return {
          enumerable: true,
          get: () => (token ??= plan.given([name, key], facts)),
        };
      };
      values[name] = Object.defineProperties(
        {},
        {
          unrestricted: scope("unrestricted", { type: "boolean" }),
          allowed: scope("allowed", { type: "string", list: true }),
        }
      );
      continue;
    }
    const demanded =
      required === true || required?.some((model) => models.has(model));
    values[name] = member(schema, [name], demanded ? {} : { optional: true });
  }
  return {
    values: values as AdmittedArgs,
    settled: (value: unknown): unknown => wholes.get(value as object) ?? value,
  };
}

const custom = (at: string): never =>
  refuse(
    `The schema of '${at}' runs code of its own, which a program cannot: declare it without a transform, a default or a refusal.`
  );

/** Refuses a `schema` that runs code of who wrote it. */
function requirePlain({ type, plain, options = {} }: Walked, at: string): void {
  const own =
    options.transform ||
    options.refuse ||
    options.schema ||
    options.default !== undefined;
  if (type === "pipe" || (own && !plain)) custom(at);
}

/**
 * What the rule `predicate` states of a call the server is yet to describe
 * (R6), `undefined` where it states nothing.
 */
function stated(
  predicate: PreparedPredicate,
  plan: PlanState,
  settled: (value: unknown) => unknown,
  reader: ProgramQueries,
  values: CallValues,
  model: string,
  alias: string | undefined
): PreparedPredicate | undefined {
  const read = (parameter: Parameter): unknown =>
    settled(parameter.read(values, reader.instant));
  const required = ([{ arg }]: Gap): boolean => values.required(arg!, model);
  const under = (
    whole: PreparedPredicate,
    outcome: (condition: Condition) => boolean | undefined
  ) =>
    fold(
      whole,
      (leaf) =>
        leaf.kind === "condition" ? outcome(leaf.condition) : undefined,
      true
    );

  /** The tests left in `part`, and the values it compares that a call may not have. */
  function readsOf(part: PreparedPredicate) {
    const parameters = new Map<Parameter, boolean>();
    const conditions = new Set<Condition>();
    callReads(part, parameters, conditions);
    const gaps: Gap[] = [];
    for (const [parameter, spread] of parameters) {
      const value = read(parameter);
      if (value instanceof Token) {
        const { list, type, optional, nullable } = value.facts;
        if (spread && !list)
          value.refuse("is one value where its rule takes a list");
        if (type === "object")
          value.refuse("is an object where its rule compares a column");
        if (optional || nullable) gaps.push([parameter, value]);
      } else if (value === undefined || (spread && !Array.isArray(value)))
        gaps.push([parameter, undefined]);
    }
    return { conditions, gaps };
  }

  /** The choice that tests what the server gives as `token`. */
  function choose(token: Token, test: ConditionTest): number {
    const { type } = token.facts;
    if (!("exists" in test || TESTED.has(type)))
      token.refuse(
        `is ${type}, which a rule of a program tests for presence only`
      );
    return plan.choice(["c", token.input, test]);
  }
  const choiceOf = ({ parameter, test }: Condition): number =>
    choose(read(parameter) as Token, test);

  /**
   * `part`, each test in it a choice of the plan. Where a value it compares may
   * be missing, one only a failed test would read is not: each outcome of its
   * tests is told apart.
   */
  function expanded(part: PreparedPredicate): PreparedPredicate {
    const { conditions, gaps } = readsOf(part);
    const choices = new Set([...conditions].map(choiceOf));
    const [choice] = choices;
    if (gaps.length === 0) {
      for (const condition of conditions)
        reader.decide(condition, choiceOf(condition));
      return reader.overKnown(part, alias);
    }
    if (choices.size > MAX_TESTS)
      refuse(
        `A rule of '${model}' makes more than ${MAX_TESTS} tests beside a value its call may not have: write it as several rules.`
      );
    if (choice !== undefined) {
      const [held, failed] = [true, false].map((outcome) =>
        expanded(
          under(part, (condition) =>
            choiceOf(condition) === choice ? outcome : undefined
          )
        )
      );
      return reader.tested(choice, held!, failed!);
    }
    let inner = reader.overKnown(part, alias);
    // A missing value drops its rule, but where it is required it fails it.
    for (const [demanded, without] of [
      [false, TRUE],
      [true, FALSE],
    ] as const)
      for (const token of new Set(
        gaps
          .filter((gap) => required(gap) === demanded)
          .map(([, missing]) => missing)
      ))
        inner = token
          ? reader.tested(choose(token, { exists: true }), inner, without)
          : without;
    return inner;
  }

  const known = under(predicate, (condition) =>
    read(condition.parameter) instanceof Token
      ? undefined
      : condition.holds(values, reader.instant)
  );
  const items = itemsOf(known);
  const rows = items.filter((item) => !onlyTests(item));
  // A value that may be missing drops the whole rule, but where it is
  // required: there it only ever makes its own conjunct false.
  const apart = readsOf(known).gaps.every(required);
  const members = [
    ...items.filter(onlyTests),
    ...(apart ? rows : [{ kind: "and" as const, predicates: rows }]),
  ]
    .map(expanded)
    .filter((member) => !(member.kind === "always" && member.value));
  return members.length > 1 ? { kind: "and", predicates: members } : members[0];
}

/** What a rule compares that a call may not have: a token, or nothing at all. */
type Gap = readonly [parameter: Parameter, token: Token | undefined];

/** Whether `predicate` reads no row: tests of the call alone. */
function onlyTests(predicate: PreparedPredicate): boolean {
  if (predicate.kind === "condition") return true;
  if (predicate.kind === "not") return onlyTests(predicate.predicate);
  return (
    (predicate.kind === "and" || predicate.kind === "or") &&
    predicate.predicates.every(onlyTests)
  );
}
