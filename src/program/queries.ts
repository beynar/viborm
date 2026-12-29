/**
 * The library's read compiler over tokens: it answers a marker where a read
 * binds a value ({@link Bound}) or takes one of several forms
 * ({@link Branch}). No rule about a value, an operator or a dialect is stated
 * again here: where one is needed, the library is asked with sample values and
 * its answer is read.
 */
import { arrayLiteralText } from "@adapters/shared/array-literal";
import {
  encodeWireScalar,
  type WireScalarSpec,
} from "@adapters/shared/wire-encode";
import type { PreparedDomain } from "@extensions/row-domain";
import type { Shape } from "@query-engine/raptor3/shared/decoder";
import type {
  BoundOperand,
  BoundOperation,
  OrderTerm,
  PreparedPredicate,
  PreparedProjection,
  PreparedProjectionField,
  PreparedTarget,
  Queries,
} from "@query-engine/raptor3/shared/query";
import {
  type CallScope,
  Condition,
  Parameter,
} from "@query-engine/raptor3/shared/row-scope";
import {
  type Arguments,
  type EngineSchema,
  entries,
} from "@query-engine/raptor3/shared/schema";
import {
  type Page,
  SqlQueries,
} from "@query-engine/raptor3/shared/sql-queries";
import { nameOf } from "@query-engine/raptor3/shared/terms";
import type { AnyModel } from "@schema/model";
import type { Scalar } from "@schema/scalars/base";
import { Sql, sql } from "@sql";
import type { IdentifierColumn } from "@validation/primitives/id-codec";
import { planSpec } from "./compact";
import { callInstant } from "./payload";
import {
  COUNTED,
  type Column,
  columnOf,
  JSON_VALUE_COLUMN,
  STRING_COLUMN,
  samplesOf,
  travels,
} from "./samples";
import { Bound, branch, type PlanState } from "./statement";
import {
  GenToken,
  Given,
  LEFT_OUT,
  Made,
  mapValues,
  Ref,
  RowFieldToken,
  rewrite,
  Token,
  tokensIn,
} from "./token";

type Input = Record<string, unknown>;

/** A tuple of choices beyond this many answers would write as many windows. */
const MAX_WINDOWS = 64;

/** What an undecided predicate says for each answer of its choice. */
interface Decision {
  readonly choice: number;
  readonly arms: Readonly<Record<string, PreparedPredicate>>;
  /** The inputs without which it says nothing; none where it always speaks. */
  readonly said?: ReadonlySet<number>;
}

/** What a plan's readers know of what they prepared, whichever lowers it. */
interface Undecided {
  readonly predicates: WeakMap<Condition, Decision>;
  readonly orders: WeakMap<
    readonly OrderTerm[],
    readonly [choice: number, terms: Record<string, readonly OrderTerm[]>]
  >;
}

const SAYS_NOTHING: PreparedPredicate = { kind: "and", predicates: [] };
export const TRUE: PreparedPredicate = { kind: "always", value: true };
export const FALSE: PreparedPredicate = { kind: "always", value: false };
/** What a rule reads as its call's instant, until a column says how it is sent. */
export const CALL_INSTANT = new Date(0);
const ORDERED = new Set(["lt", "lte", "gt", "gte"]);
const TEXT_MATCHES = new Set(["contains", "startsWith", "endsWith"]);
const JSON_TEXT_MATCHES = new Set([
  "string_contains",
  "string_starts_with",
  "string_ends_with",
]);
const DISTANCE_BOUNDS = ["lt", "lte", "gt", "gte"] as const;
const ANTIMERIDIAN_SAMPLES: readonly [unknown, unknown] = [
  { longitude: 180, latitude: 2 },
  { longitude: 180, latitude: 4 },
];
/** The list operators whose empty list is a form of its own. */
const EMPTIED = new Set(["in", "notIn", "hasEvery", "hasSome"]);

const ALIAS = /q\d+/g;

/** SQL text, the aliases of its subqueries told apart by their order in it alone. */
function textOf(strings: readonly string[]): string {
  const seen: string[] = [];
  return strings.join("?").replaceAll(ALIAS, (alias) => {
    if (!seen.includes(alias)) seen.push(alias);
    return `q${seen.indexOf(alias)}`;
  });
}

export class ProgramQueries extends SqlQueries {
  readonly #plan: PlanState;
  readonly #undecided: Undecided;
  /** The fields of the rows being written that may hold a null. */
  nullable: ReadonlySet<string> = new Set();
  /** When true, scalar projection entries emit bare physical columns (for CTE capture). */
  #rawProjection = false;
  /** A shared body would carry one form out of the branch that decides it. */
  protected override readonly shBodies = false;

  constructor(
    schema: EngineSchema,
    adapter: SqlQueries["adapter"],
    plan: PlanState,
    undecided: Undecided = { predicates: new WeakMap(), orders: new WeakMap() },
    domain?: PreparedDomain,
    call?: CallScope
  ) {
    super(schema, adapter, undefined, domain, call);
    this.#plan = plan;
    this.#undecided = undecided;
  }
  override under(domain: PreparedDomain, call?: CallScope): ProgramQueries {
    const { schema, adapter } = this;
    return new ProgramQueries(
      schema,
      adapter,
      this.#plan,
      this.#undecided,
      domain,
      call
    );
  }
  /** Selects raw physical columns without wire-projection casts (for PG CTE capture). */
  rawSelect(
    model: AnyModel,
    args: Partial<Arguments>,
    fields: readonly string[],
    controls: Parameters<SqlQueries["select"]>[3]
  ): ReturnType<SqlQueries["select"]> {
    const projection = this.prepareProjection(
      model,
      { select: Object.fromEntries(fields.map((field) => [field, true])) },
      true
    );
    this.#rawProjection = true;
    try {
      return this.select(model, args, undefined, { ...controls, projection });
    } finally {
      this.#rawProjection = false;
    }
  }
  protected override lowerProjectionEntry(
    projection: PreparedProjection,
    field: PreparedProjectionField,
    alias?: string,
    visible?: boolean,
    own?: boolean
  ): Sql {
    if (this.#rawProjection && field.kind === "scalar")
      return this.column(projection.model, field.name, alias);
    return super.lowerProjectionEntry(projection, field, alias, visible, own);
  }
  /** The order a read of `model` takes where its caller states none. */
  override defaultOrder(model: AnyModel): Arguments["orderBy"] {
    return super.defaultOrder(model);
  }
  /** Authoritative column domain for `scalar`, carrying vector storage when supported. */
  columnOf(scalar: Scalar, id?: IdentifierColumn): Column {
    return columnOf(scalar, id, this.adapter.capabilities.supportsVector);
  }

  // --- predicates ------------------------------------------------------------

  #decide(
    decision: Decision,
    condition = new Condition(new Parameter(), { exists: true })
  ): PreparedPredicate {
    this.#undecided.predicates.set(condition, decision);
    return { kind: "condition", condition };
  }
  /** `condition`, a rule's, holds where `choice` says so. */
  decide(condition: Condition, choice: number): void {
    this.#decide({ choice, arms: { t: TRUE, f: FALSE } }, condition);
  }
  /** `held` where `choice` says its test holds, else `failed`. */
  tested(
    choice: number,
    held: PreparedPredicate,
    failed: PreparedPredicate
  ): PreparedPredicate {
    return this.#decide({ choice, arms: { t: held, f: failed } });
  }
  /**
   * A rule's `predicate`, over the row a write produces where it judges one:
   * whether a field is null is known there, but of one an input may null.
   */
  overKnown(
    predicate: PreparedPredicate,
    alias: string | undefined
  ): PreparedPredicate {
    const { known, nullable } = this;
    if (!known || alias !== known.alias) return predicate;
    const told = [...known.nulls].filter(([field]) => !nullable.has(field));
    return known.fold(predicate, new Map(told));
  }

  /** The inputs `predicate` says nothing without, or none where it always speaks. */
  #said(predicate: PreparedPredicate): ReadonlySet<number> | undefined {
    if (predicate.kind === "condition")
      return this.#undecided.predicates.get(predicate.condition)?.said;
    if (predicate.kind !== "and") return undefined;
    const said = new Set<number>();
    for (const member of predicate.predicates) {
      const inputs = this.#said(member);
      if (!inputs) return undefined;
      for (const index of inputs) said.add(index);
    }
    return said;
  }

  /** `spoken`, or `unspoken` where none of the inputs `said` is given. */
  #where(
    said: ReadonlySet<number>,
    unspoken: PreparedPredicate,
    spoken: PreparedPredicate
  ): PreparedPredicate {
    return this.#decide({
      choice: this.#plan.choice(["a", ...said]),
      arms: { none: unspoken, some: spoken },
      ...(unspoken === SAYS_NOTHING && { said }),
    });
  }

  /** An `OR` drops an arm that says nothing, a `NOT` has nothing to deny. */
  override combine(
    key: "AND" | "OR" | "NOT",
    arms: readonly PreparedPredicate[]
  ): PreparedPredicate {
    if (key === "AND") return super.combine(key, arms);
    return super.combine(
      key === "NOT" ? "AND" : key,
      arms.map((arm) => {
        const said = this.#said(arm);
        const spoken = key === "NOT" ? super.combine("NOT", [arm]) : arm;
        return said?.size
          ? this.#where(said, key === "NOT" ? SAYS_NOTHING : FALSE, spoken)
          : spoken;
      })
    );
  }

  protected override prepOps(
    target: PreparedTarget,
    value: unknown,
    insensitive = false,
    positive = true
  ): PreparedPredicate {
    const prepare = (operand: unknown) =>
      super.prepOps(target, operand, insensitive, positive);
    if (value instanceof Token)
      return this.#chosen(value, "equals", (operand) => prepare(operand));
    if (tokensIn(value).length === 0) return prepare(value);
    // One operator at a time: each is decided by itself.
    const { mode, path, ...operators } = value as Input;
    const scoped = {
      ...(mode !== undefined && { mode }),
      ...(path !== undefined && { path }),
    };
    return super.combine(
      "AND",
      Object.entries(operators).map(([operator, operand]) => {
        const filter = (given: unknown) =>
          prepare({ ...scoped, [operator]: given });
        if (operand instanceof Token)
          return this.#chosen(operand, operator, (given) => {
            if (!(EMPTIED.has(operator) && given instanceof Token))
              return filter(given);
            if (mode === "insensitive" || insensitive)
              operand.refuse("cannot be a list compared insensitively");
            // The members are one operand, which the lowering spreads.
            return filter(operator.startsWith("has") ? given : [given]);
          });
        if (operator === "distance" && tokensIn(operand).length > 0) {
          const spec = operand as Input;
          const bounds = DISTANCE_BOUNDS.filter(
            (key) => spec[key] !== undefined
          );
          return super.combine(
            "AND",
            bounds.map((key) => {
              const bound = spec[key];
              if (!(bound instanceof Token))
                return filter({ to: spec.to, [key]: bound });
              if (bound instanceof Made)
                bound.refuse(
                  "cannot be a step reference in distance: distance bounds must be non-negative"
                );
              return this.#chosen(bound, key, (settled) =>
                filter({ to: spec.to, [key]: settled })
              );
            })
          );
        }
        if (operator !== "not") return filter(operand);
        const denied = this.prepOps(
          target,
          operand,
          insensitive || mode === "insensitive",
          !positive
        );
        return this.combine("NOT", [denied]);
      })
    );
  }

  /** `prepare` for each answer about `token` that is not a plain value. */
  #chosen(
    token: Token,
    operator: string,
    prepare: (operand: unknown) => PreparedPredicate
  ): PreparedPredicate {
    const { optional, nullable, list } = token.facts;
    const emptied = EMPTIED.has(operator);
    if (nullable && token instanceof Made)
      token.refuse("may be null, which a filter asks for apart");
    if (emptied && !list) token.refuse("must be declared a list (`[]`)");
    if (nullable && ORDERED.has(operator))
      token.refuse("cannot be nullable: nothing is ordered against a null");
    if (
      operator === "equals" &&
      token.facts.type === "point" &&
      token.meridian === undefined
    ) {
      return this.#decide({
        choice: this.#plan.choice(["m", token.input]),
        arms: {
          ...(optional && { absent: SAYS_NOTHING }),
          ...(nullable && { null: prepare(null) }),
          n: prepare(token.settled("n")),
          a: prepare(token.settled("a")),
        },
        ...(optional && { said: new Set([token.input]) }),
      });
    }
    const given = prepare(token.settled());
    if (!(optional || nullable || emptied)) return given;
    const present = nullable || !optional ? "value" : "present";
    let kind: "p" | "n" | "e" = nullable ? "n" : "p";
    if (emptied) kind = "e";
    return this.#decide({
      choice: this.#plan.choice([kind, token.input]),
      arms: {
        ...(optional && { absent: SAYS_NOTHING }),
        ...(nullable && { null: prepare(null) }),
        ...(emptied
          ? { empty: prepare([]), nonEmpty: given }
          : { [present]: given }),
      },
      ...(optional && { said: new Set([token.input]) }),
    });
  }

  protected override lowerPredicate(
    predicate: PreparedPredicate,
    alias?: string
  ): Sql {
    const decision =
      predicate.kind === "condition"
        ? this.#undecided.predicates.get(predicate.condition)
        : undefined;
    return decision
      ? branch(
          decision.choice,
          mapValues(decision.arms, (arm) => this.apart(arm, alias))
        )
      : super.lowerPredicate(predicate, alias);
  }

  // --- values ----------------------------------------------------------------

  protected override lowerOperation(
    asked: BoundOperation,
    alias?: string
  ): Sql {
    const predicate = this.#timed(asked);
    const { target, operand, operands, value } = predicate;
    const tokens = tokensIn([
      operand?.kind === "value" && operand.value,
      operands?.map((member) => member.kind === "value" && member.value),
      value,
    ]);
    if (tokens.length === 0) return super.lowerOperation(predicate, alias);
    if (predicate.operator === "distance") {
      const { probe: _, ...unprobed } = predicate;
      const spec = unprobed.value as Input;
      const boundTokens = DISTANCE_BOUNDS.flatMap((key) =>
        spec[key] instanceof Token ? [spec[key] as Token] : []
      );
      if (boundTokens.length === 0)
        return super.lowerOperation(unprobed, alias);
      for (const token of boundTokens)
        this.#plan.state(token, "nonNegative", true);
      return this.#sampled(new Set(boundTokens), COUNTED, (sample) =>
        super.lowerOperation(
          {
            ...unprobed,
            value: mapValues(spec, (member, key) =>
              key === "to" ? member : sample(member)
            ),
          },
          alias
        )
      );
    }
    const listed = tokens.find(
      (token) => token instanceof Given && token.facts.list
    );
    if (listed && EMPTIED.has(predicate.operator))
      return this.#emptied(listed, predicate, alias);
    const equalTo = (each: BoundOperand): BoundOperation => ({
      ...predicate,
      operator: "equals",
      operand: each,
      operands: undefined,
    });
    // The equalities of one column that an `OR` made one list of its values,
    // which are not one input's.
    if (operands && operands.length > 1)
      return super.lowerPredicate(
        { kind: "or", predicates: operands.map(equalTo) },
        alias
      );
    const [members] = operands ?? [];
    // The one key of a row the engine names among a set of them.
    if (
      members?.kind === "value" &&
      members.value instanceof Token &&
      !members.value.facts.list
    )
      return this.lowerOperation(equalTo(members), alias);
    const baseColumn = this.#operandColumn(target);
    const jsonOp = target.scalar?.physical.state.type === "json";
    const column =
      jsonOp && JSON_TEXT_MATCHES.has(predicate.operator)
        ? STRING_COLUMN
        : jsonOp && ORDERED.has(predicate.operator)
          ? tokens[0]!.facts.type === "string"
            ? STRING_COLUMN
            : COUNTED
          : jsonOp &&
              (predicate.operator === "array_contains" ||
                predicate.operator === "array_starts_with" ||
                predicate.operator === "array_ends_with" ||
                (predicate.operator === "equals" &&
                  target.kind === "column" &&
                  Boolean(target.path?.length)))
            ? JSON_VALUE_COLUMN
            : baseColumn;
    const antimeridian =
      predicate.operator === "equals" &&
      column.spec.type === "point" &&
      tokens.some((token) => token.meridian === "a");
    return this.#sampled(
      new Set(tokens),
      column,
      (sample) => {
        const put = (value: unknown): BoundOperand =>
          // As an expression, a text is escaped where it runs: a pattern made
          // here would hold the sample.
          TEXT_MATCHES.has(predicate.operator)
            ? {
                kind: "sql",
                strings: ["(", ")"],
                operands: [{ kind: "value", value }],
              }
            : { kind: "value", value };
        const sampledValue = sample(value);
        return super.lowerOperation(
          {
            ...predicate,
            value:
              jsonOp && JSON_TEXT_MATCHES.has(predicate.operator)
                ? sql`(${sampledValue})`
                : sampledValue,
            ...(operand?.kind === "value" && {
              operand: put(sample(operand.value)),
            }),
            ...(members?.kind === "value" && {
              operands: (sample(members.value) as unknown[]).map(put),
            }),
          },
          alias
        );
      },
      antimeridian ? ANTIMERIDIAN_SAMPLES : undefined
    );
  }

  /** A rule's operation over a list the server gives, which may hold nothing. */
  #emptied(list: Token, predicate: BoundOperation, alias?: string): Sql {
    if (predicate.insensitive)
      list.refuse("cannot be a list compared insensitively");
    const over = (value: unknown, operands: readonly BoundOperand[]) =>
      this.lowerOperation(
        { ...predicate, ...(predicate.operands ? { operands } : { value }) },
        alias
      );
    const given = list.settled();
    return branch(this.#plan.choice(["e", list.input]), {
      empty: over([], []),
      nonEmpty: over(given, [{ kind: "value", value: given }]),
    });
  }

  /** `predicate`, the call's instant in it as its column is sent it. */
  #timed(predicate: BoundOperation): BoundOperation {
    const { target, operand, operands, value } = predicate;
    const instant = () => {
      // A rule compares a column.
      const { model, field, physical } = target.scalar!;
      const at = `${nameOf(model)}.${field}`;
      return callInstant(this.columnOf(physical.scalar), at);
    };
    const timed = (member: BoundOperand): BoundOperand =>
      member.kind === "value" && member.value === CALL_INSTANT
        ? { kind: "value", value: instant() }
        : member;
    return {
      ...predicate,
      ...(operand && { operand: timed(operand) }),
      ...(operands && { operands: operands.map(timed) }),
      value: value === CALL_INSTANT ? instant() : value,
    };
  }

  /** What `target` is compared with: its column's values, or its aggregate's. */
  #operandColumn(target: PreparedTarget): Column {
    // A filter names a column: only an answer counts rows.
    const scalar = target.scalar!;
    const { id } = this.leaf(scalar.model, scalar.field);
    const column = this.columnOf(scalar.physical.scalar, id);
    if (target.kind === "column") return column;
    const { aggregate } = target;
    if (aggregate === "_min" || aggregate === "_max") return column;
    const { decimal } = column.spec;
    if (aggregate === "_count" || !decimal) return COUNTED;
    if (aggregate === "_avg") return column;
    // A sum outgrows its column, so its operand takes the widest domain the
    // dialect casts to.
    return {
      kinds: column.kinds,
      spec: {
        type: "decimal",
        decimal: { precision: this.#widestPrecision(), scale: decimal.scale },
      },
    };
  }
  #widestPrecision(): number {
    const { decimalSumOperandPrecision } = this.adapter.aggregates;
    for (const precision of [1000, 65, 38, 19])
      if (decimalSumOperandPrecision("9".repeat(precision)) !== undefined)
        return precision;
    return 18;
  }

  /** The identifier `field` holds, as its column stores one. */
  identifier(model: AnyModel, field: string): IdentifierColumn | undefined {
    return this.leaf(model, field).id;
  }

  /** A plain column's value is written past `scalarValue`, which reads tokens. */
  override fieldValueEncoder(model: AnyModel, field: string) {
    return (value: unknown): Sql => this.fieldValue(model, field, value);
  }

  protected override distanceExpression(
    column: Sql,
    scalar: Scalar,
    state: Parameters<SqlQueries["distanceExpression"]>[2],
    field: string,
    specification: Input,
    usage: "filter" | "orderBy" | "select",
    servable = false
  ): Sql {
    const { to } = specification;
    if (!(to instanceof Token))
      return super.distanceExpression(
        column,
        scalar,
        state,
        field,
        specification,
        usage,
        servable
      );
    return this.#sampled(new Set([to]), this.columnOf(scalar), (sample) =>
      super.distanceExpression(
        column,
        scalar,
        state,
        field,
        { ...specification, to: sample(to) },
        usage,
        servable
      )
    );
  }

  /** A value written, a cursor's and a relation key's, which no operator compares. */
  protected override scalarValue(
    scalar: Scalar,
    given: unknown,
    field: string,
    id?: IdentifierColumn
  ): Sql {
    // The members a list takes, which are the one input.
    const value: unknown =
      Array.isArray(given) && given[0] instanceof Token ? given[0] : given;
    if (!(value instanceof Token))
      return super.scalarValue(scalar, value, field, id);
    const column = this.columnOf(scalar, id);
    if (
      value.facts.type === "point" &&
      value.facts.nullable &&
      !(value instanceof RowFieldToken)
    ) {
      const settled = value.settled();
      return branch(this.#plan.choice(["n", value.input]), {
        null: super.scalarValue(scalar, null, field, id),
        value: this.#sampled(new Set([settled]), column, (sample) =>
          super.scalarValue(scalar, sample(settled), field, id)
        ),
      });
    }
    return this.#sampled(new Set([value]), column, (sample) =>
      super.scalarValue(scalar, sample(value), field, id)
    );
  }

  /**
   * What `lower` writes for the values of `tokens`: written with one sample
   * and then with another, it differs where the value is bound, and there the
   * parameter is the one a wire encoding of the sample answers.
   */
  #sampled(
    tokens: ReadonlySet<Token>,
    column: Column,
    lower: (sample: (value: unknown) => unknown) => Sql,
    customSamples?: readonly [unknown, unknown]
  ): Sql {
    const [first, second] = customSamples ?? samplesOf(column.spec);
    for (const token of tokens) this.#plan.admit(token, column);
    const samples = (varied?: Token) => (value: unknown) => {
      if (!(value instanceof Token)) return value;
      const pair = value === varied ? [second, first] : [first, second];
      return value.facts.list ? pair : pair[0];
    };
    const written = Sql.peek(lower(samples()));
    let strings = [...written.strings];
    let values = [...written.values];
    for (const token of tokens) {
      const other = Sql.peek(lower(samples(token)));
      // SQL that depends on the value holds no place for it.
      const bound =
        textOf(other.strings) === textOf(written.strings) &&
        this.#bound(
          token,
          column.spec,
          [first, second],
          strings,
          values,
          written.values.map(
            (value, index) => !this.#plan.same(value, other.values[index])
          )
        );
      if (!bound) return token.refuse("cannot be sent to this database there");
      [strings, values] = bound;
      this.#plan.place(token);
    }
    return new Sql(strings, values);
  }

  /** `values` with the ones that `differ` bound to `token`, where each can be sent. */
  #bound(
    token: Token,
    spec: WireScalarSpec,
    samples: readonly [unknown, unknown],
    strings: readonly string[],
    values: readonly unknown[],
    differ: readonly boolean[]
  ): [strings: string[], values: unknown[]] | undefined {
    const texts = [strings[0]!];
    const written: unknown[] = [];
    for (let index = 0; index < values.length; index++) {
      let after = strings[index + 1]!;
      if (differ[index] && token instanceof Ref) written.push(token.read);
      else if (differ[index]) {
        const sent = this.#sent(token, spec, samples, [
          values[index],
          values[index + 1],
        ]);
        if (!sent) return undefined;
        if ("e" in sent) {
          // The two members, and the text around each, are one fragment.
          const before = texts.at(-1)!;
          const end = strings[index + 2]!;
          const wrapped = memberText(before, after, end)!;
          const [open, close] = wrapped;
          texts[texts.length - 1] = before.slice(
            0,
            before.length - open.length
          );
          written.push(
            new Bound({ ...sent, ...((open || close) && { w: wrapped }) })
          );
          after = end.slice(close.length);
          index++;
        } else written.push(new Bound(sent));
      } else written.push(values[index]);
      texts.push(after);
    }
    return [texts, written];
  }

  /**
   * How `token` travels where its samples were written `value`: found among
   * the ways the wire encodes its column. A list is one parameter, or one a
   * member, the second being `next`.
   */
  #sent(
    token: Token,
    spec: WireScalarSpec,
    pair: readonly [unknown, unknown],
    [value, next]: readonly [unknown, unknown]
  ): { p: number } | { e: number } | undefined {
    const { dialect, target } = this.#plan;
    // D1 binds no bigint: its digits travel.
    const ways =
      target === "d1" && spec.type === "bigint"
        ? [{ ...spec, castBigInt: true }]
        : travels(spec);
    const { input } = token;
    const bind = (way: WireScalarSpec, pgArray?: true): number => {
      const needSpec =
        way !== spec || (way.type === "json" && token.facts.type !== "json");
      if (token instanceof RowFieldToken)
        return this.#plan.bind({
          r: token.input,
          f: token.field,
          ...(needSpec && { spec: planSpec(way) }),
          ...(pgArray && { pgArray }),
        });
      return this.#plan.bind(
        needSpec || pgArray
          ? {
              i: input,
              ...(needSpec && { spec: planSpec(way) }),
              ...(pgArray && { pgArray }),
            }
          : input
      );
    };
    const writes = (sample: unknown, given: unknown) => (way: WireScalarSpec) =>
      this.#plan.same(given, encodeWireScalar(sample, way, dialect));
    const [first, second] = pair;
    if (token instanceof GenToken) {
      // What the schemas generate, the column takes: one way sends it.
      const way = ways.find(writes(first, value))!;
      const { g } = token.gen;
      // An identifier's own kind is no scalar's, and it is sent as its text.
      const own = { type: g === "now" ? "datetime" : g };
      const said = pair.every((one) =>
        writes(one, encodeWireScalar(one, own, dialect))(way)
      );
      return { p: this.#plan.generated(token, said ? undefined : way) };
    }
    if (!token.facts.list) {
      const way = ways.find(writes(first, value));
      return way && { p: bind(way) };
    }
    // PostgreSQL's array text, which the driver would write of an array.
    const text =
      typeof value === "string" &&
      ways.find((way) => {
        const members = pair.map((one) => encodeWireScalar(one, way, dialect));
        return arrayLiteralText(members) === value;
      });
    if (text) return { p: bind(text, true) };
    const whole = ways
      .map((way) => ({ ...way, list: true }))
      .find(writes(pair, value));
    if (whole) return { p: bind(whole) };
    const each = ways.filter(writes(first, value)).find(writes(second, next));
    return each && { e: bind(each) };
  }

  // --- windows ---------------------------------------------------------------

  /** One window for each answer about its order and its direction. */
  protected override page(
    ...[model, args, ...placed]: Parameters<SqlQueries["page"]>
  ): Page {
    const [take, skip] = [windowToken(args.take), windowToken(args.skip)];
    const orders = orderDirectionTokens(args.orderBy);
    if (!(take || skip || orders.length))
      return super.page(model, args, ...placed);
    const varied = take ?? orders[0];
    if (varied && (args.cursor || args.distinct?.length))
      varied.refuse("cannot vary beside a cursor or a distinct");
    const [, , , approximate] = placed;
    if (varied && approximate)
      varied.refuse("cannot vary an approximate vector search");
    const terms = entries(args.orderBy ?? {}).flatMap(Object.values);
    for (const token of orders)
      if (token.facts.optional && !terms.includes(token))
        token.refuse("cannot be optional inside a term of an order");
    const [choice, ways] = this.#alternatives(orders, take);
    const windows = mapValues(ways, (way) =>
      super.page(
        model,
        {
          ...args,
          orderBy: directed(args.orderBy, way),
          ...(take && { take: way.get(take.input) === "neg" ? -1 : undefined }),
          ...(skip && { skip: undefined }),
        },
        ...placed
      )
    );
    const pages = Object.values(windows);
    const varying = (read: (page: Page) => Sql | undefined, none: Sql) =>
      choice !== undefined && pages.some(read)
        ? branch(
            choice,
            mapValues(windows, (page) => read(page) ?? none)
          )
        : undefined;
    const joins = varying(({ j }) => j && sql.join(j, " "), sql.raw(""));
    return {
      ...pages[0]!,
      ...(choice !== undefined && {
        o: varying(({ o }) => o, sql.raw("(SELECT NULL)")),
        j: joins && [joins],
        s: pages.every((page) => page.s),
      }),
      ...(take && { l: this.#plan.window(take, true) }),
      ...(skip && { f: this.#plan.window(skip) }),
    };
  }

  /** Every way `orders` may run and `take` may turn them, under one choice. */
  #alternatives(
    orders: readonly Token[],
    take?: Token
  ): [choice: number | undefined, ways: Record<string, Way>] {
    const choices: number[] = [];
    let ways: Way[] = [new Map()];
    const vary = (token: Token, kind: "o" | "s", answers: string[]) => {
      const choice = this.#plan.choice([kind, token.input]);
      this.#plan.place(token);
      // An input that stands twice is decided once.
      if (choices.includes(choice)) return;
      choices.push(choice);
      const all = token.facts.optional ? ["absent", ...answers] : answers;
      ways = ways.flatMap((way) =>
        all.map((answer) => new Map(way).set(token.input, answer))
      );
      if (ways.length > MAX_WINDOWS)
        token.refuse(`makes more than ${MAX_WINDOWS} orders of one list`);
    };
    for (const token of orders) {
      const { type, list, nullable } = token.facts;
      if (type !== "order" || list || nullable)
        token.refuse('must be declared "order"');
      vary(token, "o", ["asc", "desc"]);
    }
    if (take) vary(take, "s", ["neg", "pos"]);
    return [
      choices.length > 1 ? this.#plan.choice(["t", ...choices]) : choices[0],
      Object.fromEntries(ways.map((way) => [[...way.values()].join(), way])),
    ];
  }

  protected override grpOrd(
    ...[model, input, ...rest]: Parameters<SqlQueries["grpOrd"]>
  ): OrderTerm[] {
    const orders = tokensIn(input);
    if (orders.length === 0) return super.grpOrd(model, input, ...rest);
    const [choice, ways] = this.#alternatives(orders);
    const terms = mapValues(ways, (way) =>
      super.grpOrd(model, directed(input, way), ...rest)
    );
    const [first] = Object.values(terms);
    this.#undecided.orders.set(first!, [choice!, terms]);
    return first!;
  }

  protected override lowerOrder(terms: readonly OrderTerm[]): Sql | undefined {
    const varied = this.#undecided.orders.get(terms);
    if (!varied) return super.lowerOrder(terms);
    const [choice, ways] = varied;
    // A group is always ordered by its own fields.
    return branch(
      choice,
      mapValues(ways, (way) => super.lowerOrder(way)!)
    );
  }

  // --- answers ---------------------------------------------------------------

  /** A relation's window that may run backwards says which choice turns it. */
  override prepareProjection(
    ...args: Parameters<Queries["prepareProjection"]>
  ): PreparedProjection {
    const projection = super.prepareProjection(...args);
    for (const field of projection.fields) {
      const shape = projection.shape.fields[field.name];
      if (field.kind === "relation" && shape?.kind === "collection")
        this.#turned(shape, field.arguments.take);
      if (field.kind === "variants" && shape?.kind === "variants" && shape.many)
        for (const arm of field.arms)
          this.#turned(shape.arms[arm.variant]!, arm.arguments.take);
    }
    return projection;
  }
  #turned(
    shape: Extract<Shape, { kind: "collection" }>,
    take: number | undefined
  ): void {
    const token = windowToken(take);
    if (token) shape.reversed = this.turning(token);
  }
  /** The choice that says whether `take` reads backwards. */
  turning(take: Token): number {
    return this.#plan.choice(["s", take.input]);
  }
}

/** What one choice of the orders and the direction of a list says of each input. */
type Way = ReadonlyMap<number, string>;

/** Tokens in `orderBy` that stand for sort directions (excluding `_distance.to` targets). */
function orderDirectionTokens(orderBy: unknown): Token[] {
  const found: Token[] = [];
  const walk = (value: unknown, key?: string, parentKey?: string): void => {
    if (value instanceof Token) {
      if (!(key === "to" && parentKey === "_distance")) found.push(value);
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) walk(item, undefined, key);
      return;
    }
    if (typeof value === "object" && value !== null)
      for (const [childKey, child] of Object.entries(value))
        walk(child, childKey, key);
  };
  walk(orderBy);
  return found;
}

/** `orderBy` with each direction `way` gives, less the terms it leaves out. */
const directed = <T>(orderBy: T, way: Way): T =>
  rewrite(orderBy, (member) => {
    if (!(member instanceof Token && way.has(member.input))) return member;
    const answer = way.get(member.input);
    return answer === "absent" ? LEFT_OUT : answer;
  }) as T;

/** The token a window's number is, where it is one. */
export const windowToken = (value: unknown): Token | undefined =>
  value instanceof Token ? value : undefined;

/**
 * What surrounds each member of a list written `(<open>?<close>, <open>?<close>)`,
 * read off the text before, between and after its two parameters.
 */
function memberText(
  before: string,
  between: string,
  after: string
): readonly [open: string, close: string] | undefined {
  const parts = between.split(", ");
  return parts
    .map((_, index): [string, string] => [
      parts.slice(index).join(", "),
      parts.slice(0, index).join(", "),
    ])
    .slice(1)
    .find(
      ([open, close]) =>
        before.endsWith(`(${open}`) && after.startsWith(`${close})`)
    );
}
