/**
 * What the extensions of a client make of a program's operations. A chain is
 * asked as the client asks it, once for every call the program will run: what
 * the client binds stands as {@link Given} tokens, and a rule that reads one is
 * a choice the plan takes at each call. An extension that runs code of its own
 * at each call has no place in a plan, and is refused.
 */
import type { ConditionTest } from "@adapters/shared/condition-holds";
import {
  applyClientOmit,
  type ClientOmitResolver,
  createClientOmitResolver,
} from "@client/omit";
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
import { isPlainRecord } from "@schema/relation/terminal";
import { schemaHasDefaultOmit } from "@validation/model/core/projection";
import type { Asked } from "./compile";
import type { InputFacts } from "./input";
import { sampleOf } from "./payload";
import { CALL_INSTANT, FALSE, type ProgramQueries, TRUE } from "./queries";
import type { PlanState } from "./statement";
import { type Admit, type Given, refuse, Token, tokensIn } from "./token";
import type { BoundSlot, InputKind } from "./types";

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

export class Extensions {
  readonly #chain: ResolvedExtensionChain | undefined;
  readonly #plan: PlanState;
  readonly #reader: ProgramQueries;
  readonly #omit: ClientOmitResolver | undefined;
  readonly #server: ServerValues | undefined;
  /** The static handlers were asked already. */
  readonly #again: boolean;
  readonly #domains = new WeakMap<RowDomain, RowDomain>();

  constructor(
    { extensionChain: chain }: QueryEngine,
    plan: PlanState,
    reader: ProgramQueries,
    steps: readonly Asked[],
    again: boolean
  ) {
    this.#again = again;
    this.#chain = chain;
    this.#plan = plan;
    this.#reader = reader;
    if (!chain) return;
    requireStatic(chain);
    const { schema, index } = reader.schema;
    if (chain.omit || schemaHasDefaultOmit(schema))
      this.#omit = createClientOmitResolver(schema, chain.omit?.config, index);
    this.#server = new ServerValues(
      plan,
      chain.args?.all.filter(({ bound }) => bound) ?? [],
      new Set(steps.map(({ model }) => model))
    );
  }

  /** `asked` of `model`, its tokens planted in `given`. */
  extend(asked: Asked, model: AnyModel, given: Input): Extended {
    const chain = this.#chain;
    const { schema } = this.#reader;
    const { model: name, verb, operation } = asked;
    if (!chain)
      return {
        said: given,
        admit: (raw) => schema.admit(model, verb, raw),
        reader: this.#reader,
      };
    for (const argument of chain.args?.placed(name, operation) ?? [])
      if (!argument.bound)
        for (const token of tokensIn(given[argument.name]))
          token.refuse(
            `cannot be the argument '${argument.name}' of extension '${argument.extension}', which decides the operation`
          );
    const { args, values } = chain.args?.admit(
      name,
      operation,
      verb,
      given,
      this.#server!.values
    ) ?? { args: given, values: undefined };
    // Each says once what it says of every call, and sets no argument.
    const handlers = this.#again ? [] : chain.call?.handlers(name, operation);
    for (const handler of handlers ?? [])
      chain.call!.apply(
        operation,
        shownTo(handler.extension, args) as Input,
        [handler],
        {},
        name,
        chain.args && staticArgs(chain.args),
        values
      );
    const said = this.#omit
      ? applyClientOmit(model, operation, args, this.#omit)
      : args;
    const rows = chain.callRows?.call(name, values);
    if (!rows)
      return {
        said,
        admit: (raw) => schema.admit(model, verb, raw),
        reader: this.#reader,
      };
    const { stamps } = rows;
    const scope: CallScope = {
      ...rows,
      domain: this.#decided(rows.domain),
      ...(stamps && { stamps: this.#sampled(stamps) }),
    }.prepare(this.#reader, () => CALL_INSTANT);
    const { domain } = scope;
    const admit: Admit = (raw) =>
      domain.project?.admit(schema, model, verb, raw) ??
      schema.admit(model, verb, raw);
    return {
      said,
      admit: stamps ? (raw) => parseStamped(stamps, () => admit(raw)) : admit,
      reader: domain.reads(scope) as ProgramQueries,
      scope,
      stamps,
    };
  }

  /** `domain`, its rules decided by the plan where they read the call. */
  #decided(domain: RowDomain): RowDomain {
    if (!domain.layered) return domain;
    return memo(this.#domains, domain, () => ({
      ...domain,
      layered: this.#layer(false),
      ...(domain.defaults && {
        defaults: { ...domain.defaults, layered: this.#layer(true) },
      }),
    }));
  }

  #layer(atDefaults: boolean): NonNullable<RowDomain["layered"]> {
    return (layer, model, predicate) => ({
      kind: "layer",
      layer,
      model,
      predicate,
      resolve: (queries, alias) =>
        new Rule(
          this.#plan,
          this.#server!,
          queries as ProgramQueries,
          (atDefaults && queries.values?.defaults) || queries.values!,
          model,
          alias
        ).stated(predicate),
    });
  }

  /** `stamps`, a value the schemas admit where a token stands. */
  #sampled(stamps: ReadonlyMap<string, ModelStamps>) {
    const { schema } = this.#reader.schema;
    const sampled = (model: AnyModel, stamp: Input | undefined) =>
      stamp &&
      Object.fromEntries(
        Object.entries(stamp).map(([field, value]) => [
          field,
          value instanceof Token
            ? sampleOf(this.#reader, model, field, value)
            : value,
        ])
      );
    return new Map(
      [...stamps].map(([name, { create, update }]): [string, ModelStamps] => {
        const model = schema[name]!;
        return [
          name,
          { create: sampled(model, create), update: sampled(model, update) },
        ];
      })
    );
  }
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
      get: () =>
        seen instanceof Token
          ? seen.refuse(
              `was read by a static handler of extension '${extension}': it varies per call, and cannot be decided when a program is defined`
            )
          : seen,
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
    return new Proxy(closed, {
      get(target, key) {
        read(key);
        return Reflect.get(target, key);
      },
      has(target, key) {
        read(key);
        return Reflect.has(target, key);
      },
      getOwnPropertyDescriptor(target, key) {
        read(key);
        return Reflect.getOwnPropertyDescriptor(target, key);
      },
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
    readonly partial?: boolean;
    readonly strict?: boolean;
    readonly omit?: readonly string[];
    readonly atLeast?: readonly string[];
    readonly nonEmpty?: boolean;
    readonly requiresOneOf?: unknown;
    readonly requiresOneOfKeySets?: unknown;
    readonly array?: boolean;
    readonly optional?: boolean;
    readonly nullable?: boolean;
    readonly default?: unknown;
    readonly idDomain?: unknown;
    readonly schema?: unknown;
    readonly transform?: unknown;
    readonly refuse?: unknown;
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

/**
 * What the client would bind, as rules read it: each member is a slot of the
 * plan, read or not, so a call is refused what the client refuses to bind.
 */
class ServerValues {
  readonly values: AdmittedArgs;
  readonly #plan: PlanState;
  /** What stands for each object where a rule reads it whole. */
  readonly #objects = new WeakMap<object, () => Given>();

  constructor(
    plan: PlanState,
    bound: readonly ResolvedArg[],
    models: ReadonlySet<string>
  ) {
    this.#plan = plan;
    const members: [string, () => unknown][] = [];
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
        members.push([
          name,
          always(
            this.#object([
              ["unrestricted", this.#leaf([name, "unrestricted"], "boolean")],
              ["allowed", this.#leaf([name, "allowed"], "string", LISTED)],
            ])
          ),
        ]);
        continue;
      }
      const demanded =
        required === true || required?.some((model) => models.has(model));
      const value = this.#member(schema, [name], demanded ? {} : OPTIONAL)();
      this.#admitted(value);
      members.push([name, always(value)]);
    }
    this.values = this.#object(members);
  }

  /** What a parameter read, the token of an object where it read one whole. */
  settled(value: unknown): unknown {
    const whole =
      typeof value === "object" && value !== null
        ? this.#objects.get(value)
        : undefined;
    return whole ? whole() : value;
  }

  /** Makes a slot of `value` and of every member of it. */
  #admitted(value: unknown): void {
    if (this.settled(value) !== value)
      for (const member of Object.values(value as object))
        this.#admitted(member);
  }

  #object(members: readonly (readonly [string, () => unknown])[]): Input {
    const object = {};
    for (const [name, get] of members)
      Object.defineProperty(object, name, { enumerable: true, get });
    return object;
  }

  #leaf(
    path: readonly string[],
    kind: InputKind,
    facts: Omit<BoundSlot, "name" | "path" | "kind"> = {}
  ): () => Given {
    let token: Given | undefined;
    return () => (token ??= this.#plan.given(path, { kind, ...facts }));
  }

  /**
   * What reads `schema`'s value at `path`; its own code is refused, read or
   * not. What holds it says whether it may be absent.
   */
  #member(
    schema: Walked,
    path: readonly string[],
    absent: Pick<InputFacts, "optional" | "nullable">
  ): () => unknown {
    const at = path.join(".");
    const { type = "", options = {} } = schema;
    if (type === "optional" || type === "nullable") {
      if (schema.default !== undefined) custom(at);
      return this.#member(schema.wrapped!, path, {
        ...absent,
        ...(type === "nullable" && { nullable: true }),
      });
    }
    const own =
      options.transform ||
      options.refuse ||
      options.schema ||
      options.default !== undefined;
    if (type === "pipe" || (own && !schema.plain)) custom(at);
    const facts = {
      ...absent,
      ...(options.nullable && { nullable: true as const }),
    };
    const unread = () =>
      refuse(
        `A program cannot take '${at}' from its server: its rules may read scalars, lists of them and the members of objects.`
      );
    if (type === "object" && !options.array) {
      const { partial, strict, omit, atLeast } = options;
      if (
        options.nonEmpty ||
        options.requiresOneOf ||
        options.requiresOneOfKeySets
      )
        refuse(
          `The schema of '${at}' judges its keys together, which a program cannot: say of each whether it is optional.`
        );
      const keys = Object.keys(schema.entries!).filter(
        (key) => !omit?.includes(key)
      );
      const required: string[] = [];
      // Without the object there is no member, whatever is required of one.
      const whole = !(facts.optional || facts.nullable);
      const object = this.#object(
        keys.map((key) => {
          const entry = schema.entries![key]!;
          const asked =
            !entry.acceptsUndefined &&
            (partial === false || atLeast?.includes(key));
          if (asked && !whole) required.push(key);
          return [
            key,
            this.#member(entry, [...path, key], asked && whole ? {} : OPTIONAL),
          ];
        })
      );
      this.#objects.set(
        object,
        this.#leaf(path, "object", {
          ...facts,
          ...(strict !== false && { keys }),
          ...(required.length > 0 && { required }),
        })
      );
      return always(object);
    }
    if (type === "array") {
      const { type: item = "", values, options: each = {} } = schema.item!;
      // For its members' own code, which it refuses.
      this.#member(schema.item!, path, {});
      const kind = KINDS[item];
      if (!kind || each.array || each.optional || each.nullable) return unread;
      return this.#leaf(path, kind, listOf(facts, values));
    }
    const literal = type === "literal" && typeof schema.value === "string";
    const kind = literal ? "enum" : KINDS[type];
    if (!kind || options.idDomain) return unread;
    const values = literal ? [schema.value as string] : schema.values;
    return this.#leaf(
      path,
      kind,
      options.array
        ? listOf(facts, values)
        : { ...facts, ...(values && { enumValues: values }) }
    );
  }
}

const OPTIONAL = { optional: true } as const;
const LISTED = { list: true } as const;
const always =
  <T>(value: T) =>
  (): T =>
    value;
const listOf = (
  facts: Omit<InputFacts, "kind">,
  enumValues: readonly string[] | undefined
): Omit<InputFacts, "kind"> => ({
  ...facts,
  ...LISTED,
  ...(enumValues && { enumValues }),
});

const custom = (at: string): never =>
  refuse(
    `The schema of '${at}' runs code of its own, which a program cannot: declare it without a transform, a default or a refusal.`
  );

/** Whether a call may have no value for `token`. */
const mayMiss = ({ facts }: Token): boolean =>
  facts.optional === true || facts.nullable === true;

/** What one rule states of a call the server is yet to describe (R6). */
class Rule {
  readonly #plan: PlanState;
  readonly #server: ServerValues;
  readonly #reader: ProgramQueries;
  readonly #values: CallValues;
  readonly #model: string;
  readonly #alias: string | undefined;

  constructor(
    plan: PlanState,
    server: ServerValues,
    reader: ProgramQueries,
    values: CallValues,
    model: string,
    alias: string | undefined
  ) {
    this.#plan = plan;
    this.#server = server;
    this.#reader = reader;
    this.#values = values;
    this.#model = model;
    this.#alias = alias;
  }

  #read(parameter: Parameter): unknown {
    return this.#server.settled(
      parameter.read(this.#values, this.#reader.instant)
    );
  }

  /** What `predicate` states, `undefined` where it states nothing. */
  stated(predicate: PreparedPredicate): PreparedPredicate | undefined {
    const known = fold(
      predicate,
      (leaf) =>
        leaf.kind === "condition" &&
        !(this.#read(leaf.condition.parameter) instanceof Token)
          ? leaf.condition.holds(this.#values, this.#reader.instant)
          : undefined,
      true
    );
    const items = itemsOf(known);
    const tests: PreparedPredicate[] = [];
    const rows: PreparedPredicate[] = [];
    for (const item of items) (onlyTests(item) ? tests : rows).push(item);
    // A value that may be missing drops the whole rule, but where it is
    // required: there it only ever makes its own conjunct false.
    const { gaps } = this.#reads(known);
    const apart = gaps.every(([parameter]) => this.#required(parameter));
    const whole = apart ? rows : [{ kind: "and" as const, predicates: rows }];
    const members = [
      ...tests.map((test) => this.#decided(test)),
      ...whole.map((row) => this.#expanded(row)),
    ].filter((member) => !(member.kind === "always" && member.value));
    if (members.length === 0) return undefined;
    return members.length === 1
      ? members[0]
      : { kind: "and", predicates: members };
  }

  #required(parameter: Parameter): boolean {
    return this.#values.required(parameter.arg!, this.#model);
  }

  /** The tests left in `predicate`, and the values it compares that a call may not have. */
  #reads(predicate: PreparedPredicate) {
    const parameters = new Map<Parameter, boolean>();
    const conditions = new Set<Condition>();
    callReads(predicate, parameters, conditions);
    const gaps: [Parameter, Token | undefined][] = [];
    for (const [parameter, spread] of parameters) {
      const value = this.#read(parameter);
      if (value instanceof Token) {
        if (spread && !value.facts.list)
          value.refuse("is one value where its rule takes a list");
        if (value.facts.kind === "object")
          value.refuse("is an object where its rule compares a column");
        if (mayMiss(value)) gaps.push([parameter, value]);
      } else if (value === undefined || (spread && !Array.isArray(value)))
        gaps.push([parameter, undefined]);
    }
    return { conditions, gaps };
  }

  /** The choice that tests what `parameter` reads. */
  #choice(token: Token, test: ConditionTest): number {
    const { kind } = token.facts;
    if (!("exists" in test || TESTED.has(kind)))
      token.refuse(
        `is ${kind}, which a rule of a program tests for presence only`
      );
    return this.#plan.choice({ k: "cond", i: token.input, test });
  }

  /** `predicate`, each test in it a choice of the plan. */
  #decided(predicate: PreparedPredicate): PreparedPredicate {
    const conditions = new Set<Condition>();
    callReads(predicate, new Map(), conditions);
    for (const condition of conditions) {
      const token = this.#read(condition.parameter) as Token;
      this.#reader.decide(condition, this.#choice(token, condition.test));
    }
    return this.#reader.overKnown(predicate, this.#alias);
  }

  /**
   * `predicate` where a value it compares may be missing: a value only a
   * failed test would read is not, so each outcome of its tests is told apart.
   */
  #expanded(predicate: PreparedPredicate): PreparedPredicate {
    const { conditions, gaps } = this.#reads(predicate);
    if (gaps.length === 0) return this.#decided(predicate);
    const choices = new Set(
      [...conditions].map((condition) => this.#choiceOf(condition))
    );
    if (choices.size > MAX_TESTS)
      refuse(
        `A rule of '${this.#model}' makes more than ${MAX_TESTS} tests beside a value its call may not have: write it as several rules.`
      );
    const [choice] = choices;
    if (choice !== undefined) {
      const under = (outcome: boolean) =>
        this.#expanded(
          fold(
            predicate,
            (leaf) =>
              leaf.kind === "condition" &&
              this.#choiceOf(leaf.condition) === choice
                ? outcome
                : undefined,
            true
          )
        );
      return this.#reader.tested(choice, under(true), under(false));
    }
    const required = gaps.filter(([parameter]) => this.#required(parameter));
    const dropping = gaps.filter((gap) => !required.includes(gap));
    const within = (
      missing: typeof gaps,
      without: PreparedPredicate,
      stated: PreparedPredicate
    ) => {
      const tokens = new Set(missing.map(([, token]) => token));
      let inner = stated;
      for (const token of tokens)
        inner = token
          ? this.#reader.tested(
              this.#choice(token, { exists: true }),
              inner,
              without
            )
          : without;
      return inner;
    };
    return within(
      required,
      FALSE,
      within(dropping, TRUE, this.#reader.overKnown(predicate, this.#alias))
    );
  }

  #choiceOf({ parameter, test }: Condition): number {
    return this.#choice(this.#read(parameter) as Token, test);
  }
}

/** Whether `predicate` reads no row: tests of the call alone. */
function onlyTests(predicate: PreparedPredicate): boolean {
  if (predicate.kind === "condition") return true;
  if (predicate.kind === "not") return onlyTests(predicate.predicate);
  return (
    (predicate.kind === "and" || predicate.kind === "or") &&
    predicate.predicates.every(onlyTests)
  );
}
